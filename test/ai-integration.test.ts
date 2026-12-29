import { afterEach, describe, expect, it, vi } from 'vitest';
import { FlomoArgumentError, FlomoAuthError } from '../src/errors.js';
import { v1, v2 } from '../src/flomo/types.js';
import { getMemos, walk } from '../src/tools/get.js';
import { generateInsight, generateInput } from '../src/tools/insight-task.js';
import { readInsightTask, readTaskList } from '../src/tools/insight-result.js';
import { semanticSearch } from '../src/tools/semantic.js';
import { memo, session } from './helpers.js';

const user = { id: '42', name: 'test', insightRemaining: 1, hasPro: true };
const receipt = { task_id: 'job-1' };
const jobs = v2('/memo/insight/tasks');

async function ready() {
  const ctx = await session();
  const verify = vi.spyOn(ctx.client, 'verifyIdentity').mockResolvedValue(user);
  vi.spyOn(ctx.sync, 'ready').mockResolvedValue(undefined);
  const hits = [{ id: 'second', relevance: 0.91 }, { id: 'first', relevance: 0.8 }];
  const event = JSON.stringify({ type: 'reference', content: hits, stop: true });
  const search = vi.spyOn(ctx.client, 'searchStream').mockImplementation(async () => new Response('data: ' + event + '\n\n').body!);
  return { ...ctx, verify, search };
}

afterEach(() => vi.restoreAllMocks());

describe('语义搜索与原结果集', () => {
  it('按命中顺序分页，未同步的 ID 仍可见，提交完整原集合，不重跑搜索', async () => {
    const ctx = await ready();
    ctx.store.saveConfirmed(memo('first'));
    const first = await semanticSearch(ctx, { question: '读书', limit: 1 });
    expect(first.items).toEqual([{ id: 'second', relevance: 0.91, missing: true }]);
    const rest = await semanticSearch(ctx, { cursor: first.next_cursor! });
    expect(rest.items).toMatchObject([{ id: 'first', relevance: 0.8, snippet: '一条记录' }]);
    expect(rest.search_ref).toEqual(first.search_ref);
    ctx.api.mockResolvedValueOnce(receipt);
    await generateInsight(ctx, generateInput.parse({ search_ref: rest.search_ref }));
    expect(ctx.api).toHaveBeenCalledExactlyOnceWith('POST', jobs, {
      source: 'search', template_id: 0, memo_slugs: ['second', 'first'], search_keyword: '读书',
      begin_at: '', end_at: '', tags: [], prompt_version: 'v3',
    });
    expect(ctx.search).toHaveBeenCalledExactlyOnceWith('读书');
  });

  it('其他会话、已删笔记和过期命中集都无法生成', async () => {
    const ctx = await ready();
    const other = await ready();
    const page = await semanticSearch(ctx, { question: '读书', limit: 1 });
    const ref = { search_ref: page.search_ref };
    await expect(generateInsight(other, ref)).rejects.toThrow(FlomoArgumentError);
    await expect(semanticSearch(other, { cursor: page.next_cursor! })).rejects.toThrow(FlomoArgumentError);
    ctx.store.saveConfirmed(memo('first', { deleted_at: '2026-01-03 10:00:00' }));
    await expect(generateInsight(ctx, ref)).rejects.toMatchObject({ code: 'insufficient_memos' });
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_001);
    await expect(generateInsight(ctx, ref)).rejects.toThrow(FlomoArgumentError);
    expect(ctx.api).not.toHaveBeenCalled();
    expect(other.api).not.toHaveBeenCalled();
  });

  it('每个账号进程只保留最近十组，超时主动清除，即使系统时间回拨也不能重用', async () => {
    const ctx = await ready();
    vi.useFakeTimers();
    try {
      const before = Date.now();
      const pages = [];
      for (let n = 0; n < 11; n++) pages.push(await semanticSearch(ctx, { question: '学习' + n, limit: 1 }));
      await expect(semanticSearch(ctx, { cursor: pages[0].next_cursor! })).rejects.toThrow(FlomoArgumentError);
      await expect(semanticSearch(ctx, { cursor: pages[1].next_cursor! })).resolves.toHaveProperty('total', 2);
      vi.advanceTimersByTime(600_001);
      vi.setSystemTime(before);
      await expect(semanticSearch(ctx, { cursor: pages[10].next_cursor! })).rejects.toThrow(FlomoArgumentError);
      expect(ctx.search).toHaveBeenCalledTimes(11);
    } finally {
      vi.useRealTimers();
    }
  });

  it('搜索流返回凭据失效时停止读取缓存', async () => {
    const ctx = await ready();
    ctx.search.mockResolvedValueOnce(new Response('data: {"code":-11}\n\n').body!);
    await expect(semanticSearch(ctx, { question: '读书' })).rejects.toThrow(FlomoAuthError);
    expect(() => ctx.client.assertAuthorized()).toThrow(FlomoAuthError);
  });

  it('无会员、关闭 AI 或身份不符均在搜索前停止', async () => {
    const ctx = await ready();
    ctx.verify.mockResolvedValueOnce({ ...user, hasPro: false })
      .mockResolvedValueOnce({ ...user, aiEnabled: false })
      .mockResolvedValueOnce({ ...user, id: '99' });
    for (const code of ['pro_required', 'ai_disabled']) {
      await expect(semanticSearch(ctx, { question: '读书' })).rejects.toMatchObject({ code });
    }
    await expect(semanticSearch(ctx, { question: '读书' })).rejects.toThrow(FlomoAuthError);
    expect(ctx.search).not.toHaveBeenCalled();
  });
});

describe('洞察数据来源', () => {
  it('按单条试用资格生成，绝不将它用于模板', async () => {
    const ctx = await ready();
    ctx.verify.mockResolvedValue({ ...user, hasPro: false, insightRemaining: 0, singleTrial: 1 });
    ctx.api.mockResolvedValueOnce(memo('seed')).mockResolvedValueOnce(receipt);
    await expect(generateInsight(ctx, { template_id: 2 })).rejects.toMatchObject({ code: 'pro_required' });
    await expect(generateInsight(ctx, { memo_id: 'seed' })).resolves.toMatchObject({ status: 'submitted' });
    expect(ctx.api.mock.calls).toEqual([
      ['GET', v1('/memo/seed')], ['POST', jobs, { source: 'memo', template_id: 0, memo_slugs: ['seed'] }],
    ]);
  });

  it('核对单条归属及回收站状态', async () => {
    const ctx = await ready();
    ctx.api.mockResolvedValueOnce(memo('seed', { deleted_at: '2026-01-01 00:00:00' }))
      .mockResolvedValueOnce(memo('seed', { creator_id: '71' }));
    await expect(generateInsight(ctx, { memo_id: 'seed' })).rejects.toThrow(FlomoArgumentError);
    await expect(generateInsight(ctx, { memo_id: 'seed' })).rejects.toThrow(FlomoAuthError);
    expect(ctx.api.mock.calls.every(([method]) => method === 'GET')).toBe(true);
  });

  it('相关洞察带上原笔记和最多 19 条不同的有效推荐，允许隐藏同标签', async () => {
    const ctx = await ready();
    const ids = Array.from({ length: 23 }, (_, index) => 'note-' + index);
    ctx.store.saveConfirmed(memo('seed'));
    const rows = [memo('seed'), memo('trash', { deleted_at: '2026-01-01 00:00:00' }), memo(ids[0]), ...ids.map(id => memo(id))];
    ctx.api.mockResolvedValueOnce(rows.map(memo => ({ memo }))).mockResolvedValueOnce(receipt);
    await generateInsight(ctx, { related_to: 'seed', exclude_same_tag: true });
    expect(ctx.api.mock.calls[0]).toEqual(['GET', v1('/memo/seed/recommended'), { type: '1', no_same_tag: '1' }]);
    const [method, path, body] = ctx.api.mock.calls[1];
    expect([method, path]).toEqual(['POST', jobs]);
    expect(body).toMatchObject({ source: 'recommended', memo_slugs: ['seed', ...ids.slice(0, 19)] });
    expect(body).not.toHaveProperty('template_id');
  });

  it('无关联或跨账号时停止', async () => {
    const ctx = await ready();
    ctx.store.saveConfirmed(memo('seed'));
    ctx.api.mockResolvedValueOnce([]).mockResolvedValueOnce([{ memo: memo('away', { creator_id: '92' }) }]);
    await expect(generateInsight(ctx, { related_to: 'seed' })).rejects.toMatchObject({ code: 'insufficient_memos' });
    await expect(generateInsight(ctx, { related_to: 'seed' })).rejects.toThrow(FlomoAuthError);
    expect(ctx.api.mock.calls.every(([method]) => method === 'GET')).toBe(true);
  });

  it('尊重单独关闭的相关笔记开关，不请求推荐或生成', async () => {
    const ctx = await ready();
    ctx.verify.mockResolvedValue({ ...user, relatedEnabled: false });
    for (const call of [
      () => getMemos(ctx, { view: 'related', ids: ['seed'] }),
      () => walk(ctx, 'seed'),
      () => generateInsight(ctx, { related_to: 'seed' }),
    ]) await expect(call()).rejects.toMatchObject({ code: 'ai_disabled', message: expect.stringContaining('相关笔记') });
    expect(ctx.api).not.toHaveBeenCalled();
  });

  it('模板可指定多个标签，去重、去除 # 并保留层级', async () => {
    const ctx = await ready();
    ctx.api.mockResolvedValueOnce(receipt);
    await generateInsight(ctx, { template_id: 42, tag: ['#书', '书', '选题/社会'] });
    expect(ctx.api).toHaveBeenCalledWith('POST', jobs, expect.objectContaining({ tags: ['书', '选题/社会'] }));
  });

  it('只允许切换到当前洞察给出的视角', async () => {
    const ctx = await ready();
    ctx.api.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 2, title: '另一个角度' }]).mockResolvedValueOnce(receipt);
    const args = { origin_insight_id: 'origin', template_id: 2 };
    await expect(generateInsight(ctx, args)).rejects.toThrow(FlomoArgumentError);
    await generateInsight(ctx, args);
    expect(ctx.api.mock.calls[0][1]).toBe(v2('/memo/insight/reports/origin/perspectives'));
    expect(ctx.api.mock.calls[2]).toEqual(['POST', jobs, { source: 'memo', entry: 'switch', ...args }]);
  });

  it('任务目录只含状态摘要，回查阶段保留有序引用及原文', async () => {
    const ctx = await ready();
    const record = {
      ...receipt, status: 'completed', stream_url: 'private', think: 'private', insight_id: 'report',
      insight: { insight_id: 'report', chat_id: 'chat', content: '  原文\n', ref_slugs: [
        { index_number: 3, slug: 'note3' }, { index_number: 1, slug: 'note1' },
      ] },
    };
    ctx.api.mockResolvedValueOnce({ running_tasks: [], unviewed_tasks: [record], latest_task: record })
      .mockResolvedValueOnce(record);
    const list = await readTaskList(ctx);
    expect(list.latest).toMatchObject(receipt);
    expect(JSON.stringify(list)).not.toMatch(/private|原文/);
    const completed = await readInsightTask(ctx, receipt.task_id);
    expect(completed).toMatchObject({
      insight_id: 'report', content: '  原文\n', references: [{ index: 3, id: 'note3' }, { index: 1, id: 'note1' }],
    });
    expect(JSON.stringify(completed)).not.toContain('private');
  });

  it('任务或回执出现其他账号时停用当前会话，已提交的任务不重试', async () => {
    const ctx = await ready();
    ctx.api.mockResolvedValueOnce({ ...receipt, status: 'completed', insight: { user_id: 99, chat_id: 'x', content: 'private' } });
    await expect(readInsightTask(ctx, receipt.task_id)).rejects.toThrow(FlomoAuthError);
    expect(() => ctx.client.assertAuthorized()).toThrow(FlomoAuthError);
    const other = await ready();
    other.api.mockResolvedValueOnce({ ...receipt, owner_id: '99' });
    await expect(generateInsight(other, { template_id: 2 })).rejects.toMatchObject({ name: 'FlomoWriteUnknownError' });
    expect(other.api).toHaveBeenCalledOnce();
    expect(() => other.client.assertAuthorized()).toThrow(FlomoAuthError);
  });

  it('异步失败同样保留简短的会员提示，不回传上游原文', async () => {
    const ctx = await ready();
    ctx.api.mockResolvedValueOnce({ ...receipt, status: 'failed', error_message: '仅限 MAX 会员 private' });
    const failed = await readInsightTask(ctx, receipt.task_id);
    expect(failed).toMatchObject({ status: 'failed', code: 'max_required' });
    expect(JSON.stringify(failed)).not.toContain('private');
  });
});

describe('漫步和语音原文', () => {
  it('沿着推荐前进，遇到环路停止', async () => {
    const ctx = await ready();
    for (const id of ['seed', 'step']) ctx.store.saveConfirmed(memo(id));
    ctx.api.mockResolvedValueOnce([{ memo: memo('step') }]).mockResolvedValueOnce([{ memo: memo('seed') }]);
    const result = await walk(ctx, 'seed');
    expect(result.items.map(r => r.id)).toEqual(['seed', 'step']);
  });

  it('按需读取已有转写，不把语音原文或地址附带给其他视图', async () => {
    const ctx = await ready();
    const note = { ...memo('seed'), files: [{ type: 'recorded', content: ' 原文\n', id: 1, url: 'private' },
      { type: 'image', content: 'ignored', id: 2 }] };
    ctx.api.mockResolvedValue(note);
    const result = await getMemos(ctx, { ids: ['seed'], view: 'transcript' });
    expect(result.items).toEqual([{ id: 'seed', recordings: [{ file_id: 1, text: ' 原文\n' }] }]);
    expect(JSON.stringify((await getMemos(ctx, { ids: ['seed'] })).items)).not.toContain('原文');
    await expect(getMemos(ctx, { ids: ['seed'], exclude_same_tag: true })).rejects.toThrow(FlomoArgumentError);
  });
});
