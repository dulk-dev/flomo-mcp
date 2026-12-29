import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FlomoFeatureError, FlomoNetworkError } from '../src/errors.js';
import { FlomoClient } from '../src/flomo/client.js';
import { v1 } from '../src/flomo/types.js';
import { registerMemory } from '../src/tools/memory.js';
import type { ToolContext } from '../src/tools/result.js';

const owner = { id: '42', name: '', insightRemaining: null };
const archive = {
  user_id: 42, status: 'completed', memo_count: 32, memory_count: 2,
  user_md: '  # 用户画像\r\n偏好散步\n', memory_md: '## 近况\n\n准备徒步  ',
  questions: ['私密问题'], error_message: '上游原文',
};
const fragment = { id: 1, content: '常在周末散步', type: 'trait', kind: 'hobby', evidence_count: 3 };

describe('flomo_memory', () => {
  let server: McpServer;
  let client: Client;
  const api = vi.fn<FlomoClient['apiCall']>();
  const verify = vi.fn<FlomoClient['verifyIdentity']>();
  const invalidate = vi.fn<FlomoClient['invalidate']>();
  const call = (args: Record<string, unknown>) => client.callTool({ name: 'flomo_memory', arguments: args });

  async function read(args: Record<string, unknown>, error = false) {
    const result = await call(args);
    expect(Boolean(result.isError)).toBe(error);
    if (!Array.isArray(result.content) || result.content[0]?.type !== 'text') throw new Error('缺少 MCP 文本结果');
    return JSON.parse(result.content[0].text);
  }

  beforeEach(async () => {
    server = new McpServer({ name: 'memory-test-server', version: '0' });
    client = new Client({ name: 'memory-test-client', version: '0' });
    const flomo = new FlomoClient({ accessToken: null, account: null, password: null });
    flomo.apiCall = api.mockReset();
    flomo.verifyIdentity = verify.mockReset().mockResolvedValue({ ...owner, hasMax: true });
    flomo.invalidate = invalidate.mockReset();
    registerMemory(server, { client: flomo, store: { ownerId: owner.id } } as ToolContext);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
  });

  afterEach(async () => {
    await client.close();
    await server.close();
  });

  it('只接受四种只读视图，拒绝写入和非法分页后不访问 flomo', async () => {
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({
      name: 'flomo_memory', description: expect.stringContaining('MAX'), annotations: { readOnlyHint: true },
      inputSchema: { additionalProperties: false, properties: { view: { enum: ['status', 'profile', 'context', 'fragments'] } } },
    });
    for (const args of [
      { view: 'generate' }, { view: 'delete' }, { user_md: '修改' }, { id: '1' }, { page: 1 },
      { view: 'status', page: 2 }, { view: 'profile', page: 1 }, { view: 'context', page: 1 },
      ...[0, -1, 1.2, 100_001, '1'].map(page => ({ view: 'fragments', page })),
    ]) {
      expect((await call(args)).isError, JSON.stringify(args)).toBe(true);
    }
    expect(verify).not.toHaveBeenCalled();
    expect(api).not.toHaveBeenCalled();
  });

  it('默认仅返回状态和计数，指定文档才返回对应 Markdown 原文', async () => {
    verify.mockResolvedValueOnce(owner);
    api.mockResolvedValue(archive);
    for (const args of [{}, { view: 'status' }]) {
      expect(await read(args)).toEqual({ status: 'completed', memo_count: 32, memory_count: 2 });
    }
    expect(await read({ view: 'profile' })).toEqual({ status: 'completed', view: 'profile', content: archive.user_md });
    expect(await read({ view: 'context' })).toEqual({ status: 'completed', view: 'context', content: archive.memory_md });
    expect(verify).toHaveBeenCalledTimes(4);
    expect(api.mock.calls).toEqual(Array(4).fill(['GET', v1('/memories/coldstart')]));
  });

  it.each(['none', 'pending', 'loading', 'extracting', 'merging', 'failed'])(
    '%s 时不返回旧文档、不轮询或重新生成', async status => {
      api.mockResolvedValue({ ...archive, status, batch_completed: 1, batch_total: 3 });
      const message = status === 'none' ? /尚未生成/ : status === 'failed' ? /失败/ : /正在生成/;
      expect(await read({ view: 'profile' })).toEqual({
        status, memo_count: 32, memory_count: 2, batch_completed: 1, batch_total: 3,
        message: expect.stringMatching(message),
      });
      expect(api).toHaveBeenCalledExactlyOnceWith('GET', v1('/memories/coldstart'));
    },
  );

  it('档案已生成但所选文档为空时明确说明，不替换为另一份文档', async () => {
    api.mockResolvedValueOnce({ ...archive, user_md: '  \n' }).mockResolvedValueOnce({ ...archive, memory_md: null });
    for (const view of ['profile', 'context']) {
      expect(await read({ view })).toEqual({ status: 'completed', view, message: expect.stringMatching(/暂无内容/) });
    }
  });

  it('碎片只读指定页，按白名单返回字段，末页和空页不提示继续', async () => {
    const items = Array.from({ length: 10 }, (_, i) => ({ ...fragment, id: i + 1 }));
    api.mockResolvedValueOnce({ memories: items.map(item => ({ ...item, user_id: '42', evidence: ['私密证据'] })) })
      .mockResolvedValueOnce({ memories: [{ id: '11', content: '徒步' }], total: 11 })
      .mockResolvedValueOnce({ memories: [], has_more: true });
    expect(await read({ view: 'fragments' })).toEqual({ items, page: 1, total: null, has_more: true, next_page: 2 });
    expect(await read({ view: 'fragments', page: 2 })).toEqual({
      items: [{ id: '11', content: '徒步' }], page: 2, total: 11, has_more: false, next_page: null,
    });
    expect(await read({ view: 'fragments', page: 3 })).toMatchObject({ items: [], has_more: false, next_page: null });
    expect(api.mock.calls).toEqual([1, 2, 3].map(page => ['GET', v1('/memories'), { page, page_size: 10 }]));
  });

  it('按服务端页大小或明确的下一页标志分页，限制最大页码，拒绝错页', async () => {
    api.mockResolvedValueOnce({ memories: [fragment], page: 1, page_size: 1, total: 2 })
      .mockResolvedValueOnce({ memories: [fragment], page: 2, page_size: 1, has_more: false })
      .mockResolvedValueOnce({ memories: [fragment], has_more: true })
      .mockResolvedValueOnce({ memories: [fragment], page: 1 });
    expect(await read({ view: 'fragments' })).toMatchObject({ next_page: 2 });
    expect(await read({ view: 'fragments', page: 2 })).toMatchObject({ next_page: null });
    expect(await read({ view: 'fragments', page: 100_000 })).toMatchObject({ next_page: null });
    expect(await read({ view: 'fragments', page: 2 }, true)).toMatchObject({ code: 'upstream_error' });
  });

  it('账号变更、明确非 MAX 或 AI 关闭时不读取记忆', async () => {
    verify.mockResolvedValueOnce({ ...owner, hasMax: false, hasPro: true })
      .mockResolvedValueOnce({ ...owner, hasMax: true, aiEnabled: false })
      .mockResolvedValueOnce({ ...owner, id: '43' });
    for (const code of ['max_required', 'ai_disabled', 'auth_required']) {
      expect(await read({ view: 'fragments' }, true)).toMatchObject({ code });
    }
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(api).not.toHaveBeenCalled();
  });

  it('未知会员状态时由上游确认权益，不把拒绝访问误报为未生成', async () => {
    verify.mockResolvedValueOnce(owner);
    api.mockRejectedValueOnce(new FlomoFeatureError('max_required', '需要 MAX。'));
    expect(await read({}, true)).toMatchObject({ code: 'max_required' });
    expect(api).toHaveBeenCalledExactlyOnceWith('GET', v1('/memories/coldstart'));
    expect(invalidate).not.toHaveBeenCalled();
  });

  it.each([
    ['profile', { ...archive, owner_id: '43' }],
    ['context', { ...archive, user_id: [42] }],
    ['fragments', { user_id: 43, memories: [fragment] }],
    ['fragments', { memories: [fragment, { ...fragment, creator_id: '43' }] }],
  ])('拒绝 %s 中异常或不匹配的账号标识并使登录失效', async (view, data) => {
    api.mockResolvedValue(data);
    const result = await read({ view }, true);
    expect(result).toEqual({ code: 'auth_required', message: expect.stringMatching(/账号/) });
    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  it('无法识别的响应与网络失败不会被误报为未生成或空列表', async () => {
    for (const data of [null, {}, { status: 'unknown' }, { ...archive, user_md: { private: true } }]) {
      api.mockResolvedValueOnce(data);
      expect(await read({ view: 'profile' }, true)).toMatchObject({ code: 'upstream_error' });
    }
    for (const data of [
      {}, { memories: [null] }, { memories: [{ ...fragment, content: {} }] }, { memories: Array(11).fill(fragment) },
    ]) {
      api.mockResolvedValueOnce(data);
      expect(await read({ view: 'fragments' }, true)).toMatchObject({ code: 'upstream_error' });
    }
    api.mockRejectedValueOnce(new FlomoNetworkError());
    expect(await read({}, true)).toMatchObject({ code: 'offline' });
  });
});
