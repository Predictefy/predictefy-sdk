// The request deadline: every hosted call, execution POSTs included, ends within `timeoutMs`.
import { describe, expect, it } from '@jest/globals';
import { HttpClient } from '../src/http.js';
import {
  ExecutionOutcomeUnknownError,
  NetworkError,
  Predictefy,
  ValidationError,
} from '../src/index.js';
import { apiError, ok } from './helpers.js';

/** A fetch that never answers; it honors its signal unless `deaf`. */
function hangingFetch(deaf = false): { fn: typeof fetch; signals: AbortSignal[] } {
  const signals: AbortSignal[] = [];
  const fn: typeof fetch = (_input, init) =>
    new Promise((_, reject) => {
      const signal = init!.signal!;
      signals.push(signal);
      if (!deaf) signal.addEventListener('abort', () => reject(signal.reason as Error));
    });
  return { fn, signals };
}

/** Headers arrive, the body never does. */
const stalled =
  (status: number, headers?: Record<string, string>): typeof fetch =>
  async () =>
    new Response(new ReadableStream({ pull: () => new Promise<void>(() => {}) }), {
      status,
      headers,
    });

const http = (fetchFn: typeof fetch, timeoutMs?: number): HttpClient =>
  new HttpClient({ baseUrl: 'https://api.test', fetchFn, timeoutMs, sleep: async () => {} });
const failure = (work: Promise<unknown>): Promise<NetworkError> =>
  work.then(
    () => Promise.reject(new Error('expected a failure')),
    (error: unknown) => error as NetworkError,
  );

describe('request timeout', () => {
  it('ends an execution POST after one attempt and warns that it may have landed', async () => {
    const { fn, signals } = hangingFetch();
    const client = new Predictefy({ apiKey: 'pk_test', fetch: fn, timeoutMs: 20 });
    const err = await failure(client.exec.buildOrder({ venue: 'kalshi' } as never));
    expect(err).toBeInstanceOf(NetworkError);
    // An order write reports any lost response, a timeout included, as an unknown outcome.
    expect(err).toBeInstanceOf(ExecutionOutcomeUnknownError);
    expect(err).toMatchObject({ code: 'EXECUTION_OUTCOME_UNKNOWN', status: 0, retryable: false });
    expect(err.message).toContain('20ms');
    expect(err.message).toContain('check its state before retrying');
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(true);
  });

  it('marks a timed-out submit retryable when the caller holds its key', async () => {
    const { fn, signals } = hangingFetch();
    const client = new Predictefy({ apiKey: 'pk_test', fetch: fn, timeoutMs: 20 });
    const err = await failure(
      client.exec.submitOrder({
        venue: 'kalshi',
        executionId: 'exec-1',
        signed: {},
        idempotencyKey: 'order-1',
      }),
    );
    expect(err).toMatchObject({
      code: 'EXECUTION_OUTCOME_UNKNOWN',
      executionId: 'exec-1',
      idempotencyKey: 'order-1',
      retryable: true,
    });
    expect(signals).toHaveLength(1);
  });

  it('ends a GET after one attempt and marks it retryable', async () => {
    const { fn, signals } = hangingFetch();
    const err = await failure(http(fn, 20).request('GET', '/x'));
    expect(err).toMatchObject({ code: 'REQUEST_TIMEOUT', retryable: true });
    expect(signals).toHaveLength(1);
  });

  it('bounds an injected transport retry sleep that ignores cancellation', async () => {
    let calls = 0;
    const client = new HttpClient({
      baseUrl: 'https://api.test',
      timeoutMs: 25,
      sleep: () => new Promise<void>(() => {}),
      fetchFn: async () => {
        calls += 1;
        throw new TypeError('fetch failed');
      },
    });
    const err = await failure(client.request('GET', '/x'));
    expect(err).toMatchObject({ code: 'REQUEST_TIMEOUT', retryable: true });
    expect(calls).toBe(1);
  });

  it.each([
    ['a fetch that ignores its signal', hangingFetch(true).fn],
    ['a body that never arrives', stalled(200)],
  ])('covers %s', async (_label, fn) => {
    const err = await failure(http(fn, 20).request('POST', '/x', { body: {} }));
    expect(err).toMatchObject({ code: 'REQUEST_TIMEOUT', retryable: false });
  });

  it.each([200, 429, 503])('keeps the status and request id of a stalled %i', async (status) => {
    const client = new HttpClient({
      baseUrl: 'https://api.test',
      apiKey: 'pk_secret',
      fetchFn: stalled(status, { 'x-request-id': 'req-pk_secret-1' }),
      timeoutMs: 20,
    });
    const err = await failure(client.request('POST', '/x', { body: {} }));
    expect(err).toBeInstanceOf(NetworkError);
    expect(err).toMatchObject({
      code: 'REQUEST_TIMEOUT',
      status,
      requestId: 'req-[redacted]-1',
      retryable: false,
    });
  });

  it('does not reuse the status of an earlier 429 when the retry gets no response', async () => {
    let calls = 0;
    const { fn } = hangingFetch();
    const limitedOnce: typeof fetch = async (input, init) =>
      ++calls === 1 ? apiError(429, 'RATE_LIMITED', 'x', { retryable: true }) : fn(input, init);
    const err = await failure(http(limitedOnce, 20).request('GET', '/x'));
    expect(err).toMatchObject({ code: 'REQUEST_TIMEOUT', status: 0, requestId: null });
    expect(calls).toBe(2);
  });

  it.each([
    ['order-1', true],
    [undefined, false],
  ])('reports a stalled 503 submit with key %p as retryable: %p', async (key, retryable) => {
    const client = new Predictefy({
      apiKey: 'pk_test',
      fetch: stalled(503, { 'x-request-id': 'req-1' }),
      timeoutMs: 20,
    });
    const submit = { venue: 'kalshi', executionId: 'exec-1', signed: {}, idempotencyKey: key };
    expect(await failure(client.exec.submitOrder(submit))).toMatchObject({
      code: 'EXECUTION_OUTCOME_UNKNOWN',
      status: 503,
      requestId: 'req-1',
      retryable,
    });
  });

  it('keeps a POST the caller marked replay-safe retryable', async () => {
    const { fn } = hangingFetch();
    const request = http(fn, 20).request('POST', '/x', { defaultRetryable5xx: true });
    expect(await failure(request)).toMatchObject({ code: 'REQUEST_TIMEOUT', retryable: true });
  });

  it.each([true, false])(
    "reports the caller's own abort as itself (already aborted: %p)",
    async (early) => {
      const { fn, signals } = hangingFetch();
      const controller = new AbortController();
      const deafToEarly: typeof fetch = (input, init) =>
        init!.signal!.aborted ? Promise.reject(init!.signal!.reason as Error) : fn(input, init);
      if (early) controller.abort(new Error('caller stopped'));
      const request = failure(
        http(deafToEarly, 5_000).request('POST', '/x', { signal: controller.signal }),
      );
      if (!early) controller.abort(new Error('caller stopped'));
      const err = await request;
      expect(err).toMatchObject({ code: 'NETWORK_ERROR' });
      expect(err.message).toContain('caller stopped');
      expect(signals).toHaveLength(early ? 0 : 1);
    },
  );

  it('does not count a Retry-After wait against the deadline', async () => {
    let calls = 0;
    const client = new HttpClient({
      baseUrl: 'https://api.test',
      timeoutMs: 200,
      sleep: () => new Promise((resolve) => setTimeout(resolve, 300)),
      fetchFn: async () =>
        ++calls === 1 ? apiError(429, 'RATE_LIMITED', 'x', { retryable: true }) : ok(1),
    });
    await expect(client.request('GET', '/x')).resolves.toMatchObject({ data: 1 });
  });

  it.each([
    ['nothing', ''],
    ['a partial "retryable": false body', '{"success":false,"error":{"retryable":false'],
  ])('times out instead of retrying when a 429 body stalls after %s', async (_label, sent) => {
    let calls = 0;
    const fn: typeof fetch = async () => {
      calls += 1;
      const body = new ReadableStream<Uint8Array>({
        start: (controller) => {
          if (sent) controller.enqueue(new TextEncoder().encode(sent));
        },
        cancel: () => new Promise<void>(() => {}), // even a cancel that hangs cannot delay it
      });
      return new Response(body, { status: 429 });
    };
    const err = await failure(http(fn, 20).request('GET', '/x'));
    expect(err).toMatchObject({ code: 'REQUEST_TIMEOUT', status: 429 });
    expect(calls).toBe(1);
  });

  it('accepts the default and refuses a timeout that could not be honored', async () => {
    await expect(http(async () => ok(1)).request('GET', '/x')).resolves.toMatchObject({ data: 1 });
    for (const bad of [0, -1, NaN, Infinity, 2 ** 31]) {
      expect(() => http(fetch, bad)).toThrow(ValidationError);
    }
  });
});

describe('requestId', () => {
  const headers = { 'x-request-id': 'req-pk_secret-1' };
  const send = (res: Response): Promise<NetworkError> =>
    failure(
      new HttpClient({
        baseUrl: 'https://api.test',
        apiKey: 'pk_secret',
        fetchFn: async () => res,
      }).request('POST', '/x', { body: {} }),
    );
  const error = (requestId?: unknown): string =>
    JSON.stringify({ success: false, error: { code: 'INTERNAL', message: 'x', requestId } });

  it.each([
    ['a proxy page', '<html>', 502, 'req-[redacted]-1'],
    ['an empty body', '', 504, 'req-[redacted]-1'],
    ['a 429 proxy page', '<html>', 429, 'req-[redacted]-1'],
    ['a success status with a proxy page', '<html>', 200, 'req-[redacted]-1'],
    ['a JSON error without an id', error(), 500, 'req-[redacted]-1'],
    ['a blank id', error(''), 500, 'req-[redacted]-1'],
    ['a malformed id', error(42), 500, 'req-[redacted]-1'],
    ['an id in the body', error('req-body'), 500, 'req-body'],
  ])('is kept for %s', async (_label, body, status, expected) => {
    expect((await send(new Response(body, { status, headers }))).requestId).toBe(expected);
  });

  it('is null when neither the body nor the header has one', async () => {
    expect((await send(new Response('<html>', { status: 502 }))).requestId).toBeNull();
  });

  it('is kept for a failed history replay', async () => {
    const client = new Predictefy({
      apiKey: 'pk_secret',
      fetch: async () => new Response('<html>', { status: 502, headers }),
    });
    const request = client.historyReplay({
      venue: 'kalshi',
      outcomeId: 'o',
      kind: 'trades',
      since: 0,
      until: 1,
    });
    expect((await failure(request)).requestId).toBe('req-[redacted]-1');
  });
});
