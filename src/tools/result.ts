import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { FlomoClient, Identity } from '../flomo/client.js';
import type { MemoStore } from '../flomo/store.js';
import type { MemoSync } from '../sync.js';
import { asRecord } from '../flomo/memos.js';
import {
  FlomoApiError, FlomoArgumentError, FlomoAuthError, FlomoEmptyError, FlomoError,
  FlomoFeatureError, FlomoInsightError, FlomoNetworkError, FlomoNotFoundError, FlomoWriteUnknownError,
} from '../errors.js';

export type ToolContext = {
  client: FlomoClient;
  store: MemoStore;
  sync: MemoSync;
};

export type AccountReader = {
  client: Pick<FlomoClient, 'apiCall' | 'invalidate'>;
  store: Pick<MemoStore, 'ownerId'>;
};

export function ownedRecord(ctx: AccountReader, raw: unknown): Record<string, unknown> {
  const data = asRecord(raw);
  if (!data) throw new FlomoApiError('无法识别 flomo 返回的数据。');
  for (const key of ['user_id', 'creator_id', 'owner_id']) {
    const id = data[key];
    if (id != null && (Number.isSafeInteger(id) ? String(id) : id) !== ctx.store.ownerId) {
      ctx.client.invalidate();
      throw new FlomoAuthError('数据所属账号不符，已停止访问。');
    }
  }
  return data;
}

export function ownedReceipt(ctx: AccountReader, raw: unknown) {
  try {
    return ownedRecord(ctx, raw);
  } catch {
    throw new FlomoWriteUnknownError();
  }
}

export async function verifyOwner({ client, store }: ToolContext) {
  const user = await client.verifyIdentity();
  if (user.id !== store.ownerId) {
    client.invalidate();
    throw new FlomoAuthError('账号已变更，请重新连接。');
  }
  return user;
}

export function requireFeature(user: Identity, tier: 'MAX' | 'PRO' | 'related' | 'trial') {
  if (user.aiEnabled === false) throw new FlomoFeatureError('ai_disabled', '请先在 flomo 设置中开启 AI 功能。');
  if (tier === 'MAX' && user.hasMax === false) throw new FlomoFeatureError('max_required', '读取记忆档案需要 flomo MAX。');
  if ((tier === 'PRO' || tier === 'related') && user.hasPro === false && !user.hasMax) {
    throw new FlomoFeatureError('pro_required', '此功能需要 flomo PRO 或更高会员。');
  }
  if (tier === 'related' && user.relatedEnabled === false) {
    throw new FlomoFeatureError('ai_disabled', '请先在 flomo 设置中开启「相关笔记」。');
  }
}

export async function verifyFeature(ctx: ToolContext, tier: 'MAX' | 'PRO' | 'related') {
  requireFeature(await verifyOwner(ctx), tier);
}

function result(data: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }] };
}

export async function runTool(fn: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return result(await fn());
  } catch (error) {
    if (error instanceof FlomoWriteUnknownError) {
      return { isError: true, ...result({ status: 'unknown', retryable: false, message: '无法确认写入结果，请先核对远端记录，勿重复提交。' }) };
    }
    const code = error instanceof FlomoAuthError ? 'auth_required'
      : error instanceof FlomoInsightError || error instanceof FlomoFeatureError ? error.code
      : error instanceof FlomoArgumentError ? 'invalid_argument'
      : error instanceof FlomoEmptyError || error instanceof FlomoNotFoundError ? 'not_found'
      : error instanceof FlomoNetworkError ? 'offline'
      : error instanceof FlomoError ? 'upstream_error' : 'internal_error';
    const message = error instanceof FlomoError ? error.message : '本地处理失败，请检查数据目录或重启服务';
    return { isError: true, ...result({ code, message }) };
  }
}
