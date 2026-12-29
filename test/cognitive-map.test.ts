import { describe, expect, it, vi } from 'vitest';
import { FlomoApiError, FlomoArgumentError, FlomoAuthError } from '../src/errors.js';
import { v1 } from '../src/flomo/types.js';
import { readCognitiveMap } from '../src/tools/cognitive-map.js';
import type { ToolContext } from '../src/tools/result.js';

function fixture(snapshot: unknown, user: Record<string, unknown> = {}) {
  const client = {
    verifyIdentity: vi.fn().mockResolvedValue({ id: '42', hasPro: true, hasMax: false, aiEnabled: true, ...user }),
    apiCall: vi.fn().mockResolvedValue(snapshot),
    invalidate: vi.fn(),
  };
  return { client, ctx: { client, store: { ownerId: '42' } } as unknown as ToolContext };
}

const peak = { name: '学习', x: 1, y: 2, density: 0.9 };
const point = { slug: 'memo1', x: 1, y: 2, date: '2026-12-01', content: 'private' };
const map = { status: 'completed', peaks: [peak], points: [point] };

describe('认知地图快照', () => {
  it('只读一次，以真实主题名和坐标最近的样本摘要，区分快照点数和账号总数', async () => {
    const { ctx, client } = fixture({
      ...map, user_id: 42, memo_total_count: 7000, memo_selected_count: 5000,
      period_key: '2026-12', completed_at: '2026-12-23T09:55:18+08:00',
      points: [
        { ...point, slug: 'memo2', x: 2, date: '2025-11-30', tags: ['读书'] },
        { ...point, top_tag: '写作' },
        { ...point, slug: 'memo3', x: '10' },
        { ...point, memo_id: 10001, slug: undefined },
      ],
      peaks: [peak, { name: '运动', x: 11, y: 2, density: 0.5, extra: 'private' }],
      contours: [{ points: ['private'] }], title: 'private', share_stats: { note_count: 9999, token: 'private' },
    });
    const result = await readCognitiveMap(ctx, 1);
    expect(client.apiCall).toHaveBeenCalledExactlyOnceWith('GET', v1('/contour'));
    expect(result).toMatchObject({
      status: 'completed', memo_total_count: 7000, memo_selected_count: 5000, point_count: 4,
      period_key: '2026-12', completed_at: '2026-12-23T09:55:18+08:00',
      from: '2025-11-30', to: '2026-12-01',
      recent_months: [{ month: '2025-11', points: 1 }, { month: '2026-12', points: 3 }],
      sample_basis: 'nearest_peak_estimate',
      items: [
        { name: '学习', samples: [{ id: 'memo1', date: '2026-12-01', tag: '写作' }, { id: 'memo2', tag: '读书' }] },
        { name: '运动', samples: [{ id: 'memo3' }] },
      ],
      page: 1, next_page: null,
    });
    expect(JSON.stringify(result)).not.toMatch(/private|10001|9999|density|contours/);
  });

  it('对完整快照做本地分页，月份和每个主题的样本都有限额', async () => {
    const peaks = Array.from({ length: 11 }, (_, x) => ({ ...peak, x, name: '主题' + x }));
    const points = Array.from({ length: 5000 }, (_, i) => ({
      ...point, x: i % peaks.length, slug: 'memo' + i, date: `${2024 + i % 3}-${String(1 + i % 11).padStart(2, '0')}-01`,
    }));
    const { ctx } = fixture({ ...map, peaks, points });
    const first = await readCognitiveMap(ctx, 1);
    expect(first).toMatchObject({ point_count: 5000, next_page: 2 });
    expect(first.items).toHaveLength(10);
    expect(first.items[0].samples).toHaveLength(3);
    expect(first).toHaveProperty('recent_months.length', 12);
    expect(JSON.stringify(first).length).toBeLessThan(4000);
    expect(await readCognitiveMap(ctx, 2)).toMatchObject({ items: [{ name: '主题10' }], next_page: null });
    expect(await readCognitiveMap(ctx, 3)).toMatchObject({ items: [], next_page: null });
  });

  it('不以缺失坐标、无效日期、重复或无效 ID、内部编号或嵌套对象补全样本', async () => {
    const { ctx } = fixture({
      ...map, points: [
        { ...point, date: '2026-02-31', top_tag: { content: 'private' }, tags: ['x'.repeat(500)] },
        { ...point, date: '', slug: 'bad/id' }, { ...point, slug: 'memo2', x: null },
        { ...point, slug: 'memo3', deleted_at: '2026-12-22' }, point,
      ],
    });
    const result = await readCognitiveMap(ctx, 1);
    expect(result.items).toEqual([{ name: '学习', samples: [{ id: 'memo1' }] }]);
    expect(result).toMatchObject({ from: '2026-12-01' });
  });

  it.each(['none', 'failed', 'skipped', 'pending', 'loading_memos', 'loading_embeddings', 'reducing', 'densitying', 'naming_peaks'])(
    '状态 %s 只给出进度，不轮询、不重算、不泄漏原始错误和旧图', async status => {
      const { ctx, client } = fixture({ ...map, status, skipped_reason: 'private', error_message: 'private' });
      const result = await readCognitiveMap(ctx, 1);
      expect(result).toMatchObject({ status, items: [], next_page: null });
      expect(JSON.stringify(result)).not.toMatch(/private|memo1|学习/);
      expect(client.apiCall).toHaveBeenCalledExactlyOnceWith('GET', v1('/contour'));
    },
  );

  it('只对网页明确列出的记录不足原因给出提示', async () => {
    const { ctx } = fixture({ status: 'skipped', skipped_reason: 'valid_lt_30', completed_at: '' });
    expect(await readCognitiveMap(ctx, 1)).toMatchObject({ message: '用于生成认知地图的笔记不足 30 条。' });
  });

  it.each([null, {}, { ...map, status: 'unexpected' }, { ...map, points: {} }, { ...map, peaks: [{}] },
    { ...map, period_key: 'private' }, { ...map, completed_at: { content: 'private' } }])(
    '响应缺失、状态不明或字段错误时拒绝返回摘要', async raw => {
      await expect(readCognitiveMap(fixture(raw).ctx, 1)).rejects.toThrow(FlomoApiError);
    },
  );

  it.each([{ ...map, user_id: 77 }, { ...map, user_id: [42] }, { ...map, points: [{ ...point, creator_id: '77' }] },
    { ...map, peaks: [{ ...peak, owner_id: '77' }] }])('响应混入其他账号时使当前会话失效', async raw => {
    const { ctx, client } = fixture(raw);
    await expect(readCognitiveMap(ctx, 1)).rejects.toThrow(FlomoAuthError);
    expect(client.invalidate).toHaveBeenCalledTimes(1);
  });

  it('查询前先校验页码、当前账号及 PRO 权益', async () => {
    const { ctx, client } = fixture(map, { hasPro: false });
    await expect(readCognitiveMap(ctx, 0)).rejects.toThrow(FlomoArgumentError);
    expect(client.verifyIdentity).not.toHaveBeenCalled();
    await expect(readCognitiveMap(ctx, 1)).rejects.toMatchObject({ code: 'pro_required' });
    expect(client.apiCall).not.toHaveBeenCalled();
    const other = fixture(map, { id: '77' });
    await expect(readCognitiveMap(other.ctx, 1)).rejects.toThrow(FlomoAuthError);
    expect(other.client.apiCall).not.toHaveBeenCalled();
  });

  it('MAX 会员也可查看已有地图，关闭 AI 后在获取快照前退出', async () => {
    const member = { hasPro: false, hasMax: true };
    expect(await readCognitiveMap(fixture(map, member).ctx, 1)).toMatchObject({ status: 'completed' });
    const { ctx, client } = fixture(map, { ...member, aiEnabled: false });
    await expect(readCognitiveMap(ctx, 1)).rejects.toMatchObject({ code: 'ai_disabled' });
    expect(client.apiCall).not.toHaveBeenCalled();
  });
});
