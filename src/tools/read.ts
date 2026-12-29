import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { FlomoApiError } from '../errors.js';
import { requireSlugArg } from '../flomo/memos.js';
import { searchInput, statsInput } from '../flomo/queries.js';
import { v1 } from '../flomo/types.js';
import { getInput, getMemos } from './get.js';
import { runTool, type ToolContext } from './result.js';

export function registerReads(server: McpServer, ctx: ToolContext): void {
  const { client, store, sync } = ctx;

  async function local(query: () => object) {
    await sync.ready();
    return store.snapshot(() => ({ ...query(), cache: sync.status() }));
  }

  server.registerTool('flomo_status', {
    description: '查询账号、同步进度和数据完整性。',
    inputSchema: z.object({}).strict(),
  }, async () => runTool(async () => store.snapshot(() => ({
    account_id: store.ownerId, cache: sync.status(), counts: store.read.counts(),
  }))));

  server.registerTool('flomo_search', {
    description: '按正文和标签查笔记，空格分词需全部命中，tag 包含子标签。无词列最近，返回片段。has 所选项须同时满足。创建日 YYYY-MM-DD，含首尾。',
    inputSchema: searchInput,
  }, async args => runTool(() => local(() => store.read.search(args))));

  server.registerTool('flomo_get', {
    description: '批量读全文和版本号。links 查双向引用，related 查语义推荐，history 查修订。后两项可翻页。',
    inputSchema: getInput,
  }, async args => runTool(() => getMemos(ctx, args)));

  server.registerTool('flomo_tags', {
    description: '按名称查标签与笔记数，留空取标签树。',
    inputSchema: z.object({ keyword: z.string().optional(), page: z.number().int().positive().optional() }).strict(),
  }, async args => runTool(() => local(() => store.read.tags(args.keyword, args.page))));

  server.registerTool('flomo_stats', {
    description: '按创建日统计笔记、字数与记录天数。创建日 YYYY-MM-DD，含首尾。',
    inputSchema: statsInput,
  }, async args => runTool(() => local(() => store.read.stats(args))));

  server.registerTool('flomo_review', {
    description: '今日官方回顾、往年同日或随机抽取。',
    inputSchema: z.object({ mode: z.enum(['daily', 'on_this_day', 'random']) }).strict(),
  }, async ({ mode }) => runTool(async () => {
    if (mode !== 'daily') return local(() => ({ items: store.read.review(mode) }));
    const raw = await client.apiCall('GET', v1('/memo/notify_of_today/'), { dau_stat: '1' });
    if (!Array.isArray(raw)) throw new FlomoApiError('无法识别每日回顾列表');
    const ids = raw.map(id => requireSlugArg(id));
    return local(() => store.read.daily(ids));
  }));
}
