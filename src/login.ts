import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { FlomoAuthError } from './errors.js';
import { FlomoClient, login } from './flomo/client.js';

async function question(text: string) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const controller = new AbortController();
  rl.once('SIGINT', () => controller.abort());
  rl.once('close', () => controller.abort());
  try {
    return await rl.question(text, { signal: controller.signal });
  } catch (error) {
    if (controller.signal.aborted) throw new FlomoAuthError('已取消登录。');
    throw error;
  } finally {
    rl.close();
  }
}

async function promptCaptcha(image: Buffer): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'flomo-login-'));
  const file = join(dir, 'captcha.png');
  try {
    await writeFile(file, image, { mode: 0o600 });
    return await question(`打开图片查看验证码 ${pathToFileURL(file)}\n请输入验证码（留空取消） > `);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function runLogin() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new FlomoAuthError('login 会显示私密 Token，请在交互式终端中运行。');
  }
  const { credentials } = loadConfig({ FLOMO_ACCOUNT: process.env.FLOMO_ACCOUNT, FLOMO_PASSWORD: process.env.FLOMO_PASSWORD });
  const accessToken = await login(credentials, {
    captcha: promptCaptcha,
    confirmSend: async () => /^y(es)?$/i.test((await question('需要额外验证，向账号绑定的联系方式发送验证码？[y/N] ')).trim()),
    securityCode: () => question('请输入收到的安全验证码（留空取消） > '),
  });
  await new FlomoClient({ accessToken, account: null, password: null }).verifyIdentity();
  process.stdout.write(`身份已验证。请将以下凭据填入 MCP 配置，不要分享或提交到仓库。\nFLOMO_ACCESS_TOKEN=${accessToken}\n`);
}
