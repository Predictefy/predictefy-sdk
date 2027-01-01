// batch-and-5xx-resilience.test.ts: regression tests for opt-in transient 5xx retry,
// non-replayable transport error retryability, and fetchMarkets batch ids boundary guards.
import { describe, expect, it } from '@jest/globals';
import { HttpClient, parse5xxRetryDelay } from '../src/http.js';
import {
  NetworkError,
  PlatformUnavailableError,
  Predictefy,
  PredictefyError,
  ValidationError,
} from '../src/index.js';
import { apiError, fakeFetch, jsonResponse, ok, parseUrl } from './helpers.js';

function clientWithSleep(
  fetchFn: typeof fetch,
  options: { retryOn5xx?: boolean; retryOn429?: boolean } = {},
): { client: Predictefy; slept: number[] } {
  const slept: number[] = [];
  const client = new Predictefy({
    apiKey: 'pk_test_5941',
    fetch: fetchFn,
    retryOn5xx: options.retryOn5xx,
    retryOn429: options.retryOn429,
    sleep: async (ms) => {
      slept.push(ms);
    },
  });
  return { client, slept };
}

describe('parse5xxRetryDelay', () => {
  it('defaults absent, blank, and invalid headers to 250ms and clamps explicit waits to 2000ms', () => {
    const now = Date.UTC(2026, 11, 31, 12, 0, 0);
    expect(parse5xxRetryDelay(null, now)).toBe(250);
    expect(parse5xxRetryDelay('', now)).toBe(250);
    expect(parse5xxRetryDelay('   ', now)).toBe(250);
    expect(parse5xxRetryDelay('garbage', now)).toBe(250);
    expect(parse5xxRetryDelay('0', now)).toBe(0);
    expect(parse5xxRetryDelay('1', now)).toBe(1_000);
    expect(parse5xxRetryDelay('99', now)).toBe(2_000);
    expect(parse5xxRetryDelay(new Date(now + 1_000).toUTCString(), now)).toBe(1_000);
    expect(parse5xxRetryDelay(new Date(now + 10_000).toUTCString(), now)).toBe(2_000);
    expect(parse5xxRetryDelay(new Date(now - 5_000).toUTCString(), now)).toBe(0);
  });
});

describe('opt-in transient 5xx retry', () => {
  it('keeps retryOn5xx disabled by default so single-shot failures surface immediately', async () => {
    const { fn, calls } = fakeFetch(
      apiError(503, 'CATALOG_UNAVAILABLE', 'catalog temporarily unavailable', { retryable: true }),
    );
    const { client, slept } = clientWithSleep(fn);
    await expect(client.router.fetchMarkets()).rejects.toBeInstanceOf(PlatformUnavailableError);
    expect(calls).toHaveLength(1);
    expect(slept).toEqual([]);
  });

  it.each([502, 503, 504])(
    'retries a GET once on transient %i for fetchMarkets and fetchTrades and succeeds',
    async (status) => {
      const { fn, calls } = fakeFetch(
        new Response('upstream blip', { status }),
        ok([{ marketId: 'm1' }]),
        apiError(status, 'PLATFORM_UNAVAILABLE', 'temporary blip', {
          retryable: true,
          headers: { 'retry-after': '5' },
        }),
        ok([{ id: 't1' }]),
      );
      const { client, slept } = clientWithSleep(fn, { retryOn5xx: true });
      expect(await client.router.fetchMarkets()).toEqual([{ marketId: 'm1' }]);
      expect(await client.polymarket.fetchTrades('o1')).toEqual([{ id: 't1' }]);
      expect(calls).toHaveLength(4);
      expect(slept).toEqual([250, 2_000]);
    },
  );

  it('never retries a 5xx response whose envelope declares retryable: false', async () => {
    const { fn, calls } = fakeFetch(
      apiError(504, 'QUERY_TIMEOUT', 'narrow the window', { retryable: false }),
    );
    const { client, slept } = clientWithSleep(fn, { retryOn5xx: true });
    const err = await client.router.fetchMarkets().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PredictefyError);
    expect(err).toMatchObject({ status: 504, code: 'QUERY_TIMEOUT', retryable: false });
    expect(calls).toHaveLength(1);
    expect(slept).toEqual([]);
  });

  it('retries at most once on consecutive 503 responses and surfaces the second error', async () => {
    const { fn, calls } = fakeFetch(
      apiError(503, 'PLATFORM_UNAVAILABLE', 'first', {
        retryable: true,
        headers: { 'retry-after': '0' },
      }),
      apiError(503, 'CATALOG_UNAVAILABLE', 'second', {
        retryable: true,
        requestId: 'req-second',
      }),
    );
    const { client, slept } = clientWithSleep(fn, { retryOn5xx: true });
    const err = await client.router.fetchMarkets().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PlatformUnavailableError);
    expect(err).toMatchObject({
      status: 503,
      code: 'CATALOG_UNAVAILABLE',
      message: 'second',
      requestId: 'req-second',
      retryable: true,
    });
    expect(calls).toHaveLength(2);
    expect(slept).toEqual([0]);
  });

  it('does not retry a 5xx when the caller aborts before or during backoff', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const { fn: fn1, calls: calls1 } = fakeFetch(new Response('bad gateway', { status: 502 }));
    const http1 = new HttpClient({
      baseUrl: 'https://api.test',
      retryOn5xx: true,
      fetchFn: fn1,
      sleep: async () => {},
    });
    await expect(
      http1.request('GET', '/api/router/fetchMarkets', { signal: preAborted.signal }),
    ).rejects.toMatchObject({ status: 502 });
    expect(calls1).toHaveLength(1);

    const midAborted = new AbortController();
    const { fn: fn2, calls: calls2 } = fakeFetch(
      apiError(503, 'CATALOG_UNAVAILABLE', 'slow', { retryable: true }),
    );
    const http2 = new HttpClient({
      baseUrl: 'https://api.test',
      retryOn5xx: true,
      fetchFn: fn2,
      sleep: async () => {
        midAborted.abort();
      },
    });
    await expect(
      http2.request('GET', '/api/router/fetchMarkets', { signal: midAborted.signal }),
    ).rejects.toMatchObject({ status: 503, code: 'CATALOG_UNAVAILABLE' });
    expect(calls2).toHaveLength(1);
  });

  it('never auto-retries POST requests even when retryOn5xx is enabled on the client', async () => {
    const { fn, calls } = fakeFetch(new Response('bad gateway', { status: 502 }));
    const { client, slept } = clientWithSleep(fn, { retryOn5xx: true });
    await expect(client.polymarket.fetchOrderBooks(['o1'])).rejects.toMatchObject({
      status: 502,
      code: 'HTTP_502',
    });
    expect(calls).toHaveLength(1);
    expect(slept).toEqual([]);
  });

  it('tracks 429 and transient 5xx retry budgets independently', async () => {
    const { fn, calls } = fakeFetch(
      apiError(429, 'RATE_LIMITED', 'slow down', {
        retryable: true,
        headers: { 'retry-after': '0' },
      }),
      apiError(503, 'CATALOG_UNAVAILABLE', 'restarting', {
        retryable: true,
        headers: { 'retry-after': '0' },
      }),
      ok([{ marketId: 'm1' }]),
    );
    const { client, slept } = clientWithSleep(fn, { retryOn429: true, retryOn5xx: true });
    expect(await client.router.fetchMarkets()).toEqual([{ marketId: 'm1' }]);
    expect(calls).toHaveLength(3);
    expect(slept).toEqual([0, 0]);
  });

  it('bounds 5xx retry backoff within timeoutMs and skips retries that exceed remaining time', async () => {
    const { fn: fn1, calls: calls1 } = fakeFetch(
      apiError(503, 'CATALOG_UNAVAILABLE', 'busy', {
        retryable: true,
        headers: { 'retry-after': '5' },
      }),
      ok([{ marketId: 'm1' }]),
    );
    const slept1: number[] = [];
    const http1 = new HttpClient({
      baseUrl: 'https://api.test',
      retryOn5xx: true,
      timeoutMs: 100,
      fetchFn: fn1,
      sleep: async (ms) => {
        slept1.push(ms);
      },
    });
    await expect(http1.request('GET', '/api/router/fetchMarkets')).rejects.toMatchObject({
      status: 503,
      code: 'CATALOG_UNAVAILABLE',
    });
    expect(calls1).toHaveLength(1);
    expect(slept1).toEqual([]);

    const { fn: fn2, calls: calls2 } = fakeFetch(
      apiError(503, 'CATALOG_UNAVAILABLE', 'busy', { retryable: true }),
      ok([{ marketId: 'm1' }]),
    );
    const slept2: number[] = [];
    const http2 = new HttpClient({
      baseUrl: 'https://api.test',
      retryOn5xx: true,
      timeoutMs: 100,
      fetchFn: fn2,
      sleep: async (ms) => {
        slept2.push(ms);
      },
    });
    await expect(http2.request('GET', '/api/router/fetchMarkets')).rejects.toMatchObject({
      status: 503,
      code: 'CATALOG_UNAVAILABLE',
    });
    expect(calls2).toHaveLength(1);
    expect(slept2).toEqual([]);

    const { fn: fn3, calls: calls3 } = fakeFetch(
      apiError(503, 'CATALOG_UNAVAILABLE', 'slow-sleep', {
        retryable: true,
        headers: { 'retry-after': '0' },
      }),
      ok([{ marketId: 'm1' }]),
    );
    const http3 = new HttpClient({
      baseUrl: 'https://api.test',
      retryOn5xx: true,
      timeoutMs: 40,
      fetchFn: fn3,
      sleep: () => new Promise<void>(() => {}),
    });
    const started = Date.now();
    await expect(http3.request('GET', '/api/router/fetchMarkets')).rejects.toMatchObject({
      status: 503,
      code: 'CATALOG_UNAVAILABLE',
    });
    expect(Date.now() - started).toBeLessThan(250);
    expect(calls3).toHaveLength(1);
  });

  it('forwards retryOn5xx to client.exec for GETs without retrying exec POSTs', async () => {
    const { fn, calls } = fakeFetch(
      apiError(503, 'PLATFORM_UNAVAILABLE', 'restarting', {
        retryable: true,
        headers: { 'retry-after': '0' },
      }),
      ok([{ venue: 'kalshi' }]),
    );
    const { client, slept } = clientWithSleep(fn, { retryOn5xx: true });
    expect(await client.exec.execListVenues()).toEqual([{ venue: 'kalshi' }]);
    expect(calls).toHaveLength(2);
    expect(slept).toEqual([0]);
  });

  it('never treats a mis-statused 503 body with non-object error as crashing decode', async () => {
    const { fn, calls } = fakeFetch(
      jsonResponse({ success: false, error: 'temporary' }, { status: 503 }),
      ok([{ marketId: 'm1' }]),
    );
    const { client } = clientWithSleep(fn, { retryOn5xx: true });
    expect(await client.router.fetchMarkets()).toEqual([{ marketId: 'm1' }]);
    expect(calls).toHaveLength(2);
  });
});

describe('non-replayable POST transport error retryability', () => {
  it('marks a dropped non-replayable POST as retryable: false', async () => {
    const { fn, calls } = fakeFetch(
      Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
      }),
    );
    const http = new HttpClient({
      baseUrl: 'https://api.test',
      fetchFn: fn,
      sleep: async () => {},
    });
    const err = await http.request('POST', '/x', { body: {} }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NetworkError);
    expect(err).toMatchObject({ code: 'NETWORK_ERROR', status: 0, retryable: false });
    expect(calls).toHaveLength(1);
  });

  it('respects retryableTransportError without auto-retrying and keeps redirects non-retryable', async () => {
    const dropped = () =>
      Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
      });
    const { fn, calls } = fakeFetch(dropped());
    const http = new HttpClient({
      baseUrl: 'https://api.test',
      fetchFn: fn,
      sleep: async () => {},
    });
    const err = await http
      .request('POST', '/x', { body: {}, retryableTransportError: true })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NetworkError);
    expect(err).toMatchObject({ code: 'NETWORK_ERROR', status: 0, retryable: true });
    expect(calls).toHaveLength(1);

    const redirected = fakeFetch(
      Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('unexpected redirect'), {
          code: 'ERR_UNEXPECTED_REDIRECT',
        }),
      }),
    );
    const redirectHttp = new HttpClient({
      baseUrl: 'https://api.test',
      fetchFn: redirected.fn,
      sleep: async () => {},
    });
    await expect(
      redirectHttp.request('POST', '/x', { body: {}, retryableTransportError: true }),
    ).rejects.toMatchObject({ code: 'NETWORK_ERROR', status: 0, retryable: false });
    expect(redirected.calls).toHaveLength(1);
  });

  it('preserves retryable flags across concurrent keyed, keyless, and dry-run order drops', async () => {
    const dropped = () =>
      Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
      });
    const fn: typeof fetch = async () => {
      await Promise.resolve();
      throw dropped();
    };
    const { client } = clientWithSleep(fn);
    const order = { venue: 'polymarket', order: { maker: '0xabc' } };
    const [keyed, keyless, dryRun] = await Promise.all([
      client.exec.buildOrder({ ...order, idempotencyKey: 'k-1' }).catch((e: unknown) => e),
      client.exec.buildOrder(order).catch((e: unknown) => e),
      client.exec.buildOrder({ ...order, dryRun: true }).catch((e: unknown) => e),
    ]);
    expect(keyed).toMatchObject({ code: 'EXECUTION_OUTCOME_UNKNOWN', retryable: true });
    expect(keyless).toMatchObject({ code: 'EXECUTION_OUTCOME_UNKNOWN', retryable: false });
    expect(dryRun).toMatchObject({ code: 'NETWORK_ERROR', retryable: true });
  });
});

describe('fetchMarkets batch ids boundary validation', () => {
  it('trims valid padded ids without mutating frozen caller input', async () => {
    const { fn, calls } = fakeFetch(ok([{ marketId: 'a' }]));
    const { client } = clientWithSleep(fn);
    const ids = Object.freeze([' polymarket:a ', 'kalshi:b']);
    const params = Object.freeze({ ids: ids as string[] });
    await client.router.fetchMarkets(params);
    expect(parseUrl(calls[0]!.url).params.get('ids')).toBe('polymarket:a,kalshi:b');
    expect(ids).toEqual([' polymarket:a ', 'kalshi:b']);
  });

  it('rejects null, empty, oversized, sparse, bad-type, and blank ids before sending', async () => {
    const sparse = new Array<string>(2);
    sparse[0] = 'polymarket:a';
    const oversized = Array.from({ length: 81 }, (_, i) => `polymarket:m${i}`);
    const smuggled81 = oversized.join(',');
    const invalidCases: unknown[] = [
      null,
      'polymarket:a',
      123,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      {},
      [],
      sparse,
      ['polymarket:a', '   '],
      ['polymarket:a', ''],
      ['polymarket:a', null],
      ['polymarket:a', Number.NaN],
      ['polymarket:a,kalshi:b'],
      [' polymarket:a , kalshi:b '],
      [' , '],
      [smuggled81],
      oversized,
    ];
    const { fn, calls } = fakeFetch();
    const { client } = clientWithSleep(fn);
    for (const ids of invalidCases) {
      const err = await client.router
        .fetchMarkets({ ids: ids as string[] })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ValidationError);
      expect(err).toMatchObject({ status: 400, code: 'INVALID_QUERY_PARAM', retryable: false });
    }
    expect(calls).toHaveLength(0);
  });
});
