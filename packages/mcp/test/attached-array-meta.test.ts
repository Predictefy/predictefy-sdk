// attached-array-meta.test.ts: verifies SDK arrays with attached `.meta` never lose
// metadata when serialized through capPayload, capCompleteSet, previewPayload, or MCP tools.
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it } from '@jest/globals';
import { MAX_RESPONSE_BYTES, capPayload, withAttachedArrayMeta } from '../src/guardrails.js';
import { capCompleteSet } from '../src/tool-shared.js';
import { callTool, connect, ok, type Rig } from './helpers.js';

const ARCHIVE_META = {
  count: 2,
  truncated: true,
  coverage: {
    from: '2026-08-08T10:00:00.000Z',
    to: '2026-08-08T11:00:00.000Z',
  },
  provenance: { source: 'archive' },
  reconstruction: 'snapshot-series',
  gapsInWindow: 2,
};

const BOOK = {
  bids: [{ price: 0.41, size: 3 }],
  asks: [{ price: 0.46, size: 5 }],
  timestamp: Date.parse('2026-08-08T10:00:00.000Z'),
  datetime: '2026-08-08T10:00:00.000Z',
  asOf: '2026-08-08T10:00:00.000Z',
  provenance: { source: 'archive' },
};

describe('withAttachedArrayMeta', () => {
  it('lifts plain-object .meta from an array onto extra without mutating inputs', () => {
    const arr = Object.assign([{ id: 1 }], { meta: ARCHIVE_META });
    const extra: Record<string, unknown> = { tool: 'get_orderbook' };
    const resolved = withAttachedArrayMeta(arr, extra);

    expect(resolved).toEqual({ tool: 'get_orderbook', meta: ARCHIVE_META });
    expect(extra).toEqual({ tool: 'get_orderbook' });
  });

  it('fills meta when extra explicitly sets meta: undefined', () => {
    const arr = Object.assign([{ id: 1 }], { meta: ARCHIVE_META });
    const resolved = withAttachedArrayMeta(arr, { meta: undefined, count: 1 });
    expect(resolved).toEqual({ meta: ARCHIVE_META, count: 1 });
  });

  it('merges plain-object extra.meta over attached .meta so explicit caller fields win', () => {
    const arr = Object.assign([{ id: 1 }], { meta: ARCHIVE_META });
    const resolved = withAttachedArrayMeta(arr, {
      meta: { count: 99, callerNote: 'override', provenance: undefined },
    });

    expect(resolved).toEqual({
      meta: {
        ...ARCHIVE_META,
        count: 99,
        callerNote: 'override',
      },
    });
  });

  it('keeps non-plain explicit extra.meta untouched', () => {
    const arr = Object.assign([{ id: 1 }], { meta: ARCHIVE_META });
    const extra = { meta: 'raw-caller-meta' };
    expect(withAttachedArrayMeta(arr, extra)).toBe(extra);
  });

  it('returns extra by reference for plain arrays without .meta and for non-arrays', () => {
    const extra = { keep: true };
    expect(withAttachedArrayMeta([1, 2, 3], extra)).toBe(extra);
    expect(withAttachedArrayMeta(null, extra)).toBe(extra);
    expect(withAttachedArrayMeta(undefined, extra)).toBe(extra);
    expect(withAttachedArrayMeta('text', extra)).toBe(extra);
    expect(withAttachedArrayMeta(42, extra)).toBe(extra);
    expect(withAttachedArrayMeta({ meta: ARCHIVE_META }, extra)).toBe(extra);
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['string', 'not-an-object'],
    ['number', 123],
    ['boolean', true],
    ['array', ['not', 'plain']],
    ['Date', new Date('2026-08-08T10:00:00.000Z')],
    ['RegExp', /archive/],
    ['Map', new Map([['a', 1]])],
    ['Set', new Set(['a'])],
  ])('ignores malformed non-plain attached .meta (%s) fail-closed', (_label, badMeta) => {
    const arr = Object.assign([{ id: 1 }], { meta: badMeta });
    const extra = { ok: true };
    expect(withAttachedArrayMeta(arr, extra)).toBe(extra);
    expect(() => capPayload(arr, extra)).not.toThrow();
    expect(JSON.parse(capPayload(arr, extra))).toEqual({ ok: true, data: [{ id: 1 }] });
  });

  it('handles adversarial boundary inputs: sparse arrays, null-proto meta, extreme floats, blank IDs, and __proto__ keys', () => {
    // Sparse array with null-prototype meta, blank IDs, and extreme floats.
    const sparse: Array<{ id: string; value: number } | undefined> = [];
    sparse[2] = { id: '', value: Number.NaN };
    sparse[4] = { id: '   ', value: Number.POSITIVE_INFINITY };
    const nullProtoMeta = Object.create(null) as Record<string, unknown>;
    nullProtoMeta.truncated = true;
    nullProtoMeta.extreme = Number.MAX_VALUE;
    nullProtoMeta.nanVal = Number.NaN;
    Object.assign(sparse, { meta: nullProtoMeta });

    const serialized = capPayload(sparse);
    const parsed = JSON.parse(serialized) as {
      meta: { truncated: boolean; extreme: number; nanVal: null };
      data: unknown[];
    };
    expect(parsed.meta).toEqual({ truncated: true, extreme: Number.MAX_VALUE, nanVal: null });
    expect(parsed.data).toEqual([
      null,
      null,
      { id: '', value: null },
      null,
      { id: '   ', value: null },
    ]);

    // Prototype-polluting key in parsed extra.meta must not pollute Object.prototype.
    const hostileExtraMeta = JSON.parse('{"__proto__":{"polluted":true},"tag":"safe"}') as Record<
      string,
      unknown
    >;
    const merged = withAttachedArrayMeta(Object.assign([], { meta: { truncated: true } }), {
      meta: hostileExtraMeta,
    });
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
    expect((merged.meta as { truncated?: boolean; tag?: string }).truncated).toBe(true);
    expect((merged.meta as { truncated?: boolean; tag?: string }).tag).toBe('safe');
  });

  it('ignores inherited meta properties not owned by the array instance', () => {
    const proto = Object.create(Array.prototype) as unknown[];
    Object.defineProperty(proto, 'meta', { value: ARCHIVE_META, configurable: true });
    const derived = Object.setPrototypeOf([1, 2], proto) as unknown[];
    const extra = { keep: 1 };
    expect(withAttachedArrayMeta(derived, extra)).toBe(extra);
  });

  it('preserves cross-realm plain .meta objects and rejects cross-realm non-plain .meta', () => {
    const crossRealmArray = runInNewContext(
      'Object.assign([{ id: "cr-1" }], { meta: { truncated: true, provenance: { source: "archive" } } })',
    ) as unknown[];
    const parsed = JSON.parse(capPayload(crossRealmArray)) as {
      meta: { truncated: boolean; provenance: { source: string } };
      data: Array<{ id: string }>;
    };
    expect(parsed).toEqual({
      meta: { truncated: true, provenance: { source: 'archive' } },
      data: [{ id: 'cr-1' }],
    });

    const crossRealmDateMeta = runInNewContext(
      'Object.assign([{ id: "cr-2" }], { meta: new Date("2026-08-08T10:00:00.000Z") })',
    ) as unknown[];
    expect(JSON.parse(capPayload(crossRealmDateMeta))).toEqual({ data: [{ id: 'cr-2' }] });
  });
});

describe('capPayload with attached array .meta', () => {
  it('preserves attached .meta on fitting arrays, including empty arrays', () => {
    const items = Object.assign([{ id: 's-1' }, { id: 's-2' }], { meta: ARCHIVE_META });
    const parsed = JSON.parse(capPayload(items)) as {
      meta: typeof ARCHIVE_META;
      truncated?: boolean;
      data: Array<{ id: string }>;
    };

    expect(parsed.meta).toEqual(ARCHIVE_META);
    expect(parsed.meta.truncated).toBe(true);
    expect(parsed.meta.provenance).toEqual({ source: 'archive' });
    expect(parsed.meta.coverage).toEqual(ARCHIVE_META.coverage);
    expect(parsed.truncated).toBeUndefined();
    expect(parsed.data).toEqual([{ id: 's-1' }, { id: 's-2' }]);

    const empty = Object.assign([], { meta: { ...ARCHIVE_META, count: 0, truncated: false } });
    const parsedEmpty = JSON.parse(capPayload(empty)) as {
      meta: typeof ARCHIVE_META;
      data: unknown[];
    };
    expect(parsedEmpty.meta.count).toBe(0);
    expect(parsedEmpty.meta.coverage).toEqual(ARCHIVE_META.coverage);
    expect(parsedEmpty.data).toEqual([]);
  });

  it('preserves attached .meta and keeps top-level truncated:true when byte-slicing', () => {
    const raw = Array.from({ length: 80 }, (_, index) => ({
      id: `snap-${index}`,
      pad: 'x'.repeat(300),
    }));
    const items = Object.assign(raw, { meta: ARCHIVE_META });
    const budget = 4_000;
    const out = capPayload(items, {}, budget);

    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(budget);
    const parsed = JSON.parse(out) as {
      meta: typeof ARCHIVE_META;
      truncated: boolean;
      truncatedNote: string;
      data: Array<{ id: string }>;
    };
    expect(parsed.truncated).toBe(true);
    expect(parsed.truncatedNote).toContain('80');
    expect(parsed.data.length).toBeGreaterThan(0);
    expect(parsed.data.length).toBeLessThan(80);
    expect(parsed.meta).toEqual(ARCHIVE_META);
    expect(parsed.meta.truncated).toBe(true);
    expect(parsed.meta.provenance).toEqual({ source: 'archive' });
    expect(parsed.meta.coverage).toEqual(ARCHIVE_META.coverage);
  });

  it('preserves attached .meta in the preview fallback when even one item exceeds the budget', () => {
    const items = Object.assign([{ id: 'huge', blob: 'y'.repeat(10_000) }], {
      meta: ARCHIVE_META,
    });
    const budget = 1_500;
    const out = capPayload(items, {}, budget);

    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(budget);
    const parsed = JSON.parse(out) as {
      meta: typeof ARCHIVE_META;
      truncated: boolean;
      truncatedNote: string;
      dataPreview: string;
    };
    expect(parsed.truncated).toBe(true);
    expect(parsed.truncatedNote).toContain(`${budget}-byte`);
    expect(typeof parsed.dataPreview).toBe('string');
    expect(parsed.dataPreview.length).toBeGreaterThan(0);
    expect(parsed.meta).toEqual(ARCHIVE_META);
  });

  it('keeps plain arrays without .meta byte-identical to existing behavior', () => {
    const small = [{ a: 1 }, { a: 2 }];
    expect(capPayload(small)).toBe(JSON.stringify({ data: small }));
    expect(capPayload(small, { count: 2 })).toBe(JSON.stringify({ count: 2, data: small }));

    const large = Array.from({ length: 40 }, (_, i) => ({ id: i, pad: 'z'.repeat(200) }));
    const out = capPayload(large, {}, 2_000);
    const parsed = JSON.parse(out) as { data: unknown[]; truncated: boolean };
    expect(out).toBe(
      JSON.stringify({
        truncated: true,
        truncatedNote: `showing ${parsed.data.length} of 40 items (2000-byte response budget)`,
        data: large.slice(0, parsed.data.length),
      }),
    );
  });
});

describe('capCompleteSet with attached array .meta', () => {
  const CANDLE_META = {
    provenance: 'predictefy-store',
    truncated: true,
  };
  const HINT = 'Narrow `start`/`end` or coarsen `resolution`, then repeat.';

  it('preserves attached .meta on fitting candle arrays', () => {
    const candles = Object.assign([{ timestamp: 1, open: 0.4, high: 0.5, low: 0.3, close: 0.45 }], {
      meta: CANDLE_META,
    });
    const out = capCompleteSet(candles, {}, HINT);
    const parsed = JSON.parse(out) as {
      meta: typeof CANDLE_META;
      truncated?: boolean;
      data: unknown[];
    };

    expect(parsed.meta).toEqual(CANDLE_META);
    expect(parsed.truncated).toBeUndefined();
    expect(parsed.data).toHaveLength(1);
  });

  it('preserves attached .meta on byte-sliced candle arrays alongside truncation markers', () => {
    const raw = Array.from({ length: 120 }, (_, index) => ({
      timestamp: 1_700_000_000_000 + index * 60_000,
      open: 0.5,
      high: 0.6,
      low: 0.4,
      close: 0.55,
      pad: 'c'.repeat(800),
    }));
    const candles = Object.assign(raw, { meta: CANDLE_META });
    const out = capCompleteSet(candles, {}, HINT);

    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
    const parsed = JSON.parse(out) as {
      meta: typeof CANDLE_META;
      truncated: boolean;
      returned: number;
      total: number;
      narrowHint: string;
      data: unknown[];
    };
    expect(parsed.truncated).toBe(true);
    expect(parsed.returned).toBe(parsed.data.length);
    expect(parsed.returned).toBeGreaterThan(0);
    expect(parsed.returned).toBeLessThan(120);
    expect(parsed.total).toBe(120);
    expect(parsed.narrowHint).toBe(HINT);
    expect(parsed.meta).toEqual(CANDLE_META);
  });

  it('preserves attached .meta when a single oversized row falls back to preview', () => {
    const candles = Object.assign(
      [{ timestamp: 1, blob: 'm'.repeat(MAX_RESPONSE_BYTES + 5_000) }],
      {
        meta: CANDLE_META,
      },
    );
    const out = capCompleteSet(candles, {}, HINT);

    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
    const parsed = JSON.parse(out) as {
      meta: typeof CANDLE_META;
      truncated: boolean;
      dataPreview: string;
    };
    expect(parsed.truncated).toBe(true);
    expect(typeof parsed.dataPreview).toBe('string');
    expect(parsed.meta).toEqual(CANDLE_META);
  });

  it('keeps plain arrays without .meta byte-identical to existing behavior', () => {
    const plain = [{ timestamp: 1, close: 0.5 }];
    expect(capCompleteSet(plain, {}, HINT)).toBe(JSON.stringify({ data: plain }));
    expect(capCompleteSet(plain, { filteredFrom: 1 }, HINT)).toBe(
      JSON.stringify({ filteredFrom: 1, data: plain }),
    );
  });
});

describe('MCP tool end-to-end attached array .meta preservation', () => {
  let rig: Rig | undefined;

  afterEach(async () => {
    if (rig) {
      await rig.close();
      rig = undefined;
    }
  });

  it('get_orderbook (range) emits meta in fitting and byte-sliced tool outputs', async () => {
    rig = await connect([ok([BOOK], { meta: ARCHIVE_META })], { enableTrade: false });
    const fitting = await callTool(rig.client, 'get_orderbook', {
      venue: 'polymarket',
      outcomeId: 'oc-yes',
      since: '2026-08-08T10:00:00.000Z',
      until: '2026-08-08T11:00:00.000Z',
    });
    expect(fitting.isError).toBe(false);
    expect(fitting.json).toEqual({
      meta: ARCHIVE_META,
      data: [BOOK],
    });
    await rig.close();

    const oversizedBooks = Array.from({ length: 120 }, (_, index) => ({
      ...BOOK,
      bids: [{ price: 0.4, size: index + 1, pad: 'b'.repeat(700) }],
    }));
    const oversizedMeta = { ...ARCHIVE_META, count: 120 };
    rig = await connect([ok(oversizedBooks, { meta: oversizedMeta })], { enableTrade: false });
    const sliced = await callTool(rig.client, 'get_orderbook', {
      venue: 'polymarket',
      outcomeId: 'oc-yes',
      since: '2026-08-08T10:00:00.000Z',
      until: '2026-08-08T11:00:00.000Z',
    });
    expect(sliced.isError).toBe(false);
    expect(Buffer.byteLength(sliced.text, 'utf8')).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
    const parsed = sliced.json as {
      meta: typeof oversizedMeta;
      truncated: boolean;
      data: unknown[];
    };
    expect(parsed.truncated).toBe(true);
    expect(parsed.data.length).toBeGreaterThan(0);
    expect(parsed.data.length).toBeLessThan(120);
    expect(parsed.meta).toEqual(oversizedMeta);
  });

  it('get_orderbook (single archived at) preserves single-book metadata fields', async () => {
    rig = await connect([ok(BOOK)], { enableTrade: false });
    const res = await callTool(rig.client, 'get_orderbook', {
      venue: 'polymarket',
      outcomeId: 'oc-yes',
      at: '2026-08-08T10:00:00.000Z',
    });
    expect(res.isError).toBe(false);
    expect(res.json).toEqual({ data: BOOK });
  });

  it('get_ohlcv emits meta in fitting and byte-sliced tool outputs', async () => {
    const candle = {
      timestamp: 1_700_000_000_000,
      open: 0.5,
      high: 0.6,
      low: 0.4,
      close: 0.55,
      volume: 100,
      source: 'official',
      sourceType: 'true-candle',
      quality: 'ok',
      isTrueCandle: true,
    };
    const meta = { provenance: 'predictefy-store', truncated: true };

    rig = await connect([ok([candle], { meta })], { enableTrade: false });
    const fitting = await callTool(rig.client, 'get_ohlcv', {
      venue: 'polymarket',
      outcomeId: 'oc-yes',
      resolution: '1h',
      start: '2026-08-08T00:00:00.000Z',
      end: '2026-08-09T00:00:00.000Z',
    });
    expect(fitting.isError).toBe(false);
    expect(fitting.json).toEqual({
      meta,
      data: [candle],
    });
    await rig.close();

    const oversizedCandles = Array.from({ length: 120 }, (_, index) => ({
      ...candle,
      timestamp: candle.timestamp + index * 3_600_000,
      pad: 'k'.repeat(700),
    }));
    rig = await connect([ok(oversizedCandles, { meta })], { enableTrade: false });
    const sliced = await callTool(rig.client, 'get_ohlcv', {
      venue: 'polymarket',
      outcomeId: 'oc-yes',
      resolution: '1h',
    });
    expect(sliced.isError).toBe(false);
    expect(Buffer.byteLength(sliced.text, 'utf8')).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
    const parsed = sliced.json as {
      meta: typeof meta;
      truncated: boolean;
      returned: number;
      total: number;
      data: unknown[];
    };
    expect(parsed.truncated).toBe(true);
    expect(parsed.returned).toBe(parsed.data.length);
    expect(parsed.total).toBe(120);
    expect(parsed.meta).toEqual(meta);
  });

  it('get_trades preserves attached trade page meta', async () => {
    const trade = { id: 't-1', timestamp: 1_700_000_000_000, price: 0.5, amount: 10, side: 'buy' };
    const meta = {
      coverage: { from: '2026-08-08T00:00:00.000Z', to: '2026-08-08T12:00:00.000Z' },
      truncated: true,
    };
    rig = await connect([ok([trade], { meta })], { enableTrade: false });
    const res = await callTool(rig.client, 'get_trades', {
      venue: 'polymarket',
      outcomeId: 'oc-yes',
    });
    expect(res.isError).toBe(false);
    expect(res.json).toEqual({
      meta,
      data: [trade],
    });
  });
});
