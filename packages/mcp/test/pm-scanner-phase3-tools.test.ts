// Board #81 Phase 3: pm_scanner_neg_risk, pm_scanner_logical, pm_scanner_opposing_bids and the
// stateless pm_scanner_futures_hedge calculator. Exercised through a real MCP client with an
// injected fetch, so routing, query and body shape, and input validation are pinned at the SDK
// boundary.
import { afterEach, describe, expect, it } from '@jest/globals';
import {
  callTool,
  connect as connectServer,
  jsonResponse,
  ok,
  parseUrl,
  type Rig,
} from './helpers.js';

const connect = (queue: Parameters<typeof connectServer>[0] = []) =>
  connectServer(queue, { enableTrade: false });

const ASOF = '2026-12-08T11:59:59.000Z';
const LEG = {
  venue: 'polymarket',
  marketId: 'pm-1',
  marketPk: 'polymarket:pm-1',
  outcomeIndex: 0,
  side: 'yes',
  action: 'buy',
  tokenId: 'pm-1#yes',
  price: 0.45,
  depth: 200,
  asOf: ASOF,
};
const ROW = {
  rowKey: 'r1',
  label: 'indicative price discrepancy',
  executable: false,
  indicative: true,
  reasons: ['network_cost_unverified'],
  contracts: 100,
  totalCost: 45,
  worstCaseNetProfit: 4,
  bestCaseNetProfit: 4,
  legs: [LEG],
  asOf: ASOF,
  expiresAtMs: 1_796_731_250_000,
};

const FEEDS = [
  { name: 'pm_scanner_neg_risk', path: '/v1/pm-scanner/neg-risk' },
  { name: 'pm_scanner_logical', path: '/v1/pm-scanner/logical' },
  { name: 'pm_scanner_opposing_bids', path: '/v1/pm-scanner/opposing-bids' },
];

const HEDGE_ARGS = {
  position: { venue: 'sxbet', contracts: 100, entryPrice: 0.3, feesPaidUsd: 0 },
  hedge: { venue: 'sxbet', quotePrice: 0.5, maxContracts: 500 },
  complementaryIdentityVerified: true,
  mode: 'equal_profit',
};
const HEDGE_RESULT = {
  mode: 'equal_profit',
  quoteSource: 'caller_hypothetical',
  liveFillable: false,
  costBasisComplete: true,
  complementaryIdentityVerified: true,
  hedgeContracts: 100,
  maxSearchContracts: 500,
  hedgeCost: { askUsd: 50, takerFeeUsd: 0, upfrontGasUsd: 0 },
  scenarios: { positionWinsUsd: 20, hedgeWinsUsd: 20, worstCasePnlUsd: 20, bestCasePnlUsd: 20 },
  lockedProfitUsd: 20,
  reasons: [],
  assessedAt: '2026-12-08T12:00:00.000Z',
};

function page(items: unknown[] = [], extra: Record<string, unknown> = {}) {
  return {
    status: 'ok',
    snapshotGeneratedAtMs: 1_796_731_200_000,
    snapshotExpiresAtMs: 1_796_731_259_000,
    total: items.length,
    limit: 50,
    offset: 0,
    hasMore: false,
    items,
    ...extra,
  };
}

/** True when the call failed as a tool error or a protocol-level schema rejection. */
async function fails(r: Rig, name: string, args: Record<string, unknown>): Promise<boolean> {
  try {
    return (await callTool(r.client, name, args)).isError;
  } catch {
    return true;
  }
}

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

describe('pm scanner Phase 3 tool surface', () => {
  it('registers the four Phase 3 tools, read-only and under 1024 characters', async () => {
    rig = await connect();
    const { tools } = await rig.client.listTools();
    const names = [...FEEDS.map((f) => f.name), 'pm_scanner_futures_hedge'];
    for (const name of names) {
      const tool = tools.find((t) => t.name === name);
      expect(tool).toBeDefined();
      expect(tool!.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      expect((tool!.description ?? '').length).toBeLessThan(1024);
      expect(tool!.description).toMatch(/(GET|POST) \/v1\/pm-scanner\//);
      expect(tool!.description).toContain('indicative');
    }
    expect(rig.calls).toHaveLength(0);
  });
});

describe.each(FEEDS)('$name', ({ name, path }) => {
  it('requests its route with no params by default and returns the page rows', async () => {
    rig = await connect([jsonResponse(page([ROW]))]);
    const result = await callTool(rig.client, name, {});
    expect(result.isError).toBe(false);
    const url = parseUrl(rig.calls[0]!.url);
    expect(url.path).toBe(path);
    expect([...url.params.keys()]).toEqual([]);
    const json = result.json as { data: unknown[]; total: number; hasMore: boolean };
    expect(json.data).toEqual([ROW]);
    expect(json.total).toBe(1);
  });

  it('forwards paging up to 500 rows and the shared Phase 3 filters', async () => {
    rig = await connect([jsonResponse(page([], { limit: 500 }))]);
    await callTool(rig.client, name, {
      limit: 500,
      offset: 10_000,
      venue: 'kalshi',
      executableOnly: true,
      minWorstCaseNetProfit: 0.0000001,
    });
    expect(Object.fromEntries(parseUrl(rig.calls[0]!.url).params)).toEqual({
      limit: '500',
      offset: '10000',
      venue: 'kalshi',
      executableOnly: 'true',
      minWorstCaseNetProfit: '0.0000001',
    });
  });

  it('never suggests an offset past the 10000 cap and names the Phase 3 filters', async () => {
    rig = await connect([
      jsonResponse(page([ROW], { total: 20_000, offset: 10_000, limit: 1, hasMore: true })),
    ]);
    const json = (await callTool(rig.client, name, { offset: 10_000, limit: 1 })).json as {
      nextOffset?: null;
      pagingNote?: string;
    };
    expect(json.nextOffset).toBeNull();
    expect(json.pagingNote).toMatch(/narrow/);
    expect(json.pagingNote).toContain('minWorstCaseNetProfit');
    expect(json.pagingNote).not.toContain('fixtureId');
  });

  it('surfaces a 503 unavailable page as a tool error', async () => {
    rig = await connect([
      jsonResponse(
        page([], { status: 'unavailable', snapshotGeneratedAtMs: null, snapshotExpiresAtMs: null }),
        { status: 503 },
      ),
    ]);
    expect((await callTool(rig.client, name, {})).isError).toBe(true);
  });

  it('surfaces a row with a fake arbitrage label as a tool error', async () => {
    rig = await connect([jsonResponse(page([{ ...ROW, label: 'arbitrage' }]))]);
    const result = await callTool(rig.client, name, {});
    expect(result.isError).toBe(true);
    expect(result.text).toContain('INVALID_RESPONSE');
  });

  it.each<[string, Record<string, unknown>]>([
    ['limit 0', { limit: 0 }],
    ['limit 501', { limit: 501 }],
    ['fractional limit', { limit: 1.5 }],
    ['offset -1', { offset: -1 }],
    ['offset 10001', { offset: 10_001 }],
    ['an unknown venue', { venue: 'not-a-venue' }],
    ['a string executableOnly', { executableOnly: 'true' }],
    ['minWorstCaseNetProfit above 1e9', { minWorstCaseNetProfit: 1e10 }],
    ['minWorstCaseNetProfit below -1e9', { minWorstCaseNetProfit: -1e10 }],
    ['an unknown argument', { fixtureId: 'fx1' }],
  ])('rejects %s before any request', async (_label, args) => {
    rig = await connect();
    expect(await fails(rig, name, args)).toBe(true);
    expect(rig.calls).toHaveLength(0);
  });
});

describe('pm scanner Phase 3 feed-specific filters', () => {
  it('neg_risk forwards strategy and rejects an unknown one', async () => {
    rig = await connect([jsonResponse(page())]);
    await callTool(rig.client, 'pm_scanner_neg_risk', { strategy: 'all_no_complete_set' });
    expect(parseUrl(rig.calls[0]!.url).params.get('strategy')).toBe('all_no_complete_set');
    expect(await fails(rig, 'pm_scanner_neg_risk', { strategy: 'bogus' })).toBe(true);
    expect(await fails(rig, 'pm_scanner_neg_risk', { minPairScore: 90 })).toBe(true);
    expect(rig.calls).toHaveLength(1);
  });

  it.each(['pm_scanner_logical', 'pm_scanner_opposing_bids'])(
    '%s forwards minPairScore in [80, 100] only',
    async (name) => {
      rig = await connect([jsonResponse(page())]);
      await callTool(rig.client, name, { minPairScore: 85.5 });
      expect(parseUrl(rig.calls[0]!.url).params.get('minPairScore')).toBe('85.5');
      expect(await fails(rig, name, { minPairScore: 79.9 })).toBe(true);
      expect(await fails(rig, name, { minPairScore: 100.1 })).toBe(true);
      expect(await fails(rig, name, { strategy: 'convert_no_to_yes' })).toBe(true);
      expect(rig.calls).toHaveLength(1);
    },
  );
});

describe('pm scanner Phase 3 offset-cap narrowing hints', () => {
  it.each([
    { name: 'pm_scanner_neg_risk', has: 'strategy', not: 'minPairScore' },
    { name: 'pm_scanner_logical', has: 'minPairScore', not: 'strategy' },
    { name: 'pm_scanner_opposing_bids', has: 'minPairScore', not: 'strategy' },
  ])('$name names only filters it accepts', async ({ name, has, not }) => {
    rig = await connect([
      jsonResponse(page([ROW], { total: 20_000, offset: 10_000, limit: 1, hasMore: true })),
    ]);
    const json = (await callTool(rig.client, name, { offset: 10_000, limit: 1 })).json as {
      pagingNote?: string;
    };
    expect(json.pagingNote).toContain(has);
    expect(json.pagingNote).not.toContain(not);
  });
});

describe('pm_scanner_futures_hedge', () => {
  it('POSTs the exact request body and returns the result', async () => {
    rig = await connect([ok(HEDGE_RESULT, { meta: { asOf: HEDGE_RESULT.assessedAt } })]);
    const result = await callTool(rig.client, 'pm_scanner_futures_hedge', HEDGE_ARGS);
    expect(result.isError).toBe(false);
    expect(rig.calls[0]!.method).toBe('POST');
    expect(parseUrl(rig.calls[0]!.url).path).toBe('/v1/pm-scanner/futures-hedge');
    expect(JSON.parse(rig.calls[0]!.body!)).toEqual(HEDGE_ARGS);
    expect(result.json).toEqual(HEDGE_RESULT);
  });

  it('forwards a custom-mode walked book with fee metadata', async () => {
    rig = await connect([ok({ ...HEDGE_RESULT, mode: 'custom', lockedProfitUsd: null })]);
    const args = {
      position: { venue: 'kalshi', contracts: 10, entryPrice: 0.2, costBasisIncludesFees: true },
      hedge: {
        venue: 'polymarket',
        askLevels: [{ price: 0.6, size: 50 }],
        liveBook: true,
        synthetic: false,
        bookAgeMs: 100,
        maxBookAgeMs: 60_000,
        feeMeta: { category: 'politics', perMarketRate: null, bookKind: 'clob' },
      },
      complementaryIdentityVerified: false,
      mode: 'custom',
      customContracts: 0,
    };
    const result = await callTool(rig.client, 'pm_scanner_futures_hedge', args);
    expect(result.isError).toBe(false);
    expect(JSON.parse(rig.calls[0]!.body!)).toEqual(args);
  });

  const bad = (over: Record<string, unknown>) => ({ ...HEDGE_ARGS, ...over });
  const position = (over: Record<string, unknown>) =>
    bad({ position: { ...HEDGE_ARGS.position, ...over } });
  const hedge = (over: Record<string, unknown>) => bad({ hedge: { ...HEDGE_ARGS.hedge, ...over } });

  it.each<[string, Record<string, unknown>]>([
    ['custom mode without customContracts', bad({ mode: 'custom' })],
    ['customContracts outside custom mode', bad({ customContracts: 5 })],
    ['a fractional customContracts', bad({ mode: 'custom', customContracts: 1.5 })],
    ['a negative customContracts', bad({ mode: 'custom', customContracts: -1 })],
    ['an unknown mode', bad({ mode: 'max_profit' })],
    ['a missing identity flag', bad({ complementaryIdentityVerified: undefined })],
    ['a string identity flag', bad({ complementaryIdentityVerified: 'true' })],
    ['a null position', bad({ position: null })],
    ['an unknown position venue', position({ venue: 'not-a-venue' })],
    ['a blank position venue', position({ venue: ' ' })],
    ['zero contracts', position({ contracts: 0 })],
    ['an entry price of 1', position({ entryPrice: 1 })],
    ['an entry price of 0', position({ entryPrice: 0 })],
    ['negative fees', position({ feesPaidUsd: -1 })],
    ['an unknown position field', position({ wallet: '0xabc' })],
    ['an unknown hedge venue', hedge({ venue: 'not-a-venue' })],
    ['a quote price above 1', hedge({ quotePrice: 1.5 })],
    ['an extreme quote price', hedge({ quotePrice: 1e308 })],
    ['a sparse-like null ask level', hedge({ askLevels: [null] })],
    ['an ask level of size 0', hedge({ askLevels: [{ price: 0.5, size: 0 }] })],
    ['more than 500 ask levels', hedge({ askLevels: Array(501).fill({ price: 0.5, size: 1 }) })],
    ['an unknown book kind', hedge({ feeMeta: { bookKind: 'pool' } })],
    ['an unknown top-level field', bad({ apiKey: 'x' })],
  ])('rejects %s before any request', async (_label, args) => {
    rig = await connect();
    expect(await fails(rig, 'pm_scanner_futures_hedge', args)).toBe(true);
    expect(rig.calls).toHaveLength(0);
  });

  it('maps a 400 INVALID_REQUEST to a tool error without echoing the position', async () => {
    rig = await connect([
      jsonResponse(
        {
          success: false,
          error: {
            code: 'INVALID_REQUEST',
            message: 'position.venue is not an allowed venue',
            retryable: false,
            requestId: 'req_1',
          },
        },
        { status: 400 },
      ),
    ]);
    const result = await callTool(rig.client, 'pm_scanner_futures_hedge', HEDGE_ARGS);
    expect(result.isError).toBe(true);
    expect(result.text).toContain('INVALID_REQUEST');
    expect(result.text).not.toContain('0.3');
  });
});
