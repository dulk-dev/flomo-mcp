import { createHash } from 'node:crypto';
import {
  FlomoApiError, FlomoAuthError, FlomoNetworkError, FlomoNotFoundError, FlomoTimeoutError,
  FlomoWriteUnknownError, featureRejection, insightRejection,
} from '../errors.js';
import { v1, v2, type FlomoCredentials } from './types.js';

const SIGN_SALT = 'dbbc3dd73364b4084c3a69346e0ce2b2';

export type ApiParamValue = string | number | boolean | Array<string | number>;
export type ApiParams = Record<string, ApiParamValue | undefined>;

/**
 * flomo web / memo timestamps are China Standard Time. The process may run
 * in UTC, so `getTimezoneOffset()` would send `0:0` and desync the cursor
 * from `toEpochSeconds` (which already assumes +08:00).
 */
export const FLOMO_TZ = '8:0';

export function getTz(): string {
  return FLOMO_TZ;
}

/** flomo 通用签名：ksort → k=v& 串联（数组 k[]=v& 且元素排序）→ MD5(base+salt). */
export function signParams(params: Record<string, unknown>): string {
  const keys = Object.keys(params).sort();
  let base = '';
  for (const key of keys) {
    const val = params[key];
    if (val === undefined || (!val && val !== 0)) continue;
    if (Array.isArray(val)) {
      const sorted = [...val].sort((a, b) => String(a).localeCompare(String(b)));
      for (const item of sorted) base += `${key}[]=${item}&`;
    } else {
      base += `${key}=${val}&`;
    }
  }
  base = base.slice(0, -1);
  return createHash('md5').update(base + SIGN_SALT).digest('hex');
}

export function prepareParams(extra: ApiParams = {}): Record<string, unknown> {
  const params: Record<string, unknown> = {
    ...extra,
    timestamp: String(Math.floor(Date.now() / 1000)),
    api_key: 'flomo_web',
    app_version: '4.0',
    platform: 'web',
    webp: '1',
    supports_video: '1',
  };
  params.sign = signParams(params);
  return params;
}

function isAuthMessage(message: string): boolean {
  return /auth|token|permission|forbidden|login|sign in|session expired|登录|登陆|鉴权|权限|过期/i.test(message);
}

function toQuery(params: Record<string, unknown>): string {
  const rec: Record<string, string> = {};
  for (const [key, val] of Object.entries(params)) {
    if (val === undefined) continue;
    rec[key] = Array.isArray(val) ? val.join(',') : String(val);
  }
  return new URLSearchParams(rec).toString();
}

export type Identity = {
  id: string; name: string; insightRemaining: number | null;
  singleTrial?: number; hasPro?: boolean; aiEnabled?: boolean; relatedEnabled?: boolean;
};

function expiryTime(date: unknown) {
  return typeof date === 'string' ? Date.parse(date.replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)$/, '$1T$2+08:00')) : NaN;
}

function benefits(user: Record<string, unknown>) {
  // Leave unknown tiers to the server. An explicitly disabled AI setting takes precedence.
  const result: Omit<Identity, 'id' | 'name' | 'insightRemaining'> = {};
  if (user.pro_type === 'free') result.hasPro = false;
  if (user.pro_type === 'pro') {
    const expires = expiryTime(user.pro_expired_at);
    if (Number.isFinite(expires)) result.hasPro = expires > Date.now();
  }
  const settings = Array.isArray(user.user_settings) ? user.user_settings : [];
  const setting = settings.find(s => Number(s?.type) === 1014);
  if (setting?.value != null) result.aiEnabled = String(setting.value) === '1';
  const related = settings.find(s => Number(s?.type) === 1006);
  if (related?.value != null) result.relatedEnabled = String(related.value) === '1';
  const trial = insightRemaining(asObject(user.insight_remaining)?.single_memo_trial_info);
  if (trial != null) result.singleTrial = trial;
  return result;
}

function insightRemaining(raw: unknown): number | null {
  const value = asObject(raw)?.remaining;
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

const REQUEST_TIMEOUT_MS = 15_000;
const LOGIN_URL = v2('/user/web/login_by_email');
const CAPTCHA_URL = v1('/app/captcha/');
const SEND_URL = v2('/auth/login_verify/send');
const CONFIRM_URL = v2('/auth/login_verify/confirm');

class LoginChallenge extends FlomoAuthError {
  constructor(readonly id: string) {
    super('需要额外的登录验证，请在终端运行 flomo-mcp login 后配置 FLOMO_ACCESS_TOKEN。');
  }
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function unavailable(write: boolean, timedOut = false): FlomoNetworkError | FlomoWriteUnknownError {
  if (write) return new FlomoWriteUnknownError('未收到可靠的写入回执，请先核实远端结果，避免重复提交。');
  if (timedOut) return new FlomoTimeoutError('flomo 请求超时。');
  return new FlomoNetworkError('flomo 暂时不可用，请稍后重试。');
}

async function request(method: string, url: string, extra: ApiParams, token?: string, rawBody?: string): Promise<unknown> {
  if (!url.startsWith(v1('/')) && !url.startsWith(v2('/'))) {
    throw new FlomoApiError('无效的 flomo API 地址。');
  }

  const sendBody = method !== 'GET';
  const search = method === 'POST' && url === v1('/search');
  const voice = method === 'POST' && (url === v1('/voice/file/submit') || url === v1('/recorded/polish/'));
  const write = sendBody && !!token && !search;
  const params = prepareParams(extra);
  const signal = AbortSignal.timeout(search ? 45_000 : voice ? 55_000 : REQUEST_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(sendBody && rawBody == null ? url : `${url}?${toQuery(params)}`, {
      method,
      signal,
      redirect: 'manual',
      headers: {
        Accept: search ? 'text/event-stream' : 'application/json',
        ...(token && { Authorization: `Bearer ${token}` }),
        ...(sendBody && { 'Content-Type': voice ? 'application/x-www-form-urlencoded' : 'application/json' }),
      },
      ...(sendBody && { body: voice ? toQuery(params) : rawBody ?? JSON.stringify(params) }),
    });
  } catch {
    throw unavailable(write, signal.aborted);
  }

  const { status } = response;
  if (status === 401 || (status >= 300 && status < 400)) {
    throw new FlomoAuthError('flomo 身份验证失败，请检查凭据并重启。');
  }
  if (search && response.ok && response.headers.get('content-type')?.includes('text/event-stream')) {
    if (!response.body) throw unavailable(false);
    return response.body;
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw unavailable(write, signal.aborted);
  }
  const result = asObject(body);
  const code = result?.code;
  if (response.ok && code === 0 && !search) return result?.data;

  // Never forward upstream error text, which may echo a secret or private input.
  const message = typeof result?.message === 'string' ? result.message : '';
  if (!token && url === CAPTCHA_URL && status < 500) {
    throw new FlomoAuthError('获取图形验证码失败，请稍后重新运行 login。');
  }
  if (!token && (url === SEND_URL || url === CONFIRM_URL) && status < 500) {
    throw new FlomoAuthError(url === SEND_URL
      ? '安全验证码发送失败，请稍后重新登录。'
      : '安全验证失败，请检查验证码是否正确或已过期后重新登录。');
  }
  if (!token && url === LOGIN_URL) {
    if (String(code) === '-40' || (String(code) !== '-41' && /验证码/.test(message))) {
      throw new FlomoAuthError('需要有效的图形验证码，请在终端运行 flomo-mcp login 后配置 FLOMO_ACCESS_TOKEN。');
    }
    if (String(code) === '-41' || message.includes('不支持登录验证')) {
      const id = asObject(result?.data)?.challenge_id;
      if (String(code) === '-41' && typeof id === 'string' && id) throw new LoginChallenge(id);
      throw new FlomoAuthError('需要额外的登录验证，请在 https://v.flomoapp.com/login 完成验证后配置 FLOMO_ACCESS_TOKEN。');
    }
  }
  if (code === -11 || code === -10 || code === '-11' || code === '-10' || code === 401 || code === '401') {
    throw new FlomoAuthError('flomo 登录态失效，请检查凭据并重启。');
  }
  if (token && status < 500 && url !== v1('/user/me')) {
    const rejection = featureRejection(message);
    if (rejection) throw rejection;
  }
  if (status === 403 || code === 403 || code === '403' || isAuthMessage(message)) {
    throw new FlomoAuthError('flomo 登录态失效或权限不足，请检查凭据并重启。');
  }
  if (status === 408 || status >= 500 || (!write && status === 429)) throw unavailable(write);
  if (!token) throw new FlomoAuthError('flomo 登录被拒，请检查账号和密码或使用 FLOMO_ACCESS_TOKEN。');
  if (status === 404 || code === 404 || /not found|不存在|未找到/i.test(message)) {
    throw new FlomoNotFoundError('flomo 未找到该记录。');
  }
  if (write && url === v2('/memo/insight/tasks') && (code === '-32' || typeof code === 'number')) {
    const rejection = insightRejection(message, code);
    if (rejection) throw rejection;
  }
  if (response.ok && typeof code !== 'number') {
    if (write) throw unavailable(true);
    throw new FlomoApiError('flomo 响应缺少有效的状态码。');
  }
  const reason = typeof code === 'number' ? `，错误码 ${code}` : '';
  throw new FlomoApiError(`flomo 拒绝请求（HTTP ${status}${reason}）。`);
}

type LoginPrompts = {
  captcha(image: Buffer): Promise<string>;
  confirmSend(): Promise<boolean>;
  securityCode(): Promise<string>;
};

export async function login({ account, password }: FlomoCredentials, prompts?: LoginPrompts): Promise<string> {
  if (!account || !password) throw new FlomoAuthError('请设置 FLOMO_ACCOUNT（手机号或邮箱）和 FLOMO_PASSWORD。');
  const params: ApiParams = { email: account, password };
  if (prompts) {
    const captcha = asObject(await request('GET', CAPTCHA_URL, {}));
    const image = typeof captcha?.image === 'string' && /^data:image\/png;base64,([A-Za-z0-9+/]+=*)$/.exec(captcha.image);
    if (!image || typeof captcha?.code_key !== 'string' || !captcha.code_key) {
      throw new FlomoAuthError('未获取到有效的图形验证码，请重新运行 login。');
    }
    params.captcha_code_key = captcha.code_key;
    params.captcha_code = (await prompts.captcha(Buffer.from(image[1], 'base64'))).trim();
    if (!params.captcha_code) throw new FlomoAuthError('未填写验证码，已取消登录。');
  }
  let result;
  try {
    result = asObject(await request('POST', LOGIN_URL, params));
  } catch (error) {
    if (!(error instanceof LoginChallenge) || !prompts) throw error;
    if (!await prompts.confirmSend()) throw new FlomoAuthError('已取消登录。');
    const challenge_id = error.id;
    await request('POST', SEND_URL, { challenge_id });
    const verify_code = (await prompts.securityCode()).trim();
    if (!verify_code) throw new FlomoAuthError('未填写安全验证码，已取消登录。');
    result = asObject(await request('POST', CONFIRM_URL, { challenge_id, verify_code }));
  }
  const token = asObject(result?.auth)?.access_token ?? result?.access_token;
  if (typeof token !== 'string' || !token.trim()) throw new FlomoAuthError('登录未返回有效凭据。');
  return token;
}

export class FlomoClient {
  private session?: { id: string; token: string };
  private revoked = false;
  private verifying?: Promise<Identity>;

  constructor(private readonly credentials: FlomoCredentials) {}

  invalidate(): void {
    this.revoked = true;
    this.session = undefined;
  }

  private checkRevocation(): void {
    if (this.revoked) throw new FlomoAuthError('flomo 登录态失效，请检查凭据并重启。');
  }

  private authorizedToken(): string {
    this.checkRevocation();
    if (!this.session) throw new FlomoAuthError('flomo 身份尚未验证。');
    return this.session.token;
  }

  assertAuthorized(): void {
    this.authorizedToken();
  }

  verifyIdentity(): Promise<Identity> {
    return this.verifying ??= this.verify().finally(() => { this.verifying = undefined; });
  }

  private async verify(): Promise<Identity> {
    this.checkRevocation();
    try {
      const token = this.session?.token || this.credentials.accessToken || await login(this.credentials);
      this.checkRevocation();
      const user = asObject(await request('GET', v1('/user/me'), {}, token));
      this.checkRevocation();
      const raw = user?.id;
      const id = typeof raw === 'string' || Number.isSafeInteger(raw) ? String(raw) : '';
      if (!user || !/^[1-9]\d*$/.test(id) || (this.session && this.session.id !== id)) {
        throw new FlomoAuthError('flomo 账号无法确认或已变更，请检查凭据并重启。');
      }
      this.session = { id, token };
      return {
        id, name: typeof user?.name === 'string' ? user.name : '',
        insightRemaining: insightRemaining(user?.insight_remaining),
        ...benefits(user),
      };
    } catch (error) {
      if (error instanceof FlomoNetworkError) this.checkRevocation();
      else this.invalidate();
      throw error;
    }
  }

  async apiCall(method: string, url: string, extra: ApiParams = {}): Promise<unknown> {
    const token = this.authorizedToken();
    const verb = method.toUpperCase();
    try {
      const result = await request(verb, url, extra, token);
      if (verb === 'GET') this.checkRevocation();
      return result;
    } catch (error) {
      if (error instanceof FlomoAuthError) this.invalidate();
      if (error instanceof FlomoNetworkError) this.checkRevocation();
      throw error;
    }
  }

  async searchStream(question: string): Promise<ReadableStream<Uint8Array>> {
    const stream = await this.apiCall('POST', v1('/search'), { query: question });
    if (!(stream instanceof ReadableStream)) throw new FlomoApiError('未收到语义搜索事件流。');
    return stream;
  }

  async saveInsightTemplate(payload: Record<string, unknown>, templateId?: number, scopeOnly = false): Promise<unknown> {
    if ((templateId == null && scopeOnly) || (templateId != null && (!Number.isSafeInteger(templateId) || templateId < 1))) {
      throw new FlomoApiError('无效的洞察模板 ID。');
    }
    const method = templateId == null ? 'POST' : 'PUT';
    const path = templateId == null ? '' : '/' + templateId + (scopeOnly ? '/scope' : '');
    const url = v2('/memo/insight/templates' + path);
    // Template settings use a nested JSON body. The query authenticates its exact serialized bytes.
    const body = JSON.stringify(payload);
    const request_hash = createHash('sha256').update([method, new URL(url).pathname, body].join('\n')).digest('hex');
    try {
      return await request(method, url, { request_hash }, this.authorizedToken(), body);
    } catch (error) {
      if (error instanceof FlomoAuthError) this.invalidate();
      throw error;
    }
  }
}
