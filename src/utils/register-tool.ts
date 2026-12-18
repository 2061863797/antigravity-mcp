import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { CallToolRequestSchema, type CallToolResult, type ServerRequest, type ServerNotification } from '@modelcontextprotocol/sdk/types.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import { failureCode, normalizeResult, quotaFailure, QuotaResultSchema, ResultSchema, TaskSummarySchema,
  type QuotaResult, type TaskResult, type TaskSummary } from './task-result.js';

export * from './task-result.js';

type ToolExtra = RequestHandlerExtra<ServerRequest, ServerNotification>;
const handlers = new WeakMap<McpServer, Map<string, (args: unknown, extra: ToolExtra) => Promise<CallToolResult>>>();
export const StatusResultSchema = z.object({ schemaVersion: z.literal(3), kind: z.enum(['task', 'quota']),
  data: z.union([ResultSchema, TaskSummarySchema, QuotaResultSchema]) }).strict();
export function payloadStatus(kind: 'task' | 'quota', data: TaskResult | TaskSummary | QuotaResult): CallToolResult {
  const value = kind === 'task' ? ('summary' in data ? TaskSummarySchema.parse(data) : ResultSchema.parse(data)) : QuotaResultSchema.parse(data);
  const payload = { schemaVersion: 3 as const, kind, data: value };
  return { isError: value.status !== 'RUNNING' && value.status !== 'SUCCESS' || !!value.errorCode,
    content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
}
export function payloadResult(data: Partial<TaskResult> & Pick<TaskResult, 'status' | 'executionStatus'>): CallToolResult {
  const payload = normalizeResult(data);
  return { isError: payload.status !== 'RUNNING' && payload.status !== 'SUCCESS' || !!payload.errorCode,
    content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
}
export function registerTool<S extends z.ZodRawShape>(server: McpServer, name: string, description: string, shape: S,
  handler: (args: z.output<z.ZodObject<S>>, extra: ToolExtra, raw: unknown) => Promise<CallToolResult>): void {
  const schema = z.object(shape).strict();
  const invoke = async (value: unknown, extra: ToolExtra): Promise<CallToolResult> => {
    const parsed = schema.safeParse(value);
    if (!parsed.success) return toolFailure(name, value, 'INVALID_ARGUMENT', parsed.error.message, 'INPUT');
    try { return await handler(parsed.data, extra, value); }
    catch (error) {
      const code = failureCode(error, 'TOOL_FAILED');
      return toolFailure(name, value, code, String(error), name === 'antigravity_status' || name === 'antigravity_cancel_task' ? 'QUERY' : 'INPUT');
    }
  };
  let tools = handlers.get(server); if (!tools) handlers.set(server, tools = new Map()); tools.set(name, invoke);
  server.registerTool(name, { description, inputSchema: schema, outputSchema: name === 'antigravity_status' ? StatusResultSchema : ResultSchema,
    annotations: { readOnlyHint: name === 'antigravity_status', destructiveHint: name === 'antigravity_code' || name === 'antigravity_ask',
      idempotentHint: name === 'antigravity_status' || name === 'antigravity_cancel_task',
      openWorldHint: name !== 'antigravity_cancel_task' } }, (args, extra) => invoke(args, extra));
}
function toolFailure(name: string, value: unknown, code: string, message: string, stage: TaskResult['failureStage']): CallToolResult {
  const args = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  if (name === 'antigravity_status' && args.task_id === undefined) return payloadStatus('quota', quotaFailure(code, message));
  const result = normalizeResult({ status: 'ERROR', executionStatus: code, errorCode: code, response: message, errorMessage: message,
    failureStage: stage, taskId: typeof args.task_id === 'string' ? args.task_id : null });
  return name === 'antigravity_status' ? payloadStatus('task', result) : payloadResult(result);
}
// 统一参数错误和正常结果的出口，保证文本与 structuredContent 完全一致。
export function installToolDispatcher(server: McpServer): void {
  server.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    if (request.params.task) return toolFailure(request.params.name, request.params.arguments, 'INVALID_ARGUMENT', 'Use async_mode and antigravity_status instead of MCP task augmentation.', 'INPUT');
    const handler = handlers.get(server)?.get(request.params.name);
    return handler ? handler(request.params.arguments ?? {}, extra) : payloadResult({ status: 'ERROR', executionStatus: 'TOOL_NOT_FOUND', errorCode: 'TOOL_NOT_FOUND', response: 'Unknown tool: ' + request.params.name });
  });
}
