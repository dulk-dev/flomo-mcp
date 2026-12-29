import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { FlomoApiError, FlomoAuthError, FlomoWriteUnknownError } from '../src/errors.js';
import type { FlomoClient } from '../src/flomo/client.js';
import { memoVersion } from '../src/flomo/memos.js';
import { v1, v2, type Memo } from '../src/flomo/types.js';
import type { ToolContext } from '../src/tools/result.js';
import { registerWrites } from '../src/tools/write.js';

const memo: Memo = {
  slug: 'note1',
  creator_id: '42',
  content: '<p>正文</p>',
  tags: [],
  pin: 1,
  files: [{ id: 5 }, { id: '99' }],
  created_at: '2026-01-01 08:00:00',
  updated_at: '2026-01-02 08:00:00',
  deleted_at: null,
  source: 'web',
  memo_from: 'human',
};
const edit = { id: memo.slug, version: memoVersion(memo), action: 'append', value: '继续' };
const appended = { ...memo, content: memo.content + '<p>继续</p>' };

async function setup() {
  const client = {
    verifyIdentity: vi.fn().mockResolvedValue({ id: '42', name: 'test' }),
    apiCall: vi.fn<FlomoClient['apiCall']>(),
    assertAuthorized: vi.fn(),
    invalidate: vi.fn(),
  };
  const store = {
    ownerId: '42',
    saveConfirmed: vi.fn(),
    invalidate: vi.fn(),
    tryWriteLock: vi.fn().mockReturnValue('lease'),
    renewWriteLock: vi.fn().mockReturnValue(true),
    releaseWriteLock: vi.fn(),
  };
  const server = new McpServer({ name: 'test', version: '1' });
  registerWrites(server, { client, store } as unknown as ToolContext);
  const sdk = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), sdk.connect(b)]);
  onTestFinished(async () => { await sdk.close(); await server.close(); });
  const invoke = async (name: string, args: Record<string, unknown>) => {
    const result = await sdk.callTool({ name, arguments: args });
    const [block] = result.content as { text: string }[];
    return { error: !!result.isError, body: JSON.parse(block.text) };
  };
  return {
    client, store, api: client.apiCall,
    create: (args: Record<string, unknown>) => invoke('flomo_create', args),
    update: (args = edit) => invoke('flomo_update', args),
  };
}

describe('flomo_create', () => {
  it('校验引用目标、转义纯文本并回读详情后写缓存', async () => {
    const { create, api, store } = await setup();
    const created = { ...memo, slug: 'note2', files: [] };
    api.mockResolvedValueOnce(memo).mockResolvedValueOnce({ slug: 'note2' }).mockResolvedValueOnce(created);
    const result = await create({ content: '<标题>\n#记录', quote: 'note1', created_at: '2025-03-01 12:34:56' });
    expect(api.mock.calls).toEqual([
      ['GET', v1('/memo/note1')],
      ['POST', v2('/memo'), {
        content: '<p>关联自：https://v.flomoapp.com/mine/?memo_id=note1</p><p>&lt;标题&gt;</p><p>#记录</p>',
        source: 'web', memo_from: 'human', file_ids: [], tz: '8:0',
        created_at: Date.parse('2025-03-01T12:34:56+08:00') / 1000,
      }],
      ['GET', v1('/memo/note2')],
    ]);
    expect(store.saveConfirmed).toHaveBeenCalledWith(created);
    expect(result).toMatchObject({ error: false, body: { id: 'note2', status: 'confirmed', cache: 'updated' } });
  });

  it('换号或引用已删除笔记时不创建', async () => {
    const { client, api, create } = await setup();
    api.mockResolvedValueOnce({ ...memo, deleted_at: '2026-01-03 08:00:00' });
    expect((await create({ content: '批注', quote: 'note1' })).error).toBe(true);
    client.verifyIdentity.mockResolvedValueOnce({ id: '43' });
    expect((await create({ content: '记录' })).body.code).toBe('auth_required');
    expect(client.invalidate).toHaveBeenCalled();
    expect(api.mock.calls).toEqual([['GET', v1('/memo/note1')]]);
  });

  it('禁止引用其他账号的笔记', async () => {
    const { api, client, create } = await setup();
    api.mockResolvedValueOnce({ ...memo, creator_id: '43' });
    expect((await create({ content: '批注', quote: 'note1' })).body.code).toBe('auth_required');
    expect(client.invalidate).toHaveBeenCalledOnce();
    expect(api.mock.calls).toEqual([['GET', v1('/memo/note1')]]);
  });

  it.each([
    ['回执缺失 ID', {}],
    ['回执所属账号异常', { slug: 'note1', creator_id: '43' }],
    ['网络中断', new FlomoWriteUnknownError('网络中断')],
  ])('%s 提示核对，绝不重复发送', async (_, receipt) => {
    const { api, store, create } = await setup();
    if (receipt instanceof Error) api.mockRejectedValueOnce(receipt);
    else api.mockResolvedValueOnce(receipt);
    expect(await create({ content: '记录' })).toMatchObject({
      error: true, body: { status: 'unknown', retryable: false },
    });
    expect(api).toHaveBeenCalledTimes(1);
    expect(store.invalidate).toHaveBeenCalledOnce();
    expect(store.saveConfirmed).not.toHaveBeenCalled();
  });

  it('云端拒绝写入时保留明确错误', async () => {
    const { api, create, store } = await setup();
    api.mockRejectedValueOnce(new FlomoApiError('写入被拒绝'));
    expect(await create({ content: '记录' })).toMatchObject({ error: true, body: { code: 'upstream_error' } });
    expect(api).toHaveBeenCalledTimes(1);
    expect(store.saveConfirmed).not.toHaveBeenCalled();
  });

  it('创建成功但回读失败时保留已确认的 ID', async () => {
    const { api, store, create } = await setup();
    api.mockResolvedValueOnce({ slug: 'note1' }).mockRejectedValueOnce(new FlomoAuthError('已过期'));
    expect(await create({ content: '记录' })).toMatchObject({
      error: false, body: { status: 'confirmed', cache: 'pending', id: 'note1' },
    });
    expect(store.invalidate).toHaveBeenCalled();
    expect(api).toHaveBeenCalledTimes(2);
  });
});

describe('flomo_update', () => {
  it.each(['append', 'replace'])('%s 保留附件和置顶，不把用户输入当作 HTML', async action => {
    const { api, store, update } = await setup();
    const content = (action === 'append' ? memo.content : '') + '<p>&lt;b&gt;</p>';
    const changed = { ...memo, content };
    api.mockResolvedValueOnce(memo).mockResolvedValueOnce({ slug: 'note1' }).mockResolvedValueOnce(changed);
    expect(await update({ ...edit, action, value: '<b>' })).toMatchObject({
      error: false, body: { version: memoVersion(changed), cache: 'updated' },
    });
    expect(api).toHaveBeenNthCalledWith(2, 'PUT', v2('/memo/note1'), expect.objectContaining({
      content, file_ids: [5, '99'], pin: 1,
    }));
    expect(store.saveConfirmed).toHaveBeenCalledWith(changed);
    expect(store.releaseWriteLock).toHaveBeenCalledWith('note1', 'lease');
  });

  it('已提交后回读期间丢失租约，保留确认状态但不覆盖其他进程的缓存', async () => {
    const { api, store, update } = await setup();
    store.renewWriteLock.mockReturnValueOnce(true).mockReturnValueOnce(false);
    api.mockResolvedValueOnce(memo).mockResolvedValueOnce({ slug: 'note1' }).mockResolvedValueOnce(appended);
    expect(await update()).toMatchObject({ error: false, body: { status: 'confirmed', cache: 'pending' } });
    expect(store.saveConfirmed).not.toHaveBeenCalled();
    expect(store.invalidate).toHaveBeenCalledWith('note1', edit.version);
  });

  it('仅修改时间时走专用接口，空白或非法日期不得写入', async () => {
    const { update, api } = await setup();
    const change = { ...edit, action: 'set_created_at' };
    for (const value of [' ', '2026-02-30 12:00:00']) {
      expect((await update({ ...change, value })).error).toBe(true);
    }
    expect(api).not.toHaveBeenCalled();
    const value = '2025-11-22 08:00:00';
    api.mockResolvedValueOnce(memo).mockResolvedValueOnce(null).mockResolvedValueOnce({ ...memo, created_at: value });
    expect((await update({ ...change, value })).body).toMatchObject({ status: 'confirmed', cache: 'updated' });
    expect(api).toHaveBeenNthCalledWith(2, 'PUT', v1('/memo/note1/created_at'), { created_at: value });
  });

  it('其他写入已占用该笔记时不再提交，也不解锁他人的租约', async () => {
    const { api, store, update } = await setup();
    store.tryWriteLock.mockReturnValueOnce(null);
    expect((await update()).error).toBe(true);
    expect(api).not.toHaveBeenCalled();
    expect(store.releaseWriteLock).not.toHaveBeenCalled();
  });

  it('等待详情时租约已过期，恢复后禁止发送旧编辑', async () => {
    const { api, store, update } = await setup();
    store.renewWriteLock.mockReturnValueOnce(false);
    api.mockResolvedValueOnce(memo);
    expect((await update()).error).toBe(true);
    expect(api.mock.calls.map(([method]) => method)).toEqual(['GET']);
  });

  it.each([
    ['版本变更', { content: '刚被修改' }], ['跨账号', { creator_id: '43' }], ['置顶字段缺失', { pin: undefined }],
    ['附件字段缺失', { files: undefined }], ['内容缺失', { content: undefined }], ['ID 不符', { slug: 'wrong' }],
    ['已删除', { deleted_at: '2026-01-04 10:00:00' }],
  ])('远端详情%s时停止编辑', async (_, difference) => {
    const { api, store, update } = await setup();
    api.mockResolvedValueOnce({ ...memo, ...difference });
    expect((await update()).error).toBe(true);
    expect(api.mock.calls).toEqual([['GET', v1('/memo/note1')]]);
    expect(store.releaseWriteLock).toHaveBeenCalledWith('note1', 'lease');
  });

  it.each([
    [edit, {}],
    [{ ...edit, action: 'replace' }, { id: ' ' }],
    [{ ...edit, action: 'set_created_at', value: '2026-01-01 12:01:00' }, { id: 0 }],
  ])('即使版本匹配也拒绝附件 ID 不完整的编辑 %j', async (args, file) => {
    const { api, update } = await setup();
    const incomplete = { ...memo, files: [{ id: 5 }, file] };
    api.mockResolvedValueOnce(incomplete);
    expect((await update({ ...args, version: memoVersion(incomplete) })).error).toBe(true);
    expect(api.mock.calls).toEqual([['GET', v1('/memo/note1')]]);
  });

  it('发送前会话失效时拒绝编辑', async () => {
    const { api, client, update } = await setup();
    api.mockResolvedValueOnce(memo);
    client.assertAuthorized.mockImplementationOnce(() => { throw new FlomoAuthError('失效'); });
    expect((await update()).body.code).toBe('auth_required');
    expect(api.mock.calls).toEqual([['GET', v1('/memo/note1')]]);
  });

  it('远端确认后会话失效时跳过本地缓存并保留成功状态', async () => {
    const { api, client, store, update } = await setup();
    api.mockResolvedValueOnce(memo).mockResolvedValueOnce({ slug: 'note1' }).mockResolvedValueOnce(appended);
    client.assertAuthorized.mockImplementationOnce(() => {}).mockImplementationOnce(() => {
      throw new FlomoAuthError('失效');
    });
    expect(await update()).toMatchObject({ error: false, body: { status: 'confirmed', cache: 'pending' } });
    expect(store.saveConfirmed).not.toHaveBeenCalled();
  });

  it.each([{ slug: 'wrong' }, null])('编辑回执 %j 未确认目标时不重试，释放写入锁', async receipt => {
    const { api, store, update } = await setup();
    api.mockResolvedValueOnce(memo).mockResolvedValueOnce(receipt);
    expect(await update()).toMatchObject({ error: true, body: { status: 'unknown', retryable: false } });
    expect(api).toHaveBeenCalledTimes(2);
    expect(store.invalidate).toHaveBeenCalledWith(edit.id, edit.version);
    expect(store.saveConfirmed).not.toHaveBeenCalled();
    expect(store.releaseWriteLock).toHaveBeenCalledWith('note1', 'lease');
  });

  it.each([
    edit,
    { ...edit, action: 'set_created_at', value: '2026-11-22 08:00:00' },
  ])('$action 成功但详情仍为旧值时不得返回旧版本', async args => {
    const { api, store, update } = await setup();
    api.mockResolvedValueOnce(memo).mockResolvedValueOnce({ slug: 'note1' }).mockResolvedValueOnce(memo);
    const result = await update(args);
    expect(result).toMatchObject({ error: false, body: { status: 'confirmed', cache: 'pending' } });
    expect(result.body.version).toBeUndefined();
    expect(store.saveConfirmed).not.toHaveBeenCalled();
    expect(store.invalidate).toHaveBeenCalledOnce();
  });

  it('写入已确认后磁盘和解锁失败也不能报成写入失败', async () => {
    const { api, store, update } = await setup();
    api.mockResolvedValueOnce(memo).mockResolvedValueOnce({ slug: 'note1' }).mockResolvedValueOnce(appended);
    const diskFull = () => { throw new Error('disk full'); };
    store.saveConfirmed.mockImplementation(diskFull);
    store.invalidate.mockImplementation(diskFull);
    store.releaseWriteLock.mockImplementation(diskFull);
    expect(await update()).toMatchObject({ error: false, body: { status: 'confirmed', cache: 'pending', id: 'note1' } });
    expect(api.mock.calls.filter(([method]) => method === 'PUT')).toHaveLength(1);
    expect(store.saveConfirmed).toHaveBeenCalledOnce();
  });
});
