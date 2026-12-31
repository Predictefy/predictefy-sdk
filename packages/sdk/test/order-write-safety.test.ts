// Regression tests for two money-path rules: the Kalshi open-orders read must use a status the
// venue knows, and a failed order write must not invite a blind retry that could place it twice.
import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, jest } from '@jest/globals';
import { id, keccak256 } from 'ethers';
import { createVenueAccountsClient } from '../src/index.js';
import { SxbetAccountClient } from '../src/venue-accounts/sxbet.js';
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
        metadata: { fee: false },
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

// These venues sign a new order on every call, so a retry after a lost response is a second order.
describe('order writes that sign a new order on every call', () => {
  const EVM_KEY = `0x${'11'.repeat(32)}`;
  const TOKEN = '0x8d0D000Ee44948FC98c9B98A4FA4921476f08B0d';
  const HASH = `0x${'0e'.repeat(32)}`;
  const word = (value: bigint | string): string =>
    `0x${BigInt(value).toString(16).padStart(64, '0')}`;
  type Reply = Response | Error;
  type Route = (url: string, body: string) => Reply | undefined;

  /** Answer the reads a venue needs, and end the order write with `lost`. */
  function routed(
    route: Route,
    isWrite: (url: string, body: string) => boolean,
    lost: () => Reply,
  ) {
    const writes: string[] = [];
    const fn: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = typeof init?.body === 'string' ? init.body : '';
      const write = isWrite(url, body);
      if (write) writes.push(body);
      const reply = write ? lost() : route(url, body);
      if (!reply) throw new Error(`unexpected request: ${url} ${body}`);
      if (reply instanceof Error) throw reply;
      return reply;
    };
    return { fn, writes };
  }

  const smarkets = (lost: () => Reply) => {
    const { fn, writes } = routed(
      () => jsonResponse({ factor: 'complete', token: 'session', stop: null }),
      (url) => url.endsWith('/v3/orders/'),
      lost,
    );
    const client = createVenueAccountsClient({
      fetchImpl: fn,
      venueCredentials: { smarkets: { email: 'owner@example.test', password: 'pw' } },
    }).smarkets;
    const place = (bad: object = {}) =>
      client.createOrder({
        marketId: '1',
        outcomeId: '2',
        side: 'buy',
        type: 'limit',
        amount: 5,
        price: 0.5,
        ...bad,
      });
    return { place, writes };
  };

  const polymarketUs = (lost: () => Reply) => {
    const { fn, writes } = routed(
      () => undefined,
      (url) => url.endsWith('/v1/orders'),
      lost,
    );
    const client = createVenueAccountsClient({
      fetchImpl: fn,
      venueCredentials: {
        polymarketUs: { keyId: 'key', secretKey: 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=' },
      },
    }).polymarketUs;
    const place = (bad: object = {}) =>
      client.createOrder({
        marketId: 'some-market',
        outcomeId: 'some-market:long',
        side: 'buy',
        type: 'limit',
        amount: 5,
        price: 0.5,
        ...bad,
      });
    return { place, writes };
  };

  const myriad = (lost: () => Reply) => {
    const { fn, writes } = routed(
      (url, body) => {
        if (url.includes('/markets/')) return jsonResponse({ id: 42, tradingModel: 'ob' });
        if (body.includes('eth_chainId')) return jsonResponse({ result: '0x38' });
        // getMarketCollateral(42) carries an argument; decimals() does not.
        const isDecimals = body.includes('"0x313ce567"');
        return jsonResponse({ result: isDecimals ? word(18n) : word(TOKEN) });
      },
      (url) => url.endsWith('/orders'),
      lost,
    );
    const client = createVenueAccountsClient({
      fetchImpl: fn,
      venueCredentials: { myriad: { privateKey: EVM_KEY, apiKey: 'key', apiSecret: 'secret' } },
    }).myriad;
    const place = (bad: object = {}) =>
      client.createOrder({
        marketId: '56:42',
        outcomeId: '56:42:0',
        side: 'buy',
        type: 'limit',
        amount: 5,
        price: 0.5,
        ...bad,
      });
    return { place, writes };
  };

  const sxbetV3 = (lost: () => Reply) => {
    const domain = {
      name: 'OBv3 Escrow',
      version: '1',
      chainId: 79479957,
      verifyingContract: '0x007D30a86366EdA2a410a176329f991565d8CfA4',
    };
    const metadata = {
      chainId: domain.chainId,
      domain,
      activeAsset: {
        symbol: 'USDC',
        baseToken: '0x1BC6326EA6aF2aB8E4b6Bc83418044B1923b2956',
        escrowAddress: domain.verifyingContract,
        decimals: 6,
      },
      oddsLadderStepSize: 125,
      limits: {
        orderSizeMinimum: '1',
        orderSizeMinimumBaseUnits: '1000000',
        minRestingOrderSize: '0.1',
        minRestingOrderSizeBaseUnits: '100000',
        maxCreateOrders: 10,
        maxCancelOrders: 100,
      },
    };
    const { fn, writes } = routed(
      () => jsonResponse({ status: 'success', data: metadata }),
      (url) => url.endsWith('/orders-v3'),
      lost,
    );
    const client = new SxbetAccountClient({
      credentials: { privateKey: EVM_KEY, apiKey: 'sx-key' },
      fetchImpl: fn,
      baseUrl: 'https://api.toronto.sx.bet',
      apiVersion: 'v3',
    });
    const place = (bad: object = {}) =>
      client.createOrder({
        marketId: `sxbet:${HASH}`,
        outcomeId: `${HASH}#0`,
        side: 'buy',
        type: 'limit',
        amount: 10,
        price: 0.525,
        ...bad,
      });
    return { place, writes };
  };

  /** Rain broadcasts a transaction, then polls for its receipt: either step can lose the answer. */
  const rain = (lostMethod: string) => (lost: () => Reply) => {
    const pool = `0x${'22'.repeat(20)}`;
    const results: Record<string, string> = {
      eth_chainId: '0xa4b1',
      eth_getTransactionCount: '0x7',
      eth_gasPrice: '0x1',
      eth_estimateGas: '0x5208',
    };
    const { fn, writes } = routed(
      (url, body) => {
        if (url.includes('/pools/pool/')) return jsonResponse({ data: { contractAddress: pool } });
        const { method, params } = JSON.parse(body) as { method: string; params: unknown[] };
        if (method === 'eth_sendRawTransaction') {
          return jsonResponse({ result: keccak256(params[0] as string) });
        }
        if (method !== 'eth_call') return jsonResponse({ result: results[method] });
        const { data } = params[0] as { data: string };
        if (data === id('baseToken()').slice(0, 10)) {
          return jsonResponse({ result: word('0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9') });
        }
        if (data === id('baseTokenDecimals()').slice(0, 10))
          return jsonResponse({ result: word(6n) });
        return jsonResponse({ result: word(10n ** 30n) }); // allowance
      },
      (_url, body) => body.includes(lostMethod),
      lost,
    );
    const client = createVenueAccountsClient({
      fetchImpl: fn,
      rainApiUrl: 'https://rain.example.test',
      venueCredentials: { rain: { privateKey: EVM_KEY, rpcUrl: 'https://rpc.example.test' } },
    }).rain;
    const place = (bad: object = {}) =>
      client.createOrder({
        marketId: 'rain:v2:m1',
        outcomeId: 'rain:v2:m1:1',
        side: 'buy',
        type: 'limit',
        amount: 5,
        price: 0.5,
        optionSide: 1,
        ...bad,
      });
    return { place, writes };
  };

  type Venue = (lost: () => Reply) => {
    place: (bad?: object) => Promise<unknown>;
    writes: string[];
  };
  const venues: Array<[string, Venue]> = [
    ['Smarkets', smarkets],
    ['Polymarket US', polymarketUs],
    ['Myriad', myriad],
    ['SX Bet', sxbetV3],
    ['Rain broadcast', rain('eth_sendRawTransaction')],
    ['Rain receipt', rain('eth_getTransactionReceipt')],
  ];

  it.each(venues)('%s does not invite a retry after a dropped connection', async (_name, venue) => {
    const { place, writes } = venue(dropped);
    await expect(place()).rejects.toMatchObject({
      retryable: false,
      message: expect.stringContaining('may have reached the venue'),
    });
    expect(writes).toHaveLength(1);
  });

  it.each(venues)('%s does not invite a retry after a 502', async (_name, venue) => {
    const { place, writes } = venue(unavailable);
    await expect(place()).rejects.toMatchObject({ status: 502, retryable: false });
    expect(writes).toHaveLength(1);
  });

  it.each(venues.slice(0, 5))('%s keeps a rate-limit refusal retryable', async (_name, venue) => {
    await expect(venue(rateLimited).place()).rejects.toMatchObject({
      status: 429,
      retryable: true,
    });
  });

  // A marketable order can fill at once, so an empty open orders list does not prove it was lost.
  it('Polymarket US says to check fills and order history, not only open orders', async () => {
    await expect(polymarketUs(dropped).place()).rejects.toMatchObject({
      message: expect.stringMatching(/open orders, fills and order history .*some-market/),
    });
  });

  /** The hash of the order transaction, from the broadcast or the receipt request that was lost. */
  const orderHash = (write: string): string => {
    const { method, params } = JSON.parse(write) as { method: string; params: [string] };
    return method === 'eth_sendRawTransaction' ? keccak256(params[0]) : params[0];
  };
  const stalled = (): Response =>
    new Response(
      new ReadableStream<Uint8Array>({
        start: (controller) => controller.enqueue(new TextEncoder().encode('{"result":')),
      }),
    );

  it.each(venues.slice(4))(
    '%s names the transaction after a stalled body',
    async (_name, venue) => {
      const realTimeout = AbortSignal.timeout.bind(AbortSignal);
      const deadline = jest
        .spyOn(AbortSignal, 'timeout')
        .mockImplementation(() => realTimeout(100));
      try {
        const { place, writes } = venue(stalled);
        const error = await place().catch((caught: unknown) => caught);
        expect(writes).toHaveLength(1);
        expect(error).toMatchObject({ name: 'NetworkError', status: 0, retryable: false });
        const { message } = error as Error;
        expect(message).toContain('timeout');
        expect(message).toContain(`check transaction ${orderHash(writes[0]!)} on Arbitrum`);
      } finally {
        deadline.mockRestore();
      }
    },
  );

  // The order is already broadcast here, so even a refused receipt read must not invite a retry.
  it.each<[string, () => Response]>([
    ['a 429', rateLimited],
    ['a 403', () => jsonResponse({ message: 'forbidden' }, { status: 403 })],
    ['an RPC error in a 200', () => jsonResponse({ error: { message: 'header not found' } })],
    ['an empty 200', () => new Response('', { status: 200 })],
    ['a 200 that is not JSON', () => new Response('<html>', { status: 200 })],
  ])('Rain receipt names the transaction after %s', async (_label, reply) => {
    const { place, writes } = rain('eth_getTransactionReceipt')(reply);
    const error = await place().catch((caught: unknown) => caught);
    expect(writes).toHaveLength(1);
    expect(error).toMatchObject({
      retryable: false,
      message: expect.stringContaining(`check transaction ${orderHash(writes[0]!)} on Arbitrum`),
    });
  });

  it('Rain reports a reverted order as final', async () => {
    const reverted = (): Response => jsonResponse({ result: { status: '0x0', logs: [] } });
    const error = await rain('eth_getTransactionReceipt')(reverted)
      .place()
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'VENUE_TRANSACTION_REVERTED', retryable: false });
    expect((error as Error).message).not.toContain('may have reached the venue');
  });

  const badNumbers = [NaN, Infinity, -Infinity, -1, 0, 1e-30, 1e300, null, '0.5', [0.5], {}];
  it.each(venues.slice(0, 5))('%s never sends a bad price or amount', async (_name, venue) => {
    const { place, writes } = venue(dropped);
    for (const bad of badNumbers) {
      await expect(place({ price: bad })).rejects.toMatchObject({ name: 'ValidationError' });
      // These two are positive amounts, so the venue's own size limits decide.
      if (bad !== 1e300 && bad !== 1e-30) {
        await expect(place({ amount: bad })).rejects.toMatchObject({ name: 'ValidationError' });
      }
    }
    expect(writes).toEqual([]);
  });

  // An accepted order whose receipt is lost must surface as an SDK error, never a raw TypeError.
  it.each(venues.slice(0, 4))('%s reports a 2xx with no receipt', async (_name, venue) => {
    const { place } = venue(() => new Response('', { status: 200 }));
    await expect(place()).rejects.toMatchObject({ name: 'NetworkError', retryable: false });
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
