// venue-signing-input-bounds.test.ts: the Kalshi, Polymarket US and SX Bet signing helpers must
// refuse unbound or malformed inputs before a signature exists, and never expose a credential.
import { describe, expect, it, jest } from '@jest/globals';
import { generateKeyPairSync } from 'node:crypto';
import { Wallet } from 'ethers';
import { PredictefyError, ValidationError } from '../src/errors.js';
import { buildKalshiRequestHeaders, KalshiAccountClient } from '../src/venue-accounts/kalshi.js';
import {
  buildPolymarketUsAuthHeaders,
  PolymarketUsAccountClient,
} from '../src/venue-accounts/polymarket-us.js';
import {
  assertBaseUnits,
  parseSxbetTokenAmount,
  resolvePermitDeadline,
} from '../src/venue-accounts/sxbet-proxy.js';
import {
  signSxbetCancelAll,
  signSxbetCancelEvent,
  signSxbetCancelOrders,
  signSxbetFill,
} from '../src/venue-accounts/sxbet-signing.js';
import { signSxbetV3Order } from '../src/venue-accounts/sxbet-signing-v3.js';

const KEY = `0x${'11'.repeat(32)}`;
const HASH = `0x${'22'.repeat(32)}`;
const ADDRESS = `0x${'33'.repeat(20)}`;
const NOW_SECONDS = 1_700_000_000;
const UINT256_OVERFLOW = (2n ** 256n).toString();
// Untyped callers and parsed JSON can carry any of these where the types promise a number.
const BAD_INTEGERS = [undefined, null, NaN, Infinity, -1, 0, 1.5, 2 ** 53] as number[];
const BAD_TIMESTAMPS = [NaN, Infinity, -1, 1.5];

function fakeFetch(body: unknown, status = 200) {
  return jest.fn<typeof fetch>(async () => Response.json(body, { status }));
}

describe('SX Bet EIP-712 domain binding', () => {
  const cancel = { timestamp: NOW_SECONDS, chainId: 4162, salt: HASH };
  const fill = {
    marketHash: HASH,
    baseToken: ADDRESS,
    stakeWei: '1000000',
    desiredOdds: '50000000000000000000',
    oddsSlippage: 0,
    isTakerBettingOutcomeOne: true,
    fillSalt: '1',
    chainId: 4162,
    eip712FillHasher: ADDRESS,
    domainVersion: '6.0',
  };
  const order = {
    marketHash: HASH,
    baseToken: ADDRESS,
    totalBetSize: '1000000',
    percentageOdds: '50000000000000000000',
    salt: '1',
    expiry: 0,
    maker: new Wallet(KEY).address,
    isMakerBettingOutcomeOne: true,
  };
  const domain = { name: 'SX Bet', version: '3', chainId: 4162, verifyingContract: ADDRESS };

  it.each(BAD_INTEGERS)('refuses chainId %s on every signature', async (chainId) => {
    await expect(signSxbetCancelAll(KEY, { ...cancel, chainId })).rejects.toThrow(ValidationError);
    await expect(signSxbetFill(KEY, { ...fill, chainId })).rejects.toThrow(ValidationError);
    await expect(signSxbetV3Order(KEY, order, { ...domain, chainId })).rejects.toThrow(
      ValidationError,
    );
  });

  it.each(BAD_INTEGERS)('refuses cancel timestamp %s', async (timestamp) => {
    const args = { ...cancel, timestamp };
    await expect(signSxbetCancelAll(KEY, args)).rejects.toThrow(ValidationError);
    await expect(signSxbetCancelOrders(KEY, { ...args, orderHashes: [HASH] })).rejects.toThrow(
      ValidationError,
    );
    await expect(signSxbetCancelEvent(KEY, { ...args, sportXeventId: 'L1' })).rejects.toThrow(
      ValidationError,
    );
  });

  // ethers drops an absent domain field from the digest instead of failing.
  it.each([undefined, null, '', '0x12'] as string[])(
    'refuses salt or verifyingContract %p',
    async (value) => {
      await expect(signSxbetCancelAll(KEY, { ...cancel, salt: value })).rejects.toThrow(
        ValidationError,
      );
      await expect(signSxbetFill(KEY, { ...fill, eip712FillHasher: value })).rejects.toThrow(
        ValidationError,
      );
      await expect(
        signSxbetV3Order(KEY, order, { ...domain, verifyingContract: value }),
      ).rejects.toThrow(ValidationError);
    },
  );

  it.each([undefined, null, ''] as string[])('refuses domain name or version %p', async (value) => {
    await expect(signSxbetFill(KEY, { ...fill, domainVersion: value })).rejects.toThrow(
      ValidationError,
    );
    await expect(signSxbetV3Order(KEY, order, { ...domain, version: value })).rejects.toThrow(
      ValidationError,
    );
    await expect(signSxbetV3Order(KEY, order, { ...domain, name: value })).rejects.toThrow(
      ValidationError,
    );
  });

  it('refuses a stake above uint256 with a typed error', async () => {
    await expect(
      signSxbetV3Order(KEY, { ...order, totalBetSize: UINT256_OVERFLOW }, domain),
    ).rejects.toThrow(ValidationError);
  });

  it('refuses a millisecond V3 order expiry', async () => {
    const expiry = NOW_SECONDS * 1000;
    await expect(signSxbetV3Order(KEY, { ...order, expiry }, domain)).rejects.toThrow(/seconds/);
  });

  it('still signs well-formed inputs', async () => {
    await expect(signSxbetCancelAll(KEY, cancel)).resolves.toHaveProperty('signature');
    await expect(signSxbetFill(KEY, fill)).resolves.toHaveProperty('signature');
    await expect(
      signSxbetV3Order(KEY, { ...order, expiry: NOW_SECONDS }, domain),
    ).resolves.toHaveProperty('orderSignature');
  });
});

describe('SX Bet permit bounds', () => {
  it('refuses a millisecond deadline, which would leave the permit valid for millennia', () => {
    expect(() => resolvePermitDeadline((NOW_SECONDS + 21_600) * 1000, NOW_SECONDS)).toThrow(
      /Unix seconds/,
    );
  });

  it('refuses amounts above uint256', () => {
    expect(() => parseSxbetTokenAmount(UINT256_OVERFLOW, 6, 'amount')).toThrow(ValidationError);
    expect(() => assertBaseUnits(UINT256_OVERFLOW, 'value')).toThrow(ValidationError);
    expect(assertBaseUnits((2n ** 256n - 1n).toString(), 'value')).toHaveLength(78);
  });

  it('refuses a fractional number whose digits a float cannot hold', () => {
    // The literal's nearest double prints as 1234567890123.1235.
    const drifted = Number('1234567890123.123456');
    expect(() => parseSxbetTokenAmount(drifted, 6, 'amount')).toThrow(/pass it as a string/);
    expect(parseSxbetTokenAmount('1234567890123.123456', 6, 'amount')).toBe('1234567890123123456');
    expect(parseSxbetTokenAmount(123456789.123456, 6, 'amount')).toBe('123456789123456');
  });
});

describe('Kalshi signing and redaction', () => {
  const API_KEY_ID = 'kalshi-secret-key-id';
  const privateKeyPem = generateKeyPairSync('ed25519')
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();
  const credentials = { apiKeyId: API_KEY_ID, privateKeyPem };
  const order = {
    marketId: 'KXTEST',
    outcomeId: 'yes' as const,
    side: 'buy' as const,
    type: 'limit' as const,
    price: 0.5,
    amount: 1,
    clientOrderId: 'client-1',
  };

  it.each(BAD_TIMESTAMPS)('refuses to sign clock value %s', (now) => {
    expect(() =>
      buildKalshiRequestHeaders({ credentials, method: 'GET', path: '/x', clock: () => now }),
    ).toThrow(ValidationError);
  });

  it('drops an HTTP error code that echoes a credential and keeps a clean one', async () => {
    const echoed = new KalshiAccountClient({
      credentials,
      fetchImpl: fakeFetch({ code: `denied ${API_KEY_ID}`, message: 'denied' }, 400),
    });
    const error = await echoed.createOrder(order).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(PredictefyError);
    expect(JSON.stringify(error)).not.toContain(API_KEY_ID);
    expect(error).toMatchObject({ code: 'VENUE_HTTP_ERROR' });

    const clean = new KalshiAccountClient({
      credentials,
      fetchImpl: fakeFetch({ code: 'invalid_price', message: 'denied' }, 400),
    });
    await expect(clean.createOrder(order)).rejects.toMatchObject({ code: 'invalid_price' });
  });

  it('drops a batch item error code that echoes a credential', async () => {
    const client = new KalshiAccountClient({
      credentials,
      fetchImpl: fakeFetch({
        orders: [{ client_order_id: 'client-1', error: { code: `denied ${API_KEY_ID}` } }],
      }),
    });
    const result = await client.batchCreateOrders([order]);
    expect(JSON.stringify(result)).not.toContain(API_KEY_ID);
    expect(result.results[0]).toMatchObject({
      status: 'rejected',
      error: { code: 'VENUE_BATCH_ITEM_ERROR' },
    });
  });

  it('refuses an unsafe expiration and dot-segment order ids before any request', async () => {
    const fetchImpl = fakeFetch({ order_id: 'o', reduced_by: '1', ts_ms: 1 });
    const client = new KalshiAccountClient({ credentials, fetchImpl });
    await expect(client.createOrder({ ...order, expiresAt: 1e21 })).rejects.toThrow(
      ValidationError,
    );
    for (const id of ['.', '..']) {
      await expect(client.cancelOrder(id)).rejects.toThrow(ValidationError);
      await expect(client.amendOrder(id, { ...order, count: 1 })).rejects.toThrow(ValidationError);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('Polymarket US signing and origin', () => {
  const credentials = { keyId: 'key-id', secretKey: Buffer.alloc(32, 7).toString('base64') };
  const order = {
    marketId: 'market',
    outcomeId: 'market:long',
    side: 'buy' as const,
    type: 'limit' as const,
    price: 0.5,
    amount: 1,
  };

  it.each(BAD_TIMESTAMPS)('refuses to sign timestamp %s', (timestamp) => {
    expect(() =>
      buildPolymarketUsAuthHeaders('key-id', credentials.secretKey, 'GET', '/x', timestamp),
    ).toThrow(ValidationError);
  });

  it.each([
    'http://api.example.test',
    'https://user:hunter2@api.example.test',
    'https://user:hunter2@bad host',
  ])('refuses base URL %s without echoing it', (baseUrl) => {
    let error: unknown;
    try {
      new PolymarketUsAccountClient({ credentials, baseUrl });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(Error);
    // Node puts the whole base URL on ERR_INVALID_URL errors as an own property.
    expect(`${String(error)} ${JSON.stringify(error)}`).not.toContain('hunter2');
  });

  it('refuses an unsafe quantity and dot-segment order ids before any request', async () => {
    const fetchImpl = fakeFetch({ id: 'o' });
    const client = new PolymarketUsAccountClient({ credentials, fetchImpl });
    await expect(client.createOrder({ ...order, amount: 1e21 })).rejects.toThrow(ValidationError);
    for (const id of ['.', '..']) {
      await expect(client.cancelOrder(id)).rejects.toThrow(ValidationError);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('reports a short order price without binary float drift', async () => {
    const client = new PolymarketUsAccountClient({
      credentials,
      fetchImpl: fakeFetch({
        order: {
          marketSlug: 'market',
          intent: 'ORDER_INTENT_BUY_SHORT',
          price: { value: '0.9' },
          quantity: 1,
        },
      }),
    });
    await expect(client.cancelOrder('order-1')).resolves.toMatchObject({ price: 0.1 });
  });
});
