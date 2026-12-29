import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { FlomoAuthError } from '../errors.js';
import { extractLinks, htmlToText, memoVersion } from './memos.js';
import { MemoQueries } from './queries.js';
import type { Memo } from './types.js';

const SCHEMA_VERSION = 2;
const LEASE_MS = 120_000;

const schema = `
  CREATE TABLE state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    owner TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 0,
    latest_at INTEGER NOT NULL DEFAULT 0,
    latest_slug TEXT NOT NULL DEFAULT '',
    complete INTEGER NOT NULL DEFAULT 0,
    synced_at INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE TABLE leases (
    resource TEXT PRIMARY KEY, token TEXT NOT NULL, expires INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE pending_refresh (
    slug TEXT PRIMARY KEY, previous_version TEXT
  ) STRICT;
  CREATE TABLE memos (
    slug TEXT PRIMARY KEY, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    deleted INTEGER NOT NULL, source TEXT NOT NULL, memo_from TEXT NOT NULL,
    payload TEXT NOT NULL, plain TEXT NOT NULL, searchable TEXT NOT NULL,
    characters INTEGER NOT NULL, has_url INTEGER NOT NULL,
    has_image INTEGER NOT NULL, has_audio INTEGER NOT NULL, confirmed INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX recent ON memos(deleted, created_at DESC, slug DESC);
  CREATE TABLE memo_tags (
    slug TEXT NOT NULL REFERENCES memos(slug), tag TEXT NOT NULL, normalized TEXT NOT NULL,
    PRIMARY KEY(slug, tag)
  ) STRICT;
  CREATE INDEX tags ON memo_tags(normalized, slug);
  CREATE TABLE memo_links (
    src TEXT NOT NULL REFERENCES memos(slug), dst TEXT NOT NULL, PRIMARY KEY(src, dst)
  ) STRICT;
  CREATE INDEX backlinks ON memo_links(dst, src);
`;

export type SyncState = {
  revision: number;
  latest_at: number;
  latest_slug: string;
  complete: number;
  synced_at: number;
};

type PendingRefresh = { slug: string; previous_version: string | null; detail?: Memo };

export class MemoStore {
  private readonly db: DatabaseSync;
  private readonly upsert: StatementSync;
  private readonly sameSecond: StatementSync;
  private readonly addTag: StatementSync;
  private readonly removeTags: StatementSync;
  private readonly addLink: StatementSync;
  private readonly removeLinks: StatementSync;
  readonly read: MemoQueries;

  constructor(root: string, readonly ownerId: string) {
    if (!/^[1-9]\d*$/.test(ownerId)) throw new FlomoAuthError('账号 ID 无效');
    const dir = path.join(root, 'accounts', ownerId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const db = this.db = new DatabaseSync(path.join(dir, 'flomo.db'));
    try {
      db.exec('PRAGMA busy_timeout=2000; PRAGMA foreign_keys=ON;');
      this.transaction(() => {
        const version = db.prepare('PRAGMA user_version').get()?.user_version;
        if (version === 0) {
          db.exec(schema);
          db.prepare('INSERT INTO state(id,owner) VALUES(1,?)').run(ownerId);
        } else if (version === 1) {
          // Older databases did not distinguish confirmed writes from feed entries.
          db.exec('ALTER TABLE memos ADD COLUMN confirmed INTEGER NOT NULL DEFAULT 1');
        } else if (version !== SCHEMA_VERSION) {
          throw new Error('数据库版本不兼容，请升级 flomo-mcp');
        }
        if (db.prepare('SELECT owner FROM state WHERE id=1').get()?.owner !== ownerId) {
          throw new FlomoAuthError('缓存所属账号不符，已拒绝访问');
        }
        if (version !== SCHEMA_VERSION) db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
      });
      db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
      this.read = new MemoQueries(db, ownerId);
      this.sameSecond = db.prepare('SELECT payload, confirmed FROM memos WHERE slug=? AND updated_at=?');
      this.upsert = db.prepare(`
        INSERT INTO memos(slug,created_at,updated_at,deleted,source,memo_from,
          payload,plain,searchable,characters,has_url,has_image,has_audio,confirmed)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(slug) DO UPDATE SET
          created_at=excluded.created_at, updated_at=excluded.updated_at, deleted=excluded.deleted,
          source=excluded.source, memo_from=excluded.memo_from, payload=excluded.payload,
          plain=excluded.plain, searchable=excluded.searchable, characters=excluded.characters,
          has_url=excluded.has_url, has_image=excluded.has_image, has_audio=excluded.has_audio,
          confirmed=CASE WHEN excluded.updated_at=memos.updated_at
            THEN max(memos.confirmed,excluded.confirmed) ELSE excluded.confirmed END
        WHERE excluded.updated_at >= memos.updated_at`);
      this.removeTags = db.prepare('DELETE FROM memo_tags WHERE slug=?');
      this.addTag = db.prepare('INSERT INTO memo_tags VALUES(?,?,?)');
      this.removeLinks = db.prepare('DELETE FROM memo_links WHERE src=?');
      this.addLink = db.prepare('INSERT INTO memo_links VALUES(?,?)');
    } catch (error) {
      db.close();
      throw error;
    }
  }

  private transaction<T>(work: () => T, begin = 'BEGIN IMMEDIATE'): T {
    this.db.exec(begin);
    try {
      const value = work();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  // A second process may commit between a query and its completeness indicator.
  snapshot<T>(read: () => T): T {
    return this.transaction(read, 'BEGIN');
  }

  close(): void {
    this.db.close();
  }

  state(): SyncState {
    return this.db.prepare('SELECT revision, latest_at, latest_slug, complete, synced_at FROM state WHERE id=1').get() as SyncState;
  }

  private put(memo: Memo, source: 'feed' | 'detail'): boolean {
    if (memo.creator_id !== this.ownerId) throw new FlomoAuthError('笔记所属账号不符');
    const { slug, tags, files } = memo;
    if (source === 'feed') {
      const local = this.sameSecond.get(slug, memo.updated_at);
      if (local) {
        const incoming = memoVersion(memo);
        if (memoVersion(JSON.parse(String(local.payload))) !== incoming) {
          // The feed cannot order same-second edits, including deletions. Defer
          // the decision to a detail read, preserving any pending edit's guard.
          this.db.prepare('INSERT OR IGNORE INTO pending_refresh VALUES(?,?)')
            .run(slug, local.confirmed ? incoming : null);
          return false;
        }
      }
    }
    const plain = htmlToText(memo.content);
    const { ids, hasUrl } = extractLinks(memo.content, plain);
    const row = this.upsert.run(
      slug, memo.created_at, memo.updated_at, Number(memo.deleted_at !== null), memo.source, memo.memo_from,
      JSON.stringify(memo), plain, [plain, ...tags].join('\n').toLowerCase(),
      Array.from(plain.replace(/\s/gu, '')).length, Number(hasUrl),
      Number(files.some(f => f.type === 'image' || f.type === 'live_photo')),
      Number(files.some(f => f.type === 'recorded')),
      Number(source === 'detail'),
    );
    if (!row.changes) return false;

    const paths = new Set<string>();
    for (const tag of tags) {
      const parts = tag.split('/');
      for (let i = 1; i <= parts.length; i++) paths.add(parts.slice(0, i).join('/'));
    }
    this.removeTags.run(slug);
    for (const tag of paths) this.addTag.run(slug, tag, tag.toLowerCase());
    // Targets may arrive on a later page. Keep incoming edges when replacing this memo.
    this.removeLinks.run(slug);
    for (const dst of ids) this.addLink.run(slug, dst);
    if (memo.deleted_at) this.clearPending(slug);
    return true;
  }

  saveConfirmed(memo: Memo): void {
    this.transaction(() => {
      if (!this.put(memo, 'detail')) throw new Error('本地已有更新的版本');
      this.clearPending(memo.slug);
      this.markIncomplete();
    });
  }

  private markIncomplete(): void {
    this.db.exec('UPDATE state SET complete=0, revision=revision+1 WHERE id=1');
  }

  // An uncertain or recently confirmed mutation may not be visible in the feed.
  // Persist only a target and the previous version, never a request to replay.
  invalidate(id?: string, previousVersion?: string): void {
    this.transaction(() => {
      this.markIncomplete();
      if (id) this.enqueue(id, previousVersion ?? null);
    });
  }

  private enqueue(id: string, previousVersion: string | null) {
    this.db.prepare('INSERT OR REPLACE INTO pending_refresh VALUES(?,?)').run(id, previousVersion);
  }

  pending(): PendingRefresh[] {
    return this.db.prepare('SELECT slug,previous_version FROM pending_refresh ORDER BY rowid LIMIT 5').all()
      .map(row => ({
        slug: String(row.slug),
        previous_version: row.previous_version === null ? null : String(row.previous_version),
      }));
  }

  pendingCount(): number {
    return Number(this.db.prepare('SELECT count(*) AS n FROM pending_refresh').get()!.n);
  }

  private clearPending(id: string) {
    this.db.prepare('DELETE FROM pending_refresh WHERE slug=?').run(id);
  }

  private acquire(resource: string): string | null {
    const token = randomUUID();
    const now = Date.now();
    const result = this.db.prepare(`
      INSERT INTO leases VALUES(?,?,?)
      ON CONFLICT(resource) DO UPDATE SET token=excluded.token,expires=excluded.expires
      WHERE leases.expires<=?`).run(resource, token, now + LEASE_MS, now);
    return result.changes ? token : null;
  }

  private release(resource: string, token: string): void {
    this.db.prepare('DELETE FROM leases WHERE resource=? AND token=?').run(resource, token);
  }

  private renew(resource: string, token: string): boolean {
    const now = Date.now();
    return !!this.db.prepare(`UPDATE leases SET expires=? WHERE resource=? AND token=? AND expires>?`)
      .run(now + LEASE_MS, resource, token, now).changes;
  }

  tryWriteLock(slug: string): string | null {
    return this.acquire('edit:' + slug);
  }

  renewWriteLock(slug: string, token: string): boolean {
    return this.renew('edit:' + slug, token);
  }

  releaseWriteLock(slug: string, token: string): void {
    this.release('edit:' + slug, token);
  }

  tryInsightLock(): string | null {
    return this.acquire('insight');
  }

  renewInsightLock(token: string): boolean {
    return this.renew('insight', token);
  }

  releaseInsightLock(token: string): void {
    this.release('insight', token);
  }

  trySync(): string | null {
    return this.acquire('sync');
  }

  releaseSync(token: string): void {
    this.release('sync', token);
  }

  syncing(): boolean {
    return !!this.db.prepare("SELECT 1 FROM leases WHERE resource='sync' AND expires>?").get(Date.now());
  }

  // Fetch outside the transaction. Reject the page if a write or another sync won the race.
  commitPage(token: string, revision: number, batch: Memo[], at: number, slug: string, checks: PendingRefresh[] = []): boolean {
    return this.transaction(() => {
      const now = Date.now();
      if (!this.renew('sync', token) || this.state().revision !== revision) return false;
      for (const memo of batch) this.put(memo, 'feed');
      for (const { slug: id, previous_version, detail } of checks) {
        if (detail && memoVersion(detail) !== previous_version && this.put(detail, 'detail')) {
          this.clearPending(id);
        } else {
          // Move unresolved checks behind the other IDs so a stale response
          // cannot indefinitely block more recent edits.
          this.enqueue(id, previous_version);
        }
      }
      const done = !batch.length && !this.pendingCount();
      this.db.prepare(`UPDATE state SET revision=revision+1, latest_at=?, latest_slug=?,
        complete=?, synced_at=CASE WHEN ? THEN ? ELSE synced_at END WHERE id=1`)
        .run(at, slug, Number(done), Number(done), now);
      return true;
    });
  }
}
