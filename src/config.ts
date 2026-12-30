import { homedir } from 'node:os';
import path from 'node:path';
import { FlomoAuthError } from './errors.js';
import type { FlomoCredentials } from './flomo/types.js';

export type AppConfig = {
  dataDir: string;
  credentials: FlomoCredentials;
};

type Env = Record<string, string | undefined>;

function dataDir(env: Env): string {
  const override = env.FLOMO_DATA_DIR?.trim();
  if (override) return path.resolve(override);

  const home = homedir();
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'flomo-mcp');
  const windows = process.platform === 'win32';
  const custom = windows ? env.LOCALAPPDATA : env.XDG_DATA_HOME;
  const fallback = windows ? path.join(home, 'AppData', 'Local') : path.join(home, '.local', 'share');
  return path.join(custom && path.isAbsolute(custom) ? custom : fallback, 'flomo-mcp');
}

export function loadConfig(env: Env = process.env): AppConfig {
  const rawToken = env.FLOMO_ACCESS_TOKEN?.trim();
  if (rawToken) {
    const accessToken = rawToken.replace(/^Bearer(?:[ \t]+|$)/i, '');
    if (!accessToken || /\s/.test(accessToken)) {
      throw new FlomoAuthError('FLOMO_ACCESS_TOKEN 格式无效，请填写完整的 Token，可带 Bearer 前缀。');
    }
    return { dataDir: dataDir(env), credentials: { accessToken, account: null, password: null } };
  }

  const account = env.FLOMO_ACCOUNT?.trim();
  const password = env.FLOMO_PASSWORD;
  if (!account || !password || account === 'your_phone_or_email_here' || password === 'your_password_here'
    || (account === 'you@example.com' && password === 'your-password')) {
    throw new FlomoAuthError('需要 FLOMO_ACCESS_TOKEN，或 FLOMO_ACCOUNT + FLOMO_PASSWORD。');
  }
  return { dataDir: dataDir(env), credentials: { accessToken: null, account, password } };
}
