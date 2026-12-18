import path from 'node:path';
import { z } from 'zod';
import { configManager } from './utils/config-manager.js';
import { canonicalPath, resolveWorkspaceDir, validateWorkspaceSafety, getAgyExecutablePath } from './utils/paths.js';
import { sessionManager } from './utils/session-manager.js';
import { formatCommandLine } from './utils/windows-job.js';

const InputSchema = z.object({
  prompt: z.string().trim().min(1).max(24000), context: z.string().max(20000).optional(), workspaceDir: z.string().min(1).max(32767).refine(path.isAbsolute),
  model: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/).optional(), effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
  analysis: z.boolean().optional(), autoApprove: z.boolean().optional(), readOnly: z.boolean().optional(),
  mode: z.enum(['plan', 'accept-edits']).optional(), conversationId: z.string().min(1).max(256).optional(), asyncMode: z.boolean().optional(),
  debugLog: z.boolean().optional(),
  requestWaitTimeoutMs: z.number().positive().max(86400000).optional(), executionTimeoutMs: z.number().positive().max(86400000).optional(),
  cliPath: z.string().optional(), cliArgsPrefix: z.array(z.string()).optional(),
  requestSignal: z.custom<AbortSignal>(value => value instanceof AbortSignal).optional(), onProgress: z.custom<(revision: number, message: string) => Promise<void>>(value => typeof value === 'function').optional(),
  progressHeartbeatMs: z.number().int().positive().optional()
}).strict();
export type AgyExecuteOptions = z.infer<typeof InputSchema>;

export function buildCliArguments(options: AgyExecuteOptions, workspace: string, model: string, effort: string): string[] {
  const instruction = options.mode === 'plan' ? 'Produce the requested plan; do not apply implementation changes.'
  : options.analysis ? 'Analyze only; do not modify files. Deliver the requested answer, investigation or review findings, rather than an implementation plan unless explicitly requested.'
    : 'Complete only the requested edits.';
  const readOnly = options.readOnly ? ' Read-only mode permits only native reading and search tools. Do not use terminal commands, edits or other tools; report the findings in your answer.' : '';
  const prompt = [options.prompt, options.context ? 'Context:\n' + options.context : '',
  'Execution workspace: ' + workspace + '. ' + instruction + readOnly].filter(Boolean).join('\n\n');
  const args = [...options.cliArgsPrefix ?? [], '-p', prompt, '--output-format', 'stream-json', '--print-timeout', '0',
  '--add-dir', workspace, '--model', model, '--effort', effort, '--mode', options.mode ?? 'accept-edits', '--sandbox'];
  if (options.autoApprove) args.push('--dangerously-skip-permissions');
  // 普通委派保留提示原文；明确选择 plan 时保留 CLI 的规划指令展开。
  if (options.mode !== 'plan') args.push('--disable-slash-commands');
  if (options.conversationId) args.push('--conversation', options.conversationId);
  return args;
}
export function validateCommandLine(executable: string, args: string[], platform = process.platform): void {
  if ([executable, ...args].some(value => value.includes('\0'))) throw new Error('INVALID_ARGUMENT: NUL characters are not supported');
  if (platform === 'win32' && formatCommandLine(executable, args).length > 30000) throw new Error('INPUT_TOO_LARGE: escaped Windows command line exceeds 30000 characters');
}
export type PreparedExecution = ReturnType<typeof prepareExecution>;

export function prepareExecution(input: AgyExecuteOptions) {
  const options = InputSchema.parse(input);
  if (options.requestSignal?.aborted) throw new Error('CANCELLED');
  if (options.readOnly && !options.analysis) throw new Error('INVALID_ARGUMENT: read_only is only available for analysis tasks (antigravity_ask)');
  const source = options.conversationId ? canonicalPath(options.workspaceDir) : resolveWorkspaceDir(options.workspaceDir);
  const session = options.conversationId ? sessionManager.resolve(options.conversationId, source) : undefined;
  const workspace = session?.workspaceDir ?? source;
  for (const directory of new Set([source, workspace])) {
    const safety = validateWorkspaceSafety(directory);
    if (!safety.safe) throw new Error('INVALID_ARGUMENT: ' + safety.reason);
  }
  const config = configManager.getConfig();
  const model = options.model ?? session?.model ?? config.defaultModel;
  const effort = options.effort ?? session?.effort ?? config.defaultEffort;
  options.autoApprove ??= config.defaultAutoApprove ?? true;
  const executable = options.cliPath ?? getAgyExecutablePath();
  const args = buildCliArguments(options, workspace, model, effort);
  validateCommandLine(executable, args);
  return { options, source, workspace, model, effort, args, executable };
}
