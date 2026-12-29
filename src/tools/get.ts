import { z } from 'zod';
import {
  FlomoApiError, FlomoArgumentError, FlomoAuthError, FlomoNetworkError, FlomoNotFoundError,
} from '../errors.js';
import {
  asRecord, fetchDetail, htmlToText, memoUrl, memoVersion, parseMemo, requireSlugArg,
} from '../flomo/memos.js';
import { type Memo, v1 } from '../flomo/types.js';
import { ownedRecord, verifyFeature, type ToolContext } from './result.js';

export const getInput = z.object({
  ids: z.array(z.string()).min(1).max(10),
  view: z.enum(['full', 'links', 'related', 'history', 'transcript']).optional(),
  page: z.number().int().min(1).max(100_000).optional(),
  exclude_same_tag: z.boolean().optional(),
}).strict();

function full(memo: Memo) {
  return {
    id: memo.slug, content: htmlToText(memo.content), version: memoVersion(memo),
    tags: memo.tags, created_at: memo.created_at, updated_at: memo.updated_at,
    deleted_at: memo.deleted_at ?? undefined, source: memo.source, memo_from: memo.memo_from,
    pin: memo.pin, files: memo.files, url: memoUrl(memo.slug),
  };
}

function list(data: unknown): unknown[] {
  if (!Array.isArray(data)) throw new FlomoApiError('无法识别 flomo 返回的列表');
  return data;
}

function linkedIds(raw: unknown, owner: string) {
  const ids = new Set<string>();
  for (const item of list(raw)) {
    const memo = asRecord(item);
    if (memo?.creator_id != null && String(memo.creator_id) !== owner) throw new FlomoAuthError('引用账号不符');
    if (memo?.deleted_at) continue;
    if (typeof memo?.slug !== 'string') throw new FlomoApiError('引用缺少笔记 ID');
    ids.add(requireSlugArg(memo.slug));
  }
  return [...ids];
}

function history(item: unknown, owner: string) {
  const r = asRecord(item);
  if (r?.creator_id != null && String(r.creator_id) !== owner) throw new FlomoAuthError('修订账号不符');
  if (!r || typeof r.old_value !== 'string' || typeof r.new_value !== 'string') {
    throw new FlomoApiError('无法识别修订记录');
  }
  return { edited_at: r.created_at2 ?? r.created_at, before: htmlToText(r.old_value), after: htmlToText(r.new_value) };
}

export async function recommendations(ctx: ToolContext, id: string, exclude = false) {
  const { client, store } = ctx;
  const seed = store.read.memo(id) ?? await fetchDetail(client, store.ownerId, id);
  if (seed.deleted_at) throw new FlomoNotFoundError('笔记已在回收站。');
  const rows = list(await client.apiCall('GET', v1(`/memo/${encodeURIComponent(id)}/recommended`), {
    type: '1', no_same_tag: exclude ? '1' : '0',
  }));
  const seen = new Set([id]);
  return rows.flatMap(row => {
    const r = asRecord(row);
    const memo = ownedRecord(ctx, r?.memo);
    if (memo.deleted_at) return [];
    if (typeof memo.content !== 'string' || typeof memo.slug !== 'string') throw new FlomoApiError('无法识别推荐笔记');
    const slug = requireSlugArg(memo.slug);
    if (seen.has(slug)) return [];
    seen.add(slug);
    const text = Array.from(htmlToText(memo.content));
    return [{ id: slug, similarity: r?.similarity, snippet: text.slice(0, 96).join('') + (text.length > 96 ? '…' : '') }];
  });
}

export async function walk(ctx: ToolContext, start?: string) {
  const id = start === undefined ? undefined : requireSlugArg(start);
  await verifyFeature(ctx, 'related');
  if (!id) await ctx.sync.ready();
  const first = id ?? ctx.store.read.review('random')[0]?.id;
  if (!first) return { items: [], cache: ctx.sync.status() };
  const items: Array<{ id: string; snippet: string; similarity?: unknown }> = [];
  const origin = ctx.store.read.memo(first) ?? await fetchDetail(ctx.client, ctx.store.ownerId, first);
  if (origin.deleted_at) throw new FlomoNotFoundError('起点笔记已在回收站。');
  items.push({ id: first, snippet: Array.from(htmlToText(origin.content)).slice(0, 96).join('') });
  while (items.length < 4) {
    const next = (await recommendations(ctx, items.at(-1)!.id)).filter(n => !items.some(item => item.id === n.id));
    if (!next.length) break;
    items.push(next[Math.floor(Math.random() * next.length)]);
  }
  return { items, cache: ctx.sync.status() };
}

async function getOne(ctx: ToolContext, id: string, view: string, page: number, exclude?: boolean) {
  const { client, store } = ctx;
  const path = `/memo/${encodeURIComponent(id)}`;
  const owner = store.ownerId;
  const cached = store.read.memo(id);
  if (view === 'full' && cached?.deleted_at) return { ...full(cached), source_data: 'trash_cache' };
  try {
    if (view === 'history' || view === 'related') {
      // Revisions may contain no identity fields. Verify the parent memo first.
      if (view === 'history' && !cached) await fetchDetail(client, owner, id);
      const revisions = view === 'history';
      const rows = revisions
        ? list(await client.apiCall('GET', v1(`${path}/revisions`)))
        : await recommendations(ctx, id, exclude);
      const size = revisions ? 5 : 10;
      const chunk = rows.slice((page - 1) * size, page * size);
      const items = revisions ? chunk.map(row => history(row, owner)) : chunk;
      return { id, items, next_page: rows.length > page * size ? page + 1 : null };
    }
    // Re-read the remote version on explicit get so a concurrent edit can be resolved immediately.
    const data = await client.apiCall('GET', v1(path));
    const memo = parseMemo(data, owner, id);
    if (view === 'full') return full(memo);
    const raw = asRecord(data)!;
    if (view === 'transcript') {
      const recordings = list(raw.files).flatMap((file, i) => {
        if (memo.files[i].type !== 'recorded') return [];
        const { content, deleted_at } = ownedRecord(ctx, file);
        if (deleted_at) return [];
        return [{ file_id: memo.files[i].id, text: typeof content === 'string' && content.trim() ? content : null }];
      });
      return { id, recordings };
    }
    return { id, outgoing: linkedIds(raw.linked_memos, owner), incoming: linkedIds(raw.backlinked_memos, owner) };
  } catch (error) {
    if (error instanceof FlomoAuthError) client.invalidate();
    if (error instanceof FlomoNotFoundError) return { id, error: 'not_found' };
    if (error instanceof FlomoNetworkError && cached && (view === 'full' || view === 'links')) {
      client.assertAuthorized();
      const item = view === 'full' ? full(cached) : store.read.links(id);
      return { ...item, source_data: 'cache', stale: true };
    }
    throw error;
  }
}

export async function getMemos(ctx: ToolContext, args: z.infer<typeof getInput>) {
  const view = args.view ?? 'full';
  if (args.page && view !== 'history' && view !== 'related') {
    throw new FlomoArgumentError('仅 history 和 related 支持分页');
  }
  if (args.exclude_same_tag != null && view !== 'related') throw new FlomoArgumentError('仅 related 支持排除同标签。');
  const ids = [...new Set(args.ids.map(id => requireSlugArg(id)))];
  ctx.client.assertAuthorized();
  if (view === 'related') await verifyFeature(ctx, 'related');
  const items = await Promise.all(ids.map(id => getOne(ctx, id, view, args.page ?? 1, args.exclude_same_tag)));
  return { items, cache: ctx.sync.status() };
}
