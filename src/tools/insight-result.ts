import { FlomoApiError, FlomoArgumentError, featureRejection, insightRejection } from '../errors.js';
import type { FlomoClient } from '../flomo/client.js';
import { asRecord, htmlToText, requireSlugArg } from '../flomo/memos.js';
import { v2 } from '../flomo/types.js';
import { ownedRecord, type AccountReader } from './result.js';

type Reader = Pick<FlomoClient, 'apiCall'>;
const tasks = v2('/memo/insight/tasks');

export function taskIdentifier(value: unknown) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  return typeof value === 'string' && /^[\w=-]{1,256}$/.test(value) ? value : undefined;
}

// Reference numbers come from the report, not the order of the candidate memos.
export function insightReferences(raw: Record<string, unknown>) {
  const refs = raw.ref_slugs ?? raw.reference_memos;
  if (!Array.isArray(refs)) return;
  const result: Array<{ id: string; index?: number }> = [];
  for (const ref of refs) {
    const item = asRecord(ref);
    let id: string;
    try { id = requireSlugArg(item?.slug ?? ref); } catch { continue; }
    const index = item?.index_number;
    result.push(typeof index === 'number' && Number.isSafeInteger(index) ? { id, index } : { id });
  }
  return result;
}

function failure(task: Record<string, unknown>) {
  const message = task.error_message ?? task.fail_reason ?? task.message ?? task.error;
  const reason = insightRejection(message, task.error_code) ?? featureRejection(message);
  return { code: reason?.code ?? 'generation_failed', message: reason?.message ?? '洞察生成失败，请先核对额度和历史。' };
}

export async function readInsightTask(ctx: AccountReader, id: string) {
  if (!taskIdentifier(id)) throw new FlomoArgumentError('无效的 task_id');
  const data = ownedRecord(ctx, await ctx.client.apiCall('GET', tasks + '/' + id, { mark_viewed: 'false' }));
  const task = data.task == null ? data : ownedRecord(ctx, data.task);
  if (taskIdentifier(task.task_id) !== id) throw new FlomoApiError('无法确认洞察任务 ID');
  const { status } = task;
  if (status === 'running') return { task_id: id, status };
  if (status === 'failed') return { task_id: id, status, ...failure(task) };
  if (status !== 'completed') throw new FlomoApiError('无法确认洞察进度，请用原 task_id 核对，勿重复生成。');
  const item = task.insight == null ? task : ownedRecord(ctx, task.insight);
  if ((item.task_id != null && taskIdentifier(item.task_id) !== id)
    || (item.chat_id && task.chat_id && item.chat_id !== task.chat_id)
    || (item.insight_id && task.insight_id && item.insight_id !== task.insight_id)) {
    throw new FlomoApiError('洞察结果与请求的任务不一致');
  }
  const chat = item.chat_id || task.chat_id;
  const content = item.content ?? task.content;
  if (typeof chat !== 'string' || !chat.trim() || typeof content !== 'string' || !content.trim()) {
    throw new FlomoApiError('洞察缺少 chat_id 或正文，请用原 task_id 核对，勿重复生成。');
  }
  return {
    task_id: id, status, chat_id: chat, content,
    insight_id: taskIdentifier(item.insight_id ?? task.insight_id),
    references: insightReferences(item) ?? insightReferences(task),
    is_web_search: item.is_web_search ?? task.is_web_search,
    title: item.formatted_title ?? task.formatted_title ?? item.title ?? task.title,
    source: item.source ?? task.source, created_at: task.created_at ?? item.created_at,
    template_id: task.template_id ?? item.template_id,
    template_name: task.template_name ?? item.template_name ?? item.template_title,
  };
}

function taskSummary(task: Record<string, unknown>) {
  const id = taskIdentifier(task.task_id);
  if (!id || !['running', 'failed', 'completed'].includes(String(task.status))) {
    throw new FlomoApiError('无法识别洞察任务状态。');
  }
  return {
    task_id: id, status: task.status, created_at: task.created_at, source: task.source,
    title: htmlToText(task.formatted_title ?? task.title).slice(0, 80),
    template_id: task.template_id, template_name: task.template_name, viewed: task.viewed,
    ...(task.status === 'failed' && failure(task)),
  };
}

export async function readTaskList(ctx: AccountReader) {
  const data = ownedRecord(ctx, await ctx.client.apiCall('GET', tasks + '/status'));
  if (!Array.isArray(data.running_tasks) || !Array.isArray(data.unviewed_tasks)
    || (data.failed_tasks != null && !Array.isArray(data.failed_tasks))) {
    throw new FlomoApiError('无法识别洞察任务列表。');
  }
  const summary = (item: unknown) => taskSummary(ownedRecord(ctx, item));
  return {
    running: data.running_tasks.map(summary), running_limit: data.running_limit,
    unviewed: data.unviewed_tasks.map(summary),
    failed: Array.isArray(data.failed_tasks) ? data.failed_tasks.map(summary) : undefined,
    latest: data.latest_task ? summary(data.latest_task) : null,
  };
}

export async function readPerspectives(client: Reader, id: string) {
  if (!taskIdentifier(id)) throw new FlomoArgumentError('请提供单条笔记洞察的 insight_id。');
  const data = await client.apiCall('GET', v2('/memo/insight/reports/' + id + '/perspectives'));
  const rows = Array.isArray(data) ? data : asRecord(data)?.perspectives ?? asRecord(data)?.templates;
  if (!Array.isArray(rows)) throw new FlomoApiError('无法识别可切换的洞察视角。');
  const items = rows.map(row => {
    const r = asRecord(row);
    const template = r?.id;
    if (typeof template !== 'number' || !Number.isSafeInteger(template) || template < 1 || typeof r?.title !== 'string') {
      throw new FlomoApiError('洞察视角缺少有效模板。');
    }
    return { template_id: template, title: r.title.slice(0, 80), desc: htmlToText(r.desc).slice(0, 100) };
  });
  return { insight_id: id, items };
}
