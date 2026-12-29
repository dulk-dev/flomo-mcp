import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FlomoClient } from '../src/flomo/client.js';
import { v1 } from '../src/flomo/types.js';
import { registerInsights } from '../src/tools/insight.js';
import type { ToolContext } from '../src/tools/result.js';

describe('flomo_insights MCP 入口', () => {
  let server: McpServer;
  let client: Client;
  const apiCall = vi.fn<FlomoClient['apiCall']>();
  const call = (args: Record<string, unknown>) => client.callTool({ name: 'flomo_insights', arguments: args });

  beforeEach(async () => {
    server = new McpServer({ name: 'insights-test-server', version: '0' });
    client = new Client({ name: 'insights-test-client', version: '0' });
    const flomo = new FlomoClient({ account: null, password: null, accessToken: null });
    flomo.apiCall = apiCall.mockReset();
    registerInsights(server, { client: flomo } as ToolContext);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
  });

  afterEach(async () => {
    await client.close();
    await server.close();
  });

  it('只公开历史、模板和单条查询的三个参数', async () => {
    const { tools } = await client.listTools();
    expect(tools.map(t => t.name)).toEqual(['flomo_insights']);
    const input = tools[0].inputSchema;
    expect(Object.keys(input.properties ?? {}).sort()).toEqual(['chat_id', 'page', 'view']);
    expect(input.properties?.view).toMatchObject({ enum: ['history', 'templates'] });
    expect(input.additionalProperties).toBe(false);
  });

  it('所有正常入口均只访问允许的读取接口', async () => {
    apiCall.mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce({ chat_id: '42', content: '全文' });
    for (const input of [{}, { view: 'templates' }, { view: 'history', chat_id: '42' }]) {
      expect((await call(input)).isError).toBeFalsy();
    }
    expect(apiCall.mock.calls).toEqual([
      ['GET', v1('/memo/insight/history'), { page: 1, page_size: 10 }],
      ['GET', v1('/memo/insight/templates/with_category')],
      ['GET', v1('/memo/insight/tasks/42'), { mark_viewed: 0 }],
    ]);
  });

  it('拒绝生成、旧参数和非法组合，校验失败时不发出请求', async () => {
    for (const input of [
      { mode: 'memo', slug: 'abcd' }, { mode: 'query', template_id: '1' }, { mode: 'related', slug: 'abcd' },
      { view: 'query' }, { view: 'generate' }, { full: true }, { keyword: '测试' },
      { page: -1 }, { page: 0 }, { page: 1.2 }, { page: '2' }, { page: 100_001 },
      { chat_id: '  ' }, { chat_id: '..' }, { chat_id: 'id', page: 1 }, { chat_id: 'id', view: 'templates' },
    ]) {
      expect((await call(input)).isError, JSON.stringify(input)).toBe(true);
    }
    expect(apiCall).not.toHaveBeenCalled();
  });
});
