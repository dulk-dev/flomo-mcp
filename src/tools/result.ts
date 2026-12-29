import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { FlomoClient } from '../flomo/client.js';
import type { MemoStore } from '../flomo/store.js';
import type { MemoSync } from '../sync.js';
import {
  FlomoArgumentError, FlomoAuthError, FlomoEmptyError, FlomoError,
  FlomoInsightError, FlomoNetworkError, FlomoNotFoundError, FlomoWriteUnknownError,
} from '../errors.js';

export type ToolContext = {
  client: FlomoClient;
  store: MemoStore;
  sync: MemoSync;
};

export async function verifyOwner({ client, store }: ToolContext) {
  const user = await client.verifyIdentity();
  if (user.id !== store.ownerId) {
    client.invalidate();
    throw new FlomoAuthError('账号已变更，请重新连接。');
  }
  return user;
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
      : error instanceof FlomoInsightError ? error.code
      : error instanceof FlomoArgumentError ? 'invalid_argument'
      : error instanceof FlomoEmptyError || error instanceof FlomoNotFoundError ? 'not_found'
      : error instanceof FlomoNetworkError ? 'offline'
      : error instanceof FlomoError ? 'upstream_error' : 'internal_error';
    const message = error instanceof FlomoError ? error.message : '本地处理失败，请检查数据目录或重启服务';
    return { isError: true, ...result({ code, message }) };
  }
}
