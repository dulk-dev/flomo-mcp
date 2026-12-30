import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { readFileSync } from 'node:fs';
import { registerInsights } from './tools/insight.js';
import { registerTemplateWrites } from './tools/insight-templates.js';
import { registerReads } from './tools/read.js';
import type { ToolContext } from './tools/result.js';
import { registerVoice } from './tools/voice.js';
import { registerWrites } from './tools/write.js';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

export function createFlomoMcpServer(ctx: ToolContext): McpServer {
  const server = new McpServer({ name: 'flomo-mcp', version });
  registerReads(server, ctx);
  registerWrites(server, ctx);
  registerInsights(server, ctx);
  registerTemplateWrites(server, ctx);
  registerVoice(server, ctx);
  return server;
}
