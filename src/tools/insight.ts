import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { FlomoArgumentError } from '../errors.js';
import { historyInput, readHistory } from './insight-history.js';
import { readInsightTask, readPerspectives, readTaskList } from './insight-result.js';
import { generateInput, generateInsight, quota } from './insight-task.js';
import { readTemplates } from './insight-templates.js';
import { runTool, type ToolContext } from './result.js';

const schema = historyInput.extend({
  view: z.enum(['history', 'templates', 'quota', 'tasks', 'perspectives']).optional(),
  task_id: z.string().optional(),
  insight_id: z.string().optional(),
});

async function readInsights(ctx: ToolContext, args: z.infer<typeof schema>) {
  const { view, task_id, insight_id, ...history } = args;
  if (task_id != null || view === 'quota' || view === 'tasks') {
    if (Object.keys(args).length !== 1) throw new FlomoArgumentError('额度或任务查询不能与其他参数合用。');
    if (task_id != null) return readInsightTask(ctx, task_id);
    return view === 'quota' ? quota(ctx) : readTaskList(ctx);
  }
  if (view === 'perspectives' || insight_id != null) {
    if (view !== 'perspectives' || !insight_id || Object.keys(history).length) {
      throw new FlomoArgumentError('perspectives 需搭配单条笔记洞察的 insight_id。');
    }
    return readPerspectives(ctx.client, insight_id);
  }
  if (view === 'templates') {
    const { page, template_id, ...extra } = history;
    if (Object.keys(extra).length || (page != null && template_id != null)) {
      throw new FlomoArgumentError('模板仅可传页码或 template_id 之一。');
    }
    return readTemplates(ctx, page ?? 1, template_id);
  }
  return readHistory(ctx, history);
}

export function registerInsights(server: McpServer, ctx: ToolContext): void {
  server.registerTool('flomo_insights', {
    description: '只读洞察。默认历史，full 批读，chat_id 读原文与引用，task_id 查进度。templates 可带 template_id，perspectives 需 insight_id。',
    inputSchema: schema, annotations: { readOnlyHint: true },
  }, async args => runTool(() => readInsights(ctx, args)));
  server.registerTool('flomo_generate_insight', {
    description: 'PRO 生成洞察，耗额度。选 template_id（可筛选）、memo_id、related_to 或整组 search_ref。换视角传 origin_insight_id 和模板。勿重发，用 flomo_insights 查 task_id。',
    inputSchema: generateInput, annotations: { readOnlyHint: false, idempotentHint: false },
  }, async args => runTool(() => generateInsight(ctx, args)));
}
