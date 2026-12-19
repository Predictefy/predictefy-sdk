// exec-trade-bounds.test.ts: adversarial boundary tests for the MCP trade path (board #12).
// Three seams are covered. The exec client must refuse blank path segments, blank
// idempotency keys, and malformed list paging BEFORE any credential-carrying request leaves.
// exec_quote must refuse a malformed execution-price response instead of reporting a $0
// notional. The page-budget helper must keep its documented refetch ceiling and a finite
// request count whatever its options say.
import { describe, it, expect, jest, afterEach } from '@jest/globals';
import { createHttpExecClient, ExecHttpError, type ExecClient } from '../src/exec-client.js';
import { fetchPageWithinBudget, type PageResult } from '../src/guardrails.js';
import { parseQuoteFill, quoteNotionalUsd } from '../src/quote-preview.js';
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
    await expectRefused(client.refresh(order), /idempotencyKey/);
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
    const fill = parseQuoteFill({ price: 0.6, filledAmount: 50, fullyFilled: true, levels: [] });
    expect(fill).toEqual({ price: 0.6, filledAmount: 50, fullyFilled: true });
    expect(quoteNotionalUsd(fill)).toBeCloseTo(30);
  });

  it('keeps an honest unfillable answer (price 0, nothing filled)', () => {
    const fill = parseQuoteFill({ price: 0, filledAmount: 0, fullyFilled: false });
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
    { price: 0.6, filledAmount: null, fullyFilled: true },
    { price: 0.6, filledAmount: -1, fullyFilled: true },
    { price: 0.6, filledAmount: Number('1e400'), fullyFilled: true },
    { price: 0.6, filledAmount: 50, fullyFilled: 'yes' },
    { price: 0.6, filledAmount: 50 },
    // A positive fill at price 0 would report a fake $0 notional.
    { price: 0, filledAmount: 50, fullyFilled: true },
  ];

  it.each(MALFORMED)('refuses malformed quote %p', (raw) => {
    expect(() => parseQuoteFill(raw)).toThrow(/exec_quote/);
  });

  it('refuses a notional that overflows to Infinity', () => {
    const fill = parseQuoteFill({ price: 1e200, filledAmount: 1e200, fullyFilled: true });
    expect(() => quoteNotionalUsd(fill)).toThrow(/exec_quote/);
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
    { price: 0.6, filledAmount: null, fullyFilled: true },
    { price: 0.6, filledAmount: 50 },
    { price: 0, filledAmount: 50, fullyFilled: true },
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
