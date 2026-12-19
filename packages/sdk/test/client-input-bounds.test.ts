// client-input-bounds.test.ts: (#12) SDK client input and response bounds: non-finite numbers in
// request bodies, serveConditional polling knobs, and the two reads that bypass HttpClient's
// decode (history replay and the Polymarket bridge). Every request uses an injected fake.
import { describe, expect, it, jest } from '@jest/globals';
import { Predictefy, ValidationError } from '../src/index.js';
import { fakeFetch, ok } from './helpers.js';

const READS = 'https://reads.example.test';
const EXEC = 'https://exec.example.test';
const MiB = 1024 * 1024;

function client(fn: typeof fetch): Predictefy {
  return new Predictefy({ apiKey: 'pk_test_bounds', baseUrl: READS, execBaseUrl: EXEC, fetch: fn });
}

/** A web-stream body of `chunks` 1 MiB chunks that records whether it was cancelled. */
function hugeBody(chunks: number, status: number) {
  const state = { cancelled: false, pulled: 0 };
  const chunk = new Uint8Array(MiB).fill(0x20);
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (state.pulled++ >= chunks) return controller.close();
      controller.enqueue(chunk);
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { state, response: new Response(stream, { status }) };
}

describe('request bodies refuse values JSON would silently turn into null', () => {
  const bad: Array<[string, unknown]> = [
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['an invalid Date', new Date('nope')],
    ['a sparse array hole', new Array(1)],
    ['an array holding undefined', [undefined]],
  ];

  it.each(bad.slice(0, 4))('rejects %s before any request', async (_label, value) => {
    const { fn: fetchFn, calls } = fakeFetch(ok({}));
    await expect(
      client(fetchFn).exec.buildOrder({ venue: 'kalshi', price: value } as never),
    ).rejects.toMatchObject({ constructor: ValidationError, code: 'INVALID_BODY_PARAM' });
    expect(calls).toHaveLength(0);
  });

  it('rejects a non-finite number nested inside arrays and objects', async () => {
    const { fn: fetchFn, calls } = fakeFetch(ok([]));
    await expect(
      client(fetchFn).router.filterMarkets([], { price: { max: Number.NaN } } as never),
    ).rejects.toMatchObject({ code: 'INVALID_BODY_PARAM' });
    expect(calls).toHaveLength(0);
  });

  it('still sends finite extremes, explicit null, omitted undefined and valid Dates', async () => {
    const { fn: fetchFn, calls } = fakeFetch(ok({}));
    await client(fetchFn).exec.buildOrder({
      venue: 'kalshi',
      price: Number.MAX_VALUE,
      size: -0,
      marketId: null,
      outcomeId: undefined,
      at: new Date(0),
      holes: bad.slice(4).map(([, value]) => value),
    } as never);
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      price: Number.MAX_VALUE,
      size: 0,
      marketId: null,
      at: '1970-01-01T00:00:00.000Z',
      holes: [[null], [null]],
    });
  });
});

describe('serveConditional polling knobs', () => {
  it.each([
    ['maxPages', Number.NaN],
    ['maxPages', 0],
    ['maxPages', -1],
    ['maxPages', 1.5],
    ['pollMs', Number.NaN],
    ['pollMs', 0],
    ['pollMs', -5],
    ['pollMs', Number.POSITIVE_INFINITY],
    ['pollMs', 2 ** 31],
    ['pollMs', '2000'],
  ])('rejects %s=%p instead of spinning or never polling', async (name, value) => {
    const { fn: fetchFn, calls } = fakeFetch(ok([]));
    const controller = new AbortController();
    // The old code never settles on these, so stop it: it then RESOLVES and the test fails.
    const stop = setTimeout(() => controller.abort(), 50);
    await expect(
      client(fetchFn).exec.serveConditional({
        onTriggered: () => {},
        signal: controller.signal,
        [name]: value,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_POLL_OPTION' });
    clearTimeout(stop);
    expect(calls).toHaveLength(0);
  });
});

describe('response reads that bypass HttpClient decode are capped', () => {
  it('cancels a history replay page over 64 MiB', async () => {
    const { state, response } = hugeBody(200, 200);
    const fetchFn = jest.fn<typeof fetch>().mockResolvedValue(response);
    await expect(
      client(fetchFn).historyReplay({
        venue: 'kalshi',
        outcomeId: 'o',
        kind: 'tob',
        since: 0,
        until: 1,
      }),
    ).rejects.toMatchObject({ code: 'RESPONSE_TOO_LARGE', retryable: false });
    expect(state.cancelled).toBe(true);
    expect(state.pulled).toBeLessThan(70);
  });

  it.each([201, 500])('cancels a Polymarket bridge %i body over 256 KiB', async (status) => {
    const { state, response } = hugeBody(20, status);
    const fetchFn = jest.fn<typeof fetch>().mockResolvedValue(response);
    await expect(
      client(fetchFn).funding.submitPolymarketWithdrawalRequest({
        address: `0x${'1'.repeat(40)}`,
        toChainId: '1',
        toTokenAddress: 'token',
        recipientAddr: 'recipient',
      }),
    ).rejects.toMatchObject({ code: 'RESPONSE_TOO_LARGE', status });
    expect(state.cancelled).toBe(true);
    expect(state.pulled).toBeLessThan(5);
  });
});
