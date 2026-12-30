#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from './config.js';
import { FlomoError } from './errors.js';
import { FlomoClient } from './flomo/client.js';
import { MemoStore } from './flomo/store.js';
import { createFlomoMcpServer } from './server.js';
import { MemoSync } from './sync.js';

async function main() {
  if (process.argv[2] === 'login') {
    const { runLogin } = await import('./login.js');
    return runLogin();
  }
  const config = loadConfig();
  const client = new FlomoClient(config.credentials);
  const { id } = await client.verifyIdentity();
  const store = new MemoStore(config.dataDir, id);
  const sync = new MemoSync(client, store);
  const mcp = createFlomoMcpServer({ client, store, sync });
  mcp.server.onclose = () => {
    sync.stop();
    store.close();
  };
  process.stdin.once('end', () => void mcp.close());
  await mcp.connect(new StdioServerTransport());
  sync.start();
}

try {
  await main();
} catch (error) {
  const message = error instanceof FlomoError ? error.message : '启动失败，请检查 Node 版本与本地数据目录。';
  process.stderr.write(`flomo-mcp ${message}\n`);
  process.exitCode = 1;
}
