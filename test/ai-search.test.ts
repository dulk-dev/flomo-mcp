import { describe, expect, it, vi } from 'vitest';
import { FlomoApiError, FlomoAuthError, FlomoNetworkError, FlomoTimeoutError } from '../src/errors.js';
import { searchOnline } from '../src/flomo/ai-search.js';

const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const hit = frame({ type: 'reference', content: [{ id: 'note1', relevance: 0.8 }] });
const finish = frame({ type: 'finish' });

function fixture(input: string | Uint8Array[], close = false) {
  const cancel = vi.fn();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const chunks = typeof input === 'string' ? [Buffer.from(input)] : input;
      for (const chunk of chunks) controller.enqueue(chunk);
      if (close) controller.close();
    },
    cancel,
  });
  return { searchStream: vi.fn(async (_question: string) => stream), stream, cancel };
}

describe('flomo 网页语义搜索', () => {
  it('按字节分片读取中文、跨行 JSON、CRLF 和多个事件，完成后立即取消流', async () => {
    const data = '\uFEFF: keepalive\r\n\r\n'
      + 'data: {"type":"progress","content":"查找升级 PRO 的笔记"}\r\n\r\n'
      + 'data: {"type":"uuid","content":"private"}\r\r'
      + 'event: message\r\ndata: {"type":"reference",\r\ndata:"content":[{"id":"note1","relevance":0}]}\r\n\r\n'
      + finish;
    const client = fixture(Array.from(Buffer.from(data), byte => Uint8Array.of(byte)));
    await expect(searchOnline(client, '问题')).resolves.toEqual([{ id: 'note1', relevance: 0 }]);
    expect(client.searchStream).toHaveBeenCalledExactlyOnceWith('问题');
    expect(client.cancel).toHaveBeenCalledOnce();
    expect(client.stream.locked).toBe(false);
  });

  it('采用最新引用快照，保留原始顺序和第一次相关度，只交付允许字段', async () => {
    const client = fixture(hit + frame({
      type: 'reference', stop: true, content: [
        { id: 'note3', relevance: '0.4', text: 'private' },
        { id: 'note2', relevance: 1 },
        { id: 'note3', relevance: 0.9 },
        { id: 'note4', relevance: 'private' },
        { id: 'note5' },
      ],
    }) + 'data: invalid\n\n');
    await expect(searchOnline(client, '问题')).resolves.toStrictEqual([
      { id: 'note3', relevance: 0.4 }, { id: 'note2', relevance: 1 }, { id: 'note4' }, { id: 'note5' },
    ]);
    expect(client.cancel).toHaveBeenCalledOnce();
  });

  it('独立的 stop 信号可确认已有命中', async () => {
    await expect(searchOnline(fixture(hit + frame({ stop: true })), '问题')).resolves.toEqual([
      { id: 'note1', relevance: 0.8 },
    ]);
  });

  it('取消连接失败时保留已确认的结果并释放读取锁', async () => {
    const client = fixture(finish);
    client.cancel.mockRejectedValueOnce(new Error('private'));
    await expect(searchOnline(client, '问题')).resolves.toEqual([]);
    expect(client.stream.locked).toBe(false);
  });

  it.each([finish, hit + frame({ type: 'reference', content: [] }) + finish])('正常完成时允许空结果', async input => {
    await expect(searchOnline(fixture(input), '问题')).resolves.toEqual([]);
  });

  it.each(['', hit, hit + finish.trim(), hit + frame({ type: 'progress', stop: 'true' })])(
    '截断或缺少完成信号时不交付部分结果', async input => {
      const client = fixture(input, true);
      await expect(searchOnline(client, '问题')).rejects.toThrow(FlomoNetworkError);
      expect(client.stream.locked).toBe(false);
    },
  );

  it.each([
    'data: {private\n\n', frame(null), frame({}), frame({ type: 'reference', content: 'private' }),
    frame({ type: 'reference', content: [{ id: 'note2' }, { id: '../private' }] }),
    frame({ type: 'reference', content: Array(1001).fill({ id: 'note2' }) }),
  ])('格式异常或超限时取消流，隐藏上游原文', async input => {
    const client = fixture(hit + input + finish);
    const result = searchOnline(client, '问题');
    await expect(result).rejects.toThrow(FlomoApiError);
    await expect(result).rejects.not.toThrow(/private/);
    expect(client.cancel).toHaveBeenCalledOnce();
  });

  it('累计限制未完成的帧和心跳字节，拒绝非法 UTF-8', async () => {
    const chunk = Buffer.from(': ' + 'x'.repeat(512 * 1024));
    for (const chunks of [[chunk, chunk], [Uint8Array.of(0xff)]]) {
      const client = fixture(chunks);
      await expect(searchOnline(client, '问题')).rejects.toThrow(FlomoApiError);
      expect(client.cancel).toHaveBeenCalledOnce();
    }
  });

  it.each([
    frame({ type: 'error', content: 'private', stop: true }),
    frame({ code: 403, message: '权限不足 private' }),
    frame({ success: false, stop: true, message: 'private' }),
    'event: error\ndata: private\n\n',
  ])('上游拒绝优先于结束事件，不推断会员等级', async input => {
    const result = searchOnline(fixture(hit + input + finish), '问题');
    await expect(result).rejects.toMatchObject({ code: 'ai_unavailable' });
    await expect(result).rejects.not.toThrow(/private/);
  });

  it.each([
    ['请升级至 PRO private', 'pro_required'],
    ['仅限 MAX 会员 private', 'max_required'],
    ['AI 已关闭 private', 'ai_disabled'],
  ])('根据显式拒绝原因返回 %s 对应的权限错误', async (message, code) => {
    const input = frame({ type: 'error', content: message });
    const result = searchOnline(fixture(input), '问题');
    await expect(result).rejects.toMatchObject({ code });
    await expect(result).rejects.not.toThrow(/private/);
  });

  it.each([-10, -11, 401, '401'])('登录失效码 %j 返回鉴权错误', async code => {
    const auth = frame({ code, message: 'private' });
    await expect(searchOnline(fixture(auth), '问题')).rejects.toThrow(FlomoAuthError);
  });

  it.each([[new Error('private'), FlomoNetworkError], [new DOMException('private', 'TimeoutError'), FlomoTimeoutError]] as const)(
    '传输异常和超时不泄漏内部消息', async (error, expected) => {
      const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.error(error); } });
      const result = searchOnline({ searchStream: async () => stream }, '问题');
      await expect(result).rejects.toThrow(expected);
      await expect(result).rejects.not.toThrow(/private/);
      expect(stream.locked).toBe(false);
    },
  );
});
