// Polymarket CLOB credential cache: a bounded O(1) LRU so derived API secrets are not retained
// for every (address, nonce) ever queried.
import { inspect } from 'node:util';
import { describe, expect, it } from '@jest/globals';
// Viem is a test-only wallet oracle; the shipped SDK keeps a structural signer seam.
// eslint-disable-next-line no-restricted-imports
import { privateKeyToAccount } from 'viem/accounts';
import { PolymarketAccountClient } from '../src/index.js';
import { LruCache } from '../src/venue-accounts/lru-cache.js';
import { jsonResponse, parseUrl } from './helpers.js';

const account = privateKeyToAccount(`0x${'11'.repeat(32)}`);
const signer = { signTypedData: account.signTypedData };
const derived = { apiKey: 'derived-key', secret: 'MTIzNDU2Nzg5MGFiY2RlZg==', passphrase: 'pp' };

function countingClient(maxEntries?: number): {
  client: PolymarketAccountClient;
  nonces: () => string[];
} {
  const seen: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (parseUrl(String(input)).path === '/auth/derive-api-key') seen.push(headers.POLY_NONCE!);
    return jsonResponse(derived);
  };
  const client = new PolymarketAccountClient({
    address: account.address,
    fetchImpl,
    clock: () => 1_700_000_000_000,
    ...(maxEntries === undefined ? {} : { credentialCacheMaxEntries: maxEntries }),
  });
  return { client, nonces: () => seen };
}

describe('LruCache', () => {
  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, null as unknown as number])(
    'rejects capacity %p with RangeError',
    (capacity) => {
      expect(() => new LruCache<string, number>(capacity)).toThrow(RangeError);
    },
  );

  it('stays bounded under churn', () => {
    const cache = new LruCache<number, number>(4);
    for (let i = 0; i < 1_000; i++) cache.set(i, i);
    expect(cache.size).toBe(4);
    expect(cache.keys()).toEqual([999, 998, 997, 996]);
    expect(cache.get(0)).toBeUndefined();
  });

  it('promotes a middle hit and repairs the successor link [A,B,C,B,C,D,E,C]', () => {
    const cache = new LruCache<string, string>(3);
    for (const key of ['A', 'B', 'C']) cache.set(key, key);
    expect(cache.get('B')).toBe('B'); // middle entry
    expect(cache.keys()).toEqual(['B', 'C', 'A']);
    expect(cache.get('C')).toBe('C'); // successor of the promoted entry
    expect(cache.keys()).toEqual(['C', 'B', 'A']);
    cache.set('D', 'D'); // evicts A, the true oldest
    expect(cache.keys()).toEqual(['D', 'C', 'B']);
    cache.set('E', 'E'); // evicts B, which needs a correct prev link
    expect(cache.keys()).toEqual(['E', 'D', 'C']);
    expect(cache.get('C')).toBe('C');
    expect(cache.keys()).toEqual(['C', 'E', 'D']);
    cache.set('F', 'F');
    expect(cache.keys()).toEqual(['F', 'C', 'E']);
  });

  it('promotes on in-place update (tail, middle, and head) and stays linked for later eviction', () => {
    // Tail (oldest) in-place update -> promotes to head and evicts normally once older keys fall off.
    const tailCache = new LruCache<string, number>(3);
    tailCache.set('A', 1);
    tailCache.set('B', 2);
    tailCache.set('C', 3);
    tailCache.set('A', 10);
    expect(tailCache.size).toBe(3);
    expect(tailCache.keys()).toEqual(['A', 'C', 'B']);
    tailCache.set('D', 4); // evicts B
    tailCache.set('E', 5); // evicts C
    expect(tailCache.keys()).toEqual(['E', 'D', 'A']);
    expect(tailCache.get('A')).toBe(10);
    tailCache.set('F', 6); // evicts D
    tailCache.set('G', 7); // evicts E
    tailCache.set('H', 8); // evicts A (proves A stayed linked in eviction list)
    expect(tailCache.get('A')).toBeUndefined();

    // Middle in-place update -> moves to head and evicts directly after 3 newer keys (no get() repair in between).
    const midEvict = new LruCache<string, number>(3);
    midEvict.set('A', 1);
    midEvict.set('B', 2);
    midEvict.set('C', 3);
    midEvict.set('B', 20);
    expect(midEvict.keys()).toEqual(['B', 'C', 'A']);
    midEvict.set('D', 4); // evicts A
    midEvict.set('E', 5); // evicts C
    midEvict.set('F', 6); // evicts B
    expect(midEvict.keys()).toEqual(['F', 'E', 'D']);
    expect(midEvict.get('B')).toBeUndefined();

    // Separate instance verifies the updated value is stored on middle in-place update.
    const midValue = new LruCache<string, number>(3);
    midValue.set('A', 1);
    midValue.set('B', 2);
    midValue.set('C', 3);
    midValue.set('B', 20);
    expect(midValue.get('B')).toBe(20);

    // Head (MRU) in-place update -> stays at head and evicts directly after 3 newer keys (no get() repair in between).
    const headEvict = new LruCache<string, number>(3);
    headEvict.set('A', 1);
    headEvict.set('B', 2);
    headEvict.set('C', 3);
    headEvict.set('C', 30);
    expect(headEvict.keys()).toEqual(['C', 'B', 'A']);
    headEvict.set('D', 4); // evicts A
    headEvict.set('E', 5); // evicts B
    headEvict.set('F', 6); // evicts C
    expect(headEvict.keys()).toEqual(['F', 'E', 'D']);
    expect(headEvict.get('C')).toBeUndefined();

    // Separate instance verifies the updated value is stored on head in-place update.
    const headValue = new LruCache<string, number>(3);
    headValue.set('A', 1);
    headValue.set('B', 2);
    headValue.set('C', 3);
    headValue.set('C', 30);
    expect(headValue.get('C')).toBe(30);
  });

  it('works with capacity one', () => {
    const cache = new LruCache<string, number>(1);
    cache.set('A', 1);
    cache.set('B', 2);
    expect(cache.get('A')).toBeUndefined();
    expect(cache.get('B')).toBe(2);
    cache.set('B', 3);
    expect(cache.keys()).toEqual(['B']);
    expect(cache.get('B')).toBe(3);
    cache.set('C', 4);
    expect(cache.get('B')).toBeUndefined();
    expect(cache.get('C')).toBe(4);
  });
});

describe('PolymarketAccountClient credential cache', () => {
  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, null as unknown as number])(
    'rejects credentialCacheMaxEntries %p with RangeError',
    (max) => {
      expect(() => new PolymarketAccountClient({ credentialCacheMaxEntries: max })).toThrow(
        RangeError,
      );
    },
  );

  it('keeps derived credentials out of logs after caching them', async () => {
    const { client } = countingClient();
    await client.getOrCreateApiCredentials(account.address, signer);
    for (const output of [JSON.stringify(client), inspect(client, { depth: null })]) {
      expect(output).not.toContain(derived.apiKey);
      expect(output).not.toContain(derived.secret);
    }
  });

  it('evicts the least recently used nonce and re-derives it', async () => {
    const { client, nonces } = countingClient(2);
    await client.getOrCreateApiCredentials(account.address, signer, 0);
    await client.getOrCreateApiCredentials(account.address, signer, 1);
    await client.getOrCreateApiCredentials(account.address, signer, 0); // hit, promotes 0
    await client.getOrCreateApiCredentials(account.address, signer, 2); // evicts 1
    expect(nonces()).toEqual(['0', '1', '2']);
    await client.getOrCreateApiCredentials(account.address, signer, 0); // still cached
    expect(nonces()).toEqual(['0', '1', '2']);
    await client.getOrCreateApiCredentials(account.address, signer, 1); // evicted, so derive again
    expect(nonces()).toEqual(['0', '1', '2', '1']);
  });

  it('bounds retained credentials to the exact 256-entry default', async () => {
    const { client, nonces } = countingClient();
    for (let nonce = 0; nonce < 256; nonce++) {
      await client.getOrCreateApiCredentials(account.address, signer, nonce);
    }
    expect(nonces()).toHaveLength(256);
    // All 256 entries fit; nonce 0 is still cached (promoting 0 ahead of 1).
    await client.getOrCreateApiCredentials(account.address, signer, 0);
    expect(nonces()).toHaveLength(256);
    // Entry 257 evicts only the true LRU (nonce 1); every other survivor (0, 2..256) stays cached.
    await client.getOrCreateApiCredentials(account.address, signer, 256);
    expect(nonces()).toHaveLength(257);
    await client.getOrCreateApiCredentials(account.address, signer, 0);
    for (let nonce = 2; nonce <= 256; nonce++) {
      await client.getOrCreateApiCredentials(account.address, signer, nonce);
    }
    expect(nonces()).toHaveLength(257);
    await client.getOrCreateApiCredentials(account.address, signer, 1);
    expect(nonces()).toHaveLength(258);
  });
});
