import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FlomoApiError, FlomoAuthError, FlomoNetworkError, FlomoNotFoundError,
  FlomoTimeoutError, FlomoWriteUnknownError,
} from '../src/errors.js';
import { FlomoClient, login } from '../src/flomo/client.js';
import { loadConfig } from '../src/config.js';
import { v1, v2 } from '../src/flomo/types.js';

const credentials = { accessToken: 'secret', account: 'unused', password: 'password' };
const success = (data: unknown) => Response.json({ code: 0, data });
const identity = () => success({ id: 12, name: 'mock' });
const prompts = {
  captcha: async () => 'abcd',
  confirmSend: async () => true,
  securityCode: async () => '012345',
};

function fixture(accessToken: string | null = credentials.accessToken) {
  const fetcher = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', fetcher);
  return { client: new FlomoClient({ ...credentials, accessToken }), fetcher };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('账号隔离', () => {
  it.each(['secret', 'Bearer secret', '  bearer   secret  '])('Token 配置 %s 只发送一次 Bearer 前缀', async value => {
    const { fetcher } = fixture();
    fetcher.mockResolvedValueOnce(identity());
    const config = loadConfig({ FLOMO_ACCESS_TOKEN: value, FLOMO_ACCOUNT: 'unused', FLOMO_PASSWORD: 'unused' });
    await new FlomoClient(config.credentials).verifyIdentity();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(String(fetcher.mock.calls[0][0]).split('?')[0]).toBe(v1('/user/me'));
    expect(fetcher.mock.calls[0][1]?.headers).toMatchObject({ Authorization: 'Bearer secret' });
  });

  it('未核验身份时拒绝读写，显式 Token 只用于 flomo，且不跟随重定向', async () => {
    const { client, fetcher } = fixture();
    expect(() => client.assertAuthorized()).toThrow(FlomoAuthError);
    await expect(client.apiCall('POST', v2('/memo'))).rejects.toThrow(FlomoAuthError);
    expect(fetcher).not.toHaveBeenCalled();

    fetcher.mockResolvedValueOnce(identity());
    expect(await client.verifyIdentity()).toEqual({ id: '12', name: 'mock', insightRemaining: null });
    const [url, options] = fetcher.mock.calls[0];
    expect(String(url).split('?')[0]).toBe(v1('/user/me'));
    expect(new URL(String(url)).searchParams.get('supports_video')).toBe('1');
    expect(options).toMatchObject({ method: 'GET', redirect: 'manual', headers: { Authorization: 'Bearer secret' } });
    expect(options?.signal).toBeInstanceOf(AbortSignal);
    await expect(client.apiCall('GET', 'https://example.org/memo')).rejects.toThrow(FlomoApiError);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('并发身份验证只登录一次，重新核验时沿用内存登录态', async () => {
    const { client, fetcher } = fixture(null);
    fetcher.mockResolvedValueOnce(success({ access_token: 'issued' }))
      .mockResolvedValueOnce(identity())
      .mockResolvedValueOnce(identity());
    await Promise.all([client.verifyIdentity(), client.verifyIdentity()]);
    await client.verifyIdentity();
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(fetcher.mock.calls[0][0]).toBe(v2('/user/web/login_by_email'));
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toMatchObject({ email: 'unused', password: 'password' });
    expect(fetcher.mock.calls[1][1]?.headers).toMatchObject({ Authorization: 'Bearer issued' });
    expect(fetcher.mock.calls[2][1]?.headers).toMatchObject({ Authorization: 'Bearer issued' });
  });

  it('手机号与用户输入的图形验证码一起提交，读取 v2 的 auth 凭据', async () => {
    const { fetcher } = fixture(null);
    fetcher.mockResolvedValueOnce(success({ image: 'data:image/png;base64,YWJj', code_key: 'key' }))
      .mockResolvedValueOnce(success({ auth: { access_token: 'issued' } }));
    const prompt = vi.fn(async (_image: Buffer) => ' ab12 ');
    await expect(login({ ...credentials, accessToken: null, account: '13800000000' }, { ...prompts, captcha: prompt })).resolves.toBe('issued');
    expect(prompt).toHaveBeenCalledWith(Buffer.from('abc'));
    expect(String(fetcher.mock.calls[0][0]).split('?')[0]).toBe(v1('/app/captcha/'));
    expect(fetcher.mock.calls[1][0]).toBe(v2('/user/web/login_by_email'));
    expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body))).toMatchObject({
      email: '13800000000', password: 'password', captcha_code_key: 'key', captcha_code: 'ab12',
    });
  });

  it.each([[-40, '图形验证码'], ['-41', '额外的登录验证']] as const)('登录验证 %s 提供操作提示且不泄露原文', async (code, hint) => {
    const { client, fetcher } = fixture(null);
    fetcher.mockResolvedValueOnce(Response.json({ code, message: 'secret' }));
    const result = client.verifyIdentity();
    await expect(result).rejects.toThrow(hint);
    await expect(result).rejects.not.toThrow('secret');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('取消验证码时不发送账号密码', async () => {
    const { fetcher } = fixture(null);
    fetcher.mockResolvedValueOnce(success({ image: 'data:image/png;base64,YWJj', code_key: 'key' }));
    await expect(login(credentials, { ...prompts, captcha: async () => ' ' })).rejects.toThrow('取消');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('异地安全验证仅在用户同意后发送，用户同意 %s', async agree => {
    const { fetcher } = fixture(null);
    fetcher.mockResolvedValueOnce(success({ image: 'data:image/png;base64,YWJj', code_key: 'key' }))
      .mockResolvedValueOnce(Response.json({ code: -41, data: { challenge_id: 'id' } }))
      .mockResolvedValueOnce(success({ retry_after: 60 }))
      .mockResolvedValueOnce(success({ auth: { access_token: 'verified' } }));
    const result = login(credentials, { ...prompts, confirmSend: async () => agree });
    if (!agree) {
      await expect(result).rejects.toThrow('取消');
      expect(fetcher).toHaveBeenCalledTimes(2);
      return;
    }
    await expect(result).resolves.toBe('verified');
    expect(fetcher.mock.calls.slice(2).map(([url]) => url)).toEqual([v2('/auth/login_verify/send'), v2('/auth/login_verify/confirm')]);
    expect(JSON.parse(String(fetcher.mock.calls[3][1]?.body))).toMatchObject({ challenge_id: 'id', verify_code: '012345' });
  });

  it.each([0, -2, '01', '12/other', '1.2', null, [12], Number.MAX_SAFE_INTEGER + 1, '13'])(
    '身份不可信或账号变化时失效（%j）', async id => {
      const { client, fetcher } = fixture();
      fetcher.mockResolvedValueOnce(identity()).mockResolvedValueOnce(success({ id }));
      await client.verifyIdentity();
      await expect(client.verifyIdentity()).rejects.toThrow(FlomoAuthError);
      expect(() => client.assertAuthorized()).toThrow(FlomoAuthError);
    },
  );

  it.each([
    () => new Response('', { status: 401 }),
    () => new Response('', { status: 403 }),
    () => new Response('', { status: 302 }),
    () => Response.json({ code: 401 }),
    () => Response.json({ code: '403' }),
    () => Response.json({ code: 100, message: '登录态过期 secret' }),
  ])('鉴权失败后阻止旧库访问，不用其他凭据重登', async denied => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(identity()).mockResolvedValueOnce(denied());
    await client.verifyIdentity();
    await expect(client.apiCall('GET', v1('/memo/updated/'))).rejects.toThrow(FlomoAuthError);
    expect(() => client.assertAuthorized()).toThrow(FlomoAuthError);
    await expect(client.verifyIdentity()).rejects.toThrow(FlomoAuthError);
    await expect(client.apiCall('POST', v2('/memo'))).rejects.toThrow(FlomoAuthError);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('并行认证失效时丢弃在途读取结果', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(identity()).mockResolvedValueOnce(success(['test']));
    await client.verifyIdentity();
    const pending = client.apiCall('GET', v1('/memo/updated/'));
    client.invalidate();
    await expect(pending).rejects.toThrow(FlomoAuthError);
  });

  it('在途请求遇网络异常时以并发鉴权失效为准', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(identity()).mockRejectedValue(new TypeError('offline'));
    await client.verifyIdentity();
    const read = client.apiCall('GET', v1('/memo/updated/'));
    const verify = client.verifyIdentity();
    client.invalidate();
    await expect(read).rejects.toThrow(FlomoAuthError);
    await expect(verify).rejects.toThrow(FlomoAuthError);
  });

  it('身份验证途中主动失效，恢复的网络回包不能重新激活旧会话', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(identity());
    const pending = client.verifyIdentity();
    client.invalidate();
    await expect(pending).rejects.toThrow(FlomoAuthError);
    expect(() => client.assertAuthorized()).toThrow(FlomoAuthError);
  });
});

describe('AI 权益与传输', () => {
  const future = '2099-01-01 00:00:00';
  const past = '2020-01-01 00:00:00';
  it.each([
    [{ pro_type: 'free' }, false],
    [{ pro_type: 'pro', pro_expired_at: future }, true],
    [{ pro_type: 'pro', pro_expired_at: past }, false],
    [{ pro_type: 'pro', pro_expired_at: 'invalid' }, undefined],
    [{ pro_type: 'unknown', pro_expired_at: past }, undefined],
  ])('识别有效期、开关和独立试用额度 %j', async (tier, expected) => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(success({
      id: 12, ...tier, user_settings: [{ type: '1014', value: '1' }, { type: 1006, value: 0 }],
      insight_remaining: { remaining: '0', single_memo_trial_info: { remaining: 1 } },
    }));
    const user = await client.verifyIdentity();
    expect(user.hasPro).toBe(expected);
    expect(user).toMatchObject({ aiEnabled: true, relatedEnabled: false, insightRemaining: 0, singleTrial: 1 });
  });

  it.each([
    ['请升级至更高等级会员', 'ai_unavailable'], ['仅 PRO 用户可用', 'pro_required'], ['AI 功能已关闭', 'ai_disabled'],
  ])('明确的权益拒绝不会让整个账号失效 %s', async (message, code) => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(identity())
      .mockResolvedValueOnce(Response.json({ code: 403, message: message + ' secret' }, { status: 403 }))
      .mockResolvedValueOnce(success([]));
    await client.verifyIdentity();
    await expect(client.searchStream('私密')).rejects.toMatchObject({ code, message: expect.not.stringContaining('secret') });
    await expect(client.apiCall('GET', v1('/memo/updated/'))).resolves.toEqual([]);
  });

  it.each([-10, -11, '-10', '-11'])('登录失效优先于权限提示 %s', async code => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(identity()).mockResolvedValueOnce(Response.json({ code, message: '仅限 PRO 会员' }));
    await client.verifyIdentity();
    await expect(client.searchStream('私密')).rejects.toThrow(FlomoAuthError);
    expect(() => client.assertAuthorized()).toThrow(FlomoAuthError);
  });

  it('搜索网络失败按读取错误返回，语音提交使用表单，回执丢失不会重发', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(identity()).mockRejectedValue(new TypeError('断开'));
    await client.verifyIdentity();
    await expect(client.searchStream('私密')).rejects.toThrow(FlomoNetworkError);
    const params = { file_id: '7', file_url: 'https://example.org/audio?a=1&b=2' };
    await expect(client.apiCall('POST', v1('/voice/file/submit'), params)).rejects.toThrow(FlomoWriteUnknownError);
    expect(fetcher).toHaveBeenCalledTimes(3);
    const [url, options] = fetcher.mock.calls[2];
    expect(url).toBe(v1('/voice/file/submit'));
    expect(options?.headers).toMatchObject({ 'Content-Type': 'application/x-www-form-urlencoded' });
    expect(Object.fromEntries(new URLSearchParams(String(options?.body)))).toMatchObject({ ...params, sign: expect.any(String) });
  });

  it.each([
    [undefined, false, 'POST', ''], [8, false, 'PUT', '/8'], [9, true, 'PUT', '/9/scope'],
  ] as const)('模板 JSON 与请求路径一致，正文不进入查询串 %s %s', async (id, onlyScope, method, suffix) => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(identity()).mockResolvedValueOnce(success({ id: id ?? 7 }));
    await client.verifyIdentity();
    const scope = { tags: ['读书', '项目'], tag_range: 'include', date_range: 'all' };
    const payload = onlyScope ? scope : { title: '标题', prompt: '私密\n  ', scope };
    await client.saveInsightTemplate(payload, id, onlyScope);
    const [url, options] = fetcher.mock.calls[1];
    const { pathname, searchParams } = new URL(String(url));
    expect(pathname).toBe('/api/v2/memo/insight/templates' + suffix);
    expect(options).toMatchObject({ method, body: JSON.stringify(payload), headers: { 'Content-Type': 'application/json' } });
    const expected = createHash('sha256').update([method, pathname, JSON.stringify(payload)].join('\n')).digest('hex');
    expect(searchParams.get('request_hash')).toBe(expected);
    expect(searchParams.has('sign')).toBe(true);
    expect([...searchParams.keys()]).not.toContain('prompt');
    expect(decodeURIComponent(String(url))).not.toMatch(/私密|读书|secret/);
  });
});

describe('网络与写入', () => {
  it('验证时断网，仅此前已核验过身份的会话允许继续使用本地数据', async () => {
    const { client, fetcher } = fixture();
    const offline = new TypeError('secret');
    fetcher.mockRejectedValueOnce(offline).mockResolvedValueOnce(identity()).mockRejectedValueOnce(offline);
    await expect(client.verifyIdentity()).rejects.toThrow(FlomoNetworkError);
    expect(() => client.assertAuthorized()).toThrow(FlomoAuthError);
    await client.verifyIdentity();
    await expect(client.verifyIdentity()).rejects.toThrow(FlomoNetworkError);
    client.assertAuthorized();
  });

  it('读取超时和 503 可以降级，响应格式错误和记录不存在不允许降级', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(identity())
      .mockRejectedValueOnce(new Error('private'))
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(new Response('invalid'))
      .mockResolvedValueOnce(new Response('', { status: 404 }))
      .mockResolvedValueOnce(Response.json({ code: -1, message: '记录不存在' }));
    await client.verifyIdentity();
    const read = () => client.apiCall('GET', v1('/memo/item'));
    vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(AbortSignal.abort());
    await expect(read()).rejects.toThrow(FlomoTimeoutError);
    await expect(read()).rejects.toThrow(FlomoNetworkError);
    await expect(read()).rejects.toThrow(FlomoApiError);
    await expect(read()).rejects.toThrow(FlomoNotFoundError);
    await expect(read()).rejects.toThrow(FlomoNotFoundError);
  });

  it.each([
    () => Promise.reject(new TypeError('includes secret')),
    () => Promise.resolve(new Response('', { status: 502 })),
    () => Promise.resolve(new Response('<html>')),
    () => Promise.resolve(Response.json({})),
  ])('写入结果不确定时不重试', async failed => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(identity()).mockImplementationOnce(failed);
    await client.verifyIdentity();
    const result = client.apiCall('PUT', v2('/memo/current'), { content: 'private data' });
    await expect(result).rejects.toThrow(FlomoWriteUnknownError);
    await expect(result).rejects.not.toThrow(/secret|private data/);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('业务明确拒绝写入时不泄露响应中的私密信息', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(identity())
      .mockResolvedValueOnce(Response.json({ code: 123, message: 'echo secret' }));
    await client.verifyIdentity();
    const result = client.apiCall('POST', v2('/memo'), { content: 'private data' });
    await expect(result).rejects.toThrow(FlomoApiError);
    await expect(result).rejects.not.toThrow(/secret|private data/);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
