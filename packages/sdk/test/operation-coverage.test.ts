// Direct SDK coverage for hosted OpenAPI operations that do not fit the older
// feature-focused suites. Every request uses the injected transport: no network.
import { describe, expect, it } from '@jest/globals';
import {
  NotFoundError,
  NotSupportedError,
  Predictefy,
  PredictefyError,
  ValidationError,
} from '../src/index.js';
import type { ExecVenueCapability } from '../src/index.js';
import { apiError, fakeFetch, ok, parseUrl } from './helpers.js';

const KEY = 'pk_test_operation_coverage';
const READS = 'https://reads.example.test';
const EXEC = 'https://exec.example.test/root/';
const OWNER = '0x1234567890abcdef1234567890abcdef12345678';

function client(fn: typeof fetch): Predictefy {
  return new Predictefy({ apiKey: KEY, baseUrl: READS, execBaseUrl: EXEC, fetch: fn });
}

describe('paginated catalog aliases', () => {
  it('delegates both aliases to the base verbs and preserves their page envelopes', async () => {
    const page = { limit: 2, offset: 0, total: 4, hasMore: true, nextCursor: 'next-page' };
    const meta = { asOf: '2026-08-16T00:00:00.000Z' };
    const { fn, calls } = fakeFetch(
      ok([{ marketId: 'm1' }], { page, meta, nextCursor: 'next-page' }),
      ok([{ id: 'e1' }], { page, meta, nextCursor: 'next-page' }),
    );
    const sdk = client(fn);

    const markets = await sdk.router.fetchMarketsPaginated({ limit: 2, cursor: 'markets-cur' });
    const events = await sdk.kalshi.fetchEventsPaginated({ limit: 2, cursor: 'events-cur' });

    expect(parseUrl(calls[0]!.url).path).toBe('/api/router/fetchMarkets');
    expect(parseUrl(calls[0]!.url).params.get('cursor')).toBe('markets-cur');
    expect(markets.page).toEqual(page);
    expect(markets.meta).toEqual(meta);
    expect(markets.nextCursor).toBe('next-page');
    expect(parseUrl(calls[1]!.url).path).toBe('/api/kalshi/fetchEvents');
    expect(parseUrl(calls[1]!.url).params.get('cursor')).toBe('events-cur');
    expect(events.page).toEqual(page);
    expect(events.nextCursor).toBe('next-page');
  });

  it('preserves typed errors from the delegated base methods', async () => {
    const { fn } = fakeFetch(
      apiError(404, 'EXCHANGE_NOT_AVAILABLE', 'exchange unavailable'),
      apiError(404, 'EXCHANGE_NOT_AVAILABLE', 'exchange unavailable'),
    );
    const sdk = client(fn);

    await expect(sdk.polymarket.fetchMarketsPaginated()).rejects.toBeInstanceOf(NotFoundError);
    await expect(sdk.polymarket.fetchEventsPaginated()).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('event metadata', () => {
  it('serializes eventId and unwraps the venue-native metadata envelope', async () => {
    const metadata = {
      venue: 'kalshi' as const,
      eventId: 'kalshi:KXFED',
      nativeEventId: 'KXFED',
      provenance: { source: 'venue-rest' as const },
      asOf: '2026-08-16T00:00:00.000Z',
      raw: { settlement_sources: [{ name: 'Federal Reserve' }] },
    };
    const { fn, calls } = fakeFetch(ok(metadata));

    await expect(client(fn).kalshi.fetchEventMetadata('kalshi:KXFED')).resolves.toEqual(metadata);
    expect(parseUrl(calls[0]!.url).path).toBe('/api/kalshi/fetchEventMetadata');
    expect(parseUrl(calls[0]!.url).params.get('eventId')).toBe('kalshi:KXFED');
  });

  it('maps the documented unsupported-venue response to NotSupportedError', async () => {
    const { fn } = fakeFetch(
      apiError(501, 'NOT_SUPPORTED', 'event metadata is supported for kalshi only'),
    );

    await expect(client(fn).polymarket.fetchEventMetadata('event-1')).rejects.toBeInstanceOf(
      NotSupportedError,
    );
  });
});

describe('cross-venue qualification', () => {
  it('uses the served GET contract, serializes the venue allowlist, and unwraps the response', async () => {
    const qualification = {
      label: 'indicative price discrepancy' as const,
      asOf: '2026-08-16T00:00:00.000Z',
      requestedSize: 125,
      checks: {
        resolutionEquivalence: { pass: false, basis: 'match-only' as const },
        bothOpenTradable: { pass: true, evidence: {} },
        freshLiveAsks: { pass: true, bookAgeMs: {}, evidence: {} },
        depthForSize: { pass: true, availableAtAsk: 200, executableSize: 125 },
        costsIncluded: {
          pass: false,
          fees: {},
          gas: {},
          slippageModel: 'ask-level walk' as const,
          slippage: 0,
          reason: 'network cost unverified',
        },
        routesAvailable: { pass: true, lanes: ['sdk:polymarket'], evidence: {} },
        requirementsSurfaced: { pass: 'conditional' as const, requirements: [] },
        netPositive: { pass: false, grossEdge: 1, netEdge: null },
      },
      risks: ['prices can move before both fills'],
      disqualifiedBy: ['resolutionEquivalence', 'costsIncluded', 'netPositive'] as const,
    };
    const { fn, calls } = fakeFetch(ok(qualification));

    const result = await client(fn).qualifyDiscrepancy({
      clusterId: 'cluster/one',
      size: 125,
      venues: ['polymarket', 'kalshi'],
    });

    const call = calls[0]!;
    const { path, params } = parseUrl(call.url);
    expect(call.method).toBe('GET');
    expect(path).toBe('/v1/discrepancies/cluster%2Fone/qualification');
    expect(Object.fromEntries(params)).toEqual({ size: '125', venues: 'polymarket,kalshi' });
    expect(result).toEqual(qualification);
  });

  it('keeps qualification failures in the standard typed error funnel', async () => {
    const { fn } = fakeFetch(apiError(404, 'CLUSTER_NOT_FOUND', 'cluster not found'));

    await expect(
      client(fn).qualifyDiscrepancy({ clusterId: 'missing', size: 1 }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('billing portal', () => {
  it('POSTs without a body and unwraps the hosted portal URL', async () => {
    const { fn, calls } = fakeFetch(ok({ url: 'https://billing.stripe.com/p/session' }));

    const session = await client(fn).billing.createBillingPortalSession();

    expect(calls[0]!.method).toBe('POST');
    expect(parseUrl(calls[0]!.url).path).toBe('/v1/billing/portal');
    expect(calls[0]!.body).toBeUndefined();
    expect(session.url).toBe('https://billing.stripe.com/p/session');
  });

  it('preserves a typed billing-customer conflict', async () => {
    const { fn } = fakeFetch(
      apiError(409, 'BILLING_CUSTOMER_REQUIRED', 'a Stripe customer is required'),
    );
    const error = await client(fn)
      .billing.createBillingPortalSession()
      .catch((value: unknown) => value);

    expect(error).toBeInstanceOf(PredictefyError);
    expect(error).toMatchObject({ status: 409, code: 'BILLING_CUSTOMER_REQUIRED' });
  });
});

describe('billing claim-checkout', () => {
  it('POSTs { sessionId } and unwraps the claimed plan', async () => {
    const claimed = {
      planId: 'builder',
      interval: 'month' as const,
      status: 'claimed' as const,
      creditsGranted: 500000,
    };
    const { fn, calls } = fakeFetch(ok(claimed));

    const result = await client(fn).billing.claimCheckout({ sessionId: 'cs_test_guest_1' });

    expect(calls[0]!.method).toBe('POST');
    expect(parseUrl(calls[0]!.url).path).toBe('/v1/billing/claim-checkout');
    expect(JSON.parse(calls[0]!.body!)).toEqual({ sessionId: 'cs_test_guest_1' });
    expect(calls[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(result).toEqual(claimed);
  });

  it('keeps the claim refusals typed: SUBSCRIPTION_EXISTS, PENDING (retryable), NOT_FOUND', async () => {
    const { fn } = fakeFetch(
      apiError(409, 'SUBSCRIPTION_EXISTS', 'account already has a live subscription'),
      apiError(409, 'GUEST_CHECKOUT_PENDING', 'Stripe has not finished this checkout yet', {
        retryable: true,
      }),
      apiError(404, 'GUEST_CHECKOUT_NOT_FOUND', 'no guest checkout for this session'),
    );
    const sdk = client(fn);

    const exists = await sdk.billing
      .claimCheckout({ sessionId: 'cs_test_guest_1' })
      .catch((value: unknown) => value);
    expect(exists).toBeInstanceOf(PredictefyError);
    expect(exists).toMatchObject({ status: 409, code: 'SUBSCRIPTION_EXISTS', retryable: false });

    const pending = await sdk.billing
      .claimCheckout({ sessionId: 'cs_test_guest_1' })
      .catch((value: unknown) => value);
    expect(pending).toMatchObject({ status: 409, code: 'GUEST_CHECKOUT_PENDING', retryable: true });

    await expect(
      sdk.billing.claimCheckout({ sessionId: 'cs_test_unknown' }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('permanent feed order-book gap', () => {
  it('serializes the legacy route and surfaces its permanent typed NOT_SUPPORTED response', async () => {
    const { fn, calls } = fakeFetch(
      apiError(501, 'NOT_SUPPORTED', 'reference feeds publish prices, not order books'),
    );

    await expect(
      client(fn).feeds.feedFetchOrderBook({ feed: 'chainlink', symbol: 'BTC/USD' }),
    ).rejects.toBeInstanceOf(NotSupportedError);

    expect(calls[0]!.method).toBe('GET');
    expect(parseUrl(calls[0]!.url).path).toBe('/api/feeds/chainlink/fetchOrderBook');
    expect(parseUrl(calls[0]!.url).params.get('symbol')).toBe('BTC/USD');
  });
});

describe('enterprise SQL', () => {
  it('POSTs the read-only query and unwraps rows plus truncation metadata', async () => {
    const sql = {
      rows: [{ venue: 'kalshi', count: 3 }],
      fields: [{ name: 'venue' }, { name: 'count' }],
      rowCount: 1,
      truncated: false,
    };
    const { fn, calls } = fakeFetch(ok(sql));

    await expect(
      client(fn).executeSql({ query: 'SELECT venue, count FROM markets' }),
    ).resolves.toEqual(sql);
    expect(calls[0]!.method).toBe('POST');
    expect(parseUrl(calls[0]!.url).path).toBe('/v1/sql');
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      query: 'SELECT venue, count FROM markets',
    });
  });

  it('pins a missing sql scope as a typed SCOPE_MISSING error', async () => {
    const { fn } = fakeFetch(apiError(403, 'SCOPE_MISSING', 'sql scope required'));
    const error = await client(fn)
      .executeSql({ query: 'SELECT 1' })
      .catch((value: unknown) => value);

    expect(error).toBeInstanceOf(PredictefyError);
    expect(error).toMatchObject({ status: 403, code: 'SCOPE_MISSING', retryable: false });
  });
});

describe('execution venue discovery', () => {
  it('uses the isolated execution origin and unwraps the armed venue capabilities', async () => {
    const venues: ExecVenueCapability[] = [
      {
        venue: 'polymarket',
        build: true,
        submit: true,
        cancel: true,
        modify: false,
        redeem: true,
        approveAgent: false,
        conditional: { native: false, hosted: false, client: true },
        gating: { armed: true, artifactBounds: true, geoRestricted: true },
        orderTypes: {
          types: ['GTC', 'GTD'],
          timeInForce: [],
          postOnly: false,
          reduceOnly: false,
          makerOrCancel: false,
        },
        readiness: { buildable: true },
        requirements: {
          lanes: ['hosted'],
          reason: null,
          credentials: [
            {
              field: 'walletSigner',
              kind: 'wallet_signer',
              description: 'Signs the order in the caller process.',
              acquisition: 'Connect an eligible wallet.',
            },
          ],
          funding: { custody: 'self', asset: 'pUSD', chain: 'polygon', note: 'Hold pUSD.' },
          geo: null,
          onboardingUrl: 'https://polymarket.com',
          guideUrl: '/guides/trading/polymarket',
        },
      },
    ];
    const { fn, calls } = fakeFetch(ok(venues));

    await expect(client(fn).exec.execListVenues()).resolves.toEqual(venues);
    expect(calls[0]!.method).toBe('GET');
    expect(calls[0]!.url).toBe('https://exec.example.test/root/v1/exec/venues');
    expect(calls[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
  });

  it('keeps a missing trade scope typed', async () => {
    const { fn } = fakeFetch(apiError(403, 'SCOPE_MISSING', 'trade scope required'));
    const error = await client(fn)
      .exec.execListVenues()
      .catch((value: unknown) => value);

    expect(error).toBeInstanceOf(PredictefyError);
    expect(error).toMatchObject({ status: 403, code: 'SCOPE_MISSING' });
  });
});

describe('hosted funding-step builder', () => {
  it('posts the Polymarket branch without leaking the venue path selector into the body', async () => {
    const data = {
      venue: 'polymarket' as const,
      amount: '12.5',
      sourceAsset: 'usdce' as const,
      exchange: 'neg_risk' as const,
      steps: [
        {
          index: 1,
          id: 'approve_usdce_to_onramp' as const,
          kind: 'erc20_approve' as const,
          description: 'Approve the finite USDC.e amount.',
          unsignedTransaction: {
            to: OWNER,
            data: '0x1234',
            value: '0x0' as const,
            chainId: 137 as const,
          },
        },
        {
          index: 3,
          id: 'approve_pusd_to_exchange' as const,
          kind: 'erc20_approve' as const,
          description: 'Approve the finite pUSD amount.',
          skipIfMaxApproved: true as const,
          unsignedTransaction: {
            to: OWNER,
            data: '0x1234',
            value: '0x0' as const,
            chainId: 137 as const,
          },
        },
      ],
    };
    const { fn, calls } = fakeFetch(ok(data));

    const result = await client(fn).funding.buildFundingSteps({
      venue: 'polymarket',
      amount: '12.5',
      sourceAsset: 'usdce',
      exchange: 'neg_risk',
      recipient: OWNER,
    });

    expect(parseUrl(calls[0]!.url).path).toBe('/v1/funding/polymarket/steps');
    expect(calls[0]!.method).toBe('POST');
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      amount: '12.5',
      sourceAsset: 'usdce',
      exchange: 'neg_risk',
      recipient: OWNER,
    });
    expect(result).toEqual(data);
    // Typed access: only the pUSD approval tells the caller to skip it when max is approved.
    expect(result.steps.map((step) => step.skipIfMaxApproved)).toEqual([undefined, true]);
  });

  it('retains the Hyperliquid branch and its existing helper alias', async () => {
    const data = {
      venue: 'hyperliquid' as const,
      owner: OWNER,
      readiness: { spotUsdcBalance: '20', targetAmount: '25', shortfall: '5' },
      reason: 'insufficient_spot_usdc' as const,
      steps: [],
    };
    const { fn, calls } = fakeFetch(ok(data), ok(data));
    const sdk = client(fn);

    await expect(
      sdk.funding.buildFundingSteps({ venue: 'hyperliquid', owner: OWNER, targetAmount: '25' }),
    ).resolves.toEqual(data);
    await expect(
      sdk.funding.getHyperliquidFundingSteps({ owner: OWNER, targetAmount: '25' }),
    ).resolves.toEqual(data);
    expect(calls.map((call) => parseUrl(call.url).path)).toEqual([
      '/v1/funding/hyperliquid/steps',
      '/v1/funding/hyperliquid/steps',
    ]);
  });

  it('maps invalid Polymarket step requests through the standard typed error funnel', async () => {
    const { fn } = fakeFetch(
      apiError(400, 'VALIDATION_ERROR', 'amount must be a positive plain decimal string'),
    );

    await expect(
      client(fn).funding.buildFundingSteps({
        venue: 'polymarket',
        amount: '0',
        sourceAsset: 'pusd',
        exchange: 'ctf',
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});

// The two account/platform reads that had no SDK method until now. Both are plain GETs,
// so the tests pin the exact path, the serialized query, and how each envelope unwraps.
describe('persisted discrepancy history', () => {
  const entry = {
    id: '4821',
    clusterId: 'cluster:btc-100k',
    observedAt: '2026-09-17T10:00:00.000Z',
    source: 'arb-engine',
    contentHash: 'a3f1',
    contracts: 100,
    netEdge: 0.031,
    roi: 0.062,
    executable: false,
    legs: {
      low: { venue: 'polymarket', canonicalMarketId: 'polymarket:btc', price: 0.41 },
      high: { venue: 'kalshi', canonicalMarketId: 'kalshi:BTC', price: 0.46 },
    },
  };

  it('serializes the window, the cluster filter and the OFFSET page', async () => {
    const page = { limit: 50, offset: 50, total: 120, hasMore: true };
    const { fn, calls } = fakeFetch(ok([entry], { page }));

    const rows = await client(fn).fetchDiscrepancyHistory({
      from: '2026-09-16T00:00:00.000Z',
      to: new Date('2026-09-17T00:00:00.000Z'),
      clusterId: 'cluster:btc-100k',
      limit: 50,
      offset: 50,
    });

    expect(calls[0]!.method).toBe('GET');
    const { path, params } = parseUrl(calls[0]!.url);
    expect(path).toBe('/v1/discrepancies/history');
    expect(Object.fromEntries(params)).toEqual({
      from: '2026-09-16T00:00:00.000Z',
      to: '2026-09-17T00:00:00.000Z',
      clusterId: 'cluster:btc-100k',
      limit: '50',
      offset: '50',
    });
    expect(rows.slice()).toEqual([entry]);
    // Offset-paged, so hasMore — never a cursor — is what says another page exists.
    expect(rows.page).toEqual(page);
    expect(rows.nextCursor).toBeUndefined();
  });

  it('sends no window at all when none is given, letting the route default it', async () => {
    const { fn, calls } = fakeFetch(ok([]));

    const rows = await client(fn).fetchDiscrepancyHistory();

    expect(Object.fromEntries(parseUrl(calls[0]!.url).params)).toEqual({});
    expect(rows.slice()).toEqual([]);
  });

  it('surfaces the 90-day span refusal as a typed ValidationError', async () => {
    const { fn } = fakeFetch(
      apiError(400, 'VALIDATION_ERROR', 'discrepancy history range exceeds the 90-day bound'),
    );

    await expect(
      client(fn).fetchDiscrepancyHistory({ from: '2020-01-01T00:00:00.000Z' }),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});

describe('account usage and the credit ledger', () => {
  const period = {
    startsAt: '2026-09-01T00:00:00.000Z',
    endsAt: '2026-10-01T00:00:00.000Z',
    requests: 1240,
    credits: 6200,
    breakdown: [{ weightKey: 'history_replay', requests: 40, credits: 200 }],
  };
  const entry = {
    id: '99',
    delta: -5,
    reason: 'history_replay',
    createdAt: '2026-09-17T09:00:00.000Z',
    effect: -5,
    billingKind: null,
  };

  it('serializes the ledger page and lifts the page envelope onto the snapshot', async () => {
    const { fn, calls } = fakeFetch(
      ok(
        { balance: 4820, period, ledger: [entry] },
        { page: { limit: 25, hasMore: true, nextCursor: 'ledger-2' }, nextCursor: 'ledger-2' },
      ),
    );

    const usage = await client(fn).fetchUsage({ limit: 25, cursor: 'ledger-1' });

    expect(calls[0]!.method).toBe('GET');
    const { path, params } = parseUrl(calls[0]!.url);
    expect(path).toBe('/v1/usage');
    expect(Object.fromEntries(params)).toEqual({ limit: '25', cursor: 'ledger-1' });
    expect(usage.balance).toBe(4820);
    expect(usage.period).toEqual(period);
    expect(usage.ledger).toEqual([entry]);
    expect(usage.hasMore).toBe(true);
    expect(usage.nextCursor).toBe('ledger-2');
  });

  it('leaves nextCursor unset and hasMore false on the last ledger page', async () => {
    const { fn } = fakeFetch(
      ok({ balance: 4820, period, ledger: [entry] }, { page: { limit: 25, hasMore: false } }),
    );

    const usage = await client(fn).fetchUsage();

    expect(usage.hasMore).toBe(false);
    expect(usage.nextCursor).toBeUndefined();
  });

  it('keeps an execution billing marker readable: delta 0, effect the real spend', async () => {
    const marker = {
      id: '100',
      delta: 0,
      reason: 'adjustment',
      createdAt: '2026-09-17T09:05:00.000Z',
      effect: -250,
      billingKind: 'debit' as const,
    };
    const { fn } = fakeFetch(
      ok({ balance: 4570, period, ledger: [marker] }, { page: { limit: 25, hasMore: false } }),
    );

    const usage = await client(fn).fetchUsage();

    // Reconciling on `delta` alone would report this trade as costing nothing.
    expect(usage.ledger[0]!.delta).toBe(0);
    expect(usage.ledger[0]!.effect).toBe(-250);
    expect(usage.ledger[0]!.billingKind).toBe('debit');
  });

  it('maps a keyless call through the standard typed error funnel', async () => {
    const { fn } = fakeFetch(apiError(401, 'UNAUTHORIZED', 'missing api key'));

    await expect(client(fn).fetchUsage()).rejects.toBeInstanceOf(PredictefyError);
  });
});

it('preserves empty deductions in sanitized hidden qualification fixtures', async () => {
  const data = {
    checks: {
      resolutionEquivalence: {
        pass: false,
        matchBand: 'hidden',
        matchScore: 0,
        matchDeductions: [],
        differences: ['These markets have different closing dates.'],
      },
    },
  };
  const { fn } = fakeFetch(ok(data));
  expect(await client(fn).qualifyDiscrepancy({ clusterId: 'customer', size: 100 })).toEqual(data);
});
