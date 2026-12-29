import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { FlomoApiError, FlomoArgumentError } from '../errors.js';
import { requireSlugArg } from '../flomo/memos.js';
import { searchInput, statsInput } from '../flomo/queries.js';
import { v1 } from '../flomo/types.js';
import { getInput, getMemos, walk } from './get.js';
import { readCognitiveMap } from './cognitive-map.js';
import { semanticSearch } from './semantic.js';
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
    description: '关键词和 has 条件均需命中，tag 含子标签，创建日含首尾。无词列最近。单传 question 在线 AI 搜索（PRO），用 cursor 续页。',
    inputSchema: searchInput.extend({ question: z.string().trim().min(1).max(1000).optional() }),
  }, async args => runTool(async () => {
    if (args.question != null || args.cursor?.startsWith('ai.')) return semanticSearch(ctx, args);
    return local(() => store.read.search(args));
  }));

  server.registerTool('flomo_get', {
    description: '批量读全文和版本。links 查双向引用，transcript 读录音原文。related 语义推荐（PRO）和 history 修订可翻页。',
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
    description: '每日回顾、往年同日或随机抽取。PRO 可用 walk 沿推荐漫步（id 起点）、map 读认知地图。',
    inputSchema: z.object({
      mode: z.enum(['daily', 'on_this_day', 'random', 'walk', 'map']),
      id: z.string().optional(), page: z.number().int().positive().optional(),
    }).strict(),
  }, async ({ mode, id, page }) => runTool(async () => {
    if (id != null && mode !== 'walk') throw new FlomoArgumentError('仅 walk 可指定起点。');
    if (page != null && mode !== 'map') throw new FlomoArgumentError('仅 map 支持分页。');
    if (mode === 'walk') return walk(ctx, id);
    if (mode === 'map') return readCognitiveMap(ctx, page ?? 1);
    if (mode !== 'daily') return local(() => ({ items: store.read.review(mode) }));
    const raw = await client.apiCall('GET', v1('/memo/notify_of_today/'), { dau_stat: '1' });
    if (!Array.isArray(raw)) throw new FlomoApiError('无法识别每日回顾列表');
    const ids = raw.map(id => requireSlugArg(id));
    return local(() => store.read.daily(ids));
  }));
}
