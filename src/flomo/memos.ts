import { createHash } from 'node:crypto';
import { z } from 'zod';
import { FlomoApiError, FlomoArgumentError, FlomoAuthError } from '../errors.js';
import type { FlomoClient } from './client.js';
import { v1, WEB_BASE, type Memo } from './types.js';

const slugPattern = /^[A-Za-z0-9_=-]{4,128}$/;
const timePattern = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
const chinaOffset = 8 * 3600 * 1000;

export function chinaTime(ms = Date.now()): string {
  return new Date(ms + chinaOffset).toISOString().slice(0, 19).replace('T', ' ');
}

export function toEpochSeconds(value: string): number {
  const ms = Date.parse(value.replace(' ', 'T') + '+08:00');
  if (!timePattern.test(value) || !Number.isFinite(ms) || chinaTime(ms) !== value) {
    throw new FlomoArgumentError('无效的东八区日期时间');
  }
  return Math.floor(ms / 1000);
}

export function nowEpoch(): number {
  return Math.floor(Date.now() / 1000);
}

export function parseDateArg(input: string): string | null {
  const value = input.trim();
  if (!value) return null;
  const time = value.length === 10 ? value + ' 12:00:00' : value.length === 16 ? value + ':00' : value;
  toEpochSeconds(time);
  return time;
}

export function textToHtml(text: string): string {
  const t = text.replace(/\r\n/g, '\n').trim();
  if (!t) throw new FlomoArgumentError('content 不能为空');
  const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return t.split('\n').map(line => `<p>${escape(line)}</p>`).join('');
}

export function htmlToText(html: unknown): string {
  return String(html ?? '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|blockquote|pre)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function requireSlugArg(value: unknown, label = 'id'): string {
  if (typeof value !== 'string' || !slugPattern.test(value.trim())) {
    throw new FlomoArgumentError(`${label} 应为搜索结果中的笔记 ID`);
  }
  return value.trim();
}

export function memoUrl(slug: string): string {
  return `${WEB_BASE}/mine/?memo_id=${encodeURIComponent(slug)}`;
}

export function extractLinks(html: string, text: string) {
  const hrefs = [...html.matchAll(/<a\b[^>]*?\bhref\s*=\s*["']([^"']+)["']/gi)].map(m => m[1].replace(/&amp;/g, '&'));
  // Preserve block boundaries. Joining adjacent paragraphs can extend a slug with the next word.
  const searchable = [text, ...hrefs].join('\n');
  const ids = new Set<string>();
  for (const m of searchable.matchAll(/https?:\/\/v\.flomoapp\.com\/mine\/?\?memo_id=((?:[A-Za-z0-9_=-]|%3D){4,128})(?![A-Za-z0-9_%=-])/gi)) {
    ids.add(m[1].replace(/%3d/gi, '='));
  }
  return { ids, hasUrl: /https?:\/\/[^\s<>]+/i.test(searchable) };
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

// Do not coerce an absent body, pin or set of attachments to an empty value on a read-modify-write.
const memoSchema = z.object({
  slug: z.string().regex(slugPattern),
  creator_id: z.union([z.string(), z.number().int().safe()]).transform(String),
  content: z.string(),
  tags: z.array(z.string()),
  files: z.array(z.object({
    id: z.union([z.number().int().safe(), z.string()]).optional(),
    type: z.string().nullish().transform(v => v ?? undefined),
    name: z.string().nullish().transform(v => v ?? undefined),
    url: z.string().nullish().transform(v => v ?? undefined),
    thumbnail_url: z.string().nullish().transform(v => v ?? undefined),
    seconds: z.union([z.number(), z.string()]).nullish().transform(v =>
      v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined),
  })),
  pin: z.union([z.literal(0), z.literal(1)]),
  created_at: z.string().regex(timePattern),
  updated_at: z.string().regex(timePattern),
  deleted_at: z.string().nullable(),
  source: z.string(),
  memo_from: z.string(),
});

export function parseMemo(raw: unknown, ownerId: string, requested?: string): Memo {
  const creator = asRecord(raw)?.creator_id;
  if (creator != null && String(creator) !== ownerId) throw new FlomoAuthError('笔记不属于当前账号，已停止访问');
  const data = memoSchema.safeParse(raw);
  if (!data.success || (requested && data.data.slug !== requested)) {
    throw new FlomoApiError('笔记字段不完整或 ID 不符，已停止处理');
  }
  const memo = data.data;
  try {
    toEpochSeconds(memo.created_at);
    toEpochSeconds(memo.updated_at);
    if (memo.deleted_at !== null) toEpochSeconds(memo.deleted_at);
  } catch {
    throw new FlomoApiError('笔记时间无效，未推进同步游标');
  }
  return memo;
}

export async function fetchDetail(client: FlomoClient, ownerId: string, slug: string): Promise<Memo> {
  const raw = await client.apiCall('GET', v1(`/memo/${encodeURIComponent(requireSlugArg(slug))}`));
  try {
    return parseMemo(raw, ownerId, slug);
  } catch (error) {
    if (error instanceof FlomoAuthError) client.invalidate();
    throw error;
  }
}

// Ignore expiring file URLs. The caller must still re-read the remote version immediately before editing.
export function memoVersion(memo: Memo): string {
  const { creator_id, slug, content, updated_at, created_at, deleted_at, pin, tags, files } = memo;
  return createHash('sha256').update(JSON.stringify([
    creator_id, slug, updated_at, created_at, deleted_at, pin, content, tags, files.map(f => f.id),
  ])).digest('base64url');
}
