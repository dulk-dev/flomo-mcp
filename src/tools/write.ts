import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { FlomoApiError, FlomoArgumentError, FlomoAuthError, FlomoWriteUnknownError } from '../errors.js';
import { getTz, type ApiParams } from '../flomo/client.js';
import {
  asRecord, fetchDetail, memoUrl, memoVersion, nowEpoch, parseDateArg, requireSlugArg, textToHtml, toEpochSeconds,
} from '../flomo/memos.js';
import { v1, v2, type Memo } from '../flomo/types.js';
import { runTool, type ToolContext } from './result.js';

const createInput = z.object({
  content: z.string().min(1),
  quote: z.string().optional(),
  created_at: z.string().optional(),
}).strict();

const updateInput = z.object({
  id: z.string(),
  version: z.string().min(1),
  action: z.enum(['append', 'replace', 'set_created_at']),
  value: z.string().min(1),
}).strict();

async function verifyOwner({ client, store }: ToolContext) {
  const user = await client.verifyIdentity();
  if (user.id !== store.ownerId) {
    client.invalidate();
    throw new FlomoAuthError('账号已变更，请重新连接。');
  }
}

async function activeDetail({ client, store }: ToolContext, id: string) {
  const memo = await fetchDetail(client, store.ownerId, id);
  if (memo.deleted_at) throw new FlomoArgumentError('目标笔记已在回收站。');
  return memo;
}

function fileIds(memo: Memo) {
  return memo.files.map(({ id }) => {
    if (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) return id;
    if (typeof id === 'string' && /^\S+$/.test(id)) return id;
    throw new FlomoApiError('原笔记的附件 ID 不完整，已停止编辑。');
  });
}

function markStale({ store }: ToolContext, id?: string, previous?: string) {
  try {
    store.invalidate(id, previous);
  } catch {
    // A second disk error must not change the outcome of the remote request.
  }
}

type Edit = { id: string; field: 'content' | 'created_at'; lease: string; previous?: string };

function receiptId(ctx: ToolContext, receipt: unknown, edit?: Edit) {
  const data = asRecord(receipt);
  if (data?.creator_id != null && String(data.creator_id) !== ctx.store.ownerId) {
    ctx.client.invalidate();
    throw new FlomoWriteUnknownError('回执账号不匹配，请核对远端笔记。');
  }
  if (edit) {
    // Only the date endpoint may acknowledge success without returning the memo.
    if (data?.slug === edit.id || (edit.field === 'created_at' && data?.slug == null)) return edit.id;
    throw new FlomoWriteUnknownError('编辑回执未确认目标笔记。');
  }
  try {
    return requireSlugArg(data?.slug);
  } catch {
    throw new FlomoWriteUnknownError('创建回执缺少有效 ID。');
  }
}

async function submit(ctx: ToolContext, url: string, payload: ApiParams, edit?: Edit) {
  const { client, store } = ctx;
  client.assertAuthorized();
  let id: string;
  try {
    const receipt = await client.apiCall(edit ? 'PUT' : 'POST', url, payload);
    id = receiptId(ctx, receipt, edit);
  } catch (error) {
    if (error instanceof FlomoWriteUnknownError) markStale(ctx, edit?.id, edit?.previous);
    throw error;
  }

  const confirmed = { status: 'confirmed', id, url: memoUrl(id) };
  const pending = () => {
    markStale(ctx, id, edit?.previous);
    return { ...confirmed, cache: 'pending', warning: '云端已确认写入，本地缓存待同步，请勿重复提交。' };
  };
  try {
    // Write receipts can omit files and links. Only cache complete details.
    const memo = await fetchDetail(client, store.ownerId, id);
    client.assertAuthorized();
    if (edit && (memo[edit.field] !== payload[edit.field] || !store.renewWriteLock(id, edit.lease))) return pending();
    store.saveConfirmed(memo);
    return { ...confirmed, cache: 'updated', version: memoVersion(memo) };
  } catch {
    return pending();
  }
}

async function createMemo(ctx: ToolContext, args: z.infer<typeof createInput>) {
  const content = textToHtml(args.content);
  const date = parseDateArg(args.created_at ?? '');
  const quote = args.quote === undefined ? undefined : requireSlugArg(args.quote, 'quote');
  await verifyOwner(ctx);
  if (quote) await activeDetail(ctx, quote);
  return submit(ctx, v2('/memo'), {
    content: quote ? textToHtml(`关联自：${memoUrl(quote)}`) + content : content,
    created_at: date ? toEpochSeconds(date) : nowEpoch(),
    source: 'web',
    memo_from: 'human',
    file_ids: [],
    tz: getTz(),
  });
}

async function updateMemo(ctx: ToolContext, args: z.infer<typeof updateInput>) {
  const id = requireSlugArg(args.id, 'id');
  const date = args.action === 'set_created_at';
  const value = date ? parseDateArg(args.value) : textToHtml(args.value);
  if (!value) throw new FlomoArgumentError('创建时间不能为空。');
  await verifyOwner(ctx);
  const lease = ctx.store.tryWriteLock(id);
  if (!lease) throw new FlomoArgumentError('正在编辑此笔记，请稍后重新读取。');
  try {
    const current = await activeDetail(ctx, id);
    if (memoVersion(current) !== args.version) {
      throw new FlomoArgumentError('笔记已变更，请先用 flomo_get 重新读取并核对内容。');
    }
    const attachments = fileIds(current);
    const path = `/memo/${encodeURIComponent(id)}`;
    if (!ctx.store.renewWriteLock(id, lease)) {
      throw new FlomoArgumentError('编辑等待时间过长，请重新读取笔记后再操作。');
    }
    if (date) {
      const previous = value === current.created_at ? undefined : args.version;
      return await submit(ctx, v1(`${path}/created_at`), { created_at: value }, { id, field: 'created_at', lease, previous });
    }
    const content = args.action === 'append' ? current.content + value : value;
    return await submit(ctx, v2(path), {
      content,
      local_updated_at: Math.max(nowEpoch(), toEpochSeconds(current.updated_at) + 1),
      source: 'web',
      memo_from: 'human',
      file_ids: attachments,
      tz: getTz(),
      pin: current.pin,
    }, { id, field: 'content', lease, previous: content === current.content ? undefined : args.version });
  } finally {
    try {
      ctx.store.releaseWriteLock(id, lease);
    } catch {
      // The lease expires automatically. Don't report a confirmed write as failed.
    }
  }
}

export function registerWrites(server: McpServer, ctx: ToolContext): void {
  server.registerTool('flomo_create', {
    description: '新建纯文本笔记，支持 #标签。quote 传要引用的笔记 ID。可回填东八区时间 YYYY-MM-DD HH:mm:ss。',
    inputSchema: createInput,
  }, async args => runTool(() => createMemo(ctx, args)));
  server.registerTool('flomo_update', {
    description: '先用 flomo_get 取版本。追加、替换或改创建时间，每次一项。replace 将覆盖正文和富文本格式。时间 YYYY-MM-DD HH:mm:ss（东八区）。',
    inputSchema: updateInput,
  }, async args => runTool(() => updateMemo(ctx, args)));
}
