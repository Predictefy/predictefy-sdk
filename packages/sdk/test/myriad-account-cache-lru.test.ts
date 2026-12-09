// myriad-account-cache-lru.test.ts: bounded order and decimals caches in MyriadAccountClient.
import { describe, expect, it, jest } from '@jest/globals';
import { AbiCoder } from 'ethers';
import { signMyriadOrder } from '../src/index.js';
import { MyriadAccountClient } from '../src/venue-accounts/myriad.js';

const PRIVATE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const API = 'https://myriad.example.test';
const RPC = 'https://bsc-rpc.example.test';
const COLLATERAL = '0x8d0D000Ee44948FC98c9B98A4FA4921476f08B0d';
const coder = AbiCoder.defaultAbiCoder();

interface CacheView {
  orders: { size: number; has(key: string): boolean; keys(): IterableIterator<string> };
  decimalsByMarket: { size: number; keys(): IterableIterator<number> };
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Fake Myriad API plus BNB RPC that echoes locally signed order hashes. */
function harness(options: { maxCachedOrders?: number; maxMarketDecimals?: number } = {}) {
  const stored = new Map<string, unknown>();
  const stats = {
    collateralCalls: 0,
    orderGets: 0,
    cancelStatus: 'cancelled',
    omitCancelHash: false,
  };
  const fetchImpl = jest.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? init.body : undefined;
    if (
      /^https:\/\/myriad\.example\.test\/markets\/\d+\?trading_model=ob&network_id=56$/.test(url)
    ) {
      return json({ tradingModel: 'ob' });
    }
    if (url === RPC) {
      const request = JSON.parse(body ?? '{}') as { id: number; method: string; params: unknown[] };
      if (request.method === 'eth_chainId') return json({ id: request.id, result: '0x38' });
      const call = request.params[0] as { to: string };
      if (call.to === COLLATERAL) {
        return json({ id: request.id, result: coder.encode(['uint8'], [18]) });
      }
      stats.collateralCalls += 1;
      return json({ id: request.id, result: coder.encode(['address'], [COLLATERAL]) });
    }
    if (url === `${API}/orders` && method === 'POST') {
      const placed = JSON.parse(body ?? '{}') as { order: Parameters<typeof signMyriadOrder>[1] };
      const { orderHash } = await signMyriadOrder(PRIVATE_KEY, placed.order);
      stored.set(orderHash, placed.order);
      return json({ orderHash, status: 'open' });
    }
    const byId = /^https:\/\/myriad\.example\.test\/orders\/(0x[0-9a-fA-F]{64})$/.exec(url);
    if (byId && method === 'GET') {
      stats.orderGets += 1;
      return json({ orderHash: byId[1], status: 'open', order: stored.get(byId[1]!) });
    }
    if (byId && method === 'DELETE') {
      const orderHash = stats.omitCancelHash ? undefined : byId[1];
      return json({ orderHash, status: stats.cancelStatus });
    }
    throw new Error(`unexpected request: ${method} ${url}`);
  });
  const client = new MyriadAccountClient({
    fetchImpl,
    baseUrl: API,
    clock: () => 1_700_000_000_000,
    credentials: { privateKey: PRIVATE_KEY, apiKey: 'k', apiSecret: 's', rpcUrl: RPC },
    ...options,
  });
  const caches = client as unknown as CacheView;
  const place = (nonce: string, market = 42) =>
    client.createOrder({
      marketId: `56:${market}`,
      outcomeId: `56:${market}:1`,
      side: 'sell',
      type: 'limit',
      amount: 1,
      price: 0.5,
      nonce,
    });
  return { client, caches, place, stats, fetchImpl, stored };
}

describe('MyriadAccountClient order cache', () => {
  it('deletes an order from the cache once the cancel is confirmed', async () => {
    const { client, caches, place, stats } = harness();
    const placed = await place('1');
    expect(caches.orders.has(placed.id)).toBe(true);

    await expect(client.cancelOrder(placed.id)).resolves.toMatchObject({ status: 'canceled' });

    expect(caches.orders.has(placed.id)).toBe(false);
    expect(caches.orders.size).toBe(0);
    // A second cancel must refetch the stored order instead of reusing a stale cache entry.
    expect(stats.orderGets).toBe(0);
    await client.cancelOrder(placed.id);
    expect(stats.orderGets).toBe(1);
  });

  it('keeps the order cached when Myriad does not confirm the cancel', async () => {
    const { client, caches, place, stats } = harness();
    const placed = await place('1');
    stats.cancelStatus = 'open';

    await expect(client.cancelOrder(placed.id)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });

    expect(caches.orders.has(placed.id)).toBe(true);
  });

  it('evicts the least recently used order, keeps the accessed one, and never exceeds the cap', async () => {
    const { client, caches, place, stats } = harness({ maxCachedOrders: 2 });
    const a = await place('1');
    const b = await place('2');
    expect([...caches.orders.keys()]).toEqual([a.id, b.id]);

    // A failed cancel still reads (and so promotes) A, leaving B as least recently used.
    stats.cancelStatus = 'open';
    await expect(client.cancelOrder(a.id)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    const c = await place('3');

    expect([...caches.orders.keys()]).toEqual([a.id, c.id]);
    expect(caches.orders.size).toBe(2);

    // The evicted order still cancels by falling back to GET /orders/:id.
    stats.cancelStatus = 'cancelled';
    expect(stats.orderGets).toBe(0);
    await expect(client.cancelOrder(b.id)).resolves.toMatchObject({ id: b.id, status: 'canceled' });
    expect(stats.orderGets).toBe(1);
    expect(caches.orders.size).toBeLessThanOrEqual(2);
  });

  it('returns identical marketId and outcomeId for cached and evicted cancels', async () => {
    const { client, place } = harness({ maxCachedOrders: 1 });
    const a = await place('1');
    const b = await place('2');

    // Cap 1: B is cached, A was evicted and reloads through GET /orders/:id.
    const cached = await client.cancelOrder(b.id);
    const evicted = await client.cancelOrder(a.id);

    expect(cached.marketId).toBe('myriad:ob:56:42');
    expect(cached.outcomeId).toBe('myriad:ob:56:42:1');
    expect(evicted.marketId).toBe(cached.marketId);
    expect(evicted.outcomeId).toBe(cached.outcomeId);
  });

  it('rejects an evicted order whose reloaded payload hashes to a different order, sending no DELETE', async () => {
    const { client, fetchImpl, stored, place } = harness({ maxCachedOrders: 1 });
    const a = await place('1');
    const b = await place('2');
    // Cap 1 evicted A. Myriad now answers A's lookup with B's order under A's hash.
    stored.set(a.id, stored.get(b.id));

    await expect(client.cancelOrder(a.id)).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    const deletes = fetchImpl.mock.calls.filter(([, init]) => init?.method === 'DELETE');
    expect(deletes).toHaveLength(0);
  });

  it('drops a lowercase cached order when canceled with uppercase hex and no echoed hash', async () => {
    const { client, caches, place, stats } = harness();
    const placed = await place('1');
    expect(placed.id).toBe(placed.id.toLowerCase());
    stats.omitCancelHash = true;
    const upper = `0x${placed.id.slice(2).toUpperCase()}`;

    await expect(client.cancelOrder(upper)).resolves.toMatchObject({ status: 'canceled' });

    expect(caches.orders.size).toBe(0);
    // The cached payload was used, so no reload was needed.
    expect(stats.orderGets).toBe(0);
  });

  it('keeps exactly the newest entries in order after heavy churn at a small cap', async () => {
    const { caches, place } = harness({ maxCachedOrders: 3 });
    const ids: string[] = [];
    for (let i = 1; i <= 40; i += 1) ids.push((await place(String(i))).id);

    expect(caches.orders.size).toBe(3);
    expect([...caches.orders.keys()]).toEqual(ids.slice(-3));
  });

  it('promotes an order that is placed again instead of duplicating it', async () => {
    const { caches, place } = harness({ maxCachedOrders: 2 });
    const a = await place('1');
    const b = await place('2');
    await place('1');
    const c = await place('3');

    expect([...caches.orders.keys()]).toEqual([a.id, c.id]);
    expect(caches.orders.has(b.id)).toBe(false);
  });
});

describe('MyriadAccountClient market decimals cache', () => {
  it('evicts the least recently used market, keeps the hot one, and never exceeds the cap', async () => {
    const { caches, place, stats } = harness({ maxMarketDecimals: 2 });
    await place('1', 1);
    await place('2', 2);
    expect([...caches.decimalsByMarket.keys()]).toEqual([1, 2]);
    expect(stats.collateralCalls).toBe(2);

    // A cache hit on market 1 promotes it without another RPC read.
    await place('3', 1);
    expect(stats.collateralCalls).toBe(2);
    await place('4', 3);

    expect([...caches.decimalsByMarket.keys()]).toEqual([1, 3]);
    expect(caches.decimalsByMarket.size).toBe(2);
    expect(stats.collateralCalls).toBe(3);
  });
});

describe('MyriadAccountClient cache option validation', () => {
  const invalid: Array<[string, unknown]> = [
    ['0', 0],
    ['-1', -1],
    ['1.5', 1.5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['null', null],
    ['a numeric string', '5'],
  ];

  describe.each(['maxCachedOrders', 'maxMarketDecimals'] as const)('%s', (option) => {
    it.each(invalid)('rejects %s with a RangeError', (_label, value) => {
      expect(() => new MyriadAccountClient({ [option]: value as number })).toThrow(RangeError);
    });

    it.each([undefined, 1, 2 ** 53])('accepts %p', (value) => {
      expect(() => new MyriadAccountClient({ [option]: value })).not.toThrow();
    });
  });
});
