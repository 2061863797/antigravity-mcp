import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { z } from 'zod';
import { canonicalPath } from './paths.js';
import { publishNewJson, writeJson, readTask, workspaceLeaseDirectory as root, localWorkspaceStateDirectory } from './task-store.js';
import { identityState, requireSelfIdentity } from './process-identity.js';
import { findPidsByEnvTokenSync } from './process-killer.js';
import { hasWindowsJobReceipt, type WindowsJobReceipt } from './windows-job.js';
import { failureCode } from './task-result.js';
import { logger } from './logger.js';

const pidSchema = z.number().int().positive().safe();
const createdAt = z.string().regex(/^[0-9]{1,30}$/);
const ownerSchema = z.object({ ownerPid: pidSchema, ownerCreatedAt: createdAt.optional() }).strict();
const guardSchema = ownerSchema.extend({ token: z.string().uuid().optional() });
const leaseSchema = ownerSchema.extend({
  token: z.string().uuid(), taskId: z.string().min(1), workspace: z.string().refine(path.isAbsolute),
  children: z.array(pidSchema),
  childCreatedAt: z.record(z.string().regex(/^[1-9][0-9]{0,9}$/), createdAt).optional(),
  posixJobToken: z.string().uuid().optional(),
  generation: z.string().uuid().optional(),
  windowsJob: z.enum(['unstarted', 'may-have-started']).optional(),
  windowsReceipt: z.literal('directory').optional(),
  fileLockJob: z.boolean().optional(), // Read old proof metadata without using or removing file locks.
}).strip();
type Lease = z.infer<typeof leaseSchema>;
type LeaseReference = { file: string; token: string };
type Snapshot = { file: string; lease: Lease; bytes: string };
type GuardOwner = Pick<Lease, 'ownerPid' | 'ownerCreatedAt' | 'token'>;
const workspaceKey = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value;
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const owned = new Map<string, Snapshot>();
const overlaps = (a: string, b: string) => a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep);

function invalidRecord(file: string, error: unknown): never {
  if (absent(error)) throw error;
  throw new Error('LEASE_RECORD_INVALID: ' + file + ' (' + String(error) + ')', { cause: error });
}
function readLease(file: string): Snapshot | undefined {
  try {
    const bytes = fs.readFileSync(file, 'utf8');
    const lease = leaseSchema.parse(JSON.parse(bytes));
    if (path.basename(file) !== lease.token + '.json') throw new Error('WORKSPACE_LEASE_BINDING_INVALID');
    return { file, lease, bytes };
  } catch (error) {
    if (absent(error)) return;
    return invalidRecord(file, error);
  }
}
function sameGeneration(expected: Snapshot, actual: Snapshot | undefined): boolean {
  // Byte comparison also covers legacy records with no generation and unknown fields.
  return !!actual && expected.lease.generation === actual.lease.generation && expected.bytes === actual.bytes;
}
function readGuard(file: string) {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    return guardSchema.parse(typeof value === 'number' ? { ownerPid: value } : value);
  } catch (error) { if (absent(error)) return; return invalidRecord(file, error); }
}

const busy = Symbol('workspace-guard-busy');
const rescan = Symbol('workspace-lease-generation-changed');
const pause = new Int32Array(new SharedArrayBuffer(4));
const coordinationBusy = () => new Error('LEASE_COORDINATION_BUSY: 工作区租约正在交接或更新；请查询现有任务，稍后再重试。');
// 只记录本进程已经离开临界区、但未能删除的 guard。每次补偿都重新核对令牌。
const pendingGuards = new Map<string, string>();
function clearGuard(file: string, token: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      if (readGuard(file)?.token === token) fs.unlinkSync(file);
      pendingGuards.delete(file);
      return;
    } catch (error) {
      if (absent(error)) { pendingGuards.delete(file); return; }
      if (attempt === 2) {
        pendingGuards.set(file, token);
        logger.warn('LEASE_COORDINATION_BUSY: 租约操作已结束，等待重试清理协调记录', file, error);
        return;
      }
      Atomics.wait(pause, 0, 0, 10);
    }
  }
}
function attemptGuard<T>(file: string, owner: GuardOwner, action: () => T, tryRepair: boolean, depth = 0): T | typeof busy {
  // 上次清理失败时仍持有原令牌，允许原进程继续完成交接或释放。
  const pending = pendingGuards.get(file);
  const retained = pending && readGuard(file)?.token === pending ? pending : undefined;
  pendingGuards.delete(file);
  if (retained || publishNewJson(file, owner)) {
    try { return action(); }
    finally { clearGuard(file, retained ?? owner.token); }
  }
  if (!tryRepair || depth >= 4) return busy;
  const previous = readGuard(file);
  // Slow OS identity checks occur only while we do NOT own this guard.
  if (!previous || identityState(previous.ownerPid, previous.ownerCreatedAt, undefined, true) !== 'EXITED') return busy;
  // Recovery itself is coordinated by identity, not by expiring a live guard.
  return attemptGuard<typeof busy>(file + '.recovery', owner, (): typeof busy => {
    const current = readGuard(file);
    if (current && current.token === previous.token && current.ownerPid === previous.ownerPid
        && current.ownerCreatedAt === previous.ownerCreatedAt) fs.unlinkSync(file);
    return busy;
  }, true, depth + 1);
}
function coordinate<T>(action: () => T): T {
  const owner = { ownerPid: process.pid, ownerCreatedAt: requireSelfIdentity(), token: crypto.randomUUID() };
  const file = path.join(root(), 'guard');
  const until = Date.now() + 120;
  for (let attempt = 0; attempt < 5; attempt++) {
    // 首次落盘可能已经用完等待预算，仍须至少核对一次占用者的身份。
    const repair = attempt === 1 || (attempt === 2 && Date.now() < until);
    const value = attemptGuard(file, owner, action, repair);
    if (value !== busy) return value;
    // A stale-guard identity check can finish after the budget; still allow one cheap retry.
    if (attempt > 1 && Date.now() >= until) break;
    if (Date.now() < until) Atomics.wait(pause, 0, 0, 8 * (attempt + 1));
  }
  throw coordinationBusy();
}

const receiptDirectory = (file: string) => file + '.windows-job';
function receiptFor(file: string, lease: Lease): WindowsJobReceipt {
  return { file: lease.windowsReceipt === 'directory' ? path.join(receiptDirectory(file), 'stopped') : file + '.job-stopped',
    token: lease.token };
}
function requireWindowsEvidence(file: string, lease: Lease): void {
  if (process.platform !== 'win32' || lease.windowsJob === 'unstarted' && lease.fileLockJob !== true) return;
  if (!hasWindowsJobReceipt(receiptFor(file, lease))) {
    throw new Error('PROCESS_TERMINATION_UNCONFIRMED: 缺少该 Windows Job 的有效停止凭据；保留工作区租约（任务 ' + lease.taskId + '）。');
  }
}
function retireReceipt({ file, lease }: Snapshot): void {
  if (lease.windowsReceipt !== 'directory') return; // Legacy producers may still refer to their old flat receipt.
  const directory = receiptDirectory(file), retired = directory + '.retired-' + crypto.randomUUID();
  try {
    if (!fs.lstatSync(directory).isDirectory()) return;
    // Detach the entire namespace first. Neither writer ever creates it, so a late write
    // cannot recreate the authoritative receipt after this move.
    fs.renameSync(directory, retired);
    for (const entry of fs.readdirSync(retired, { withFileTypes: true })) {
      if (entry.isFile() && /^stopped(?:\.(?:armed|watching|stop|[0-9a-f]{32}\.tmp))?$/.test(entry.name)) {
        fs.unlinkSync(path.join(retired, entry.name));
      }
    }
    fs.rmdirSync(retired);
  } catch { /* A busy handle may leave a harmless retired directory; never remove unknown files or touch a successor. */ }
}
function removeLease(snapshot: Snapshot): void {
  try { fs.unlinkSync(snapshot.file); }
  catch (error) { if (!absent(error)) throw new Error('LEASE_RELEASE_FAILED: ' + String(error), { cause: error }); }
}

function processesTerminated({ file, lease }: Snapshot): boolean {
  if (identityState(lease.ownerPid, lease.ownerCreatedAt, undefined, true) !== 'EXITED'
      || !lease.children.every(pid => identityState(pid, lease.childCreatedAt?.[pid], undefined, true) === 'EXITED')) return false;
  if (process.platform === 'win32') { requireWindowsEvidence(file, lease); return true; }
  if (process.platform !== 'linux') return true;
  try {
    if (lease.posixJobToken) return !findPidsByEnvTokenSync(lease.posixJobToken).length;
    return !readTask(lease.taskId)?.result.executionStarted;
  } catch { return false; } // No verified termination for an unreadable record or detached processes.
}
const stopUnconfirmed = (error: unknown) => error instanceof Error && error.message.startsWith('PROCESS_TERMINATION_UNCONFIRMED:');
// 进程未确认、记录不可读或释放失败都应保留占用，并让状态查询返回可处理的诊断。
export function recoverWorkspaceLease(taskId: string, reference: LeaseReference | null): { code: string; message: string } | undefined {
  if (!reference) return;
  try {
    const observed = readBoundLease(taskId, reference);
    if (!observed) return;
    if (!processesTerminated(observed)) return { code: 'PROCESS_TERMINATION_UNCONFIRMED', message: '租约中的执行进程尚未确认停止。' };
    const recovered = coordinate(() => {
      const current = readBoundLease(taskId, reference);
      if (!current) return true;
      if (!sameGeneration(observed, current)) return false;
      removeLease(current);
      return true;
    });
    if (!recovered) return { code: 'WORKSPACE_LEASE_GENERATION_CHANGED', message: '租约在核验期间发生变化，保留占用。' };
    retireReceipt(observed);
  } catch (error) {
    return { code: failureCode(error, 'LEASE_RELEASE_FAILED'), message: String(error) };
  }
}

const leaseFiles = () => fs.readdirSync(root()).filter(name => name.endsWith('.json')).map(name => path.join(root(), name));
export function checkWorkspaceRecords(): void {
  if (!fs.existsSync(root())) return;
  const guard = path.join(root(), 'guard');
  const held = readGuard(guard);
  if (held) throw new Error('LEASE_COORDINATION_BUSY: ' + guard + ' 当前由 PID ' + held.ownerPid + ' 登记，请稍后复查，勿直接删除。');
  for (const file of leaseFiles()) readLease(file);
}
export function acquireWorkspaceLease(taskId: string, directory: string, posixJobToken?: string): boolean {
  const workspace = workspaceKey(canonicalPath(directory));
  const existing = owned.get(taskId);
  if (existing) {
    if (existing.lease.workspace !== workspace) throw new Error('TASK_WORKSPACE_MISMATCH');
    return true;
  }
  fs.mkdirSync(root(), { recursive: true });
  localWorkspaceStateDirectory(root());
  const owner = { ownerPid: process.pid, ownerCreatedAt: requireSelfIdentity(), token: crypto.randomUUID() };
  const until = Date.now() + 240;
  for (let attempt = 0; attempt < 4; attempt++) {
    const observed = new Map<string, { record: Snapshot; stopped: boolean; error?: unknown }>();
    // PID and Windows Job receipt checks can be slow. This is only a plan, never a release authorization on its own.
    for (const file of leaseFiles()) {
      const record = readLease(file);
      if (!record || !overlaps(workspace, record.lease.workspace)) continue;
      try { observed.set(file, { record, stopped: processesTerminated(record) }); }
      catch (error) {
        if (!stopUnconfirmed(error)) throw error;
        observed.set(file, { record, stopped: false, error });
      }
    }
    const retired: Snapshot[] = [];
    try {
      const result = coordinate(() => {
        const stopped: Snapshot[] = [];
        for (const file of leaseFiles()) {
          const current = readLease(file);
          if (!current || !overlaps(workspace, current.lease.workspace)) continue;
          const plan = observed.get(file);
          if (!plan || !sameGeneration(plan.record, current)) return rescan;
          if (plan.error) throw plan.error;
          if (!plan.stopped) return false;
          stopped.push(current);
        }
        for (const record of stopped) { removeLease(record); retired.push(record); }
        const file = path.join(root(), owner.token + '.json');
        const lease: Lease = { ...owner, taskId, workspace, children: [], childCreatedAt: {}, posixJobToken,
          generation: crypto.randomUUID(), ...(process.platform === 'win32' ? { windowsJob: 'unstarted', windowsReceipt: 'directory' } : {}) };
        if (!publishNewJson(file, lease)) throw new Error('WORKSPACE_LEASE_ALREADY_EXISTS');
        owned.set(taskId, { file, lease, bytes: JSON.stringify(lease) });
        return true;
      });
      if (result !== rescan) return result;
      if (Date.now() >= until) break;
    } finally { for (const record of retired) retireReceipt(record); }
  }
  throw coordinationBusy();
}

function requireCurrentOwned(item: Snapshot): Snapshot {
  if (owned.get(item.lease.taskId) !== item) throw new Error('WORKSPACE_LEASE_BINDING_INVALID');
  const disk = readLease(item.file);
  if (!disk || !sameGeneration(item, disk)) throw new Error('WORKSPACE_LEASE_GENERATION_CHANGED: 保留当前租约，停止本次租约更改。');
  return disk;
}
function changeOwned(item: Snapshot, patch: Partial<Lease>, durable = false): void {
  coordinate(() => {
    const disk = requireCurrentOwned(item);
    const next = { ...disk.lease, ...patch, generation: crypto.randomUUID() };
    writeJson(item.file, next, { durable });
    item.lease = next; item.bytes = JSON.stringify(next);
  });
}
export function updateLeaseChild(taskId: string, pid: number, add: boolean, createdAt?: string): void {
  const item = owned.get(taskId); if (!item) return;
  const childCreatedAt = { ...item.lease.childCreatedAt };
  if (add && createdAt) childCreatedAt[pid] = createdAt;
  if (!add) delete childCreatedAt[pid];
  const children = add ? [...new Set([...item.lease.children, pid])] : item.lease.children.filter(p => p !== pid);
  changeOwned(item, { children, childCreatedAt });
}
export function workspaceWindowsJob(taskId: string): (WindowsJobReceipt & { beforeLaunch: () => () => void }) | undefined {
  if (process.platform !== 'win32') return;
  const item = owned.get(taskId);
  if (!item || item.lease.windowsJob !== 'unstarted' || item.lease.windowsReceipt !== 'directory') {
    throw new Error('WORKSPACE_LEASE_INVALID: Windows launch requires a fresh lease');
  }
  coordinate(() => { requireCurrentOwned(item); fs.mkdirSync(receiptDirectory(item.file)); });
  return { ...receiptFor(item.file, item.lease), beforeLaunch() {
    if (item.lease.windowsJob !== 'unstarted') throw new Error('WORKSPACE_LEASE_BINDING_INVALID');
    // No launcher is spawned before this same-generation transition is durably recorded.
    changeOwned(item, { windowsJob: 'may-have-started' }, true);
    const generation = item.lease.generation;
    // 仅创建方收到明确的 spawn 失败时可撤销；崩溃恢复和取消路径没有此能力。
    return () => {
      if (item.lease.generation !== generation) throw new Error('WORKSPACE_LEASE_GENERATION_CHANGED');
      changeOwned(item, { windowsJob: 'unstarted' }, true);
    };
  } };
}
export function releaseWorkspaceLease(taskId: string): void {
  const item = owned.get(taskId); if (!item) return;
  requireWindowsEvidence(item.file, item.lease);
  const removed = coordinate(() => {
    const disk = readLease(item.file);
    if (disk && !sameGeneration(item, disk)) throw new Error('WORKSPACE_LEASE_GENERATION_CHANGED: 保留当前租约，停止本次租约更改。');
    if (disk) removeLease(disk);
    owned.delete(taskId);
    return disk ?? item;
  });
  retireReceipt(removed);
}
export function workspaceLeaseReference(taskId: string): LeaseReference {
  const item = owned.get(taskId); if (!item) throw new Error('WORKSPACE_LEASE_MISSING');
  return { file: item.file, token: item.lease.token };
}
export function handoffWorkspaceLease(taskId: string, workerPid: number, createdAt?: string): void {
  const item = owned.get(taskId); if (!item || !Number.isSafeInteger(workerPid) || workerPid <= 0) throw new Error('WORKSPACE_LEASE_MISSING');
  if (identityState(workerPid, createdAt, undefined, true) !== 'ALIVE') throw new Error('PROCESS_IDENTITY_UNAVAILABLE: worker identity could not be confirmed');
  changeOwned(item, { ownerPid: workerPid, ownerCreatedAt: createdAt });
  owned.delete(taskId);
}
function readBoundLease(taskId: string, reference: LeaseReference): Snapshot | undefined {
  const file = path.resolve(root(), reference.token + '.json');
  if (path.resolve(reference.file) !== file && !(process.platform === 'win32'
      && workspaceKey(path.resolve(reference.file)) === workspaceKey(file)
      && canonicalPath(path.dirname(reference.file)) === canonicalPath(root()))) throw new Error('WORKSPACE_LEASE_INVALID');
  const record = readLease(file);
  if (record && (record.lease.token !== reference.token || record.lease.taskId !== taskId)) throw new Error('WORKSPACE_LEASE_BINDING_INVALID');
  return record;
}
export function leaseHandedToWorker(taskId: string, reference: LeaseReference): boolean {
  return readBoundLease(taskId, reference)?.lease.ownerPid === process.pid;
}
export function adoptWorkspaceLease(taskId: string, directory: string, reference: LeaseReference): void {
  const observed = readBoundLease(taskId, reference);
  const workspace = workspaceKey(canonicalPath(directory));
  if (!observed || observed.lease.ownerPid !== process.pid || observed.lease.workspace !== workspace
      || identityState(process.pid, observed.lease.ownerCreatedAt) !== 'ALIVE') throw new Error('WORKSPACE_LEASE_BINDING_INVALID');
  coordinate(() => {
    if (!sameGeneration(observed, readBoundLease(taskId, reference))) throw new Error('WORKSPACE_LEASE_BINDING_INVALID');
    owned.set(taskId, observed);
  });
}
