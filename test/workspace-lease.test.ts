import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { testTempRoot } from './helpers/temp-root.js';
import { acquireWorkspaceLease, adoptWorkspaceLease, handoffWorkspaceLease, releaseWorkspaceLease, updateLeaseChild, workspaceLeaseReference, workspaceWindowsJob } from '../src/utils/workspace-lease.js';
import { requireSelfIdentity } from '../src/utils/process-identity.js';
import { TaskTracker, taskTracker } from '../src/utils/task-tracker.js';
import { executeAgy, waitForTask } from '../src/agy-executor.js';
import { runManagedProcess } from '../src/utils/managed-process.js';
import { readTask, saveTask, taskFile, workspaceLeaseDirectory } from '../src/utils/task-store.js';
import { runDoctor } from '../src/utils/doctor.js';

const temp = fs.realpathSync.native(testTempRoot()), root = fs.mkdtempSync(path.join(temp, 'agy-lease-'));
const state = path.join(root, 'state');
process.env.ANTIGRAVITY_MCP_STATE_HOME = state;
const cli = fileURLToPath(new URL('./fixtures/fake-agy.mjs', import.meta.url));
const workspace = () => fs.mkdtempSync(path.join(root, 'project-'));

test.after(() => {
  assert.equal(path.dirname(fs.realpathSync.native(root)), temp);
  fs.rmSync(root, { recursive: true, force: true });
});

test('an interrupted initial write cannot leave a partial guard or lease blocking the next task', () => {
  const source = new URL('../src/utils/workspace-lease.ts', import.meta.url).href;
  for (const stage of ['guard', 'lease']) {
    const directory = workspace(), stateHome = workspace();
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import fs from 'node:fs';
      import { acquireWorkspaceLease } from ${JSON.stringify(source)};
      const write = fs.writeFileSync;
      fs.writeFileSync = (file, data, ...args) => {
        if (typeof data === 'string' && data.includes('"ownerPid"') && data.includes('"children"') === ${stage === 'lease'}) {
          write(file, '{', ...args);
          process.exit(73);
        }
        return write(file, data, ...args);
      };
      acquireWorkspaceLease('interrupted', process.argv[1]);
    `, directory], { env: { ...process.env, ANTIGRAVITY_MCP_STATE_HOME: stateHome }, windowsHide: true, encoding: 'utf8', timeout: 15000 });
    assert.equal(child.status, 73, child.stderr);
    process.env.ANTIGRAVITY_MCP_STATE_HOME = stateHome;
    try {
      // 第一次争用可能只回收已退出的占用者。
      assert(acquireWorkspaceLease('successor', directory) || acquireWorkspaceLease('successor', directory), stage);
    } finally { releaseWorkspaceLease('successor'); process.env.ANTIGRAVITY_MCP_STATE_HOME = state; }
  }
});

test('a slow first guard publication still checks a stale owner before giving up', t => {
  const guard = path.join(workspaceLeaseDirectory(), 'guard'), directory = workspace();
  fs.mkdirSync(path.dirname(guard), { recursive: true });
  fs.writeFileSync(guard, '2147483647', { flag: 'wx' });
  const link = fs.linkSync, now = Date.now;
  let delay = 0;
  t.mock.method(Date, 'now', () => now() + delay);
  t.mock.method(fs, 'linkSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (to === guard) delay = 300;
    link(from, to);
  });
  try {
    assert(acquireWorkspaceLease('slow_disk', directory));
    releaseWorkspaceLease('slow_disk');
    assert(!fs.existsSync(guard));
  } finally { fs.rmSync(guard, { force: true }); }
});

test('a late guard recovery cannot remove the next live owner', t => {
  const leases = path.join(state, '.gemini', 'antigravity-mcp-leases'), guard = path.join(leases, 'guard');
  const exited = 2147483647, current = JSON.stringify({ ownerPid: process.pid });
  fs.mkdirSync(leases, { recursive: true });
  fs.writeFileSync(guard, JSON.stringify({ ownerPid: exited }), { flag: 'wx' });
  const kill = process.kill;
  t.mock.method(process, 'kill', (pid: number, signal?: number | NodeJS.Signals) => {
    // 模拟另一观察者已完成回收，新任务在旧观察者查询 PID 期间占用了同一个名字。
    if (pid === exited && signal === 0) {
      fs.unlinkSync(guard);
      fs.writeFileSync(guard, current, { flag: 'wx' });
    }
    return kill(pid, signal);
  });
  try {
    assert.throws(() => acquireWorkspaceLease('late', workspace()), /LEASE_COORDINATION_BUSY/);
    assert.equal(fs.readFileSync(guard, 'utf8'), current);
  } finally { fs.rmSync(guard, { force: true }); }
});

test('an interrupted guard recovery can itself be reclaimed after the owner exits', () => {
  const leases = path.join(state, '.gemini', 'antigravity-mcp-leases'), guard = path.join(leases, 'guard');
  const directory = workspace();
  fs.mkdirSync(leases, { recursive: true });
  for (const file of [guard, guard + '.recovery']) fs.writeFileSync(file, '2147483647', { flag: 'wx' });
  try {
    assert.equal(acquireWorkspaceLease('reclaim', directory), true);
    assert.equal(fs.existsSync(guard + '.recovery'), false);
    assert.equal(fs.existsSync(guard), false);
  } finally { releaseWorkspaceLease('reclaim'); }
});

test('a damaged existing guard is diagnosed and retained without starting the task', async () => {
  const leases = path.join(state, '.gemini', 'antigravity-mcp-leases'), guard = path.join(leases, 'guard');
  fs.mkdirSync(leases, { recursive: true });
  fs.writeFileSync(guard, '', { flag: 'wx' });
  try {
    const result = await executeAgy({ prompt: 'FIXTURE:{}', workspaceDir: workspace(), cliPath: process.execPath, cliArgsPrefix: [cli] });
    assert.equal(result.errorCode, 'LEASE_RECORD_INVALID');
    assert.equal(result.executionStarted, false);
    assert(result.errorMessage?.includes(guard)); assert.match(result.nextAction ?? '', /租约/);
    assert.equal(fs.readFileSync(guard, 'utf8'), '');
  } finally { fs.unlinkSync(guard); }
});

test('legacy metadata does not invalidate an active workspace lease or block recovery after exit', () => {
  const directory = workspace(), token = crypto.randomUUID();
  const leases = path.join(state, '.gemini', 'antigravity-mcp-leases');
  fs.mkdirSync(leases, { recursive: true });
  const file = path.join(leases, token + '.json');
  const workspaceKey = process.platform === 'win32' ? directory.toLowerCase() : directory;
  const lease = { taskId: 'legacy', token, workspace: workspaceKey, children: [], legacyFlag: true };
  fs.writeFileSync(file, JSON.stringify({ ...lease, ownerPid: process.pid }), { flag: 'wx' });
  try {
    assert.equal(acquireWorkspaceLease('new', directory), false);
    fs.writeFileSync(file, JSON.stringify({ ...lease, ownerPid: 2147483647 }));
    if (process.platform === 'win32') {
      assert.throws(() => acquireWorkspaceLease('new', directory), /PROCESS_TERMINATION_UNCONFIRMED/);
      assert(fs.existsSync(file));
      // The compatibility reader accepts the exact token format a prior dual-lock witness wrote.
      fs.writeFileSync(file, JSON.stringify({ ...lease, ownerPid: 2147483647, fileLockJob: true }));
      fs.writeFileSync(file + '.job-stopped', token);
    }
    assert.equal(acquireWorkspaceLease('new', directory), true);
    assert(!fs.existsSync(file));
    if (process.platform === 'win32') assert.equal(fs.readFileSync(file + '.job-stopped', 'utf8'), token);
  } finally { releaseWorkspaceLease('new'); }
});

test('a malformed lease cannot be reclaimed as if its child list were empty', () => {
  const directory = workspace(), token = crypto.randomUUID(), id = 'incomplete_' + token;
  const leases = path.join(state, '.gemini', 'antigravity-mcp-leases');
  fs.mkdirSync(leases, { recursive: true });
  const file = path.join(leases, token + '.json');
  const workspaceKey = process.platform === 'win32' ? directory.toLowerCase() : directory;
  fs.writeFileSync(file, JSON.stringify({ taskId: id, token, ownerPid: 2147483647, workspace: workspaceKey, children: 'invalid' }));
  try {
    assert.throws(() => acquireWorkspaceLease(id + '_next', directory), /LEASE_RECORD_INVALID/);
    assert(fs.existsSync(file));
  } finally { releaseWorkspaceLease(id + '_next'); fs.rmSync(file, { force: true }); }
});


test('Windows cancellation retry keeps a may-have-started lease until the exact Job receipt', {
  skip: process.platform !== 'win32'
}, async () => {
  const directory = workspace(), id = 'armed-' + crypto.randomUUID(), tracker = new TaskTracker();
  assert(acquireWorkspaceLease(id, directory));
  const task = tracker.create({ taskId: id, workspaceDir: directory }); task.lease = workspaceLeaseReference(id);
  const proof = workspaceWindowsJob(id)!;
  assert.equal(JSON.parse(fs.readFileSync(task.lease.file, 'utf8')).windowsJob, 'unstarted');
  try {
    proof.beforeLaunch();
    assert.equal(JSON.parse(fs.readFileSync(task.lease.file, 'utf8')).windowsJob, 'may-have-started');
    assert.deepEqual(task.childPids, []);
    assert.equal((await tracker.cancel(id))!.result.errorCode, 'PROCESS_TERMINATION_UNCONFIRMED');
    assert.equal((await tracker.cancel(id))!.result.status, 'RUNNING');
    fs.writeFileSync(proof.file, crypto.randomUUID());
    assert.equal((await tracker.cancel(id))!.result.errorCode, 'PROCESS_TERMINATION_UNCONFIRMED');
    assert(fs.existsSync(task.lease.file));
  } finally {
    // Positive Job termination is provided by the Windows integration fixtures; here the receipt is synthetic.
    fs.writeFileSync(proof.file, proof.token);
    assert.equal((await tracker.cancel(id))!.result.status, 'CANCELLED');
  }
  assert(!fs.existsSync(task.lease.file));
  assert(!fs.existsSync(path.dirname(proof.file)), 'retired receipt namespace cannot be reused by a late writer');
  assert(acquireWorkspaceLease('after-' + id, directory));
  releaseWorkspaceLease('after-' + id);
});

test('legitimate handoff, child changes and Windows preparation each publish a new lease generation', () => {
  const directory = workspace(), id = 'generations-' + crypto.randomUUID();
  assert.equal(acquireWorkspaceLease(id, directory), true);
  const reference = workspaceLeaseReference(id);
  const load = () => JSON.parse(fs.readFileSync(reference.file, 'utf8')) as {
    generation: string; children: number[]; windowsJob?: string;
  };
  const original = load();
  try {
    handoffWorkspaceLease(id, process.pid, requireSelfIdentity());
    const handed = load(); assert.notEqual(handed.generation, original.generation);
    adoptWorkspaceLease(id, directory, reference);
    updateLeaseChild(id, process.pid, true, requireSelfIdentity());
    const withChild = load(); assert.notEqual(withChild.generation, handed.generation);
    assert.deepEqual(withChild.children, [process.pid]);
    updateLeaseChild(id, process.pid, false);
    const withoutChild = load(); assert.notEqual(withoutChild.generation, withChild.generation);
    assert.deepEqual(withoutChild.children, []);
    const proof = workspaceWindowsJob(id);
    if (proof) {
      proof.beforeLaunch();
      const prepared = load(); assert.notEqual(prepared.generation, withoutChild.generation);
      assert.equal(prepared.windowsJob, 'may-have-started');
      fs.writeFileSync(proof.file, proof.token); // Simulated platform receipt; no external process was launched.
    }
  } finally { releaseWorkspaceLease(id); }
  assert(!fs.existsSync(reference.file));
});

test('lease updates and release respect occupied coordination and do not consume their pending changes', () => {
  const directory = workspace(), id = 'coordination-' + crypto.randomUUID();
  assert(acquireWorkspaceLease(id, directory));
  const reference = workspaceLeaseReference(id), initial = fs.readFileSync(reference.file, 'utf8');
  const guard = path.join(path.dirname(reference.file), 'guard');
  fs.writeFileSync(guard, JSON.stringify({ ownerPid: process.pid, ownerCreatedAt: requireSelfIdentity(), token: crypto.randomUUID() }), { flag: 'wx' });
  try {
    assert.throws(() => updateLeaseChild(id, process.pid, true), /LEASE_COORDINATION_BUSY/);
    assert.throws(() => releaseWorkspaceLease(id), /LEASE_COORDINATION_BUSY/);
    assert.equal(fs.readFileSync(reference.file, 'utf8'), initial);
  } finally {
    fs.unlinkSync(guard);
    updateLeaseChild(id, process.pid, true); updateLeaseChild(id, process.pid, false); releaseWorkspaceLease(id);
  }
  assert(!fs.existsSync(reference.file));
});

test('operations using an old local view must not overwrite or delete a newer lease generation', () => {
  const directory = workspace(), id = 'verify-generation-' + crypto.randomUUID();
  assert(acquireWorkspaceLease(id, directory));
  const reference = workspaceLeaseReference(id), previous = fs.readFileSync(reference.file, 'utf8');
  // This fixture simulates another observer's later persisted view. It does not start any process.
  const current = JSON.stringify({ ...JSON.parse(previous), generation: crypto.randomUUID() });
  try {
    fs.writeFileSync(reference.file, current);
    assert.throws(() => updateLeaseChild(id, process.pid, true), /WORKSPACE_LEASE_GENERATION_CHANGED/);
    assert.throws(() => releaseWorkspaceLease(id), /WORKSPACE_LEASE_GENERATION_CHANGED/);
    assert.equal(fs.readFileSync(reference.file, 'utf8'), current);
  } finally {
    fs.writeFileSync(reference.file, previous);
    releaseWorkspaceLease(id);
  }
});

test('known Windows launcher creation failure rolls back only its own launch', { skip: process.platform !== 'win32' }, async () => {
  const id = crypto.randomUUID(), directory = workspace();
  assert(acquireWorkspaceLease(id, directory));
  const proof = workspaceWindowsJob(id)!;
  let started = false;
  const result = await runManagedProcess(process.execPath, ['-e', 'process.exit(0)'], {
    cwd: path.join(directory, 'missing'), windowsJob: proof, onSpawn: () => { started = true; }
  });
  assert(!started);
  assert.match(result.error ?? '', /^SPAWN_FAILED/);
  assert(result.stopped);
  releaseWorkspaceLease(id);
  assert(acquireWorkspaceLease('next-' + id, directory));
  releaseWorkspaceLease('next-' + id);
});

test('guard cleanup retries transient errors and recovers a persistent refusal without losing the committed lease', async t => {
  const isolated = workspace(), directory = workspace(), guard = path.join(isolated, '.gemini', 'antigravity-mcp-leases', 'guard');
  process.env.ANTIGRAVITY_MCP_STATE_HOME = isolated;
  const unlink = fs.unlinkSync;
  let failures = 1;
  t.mock.method(fs, 'unlinkSync', (file: fs.PathLike) => {
    if (file === guard && failures-- > 0) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    unlink(file);
  });
  try {
    assert(acquireWorkspaceLease('once', directory));
    assert(!fs.existsSync(guard));
    releaseWorkspaceLease('once');
    failures = Infinity;
    assert(acquireWorkspaceLease('persist', directory));
    assert(fs.existsSync(workspaceLeaseReference('persist').file));
    const doctor = await runDoctor({ cliPath: process.execPath, cliArgsPrefix: [cli], languageMode: () => 'FullLanguage' });
    assert.equal(doctor.checks.find(c => c.name === 'stateDir')?.detail.errorCode, 'LEASE_COORDINATION_BUSY');
    failures = 0;
    releaseWorkspaceLease('persist');
    assert(!fs.existsSync(guard));
    assert(acquireWorkspaceLease('other', workspace()));
    releaseWorkspaceLease('other');
  } finally { process.env.ANTIGRAVITY_MCP_STATE_HOME = state; }
});

test('a guard cleanup retry cannot delete a replacement from another critical section', t => {
  const directory = workspace(), id = crypto.randomUUID(), guard = path.join(workspaceLeaseDirectory(), 'guard');
  const successor = { ownerPid: process.pid, ownerCreatedAt: requireSelfIdentity(), token: crypto.randomUUID() };
  const unlink = fs.unlinkSync;
  let replaced = false;
  t.mock.method(fs, 'unlinkSync', (target: fs.PathLike) => {
    if (target === guard && !replaced) {
      replaced = true;
      fs.writeFileSync(guard, JSON.stringify(successor));
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    }
    unlink(target);
  });
  try {
    assert(acquireWorkspaceLease(id, directory));
    assert.equal(JSON.parse(fs.readFileSync(guard, 'utf8')).token, successor.token);
  } finally { if (fs.existsSync(guard)) unlink(guard); releaseWorkspaceLease(id); }
});

test('an old Windows launch failure cannot disarm a later lease generation', { skip: process.platform !== 'win32' }, () => {
  const directory = workspace(), id = crypto.randomUUID();
  assert(acquireWorkspaceLease(id, directory));
  const proof = workspaceWindowsJob(id)!;
  const failed = proof.beforeLaunch();
  try {
    updateLeaseChild(id, process.pid, true, requireSelfIdentity());
    assert.throws(failed, /WORKSPACE_LEASE_GENERATION_CHANGED/);
    assert.throws(() => releaseWorkspaceLease(id), /PROCESS_TERMINATION_UNCONFIRMED/);
  } finally {
    updateLeaseChild(id, process.pid, false);
    fs.writeFileSync(proof.file, proof.token);
    releaseWorkspaceLease(id);
  }
});

test('dead worker lease failures wake waiters, keep the specific diagnosis and never send a dead worker a cancel request', async () => {
  const id = crypto.randomUUID(), directory = workspace(), token = crypto.randomUUID();
  fs.mkdirSync(workspaceLeaseDirectory(), { recursive: true });
  const file = path.join(workspaceLeaseDirectory(), token + '.json');
  new TaskTracker().create({ taskId: id, workspaceDir: directory });
  const record = readTask(id)!;
  record.lease = { file, token };
  saveTask(record);
  const wait = waitForTask(taskTracker.get(id)!, { prompt: 'observe', workspaceDir: directory, requestWaitTimeoutMs: 2000 });
  try {
    fs.writeFileSync(file, '{');
    record.workerPid = record.ownerPid = 2147483647;
    saveTask(record);
    const result = await wait;
    assert.equal(result.errorCode, 'LEASE_RECORD_INVALID');
    assert.equal(result.currentPhase, 'STOPPING');
    assert.equal(readTask(id)!.result.errorCode, result.errorCode);
    assert.equal((await taskTracker.cancel(id))?.result.errorCode, result.errorCode);
    assert(!fs.existsSync(taskFile(id, 'cancel')));
    assert(!taskTracker['watchers'].has(id));
    assert.throws(() => acquireWorkspaceLease('must-not-skip', directory), /LEASE_RECORD_INVALID/);
  } finally { fs.unlinkSync(file); }
  assert.equal(taskTracker.get(id)?.result.errorCode, 'WORKER_INTERRUPTED');
});

test('dead worker recovery handles case aliases and temporary release failures', async t => {
  const id = crypto.randomUUID(), directory = workspace(), token = crypto.randomUUID();
  fs.mkdirSync(workspaceLeaseDirectory(), { recursive: true });
  const file = path.join(workspaceLeaseDirectory(), token + '.json');
  new TaskTracker().create({ taskId: id, workspaceDir: directory });
  const record = readTask(id)!;
  record.workerPid = record.ownerPid = 2147483647;
  record.lease = { file, token };
  saveTask(record);
  fs.writeFileSync(file, JSON.stringify({ token, taskId: id, ownerPid: record.workerPid, workspace: directory, children: [], windowsJob: 'unstarted' }));
  const unlink = fs.unlinkSync;
  let blocked = true;
  t.mock.method(fs, 'unlinkSync', (target: fs.PathLike) => {
    if (path.resolve(String(target)).toLowerCase() === file.toLowerCase() && blocked) throw new Error('EIO');
    unlink(target);
  });
  if (process.platform === 'win32') process.env.ANTIGRAVITY_MCP_STATE_HOME = state.toUpperCase();
  try {
    assert.equal(taskTracker.get(id)?.result.errorCode, 'LEASE_RELEASE_FAILED');
    assert(fs.existsSync(file));
    blocked = false;
    assert.equal((await taskTracker.cancel(id))?.result.errorCode, 'WORKER_INTERRUPTED');
    assert(!fs.existsSync(file));
  } finally { process.env.ANTIGRAVITY_MCP_STATE_HOME = state; }
});

test('ordinary submission reports unavailable hard links before any model starts', async t => {
  t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error('link not available'), { code: 'EPERM' }); });
  const isolatedState = workspace(), directory = workspace(), starts = path.join(isolatedState, 'starts.log');
  const before = process.env.TEST_MODEL_STARTS;
  process.env.ANTIGRAVITY_MCP_STATE_HOME = isolatedState;
  process.env.TEST_MODEL_STARTS = starts;
  try {
    const result = await executeAgy({ prompt: 'FIXTURE:{}', workspaceDir: directory, cliPath: process.execPath, cliArgsPrefix: [cli] });
    assert.equal(result.errorCode, 'STATE_HARDLINK_UNAVAILABLE');
    assert.equal(result.executionStarted, false);
    assert.match(result.nextAction ?? '', /--doctor/);
    assert(!fs.existsSync(starts));
    assert.deepEqual(fs.readdirSync(path.join(isolatedState, '.gemini', 'antigravity-mcp-leases')), []);
  } finally {
    process.env.ANTIGRAVITY_MCP_STATE_HOME = state;
    if (before === undefined) delete process.env.TEST_MODEL_STARTS; else process.env.TEST_MODEL_STARTS = before;
  }
});
