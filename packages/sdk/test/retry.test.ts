// retry.test.ts — the ONE automatic 429 retry: honors Retry-After (delta-seconds,
// HTTP-date, absent → 1s default, clamped), retries exactly once, opt-out works.
// It also honors the envelope's `retryable` flag (the server, not the status, decides)
// and always finishes the discarded 429 body — an abandoned body holds the connection open.
import { Readable } from 'node:stream';
import { describe, it, expect } from '@jest/globals';
import { Predictefy, RateLimitedError } from '../src/index.js';
import { HttpClient } from '../src/http.js';
import { fakeFetch, ok, apiError, jsonResponse } from './helpers.js';

function rateLimited(headers: Record<string, string> = {}): Response {
  return apiError(429, 'RATE_LIMITED', 'rate limit exceeded — retry shortly', {
    retryable: true,
    headers,
  });
}

/** A 429 whose envelope omits `retryable` entirely — the retry then falls back to the status. */
function rateLimitedNoFlag(headers: Record<string, string> = {}): Response {
  return jsonResponse(
    { success: false, error: { code: 'RATE_LIMITED', message: 'rate limit exceeded' } },
    { status: 429, headers },
  );
}

/** A 429 body that never finishes arriving, counting the cancellations it receives:
 *  `pull` never resolves, so every read on it hangs until someone cancels the stream. */
function stalledRateLimited(onCancel: () => void): Response {
  return new Response(
    new ReadableStream({
      pull() {
        return new Promise<void>(() => {});
      },
      cancel() {
        onCancel();
      },
    }),
    { status: 429, headers: { 'retry-after': '0', 'content-type': 'application/json' } },
  );
}

function clientWithSleep(fn: typeof fetch): { client: Predictefy; slept: number[] } {
  const slept: number[] = [];
  const client = new Predictefy({
    apiKey: 'pk_test',
    fetch: fn,
    sleep: async (ms) => {
      slept.push(ms);
    },
  });
  return { client, slept };
}

describe('automatic 429 retry', () => {
  it('retries once after Retry-After seconds and succeeds', async () => {
    const { fn, calls } = fakeFetch(rateLimited({ 'retry-after': '2' }), ok([]));
    const { client, slept } = clientWithSleep(fn);
    const markets = await client.polymarket.fetchMarkets();
    expect(markets).toEqual([]);
    expect(calls).toHaveLength(2);
    expect(slept).toEqual([2000]);
  });

  it('defaults to a 1s delay when Retry-After is absent', async () => {
    const { fn, calls } = fakeFetch(rateLimited(), ok([]));
    const { client, slept } = clientWithSleep(fn);
    await client.polymarket.fetchMarkets();
    expect(calls).toHaveLength(2);
    expect(slept).toEqual([1000]);
  });

  it('honors an HTTP-date Retry-After (delay until that instant)', async () => {
    const date = new Date(Date.now() + 5000).toUTCString();
    const { fn } = fakeFetch(rateLimited({ 'retry-after': date }), ok([]));
    const { client, slept } = clientWithSleep(fn);
    await client.polymarket.fetchMarkets();
    expect(slept).toHaveLength(1);
    expect(slept[0]!).toBeGreaterThan(2000);
    expect(slept[0]!).toBeLessThanOrEqual(5000);
  });

  it('clamps an oversized Retry-After to 30s', async () => {
    const { fn } = fakeFetch(rateLimited({ 'retry-after': '9999' }), ok([]));
    const { client, slept } = clientWithSleep(fn);
    await client.polymarket.fetchMarkets();
    expect(slept).toEqual([30000]);
  });

  it('throws RateLimitedError after a second consecutive 429 (exactly one retry)', async () => {
    const { fn, calls } = fakeFetch(
      rateLimited({ 'retry-after': '1' }),
      rateLimited({ 'retry-after': '3' }),
    );
    const { client, slept } = clientWithSleep(fn);
    const err = await client.polymarket.fetchMarkets().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitedError);
    expect(calls).toHaveLength(2);
    expect(slept).toEqual([1000]);
    // The surfaced error carries the SECOND response's Retry-After.
    expect((err as RateLimitedError).retryAfterMs).toBe(3000);
  });

  it('retryOn429: false throws immediately without sleeping', async () => {
    const { fn, calls } = fakeFetch(rateLimited({ 'retry-after': '2' }));
    const slept: number[] = [];
    const client = new Predictefy({
      apiKey: 'pk_test',
      fetch: fn,
      retryOn429: false,
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    await expect(client.polymarket.fetchMarkets()).rejects.toBeInstanceOf(RateLimitedError);
    expect(calls).toHaveLength(1);
    expect(slept).toEqual([]);
  });

  it('never auto-retries a POST by default (replay could double upstream work/charges)', async () => {
    const { fn, calls } = fakeFetch(rateLimited({ 'retry-after': '1' }));
    const { client, slept } = clientWithSleep(fn);
    await expect(client.polymarket.fetchOrderBooks(['o-1'])).rejects.toBeInstanceOf(
      RateLimitedError,
    );
    expect(calls).toHaveLength(1);
    expect(slept).toEqual([]);
  });

  it('pins the no-retry default on EVERY public POST verb (exec price, checkout)', async () => {
    // Regression pin: if a future change opts these calls into the 429 retry,
    // this fails — getExecutionPrice/checkout must never silently replay.
    const { fn, calls } = fakeFetch(rateLimited(), rateLimited());
    const { client, slept } = clientWithSleep(fn);
    await expect(
      client.kalshi.getExecutionPrice({ bids: [], asks: [] }, 'buy', 1),
    ).rejects.toBeInstanceOf(RateLimitedError);
    await expect(client.billing.checkout({ packId: 'starter' })).rejects.toBeInstanceOf(
      RateLimitedError,
    );
    expect(calls).toHaveLength(2); // exactly one call each — no replays
    expect(slept).toEqual([]);
  });

  it('a per-request opt-in retries a POST once', async () => {
    const { fn, calls } = fakeFetch(rateLimited({ 'retry-after': '1' }), ok({}));
    const slept: number[] = [];
    const http = new HttpClient({
      baseUrl: 'https://api.test',
      apiKey: 'pk_test',
      fetchFn: fn,
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    const env = await http.request('POST', '/api/polymarket/fetchOrderBooks', {
      body: { args: [['o-1']] },
      retryOn429: true, // explicit per-request opt-in
    });
    expect(env.data).toEqual({});
    expect(calls).toHaveLength(2);
    expect(slept).toEqual([1000]);
    expect(calls[1]!.body).toBe(calls[0]!.body); // identical replay
  });

  it('a per-request retryOn429:false opts a GET out of the retry', async () => {
    const { fn, calls } = fakeFetch(rateLimited());
    const slept: number[] = [];
    const http = new HttpClient({
      baseUrl: 'https://api.test',
      fetchFn: fn,
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    await expect(
      http.request('GET', '/api/polymarket/fetchMarkets', { retryOn429: false }),
    ).rejects.toBeInstanceOf(RateLimitedError);
    expect(calls).toHaveLength(1);
    expect(slept).toEqual([]);
  });
});

describe("the 429 envelope's retryable flag decides the retry", () => {
  it('does NOT retry a 429 the server declared permanent (explicit retryable:false)', async () => {
    const { fn, calls } = fakeFetch(
      apiError(429, 'RATE_LIMITED', 'daily quota exhausted — retrying will not help', {
        retryable: false,
        headers: { 'retry-after': '2' },
      }),
    );
    const { client, slept } = clientWithSleep(fn);
    const err = (await client.polymarket
      .fetchMarkets()
      .catch((e: unknown) => e)) as RateLimitedError;
    expect(err).toBeInstanceOf(RateLimitedError);
    expect(calls).toHaveLength(1); // no replay: the server said a second try cannot succeed
    expect(slept).toEqual([]); // and no pointless backoff before surfacing it
    expect(err.retryable).toBe(false); // the flag is surfaced, never overwritten by the status
    expect(err.retryAfterMs).toBe(2000);
    expect(err.code).toBe('RATE_LIMITED');
    expect(err.message).toBe('daily quota exhausted — retrying will not help');
  });

  it('surfaces retryable:false with the retry already opted out (retryOn429:false)', async () => {
    const { fn, calls } = fakeFetch(apiError(429, 'RATE_LIMITED', 'quota exhausted'));
    const slept: number[] = [];
    const client = new Predictefy({
      apiKey: 'pk_test',
      fetch: fn,
      retryOn429: false,
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    const err = (await client.polymarket
      .fetchMarkets()
      .catch((e: unknown) => e)) as RateLimitedError;
    expect(err).toBeInstanceOf(RateLimitedError);
    expect(err.retryable).toBe(false);
    expect(calls).toHaveLength(1);
    expect(slept).toEqual([]);
  });

  it('still retries a 429 whose envelope carries NO flag (status fallback)', async () => {
    const { fn, calls } = fakeFetch(rateLimitedNoFlag(), ok([]));
    const { client, slept } = clientWithSleep(fn);
    expect(await client.polymarket.fetchMarkets()).toEqual([]);
    expect(calls).toHaveLength(2);
    expect(slept).toEqual([1000]);
  });

  it('reports retryable:true on a second flagless 429 (the 429 status still means "later")', async () => {
    const { fn, calls } = fakeFetch(rateLimitedNoFlag(), rateLimitedNoFlag());
    const { client } = clientWithSleep(fn);
    const err = (await client.polymarket
      .fetchMarkets()
      .catch((e: unknown) => e)) as RateLimitedError;
    expect(err).toBeInstanceOf(RateLimitedError);
    expect(err.retryable).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it('retries a 429 whose body is not JSON at all (an unparseable envelope decides nothing)', async () => {
    const { fn, calls } = fakeFetch(
      new Response('<html>rate limited</html>', {
        status: 429,
        headers: { 'retry-after': '1' },
      }),
      ok([]),
    );
    const { client, slept } = clientWithSleep(fn);
    expect(await client.polymarket.fetchMarkets()).toEqual([]);
    expect(calls).toHaveLength(2);
    expect(slept).toEqual([1000]);
  });
});

describe('the discarded 429 body is always finished', () => {
  it('consumes the first 429 body before issuing the retry', async () => {
    const limited = rateLimited({ 'retry-after': '1' });
    const { fn, calls } = fakeFetch(limited, ok([]));
    const { client } = clientWithSleep(fn);
    await client.polymarket.fetchMarkets();
    expect(calls).toHaveLength(2);
    // An unconsumed body keeps the connection open (undici) — the leak this pins shut.
    expect(limited.bodyUsed).toBe(true);
  });

  it('cancels a 429 body that never arrives, then retries anyway', async () => {
    let cancelled = 0;
    const { fn, calls } = fakeFetch(
      stalledRateLimited(() => {
        cancelled += 1;
      }),
      ok([]),
    );
    const slept: number[] = [];
    const http = new HttpClient({
      baseUrl: 'https://api.test',
      fetchFn: fn,
      retryBodyDeadlineMs: 50, // a real deadline, so this test stays well under a second
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    const env = await http.request('GET', '/api/polymarket/fetchMarkets');
    expect(env.data).toEqual([]);
    expect(cancelled).toBe(1);
    expect(calls).toHaveLength(2); // a body that never arrives decides nothing: still retried
    expect(slept).toEqual([0]);
  });

  it('a caller that stops during the bounded read gets the rate limit, not a second request', async () => {
    const controller = new AbortController();
    let cancelled = 0;
    const { fn, calls } = fakeFetch(
      stalledRateLimited(() => {
        cancelled += 1;
      }),
      ok([]),
    );
    // The caller stops WHILE the 429 body is still arriving: a timer fires strictly after
    // the microtasks that carry request() from the fetch into the bounded read.
    const stoppingFetch: typeof fetch = async (input, init) => {
      const res = await fn(input, init);
      setTimeout(() => controller.abort(), 0);
      return res;
    };
    const slept: number[] = [];
    const http = new HttpClient({
      baseUrl: 'https://api.test',
      fetchFn: stoppingFetch,
      retryBodyDeadlineMs: 500, // never reached if the abort lands; keeps a regression fast
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    const err = (await http
      .request('GET', '/api/polymarket/fetchMarkets', { signal: controller.signal })
      .catch((e: unknown) => e)) as RateLimitedError;
    expect(err).toBeInstanceOf(RateLimitedError);
    expect(cancelled).toBe(1); // the abandoned body is still released
    expect(calls).toHaveLength(1); // nothing is re-requested for a caller that has gone away
    expect(slept).toEqual([]);
  });
});

describe('EVERY 429 body is read under the deadline, not just the discarded one', () => {
  it('bounds a SECOND stalled 429 instead of hanging the caller forever', async () => {
    let cancelled = 0;
    const { fn, calls } = fakeFetch(
      rateLimited({ 'retry-after': '0' }), // a normal first 429, so the retry proceeds
      stalledRateLimited(() => {
        cancelled += 1;
      }), // the retry's own answer never finishes arriving
    );
    const slept: number[] = [];
    const http = new HttpClient({
      baseUrl: 'https://api.test',
      fetchFn: fn,
      retryBodyDeadlineMs: 50,
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    const err = (await http
      .request('GET', '/api/polymarket/fetchMarkets')
      .catch((e: unknown) => e)) as RateLimitedError;
    expect(err).toBeInstanceOf(RateLimitedError);
    expect(cancelled).toBe(1); // the second body is released too
    expect(calls).toHaveLength(2);
    expect(slept).toEqual([0]);
  });

  it('bounds a stalled 429 even with the retry opted out (nothing to discard, still no hang)', async () => {
    let cancelled = 0;
    const { fn, calls } = fakeFetch(
      stalledRateLimited(() => {
        cancelled += 1;
      }),
    );
    const http = new HttpClient({
      baseUrl: 'https://api.test',
      fetchFn: fn,
      retryOn429: false,
      retryBodyDeadlineMs: 50,
      sleep: async () => {},
    });
    const err = (await http
      .request('GET', '/api/polymarket/fetchMarkets')
      .catch((e: unknown) => e)) as RateLimitedError;
    expect(err).toBeInstanceOf(RateLimitedError);
    expect(cancelled).toBe(1);
    expect(calls).toHaveLength(1);
  });

  it('surfaces the SECOND response for the flag and the Retry-After it reports', async () => {
    const { fn, calls } = fakeFetch(
      rateLimited({ 'retry-after': '1' }), // retryable:true → the retry proceeds
      apiError(429, 'RATE_LIMIT_EXCEEDED', 'quota exhausted', {
        retryable: false,
        headers: { 'retry-after': '7' },
      }),
    );
    const { client, slept } = clientWithSleep(fn);
    const err = (await client.polymarket
      .fetchMarkets()
      .catch((e: unknown) => e)) as RateLimitedError;
    expect(err).toBeInstanceOf(RateLimitedError);
    expect(calls).toHaveLength(2);
    expect(slept).toEqual([1000]); // only the FIRST response's backoff was ever served
    expect(err.code).toBe('RATE_LIMIT_EXCEEDED');
    expect(err.retryable).toBe(false);
    expect(err.retryAfterMs).toBe(7000);
  });

  it('stops buffering a 429 body that never stops growing, then retries', async () => {
    let cancelled = 0;
    let chunks = 0;
    const flood = new Response(
      new ReadableStream({
        pull(controller) {
          // 4 MiB ceiling caps the TEST, not the client: without the byte cap the read
          // would otherwise buffer for the whole deadline.
          if (chunks >= 64) return controller.close();
          chunks += 1;
          controller.enqueue(new Uint8Array(64 * 1024));
        },
        cancel() {
          cancelled += 1;
        },
      }),
      { status: 429, headers: { 'retry-after': '0', 'content-type': 'application/json' } },
    );
    const { fn, calls } = fakeFetch(flood, ok([]));
    const http = new HttpClient({
      baseUrl: 'https://api.test',
      fetchFn: fn,
      sleep: async () => {},
    });
    const env = await http.request('GET', '/api/polymarket/fetchMarkets');
    expect(env.data).toEqual([]);
    expect(cancelled).toBe(1); // the cap released the body itself
    expect(chunks).toBeLessThan(8); // 256 KiB of 64 KiB chunks, not the full flood
    expect(calls).toHaveLength(2); // an oversized body decides nothing: still retried
  });
});

/** A 429 as node-fetch returns it: the body is a Node stream, which has no getReader(). */
function nodeStreamRateLimited(body: Readable): Response {
  const res = new Response(null, { status: 429, headers: { 'retry-after': '3' } });
  Object.defineProperty(res, 'body', { value: body });
  return res;
}
const envelope = (retryable: boolean): Buffer =>
  Buffer.from(JSON.stringify({ success: false, error: { code: 'RATE_LIMITED', retryable } }));

describe('429 from an injected fetch with a Node stream body', () => {
  it('waits Retry-After and retries once', async () => {
    const body = Readable.from([envelope(true)]);
    const { fn, calls } = fakeFetch(nodeStreamRateLimited(body), ok([]));
    const { client, slept } = clientWithSleep(fn);
    await expect(client.polymarket.fetchMarkets()).resolves.toHaveLength(0);
    expect(slept).toEqual([3_000]);
    expect(calls).toHaveLength(2);
  });

  it('throws RateLimitedError, and honors retryable: false', async () => {
    const body = Readable.from([envelope(false)]);
    const { fn, calls } = fakeFetch(nodeStreamRateLimited(body));
    const err = await clientWithSleep(fn)
      .client.polymarket.fetchMarkets()
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitedError);
    expect(err).toMatchObject({ code: 'RATE_LIMITED', retryable: false, retryAfterMs: 3_000 });
    expect(calls).toHaveLength(1);
  });

  it('destroys a body that never arrives', async () => {
    const body = new Readable({ read() {} });
    const { fn } = fakeFetch(nodeStreamRateLimited(body));
    const http = new HttpClient({
      baseUrl: 'https://api.test',
      fetchFn: fn,
      retryOn429: false,
      retryBodyDeadlineMs: 20,
    });
    await expect(http.request('GET', '/v1/x')).rejects.toBeInstanceOf(RateLimitedError);
    expect(body.destroyed).toBe(true);
  });
});
