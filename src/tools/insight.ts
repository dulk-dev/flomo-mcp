import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { FlomoApiError, FlomoArgumentError, FlomoEmptyError, FlomoNotFoundError } from '../errors.js';
import type { FlomoClient } from '../flomo/client.js';
import { asRecord, htmlToText } from '../flomo/memos.js';
import { v1 } from '../flomo/types.js';
import { generateInput, generateInsight, quota, readInsightTask } from './insight-task.js';
import { runTool, type ToolContext } from './result.js';

const PAGE_SIZE = 10;
const MAX_PAGE = 100_000;
const LOOKUP_PAGES = 15;
const catalog = z.object({
  view: z.enum(['history', 'templates']).optional(),
  chat_id: z.string().optional(),
  page: z.number().int().positive().optional(),
}).strict();
const schema = catalog.extend({
  view: z.enum(['history', 'templates', 'quota']).optional(),
  task_id: z.string().optional(),
});
type Reader = Pick<FlomoClient, 'apiCall'>;

function preview(value: unknown, length = 100): string {
  const text = htmlToText(value);
  return text.length > length ? text.slice(0, length).replace(/[\uD800-\uDBFF]$/, '') + '…' : text;
}

function insight(raw: unknown) {
  const rec = asRecord(raw);
  if (!rec) throw new FlomoApiError('无法识别洞察记录');
  const id = String(rec.chat_id ?? rec.task_id ?? rec.id ?? '').trim();
  const content = [rec.content, rec.insight_content, asRecord(rec.result)?.content]
    .find((value): value is string => typeof value === 'string' && Boolean(value.trim()));
  if (id.length > 256 || (!id && !content)) {
    throw new FlomoApiError('洞察记录缺少必要字段');
  }
  return {
    chat_id: id,
    task_id: String(rec.task_id ?? rec.id ?? id),
    title: String(rec.formatted_title ?? rec.title ?? ''),
    created_at: String(rec.created_at ?? '').slice(0, 32),
    template_id: rec.template_id,
    template_name: rec.template_name ?? rec.template_title,
    source: rec.source,
    memo_slug: rec.memo_slug,
    content: content ?? '',
  };
}

function pageResult<T>(items: T[], page: number, total: number | null, more: boolean) {
  const hasMore = items.length > 0 && page < MAX_PAGE && more;
  return { items, page, total, has_more: hasMore, next_page: hasMore ? page + 1 : null };
}

function localPage<T>(rows: T[], page: number) {
  const start = (page - 1) * PAGE_SIZE;
  return pageResult(rows.slice(start, start + PAGE_SIZE), page, rows.length, start + PAGE_SIZE < rows.length);
}

async function history(client: Reader, page: number, size: number) {
  const data = await client.apiCall('GET', v1('/memo/insight/history'), { page, page_size: size });
  const meta = asRecord(data);
  const rows = Array.isArray(data) ? data : meta?.history ?? meta?.items ?? meta?.list;
  if (!Array.isArray(rows)) throw new FlomoApiError('洞察历史响应缺少记录列表');

  const total = typeof meta?.total === 'number' && meta.total >= 0 ? meta.total : null;
  const next = meta?.has_more ?? meta?.has_next;
  const limit = meta?.page_size ?? meta?.limit;
  const pageSize = typeof limit === 'number' && limit > 0 ? limit : size;
  const more = typeof next === 'boolean' ? next : total == null ? rows.length === pageSize : page * pageSize < total;
  const noMeta = total == null && next == null && meta?.page == null && meta?.current_page == null;
  return { rows, total, noMeta, more: rows.length > 0 && rows.length <= size && more };
}

async function byId(client: Reader, id: string) {
  try {
    const data = await client.apiCall('GET', v1(`/memo/insight/tasks/${encodeURIComponent(id)}`), { mark_viewed: 0 });
    const rec = asRecord(data);
    const item = insight(asRecord(rec?.task) ?? asRecord(rec?.insight) ?? asRecord(rec?.data) ?? data);
    if (item.chat_id && item.chat_id !== id && item.task_id !== id) {
      throw new FlomoApiError('洞察 ID 不匹配');
    }
    if (item.content) return { ...item, chat_id: item.chat_id || id };
  } catch (error) {
    if (!(error instanceof FlomoNotFoundError)) throw error;
  }

  // chat_id and task_id can differ. Never hide authentication or transport failures.
  for (let page = 1; page <= LOOKUP_PAGES; page++) {
    const result = await history(client, page, 50);
    for (const row of result.rows) {
      const item = insight(row);
      if ((item.chat_id === id || item.task_id === id) && item.content) return item;
    }
    if (!result.more) throw new FlomoEmptyError('未找到对应洞察全文');
  }
  throw new FlomoApiError('已达到历史查询页数上限，未能定位洞察');
}

async function templates(client: Reader, page: number) {
  const data = await client.apiCall('GET', v1('/memo/insight/templates/with_category'));
  if (!Array.isArray(data)) throw new FlomoApiError('无法识别洞察模板列表');
  const rows = data.flatMap(category => {
    const group = asRecord(category);
    if (!group || !Array.isArray(group.templates)) throw new FlomoApiError('洞察分类缺少模板列表');
    return group.templates.map((raw: unknown) => {
      const item = asRecord(raw);
      if (!item || (typeof item.id !== 'number' && typeof item.id !== 'string') || String(item.id).length > 256) {
        throw new FlomoApiError('洞察模板缺少有效 ID');
      }
      return {
        id: item.id,
        title: preview(item.title, 80),
        category: preview(group.category_name ?? group.category, 40),
        desc: preview(item.desc),
      };
    });
  });
  return localPage(rows, page);
}

export async function readInsights(client: Reader, args: z.infer<typeof catalog>) {
  if (args.chat_id != null) {
    const id = args.chat_id.trim();
    if (!id || id.length > 256 || id === '.' || id === '..') throw new FlomoArgumentError('无效的 chat_id');
    if (args.view === 'templates' || args.page != null) throw new FlomoArgumentError('chat_id 不能与模板或分页合用');
    return byId(client, id);
  }
  const page = args.page ?? 1;
  if (!Number.isInteger(page) || page < 1 || page > MAX_PAGE) throw new FlomoArgumentError('page 超出范围');
  if (args.view === 'templates') return templates(client, page);
  const { rows, total, noMeta, more } = await history(client, page, PAGE_SIZE);
  // A short, metadata-free response can be a genuine last page or an unpaged list.
  if (page > 1 && noMeta && rows.length && rows.length <= PAGE_SIZE) {
    const first = await history(client, 1, PAGE_SIZE);
    if (first.rows.length === rows.length && insight(first.rows[0]).chat_id === insight(rows[0]).chat_id) {
      return pageResult([], page, rows.length, false);
    }
  }
  const result = rows.length > PAGE_SIZE ? localPage(rows, page) : pageResult(rows, page, total, more);
  return {
    ...result,
    items: result.items.map(row => {
      const { chat_id, title, created_at, content, template_id, template_name, source } = insight(row);
      const task = asRecord(row)?.task_id;
      return {
        chat_id, task_id: task ? String(task) : undefined, title: preview(title, 80), created_at,
        preview: preview(content), template_id, template_name, source,
      };
    }),
  };
}

export function registerInsights(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    'flomo_insights',
    {
      description: '只读洞察历史、模板或今日剩余额度。单传 chat_id 读全文，单传 task_id 查生成进度和原文。',
      inputSchema: schema, annotations: { readOnlyHint: true },
    },
    async args => runTool(async () => {
      const { view, task_id, chat_id, page } = args;
      if (view === 'quota' || task_id != null) {
        if (Object.keys(args).length !== 1) throw new FlomoArgumentError('额度或任务查询不能与其他参数合用');
        return task_id != null ? readInsightTask(ctx.client, task_id) : quota(ctx);
      }
      return readInsights(ctx.client, { view, chat_id, page });
    }),
  );
  server.registerTool(
    'flomo_generate_insight',
    {
      description: '按模板生成 flomo AI 洞察，消耗额度。可指定日期范围（from、to 同传）、标签或关键词。只提交一次，用 flomo_insights 查 task_id。',
      inputSchema: generateInput, annotations: { readOnlyHint: false, idempotentHint: false },
    },
    async args => runTool(() => generateInsight(ctx, args)),
  );
}
