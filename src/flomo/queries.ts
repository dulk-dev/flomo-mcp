import { createHash } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { z } from 'zod';
import { FlomoArgumentError } from '../errors.js';
import { chinaTime, parseDateArg } from './memos.js';
import type { Memo } from './types.js';

const dateRange = {
  from: z.string().optional(),
  to: z.string().optional(),
  tag: z.string().optional(),
};

const filters = {
  image: 'm.has_image=1',
  audio: 'm.has_audio=1',
  url: 'm.has_url=1',
  reference: `EXISTS (SELECT 1 FROM memo_links l JOIN memos target ON target.slug=l.dst
    WHERE l.src=m.slug AND target.deleted=0)`,
  untagged: 'NOT EXISTS (SELECT 1 FROM memo_tags t WHERE t.slug=m.slug)',
};

export const searchInput = z.object({
  keyword: z.string().optional(),
  ...dateRange,
  has: z.array(z.enum(['image', 'audio', 'url', 'reference', 'untagged'])).min(1).optional(),
  source: z.enum(['web', 'ios', 'android', 'wechat', 'incoming_webhook', 'flomo-csv']).optional(),
  memo_from: z.enum(['human', 'paste', 'import']).optional(),
  trash: z.boolean().optional(),
  limit: z.number().int().min(1).max(20).optional(),
  cursor: z.string().optional(),
}).strict();

export const statsInput = z.object({
  ...dateRange,
  group: z.enum(['day', 'month', 'year']).optional(),
  page: z.number().int().positive().optional(),
}).strict();

type Search = z.infer<typeof searchInput>;
type Stats = z.infer<typeof statsInput>;
type SummaryRow = { slug: string; created_at: string; plain: string };

const PAGE_SIZE = 100;

function pageOffset(page: number) {
  if (page > 100_000) throw new FlomoArgumentError('页码过大');
  return (page - 1) * PAGE_SIZE;
}

function conditions(args: Search) {
  const clauses = ['m.deleted=?'];
  const params: (string | number)[] = [Number(!!args.trash)];
  for (const date of [args.from, args.to]) {
    if (date !== undefined && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !parseDateArg(date))) {
      throw new FlomoArgumentError('日期应为 YYYY-MM-DD');
    }
  }
  if (args.from && args.to && args.from > args.to) throw new FlomoArgumentError('开始日期不能晚于结束日期');
  if (args.from) {
    clauses.push('m.created_at>=?');
    params.push(args.from + ' 00:00:00');
  }
  if (args.to) {
    clauses.push('m.created_at<=?');
    params.push(args.to + ' 23:59:59');
  }
  if (args.tag !== undefined) {
    const tag = args.tag.trim().replace(/^#/, '').toLowerCase();
    if (!tag) throw new FlomoArgumentError('标签名不能为空');
    clauses.push('EXISTS (SELECT 1 FROM memo_tags t WHERE t.slug=m.slug AND t.normalized=?)');
    params.push(tag);
  }
  if (args.source) {
    clauses.push('m.source=?');
    params.push(args.source);
  }
  if (args.memo_from) {
    clauses.push('m.memo_from=?');
    params.push(args.memo_from);
  }
  for (const key of new Set(args.has)) clauses.push(filters[key]);
  const words = [...new Set((args.keyword ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean))];
  if (words.length > 32) throw new FlomoArgumentError('一次最多搜索 32 个不同的词');
  for (const word of words) {
    // Literal substring matching also covers one-character Chinese queries, % and _.
    clauses.push('instr(m.searchable, ?) > 0');
    params.push(word);
  }
  return { where: clauses.join(' AND '), params, words };
}

function decodeCursor(cursor: string, fingerprint: string): [string, string] {
  try {
    if (cursor.length > 1024) throw new Error();
    const entry: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!Array.isArray(entry) || entry.length !== 3 || entry[0] !== fingerprint ||
        typeof entry[1] !== 'string' || typeof entry[2] !== 'string') throw new Error();
    return [entry[1], entry[2]];
  } catch {
    throw new FlomoArgumentError('翻页游标无效，请沿用原查询条件或从第一页开始');
  }
}

function summary(row: SummaryRow, words: string[] = []) {
  const compact = row.plain.replace(/\s+/g, ' ');
  const lower = compact.toLowerCase();
  const hit = words.map(word => lower.indexOf(word)).find(pos => pos >= 0) ?? 0;
  let start = Math.max(0, hit - 24);
  if (start && /[\uDC00-\uDFFF]/.test(compact[start])) start--;
  const part = Array.from(compact.slice(start, start + 192)).slice(0, 96).join('');
  const snippet = (start ? '…' : '') + part + (compact.length > start + part.length ? '…' : '');
  return { id: row.slug, date: row.created_at.slice(0, 10), snippet };
}

export class MemoQueries {
  private readonly findMemo: StatementSync;

  constructor(private readonly db: DatabaseSync, private readonly ownerId: string) {
    this.findMemo = db.prepare('SELECT payload FROM memos WHERE slug=?');
  }

  memo(slug: string): Memo | null {
    const row = this.findMemo.get(slug);
    return row ? JSON.parse(String(row.payload)) as Memo : null;
  }

  counts() {
    return this.db.prepare('SELECT count(*) FILTER (WHERE deleted=0) AS active, count(*) FILTER (WHERE deleted=1) AS trash FROM memos').get();
  }

  search(args: Search) {
    const { where, params, words } = conditions(args);
    const limit = args.limit ?? 10;
    const fingerprint = createHash('sha256').update(JSON.stringify([this.ownerId, where, params])).digest('base64url');
    let after = '';
    if (args.cursor !== undefined) {
      params.push(...decodeCursor(args.cursor, fingerprint));
      after = ' AND (m.created_at,m.slug)<(?,?)';
    }
    const rows = this.db.prepare(`SELECT m.slug,m.created_at,m.plain FROM memos m
      WHERE ${where}${after} ORDER BY m.created_at DESC,m.slug DESC LIMIT ?`)
      .all(...params, limit + 1) as SummaryRow[];
    const last = rows[limit - 1];
    const next = rows.length > limit
      ? Buffer.from(JSON.stringify([fingerprint, last.created_at, last.slug])).toString('base64url')
      : null;
    return { items: rows.slice(0, limit).map(r => summary(r, words)), next_cursor: next };
  }

  links(id: string) {
    const list = (incoming: boolean) => {
      const join = incoming ? 'm.slug=l.src AND l.dst=?' : 'm.slug=l.dst AND l.src=?';
      return this.db.prepare(`SELECT m.slug FROM memo_links l JOIN memos m ON ${join}
        WHERE m.deleted=0 ORDER BY m.created_at DESC,m.slug DESC`).all(id).map(r => String(r.slug));
    };
    return { id, outgoing: list(false), incoming: list(true) };
  }

  tags(keyword = '', page = 1) {
    const term = keyword.trim().replace(/^#/, '').toLowerCase();
    const rows = this.db.prepare(`SELECT t.tag, count(*) AS count
      FROM memo_tags t JOIN memos m ON m.slug=t.slug
      WHERE m.deleted=0 AND instr(t.normalized,?)>0 GROUP BY t.tag ORDER BY t.tag LIMIT ? OFFSET ?`)
      .all(term, PAGE_SIZE + 1, pageOffset(page));
    return { items: rows.slice(0, PAGE_SIZE), next_page: rows.length > PAGE_SIZE ? page + 1 : null };
  }

  stats(args: Stats) {
    const { where, params } = conditions(args);
    const page = args.page ?? 1;
    if (!args.group && args.page) throw new FlomoArgumentError('请指定统计分组后再翻页');
    const groupLength = args.group && { day: 10, month: 7, year: 4 }[args.group];
    const aggregate = `count(*) AS memos, coalesce(sum(m.characters),0) AS characters,
      count(DISTINCT substr(m.created_at,1,10)) AS days`;
    const total = this.db.prepare(`SELECT ${aggregate} FROM memos m WHERE ${where}`).get(...params);
    const groups = groupLength ? this.db.prepare(`SELECT substr(m.created_at,1,?) AS period, ${aggregate}
      FROM memos m WHERE ${where} GROUP BY period ORDER BY period LIMIT ? OFFSET ?`)
      .all(groupLength, ...params, PAGE_SIZE + 1, pageOffset(page)) : undefined;
    return { total, groups: groups?.slice(0, PAGE_SIZE), next_page: groups && groups.length > PAGE_SIZE ? page + 1 : null };
  }

  review(mode: 'random' | 'on_this_day') {
    const today = chinaTime().slice(0, 10);
    const rows = mode === 'random'
      ? this.db.prepare('SELECT slug,created_at,plain FROM memos WHERE deleted=0 ORDER BY random() LIMIT 3').all()
      : this.db.prepare(`SELECT slug,created_at,plain FROM memos WHERE deleted=0
          AND substr(created_at,6,5)=? AND created_at<? ORDER BY created_at DESC,slug DESC`).all(today.slice(5), today);
    return (rows as SummaryRow[]).map(r => summary(r));
  }

  daily(ids: string[]) {
    const find = this.db.prepare('SELECT slug,created_at,plain FROM memos WHERE deleted=0 AND slug=?');
    const items = [];
    const missing = [];
    for (const id of ids) {
      const row = find.get(id) as SummaryRow | undefined;
      if (row) items.push(summary(row));
      else missing.push(id);
    }
    return { items, missing };
  }
}
