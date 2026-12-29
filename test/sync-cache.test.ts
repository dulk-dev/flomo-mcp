import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FlomoApiError, FlomoAuthError, FlomoNetworkError, FlomoNotFoundError } from '../src/errors.js';
import { memoVersion, toEpochSeconds } from '../src/flomo/memos.js';
import { MemoStore } from '../src/flomo/store.js';
import { v1 } from '../src/flomo/types.js';
import { memo, openStore, session, tempDir } from './helpers.js';

afterEach(() => vi.restoreAllMocks());

describe('SQLite 账号边界和事务', () => {
  it('同目录换号仍独立，忽略原 JSON，不允许伪造目录或错配库', () => {
    const root = tempDir();
    writeFileSync(path.join(root, 'memos.json'), '{"legacy":true}');
    const first = new MemoStore(root, '42');
    first.saveConfirmed(memo('noteA'));
    first.close();
    const second = openStore(root, '43');
    expect(second.read.memo('noteA')).toBeNull();
    second.saveConfirmed(memo('noteA', { creator_id: '43', content: '新账号' }));
    expect(openStore(root).read.memo('noteA')?.content).toBe('<p>一条记录</p>');
    expect(readFileSync(path.join(root, 'memos.json'), 'utf8')).toBe('{"legacy":true}');
    expect(() => new MemoStore(root, '../42')).toThrow(FlomoAuthError);
    const dir = path.join(root, 'accounts', '44');
    mkdirSync(dir);
    copyFileSync(path.join(root, 'accounts', '42', 'flomo.db'), path.join(dir, 'flomo.db'));
    expect(() => new MemoStore(root, '44')).toThrow(FlomoAuthError);
  });

  it('未知数据库版本拒绝打开并保持原数据', () => {
    const root = tempDir();
    new MemoStore(root, '42').close();
    const db = new DatabaseSync(path.join(root, 'accounts', '42', 'flomo.db'));
    db.exec('PRAGMA user_version=999');
    db.close();
    expect(() => new MemoStore(root, '42')).toThrow('版本');
  });

  it('升级已有 SQLite 库，保留游标、标签和仍需回读的笔记', () => {
    const root = tempDir();
    const initial = new MemoStore(root, '42');
    const token = initial.trySync()!;
    initial.commitPage(token, 0, [memo('noteA', { tags: ['旧库/测试'] })], 123, 'noteA');
    initial.releaseSync(token);
    initial.invalidate('noteB');
    initial.close();
    const db = new DatabaseSync(path.join(root, 'accounts', '42', 'flomo.db'));
    db.exec('ALTER TABLE memos DROP COLUMN confirmed; PRAGMA user_version=1');
    db.close();
    const store = openStore(root);
    expect(store.state()).toMatchObject({ latest_at: 123, latest_slug: 'noteA', complete: 0 });
    expect(store.read.search({ tag: '旧库' }).items).toMatchObject([{ id: 'noteA' }]);
    expect(store.pending()).toEqual([{ slug: 'noteB', previous_version: null }]);
    store.saveConfirmed(memo('noteB'));
    expect(store.pending()).toEqual([]);
  });

  it('一条写入失败回滚整页，包括正文、父标签、引用及游标', () => {
    const store = openStore();
    store.saveConfirmed(memo('noteA'));
    const start = store.state();
    const token = store.trySync()!;
    const good = memo('noteB', { content: 'https://v.flomoapp.com/mine/?memo_id=noteA', tags: ['测试/一级'] });
    const bad = memo('noteC', { creator_id: '43' });
    expect(() => store.commitPage(token, start.revision, [good, bad], 99, bad.slug)).toThrow(FlomoAuthError);
    expect(store.state()).toEqual(start);
    expect(store.read.memo(good.slug)).toBeNull();
    expect(store.read.tags().items).toEqual([]);
    expect(store.read.links('noteA').incoming).toEqual([]);
  });

  it('两连接共用租约，过期后旧进程不能解锁或提交', () => {
    const root = tempDir();
    const a = openStore(root), b = openStore(root);
    const token = a.trySync()!, edit = a.tryWriteLock('noteA')!;
    expect(b.trySync()).toBeNull();
    expect(b.tryWriteLock('noteA')).toBeNull();
    expect(b.tryWriteLock('noteB')).toBeTruthy();
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 121_000);
    const other = b.trySync()!;
    expect(other).toBeTruthy();
    expect(b.tryWriteLock('noteA')).toBeTruthy();
    expect(a.renewWriteLock('noteA', edit)).toBe(false);
    a.releaseWriteLock('noteA', edit);
    a.releaseSync(token);
    expect(a.tryWriteLock('noteA')).toBeNull();
    expect(a.trySync()).toBeNull();
    expect(a.commitPage(token, 0, [memo('noteA')], 1, 'noteA')).toBe(false);
    expect(b.commitPage(other, 0, [], 0, '')).toBe(true);
    expect(a.read.counts()).toEqual({ active: 0, trash: 0 });
  });

  it('另一进程同时追平时，查询结果和完成标记仍来自同一快照', () => {
    const root = tempDir();
    const reader = openStore(root), writer = openStore(root);
    const token = writer.trySync()!;
    reader.snapshot(() => {
      expect(reader.read.counts()?.active).toBe(0);
      expect(writer.commitPage(token, 0, [memo('noteA')], 1, 'noteA')).toBe(true);
      expect(writer.commitPage(token, 1, [], 1, 'noteA')).toBe(true);
      expect(reader.state().complete).toBe(0);
    });
    expect(reader.state().complete).toBe(1);
    expect(reader.read.counts()?.active).toBe(1);
  });

  it('网络请求期间有同秒编辑时，旧页不能覆盖已确认的写入', async () => {
    const root = tempDir();
    const { sync, api, store } = await session(openStore(root));
    const b = openStore(root);
    api.mockImplementationOnce(async () => {
      b.saveConfirmed(memo('noteA', { content: '<p>已修改</p>' }));
      return [memo('noteA')];
    });
    await sync.refresh();
    expect(store.read.memo('noteA')?.content).toBe('<p>已修改</p>');
    expect(store.state()).toMatchObject({ latest_slug: '', complete: 0 });
    expect(store.syncing()).toBe(false);
  });

  it.each(['已确认的编辑', '另一个客户端的新编辑'])('新一轮增量同秒冲突时以详情校准为“%s”', async content => {
    const { sync, api, store } = await session();
    store.saveConfirmed(memo('noteA', { content: '已确认的编辑' }));
    const detail = memo('noteA', { content });
    api.mockResolvedValueOnce([memo('noteA')]).mockImplementation(async (_, url) =>
      url === v1('/memo/noteA') ? detail : []);
    await sync.ready();
    expect(store.read.memo('noteA')?.content).toBe(content);
    expect(sync.status().complete).toBe(true);
  });

  it.each([null, '2026-01-02 10:00:00'])('增量和详情都返回同秒旧版本（deleted_at=%s）时，保留已确认内容和索引直到读到新版本', async deleted_at => {
    const root = tempDir();
    const first = new MemoStore(root, '42');
    const confirmed = memo('noteA', { content: '<p>已确认</p>', tags: ['已确认'] });
    first.saveConfirmed(confirmed);
    first.close();

    const { sync, store, api } = await session(openStore(root));
    const old = memo('noteA', { deleted_at, tags: ['旧标签'] });
    let detail = old;
    api.mockResolvedValueOnce([old, memo('noteB')]).mockImplementation(async (_, url) =>
      url === v1('/memo/noteA') ? detail : []);
    await sync.ready();
    expect(store.read.memo('noteA')).toEqual(confirmed);
    expect(store.read.search({ keyword: '已确认', tag: '已确认' }).items).toMatchObject([{ id: 'noteA' }]);
    expect(store.read.counts()).toEqual({ active: 2, trash: 0 });
    expect(store.state()).toMatchObject({ latest_slug: 'noteB', complete: 0 });
    expect(store.pending()).toEqual([{ slug: 'noteA', previous_version: memoVersion(old) }]);
    expect(sync.status().stale).toBe(true);
    expect(api.mock.calls.filter(([, url]) => url === v1('/memo/noteA'))).toHaveLength(1);

    const restarted = await session(openStore(root));
    restarted.api.mockImplementation(async (_, url) => url === v1('/memo/noteA') ? detail : []);
    await restarted.sync.ready();
    expect(restarted.sync.status()).toMatchObject({ complete: false, stale: true });
    expect(restarted.store.read.memo('noteA')).toEqual(confirmed);
    detail = confirmed;
    await restarted.sync.ready();
    expect(restarted.store.pending()).toEqual([]);
    expect(restarted.sync.status()).toMatchObject({ complete: true, stale: false });
  });

  it('普通同步的旧缓存不会阻止同秒的真实远端变更', async () => {
    const { sync, store, api } = await session();
    const updated = memo('noteA', { content: '<p>手机上的修改</p>' });
    api.mockResolvedValueOnce([memo('noteA'), memo('noteB')]).mockResolvedValueOnce([updated])
      .mockImplementation(async (_, url) => url === v1('/memo/noteA') ? updated : []);
    await sync.ready();
    expect(store.read.memo('noteA')).toEqual(updated);
    expect(sync.status()).toMatchObject({ complete: true, stale: false });
  });

  it('同秒删除的详情暂不可读时，不清除已确认内容，也不阻塞后续笔记', async () => {
    const { sync, store, api } = await session();
    const saved = memo('noteA');
    store.saveConfirmed(saved);
    const deleted = { ...saved, deleted_at: saved.updated_at };
    api.mockResolvedValueOnce([deleted]);
    api.mockImplementation(async (_, url) => {
      if (url === v1('/memo/updated/')) return [];
      if (url === v1('/memo/later')) return memo('later');
      throw new FlomoNotFoundError('详情暂不可读');
    });
    await sync.ready();
    expect(store.read.memo('noteA')).toEqual(saved);
    expect(sync.status()).toMatchObject({ complete: false, stale: true, pending: 1 });
    for (const id of ['noteB', 'noteC', 'noteD', 'noteE', 'later']) store.invalidate(id);
    await sync.ready();
    await sync.ready();
    expect(store.read.memo('later')).toEqual(memo('later'));
    expect(sync.status().pending).toBe(5);
    api.mockResolvedValueOnce([{ ...deleted, updated_at: '2026-01-02 10:00:01' }]);
    await sync.ready();
    expect(store.read.memo('noteA')?.deleted_at).toBe(saved.updated_at);
    expect(sync.status().pending).toBe(4);
  });

  it('已确认但回读延迟的编辑跨重启保留待校准 ID，仅用 GET 补齐，增量空页不能清除它', async () => {
    const root = tempDir();
    const before = memo('noteA');
    const first = new MemoStore(root, '42');
    first.saveConfirmed(before);
    first.invalidate(before.slug, memoVersion(before));
    first.close();
    const { store, api, sync } = await session(openStore(root));
    const after = { ...before, content: '新正文', tags: ['编辑后的标签'] };
    api.mockResolvedValueOnce([]).mockResolvedValueOnce(before).mockResolvedValueOnce([]).mockResolvedValueOnce(after);
    await sync.ready();
    expect(sync.status()).toMatchObject({ stale: true, complete: false });
    expect(store.pending()).toEqual([{ slug: before.slug, previous_version: memoVersion(before) }]);
    await sync.ready();
    expect(store.read.search({ tag: '编辑后的标签' }).items).toMatchObject([{ snippet: '新正文' }]);
    expect(sync.status().complete).toBe(true);
    expect(store.pending()).toEqual([]);
    expect(api.mock.calls.every(([method]) => method === 'GET')).toBe(true);
  });

  it('回执到达后下载详情失败，下一次空页仍会定向补拉新建的笔记', async () => {
    const { store, api, sync } = await session();
    store.invalidate('new1');
    api.mockResolvedValueOnce([]).mockResolvedValueOnce(memo('new1'));
    await sync.ready();
    expect(store.read.memo('new1')).toEqual(memo('new1'));
    expect(store.pending()).toHaveLength(0);
    expect(api.mock.calls[1]).toEqual(['GET', v1('/memo/new1')]);
  });
});

describe('增量翻页', () => {
  it('启动合并并发调用，短页和同秒记录能连续超过 8 页，仅空页完成', async () => {
    const { sync, api, store } = await session();
    for (let i = 0; i < 12; i++) api.mockResolvedValueOnce([{ ...memo(`note${i}`), creator_id: 42 }]);
    await Promise.all([sync.refresh(), sync.ready(), sync.refresh()]);
    expect(api).toHaveBeenCalledTimes(13);
    expect(api).toHaveBeenNthCalledWith(2, 'GET', v1('/memo/updated/'), {
      limit: '200', latest_updated_at: String(toEpochSeconds('2026-01-02 10:00:00')), latest_slug: 'note0', tz: '8:0',
    });
    expect(store.read.counts()).toEqual({ active: 12, trash: 0 });
    expect(store.state()).toMatchObject({ complete: 1, latest_slug: 'note11' });
    expect(sync.status()).toMatchObject({ complete: true, stale: false, syncing: false });
    await sync.refresh();
    expect(api).toHaveBeenCalledTimes(13);
  });

  it('网络故障保留最后一页，重开后从该位置续传并处理删除', async () => {
    const root = tempDir();
    const a = await session(openStore(root));
    a.api.mockResolvedValueOnce([memo('noteA')]).mockRejectedValueOnce(new FlomoNetworkError('offline'));
    await a.sync.ready();
    expect(a.sync.status()).toMatchObject({ stale: true, complete: false, synced_at: null, error: 'offline' });
    const b = await session(openStore(root));
    b.api.mockResolvedValueOnce([memo('noteA', { deleted_at: '2026-01-05 08:00:00', updated_at: '2026-01-05 08:00:00' })]);
    await b.sync.ready();
    expect(b.api.mock.calls[0][2]?.latest_slug).toBe('noteA');
    expect(a.store.read.counts()).toEqual({ active: 0, trash: 1 });
    expect(b.sync.status().complete).toBe(true);
  });

  it.each([
    { problem: '非数组', page: {} },
    { problem: '缺字段', page: [memo('noteB'), { slug: 'bad' }] },
    { problem: '错误时间', page: [memo('noteB', { updated_at: '2026-02-30 11:00:00' })] },
    { problem: '游标退回', page: [memo('noteB', { updated_at: '2026-01-01 00:00:00' })] },
    { problem: '游标卡住', page: [memo('noteA')] },
  ])('$problem 不得推进游标或标记成功', async ({ page }) => {
    const { api, sync, store } = await session();
    api.mockResolvedValueOnce([memo('noteA')]).mockResolvedValueOnce(page);
    await expect(sync.ready()).rejects.toBeInstanceOf(FlomoApiError);
    expect(store.state()).toMatchObject({ latest_slug: 'noteA', complete: 0, revision: 1 });
    expect(store.read.memo('noteB')).toBeNull();
    expect(sync.status()).toMatchObject({ stale: true, error: 'sync_failed', syncing: false });
  });

  it('同秒游标循环也会停止', async () => {
    const { api, sync, store } = await session();
    for (const id of ['noteA', 'noteB', 'noteA']) api.mockResolvedValueOnce([memo(id)]);
    await expect(sync.refresh()).rejects.toThrow('游标');
    expect(store.state().latest_slug).toBe('noteB');
  });

  it('任何一条笔记归属不符都会锁定会话，即使本地已有可用缓存', async () => {
    const { api, sync, store, client } = await session();
    store.saveConfirmed(memo('note0'));
    api.mockResolvedValueOnce([memo('noteA'), memo('noteB', { creator_id: '77' })]);
    await expect(sync.ready()).rejects.toBeInstanceOf(FlomoAuthError);
    expect(store.read.memo('noteA')).toBeNull();
    expect(() => client.assertAuthorized()).toThrow(FlomoAuthError);
    await expect(sync.ready()).rejects.toBeInstanceOf(FlomoAuthError);
  });
});
