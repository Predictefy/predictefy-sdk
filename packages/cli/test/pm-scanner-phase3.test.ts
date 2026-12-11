// Board #81 Phase 3: `predictefy pm-scanner neg-risk|logical|opposing-bids|futures-hedge`. Pins
// the typed SDK params and hedge body, table rendering, --json passthrough, and usage errors
// raised before any SDK call.
import { describe, expect, it, jest } from '@jest/globals';
import type { Predictefy } from '@predictefy/sdk';
import { runCli } from '../src/index.js';
import { harness } from './helpers.js';

const KEY = { PREDICTEFY_API_KEY: 'pk_test' };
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
const BASE = {
  label: 'indicative price discrepancy',
  executable: false,
  indicative: true,
  reasons: ['network_cost_unverified'],
  contracts: 100,
  totalCost: 45,
  worstCaseNetProfit: 4,
  bestCaseNetProfit: 6,
  legs: [LEG, { ...LEG, venue: 'kalshi', action: 'sell', price: 0.49 }],
  asOf: ASOF,
  expiresAtMs: 1_796_731_250_000,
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
const ROWS = {
  fetchPmScannerNegRisk: {
    ...BASE,
    rowKey: 'nr|event-1',
    negRiskMarketId: '0xabc',
    strategy: 'all_yes_complete_set',
    siblingCount: 2,
  },
  fetchPmScannerLogical: {
    ...BASE,
    rowKey: 'lg|rel-1',
    relationId: 'rel-1',
    pairScores: [
      { propA: 0, propB: 1, score: 92, relationKind: 'implies', evidenceSource: 'edges' },
    ],
  },
  fetchPmScannerOpposingBids: {
    ...BASE,
    rowKey: 'ob|pair-1',
    pairKey: 'pair-1',
    pairScore: 95,
    spread: 0.04,
  },
} as const;
type FeedMethod = keyof typeof ROWS;
type Method = FeedMethod | 'evaluatePmScannerFuturesHedge';

function page(row: unknown) {
  return {
    status: 'ok',
    snapshotGeneratedAtMs: 1,
    snapshotExpiresAtMs: 2,
    total: 1,
    limit: 50,
    offset: 0,
    hasMore: false,
    items: [row],
  };
}

function rig() {
  const mocks = {
    ...Object.fromEntries(
      (Object.keys(ROWS) as FeedMethod[]).map((m) => [
        m,
        jest.fn<(...a: unknown[]) => Promise<unknown>>(async () => page(ROWS[m])),
      ]),
    ),
    evaluatePmScannerFuturesHedge: jest.fn<(...a: unknown[]) => Promise<unknown>>(
      async () => HEDGE_RESULT,
    ),
  } as Record<Method, jest.Mock<(...a: unknown[]) => Promise<unknown>>>;
  return { mocks, client: mocks as unknown as Predictefy };
}

const FEEDS: Array<{
  sub: string;
  method: FeedMethod;
  args: string[];
  call: object;
  cell: string;
}> = [
  {
    sub: 'neg-risk',
    method: 'fetchPmScannerNegRisk',
    args: [
      '--strategy',
      'convert_no_to_yes',
      '--executable-only',
      '--min-worst-case-net-profit',
      '-0.5',
      '--limit',
      '500',
      '--offset',
      '10000',
      '--venue',
      'polymarket',
    ],
    call: {
      strategy: 'convert_no_to_yes',
      executableOnly: true,
      minWorstCaseNetProfit: -0.5,
      limit: 500,
      offset: 10_000,
      venue: 'polymarket',
    },
    cell: 'all_yes_complete_set',
  },
  {
    sub: 'logical',
    method: 'fetchPmScannerLogical',
    args: ['--min-pair-score', '85.5', '--venue', 'kalshi'],
    call: { minPairScore: 85.5, venue: 'kalshi' },
    cell: 'rel-1',
  },
  {
    sub: 'opposing-bids',
    method: 'fetchPmScannerOpposingBids',
    args: ['--min-pair-score', '80', '--executable-only'],
    call: { minPairScore: 80, executableOnly: true },
    cell: 'pair-1',
  },
];

const HEDGE_ARGS = [
  '--position-venue',
  'sxbet',
  '--contracts',
  '100',
  '--entry-price',
  '0.3',
  '--hedge-venue',
  'sxbet',
  '--quote-price',
  '0.5',
  '--mode',
  'equal_profit',
];

describe('pm-scanner Phase 3 feeds', () => {
  it.each(FEEDS)('$sub routes exactly the typed params', async ({ sub, method, args, call }) => {
    const { client, mocks } = rig();
    const { deps } = harness(client, { env: KEY });
    expect(await runCli(['pm-scanner', sub, ...args], deps)).toBe(0);
    expect(mocks[method].mock.calls).toStrictEqual([[call]]);
  });

  it.each(FEEDS)('$sub with no flags sends an empty param object', async ({ sub, method }) => {
    const { client, mocks } = rig();
    const { deps } = harness(client, { env: KEY });
    expect(await runCli(['pm-scanner', sub], deps)).toBe(0);
    expect(mocks[method].mock.calls).toStrictEqual([[{}]]);
  });

  it.each(FEEDS)('$sub prints label, asOf and legs with a paging footer', async ({ sub, cell }) => {
    const { client } = rig();
    const { deps, stdout } = harness(client, { env: KEY });
    expect(await runCli(['pm-scanner', sub], deps)).toBe(0);
    const out = stdout.join('');
    expect(out).toContain(cell);
    expect(out).toContain('indicative price discrepancy');
    expect(out).toContain(ASOF);
    expect(out).toContain('polymarket buy yes@0.45');
    expect(out).toMatch(/1 of 1/);
  });

  it.each(FEEDS)('$sub prints the API bytes unchanged under --json', async ({ sub }) => {
    const raw = '{ "status": "ok", "items": [] }';
    const { client } = rig();
    const { deps, stdout, stderr } = harness(client, { env: KEY, takeEnvelope: () => raw });
    expect(await runCli(['pm-scanner', sub, '--json'], deps)).toBe(0);
    expect(stdout.join('')).toBe(raw);
    expect(stderr.join('')).toBe('');
  });

  it('names the Phase 3 filters, not fixture filters, at the offset cap', async () => {
    const { client, mocks } = rig();
    mocks.fetchPmScannerLogical.mockResolvedValueOnce({
      ...page(ROWS.fetchPmScannerLogical),
      offset: 10_000,
      hasMore: true,
    });
    const { deps, stdout } = harness(client, { env: KEY });
    expect(await runCli(['pm-scanner', 'logical'], deps)).toBe(0);
    const out = stdout.join('');
    expect(out).not.toContain('--offset 10050');
    expect(out).toContain('--min-pair-score');
    expect(out).not.toContain('--fixture-id');
  });

  it.each([
    {
      sub: 'neg-risk',
      method: 'fetchPmScannerNegRisk',
      has: '--strategy',
      not: '--min-pair-score',
    },
    { sub: 'logical', method: 'fetchPmScannerLogical', has: '--min-pair-score', not: '--strategy' },
    {
      sub: 'opposing-bids',
      method: 'fetchPmScannerOpposingBids',
      has: '--min-pair-score',
      not: '--strategy',
    },
  ] as const)('$sub suggests only its own filters at the offset cap', async (c) => {
    const { client, mocks } = rig();
    mocks[c.method].mockResolvedValueOnce({
      ...page(ROWS[c.method]),
      offset: 10_000,
      hasMore: true,
    });
    const { deps, stdout } = harness(client, { env: KEY });
    expect(await runCli(['pm-scanner', c.sub], deps)).toBe(0);
    const out = stdout.join('');
    expect(out).toContain(c.has);
    expect(out).not.toContain(c.not);
  });
});

describe('pm-scanner futures-hedge', () => {
  it('sends the minimal body with identity unverified by default', async () => {
    const { client, mocks } = rig();
    const { deps } = harness(client, { env: KEY });
    expect(await runCli(['pm-scanner', 'futures-hedge', ...HEDGE_ARGS], deps)).toBe(0);
    expect(mocks.evaluatePmScannerFuturesHedge.mock.calls).toStrictEqual([
      [
        {
          position: { venue: 'sxbet', contracts: 100, entryPrice: 0.3 },
          hedge: { venue: 'sxbet', quotePrice: 0.5 },
          complementaryIdentityVerified: false,
          mode: 'equal_profit',
        },
      ],
    ]);
  });

  it('maps every flag onto the typed request', async () => {
    const { client, mocks } = rig();
    const { deps } = harness(client, { env: KEY });
    const args = [
      '--position-venue',
      'kalshi',
      '--contracts',
      '10',
      '--entry-price',
      '0.2',
      '--fees-paid-usd',
      '0.5',
      '--cost-basis-includes-fees',
      '--hedge-venue',
      'polymarket',
      '--ask-levels',
      '[{"price":0.6,"size":50},{"price":0.61,"size":5}]',
      '--live-book',
      '--synthetic',
      '--book-age-ms',
      '100',
      '--max-book-age-ms',
      '60000',
      '--max-contracts',
      '500',
      '--fee-category',
      'politics',
      '--per-market-rate',
      '0.02',
      '--book-kind',
      'clob',
      '--identity-verified',
      '--mode',
      'custom',
      '--custom-contracts',
      '0',
    ];
    expect(await runCli(['pm-scanner', 'futures-hedge', ...args], deps)).toBe(0);
    expect(mocks.evaluatePmScannerFuturesHedge.mock.calls).toStrictEqual([
      [
        {
          position: {
            venue: 'kalshi',
            contracts: 10,
            entryPrice: 0.2,
            feesPaidUsd: 0.5,
            costBasisIncludesFees: true,
          },
          hedge: {
            venue: 'polymarket',
            askLevels: [
              { price: 0.6, size: 50 },
              { price: 0.61, size: 5 },
            ],
            liveBook: true,
            synthetic: true,
            bookAgeMs: 100,
            maxBookAgeMs: 60_000,
            maxContracts: 500,
            feeMeta: { category: 'politics', perMarketRate: 0.02, bookKind: 'clob' },
          },
          complementaryIdentityVerified: true,
          mode: 'custom',
          customContracts: 0,
        },
      ],
    ]);
  });

  it('prints the sizing, scenarios and locked profit', async () => {
    const { client } = rig();
    const { deps, stdout } = harness(client, { env: KEY });
    expect(await runCli(['pm-scanner', 'futures-hedge', ...HEDGE_ARGS], deps)).toBe(0);
    const out = stdout.join('');
    expect(out).toContain('caller_hypothetical');
    expect(out).toContain('Locked profit');
    expect(out).toMatch(/Worst case PnL\s+20/);
    expect(out).toContain('2026-12-08T12:00:00.000Z');
  });

  it('prints an unlocked infeasible result honestly', async () => {
    const { client, mocks } = rig();
    mocks.evaluatePmScannerFuturesHedge.mockResolvedValueOnce({
      ...HEDGE_RESULT,
      mode: 'infeasible',
      hedgeContracts: null,
      hedgeCost: null,
      scenarios: null,
      lockedProfitUsd: null,
      reasons: ['quote_missing'],
    });
    const { deps, stdout } = harness(client, { env: KEY });
    expect(await runCli(['pm-scanner', 'futures-hedge', ...HEDGE_ARGS], deps)).toBe(0);
    const out = stdout.join('');
    expect(out).toContain('infeasible');
    expect(out).toMatch(/Locked profit\s+-/);
    expect(out).toContain('quote_missing');
  });

  it('prints the API bytes unchanged under --json', async () => {
    const raw = '{ "success": true, "data": {} }';
    const { client } = rig();
    const { deps, stdout } = harness(client, { env: KEY, takeEnvelope: () => raw });
    expect(await runCli(['pm-scanner', 'futures-hedge', ...HEDGE_ARGS, '--json'], deps)).toBe(0);
    expect(stdout.join('')).toBe(raw);
  });
});

describe('pm-scanner Phase 3 usage errors', () => {
  const hedge = (...extra: string[]) => ['futures-hedge', ...HEDGE_ARGS, ...extra];
  const without = (flag: string) => {
    const i = HEDGE_ARGS.indexOf(flag);
    return ['futures-hedge', ...HEDGE_ARGS.slice(0, i), ...HEDGE_ARGS.slice(i + 2)];
  };

  it.each([
    { args: ['neg-risk', '--limit', '0'], hint: 'positive integer' },
    { args: ['neg-risk', '--limit', '501'], hint: '500' },
    { args: ['logical', '--offset', '10001'], hint: '10000' },
    { args: ['neg-risk', '--strategy', 'bogus'], hint: '--strategy' },
    { args: ['neg-risk', '--min-worst-case-net-profit', '1e10'], hint: '1000000000' },
    { args: ['neg-risk', '--min-worst-case-net-profit', 'NaN'], hint: 'number' },
    { args: ['logical', '--min-pair-score', '79'], hint: '[80, 100]' },
    { args: ['opposing-bids', '--min-pair-score', '101'], hint: '[80, 100]' },
    { args: ['neg-risk', '--min-pair-score', '90'], hint: "unknown option '--min-pair-score'" },
    { args: ['logical', '--fixture-id', 'fx1'], hint: "unknown option '--fixture-id'" },
    { args: without('--position-venue'), hint: '--position-venue' },
    { args: without('--mode'), hint: '--mode' },
    { args: hedge('--contracts', '0'), hint: 'positive number' },
    { args: hedge('--entry-price', '1'), hint: '(0, 1)' },
    { args: hedge('--quote-price', '0'), hint: '(0, 1)' },
    { args: hedge('--quote-price', '1e308'), hint: '(0, 1)' },
    { args: hedge('--fees-paid-usd', '-1'), hint: 'non-negative number' },
    { args: hedge('--mode', 'max_profit'), hint: '--mode' },
    { args: hedge('--book-kind', 'pool'), hint: '--book-kind' },
    { args: hedge('--custom-contracts', '5'), hint: 'only with --mode custom' },
    {
      args: ['futures-hedge', ...HEDGE_ARGS.slice(0, -1), 'custom'],
      hint: '--custom-contracts is required',
    },
    { args: hedge('--custom-contracts', '1.5'), hint: 'non-negative integer' },
    { args: hedge('--ask-levels', 'not json'), hint: '--ask-levels must be valid JSON' },
    { args: hedge('--ask-levels', '{"price":0.5}'), hint: '--ask-levels' },
    { args: hedge('--ask-levels', '[null]'), hint: '--ask-levels' },
    { args: hedge('--ask-levels', '[{"price":0.5,"size":0}]'), hint: '--ask-levels' },
    { args: hedge('--ask-levels', '[{"price":1,"size":1}]'), hint: '--ask-levels' },
    { args: hedge('--ask-levels', '[{"price":0.5,"size":1,"x":1}]'), hint: '--ask-levels' },
    { args: hedge('--position-venue', ' '), hint: 'position-venue' },
    { args: hedge('--fee-category', ''), hint: '--fee-category must be 1..64' },
    { args: hedge('--fee-category', '   '), hint: '--fee-category must be 1..64' },
    { args: hedge('--fee-category', 'x'.repeat(65)), hint: '--fee-category must be 1..64' },
    { args: hedge('--venue', 'kalshi'), hint: '--position-venue and --hedge-venue' },
  ])('rejects $args before any SDK call', async ({ args, hint }) => {
    const { client, mocks } = rig();
    const { deps, stderr } = harness(client, { env: KEY });
    expect(await runCli(['pm-scanner', ...args], deps)).toBe(2);
    for (const mock of Object.values(mocks)) expect(mock).not.toHaveBeenCalled();
    expect(stderr.join('')).toContain(hint);
  });

  it('rejects more than 500 ask levels before any SDK call', async () => {
    const levels = JSON.stringify(Array(501).fill({ price: 0.5, size: 1 }));
    const { client, mocks } = rig();
    const { deps, stderr } = harness(client, { env: KEY });
    expect(await runCli(['pm-scanner', ...hedge('--ask-levels', levels)], deps)).toBe(2);
    expect(mocks.evaluatePmScannerFuturesHedge).not.toHaveBeenCalled();
    expect(stderr.join('')).toContain('500');
  });

  it('accepts a 64-character fee category and never echoes a rejected one', async () => {
    const { client, mocks } = rig();
    const { deps, stderr } = harness(client, { env: KEY });
    expect(await runCli(['pm-scanner', ...hedge('--fee-category', 'c'.repeat(64))], deps)).toBe(0);
    expect(mocks.evaluatePmScannerFuturesHedge.mock.calls[0]![0]).toMatchObject({
      hedge: { feeMeta: { category: 'c'.repeat(64) } },
    });
    expect(await runCli(['pm-scanner', ...hedge('--fee-category', 'q'.repeat(65))], deps)).toBe(2);
    expect(stderr.join('')).not.toContain('q'.repeat(65));
  });

  it('never echoes position values in a usage error', async () => {
    const { client } = rig();
    const { deps, stderr } = harness(client, { env: KEY });
    expect(await runCli(['pm-scanner', ...hedge('--entry-price', '0.987654')], deps)).toBe(0);
    expect(
      await runCli(['pm-scanner', ...hedge('--ask-levels', '[{"price":0.987654}]')], deps),
    ).toBe(2);
    expect(stderr.join('')).not.toContain('0.987654');
  });
});
