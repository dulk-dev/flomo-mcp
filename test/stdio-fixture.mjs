// Preloaded only in the stdio subprocess. No request can leave the process.
const base = {
  creator_id: 42, tags: ['项目/记录'], source: 'web', memo_from: 'human', pin: 0, files: [],
  created_at: '2026-01-02 08:00:00', updated_at: '2026-01-02 09:00:00', deleted_at: null,
};
const notes = new Map([
  ['target', { ...base, slug: 'target', content: '<p>原始笔记</p>',
    files: [{ id: 1, type: 'recorded', content: '录音原文', url: 'https://example.org/audio' }] }],
  ['source', { ...base, slug: 'source', content: '<p>https://v.flomoapp.com/mine/?memo_id=target</p>' }],
]);
const ok = data => Response.json({ code: 0, data });
let delayedTarget;
let submitted = false;
let searched = false;
let taskReads = 0;
globalThis.fetch = async (input, init) => {
  const { pathname, searchParams } = new URL(input);
  if (init.headers.Authorization !== 'Bearer stdio-test-token') return new Response(null, { status: 401 });
  if (pathname === '/api/v1/user/me') return ok({
    id: 42, pro_type: 'pro', pro_expired_at: '2099-01-01 00:00:00', insight_remaining: { remaining: submitted ? 0 : 1 },
  });
  if (pathname === '/api/v1/search' && init.method === 'POST') {
    if (searched || init.headers.Accept !== 'text/event-stream' || JSON.parse(init.body).query !== '读书') {
      throw new Error('unexpected AI search');
    }
    searched = true;
    const content = [{ id: 'target', relevance: 0.9 }, { id: 'source', relevance: 0.7 }];
    return new Response('data: ' + JSON.stringify({ type: 'reference', content, stop: true }) + '\n\n', {
      headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
    });
  }
  if (pathname === '/api/v1/recorded/polish/' && init.method === 'POST') {
    const body = new URLSearchParams(init.body);
    if (body.get('content') === '录音原文' && body.get('prompt') === '') return ok({ output: '整理后的文字' });
  }
  if (pathname === '/api/v1/memo/updated/') {
    const last = searchParams.get('latest_slug');
    return ok(last ? [] : [...notes.values()]);
  }
  if (pathname === '/api/v1/memo/notify_of_today/') return ok(['source', 'missing']);
  if (pathname === '/api/v1/memo/target/recommended') return ok([{ similarity: 0.75, memo: notes.get('source') }]);
  if (pathname === '/api/v1/memo/target/revisions') {
    return ok([{ old_value: '<p>之前</p>', new_value: '<p>现在</p>', created_at: base.updated_at }]);
  }
  if (pathname === '/api/v2/memo/insight/history') return ok([{ chat_id: 'test', title: '洞察', content: '测试' }]);
  if (pathname === '/api/v2/memo/insight/tasks' && init.method === 'POST') {
    if (submitted) throw new Error('duplicate submission');
    const params = JSON.parse(init.body);
    if (searched && (params.source !== 'search' || params.search_keyword !== '读书'
      || params.memo_slugs.join(',') !== 'target,source')) throw new Error('wrong search results');
    submitted = true;
    return ok({ task_id: 'task-6', status: 'running' });
  }
  if (submitted && pathname === '/api/v2/memo/insight/tasks/task-6' && init.method === 'GET'
    && searchParams.get('mark_viewed') === 'false') {
    return ok(++taskReads === 1 ? { task_id: 'task-6', status: 'running', content: '未完成' } : {
      task_id: 'task-6', status: 'completed', template_id: 6, insight: { chat_id: 'chat-6', content: '  # 回顾\r\n\n' },
    });
  }
  if (pathname === '/api/v2/memo' && init.method === 'POST') {
    const { content } = JSON.parse(init.body);
    notes.set('created', { ...base, slug: 'created', content, tags: ['测试'] });
    return ok({ slug: 'created' });
  }
  if (pathname === '/api/v2/memo/created' && init.method === 'PUT') {
    notes.get('created').content = JSON.parse(init.body).content;
    return ok({ slug: 'created' });
  }
  if (pathname === '/api/v2/memo/target' && init.method === 'PUT') {
    // Apply the edit, lose the receipt and serve the previous version on the first read.
    delayedTarget = { ...notes.get('target') };
    notes.get('target').content = JSON.parse(init.body).content;
    throw new Error('connection closed');
  }
  if (pathname.startsWith('/api/v1/memo/')) {
    const id = pathname.split('/').at(-1);
    if (id === 'target' && delayedTarget) {
      const previous = delayedTarget;
      delayedTarget = undefined;
      return ok(previous);
    }
    const note = notes.get(id);
    if (id === 'reject') return new Response(null, { status: 401 });
    if (id === 'wrong') return ok({ ...notes.get('target'), slug: 'wrong', creator_id: 43 });
    if (id === 'source') throw new Error('offline');
    if (note) return ok({
      ...note,
      linked_memos: [...notes.values()].filter(n => note.content.includes('memo_id=' + n.slug)),
      backlinked_memos: [...notes.values()].filter(n => n.content.includes('memo_id=' + id)),
    });
  }
  return new Response(null, { status: 404 });
};
