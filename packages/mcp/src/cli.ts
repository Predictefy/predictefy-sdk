#!/usr/bin/env node
// cli.ts — `predictefy-mcp`: the stdio entry point (`npx @predictefy/mcp`).
// Boots the guardrailed server against the hosted API using the
// documented env vars (PREDICTEFY_API_KEY / PREDICTEFY_API_URL /
// PREDICTEFY_MCP_TIMEOUT_MS). Logs go to STDERR only — stdout is the
// JSON-RPC stream and must never be written to.
// 2026-12-15 (P1-2): `--read-only` (or MCP_READ_ONLY=true/1) boots read-only mode.
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { describeMode } from './read-only-mode.js';
import { cliOptions, createMcpServer, formatStartupError, VERSION } from './server.js';

async function main(): Promise<void> {
  // Env vars plus --read-only; a conflict with MCP_ENABLE_TRADE throws in createMcpServer.
  const options = cliOptions(process.argv.slice(2));
  const server = createMcpServer(options);
  await server.connect(new StdioServerTransport());
  console.error(`predictefy-mcp v${VERSION} ready: ${describeMode(options)}`);
}

main().catch((err: unknown) => {
  console.error('predictefy-mcp failed to start:', formatStartupError(err, process.env));
  process.exit(1);
});
