// remote-tools.test.ts - the hosted
// remote tool surface. Exactly 46 read tools; run_sql and get_funding held; no trade, paper,
// webhook, billing or account-mutation tool; nothing in the environment can widen it.
import { describe, it, expect, afterEach } from '@jest/globals';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { connect, type Rig } from './helpers.js';
import {
  HOSTED_REMOTE_HELD_TOOLS,
  HOSTED_REMOTE_TOOLS,
  HOSTED_REMOTE_TOOL_COUNT,
  createRemoteMcpServer,
} from '../src/remote-tools.js';
import { READ_ONLY_EXCLUDED_ACCOUNT_TOOLS } from '../src/read-only-mode.js';
import { createMcpServer } from '../src/server.js';

const SETTINGS = { baseUrl: 'https://upstream.test', timeoutMs: 1_000 };

/** Every tool the default and trade surfaces add beyond read-only mode. */
const WRITE_FAMILY = [
  'exec_cancel',
  'exec_modify',
  'exec_orders',
  'exec_prepare',
  'exec_quote',
  'exec_refresh',
  'exec_submit',
  'exec_venues',
  'get_funding_artifacts',
  'prepare_funding',
  'paper_account',
  'paper_cancel_order',
  'paper_get_order',
  'paper_list_fills',
  'paper_list_orders',
  'paper_place_order',
  'paper_portfolio',
  'paper_positions',
  'paper_reset_account',
  'agents_engage_kill_switch',
  'agents_fork_template',
  'agents_get_backtest',
  'agents_get_kill_switch',
  'agents_get_run',
  'agents_get_strategy',
  'agents_get_template',
  'agents_halt_run',
  'agents_kill_run',
  'agents_list_backtests',
  'agents_list_run_events',
  'agents_list_runs',
  'agents_list_strategies',
  'agents_list_templates',
  'agents_reset_kill_switch',
  'agents_validate_strategy',
  ...READ_ONLY_EXCLUDED_ACCOUNT_TOOLS,
];

const cleanups: Array<() => Promise<void>> = [];
const ENV_KEYS = ['MCP_ENABLE_TRADE', 'MCP_READ_ONLY'] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

async function listedTools(server: McpServer) {
  const client = new Client({ name: 'remote-tools-test', version: '0.0.0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  cleanups.push(async () => {
    await client.close();
    await server.close();
  });
  return (await client.listTools()).tools;
}

describe('hosted remote allowlist constants', () => {
  it('holds exactly 46 unique, sorted tools', () => {
    expect(HOSTED_REMOTE_TOOL_COUNT).toBe(46);
    expect(HOSTED_REMOTE_TOOLS).toHaveLength(46);
    expect(new Set(HOSTED_REMOTE_TOOLS).size).toBe(46);
    expect([...HOSTED_REMOTE_TOOLS].sort()).toEqual(HOSTED_REMOTE_TOOLS);
  });

  it('holds run_sql, get_funding and trade_doctor out, and no write-family tool in', () => {
    expect([...HOSTED_REMOTE_HELD_TOOLS].sort()).toEqual([
      'get_funding',
      'run_sql',
      'trade_doctor',
    ]);
    for (const name of [...HOSTED_REMOTE_HELD_TOOLS, ...WRITE_FAMILY]) {
      expect(HOSTED_REMOTE_TOOLS).not.toContain(name);
    }
  });

  it('is frozen, so no caller can widen it at runtime', () => {
    expect(Object.isFrozen(HOSTED_REMOTE_TOOLS)).toBe(true);
    expect(() => (HOSTED_REMOTE_TOOLS as string[]).push('run_sql')).toThrow();
  });

  it('equals the read-only surface minus the three held tools', async () => {
    const rig: Rig = await connect([], { readOnly: true });
    cleanups.push(rig.close);
    const readOnly = (await rig.client.listTools()).tools.map((tool) => tool.name);
    const expected = readOnly.filter((name) => !HOSTED_REMOTE_HELD_TOOLS.includes(name)).sort();
    expect(expected).toEqual(HOSTED_REMOTE_TOOLS);
  });
});

describe('createRemoteMcpServer', () => {
  it('registers exactly the 46 allowlisted tools', async () => {
    const tools = await listedTools(createRemoteMcpServer('pk_test_remote', SETTINGS));
    expect(tools.map((tool) => tool.name).sort()).toEqual(HOSTED_REMOTE_TOOLS);
    expect(tools).toHaveLength(46);
  });

  it('lists neither run_sql nor get_funding nor any write-family tool', async () => {
    const names = new Set(
      (await listedTools(createRemoteMcpServer('pk_test_remote', SETTINGS))).map((t) => t.name),
    );
    for (const name of [...HOSTED_REMOTE_HELD_TOOLS, ...WRITE_FAMILY]) {
      expect(names.has(name)).toBe(false);
    }
    expect([...names].some((name) => /^(exec_|paper_|agents_)/.test(name))).toBe(false);
  });

  it('annotates every exposed tool read-only and never destructive', async () => {
    for (const tool of await listedTools(createRemoteMcpServer('pk_test_remote', SETTINGS))) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.destructiveHint).toBe(false);
    }
  });

  it('cannot be widened by MCP_ENABLE_TRADE or MCP_READ_ONLY=false in the environment', async () => {
    process.env.MCP_ENABLE_TRADE = 'true';
    process.env.MCP_READ_ONLY = 'false';
    const tools = await listedTools(createRemoteMcpServer('pk_test_remote', SETTINGS));
    expect(tools.map((tool) => tool.name).sort()).toEqual(HOSTED_REMOTE_TOOLS);
  });

  it.each([undefined, null, '', 42])('refuses a missing API key %j', (key) => {
    expect(() => createRemoteMcpServer(key as unknown as string, SETTINGS)).toThrow(
      /needs the caller API key/,
    );
  });
});

describe('toolFilter on createMcpServer', () => {
  it('registers only the tools the filter accepts', async () => {
    const server = createMcpServer({
      apiKey: 'pk_test',
      readOnly: true,
      toolFilter: (name) => name === 'list_venues' || name === 'get_market',
    });
    const names = (await listedTools(server)).map((tool) => tool.name).sort();
    expect(names).toEqual(['get_market', 'list_venues']);
  });

  it('leaves the read-only surface unchanged when omitted', async () => {
    const withFilter = createMcpServer({
      apiKey: 'pk_test',
      readOnly: true,
      toolFilter: () => true,
    });
    const rig: Rig = await connect([], { readOnly: true });
    cleanups.push(rig.close);
    const baseline = (await rig.client.listTools()).tools.map((tool) => tool.name).sort();
    expect((await listedTools(withFilter)).map((tool) => tool.name).sort()).toEqual(baseline);
    expect(baseline).toHaveLength(49);
  });
});
