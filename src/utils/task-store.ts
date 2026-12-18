import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { z } from 'zod';
import { ResultSchema } from './task-result.js';
import { logger } from './logger.js';

export const stateHome = (): string => {
  const directory = process.env.ANTIGRAVITY_MCP_STATE_HOME ?? os.homedir();
  if (!path.isAbsolute(directory)) throw new Error('INVALID_CONFIG: state home must be absolute');
  return directory;
};
export const taskStateDirectory = () => path.join(stateHome(), '.gemini', 'antigravity-mcp-jobs-v1');
const root = taskStateDirectory;
export const workspaceLeaseDirectory = () => path.join(stateHome(), '.gemini', 'antigravity-mcp-leases');

export function localWorkspaceStateDirectory(directory: string): string {
  const resolved = fs.realpathSync.native(directory);
  if (process.platform === 'win32' && resolved.startsWith('\\\\')) {
    throw new Error('STATE_HARDLINK_UNAVAILABLE: 工作区租约需要本机卷，不支持 Windows 网络路径：' + resolved);
  }
  return resolved;
}
// 仅收尾失败时保存已验证的执行结论。正文和用量仍只在 result 中存一份。
const OutcomeSchema = z.object({ status: z.enum(['SUCCESS', 'ERROR', 'TIMEOUT', 'CANCELLED']),
  executionStatus: z.string(), errorCode: z.string().nullable(), errorMessage: z.string().optional(),
  failureStage: ResultSchema.shape.failureStage.optional() }).strict();
export type TaskOutcome = z.infer<typeof OutcomeSchema>;
const RecordSchema = z.object({ version: z.literal(1), result: ResultSchema, startedAt: z.number().nonnegative(),
  pendingOutcome: OutcomeSchema.optional(),
  childPids: z.array(z.number().int().positive()), ownerPid: z.number().int().positive(), workerPid: z.number().int().positive().nullable(),
  ownerCreatedAt: z.string().regex(/^[0-9]{1,30}$/).optional(), workerCreatedAt: z.string().regex(/^[0-9]{1,30}$/).optional(),
  childCreatedAt: z.record(z.string().regex(/^[1-9][0-9]{0,9}$/), z.string().regex(/^[0-9]{1,30}$/)).optional(),
  posixJobToken: z.string().uuid().optional(),
  token: z.string().uuid(), ready: z.boolean(), heartbeatAt: z.number().nonnegative(),
  lease: z.object({ file: z.string(), token: z.string().uuid() }).nullable() }).strict();
export type StoredTask = z.infer<typeof RecordSchema>;
function taskPath(id: string, suffix: string): string {
  if (!/^[a-zA-Z0-9_-]{1,200}$/.test(id)) throw new Error('INVALID_TASK_ID');
  return path.join(root(), id + '.' + suffix);
}
export const taskFile = (id: string, kind: 'task' | 'launch' | 'cancel' = 'task') => taskPath(id, kind + '.json');
export const partialFile = (id: string) => taskPath(id, 'partial.md');
export const guardLogFile = (id: string) => taskPath(id, 'readonly.log');
export function removeTemporaryOutput(id: string): void {
  for (const file of [partialFile(id), guardLogFile(id)]) {
    try { fs.rmSync(file, { force: true }); }
    catch (error) { logger.warn('Temporary task file cleanup failed:', error); }
  }
}
export const collectedFile = (id: string) => taskPath(id, 'collected');
// 已返回过终态结果的任务跳过 Claude Code 重复唤醒。
export function markCollected(id: string): void {
  try { fs.writeFileSync(collectedFile(id), new Date().toISOString(), { mode: 0o600 }); } catch { /* 标记失败只会多一次唤醒。 */ }
}
export function isCollected(id: string): boolean { return fs.existsSync(collectedFile(id)); }
// 读取部分结论的尾部；文件不存在或不可读时返回 null，不影响任务状态。
export function readPartialTail(id: string, maxChars = 8000): string | null {
  try {
    const file = partialFile(id), size = fs.statSync(file).size, start = Math.max(0, size - maxChars * 4);
    const fd = fs.openSync(file, 'r');
    try {
      const buffer = Buffer.alloc(size - start); fs.readSync(fd, buffer, 0, buffer.length, start);
      const text = buffer.toString('utf8').replace(/^�+/, '').slice(-maxChars).replace(/^[\uDC00-\uDFFF]/, '');
      return text.trim() ? text : null;
    } finally { fs.closeSync(fd); }
  } catch { return null; }
}
// 首次发布租约和工作区协调记录时只能创建新记录。进程中途退出，其他进程最多看到不参与读取的临时文件。
export function publishNewJson(file: string, data: unknown): boolean {
  return publishNewText(file, JSON.stringify(data));
}

export function publishNewText(file: string, text: string): boolean {
  const temporary = path.join(path.dirname(file), crypto.randomUUID() + '.tmp');
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    try { fs.linkSync(temporary, file); return true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw new Error('STATE_HARDLINK_UNAVAILABLE: 无法在状态目录中原子创建硬链接 ' + path.dirname(file) + ' (' + String(error) + ')', { cause: error });
    }
  } finally {
    // 临时文件清理失败不影响已发布的工作区记录。
    try { fs.unlinkSync(temporary); } catch (error) { logger.warn('Temporary workspace record cleanup failed:', error); }
  }
}

export function writeJson(file: string, data: unknown, settings: { durable?: boolean } = {}): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = file + '.' + crypto.randomUUID() + '.tmp';
  try {
    const text = JSON.stringify(data);
    if (settings.durable) {
      const fd = fs.openSync(temporary, 'wx', 0o600);
      try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    } else fs.writeFileSync(temporary, text, { flag: 'wx', mode: 0o600 });
    for (let attempt = 0; ; attempt++) {
      try { fs.renameSync(temporary, file); break; }
      catch (error) {
        if (attempt >= 4 || !['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
  } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
}
export function saveTask(task: StoredTask): void {
  try { writeJson(taskFile(task.result.taskId!), RecordSchema.parse(task)); }
  catch (error) { throw new Error('TASK_SAVE_FAILED: ' + String(error)); }
}
// 记录文件的版本戳；原子替换会改变 inode 和修改时间，未变化时调用方可跳过重新解析。
export function taskStamp(id: string): string | undefined {
  try { const stat = fs.statSync(taskFile(id), { bigint: true }); return stat.ino + ':' + stat.size + ':' + stat.mtimeNs; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error('TASK_READ_FAILED: ' + String(error));
  }
}
export function readTask(id: string): StoredTask | undefined {
  let bytes: string;
  try { bytes = fs.readFileSync(taskFile(id), 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error('TASK_READ_FAILED: ' + String(error));
  }
  try {
    const value = JSON.parse(bytes);
    // 只忽略已移除的历史额度字段，其余未知字段仍按严格记录格式校验。
    if (value?.result && typeof value.result === 'object') delete value.result.quota;
    const record = RecordSchema.parse(value);
    if (record.result.taskId !== id) throw new Error('Task ID mismatch');
    return record;
  } catch { throw new Error('TASK_RECORD_INVALID: ' + taskFile(id)); }
}
export function pruneTasks(): void {
  if (!fs.existsSync(root())) return;
  const filenames = fs.readdirSync(root()).filter(name => name.endsWith('.task.json'));
  if (filenames.length <= 100) return; // There cannot be over 100 completed tasks in this snapshot.
  const completed: { id: string; finished: number }[] = [];
  for (const file of filenames) {
    try {
      const id = file.slice(0, -10), record = readTask(id);
      if (record && record.result.status !== 'RUNNING') completed.push({ id, finished: Date.parse(record.result.lastObservedAt ?? '') || record.startedAt });
    }
    catch { /* 损坏记录保留，不能当作普通缓存删除。 */ }
  }
  completed.sort((left, right) => right.finished - left.finished);
  for (const { id } of completed.slice(100)) {
    for (const file of [taskFile(id), partialFile(id), guardLogFile(id), collectedFile(id)]) {
      try { fs.unlinkSync(file); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
  }
}
const CancelSchema = z.object({ token: z.string().uuid(), requestId: z.string().uuid(), reason: z.enum(['CANCELLED', 'TIMEOUT']) }).strict();
export function requestCancellation(task: StoredTask, reason: 'CANCELLED' | 'TIMEOUT'): void {
  writeJson(taskFile(task.result.taskId!, 'cancel'), { token: task.token, requestId: crypto.randomUUID(), reason });
}
export function readCancellation(task: StoredTask): z.infer<typeof CancelSchema> | undefined {
  try {
    const request = CancelSchema.parse(JSON.parse(fs.readFileSync(taskFile(task.result.taskId!, 'cancel'), 'utf8')));
    if (request.token !== task.token) throw new Error('Token mismatch');
    return request;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error('TASK_CONTROL_INVALID: ' + String(error));
  }
}
export function removeTaskInput(id: string): void {
  for (const kind of ['launch', 'cancel'] as const) {
    try { fs.unlinkSync(taskFile(id, kind)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
}
