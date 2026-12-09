// offset-clamp.test.ts - verify every MCP tool handler that accepts `offset`
// clamps negative, fractional, and over-cap values at the wire.
import { afterEach, describe, expect, it } from '@jest/globals';
import type { PageOf, UnifiedEvent } from '@predictefy/sdk';
import { callTool, connect, ok, parseUrl, type Rig } from './helpers.js';
import { MAX_OFFSET } from '../src/guardrails.js';
import { optionsFromEnv } from '../src/server.js';
import { eventsPayload } from '../src/tool-shared.js';

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

type OffsetToolCase = {
  label: string;
  tool: string;
  args: Record<string, unknown>;
  extra?: Record<string, unknown>;
  omittedOffset?: string | null;
};

const OFFSET_TOOL_CASES: OffsetToolCase[] = [
  { label: 'search_markets', tool: 'search_markets', args: {} },
  { label: 'screen_markets', tool: 'screen_markets', args: {} },
  {
    label: 'search_markets (local filter walk)',
    tool: 'search_markets',
    args: { priceChange1m: { outcome: 'yes', min: 0.05 } },
    omittedOffset: '0',
  },
  { label: 'get_events', tool: 'get_events', args: {} },
  {
    label: 'get_catalog_metadata (kind=markets)',
    tool: 'get_catalog_metadata',
    args: { kind: 'markets' },
  },
  {
    label: 'get_catalog_metadata (kind=events)',
    tool: 'get_catalog_metadata',
    args: { kind: 'events' },
  },
  {
    label: 'get_catalog_metadata (kind=series)',
    tool: 'get_catalog_metadata',
    args: { kind: 'series' },
  },
  {
    label: 'get_matches (scope=market)',
    tool: 'get_matches',
    args: { scope: 'market', marketId: 'polymarket:mk-1' },
  },
  {
    label: 'get_matches (scope=event)',
    tool: 'get_matches',
    args: { scope: 'event', eventId: 'polymarket:ev-1' },
  },
  {
    label: 'get_matches (scope=related)',
    tool: 'get_matches',
    args: { scope: 'related', marketId: 'polymarket:mk-1' },
  },
  {
    label: 'get_matched_markets',
    tool: 'get_matched_markets',
    args: {},
  },
  {
    label: 'compare_market_prices (kind=venues)',
    tool: 'compare_market_prices',
    args: { kind: 'venues', marketId: 'polymarket:mk-1' },
  },
  {
    label: 'compare_market_prices (kind=hedges)',
    tool: 'compare_market_prices',
    args: { kind: 'hedges', marketId: 'polymarket:mk-1' },
  },
  {
    label: 'get_clusters (kind=canonical)',
    tool: 'get_clusters',
    args: { kind: 'canonical' },
  },
  {
    label: 'get_clusters (kind=market)',
    tool: 'get_clusters',
    args: { kind: 'market', marketId: 'polymarket:mk-1' },
  },
  {
    label: 'get_clusters (kind=event)',
    tool: 'get_clusters',
    args: { kind: 'event', eventId: 'polymarket:ev-1' },
  },
  {
    label: 'get_discrepancies',
    tool: 'get_discrepancies',
    args: {},
  },
  {
    label: 'get_arbitrage',
    tool: 'get_arbitrage',
    args: {},
    extra: { page: { hasMore: false } },
  },
];

describe('MCP tool handlers clamp offset at the wire', () => {
  describe.each(OFFSET_TOOL_CASES)('$label', ({ tool, args, extra, omittedOffset = null }) => {
    it.each([
      { requested: -5, expected: '0' },
      { requested: 0, expected: '0' },
      { requested: 42.9, expected: '42' },
      { requested: MAX_OFFSET, expected: String(MAX_OFFSET) },
      { requested: MAX_OFFSET + 1, expected: String(MAX_OFFSET) },
      { requested: 999_999, expected: String(MAX_OFFSET) },
    ])('clamps offset=$requested to $expected', async ({ requested, expected }) => {
      rig = await connect([ok([], extra)], { enableTrade: false });
      const { isError } = await callTool(rig.client, tool, { ...args, offset: requested });
      expect(isError).toBe(false);
      expect(rig.calls).toHaveLength(1);
      expect(parseUrl(rig.calls[0]!.url).params.get('offset')).toBe(expected);
    });

    it('uses the default offset behavior when undefined', async () => {
      rig = await connect([ok([], extra)], { enableTrade: false });
      const { isError } = await callTool(rig.client, tool, args);
      expect(isError).toBe(false);
      expect(rig.calls).toHaveLength(1);
      expect(parseUrl(rig.calls[0]!.url).params.get('offset')).toBe(omittedOffset);
    });
  });

  it('get_arbitrage omits offset when cursor is provided', async () => {
    rig = await connect([ok([], { page: { hasMore: false } })], { enableTrade: false });
    const { isError } = await callTool(rig.client, 'get_arbitrage', {
      cursor: 'cur-1',
      offset: 999_999,
    });
    expect(isError).toBe(false);
    expect(parseUrl(rig.calls[0]!.url).params.has('offset')).toBe(false);
  });

  it('get_events and get_catalog_metadata (kind=events) honor apiMaxOffset when configured', async () => {
    for (const [tool, baseArgs] of [
      ['get_events', {}],
      ['get_catalog_metadata', { kind: 'events' }],
    ] as const) {
      rig = await connect([ok([])], { enableTrade: false, apiMaxOffset: 20_000 });
      const { isError } = await callTool(rig.client, tool, { ...baseArgs, offset: 25_000 });
      expect(isError).toBe(false);
      expect(parseUrl(rig.calls[0]!.url).params.get('offset')).toBe('20000');
      await rig.close();
      rig = undefined;
    }
  });

  it('eventsPayload offers replay without resumeOffset when upstream page.offset exceeds maxOffset', () => {
    const events = Array.from({ length: 8 }, (_, index) => ({
      id: `ev-${index}`,
      title: `Event ${index} ${'x'.repeat(8000)}`,
      sourceExchange: 'polymarket',
      markets: [],
    })) as unknown as PageOf<UnifiedEvent>;
    events.page = { limit: 8, offset: 20_000, total: 20_008, hasMore: false };

    const parsed = JSON.parse(eventsPayload(events, 20_000, false, { maxOffset: 10_000 })) as {
      page: { resumeOffset?: number; replayOffset?: number; replayLimit?: number };
    };
    expect(parsed.page.resumeOffset).toBeUndefined();
    expect(parsed.page.replayOffset).toBe(20_000);
    expect(parsed.page.replayLimit).toBeGreaterThan(0);
  });

  it('stops screen_markets local-filter walk cleanly at apiMaxOffset without repeating or exceeding cap', async () => {
    const cap = 1_000;
    const filterArgs = { priceChange1m: { outcome: 'yes', min: 0.5 }, limit: 10 };

    // Start at cap - 1: page 1 returns 1 non-matching row, advancing to cap; page 2 at cap
    // returns 2 rows (1 match), advancing nextOffset to cap + 2 > cap, so the walk stops.
    rig = await connect(
      [
        ok([{ marketId: 'm999', venue: 'polymarket', yes: { price: 0.5, priceChange1m: 0.01 } }], {
          page: { offset: 999, limit: 100, total: 1005, hasMore: true },
        }),
        ok(
          [
            { marketId: 'm1000', venue: 'polymarket', yes: { price: 0.5, priceChange1m: 0.01 } },
            { marketId: 'm1001', venue: 'polymarket', yes: { price: 0.5, priceChange1m: 0.9 } },
          ],
          { page: { offset: 1000, limit: 100, total: 1005, hasMore: true } },
        ),
      ],
      { enableTrade: false, apiMaxOffset: cap },
    );
    const nearCap = await callTool(rig.client, 'screen_markets', {
      ...filterArgs,
      offset: cap - 1,
    });
    expect(nearCap.isError).toBe(false);
    expect(rig.calls.map((c) => parseUrl(c.url).params.get('offset'))).toEqual(['999', '1000']);
    const nearPayload = nearCap.json as {
      data: Array<{ marketId: string }>;
      page: { hasMore?: boolean; resumeOffset?: number };
      meta: { localFilter: { pagesScanned: number; rowsScanned: number; exhausted: boolean } };
    };
    expect(nearPayload.data.map((m) => m.marketId)).toEqual(['m1001']);
    expect(nearPayload.meta.localFilter).toMatchObject({
      pagesScanned: 2,
      rowsScanned: 3,
      exhausted: false,
    });
    expect(nearPayload.page.hasMore).toBe(true);
    expect(nearPayload.page.resumeOffset).toBeUndefined();
    await rig.close();
    rig = undefined;

    // Start directly at cap: 1 nonempty page advances nextOffset past cap, so no 2nd fetch runs.
    rig = await connect(
      [
        ok(
          [
            { marketId: 'm1000', venue: 'polymarket', yes: { price: 0.5, priceChange1m: 0.01 } },
            { marketId: 'm1001', venue: 'polymarket', yes: { price: 0.5, priceChange1m: 0.9 } },
          ],
          { page: { offset: 1000, limit: 100, total: 1005, hasMore: true } },
        ),
      ],
      { enableTrade: false, apiMaxOffset: cap },
    );
    const atCap = await callTool(rig.client, 'screen_markets', {
      ...filterArgs,
      offset: cap,
    });
    expect(atCap.isError).toBe(false);
    expect(rig.calls.map((c) => parseUrl(c.url).params.get('offset'))).toEqual(['1000']);
    const atPayload = atCap.json as {
      data: Array<{ marketId: string }>;
      page: { hasMore?: boolean; resumeOffset?: number };
    };
    expect(atPayload.data.map((m) => m.marketId)).toEqual(['m1001']);
    expect(atPayload.page.hasMore).toBe(true);
    expect(atPayload.page.resumeOffset).toBeUndefined();
  });

  it('continues cursor walks past apiMaxOffset for get_events and get_catalog_metadata (kind=events)', async () => {
    for (const [tool, baseArgs] of [
      ['get_events', {}],
      ['get_catalog_metadata', { kind: 'events' }],
    ] as const) {
      // Fitting cursor page past apiMaxOffset preserves nextCursor and omits offset at the wire.
      rig = await connect(
        [
          ok(
            [{ id: 'ev-25000', title: 'Event 25000', sourceExchange: 'polymarket', markets: [] }],
            {
              page: {
                offset: 25_000,
                limit: 20,
                total: 30_000,
                hasMore: true,
                nextCursor: 'cur-2',
              },
              nextCursor: 'cur-2',
            },
          ),
        ],
        { enableTrade: false, apiMaxOffset: 10_000 },
      );
      const fitting = await callTool(rig.client, tool, { ...baseArgs, cursor: 'cur-1' });
      expect(fitting.isError).toBe(false);
      const fittingParams = parseUrl(rig.calls[0]!.url).params;
      expect(fittingParams.get('cursor')).toBe('cur-1');
      expect(fittingParams.has('offset')).toBe(false);
      const fittingJson = fitting.json as {
        page: { nextCursor?: string; offset?: number };
        nextCursor?: string;
      };
      expect(fittingJson.page.nextCursor).toBe('cur-2');
      if (tool === 'get_catalog_metadata') {
        expect(fittingJson.nextCursor).toBe('cur-2');
      }
      await rig.close();
      rig = undefined;

      // Oversized cursor page past apiMaxOffset drops rows with resumeCursor and no resumeOffset.
      const bigEvents = Array.from({ length: 8 }, (_, index) => ({
        id: `ev-${25_000 + index}`,
        title: `Event ${index} ${'x'.repeat(8000)}`,
        sourceExchange: 'polymarket',
        markets: [],
      }));
      rig = await connect(
        [
          ok(bigEvents, {
            page: { offset: 25_000, limit: 8, total: 30_000, hasMore: true, nextCursor: 'cur-2' },
            nextCursor: 'cur-2',
          }),
        ],
        { enableTrade: false, apiMaxOffset: 10_000 },
      );
      const oversized = await callTool(rig.client, tool, { ...baseArgs, cursor: 'cur-1' });
      expect(oversized.isError).toBe(false);
      const oversizedJson = oversized.json as {
        data: unknown[];
        truncated?: boolean;
        page: {
          hasMore?: boolean;
          resumeCursor?: string;
          resumeLimit?: number;
          resumeOffset?: number;
        };
      };
      expect(oversizedJson.truncated).toBe(true);
      expect(oversizedJson.page).toMatchObject({
        hasMore: true,
        resumeCursor: 'cur-1',
        resumeLimit: oversizedJson.data.length,
      });
      expect(oversizedJson.page.resumeOffset).toBeUndefined();
      await rig.close();
      rig = undefined;
    }
  });

  it.each([
    { setting: '20000', requested: 25_000, expected: '20000' },
    { setting: '1000', requested: 5_000, expected: '1000' },
  ])(
    'applies PREDICTEFY_API_MAX_OFFSET=$setting across all tools and schema descriptions',
    async ({ setting, requested, expected }) => {
      const envOptions = optionsFromEnv({ PREDICTEFY_API_MAX_OFFSET: setting });
      for (const { tool, args, extra } of OFFSET_TOOL_CASES) {
        rig = await connect([ok([], extra)], { enableTrade: false, ...envOptions });
        const { isError } = await callTool(rig.client, tool, { ...args, offset: requested });
        expect(isError).toBe(false);
        expect(rig.calls).toHaveLength(1);
        expect(parseUrl(rig.calls[0]!.url).params.get('offset')).toBe(expected);
        await rig.close();
        rig = undefined;
      }

      rig = await connect([], { enableTrade: false, ...envOptions });
      const { tools } = await rig.client.listTools();
      const offsetTools = new Set(OFFSET_TOOL_CASES.map((entry) => entry.tool));
      for (const name of offsetTools) {
        const listed = tools.find((t) => t.name === name);
        const offsetProp = listed?.inputSchema.properties?.offset as
          | { description?: string }
          | undefined;
        expect(offsetProp?.description).toContain(`server-side cap: ${expected}`);
      }
    },
  );
});
