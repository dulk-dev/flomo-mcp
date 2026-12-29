import { describe, expect, it } from 'vitest';
import { FlomoApiError, FlomoArgumentError, FlomoAuthError, FlomoEmptyError, FlomoNetworkError } from '../src/errors.js';
import { v2 } from '../src/flomo/types.js';
import { readHistory } from '../src/tools/insight-history.js';
import { accountReader } from './helpers.js';

const url = v2('/memo/insight/history');
const content = '  ## 回顾\r\n完整正文\n\n';
const record = {
  chat_id: 'chat-0', task_id: 'task-0', insight_id: 'report-0', memo_slug: 'memo-0',
  title: '原始标题', formatted_title: '洞察 0', description: '说明', content,
  template_id: 2, template_name: '回顾', source: 'memo', created_at: '2026-05-20 12:00:00',
  status: 'completed', is_web_search: true, is_switched: false,
  ref_slugs: [{ slug: 'memo-1', index_number: 3 }], think: '私密推理', stream_url: '临时链接',
};
const rows = Array.from({ length: 12 }, (_, i) => ({
  chat_id: `chat-${i}`, formatted_title: `洞察 ${i}`, template_id: 2,
  content: '<p>' + '这是一条很长的洞察'.repeat(500) + '</p>',
}));

describe('洞察历史', () => {
  it('目录仅展示预览和引用数，单条和批量全文保留元数据、引用序号与原文首尾', async () => {
    const ctx = accountReader();
    ctx.client.apiCall.mockResolvedValue({ history: [record], total: 1, page: 1, has_more: false });
    const catalog = await readHistory(ctx, {});
    expect(catalog).toMatchObject({
      items: [{ chat_id: 'chat-0', title: '洞察 0', status: 'completed', preview: content.trim(), reference_count: 1 }],
      page: 1, next_page: null, has_more: false, total: 1, truncated: false,
    });
    for (const field of ['content', 'description', 'references']) expect(catalog).not.toHaveProperty('items.0.' + field);
    const single = await readHistory(ctx, { chat_id: 'chat-0' });
    const batch = await readHistory(ctx, { full: true });
    expect(single).toMatchObject({
      chat_id: 'chat-0', task_id: 'task-0', insight_id: 'report-0', memo_slug: 'memo-0', status: 'completed',
      template_id: 2, template_name: '回顾', source: 'memo', created_at: record.created_at, content,
      is_web_search: true, is_switched: false, references: [{ id: 'memo-1', index: 3 }],
    });
    expect(batch).toMatchObject({ items: [single] });
    expect(JSON.stringify([catalog, single, batch])).not.toMatch(/私密推理|临时链接|ref_slugs/);
    expect(ctx.client.apiCall).toHaveBeenLastCalledWith('GET', url, { page: 1, page_size: 3 });
  });

  it('普通分页直接下推来源，按上游实际页大小判断是否还有下一页', async () => {
    const ctx = accountReader();
    ctx.client.apiCall.mockResolvedValue({ history: rows.slice(3, 6), page: 2, total: 7, page_size: 3 });
    await expect(readHistory(ctx, { source: 'query', page: 2 })).resolves.toMatchObject({
      page: 2, next_page: 3, has_more: true, total: 7,
    });
    expect(ctx.client.apiCall).toHaveBeenCalledExactlyOnceWith('GET', url, { page: 2, page_size: 10, source: 'query' });
  });

  it('兼容无状态、全量历史，预览限制 100 字符，批量全文限制 3 条', async () => {
    const ctx = accountReader();
    ctx.client.apiCall.mockResolvedValue({ history: rows });
    const first = await readHistory(ctx, {});
    expect(first).toMatchObject({ page: 1, next_page: 2, has_more: true, total: 12 });
    expect(first).toHaveProperty('items.length', 10);
    expect(first).toHaveProperty('items.0.preview', expect.stringMatching(/^这是一条.{96}…$/u));
    expect(first).not.toHaveProperty('items.0.status');
    expect(JSON.stringify(first).length).toBeLessThan(3000);
    await expect(readHistory(ctx, { page: 2 })).resolves.toMatchObject({
      page: 2, next_page: null, has_more: false, total: 12, items: [{ chat_id: 'chat-10' }, { chat_id: 'chat-11' }],
    });
    await expect(readHistory(ctx, { page: 3, full: true })).resolves.toMatchObject({
      next_page: 4, items: rows.slice(6, 9).map(({ chat_id, content }) => ({ chat_id, content })),
    });
  });

  it('无分页信息时区分重复首页与末页，兼容旧正文字段，空列表不再翻页', async () => {
    const ctx = accountReader();
    ctx.client.apiCall.mockResolvedValueOnce([rows[0]]).mockResolvedValueOnce([rows[0]])
      .mockResolvedValueOnce({ list: [{ chat_id: 'x', insight_content: '甲' }, { task_id: 'y', result: { content: '乙' } }] })
      .mockResolvedValueOnce(rows.slice(0, 10)).mockResolvedValueOnce({ history: [], has_more: true });
    await expect(readHistory(ctx, { page: 2 })).resolves.toMatchObject({ items: [], has_more: false });
    const last = await readHistory(ctx, { page: 2 });
    expect(last).toMatchObject({ items: [{ chat_id: 'x', preview: '甲' }, { task_id: 'y', preview: '乙' }], has_more: false });
    expect(last).not.toHaveProperty('items.1.chat_id');
    await expect(readHistory(ctx, {})).resolves.toMatchObject({ items: [], has_more: false, next_page: null });
  });

  it.each(['running', 'failed', 'pending', 'unknown'])('%s 不返回残留正文、预览和引用', async status => {
    const ctx = accountReader();
    ctx.client.apiCall.mockResolvedValue([{ ...record, status }]);
    for (const args of [{}, { full: true }, { chat_id: 'chat-0' }]) {
      const result = await readHistory(ctx, args);
      expect(result).toMatchObject('items' in result ? { items: [{ status }] } : { status });
      expect(JSON.stringify(result)).not.toMatch(/完整正文|memo-1|私密推理|临时链接/);
    }
  });

  it.each([{ message: 'error' }, { history: [{}] }, { items: [null] }, { history: rows, page: 2 }])('异常响应不伪装成空列表', async data => {
    const ctx = accountReader();
    ctx.client.apiCall.mockResolvedValue(data);
    await expect(readHistory(ctx, {})).rejects.toBeInstanceOf(FlomoApiError);
  });
});

describe('历史筛选和回查', () => {
  it('拒绝读取其他账号的历史正文', async () => {
    const ctx = accountReader();
    ctx.client.apiCall.mockResolvedValue([{ ...record, user_id: '99' }]);
    await expect(readHistory(ctx, { chat_id: record.chat_id })).rejects.toThrow(FlomoAuthError);
    expect(ctx.client.invalidate).toHaveBeenCalledOnce();
  });

  it('分页重叠时按 chat_id 去重，接口重复返回同一页时提示截断', async () => {
    const ctx = accountReader();
    ctx.client.apiCall.mockResolvedValueOnce({ history: rows.slice(0, 2), has_more: true })
      .mockResolvedValue({ history: rows.slice(1, 3), has_more: true });
    await expect(readHistory(ctx, { template_id: 2 })).resolves.toMatchObject({
      items: [{ chat_id: 'chat-0' }, { chat_id: 'chat-1' }, { chat_id: 'chat-2' }],
      total: null, has_more: false, truncated: true,
    });
    expect(ctx.client.apiCall).toHaveBeenCalledTimes(3);
    await expect(readHistory(ctx, { chat_id: 'another' })).rejects.toThrow(/分页重复/);
  });

  it('按 chat_id 精确匹配，跳过同名任务并在命中后停止', async () => {
    const ctx = accountReader();
    ctx.client.apiCall.mockResolvedValueOnce({ history: [{ ...record, chat_id: 'other', task_id: 'chat-1' }], has_more: true })
      .mockResolvedValueOnce({ history: [rows[1]], has_more: true });
    await expect(readHistory(ctx, { chat_id: 'chat-1' })).resolves.toMatchObject({ content: rows[1].content });
    expect(ctx.client.apiCall.mock.calls).toEqual([1, 2].map(page => ['GET', url, { page, page_size: 50 }]));
  });

  it('没有对应 chat_id 时返回未找到，已完成但缺正文则报告异常', async () => {
    const ctx = accountReader();
    ctx.client.apiCall.mockResolvedValueOnce([record]).mockResolvedValueOnce([{ ...record, content: '  ' }]);
    await expect(readHistory(ctx, { chat_id: record.task_id })).rejects.toBeInstanceOf(FlomoEmptyError);
    await expect(readHistory(ctx, { chat_id: record.chat_id })).rejects.toBeInstanceOf(FlomoApiError);
  });

  it('按生成日期闭区间和模板跨页筛选，来源传给上游，total 只统计匹配项', async () => {
    const ctx = accountReader();
    ctx.client.apiCall.mockResolvedValueOnce({
      history: [{ ...record, chat_id: 'a', created_at: '2026-05-21 00:00:00' }, { ...record, chat_id: 'b', template_id: 3 }, record],
      total: 6, has_more: true,
    }).mockResolvedValueOnce({
      history: [{ ...record, chat_id: 'c', template_name: '每周回顾' }, { ...record, chat_id: 'y', created_at: '2026-05-19 00:00:00' },
        { ...record, created_at: '2026-05-18 23:59:59' }], total: 6, has_more: false,
    });
    await expect(readHistory(ctx, {
      source: 'memo', from: '2026-05-19', to: '2026-05-20', template_id: 2, template_name: '回顾',
    })).resolves.toMatchObject({ items: [{ chat_id: 'chat-0' }, { chat_id: 'y' }], total: 2, has_more: false });
    expect(ctx.client.apiCall).toHaveBeenLastCalledWith('GET', url, { page: 2, page_size: 50, source: 'memo' });
  });

  it('单侧日期筛选排除缺失或无效的日历日期', async () => {
    const ctx = accountReader();
    ctx.client.apiCall.mockResolvedValue([record, rows[1], { ...record, created_at: '2026-02-30' }]);
    for (const args of [{ from: '2026-02-01' }, { to: '2026-05-20' }]) {
      await expect(readHistory(ctx, args)).resolves.toMatchObject({ items: [{ chat_id: 'chat-0' }], total: 1 });
    }
  });

  it('跳过前页匹配项，确认下一页有结果后提前结束扫描', async () => {
    const ctx = accountReader();
    ctx.client.apiCall.mockResolvedValueOnce({ history: rows.slice(0, 6), has_more: true })
      .mockResolvedValueOnce({ history: rows.slice(6, 8), has_more: true });
    await expect(readHistory(ctx, { template_id: 2, page: 2, full: true })).resolves.toMatchObject({
      items: [{ chat_id: 'chat-3' }, { chat_id: 'chat-4' }, { chat_id: 'chat-5' }],
      total: null, has_more: true, next_page: 3, truncated: false,
    });
    expect(ctx.client.apiCall).toHaveBeenCalledTimes(2);
  });

  it('达到扫描上限时区分筛选结果截断和 ID 查找未完成', async () => {
    const ctx = accountReader();
    ctx.client.apiCall.mockImplementation(async (_method, _url, params) => ({
      history: [{ ...record, chat_id: 'id-' + params?.page }], has_more: true,
    }));
    await expect(readHistory(ctx, { from: '2026-06-01' })).resolves.toMatchObject({
      items: [], total: null, next_page: null, truncated: true,
    });
    expect(ctx.client.apiCall).toHaveBeenCalledTimes(15);
    await expect(readHistory(ctx, { chat_id: 'missing' })).rejects.toThrow(/上限/);
    expect(ctx.client.apiCall).toHaveBeenCalledTimes(30);
    await expect(readHistory(ctx, { page: 100_000 })).resolves.toMatchObject({
      next_page: null, has_more: false, truncated: true,
    });
  });

  it.each([new FlomoAuthError(), new FlomoNetworkError(), new FlomoApiError()])('不掩盖上游错误', async error => {
    const ctx = accountReader();
    ctx.client.apiCall.mockRejectedValue(error);
    await expect(readHistory(ctx, { chat_id: 'chat-1' })).rejects.toBe(error);
    expect(ctx.client.apiCall).toHaveBeenCalledTimes(1);
  });

  it('调用前拦截无效参数和 chat_id 混用', async () => {
    const ctx = accountReader();
    for (const args of [
      { chat_id: ' ' }, { chat_id: 'x', page: 1 }, { chat_id: 'x', full: false }, { chat_id: 'x', to: '2026-02-01' },
      { template_id: 0 }, { template_name: '  ' }, { page: 100_001 }, { from: '2026-02-29' },
      { from: '2026-05-01', to: '2026-04-30' },
    ]) await expect(readHistory(ctx, args)).rejects.toBeInstanceOf(FlomoArgumentError);
    expect(ctx.client.apiCall).not.toHaveBeenCalled();
  });
});
