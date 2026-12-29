import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FlomoClient } from '../src/flomo/client.js';
import { v2 } from '../src/flomo/types.js';
import { registerInsights } from '../src/tools/insight.js';
import type { ToolContext } from '../src/tools/result.js';
import { openStore } from './helpers.js';

describe('flomo_insights MCP 入口', () => {
  let server: McpServer;
  let client: Client;
  const apiCall = vi.fn<FlomoClient['apiCall']>();
  const verify = vi.fn<FlomoClient['verifyIdentity']>();
  const call = (args: Record<string, unknown>) => client.callTool({ name: 'flomo_insights', arguments: args });
  const submit = (args: Record<string, unknown>) => client.callTool({ name: 'flomo_generate_insight', arguments: args });

  beforeEach(async () => {
    server = new McpServer({ name: 'insights-test-server', version: '0' });
    client = new Client({ name: 'insights-test-client', version: '0' });
    const flomo = new FlomoClient({ account: null, password: null, accessToken: null });
    flomo.apiCall = apiCall.mockReset();
    flomo.verifyIdentity = verify.mockReset().mockResolvedValue({ id: '42', name: '', insightRemaining: 1 });
    registerInsights(server, { client: flomo, store: openStore() } as ToolContext);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
  });

  afterEach(async () => {
    await client.close();
    await server.close();
  });

  it('查额度和进度仍是只读，生成必须独立调用', async () => {
    const { tools } = await client.listTools();
    expect(tools.map(t => t.name)).toEqual(['flomo_insights', 'flomo_generate_insight']);
    const input = tools[0].inputSchema;
    expect(Object.keys(input.properties ?? {})).toEqual(expect.arrayContaining(['chat_id', 'page', 'task_id', 'view', 'full', 'from', 'to', 'source', 'insight_id']));
    expect(input.properties?.view).toMatchObject({ enum: ['history', 'templates', 'quota', 'tasks', 'perspectives'] });
    expect(input.additionalProperties).toBe(false);
    expect(tools[0].annotations?.readOnlyHint).toBe(true);
    expect(tools[1].annotations).toMatchObject({ readOnlyHint: false, idempotentHint: false });
    const fields = tools[1].inputSchema.properties;
    expect(fields?.search_ref).toEqual({ type: 'string', format: 'uuid' });
    for (const name of ['from', 'to']) {
      expect(fields?.[name]).toEqual({ type: 'string', format: 'date' });
    }
  });

  it('工具定义与提交入口对全部 32 种来源组合的判断一致', async () => {
    const { tools } = await client.listTools();
    const generate = tools.find(t => t.name === 'flomo_generate_insight')!;
    const validate = new AjvJsonSchemaValidator().getValidator(generate.inputSchema);
    const fields = Object.entries({
      template_id: 2, memo_id: 'memo', related_to: 'seed', search_ref: randomUUID(), origin_insight_id: 'report',
    });
    const allowed = [
      'template_id', 'memo_id', 'related_to', 'search_ref', 'template_id+search_ref', 'template_id+origin_insight_id',
    ];
    // Stop valid submissions at the quota check, before fetching any notes or creating a task.
    verify.mockResolvedValue({ id: '42', name: '', insightRemaining: 0 });
    for (let mask = 0; mask < 2 ** fields.length; mask++) {
      const args = Object.fromEntries(fields.filter((_, index) => mask & (1 << index)));
      const source = Object.keys(args).join('+');
      const valid = allowed.includes(source);
      expect(validate(args).valid, source).toBe(valid);
      const response = await submit(args);
      expect(JSON.stringify(response.content), source).toContain(valid ? 'quota_exhausted' : 'invalid_argument');
    }
    expect(verify).toHaveBeenCalledTimes(allowed.length);
    expect(apiCall).not.toHaveBeenCalled();
  });

  it('所有正常入口均只访问允许的读取接口', async () => {
    apiCall.mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([{ chat_id: '42', content: '全文' }]);
    for (const input of [{}, { view: 'templates' }, { view: 'history', chat_id: '42' }]) {
      expect((await call(input)).isError).toBeFalsy();
    }
    expect(apiCall.mock.calls).toEqual([
      ['GET', v2('/memo/insight/history'), { page: 1, page_size: 10 }],
      ['GET', v2('/memo/insight/home')],
      ['GET', v2('/memo/insight/history'), { page: 1, page_size: 50 }],
    ]);
  });

  it('拒绝生成、旧参数和非法组合，校验失败时不发出请求', async () => {
    for (const input of [
      { mode: 'memo', slug: 'abcd' }, { mode: 'query', template_id: '1' }, { mode: 'related', slug: 'abcd' },
      { view: 'query' }, { view: 'generate' }, { full: 'true' }, { keyword: '测试' },
      { view: 'templates', full: true }, { view: 'templates', page: 1, template_id: 2 },
      { view: 'tasks', from: '2026-01-01' }, { view: 'perspectives' }, { insight_id: '42' },
      { view: 'perspectives', insight_id: '..' }, { view: 'perspectives', insight_id: '42', page: 1 },
      { page: -1 }, { page: 0 }, { page: 1.2 }, { page: '2' }, { page: 100_001 },
      { chat_id: '  ' }, { chat_id: '..' }, { chat_id: 'id', page: 1 }, { chat_id: 'id', view: 'templates' },
      { task_id: '' }, { task_id: '..' }, { task_id: 'a/b' }, { task_id: 'foo', page: 1 },
      { task_id: 'a', chat_id: 'b' }, { task_id: 'a', view: 'templates' },
      { view: 'quota', page: 1 }, { view: 'quota', chat_id: 'id' }, { view: 'quota', task_id: 'id' },
    ]) {
      expect((await call(input)).isError, JSON.stringify(input)).toBe(true);
    }
    expect(apiCall).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
  });

  it('拒绝模糊和无效的生成范围，校验前不访问 flomo', async () => {
    for (const input of [
      {}, { template_id: 0 }, { template_id: 1.2 }, { template_id: -1 }, { template_id: true },
      { template_id: 2, from: '2026-01-01' }, { template_id: 2, to: '2026-01-01' },
      { template_id: 2, from: '2026-02-29', to: '2026-03-01' },
      { template_id: 2, from: '2026-03-01', to: '2026-02-28' },
      { template_id: 2, tag: '# ' }, { template_id: 2, keyword: '  ' }, { template_id: 2, page: 1 },
      { memo_id: 'a' }, { memo_id: 'memo', related_to: 'memo' }, { template_id: 2, memo_id: 'memo' },
      { memo_id: 'memo', tag: '学习' }, { template_id: 2, tag: ['#'] }, { template_id: 2, exclude_same_tag: false },
      { related_to: 'memo', template_id: 2 }, { search_ref: 'invalid' },
      { origin_insight_id: 'abc' }, { origin_insight_id: '../abc', template_id: 2 },
    ]) {
      expect((await submit(input)).isError, JSON.stringify(input)).toBe(true);
    }
    expect(apiCall).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
  });

  it('缺少额度、额度为零、账号变化均不得提交', async () => {
    verify.mockResolvedValueOnce({ id: '42', name: '', insightRemaining: 0 })
      .mockResolvedValueOnce({ id: '42', name: '', insightRemaining: null })
      .mockResolvedValueOnce({ id: '43', name: '', insightRemaining: 5 });
    for (const code of ['quota_exhausted', 'quota_unavailable', 'auth_required']) {
      const r = await submit({ template_id: 4 });
      expect(r.isError).toBe(true);
      expect(JSON.stringify(r.content)).toContain(code);
    }
    expect(apiCall).not.toHaveBeenCalled();
  });
});
