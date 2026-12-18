import fs from 'node:fs';
import path from 'node:path';
import type { PreparedExecution } from './agy-command.js';
import { runManagedProcess, type ProcessResult } from './utils/managed-process.js';
import { updateLeaseChild, releaseWorkspaceLease, workspaceWindowsJob } from './utils/workspace-lease.js';
import { taskTracker, type TaskRecord } from './utils/task-tracker.js';
import { sessionManager } from './utils/session-manager.js';
import { CliEventParser, type CliResultEnvelope } from './utils/cli-events.js';
import { failureCode, type TaskResult } from './utils/task-result.js';
import { logger } from './utils/logger.js';
import { stateHome, partialFile, guardLogFile } from './utils/task-store.js';
import { isQuotaExhaustion } from './utils/native-quota.js';
import { snapshotWorkspace, compareWorkspace } from './utils/workspace-change.js';
import { exitFailureMessage } from './utils/exit-codes.js';
import { PartialOutput, openRawLog } from './utils/partial-output.js';
import { TaskProgress } from './utils/task-progress.js';
import { verifyReadonlyGuard, READONLY_ENV, ReadonlyAudit } from './utils/readonly-guard.js';

const checkAbort = (options: { signal?: AbortSignal; deadlineAt?: number }) => {
  if (options.signal?.aborted) throw new Error(String(options.signal.reason ?? 'CANCELLED'));
  if (options.deadlineAt !== undefined && Date.now() >= options.deadlineAt) throw new Error('TIMEOUT');
};

// agy 无头空闲时会等待并在退出时终止后台任务，退出码仍为 0。两类行同时出现才判定，偏向精确。
export function detectBackgroundAbort(stderr: string): boolean {
  const lines = stderr.toLowerCase().split(/\r?\n/);
  return lines.some(line => line.includes('idle') && line.includes('background task'))
    && lines.some(line => line.includes('terminating') && line.includes('background task') && line.includes('on exit'));
}
const geminiFilterNotice = "This request was blocked by Gemini's filters. They can occasionally trigger by mistake on safe coding, security, or biology-related queries. "
  + 'Please try rephrasing your prompt. You can [send feedback](https://ai.google.dev/gemini-api/docs/troubleshooting#file-bug) '
  + 'or read more about [our policies here](https://policies.google.com/terms/generative-ai/use-policy).';
function isGeminiFilterNotice(response: string): boolean {
  // 仅识别实际观察到的完整拒绝通知；引用或讨论该通知的报告不能因此判失败。
  return response.trim().replace(/\s+/g, ' ') === geminiFilterNotice;
}

function trackStream(task: TaskRecord, { options, model, effort, workspace }: PreparedExecution) {
  const taskId = task.result.taskId!;
  const progress = new TaskProgress(), audit = options.readOnly ? new ReadonlyAudit() : undefined;
  const partial = new PartialOutput(partialFile(taskId));
  let registered: string | undefined, streamFailure: unknown;
  function register(id: string) {
    if (registered === id) return;
    if (options.conversationId && id !== options.conversationId) throw new Error('CLI_OUTPUT_INVALID: CLI changed the requested conversation ID');
    sessionManager.save(id, workspace, taskId, { model, effort });
    taskTracker.update(task, { conversationId: id });
    taskTracker.persist(task, true);
    registered = id;
  }
  const parser = new CliEventParser(event => {
    try {
      if (event.conversationId) register(event.conversationId);
      audit?.observe(event);
      if (event.kind === 'response') partial.text(event.stepId, event.textDelta);
      taskTracker.update(task, progress.observe(event, task.result), event.kind.startsWith('tool_'));
    } catch (error) { streamFailure = error; throw error; }
  });
  function finish(output: ProcessResult) {
    const envelope = parser.finish();
    // 会话记录落盘可能失败，先保留已收到的正式回答和用量。
    taskTracker.update(task, { response: envelope?.response ?? '', cliStatus: envelope?.status ?? null,
      conversationId: envelope?.conversation_id ?? task.result.conversationId, cliError: envelope?.error ?? parser.protocolError ?? output.error ?? (output.exitCode !== 0 ? output.stderr || null : null),
      usage: envelope?.usage ?? null, usageScope: envelope?.usageScope ?? 'unknown', upstreamDurationSeconds: envelope?.duration_seconds ?? null });
    if (envelope?.conversation_id) register(envelope.conversation_id);
    // 写入违规始终优先报告。只读日志缺失只阻止报成功，不能掩盖 CLI 自身的错误。
    audit?.assertNoWrite();
    if (!envelope && !output.error && (parser.protocolError || output.exitCode === 0)) {
      throw new Error(parser.protocolError ?? 'CLI_OUTPUT_INVALID: No valid final result');
    }
    return envelope;
  }
  return {
    parser, finish, audit,
    checkStream() { if (streamFailure) throw streamFailure; },
    saveProgress() { partial.footer([...progress.filesRead], [...progress.commands.values()]); },
  };
}

function checkCliResult(output: ProcessResult, envelope?: CliResultEnvelope): void {
  if (output.error) throw new Error(output.error);
  if (!envelope) throw new Error('CLI_EXIT_FAILED: ' + exitFailureMessage(output.exitCode, output.stderr));
  if (envelope.status !== 'SUCCESS') {
    const code = envelope.status === 'CANCELED' || envelope.status === 'CANCELLED' ? 'CANCELLED'
      : envelope.status === 'RUNNING' ? 'CLI_INCOMPLETE' : envelope.status === 'ERROR' ? 'CLI_ERROR' : 'CLI_' + envelope.status;
    const detail = envelope.error?.trim() || 'CLI returned ' + envelope.status;
    throw new Error(code + ': ' + detail);
  }
  if (envelope.error?.trim()) throw new Error('CLI_ERROR: ' + envelope.error);
  if (output.exitCode !== 0) throw new Error('CLI_EXIT_FAILED: ' + exitFailureMessage(output.exitCode, output.stderr));
  if (detectBackgroundAbort(output.stderr)) throw new Error('CLI_BACKGROUND_ABORTED: agy 退出时终止了仍在运行的后台任务；response 只是部分结果，不代表任务完成。');
}

export async function runTask(task: TaskRecord, prepared: PreparedExecution): Promise<void> {
  const { options, workspace, args, executable } = prepared;
  const taskId = task.result.taskId!, controller = task.abortController!;
  const deadlineAt = options.executionTimeoutMs === undefined ? undefined : task.startedAt + options.executionTimeoutMs;
  const active = { signal: controller.signal, deadlineAt };
  const deadlineTimer = deadlineAt === undefined ? undefined : setTimeout(() => controller.abort('TIMEOUT'), Math.max(1, deadlineAt - Date.now()));
  const stopping = () => taskTracker.update(task, { currentPhase: 'STOPPING' });
  active.signal.addEventListener('abort', stopping, { once: true });
  const track = (pid: number, add: boolean, createdAt?: string) => { taskTracker.trackPid(task, pid, add, createdAt); updateLeaseChild(taskId, pid, add, createdAt); };
  let failureStage: NonNullable<TaskResult['failureStage']> = 'PREPARING';
  let stopped = true;
  let outcome: Parameters<typeof taskTracker.finish>[1] | undefined;
  let saveProgress: (() => void) | undefined;
  try {
    checkAbort(active);
    const stream = trackStream(task, prepared);
    saveProgress = stream.saveProgress;
    const workspaceBefore = options.analysis ? snapshotWorkspace(workspace) : undefined;
    const guardLog = options.readOnly ? guardLogFile(taskId) : undefined;
    if (guardLog) { verifyReadonlyGuard(); fs.rmSync(guardLog, { force: true }); }
    checkAbort(active);
    const log = options.debugLog ? openRawLog(path.join(stateHome(), '.gemini', 'antigravity-mcp-logs', taskId + '.log')) : undefined;
    let output: ProcessResult;
    try {
      taskTracker.update(task, { rawLog: log?.info ?? null });
      const windowsJob = workspaceWindowsJob(taskId);
      failureStage = 'CLI';
      stopped = false;
      output = await runManagedProcess(executable, args, { cwd: workspace, signal: active.signal, streamingOutput: true,
        jobToken: task.posixJobToken, windowsJob, env: guardLog ? { [READONLY_ENV]: guardLog } : undefined,
        onSpawn: (pid, createdAt) => { track(pid, true, createdAt); taskTracker.update(task, { executionStarted: true }); },
        onExit: pid => track(pid, false), onOutput: () => taskTracker.output(task),
        onStdoutChunk: chunk => { log?.write(chunk); stream.parser.push(chunk); } });
      stopped = output.stopped;
    } finally { log?.close(); }
    taskTracker.update(task, { processExitCode: output.exitCode, stderrTail: output.stderr,
      ...compareWorkspace(workspaceBefore, workspaceBefore && snapshotWorkspace(workspace)) });
    if (!stopped) throw new Error('PROCESS_TERMINATION_UNCONFIRMED');
    stream.checkStream();
    failureStage = 'RESULT';
    const envelope = stream.finish(output);
    failureStage = 'CLI';
    checkAbort(active);
    checkCliResult(output, envelope);
    failureStage = 'RESULT';
    if (guardLog) stream.audit?.verify(guardLog);
    if (isGeminiFilterNotice(task.result.response)) {
      throw new Error('CLI_CONTENT_FILTERED: Gemini 内容过滤拒绝了本次请求；response 是拒绝通知，不是任务成果。');
    }
    checkAbort(active);
    outcome = { status: 'SUCCESS', executionStatus: 'SUCCESS', errorCode: null };
  } catch (error) {
    const { aborted, reason } = controller.signal;
    let code = !stopped ? 'PROCESS_TERMINATION_UNCONFIRMED' : aborted ? String(reason) : failureCode(error);
    if (['CLI_ERROR', 'CLI_EXIT_FAILED'].includes(code)
        && [task.result.cliError, task.result.stderrTail, String(error)].some(message => message && isQuotaExhaustion(message))) {
      code = 'CLI_QUOTA_EXHAUSTED';
    }
    if (code === 'TIMEOUT' && !aborted) controller.abort('TIMEOUT');
    if (task.result.executionStarted) saveProgress?.();
    const failure = { executionStatus: code, errorCode: code, failureStage, errorMessage: String(error), response: task.result.response || String(error) };
    if (code === 'PROCESS_TERMINATION_UNCONFIRMED') taskTracker.update(task, { ...failure, nextAction: null, currentPhase: 'STOPPING' });
    else outcome = { ...failure, status: code === 'TIMEOUT' || code === 'CANCELLED' ? code : 'ERROR' };
  } finally {
    clearTimeout(deadlineTimer);
    active.signal.removeEventListener('abort', stopping);
    if (stopped) releaseWorkspaceLease(taskId);
  }
  // 成功时正式回答已在 response 中，部分结论和守卫记录不再需要。
  if (outcome?.status === 'SUCCESS') for (const file of [partialFile(taskId), guardLogFile(taskId)]) {
    try { fs.rmSync(file, { force: true }); } catch (error) { logger.warn('Temporary task file cleanup failed:', error); }
  }
  if (outcome) taskTracker.finish(task, outcome);
}
