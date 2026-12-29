// read-only-mode.test.ts - 2026-12-15 (owner directive P1-2): the opt-in read-only mode.
// Pins the exact registered tool set in read-only mode, proves the default surface is unchanged,
// covers env and CLI flag parsing, and proves read-only plus trade mode refuses to start.
import { describe, it, expect, afterEach, beforeEach } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { connect, callTool, type Rig } from './helpers.js';
import { cliOptions, createMcpServer, optionsFromEnv } from '../src/server.js';
import {
  READ_ONLY_EXCLUDED_ACCOUNT_TOOLS,
  READ_ONLY_FLAG,
  assertModesCompatible,
  damerauLevenshtein,
  parseCliArgs,
  parseReadOnlyEnv,
} from '../src/read-only-mode.js';
import * as pkg from '../src/index.js';

// The complete read-only surface. Exact-set equality is the gate: no trade, paper, webhook or
// billing tool can join it unnoticed.
const READ_ONLY_TOOLS = [
  'compare_fixture_prices',
  'compare_market_prices',
  'filter_catalog',
  'get_account',
  'get_arbitrage',
  'get_catalog_metadata',
  'get_clusters',
  'get_discrepancies',
  'get_event',
  'get_events',
  'get_execution_price',
  'get_feed_data',
  'get_fixture',
  'get_fixture_price_history',
  'get_fixtures',
  'get_funding',
  'get_leaderboard',
  'get_market',
  'get_market_holders',
  'get_market_traders',
  'get_matched_markets',
  'get_matches',
  'get_ohlcv',
  'get_orderbook',
  'get_orderbooks',
  'get_platform_metadata',
  'get_smart_money',
  'get_sports_facets',
  'get_sports_launches',
  'get_sports_screen',
  'get_trades',
  'get_usage',
  'get_wallet_profile',
  'get_wallet_trades',
  'list_venues',
  'pm_scanner_arbitrage',
  'pm_scanner_best_odds',
  'pm_scanner_futures_hedge',
  'pm_scanner_line_movements',
  'pm_scanner_logical',
  'pm_scanner_low_hold',
  'pm_scanner_middles',
  'pm_scanner_neg_risk',
  'pm_scanner_opposing_bids',
  'pm_scanner_plus_ev',
  'run_sql',
  'screen_markets',
  'search_markets',
  'trade_doctor',
];

const PAPER_TOOLS = [
  'paper_account',
  'paper_cancel_order',
  'paper_get_order',
  'paper_list_fills',
  'paper_list_orders',
  'paper_place_order',
  'paper_portfolio',
  'paper_positions',
  'paper_reset_account',
];

/** Trading Agent Studio. Read-only mode drops all 16, reads included, like the paper family. */
const AGENTS_TOOLS = [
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
];

const TRADE_TOOLS = [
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
];

/** The default (trade off) surface: the read-only set plus the paper, agent and account tools. */
const DEFAULT_TOOLS = [
  ...READ_ONLY_TOOLS,
  ...PAPER_TOOLS,
  ...AGENTS_TOOLS,
  ...READ_ONLY_EXCLUDED_ACCOUNT_TOOLS,
]
  .slice()
  .sort();

const CONFLICT = /read-only mode .* and trade mode .* are both enabled; refusing to start/;

const ENV_KEYS = ['MCP_READ_ONLY', 'MCP_ENABLE_TRADE'] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

let rig: Rig | undefined;
beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
});
afterEach(async () => {
  await rig?.close();
  rig = undefined;
  for (const key of ENV_KEYS) {
    const value = originalEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function toolNames(current: Rig): Promise<string[]> {
  return (await current.client.listTools()).tools.map((tool) => tool.name).sort();
}

describe('read-only mode tool surface', () => {
  it('registers exactly the 49 read-only tools with readOnly: true', async () => {
    rig = await connect([], { readOnly: true });
    expect(await toolNames(rig)).toEqual(READ_ONLY_TOOLS);
    // The README and CHANGELOG state this count and name the account and setup reads it keeps.
    expect(READ_ONLY_TOOLS).toHaveLength(49);
    expect(READ_ONLY_TOOLS).toEqual(
      expect.arrayContaining(['get_account', 'get_usage', 'trade_doctor']),
    );
  });

  it('drops all 10 trade tools, all 9 paper tools, all 16 agent tools, and the 3 webhook and billing tools', async () => {
    rig = await connect([], { readOnly: true });
    const names = new Set(await toolNames(rig));
    expect(TRADE_TOOLS).toHaveLength(10);
    expect(PAPER_TOOLS).toHaveLength(9);
    expect(AGENTS_TOOLS).toHaveLength(16);
    for (const name of [
      ...TRADE_TOOLS,
      ...PAPER_TOOLS,
      ...AGENTS_TOOLS,
      ...READ_ONLY_EXCLUDED_ACCOUNT_TOOLS,
    ]) {
      expect(names.has(name)).toBe(false);
    }
    expect([...names].filter((name) => name.startsWith('paper_'))).toEqual([]);
  });

  it('annotates every remaining tool read-only and never destructive', async () => {
    rig = await connect([], { readOnly: true });
    for (const tool of (await rig.client.listTools()).tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.destructiveHint).toBe(false);
    }
  });

  it.each(['true', '1'])('turns on from MCP_READ_ONLY=%s', async (value) => {
    process.env.MCP_READ_ONLY = value;
    rig = await connect();
    expect(await toolNames(rig)).toEqual(READ_ONLY_TOOLS);
  });

  it('lets an explicit readOnly: false override MCP_READ_ONLY, as enableTrade does', async () => {
    process.env.MCP_READ_ONLY = 'true';
    rig = await connect([], { readOnly: false });
    expect(await toolNames(rig)).toEqual(DEFAULT_TOOLS);
  });

  it('refuses a dropped tool before any upstream call', async () => {
    rig = await connect([], { readOnly: true });
    for (const name of ['paper_place_order', 'manage_webhook', 'exec_submit']) {
      const { isError } = await callTool(rig.client, name, {});
      expect(isError).toBe(true);
    }
    expect(rig.calls).toHaveLength(0);
  });
});

describe('default mode is unchanged', () => {
  it('registers the full default surface with no options and no env', async () => {
    rig = await connect();
    expect(await toolNames(rig)).toEqual(DEFAULT_TOOLS);
  });

  it.each(['false', '0'])('keeps the default surface for MCP_READ_ONLY=%j', async (value) => {
    process.env.MCP_READ_ONLY = value;
    rig = await connect();
    expect(await toolNames(rig)).toEqual(DEFAULT_TOOLS);
  });

  it('keeps the default surface with readOnly: false', async () => {
    rig = await connect([], { readOnly: false });
    expect(await toolNames(rig)).toEqual(DEFAULT_TOOLS);
  });

  it('still adds the 10 trade tools when only trade mode is enabled', async () => {
    rig = await connect([], { enableTrade: true, readOnly: false });
    expect(await toolNames(rig)).toEqual([...DEFAULT_TOOLS, ...TRADE_TOOLS].sort());
  });
});

describe('fail-closed conflict guard', () => {
  it('refuses readOnly: true with enableTrade: true', () => {
    expect(() => createMcpServer({ apiKey: 'pk_test', readOnly: true, enableTrade: true })).toThrow(
      CONFLICT,
    );
  });

  it.each(['true', '1'])('refuses MCP_READ_ONLY=%s with MCP_ENABLE_TRADE set', (readOnlyValue) => {
    for (const tradeValue of ['true', '1']) {
      process.env.MCP_READ_ONLY = readOnlyValue;
      process.env.MCP_ENABLE_TRADE = tradeValue;
      expect(() => createMcpServer({ apiKey: 'pk_test' })).toThrow(CONFLICT);
    }
  });

  it('refuses a mixed option and env conflict in both directions', () => {
    process.env.MCP_ENABLE_TRADE = 'true';
    expect(() => createMcpServer({ apiKey: 'pk_test', readOnly: true })).toThrow(CONFLICT);
    delete process.env.MCP_ENABLE_TRADE;
    process.env.MCP_READ_ONLY = '1';
    expect(() => createMcpServer({ apiKey: 'pk_test', enableTrade: true })).toThrow(CONFLICT);
  });

  it('refuses the CLI path: --read-only with MCP_ENABLE_TRADE=true from the env', () => {
    const options = cliOptions([READ_ONLY_FLAG], { MCP_ENABLE_TRADE: 'true' });
    expect(options).toMatchObject({ readOnly: true, enableTrade: true });
    expect(() => createMcpServer({ apiKey: 'pk_test', ...options })).toThrow(CONFLICT);
  });

  it('refuses the CLI env path: MCP_READ_ONLY=1 with MCP_ENABLE_TRADE=1', () => {
    const options = cliOptions([], { MCP_READ_ONLY: '1', MCP_ENABLE_TRADE: '1' });
    expect(() => createMcpServer({ apiKey: 'pk_test', ...options })).toThrow(CONFLICT);
  });

  it('assertModesCompatible allows every combination except both on', () => {
    expect(() => assertModesCompatible({ readOnly: false, enableTrade: false })).not.toThrow();
    expect(() => assertModesCompatible({ readOnly: true, enableTrade: false })).not.toThrow();
    expect(() => assertModesCompatible({ readOnly: false, enableTrade: true })).not.toThrow();
    expect(() => assertModesCompatible({ readOnly: true, enableTrade: true })).toThrow(CONFLICT);
  });
});

describe('MCP_READ_ONLY parsing', () => {
  it.each([
    [undefined, false],
    ['false', false],
    ['0', false],
    ['true', true],
    ['1', true],
  ])('parses %j as %j', (value, expected) => {
    expect(parseReadOnlyEnv(value)).toBe(expected);
  });

  // An unknown value must not boot the wider default surface, and must not be echoed back.
  it.each(['yes', 'TRUE', 'on', ' true', '2', 'sk_secret_looking_value'])(
    'rejects %j without echoing it',
    (value) => {
      // The message is one fixed string, so it can never carry the rejected value.
      expect(() => parseReadOnlyEnv(value)).toThrow(
        new Error('MCP_READ_ONLY must be one of true, 1, false, 0, or unset'),
      );
    },
  );

  // Set but empty is a configuration mistake, not "off": only unset leaves read-only mode off.
  const EMPTY = new Error(
    'MCP_READ_ONLY is set but empty; set it to true, 1, false, or 0, or unset it',
  );
  it.each(['', '   ', '\t', ' \n '])('refuses the empty or blank value %j', (value) => {
    expect(() => parseReadOnlyEnv(value)).toThrow(EMPTY);
    expect(() => optionsFromEnv({ MCP_READ_ONLY: value })).toThrow(EMPTY);
    expect(() => cliOptions(['--read-only'], { MCP_READ_ONLY: value })).toThrow(EMPTY);
  });

  it('createMcpServer refuses MCP_READ_ONLY set to an empty or blank value', () => {
    for (const value of ['', '   ']) {
      process.env.MCP_READ_ONLY = value;
      expect(() => createMcpServer({ apiKey: 'pk_test' })).toThrow(EMPTY);
    }
  });

  it('optionsFromEnv leaves readOnly unset when MCP_READ_ONLY is unset', () => {
    expect('readOnly' in optionsFromEnv({})).toBe(false);
  });

  it.each([
    ['true', true],
    ['1', true],
    ['false', false],
    ['0', false],
  ])('optionsFromEnv reads MCP_READ_ONLY=%s as %j', (value, expected) => {
    expect(optionsFromEnv({ MCP_READ_ONLY: value }).readOnly).toBe(expected);
  });

  it('optionsFromEnv and createMcpServer refuse an unrecognized MCP_READ_ONLY', () => {
    expect(() => optionsFromEnv({ MCP_READ_ONLY: 'yes' })).toThrow(/MCP_READ_ONLY/);
    process.env.MCP_READ_ONLY = 'yes';
    expect(() => createMcpServer({ apiKey: 'pk_test' })).toThrow(/MCP_READ_ONLY/);
  });
});

describe('CLI flag parsing', () => {
  it('is off with no arguments', () => {
    expect(parseCliArgs([])).toEqual({ readOnly: false });
  });

  it('turns on for exactly --read-only, in any position', () => {
    expect(parseCliArgs(['--read-only'])).toEqual({ readOnly: true });
    expect(parseCliArgs(['--stdio', '--read-only', 'extra'])).toEqual({ readOnly: true });
  });

  it('ignores unrelated arguments, as the bin always did', () => {
    expect(parseCliArgs(['--stdio', 'foo', '-v', '--', '', '--verbose'])).toEqual({
      readOnly: false,
    });
    // Only a bare word that is itself a near miss refuses, not one that mentions reading.
    expect(parseCliArgs(['readme.md', '/srv/read-only/config.json', 'reader'])).toEqual({
      readOnly: false,
    });
  });

  // Without its dashes the word used to be ignored, and the server booted with its write tools.
  it.each([
    'read-only',
    'read-only=true',
    'read-only=false',
    'READ-ONLY',
    'readonly',
    'read_only',
    'raed-only',
    'no-read-only',
    ' read-only',
    'read-only   ',
    '  read-only  ',
    '\u2013read-only',
  ])('refuses the bare word %j instead of booting the default surface', (arg) => {
    expect(() => parseCliArgs([arg])).toThrow(/use exactly --read-only/);
    expect(() => parseCliArgs(['--read-only', arg])).toThrow(/use exactly --read-only/);
    expect(() => cliOptions([arg], {})).toThrow(/use exactly --read-only/);
  });

  it.each([
    '--read-onyl',
    '--read-onlyy',
    ' --read-only',
    '--read-only   ',
    '\t--read-only=false',
    '--read-onl',
    '--read-on',
    '--read',
    '--readonly',
    '--readOnly',
    '--read_only',
    '--read--only',
    '--read-ony',
    '--READ-ONLY',
    '-read-only',
    '---read-only',
    '--read-only=true',
    '--read-only=false',
    '--no-read-only',
    '--no_read_only',
    '--mcp-readonly',
    '--mcp-read-only',
  ])('refuses the near miss %j instead of booting the default surface', (arg) => {
    expect(() => parseCliArgs([arg])).toThrow(/use exactly --read-only/);
    // A correct --read-only elsewhere on the line does not excuse the typo.
    expect(() => parseCliArgs(['--read-only', arg])).toThrow(/use exactly --read-only/);
  });

  // Codex round 2: one or two typos anywhere, including a swap inside "read", must refuse.
  it.each([
    '--raed-only',
    '--read-onyl',
    '--read-onlyy',
    '--red-only',
    '--read-olny',
    '--readonly',
    '--read_only',
    '--read-only=true',
    '--erad-only',
    '--rade-only',
    '--reda-only',
    '--raed-onyl',
    '--rread-only',
    '--rea-donly',
    '--eradonly',
    '--RAED-ONLY',
    '-raed-only',
    '--raed-only   ',
    '--raed-only=1',
  ])('refuses the typo %j', (arg) => {
    expect(() => parseCliArgs([arg])).toThrow(/use exactly --read-only/);
  });

  it('refuses every single adjacent swap and every single deletion of --read-only', () => {
    const word = 'read-only';
    for (let i = 0; i < word.length; i++) {
      const deleted = `--${word.slice(0, i)}${word.slice(i + 1)}`;
      expect(() => parseCliArgs([deleted])).toThrow(/use exactly --read-only/);
      if (i + 1 >= word.length || word[i] === word[i + 1]) continue;
      const swapped = `--${word.slice(0, i)}${word[i + 1]}${word[i]}${word.slice(i + 2)}`;
      expect(() => parseCliArgs([swapped])).toThrow(/use exactly --read-only/);
    }
  });

  it('still ignores short and unrelated dash flags', () => {
    for (const arg of ['-v', '-h', '--help', '--version', '--verbose', '--stdio', '--debug']) {
      expect(parseCliArgs([arg])).toEqual({ readOnly: false });
    }
  });

  it('damerauLevenshtein counts edits, swaps, and handles boundary inputs', () => {
    expect(damerauLevenshtein('', '')).toBe(0);
    expect(damerauLevenshtein('', 'readonly')).toBe(8);
    expect(damerauLevenshtein('readonly', '')).toBe(8);
    expect(damerauLevenshtein('readonly', 'readonly')).toBe(0);
    expect(damerauLevenshtein('raedonly', 'readonly')).toBe(1);
    expect(damerauLevenshtein('readolny', 'readonly')).toBe(1);
    expect(damerauLevenshtein('redonly', 'readonly')).toBe(1);
    expect(damerauLevenshtein('readonlyy', 'readonly')).toBe(1);
    expect(damerauLevenshtein('raedonyl', 'readonly')).toBe(2);
    expect(damerauLevenshtein('stdio', 'readonly')).toBeGreaterThan(2);
    expect(damerauLevenshtein('readonly', 'stdio')).toBe(damerauLevenshtein('stdio', 'readonly'));
  });

  // Adversarial boundary: sparse arrays and non-string entries never throw or turn it on.
  it('tolerates sparse arrays and non-string entries', () => {
    const sparse = [, '--read-only'] as unknown as string[];
    expect(parseCliArgs(sparse)).toEqual({ readOnly: true });
    const junk = [
      null,
      undefined,
      42,
      Number.MAX_VALUE,
      {},
      ['--read-only'],
    ] as unknown as string[];
    expect(parseCliArgs(junk)).toEqual({ readOnly: false });
  });

  it('cliOptions merges --read-only into the env options and never turns an env opt-in off', () => {
    expect(cliOptions(['--read-only'], {}).readOnly).toBe(true);
    expect(cliOptions([], { MCP_READ_ONLY: 'true' }).readOnly).toBe(true);
    expect(cliOptions([], {}).readOnly).toBeUndefined();
    expect(cliOptions(['--read-only'], { MCP_READ_ONLY: 'false' }).readOnly).toBe(true);
  });

  it('cli.ts boots through cliOptions with the process argv', () => {
    const cli = readFileSync(fileURLToPath(new URL('../src/cli.ts', import.meta.url)), 'utf8');
    expect(cli).toContain('cliOptions(process.argv.slice(2))');
  });

  it('exports the read-only helpers from the package entry', () => {
    expect(pkg.READ_ONLY_FLAG).toBe('--read-only');
    expect(typeof pkg.cliOptions).toBe('function');
    expect(typeof pkg.parseCliArgs).toBe('function');
    expect(typeof pkg.parseReadOnlyEnv).toBe('function');
    expect(typeof pkg.assertModesCompatible).toBe('function');
  });
});
