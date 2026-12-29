import { z } from 'zod/v4';
import { FlomoArgumentError, FlomoInsightError, FlomoWriteUnknownError } from '../errors.js';
import type { ApiParams } from '../flomo/client.js';
import { fetchDetail, requireSlugArg } from '../flomo/memos.js';
import { v2 } from '../flomo/types.js';
import { recommendations } from './get.js';
import { readPerspectives, taskIdentifier } from './insight-result.js';
import { ownedReceipt, requireFeature, verifyOwner, type ToolContext } from './result.js';
import { searchResults } from './semantic.js';

const tag = z.string().trim().min(1);
// Publish the standard formats without repeating Zod's full date and UUID regexes in tools/list.
const day = z.iso.date().meta({ pattern: undefined });
const searchRef = z.guid().meta({ pattern: undefined });
export const generateInput = z.strictObject({
  template_id: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  memo_id: z.string().optional(),
  related_to: z.string().optional(),
  exclude_same_tag: z.boolean().optional(),
  search_ref: searchRef.optional(),
  origin_insight_id: z.string().optional(),
  from: day.optional(),
  to: day.optional(),
  tag: z.union([tag, z.array(tag).min(1)]).optional(),
  keyword: z.string().trim().min(1).optional(),
}).meta({
  // Describe the source rules for clients. validate() also enforces them on direct calls.
  if: { required: ['template_id'] },
  then: {
    properties: { memo_id: false, related_to: false },
    not: { required: ['search_ref', 'origin_insight_id'] },
  },
  else: {
    properties: { origin_insight_id: false },
    oneOf: [{ required: ['memo_id'] }, { required: ['related_to'] }, { required: ['search_ref'] }],
  },
});
type Input = z.infer<typeof generateInput>;

export async function quota(ctx: ToolContext) {
  const { insightRemaining, singleTrial } = await verifyOwner(ctx);
  if (insightRemaining == null && singleTrial == null) {
    throw new FlomoInsightError('quota_unavailable', '无法确认洞察剩余额度，未提交生成。');
  }
  return { insight_remaining: insightRemaining, single_memo_trial: singleTrial };
}

function validate(args: Input) {
  const { template_id, memo_id, related_to, origin_insight_id, search_ref, from, to, keyword } = args;
  const modes = [memo_id, related_to, origin_insight_id, search_ref].filter(v => v != null).length;
  if (modes > 1 || (!modes && !template_id) || (origin_insight_id != null && !template_id)
    || ((memo_id != null || related_to != null) && template_id != null)) {
    throw new FlomoArgumentError('请选择模板、单条、相关、搜索结果或换视角中的一种。换视角需同时给出模板。');
  }
  if (modes && (from || to || args.tag || keyword)) throw new FlomoArgumentError('仅按模板生成时可指定筛选条件。');
  if (args.exclude_same_tag != null && related_to == null) throw new FlomoArgumentError('仅相关洞察可排除同标签。');
  if (memo_id != null) requireSlugArg(memo_id, 'memo_id');
  if (related_to != null) requireSlugArg(related_to, 'related_to');
  if (origin_insight_id != null && !taskIdentifier(origin_insight_id)) throw new FlomoArgumentError('无效的原洞察 ID。');
  if (!!from !== !!to || (from && to && from > to)) {
    throw new FlomoArgumentError('from 和 to 需成对提供，起始日不能晚于结束日');
  }
  const tags = [args.tag ?? []].flat().map(t => t.replace(/^#/, '').trim());
  if (tags.includes('')) throw new FlomoArgumentError('tag 不能为空');
  return [...new Set(tags)];
}

async function parameters(ctx: ToolContext, args: Input, tags: string[]): Promise<ApiParams> {
  const { template_id, memo_id, related_to, search_ref, origin_insight_id, from, to, keyword } = args;
  if (origin_insight_id) {
    const { items } = await readPerspectives(ctx.client, origin_insight_id);
    if (!items.some(t => t.template_id === template_id)) throw new FlomoArgumentError('此视角不适用于原洞察。');
    return { source: 'memo', entry: 'switch', origin_insight_id, template_id };
  }
  if (memo_id) {
    const memo = await fetchDetail(ctx.client, ctx.store.ownerId, memo_id.trim());
    if (memo.deleted_at) throw new FlomoArgumentError('笔记已在回收站。');
    return { source: 'memo', memo_slugs: [memo.slug], template_id: 0 };
  }
  const query = { prompt_version: 'v3', begin_at: from ?? '', end_at: to ?? '', tags, search_keyword: keyword ?? '' };
  if (related_to) {
    const seed = related_to.trim();
    const related = await recommendations(ctx, seed, args.exclude_same_tag);
    if (!related.length) throw new FlomoInsightError('insufficient_memos', '没有可用的相关笔记，未提交生成。');
    return { ...query, source: 'recommended', memo_slugs: [seed, ...related.slice(0, 19).map(item => item.id)] };
  }
  if (search_ref) {
    const { question, hits } = searchResults(ctx, search_ref);
    if (hits.length < 2 || hits.some(hit => ctx.store.read.memo(hit.id)?.deleted_at)) {
      throw new FlomoInsightError('insufficient_memos', '搜索命中不足两条或有笔记已删除，请重新搜索。');
    }
    return { ...query, source: 'search', memo_slugs: hits.map(hit => hit.id), search_keyword: question, template_id: template_id ?? 0 };
  }
  return from || tags.length || keyword
    ? { ...query, source: 'query', template_id, memo_slugs: [] }
    : { source: 'query', template_id, entry: 'home', timezone: 'Asia/Shanghai' };
}

export async function generateInsight(ctx: ToolContext, args: Input) {
  const tags = validate(args);
  const lease = ctx.store.tryInsightLock();
  if (!lease) throw new FlomoInsightError('insight_busy', '当前账号正在提交洞察，勿重复提交。');
  try {
    const user = await verifyOwner(ctx);
    const trial = args.memo_id && user.hasPro === false && user.singleTrial != null;
    requireFeature(user, trial ? 'trial' : args.related_to ? 'related' : 'PRO');
    const left = trial ? user.singleTrial : user.insightRemaining;
    if (left == null) throw new FlomoInsightError('quota_unavailable', '无法确认洞察剩余额度，未提交生成。');
    if (!left) throw new FlomoInsightError('quota_exhausted', '可用洞察额度已用尽，未提交生成。');
    const params = await parameters(ctx, args, tags);
    if (!ctx.store.renewInsightLock(lease)) throw new FlomoInsightError('insight_busy', '提交等待时间过长，未生成洞察。');
    const receipt = await ctx.client.apiCall('POST', v2('/memo/insight/tasks'), params);
    const id = taskIdentifier(ownedReceipt(ctx, receipt).task_id);
    if (!id) throw new FlomoWriteUnknownError();
    return { status: 'submitted', task_id: id, message: '用 flomo_insights 传 task_id 查询结果，勿重复生成。' };
  } finally {
    try {
      ctx.store.releaseInsightLock(lease);
    } catch {
      // The lease will expire. A cleanup failure cannot invalidate a receipt.
    }
  }
}
