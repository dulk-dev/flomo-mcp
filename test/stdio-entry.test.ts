import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { tempDir } from './helpers.js';

const args = ['--import', 'tsx', '--import', './test/stdio-fixture.mjs', 'src/index.ts'];
const env = (root: string) => ({
  FLOMO_DATA_DIR: root, FLOMO_ACCESS_TOKEN: 'stdio-test-token', DOTENV_CONFIG_PATH: path.join(root, 'no-env'),
});

async function connect() {
  const root = tempDir();
  const transport = new StdioClientTransport({ command: process.execPath, args, env: env(root), stderr: 'pipe' });
  const client = new Client({ name: 'stdio-test', version: '1' });
  onTestFinished(async () => { await client.close(); });
  await client.connect(transport);
  const call = async (operation: string, input: Record<string, unknown> = {}, error = false) => {
    const result = await client.callTool({ name: 'flomo_' + operation, arguments: input });
    expect(Boolean(result.isError), JSON.stringify(result)).toBe(error);
    const content = result.content as Array<{ text: string }>;
    expect(content[0].text).not.toContain('stdio-test-token');
    return JSON.parse(content[0].text);
  };
  return { root, client, call };
}

describe('stdio 握手与工具调用', () => {
  it('握手返回当前 npm 包版本', async () => {
    const { client } = await connect();
    const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
    expect(client.getServerVersion()).toMatchObject({ name: 'flomo-mcp', version });
  });

  it('认证失败在建库前退出，忽略旧全局 token，不泄露凭据', () => {
    const root = tempDir();
    const old = path.join(root, 'token.json');
    writeFileSync(old, '{"access_token":"stdio-test-token"}');
    const result = spawnSync(process.execPath, args, {
      env: { ...process.env, ...env(root), FLOMO_ACCESS_TOKEN: 'wrong-private-value' }, encoding: 'utf8', timeout: 10_000,
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('身份验证失败');
    expect(result.stderr).not.toContain('wrong-private-value');
    expect(existsSync(path.join(root, 'accounts'))).toBe(false);
    expect(readFileSync(old, 'utf8')).toBe('{"access_token":"stdio-test-token"}');
  }, 15_000);

  it('固定 12 个工具，查询、统计、引用、推荐、修订、回顾与洞察可直接调用', async () => {
    const { root, client, call } = await connect();
    const { tools } = await client.listTools();
    expect(tools.map(t => t.name).sort()).toEqual([
      'flomo_create', 'flomo_generate_insight', 'flomo_get', 'flomo_insights', 'flomo_review',
      'flomo_save_insight_template', 'flomo_search',
      'flomo_stats', 'flomo_status', 'flomo_tags', 'flomo_update', 'flomo_voice',
    ]);
    expect(tools.every(t => t.inputSchema.additionalProperties === false)).toBe(true);
    expect(tools.filter(t => t.annotations?.readOnlyHint).map(t => t.name).sort()).toEqual([
      'flomo_get', 'flomo_insights', 'flomo_review', 'flomo_search', 'flomo_stats', 'flomo_status', 'flomo_tags',
    ]);
    expect((await client.callTool({ name: 'flomo_search', arguments: { typo: true } })).isError).toBe(true);
    expect(await call('search', { keyword: '原始' })).toMatchObject({
      items: [{ id: 'target', snippet: '原始笔记' }], cache: { complete: true, stale: false },
    });
    expect(await call('status')).toMatchObject({ account_id: '42', counts: { active: 2, trash: 0 } });
    expect(existsSync(path.join(root, 'accounts/42/flomo.db'))).toBe(true);
    expect(existsSync(path.join(root, 'token.json'))).toBe(false);
    expect(await call('stats', { tag: '项目' })).toMatchObject({ total: { memos: 2, days: 1 } });
    expect(await call('tags', { keyword: '记录' })).toMatchObject({ items: [{ tag: '项目/记录', count: 2 }] });
    expect(await call('get', { ids: ['target', 'source'], view: 'links' })).toMatchObject({
      items: [{ incoming: ['source'], outgoing: [] }, { incoming: [], outgoing: ['target'], stale: true }],
    });
    expect(await call('get', { ids: ['target', 'missing'] })).toMatchObject({
      items: [{ content: '原始笔记', version: expect.any(String) }, { id: 'missing', error: 'not_found' }],
    });
    expect(await call('get', { ids: ['target'], view: 'history' })).toMatchObject({
      items: [{ items: [{ before: '之前', after: '现在' }] }],
    });
    expect(await call('get', { ids: ['target'], view: 'related' })).toMatchObject({
      items: [{ items: [{ id: 'source', similarity: 0.75 }] }],
    });
    expect(await call('review', { mode: 'daily' })).toMatchObject({ items: [{ id: 'source' }], missing: ['missing'] });
    expect(await call('insights')).toMatchObject({ items: [{ chat_id: 'test', title: '洞察' }] });
  }, 15_000);

  it('语义搜索只发一次请求，生成时沿用原问题及所有命中', async () => {
    const { call } = await connect();
    expect(await call('search', { keyword: '书', question: '读书' }, true)).toMatchObject({ code: 'invalid_argument' });
    const page = await call('search', { question: '读书', limit: 1 });
    expect(page).toMatchObject({ items: [{ id: 'target', relevance: 0.9 }], total: 2, search_ref: expect.any(String) });
    expect(await call('search', { cursor: page.next_cursor, limit: 1 })).toMatchObject({
      items: [{ id: 'source', relevance: 0.7 }], search_ref: page.search_ref, next_cursor: null,
    });
    expect(await call('insights', { view: 'quota' })).toEqual({ insight_remaining: 1 });
    expect(await call('generate_insight', { search_ref: page.search_ref })).toMatchObject({ status: 'submitted' });
  }, 15_000);

  it('单独查看转写和整理已有录音，不修改笔记', async () => {
    const { call } = await connect();
    expect(await call('get', { ids: ['target'], view: 'transcript' })).toMatchObject({
      items: [{ recordings: [{ file_id: 1, text: '录音原文' }] }],
    });
    expect(await call('voice', { action: 'polish', memo_id: 'target' })).toMatchObject({
      status: 'completed', text: '整理后的文字',
    });
    expect(await call('get', { ids: ['target'] })).toMatchObject({ items: [{ content: '原始笔记' }] });
  }, 15_000);

  it('查额度、提交一次、只读查询到完成，正文保留 Markdown 的首尾空白', async () => {
    const { call } = await connect();
    expect(await call('insights', { view: 'quota' })).toEqual({ insight_remaining: 1 });
    const submission = await call('generate_insight', { template_id: 6, from: '2026-01-01', to: '2026-01-07' });
    expect(submission).toMatchObject({ task_id: 'task-6', status: 'submitted' });
    const query = { task_id: submission.task_id };
    const pending = await call('insights', query);
    expect(pending.status).toBe('running');
    expect(pending).not.toHaveProperty('content');
    expect(await call('insights', query)).toMatchObject({
      ...query, status: 'completed', chat_id: 'chat-6', content: '  # 回顾\r\n\n', template_id: 6,
    });
    expect(await call('generate_insight', { template_id: 6 }, true)).toMatchObject({ code: 'quota_exhausted' });
  }, 15_000);

  it('创建引用后能立即搜索、读取版本并追加，旧版本重放被拒绝', async () => {
    const { call } = await connect();
    const { items } = await call('search', { keyword: '原始笔记' });
    const result = await call('create', { content: '新内容 #测试', quote: items[0].id });
    expect(result).toMatchObject({ status: 'confirmed', id: 'created', cache: 'updated' });
    expect(await call('search', { has: ['reference'], tag: '测试' })).toMatchObject({ items: [{ id: 'created' }] });
    const { items: [detail] } = await call('get', { ids: [result.id] });
    expect(detail.content).toContain('https://v.flomoapp.com/mine/?memo_id=target');
    const edit = { id: detail.id, version: detail.version, action: 'append', value: '追加成功' };
    const after = await call('update', edit);
    expect(after).toMatchObject({ status: 'confirmed', cache: 'updated' });
    expect(after.version).not.toBe(detail.version);
    expect(await call('update', edit, true)).toMatchObject({ code: 'invalid_argument', message: expect.stringContaining('已变更') });
    expect(await call('search', { keyword: '追加成功' })).toMatchObject({ items: [{ id: 'created' }] });
  }, 15_000);

  it.each(['reject', 'wrong'])('收到 %s 后禁止读取已同步的数据', async id => {
    const { call } = await connect();
    expect((await call('search')).items).toHaveLength(2);
    expect(await call('get', { ids: [id] }, true)).toMatchObject({ code: 'auth_required' });
    expect(await call('search', {}, true)).toMatchObject({ code: 'auth_required' });
    expect(await call('status', {}, true)).toMatchObject({ code: 'auth_required' });
  }, 15_000);

  it('PUT 已生效但回执丢失，增量为空也按原 ID 补读并恢复搜索', async () => {
    const { call } = await connect();
    await call('search');
    const { items: [before] } = await call('get', { ids: ['target'] });
    expect(await call('update', {
      id: before.id, version: before.version, action: 'append', value: '补读后可见',
    }, true)).toMatchObject({ status: 'unknown', retryable: false });
    expect(await call('status')).toMatchObject({ cache: { pending: 1, complete: false, stale: true } });
    expect(await call('search', { keyword: '补读后可见' })).toMatchObject({
      items: [], cache: { pending: 1, complete: false, stale: true },
    });
    expect(await call('search', { keyword: '补读后可见' })).toMatchObject({
      items: [{ id: 'target', snippet: '原始笔记 补读后可见' }], cache: { complete: true, stale: false },
    });
  }, 15_000);
});
