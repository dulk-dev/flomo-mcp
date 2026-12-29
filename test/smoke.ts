import 'dotenv/config';
import { loadConfig } from '../src/config.js';
import { FlomoClient } from '../src/flomo/client.js';

if (!process.env.FLOMO_ACCESS_TOKEN?.trim()) {
  process.stderr.write('跳过只读冒烟，未设置 FLOMO_ACCESS_TOKEN。\n');
} else {
  const client = new FlomoClient(loadConfig().credentials);
  await client.verifyIdentity();
  process.stderr.write('只读冒烟通过，已核验 /user/me。\n');
}
