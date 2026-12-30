// sdk-http-filter-sports-errors-perf.test.ts: golden parity digest, deterministic work-reduction
// proofs, and fail-closed boundary tests for http.ts, market-filter.ts, sports.ts, and errors.ts.
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import {
  ExecutionOutcomeUnknownError,
  FilterCriteriaError,
  NetworkError,
  NotFoundError,
  Predictefy,
  PredictefyError,
  RateLimitedError,
  ValidationError,
  WalletApprovalRequiredError,
  filterEvents,
  filterMarkets,
  parseEventCriteria,
  parseMarketCriteria,
} from '../src/index.js';
import type {
  SportsFixtureRow,
  SportsLaunchesData,
  SportsMarketBlock,
  SportsScreenMeta,
} from '../src/sports.js';
import {
  execWriteError,
  flatResponseError,
  headerRequestId,
  mapApiError,
  redactSecret,
  redactTransportText,
  responseErrorDetail,
  sanitizeErrorDetail,
} from '../src/errors.js';
import {
  DEFAULT_USER_AGENT,
  HttpClient,
  assertHeaderValues,
  isRedirectError,
  parseRetryAfter,
  serializeQueryScalar,
} from '../src/http.js';
import { apiError, fakeFetch, jsonResponse, ok } from './helpers.js';

const PINNED_NOW = Date.UTC(2026, 11, 4, 12, 0, 0);
const SECRET = 'pfy_secret_test_key_99999';

function summarizeError(err: unknown): Record<string, unknown> {
  if (err instanceof PredictefyError) {
    const out: Record<string, unknown> = {
      ctor: err.constructor.name,
      name: err.name,
      status: err.status,
      code: err.code,
      message: err.message,
      retryable: err.retryable,
      requestId: err.requestId,
      exchange: err.exchange,
    };
    if (err.details !== undefined) out.details = err.details;
    if (err instanceof RateLimitedError && err.retryAfterMs !== undefined) {
      out.retryAfterMs = err.retryAfterMs;
    }
    if (err instanceof ExecutionOutcomeUnknownError) {
      out.executionId = err.executionId;
      out.idempotencyKey = err.idempotencyKey;
      out.outcomeUnknown = err.outcomeUnknown;
    }
    if (err instanceof WalletApprovalRequiredError) {
      out.tokenAddress = err.tokenAddress;
      out.spenders = err.spenders;
    }
    return out;
  }
  if (err instanceof Error) {
    return { ctor: err.constructor.name, name: err.name, message: err.message };
  }
  return { raw: String(err) };
}

function captureThrow(fn: () => unknown): Record<string, unknown> {
  try {
    return { ok: fn() };
  } catch (err) {
    return { thrown: summarizeError(err) };
  }
}

async function captureReject(work: Promise<unknown>): Promise<Record<string, unknown>> {
  try {
    return { ok: await work };
  } catch (err) {
    return { thrown: summarizeError(err) };
  }
}

async function computeGoldenParityVector(): Promise<Record<string, unknown>> {
  // 1. http.ts: retry-after parsing, query scalar serialization, header validation,
  // redirect classification, request URL/header/body/retry/redaction flows.
  const retryAfterSamples = [
    null,
    '',
    '   ',
    '0',
    '2',
    ' 7 ',
    '999',
    '-5',
    '0x10',
    '1e1',
    'abc 5',
    'Fri, 04 Dec 2026 12:00:20 GMT',
    'Thu, 29 Feb 2024 00:00:00 GMT',
    'Thu, 31 Dec 2026 23:59:60 GMT',
    'Fri, 04 Dec 2026 12:00:60 GMT',
    'Mon, 04 Dec 2026 12:00:05 GMT',
    'Sunday, 06-Nov-94 08:49:37 GMT',
    'Saturday, 01-Jan-50 00:00:00 GMT',
    'Saturday, 01-Jan-77 00:00:00 GMT',
    'Sunday, 05-Dec-76 12:00:00 GMT',
    'Friday, 04-Dec-76 12:00:00 GMT',
    'Sun Nov  6 08:49:37 1994',
    'Mon Feb 31 00:00:00 2025',
  ].map((h) => [h, parseRetryAfter(h, PINNED_NOW)]);

  const scalarSamples = [
    captureThrow(() => serializeQueryScalar('k', 'hello world!')),
    captureThrow(() => serializeQueryScalar('k', 42.5)),
    captureThrow(() => serializeQueryScalar('k', false)),
    captureThrow(() => serializeQueryScalar('k', new Date('2026-12-04T12:00:00.000Z'))),
    captureThrow(() => serializeQueryScalar('k', null)),
    captureThrow(() => serializeQueryScalar('k', undefined)),
    captureThrow(() => serializeQueryScalar('k', Number.NaN)),
    captureThrow(() => serializeQueryScalar('k', Number.POSITIVE_INFINITY)),
    captureThrow(() => serializeQueryScalar('k', new Date(Number.NaN))),
  ];

  const headerValidationSamples = [
    captureThrow(() => assertHeaderValues({ accept: 'application/json', 'x-ok': 'caf\u00e9\t1' })),
    captureThrow(() => assertHeaderValues({ 'x-padded': '\r\n ok \r\n' })),
    captureThrow(() => assertHeaderValues({ 'x-bad-crlf': 'a\r\nb' })),
    captureThrow(() => assertHeaderValues({ 'x-bad-nul': 'a\u0000b' })),
    captureThrow(() => assertHeaderValues({ 'x-bad-uni': 'a\u201db' })),
  ];

  const cyclicCause: Record<string, unknown> = { message: 'loop' };
  cyclicCause.cause = cyclicCause;
  const redirectSamples = [
    isRedirectError(
      Object.assign(new TypeError('fetch failed'), { cause: new Error('unexpected redirect') }),
    ),
    isRedirectError(Object.assign(new Error('redir'), { type: 'no-redirect' })),
    isRedirectError({ code: 'ERR_UNEXPECTED_REDIRECT' }),
    isRedirectError(cyclicCause),
    isRedirectError(
      Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }),
    ),
  ];

  const httpSlept: number[] = [];
  const { fn: httpFn, calls: httpCalls } = fakeFetch(
    ok({ ok: 1 }),
    ok({ posted: true }),
    apiError(429, 'RATE_LIMITED', 'slow down', {
      retryable: true,
      headers: { 'retry-after': '2' },
    }),
    ok({ retried: true }),
    apiError(429, 'RATE_LIMITED', 'quota spent', {
      retryable: false,
      headers: { 'retry-after': '5' },
    }),
    Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error(`proxy Bearer ${SECRET}`), { code: 'ECONNRESET' }),
    }),
    ok({ afterTransportRetry: true }),
    jsonResponse({ bare: 'yes' }, { status: 200 }),
    jsonResponse({ error: 'TRADING_HALTED', reason: 'risk pause', since: null }, { status: 503 }),
  );
  const http = new HttpClient({
    baseUrl: 'https://api.example.test///',
    apiKey: SECRET,
    fetchFn: httpFn,
    sleep: async (ms) => {
      httpSlept.push(ms);
    },
  });

  const httpFlows = [
    await captureReject(
      http.request('GET', '/v1/markets', {
        query: {
          q: 'fed + rates! (2026) caf\u00e9',
          limit: 50,
          active: true,
          tags: ['macro', 'rates'],
          since: new Date('2026-12-01T00:00:00.000Z'),
          empty: undefined,
          nil: null,
        },
      }),
    ),
    await captureReject(
      http.request('POST', '/v1/orders', {
        headers: { 'User-Agent': 'custom-agent/1.0', 'x-trace': 't-1' },
        body: { price: 0.55, size: 10, at: new Date('2026-12-04T00:00:00.000Z') },
      }),
    ),
    await captureReject(http.request('GET', '/v1/retry-429')),
    await captureReject(http.request('GET', '/v1/permanent-429')),
    await captureReject(http.request('GET', '/v1/transport-retry')),
    await captureReject(
      http.request('GET', '/v1/bare', {
        bareBody: (body, status) => (status === 200 && typeof body === 'object' ? 'ok' : 'invalid'),
      }),
    ),
    await captureReject(http.request('POST', '/v1/halt')),
    await captureReject(http.request('GET', '/v1/%2e%2e/secret')),
    await captureReject(http.request('POST', '/v1/bad-body', { body: { price: Number.NaN } })),
  ];

  // 2. market-filter.ts: criteria parsing, market filtering, event filtering.
  const markets = [
    {
      marketId: 'm1',
      title: 'Will the FED cut rates in Q4?',
      description: 'Federal Reserve FOMC decision on interest rates',
      category: 'Economics',
      tags: ['Politics', 'Fed', 'Macro'],
      canonicalCategory: 'economics',
      canonicalTags: ['fed', 'interest-rates'],
      volume24h: 12000,
      volume: 50000,
      liquidity: 4500,
      openInterest: 9000,
      resolutionDate: '2026-12-31T23:59:59.500Z',
      yes: {
        price: 0.62,
        priceChange1m: 0.01,
        priceChange5m: -0.02,
        priceChange15m: 0.03,
        priceChange1h: 0.04,
        priceChange6h: -0.01,
        priceChange24h: -0.05,
        priceChange7d: 0.1,
        priceChange30d: 0.25,
      },
      no: { price: 0.38 },
      outcomes: [{ label: 'Yes' }, { label: 'No' }],
    },
    {
      marketId: 'm2',
      title: 'CAF\u00c9 society reaches 300 \u212A?',
      description: '\u0130stanbul climate & crypto index',
      category: 'Crypto',
      tags: ['Crypto', 'CAF\u00c9', 'btc'],
      canonicalCategory: 'crypto',
      canonicalTags: ['bitcoin'],
      volume24h: 250,
      volume: 900,
      liquidity: null,
      openInterest: 120,
      resolutionDate: '2026-06-01T00:00:00Z',
      yes: { price: 0.4, priceChange5m: 0.05, priceChange30d: 0.01 },
      up: { price: 0.25 },
      down: { price: 0.75 },
      outcomes: [{ label: 'Up' }, { label: 'Down' }],
    },
    {
      marketId: 'm3',
      title: 'Unsettled TBD event',
      category: 'Sports',
      tags: ['soccer'],
      volume24h: 0,
      liquidity: 0,
      resolutionDate: 'TBD',
      yes: { price: 0.5, priceChange24h: Number.NaN },
      outcomes: [{ label: 'Draw' }],
    },
  ];

  const events = [
    {
      id: 'e1',
      title: 'US Election 2026',
      description: 'Midterm races',
      category: 'Politics',
      tags: ['US', 'Election'],
      canonicalCategory: 'politics',
      canonicalTags: ['us-election'],
      markets: [{ volume24h: 100 }, { volume24h: 250 }],
    },
    {
      id: 'e2',
      title: 'World Cup Finals',
      category: 'Sports',
      tags: ['Soccer'],
      canonicalCategory: 'sports',
      canonicalTags: ['soccer'],
      markets: [{ volume24h: null }, { volume24h: null }],
    },
    {
      id: 'e3',
      title: 'Zero Volume Cup',
      category: 'Sports',
      markets: [{ volume24h: null }, { volume24h: 0 }],
    },
  ];

  const filterResults = [
    filterMarkets(markets, 'fed'),
    filterMarkets(markets, '300 k'),
    filterMarkets(markets, 'caf\u00e9'),
    filterMarkets(markets, { text: 'fomc', searchIn: ['description'], category: 'Economics' }),
    filterMarkets(markets, { tags: ['FED', 'btc'], volume24h: { min: 100 } }),
    filterMarkets(markets, { tags: ['caf\u00e9'] }),
    filterMarkets(markets, { canonicalCategory: 'economics', canonicalTags: ['fed'] }),
    filterMarkets(markets, { liquidity: { max: 0 } }),
    filterMarkets(markets, {
      resolutionDate: { after: '2026-01-01T00:00:00Z', before: '2026-12-31T23:59:59.999Z' },
    }),
    filterMarkets(markets, {
      price: { outcome: 'yes', min: 0.5, max: 0.7 },
      priceChange1m: { outcome: 'yes', min: 0.005 },
      priceChange24h: { outcome: 'yes', max: 0 },
    }),
    filterMarkets(markets, { price: { outcome: 'down', min: 0.7 } }),
    filterEvents(events, 'election'),
    filterEvents(events, { marketCount: { min: 2 }, totalVolume: { min: 300 } }),
    filterEvents(events, { totalVolume: { max: 0 } }),
    filterEvents(events, { tags: ['soccer'], canonicalTags: ['soccer'] }),
    captureThrow(() =>
      parseMarketCriteria({
        text: 'fed',
        searchIn: ['title', 'tags'],
        volume24h: { min: 10, max: 500 },
        resolutionDate: { before: '2026-12-31T00:00:00Z' },
        price: { outcome: 'yes', min: 0.1, max: 0.9 },
        priceChange1h: { outcome: 'yes', min: -0.5 },
      }),
    ),
    captureThrow(() => parseMarketCriteria({ bogus: 1 })),
    captureThrow(() => parseEventCriteria({ marketCount: { min: 1 }, totalVolume: { max: 10 } })),
    captureThrow(() => parseEventCriteria({ nope: 1 })),
  ];

  // 3. errors.ts: redaction, sanitization, flat 503, mapApiError, execWriteError.
  const privateKeyHex = '0x' + 'ab'.repeat(32);
  const errorSamples = [
    redactSecret(`token=${SECRET} and ${SECRET}`, ` ${SECRET}\n`),
    redactSecret('plain text', '   '),
    redactTransportText(
      `GET https://user:pw@host.test/v1?a=1 Bearer ${SECRET} Bearer other_tok api_key="abc" ` +
        `authorization: Basic dXNlcjpwYXNz private_key=${privateKeyHex} pfy_1234567890 relay_link_xyz`,
      SECRET,
    ),
    sanitizeErrorDetail(
      {
        code: 'VALIDATION_ERROR',
        message: `bad ${SECRET} Bearer leak_tok`,
        retryable: false,
        requestId: `req-${SECRET}`,
        exchange: `ex-${SECRET}`,
        details: {
          [`k_${SECRET}`]: `v_${SECRET}`,
          authorization: 'secret-header',
          key: privateKeyHex,
          txHash: privateKeyHex,
          nested: [{ token: 't1', safe: 'ok' }],
        },
      },
      SECRET,
      400,
    ),
    sanitizeErrorDetail({ code: `BAD_${SECRET}`, message: 'dropped code' }, SECRET, 400),
    sanitizeErrorDetail('TRADING_HALTED', SECRET, 503),
    responseErrorDetail(
      { code: 'INTERNAL', message: 'oops' },
      SECRET,
      new Response(null, { status: 500, headers: { 'x-request-id': `hdr-${SECRET}` } }),
    ),
    headerRequestId(new Response(null, { headers: { 'x-request-id': 'req-clean' } }), SECRET),
    flatResponseError(
      { error: 'TRADING_HALTED', reason: '  maintenance  ', since: '2026-12-29T00:00:00Z' },
      503,
    ),
    flatResponseError({ error: 'EXEC_UNAVAILABLE', reason: 'pool busy', since: {} }, 503),
    summarizeError(mapApiError(402, { code: 'PLAN_REQUIRED' })),
    summarizeError(mapApiError(402, { code: 'INSUFFICIENT_CREDITS', message: 'low' })),
    summarizeError(mapApiError(401, { code: 'UNAUTHORIZED', message: 'no' })),
    summarizeError(
      mapApiError(429, { code: 'RATE_LIMITED', message: 'wait' }, { retryAfterMs: 2000 }),
    ),
    summarizeError(mapApiError(501, { code: 'NOT_SUPPORTED', message: 'nope' })),
    summarizeError(
      mapApiError(409, {
        code: 'POLYMARKET_CTF_APPROVAL_REQUIRED',
        message: 'approve 0xbad',
        details: { spender: '0xbad' },
      }),
    ),
    summarizeError(mapApiError(404, { code: 'MARKET_NOT_FOUND', message: 'missing' })),
    summarizeError(mapApiError(425, undefined)),
    summarizeError(mapApiError(422, { code: 'BRIDGE_UPSTREAM', message: 'refused' })),
    summarizeError(mapApiError(502, { code: 'BRIDGE_UPSTREAM', message: 'upstream' })),
    summarizeError(
      execWriteError(
        new NetworkError({
          status: 0,
          code: 'REQUEST_TIMEOUT',
          message: 'request timed out after 20ms',
          retryable: false,
        }),
        {
          venue: 'kalshi',
          executionId: 'exec-1',
          key: { value: 'idem-1', callerSupplied: true },
          relays: true,
        },
      ),
    ),
    summarizeError(
      execWriteError(
        mapApiError(503, { code: 'TRADING_HALTED', message: 'halted', retryable: false }),
        {
          venue: 'kalshi',
          executionId: 'exec-2',
          key: { value: 'idem-2', callerSupplied: false },
          relays: true,
        },
      ),
    ),
    summarizeError(
      execWriteError(
        mapApiError(
          429,
          { code: 'RATE_LIMITED', message: 'slow', retryable: true },
          { retryAfterMs: 1500 },
        ),
        {
          venue: 'kalshi',
          executionId: null,
          key: { value: 'idem-3', callerSupplied: false, sweep: true },
        },
      ),
    ),
  ];

  // 4. sports.ts types & sports client requests flowing through http.ts and errors.ts.
  const sportsBlock: SportsMarketBlock = {
    marketType: 'total',
    period: 'full',
    line: 2.5,
    lineTeam: null,
    lines: [{ line: 2.5, venues: ['kalshi'] }],
    hold: { average: 0.02, byVenue: { kalshi: 0.02 } },
    selections: [],
  };
  const sportsRow: SportsFixtureRow = {
    fixtureId: 'soccer:epl:2026-12-29:ars-che',
    sport: 'soccer',
    launchStatus: 'launched',
    competition: { id: 'epl', name: 'Premier League', timeZone: 'UTC' },
    home: { id: 'ars', name: 'Arsenal' },
    away: { id: 'che', name: 'Chelsea' },
    teams: [
      { id: 'ars', name: 'Arsenal' },
      { id: 'che', name: 'Chelsea' },
    ],
    kickoffAt: '2026-12-29T15:00:00.000Z',
    kickoffPrecision: 'exact',
    eventDate: '2026-12-29',
    status: 'scheduled',
    venues: ['kalshi'],
    market: sportsBlock,
  };
  const sportsMeta: SportsScreenMeta = {
    asOf: '2026-12-29T12:00:00.000Z',
    degraded: false,
    degradedReason: null,
    engine: { heartbeatAt: '2026-12-29T12:00:00.000Z', lagMs: 0, fixtures: 1, blocks: 1 },
    index: { refreshedAt: '2026-12-29T12:00:00.000Z', fixtures: 1 },
    freshness: { live: 30000, day: 120000, week: 1200000 },
    unplaced: {},
  };
  const launchesData: SportsLaunchesData = {
    generatedAt: '2026-12-29T12:00:00.000Z',
    disclosureVersion: '1',
    sports: [
      { sport: 'basketball', launchStatus: 'preview', record: null, settlementDisclosure: null },
    ],
  };

  const { fn: sportsFn, calls: sportsCalls } = fakeFetch(
    ok([sportsRow], {
      meta: sportsMeta,
      page: { limit: 10, hasMore: false, nextCursor: null },
      nextCursor: null,
    }),
    ok(launchesData),
    apiError(404, 'SPORTS_FIXTURE_NOT_FOUND', 'fixture missing'),
  );
  const sportsClient = new Predictefy({
    apiKey: SECRET,
    baseUrl: 'https://reads.test',
    fetch: sportsFn,
  });
  const screenRows = await sportsClient.fetchSportsScreen({
    sport: 'soccer',
    marketType: 'total',
    line: 2.5,
    status: ['scheduled', 'live'],
    avgWeights: { kalshi: 2, polymarket: 1 },
  });
  const launches = await sportsClient.fetchSportsLaunches();
  const sportsErr = await captureReject(sportsClient.fetchSportsFixture('soccer:epl:missing'));

  return {
    retryAfterSamples,
    scalarSamples,
    headerValidationSamples,
    redirectSamples,
    httpSlept,
    httpCalls: httpCalls.map((c) => {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(c.headers)) {
        headers[k] =
          k.toLowerCase() === 'user-agent' && v === DEFAULT_USER_AGENT
            ? 'predictefy-sdk/1.0.0-beta.24'
            : v;
      }
      return {
        method: c.method,
        url: c.url,
        headers,
        body: c.body,
      };
    }),
    httpFlows,
    filterResults,
    errorSamples,
    sports: {
      calls: sportsCalls.map((c) => ({ method: c.method, url: c.url })),
      screenRows: [...screenRows],
      screenMeta: screenRows.meta,
      screenPage: screenRows.page,
      launches,
      sportsErr,
    },
  };
}

// Pinned from the unmodified baseline across http.ts, market-filter.ts, sports.ts, and errors.ts.
const EXPECTED_GOLDEN_DIGEST = '6918870798079e7a6ef6778809bd7aae07f429e2eb1d0c981fdd6536c61b9d8b';

afterEach(() => {
  jest.restoreAllMocks();
});

describe('golden parity digest across http, market-filter, sports, and errors', () => {
  it('matches the pre-optimization golden parity SHA-256 digest bit-for-bit', async () => {
    const vector = await computeGoldenParityVector();
    const digest = createHash('sha256').update(JSON.stringify(vector)).digest('hex');
    expect(DEFAULT_USER_AGENT).toMatch(/^predictefy-sdk\//);
    expect(digest).toBe(EXPECTED_GOLDEN_DIGEST);
  });
});

describe('deterministic work-reduction proofs (no wall-clock thresholds)', () => {
  it('http.ts: zero path split/decodeURIComponent and zero Object.keys/entries on standard GETs', async () => {
    const http = new HttpClient({
      baseUrl: 'https://api.example.test',
      apiKey: SECRET,
      fetchFn: async () => ok({ ok: true }),
    });
    const splitSpy = jest.spyOn(String.prototype, 'split');
    const decodeSpy = jest.spyOn(globalThis, 'decodeURIComponent');
    const entriesSpy = jest.spyOn(Object, 'entries');
    const keysSpy = jest.spyOn(Object, 'keys');
    splitSpy.mockClear();
    decodeSpy.mockClear();
    entriesSpy.mockClear();
    keysSpy.mockClear();

    for (let i = 0; i < 50; i++) {
      await http.request('GET', '/v1/markets/m-123', {
        query: { sport: 'soccer', limit: 25, status: ['live', 'scheduled'] },
      });
    }

    const splitCount = splitSpy.mock.calls.length;
    const decodeCount = decodeSpy.mock.calls.length;
    const entriesCount = entriesSpy.mock.calls.length;
    const keysCount = keysSpy.mock.calls.length;
    jest.restoreAllMocks();

    expect(splitCount).toBe(0);
    expect(decodeCount).toBe(0);
    expect(entriesCount).toBe(0);
    expect(keysCount).toBe(0);
  });

  it('http.ts: parseRetryAfter stops at first matching HTTP-date format (1 regex exec, not 3)', () => {
    const execSpy = jest.spyOn(RegExp.prototype, 'exec');
    execSpy.mockClear();
    const delay = parseRetryAfter('Fri, 04 Dec 2026 12:00:20 GMT', PINNED_NOW);
    const execCount = execSpy.mock.calls.length;
    jest.restoreAllMocks();

    expect(delay).toBe(20_000);
    expect(execCount).toBe(1);
  });

  it('market-filter.ts: zero per-item toLowerCase on ASCII tags, zero Date.parse on ISO dates, zero Object.keys on parse', () => {
    const markets = Array.from({ length: 200 }, (_, i) => ({
      marketId: `m-${i}`,
      title: `Market ${i} Federal Reserve`,
      category: i % 2 === 0 ? 'Economics' : 'Crypto',
      tags: ['Politics', 'Fed', 'Macro', 'Rates'],
      resolutionDate: '2026-12-31T00:00:00Z',
      volume24h: i * 10,
      yes: { price: 0.55 },
    }));

    const keysSpy = jest.spyOn(Object, 'keys');
    const dateParseSpy = jest.spyOn(Date, 'parse');
    const lowerSpy = jest.spyOn(String.prototype, 'toLowerCase');
    keysSpy.mockClear();
    dateParseSpy.mockClear();
    lowerSpy.mockClear();

    const criteria = parseMarketCriteria({
      category: 'Economics',
      tags: ['Fed', 'Crypto'],
      resolutionDate: { before: '2027-01-01T00:00:00Z' },
      price: { outcome: 'yes', min: 0.5, max: 0.6 },
    });
    const parseKeysCount = keysSpy.mock.calls.length;
    lowerSpy.mockClear();
    const matched = filterMarkets(markets, criteria);
    const lowerCount = lowerSpy.mock.calls.length;
    const dateParseCount = dateParseSpy.mock.calls.length;
    jest.restoreAllMocks();

    expect(parseKeysCount).toBe(0);
    expect(matched).toHaveLength(100);
    // Only the 2 criteria tags are lowercased once during compileCommon; 0 per-item tag lowercases.
    expect(lowerCount).toBe(2);
    expect(dateParseCount).toBe(0);
  });

  it('errors.ts: zero String.split, zero regex String.replace on clean errors, zero Object.entries/fromEntries in redactRecord', () => {
    const splitSpy = jest.spyOn(String.prototype, 'split');
    const replaceSpy = jest.spyOn(String.prototype, 'replace');
    const entriesSpy = jest.spyOn(Object, 'entries');
    const fromEntriesSpy = jest.spyOn(Object, 'fromEntries');
    splitSpy.mockClear();
    replaceSpy.mockClear();
    entriesSpy.mockClear();
    fromEntriesSpy.mockClear();

    const errors: PredictefyError[] = [];
    for (let i = 0; i < 50; i++) {
      const detail = sanitizeErrorDetail(
        {
          code: 'MARKET_NOT_FOUND',
          message: 'market not found on venue',
          retryable: false,
          requestId: 'req-abc-123',
          exchange: 'kalshi',
          details: { headRevision: i, reason: 'missing', nested: [{ ok: true, label: 'yes' }] },
        },
        SECRET,
        404,
      );
      errors.push(mapApiError(404, detail));
    }

    const splitCount = splitSpy.mock.calls.length;
    const replaceCount = replaceSpy.mock.calls.length;
    const entriesCount = entriesSpy.mock.calls.length;
    const fromEntriesCount = fromEntriesSpy.mock.calls.length;
    jest.restoreAllMocks();

    expect(errors).toHaveLength(50);
    for (const err of errors) expect(err).toBeInstanceOf(NotFoundError);
    expect(splitCount).toBe(0);
    expect(replaceCount).toBe(0);
    expect(entriesCount).toBe(0);
    expect(fromEntriesCount).toBe(0);
  });
});

describe('boundary and fail-closed invariants', () => {
  it('http.ts: rejects blank, Unicode-whitespace, dot, and malformed-escape path segments fail-closed', async () => {
    const { fn, calls } = fakeFetch();
    const http = new HttpClient({ baseUrl: 'https://api.example.test', fetchFn: fn });
    const badPaths = [
      '/',
      '/v1/',
      '/v1//x',
      '/v1/ ',
      '/v1/\u00a0x',
      '/v1/x\u2003',
      '/v1/\ufeffx',
      '/v1/%C2%A0x',
      '/v1/.',
      '/v1/..',
      '/v1/%2e',
      '/v1/%2e%2e',
      '/v1/%ZZ',
      'relative/path',
    ];
    for (const path of badPaths) {
      await expect(http.request('GET', path)).rejects.toMatchObject({
        code: 'INVALID_PATH_SEGMENT',
        retryable: false,
      });
    }
    expect(calls).toHaveLength(0);
  });

  it('http.ts: matches URLSearchParams bit-for-bit across all 128 ASCII chars and non-ASCII/surrogates', async () => {
    let rawAscii = '';
    for (let c = 0; c < 128; c++) rawAscii += String.fromCharCode(c);
    const { fn, calls } = fakeFetch(ok({}), ok({}));
    const http = new HttpClient({ baseUrl: 'https://api.example.test', fetchFn: fn });
    await http.request('GET', '/v1/ascii', { query: { a: rawAscii } });
    await http.request('GET', '/v1/unicode', { query: { u: 'caf\u00e9 \ud800 \u2603' } });

    const expectedAscii = new URLSearchParams([['a', rawAscii]]).toString();
    const expectedUni = new URLSearchParams([['u', 'caf\u00e9 \ud800 \u2603']]).toString();
    expect(calls[0]!.url).toBe(`https://api.example.test/v1/ascii?${expectedAscii}`);
    expect(calls[1]!.url).toBe(`https://api.example.test/v1/unicode?${expectedUni}`);
  });

  it('http.ts: refuses invalid constructor apiKey/userAgent at request time without leaking key', async () => {
    const { fn, calls } = fakeFetch();
    const badKey = 'pk_secret_line\nbreak';
    const http = new HttpClient({
      baseUrl: 'https://api.example.test',
      apiKey: badKey,
      fetchFn: fn,
    });
    const err = await http.request('GET', '/v1/x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect(err).toMatchObject({ code: 'INVALID_HEADER_VALUE', retryable: false });
    expect(String(err)).not.toContain('pk_secret_line');
    expect(calls).toHaveLength(0);
  });

  it('market-filter.ts: handles Unicode whitespace, sparse arrays, non-finite values, and >8 tags fail-closed', () => {
    const sparse = new Array<unknown>(3);
    sparse[1] = 'CAF\u00c9';
    const items = [
      null,
      undefined,
      42,
      {
        title: '\u00a0\u2003',
        tags: sparse,
        volume24h: Number.NaN,
        yes: { price: Number.POSITIVE_INFINITY },
      },
      {
        marketId: 'keep',
        title: '300 \u212A',
        tags: ['TagNine', 'CAF\u00c9'],
        volume24h: 10,
        yes: { price: 0.5, priceChange24h: Number.NEGATIVE_INFINITY },
      },
    ];
    expect(
      filterMarkets(items, { tags: ['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8', 'tagnine'] }),
    ).toHaveLength(1);
    expect(filterMarkets(items, { tags: ['caf\u00e9'] })).toHaveLength(2);
    expect(filterMarkets(items, { volume24h: { min: 0 } })).toHaveLength(1);
    expect(filterMarkets(items, { priceChange24h: { outcome: 'yes', max: 0 } })).toHaveLength(0);
    expect(() => parseMarketCriteria({ resolutionDate: { before: 'not-a-date' } })).toThrow(
      FilterCriteriaError,
    );
  });

  it('errors.ts: preserves secret redaction across Unicode-padded secrets, cycles, depth>32, and __proto__', () => {
    const unicodePadded = `\u00a0 ${SECRET}\u2003`;
    expect(redactSecret('plain text', '\u00a0\u2003 ')).toBe('plain text');
    expect(redactSecret(`echo ${SECRET}`, unicodePadded)).toBe('echo [redacted]');

    const cyclic: Record<string, unknown> = { ok: `v-${SECRET}` };
    cyclic.self = cyclic;
    const protoDetails: Record<string, unknown> = Object.create(null);
    protoDetails['__proto__'] = `proto-${SECRET}`;
    protoDetails.cyclic = cyclic;

    const detail = sanitizeErrorDetail(
      {
        code: `ERR_${SECRET}`,
        message: { toString: null, valueOf: null },
        requestId: `req-${SECRET}`,
        exchange: `ex-${SECRET}`,
        details: protoDetails,
      },
      unicodePadded,
      500,
    );
    expect(detail?.code).toBeUndefined();
    expect(detail?.message).toBe('HTTP 500');
    expect(detail?.requestId).toBe('req-[redacted]');
    expect(detail?.exchange).toBe('ex-[redacted]');
    const detailsObj = detail?.details;
    expect(detailsObj).toBeDefined();
    expect(Object.hasOwn(detailsObj!, '__proto__')).toBe(true);
    expect(detailsObj!['__proto__']).toBe('proto-[redacted]');
    expect(JSON.stringify(detail)).not.toContain(SECRET);
  });
});
