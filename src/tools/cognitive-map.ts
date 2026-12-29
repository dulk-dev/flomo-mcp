import { z } from 'zod';
import { FlomoApiError, FlomoArgumentError } from '../errors.js';
import { requireSlugArg } from '../flomo/memos.js';
import { v1 } from '../flomo/types.js';
import { ownedRecord, verifyFeature, type ToolContext } from './result.js';

const PAGE_SIZE = 10;
const day = z.string().date();
const count = z.number().int().safe().nonnegative().nullish();
const mapStatus = z.enum(['none', 'skipped', 'failed', 'pending', 'loading_memos', 'loading_embeddings',
  'reducing', 'densitying', 'naming_peaks', 'completed']);
const summary = z.object({
  period_key: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).nullish(),
  completed_at: z.string().max(40).datetime({ offset: true }).nullish(),
  memo_total_count: count, memo_selected_count: count,
});

function label(value: unknown) {
  if (typeof value !== 'string' || value.length > 80 || /[\r\n<>]/.test(value)) return;
  return value.trim() || undefined;
}

function coordinate(value: unknown) {
  const n = typeof value === 'string' && value.trim() ? Number(value) : value;
  if (typeof n === 'number' && Number.isFinite(n)) return n;
}

type Sample = { id: string; date?: string; tag?: string };
type Topic = { name: string; x?: number; y?: number; nearby: { distance: number; sample: Sample }[] };

// The snapshot has positions but no membership field. Assign each sample to at most one peak.
function nearestPeak(topics: Topic[], x?: number, y?: number) {
  if (x == null || y == null) return;
  let distance = Infinity;
  let topic: Topic | undefined;
  for (const candidate of topics) {
    if (candidate.x == null || candidate.y == null) continue;
    const d = (x - candidate.x) ** 2 + (y - candidate.y) ** 2;
    if (d < distance) {
      distance = d;
      topic = candidate;
    }
  }
  if (topic) return { topic, distance };
}

export async function readCognitiveMap(ctx: ToolContext, page: number) {
  if (!Number.isInteger(page) || page < 1 || page > 100_000) throw new FlomoArgumentError('page 超出范围');
  await verifyFeature(ctx, 'PRO');
  const raw = ownedRecord(ctx, await ctx.client.apiCall('GET', v1('/contour')));
  const status = mapStatus.safeParse(raw.status).data;
  if (!status) throw new FlomoApiError('无法识别认知地图状态。');
  if (status !== 'completed') {
    const insufficient = typeof raw.skipped_reason === 'string'
      && ['total_lt_30', 'valid_lt_30', 'embedding_lt_30'].includes(raw.skipped_reason);
    const message = status === 'none' ? '暂无认知地图快照。'
      : status === 'failed' ? '认知地图生成失败，请在 flomo 中查看。'
      : status === 'skipped' ? (insufficient ? '用于生成认知地图的笔记不足 30 条。' : '本次未生成认知地图。')
      : '认知地图正在生成，请稍后再查。';
    return { status, message, items: [], next_page: null };
  }
  const parsed = summary.safeParse(raw);
  if (!parsed.success || !Array.isArray(raw.points) || !Array.isArray(raw.peaks)) {
    throw new FlomoApiError('无法识别认知地图快照。');
  }
  const topics: Topic[] = raw.peaks.map(row => {
    const peak = ownedRecord(ctx, row);
    const name = label(peak.name);
    if (!name) throw new FlomoApiError('认知地图缺少有效主题名。');
    return { name, x: coordinate(peak.x), y: coordinate(peak.y), nearby: [] };
  });
  const seen = new Set<string>();
  const dates: string[] = [];
  for (const row of raw.points) {
    const point = ownedRecord(ctx, row);
    if (point.deleted_at) continue;
    const date = day.safeParse(point.date).data;
    if (date) dates.push(date);
    // Numeric memo_id is internal to flomo. Only a slug works with flomo_get.
    if (!point.slug) continue;
    let id: string;
    try { id = requireSlugArg(point.slug); } catch { continue; }
    if (seen.has(id)) continue;
    const nearest = nearestPeak(topics, coordinate(point.x), coordinate(point.y));
    if (!nearest) continue;
    seen.add(id);
    const tag = label(point.top_tag) ?? label(point.topTag) ?? (Array.isArray(point.tags) ? label(point.tags[0]) : undefined);
    nearest.topic.nearby.push({ distance: nearest.distance, sample: { id, date, tag } });
  }
  const months = new Map<string, number>();
  for (const date of dates.sort()) {
    const month = date.slice(0, 7);
    months.set(month, (months.get(month) ?? 0) + 1);
  }
  const items = topics.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map(topic => ({
    name: topic.name,
    samples: topic.nearby.sort((a, b) => a.distance - b.distance).slice(0, 3).map(row => row.sample),
  }));
  return {
    status, ...parsed.data, point_count: raw.points.length, from: dates[0], to: dates.at(-1),
    recent_months: [...months].slice(-12).map(([month, points]) => ({ month, points })),
    sample_basis: 'nearest_peak_estimate', items, page, total: topics.length,
    next_page: topics.length > page * PAGE_SIZE ? page + 1 : null,
  };
}
