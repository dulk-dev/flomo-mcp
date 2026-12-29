import { afterEach, describe, expect, it, vi } from 'vitest';
import { FlomoAuthError, FlomoNetworkError } from '../src/errors.js';
import { memo, openStore, session, tempDir } from './helpers.js';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('自动同步', () => {
  it('启动即拉取，15 分钟内复用，重入不会创建多份定时任务，停止后释放定时器', async () => {
    const { api, sync } = await session();
    vi.useFakeTimers();
    sync.start();
    sync.start();
    await vi.advanceTimersByTimeAsync(14 * 60_000);
    expect(api).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(api).toHaveBeenCalledTimes(2);
    sync.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('首次断网不能声称没有笔记，退避后可自动恢复', async () => {
    const { sync, api } = await session();
    vi.useFakeTimers();
    api.mockRejectedValueOnce(new FlomoNetworkError('offline'));
    await expect(sync.ready()).rejects.toBeInstanceOf(FlomoNetworkError);
    await expect(sync.ready()).rejects.toBeInstanceOf(FlomoNetworkError);
    expect(api).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    await sync.ready();
    expect(sync.status()).toMatchObject({ stale: false, complete: true });
  });

  it('网络故障可使用本会话旧缓存，认证失效后拒绝缓存读取', async () => {
    const { sync, store, api, client } = await session();
    vi.useFakeTimers();
    api.mockResolvedValueOnce([memo('noteA')]);
    await sync.ready();
    const timestamp = sync.status().synced_at;
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    api.mockRejectedValueOnce(new FlomoNetworkError('timeout'));
    await sync.ready();
    expect(sync.status()).toMatchObject({ stale: true, error: 'offline', synced_at: timestamp });
    expect(store.read.counts()?.active).toBe(1);
    client.invalidate();
    await expect(sync.ready()).rejects.toBeInstanceOf(FlomoAuthError);
    expect(() => sync.status()).toThrow(FlomoAuthError);
  });

  it('其他进程同步时不抢占，本地返回可识别的部分结果', async () => {
    const root = tempDir();
    const leaseHolder = openStore(root);
    const token = leaseHolder.trySync()!;
    const { api, sync } = await session(openStore(root));
    await sync.ready();
    expect(api).not.toHaveBeenCalled();
    expect(sync.status()).toMatchObject({ complete: false, syncing: true, stale: true });
    leaseHolder.releaseSync(token);
    await sync.ready();
    expect(sync.status().complete).toBe(true);
  });

  it('初次大批量同步超时返回进行中，关闭连接释放租约并丢弃已在路上的响应', async () => {
    const { api, sync, store } = await session();
    vi.useFakeTimers();
    let finish!: (value: unknown) => void;
    api.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const job = sync.refresh();
    const read = sync.ready();
    await vi.advanceTimersByTimeAsync(8_000);
    await read;
    expect(sync.status()).toMatchObject({ complete: false, syncing: true, stale: true });
    sync.stop();
    expect(store.syncing()).toBe(false);
    finish([memo('noteA')]);
    await job;
    expect(store.read.memo('noteA')).toBeNull();
  });
});
