import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { FlomoApiError, FlomoArgumentError } from '../errors.js';
import { v1 } from '../flomo/types.js';
import { ownedRecord, runTool, verifyFeature, type ToolContext } from './result.js';

const PAGE_SIZE = 10;
const MAX_PAGE = 100_000;
const schema = z.object({
  view: z.enum(['status', 'profile', 'context', 'fragments']).optional(),
  page: z.number().int().min(1).max(MAX_PAGE).optional(),
}).strict();

const count = z.number().int().safe().nonnegative().nullish();
const summary = z.object({
  status: z.enum(['none', 'pending', 'loading', 'extracting', 'merging', 'completed', 'failed']),
  memo_count: count, memory_count: count, batch_completed: count, batch_total: count,
});
const fragment = z.object({
  id: z.union([z.number().int().safe(), z.string().trim().min(1).max(256)]),
  content: z.string().min(1),
  kind: z.string().nullish(), type: z.string().nullish(), evidence_count: count,
});

async function archive(ctx: ToolContext, view: 'status' | 'profile' | 'context') {
  const raw = ownedRecord(ctx, await ctx.client.apiCall('GET', v1('/memories/coldstart')));
  const result = summary.safeParse(raw);
  if (!result.success) throw new FlomoApiError('无法识别记忆生成状态。');
  const { status } = result.data;
  if (status !== 'completed') {
    const message = status === 'none' ? '尚未生成记忆档案，可在 flomo 中手动生成。'
      : status === 'failed' ? '记忆生成失败，请在 flomo 中查看。' : '记忆正在生成，请稍后再查。';
    return { ...result.data, message };
  }
  if (view === 'status') return result.data;
  const content = view === 'profile' ? raw.user_md : raw.memory_md;
  if (content != null && typeof content !== 'string') throw new FlomoApiError('无法识别记忆文档。');
  if (!content?.trim()) {
    return { status, view, message: view === 'profile' ? '用户画像暂无内容。' : '记忆文档暂无内容。' };
  }
  return { status, view, content };
}

async function fragments(ctx: ToolContext, page: number) {
  const raw = ownedRecord(ctx, await ctx.client.apiCall('GET', v1('/memories'), { page, page_size: PAGE_SIZE }));
  if (raw.page != null && raw.page !== page && raw.page !== String(page)) {
    throw new FlomoApiError('记忆碎片页码与请求不符。');
  }
  if (!Array.isArray(raw.memories) || raw.memories.length > PAGE_SIZE) {
    throw new FlomoApiError('无法识别记忆碎片列表。');
  }
  const items = raw.memories.map(row => {
    const item = fragment.safeParse(ownedRecord(ctx, row));
    if (!item.success) throw new FlomoApiError('无法识别记忆碎片。');
    return item.data;
  });
  const total = typeof raw.total === 'number' && Number.isSafeInteger(raw.total) && raw.total >= 0 ? raw.total : null;
  const size = typeof raw.page_size === 'number' && Number.isSafeInteger(raw.page_size) && raw.page_size > 0
    ? raw.page_size : PAGE_SIZE;
  const more = typeof raw.has_more === 'boolean' ? raw.has_more
    : total == null ? items.length === size : page * size < total;
  const hasMore = items.length > 0 && page < MAX_PAGE && more;
  return { items, page, total, has_more: hasMore, next_page: hasMore ? page + 1 : null };
}

export function registerMemory(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    'flomo_memory',
    {
      description: 'MAX 只读记忆。默认查状态，可读画像、记忆文档或分页碎片。',
      inputSchema: schema, annotations: { readOnlyHint: true },
    },
    async ({ view = 'status', page }) => runTool(async () => {
      if (page != null && view !== 'fragments') throw new FlomoArgumentError('仅 fragments 支持分页。');
      await verifyFeature(ctx, 'MAX');
      return view === 'fragments' ? fragments(ctx, page ?? 1) : archive(ctx, view);
    }),
  );
}
