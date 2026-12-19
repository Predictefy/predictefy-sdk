// Regression tests for two money-path rules: the Kalshi open-orders read must use a status the
// venue knows, and a failed order write must not invite a blind retry that could place it twice.
import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from '@jest/globals';
import { createVenueAccountsClient } from '../src/index.js';
import { fakeFetch, jsonResponse, parseUrl } from './helpers.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const dropped = (): Error => new Error('connection reset after write');
const unavailable = (): Response => jsonResponse({ message: 'bad gateway' }, { status: 502 });
const rateLimited = (): Response => jsonResponse({ message: 'slow down' }, { status: 429 });

function kalshi(...queue: Array<Response | Error>) {
  const { fn, calls } = fakeFetch(...queue);
  const accounts = createVenueAccountsClient({
    fetchImpl: fn,
    venueCredentials: { kalshi: { apiKeyId: 'kalshi-key-id', privateKeyPem } },
  });
  return { client: accounts.kalshi, calls };
}

const KALSHI_ORDER = {
  marketId: 'KXTEST',
  outcomeId: 'yes' as const,
  side: 'buy' as const,
  type: 'limit' as const,
  amount: 10,
  price: 0.56,
};

describe('Kalshi open orders', () => {
  // Kalshi matches `status` exactly against resting, canceled or executed; other values
  // return no orders, so a wrong default hides every open order.
  it('asks for resting orders by default', async () => {
    const { client, calls } = kalshi(jsonResponse({ orders: [] }));
    await client.fetchOpenOrders();
    expect(parseUrl(calls[0]!.url).params.get('status')).toBe('resting');
  });
});

describe('order writes with an unknown outcome', () => {
  it.each([
    ['a dropped connection', dropped],
    ['a 502', unavailable],
  ])('Kalshi does not invite a retry after %s without a caller id', async (_label, failure) => {
    const { client, calls } = kalshi(failure());
    const error = await client.createOrder(KALSHI_ORDER).catch((caught: unknown) => caught);
    const sent = JSON.parse(calls[0]!.body!) as { client_order_id: string };
    expect(error).toMatchObject({
      retryable: false,
      message: expect.stringContaining(sent.client_order_id),
    });
  });

  it('Kalshi keeps a retry with a caller id, which the venue deduplicates', async () => {
    const { client } = kalshi(dropped());
    await expect(
      client.createOrder({ ...KALSHI_ORDER, clientOrderId: 'mine' }),
    ).rejects.toMatchObject({ retryable: true });
  });

  it('Kalshi keeps a rate-limit refusal retryable', async () => {
    const { client } = kalshi(rateLimited());
    await expect(client.createOrder(KALSHI_ORDER)).rejects.toMatchObject({ retryable: true });
  });

  it('Kalshi batch names the generated ids and does not invite a retry', async () => {
    const { client, calls } = kalshi(dropped());
    const error = await client
      .batchCreateOrders([{ ...KALSHI_ORDER, clientOrderId: 'mine' }, KALSHI_ORDER])
      .catch((caught: unknown) => caught);
    const sent = JSON.parse(calls[0]!.body!) as { orders: Array<{ client_order_id: string }> };
    expect(error).toMatchObject({
      retryable: false,
      message: expect.stringContaining(sent.orders[1]!.client_order_id),
    });
  });

  const geminiOrder = {
    marketId: 'gemi-GEMI-TEST',
    outcomeId: 'GEMI:GEMI-TEST:yes',
    side: 'buy' as const,
    type: 'limit' as const,
    amount: 3,
    price: 0.42,
  };

  it.each<['createOrder' | 'batchCreateOrders', () => Error | Response]>([
    ['createOrder', dropped],
    ['createOrder', unavailable],
    ['batchCreateOrders', dropped],
  ])('Gemini %s does not invite a retry', async (verb, failure) => {
    const { fn } = fakeFetch(failure());
    const { gemini } = createVenueAccountsClient({
      fetchImpl: fn,
      venueCredentials: { gemini: { apiKey: 'key', apiSecret: 'secret' } },
    });
    const write =
      verb === 'createOrder'
        ? gemini.createOrder(geminiOrder)
        : gemini.batchCreateOrders([geminiOrder]);
    await expect(write).rejects.toMatchObject({ retryable: false });
  });

  it('Limitless createOrder does not invite a retry after the signed POST fails', async () => {
    const tokens = { yes: '1', no: '2' };
    const { fn } = fakeFetch(
      jsonResponse({
        tradeType: 'clob',
        marketType: 'single',
        status: 'FUNDED',
        venue: { exchange: '0x05c748E2f4DcDe0ec9Fa8DDc40DE6b867f923fa5', adapter: null },
        tokens,
      }),
      jsonResponse({ id: 4242 }),
      dropped(),
    );
    const { limitless } = createVenueAccountsClient({
      fetchImpl: fn,
      venueCredentials: {
        limitless: { privateKey: `0x${'11'.repeat(32)}`, apiKey: 'limitless-key' },
      },
    });
    await expect(
      limitless.createOrder({
        marketId: 'some-market',
        outcomeId: tokens.yes,
        side: 'buy',
        type: 'limit',
        amount: 1,
        price: 0.5,
      }),
    ).rejects.toMatchObject({ code: 'VENUE_NETWORK_ERROR', retryable: false });
  });
});

// A 2xx whose body is not a usable receipt: the order may be live, so it is never a success.
const unreadable = (): Response => new Response('<html>', { status: 200 });

describe('Kalshi 2xx replies without a usable receipt', () => {
  const replies: Array<[string, () => Response]> = [
    ['an unreadable body', unreadable],
    ['an empty body', () => new Response('', { status: 200 })],
    ['null', () => jsonResponse(null)],
    ['a list', () => jsonResponse([])],
    ['an object without an order id', () => jsonResponse({ ts_ms: 1 })],
    ['a blank order id', () => jsonResponse({ order_id: ' ', ts_ms: 1 })],
  ];

  it.each(replies)('keeps the generated client order id after %s', async (_label, reply) => {
    const { client, calls } = kalshi(reply());
    const error = await client.createOrder(KALSHI_ORDER).catch((caught: unknown) => caught);
    const sent = JSON.parse(calls[0]!.body!) as { client_order_id: string };
    expect(error).toMatchObject({
      code: 'DIRECT_EXECUTION_OUTCOME_UNKNOWN',
      retryable: false,
      clientOrderId: sent.client_order_id,
      message: expect.stringContaining(sent.client_order_id),
    });
  });

  it.each(replies)('reports an amend as unknown after %s', async (_label, reply) => {
    const { client } = kalshi(reply());
    await expect(
      client.amendOrder('order-1', {
        marketId: 'KXTEST',
        outcomeId: 'yes',
        side: 'buy',
        price: 0.56,
        count: 10,
        updatedClientOrderId: 'amended-id',
      }),
    ).rejects.toMatchObject({
      code: 'DIRECT_EXECUTION_OUTCOME_UNKNOWN',
      retryable: false,
      clientOrderId: 'amended-id',
      message: expect.stringContaining('order-1'),
    });
  });
});

describe('Gemini 2xx replies without a usable receipt', () => {
  const receipt = {
    orderId: 4242,
    status: 'open',
    symbol: 'GEMI-TEST',
    side: 'buy',
    outcome: 'yes',
    quantity: '3',
    filledQuantity: '0',
    price: '0.42',
    createdAt: '2026-07-10T00:00:00.000Z',
  };
  const order = {
    marketId: 'gemi-GEMI-TEST',
    outcomeId: 'GEMI:GEMI-TEST:yes',
    side: 'buy' as const,
    type: 'limit' as const,
    amount: 3,
    price: 0.42,
  };

  // Gemini documents stopPrice as nullable, so a null on a limit receipt is still a placed order.
  it('accepts a limit receipt whose stopPrice is null', async () => {
    const { fn } = fakeFetch(jsonResponse({ ...receipt, stopPrice: null }, { status: 201 }));
    const { gemini } = createVenueAccountsClient({
      fetchImpl: fn,
      venueCredentials: { gemini: { apiKey: 'key', apiSecret: 'secret' } },
    });
    const placed = await gemini.createOrder(order);
    expect(placed).toMatchObject({ id: '4242', status: 'open' });
    expect(placed).not.toHaveProperty('stopPrice');
  });

  it.each<[string, () => Response]>([
    ['an unreadable body', unreadable],
    ['only a status', () => jsonResponse({ status: 'open' })],
    ['no order id', () => jsonResponse({ ...receipt, orderId: undefined })],
    ['a blank order id', () => jsonResponse({ ...receipt, orderId: '' })],
    ['a zero order id', () => jsonResponse({ ...receipt, orderId: 0 })],
    ['a junk quantity', () => jsonResponse({ ...receipt, quantity: 'abc' })],
    ['a blank filled quantity', () => jsonResponse({ ...receipt, filledQuantity: '' })],
    ['an overflowing quantity', () => jsonResponse({ ...receipt, quantity: '9'.repeat(400) })],
    ['a junk timestamp', () => jsonResponse({ ...receipt, createdAt: 'later' })],
  ])('reports %s as an unknown outcome', async (_label, reply) => {
    const { fn } = fakeFetch(reply());
    const { gemini } = createVenueAccountsClient({
      fetchImpl: fn,
      venueCredentials: { gemini: { apiKey: 'key', apiSecret: 'secret' } },
    });
    await expect(gemini.createOrder(order)).rejects.toMatchObject({
      code: 'DIRECT_EXECUTION_OUTCOME_UNKNOWN',
      retryable: false,
    });
  });
});
