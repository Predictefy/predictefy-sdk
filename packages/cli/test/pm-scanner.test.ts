// Board #79/#80: `predictefy pm-scanner <feed>` for the six /v1/pm-scanner/* reads. Pins the typed
// SDK params, the table rendering, --json passthrough, usage errors and the no-void-model rule.
import { describe, expect, it, jest } from '@jest/globals';
import type { Predictefy } from '@predictefy/sdk';
import { runCli } from '../src/index.js';
import { harness } from './helpers.js';

const KEY = { PREDICTEFY_API_KEY: 'pk_test' };
const ASOF = '2026-12-07T12:00:00.000Z';
const LADDER = {
  ladderKey: 'l1',
  fixtureId: 'fx1',
  marketType: 'total',
  period: 'full',
  lineTeamId: null,
  participantId: null,
  stat: null,
};
const LEG = {
  venue: 'kalshi',
  marketId: 'm1',
  marketPk: 'pk1',
  outcomeIndex: 0,
  purchasedSide: 'yes',
  tokenId: 't1',
  rule: { kind: 'over', line: 2.5 },
  price: 0.42,
  depth: 100,
  asOf: ASOF,
};
const ROWS = {
  fetchPmScannerArbitrage: {
    opportunityId: 'op1',
    kind: 'two_way',
    shape: null,
    outcomes: ['a', 'b'],
    line: null,
    period: null,
    matchScore: 91,
    fixtureId: 'fx1',
    lineTeamId: null,
    participantId: null,
    stat: null,
    venues: ['kalshi', 'polymarket'],
    executable: false,
    label: 'indicative price discrepancy',
    contracts: 10,
    netEdge: 0.031,
    roi: 0.02,
    asOf: ASOF,
    reasons: ['stale_ask'],
    assessment: null,
  },
  fetchPmScannerMiddles: {
    ...LADDER,
    rowKey: 'k1',
    classification: 'middle',
    isGuaranteed: false,
    label: 'indicative price discrepancy',
    contracts: 5,
    worstCasePayoff: -1,
    bestCasePayoff: 4,
    totalCapitalAtRisk: 10,
    effectiveHold: 0.1,
    doubleWinProfit: 4,
    middleRange: { from: 2, to: 3 },
    legs: [LEG],
    asOf: ASOF,
    expiresAtMs: 1,
  },
  fetchPmScannerPlusEv: {
    ...LADDER,
    rowKey: 'k2',
    selectionKey: 'over',
    target: LEG,
    contracts: 5,
    fairProbability: 0.5,
    winProbability: 0.5,
    evPerContract: 0.08,
    evTotal: 0.4,
    evRoi: 0.19,
    confidence: null,
    sourceVenues: ['polymarket'],
    label: 'indicative price discrepancy',
    asOf: ASOF,
    expiresAtMs: 1,
  },
  fetchPmScannerLowHold: {
    ...LADDER,
    rowKey: 'k3',
    classification: 'low_hold',
    isGuaranteed: false,
    label: 'indicative price discrepancy',
    contracts: 5,
    worstCasePayoff: -0.1,
    bestCasePayoff: 1,
    totalCapitalAtRisk: 10,
    effectiveHold: 0.01,
    doubleWinProfit: null,
    middleRange: null,
    legs: [LEG],
    asOf: ASOF,
    expiresAtMs: 1,
  },
  fetchPmScannerBestOdds: {
    ...LADDER,
    rowKey: 'k4',
    selectionKey: 'over',
    rank: 1,
    quote: LEG,
    expiresAtMs: 1,
  },
  fetchPmScannerLineMovements: {
    rowKey: 'k5',
    kind: 'mainLine',
    fixtureId: 'fx1',
    marketType: 'total',
    period: 'full',
    lineTeamId: null,
    line: null,
    selection: null,
    venue: null,
    marketId: null,
    outcomeId: null,
    priceBasis: null,
    from: 2.5,
    to: 3,
    fromTs: ASOF,
    toTs: ASOF,
    expiresAtMs: 1,
  },
} as const;
type Method = keyof typeof ROWS;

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
  const mocks = Object.fromEntries(
    (Object.keys(ROWS) as Method[]).map((m) => [
      m,
      jest.fn<(...a: unknown[]) => Promise<unknown>>(async () => page(ROWS[m])),
    ]),
  ) as Record<Method, jest.Mock<(...a: unknown[]) => Promise<unknown>>>;
  return { mocks, client: mocks as unknown as Predictefy };
}

const COMMANDS: Array<{ sub: string; method: Method; args: string[]; call: object; cell: string }> =
  [
    {
      sub: 'arbitrage',
      method: 'fetchPmScannerArbitrage',
      args: [
        '--kind',
        'two_way',
        '--fixture-id',
        'fx1',
        '--executable-only',
        '--min-net-edge',
        '0.01',
        '--min-roi',
        '0.02',
        '--limit',
        '10',
        '--offset',
        '5',
        '--venue',
        'kalshi',
      ],
      call: {
        kind: 'two_way',
        fixtureId: 'fx1',
        executableOnly: true,
        minNetEdge: 0.01,
        minRoi: 0.02,
        limit: 10,
        offset: 5,
        venue: 'kalshi',
      },
      cell: 'indicative price discrepancy',
    },
    {
      sub: 'middles',
      method: 'fetchPmScannerMiddles',
      args: [
        '--fixture-id',
        'fx1',
        '--market-type',
        'total',
        '--period',
        'full',
        '--stat',
        'goals',
        '--participant-id',
        'p1',
        '--guaranteed-only',
        '--classification',
        'middle',
        '--min-double-win-profit',
        '1.5',
      ],
      call: {
        fixtureId: 'fx1',
        marketType: 'total',
        period: 'full',
        stat: 'goals',
        participantId: 'p1',
        guaranteedOnly: true,
        classification: 'middle',
        minDoubleWinProfit: 1.5,
      },
      cell: 'k1',
    },
    {
      sub: 'plus-ev',
      method: 'fetchPmScannerPlusEv',
      args: ['--min-ev-roi', '0.05', '--min-confidence', '0.8', '--venue', 'polymarket'],
      call: { minEvRoi: 0.05, minConfidence: 0.8, venue: 'polymarket' },
      cell: 'k2',
    },
    {
      sub: 'low-hold',
      method: 'fetchPmScannerLowHold',
      args: ['--max-effective-hold', '0.02', '--classification', 'zero_hold'],
      call: { maxEffectiveHold: 0.02, classification: 'zero_hold' },
      cell: 'k3',
    },
    {
      sub: 'best-odds',
      method: 'fetchPmScannerBestOdds',
      args: ['--selection-key', 'over', '--max-rank', '1'],
      call: { selectionKey: 'over', maxRank: 1 },
      cell: 'k4',
    },
    {
      sub: 'line-movements',
      method: 'fetchPmScannerLineMovements',
      args: ['--kind', 'venuePrice', '--fixture-id', 'fx1'],
      call: { kind: 'venuePrice', fixtureId: 'fx1' },
      cell: 'k5',
    },
  ];

describe('pm-scanner commands', () => {
  it.each(COMMANDS)('$sub routes exactly the typed params', async ({ sub, method, args, call }) => {
    const { client, mocks } = rig();
    const { deps } = harness(client, { env: KEY });
    expect(await runCli(['pm-scanner', sub, ...args], deps)).toBe(0);
    expect(mocks[method].mock.calls).toStrictEqual([[call]]);
  });

  it.each(COMMANDS)('$sub with no flags sends an empty param object', async ({ sub, method }) => {
    const { client, mocks } = rig();
    const { deps } = harness(client, { env: KEY });
    expect(await runCli(['pm-scanner', sub], deps)).toBe(0);
    expect(mocks[method].mock.calls).toStrictEqual([[{}]]);
  });

  it.each(COMMANDS)('$sub prints a table with a paging footer', async ({ sub, cell }) => {
    const { client } = rig();
    const { deps, stdout } = harness(client, { env: KEY });
    expect(await runCli(['pm-scanner', sub], deps)).toBe(0);
    const out = stdout.join('');
    expect(out).toContain(cell);
    expect(out).toMatch(/1 of 1/);
  });

  it.each(COMMANDS)('$sub prints the API bytes unchanged under --json', async ({ sub }) => {
    const raw = '{ "status": "ok", "items": [] }';
    const { client } = rig();
    const { deps, stdout, stderr } = harness(client, { env: KEY, takeEnvelope: () => raw });
    expect(await runCli(['pm-scanner', sub, '--json'], deps)).toBe(0);
    expect(stdout.join('')).toBe(raw);
    expect(stderr.join('')).toBe('');
  });

  it.each(['middles', 'low-hold', 'plus-ev'])('%s renders asOf in its table', async (sub) => {
    const { client } = rig();
    const { deps, stdout } = harness(client, { env: KEY });
    expect(await runCli(['pm-scanner', sub], deps)).toBe(0);
    const out = stdout.join('');
    expect(out).toContain('As of');
    expect(out).toContain(ASOF);
  });

  it('labels plus-ev winProbability as fair prob/payoff, not win prob', async () => {
    const { client } = rig();
    const { deps, stdout } = harness(client, { env: KEY });
    expect(await runCli(['pm-scanner', 'plus-ev'], deps)).toBe(0);
    expect(stdout.join('')).toContain('Fair prob/payoff');
    expect(stdout.join('')).not.toContain('Win prob');
  });

  it.each<[string, boolean]>([
    ['middles', true],
    ['arbitrage', false],
  ])('%s at offset 10000 with hasMore: capped=%s', async (sub, capped) => {
    const { client, mocks } = rig();
    const method: Method = sub === 'middles' ? 'fetchPmScannerMiddles' : 'fetchPmScannerArbitrage';
    mocks[method].mockResolvedValueOnce({
      ...page(ROWS[method]),
      offset: 10_000,
      limit: 50,
      hasMore: true,
    });
    const { deps, stdout } = harness(client, { env: KEY });
    expect(await runCli(['pm-scanner', sub], deps)).toBe(0);
    const out = stdout.join('');
    if (capped) {
      expect(out).not.toContain('--offset 10050');
      expect(out).toContain('narrow filters');
    } else {
      expect(out).toContain('--offset 10050');
    }
  });

  it('prints an empty page honestly', async () => {
    const { client, mocks } = rig();
    mocks.fetchPmScannerBestOdds.mockResolvedValueOnce({ ...page(null), total: 0, items: [] });
    const { deps, stdout } = harness(client, { env: KEY });
    expect(await runCli(['pm-scanner', 'best-odds'], deps)).toBe(0);
    expect(stdout.join('')).toContain('(no results)');
  });
});

describe('pm-scanner usage errors', () => {
  it.each([
    { args: ['arbitrage', '--kind', 'bogus'], hint: '--kind' },
    { args: ['arbitrage', '--limit', '0'], hint: 'positive integer' },
    { args: ['arbitrage', '--limit', '201'], hint: '200' },
    { args: ['arbitrage', '--offset', '-1'], hint: 'offset' },
    { args: ['middles', '--offset', '10001'], hint: '10000' },
    { args: ['arbitrage', '--min-roi', 'abc'], hint: 'number' },
    { args: ['arbitrage', '--min-roi', 'Infinity'], hint: 'number' },
    { args: ['plus-ev', '--min-confidence', '2'], hint: '[0, 1]' },
    { args: ['best-odds', '--max-rank', '0'], hint: 'max-rank' },
    { args: ['best-odds', '--max-rank', '10001'], hint: 'max-rank' },
    { args: ['low-hold', '--classification', 'x'], hint: '--classification' },
    { args: ['middles', '--fixture-id', ' '], hint: 'fixture-id' },
    { args: ['line-movements', '--kind', 'x'], hint: '--kind' },
    {
      args: ['plus-ev', '--include-lfmp-void-model'],
      hint: "unknown option '--include-lfmp-void-model'",
    },
    { args: ['plus-ev', '--void-assumption', 'x'], hint: "unknown option '--void-assumption'" },
  ])('rejects $args before any SDK call', async ({ args, hint }) => {
    const { client, mocks } = rig();
    const { deps, stderr } = harness(client, { env: KEY });
    expect(await runCli(['pm-scanner', ...args], deps)).toBe(2);
    for (const mock of Object.values(mocks)) expect(mock).not.toHaveBeenCalled();
    expect(stderr.join('')).toContain(hint);
  });

  it('lists no void-model option in plus-ev help', async () => {
    const { client } = rig();
    const { deps, stdout } = harness(client, { env: KEY });
    await runCli(['pm-scanner', 'plus-ev', '--help'], deps);
    expect(stdout.join('')).not.toMatch(/void/i);
  });
});
