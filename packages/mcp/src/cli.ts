#!/usr/bin/env node
// cli.ts — `predictefy-mcp`: the stdio entry point (`npx @predictefy/mcp`).
// Boots the guardrailed read-only server against the hosted API using the
// documented env vars (PREDICTEFY_API_KEY / PREDICTEFY_API_URL /
// PREDICTEFY_MCP_TIMEOUT_MS). Logs go to STDERR only — stdout is the
// JSON-RPC stream and must never be written to.
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createMcpServer, optionsFromEnv, VERSION } from './server.js';

async function main(): Promise<void> {
  const server = createMcpServer(optionsFromEnv());
  await server.connect(new StdioServerTransport());
  console.error(`predictefy-mcp v${VERSION} ready (read-only prediction-market data tools)`);
}

main().catch((err: unknown) => {
  console.error('predictefy-mcp failed to start:', err instanceof Error ? err.message : err);
  process.exit(1);
});
