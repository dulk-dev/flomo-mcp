import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerInsights } from './tools/insight.js';
import { registerReads } from './tools/read.js';
import type { ToolContext } from './tools/result.js';
import { registerWrites } from './tools/write.js';

export function createFlomoMcpServer(ctx: ToolContext): McpServer {
  const server = new McpServer({ name: 'flomo-mcp', version: '2.1.0' });
  registerReads(server, ctx);
  registerWrites(server, ctx);
  registerInsights(server, ctx);
  return server;
}
