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
  const readOnly = { readOnlyHint: true };

  async function local(query: () => object) {
    await sync.ready();
    return store.snapshot(() => ({ ...query(), cache: sync.status() }));
  }

  server.registerTool('flomo_status', {
    description: '账号与缓存同步状态。',
    inputSchema: z.object({}).strict(), annotations: readOnly,
  }, async () => runTool(async () => store.snapshot(() => ({
    account_id: store.ownerId, cache: sync.status(), counts: store.read.counts(),
  }))));

  server.registerTool('flomo_search', {
    description: '本地默认列最近，条件取交集，含子标签和起止日，续页保留条件。PRO 在线语义搜索只传 question，续页只传 cursor，均可带 limit。',
    inputSchema: searchInput.extend({ question: z.string().trim().min(1).max(1000).optional() }),
    annotations: readOnly,
  }, async args => runTool(async () => {
    if (args.question != null || args.cursor?.startsWith('ai.')) return semanticSearch(ctx, args);
    return local(() => store.read.search(args));
  }));

  server.registerTool('flomo_get', {
    description: '默认全文和版本。links 双向引用，transcript 录音原文。仅 related（PRO 推荐）和 history 修订可分页。',
    inputSchema: getInput, annotations: readOnly,
  }, async args => runTool(() => getMemos(ctx, args)));

  server.registerTool('flomo_tags', {
    description: '分页列出标签路径和笔记数。',
    inputSchema: z.object({ keyword: z.string().optional(), page: z.number().int().positive().optional() }).strict(),
    annotations: readOnly,
  }, async args => runTool(() => local(() => store.read.tags(args.keyword, args.page))));

  server.registerTool('flomo_stats', {
    description: '按创建日统计笔记、字数和记录天数。YYYY-MM-DD，分组可分页。',
    inputSchema: statsInput, annotations: readOnly,
  }, async args => runTool(() => local(() => store.read.stats(args))));

  server.registerTool('flomo_review', {
    description: '每日、往年同日或随机回顾。PRO 漫步 walk 可带 id，认知地图 map 可带 page。',
    annotations: readOnly,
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
