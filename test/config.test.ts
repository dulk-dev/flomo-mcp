import { homedir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { FlomoAuthError } from '../src/errors.js';

describe('loadConfig', () => {
  it.each(['Bearer ', 'Bearer Bearer token', 'token\nother'])('显式 Token 格式无效时拒绝回退到账密', value => {
    expect(() => loadConfig({ FLOMO_ACCESS_TOKEN: value, FLOMO_ACCOUNT: 'unused', FLOMO_PASSWORD: 'unused' }))
      .toThrow(FlomoAuthError);
  });

  it('仅凭 Token 即可启动，默认目录在用户数据目录下', () => {
    const root = path.join(homedir(), 'appdata');
    const config = loadConfig({ FLOMO_ACCESS_TOKEN: '  tok ', LOCALAPPDATA: root, XDG_DATA_HOME: root });
    const parent = process.platform === 'darwin' ? path.join(homedir(), 'Library', 'Application Support') : root;
    expect(config.dataDir).toBe(path.join(parent, 'flomo-mcp'));
    expect(config.credentials).toEqual({ accessToken: 'tok', account: null, password: null });
  });

  it('忽略相对的系统数据目录，避免默认落到当前工作目录', () => {
    const config = loadConfig({ FLOMO_ACCESS_TOKEN: 't', LOCALAPPDATA: 'relative', XDG_DATA_HOME: 'relative' });
    expect(path.isAbsolute(config.dataDir)).toBe(true);
    expect(path.relative(homedir(), config.dataDir)).not.toMatch(/^\.\./);
  });

  it('兼容旧 FLOMO_DATA_DIR 配置，固定凭据优先级，不暴露同步开关', () => {
    expect(loadConfig({
      FLOMO_DATA_DIR: '  ./cache  ',
      FLOMO_ACCESS_TOKEN: 'abc',
      FLOMO_ACCOUNT: 'unused',
      FLOMO_PASSWORD: 'unused',
      FLOMO_SYNC_INTERVAL_MS: 'invalid',
    })).toEqual({
      dataDir: path.resolve('./cache'),
      credentials: { accessToken: 'abc', account: null, password: null },
    });
  });

  it('仅账密登录时保留密码中的空格', () => {
    const { credentials } = loadConfig({ FLOMO_ACCOUNT: '  account ', FLOMO_PASSWORD: '  pass ' });
    expect(credentials).toEqual({ account: 'account', password: '  pass ', accessToken: null });
  });

  it.each([
    {},
    { FLOMO_ACCESS_TOKEN: ' ' },
    { FLOMO_ACCOUNT: 'account' },
    { FLOMO_PASSWORD: 'pass' },
    { FLOMO_ACCOUNT: 'you@example.com', FLOMO_PASSWORD: 'your-password' },
    { FLOMO_ACCOUNT: 'you@example.com', FLOMO_PASSWORD: 'your_password_here' },
  ])('缺少真实凭据时拒绝启动', (env) => {
    expect(() => loadConfig(env)).toThrow(FlomoAuthError);
  });
});
