// server.test.ts — the MCP UNGATED tool surface: the 13 read/data tools of the launch plan (D2)
// plus the REST-parity families (cross-market intelligence, catalog/feeds/accounts/funding reads,
// the platform singletons, account-scoped webhook/billing management, and the nine SIMULATED
// paper-trading tools — ungated because they reach no venue and move no money, with their
// behaviour owned by paper-tools.test.ts), plus the sports read family. The trade tools
// register alongside them by default since 2026-08-18, so this file disables them
// (enableTrade: false) to assert the ungated contract in isolation; trade-tools.test.ts owns the
// execution surface. Exercised through a real MCP client over the in-memory transport pair — no
// network anywhere.
import { describe, it, expect, afterEach } from '@jest/globals';
import { connect as connectServer, callTool, ok, type Rig } from './helpers.js';
import { withAmbientSignal, type PredictefyMcpOptions } from '../src/server.js';

/** Ungated rig: this file's subject is the always-on contract, never the trade tools. */
const connect = (
  queue: Parameters<typeof connectServer>[0] = [],
  options: PredictefyMcpOptions = {},
): ReturnType<typeof connectServer> => connectServer(queue, { enableTrade: false, ...options });

// The complete UNGATED tool surface. Exact-set equality is the gate: nothing outside this list
// — above all nothing that can trade — can ever register unnoticed alongside it.
const EXPECTED_TOOLS = [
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
  'compare_fixture_prices',
  'compare_market_prices',
  'create_billing_session',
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
  'get_webhooks',
  'list_venues',
  'manage_webhook',
  'paper_account',
  'paper_cancel_order',
  'paper_get_order',
  'paper_list_fills',
  'paper_list_orders',
  'paper_place_order',
  'paper_portfolio',
  'paper_positions',
  'paper_reset_account',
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

// The ONLY ungated tools that write. Every one touches nothing but the caller's OWN account
// through the caller's OWN key — the three paper writes move simulated state and never reach a
// venue — and all are annotated for what they are rather than hidden behind a read-only hint.
// That honesty is the invariant this list pins.
const EXPECTED_WRITE_TOOLS = new Set([
  'manage_webhook',
  'create_billing_session',
  'paper_place_order',
  'paper_reset_account',
  'paper_cancel_order',
  'agents_fork_template',
  'agents_halt_run',
  'agents_kill_run',
  'agents_engage_kill_switch',
  'agents_reset_kill_switch',
]);

// The ungated writes that REMOVE caller-owned state: the delete-capable webhook tool, the paper
// reset (working orders canceled, positions flattened), a paper cancel, and the agents stop and
// kill-switch tools. Placing a paper order or opening a billing session only creates, so neither
// may claim destructiveness.
const EXPECTED_DESTRUCTIVE_TOOLS = new Set([
  'manage_webhook',
  'paper_reset_account',
  'paper_cancel_order',
  'agents_halt_run',
  'agents_kill_run',
  'agents_engage_kill_switch',
  'agents_reset_kill_switch',
]);

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

describe('tool surface', () => {
  it('exposes exactly the ungated tools when the trade surface is disabled', async () => {
    rig = await connect();
    const { tools } = await rig.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(EXPECTED_TOOLS);
  });

  it('never registers anything that can trade when the trade surface is disabled', async () => {
    rig = await connect();
    const { tools } = await rig.client.listTools();
    const names = tools.map((t) => t.name);
    expect(names.filter((n) => n.startsWith('exec_'))).toEqual([]);
    expect(names).not.toContain('prepare_funding');
  });

  it('annotates every tool honestly — reads read-only, writes not', async () => {
    rig = await connect();
    const { tools } = await rig.client.listTools();
    for (const tool of tools) {
      const isWrite = EXPECTED_WRITE_TOOLS.has(tool.name);
      expect(tool.annotations?.readOnlyHint).toBe(!isWrite);
      // Only the state-removing writes may claim destructiveness.
      expect(tool.annotations?.destructiveHint).toBe(EXPECTED_DESTRUCTIVE_TOOLS.has(tool.name));
    }
  });

  it('describes every tool (agents pick tools by description)', async () => {
    rig = await connect();
    const { tools } = await rig.client.listTools();
    for (const tool of tools) {
      expect((tool.description ?? '').length).toBeGreaterThan(10);
    }
  });
});

describe('list_venues', () => {
  it('returns the 16 served venues with capability notes, without any HTTP call', async () => {
    rig = await connect(); // empty queue: any fetch would throw 'no queued response'
    const { json, isError } = await callTool(rig.client, 'list_venues');
    expect(isError).toBe(false);
    const payload = json as { data: Array<{ venue: string; notes: string }> };
    expect(payload.data).toHaveLength(16);
    const names = payload.data.map((v) => v.venue);
    expect(names).toContain('polymarket');
    expect(names).toContain('predictfun');
    expect(names).toContain('sxbet');
    // The data-only phase-1 venues are enumerated like any other product venue.
    expect(names).toContain('pascal');
    expect(names).toContain('xo');
    expect(names).toContain('pred');
    expect(names).toContain('predictstreet');
    expect(names).toContain('novig');
    expect(names).not.toContain('kalshi-demo');
    expect(names).not.toContain('metaculus');
    // smarkets is implemented but DARK 2026-09-02: advertising it made every smarkets call
    // an EXCHANGE_NOT_AVAILABLE error, so list_venues must not name it.
    expect(names).not.toContain('smarkets');
    for (const v of payload.data) expect(v.notes.length).toBeGreaterThan(0);
    // The description advertised 16 while the payload carried 17. The count now comes from the
    // payload's own array, so this pins description, count, and payload to one number.
    const { tools } = await rig.client.listTools();
    const description = tools.find((tool) => tool.name === 'list_venues')?.description ?? '';
    expect(description).toContain(`List the ${payload.data.length} prediction-market venues`);
    expect(description).toContain('EXCHANGE_NOT_AVAILABLE');
    expect(rig.calls).toHaveLength(0);
  });
});

describe('venue validation', () => {
  it('rejects an unknown venue with the valid venue list in the error', async () => {
    rig = await connect();
    const { text, isError } = await callTool(rig.client, 'search_markets', {
      venue: 'polymrkt',
    });
    expect(isError).toBe(true);
    expect(text).toContain('polymrkt');
    expect(text).toContain('polymarket');
    expect(text).toContain('predictfun');
    expect(rig.calls).toHaveLength(0); // rejected BEFORE any upstream call
  });

  it('search across all venues works with venue omitted', async () => {
    rig = await connect([ok([])]);
    const { isError } = await callTool(rig.client, 'search_markets', { query: 'fed' });
    expect(isError).toBe(false);
    expect(rig.calls).toHaveLength(1);
  });
});

describe('withAmbientSignal (signalFetch)', () => {
  /** Record the signal each wrapped request carried. */
  const recorder = (): { fn: typeof fetch; seen: Array<AbortSignal | null | undefined> } => {
    const seen: Array<AbortSignal | null | undefined> = [];
    const fn: typeof fetch = async (_input, init) => {
      seen.push(init?.signal);
      return new Response('{}');
    };
    return { fn, seen };
  };

  it('aborts the request when the ambient tool signal fires', async () => {
    const ambient = new AbortController();
    const caller = new AbortController();
    const { fn, seen } = recorder();
    await withAmbientSignal(fn, () => ambient.signal)('https://x.test', { signal: caller.signal });
    expect(seen[0]?.aborted).toBe(false);
    ambient.abort(new Error('tool timed out'));
    expect(seen[0]?.aborted).toBe(true);
  });

  it('aborts the request when the caller init.signal fires while a tool signal is active', async () => {
    const ambient = new AbortController();
    const caller = new AbortController();
    const { fn, seen } = recorder();
    await withAmbientSignal(fn, () => ambient.signal)('https://x.test', { signal: caller.signal });
    caller.abort(new Error('caller cancelled'));
    expect(seen[0]?.aborted).toBe(true);
    expect(ambient.signal.aborted).toBe(false);
  });

  it('passes a lone signal through unchanged and sends null when there is none', async () => {
    const only = new AbortController().signal;
    const { fn, seen } = recorder();
    await withAmbientSignal(fn, () => only)('https://x.test', { signal: only });
    await withAmbientSignal(fn, () => only)('https://x.test');
    await withAmbientSignal(fn, () => undefined)('https://x.test', { signal: only });
    await withAmbientSignal(fn, () => undefined)('https://x.test');
    expect(seen).toEqual([only, only, only, null]);
  });
});
