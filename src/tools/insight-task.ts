import { z } from 'zod';
import {
  FlomoApiError, FlomoArgumentError, FlomoInsightError, FlomoWriteUnknownError, insightRejection,
} from '../errors.js';
import type { FlomoClient } from '../flomo/client.js';
import { asRecord } from '../flomo/memos.js';
import { v2 } from '../flomo/types.js';
import { verifyOwner, type ToolContext } from './result.js';

const tasks = v2('/memo/insight/tasks');
const taskId = /^[\w=-]{1,256}$/;

function taskIdentifier(value: unknown) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  return typeof value === 'string' && taskId.test(value) ? value : undefined;
}

export const generateInput = z.object({
  template_id: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  from: z.string().date().optional(),
  to: z.string().date().optional(),
  tag: z.string().trim().min(1).optional(),
  keyword: z.string().trim().min(1).optional(),
}).strict();

export async function quota(ctx: ToolContext) {
  const { insightRemaining } = await verifyOwner(ctx);
  if (insightRemaining == null) throw new FlomoInsightError('quota_unavailable', '无法确认洞察剩余额度，未提交生成。');
  return { insight_remaining: insightRemaining };
}

export async function generateInsight(ctx: ToolContext, args: z.infer<typeof generateInput>) {
  const { template_id, from, to, keyword } = args;
  const tag = args.tag?.replace(/^#/, '').trim();
  if (tag === '') throw new FlomoArgumentError('tag 不能为空');
  if (!!from !== !!to || (from && to && from > to)) {
    throw new FlomoArgumentError('from 和 to 需成对提供，起始日不能晚于结束日');
  }
  // The web app uses the template's saved scope on the home screen and
  // explicit query parameters when the user supplies a search range.
  const params = from || tag || keyword
    ? {
      source: 'query', template_id, memo_slugs: [], prompt_version: 'v3',
      begin_at: from ?? '', end_at: to ?? '', tags: tag ? [tag] : [], search_keyword: keyword ?? '',
    }
    : { source: 'query', template_id, entry: 'home', timezone: 'Asia/Shanghai' };
  // Serialize check and submit across local processes sharing this account's DB.
  const lease = ctx.store.tryInsightLock();
  if (!lease) throw new FlomoInsightError('insight_busy', '当前账号正在提交洞察，勿重复提交。');
  try {
    const { insight_remaining } = await quota(ctx);
    if (!insight_remaining) throw new FlomoInsightError('quota_exhausted', '今日洞察额度已用尽，未提交生成。');
    if (!ctx.store.renewInsightLock(lease)) throw new FlomoInsightError('insight_busy', '提交等待时间过长，未生成洞察。');
    const receipt = asRecord(await ctx.client.apiCall('POST', tasks, params));
    const id = taskIdentifier(receipt?.task_id);
    if (!id) throw new FlomoWriteUnknownError();
    return { status: 'submitted', task_id: id, message: '用 flomo_insights 传 task_id 查询结果，勿重复生成。' };
  } finally {
    try {
      ctx.store.releaseInsightLock(lease);
    } catch {
      // A failed cleanup cannot invalidate a receipt. The lease will expire.
    }
  }
}

export async function readInsightTask(client: Pick<FlomoClient, 'apiCall'>, id: string) {
  if (!taskId.test(id)) throw new FlomoArgumentError('无效的 task_id');
  const data = asRecord(await client.apiCall('GET', tasks + '/' + id, { mark_viewed: 'false' }));
  const task = asRecord(data?.task) ?? data;
  if (!task || taskIdentifier(task.task_id) !== id) throw new FlomoApiError('无法确认洞察任务 ID');
  const { status } = task;
  if (status === 'running') return { task_id: id, status };
  if (status === 'failed') {
    const failure = insightRejection(task.error_message ?? task.fail_reason ?? task.message ?? task.error, task.error_code);
    return { task_id: id, status, code: failure?.code ?? 'generation_failed', message: failure?.message ?? '洞察生成失败，请先核对额度和历史。' };
  }
  if (status !== 'completed') throw new FlomoApiError('无法确认洞察进度，请用原 task_id 核对，勿重复生成。');
  const item = asRecord(task.insight) ?? task;
  if ((item.task_id != null && taskIdentifier(item.task_id) !== id)
    || (item.chat_id && task.chat_id && item.chat_id !== task.chat_id)) {
    throw new FlomoApiError('洞察结果与请求的任务不一致');
  }
  const chat = item.chat_id || task.chat_id;
  const content = item.content ?? task.content;
  if (typeof chat !== 'string' || !chat.trim() || typeof content !== 'string' || !content.trim()) {
    throw new FlomoApiError('洞察缺少 chat_id 或正文，请用原 task_id 核对，勿重复生成。');
  }
  return {
    task_id: id, status, chat_id: chat, content,
    title: item.formatted_title ?? task.formatted_title ?? item.title ?? task.title,
    source: item.source ?? task.source, created_at: task.created_at ?? item.created_at,
    template_id: task.template_id ?? item.template_id,
    template_name: task.template_name ?? item.template_name ?? item.template_title,
  };
}
