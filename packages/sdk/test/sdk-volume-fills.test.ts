// sdk-volume-fills.test.ts: observed fills and order-state reporting (volume lifecycle lane 6).
//
// FIXTURE HONESTY: the venue payloads below are the documented response shapes the SDK
// clients already parse (Kalshi V2 portfolio fills, cancel and amend; Polymarket CLOB
// order status and cancel). No credentialed call was made to build them.
import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from '@jest/globals';
import { createVenueAccountsClient } from '../src/index.js';
import {
  reportObservedFills,
  reportOrderState,
  sdkVolumeAmount,
  type SdkVolumeObservation,
  type SdkVolumeObservedFill,
} from '../src/volume-observations.js';
import { SDK_VERSION } from '../src/version.js';
import type { SdkVolumeReporter } from '../src/volume-reporter.js';
import { fakeFetch, jsonResponse } from './helpers.js';

const ALIAS = 'acct_' + 'd'.repeat(32);
const CLOCK = () => 1_700_000_000_000;

function recordingReporter() {
  const reports: SdkVolumeObservation[] = [];
  return {
    reports,
    reporter: {
      report: (observation: SdkVolumeObservation) => {
        reports.push(observation);
      },
    } as unknown as SdkVolumeReporter,
  };
}

function throwingReporter(): SdkVolumeReporter {
  return {
    report: () => {
      throw new Error('reporting failed');
    },
  } as unknown as SdkVolumeReporter;
}

function observedFill(overrides: Partial<SdkVolumeObservedFill> = {}): SdkVolumeObservedFill {
  return {
    fillId: 'fill-1',
    orderId: 'order-1',
    instrumentId: 'KXTEST',
    outcomeId: 'yes',
    quantity: sdkVolumeAmount('10.00', 'contract'),
    price: sdkVolumeAmount('0.56', 'USD/contract', 'USD'),
    consideration: null,
    fees: [],
    metricFamily: 'cash',
    stake: null,
    liability: null,
    side: 'buy',
    role: 'unknown',
    filledAt: '2026-11-09T10:00:00.000Z',
    ...overrides,
  };
}

// 2026-11-09: one observed_fill per venue fill, deduplicated by the venue fill id.
describe('SDK observed-fill reporting helper', () => {
  it('reports one observed fill per venue fill with its executed amounts', () => {
    const { reports, reporter } = recordingReporter();
    reportObservedFills(reporter, {
      venueId: 'kalshi',
      accountAlias: ALIAS,
      fills: [
        observedFill({ fillId: 'unit-fill-1', orderId: 'unit-order-1' }),
        observedFill({
          fillId: 'unit-fill-2',
          orderId: 'unit-order-2',
          instrumentId: 'KXOTHER',
          outcomeId: null,
          quantity: sdkVolumeAmount('2.00', 'contract'),
          price: sdkVolumeAmount('0.44', 'USD/contract', 'USD'),
          side: 'sell',
        }),
      ],
    });

    expect(reports).toHaveLength(2);
    expect(reports[0]).toMatchObject({
      kind: 'sdk_observation',
      eventKind: 'observed_fill',
      orderState: 'filled',
      namespace: {
        venueId: 'kalshi',
        environment: 'production',
        productId: 'prediction',
        protocolVersion: 'v1',
        deploymentId: null,
      },
      accountAlias: ALIAS,
      accountStatus: 'self_reported',
      instrumentId: 'KXTEST',
      outcomeId: 'yes',
      references: { orderId: 'unit-order-1', fillId: 'unit-fill-1', transactionId: null },
      reportedAt: '2026-11-09T10:00:00.000Z',
      reportedAmounts: {
        quantity: { value: '10.00', unit: 'contract', asset: null, network: null, scale: null },
        price: {
          value: '0.56',
          unit: 'USD/contract',
          asset: 'USD',
          network: null,
          scale: null,
        },
        consideration: null,
        fees: [],
        metricFamily: 'cash',
        stake: null,
        liability: null,
        side: 'buy',
        role: 'unknown',
      },
    });
    expect(reports[0]).not.toHaveProperty('placedAmounts');
    expect(reports[1]).toMatchObject({
      instrumentId: 'KXOTHER',
      outcomeId: null,
      references: { orderId: 'unit-order-2', fillId: 'unit-fill-2' },
      reportedAmounts: {
        quantity: { value: '2.00', unit: 'contract' },
        price: { value: '0.44', unit: 'USD/contract', asset: 'USD' },
        side: 'sell',
      },
    });
  });

  it('emits a repeated venue fill id once', () => {
    const { reports, reporter } = recordingReporter();
    const report = {
      venueId: 'kalshi',
      accountAlias: ALIAS,
      fills: [observedFill({ fillId: 'dedupe-fill-1' })],
    };
    reportObservedFills(reporter, report);
    reportObservedFills(reporter, report);
    reportObservedFills(reporter, {
      ...report,
      fills: [observedFill({ fillId: 'dedupe-fill-1' }), observedFill({ fillId: 'dedupe-fill-2' })],
    });

    expect(reports).toHaveLength(2);
    expect(reports.map((item) => (item.references.fillId ?? '').slice(0, 14))).toEqual([
      'dedupe-fill-1',
      'dedupe-fill-2',
    ]);
  });

  it('keeps a missing fee unknown and passes a reported fee through unchanged', () => {
    const { reports, reporter } = recordingReporter();
    reportObservedFills(reporter, {
      venueId: 'kalshi',
      accountAlias: ALIAS,
      fills: [
        observedFill({ fillId: 'fee-fill-1' }),
        observedFill({
          fillId: 'fee-fill-2',
          fees: [
            {
              componentId: 'venue-fee',
              category: 'venue_fee',
              amount: sdkVolumeAmount('0.25', 'USD', 'USD')!,
              includedIn: null,
            },
          ],
        }),
      ],
    });

    expect(reports[0]).toMatchObject({ reportedAmounts: { fees: [] } });
    expect(reports[1]).toMatchObject({
      reportedAmounts: {
        fees: [
          {
            componentId: 'venue-fee',
            category: 'venue_fee',
            amount: { value: '0.25', unit: 'USD', asset: 'USD' },
            includedIn: null,
          },
        ],
      },
    });
  });

  it('reports unknown execution amounts as null, never a substituted limit price or zero', () => {
    const { reports, reporter } = recordingReporter();
    reportObservedFills(reporter, {
      venueId: 'kalshi',
      accountAlias: ALIAS,
      fills: [
        observedFill({
          fillId: 'unknown-amounts-fill-1',
          quantity: null,
          price: null,
          consideration: null,
        }),
      ],
    });

    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      reportedAmounts: { quantity: null, price: null, consideration: null },
    });
    expect(reports[0]).not.toHaveProperty('placedAmounts');
  });

  it('does nothing without a reporter, account alias, or venue id', () => {
    const { reports, reporter } = recordingReporter();
    reportObservedFills(undefined, {
      venueId: 'kalshi',
      accountAlias: ALIAS,
      fills: [observedFill({ fillId: 'noop-fill-1' })],
    });
    reportObservedFills(reporter, {
      venueId: 'kalshi',
      accountAlias: '',
      fills: [observedFill({ fillId: 'noop-fill-2' })],
    });
    reportObservedFills(reporter, {
      venueId: '',
      accountAlias: ALIAS,
      fills: [observedFill({ fillId: 'noop-fill-3' })],
    });
    expect(reports).toHaveLength(0);
  });

  it('skips one unusable fill without losing the others and never throws', () => {
    const { reports, reporter } = recordingReporter();
    expect(() =>
      reportObservedFills(reporter, {
        venueId: 'kalshi',
        accountAlias: ALIAS,
        fills: [observedFill({ fillId: 'bad fill id' }), observedFill({ fillId: 'good-fill-1' })],
      }),
    ).not.toThrow();

    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ references: { fillId: 'good-fill-1' } });
  });

  it('uses the venue fill time and falls back to the report time when it is unusable', () => {
    const { reports, reporter } = recordingReporter();
    reportObservedFills(reporter, {
      venueId: 'kalshi',
      accountAlias: ALIAS,
      reportedAt: '2026-11-09T09:00:00.000Z',
      fills: [
        observedFill({ fillId: 'time-fill-1', filledAt: '2026-11-09T08:30:00.000Z' }),
        observedFill({ fillId: 'time-fill-2', filledAt: 'not-a-timestamp' }),
        observedFill({ fillId: 'time-fill-3', filledAt: null }),
      ],
    });

    // 2026-11-09 (volume review finding 5): only a venue fill time keeps its fractional seconds.
    // The fallback report time is cut to whole seconds, so it can never act as a per-fill
    // discriminator on the server.
    expect(reports.map((item) => item.reportedAt)).toEqual([
      '2026-11-09T08:30:00.000Z',
      '2026-11-09T09:00:00Z',
      '2026-11-09T09:00:00Z',
    ]);
  });

  // 2026-11-09 (volume review finding 5): the SDK clock fallback carries no milliseconds.
  it('falls back to a whole-second clock time when neither the fill nor the report has one', () => {
    const { reports, reporter } = recordingReporter();
    reportObservedFills(reporter, {
      venueId: 'kalshi',
      accountAlias: ALIAS,
      fills: [observedFill({ fillId: 'clock-fill-1', filledAt: null })],
    });

    expect(reports).toHaveLength(1);
    expect(reports[0]!.reportedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  });

  // 2026-11-09 (volume review finding 5): every account read sends a new random event id, so a
  // fill the server cannot recognize again (no fill id, no transaction hash, no venue
  // millisecond time) would be counted once per read. It is not reported.
  it('does not report a fill that has no stable identity', () => {
    const { reports, reporter } = recordingReporter();
    reportObservedFills(reporter, {
      venueId: 'limitless',
      accountAlias: ALIAS,
      fills: [
        observedFill({ fillId: null, orderId: 'no-identity-1', filledAt: null }),
        observedFill({ fillId: null, orderId: 'no-identity-2', filledAt: '2026-11-09T10:00:00Z' }),
        observedFill({
          fillId: null,
          orderId: null,
          filledAt: null,
          transactionId: `0x${'cd'.repeat(32)}`,
        }),
      ],
    });

    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      references: { orderId: null, fillId: null, transactionId: `0x${'cd'.repeat(32)}` },
    });
  });

  it('reports a fill with no venue fill id and invents no identity', () => {
    const { reports, reporter } = recordingReporter();
    reportObservedFills(reporter, {
      venueId: 'gemini',
      accountAlias: ALIAS,
      fills: [
        observedFill({ fillId: null, orderId: null, instrumentId: 'gemi-market-1' }),
        // An empty venue id is no identity, so it is reported the same way.
        observedFill({ fillId: '', orderId: 'gemi-order-2', instrumentId: 'gemi-market-2' }),
      ],
    });

    expect(reports).toHaveLength(2);
    expect(reports[0]).toMatchObject({
      eventKind: 'observed_fill',
      references: { orderId: null, fillId: null, transactionId: null },
    });
    expect(reports[1]).toMatchObject({
      references: { orderId: 'gemi-order-2', fillId: null, transactionId: null },
    });
  });

  it('never throws when the reporter throws', () => {
    expect(() =>
      reportObservedFills(throwingReporter(), {
        venueId: 'kalshi',
        accountAlias: ALIAS,
        fills: [observedFill({ fillId: 'throw-fill-1' })],
      }),
    ).not.toThrow();
  });
});

// 2026-11-09: state-only order references after a cancel, refusal or amend.
describe('SDK order-state reporting helper', () => {
  it('reports the observed state without submitted amounts', () => {
    const { reports, reporter } = recordingReporter();
    reportOrderState(reporter, {
      venueId: 'kalshi',
      accountAlias: ALIAS,
      orderId: 'state-order-1',
      orderState: 'cancelled',
      instrumentId: 'KXTEST',
      outcomeId: 'yes',
      protocolVersion: 'v2',
      reportedAt: '2026-11-09T10:00:00.000Z',
    });

    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      kind: 'sdk_observation',
      eventKind: 'order_reference',
      orderState: 'cancelled',
      namespace: { venueId: 'kalshi', protocolVersion: 'v2' },
      accountAlias: ALIAS,
      accountStatus: 'self_reported',
      instrumentId: 'KXTEST',
      outcomeId: 'yes',
      references: { orderId: 'state-order-1', fillId: null, transactionId: null },
      reportedAt: '2026-11-09T10:00:00.000Z',
    });
    expect(reports[0]).not.toHaveProperty('placedAmounts');
    expect(reports[0]).not.toHaveProperty('reportedAmounts');
  });

  it.each(['open', 'partially_filled', 'filled', 'cancelled', 'rejected', 'unknown'] as const)(
    'reports the %s state unchanged',
    (orderState) => {
      const { reports, reporter } = recordingReporter();
      reportOrderState(reporter, {
        venueId: 'polymarket',
        accountAlias: ALIAS,
        orderId: `state-order-${orderState}`,
        orderState,
        instrumentId: null,
        outcomeId: null,
      });

      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({ orderState });
    },
  );

  it('allows a refused attempt with no venue order id', () => {
    const { reports, reporter } = recordingReporter();
    reportOrderState(reporter, {
      venueId: 'polymarket',
      accountAlias: ALIAS,
      orderId: null,
      orderState: 'rejected',
      instrumentId: 'token-1',
      outcomeId: 'yes',
    });

    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      orderState: 'rejected',
      references: { orderId: null, fillId: null, transactionId: null },
    });
  });

  it('does nothing without a reporter, account alias, or venue id', () => {
    const { reports, reporter } = recordingReporter();
    const state = {
      venueId: 'kalshi',
      accountAlias: ALIAS,
      orderId: 'state-noop-1',
      orderState: 'cancelled' as const,
      instrumentId: null,
      outcomeId: null,
    };
    reportOrderState(undefined, state);
    reportOrderState(reporter, { ...state, accountAlias: '' });
    reportOrderState(reporter, { ...state, venueId: '' });
    expect(reports).toHaveLength(0);
  });

  it('never throws when the reporter throws', () => {
    expect(() =>
      reportOrderState(throwingReporter(), {
        venueId: 'kalshi',
        accountAlias: ALIAS,
        orderId: 'state-throw-1',
        orderState: 'cancelled',
        instrumentId: null,
        outcomeId: null,
      }),
    ).not.toThrow();
  });
});

// Venue wiring. One RSA key is reused; the tests assert the calls the clients make, not
// signature internals, which the Kalshi client tests already cover.
const KALSHI_KEY = (() => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
})();
const KALSHI_KEY_ID = 'kalshi-key-id';
const POLYMARKET_ADDRESS = '0x' + '1'.repeat(40);

function kalshiLane(volumeReporter: SdkVolumeReporter | undefined, ...queue: Response[]) {
  const { fn, calls } = fakeFetch(...queue);
  const accounts = createVenueAccountsClient({
    fetchImpl: fn,
    clock: CLOCK,
    venueCredentials: { kalshi: { apiKeyId: KALSHI_KEY_ID, privateKeyPem: KALSHI_KEY } },
    volumeReporter,
    volumeAccountAlias: ALIAS,
  });
  return { accounts, calls };
}

function polymarketLane(volumeReporter: SdkVolumeReporter | undefined, ...queue: Response[]) {
  const { fn, calls } = fakeFetch(...queue);
  const accounts = createVenueAccountsClient({
    fetchImpl: fn,
    clock: CLOCK,
    venueCredentials: {
      polymarket: {
        address: POLYMARKET_ADDRESS,
        apiKey: 'poly-key',
        secret: 'poly-secret',
        passphrase: 'poly-passphrase',
      },
    },
    volumeReporter,
    volumeAccountAlias: ALIAS,
  });
  return { accounts, calls };
}

describe('Kalshi order-state and fill reporting', () => {
  it('reports a cancelled order reference after a successful cancel', async () => {
    const { reports, reporter } = recordingReporter();
    const { accounts } = kalshiLane(
      reporter,
      jsonResponse({
        order_id: 'kalshi-cancel-1',
        client_order_id: 'client-1',
        reduced_by: '10.00',
      }),
    );

    const result = await accounts.kalshi.cancelOrder('kalshi-cancel-1');

    expect(result).toEqual({
      orderId: 'kalshi-cancel-1',
      clientOrderId: 'client-1',
      reducedBy: 10,
    });
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      eventKind: 'order_reference',
      orderState: 'cancelled',
      namespace: { venueId: 'kalshi', protocolVersion: 'v2' },
      references: { orderId: 'kalshi-cancel-1', fillId: null, transactionId: null },
    });
    expect(reports[0]).not.toHaveProperty('placedAmounts');
  });

  it('reports nothing when the venue refuses the cancel', async () => {
    const { reports, reporter } = recordingReporter();
    const { accounts } = kalshiLane(
      reporter,
      jsonResponse(
        { error: { code: 'invalid_order', message: 'Kalshi rejected the cancel' } },
        { status: 400 },
      ),
    );

    await expect(accounts.kalshi.cancelOrder('kalshi-cancel-2')).rejects.toBeDefined();
    expect(reports).toHaveLength(0);
  });

  it.each([
    ['partially_filled', { fill_count: '2.00', remaining_count: '8.00' }],
    ['filled', { fill_count: '10.00', remaining_count: '0.00' }],
    ['open', { fill_count: '0.00', remaining_count: '10.00' }],
    ['unknown', {}],
  ])('reports the amended order state as %s', async (orderState, counts) => {
    const { reports, reporter } = recordingReporter();
    const { accounts } = kalshiLane(
      reporter,
      jsonResponse({ order_id: `kalshi-amend-${orderState}`, ts_ms: 1, ...counts }),
    );

    await accounts.kalshi.amendOrder(`kalshi-amend-${orderState}`, {
      marketId: 'KXTEST',
      outcomeId: 'yes',
      side: 'buy',
      price: 0.6,
      count: 10,
    });

    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      eventKind: 'order_reference',
      orderState,
      namespace: { venueId: 'kalshi', protocolVersion: 'v2' },
      references: { orderId: `kalshi-amend-${orderState}` },
    });
    expect(reports[0]).not.toHaveProperty('placedAmounts');
  });

  it('reports nothing when the venue refuses the amend', async () => {
    const { reports, reporter } = recordingReporter();
    const { accounts } = kalshiLane(
      reporter,
      jsonResponse(
        { error: { code: 'invalid_order', message: 'Kalshi rejected the amend' } },
        { status: 400 },
      ),
    );

    await expect(
      accounts.kalshi.amendOrder('kalshi-amend-refused', {
        marketId: 'KXTEST',
        outcomeId: 'yes',
        side: 'buy',
        price: 0.6,
        count: 10,
      }),
    ).rejects.toBeDefined();
    expect(reports).toHaveLength(0);
  });

  it('reports the user fills read from the portfolio endpoint', async () => {
    const { reports, reporter } = recordingReporter();
    const page = {
      fills: [
        {
          fill_id: 'kalshi-fill-1',
          order_id: 'kalshi-fill-order-1',
          market_ticker: 'KXTEST',
          side: 'yes',
          action: 'buy',
          yes_price: 56,
          count_fp: '10.00',
          fee_cost: '0.56',
          created_time: '2026-11-09T10:00:00.000Z',
        },
        {
          fill_id: 'kalshi-fill-2',
          order_id: 'kalshi-fill-order-2',
          ticker: 'KXOTHER',
          side: 'no',
          action: 'sell',
          no_price_dollars: '0.44',
          count_fp: '2.00',
          created_time: '2026-11-09T11:00:00.000Z',
        },
      ],
    };
    const { accounts } = kalshiLane(reporter, jsonResponse(page));

    const raw = await accounts.kalshi.fetchFills();

    expect(raw).toEqual(page);
    expect(reports).toHaveLength(2);
    expect(reports[0]).toMatchObject({
      eventKind: 'observed_fill',
      namespace: { venueId: 'kalshi', protocolVersion: 'v2' },
      instrumentId: 'KXTEST',
      outcomeId: 'yes',
      references: {
        orderId: 'kalshi-fill-order-1',
        fillId: 'kalshi-fill-1',
        transactionId: null,
      },
      reportedAt: '2026-11-09T10:00:00.000Z',
      reportedAmounts: {
        quantity: { value: '10.00', unit: 'contract' },
        price: { value: '0.56', unit: 'USD/contract', asset: 'USD' },
        fees: [],
        metricFamily: 'cash',
        side: 'buy',
        role: 'unknown',
      },
    });
    expect(reports[1]).toMatchObject({
      instrumentId: 'KXOTHER',
      outcomeId: 'no',
      references: { orderId: 'kalshi-fill-order-2', fillId: 'kalshi-fill-2' },
      reportedAmounts: { quantity: { value: '2.00' }, price: { value: '0.44' }, side: 'sell' },
    });
  });

  it('reports a repeated portfolio read of the same fill once', async () => {
    const { reports, reporter } = recordingReporter();
    const page = {
      fills: [
        {
          fill_id: 'kalshi-repeat-fill-1',
          order_id: 'kalshi-repeat-order-1',
          market_ticker: 'KXTEST',
          side: 'yes',
          action: 'buy',
          yes_price: 56,
          count_fp: '10.00',
          created_time: '2026-11-09T10:00:00.000Z',
        },
      ],
    };
    const { accounts } = kalshiLane(reporter, jsonResponse(page), jsonResponse(page));

    await accounts.kalshi.fetchFills();
    await accounts.kalshi.fetchFills();

    expect(reports).toHaveLength(1);
  });

  it('returns identical results when the reporter throws', async () => {
    const page = {
      fills: [
        {
          fill_id: 'kalshi-throw-fill-1',
          order_id: 'kalshi-throw-order-1',
          market_ticker: 'KXTEST',
          side: 'yes',
          action: 'buy',
          yes_price: 56,
          count_fp: '10.00',
          created_time: '2026-11-09T10:00:00.000Z',
        },
      ],
    };
    const cancel = { order_id: 'kalshi-throw-cancel-1', reduced_by: '1.00' };
    const withReporter = kalshiLane(throwingReporter(), jsonResponse(page), jsonResponse(cancel));
    const withoutReporter = kalshiLane(undefined, jsonResponse(page), jsonResponse(cancel));

    await expect(withReporter.accounts.kalshi.fetchFills()).resolves.toEqual(page);
    await expect(withoutReporter.accounts.kalshi.fetchFills()).resolves.toEqual(page);
    await expect(
      withReporter.accounts.kalshi.cancelOrder('kalshi-throw-cancel-1'),
    ).resolves.toEqual({ orderId: 'kalshi-throw-cancel-1', reducedBy: 1 });
    await expect(
      withoutReporter.accounts.kalshi.cancelOrder('kalshi-throw-cancel-1'),
    ).resolves.toEqual({ orderId: 'kalshi-throw-cancel-1', reducedBy: 1 });
  });
});

describe('Polymarket order-state reporting', () => {
  it.each([
    ['partially_filled', { status: 'LIVE', original_size: '10', size_matched: '2.5' }],
    ['open', { status: 'LIVE', original_size: '10', size_matched: '0' }],
    ['filled', { status: 'MATCHED', original_size: '10', size_matched: '10' }],
    ['cancelled', { status: 'CANCELED', original_size: '10', size_matched: '0' }],
    ['unknown', { status: 'SOMETHING_NEW', original_size: '10', size_matched: '0' }],
  ])('reports the %s state read from the venue', async (orderState, body) => {
    const { reports, reporter } = recordingReporter();
    const orderId = `0xpoly-status-${orderState}`;
    const { accounts } = polymarketLane(reporter, jsonResponse({ id: orderId, ...body }));

    const status = await accounts.polymarket.fetchOrder(orderId, {
      address: POLYMARKET_ADDRESS,
    });

    expect(status.orderId).toBe(orderId);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      eventKind: 'order_reference',
      orderState,
      namespace: { venueId: 'polymarket', environment: 'production' },
      references: { orderId, fillId: null, transactionId: null },
    });
    expect(reports[0]).not.toHaveProperty('placedAmounts');
  });

  // 2026-11-09 (volume review finding 10): a bot that polls one order sends one state per change.
  it('reports an order state only when it changes for that order', async () => {
    const { reports, reporter } = recordingReporter();
    const orderId = '0xpoly-poll-1';
    const live = { id: orderId, status: 'LIVE', original_size: '10', size_matched: '0' };
    const partial = { ...live, size_matched: '2.5' };
    const { accounts } = polymarketLane(
      reporter,
      jsonResponse(live),
      jsonResponse(live),
      jsonResponse(partial),
      jsonResponse(partial),
    );

    for (let poll = 0; poll < 4; poll += 1) {
      await accounts.polymarket.fetchOrder(orderId, { address: POLYMARKET_ADDRESS });
    }

    expect(reports.map((report) => report.orderState)).toEqual(['open', 'partially_filled']);
  });

  it('reports a cancelled order reference after a successful cancel', async () => {
    const { reports, reporter } = recordingReporter();
    const { accounts } = polymarketLane(
      reporter,
      jsonResponse({ canceled: ['0xpoly-cancel-1'], not_canceled: {} }),
    );

    const result = await accounts.polymarket.cancelOrder('0xpoly-cancel-1', {
      address: POLYMARKET_ADDRESS,
    });

    expect(result).toMatchObject({ orderId: '0xpoly-cancel-1', canceled: true, reason: null });
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      eventKind: 'order_reference',
      orderState: 'cancelled',
      references: { orderId: '0xpoly-cancel-1' },
    });
  });

  it('reports nothing when the venue refuses the cancel', async () => {
    const { reports, reporter } = recordingReporter();
    const { accounts } = polymarketLane(
      reporter,
      jsonResponse({
        canceled: [],
        not_canceled: { '0xpoly-cancel-2': 'order is not cancelable' },
      }),
    );

    const result = await accounts.polymarket.cancelOrder('0xpoly-cancel-2', {
      address: POLYMARKET_ADDRESS,
    });

    expect(result).toMatchObject({ canceled: false, reason: 'order is not cancelable' });
    expect(reports).toHaveLength(0);
  });

  it('reports nothing when the venue does not confirm the cancellation', async () => {
    const { reports, reporter } = recordingReporter();
    const { accounts } = polymarketLane(reporter, jsonResponse({ canceled: [], not_canceled: {} }));

    await expect(
      accounts.polymarket.cancelOrder('0xpoly-cancel-3', { address: POLYMARKET_ADDRESS }),
    ).rejects.toBeDefined();
    expect(reports).toHaveLength(0);
  });

  it('returns identical results when the reporter throws', async () => {
    const status = {
      id: '0xpoly-throw-status',
      status: 'LIVE',
      original_size: '10',
      size_matched: '2.5',
    };
    const cancel = { canceled: ['0xpoly-throw-cancel'], not_canceled: {} };
    const withReporter = polymarketLane(
      throwingReporter(),
      jsonResponse(status),
      jsonResponse(cancel),
    );
    const withoutReporter = polymarketLane(undefined, jsonResponse(status), jsonResponse(cancel));

    const reportedStatus = await withReporter.accounts.polymarket.fetchOrder(
      '0xpoly-throw-status',
      { address: POLYMARKET_ADDRESS },
    );
    const plainStatus = await withoutReporter.accounts.polymarket.fetchOrder(
      '0xpoly-throw-status',
      {
        address: POLYMARKET_ADDRESS,
      },
    );
    expect(reportedStatus).toEqual(plainStatus);

    await expect(
      withReporter.accounts.polymarket.cancelOrder('0xpoly-throw-cancel', {
        address: POLYMARKET_ADDRESS,
      }),
    ).resolves.toEqual(
      await withoutReporter.accounts.polymarket.cancelOrder('0xpoly-throw-cancel', {
        address: POLYMARKET_ADDRESS,
      }),
    );
  });
});

// 2026-12-06: the fill and order-state helpers stamp the reporter client name, and minimal
// reporter doubles without sdkName keep the default predictefy-sdk name.
describe('SDK volume helper client name', () => {
  function namedReporter(sdkName?: string) {
    const recorded = recordingReporter();
    return {
      reports: recorded.reports,
      reporter: Object.assign(recorded.reporter, sdkName === undefined ? {} : { sdkName }),
    };
  }

  it.each([
    ['predictefy-mcp', 'predictefy-mcp'],
    [undefined, 'predictefy-sdk'],
  ])('stamps reporter name %p as %p on fills and order states', (sdkName, expected) => {
    const { reports, reporter } = namedReporter(sdkName);
    reportObservedFills(reporter, {
      venueId: 'kalshi',
      accountAlias: ALIAS,
      fills: [observedFill({ fillId: `name-fill-${expected}` })],
    });
    reportOrderState(reporter, {
      venueId: 'kalshi',
      accountAlias: ALIAS,
      orderId: `name-state-${expected}`,
      orderState: 'cancelled',
      instrumentId: 'KXTEST',
      outcomeId: 'yes',
    });
    expect(reports).toHaveLength(2);
    for (const report of reports)
      expect(report.sdk).toEqual({ name: expected, language: 'typescript', version: SDK_VERSION });
  });
});
