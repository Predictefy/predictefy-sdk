// client-http-hardening-4128.test.ts: (card 4128) secrets must stay out of transport errors, input
// guards must hold on every path, and a delay must fit in a timer. No test reaches the network: the
// global fetch refuses the bad URL or header before it opens a socket.
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { Predictefy, ValidationError } from '../src/index.js';
import { mapApiError, redactSecret, sanitizeErrorDetail } from '../src/errors.js';
import type { WebSocketCtor } from '../src/types.js';
import { apiError, fakeFetch, jsonResponse, ok } from './helpers.js';

const READS = 'https://reads.example.test';
const EXEC = 'https://exec.example.test';
const KEY = 'pk_test_4128';
const REPLAY = {
  venue: 'kalshi',
  outcomeId: 'o1',
  kind: 'tob',
  since: '2026-01-01',
  until: '2026-01-02',
} as const;

function client(fn: typeof fetch | undefined, options: Record<string, unknown> = {}): Predictefy {
  return new Predictefy({
    apiKey: KEY,
    baseUrl: READS,
    execBaseUrl: EXEC,
    fetch: fn,
    sleep: async () => {},
    ...options,
  });
}

/** Everything a caller could log about an error. */
async function caught(work: Promise<unknown>): Promise<{ error: unknown; text: string }> {
  const error: unknown = await work.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(error).toBeInstanceOf(Error);
  return { error, text: `${String(error)} ${JSON.stringify(error)} ${(error as Error).stack}` };
}

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('base URL credentials stay out of transport errors', () => {
  const baseUrl = 'http://svc-user:s3cr@t-pass@127.0.0.1:9';

  it('redacts them on a normal request', async () => {
    const { error, text } = await caught(
      client(undefined, { baseUrl }).billing.checkout({} as never),
    );
    expect(error).toMatchObject({ code: 'NETWORK_ERROR' });
    expect(text).not.toMatch(/svc-user|s3cr|t-pass/);
    expect(text).toContain('127.0.0.1:9');
  });

  it('redacts them on a history replay page', async () => {
    const { error, text } = await caught(client(undefined, { baseUrl }).historyReplay(REPLAY));
    expect(error).toMatchObject({ code: 'NETWORK_ERROR' });
    expect(text).not.toMatch(/svc-user|s3cr|t-pass/);
  });

  it('leaves a URL with no credentials readable', async () => {
    const message = `connect failed for ${READS}/v1/x?email=a@b.test`;
    const { fn } = fakeFetch(new Error(message));
    const { error } = await caught(client(fn).billing.checkout({} as never));
    expect((error as Error).message).toContain(message);
  });
});

describe('a padded API key is still redacted', () => {
  // fetch trims a header value, so the server and the runtime only ever see the trimmed key.
  const padded = ` ${KEY}\n`;

  it('redacts the trimmed key from server errors, header ids and machine codes', async () => {
    const { fn } = fakeFetch(apiError(400, `BAD_${KEY}`, `bad key ${KEY}`, { requestId: KEY }));
    const { error, text } = await caught(
      client(fn, { apiKey: padded }).billing.checkout({} as never),
    );
    expect(error).toMatchObject({ code: 'HTTP_400', message: 'bad key [redacted]' });
    expect(text).not.toContain(KEY);
  });

  it('does not rewrite text for a blank secret', () => {
    expect(redactSecret('a b c', ' ')).toBe('a b c');
    expect(redactSecret('a b c', '')).toBe('a b c');
    expect(redactSecret('a b c', undefined)).toBe('a b c');
  });
});

describe('a header value fetch cannot send is refused before any request', () => {
  it.each(['pk_a\nb', 'pk_a\r\nx-evil: 1', 'pk_a\u0000b', 'pk_a\u201d'])(
    'refuses API key %j without naming it',
    async (apiKey) => {
      const { fn, calls } = fakeFetch();
      const bad = client(fn, { apiKey });
      for (const run of [() => bad.polymarket.fetchMarkets(), () => bad.historyReplay(REPLAY)]) {
        const { error, text } = await caught(run());
        expect(error).toBeInstanceOf(ValidationError);
        expect(error).toMatchObject({ code: 'INVALID_HEADER_VALUE', retryable: false });
        expect(text).not.toContain('pk_a');
      }
      expect(calls).toHaveLength(0);
    },
  );

  it('does not report an unsent order as an unknown outcome', async () => {
    const { error } = await caught(
      client(undefined).exec.buildOrder({
        venue: 'kalshi',
        idempotencyKey: 'order\u20131',
      } as never),
    );
    expect(error).toMatchObject({ code: 'INVALID_HEADER_VALUE', retryable: false });
    expect(error).not.toHaveProperty('outcomeUnknown');
  });

  it('still sends padded, tabbed and Latin-1 values', async () => {
    const { fn, calls } = fakeFetch(ok({}), ok({}));
    await client(fn, { apiKey: `${KEY}\r\n` }).paperAccount();
    await client(fn, { userAgent: 'caf\u00e9\tbot' }).paperAccount();
    expect(calls).toHaveLength(2);
  });
});

describe('a hostile error message cannot replace the typed error', () => {
  const message = { toString: null, valueOf: null };

  it('falls back to the status text', () => {
    const detail = sanitizeErrorDetail({ code: 'MARKET_NOT_FOUND', message }, KEY, 404);
    expect(detail).toEqual({ code: 'MARKET_NOT_FOUND', message: 'HTTP 404' });
    expect(mapApiError(404, detail)).toMatchObject({ code: 'MARKET_NOT_FOUND' });
  });

  it('keeps the unknown outcome of an order submit', async () => {
    const { fn } = fakeFetch(jsonResponse({ success: false, error: { message } }, { status: 502 }));
    await expect(
      client(fn).exec.submitOrder({ venue: 'kalshi', executionId: 'e1', idempotencyKey: 'k1' }),
    ).rejects.toMatchObject({ code: 'EXECUTION_OUTCOME_UNKNOWN', executionId: 'e1' });
  });
});

describe('query guards hold on the close bounds and the sports weights', () => {
  it.each([Number.NaN, Number.POSITIVE_INFINITY, new Date(Number.NaN)])(
    'refuses close bound %p before any request',
    async (bound) => {
      const { fn, calls } = fakeFetch(ok([]), ok([]));
      const api = client(fn).polymarket;
      for (const run of [
        () => api.fetchMarkets({ closeAfter: bound as never }),
        () => api.fetchEvents({ closeBefore: bound as never }),
      ]) {
        const { error } = await caught(run());
        expect(error).toMatchObject({ code: 'INVALID_QUERY_PARAM', constructor: ValidationError });
      }
      expect(calls).toHaveLength(0);
    },
  );

  it.each([Number.NaN, Number.POSITIVE_INFINITY])('refuses sports weight %p', async (weight) => {
    const { fn, calls } = fakeFetch(ok([], { meta: {}, page: {} }));
    const { error } = await caught(
      client(fn).fetchSportsScreen({ avgWeights: { polymarket: 1, kalshi: weight } }),
    );
    expect(error).toMatchObject({ code: 'INVALID_QUERY_PARAM' });
    expect(calls).toHaveLength(0);
  });
});

describe('exec.buildSignSubmit', () => {
  it('refuses a build for another venue before confirming, signing or sending credentials', async () => {
    const { fn, calls } = fakeFetch(
      ok({ executionId: 'e1', venue: 'opinion', intent: 'order', status: 'built', unsigned: {} }),
    );
    const signer = { signTypedData: jest.fn(async () => '0x') };
    const confirm = jest.fn(({ digest }: { digest: string }) => digest);
    await expect(
      client(fn).exec.buildSignSubmit(
        { venue: 'polymarket', owner: `0x${'11'.repeat(20)}`, isBuy: true } as never,
        signer as never,
        confirm,
        { apiSecret: 'venue-secret' } as never,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_EXECUTION_BUILD', exchange: 'polymarket' });
    expect(confirm).not.toHaveBeenCalled();
    expect(signer.signTypedData).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
  });
});

describe('watchArbitrage staleness timer', () => {
  it('never exceeds the longest timer when the server clock runs ahead', () => {
    jest.useFakeTimers({ now: Date.parse('2026-12-28T00:00:00Z') });
    const listeners: Array<(event: { data: string }) => void> = [];
    class Socket {
      addEventListener(type: string, listener: (event: { data: string }) => void): void {
        if (type === 'message') listeners.push(listener);
      }
      send(): void {}
      close(): void {}
    }
    const setTimer = jest.spyOn(globalThis, 'setTimeout');
    const close = client(undefined, {
      webSocket: Socket as unknown as WebSocketCtor,
    }).watchArbitrage(undefined, { staleness: { staleAfterMs: Number.MAX_SAFE_INTEGER } });
    const publishedAt = '2026-12-28T00:00:05Z'; // five seconds ahead of the local clock
    const data = {
      exchange: 'router',
      computedAt: publishedAt,
      publishedAt,
      intervalMs: 30_000,
      heartbeatMs: 30_000,
      contracts: 100,
      limit: 0,
      rows: [],
    };
    for (const listener of listeners) {
      listener({ data: JSON.stringify({ type: 'arbitrage', data }) });
    }
    // Node turns a longer delay into 1 ms, which would report a fresh feed as stale.
    const delays = setTimer.mock.calls.map(([, ms]) => ms ?? 0);
    expect(delays.length).toBeGreaterThanOrEqual(2);
    expect(Math.max(...delays)).toBeLessThanOrEqual(2_147_483_647);
    close();
  });
});
