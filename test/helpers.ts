import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { onTestFinished, vi } from 'vitest';
import { FlomoClient } from '../src/flomo/client.js';
import { MemoStore } from '../src/flomo/store.js';
import type { Memo } from '../src/flomo/types.js';
import { MemoSync } from '../src/sync.js';

export function tempDir() {
  const base = path.resolve('tmp', 'tests');
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(path.join(base, 'flomo-'));
  onTestFinished(() => {
    if (path.dirname(dir) !== base) throw new Error('unexpected test directory');
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

export function openStore(root = tempDir(), id = '42') {
  const store = new MemoStore(root, id);
  onTestFinished(() => store.close());
  return store;
}

export function accountReader(apiCall = vi.fn<FlomoClient['apiCall']>()) {
  return { client: { apiCall, invalidate: vi.fn() }, store: { ownerId: '42' } };
}

export function memo(slug: string, overrides: Partial<Memo> = {}): Memo {
  return {
    slug, creator_id: '42', content: '<p>一条记录</p>', tags: [], files: [], pin: 0,
    created_at: '2026-01-02 08:00:00', updated_at: '2026-01-02 10:00:00', deleted_at: null,
    source: 'web', memo_from: 'human', ...overrides,
  };
}

export async function session(store = openStore()) {
  const client = new FlomoClient({ accessToken: 'unit-test', account: null, password: null });
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({
    code: 0, data: { id: store.ownerId, name: 'test' },
  }));
  try {
    await client.verifyIdentity();
  } finally {
    fetch.mockRestore();
  }
  const api = vi.spyOn(client, 'apiCall').mockResolvedValue([]);
  const sync = new MemoSync(client, store);
  onTestFinished(() => sync.stop());
  return { client, store, sync, api };
}
