import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FlomoApiError, FlomoAuthError, FlomoNetworkError, FlomoNotFoundError, FlomoWriteUnknownError } from '../src/errors.js';
import { FlomoClient } from '../src/flomo/client.js';
import { v1, v2 } from '../src/flomo/types.js';
import { readTemplates, registerTemplateWrites } from '../src/tools/insight-templates.js';
import type { ToolContext } from '../src/tools/result.js';
import { accountReader } from './helpers.js';

const home = v2('/memo/insight/home');
const detail = v2('/memo/insight/templates/42');
const all = { date_range: 'all', tag_range: 'all', tags: [] };
const scope = {
  date_range: 'custom', start_date: '2026-11-01', end_date: '2026-11-09',
  tag_range: 'exclude', tags: ['生活', '项目/笔记'],
};
const official = { id: 1, category: 'review', title: '回顾', desc: '提示', is_web_search: true, scope, scope_confirmed: false };
const custom = { id: 42, category: 'custom', title: '我的模板', desc: '说明', scope, scope_confirmed: true };
const prompt = '  一行\r\n另一行\n';
const officialGroup = { category: 'review', category_id: 7, category_name: '复盘', templates: [official] };
const customGroup = { category: 'custom', category_id: -3, category_name: '自定义', templates: [custom] };
const apiCall = vi.fn<FlomoClient['apiCall']>();
const reader = accountReader(apiCall);
beforeEach(() => { apiCall.mockReset(); });

describe('洞察模板目录和详情', () => {
  it('分页前按 ID 合并最近、精选和实际分类，目录只给出预览与范围', async () => {
    const cards = Array.from({ length: 10 }, (_, i) => ({ ...official, id: i + 1, prompt, desc: '字'.repeat(200) }));
    apiCall.mockResolvedValue([
      { category: 'recent', category_id: -1, templates: [custom, official] },
      { category: 'featured', category_id: -2, templates: [official] },
      { ...officialGroup, templates: cards }, customGroup,
    ]);
    const page = await readTemplates(reader, 1);
    expect(page).toMatchObject({ page: 1, next_page: 2, has_more: true, total: 11 });
    expect(page).toHaveProperty('items.length', 10);
    expect(page).toHaveProperty('items.0', {
      id: custom.id, title: custom.title, desc: custom.desc, category: '自定义',
      is_custom: true, scope, scope_confirmed: true, is_web_search: null,
    });
    expect(page).toHaveProperty('items.1', {
      ...official, category: '复盘', desc: '字'.repeat(100) + '…', is_custom: false,
    });
    expect(JSON.stringify(page)).not.toContain('prompt');
    expect(await readTemplates(reader, 2)).toMatchObject({ items: [{ id: 10 }], next_page: null, has_more: false });
    expect(await readTemplates(reader, 3)).toMatchObject({ items: [], next_page: null, total: 11 });
    expect(apiCall.mock.calls).toEqual(Array(3).fill(['GET', home]));
  });

  it('按 ID 读取官方主题与点赞，仍以 v2 范围为准，不访问官方不支持的详情接口', async () => {
    const meta = { topic_tags: ['复盘', '计划'], like_count: 0, prompt };
    apiCall.mockResolvedValueOnce([officialGroup]).mockResolvedValueOnce([
      { templates: [{ id: 8, prompt: '其他模板' }, { id: 1, ...meta, scope: all, unknown: '隐藏' }] },
    ]);
    expect(await readTemplates(reader, 1, 1)).toEqual({ ...official, category: '复盘', is_custom: false, ...meta });
    expect(apiCall.mock.calls).toEqual([['GET', home], ['GET', v1('/memo/insight/templates/with_category')]]);
  });

  it('自定义详情只读匹配 ID 的提示词原文', async () => {
    apiCall.mockResolvedValueOnce([customGroup]).mockResolvedValueOnce({ ...custom, prompt, user_id: 42 });
    const result = await readTemplates(reader, 1, 42);
    expect(result).toMatchObject({ id: 42, prompt, is_custom: true, scope });
    expect(result).not.toHaveProperty('user_id');
    expect(apiCall.mock.calls).toEqual([['GET', home], ['GET', detail]]);
    for (const row of [{ id: 41, prompt }, { id: 42 }, { ...custom, prompt, title: '已改名' }]) {
      apiCall.mockResolvedValueOnce([customGroup]).mockResolvedValueOnce(row);
      await expect(readTemplates(reader, 1, 42)).rejects.toBeInstanceOf(FlomoApiError);
    }
  });

  it('只读访问自定义提示词也核验归属', async () => {
    const ctx = accountReader();
    ctx.client.apiCall.mockResolvedValueOnce([customGroup]).mockResolvedValueOnce({ ...custom, prompt, user_id: 99 });
    await expect(readTemplates(ctx, 1, 42)).rejects.toBeInstanceOf(FlomoAuthError);
    expect(ctx.client.invalidate).toHaveBeenCalledOnce();
  });

  it('目录异常不当作空列表，未找到模板不请求详情', async () => {
    for (const value of [
      {}, [{}], [{ templates: [null] }], [{ templates: [{ id: -1, title: '异常' }] }],
      [{ ...customGroup, templates: [official] }],
      [customGroup, { ...officialGroup, templates: [{ ...official, id: custom.id }] }],
    ]) {
      apiCall.mockResolvedValueOnce(value);
      await expect(readTemplates(reader, 1)).rejects.toBeInstanceOf(FlomoApiError);
    }
    apiCall.mockResolvedValueOnce([officialGroup]);
    await expect(readTemplates(reader, 1, 42)).rejects.toBeInstanceOf(FlomoNotFoundError);
    expect(apiCall.mock.calls.every(([, url]) => url === home)).toBe(true);
  });
});

describe('flomo_save_insight_template', () => {
  const name = 'flomo_save_insight_template';
  const owner = { id: '42', name: '', insightRemaining: 0, hasPro: true };
  const save = vi.fn<FlomoClient['saveInsightTemplate']>();
  const verify = vi.fn<FlomoClient['verifyIdentity']>();
  const invalidate = vi.fn();
  const store = { ownerId: owner.id, tryWriteLock: vi.fn(), renewWriteLock: vi.fn(), releaseWriteLock: vi.fn() };
  const create = { action: 'create', title: custom.title, desc: custom.desc, prompt };
  const update = { action: 'update', template_id: 42 };
  const unknown = { status: 'unknown', retryable: false };
  let server: McpServer;
  let client: Client;
  const call = (args: Record<string, unknown>) => client.callTool({ name, arguments: args });

  async function result(args: Record<string, unknown>, error = false) {
    const response = await call(args);
    expect(Boolean(response.isError)).toBe(error);
    if (!Array.isArray(response.content) || response.content[0]?.type !== 'text') throw new Error('缺少 MCP 文本结果');
    return JSON.parse(response.content[0].text);
  }

  beforeEach(async () => {
    server = new McpServer({ name: 'template-test', version: '0' });
    client = new Client({ name: 'template-test-client', version: '0' });
    const flomo = new FlomoClient({ account: null, password: null, accessToken: null });
    flomo.apiCall = apiCall;
    flomo.saveInsightTemplate = save.mockReset().mockResolvedValue({ id: 42 });
    flomo.verifyIdentity = verify.mockReset().mockResolvedValue(owner);
    flomo.invalidate = invalidate.mockReset();
    store.tryWriteLock.mockReset().mockReturnValue('lease');
    store.renewWriteLock.mockReset().mockReturnValue(true);
    store.releaseWriteLock.mockReset();
    registerTemplateWrites(server, { client: flomo, store } as unknown as ToolContext);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
  });

  afterEach(async () => {
    await client.close();
    await server.close();
  });

  it('仅允许创建或编辑，拒绝混用、删除、额外字段和不明确的范围', async () => {
    const { tools } = await client.listTools();
    expect(tools).toMatchObject([{ name, annotations: { readOnlyHint: false, idempotentHint: false } }]);
    for (const args of [
      {}, { ...create, action: 'delete' }, { ...create, template_id: 42 }, { ...create, generate: true },
      { ...create, prompt: '   ' }, { ...create, desc: undefined }, update, { action: 'update', prompt },
      { ...update, template_id: 0, desc: '说明' }, { ...update, title: '' },
      ...[{}, { date_range: 'custom' }, { ...scope, start_date: '2026-11-10' }, { ...scope, end_date: '2026-11-31' },
        { ...scope, date_range: 'today' }, { date_range: 'tomorrow' }, { tags: ['标签'] },
        { ...scope, tags: ['# '] }, { tag_range: 'exclude' }, { ...scope, tag_range: 'all' },
        { ...scope, extra: 1 }].map(scope => ({ ...update, scope })),
    ]) expect((await call(args)).isError, JSON.stringify(args)).toBe(true);
    expect(verify).not.toHaveBeenCalled();
    expect(apiCall).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it('新建只提交一次，默认全部笔记，核对目录和提示词后才确认，不消费生成额度', async () => {
    apiCall.mockResolvedValueOnce([]).mockResolvedValueOnce([{ ...customGroup, templates: [{ ...custom, scope: all }] }])
      .mockResolvedValueOnce({ id: 42, prompt });
    expect(await result(create)).toEqual({ status: 'confirmed', template_id: 42, title: create.title, scope: all });
    expect(save).toHaveBeenCalledExactlyOnceWith({ title: create.title, desc: create.desc, prompt, scope: all }, undefined, false);
    expect(apiCall.mock.calls).toEqual([['GET', home], ['GET', home], ['GET', detail]]);
    expect(store.releaseWriteLock).toHaveBeenCalledOnce();
  });

  it('仅改自定义时间时保留标题、描述、完整提示词、多标签和筛选方式，移除旧起止日', async () => {
    const next = { date_range: 'last_month', tag_range: 'exclude', tags: scope.tags };
    apiCall.mockResolvedValueOnce([customGroup]).mockResolvedValueOnce({ id: 42, prompt })
      .mockResolvedValueOnce([{ ...customGroup, templates: [{ ...custom, scope: next }] }])
      .mockResolvedValueOnce({ id: 42, prompt });
    expect(await result({ ...update, scope: { date_range: next.date_range } })).toMatchObject({ status: 'confirmed' });
    expect(save).toHaveBeenCalledExactlyOnceWith({ title: custom.title, desc: custom.desc, prompt, scope: next }, 42, false);
    expect(apiCall.mock.calls).toEqual([['GET', home], ['GET', detail], ['GET', home], ['GET', detail]]);
  });

  it('更改提示词与标签可保留原日期', async () => {
    const next = { ...scope, tag_range: 'include', tags: ['阅读'] };
    apiCall.mockResolvedValueOnce([customGroup]).mockResolvedValueOnce({ id: 42, prompt })
      .mockResolvedValueOnce([{ ...customGroup, templates: [{ ...custom, scope: next }] }])
      .mockResolvedValueOnce({ id: 42, prompt: '新提示' });
    await result({ ...update, prompt: '新提示', scope: { tag_range: 'include', tags: ['#阅读', '阅读'] } });
    expect(save).toHaveBeenCalledExactlyOnceWith({ title: custom.title, desc: custom.desc, prompt: '新提示', scope: next }, 42, false);
  });

  it('成功的 PUT 未返回 ID 时按原 ID 回读，提示词不符则保持未知', async () => {
    save.mockResolvedValueOnce(null).mockResolvedValueOnce({});
    for (const match of [true, false]) {
      apiCall.mockResolvedValueOnce([customGroup]).mockResolvedValueOnce({ id: 42, prompt })
        .mockResolvedValueOnce([customGroup]).mockResolvedValueOnce({ id: 42, prompt: match ? '新提示' : prompt });
      expect(await result({ ...update, prompt: '新提示' }, !match)).toMatchObject(match
        ? { status: 'confirmed', template_id: 42 } : unknown);
    }
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('官方模板只能向 scope 接口提交范围，从目录回读并核对', async () => {
    const next = { ...scope, tag_range: 'all', tags: [] };
    apiCall.mockResolvedValueOnce([officialGroup]).mockResolvedValueOnce([officialGroup])
      .mockResolvedValueOnce([{ ...officialGroup, templates: [{ ...official, scope: next, scope_confirmed: true }] }]);
    save.mockResolvedValueOnce({ id: 1 });
    expect(await result({ action: 'update', template_id: 1, prompt }, true)).toHaveProperty('code', 'invalid_argument');
    expect(await result({ action: 'update', template_id: 1, scope: { tag_range: 'all' } })).toHaveProperty('status', 'confirmed');
    expect(save).toHaveBeenCalledExactlyOnceWith(next, 1, true);
    expect(apiCall.mock.calls).toEqual(Array(3).fill(['GET', home]));
  });

  it('不以新建代替修改，拒绝编辑未知类型、未知范围及缺失原提示词的模板', async () => {
    apiCall.mockResolvedValueOnce([]).mockResolvedValueOnce([{ category: 'recent', templates: [custom] }])
      .mockResolvedValueOnce([{ category: 'unknown', category_id: 55, templates: [custom] }])
      .mockResolvedValueOnce([{ ...customGroup, templates: [{ ...custom, scope: { ...scope, unknown: 1 } }] }])
      .mockResolvedValueOnce([customGroup]).mockResolvedValueOnce({ id: 42 });
    for (const code of ['not_found', 'invalid_argument', 'invalid_argument', 'upstream_error', 'upstream_error']) {
      expect(await result({ ...update, scope: { date_range: 'today' } }, true)).toHaveProperty('code', code);
    }
    expect(save).not.toHaveBeenCalled();
    expect(store.releaseWriteLock).toHaveBeenCalledTimes(5);
  });

  it('账号更换、AI 关闭、不是 PRO、原模板归属不符或锁失效时均不写入', async () => {
    verify.mockResolvedValueOnce({ ...owner, id: '43' }).mockResolvedValueOnce({ ...owner, aiEnabled: false })
      .mockResolvedValueOnce({ ...owner, hasPro: false });
    for (const code of ['auth_required', 'ai_disabled', 'pro_required']) {
      expect(await result(create, true)).toHaveProperty('code', code);
    }
    expect(apiCall).not.toHaveBeenCalled();
    apiCall.mockResolvedValueOnce([customGroup]).mockResolvedValueOnce({ id: 42, user_id: 43, prompt }).mockResolvedValueOnce([]);
    expect(await result({ ...update, title: '改名' }, true)).toHaveProperty('code', 'auth_required');
    expect(invalidate).toHaveBeenCalledTimes(2);
    store.renewWriteLock.mockReturnValueOnce(false);
    expect(await result(create, true)).toHaveProperty('code', 'invalid_argument');
    expect(save).not.toHaveBeenCalled();
  });

  it('回执缺少 ID、账号不符、创建返回已有 ID 或网络中断时，结果未知且不重试', async () => {
    apiCall.mockResolvedValue([customGroup]);
    save.mockResolvedValueOnce({}).mockResolvedValueOnce({ id: 55, owner_id: 43 })
      .mockResolvedValueOnce({ id: 42 }).mockRejectedValueOnce(new FlomoWriteUnknownError());
    for (let n = 1; n <= 4; n++) {
      expect(await result(create, true)).toMatchObject(unknown);
      expect(save).toHaveBeenCalledTimes(n);
    }
    expect(invalidate).toHaveBeenCalledOnce();
    expect(store.releaseWriteLock).toHaveBeenCalledTimes(4);
  });

  it('修改后 ID、范围、提示词不符或回读失败不得确认', async () => {
    const readBefore = () => apiCall.mockResolvedValueOnce([customGroup]).mockResolvedValueOnce({ id: 42, prompt });
    save.mockResolvedValueOnce({ id: 5 }).mockResolvedValueOnce({ id: 42, prompt: '回执内容不匹配' });
    readBefore();
    readBefore();
    readBefore().mockResolvedValueOnce([{ ...customGroup, templates: [{ ...custom, scope: all }] }]);
    readBefore().mockResolvedValueOnce([customGroup]).mockResolvedValueOnce({ id: 42, prompt });
    readBefore().mockRejectedValueOnce(new FlomoNetworkError());
    for (let n = 1; n <= 5; n++) {
      expect(await result({ ...update, prompt: '改写' }, true)).toMatchObject(unknown);
      expect(save).toHaveBeenCalledTimes(n);
    }
  });
});
