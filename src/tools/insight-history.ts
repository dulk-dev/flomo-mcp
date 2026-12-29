import { z } from 'zod';
import { FlomoApiError, FlomoArgumentError, FlomoEmptyError } from '../errors.js';
import { asRecord, htmlToText } from '../flomo/memos.js';
import { v2 } from '../flomo/types.js';
import { insightReferences, taskIdentifier } from './insight-result.js';
import { ownedRecord, type AccountReader } from './result.js';

const MAX_PAGE = 100_000;
const SCAN_PAGES = 15;
const SCAN_SIZE = 50;
type Row = Record<string, unknown>;
const date = z.string().date();

export const historyInput = z.object({
  page: z.number().int().positive().max(MAX_PAGE).optional(),
  from: date.optional(),
  to: date.optional(),
  template_id: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  template_name: z.string().trim().min(1).optional(),
  source: z.enum(['memo', 'query', 'recommended', 'search']).optional(),
  full: z.boolean().optional(),
  chat_id: z.string().trim().min(1).max(256).optional(),
}).strict();

function preview(value: unknown, length: number) {
  const text = htmlToText(value);
  return text.length > length ? text.slice(0, length).replace(/[\uD800-\uDBFF]$/, '') + '…' : text;
}

const text = z.string().nullish();
const metadata = z.object({
  chat_id: z.string().max(256).nullish(), status: z.string().optional(),
  source: text, created_at: text, memo_slug: text, template_id: z.number().int().nullish(),
  template_name: text, template_title: text, title: text, formatted_title: text, description: text,
  is_web_search: z.boolean().nullish(), is_switched: z.union([z.boolean(), z.number().int()]).nullish(),
});

function insight(row: Row, full: boolean) {
  const parsed = metadata.safeParse(row);
  if (!parsed.success) throw new FlomoApiError('无法识别洞察记录');
  const { title, formatted_title, description, template_title, ...fields } = parsed.data;
  const task_id = taskIdentifier(row.task_id);
  const insight_id = taskIdentifier(row.insight_id);
  if (!fields.chat_id?.trim() && !task_id && !insight_id) throw new FlomoApiError('洞察记录缺少 ID');
  const meta = {
    ...fields, task_id, insight_id, template_name: fields.template_name ?? template_title,
    title: full ? title ?? formatted_title : preview(formatted_title ?? title, 80),
  };
  if (fields.status !== undefined && fields.status !== 'completed') return meta;
  const content = [row.content, row.insight_content, asRecord(row.result)?.content]
    .find((value): value is string => typeof value === 'string' && Boolean(value.trim()));
  const references = insightReferences(row);
  if (!full) return { ...meta, preview: preview(content, 100), reference_count: references?.length };
  if (!content) throw new FlomoApiError('洞察历史缺少正文');
  return { ...meta, formatted_title, description, content, references };
}

async function history(ctx: AccountReader, page: number, size: number, source?: string) {
  const data = await ctx.client.apiCall('GET', v2('/memo/insight/history'), {
    page, page_size: size, ...(source && { source }),
  });
  const meta = Array.isArray(data) ? null : ownedRecord(ctx, data);
  const rows: unknown = Array.isArray(data) ? data : meta?.history ?? meta?.items ?? meta?.list;
  if (!Array.isArray(rows)) throw new FlomoApiError('洞察历史响应缺少记录列表');
  const current = meta?.page ?? meta?.current_page;
  if (current != null && current !== page && current !== String(page)) throw new FlomoApiError('洞察历史页码与请求不符');
  const total = typeof meta?.total === 'number' && Number.isSafeInteger(meta.total) && meta.total >= 0 ? meta.total : null;
  const next = meta?.has_more ?? meta?.has_next;
  const limit = meta?.page_size ?? meta?.limit;
  const pageSize = typeof limit === 'number' && limit > 0 ? limit : size;
  const more = typeof next === 'boolean' ? next : total == null ? rows.length === pageSize : page * pageSize < total;
  const items = rows.map(raw => ownedRecord(ctx, raw));
  return { items, total, noMeta: total == null && next == null && current == null, more: items.length > 0 && more };
}

export async function readHistory(ctx: AccountReader, args: z.infer<typeof historyInput>) {
  const parsed = historyInput.safeParse(args);
  if (!parsed.success) throw new FlomoArgumentError('无效的洞察历史查询参数');
  const { chat_id, source, from, to, template_id, template_name, full = false, page = 1 } = parsed.data;
  if (chat_id && (chat_id === '.' || chat_id === '..' || Object.keys(parsed.data).length !== 1)) {
    throw new FlomoArgumentError('请单独提供有效的 chat_id');
  }
  if (from && to && from > to) throw new FlomoArgumentError('开始日期不能晚于结束日期');
  const size = full ? 3 : 10;
  const start = (page - 1) * size;
  const end = page * size;
  function result(rows: Row[], total: number | null, more: boolean, truncated = false) {
    const has_more = more && page < MAX_PAGE;
    return {
      items: rows.map(row => insight(row, full)), page, total, has_more,
      next_page: has_more ? page + 1 : null, truncated: truncated || (more && page === MAX_PAGE),
    };
  }

  if (!chat_id && !from && !to && !template_id && !template_name) {
    const { items, total, more, noMeta } = await history(ctx, page, size, source);
    if (items.length > size) return result(items.slice(start, end), items.length, items.length > end);
    // Legacy responses without pagination metadata may repeat a short first page.
    if (page > 1 && noMeta && items[0]?.chat_id) {
      const first = await history(ctx, 1, size, source);
      if (first.items.length === items.length && first.items[0].chat_id === items[0].chat_id) {
        return result([], items.length, false);
      }
    }
    return result(items, total, more);
  }

  // The API only filters by source. Count one extra match before advertising another page.
  const matches: Row[] = [];
  const seen = new Set<string>();
  let count = 0;
  for (let p = 1; p <= SCAN_PAGES; p++) {
    const { items, more } = await history(ctx, p, SCAN_SIZE, source);
    let repeated = items.length > 0;
    for (const row of items) {
      if (chat_id && row.chat_id === chat_id) return insight(row, true);
      if (typeof row.chat_id === 'string' && row.chat_id) {
        if (seen.has(row.chat_id)) continue;
        seen.add(row.chat_id);
      }
      repeated = false;
      if (chat_id) continue;
      if (template_id && row.template_id !== template_id) continue;
      if (template_name && (row.template_name ?? row.template_title) !== template_name) continue;
      if (from || to) {
        const day = typeof row.created_at === 'string' && date.safeParse(row.created_at.slice(0, 10)).data;
        if (!day || (from && day < from) || (to && day > to)) continue;
      }
      if (++count > start && count <= end) matches.push(row);
    }
    if (repeated) {
      if (chat_id) throw new FlomoApiError('历史分页重复，未能定位洞察。');
      return result(matches, null, count > end, true);
    }
    if (!more) {
      if (chat_id) throw new FlomoEmptyError('未找到对应洞察');
      return result(matches, count, count > end);
    }
    if (count > end) return result(matches, null, true);
  }
  if (chat_id) throw new FlomoApiError('已达到历史查询页数上限，未能定位洞察');
  return result(matches, null, false, true);
}
