// http-transport-retry.test.ts — the transport-failure retry. When fetch itself throws
// (undici's `TypeError: fetch failed`: a load balancer reset the socket during a backend
// roll, a DNS blip, a connect timeout), a GET is retried twice with a short, growing,
// bounded backoff, and the final NetworkError names undici's `cause` so a caller can tell
// a Wi-Fi drop from a server reset. A POST stays single-shot unless the request opts in,
// an aborted caller is never retried, the API key never reaches the message, and the 429
// retry is untouched. Zero network: the injected fetch fails on cue, and the injected sleep
// records each backoff and returns at once (delays are asserted through it, never timed).
import { describe, it, expect } from '@jest/globals';
import { NetworkError } from '../src/errors.js';
import { HttpClient } from '../src/http.js';
import { apiError, fakeFetch, ok } from './helpers.js';

const BASE_URL = 'https://api.test';

/** What undici's fetch throws on a transport failure: a bare `fetch failed`, with the real
 *  reason (when it has one) on `cause`. */
function fetchFailed(cause?: Error): TypeError {
  const err = new TypeError('fetch failed');
  return cause === undefined ? err : Object.assign(err, { cause });
}

/** The socket was reset under a request in flight (e.g. by a load balancer during a roll). */
function econnreset(): TypeError {
  return fetchFailed(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
}

/** The server accepted the request but sent no response headers in time (undici's
 *  headersTimeout, five minutes by default). */
function headersTimeout(): TypeError {
  return fetchFailed(
    Object.assign(new Error('Headers Timeout Error'), { code: 'UND_ERR_HEADERS_TIMEOUT' }),
  );
}

// Far past the 3 attempts these tests expect: only a runaway retry loop ever gets here.
const RUNAWAY_ATTEMPTS = 10;

/** A fetch whose every attempt fails at the transport layer, recording each attempt. A
 *  runaway retry loop would spin on microtasks forever (starving Jest's own timeout), so
 *  past RUNAWAY_ATTEMPTS it answers with a success instead: the test then fails on its
 *  attempt count or its expected rejection rather than hanging the suite. */
function failingFetch(fail: () => Error): { fn: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const fn: typeof fetch = async (input) => {
    calls.push(String(input));
    if (calls.length > RUNAWAY_ATTEMPTS) return ok('runaway retry loop');
    throw fail();
  };
  return { fn, calls };
}

/** An HttpClient over `fetchFn` whose sleep records each requested delay and resolves at once. */
function clientWith(fetchFn: typeof fetch, apiKey?: string): { http: HttpClient; slept: number[] } {
  const slept: number[] = [];
  const http = new HttpClient({
    baseUrl: BASE_URL,
    apiKey,
    fetchFn,
    sleep: async (ms) => {
      slept.push(ms);
    },
  });
  return { http, slept };
}

/** An HttpClient whose caller stops DURING the first backoff: the injected sleep aborts the
 *  caller's signal, then ends the way `ending` says. 'reject' rejects with the abort reason;
 *  'resolve' returns early, which is what the default sleepUntilAborted does on an abort. */
function clientStoppedDuringBackoff(
  fetchFn: typeof fetch,
  ending: 'reject' | 'resolve',
): { http: HttpClient; slept: number[]; signal: AbortSignal } {
  const controller = new AbortController();
  const stop = new Error('caller stopped');
  const slept: number[] = [];
  const http = new HttpClient({
    baseUrl: BASE_URL,
    fetchFn,
    sleep: async (ms) => {
      slept.push(ms);
      controller.abort(stop);
      if (ending === 'reject') throw stop;
    },
  });
  return { http, slept, signal: controller.signal };
}

describe('a GET that fails at the transport layer', () => {
  it('retries twice with a growing, bounded backoff, then succeeds', async () => {
    const book = { bids: [], asks: [] };
    const { fn, calls } = fakeFetch(econnreset(), econnreset(), ok(book));
    const { http, slept } = clientWith(fn);
    await expect(http.request('GET', '/x')).resolves.toEqual({ success: true, data: book });
    expect(calls).toHaveLength(3); // 1 attempt + 2 retries
    // One backoff before each retry: long enough for a rolling backend to come back, short
    // enough that a single order-book read never stalls for long.
    expect(slept).toHaveLength(2);
    expect(slept[0]!).toBeGreaterThanOrEqual(100);
    expect(slept[0]!).toBeLessThanOrEqual(1000);
    expect(slept[1]!).toBeGreaterThanOrEqual(slept[0]!);
    expect(slept[1]!).toBeLessThanOrEqual(2000);
  });

  it('names the cause in the error once the retry budget is spent', async () => {
    const { fn, calls } = failingFetch(econnreset);
    const { http } = clientWith(fn);
    const err = (await http.request('GET', '/x').catch((e: unknown) => e)) as NetworkError;
    expect(err).toBeInstanceOf(NetworkError);
    expect(err).toMatchObject({ code: 'NETWORK_ERROR', status: 0, retryable: true });
    // e.g. 'request failed: fetch failed (ECONNRESET)': a server-side reset, not a Wi-Fi drop.
    expect(err.message).toContain('fetch failed');
    expect(err.message).toContain('ECONNRESET');
    expect(calls).toHaveLength(3); // 1 attempt + 2 retries, then it gives up
  });

  it('shows the cause message when the cause has no code', async () => {
    const { fn } = failingFetch(() => fetchFailed(new Error('getaddrinfo EAI_AGAIN api.example')));
    const { http } = clientWith(fn);
    const err = (await http.request('GET', '/x').catch((e: unknown) => e)) as NetworkError;
    expect(err).toBeInstanceOf(NetworkError);
    expect(err.message).toContain('EAI_AGAIN'); // a DNS blip on the caller's side
  });

  it('keeps the plain message when there is no cause at all', async () => {
    const { fn } = failingFetch(() => fetchFailed());
    const { http } = clientWith(fn);
    const err = (await http.request('GET', '/x').catch((e: unknown) => e)) as NetworkError;
    expect(err).toBeInstanceOf(NetworkError);
    // Exact, so no 'undefined' (or any other placeholder) can leak into the text.
    expect(err.message).toBe('request failed: fetch failed');
  });

  it('is not retried when the server accepted it and never answered', async () => {
    // 2026-09-30 (KFETCH): a response-phase timeout is a server that is up but stuck, not a
    // blip a short backoff rides out. undici waits five minutes for headers by default, so a
    // replay would triple that wait before the caller hears anything.
    const { fn, calls } = failingFetch(headersTimeout);
    const { http, slept } = clientWith(fn);
    const err = (await http.request('GET', '/x').catch((e: unknown) => e)) as NetworkError;
    expect(err).toBeInstanceOf(NetworkError);
    expect(err.message).toContain('UND_ERR_HEADERS_TIMEOUT');
    expect(calls).toHaveLength(1);
    expect(slept).toEqual([]);
  });
});

describe('a POST that fails at the transport layer', () => {
  it('is not retried by default', async () => {
    // A POST may have reached the server, and a replay could double a write or a credit
    // debit: the same rule the 429 retry already applies.
    const { fn, calls } = failingFetch(econnreset);
    const { http, slept } = clientWith(fn);
    await expect(http.request('POST', '/x', { body: {} })).rejects.toBeInstanceOf(NetworkError);
    expect(calls).toHaveLength(1);
    expect(slept).toEqual([]);
  });

  it('retries like a GET when the request opts in', async () => {
    const { fn, calls } = failingFetch(econnreset);
    const { http } = clientWith(fn);
    const request = http.request('POST', '/x', {
      body: {},
      retryOnTransportFailure: true,
    });
    await expect(request).rejects.toBeInstanceOf(NetworkError);
    expect(calls).toHaveLength(3); // 1 attempt + 2 retries, exactly like a GET
  });
});

describe('an aborted caller is never retried', () => {
  // Either the transport NetworkError or the abort reason may surface. What matters is that
  // nothing more is sent, and no further backoff is served, for a caller that has gone away.
  it('makes one attempt and no backoff when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const { fn, calls } = failingFetch(econnreset);
    const { http, slept } = clientWith(fn);
    await expect(http.request('GET', '/x', { signal: controller.signal })).rejects.toBeDefined();
    expect(calls).toHaveLength(1);
    expect(slept).toEqual([]);
  });

  it('makes no further attempt when the signal aborts during a backoff that rejects', async () => {
    const { fn, calls } = failingFetch(econnreset);
    const { http, slept, signal } = clientStoppedDuringBackoff(fn, 'reject');
    await expect(http.request('GET', '/x', { signal })).rejects.toBeDefined();
    expect(slept).toHaveLength(1); // the first backoff started, and the abort ended it
    expect(calls).toHaveLength(1); // no second attempt
  });

  it('makes no further attempt when the signal aborts during a backoff that ends early', async () => {
    // The default sleepUntilAborted RESOLVES early on an abort rather than rejecting, so the
    // loop has to check the signal after the wait, as the 429 path already does.
    const { fn, calls } = failingFetch(econnreset);
    const { http, slept, signal } = clientStoppedDuringBackoff(fn, 'resolve');
    await expect(http.request('GET', '/x', { signal })).rejects.toBeDefined();
    expect(slept).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });
});

describe('the API key in a transport failure', () => {
  it('is redacted from the cause text the error appends', async () => {
    const KEY = 'sk_test_secret123';
    // e.g. a proxy that echoes the Authorization header in its failure text.
    const { fn } = failingFetch(() => fetchFailed(new Error(`proxy refused Bearer ${KEY}`)));
    const { http } = clientWith(fn, KEY);
    const err = (await http.request('GET', '/x').catch((e: unknown) => e)) as NetworkError;
    expect(err).toBeInstanceOf(NetworkError);
    // Not vacuous: the cause text IS appended (today it is dropped), with the key redacted.
    expect(err.message).toContain('Bearer [redacted]');
    expect(err.message).not.toContain(KEY);
  });
});

describe('the 429 retry beside the transport retry', () => {
  it('still retries a GET once after a 429 and succeeds', async () => {
    const { fn, calls } = fakeFetch(
      apiError(429, 'RATE_LIMITED', 'rate limit exceeded', {
        retryable: true,
        headers: { 'retry-after': '0' },
      }),
      ok([]),
    );
    const { http, slept } = clientWith(fn);
    await expect(http.request('GET', '/x')).resolves.toEqual({ success: true, data: [] });
    expect(calls).toHaveLength(2);
    expect(slept).toEqual([0]); // the 429's own Retry-After, not a transport backoff
  });
});
