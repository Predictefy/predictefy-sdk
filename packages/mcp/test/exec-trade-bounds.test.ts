// exec-trade-bounds.test.ts: adversarial boundary tests for the MCP trade path (board #12).
// Three seams are covered. The exec client must refuse blank path segments, blank
// idempotency keys, and malformed list paging BEFORE any credential-carrying request leaves.
// exec_quote must refuse a malformed execution-price response instead of reporting a $0
// notional. The page-budget helper must keep its documented refetch ceiling and a finite
// request count whatever its options say.
import { describe, it, expect, jest, afterEach } from '@jest/globals';
import { createHttpExecClient, ExecHttpError, type ExecClient } from '../src/exec-client.js';
import { fetchPageWithinBudget, type PageResult } from '../src/guardrails.js';
import {
  extractBookEvidence,
  formatDetailedExecutionPrice,
  formatPlainExecutionPrice,
  parsePositiveFiniteSize,
  parseQuoteFill,
  parseSuppliedOrderBook,
  quoteNotionalUsd,
  quotePreviewNote,
} from '../src/quote-preview.js';
import { callTool, connect, fakeFetch, ok, type Rig } from './helpers.js';

const BASE = 'http://exec.internal:8080';

/** A client over a fake fetch that would answer one success; the tests assert it is unused. */
function clientWithSpy(): { client: ExecClient; calls: unknown[] } {
  const { fn, calls } = fakeFetch(ok({}));
  return { client: createHttpExecClient({ baseUrl: BASE, apiKey: 'pk_test', fetch: fn }), calls };
}

/** Blank, whitespace-only, and non-string values a JS caller or a bad cast can pass. */
const BLANKS: unknown[] = ['', '   ', '\t\n', null, undefined, 42, {}, []];

async function expectRefused(work: Promise<unknown>, field: RegExp): Promise<void> {
  await expect(work).rejects.toBeInstanceOf(ExecHttpError);
  await expect(work).rejects.toMatchObject({
    code: 'EXEC_INVALID_REQUEST',
    status: 0,
    retryable: false,
    message: expect.stringMatching(field),
  });
}

describe('exec client: blank path segments and idempotency keys never reach the wire', () => {
  it.each(BLANKS)('refuses venue %p on every verb', async (venue) => {
    const { client, calls } = clientWithSpy();
    const v = venue as string;
    const call = { venue: v, idempotencyKey: 'idem-1', body: {} };
    const order = { ...call, executionId: 'exec-1' };
    await expectRefused(client.build(call), /venue/);
    await expectRefused(client.submit(call), /venue/);
    await expectRefused(client.cancel(order), /venue/);
    await expectRefused(client.modify(order), /venue/);
    await expectRefused(client.refresh(order), /venue/);
    await expectRefused(client.getOrder({ venue: v, executionId: 'exec-1' }), /venue/);
    await expectRefused(client.listOrders({ venue: v }), /venue/);
    await expectRefused(client.listTrades({ venue: v }), /venue/);
    await expectRefused(client.listPositions({ venue: v }), /venue/);
    await expectRefused(client.getBalance({ venue: v }), /venue/);
    expect(calls).toHaveLength(0);
  });

  it.each(BLANKS)('refuses executionId %p on every order verb', async (executionId) => {
    const { client, calls } = clientWithSpy();
    const order = {
      venue: 'polymarket',
      executionId: executionId as string,
      idempotencyKey: 'idem-1',
      body: {},
    };
    await expectRefused(client.cancel(order), /executionId/);
    await expectRefused(client.modify(order), /executionId/);
    await expectRefused(client.refresh(order), /executionId/);
    await expectRefused(client.getOrder(order), /executionId/);
    expect(calls).toHaveLength(0);
  });

  it.each(BLANKS)('refuses idempotencyKey %p on every mutating POST', async (key) => {
    const { client, calls } = clientWithSpy();
    const call = { venue: 'polymarket', idempotencyKey: key as string, body: {} };
    const order = { ...call, executionId: 'exec-1' };
    await expectRefused(client.build(call), /idempotencyKey/);
    await expectRefused(client.submit(call), /idempotencyKey/);
    await expectRefused(client.cancel(order), /idempotencyKey/);
    await expectRefused(client.modify(order), /idempotencyKey/);
    // A refresh is a read: only an omitted key is allowed, never a blank one.
    if (key !== undefined) await expectRefused(client.refresh(order), /idempotencyKey/);
    expect(calls).toHaveLength(0);
  });

  /** Dot segments and separators that would let the URL resolver climb out of the
   *  `/v1/exec/:venue/orders/:executionId` scope (`orders/../cancel` -> `/cancel`). */
  const DOT_AND_CONTROL: string[] = [
    '.',
    '..',
    ' .. ',
    ' . ',
    'a\0b',
    'a\tb',
    'a\nb',
    'a\rb',
    'a\x1fb',
    'a\x7fb',
  ];
  /** A venue names a route, so slashes are refused there too. */
  const VENUE_TRAVERSALS: string[] = [...DOT_AND_CONTROL, 'a/b', '../positions', 'a\\b'];
  /** An executionId must also not be whitespace-padded (a padded id names another order). */
  const EXECUTION_ID_REFUSALS: string[] = [...DOT_AND_CONTROL, ' exec-1', 'exec-1 ', ' exec-1 '];

  it.each(VENUE_TRAVERSALS)('refuses venue %p on every verb', async (venue) => {
    const { client, calls } = clientWithSpy();
    const call = { venue, idempotencyKey: 'idem-1', body: {} };
    const order = { ...call, executionId: 'exec-1' };
    await expectRefused(client.build(call), /venue/);
    await expectRefused(client.submit(call), /venue/);
    await expectRefused(client.cancel(order), /venue/);
    await expectRefused(client.getOrder(order), /venue/);
    await expectRefused(client.listOrders({ venue }), /venue/);
    await expectRefused(client.listTrades({ venue }), /venue/);
    await expectRefused(client.listPositions({ venue }), /venue/);
    await expectRefused(client.getBalance({ venue }), /venue/);
    expect(calls).toHaveLength(0);
  });

  it.each(EXECUTION_ID_REFUSALS)('refuses executionId %p on every order verb', async (id) => {
    const { client, calls } = clientWithSpy();
    const order = { venue: 'polymarket', executionId: id, idempotencyKey: 'idem-1', body: {} };
    await expectRefused(client.cancel(order), /executionId/);
    await expectRefused(client.modify(order), /executionId/);
    await expectRefused(client.refresh(order), /executionId/);
    await expectRefused(client.getOrder(order), /executionId/);
    expect(calls).toHaveLength(0);
  });

  /** exec-client.test.ts pins `ex/1` -> `ex%2F1`: an encoded separator stays inside the one
   *  `:executionId` segment, so it cannot climb the path the way a raw `..` segment can. */
  it.each([
    ['ex/1', 'ex%2F1'],
    ['../positions', '..%2Fpositions'],
    ['a\\b', 'a%5Cb'],
    ['%2e%2e', '%252e%252e'],
  ])('path-encodes executionId %p as %p inside its single segment', async (id, encoded) => {
    const { fn, calls } = fakeFetch(ok({ executionId: id }), ok({ executionId: id }));
    const client = createHttpExecClient({ baseUrl: BASE, fetch: fn });
    await client.getOrder({ venue: 'polymarket', executionId: id });
    await client.cancel({ venue: 'polymarket', executionId: id, idempotencyKey: 'k', body: {} });
    expect(calls.map((c) => c.url)).toEqual([
      `${BASE}/v1/exec/polymarket/orders/${encoded}`,
      `${BASE}/v1/exec/polymarket/orders/${encoded}/cancel`,
    ]);
  });

  it('still sends ids that merely contain dots', async () => {
    const { fn, calls } = fakeFetch(ok({ executionId: 'x' }));
    const client = createHttpExecClient({ baseUrl: BASE, fetch: fn });
    await client.getOrder({ venue: 'polymarket', executionId: '...v1.2' });
    expect(calls[0]!.url).toBe(`${BASE}/v1/exec/polymarket/orders/...v1.2`);
  });

  it('still sends padded but non-blank values verbatim (no silent rewrite)', async () => {
    const { fn, calls } = fakeFetch(ok({ executionId: 'x' }));
    const client = createHttpExecClient({ baseUrl: BASE, fetch: fn });
    await client.cancel({
      venue: 'polymarket',
      executionId: 'exec 1',
      idempotencyKey: ' idem ',
      body: {},
    });
    expect(calls[0]!.url).toBe(`${BASE}/v1/exec/polymarket/orders/exec%201/cancel`);
    expect(calls[0]!.headers['idempotency-key']).toBe(' idem ');
  });
});

describe('exec client: list paging bounds', () => {
  const BAD_LIMITS = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, -Infinity, Number('1e400')];

  it.each(BAD_LIMITS)('refuses limit %p on orders and trades', async (limit) => {
    const { client, calls } = clientWithSpy();
    await expectRefused(client.listOrders({ venue: 'polymarket', limit }), /limit/);
    await expectRefused(client.listTrades({ venue: 'polymarket', limit }), /limit/);
    expect(calls).toHaveLength(0);
  });

  it.each(['', '  '])('refuses a blank cursor %p', async (cursor) => {
    const { client, calls } = clientWithSpy();
    await expectRefused(client.listOrders({ venue: 'polymarket', cursor }), /cursor/);
    await expectRefused(client.listTrades({ venue: 'polymarket', cursor }), /cursor/);
    expect(calls).toHaveLength(0);
  });

  it('forwards a positive integer limit and a real cursor', async () => {
    const { fn, calls } = fakeFetch(ok([]));
    const client = createHttpExecClient({ baseUrl: BASE, fetch: fn });
    await client.listOrders({ venue: 'polymarket', status: 'open', cursor: 'c:1', limit: 50 });
    expect(calls[0]!.url).toBe(
      `${BASE}/v1/exec/polymarket/orders?status=open&cursor=c%3A1&limit=50`,
    );
  });
});

describe('quote preview: strict parse, then pure notional math', () => {
  it('parses a well-formed fill and multiplies price by filled amount', () => {
    const fill = parseQuoteFill(
      { price: 0.6, filledAmount: 50, fullyFilled: true, levels: [] },
      50,
    );
    expect(fill).toEqual({ price: 0.6, filledAmount: 50, fullyFilled: true });
    expect(quoteNotionalUsd(fill)).toBeCloseTo(30);
    expect(parseQuoteFill({ price: 1, filledAmount: 25, fullyFilled: true }, 25)).toEqual({
      price: 1,
      filledAmount: 25,
      fullyFilled: true,
    });
    expect(parseQuoteFill({ price: 0.6, filledAmount: 10, fullyFilled: false }, 25)).toEqual({
      price: 0.6,
      filledAmount: 10,
      fullyFilled: false,
    });
  });

  it('keeps an honest unfillable answer (price 0, nothing filled)', () => {
    const fill = parseQuoteFill({ price: 0, filledAmount: 0, fullyFilled: false }, 50);
    expect(quoteNotionalUsd(fill)).toBe(0);
  });

  const MALFORMED: unknown[] = [
    null,
    undefined,
    [],
    'quote',
    { filledAmount: 50, fullyFilled: true },
    { price: null, filledAmount: 50, fullyFilled: true },
    { price: '0.6', filledAmount: 50, fullyFilled: true },
    { price: Number.NaN, filledAmount: 50, fullyFilled: true },
    { price: Number.POSITIVE_INFINITY, filledAmount: 50, fullyFilled: true },
    { price: -0.1, filledAmount: 50, fullyFilled: true },
    { price: 1.5, filledAmount: 50, fullyFilled: true },
    { price: 1.0001, filledAmount: 25, fullyFilled: false },
    { price: 0.6, filledAmount: null, fullyFilled: true },
    { price: 0.6, filledAmount: -1, fullyFilled: true },
    { price: 0.6, filledAmount: Number('1e400'), fullyFilled: true },
    { price: 0.6, filledAmount: 50, fullyFilled: 'yes' },
    { price: 0.6, filledAmount: 50 },
    // A positive fill at price 0 would report a fake $0 notional.
    { price: 0, filledAmount: 50, fullyFilled: true },
    { price: 0, filledAmount: 10, fullyFilled: false },
    // A zero fill cannot carry a positive execution price.
    { price: 0.6, filledAmount: 0, fullyFilled: false },
    // fullyFilled cannot be true when nothing filled or only partially filled.
    { price: 0, filledAmount: 0, fullyFilled: true },
    { price: 0.6, filledAmount: 10, fullyFilled: true },
    // filledAmount cannot exceed requestedSize (50).
    { price: 0.6, filledAmount: 51, fullyFilled: true },
    { price: 0.6, filledAmount: 51, fullyFilled: false },
    // fullyFilled cannot be false when filledAmount already equals requestedSize.
    { price: 0.6, filledAmount: 50, fullyFilled: false },
  ];

  it.each(MALFORMED)('refuses malformed quote %p', (raw) => {
    expect(() => parseQuoteFill(raw, 50)).toThrow(/exec_quote/);
  });

  it('refuses a notional that overflows to Infinity', () => {
    expect(() => quoteNotionalUsd({ price: 1e200, filledAmount: 1e200 })).toThrow(/exec_quote/);
  });
});

describe('get_execution_price boundary: strict orderBook, size, and fillability parsing', () => {
  it('accepts positive finite sizes and rejects non-positive, non-finite, or non-numeric sizes', () => {
    expect(parsePositiveFiniteSize(0.001)).toBe(0.001);
    expect(parsePositiveFiniteSize(100)).toBe(100);
    for (const bad of [
      0,
      -0,
      -10,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      null,
      undefined,
      '10',
      {},
    ]) {
      expect(() => parsePositiveFiniteSize(bad)).toThrow(/positive finite/);
    }
  });

  it('accepts well-formed books (including empty sides, price=1, size=0, extra metadata)', () => {
    const book = {
      bids: [{ price: 0.45, size: 100 }],
      asks: [
        { price: 0.55, size: 0 },
        { price: 1, size: 25, orderCount: 2 },
      ],
      symbol: 'oc-yes',
    };
    const parsed = parseSuppliedOrderBook(book);
    expect(parsed.bids).toHaveLength(1);
    expect(parsed.asks).toHaveLength(2);
    expect(parsed.raw.symbol).toBe('oc-yes');
    expect(parseSuppliedOrderBook({ bids: [], asks: [] })).toEqual({
      raw: { bids: [], asks: [] },
      bids: [],
      asks: [],
    });
  });

  it('rejects null, non-plain objects, missing sides, sparse arrays, and invalid levels', () => {
    const sparseBids: unknown[] = [];
    sparseBids[1] = { price: 0.5, size: 10 };
    const sparseAsks: unknown[] = [];
    sparseAsks[2] = { price: 0.6, size: 10 };

    const BAD_BOOKS: unknown[] = [
      null,
      undefined,
      [],
      'book',
      new Date(),
      {},
      { bids: [] },
      { asks: [] },
      { bids: null, asks: [] },
      { bids: [], asks: null },
      { bids: 'bad', asks: [] },
      { bids: [], asks: 'bad' },
      { bids: {}, asks: [] },
      { bids: sparseBids, asks: [] },
      { bids: [], asks: sparseAsks },
      { bids: [null], asks: [] },
      { bids: [undefined], asks: [] },
      { bids: [[]], asks: [] },
      { bids: [new Date()], asks: [] },
      { bids: [{ price: Number.NaN, size: 10 }], asks: [] },
      { bids: [{ price: Number.POSITIVE_INFINITY, size: 10 }], asks: [] },
      { bids: [{ price: -0.1, size: 10 }], asks: [] },
      { bids: [{ price: 0, size: 10 }], asks: [] },
      { bids: [{ price: 1.01, size: 10 }], asks: [] },
      { bids: [{ price: '0.5', size: 10 }], asks: [] },
      { bids: [], asks: [{ price: 0.5, size: -1 }] },
      { bids: [], asks: [{ price: 0.5, size: Number.NaN }] },
      { bids: [], asks: [{ price: 0.5, size: Number.POSITIVE_INFINITY }] },
      { bids: [], asks: [{ price: 0.5, size: '10' }] },
      { bids: [], asks: [{ price: 0.5 }] },
      { bids: [], asks: [{ size: 10 }] },
    ];
    for (const bad of BAD_BOOKS) {
      expect(() => parseSuppliedOrderBook(bad)).toThrow(/orderBook/);
    }
  });

  it('labels plain execution-price results explicitly (fillable vs unfillable $0)', () => {
    expect(formatPlainExecutionPrice(0.62, 25)).toEqual({
      price: 0.62,
      requestedSize: 25,
      fillable: true,
      fullyFilled: true,
      filledAmount: 25,
    });
    expect(formatPlainExecutionPrice(1, 25)).toEqual({
      price: 1,
      requestedSize: 25,
      fillable: true,
      fullyFilled: true,
      filledAmount: 25,
    });
    expect(formatPlainExecutionPrice(0, 25)).toEqual({
      price: 0,
      requestedSize: 25,
      fillable: false,
      fullyFilled: false,
      reason: 'INSUFFICIENT_DEPTH',
    });
    for (const bad of [
      null,
      undefined,
      '0.5',
      -0.1,
      1.01,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      expect(() => formatPlainExecutionPrice(bad, 25)).toThrow(/get_execution_price/);
    }
  });

  it('labels detailed execution-price results with fillable and INSUFFICIENT_DEPTH', () => {
    expect(
      formatDetailedExecutionPrice(
        { price: 0.62, filledAmount: 25, fullyFilled: true, levels: [{ price: 0.62, size: 25 }] },
        25,
      ),
    ).toEqual({
      price: 0.62,
      filledAmount: 25,
      fullyFilled: true,
      levels: [{ price: 0.62, size: 25 }],
      requestedSize: 25,
      fillable: true,
    });
    expect(
      formatDetailedExecutionPrice(
        { price: 0.62, filledAmount: 20, fullyFilled: false, levels: [{ price: 0.62, size: 20 }] },
        25,
      ),
    ).toEqual({
      price: 0.62,
      filledAmount: 20,
      fullyFilled: false,
      levels: [{ price: 0.62, size: 20 }],
      requestedSize: 25,
      fillable: false,
      reason: 'INSUFFICIENT_DEPTH',
    });
    expect(
      formatDetailedExecutionPrice({ price: 0, filledAmount: 0, fullyFilled: false }, 25),
    ).toEqual({
      price: 0,
      filledAmount: 0,
      fullyFilled: false,
      requestedSize: 25,
      fillable: false,
      reason: 'INSUFFICIENT_DEPTH',
    });
    for (const bad of [
      { price: 1.5, filledAmount: 25, fullyFilled: true },
      { price: 1.5, filledAmount: 10, fullyFilled: false },
      { price: 0.62, filledAmount: 50, fullyFilled: true },
      { price: 0.62, filledAmount: 50, fullyFilled: false },
      { price: 0.62, filledAmount: 10, fullyFilled: true },
      { price: 0.62, filledAmount: 25, fullyFilled: false },
      { price: 0.62, filledAmount: 0, fullyFilled: false },
      { price: 0, filledAmount: 10, fullyFilled: false },
      { price: 0, filledAmount: 0, fullyFilled: true },
    ]) {
      expect(() => formatDetailedExecutionPrice(bad, 25)).toThrow(/get_execution_price/);
    }
  });
});

describe('exec_quote book evidence: preserves real freshness, cache, synthetic, and provenance flags', () => {
  it('extracts asOf, cached, synthetic, and provenance faithfully', () => {
    expect(
      extractBookEvidence({
        bids: [],
        asks: [],
        asOf: '2026-12-21T03:00:00.000Z',
        provenance: { source: 'venue-rest' },
        sourceMetadata: { synthetic: false, cached: false },
      }),
    ).toEqual({
      bookAsOf: '2026-12-21T03:00:00.000Z',
      bookCached: false,
      bookSynthetic: false,
      bookProvenance: { source: 'venue-rest' },
    });

    // Real rate-limit fallback shape from toApiOrderBook (cached flag lives in sourceMetadata).
    expect(
      extractBookEvidence({
        bids: [],
        asks: [],
        asOf: '2026-12-21T02:59:10.000Z',
        provenance: { source: 'venue-rest' },
        sourceMetadata: { synthetic: false, cached: true },
      }),
    ).toEqual({
      bookAsOf: '2026-12-21T02:59:10.000Z',
      bookCached: true,
      bookSynthetic: false,
      bookProvenance: { source: 'venue-rest' },
    });

    // Top-level cached and synthetic flags and sourceMetadata.synthetic are honored.
    expect(
      extractBookEvidence({
        bids: [],
        asks: [],
        asOf: '2026-12-21T02:59:10.000Z',
        cached: true,
      }),
    ).toEqual({
      bookAsOf: '2026-12-21T02:59:10.000Z',
      bookCached: true,
      bookSynthetic: false,
    });
    expect(
      extractBookEvidence({
        bids: [],
        asks: [],
        asOf: '2026-12-21T02:59:10.000Z',
        sourceMetadata: { synthetic: true, cached: false },
      }),
    ).toEqual({
      bookAsOf: '2026-12-21T02:59:10.000Z',
      bookCached: false,
      bookSynthetic: true,
    });
    expect(
      extractBookEvidence({
        bids: [],
        asks: [],
        asOf: '2026-12-21T02:59:10.000Z',
        synthetic: true,
        cached: true,
      }),
    ).toEqual({
      bookAsOf: '2026-12-21T02:59:10.000Z',
      bookCached: true,
      bookSynthetic: true,
    });
  });

  it('qualifies quotePreviewNote for synthetic, cached, and cached+synthetic books', () => {
    const liveNote = quotePreviewNote({ bookCached: false, bookSynthetic: false });
    expect(liveNote).toContain('from live book depth');

    const cachedNote = quotePreviewNote({ bookCached: true, bookSynthetic: false });
    expect(cachedNote).toContain('cached order book snapshot');
    expect(cachedNote).not.toContain('from live book depth');

    const syntheticNote = quotePreviewNote({ bookCached: false, bookSynthetic: true });
    expect(syntheticNote).toContain('synthetic/indicative order book');
    expect(syntheticNote).not.toContain('from live book depth');

    const cachedSyntheticNote = quotePreviewNote({ bookCached: true, bookSynthetic: true });
    expect(cachedSyntheticNote).toContain('cached synthetic/indicative order book snapshot');
    expect(cachedSyntheticNote).toContain('check bookAsOf');
    expect(cachedSyntheticNote).not.toContain('from live book depth');
  });

  it('handles explicit null/blank asOf, timestamp fallback, and adversarial shapes without fabricating time', () => {
    expect(extractBookEvidence({ bids: [], asks: [] })).toEqual({
      bookAsOf: null,
      bookCached: false,
      bookSynthetic: false,
    });
    expect(
      extractBookEvidence({ bids: [], asks: [], asOf: null, timestamp: 1766286000000 }),
    ).toEqual({
      bookAsOf: null,
      bookCached: false,
      bookSynthetic: false,
    });
    expect(extractBookEvidence({ bids: [], asks: [], asOf: '   ' })).toEqual({
      bookAsOf: null,
      bookCached: false,
      bookSynthetic: false,
    });
    expect(extractBookEvidence({ bids: [], asks: [], timestamp: 1766286000000 })).toEqual({
      bookAsOf: '2025-12-21T03:00:00.000Z',
      bookCached: false,
      bookSynthetic: false,
    });
    // Out-of-range epoch ms must become null instead of throwing RangeError.
    expect(extractBookEvidence({ bids: [], asks: [], timestamp: 1e20 })).toEqual({
      bookAsOf: null,
      bookCached: false,
      bookSynthetic: false,
    });
    for (const bad of [null, undefined, [], 'book', { provenance: {}, sourceMetadata: 'bad' }]) {
      expect(extractBookEvidence(bad)).toEqual({
        bookAsOf: null,
        bookCached: false,
        bookSynthetic: false,
      });
    }
  });
});

describe('exec_quote: a malformed execution price is an error, never a $0 notional', () => {
  let rig: Rig | undefined;
  afterEach(async () => {
    await rig?.close();
    rig = undefined;
  });

  it.each([
    { price: null, filledAmount: 50, fullyFilled: true },
    { price: 1.5, filledAmount: 50, fullyFilled: true },
    { price: 0.6, filledAmount: null, fullyFilled: true },
    { price: 0.6, filledAmount: 50 },
    { price: 0, filledAmount: 50, fullyFilled: true },
    { price: 0.6, filledAmount: 0, fullyFilled: false },
    { price: 0.6, filledAmount: 75, fullyFilled: true },
    { price: 0.6, filledAmount: 10, fullyFilled: true },
    { price: 0.6, filledAmount: 50, fullyFilled: false },
    { price: 1e200, filledAmount: 1e200, fullyFilled: true },
  ])('refuses %p', async (quote) => {
    rig = await connect(
      [ok({ bids: [{ price: 0.4, size: 100 }], asks: [{ price: 0.6, size: 100 }] }), ok(quote)],
      { enableTrade: true },
    );
    const { isError, text } = await callTool(rig.client, 'exec_quote', {
      venue: 'polymarket',
      outcomeId: 'oc-yes',
      side: 'buy',
      size: 50,
    });
    expect(isError).toBe(true);
    expect(text).toMatch(/exec_quote/);
    expect(text).not.toMatch(/notionalUsd/);
  });
});

describe('fetchPageWithinBudget: refetch ceiling and request count stay bounded', () => {
  const serialize = (result: PageResult): string => JSON.stringify(result);
  /** A page that never fits: every fetch returns `limit + 5` fat rows. */
  const growing =
    (seen: number[]) =>
    async (limit: number): Promise<PageResult> => {
      seen.push(limit);
      // Fail loudly rather than hang the suite if the ceiling is not enforced.
      if (seen.length > 10) throw new Error('refetch ceiling not enforced');
      return {
        page: { offset: 0, limit, hasMore: true },
        data: Array.from({ length: limit + 5 }, (_, i) => ({ id: i, pad: 'x'.repeat(500) })),
      };
    };

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    [Number.POSITIVE_INFINITY, 3],
    [99, 3],
    [2, 3],
    [1, 2],
    [0, 1],
    [-5, 1],
    [Number.NaN, 1],
  ])('maxRefetches %p makes at most %p fetches', async (maxRefetches, fetches) => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const seen: number[] = [];
    const out = await fetchPageWithinBudget(growing(seen), 20, serialize, 4000, 't', {
      maxRefetches,
    });
    expect(seen).toHaveLength(fetches);
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(4000);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -7, 2.5])(
    'a malformed requestsOf %p never poisons limitReduced.requests',
    async (reported) => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      const seen: number[] = [];
      const out = await fetchPageWithinBudget(growing(seen), 20, serialize, 4000, 't', {
        maxRefetches: 0,
        requestsOf: () => reported,
      });
      const parsed = JSON.parse(out) as { page?: { limitReduced?: { requests: unknown } } };
      const requests = parsed.page?.limitReduced?.requests;
      expect(typeof requests).toBe('number');
      expect(Number.isInteger(requests)).toBe(true);
      expect(requests as number).toBeGreaterThanOrEqual(1);
    },
  );
});
