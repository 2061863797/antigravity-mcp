import type { CliProgressEvent } from './cli-events.js';
import type { TaskResult } from './task-result.js';

const fileReads = new Set(['read_file', 'view_file', 'view_file_outline', 'view_code_item']);
const edits = new Set(['write_file', 'edit_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content', 'notebook_edit']);

function nextPhase(phase: TaskResult['currentPhase'], event: CliProgressEvent): TaskResult['currentPhase'] {
  if (phase === 'STOPPING') return phase;
  if (event.tool && edits.has(event.tool)) return 'CODING';
  return phase === 'PREPARING' && event.kind !== 'upstream' ? 'ANALYZING' : phase;
}

// 进度仅依赖本次事件和已有快照，不参与持久化、守卫判定或进程控制。
export class TaskProgress {
  readonly filesRead = new Set<string>();
  readonly commands = new Map<string, string>();
  // 每步只保留是否已计为命令。正文只供中断摘要使用。
  private readonly steps = new Map<string, boolean>();
  private readonly active = new Map<string, TaskResult['recentTools'][number]>();
  private commandsRun = 0;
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
    const counted = this.steps.get(stepId);
    if (tool === 'run_command' && command) {
      if (!counted) this.commandsRun++;
      if (!counted || this.commands.has(stepId)) this.commands.set(stepId, command.slice(0, 512));
      if (this.commands.size > 20) this.commands.delete(this.commands.keys().next().value!);
      this.steps.set(stepId, true);
    } else if (counted === undefined) this.steps.set(stepId, false);
    if (tool && file && fileReads.has(tool)) this.filesRead.add(file);
    const recentTools = [...previous.recentTools];
    const index = recentTools.findIndex(item => item.stepId === stepId);
    const item: TaskResult['recentTools'][number] = { stepId, stepIndex: event.stepIndex ?? null, tool, file, command,
      state: event.kind === 'tool_end' ? 'DONE' : 'ACTIVE', success: event.success ?? null };
    recentTools[index < 0 ? recentTools.length : index] = item;
    if (recentTools.length > 5) recentTools.shift();
    if (item.state === 'DONE') this.active.delete(stepId);
    else this.active.set(stepId, item);
    const active = [...this.active.values()].at(-1);
    return { currentPhase, recentTools, lastActivity: { phase: currentPhase, tool, file, command },
      activeTool: active?.tool ?? null, activeFile: active?.file ?? null, recentCommand: active?.command ?? null,
      progress: { ...previous.progress, filesRead: this.filesRead.size, commandsRun: this.commandsRun, toolCalls: this.steps.size } };
  }
}
