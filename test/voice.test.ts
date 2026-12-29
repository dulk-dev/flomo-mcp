import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { FlomoWriteUnknownError } from '../src/errors.js';
import type { FlomoClient } from '../src/flomo/client.js';
import { v1 } from '../src/flomo/types.js';
import type { ToolContext } from '../src/tools/result.js';
import { registerVoice } from '../src/tools/voice.js';
import { memo } from './helpers.js';

const file = {
  id: 12, type: 'recorded', user_id: 42, content: '  原始转写 <&>  ',
  url: 'https://audio.example.test/12?sign=private&expires=123',
};
const note = memo('noteA', { files: [{ id: 1, type: 'image' }, file] });
const transcribe = { action: 'transcribe', memo_id: note.slug };
const polish = { ...transcribe, action: 'polish' };
const status = { action: 'status', task_id: 'task_1' };

async function setup() {
  const client = {
    verifyIdentity: vi.fn().mockResolvedValue({ id: '42', hasPro: false }),
    invalidate: vi.fn(), apiCall: vi.fn<FlomoClient['apiCall']>(),
  };
  const store = {
    ownerId: '42', tryWriteLock: vi.fn().mockReturnValue('lease'),
    renewWriteLock: vi.fn().mockReturnValue(true), releaseWriteLock: vi.fn(),
  };
  const server = new McpServer({ name: 'voice-test', version: '1' });
  registerVoice(server, { client, store } as unknown as ToolContext);
  const sdk = new Client({ name: 'voice-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), sdk.connect(b)]);
  onTestFinished(async () => { await sdk.close(); await server.close(); });
  const call = (args: Record<string, unknown>) => sdk.callTool({ name: 'flomo_voice', arguments: args });
  const invoke = async (args: Record<string, unknown>) => {
    const result = await call(args);
    const [block] = result.content as { text: string }[];
    return { error: !!result.isError, body: JSON.parse(block.text) };
  };
  return { client, store, sdk, api: client.apiCall, call, invoke };
}

describe('flomo_voice', () => {
  it('拒绝外部路径、任意文本、非法 ID 和混用参数，不发请求', async () => {
    const { call, client, sdk } = await setup();
    const { tools } = await sdk.listTools();
    expect(tools[0]).toMatchObject({
      name: 'flomo_voice', annotations: { readOnlyHint: false, idempotentHint: false },
      inputSchema: { additionalProperties: false, properties: { action: { enum: ['transcribe', 'status', 'polish'] } } },
    });
    for (const input of [
      {}, { ...transcribe, file_url: file.url }, { ...transcribe, path: './audio.mp3' },
      { ...polish, content: '用户输入' }, { ...polish, prompt: '额外提示' },
      { ...transcribe, memo_id: 'local_note' }, { ...transcribe, memo_id: '../test' },
      { ...transcribe, task_id: 'task_1' }, { ...polish, file_id: 0 }, { ...polish, file_id: file.url },
      { action: 'polish' }, { action: 'status' }, { ...status, memo_id: 'noteA' },
      { ...status, file_id: 12 }, { ...status, task_id: '../other' },
    ]) expect((await call(input)).isError, JSON.stringify(input)).toBe(true);
    expect(client.verifyIdentity).not.toHaveBeenCalled();
    expect(client.apiCall).not.toHaveBeenCalled();
  });

  it('免费用户也能提交唯一的在线录音，只返回任务回执，不下载或轮询', async () => {
    const { invoke, api, client, store } = await setup();
    client.verifyIdentity.mockResolvedValueOnce({ id: '42', hasPro: false, aiEnabled: false });
    api.mockResolvedValueOnce(note).mockResolvedValueOnce({ taskId: 123, file_id: '12', private: file.url });
    const result = await invoke(transcribe);
    expect(result).toMatchObject({ error: false, body: { status: 'submitted', task_id: '123', file_id: 12, memo_id: 'noteA' } });
    expect(JSON.stringify(result)).not.toContain('private');
    expect(client.verifyIdentity).toHaveBeenCalledOnce();
    expect(api.mock.calls).toEqual([
      ['GET', v1('/memo/noteA')], ['POST', v1('/voice/file/submit'), { file_url: file.url, file_id: '12' }],
    ]);
    expect(store.tryWriteLock).toHaveBeenCalledWith('noteA');
    expect(store.releaseWriteLock).toHaveBeenCalledWith('noteA', 'lease');
  });

  it('释放锁失败时仍返回已确认的任务 ID', async () => {
    const { store, invoke, api } = await setup();
    store.releaseWriteLock.mockImplementationOnce(() => { throw new Error('disk full'); });
    api.mockResolvedValueOnce(note).mockResolvedValueOnce({ task_id: 'task_1' });
    expect(await invoke(transcribe)).toMatchObject({ error: false, body: { status: 'submitted', task_id: 'task_1' } });
    expect(api).toHaveBeenCalledTimes(2);
  });

  it('多录音必须唯一匹配 file_id，整理仅发送指定录音原文，不改动笔记和附件', async () => {
    const { api, invoke } = await setup();
    const multi = { ...note, files: [{ ...file, id: '13', content: '其他转写' }, file] };
    api.mockResolvedValue(multi);
    for (const input of [polish, { ...transcribe, file_id: 99 }]) expect((await invoke(input)).error).toBe(true);
    api.mockResolvedValueOnce(multi).mockResolvedValueOnce({ output: '  整理结果  ', content: '其他文本' });
    expect(await invoke({ ...polish, file_id: '12' })).toEqual({
      error: false, body: { status: 'completed', memo_id: 'noteA', file_id: 12, text: '整理结果' },
    });
    expect(api.mock.calls).toEqual([
      ['GET', v1('/memo/noteA')], ['GET', v1('/memo/noteA')], ['GET', v1('/memo/noteA')],
      ['POST', v1('/recorded/polish/'), { content: '原始转写 <&>', prompt: '' }],
    ]);
  });

  it('查询只请求一次状态，成功才返回文字，失败不回显服务端信息', async () => {
    const { client, store, api, invoke } = await setup();
    api.mockResolvedValueOnce({ status: 'PROCESSING', text: 'private' })
      .mockResolvedValueOnce({ status: 'failed', error_message: file.url })
      .mockResolvedValueOnce({ status: 'COMPLETED', task_id: 'task_1', text: '转写结果' });
    expect((await invoke(status)).body).toEqual({ task_id: 'task_1', status: 'processing' });
    const failed = await invoke(status);
    expect(failed.body.status).toBe('failed');
    expect(JSON.stringify(failed)).not.toContain('private');
    expect((await invoke(status)).body).toEqual({ task_id: 'task_1', status: 'completed', text: '转写结果' });
    expect(api.mock.calls).toEqual(Array(3).fill(['GET', v1('/voice/file/status/task_1')]));
    expect(store.tryWriteLock).not.toHaveBeenCalled();
    expect(client.verifyIdentity).toHaveBeenCalledTimes(3);
  });

  it('拒绝任务错配、无法识别的状态和空转写', async () => {
    const { api, invoke } = await setup();
    for (const task of [{ taskId: 'other' }, { text: ' ' }, { status: 'private' }]) {
      api.mockResolvedValueOnce({ status: 'completed', text: 'private', ...task });
      const result = await invoke(status);
      expect(result.error).toBe(true);
      expect(JSON.stringify(result)).not.toContain('private');
    }
  });

  it('账号变更或用户关闭 AI 整理时不提交', async () => {
    const { client, api, invoke } = await setup();
    client.verifyIdentity.mockResolvedValueOnce({ id: '42', aiEnabled: false }).mockResolvedValueOnce({ id: '43' });
    expect((await invoke(polish)).body.code).toBe('ai_disabled');
    expect((await invoke(transcribe)).body.code).toBe('auth_required');
    expect(client.invalidate).toHaveBeenCalledOnce();
    expect(api).not.toHaveBeenCalled();
  });

  it.each([
    [transcribe, { ...note, creator_id: 43 }],
    [polish, { ...note, files: [{ ...file, owner_id: 43 }] }],
    [status, { status: 'completed', user_id: 43, text: 'private' }],
  ])('拒绝跨账号数据 %j', async (args, data) => {
    const { api, invoke, client } = await setup();
    api.mockResolvedValueOnce(data);
    const result = await invoke(args);
    expect(result.body.code).toBe('auth_required');
    expect(JSON.stringify(result)).not.toContain('private');
    expect(client.invalidate).toHaveBeenCalledOnce();
    expect(api).toHaveBeenCalledOnce();
  });

  it('仅接受有效在线笔记和录音，整理不回退到笔记正文', async () => {
    const { api, invoke } = await setup();
    for (const change of [
      { slug: 'wrong' }, { deleted_at: '2026-02-01 12:00:00' }, { pin: undefined }, { files: [] },
      ...[{ type: 'audio' }, { id: undefined }, { deleted_at: '2026-01-01' }, { url: 'http://audio.example.test' },
        { url: 'file:///a' }, { url: 'https://' }, { url: 'https:other' }, { url: 'https://user@audio.example.test/' }]
        .map(fields => ({ files: [{ ...file, ...fields }] })),
    ]) {
      api.mockResolvedValueOnce({ ...note, ...change });
      expect((await invoke(transcribe)).error).toBe(true);
    }
    for (const content of [' ', undefined, { text: 'private' }]) {
      api.mockResolvedValueOnce({ ...note, files: [{ ...file, content }] });
      expect((await invoke(polish)).error).toBe(true);
    }
    expect(api.mock.calls.every(([method]) => method === 'GET')).toBe(true);
  });

  it('占锁失败或租约过期时不提交，不释放别人的锁', async () => {
    const { api, store, invoke } = await setup();
    store.tryWriteLock.mockReturnValueOnce(null);
    expect((await invoke(polish)).error).toBe(true);
    expect(store.releaseWriteLock).not.toHaveBeenCalled();
    api.mockResolvedValueOnce(note);
    store.renewWriteLock.mockReturnValueOnce(false);
    expect((await invoke(transcribe)).error).toBe(true);
    expect(api.mock.calls).toEqual([['GET', v1('/memo/noteA')]]);
    expect(store.releaseWriteLock).toHaveBeenCalledWith('noteA', 'lease');
  });

  it.each([
    [transcribe, new FlomoWriteUnknownError('private')], [transcribe, { task_id: '../bad' }],
    [transcribe, { task_id: 'task_1', file_id: 99 }], [polish, null],
    [polish, { output: '   ' }], [polish, { user_id: 43, text: 'private' }],
  ])('回执不明时禁止重试 %j', async (args, receipt) => {
    const { api, invoke, store } = await setup();
    api.mockResolvedValueOnce(note);
    if (receipt instanceof Error) api.mockRejectedValueOnce(receipt);
    else api.mockResolvedValueOnce(receipt);
    const result = await invoke(args);
    expect(result).toMatchObject({ error: true, body: { status: 'unknown', retryable: false } });
    expect(JSON.stringify(result)).not.toContain('private');
    expect(api.mock.calls.map(([method]) => method)).toEqual(['GET', 'POST']);
    expect(store.releaseWriteLock).toHaveBeenCalledWith('noteA', 'lease');
  });
});
