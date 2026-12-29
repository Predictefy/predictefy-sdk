// honest-surface.test.ts: the server never claims to be read-only while it can write, never drops
// an argument in silence, and keeps a usable time budget whatever the operator configures.
import { afterEach, describe, expect, it } from '@jest/globals';
import { callTool, connect, ok, type Rig } from './helpers.js';

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

describe('server title', () => {
  it.each([
    [{ readOnly: true, enableTrade: false }, 'Predictefy prediction-market data (read-only)', 0],
    [
      { readOnly: false, enableTrade: false },
      'Predictefy prediction-market data (trading off)',
      10,
    ],
    [{ readOnly: false, enableTrade: true }, 'Predictefy prediction-market data and trading', 16],
  ])('matches the tools of %j', async (options, title, writeTools) => {
    rig = await connect([], options);
    expect(rig.client.getServerVersion()?.title).toBe(title);
    const { tools } = await rig.client.listTools();
    expect(tools.filter((tool) => tool.annotations?.readOnlyHint !== true)).toHaveLength(
      writeTools,
    );
  });
});

describe('time budget', () => {
  it.each([3_000_000_000, Number.MAX_VALUE, Infinity])(
    'timeoutMs=%d does not time out at once',
    async (timeoutMs) => {
      rig = await connect([], {
        timeoutMs,
        // Slower than the 1 ms an oversized timer collapses to.
        fetch: async () => {
          await new Promise((resolve) => setTimeout(resolve, 50));
          return ok([{ slug: 'sports' }]);
        },
      });
      const { json, isError } = await callTool(rig.client, 'get_catalog_metadata', {
        kind: 'tags',
      });
      expect(isError).toBe(false);
      expect(json).toEqual({ data: [{ slug: 'sports' }] });
    },
  );
});

describe('get_platform_metadata kind=mappings', () => {
  const pairs = Array.from({ length: 101 }, (_, i) => ({ venue: 'kalshi', marketId: `m-${i}` }));

  it('reports the pairs it did not send', async () => {
    rig = await connect([ok([])]);
    const { json } = await callTool(rig.client, 'get_platform_metadata', {
      kind: 'mappings',
      pairs,
    });
    expect(JSON.parse(rig.calls[0]!.body!)).toEqual({ pairs: pairs.slice(0, 100) });
    expect(json).toMatchObject({ pairsCount: 100, pairsRequested: 101, truncatedInput: true });
  });

  it('marks nothing at the cap', async () => {
    rig = await connect([ok([])]);
    const { json } = await callTool(rig.client, 'get_platform_metadata', {
      kind: 'mappings',
      pairs: pairs.slice(0, 100),
    });
    expect(json).toEqual({ pairsCount: 100, data: [] });
  });
});

describe('get_discrepancies refuses arguments of the other mode', () => {
  it.each([
    [{ venues: 'kalshi,xo' }, 'venues'],
    [{ size: 50 }, 'size'],
    [{ clusterId: 'c-1', size: 50, category: 'sports' }, 'category'],
    [{ clusterId: 'c-1', size: 50, limit: 5, offset: 0 }, 'limit, offset'],
    [{ clusterId: 'c-1', size: 50, expand_markets: true }, 'expand_markets'],
    // A qualification always reads live books, so even live: false must not pass in silence.
    [{ clusterId: 'c-1', size: 50, live: false }, 'live'],
    [{ clusterId: 'c-1', size: 50, live: true }, 'live'],
  ])('%j', async (args, named) => {
    rig = await connect([ok([])]);
    const { text, isError } = await callTool(rig.client, 'get_discrepancies', args);
    expect(isError).toBe(true);
    expect(text).toContain(`does not support ${named}`);
    expect(rig.calls).toEqual([]);
  });
});
