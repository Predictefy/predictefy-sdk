import { afterEach, describe, expect, it } from '@jest/globals';
import { callTool, connect, ok, parseUrl, type Rig } from './helpers.js';

const AFTER = '2026-10-05T00:00:00.000Z';
const BEFORE = '2026-10-07T00:00:00.000Z';
const WINDOW = { closeAfter: AFTER, closeBefore: BEFORE };
const MARKET = { marketId: 'inside', resolutionDate: '2026-10-06T00:00:00.000Z' };
let rig: Rig | undefined;

afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

// 2026-10-10: Exercise tool dispatch through the real SDK response validator.
describe.each<[string, Record<string, string>, string]>([
  ['search_markets', {}, 'fetchMarkets'],
  ['screen_markets', {}, 'fetchMarkets'],
  ['get_events', {}, 'fetchEvents'],
  ['get_catalog_metadata', { kind: 'markets' }, 'fetchMarkets'],
  ['get_catalog_metadata', { kind: 'events' }, 'fetchEvents'],
])('%s %j close-bound echoes', (tool, extra, verb) => {
  const data = verb === 'fetchEvents' ? [{ id: 'event-inside', markets: [MARKET] }] : [MARKET];

  // 2026-10-11 (API close-bound echo, round 5): Tool calls must reject unrequested bounds too.
  it.each<[string, Record<string, string>, Record<string, unknown>, string]>([
    ['after only with both echoes', { closeAfter: AFTER }, WINDOW, 'closeBefore'],
    ['before only with both echoes', { closeBefore: BEFORE }, WINDOW, 'closeAfter'],
    ['unbounded with after echo', {}, { closeAfter: AFTER }, 'closeAfter'],
    ['unbounded with before echo', {}, { closeBefore: BEFORE }, 'closeBefore'],
  ])('refuses unexpected echo: %s', async (_name, bounds, meta, field) => {
    rig = await connect([ok(data, { meta })]);
    const result = await callTool(rig.client, tool, { ...extra, ...bounds });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('CLOSE_BOUNDS_IGNORED');
    expect(result.text).toContain(`meta.${field}`);
    expect(result.text).toMatch(/unexpected.*echo/i);
    expect(result.json ?? {}).not.toHaveProperty('data');
    expect(result.text).not.toContain(MARKET.marketId);
    expect(rig.calls).toHaveLength(1);
  });

  it.each([{ closeAfter: AFTER }, {}])(
    'refuses an unexpected echo on a continuation page for %j',
    async (bounds) => {
      rig = await connect([
        ok(data, { meta: bounds, nextCursor: 'next' }),
        ok(data, { meta: { ...bounds, closeBefore: BEFORE } }),
      ]);
      expect((await callTool(rig.client, tool, { ...extra, ...bounds })).isError).toBe(false);
      const continuation =
        tool === 'search_markets' || tool === 'screen_markets' ? { offset: 1 } : { cursor: 'next' };
      const result = await callTool(rig.client, tool, { ...extra, ...bounds, ...continuation });
      expect(result.isError).toBe(true);
      expect(result.text).toContain('CLOSE_BOUNDS_IGNORED');
      expect(result.text).toContain('meta.closeBefore');
      expect(result.text).toMatch(/unexpected.*echo/i);
      expect(result.json ?? {}).not.toHaveProperty('data');
      expect(rig.calls).toHaveLength(2);
      expect(parseUrl(rig.calls[1]!.url).params.get('closeBefore')).toBeNull();
    },
  );

  it.each<[string, Record<string, string>, string]>([
    ['after only', { closeAfter: AFTER }, 'closeAfter'],
    ['before only', { closeBefore: BEFORE }, 'closeBefore'],
    ['both bounds', WINDOW, 'closeAfter'],
  ])('refuses matching rows for %s without an echo', async (_name, bounds, field) => {
    rig = await connect([ok(data)]);
    const result = await callTool(rig.client, tool, { ...extra, ...bounds });
    expect(rig.calls).toHaveLength(1);
    expect(result.isError).toBe(true);
    expect(result.text).toContain('CLOSE_BOUNDS_IGNORED');
    expect(result.text).toContain(`meta.${field}`);
    expect(result.text).toMatch(/echo/i);
    expect(result.json ?? {}).not.toHaveProperty('data');
  });

  it.each<[string, Record<string, string>, string]>([
    ['after only', { closeAfter: AFTER }, 'closeAfter'],
    ['before only', { closeBefore: BEFORE }, 'closeBefore'],
    ['both bounds', WINDOW, 'closeAfter'],
  ])('refuses an empty page for %s without an echo', async (_name, bounds, field) => {
    rig = await connect([ok([], { meta: { asOf: null } })]);
    const result = await callTool(rig.client, tool, { ...extra, ...bounds });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('CLOSE_BOUNDS_IGNORED');
    expect(result.text).toContain(`meta.${field}`);
    expect(result.text).toMatch(/echo/i);
  });

  it.each<[string, Record<string, string>, string]>([
    ['partial', { closeAfter: AFTER }, 'closeBefore'],
    ['missing after', { closeBefore: BEFORE }, 'closeAfter'],
    ['mismatched', { ...WINDOW, closeAfter: BEFORE }, 'closeAfter'],
    ['mismatched before', { ...WINDOW, closeBefore: AFTER }, 'closeBefore'],
  ])('refuses a %s echo', async (_name, meta, field) => {
    rig = await connect([ok(data, { meta })]);
    const result = await callTool(rig.client, tool, { ...extra, ...WINDOW });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('CLOSE_BOUNDS_IGNORED');
    expect(result.text).toContain(`meta.${field}`);
  });

  it('accepts and exposes normalized echoes from a supporting server', async () => {
    rig = await connect([ok(data, { meta: WINDOW })]);
    const result = await callTool(rig.client, tool, {
      ...extra,
      closeAfter: '2026-10-05',
      closeBefore: '2026-10-07T01:00:00+01:00',
    });
    expect(result.isError).toBe(false);
    expect(result.json).toMatchObject({ meta: WINDOW });
    expect(parseUrl(rig.calls[0]!.url).path).toBe(`/api/router/${verb}`);
  });

  it('accepts an empty bounded page with an echo', async () => {
    rig = await connect([ok([], { meta: WINDOW })]);
    const result = await callTool(rig.client, tool, { ...extra, ...WINDOW });
    expect(result.isError).toBe(false);
    expect(result.json).toMatchObject({ meta: WINDOW });
  });

  it('accepts an unbounded page without an echo', async () => {
    rig = await connect([ok(data)]);
    expect((await callTool(rig.client, tool, extra)).isError).toBe(false);
  });

  it('refuses a continuation page that loses its echo', async () => {
    rig = await connect([ok(data, { meta: WINDOW, nextCursor: 'next' }), ok(data)]);
    const first = await callTool(rig.client, tool, { ...extra, ...WINDOW });
    expect(first.isError).toBe(false);
    const continuation =
      tool === 'search_markets' || tool === 'screen_markets' ? { offset: 1 } : { cursor: 'next' };
    const next = await callTool(rig.client, tool, { ...extra, ...WINDOW, ...continuation });
    expect(rig.calls).toHaveLength(2);
    expect(Object.fromEntries(parseUrl(rig.calls[1]!.url).params)).toMatchObject(
      'offset' in continuation ? { offset: '1' } : { cursor: 'next' },
    );
    expect(next.isError).toBe(true);
    expect(next.text).toContain('CLOSE_BOUNDS_IGNORED');
    expect(next.text).toContain('meta.closeAfter');
  });
});
