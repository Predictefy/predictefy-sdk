// errors.test.ts — every platform-funnel mapping: class discriminant + verbatim
// code/message preservation (never swallowed), retryable flags, and key redaction.
import { inspect } from 'node:util';
import { describe, it, expect } from '@jest/globals';
import {
  Predictefy,
  PredictefyError,
  ValidationError,
  UnauthorizedError,
  InsufficientCreditsError,
  NotFoundError,
  NotSupportedError,
  RateLimitedError,
  PlatformUnavailableError,
  NetworkError,
} from '../src/index.js';
// mapApiError/sanitizeErrorDetail are internals, not public surface — imported from the
// module under test rather than from the package index.
import { mapApiError, sanitizeErrorDetail } from '../src/errors.js';
import { fakeFetch, apiError, jsonResponse } from './helpers.js';

const KEY = 'pk_secret_99999';

function client(fn: typeof fetch): Predictefy {
  // retryOn429:false so the 429 mapping tests see the error directly (retry has its own suite).
  return new Predictefy({ apiKey: KEY, fetch: fn, retryOn429: false });
}

async function catchError(promise: Promise<unknown>): Promise<PredictefyError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(PredictefyError);
    return err as PredictefyError;
  }
  throw new Error('expected the call to throw');
}

describe('platform error funnel', () => {
  it('401 UNAUTHORIZED → UnauthorizedError, code/message preserved', async () => {
    const { fn } = fakeFetch(
      jsonResponse(
        {
          success: false,
          error: {
            code: 'UNAUTHORIZED',
            message: 'missing or invalid API key',
            retryable: false,
            requestId: 'sdk-request-id',
          },
        },
        { status: 401 },
      ),
    );
    const err = await catchError(client(fn).polymarket.fetchMarkets());
    expect(err).toBeInstanceOf(UnauthorizedError);
    expect(err.status).toBe(401);
    expect(err.code).toBe('UNAUTHORIZED');
    expect(err.message).toBe('missing or invalid API key');
    expect(err.retryable).toBe(false);
    expect(err.requestId).toBe('sdk-request-id');
  });

  it('401 AUTHENTICATION_ERROR (venue-propagated) → UnauthorizedError, code verbatim', async () => {
    const { fn } = fakeFetch(apiError(401, 'AUTHENTICATION_ERROR', 'upstream venue error'));
    const err = await catchError(client(fn).predictfun.fetchOrderBook('o-1'));
    expect(err).toBeInstanceOf(UnauthorizedError);
    expect(err.code).toBe('AUTHENTICATION_ERROR');
  });

  it('402 INSUFFICIENT_CREDITS → InsufficientCreditsError with a topUpHint', async () => {
    const { fn } = fakeFetch(
      apiError(402, 'INSUFFICIENT_CREDITS', 'insufficient credits for this request'),
    );
    const err = await catchError(client(fn).polymarket.fetchMarkets());
    expect(err).toBeInstanceOf(InsufficientCreditsError);
    expect((err as InsufficientCreditsError).topUpHint).toContain('/v1/billing/checkout');
    expect(err.message).toBe('insufficient credits for this request');
  });

  it('429 RATE_LIMITED → RateLimitedError, retryable, Retry-After surfaced in ms', async () => {
    const { fn } = fakeFetch(
      apiError(429, 'RATE_LIMITED', 'rate limit exceeded — retry shortly', {
        retryable: true,
        headers: { 'retry-after': '2' },
      }),
    );
    const err = await catchError(client(fn).polymarket.fetchMarkets());
    expect(err).toBeInstanceOf(RateLimitedError);
    expect(err.retryable).toBe(true);
    expect((err as RateLimitedError).retryAfterMs).toBe(2000);
  });

  it('429 RATE_LIMIT_EXCEEDED (venue-propagated) → RateLimitedError, code verbatim', async () => {
    const { fn } = fakeFetch(apiError(429, 'RATE_LIMIT_EXCEEDED', 'upstream venue error'));
    const err = await catchError(client(fn).kalshi.fetchTrades('o-1'));
    expect(err).toBeInstanceOf(RateLimitedError);
    expect(err.code).toBe('RATE_LIMIT_EXCEEDED');
  });

  it('503 PLATFORM_UNAVAILABLE → PlatformUnavailableError (retryable)', async () => {
    const { fn } = fakeFetch(
      apiError(503, 'PLATFORM_UNAVAILABLE', 'platform temporarily unavailable', {
        retryable: true,
      }),
    );
    const err = await catchError(client(fn).polymarket.fetchMarkets());
    expect(err).toBeInstanceOf(PlatformUnavailableError);
    expect(err.retryable).toBe(true);
  });

  it('bare 425 Too Early → retryable with a clear close-only message; explicit server flag still wins', () => {
    const bare = mapApiError(425, undefined);
    expect(bare.retryable).toBe(true);
    expect(bare.message).toMatch(/425 Too Early.*close-only/s);
    expect(mapApiError(425, { retryable: false }).retryable).toBe(false);
    // A server-provided message is never replaced.
    expect(mapApiError(425, { message: 'venue says wait' }).message).toBe('venue says wait');
  });

  it('503 BILLING_UNAVAILABLE → PlatformUnavailableError, code verbatim', async () => {
    const { fn } = fakeFetch(
      apiError(503, 'BILLING_UNAVAILABLE', 'billing is not configured on this deployment', {
        retryable: true,
      }),
    );
    const err = await catchError(client(fn).billing.checkout({ packId: 'starter' }));
    expect(err).toBeInstanceOf(PlatformUnavailableError);
    expect(err.code).toBe('BILLING_UNAVAILABLE');
    expect(err.retryable).toBe(true);
  });

  it('503 CATALOG_UNAVAILABLE / HISTORY_UNAVAILABLE → PlatformUnavailableError', async () => {
    const { fn } = fakeFetch(
      apiError(503, 'CATALOG_UNAVAILABLE', 'catalog temporarily unavailable', { retryable: true }),
      apiError(503, 'HISTORY_UNAVAILABLE', 'history store not configured', { retryable: true }),
    );
    const c = client(fn);
    const catalogErr = await catchError(c.polymarket.fetchMarkets());
    expect(catalogErr).toBeInstanceOf(PlatformUnavailableError);
    expect(catalogErr.code).toBe('CATALOG_UNAVAILABLE');
    const historyErr = await catchError(
      c.polymarket.fetchOHLCV({ outcomeId: 'o', resolution: '1h' }),
    );
    expect(historyErr.code).toBe('HISTORY_UNAVAILABLE');
  });

  // 2026-10-29: a slow read is not an outage. There is no 504 class,
  // so QUERY_TIMEOUT stays a base PredictefyError and the server's retryable:false wins.
  it('query_timeout_504_maps_to_non_retryable_error_with_code', async () => {
    const message = 'the read exceeded its time budget; narrow the window or try again later';
    const { fn } = fakeFetch(apiError(504, 'QUERY_TIMEOUT', message, { retryable: false }));
    const err = await catchError(client(fn).polymarket.fetchMarkets());
    expect(err.constructor).toBe(PredictefyError);
    expect(err.status).toBe(504);
    expect(err.code).toBe('QUERY_TIMEOUT');
    expect(err.message).toBe(message);
    expect(err.retryable).toBe(false);
  });

  it('501 NOT_SUPPORTED → NotSupportedError (honest no-trades-feed)', async () => {
    const { fn } = fakeFetch(apiError(501, 'NOT_SUPPORTED', 'trades not supported on smarkets'));
    const err = await catchError(client(fn).smarkets.fetchTrades('o-1'));
    expect(err).toBeInstanceOf(NotSupportedError);
    expect(err.status).toBe(501);
  });

  it('400 NOT_SUPPORTED (searchIn=description) → NotSupportedError (code-first)', async () => {
    const { fn } = fakeFetch(
      apiError(400, 'NOT_SUPPORTED', "searchIn='description' is not supported yet"),
    );
    const err = await catchError(
      client(fn).polymarket.fetchMarkets({ query: 'x', searchIn: 'description' }),
    );
    expect(err).toBeInstanceOf(NotSupportedError);
    expect(err.message).toContain('not supported yet');
  });

  it('404 EXCHANGE_NOT_AVAILABLE / MARKET_NOT_FOUND / OUTCOME_NOT_FOUND → NotFoundError', async () => {
    const { fn } = fakeFetch(
      apiError(404, 'EXCHANGE_NOT_AVAILABLE', 'unknown exchange: metaculus'),
      apiError(404, 'MARKET_NOT_FOUND', 'market not found on polymarket'),
      apiError(404, 'OUTCOME_NOT_FOUND', 'outcome not found'),
    );
    const c = client(fn);
    const exchangeErr = await catchError(c.exchange('metaculus').fetchMarkets());
    expect(exchangeErr).toBeInstanceOf(NotFoundError);
    expect(exchangeErr.code).toBe('EXCHANGE_NOT_AVAILABLE');
    const marketErr = await catchError(c.polymarket.fetchMarket('nope'));
    expect(marketErr.code).toBe('MARKET_NOT_FOUND');
    const outcomeErr = await catchError(c.polymarket.fetchOrderBook('nope'));
    expect(outcomeErr).toBeInstanceOf(NotFoundError);
  });

  it('400 VALIDATION_ERROR → ValidationError, message verbatim', async () => {
    const { fn } = fakeFetch(
      apiError(400, 'VALIDATION_ERROR', 'fetchMarket requires marketId or slug'),
    );
    // (a by-slug collision is one honest server-side 400; `{}` no longer compiles)
    const err = await catchError(client(fn).polymarket.fetchMarket({ slug: 'ambiguous-slug' }));
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.message).toBe('fetchMarket requires marketId or slug');
  });

  it('unmapped codes stay a base PredictefyError with code/status preserved', async () => {
    const { fn } = fakeFetch(
      apiError(403, 'PERMISSION_DENIED', 'upstream venue error'),
      apiError(500, 'INTERNAL', 'internal error', { retryable: true }),
    );
    const c = client(fn);
    const forbidden = await catchError(c.polymarket.fetchOrderBook('o-1'));
    expect(forbidden.constructor).toBe(PredictefyError);
    expect(forbidden.code).toBe('PERMISSION_DENIED');
    expect(forbidden.status).toBe(403);
    const internal = await catchError(c.polymarket.fetchMarkets());
    expect(internal.code).toBe('INTERNAL');
    expect(internal.retryable).toBe(true);
  });

  it('a non-JSON error body still maps by status without losing it', async () => {
    const { fn } = fakeFetch(new Response('Bad Gateway', { status: 502 }));
    const err = await catchError(client(fn).polymarket.fetchMarkets());
    expect(err.status).toBe(502);
    expect(err.code).toBe('HTTP_502');
  });

  it('bare 502/504 gateway pages (non-JSON) default to retryable:true', async () => {
    const { fn } = fakeFetch(
      new Response('Bad Gateway', { status: 502 }),
      new Response('Gateway Timeout', { status: 504 }),
    );
    const c = client(fn);
    const badGateway = await catchError(c.polymarket.fetchMarkets());
    expect(badGateway.code).toBe('HTTP_502');
    expect(badGateway.retryable).toBe(true);
    const timeout = await catchError(c.polymarket.fetchMarkets());
    expect(timeout.code).toBe('HTTP_504');
    expect(timeout.retryable).toBe(true);
  });

  it('a 200 carrying {success:false} maps through the typed funnel (code/message survive)', async () => {
    const { fn } = fakeFetch(
      jsonResponse({
        success: false,
        error: { code: 'MARKET_NOT_FOUND', message: 'market not found on polymarket' },
      }),
    );
    const err = await catchError(client(fn).polymarket.fetchMarket('m1'));
    expect(err).toBeInstanceOf(NotFoundError);
    expect(err.code).toBe('MARKET_NOT_FOUND');
    expect(err.message).toBe('market not found on polymarket');
  });

  it('a 200 with a non-envelope body → NetworkError INVALID_RESPONSE', async () => {
    const { fn } = fakeFetch(jsonResponse({ hello: 'world' }));
    const err = await catchError(client(fn).polymarket.fetchMarkets());
    expect(err).toBeInstanceOf(NetworkError);
    expect(err.code).toBe('INVALID_RESPONSE');
  });

  it('a transport failure wraps into a retryable NetworkError', async () => {
    const { fn } = fakeFetch(new Error('connect ECONNREFUSED'));
    const err = await catchError(client(fn).polymarket.fetchMarkets());
    expect(err).toBeInstanceOf(NetworkError);
    expect(err.code).toBe('NETWORK_ERROR');
    expect(err.retryable).toBe(true);
    expect(err.message).toContain('ECONNREFUSED');
  });
});

describe('key redaction', () => {
  it('redacts the API key from transport error messages', async () => {
    const { fn } = fakeFetch(new Error(`TLS handshake failed for Bearer ${KEY} request`));
    const err = await catchError(client(fn).polymarket.fetchMarkets());
    expect(err.message).not.toContain(KEY);
    expect(err.message).toContain('[redacted]');
  });

  it('redacts the API key if a server error message ever echoes it', async () => {
    const { fn } = fakeFetch(apiError(400, 'VALIDATION_ERROR', `bad key: ${KEY}`));
    const err = await catchError(client(fn).polymarket.fetchMarkets());
    expect(err.message).toBe('bad key: [redacted]');
  });
});

describe('BRIDGE_UPSTREAM retryability', () => {
  it('keeps a provider refusal permanent instead of forcing retryable:true', async () => {
    // 403/422 are the bridge provider saying no, not a blip — replaying them just burns calls.
    const { fn } = fakeFetch(
      apiError(403, 'BRIDGE_UPSTREAM', 'provider refused the withdrawal'),
      apiError(422, 'BRIDGE_UPSTREAM', 'provider rejected the amount'),
    );
    const c = client(fn);
    const refused = await catchError(c.polymarket.fetchMarkets());
    expect(refused).toBeInstanceOf(PlatformUnavailableError);
    expect(refused.retryable).toBe(false);
    const rejected = await catchError(c.polymarket.fetchMarkets());
    expect(rejected).toBeInstanceOf(PlatformUnavailableError);
    expect(rejected.retryable).toBe(false);
  });

  it('falls back to the status when the bridge sends no flag (5xx transient, 4xx permanent)', () => {
    const detail = { code: 'BRIDGE_UPSTREAM', message: 'bridge said no' };
    expect(mapApiError(502, detail).retryable).toBe(true);
    expect(mapApiError(422, detail).retryable).toBe(false);
    expect(mapApiError(500, { ...detail, retryable: true }).retryable).toBe(true);
    // 503 is claimed by the platform branch ABOVE the bridge branch; an explicit false stays false.
    const unavailable = mapApiError(503, { ...detail, retryable: false });
    expect(unavailable).toBeInstanceOf(PlatformUnavailableError);
    expect(unavailable.retryable).toBe(false);
  });

  it('429 surfaces the server setting rather than the status default', async () => {
    const { fn, calls } = fakeFetch(apiError(429, 'RATE_LIMITED', 'quota exhausted for the day'));
    const err = await catchError(client(fn).polymarket.fetchMarkets());
    expect(err).toBeInstanceOf(RateLimitedError);
    expect(err.retryable).toBe(false);
    expect(calls).toHaveLength(1);
  });
});

describe('error metadata hardening', () => {
  it('redacts the key from EVERY error field, not just the message', async () => {
    const { fn } = fakeFetch(
      jsonResponse(
        {
          success: false,
          error: {
            code: `code_${KEY}`,
            message: `echo ${KEY}`,
            requestId: `req_${KEY}`,
            exchange: `venue_${KEY}`,
            retryable: false,
          },
        },
        { status: 400 },
      ),
    );
    const err = await catchError(client(fn).polymarket.fetchMarkets());
    // `code` is DROPPED, never rewritten (it is the mapper's discriminant) — hence the
    // mapper's own fallback rather than a `code_[redacted]` string.
    expect(err.code).toBe('HTTP_400');
    expect(err.message).toBe('echo [redacted]');
    expect(err.requestId).toBe('req_[redacted]');
    expect(err.exchange).toBe('venue_[redacted]');
    // code/requestId/exchange are ENUMERABLE, so an agent logging the error object whole
    // would ship the key even though the message was clean.
    expect(JSON.stringify(err)).not.toContain(KEY);
  });

  it('drops wrongly-typed metadata so the mapper falls back instead of trusting it', async () => {
    const { fn } = fakeFetch(
      jsonResponse(
        {
          success: false,
          error: { code: 123, message: 'bad shape', requestId: { id: 1 }, exchange: 7 },
        },
        { status: 400 },
      ),
    );
    const err = await catchError(client(fn).polymarket.fetchMarkets());
    expect(err.code).toBe('HTTP_400');
    expect(err.message).toBe('bad shape');
    expect(err.requestId).toBeNull();
    expect(err.exchange).toBeNull();
  });

  it('sanitizeErrorDetail ignores anything that is not an error object', () => {
    expect(sanitizeErrorDetail(undefined, KEY, 400)).toBeUndefined();
    expect(sanitizeErrorDetail(null, KEY, 400)).toBeUndefined();
    expect(sanitizeErrorDetail('not an object', KEY, 400)).toBeUndefined();
    // Shape-filtered even with no key configured: only the five fields the funnel maps survive.
    expect(
      sanitizeErrorDetail(
        { code: 'X', message: 'm', retryable: true, stack: 'leak' },
        undefined,
        400,
      ),
    ).toEqual({ code: 'X', message: 'm', retryable: true });
    // A missing message still becomes the status fallback the funnel expects.
    expect(sanitizeErrorDetail({}, KEY, 404)).toEqual({ message: 'HTTP 404' });
  });

  it('drops a code that carries the key rather than rewriting the discriminant', () => {
    // An ordinary key is nowhere near a machine code, so the code survives verbatim.
    expect(
      sanitizeErrorDetail({ code: 'MARKET_NOT_FOUND', message: 'm' }, 'pk_live_abc123', 404),
    ).toEqual({ code: 'MARKET_NOT_FOUND', message: 'm' });
    // A key that happens to be a SUBSTRING of the code would otherwise be rewritten into
    // `[redacted]`, and `mapApiError` switches on the code first — so drop it instead.
    expect(
      sanitizeErrorDetail({ code: 'MARKET_NOT_FOUND', message: 'm' }, 'NOT_FOUND', 404),
    ).toEqual({ message: 'm' });
  });
});

describe('the error code is a discriminant, never a redaction target', () => {
  it('drops a code that contains the key and falls back to HTTP_<status>', async () => {
    const { fn } = fakeFetch(
      jsonResponse(
        { success: false, error: { code: KEY, message: 'bad key', requestId: `req_${KEY}` } },
        { status: 400 },
      ),
    );
    const err = await catchError(client(fn).polymarket.fetchMarkets());
    expect(err.code).toBe('HTTP_400');
    expect(err.requestId).toBe('req_[redacted]');
    expect(JSON.stringify(err)).not.toContain(KEY);
    expect(inspect(err, { depth: 10 })).not.toContain(KEY);
  });

  it('keeps a machine code verbatim so the class it selects survives', async () => {
    const { fn } = fakeFetch(apiError(404, 'MARKET_NOT_FOUND', 'market not found on polymarket'));
    const err = await catchError(client(fn).polymarket.fetchMarket('m1'));
    expect(err).toBeInstanceOf(NotFoundError);
    expect(err.code).toBe('MARKET_NOT_FOUND');
  });
});
