import { z } from 'zod';

// 对外参数、worker 和历史会话共用的字段规则。各入口自行决定默认值和必填项。
export const prompt = z.string().trim().min(1).max(24000);
export const context = z.string().max(20000).optional();
export const model = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/).optional();
export const effort = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);
export const conversationId = z.string().min(1).max(256);
export const cliMode = z.enum(['accept-edits', 'plan']).optional();
