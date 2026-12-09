// http-redirect-and-retry.test.ts: a credentialed SDK request never follows a redirect, and
// `parseRetryAfter` never turns junk into a wait. A 3xx from the API origin could carry the
// Bearer key to another host, so both transports (HttpClient.request and the history replay
// page read) send `redirect: 'error'`; undici then rejects with a bare `fetch failed` whose
// cause is `unexpected redirect` (no `code`), which must surface as a NON-retryable
// NetworkError on the very first attempt. Real node:http loopback servers, no fetch mocks.
import { afterEach, describe, expect, it } from '@jest/globals';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { NetworkError } from '../src/errors.js';
import { historyReplay } from '../src/history-replay.js';
import { HttpClient, parseRetryAfter } from '../src/http.js';

const KEY = 'sk_test_redirect_secret_123';

interface Origin {
  server: Server;
  url: string;
  hits: number;
  /** The Authorization header of every request the server saw. */
  auth: (string | undefined)[];
}

/** Every server a test bound, closed after each test. */
const open: Server[] = [];

/** Listen on a loopback port; `handle` answers every request. */
async function listen(
  handle: (req: IncomingMessage, res: import('node:http').ServerResponse) => void,
) {
  const origin: Origin = { server: createServer(), url: '', hits: 0, auth: [] };
  origin.server.on('request', (req, res) => {
    origin.hits += 1;
    origin.auth.push(req.headers.authorization);
    handle(req, res);
  });
  // Reject on a bind error (the listener is removed once bound), and register the server for
  // cleanup right away so a later failure in the same test cannot leak it.
  await new Promise<void>((resolve, reject) => {
    origin.server.once('error', reject);
    origin.server.listen(0, '127.0.0.1', () => {
      origin.server.off('error', reject);
      resolve();
    });
  });
  open.push(origin.server);
  origin.url = `http://127.0.0.1:${(origin.server.address() as AddressInfo).port}`;
  return origin;
}

/** A target that would happily answer 200, plus an origin that 302s to it. */
async function redirectPair(): Promise<{ origin: Origin; target: Origin }> {
  const target = await listen((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ success: true, data: 'leaked' }));
  });
  const origin = await listen((_req, res) => {
    res.writeHead(302, { location: `${target.url}/stolen` });
    res.end();
  });
  return { origin, target };
}

afterEach(async () => {
  await Promise.all(
    open.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
});

describe('HttpClient against a redirecting origin', () => {
  it('hits the origin once, never reaches the target, and fails non-retryably', async () => {
    const { origin, target } = await redirectPair();
    const slept: number[] = [];
    const http = new HttpClient({
      baseUrl: origin.url,
      apiKey: KEY,
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    const err = (await http.request('GET', '/v1/x').catch((e: unknown) => e)) as NetworkError;
    expect(err).toBeInstanceOf(NetworkError);
    expect(err).toMatchObject({ code: 'NETWORK_ERROR', status: 0, retryable: false });
    expect(err.message).not.toContain(KEY);
    // A GET is normally retried twice on a transport failure: a redirect must burn none.
    expect(origin.hits).toBe(1);
    expect(origin.auth).toEqual([`Bearer ${KEY}`]); // the origin it was addressed to
    expect(slept).toEqual([]);
    // The target saw nothing, so the Authorization header was never forwarded to it.
    expect(target.hits).toBe(0);
    expect(target.auth).toEqual([]);
  });

  it('does not retry a redirect on an opted-in POST either', async () => {
    const { origin, target } = await redirectPair();
    const http = new HttpClient({ baseUrl: origin.url, apiKey: KEY, sleep: async () => {} });
    const err = (await http
      .request('POST', '/v1/x', { body: {}, retryOnTransportFailure: true })
      .catch((e: unknown) => e)) as NetworkError;
    expect(err).toMatchObject({ code: 'NETWORK_ERROR', retryable: false });
    expect(err.message).not.toContain(KEY);
    expect(origin.hits).toBe(1);
    expect(origin.auth).toEqual([`Bearer ${KEY}`]);
    expect(target.hits).toBe(0);
  });
});

describe('historyReplay against a redirecting origin', () => {
  it('hits the origin once, never reaches the target, and does not follow the 302', async () => {
    const { origin, target } = await redirectPair();
    const err = (await historyReplay(
      { baseUrl: origin.url, apiKey: KEY },
      {
        venue: 'kalshi',
        outcomeId: 'o1',
        kind: 'tob',
        since: '2026-01-01T00:00:00.000Z',
        until: '2026-01-02T00:00:00.000Z',
      },
    ).catch((e: unknown) => e)) as NetworkError;
    expect(err).toBeInstanceOf(NetworkError);
    expect(err).toMatchObject({ code: 'NETWORK_ERROR', status: 0, retryable: false });
    expect(err.message).not.toContain(KEY);
    expect(origin.hits).toBe(1);
    expect(origin.auth).toEqual([`Bearer ${KEY}`]); // the origin it was addressed to
    expect(target.hits).toBe(0);
  });
});

/** node-fetch's exact FetchError for `redirect: 'error'` (v2 and v3 share `type` and wording). */
function nodeFetchRedirectError(name: string): Error {
  const err = new Error(
    `uri requested responds with a redirect, redirect mode is set to error: https://api.example/v1/x?k=${KEY}`,
  );
  err.name = name;
  return Object.assign(err, { type: 'no-redirect' });
}

/** A transport error shaped like undici's: bare TypeError, the real reason on `cause.code`. */
function undiciError(code: string): TypeError {
  return Object.assign(new TypeError('fetch failed'), { cause: { code } });
}

const REPLAY_PARAMS = {
  venue: 'kalshi',
  outcomeId: 'o1',
  kind: 'tob',
  since: '2026-01-01T00:00:00.000Z',
  until: '2026-01-02T00:00:00.000Z',
} as const;

describe('node-fetch redirect rejections (type: no-redirect)', () => {
  // 'TypeError' would otherwise count as a transient failure and be retried twice.
  it.each(['FetchError', 'TypeError'])(
    'HttpClient makes one attempt and is non-retryable for a %s on the error itself',
    async (name) => {
      let calls = 0;
      const http = new HttpClient({
        baseUrl: 'https://api.example',
        apiKey: KEY,
        sleep: async () => {},
        fetchFn: async () => {
          calls += 1;
          throw nodeFetchRedirectError(name);
        },
      });
      const err = (await http.request('GET', '/v1/x').catch((e: unknown) => e)) as NetworkError;
      expect(err).toMatchObject({ code: 'NETWORK_ERROR', status: 0, retryable: false });
      expect(err.message).not.toContain(KEY);
      expect(calls).toBe(1);
    },
  );

  it('HttpClient also sees the marker on the cause', async () => {
    let calls = 0;
    const http = new HttpClient({
      baseUrl: 'https://api.example',
      sleep: async () => {},
      fetchFn: async () => {
        calls += 1;
        throw Object.assign(new TypeError('fetch failed'), {
          cause: nodeFetchRedirectError('FetchError'),
        });
      },
    });
    await expect(http.request('GET', '/v1/x')).rejects.toMatchObject({ retryable: false });
    expect(calls).toBe(1);
  });

  it('historyReplay is non-retryable for the same error, on the error or its cause', async () => {
    for (const thrown of [
      nodeFetchRedirectError('FetchError'),
      Object.assign(new TypeError('fetch failed'), { cause: nodeFetchRedirectError('FetchError') }),
    ]) {
      const err = (await historyReplay(
        {
          baseUrl: 'https://api.example',
          apiKey: KEY,
          fetch: async () => {
            throw thrown;
          },
        },
        REPLAY_PARAMS,
      ).catch((e: unknown) => e)) as NetworkError;
      expect(err).toMatchObject({ code: 'NETWORK_ERROR', status: 0, retryable: false });
      expect(err.message).not.toContain(KEY);
    }
  });

  it.each(['ECONNRESET', 'ETIMEDOUT'])('keeps a plain %s retryable', async (code) => {
    let calls = 0;
    const http = new HttpClient({
      baseUrl: 'https://api.example',
      sleep: async () => {},
      fetchFn: async () => {
        calls += 1;
        throw undiciError(code);
      },
    });
    await expect(http.request('GET', '/v1/x')).rejects.toMatchObject({ retryable: true });
    expect(calls).toBeGreaterThan(1); // a GET is retried on a transient transport failure
    const replayErr = await historyReplay(
      {
        baseUrl: 'https://api.example',
        fetch: async () => {
          throw undiciError(code);
        },
      },
      REPLAY_PARAMS,
    ).catch((e: unknown) => e);
    expect(replayErr).toMatchObject({ code: 'NETWORK_ERROR', retryable: true });
  });
});

describe('parseRetryAfter', () => {
  it.each([
    ['', 1000],
    ['   ', 1000],
    ['-5', 1000],
    ['NaN', 1000],
    ['5abc', 1000],
    ['Infinity', 1000],
    ['0x10', 1000],
    ['+2', 1000],
    ['1e1', 1000],
    ['0.5', 1000],
    ['-0', 1000],
    ['abc 5', 1000], // V8 Date.parse reads this as the year 2001: a past date, i.e. retry now
    ['5 Nov', 1000],
    ['2026-12-31T00:00:00Z', 1000], // ISO is not an HTTP-date
  ])('falls back to the default wait for %j', (header, expected) => {
    expect(parseRetryAfter(header)).toBe(expected);
  });

  it('falls back to the default wait when the header is absent', () => {
    expect(parseRetryAfter(null)).toBe(1000);
  });

  it('keeps delta-seconds, including zero and surrounding whitespace', () => {
    expect(parseRetryAfter('0')).toBe(0);
    expect(parseRetryAfter('2')).toBe(2000);
    expect(parseRetryAfter(' 2 ')).toBe(2000);
    expect(parseRetryAfter('999')).toBe(30_000); // clamped, never stalls a caller
  });

  it('keeps an HTTP date, clamped to the allowed window', () => {
    const soon = new Date(Date.now() + 5_000).toUTCString();
    const wait = parseRetryAfter(soon);
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(5_000);
    expect(parseRetryAfter(new Date(Date.now() - 60_000).toUTCString())).toBe(0); // past date
    expect(parseRetryAfter(new Date(Date.now() + 3_600_000).toUTCString())).toBe(30_000);
  });

  it('accepts the obsolete RFC 850 and asctime HTTP-date formats', () => {
    // Both name a moment in 1994, so both are in the past: an immediate retry.
    expect(parseRetryAfter('Sunday, 06-Nov-94 08:49:37 GMT')).toBe(0);
    expect(parseRetryAfter('Sun Nov  6 08:49:37 1994')).toBe(0);
  });

  describe('exact calendar validation', () => {
    const NOW = Date.UTC(2026, 11, 4, 12, 0, 0); // clock fixed in 2026

    it.each([
      ['Mon, 31 Feb 2025 00:00:00 GMT'], // no 31st of February
      ['Sat, 29 Feb 2025 00:00:00 GMT'], // 2025 is not a leap year
      ['Thu, 31 Apr 2026 00:00:00 GMT'], // April has 30 days
      ['Fri, 05 Dec 2026 24:00:00 GMT'], // hour 24 is not a time of day
      ['Fri, 05 Dec 2026 12:60:00 GMT'], // minute 60
      ['Fri, 05 Dec 2026 12:00:61 GMT'], // second 61
      ['Fri, 04 Dec 2026 12:00:60 GMT'], // leap second cannot occur at noon
      ['Fri, 04 Dec 2026 23:59:60 GMT'], // leap second only on last day of month
      ['Monday, 04-Dec-26 12:00:05 GMT'], // 2026-12-04 is Friday, not Monday
      ['Mon, 04 Dec 2026 12:00:05 GMT'], // IMF-fixdate weekday mismatch
      ['Saturday, 31-Feb-25 00:00:00 GMT'], // RFC 850 impossible day
      ['Mon Feb 31 00:00:00 2025'], // asctime impossible day
    ])('falls back to the default wait for the impossible date %j', (header) => {
      expect(parseRetryAfter(header, NOW)).toBe(1000);
    });

    it('accepts a real leap day and a leap second', () => {
      expect(parseRetryAfter('Thu, 29 Feb 2024 00:00:00 GMT', NOW)).toBe(0);
      expect(parseRetryAfter('Fri, 04 Dec 2026 12:00:20 GMT', NOW)).toBe(20_000);
      expect(parseRetryAfter('Thu, 31 Dec 2026 23:59:60 GMT', NOW)).toBe(30_000);
    });
  });

  describe('RFC 850 two-digit year (RFC 9110 section 5.6.7)', () => {
    const NOW = Date.UTC(2026, 11, 4, 12, 0, 0);

    it('reads a year within 50 years ahead as this century: 50 is 2050, capped', () => {
      expect(parseRetryAfter('Saturday, 01-Jan-50 00:00:00 GMT', NOW)).toBe(30_000);
    });

    it('reads a year more than 50 years ahead as the past: 77 is 1977, so retry now', () => {
      expect(parseRetryAfter('Saturday, 01-Jan-77 00:00:00 GMT', NOW)).toBe(0);
    });

    it('applies the exact 50-year cutoff down to the day: 05-Dec-76 is 1976, 04-Dec-76 is 2076', () => {
      expect(parseRetryAfter('Sunday, 05-Dec-76 12:00:00 GMT', NOW)).toBe(0);
      expect(parseRetryAfter('Friday, 04-Dec-76 12:00:00 GMT', NOW)).toBe(30_000);
      const laterNow = Date.UTC(2076, 11, 4, 12, 0, 0);
      expect(parseRetryAfter('Wednesday, 04-Dec-26 12:00:00 GMT', laterNow)).toBe(30_000);
      expect(parseRetryAfter('Friday, 04-Dec-26 12:00:01 GMT', laterNow)).toBe(0);
    });

    it('keeps 94 in the past and 26 as this year', () => {
      expect(parseRetryAfter('Sunday, 06-Nov-94 08:49:37 GMT', NOW)).toBe(0);
      expect(parseRetryAfter('Friday, 04-Dec-26 12:00:05 GMT', NOW)).toBe(5_000);
    });
  });
});
