#!/usr/bin/env node
// cli.ts — `predictefy-mcp`: the stdio entry point (`npx @predictefy/mcp`).
// Boots the guardrailed read-only server against the hosted API using the
// documented env vars (PREDICTEFY_API_KEY / PREDICTEFY_API_URL /
// PREDICTEFY_MCP_TIMEOUT_MS). Logs go to STDERR only — stdout is the
// JSON-RPC stream and must never be written to.
// 2026-12-15 (P1-2): `--read-only` (or MCP_READ_ONLY=true/1) boots read-only mode.
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { cliOptions, createMcpServer, VERSION } from './server.js';

async function main(): Promise<void> {
  // Env vars plus --read-only; a conflict with MCP_ENABLE_TRADE throws in createMcpServer.
  const options = cliOptions(process.argv.slice(2));
  const server = createMcpServer(options);
  await server.connect(new StdioServerTransport());
  const mode = options.readOnly === true ? ', read-only mode' : '';
  console.error(`predictefy-mcp v${VERSION} ready (read-only prediction-market data tools${mode})`);
}

main().catch((err: unknown) => {
  console.error('predictefy-mcp failed to start:', err instanceof Error ? err.message : err);
  process.exit(1);
});
