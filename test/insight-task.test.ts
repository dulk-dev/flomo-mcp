import { afterEach, describe, expect, it, vi } from 'vitest';
import { FlomoApiError, FlomoWriteUnknownError } from '../src/errors.js';
import { FlomoClient } from '../src/flomo/client.js';
import { v1, v2 } from '../src/flomo/types.js';
import { generateInput, generateInsight, quota } from '../src/tools/insight-task.js';
import { readInsightTask } from '../src/tools/insight-result.js';
import type { ToolContext } from '../src/tools/result.js';
import { accountReader, openStore, tempDir } from './helpers.js';

const ok = (data: unknown) => Response.json({ code: 0, data });
const user = (remaining: unknown) => ok({ id: 42, insight_remaining: remaining });
const task_id = 'job-123';
const request = { template_id: 3 };

function fixture(store = openStore()) {
  const fetcher = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', fetcher);
  const client = new FlomoClient({ account: null, password: null, accessToken: 'test-token' });
  return { fetcher, ctx: { client, store } as ToolContext };
}

afterEach(() => vi.unstubAllGlobals());

describe('洞察额度和提交', () => {
  it('额度始终实时查询，只看生成额度，提交前重新核对', async () => {
    const { fetcher, ctx } = fixture();
    fetcher.mockResolvedValueOnce(user({ remaining: '2' })).mockResolvedValueOnce(user({ remaining: 1 }))
      .mockResolvedValueOnce(user({ remaining: 0, single_memo_trial_info: { remaining: 2 } }));
    expect(await quota(ctx)).toEqual({ insight_remaining: 2 });
    expect(await quota(ctx)).toEqual({ insight_remaining: 1 });
    await expect(generateInsight(ctx, request)).rejects.toMatchObject({ code: 'quota_exhausted' });
    expect(fetcher).toHaveBeenCalledTimes(3);
    for (const [url, options] of fetcher.mock.calls) {
      expect(String(url).split('?')[0]).toBe(v1('/user/me'));
      expect(options?.method).toBe('GET');
    }
  });

  it.each([null, false, 1, { remaining: ' ' }, { remaining: -1 }, { remaining: 1.5 }, { remaining: null },
    { single_memo_trial_info: { remaining: 1 } }])(
    '无法确认额度 %j 时不提交', async value => {
      const { fetcher, ctx } = fixture();
      fetcher.mockResolvedValueOnce(user(value));
      await expect(generateInsight(ctx, request)).rejects.toMatchObject({ code: 'quota_unavailable' });
      expect(fetcher).toHaveBeenCalledTimes(1);
    },
  );

  it('未指定范围时保留模板设置，指定范围时透传日期、标签和关键词', async () => {
    const { fetcher, ctx } = fixture();
    for (const extra of [{}, { tag: '#学习', keyword: ' 周报 ', from: '2026-02-01', to: '2026-02-07' }]) {
      fetcher.mockResolvedValueOnce(user({ remaining: 1 }))
        .mockResolvedValueOnce(ok({ task_id, status: 'running', stream_url: 'https://invalid.example/' }));
      const result = await generateInsight(ctx, generateInput.parse({ ...request, ...extra }));
      expect(result).toMatchObject({ task_id, status: 'submitted' });
      expect(result).not.toHaveProperty('stream_url');
      const [url, options] = fetcher.mock.calls.at(-1)!;
      expect(url).toBe(v2('/memo/insight/tasks'));
      expect(options).toMatchObject({ method: 'POST', redirect: 'manual' });
      const body = JSON.parse(String(options?.body));
      expect(body).toMatchObject({ source: 'query', template_id: 3 });
      if (extra.tag) expect(body).toMatchObject({
        memo_slugs: [], tags: ['学习'], search_keyword: '周报', begin_at: extra.from, end_at: extra.to, prompt_version: 'v3',
      });
      else expect(body).toMatchObject({ entry: 'home', timezone: 'Asia/Shanghai' });
    }
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it.each([
    () => Promise.reject(new TypeError('private')),
    () => Promise.resolve(new Response('', { status: 502 })),
    () => Promise.resolve(ok({})),
    () => Promise.resolve(ok({ task_id: '../wrong' })),
  ])('断线或缺少可信回执时结果未知，不重复提交', async failure => {
    const { fetcher, ctx } = fixture();
    fetcher.mockResolvedValueOnce(user({ remaining: 1 })).mockImplementationOnce(failure);
    await expect(generateInsight(ctx, request)).rejects.toThrow(FlomoWriteUnknownError);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([
    [-32, '已有任务', 'insight_busy'], [-1, '笔记太少', 'insufficient_memos'], [-1, '每日次数已用尽', 'quota_exhausted'],
    ['-32', '任务太多', 'insight_busy'], [-1, '笔记洞察额度不足', 'quota_exhausted'],
  ])('只返回可识别的错误类型 %s %s', async (code, reason, expected) => {
    const { fetcher, ctx } = fixture();
    fetcher.mockResolvedValueOnce(user({ remaining: 1 })).mockResolvedValueOnce(Response.json({ code, message: reason + ' private' }));
    const result = generateInsight(ctx, request);
    await expect(result).rejects.toMatchObject({ code: expected });
    await expect(result).rejects.not.toThrow('private');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('同一账号两个进程同时提交时，第二个在查询额度前就被拒绝', async () => {
    const dir = tempDir();
    const { fetcher, ctx } = fixture(openStore(dir));
    const other = { ...ctx, store: openStore(dir) };
    fetcher.mockResolvedValueOnce(user({ remaining: 1 })).mockResolvedValueOnce(ok({ task_id }));
    const first = generateInsight(ctx, request);
    await expect(generateInsight(other, request)).rejects.toMatchObject({ code: 'insight_busy' });
    await expect(first).resolves.toMatchObject({ task_id });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls.filter(([, opts]) => opts?.method === 'POST')).toHaveLength(1);
  });

  it('丢失锁时不得提交，已收到回执时释放失败也不能误报失败', async () => {
    const { fetcher, ctx } = fixture();
    fetcher.mockResolvedValueOnce(user({ remaining: 1 })).mockResolvedValueOnce(user({ remaining: 1 }))
      .mockResolvedValueOnce(ok({ task_id }));
    vi.spyOn(ctx.store, 'renewInsightLock').mockReturnValueOnce(false);
    await expect(generateInsight(ctx, request)).rejects.toMatchObject({ code: 'insight_busy' });
    vi.spyOn(ctx.store, 'releaseInsightLock').mockImplementationOnce(() => { throw new Error('busy'); });
    await expect(generateInsight(ctx, request)).resolves.toMatchObject({ task_id });
    expect(fetcher.mock.calls.filter(([, opts]) => opts?.method === 'POST')).toHaveLength(1);
  });
});

describe('生成结果回查', () => {
  it('保留数字任务 ID，提交时不把任务 ID 当成 chat_id', async () => {
    const { fetcher, ctx } = fixture();
    fetcher.mockResolvedValueOnce(user({ remaining: 1 })).mockResolvedValueOnce(ok({ task_id: 9 }))
      .mockResolvedValueOnce(ok({ task_id: 9, status: 'running' }));
    const result = await generateInsight(ctx, request);
    expect(result.task_id).toBe('9');
    expect(result).not.toHaveProperty('chat_id');
    expect(await readInsightTask(ctx, result.task_id)).toEqual({ task_id: '9', status: 'running' });
  });

  it('完成后只返回同一任务的最终原文，不输出思考过程或链接', async () => {
    const record = { task_id, status: 'completed', chat_id: 'chat-1', content: '\n# 原文\r\n ', think: 'private' };
    const apiCall = vi.fn().mockResolvedValueOnce(record);
    const result = await readInsightTask(accountReader(apiCall), task_id);
    expect(result).toMatchObject({ content: record.content, chat_id: record.chat_id, task_id, status: 'completed' });
    expect(result).not.toHaveProperty('think');
    expect(apiCall).toHaveBeenCalledExactlyOnceWith('GET', v2('/memo/insight/tasks/' + task_id), { mark_viewed: 'false' });
  });

  it('笔记不足失败时不返回部分内容，不自动扩大范围或重新生成', async () => {
    const apiCall = vi.fn().mockResolvedValue({ task_id, status: 'failed', error_message: '笔记太少 private', content: 'private' });
    const result = await readInsightTask(accountReader(apiCall), task_id);
    expect(result).toMatchObject({ status: 'failed', code: 'insufficient_memos' });
    expect(JSON.stringify(result)).not.toContain('private');
    expect(apiCall).toHaveBeenCalledTimes(1);
  });

  it.each([
    { task_id: 'other', status: 'completed', chat_id: 'c', content: 'private' },
    { task_id, status: 'completed', insight: { task_id: 'other', chat_id: 'c', content: 'private' } },
    { task_id, status: 'completed', chat_id: 'c', insight: { chat_id: 'different', content: 'private' } },
    { task_id, status: 'completed', content: 'private' },
    { task_id, status: 'completed', chat_id: 'c', content: ' ' },
    { task_id, status: 'unexpected', chat_id: 'c', content: 'private' },
  ])('归属不明、缺字段或无法确认完成均不作为成品', async record => {
    const apiCall = vi.fn().mockResolvedValueOnce(record);
    await expect(readInsightTask(accountReader(apiCall), task_id)).rejects.toThrow(FlomoApiError);
    expect(apiCall).toHaveBeenCalledTimes(1);
  });
});
