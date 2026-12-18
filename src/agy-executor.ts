import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { z } from 'zod';
import { prepareExecution, type AgyExecuteOptions, type PreparedExecution } from './agy-command.js';
import { runTask } from './worker-execution.js';
import { startWindowsWorker } from './utils/windows-job.js';
import { acquireWorkspaceLease, releaseWorkspaceLease, workspaceLeaseReference, handoffWorkspaceLease, adoptWorkspaceLease } from './utils/workspace-lease.js';
import { taskTracker, type TaskRecord } from './utils/task-tracker.js';
import { failureCode, normalizeResult, type TaskResult } from './utils/task-result.js';
import { logger } from './utils/logger.js';
import { stateHome, taskFile, writeJson, removeTaskInput } from './utils/task-store.js';
import { knownCreatedAt, identityState } from './utils/process-identity.js';
import { killProcessTree } from './utils/process-killer.js';
import { ensureAgyVersion } from './utils/agy-version.js';
import { ensureReadonlyGuard } from './utils/readonly-guard.js';

export type { AgyExecuteOptions } from './agy-command.js';

// 同步等待期间按此间隔重复发送当前阶段，使有空闲超时的客户端看到任务仍在运行。
export const PROGRESS_HEARTBEAT_MS = 60000;
function requestProgress(options: AgyExecuteOptions): (result: TaskResult, heartbeat?: boolean) => Promise<void> {
  let previous: string | undefined, sequence = -1, pending = Promise.resolve();
  return (result, heartbeat = false) => {
    const stage = result.status === 'RUNNING' ? result.currentPhase : result.status;
    if (!options.onProgress || options.asyncMode || previous === stage && !heartbeat) return pending;
    previous = stage; sequence = Math.max(sequence + 1, result.revision);
    const value = sequence;
    const elapsed = heartbeat && result.elapsedSeconds !== null ? Math.floor(result.elapsedSeconds) + 's' : null;
    const message = [stage, result.taskId, elapsed, result.activeTool, result.activeFile ?? result.recentCommand,
      result.errorCode].filter(Boolean).join(': ').slice(0, 512).replace(/[\uD800-\uDBFF]$/, '');
    pending = pending.then(() => options.onProgress!(value, message)).catch(error => logger.warn('Progress notification failed:', error));
    return pending;
  };
}

async function launchWorker(task: TaskRecord, input: AgyExecuteOptions): Promise<void> {
  const workerFile = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './task-worker.ts' : './task-worker.js', import.meta.url));
  if (!fs.existsSync(workerFile)) throw new Error('WORKER_START_FAILED: worker entrypoint is missing; build the package first');
  const runtime = workerFile.endsWith('.ts') ? ['--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href] : [];
  const { requestSignal: _signal, onProgress: _progress, ...serializable } = input;
  writeJson(taskFile(task.result.taskId!, 'launch'), { token: task.token, options: { ...serializable, asyncMode: true } });
  const env = { ...process.env, ANTIGRAVITY_MCP_STATE_HOME: stateHome() };
  let child: ReturnType<typeof spawn> | undefined, pid: number | undefined;
  let error: Error | undefined;
  let handedOff = false;
  let diagnostic = '';
  try {
    if (process.platform === 'win32') pid = await startWindowsWorker(process.execPath, [...runtime, workerFile, task.result.taskId!], path.dirname(workerFile), env);
    else {
      child = spawn(process.execPath, [...runtime, workerFile, task.result.taskId!], {
        cwd: path.dirname(workerFile), detached: true, stdio: ['ignore', 'ignore', 'pipe'], env
      });
      child.stderr?.on('data', chunk => { diagnostic = (diagnostic + String(chunk)).slice(-8192); });
      child.on('error', failure => { error = failure; }); child.unref(); pid = child.pid;
    }
    if (!pid) { await new Promise(resolve => setTimeout(resolve, 10)); throw error ?? new Error('worker has no PID'); }
    task.workerPid = pid; task.ownerPid = pid; task.workerCreatedAt = knownCreatedAt(pid); task.ownerCreatedAt = task.workerCreatedAt; task.remote = true;
    taskTracker.persist(task, true); handoffWorkspaceLease(task.result.taskId!, pid, task.workerCreatedAt); handedOff = true;
    const requestDeadline = input.asyncMode || input.requestWaitTimeoutMs === undefined ? Infinity : task.startedAt + input.requestWaitTimeoutMs;
    const end = Math.min(Date.now() + 10000, requestDeadline);
    while (Date.now() < end) {
      const observed = taskTracker.get(task.result.taskId!);
      if (observed?.ready) return;
      if (observed?.result.status !== 'RUNNING' || error || identityState(pid, task.workerCreatedAt, observed?.heartbeatAt) === 'EXITED') {
        await new Promise(resolve => setTimeout(resolve, 10));
        throw error ?? new Error(diagnostic || 'worker exited during initialization');
      }
      await new Promise(resolve => setTimeout(resolve, 20));
      if (input.requestSignal?.aborted) break;
    }
    // 已接受任务继续由 worker 管理；初始化慢只影响当前等待，不重新执行。
  } catch (failure) {
    if (!handedOff && pid && identityState(pid, task.workerCreatedAt) !== 'EXITED') {
      if (child) child.kill('SIGKILL'); else if (task.workerCreatedAt) await killProcessTree(pid, task.workerCreatedAt);
      const until = Date.now() + 3000;
      while (identityState(pid, task.workerCreatedAt) !== 'EXITED' && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 20));
      if (identityState(pid, task.workerCreatedAt) === 'EXITED') releaseWorkspaceLease(task.result.taskId!);
    }
    if (pid && identityState(pid, task.workerCreatedAt) !== 'EXITED') throw failure;
    removeTaskInput(task.result.taskId!);
    throw new Error('WORKER_START_FAILED: ' + String(failure));
  } finally { child?.stderr?.destroy(); }
}

export async function executeAgy(input: AgyExecuteOptions, workerTaskId?: string): Promise<TaskResult> {
  const taskId = workerTaskId ?? 'task_' + Date.now() + '_' + crypto.randomUUID().slice(0, 8);
  let prepared: PreparedExecution | undefined;
  let leased = false, task: TaskRecord;
  try {
    prepared = prepareExecution(input);
    const { options, source, workspace, model, effort, executable } = prepared;
    if (workerTaskId) {
      const lease = taskTracker.get(taskId)?.lease;
      if (!lease) throw new Error('WORKER_BINDING_INVALID');
      adoptWorkspaceLease(taskId, workspace, lease);
      leased = true;
      task = taskTracker.attachLocal(taskId);
    } else {
      await ensureAgyVersion(executable, options.cliArgsPrefix, { cwd: workspace, signal: options.requestSignal });
      if (options.requestSignal?.aborted) throw new Error('CANCELLED');
      // 只读守卫装不上时不启动任务，不能降级成仅靠提示词约束。
      if (options.readOnly) ensureReadonlyGuard();
      const posixJobToken = process.platform === 'linux' ? crypto.randomUUID() : undefined;
      leased = acquireWorkspaceLease(taskId, workspace, posixJobToken);
      if (!leased) throw new Error('WORKSPACE_BUSY: another task owns this execution directory');
      task = taskTracker.create({ taskId, workspaceDir: source, executionWorkspaceDir: workspace, model, effort,
        cliMode: options.mode ?? 'accept-edits', autoApprove: options.autoApprove ?? true, readOnly: options.readOnly ?? false,
        conversationId: options.conversationId ?? null }, posixJobToken);
      task.lease = workspaceLeaseReference(taskId);
      task.result.deadlineAt = options.executionTimeoutMs === undefined ? null : new Date(task.startedAt + options.executionTimeoutMs).toISOString();
      taskTracker.persist(task, true);
    }
  } catch (error) {
    if (leased) releaseWorkspaceLease(taskId);
    const code = error instanceof z.ZodError ? 'INVALID_ARGUMENT' : failureCode(error);
    return normalizeResult({ status: code === 'CANCELLED' ? 'CANCELLED' : 'ERROR', executionStatus: code, errorCode: code,
      errorMessage: String(error), failureStage: prepared ? 'PREPARING' : 'INPUT', response: String(error),
      workspaceDir: prepared?.source ?? input.workspaceDir ?? null, executionWorkspaceDir: prepared?.workspace ?? null,
      conversationId: input.conversationId ?? null });
  }
  if (!workerTaskId) return submitTask(task, prepared);
  task.completion = runTask(task, prepared).catch(error => {
    const code = failureCode(error);
    const data: Partial<TaskResult> = { status: 'RUNNING', executionStatus: code, errorCode: code,
      failureStage: 'STOPPING', errorMessage: String(error), nextAction: '继续查询并重试取消；目录占用释放前，不重新提交。', currentPhase: 'STOPPING', response: String(error) };
    taskTracker.update(task, data);
    logger.error('Task cleanup requires a cancellation retry:', error);
  });
  return waitForTask(task, prepared.options);
}

async function submitTask(task: TaskRecord, { options, model, effort, executable }: PreparedExecution): Promise<TaskResult> {
  const taskId = task.result.taskId!;
  const notifyProgress = requestProgress(options);
  await notifyProgress(task.result);
  try { await launchWorker(task, { ...options, model, effort, cliPath: executable }); }
  catch (error) {
    if (task.workerPid && identityState(task.workerPid, task.workerCreatedAt) !== 'EXITED') {
      task.result.errorCode = 'WORKER_START_UNCONFIRMED'; task.result.errorMessage = String(error);
      await notifyProgress(task.result);
      return taskTracker.report(task);
    }
    releaseWorkspaceLease(taskId);
    const code = failureCode(error); taskTracker.update(task, { status: 'ERROR', executionStatus: code, errorCode: code,
      errorMessage: String(error), stderrTail: String(error).slice(-8192), failureStage: 'PREPARING' }); taskTracker.persist(task, true);
    await notifyProgress(task.result);
    return taskTracker.report(task);
  }
  return waitForTask(task, options, notifyProgress);
}

export function waitForTask(task: TaskRecord, options: AgyExecuteOptions, notifyProgress = requestProgress(options)): Promise<TaskResult> | TaskResult {
  const taskId = task.result.taskId!;
  if (options.asyncMode) return taskTracker.report(task);
  return new Promise<TaskResult>(resolve => {
    let settled = false;
    const finish = () => {
      if (settled) return; settled = true; clearTimeout(waitTimer); clearInterval(heartbeat); unsubscribe();
      options.requestSignal?.removeEventListener('abort', finish);
      // 断线或超时可能先于轮询，不能再用已失效的 RUNNING 快照答复客户端。
      let result: TaskResult;
      try {
        const current = task.remote && task.result.status === 'RUNNING' ? taskTracker.get(taskId) : task;
        result = current ? taskTracker.report(current)
          : normalizeResult({ status: 'ERROR', executionStatus: 'TASK_NOT_FOUND', errorCode: 'TASK_NOT_FOUND', taskId });
      } catch (error) {
        result = normalizeResult({ status: 'ERROR', executionStatus: 'TASK_READ_FAILED', errorCode: 'TASK_READ_FAILED',
          taskId, errorMessage: String(error), failureStage: 'QUERY' });
      }
      void notifyProgress(result).then(() => resolve(result));
    };
    const observe = (current: TaskRecord | undefined) => {
      if (settled) return;
      if (!current || current.result.status !== 'RUNNING' || current.result.errorCode && current.result.currentPhase === 'STOPPING') { finish(); return; }
      void notifyProgress(current.result);
    };
    const unsubscribe = taskTracker.subscribe(taskId, observe);
    const waitTimer = options.requestWaitTimeoutMs === undefined ? undefined
      : setTimeout(finish, Math.max(1, options.requestWaitTimeoutMs - (Date.now() - task.startedAt)));
    const heartbeat = options.onProgress ? setInterval(() => {
      if (!settled && task.result.status === 'RUNNING') void notifyProgress(taskTracker.report(task), true);
    }, options.progressHeartbeatMs ?? PROGRESS_HEARTBEAT_MS) : undefined;
    options.requestSignal?.addEventListener('abort', finish, { once: true });
    task.completion?.then(finish, finish);
    if (options.requestSignal?.aborted) finish();
    else observe(taskTracker.get(taskId));
  });
}
