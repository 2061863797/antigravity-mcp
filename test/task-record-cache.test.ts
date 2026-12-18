import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'agy-record-cache-'));
process.env.ANTIGRAVITY_MCP_STATE_HOME = root;
const { TaskTracker } = await import('../src/utils/task-tracker.js');
const { taskFile, pruneTasks, readTask, saveTask, partialFile } = await import('../src/utils/task-store.js');
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

test('remote task records are re-parsed only after the file changes', t => {
  const owner = new TaskTracker(), observer = new TaskTracker();
  const task = owner.create({ taskId: 'task_cache_probe', workspaceDir: root });
  const file = taskFile('task_cache_probe'), read = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, 'readFileSync', ((...args: Parameters<typeof read>) => {
    if (path.resolve(String(args[0])) === file) reads++;
    return read(...args);
  }) as typeof read);
  const first = observer.get('task_cache_probe')!;
  assert.equal(first.remote, true); assert.equal(reads, 1);
  for (let index = 0; index < 5; index++) assert.equal(observer.get('task_cache_probe'), first);
  assert.equal(reads, 1, 'unchanged records must not be read again');
  owner.update(task, { activeTool: 'view_file' }); owner.persist(task, true);
  assert.equal(observer.get('task_cache_probe')!.result.activeTool, 'view_file'); assert.equal(reads, 2);
  fs.unlinkSync(file);
  assert.equal(observer.get('task_cache_probe'), undefined);
});

test('reconnecting after failed final writes and worker exit recovers the verified outcome, including a CLI failure', async t => {
  const rename = fs.renameSync;
  let blocked = true;
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (blocked && String(to).endsWith('.task.json') && JSON.parse(fs.readFileSync(from, 'utf8')).result.status !== 'RUNNING')
      throw new Error('EIO: terminal record unavailable');
    rename(from, to);
  });
  for (const status of ['SUCCESS', 'ERROR'] as const) {
    const id = 'recover_' + status, owner = new TaskTracker();
    const task = owner.create({ taskId: id, workspaceDir: root, response: 'original', cliStatus: 'SUCCESS', usage: { tokens: 17 } });
    fs.writeFileSync(partialFile(id), 'still available');
    blocked = true;
    const errorCode = status === 'ERROR' ? 'READONLY_VIOLATION' : null;
    owner.completeExecution(task, { status, executionStatus: errorCode ?? status, errorCode });
    assert.equal((await owner.cancel(id))?.result.errorCode, 'TASK_SAVE_FAILED');
    assert.equal(fs.readFileSync(partialFile(id), 'utf8'), 'still available');
    const stored = readTask(id)!;
    assert.equal(stored.result.status, 'RUNNING');
    stored.workerPid = stored.ownerPid = 2147483647;
    saveTask(stored);
    blocked = false;
    const restored = new TaskTracker().get(id)!.result;
    assert.equal(restored.status, status);
    assert.equal(restored.errorCode, errorCode);
    assert.equal(restored.response, 'original');
    assert.deepEqual(restored.usage, { tokens: 17 });
    assert.equal(fs.existsSync(partialFile(id)), status === 'ERROR');
    assert.equal(readTask(id)!.pendingOutcome, undefined);
    fs.unlinkSync(taskFile(id));
  }
});

test('history cleanup does not parse records when the total cannot exceed the retention limit', t => {
  const owner = new TaskTracker();
  for (let i = 0; i < 100; i++) {
    const task = owner.create({ taskId: 'history_probe_' + i, workspaceDir: root });
    owner.finish(task, { status: 'SUCCESS', executionStatus: 'SUCCESS', response: 'example' });
  }
  const read = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, 'readFileSync', ((...args: Parameters<typeof read>) => {
    if (String(args[0]).endsWith('.task.json')) reads++;
    return read(...args);
  }) as typeof read);
  pruneTasks();
  assert.equal(reads, 0);
  assert.equal(fs.readdirSync(path.dirname(taskFile('history_probe_0'))).filter(file => file.endsWith('.task.json')).length, 100);
});
