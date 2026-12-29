import { afterEach, describe, expect, it, vi } from 'vitest';
import { FlomoArgumentError } from '../src/errors.js';
import { extractLinks, htmlToText, memoUrl, memoVersion, parseMemo, toEpochSeconds } from '../src/flomo/memos.js';
import { memo, openStore } from './helpers.js';

afterEach(() => vi.restoreAllMocks());

describe('本地检索', () => {
  it('支持中文单字、双字、正文与标签的交集，不把通配符当作 SQL', () => {
    const store = openStore();
    store.saveConfirmed(memo('aaa1', { content: '<p>我读 AI 100%_</p>', tags: ['读书/认知'] }));
    store.saveConfirmed(memo('aaa2', { content: '<p>读 ai 100x</p>', tags: ['读书笔记'] }));
    store.saveConfirmed(memo('aaa3', { content: '<p>读 AI</p>', deleted_at: '2026-01-02 10:00:00' }));
    const ids = (keyword: string, tag?: string) => store.read.search({ keyword, tag }).items.map(i => i.id);
    expect(ids('读')).toEqual(['aaa2', 'aaa1']);
    expect(ids('读 ai 认知')).toEqual(['aaa1']);
    expect(ids('读 AI', '#读书')).toEqual(['aaa1']);
    expect(ids('读 AI', '读书/认')).toEqual([]);
    expect(ids('100%_')).toEqual(['aaa1']);
    expect(ids("' OR 1=1")).toEqual([]);
    expect(store.read.search({ trash: true }).items.map(i => i.id)).toEqual(['aaa3']);
    expect(store.read.search({ keyword: 'AI' }).items[1].snippet).toBe('我读 AI 100%_');
  });

  it('中文 snippet 包含较远的命中词', () => {
    const store = openStore();
    store.saveConfirmed(memo('long', { content: '长'.repeat(5000) + '大模型' + '长'.repeat(500) }));
    const snippet = store.read.search({ keyword: '大模型' }).items[0].snippet;
    expect(snippet).toContain('大模型');
    expect(snippet.length).toBeLessThan(100);
  });

  it('相同创建时间按 ID 稳定翻页，游标绑定账号和条件', () => {
    const store = openStore();
    for (const id of ['aaa1', 'aaa2', 'aaa3']) store.saveConfirmed(memo(id));
    const { items, next_cursor } = store.read.search({ limit: 2 });
    expect(items.map(i => i.id)).toEqual(['aaa3', 'aaa2']);
    store.saveConfirmed(memo('aaa4'));
    const cursor = next_cursor!;
    expect(store.read.search({ cursor })).toMatchObject({ items: [{ id: 'aaa1' }], next_cursor: null });
    expect(() => store.read.search({ cursor, trash: true })).toThrow(FlomoArgumentError);
    expect(() => openStore(undefined, '55').read.search({ cursor })).toThrow(FlomoArgumentError);
    expect(() => store.read.search({ cursor: 'invalid' })).toThrow(FlomoArgumentError);
  });

  it('父级路径按笔记去重，查询与计数排除回收站，覆盖同一条笔记的多条路径', () => {
    const store = openStore();
    store.saveConfirmed(memo('aaa1', { tags: ['项目', '项目/甲', '项目/甲', '项目/乙/分支'] }));
    store.saveConfirmed(memo('aaa2', { tags: ['项目/乙'] }));
    store.saveConfirmed(memo('aaa3', { tags: ['项目/乙'], deleted_at: '2026-01-02 10:00:00' }));
    expect(store.read.tags().items).toEqual([
      { tag: '项目', count: 2 }, { tag: '项目/乙', count: 2 },
      { tag: '项目/乙/分支', count: 1 }, { tag: '项目/甲', count: 1 },
    ]);
    store.saveConfirmed(memo('aaa1', { tags: ['其他'] }));
    expect(store.read.tags('乙').items).toEqual([{ tag: '项目/乙', count: 1 }]);
    expect(store.read.stats({ tag: '项目' }).total?.memos).toBe(1);
  });

  it('来源、产生方式、图片语音链接与无标签多条件取交集', () => {
    const store = openStore();
    const files = [{ type: 'live_photo' }, { type: 'recorded', seconds: '5', name: null }];
    store.saveConfirmed(parseMemo({
      ...memo('aaa1'), files, content: '<a href="https://example.com">文章</a>', source: 'ios', memo_from: 'paste',
    }, '42'));
    store.saveConfirmed(memo('aaa2', { tags: ['aa'], files: [{ type: 'image' }] }));
    const both = store.read.search({ has: ['image', 'audio', 'untagged', 'url'], source: 'ios', memo_from: 'paste' });
    expect(both.items).toMatchObject([{ id: 'aaa1' }]);
    expect(store.read.search({ has: ['image'] }).items).toHaveLength(2);
    expect(store.read.search({ has: ['audio'], source: 'web' }).items).toHaveLength(0);
    expect(store.read.memo('aaa1')?.files[1].seconds).toBe(5);
  });

  it('按创建日统计，含首尾两天，字数按非空白码点计算', () => {
    const store = openStore();
    store.saveConfirmed(memo('aaa1', { created_at: '2025-12-31 00:00:00', content: '<p>你 好</p>' }));
    store.saveConfirmed(memo('aaa2', { created_at: '2026-01-01 23:59:59', content: '🙂\n好' }));
    store.saveConfirmed(memo('aaa3', { created_at: '2026-01-02 00:00:00', content: '排除' }));
    const range = { from: '2025-12-31', to: '2026-01-01' };
    expect(store.read.search(range).items).toHaveLength(2);
    expect(store.read.stats({ ...range, group: 'month' })).toMatchObject({
      total: { memos: 2, characters: 4, days: 2 },
      groups: [{ period: '2025-12', memos: 1 }, { period: '2026-01', memos: 1 }],
    });
    expect(store.read.stats({ tag: '空' }).total).toEqual({ memos: 0, characters: 0, days: 0 });
    expect(() => store.read.stats({ from: '2026-02-29' })).toThrow(FlomoArgumentError);
    expect(() => store.read.stats({ from: range.to, to: range.from })).toThrow(FlomoArgumentError);
  });

  it('标签与统计分页保留整体计数', () => {
    const store = openStore();
    for (let i = 0; i < 101; i++) {
      const date = new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10);
      store.saveConfirmed(memo(`note${i}`, { created_at: date + ' 00:00:00', tags: [date] }));
    }
    expect(store.read.tags().next_page).toBe(2);
    expect(store.read.tags('', 2).items).toHaveLength(1);
    expect(store.read.stats({ group: 'day' }).next_page).toBe(2);
    expect(store.read.stats({ group: 'day', page: 2 })).toMatchObject({
      groups: [{ period: '2025-04-11' }], total: { memos: 101, days: 101 }, next_page: null,
    });
  });

  it('东八区往年同日只返回过去，随机抽样不重复，官方每日回顾注明缺失 ID', () => {
    const store = openStore();
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-01-01T16:01:00Z'));
    for (const year of [2022, 2023, 2024, 2025, 2026]) {
      store.saveConfirmed(memo(String(year), { created_at: `${year}-01-02 10:00:00` }));
    }
    expect(store.read.review('on_this_day').map(r => r.id)).toEqual(['2025', '2024', '2023', '2022']);
    expect(new Set(store.read.review('random').map(r => r.id)).size).toBe(3);
    expect(store.read.daily(['2024', 'lost'])).toMatchObject({ items: [{ id: '2024' }], missing: ['lost'] });
  });
});

describe('引用和版本', () => {
  it('生成的站内链接保留带等号的 ID', () => {
    const link = memoUrl('noteA=');
    expect([...extractLinks(link, link).ids]).toEqual(['noteA=']);
  });

  it('识别 URL 和 href，保留段落边界、排除站外链接、去重，补齐晚到的目标与反链', () => {
    const store = openStore();
    const link = memoUrl('target');
    const source = memo('source', {
      content: `<p>${link}</p><p>ABC123</p><a href="${link}">test</a>
      <a href="https://v.flomoapp.com/mine?memo_id=second">标题</a>
      <p>https://example.com/mine/?memo_id=others</p>`,
    });
    store.saveConfirmed(source);
    expect(store.read.links('source').outgoing).toEqual([]);
    for (const id of ['target', 'second', 'others', 'targetABC123']) store.saveConfirmed(memo(id));
    expect(store.read.links('source').outgoing).toEqual(['target', 'second']);
    expect(store.read.links('target').incoming).toEqual(['source']);
    expect(store.read.search({ has: ['reference'] }).items).toMatchObject([{ id: 'source' }]);
    store.saveConfirmed({ ...source, content: '<p>删除引用</p>' });
    expect(store.read.links('target').incoming).toEqual([]);
    expect(store.read.search({ has: ['reference'] }).items).toHaveLength(0);
    store.saveConfirmed({ ...source, deleted_at: '2026-01-02 10:00:00' });
    expect(store.read.links('second').incoming).toEqual([]);
  });

  it('同秒编辑改变版本，附件下载地址刷新不会误报冲突', () => {
    const a = memo('note1', { files: [{ id: 3, url: 'https://example.com/first' }] });
    expect(memoVersion({ ...a, content: '其他内容' })).not.toBe(memoVersion(a));
    expect(memoVersion({ ...a, files: [{ id: 3, url: 'https://example.com/next' }] })).toBe(memoVersion(a));
    expect(memoVersion({ ...a, files: [{ id: 4 }] })).not.toBe(memoVersion(a));
    expect(htmlToText('<p>&amp; &lt; &gt;</p><p>a</p>')).toBe('& < >\na');
    expect(toEpochSeconds('2026-01-02 00:00:00')).toBe(Date.parse('2026-01-01T16:00:00Z') / 1000);
  });
});
