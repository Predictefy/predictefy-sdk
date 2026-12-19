// Smarkets owner reads reuse the volatile venue session and return raw API shapes.
import { describe, expect, it } from '@jest/globals';
import { ValidationError, createVenueAccountsClient } from '../src/index.js';
import { fakeFetch, jsonResponse, parseUrl } from './helpers.js';

const credentials = { email: 'owner@example.test', password: 'local-only-password' };

describe('Smarkets owner-account reads', () => {
  it('logs in once and calls the evidenced account, order, and activity paths', async () => {
    const account = {
      account: {
        account_id: '123',
        balance: '150.00',
        available_balance: '100.00',
        exposure: '-50.00',
        currency: 'GBP',
      },
    };
    const orders = { orders: [], pagination: { next_page: null } };
    const activity = { account_activity: [], pagination: { next_page: null } };
    const { fn, calls } = fakeFetch(
      jsonResponse({ factor: 'complete', token: 'session-token', stop: null }, { status: 201 }),
      jsonResponse(account),
      jsonResponse(orders),
      jsonResponse(activity),
    );
    const client = createVenueAccountsClient({
      fetchImpl: fn,
      venueCredentials: { smarkets: credentials },
    }).smarkets;

    await expect(client.fetchBalance()).resolves.toEqual(account);
    await expect(client.fetchOpenOrders({ limit: 10 })).resolves.toEqual(orders);
    await expect(client.fetchMyTrades({ limit: 20 })).resolves.toEqual(activity);

    expect(calls.map((call) => parseUrl(call.url).path)).toEqual([
      '/v3/sessions/',
      '/v3/accounts/',
      '/v3/orders/',
      '/v3/accounts/activity/',
    ]);
    expect(JSON.parse(calls[0]!.body ?? '{}')).toEqual({
      username: credentials.email,
      password: credentials.password,
    });
    expect(
      calls.slice(1).every((call) => call.headers.Authorization === 'Session-Token session-token'),
    ).toBe(true);
    expect(Object.fromEntries(parseUrl(calls[2]!.url).params)).toEqual({
      state: 'partial',
      limit: '10',
    });
    expect(parseUrl(calls[2]!.url).params.getAll('state')).toEqual(['created', 'partial']);
    expect(Object.fromEntries(parseUrl(calls[3]!.url).params)).toEqual({
      source: 'order.execute.confirm',
      limit: '20',
    });
  });

  it('preserves open-order state filters on venue pagination cursors', async () => {
    const { fn, calls } = fakeFetch(
      jsonResponse({ factor: 'complete', token: 'session-token', stop: null }, { status: 201 }),
      jsonResponse({ orders: [], pagination: { next_page: null } }),
    );
    const client = createVenueAccountsClient({
      fetchImpl: fn,
      venueCredentials: { smarkets: credentials },
    }).smarkets;

    await client.fetchOpenOrders({ cursor: '?limit=10&pagination_last_id=810214202189041' });

    const params = parseUrl(calls[1]!.url).params;
    expect(params.get('pagination_last_id')).toBe('810214202189041');
    expect(params.get('limit')).toBe('10');
    expect(params.getAll('state')).toEqual(['created', 'partial']);
  });
});

describe('Smarkets venue-direct trading', () => {
  it.each<[side: 'buy' | 'sell', price: number, quantity: number]>([
    ['buy', 9_999, 50_005],
    ['sell', 1, 50_005],
  ])(
    'models a %s market order as an aggressive immediate-or-cancel limit',
    async (side, price, quantity) => {
      const requestedRisk = 5;
      const { fn, calls } = fakeFetch(
        jsonResponse({ factor: 'complete', token: 'session-token', stop: null }, { status: 201 }),
        jsonResponse({
          order_id: '1518455672861',
          market_id: '128939',
          contract_id: '123456',
          side,
          price,
          quantity,
        }),
      );
      const client = createVenueAccountsClient({
        fetchImpl: fn,
        venueCredentials: { smarkets: credentials },
      }).smarkets;

      const order = await client.createOrder({
        marketId: '128939',
        outcomeId: '123456',
        side,
        type: 'market',
        amount: requestedRisk,
      });

      const body = JSON.parse(calls[1]!.body ?? '{}') as {
        price: number;
        quantity: number;
      };
      expect(body).toEqual({
        market_id: '128939',
        contract_id: '123456',
        price,
        quantity,
        side,
        type: 'immediate_or_cancel',
      });
      const realizedRisk =
        (body.quantity * (side === 'buy' ? body.price : 10_000 - body.price)) / 100_000_000;
      expect(realizedRisk).toBeLessThanOrEqual(requestedRisk);
      expect(order.amount).toBe(realizedRisk);
    },
  );

  it.each([
    { sdkPrice: 0.5, venuePrice: 5_000, quantity: 100_000 },
    { sdkPrice: 0.25, venuePrice: 2_500, quantity: 200_000 },
  ] as const)(
    'converts a 5-unit back risk at venue price $venuePrice to quantity $quantity',
    async ({ sdkPrice, venuePrice, quantity }) => {
      const { fn, calls } = fakeFetch(
        jsonResponse({ factor: 'complete', token: 'session-token', stop: null }, { status: 201 }),
        jsonResponse({
          order_id: '1518455672861',
          market_id: '128939',
          contract_id: '123456',
          side: 'buy',
          price: venuePrice,
          quantity,
        }),
      );
      const client = createVenueAccountsClient({
        fetchImpl: fn,
        venueCredentials: { smarkets: credentials },
      }).smarkets;

      await client.createOrder({
        marketId: '128939',
        outcomeId: '123456',
        side: 'buy',
        type: 'limit',
        amount: 5,
        price: sdkPrice,
      });

      expect(JSON.parse(calls[1]!.body ?? '{}')).toEqual({
        market_id: '128939',
        contract_id: '123456',
        price: venuePrice,
        quantity,
        side: 'buy',
        type: 'good_til_halted',
      });
      expect((quantity * venuePrice) / 100_000_000).toBeLessThanOrEqual(5);
    },
  );

  it.each([
    { sdkPrice: 0.5, venuePrice: 5_000, quantity: 100_000 },
    { sdkPrice: 0.9, venuePrice: 9_000, quantity: 500_000 },
  ] as const)(
    'converts a 5-unit lay risk at venue price $venuePrice to quantity $quantity',
    async ({ sdkPrice, venuePrice, quantity }) => {
      const requestedLiability = 5;
      const { fn, calls } = fakeFetch(
        jsonResponse({ factor: 'complete', token: 'session-token', stop: null }, { status: 201 }),
        jsonResponse({
          order_id: '1518455672861',
          market_id: '128939',
          contract_id: '123456',
          side: 'sell',
          price: venuePrice,
          quantity,
        }),
      );
      const client = createVenueAccountsClient({
        fetchImpl: fn,
        venueCredentials: { smarkets: credentials },
      }).smarkets;

      const order = await client.createOrder({
        marketId: '128939',
        outcomeId: '123456',
        side: 'sell',
        type: 'limit',
        amount: requestedLiability,
        price: sdkPrice,
      });

      const body = JSON.parse(calls[1]!.body ?? '{}') as {
        price: number;
        quantity: number;
      };
      expect(body).toEqual({
        market_id: '128939',
        contract_id: '123456',
        price: venuePrice,
        quantity,
        side: 'sell',
        type: 'good_til_halted',
      });
      const realizedLiability = (body.quantity * (10_000 - body.price)) / 100_000_000;
      expect(realizedLiability).toBeLessThanOrEqual(requestedLiability);
      expect(order.amount).toBe(realizedLiability);
    },
  );

  it('rounds quantity down so an awkward price cannot overspend the requested stake', async () => {
    const requestedStake = 5;
    const venuePrice = 3_333;
    const { fn, calls } = fakeFetch(
      jsonResponse({ factor: 'complete', token: 'session-token', stop: null }, { status: 201 }),
      jsonResponse({
        order_id: '1518455672861',
        market_id: '128939',
        contract_id: '123456',
        side: 'buy',
        price: venuePrice,
        quantity: 150_015,
      }),
    );
    const client = createVenueAccountsClient({
      fetchImpl: fn,
      venueCredentials: { smarkets: credentials },
    }).smarkets;

    await client.createOrder({
      marketId: '128939',
      outcomeId: '123456',
      side: 'buy',
      type: 'limit',
      amount: requestedStake,
      price: 0.3333,
    });

    const body = JSON.parse(calls[1]!.body ?? '{}') as { price: number; quantity: number };
    expect(body.quantity).toBe(150_015);
    expect((body.quantity * body.price) / 100_000_000).toBeLessThanOrEqual(requestedStake);
  });

  it('never turns a 5-unit market-sell liability into roughly 50,000 units of exposure', async () => {
    const requestedLiability = 5;
    const { fn, calls } = fakeFetch(
      jsonResponse({ factor: 'complete', token: 'session-token', stop: null }, { status: 201 }),
      jsonResponse({
        order_id: '1518455672861',
        market_id: '128939',
        contract_id: '123456',
        side: 'sell',
        price: 1,
        quantity: 50_005,
      }),
    );
    const client = createVenueAccountsClient({
      fetchImpl: fn,
      venueCredentials: { smarkets: credentials },
    }).smarkets;

    await client.createOrder({
      marketId: '128939',
      outcomeId: '123456',
      side: 'sell',
      type: 'market',
      amount: requestedLiability,
    });

    const body = JSON.parse(calls[1]!.body ?? '{}') as { price: number; quantity: number };
    const formerQuantity = 500_000_000;
    const formerLiability = (formerQuantity * (10_000 - body.price)) / 100_000_000;
    const realizedLiability = (body.quantity * (10_000 - body.price)) / 100_000_000;
    expect(formerLiability).toBe(49_995);
    expect(body.quantity).not.toBe(formerQuantity);
    expect(realizedLiability).toBeLessThanOrEqual(requestedLiability);
    expect(realizedLiability).toBeCloseTo(4.99999995, 8);
  });

  it.each([{ side: 'BUY' }, { type: null }, { amount: Number.MAX_VALUE }, { price: [0.5] }])(
    'rejects ambiguous order input before logging in (%j)',
    async (override) => {
      const { fn, calls } = fakeFetch();
      const client = createVenueAccountsClient({
        fetchImpl: fn,
        venueCredentials: { smarkets: credentials },
      }).smarkets;
      await expect(
        client.createOrder({
          marketId: '128939',
          outcomeId: '123456',
          side: 'buy',
          type: 'limit',
          amount: 5,
          price: 0.5,
          ...override,
        } as Parameters<typeof client.createOrder>[0]),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(calls).toHaveLength(0);
    },
  );

  it.each(['buy', 'sell'] as const)(
    'rejects a below-minimum %s risk contribution before logging in',
    async (side) => {
      const { fn, calls } = fakeFetch();
      const client = createVenueAccountsClient({
        fetchImpl: fn,
        venueCredentials: { smarkets: credentials },
      }).smarkets;

      await expect(
        client.createOrder({
          marketId: '128939',
          outcomeId: '123456',
          side,
          type: 'limit',
          amount: 0.04,
          price: 0.5,
        }),
      ).rejects.toMatchObject({
        constructor: ValidationError,
        status: 400,
        code: 'VALIDATION_ERROR',
        retryable: false,
        exchange: 'smarkets',
        message: 'Smarkets order risk amount must be at least 0.05 currency units',
      });
      expect(calls).toHaveLength(0);
    },
  );

  it.each([
    { side: 'buy', price: 0 },
    { side: 'sell', price: 1 },
    { side: 'buy', price: 0.55559 },
    { side: 'sell', price: 0.55551 },
    { side: 'buy', price: Number.NaN },
  ] as const)('rejects an invalid $side limit price before logging in', async ({ side, price }) => {
    const { fn, calls } = fakeFetch();
    const client = createVenueAccountsClient({
      fetchImpl: fn,
      venueCredentials: { smarkets: credentials },
    }).smarkets;

    await expect(
      client.createOrder({
        marketId: '128939',
        outcomeId: '123456',
        side,
        type: 'limit',
        amount: 5,
        price,
      }),
    ).rejects.toMatchObject({
      constructor: ValidationError,
      status: 400,
      code: 'VALIDATION_ERROR',
      retryable: false,
      exchange: 'smarkets',
      message: 'Smarkets limit order price must be between 0.0001 and 0.9999',
    });
    expect(calls).toHaveLength(0);
  });
});
