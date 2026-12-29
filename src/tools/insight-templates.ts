import { isDeepStrictEqual } from 'node:util';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { FlomoApiError, FlomoArgumentError, FlomoNotFoundError, FlomoWriteUnknownError } from '../errors.js';
import type { FlomoClient } from '../flomo/client.js';
import { asRecord, htmlToText } from '../flomo/memos.js';
import { v1, v2 } from '../flomo/types.js';
import { ownedRecord, runTool, verifyFeature, type AccountReader, type ToolContext } from './result.js';

type Reader = Pick<FlomoClient, 'apiCall'>;
const PAGE_SIZE = 10;
const templateIdSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const nonempty = z.string().regex(/\S/);
const scopeSchema = z.object({
  date_range: z.enum(['all', 'today', 'yesterday', 'this_week', 'last_week', 'this_month', 'last_month',
    'recent_7_days', 'recent_30_days', 'custom']),
  start_date: z.string().date().optional(), end_date: z.string().date().optional(),
  tag_range: z.enum(['all', 'include', 'exclude']), tags: z.array(nonempty),
}).strict();
const input = z.object({
  action: z.enum(['create', 'update']), template_id: templateIdSchema.optional(),
  title: nonempty.optional(), desc: nonempty.optional(), prompt: nonempty.optional(), scope: scopeSchema.partial().optional(),
}).strict();
type Change = z.infer<typeof input>;
type Scope = z.infer<typeof scopeSchema>;

const card = z.object({
  id: templateIdSchema, title: nonempty, desc: z.string().nullish(), category: z.string().nullish(),
}).passthrough();
const groups = z.array(z.object({
  category: z.string().optional(), category_name: z.string().optional(), category_id: z.number().optional(),
  templates: z.array(card),
}));
type Template = { raw: z.infer<typeof card>; category: string; is_custom: boolean | null };
const officialCategories = new Set(['review', 'thinking', 'self_awareness', 'character']);

async function home(ctx: AccountReader) {
  const data = groups.safeParse(await ctx.client.apiCall('GET', v2('/memo/insight/home')));
  if (!data.success) throw new FlomoApiError('无法识别洞察模板目录。');
  const templates = new Map<number, Template>();
  for (const group of data.data) {
    const recent = group.category === 'recent' || group.category_id === -1;
    const featured = group.category === 'featured' || group.category_id === -2;
    const custom = group.category === 'custom' || group.category_id === -3;
    const official = featured || officialCategories.has(group.category ?? '');
    for (const raw of group.templates) {
      if (custom || raw.category === 'custom') ownedRecord(ctx, raw);
      // Keep the display order, but prefer the actual category over recent/featured copies.
      const previous = templates.get(raw.id);
      if (previous && (recent || (featured && previous.is_custom != null))) continue;
      const is_custom = recent || (!custom && !official) ? null : custom;
      if (is_custom != null && ((custom && official) || (raw.category && custom !== (raw.category === 'custom'))
        || (previous?.is_custom != null && previous.is_custom !== custom))) {
        throw new FlomoApiError('洞察模板分类不一致。');
      }
      const category = group.category_name || group.category || raw.category || '';
      templates.set(raw.id, { raw, category, is_custom });
    }
  }
  return templates;
}

function find(templates: Map<number, Template>, templateId: number) {
  const item = templates.get(templateId);
  if (!item) throw new FlomoNotFoundError('未找到该洞察模板。');
  return item;
}

function preview(value: unknown, max: number) {
  const str = htmlToText(value);
  return str.length > max ? str.slice(0, max).replace(/[\uD800-\uDBFF]$/, '') + '…' : str;
}

function describe({ raw, category, is_custom }: Template, full = false) {
  const { id, title, desc, is_web_search, scope_confirmed } = raw;
  return {
    id, title: full ? title : preview(title, 80), desc: full ? desc : preview(desc, 100), category, is_custom,
    scope: scopeSchema.strip().safeParse(raw.scope).data ?? null,
    scope_confirmed: typeof scope_confirmed === 'boolean' ? scope_confirmed : null,
    is_web_search: typeof is_web_search === 'boolean' ? is_web_search : null,
  };
}

function conflicts(data: Record<string, unknown>, expected: Record<string, unknown>) {
  return Object.entries(expected).some(([key, value]) => key in data && !isDeepStrictEqual(data[key], value));
}

async function customPrompt(ctx: AccountReader, raw: Template['raw']) {
  const detail = ownedRecord(ctx, await ctx.client.apiCall('GET', v2('/memo/insight/templates/' + raw.id)));
  if (detail.id !== raw.id || typeof detail.prompt !== 'string' || !detail.prompt.trim()
    || conflicts(detail, { title: raw.title, desc: raw.desc, scope: raw.scope })) {
    throw new FlomoApiError('自定义模板详情不完整或与目录不符，请重新核对。');
  }
  return detail.prompt;
}

async function officialDetails(client: Reader, templateId: number) {
  const data = await client.apiCall('GET', v1('/memo/insight/templates/with_category'));
  if (!Array.isArray(data)) throw new FlomoApiError('无法识别官方洞察模板目录。');
  for (const group of data) {
    const rows = asRecord(group)?.templates;
    if (!Array.isArray(rows)) throw new FlomoApiError('洞察分类缺少模板列表。');
    const row = asRecord(rows.find(r => asRecord(r)?.id === templateId));
    if (row) return {
      topic_tags: z.array(z.string()).safeParse(row.topic_tags).data,
      like_count: z.number().int().safe().nonnegative().safeParse(row.like_count).data,
      prompt: nonempty.safeParse(row.prompt).data,
    };
  }
}

export async function readTemplates(ctx: AccountReader, page: number, templateId?: number) {
  if (!Number.isInteger(page) || page < 1 || page > 100_000) throw new FlomoArgumentError('page 超出范围。');
  if (templateId != null && !templateIdSchema.safeParse(templateId).success) throw new FlomoArgumentError('无效的模板 ID。');
  const templates = await home(ctx);
  if (templateId != null) {
    const item = find(templates, templateId);
    const extra = item.is_custom ? { prompt: await customPrompt(ctx, item.raw) }
      : item.is_custom === false ? await officialDetails(ctx.client, templateId) : undefined;
    return { ...describe(item, true), ...extra };
  }
  const start = (page - 1) * PAGE_SIZE;
  const items = [...templates.values()].slice(start, start + PAGE_SIZE).map(item => describe(item));
  const more = page < 100_000 && start + PAGE_SIZE < templates.size;
  return { items, page, has_more: more, next_page: more ? page + 1 : null, total: templates.size };
}

function validScope({ date_range, start_date, end_date, tag_range, tags }: Partial<Scope>) {
  if (date_range === 'custom' ? !start_date || !end_date || start_date > end_date : start_date || end_date) return false;
  if (!tag_range) return tags === undefined;
  return tag_range === 'all' ? !tags?.length : !!tags?.length;
}

function tagName(tag: string) { return tag.trim().replace(/^#/, '').trim(); }

function validate(args: Change) {
  const { action, template_id, title, desc, prompt, scope: patch } = args;
  if (action === 'create' && (template_id != null || !title || !desc || !prompt)) {
    throw new FlomoArgumentError('新建请提供 title、desc、prompt 且不传 ID。');
  }
  if (action === 'update' && (!template_id || !(title || desc || prompt || patch))) {
    throw new FlomoArgumentError('修改需提供 template_id 和改动字段。');
  }
  if (patch && (!(patch.date_range || patch.tag_range) || !validScope(patch) || patch.tags?.some(tag => !tagName(tag)))) {
    throw new FlomoArgumentError('custom 需提供有效起止日，include 或 exclude 需提供非空 tags。');
  }
}

function mergeScope(original: unknown, patch: Change['scope']) {
  const previous = scopeSchema.safeParse(original).data;
  if (!previous || !validScope(previous)) throw new FlomoApiError('无法确认原模板范围，已停止修改。');
  const next = { ...previous, ...patch };
  if (next.date_range !== 'custom') {
    delete next.start_date;
    delete next.end_date;
  }
  if (patch?.tag_range) next.tags = [...new Set(patch.tags?.map(tagName))];
  return next;
}

async function save(ctx: ToolContext, args: Change) {
  validate(args);
  await verifyFeature(ctx, 'PRO');
  const key = 'insight-template:' + (args.template_id ?? 'new');
  const lease = ctx.store.tryWriteLock(key);
  if (!lease) throw new FlomoArgumentError('正在保存模板，请稍后核对。');
  try {
    const before = await home(ctx);
    const item = args.template_id == null ? undefined : find(before, args.template_id);
    const official = item?.is_custom === false;
    if (item?.is_custom === null || (official && (args.title || args.desc || args.prompt))) {
      throw new FlomoArgumentError('仅可编辑自定义模板的内容，官方模板只能修改范围。');
    }
    const original = item ? item.raw.scope : { date_range: 'all', tag_range: 'all', tags: [] };
    const scope = mergeScope(original, args.scope);
    const prompt = item?.is_custom ? await customPrompt(ctx, item.raw) : undefined;
    const title = args.title ?? item?.raw.title;
    const desc = args.desc ?? item?.raw.desc;
    if (!official && (!title || !desc?.trim())) throw new FlomoApiError('模板标题或说明不完整，已停止保存。');
    const content = { title, desc, prompt: args.prompt ?? prompt, scope };
    if (!ctx.store.renewWriteLock(key, lease)) throw new FlomoArgumentError('保存等待过久，请重新核对模板。');
    const receipt = await ctx.client.saveInsightTemplate(official ? scope : content, args.template_id, official);
    try {
      // A successful PUT may return no data. Only an update has a known ID for the required read-back.
      const result = ownedRecord(ctx, item && receipt == null ? {} : receipt);
      const savedId = templateIdSchema.safeParse('id' in result ? result.id : args.template_id).data;
      if (!savedId || (item ? savedId !== args.template_id : before.has(savedId))
        || conflicts(result, official ? { scope } : content)) throw new FlomoWriteUnknownError();
      const saved = find(await home(ctx), savedId);
      if (saved.is_custom !== (item?.is_custom ?? true) || !isDeepStrictEqual(scope, saved.raw.scope)
        || saved.raw.title !== title || saved.raw.desc !== desc || saved.raw.scope_confirmed !== true
        || (!official && await customPrompt(ctx, saved.raw) !== content.prompt)) {
        throw new FlomoWriteUnknownError();
      }
      return { status: 'confirmed', template_id: savedId, title, scope };
    } catch {
      throw new FlomoWriteUnknownError();
    }
  } finally {
    try { ctx.store.releaseWriteLock(key, lease); } catch { /* The lease expires automatically. */ }
  }
}

export function registerTemplateWrites(server: McpServer, ctx: ToolContext): void {
  server.registerTool('flomo_save_insight_template', {
    description: 'PRO 保存模板，不生成洞察。create 需 title、desc、prompt，默认全部笔记。update 传 template_id 和改动，官方模板仅可改 scope。',
    inputSchema: input, annotations: { readOnlyHint: false, idempotentHint: false },
  }, async args => runTool(() => save(ctx, args)));
}
