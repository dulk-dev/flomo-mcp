import { describe, expect, it, vi } from 'vitest';
import { FlomoAuthError } from '../src/errors.js';
import { v1 } from '../src/flomo/types.js';
import { getMemos } from '../src/tools/get.js';
import { memo, session } from './helpers.js';

describe('笔记详情的账号校验', () => {
  it.each(['history', 'related'] as const)('本地没有该笔记，先核对归属再读取 %s', async view => {
    const ctx = await session();
    vi.spyOn(ctx.client, 'verifyIdentity').mockResolvedValue({ id: '42', name: '', insightRemaining: null });
    ctx.api.mockResolvedValueOnce(memo('noteA', { creator_id: '77' }));
    await expect(getMemos(ctx, { ids: ['noteA'], view })).rejects.toThrow(FlomoAuthError);
    expect(ctx.api.mock.calls).toEqual([['GET', v1('/memo/noteA')]]);
    expect(() => ctx.client.assertAuthorized()).toThrow(FlomoAuthError);
  });

  it('修订记录自身包含其他账号的标识时拒绝返回', async () => {
    const ctx = await session();
    ctx.store.saveConfirmed(memo('noteA'));
    ctx.api.mockResolvedValueOnce([{ creator_id: 77, old_value: '旧', new_value: '新' }]);
    await expect(getMemos(ctx, { ids: ['noteA'], view: 'history' })).rejects.toThrow(FlomoAuthError);
    expect(() => ctx.client.assertAuthorized()).toThrow(FlomoAuthError);
  });
});
