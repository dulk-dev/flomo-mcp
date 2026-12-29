import {
  FlomoApiError, FlomoAuthError, FlomoFeatureError, FlomoNetworkError, FlomoTimeoutError, featureRejection,
} from '../errors.js';
import type { FlomoClient } from './client.js';
import { asRecord, requireSlugArg } from './memos.js';

type Hit = { id: string; relevance?: number };

// Bound the whole exchange, including unfinished frames and keepalives.
const MAX_BYTES = 1024 * 1024;
const MAX_REFERENCES = 1000;

async function* frames(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let partial = '';
  let afterCR = false;
  let event = '';
  let data: string[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read().catch((error: unknown) => {
        if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
          throw new FlomoTimeoutError('flomo 语义搜索超时。');
        }
        throw new FlomoNetworkError('flomo 语义搜索连接中断。');
      });
      if (done) return;
      bytes += value.byteLength;
      if (bytes > MAX_BYTES) throw new FlomoApiError('flomo 语义搜索响应过大。');

      let text = decoder.decode(value, { stream: true });
      if (!text) continue;
      // A CR terminates a line even if its optional LF arrives in the next chunk.
      if (afterCR && text.startsWith('\n')) text = text.slice(1);
      afterCR = text.endsWith('\r');
      const lines = text.split(/\r\n?|\n/);
      lines[0] = partial + lines[0];
      partial = lines.pop()!;
      for (const line of lines) {
        if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
        else if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (!line) {
          if (data.length || event === 'error') yield { event, data: data.join('\n') };
          data = [];
          event = '';
        }
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function references(content: unknown): Hit[] {
  if (!Array.isArray(content) || content.length > MAX_REFERENCES) {
    throw new FlomoApiError('flomo 语义搜索返回的引用列表异常。');
  }
  const hits = new Map<string, Hit>();
  for (const item of content) {
    const row = asRecord(item);
    const id = requireSlugArg(row?.id);
    if (hits.has(id)) continue;
    const raw = row?.relevance;
    const relevance = typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
    hits.set(id, typeof relevance === 'number' && Number.isFinite(relevance) ? { id, relevance } : { id });
  }
  return [...hits.values()];
}

function rejection(message: unknown, code?: unknown) {
  const expired = typeof message === 'string' && /登录(?:态)?(?:已)?(?:过期|失效)|请先登录|invalid token|session expired/i.test(message);
  if (code === -10 || code === -11 || code === '-10' || code === '-11' || code === 401 || code === '401' || expired) {
    return new FlomoAuthError('flomo 登录态已失效，请检查凭据并重启。');
  }
  return featureRejection(message) ?? new FlomoFeatureError('ai_unavailable', 'flomo 暂时无法提供语义搜索。');
}

export async function searchOnline(client: Pick<FlomoClient, 'searchStream'>, question: string): Promise<Hit[]> {
  let hits: Hit[] = [];
  try {
    const stream = await client.searchStream(question);
    for await (const { event, data } of frames(stream)) {
      if (event === 'error' && !data.startsWith('{')) throw rejection(data);
      const frame = asRecord(JSON.parse(data));
      const { type, code, content, error, stop, message, success } = frame ?? {};
      if (event === 'error' || type === 'error' || type === 'fail' || type === 'failed' || error || success === false
        || (code != null && code !== 0 && code !== '0') || (!type && message)) {
        const detail = asRecord(error) ?? asRecord(content);
        throw rejection(message ?? detail?.message ?? error ?? content, code ?? detail?.code);
      }
      if (typeof type !== 'string' && stop !== true) {
        throw new FlomoApiError('flomo 语义搜索事件格式无效。');
      }
      // The web client replaces the entire list on each reference event.
      if (type === 'reference') hits = references(content);
      if (type === 'finish' || stop === true) return hits;
    }
  } catch (error) {
    if (error instanceof FlomoApiError || error instanceof FlomoAuthError || error instanceof FlomoNetworkError) throw error;
    throw new FlomoApiError('flomo 语义搜索响应格式无效。');
  }
  throw new FlomoNetworkError('flomo 语义搜索中断，未收到完成信号。');
}
