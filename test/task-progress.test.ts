import test from 'node:test';
import assert from 'node:assert/strict';
import { TaskProgress } from '../src/utils/task-progress.js';
import { normalizeResult } from '../src/utils/task-result.js';

const initial = () => normalizeResult({ status: 'RUNNING', executionStatus: 'RUNNING', currentPhase: 'PREPARING' });
test('late and completion-only edit names update the phase without overriding STOPPING', () => {
  for (const kind of ['tool_update', 'tool_end'] as const) {
    const tracker = new TaskProgress(), result = initial();
    if (kind === 'tool_update') Object.assign(result, tracker.observe({ kind: 'tool_start', stepId: 'edit' }, result));
    const edit = { kind, tool: 'edit_file', stepId: 'edit' };
    assert.equal(tracker.observe(edit, result).currentPhase, 'CODING');
    assert.equal(tracker.observe(edit, { ...result, currentPhase: 'STOPPING' }).currentPhase, 'STOPPING');
  }
});
test('command text is bounded while exact counts and active tools survive history eviction', () => {
  const tracker = new TaskProgress(), result = initial();
  Object.assign(result, tracker.observe({ kind: 'tool_start', tool: 'view_file', stepId: 'read', file: 'a.ts' }, result));
  for (let i = 1; i <= 1000; i++) Object.assign(result, tracker.observe({
    kind: 'tool_end', tool: 'run_command', stepId: String(i), command: 'cmd-' + i
  }, result));
  assert.equal(result.activeFile, 'a.ts');
  assert.equal(result.recentTools.length, 5);
  assert.equal(result.progress.commandsRun, 1000);
  assert.equal(tracker.commands.size, 20);
  assert(!tracker.commands.has('1'));
  assert.equal(tracker.observe({ kind: 'tool_end', stepId: '1', tool: 'run_command', command: 'cmd-1' }, result).progress?.commandsRun, 1000);
  assert.equal(tracker.observe({ kind: 'tool_end', stepId: 'read', tool: 'view_file' }, result).activeTool, null);
});
