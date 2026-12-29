import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  FlomoApiError, FlomoArgumentError, FlomoFeatureError, FlomoNotFoundError, FlomoWriteUnknownError,
} from '../errors.js';
import { parseMemo, requireSlugArg } from '../flomo/memos.js';
import { v1 } from '../flomo/types.js';
import { ownedReceipt, ownedRecord, runTool, verifyOwner, type ToolContext } from './result.js';

const identifier = z.union([z.number().int().min(1).max(Number.MAX_SAFE_INTEGER), z.string().regex(/^[\w=-]{1,256}$/)]);
const idText = identifier.transform(String);
const schema = z.object({
  action: z.enum(['transcribe', 'status', 'polish']),
  memo_id: z.string().optional(),
  file_id: identifier.optional(),
  task_id: identifier.optional(),
}).strict();
type Input = z.infer<typeof schema>;

async function readStatus(ctx: ToolContext, task_id: string) {
  await verifyOwner(ctx);
  const task = ownedRecord(ctx, await ctx.client.apiCall('GET', v1('/voice/file/status/' + task_id)));
  const returned = task.task_id ?? task.taskId;
  if (returned != null && idText.safeParse(returned).data !== task_id) {
    throw new FlomoApiError('转写结果与请求的任务不符。');
  }
  const status = typeof task.status === 'string' ? task.status.toLowerCase() : '';
  if (['queued', 'pending', 'processing', 'running'].includes(status)) return { task_id, status };
  if (status === 'failed') return { task_id, status, message: '转写失败，请在 flomo 中核对。' };
  if (status !== 'completed' || typeof task.text !== 'string' || !task.text.trim()) {
    throw new FlomoApiError('无法确认转写结果，请用原 task_id 核对，勿重复提交。');
  }
  return { task_id, status, text: task.text };
}

async function prepare(ctx: ToolContext, action: 'transcribe' | 'polish', slug: string, fileId: Input['file_id']) {
  const data = ownedRecord(ctx, await ctx.client.apiCall('GET', v1('/memo/' + encodeURIComponent(slug))));
  const memo = parseMemo(data, ctx.store.ownerId, slug);
  if (memo.deleted_at || !Array.isArray(data.files)) throw new FlomoNotFoundError('笔记不可用。');
  const files = data.files.map(row => ownedRecord(ctx, row)).filter(file =>
    file.type === 'recorded' && !file.deleted_at && (fileId == null || String(file.id) === String(fileId)));
  if (!files.length) throw new FlomoNotFoundError('笔记中没有匹配的录音。');
  if (files.length !== 1) throw new FlomoArgumentError('请用 flomo_get 的 transcript 视图核对并指定唯一的 file_id。');
  const { id, url, content } = files[0];
  const file_id = identifier.safeParse(id).data;
  if (file_id == null) throw new FlomoApiError('录音缺少有效的附件 ID。');
  if (action === 'polish') {
    if (typeof content !== 'string' || !content.trim()) {
      throw new FlomoArgumentError('此录音没有已保存的转写原文，无法整理。');
    }
    return { file_id, path: '/recorded/polish/', params: { content: content.trim(), prompt: '' } };
  }
  const file_url = typeof url === 'string' ? url : '';
  const parsed = /^https:\/\/[^/\\\s][^\\\s]*$/i.test(file_url) && URL.parse(file_url);
  if (!parsed || parsed.username || parsed.password) {
    throw new FlomoApiError('录音缺少有效的 HTTPS 地址。');
  }
  return { file_id, path: '/voice/file/submit', params: { file_url, file_id: String(file_id) } };
}

function receipt(ctx: ToolContext, raw: unknown, fileId: string | number) {
  const data = ownedReceipt(ctx, raw);
  if (data.file_id != null && idText.safeParse(data.file_id).data !== String(fileId)) throw new FlomoWriteUnknownError();
  return data;
}

async function voice(ctx: ToolContext, { action, memo_id, file_id: fileId, task_id }: Input) {
  if (action === 'status') {
    if (task_id == null || memo_id != null || fileId != null) throw new FlomoArgumentError('status 仅搭配 task_id。');
    return readStatus(ctx, String(task_id));
  }
  if (task_id != null) throw new FlomoArgumentError('仅 status 支持 task_id。');
  const slug = requireSlugArg(memo_id, 'memo_id');
  if (slug.startsWith('local_')) throw new FlomoArgumentError('请先将笔记同步到 flomo。');
  const user = await verifyOwner(ctx);
  if (action === 'polish' && user.aiEnabled === false) {
    throw new FlomoFeatureError('ai_disabled', '请先在 flomo 设置中开启 AI 功能。');
  }
  const lease = ctx.store.tryWriteLock(slug);
  if (!lease) throw new FlomoArgumentError('正在处理此笔记，勿重复提交。');
  try {
    const { file_id, path, params } = await prepare(ctx, action, slug, fileId);
    if (!ctx.store.renewWriteLock(slug, lease)) throw new FlomoArgumentError('等待时间过长，未提交录音任务。');
    const data = receipt(ctx, await ctx.client.apiCall('POST', v1(path), params), file_id);
    const target = { memo_id: slug, file_id };
    if (action === 'transcribe') {
      const id = idText.safeParse(data.task_id ?? data.taskId).data;
      if (id == null) throw new FlomoWriteUnknownError();
      return { ...target, status: 'submitted', task_id: id, message: '用 status 查询进度，勿重复提交。' };
    }
    const text = [data.output, data.text, data.content, data.result].find(v => typeof v === 'string' && v.trim());
    if (typeof text !== 'string') throw new FlomoWriteUnknownError();
    return { ...target, status: 'completed', text: text.trim() };
  } finally {
    try {
      ctx.store.releaseWriteLock(slug, lease);
    } catch {
      // The lease expires automatically. Preserve the outcome of the single submission.
    }
  }
}

export function registerVoice(server: McpServer, ctx: ToolContext): void {
  server.registerTool('flomo_voice', {
    description: '转写已有录音或整理已存原文，可能耗额度，不写回。传 memo_id，多段需 file_id。status 仅传 task_id。',
    inputSchema: schema, annotations: { readOnlyHint: false, idempotentHint: false },
  }, async args => runTool(() => voice(ctx, args)));
}
