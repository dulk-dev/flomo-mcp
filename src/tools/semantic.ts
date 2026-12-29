import { randomUUID } from 'node:crypto';
import { FlomoArgumentError, FlomoAuthError } from '../errors.js';
import { searchOnline } from '../flomo/ai-search.js';
import type { MemoStore } from '../flomo/store.js';
import { verifyFeature, type ToolContext } from './result.js';

type Results = {
  question: string; hits: Awaited<ReturnType<typeof searchOnline>>; expires: number; timer: NodeJS.Timeout;
};

// Never re-run an AI search to paginate or generate from it. Store IDs in this account's process only.
const searches = new WeakMap<MemoStore, Map<string, Results>>();
const TTL = 10 * 60_000;

function remember(ctx: ToolContext, question: string, hits: Results['hits']) {
  let entries = searches.get(ctx.store);
  if (!entries) searches.set(ctx.store, entries = new Map());
  if (entries.size >= 10) {
    const [key, oldest] = entries.entries().next().value!;
    clearTimeout(oldest.timer);
    entries.delete(key);
  }
  const ref = randomUUID();
  const timer = setTimeout(() => entries.delete(ref), TTL).unref();
  entries.set(ref, { question, hits, expires: Date.now() + TTL, timer });
  return ref;
}

export function searchResults(ctx: ToolContext, ref: string) {
  ctx.client.assertAuthorized();
  const entry = searches.get(ctx.store)?.get(ref);
  if (!entry || entry.expires <= Date.now()) {
    throw new FlomoArgumentError('AI 搜索结果已过期或不属于此会话，请重新搜索。');
  }
  return entry;
}

export async function semanticSearch(ctx: ToolContext, args: { question?: string; cursor?: string; limit?: number }) {
  const { question, limit = 10, cursor } = args;
  if (Object.keys(args).some(k => !['question', 'cursor', 'limit'].includes(k)) || (question != null && cursor != null)) {
    throw new FlomoArgumentError('AI 搜索仅支持单传 question 或后续 cursor，可带 limit。');
  }
  let ref: string;
  let offset = 0;
  if (question != null) {
    await verifyFeature(ctx, 'PRO');
    let hits: Results['hits'];
    try {
      hits = await searchOnline(ctx.client, question);
    } catch (error) {
      if (error instanceof FlomoAuthError) ctx.client.invalidate();
      throw error;
    }
    ctx.client.assertAuthorized();
    ref = remember(ctx, question, hits);
  } else {
    const parts = /^ai\.([\da-f-]{36})\.(\d{1,4})$/.exec(cursor ?? '');
    if (!parts) throw new FlomoArgumentError('AI 搜索游标无效。');
    ref = parts[1];
    offset = Number(parts[2]);
  }

  await ctx.sync.ready();
  const { hits } = searchResults(ctx, ref);
  const slice = hits.slice(offset, offset + limit);
  const rows = ctx.store.read.daily(slice.map(row => row.id)).items;
  const items = slice.map(hit => {
    const memo = rows.find(row => row.id === hit.id);
    return memo ? { ...hit, ...memo } : { ...hit, missing: true };
  });
  return {
    items, total: hits.length, search_ref: hits.length >= 2 ? ref : undefined,
    next_cursor: offset + limit < hits.length ? 'ai.' + ref + '.' + (offset + limit) : null,
    cache: ctx.sync.status(),
  };
}
