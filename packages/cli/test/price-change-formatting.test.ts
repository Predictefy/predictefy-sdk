import { describe, expect, it } from '@jest/globals';
import { formatHuman, formatMarket, formatOutcomesTable, formatTable } from '../src/output.js';
import { runCli } from '../src/index.js';
import { harness, mockSdk } from './helpers.js';

const MARKET_FIXTURE = {
  marketId: '0x4b7b4a2e5d9c1f8a7e3b2d1c0a9f8e7d6c5b4a32',
  title: 'Will Fed cut rates in September 2026?',
  sourceExchange: 'polymarket',
  status: 'active',
  volume24h: 500000.0,
  liquidity: 120000.0,
  outcomes: [
    {
      outcomeId: '0x4b7b4a2e5d9c1f8a7e3b2d1c0a9f8e7d6c5b4a32:0',
      label: 'Yes',
      side: 'yes',
      price: 0.65,
      priceChange1m: 0.01,
      priceChange5m: -0.02,
      priceChange15m: 0.03,
      priceChange1h: 0.05,
      priceChange6h: 0.08,
      priceChange24h: -0.12,
      priceChange7d: 0.2,
      priceChange30d: null,
      coverage: {
        mechanism: 'ws-lossless',
        tapeSince: '2026-08-01T00:00:00Z',
        effectiveIntervalMs: 1000,
        gaps24h: 0,
        lastGapAt: null,
      },
    },
    {
      outcomeId: '0x4b7b4a2e5d9c1f8a7e3b2d1c0a9f8e7d6c5b4a32:1',
      label: 'No',
      side: 'no',
      price: 0.35,
      priceChange1m: -0.01,
      priceChange5m: 0.02,
      priceChange15m: -0.03,
      priceChange1h: -0.05,
      priceChange6h: -0.08,
      priceChange24h: 0.12,
      priceChange7d: -0.2,
      priceChange30d: null,
      coverage: {
        mechanism: 'ws-lossless',
        tapeSince: '2026-08-01T00:00:00Z',
        effectiveIntervalMs: 1000,
        gaps24h: 0,
        lastGapAt: null,
      },
    },
  ],
};

describe('formatTable', () => {
  it('formats all 150,000 rows with aligned columns', () => {
    const rows = Array.from({ length: 150_000 }, (_, i) => [String(i), 'open']);
    const lines = formatTable(['id', 'status'], rows).split('\n');

    expect(lines).toHaveLength(150_003);
    expect(lines.slice(0, 3)).toEqual(['id      status', '------  ------', '0       open']);
    expect(lines.slice(-2)).toEqual(['149999  open', '']);
  });

  it('caps column widths at 42 while keeping long headers and truncating long cells', () => {
    const header = 'h'.repeat(43);
    const fullCell = 'x'.repeat(42);
    const longCell = 'y'.repeat(43);

    expect(
      formatTable(
        [header, 'status'],
        [
          ['id', fullCell],
          ['ok', longCell],
        ],
      ),
    ).toBe(
      [
        `${header}  status`,
        `${'-'.repeat(42)}  ${'-'.repeat(42)}`,
        `id${' '.repeat(42)}${fullCell}`,
        `ok${' '.repeat(42)}${'y'.repeat(41)}…`,
        '',
      ].join('\n'),
    );
  });

  it('preserves empty rows and missing cells', () => {
    expect(formatTable(['id', 'status'], [])).toBe('(no results)\n');
    expect(formatTable(['id', 'status'], [[], ['1'], ['2', 'open']])).toBe(
      'id  status\n--  ------\n\n1\n2   open\n',
    );
  });
});

describe('price change and coverage table formatting', () => {
  it('formats outcomes table with all 8 windows and coverage mechanism', () => {
    const table = formatOutcomesTable(MARKET_FIXTURE.outcomes);
    expect(table).toContain('Outcome');
    expect(table).toContain('Price');
    expect(table).toContain('1m');
    expect(table).toContain('5m');
    expect(table).toContain('15m');
    expect(table).toContain('1h');
    expect(table).toContain('6h');
    expect(table).toContain('24h');
    expect(table).toContain('7d');
    expect(table).toContain('30d');
    expect(table).toContain('Coverage');

    // Values for Yes outcome
    expect(table).toContain('Yes');
    expect(table).toContain('0.650');
    expect(table).toContain('+0.010');
    expect(table).toContain('-0.020');
    expect(table).toContain('+0.030');
    expect(table).toContain('+0.050');
    expect(table).toContain('+0.080');
    expect(table).toContain('-0.120');
    expect(table).toContain('+0.200');
    expect(table).toContain('ws-lossless');

    // Values for No outcome
    expect(table).toContain('No');
    expect(table).toContain('0.350');
    expect(table).toContain('-0.010');
    expect(table).toContain('+0.020');
    expect(table).toContain('-0.030');
    expect(table).toContain('-0.050');
    expect(table).toContain('-0.080');
    expect(table).toContain('+0.120');
    expect(table).toContain('-0.200');

    // Null 30d window rendered as dash
    expect(table).toContain('—');
  });

  it('formats single market with metadata and outcomes table', () => {
    const output = formatMarket(MARKET_FIXTURE);
    expect(output).toContain('marketId: 0x4b7b4a2e5d9c1f8a7e3b2d1c0a9f8e7d6c5b4a32');
    expect(output).toContain('title: Will Fed cut rates in September 2026?');
    expect(output).toContain('Outcomes:');
    expect(output).toContain('1m');
    expect(output).toContain('30d');
    expect(output).toContain('Coverage');
  });

  it('formats array of markets with outcomes tables', () => {
    const output = formatHuman([MARKET_FIXTURE]);
    expect(output).toContain('marketId: 0x4b7b4a2e5d9c1f8a7e3b2d1c0a9f8e7d6c5b4a32');
    expect(output).toContain('Outcomes:');
    expect(output).toContain('+0.010');
    expect(output).toContain('ws-lossless');
  });
});

describe('CLI market and screen output commands', () => {
  it('predictefy markets get prints the eight windows in a compact table plus coverage', async () => {
    const { client, exchange } = mockSdk();
    exchange.fetchMarket.mockResolvedValueOnce(MARKET_FIXTURE);
    const { deps, stdout } = harness(client);

    const code = await runCli(
      ['markets', 'get', '0x4b7b4a2e5d9c1f8a7e3b2d1c0a9f8e7d6c5b4a32'],
      deps,
    );
    expect(code).toBe(0);
    const text = stdout.join('');
    expect(text).toContain('Will Fed cut rates in September 2026?');
    expect(text).toContain('Outcomes:');
    expect(text).toContain('Outcome');
    expect(text).toContain('1m');
    expect(text).toContain('5m');
    expect(text).toContain('15m');
    expect(text).toContain('1h');
    expect(text).toContain('6h');
    expect(text).toContain('24h');
    expect(text).toContain('7d');
    expect(text).toContain('30d');
    expect(text).toContain('Coverage');
    expect(text).toContain('+0.010');
    expect(text).toContain('-0.020');
    expect(text).toContain('ws-lossless');
  });

  it('predictefy screen prints the eight windows and coverage', async () => {
    const { client, exchange } = mockSdk();
    exchange.fetchMarkets.mockResolvedValueOnce([MARKET_FIXTURE]);
    const { deps, stdout } = harness(client);

    const code = await runCli(['screen', 'fed'], deps);
    expect(code).toBe(0);
    const text = stdout.join('');
    expect(text).toContain('Will Fed cut rates in September 2026?');
    expect(text).toContain('Outcomes:');
    expect(text).toContain('1m');
    expect(text).toContain('30d');
    expect(text).toContain('Coverage');
    expect(text).toContain('ws-lossless');
  });

  it('predictefy markets screen prints the eight windows and coverage', async () => {
    const { client, exchange } = mockSdk();
    exchange.fetchMarkets.mockResolvedValueOnce([MARKET_FIXTURE]);
    const { deps, stdout } = harness(client);

    const code = await runCli(['markets', 'screen', 'fed'], deps);
    expect(code).toBe(0);
    const text = stdout.join('');
    expect(text).toContain('Will Fed cut rates in September 2026?');
    expect(text).toContain('Outcomes:');
    expect(text).toContain('1m');
    expect(text).toContain('30d');
    expect(text).toContain('Coverage');
  });
});

describe('human credential redaction', () => {
  it('masks sensitive fields before truncating a cell in a table or record', () => {
    const key = 'opaque-' + 's'.repeat(60);
    const row = { apiKey: key, details: [{ private_key: key, tokenId: 'public-id' }] };
    for (const text of [
      formatHuman(row),
      formatHuman([row]),
      formatMarket({ ...row, outcomes: [] }),
      formatTable(['Authorization'], [[key]]),
    ]) {
      expect(text).not.toContain('opaque-');
      expect(text).toContain('[redacted]');
    }
    expect(formatHuman(row)).toContain('public-id');
    expect(row.apiKey).toBe(key);
  });

  it('never prints a truncated configured key echoed in a response value', async () => {
    const { client, top } = mockSdk();
    const key = 'pk_live_' + 's'.repeat(32);
    top.fetchVenueMetrics.mockResolvedValueOnce([{ message: 'echo ' + key }]);
    const { deps, stdout } = harness(client, { env: { PREDICTEFY_API_KEY: key } });
    expect(await runCli(['venues', 'metrics'], deps)).toBe(0);
    expect(stdout.join('')).not.toContain('pk_live_');
    expect(stdout.join('')).toContain('[redacted]');
  });
});
