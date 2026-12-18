import type { CliProgressEvent } from './cli-events.js';
import type { TaskResult } from './task-result.js';

const fileReads = new Set(['read_file', 'view_file', 'view_file_outline', 'view_code_item']);
const edits = new Set(['write_file', 'edit_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content', 'notebook_edit']);

function nextPhase(phase: TaskResult['currentPhase'], event: CliProgressEvent): TaskResult['currentPhase'] {
  if (phase === 'STOPPING') return phase;
  if (event.kind === 'tool_start' && event.tool && edits.has(event.tool)) return 'CODING';
  return phase === 'PREPARING' && event.kind !== 'upstream' ? 'ANALYZING' : phase;
}

// 进度仅依赖本次事件和已有快照，不参与持久化、守卫判定或进程控制。
export class TaskProgress {
  readonly filesRead = new Set<string>();
  readonly commands = new Map<string, string>();
  private readonly steps = new Set<string>();
  private responseStep?: string;

  observe(event: CliProgressEvent, previous: TaskResult): Partial<TaskResult> {
    const currentPhase = nextPhase(previous.currentPhase, event);
    if (event.kind === 'response') {
      const prefix = this.responseStep === event.stepId ? previous.latestText : '';
      this.responseStep = event.stepId;
      const delta = event.textDelta ?? '';
      return { currentPhase, latestText: (prefix + delta).slice(-4000).replace(/^[\uDC00-\uDFFF]/, ''),
        progress: { ...previous.progress, responseChars: previous.progress.responseChars + delta.length } };
    }
    if (!event.stepId || !event.kind.startsWith('tool_')) {
      return event.permissionMode ? { currentPhase, cliPermissionMode: event.permissionMode } : { currentPhase };
    }
    // 名称和参数可能晚于首次 ACTIVE 到达，分别按步骤计数。
    const { stepId, tool = null, file = null, command = null } = event;
    this.steps.add(stepId);
    if (tool === 'run_command' && command) this.commands.set(stepId, command);
    if (tool && file && fileReads.has(tool)) this.filesRead.add(file);
    const recentTools = [...previous.recentTools];
    const index = recentTools.findIndex(item => item.stepId === stepId);
    recentTools[index < 0 ? recentTools.length : index] = { stepId, stepIndex: event.stepIndex ?? null, tool, file, command,
      state: event.kind === 'tool_end' ? 'DONE' : 'ACTIVE', success: event.success ?? null };
    if (recentTools.length > 5) recentTools.shift();
    const active = recentTools.filter(item => item.state === 'ACTIVE').at(-1);
    return { currentPhase, recentTools, lastActivity: { phase: currentPhase, tool, file, command },
      activeTool: active?.tool ?? null, activeFile: active?.file ?? null, recentCommand: active?.command ?? null,
      progress: { ...previous.progress, filesRead: this.filesRead.size, commandsRun: this.commands.size, toolCalls: this.steps.size } };
  }
}
