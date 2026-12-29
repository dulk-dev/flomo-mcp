import { describe, expect, it, vi } from 'vitest';
import { FlomoApiError, FlomoAuthError, FlomoEmptyError, FlomoNetworkError, FlomoNotFoundError } from '../src/errors.js';
import type { FlomoClient } from '../src/flomo/client.js';
import { v1 } from '../src/flomo/types.js';
import { readInsights } from '../src/tools/insight.js';

function fixture() {
  return { apiCall: vi.fn<FlomoClient['apiCall']>() };
}

const rows = Array.from({ length: 12 }, (_, i) => ({
  chat_id: `chat-${i}`,
  task_id: `task-${i}`,
  formatted_title: `洞察 ${i}`,
  created_at: '2026-05-20 12:00:00',
  content: '<p>' + '这是一条很长的洞察'.repeat(500) + '</p>',
}));

describe('洞察目录', () => {
  it('上游返回全部记录时分页，截短预览且不带正文', async () => {
    const client = fixture();
    client.apiCall.mockResolvedValue({ history: rows });
    const first = await readInsights(client, {});
    expect(first).toMatchObject({ page: 1, next_page: 2, has_more: true, total: 12 });
    expect(first).toHaveProperty('items.length', 10);
    expect(first).toHaveProperty('items.0.title', '洞察 0');
    expect(first).toHaveProperty('items.0.preview', expect.stringMatching(/^这是一条.{96}…$/u));
    expect(first).not.toHaveProperty('items.0.content');
    expect(JSON.stringify(first).length).toBeLessThan(3000);

    const second = await readInsights(client, { view: 'history', page: 2 });
    expect(second).toMatchObject({
      page: 2, next_page: null, has_more: false, total: 12,
      items: [{ chat_id: 'chat-10' }, { chat_id: 'chat-11' }],
    });
    expect(client.apiCall).toHaveBeenLastCalledWith('GET', v1('/memo/insight/history'), { page: 2, page_size: 10 });
    await expect(readInsights(client, { page: 3 })).resolves.toMatchObject({ items: [], has_more: false });
  });

  it('上游分页时兼容不同列表和正文字段，并保留末页', async () => {
    const client = fixture();
    client.apiCall.mockResolvedValueOnce({ items: [{ task_id: 'a', result: { content: '甲' } }], has_next: true })
      .mockResolvedValueOnce({ list: [{ id: 3, insight_content: '乙' }], page: 2, page_size: 10, total: 21 })
      .mockResolvedValueOnce({ history: [rows[0]], has_more: false });
    await expect(readInsights(client, {})).resolves.toMatchObject({
      items: [{ chat_id: 'a', preview: '甲' }], has_more: true, next_page: 2,
    });
    await expect(readInsights(client, { page: 2 })).resolves.toMatchObject({
      items: [{ chat_id: '3', preview: '乙' }], has_more: true, next_page: 3,
    });
    await expect(readInsights(client, { page: 3 })).resolves.toMatchObject({
      items: [{ chat_id: 'chat-0' }], has_more: false, next_page: null,
    });
  });

  it('空历史和空模板正常返回空列表，不提示继续翻页', async () => {
    const client = fixture();
    client.apiCall.mockResolvedValueOnce([]).mockResolvedValueOnce({ history: [], has_more: true }).mockResolvedValueOnce([]);
    for (const args of [{}, { page: 2 }, { view: 'templates' }] as const) {
      await expect(readInsights(client, args)).resolves.toMatchObject({ items: [], has_more: false, next_page: null });
    }
  });

  it('没有分页信息时，区分重复的首页和真实的短末页', async () => {
    const client = fixture();
    client.apiCall.mockResolvedValueOnce([rows[0]]).mockResolvedValueOnce([rows[0]])
      .mockResolvedValueOnce([rows[10]]).mockResolvedValueOnce(rows.slice(0, 10));
    await expect(readInsights(client, { page: 2 })).resolves.toMatchObject({ items: [], has_more: false });
    await expect(readInsights(client, { page: 2 })).resolves.toMatchObject({
      items: [{ chat_id: 'chat-10' }], has_more: false,
    });
  });

  it('服务端调小分页大小时，按实际页大小判断还有没有下一页', async () => {
    const client = fixture();
    client.apiCall.mockResolvedValueOnce({ list: rows.slice(0, 3), limit: 3, total: 5 });
    await expect(readInsights(client, {})).resolves.toMatchObject({ has_more: true, next_page: 2 });
  });

  it('按分类展开模板，分页并隐藏冗长的说明', async () => {
    const client = fixture();
    client.apiCall.mockResolvedValue([
      { category_name: '常用', templates: rows.slice(0, 10).map((_, id) => ({ id, title: '本周总结' })) },
      { category: '其他', templates: [{ id: 18, title: '回顾', desc: '字'.repeat(2000) }] },
    ]);
    const result = await readInsights(client, { view: 'templates', page: 2 });
    expect(result).toEqual({
      items: [{ id: 18, category: '其他', title: '回顾', desc: '字'.repeat(100) + '…' }],
      page: 2, has_more: false, total: 11, next_page: null,
    });
    expect(client.apiCall).toHaveBeenCalledWith('GET', v1('/memo/insight/templates/with_category'));
  });

  it('异常响应不伪装成空列表', async () => {
    const client = fixture();
    client.apiCall.mockResolvedValueOnce({ message: 'error' }).mockResolvedValueOnce([{}]).mockResolvedValueOnce({ items: [null] });
    await expect(readInsights(client, {})).rejects.toBeInstanceOf(FlomoApiError);
    await expect(readInsights(client, { view: 'templates' })).rejects.toBeInstanceOf(FlomoApiError);
    await expect(readInsights(client, {})).rejects.toBeInstanceOf(FlomoApiError);
  });
});

describe('单条洞察全文', () => {
  it('历史给出模板和来源供选题去重，全文保留首尾空白与换行', async () => {
    const client = fixture();
    const body = '  ## 回顾\r\n完整正文\n\n';
    const meta = { template_id: 2, template_name: '回顾', source: 'query' };
    const record = { ...rows[0], ...meta, content: body };
    client.apiCall.mockResolvedValueOnce([record]).mockResolvedValueOnce(record);
    expect(await readInsights(client, {})).toMatchObject({ items: [{ ...meta, preview: body.trim() }] });
    expect(await readInsights(client, { chat_id: 'chat-0' })).toMatchObject({ ...meta, content: body });
  });

  it.each([rows[0], { task: rows[0] }, { data: rows[0] }, { insight: rows[0] }])('兼容任务包装，读取时不标记已读', async response => {
    const client = fixture();
    client.apiCall.mockResolvedValue(response);
    await expect(readInsights(client, { chat_id: 'chat-0' })).resolves.toMatchObject({
      chat_id: 'chat-0', content: rows[0].content, title: '洞察 0',
    });
    expect(client.apiCall).toHaveBeenCalledExactlyOnceWith('GET', v1('/memo/insight/tasks/chat-0'), { mark_viewed: 0 });
  });

  it('任务不存在或任务未附正文时，按 chat_id 翻查历史', async () => {
    const client = fixture();
    client.apiCall.mockRejectedValueOnce(new FlomoNotFoundError())
      .mockResolvedValueOnce({ history: [rows[0]], has_more: true })
      .mockResolvedValueOnce({ history: [rows[1]], has_more: false })
      .mockResolvedValueOnce({ chat_id: 'chat-1' })
      .mockResolvedValueOnce([rows[1]]);
    for (let i = 0; i < 2; i++) {
      await expect(readInsights(client, { chat_id: 'chat-1' })).resolves.toMatchObject({ content: rows[1].content });
    }
    expect(client.apiCall).toHaveBeenNthCalledWith(3, 'GET', v1('/memo/insight/history'), { page: 2, page_size: 50 });
  });

  it('确实没有对应全文时返回未找到', async () => {
    const client = fixture();
    client.apiCall.mockRejectedValueOnce(new FlomoNotFoundError()).mockResolvedValueOnce([]);
    await expect(readInsights(client, { chat_id: 'missing' })).rejects.toBeInstanceOf(FlomoEmptyError);
  });

  it('按 ID 回查全量历史时，只下载一次且查找范围不局限于首页', async () => {
    const client = fixture();
    const all = Array.from({ length: 75 }, (_, i) => ({ chat_id: String(i), content: String(i) }));
    client.apiCall.mockRejectedValueOnce(new FlomoNotFoundError()).mockResolvedValue(all);
    await expect(readInsights(client, { chat_id: '74' })).resolves.toMatchObject({ content: '74' });
    expect(client.apiCall).toHaveBeenCalledTimes(2);
  });

  it('遇到持续声称还有下一页的上游时，限制历史回查请求数', async () => {
    const client = fixture();
    client.apiCall.mockRejectedValueOnce(new FlomoNotFoundError())
      .mockResolvedValue({ history: [rows[0]], has_more: true });
    await expect(readInsights(client, { chat_id: 'missing' })).rejects.toBeInstanceOf(FlomoApiError);
    expect(client.apiCall).toHaveBeenCalledTimes(16);
  });

  it('不得把其他洞察的正文当作查询结果', async () => {
    const client = fixture();
    client.apiCall.mockResolvedValue(rows[1]);
    await expect(readInsights(client, { chat_id: 'chat-0' })).rejects.toBeInstanceOf(FlomoApiError);
  });

  it.each([new FlomoAuthError(), new FlomoNetworkError(), new FlomoApiError()])('不掩盖上游错误', async error => {
    const client = fixture();
    client.apiCall.mockRejectedValue(error);
    await expect(readInsights(client, { chat_id: 'chat-1' })).rejects.toBe(error);
    expect(client.apiCall).toHaveBeenCalledTimes(1);
  });
});
