import { FlomoApiError, FlomoAuthError, FlomoNetworkError } from './errors.js';
import { getTz, type FlomoClient } from './flomo/client.js';
import { fetchDetail, memoVersion, parseMemo, toEpochSeconds } from './flomo/memos.js';
import type { MemoStore } from './flomo/store.js';
import { v1, type Memo } from './flomo/types.js';

const FRESH_MS = 15 * 60_000;
const RETRY_MS = 30_000;

export class MemoSync {
  private running?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private failure?: Error;
  private retryAt = 0;
  private stopped = false;
  private lease?: string;

  constructor(private readonly client: FlomoClient, private readonly store: MemoStore) {}

  start(): void {
    if (this.timer || this.stopped) return;
    const tick = () => {
      void this.refresh().catch(error => {
        if (error instanceof FlomoAuthError) this.stop();
        process.stderr.write('flomo 后台同步未完成，可用 flomo_status 查看状态\n');
      });
    };
    tick();
    this.timer = setInterval(tick, RETRY_MS);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    if (this.lease) this.store.releaseSync(this.lease);
    this.lease = undefined;
  }

  status() {
    this.client.assertAuthorized();
    const state = this.store.state();
    return {
      complete: state.complete === 1,
      stale: !state.complete || !!this.failure || Date.now() - state.synced_at >= FRESH_MS,
      synced_at: state.synced_at ? new Date(state.synced_at).toISOString() : null,
      syncing: this.store.syncing(),
      error: this.failure instanceof FlomoNetworkError ? 'offline' : this.failure ? 'sync_failed' : undefined,
    };
  }

  async ready(): Promise<void> {
    this.client.assertAuthorized();
    // A large first sync keeps running even if this tool has to return a partial snapshot.
    let timeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.refresh(),
        new Promise<void>(resolve => { timeout = setTimeout(resolve, 8_000); }),
      ]);
    } catch (error) {
      if (!(error instanceof FlomoNetworkError) || !this.store.state().revision) throw error;
    } finally {
      clearTimeout(timeout);
    }
    this.client.assertAuthorized();
  }

  async refresh(): Promise<void> {
    if (this.stopped) return;
    this.client.assertAuthorized();
    if (this.running) return this.running;
    const state = this.store.state();
    if (state.complete && Date.now() - state.synced_at < FRESH_MS) {
      this.failure = undefined;
      return;
    }
    if (this.failure && Date.now() < this.retryAt) throw this.failure;
    this.running = this.pull().then(() => {
      this.failure = undefined;
    }).catch((error: Error) => {
      this.failure = error;
      this.retryAt = Date.now() + RETRY_MS;
      if (error instanceof FlomoAuthError) {
        this.client.invalidate();
        clearInterval(this.timer);
      }
      throw error;
    }).finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async pull(): Promise<void> {
    const lease = this.store.trySync();
    if (!lease) return;
    this.lease = lease;
    const seen = new Set<string>();
    try {
      while (!this.stopped) {
        const state = this.store.state();
        const { latest_at: at, latest_slug: slug } = state;
        const raw = await this.client.apiCall('GET', v1('/memo/updated/'), {
          latest_updated_at: String(at), latest_slug: slug || undefined, limit: '200', tz: getTz(),
        });
        if (this.stopped) return;
        this.client.assertAuthorized();
        if (!Array.isArray(raw)) throw new FlomoApiError('增量接口没有返回列表');
        const batch = raw.map(item => parseMemo(item, this.store.ownerId));
        let nextAt = at;
        let nextSlug = slug;
        for (const item of batch) {
          const timestamp = toEpochSeconds(item.updated_at);
          if (timestamp < nextAt) throw new FlomoApiError('增量数据顺序异常');
          nextAt = timestamp;
          nextSlug = item.slug;
        }
        const details: Memo[] = [];
        if (batch.length) {
          const next = `${nextAt}:${nextSlug}`;
          if (seen.has(next) || (nextAt === at && nextSlug === slug)) {
            throw new FlomoApiError('增量游标没有前进，保留未完成状态');
          }
          seen.add(`${at}:${slug}`);
          // The cursor only has second precision. A later page can still contain the
          // pre-edit version. Resolve ties online without changing the page cursor.
          if (this.store.state().revision !== state.revision) return;
          for (const [index, item] of batch.entries()) {
            const local = this.store.read.memo(item.slug);
            if (!item.deleted_at && local?.updated_at === item.updated_at && memoVersion(local) !== memoVersion(item)) {
              batch[index] = await fetchDetail(this.client, this.store.ownerId, item.slug);
              if (this.stopped) return;
              this.client.assertAuthorized();
            }
          }
        } else {
          for (const pending of this.store.pending()) {
            const memo = await fetchDetail(this.client, this.store.ownerId, pending.slug);
            if (this.stopped) return;
            this.client.assertAuthorized();
            if (memoVersion(memo) !== pending.previous_version) details.push(memo);
          }
        }
        if (!this.store.commitPage(lease, state.revision, batch, nextAt, nextSlug, details)) return;
        if (!batch.length) return;
      }
    } finally {
      if (this.lease) this.store.releaseSync(lease);
      this.lease = undefined;
    }
  }
}
