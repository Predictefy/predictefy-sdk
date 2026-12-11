// Board #79/#80: the six read-only Phase 1/2 pm_scanner_* tools over /v1/pm-scanner/*. Exercised through a
// real MCP client with an injected fetch, so routing, query shape and the void-model rule are
// pinned at the SDK boundary.
import { afterEach, describe, expect, it } from '@jest/globals';
import { MAX_RESPONSE_BYTES } from '../src/guardrails.js';
import { callTool, connect as connectServer, jsonResponse, parseUrl, type Rig } from './helpers.js';

const connect = (queue: Parameters<typeof connectServer>[0] = []) =>
  connectServer(queue, { enableTrade: false });

const TOOLS = [
  { name: 'pm_scanner_arbitrage', path: '/v1/pm-scanner/arbitrage' },
  { name: 'pm_scanner_middles', path: '/v1/pm-scanner/middles' },
  { name: 'pm_scanner_plus_ev', path: '/v1/pm-scanner/plus-ev' },
  { name: 'pm_scanner_low_hold', path: '/v1/pm-scanner/low-hold' },
  { name: 'pm_scanner_best_odds', path: '/v1/pm-scanner/best-odds' },
  { name: 'pm_scanner_line_movements', path: '/v1/pm-scanner/line-movements' },
];

const PHASE3_TOOLS = [
  'pm_scanner_neg_risk',
  'pm_scanner_logical',
  'pm_scanner_opposing_bids',
  'pm_scanner_futures_hedge',
];

const ASOF = '2026-12-07T12:00:00.000Z';
const ROW = { rowKey: 'r1', asOf: ASOF };

function page(items: unknown[] = [], extra: Record<string, unknown> = {}) {
  return {
    status: 'ok',
    snapshotGeneratedAtMs: 1_700_000_000_000,
    snapshotExpiresAtMs: 1_700_000_060_000,
    total: items.length,
    limit: 50,
    offset: 0,
    hasMore: false,
    items,
    ...extra,
  };
}

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

describe('pm scanner tool surface', () => {
  it('registers exactly the ten tools, read-only and under 1024 characters', async () => {
    rig = await connect();
    const { tools } = await rig.client.listTools();
    const found = tools.filter((tool) => tool.name.startsWith('pm_scanner_'));
    // Board #81: the four Phase 3 tools are pinned in pm-scanner-phase3-tools.test.ts.
    expect(found.map((tool) => tool.name).sort()).toEqual(
      [...TOOLS.map((tool) => tool.name), ...PHASE3_TOOLS].sort(),
    );
    for (const tool of found) {
      expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      expect((tool.description ?? '').length).toBeLessThan(1024);
      expect(tool.description).toMatch(/(GET|POST) \/v1\/pm-scanner\//);
    }
    expect(rig.calls).toHaveLength(0);
  });

  it('never exposes a void-model flag on any tool', async () => {
    rig = await connect();
    const { tools } = await rig.client.listTools();
    for (const tool of tools.filter((t) => t.name.startsWith('pm_scanner_'))) {
      const text = JSON.stringify(tool);
      expect(text).not.toMatch(/includeLfmpVoidModel|voidAssumption/);
    }
  });

  it('plus_ev drops a smuggled void-model argument before the request', async () => {
    rig = await connect([jsonResponse(page())]);
    try {
      await callTool(rig.client, 'pm_scanner_plus_ev', {
        includeLfmpVoidModel: true,
        voidAssumption: 'x',
      });
    } catch {
      // A strict schema may reject the call outright; that also keeps the flag off the wire.
    }
    for (const call of rig.calls)
      expect(call.url).not.toMatch(/includeLfmpVoidModel|voidAssumption/);
  });
});

describe.each(TOOLS)('$name', ({ name, path }) => {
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
    expect(json.hasMore).toBe(false);
  });

  it('forwards paging and the shared venue filter', async () => {
    rig = await connect([jsonResponse(page())]);
    await callTool(rig.client, name, { limit: 20, offset: 40, venue: 'kalshi' });
    const { params } = parseUrl(rig.calls[0]!.url);
    expect(params.get('limit')).toBe('20');
    expect(params.get('offset')).toBe('40');
    expect(params.get('venue')).toBe('kalshi');
  });

  it('rejects an unknown venue before any request', async () => {
    rig = await connect();
    let failed = false;
    try {
      const result = await callTool(rig.client, name, { venue: 'not-a-venue' });
      failed = result.isError;
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
    expect(rig.calls).toHaveLength(0);
  });

  it('withholds nothing silently when the byte budget trims rows', async () => {
    const big = Array.from({ length: 200 }, (_, i) => ({
      rowKey: `r${i}`,
      asOf: ASOF,
      pad: 'x'.repeat(2000),
    }));
    rig = await connect([jsonResponse(page(big, { hasMore: true, limit: 200 }))]);
    const result = await callTool(rig.client, name, { limit: 200 });
    expect(Buffer.byteLength(result.text, 'utf8')).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
    const json = result.json as { truncated: boolean; returned: number; total: number };
    expect(json.truncated).toBe(true);
    expect(json.returned).toBeLessThan(200);
  });

  it('keeps the API total when a page is truncated under the byte budget', async () => {
    const big = Array.from({ length: 200 }, (_, i) => ({
      rowKey: `r${i}`,
      asOf: ASOF,
      pad: 'x'.repeat(2000),
    }));
    rig = await connect([jsonResponse(page(big, { total: 5000, hasMore: true, limit: 200 }))]);
    const json = (await callTool(rig.client, name, { limit: 200 })).json as {
      truncated: boolean;
      returned: number;
      total: number;
    };
    expect(json.truncated).toBe(true);
    expect(json.returned).toBeLessThan(200);
    expect(json.total).toBe(5000);
  });

  it('never suggests an offset past the cap on a capped feed', async () => {
    rig = await connect([
      jsonResponse(page([ROW], { total: 20_000, offset: 10_000, limit: 1, hasMore: true })),
    ]);
    const json = (await callTool(rig.client, name, { offset: 10_000, limit: 1 })).json as {
      nextOffset?: null;
      pagingNote?: string;
    };
    if (name === 'pm_scanner_arbitrage') {
      expect(json.pagingNote).toBeUndefined();
    } else {
      expect(json.nextOffset).toBeNull();
      expect(json.pagingNote).toMatch(/narrow/);
    }
  });

  it('surfaces a 503 unavailable page as a tool error', async () => {
    rig = await connect([
      jsonResponse(
        page([], { status: 'unavailable', snapshotGeneratedAtMs: null, snapshotExpiresAtMs: null }),
        { status: 503 },
      ),
    ]);
    const result = await callTool(rig.client, name, {});
    expect(result.isError).toBe(true);
  });
});

describe('pm scanner filters', () => {
  it('arbitrage forwards kind, fixtureId, executableOnly and decimal minimums', async () => {
    rig = await connect([jsonResponse(page())]);
    await callTool(rig.client, 'pm_scanner_arbitrage', {
      kind: 'two_way',
      fixtureId: 'fx1',
      executableOnly: true,
      minNetEdge: 0.0000001,
      minRoi: 0.02,
    });
    const { params } = parseUrl(rig.calls[0]!.url);
    expect(params.get('kind')).toBe('two_way');
    expect(params.get('fixtureId')).toBe('fx1');
    expect(params.get('executableOnly')).toBe('true');
    expect(params.get('minNetEdge')).toBe('0.0000001');
    expect(params.get('minRoi')).toBe('0.02');
  });

  it('middles forwards its ladder filters', async () => {
    rig = await connect([jsonResponse(page())]);
    await callTool(rig.client, 'pm_scanner_middles', {
      fixtureId: 'fx1',
      marketType: 'total',
      period: 'full',
      stat: 'goals',
      participantId: 'p1',
      guaranteedOnly: true,
      classification: 'middle',
      minDoubleWinProfit: 1.5,
    });
    const { params } = parseUrl(rig.calls[0]!.url);
    expect(Object.fromEntries(params)).toEqual({
      fixtureId: 'fx1',
      marketType: 'total',
      period: 'full',
      stat: 'goals',
      participantId: 'p1',
      guaranteedOnly: 'true',
      classification: 'middle',
      minDoubleWinProfit: '1.5',
    });
  });

  it('plus_ev forwards minEvRoi and minConfidence', async () => {
    rig = await connect([jsonResponse(page())]);
    await callTool(rig.client, 'pm_scanner_plus_ev', { minEvRoi: 0.05, minConfidence: 0.8 });
    const { params } = parseUrl(rig.calls[0]!.url);
    expect(params.get('minEvRoi')).toBe('0.05');
    expect(params.get('minConfidence')).toBe('0.8');
  });

  it('low_hold forwards maxEffectiveHold and classification', async () => {
    rig = await connect([jsonResponse(page())]);
    await callTool(rig.client, 'pm_scanner_low_hold', {
      maxEffectiveHold: 0.01,
      classification: 'zero_hold',
    });
    const { params } = parseUrl(rig.calls[0]!.url);
    expect(params.get('maxEffectiveHold')).toBe('0.01');
    expect(params.get('classification')).toBe('zero_hold');
  });

  it('best_odds forwards selectionKey and maxRank', async () => {
    rig = await connect([jsonResponse(page())]);
    await callTool(rig.client, 'pm_scanner_best_odds', { selectionKey: 'over', maxRank: 1 });
    const { params } = parseUrl(rig.calls[0]!.url);
    expect(params.get('selectionKey')).toBe('over');
    expect(params.get('maxRank')).toBe('1');
  });

  it('line_movements forwards kind', async () => {
    rig = await connect([jsonResponse(page())]);
    await callTool(rig.client, 'pm_scanner_line_movements', { kind: 'venuePrice' });
    expect(parseUrl(rig.calls[0]!.url).params.get('kind')).toBe('venuePrice');
  });

  it('rejects bad types and out-of-range numbers before any request', async () => {
    rig = await connect();
    for (const args of [
      { limit: 0 },
      { limit: 201 },
      { offset: -1 },
      { offset: 10_001 },
      { limit: 1.5 },
      { minConfidence: 2 },
      { kind: 'bogus' },
    ]) {
      let failed = false;
      try {
        failed = (await callTool(rig.client, 'pm_scanner_plus_ev', args)).isError;
      } catch {
        failed = true;
      }
      expect(failed).toBe(true);
    }
    expect(rig.calls).toHaveLength(0);
  });
});
