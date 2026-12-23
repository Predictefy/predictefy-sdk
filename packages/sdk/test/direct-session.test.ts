import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DirectEngine, DirectLeaseClient, type KillSwitchState } from '../src/direct/index.js';
import { verifiedSpec } from '../src/direct-transport/market-spec.js';
import {
  DirectSession,
  DirectWal,
  WarmVenuePool,
  type VenueDirectAdapter,
  type VenueTransport,
  type DirectOrder,
  type MarketExecutionSpec,
  type OrderResult,
  type DropCopySink,
  type VenueRequest,
} from '../src/direct-transport/index.js';

const origin = 'https://venue.example';
const start = 1760000000000;
const keys = generateKeyPairSync('ed25519');
const order: DirectOrder = {
  id: 'one',
  marketId: 'market',
  outcomeId: 'yes',
  side: 'buy',
  price: 0.1,
  size: 1,
};
const payload: MarketExecutionSpec = {
  version: 1,
  venue: 'venue',
  marketId: 'market',
  outcomeId: 'yes',
  exchangeContract: null,
  tickSize: '0.01',
  minOrderSize: '1',
  feeRateBps: 0,
  negRisk: false,
  takerDelayMs: 0,
  issuedAtMs: start,
  expiresAtMs: start + 10000,
  specSeq: 3,
};
function signed(spec = payload) {
  const canonical = JSON.stringify(spec, Object.keys(spec).sort());
  const sig = sign(
    null,
    Buffer.from('predictefy.direct.market-spec.v1\n' + canonical),
    keys.privateKey,
  );
  return { alg: 'Ed25519' as const, kid: 'test', payload: spec, sig: sig.toString('base64url') };
}

let dir: string;
let session: DirectSession;
let wal: DirectWal;
let now: number;
let state: KillSwitchState;
let engine: DirectEngine;
let pool: WarmVenuePool;
let result: OrderResult;
let spec: ReturnType<typeof signed>;
const enqueue = jest.fn<DropCopySink['enqueue']>();
const request = jest.fn<VenueTransport['request']>();
const warmup = jest.fn<VenueTransport['warmup']>();
const close = jest.fn<() => void>();
const signOrder = jest.fn<VenueDirectAdapter['signOrder']>();
const fetchFn = jest.fn<typeof fetch>();

beforeEach(async () => {
  jest.resetAllMocks();
  jest.useFakeTimers();
  now = start;
  spec = signed();
  state = { halts: [], breakers: { walError: false, feedStaleMs: 0, leaseQuarantined: false } };
  dir = mkdtempSync(join(tmpdir(), 'direct-session-'));
  await startSession();
});

async function startSession(initialSeq32?: number) {
  wal = new DirectWal(join(dir, 'orders'));
  fetchFn.mockResolvedValueOnce(
    Response.json(
      {
        success: true,
        data: {
          leaseId: 'lease',
          leaseTag: 1,
          epoch: 1,
          expiresAt: new Date(start + 60000).toISOString(),
          serverNowMs: start,
        },
      },
      { status: 201 },
    ),
  );
  const leaseClient = new DirectLeaseClient({
    baseUrl: 'https://exec.example',
    fetchFn,
    monotonicNow: () => now - start,
    wallNow: () => now,
  });
  engine = new DirectEngine({
    leaseClient,
    accountId: 'account',
    initialSeq32: initialSeq32 ?? wal.leaseState('lease').nextSeq32,
  });
  await engine.acquire({
    venue: 'venue',
    ttlSec: 60,
    exposureSlice: 0.3,
    filledSlice: 1,
    idempotencyKey: 'acquire',
  });
  result = { accepted: true, venueOrderId: 'v1' };
  request.mockResolvedValue({ status: 200, body: Buffer.alloc(0), reused: true });
  warmup.mockResolvedValue(undefined);
  pool = new WarmVenuePool({ allowedOrigins: [origin], transport: { warmup, request, close } });
  signOrder.mockImplementation((o, _spec, salt) => {
    if (!wal.hasReservation('lease', o.id)) throw Error();
    return {
      method: 'POST',
      path: '/orders',
      headers: { authorization: 'test-only' },
      body: JSON.stringify({ salt }),
    };
  });
  session = new DirectSession({
    engine,
    wal,
    pool,
    killSwitch: () => state,
    nowMs: () => now,
    dropCopies: { enqueue },
    marketSpecs: { get: () => spec, keysByKid: new Map([['test', keys.publicKey]]) },
    adapter: {
      venue: 'venue',
      origin,
      signOrder,
      parseOrder: () => result,
      signCancel: (id) => ({ path: '/orders/' + id, method: 'DELETE' }),
      parseCancel: () => true,
    },
  });
}
afterEach(() => {
  session?.close();
  jest.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

describe('verifiedSpec', () => {
  const provider = { get: () => spec, keysByKid: new Map([['test', keys.publicKey]]) };

  it.each([0, -0, -0.01, -1])('rejects tick-aligned non-positive price %p', (price) => {
    expect(() => verifiedSpec(provider, 'venue', { ...order, price }, now)).toThrow(
      'Order outside market bounds',
    );
  });

  it.each([{ price: 0.101 }, { size: 0.99 }, { price: Infinity }, { size: NaN }])(
    'distinguishes invalid order %p from a bad signed spec',
    (change) => {
      expect(() => verifiedSpec(provider, 'venue', { ...order, ...change }, now)).toThrow(
        'Order outside market bounds',
      );
    },
  );

  it.each([{ tickSize: '0' }, { minOrderSize: 'bad' }])(
    'keeps malformed signed bounds %p classified as a spec error',
    (change) => {
      spec = signed({ ...payload, ...change });
      expect(() => verifiedSpec(provider, 'venue', order, now)).toThrow(
        'Invalid or expired market spec',
      );
    },
  );
});

describe('DirectSession', () => {
  it('dispatches the last valid salt and refuses another placement on that lease', async () => {
    session.close();
    await startSession(0xffffffff);
    await expect(session.placeOrder(order)).resolves.toEqual(result);
    expect(signOrder).toHaveBeenCalledWith(order, payload, 2 ** 33 - 1);
    await expect(session.placeOrder({ ...order, id: 'two' })).rejects.toThrow('sequence exhausted');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('persists before dispatch, bypasses the lease service and reports off the hot path', async () => {
    await pool.warmup(origin);
    result.fills = [{ fillId: 'fill-1', price: 0.1, size: 1 }];
    let pending = 0;
    request.mockImplementationOnce(async () => {
      pending = wal.recover().pendingIntents.size;
      return { status: 200, body: Buffer.alloc(0), reused: true };
    });
    enqueue.mockImplementationOnce(() => new Promise<void>(() => {}));
    await expect(session.placeOrder(order)).resolves.toEqual(result);
    expect(pending).toBe(1);
    expect(signOrder).toHaveBeenCalledWith(order, payload, 2 ** 32);
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({ origin, path: '/orders', method: 'POST' }),
    );
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(readFileSync(join(dir, 'orders')).includes('test-only')).toBe(false);
    expect(enqueue).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(0);
    expect(enqueue).toHaveBeenCalledTimes(1);
    const replay = wal.recover();
    expect(replay.pendingIntents.size).toBe(0);
    expect(replay.unflushedDropCopies.map((e) => e.type)).toEqual([
      'order_submitted',
      'venue_ack',
      'fill',
    ]);
    expect(pool.telemetry).toMatchObject({
      warmedOrigins: [origin],
      requests: 1,
      reusedConnections: 1,
      errors: 0,
    });
    session.close();
    session.close();
    expect(close).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('rejects duplicate IDs within a batch without writing to the WAL or consuming salts', async () => {
    await expect(session.placeOrderBatch([order, { ...order, size: 2 }])).rejects.toThrow(
      'Invalid or duplicate order',
    );
    expect(wal.recover().lastSeq).toBe(0);
    expect(signOrder).not.toHaveBeenCalled();
    await session.placeOrder(order);
    expect(signOrder).toHaveBeenCalledWith(order, payload, 2 ** 32);
  });

  it('leaves the submission pending when the session closes during a venue request', async () => {
    request.mockImplementationOnce(async () => {
      await Promise.resolve();
      session.close();
      return { status: 200, body: Buffer.alloc(0) };
    });
    await expect(session.placeOrder(order)).rejects.toThrow('Session closed');
    await startSession();
    expect(wal.recover().pendingIntents.size).toBe(1);
  });

  it('preflights a full batch and counts prior reservations exactly', async () => {
    await session.placeOrderBatch([order, { ...order, id: 'two', size: 2 }]);
    expect(request).toHaveBeenCalledTimes(2);
    expect(wal.leaseState('lease').reserved).toEqual({ units: 3n, scale: 1 });
    await expect(session.placeOrder({ ...order, id: 'three' })).rejects.toThrow('cap');
    await jest.advanceTimersByTimeAsync(0);
    expect(enqueue.mock.calls.map(([copy]) => copy.type)).toEqual([
      'order_submitted',
      'order_submitted',
      'venue_ack',
      'venue_ack',
    ]);
    expect(wal.recover().unflushedDropCopies).toHaveLength(0);
  });

  it('resumes spend and salts and drains pending events after restart', async () => {
    await session.placeOrder({ ...order, size: 2 });
    session.close();
    await startSession();
    await expect(session.placeOrder({ ...order, id: 'too-big', size: 2 })).rejects.toThrow('cap');
    await jest.advanceTimersByTimeAsync(0);
    expect(enqueue.mock.calls.map(([event]) => event.type)).toEqual([
      'order_submitted',
      'venue_ack',
    ]);
    await session.placeOrder({ ...order, id: 'second' });
    expect(signOrder.mock.calls[1]?.[2]).toBe(2 ** 32 + 1);
    state.halts.push({ scope: 'global', halted: true });
    session.recordFill('one', { fillId: 'later', size: 1, price: 0.1 });
    await jest.advanceTimersByTimeAsync(0);
    expect(enqueue.mock.calls.at(-1)?.[0]).toMatchObject({ type: 'fill', fillId: 'later' });
  });

  it('releases an entire unsigned batch and sanitizes signer errors', async () => {
    signOrder.mockImplementationOnce(() => {
      throw Error('sensitive detail');
    });
    await expect(session.placeOrderBatch([order, { ...order, id: 'two' }])).rejects.toThrow(
      'Venue signing failed',
    );
    expect(wal.recover().reservedExposureByLease.size).toBe(0);
    expect(request).not.toHaveBeenCalled();
  });

  it('cannot oversubscribe across concurrent placements', async () => {
    const first = session.placeOrder({ ...order, size: 2 });
    await expect(session.placeOrder({ ...order, id: 'two', size: 2 })).rejects.toThrow('cap');
    await first;
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('fails closed on malformed or oversized batches before reserving anything', async () => {
    for (const bad of [
      null,
      new Array(2),
      [order, order],
      [order, null],
      [{ ...order, size: '2' }],
      [{ ...order, size: Number.MAX_VALUE }],
      [{ ...order, price: Infinity }],
      [{ ...order, id: '  ' }],
      [{ ...order, marketId: '' }],
      [{ ...order, price: 0.001 }],
      [{ ...order, size: 0.1 }],
    ]) {
      await expect(session.placeOrderBatch(bad as DirectOrder[])).rejects.toThrow();
    }
    expect(wal.recover().lastSeq).toBe(0);
    expect(signOrder).not.toHaveBeenCalled();
  });

  it.each(['halt', 'expiry', 'quarantine'])(
    'blocks placement but preserves cancel during %s',
    async (reason) => {
      if (reason === 'halt') state.halts.push({ scope: 'global', halted: true });
      else if (reason === 'expiry') now += 60000;
      else wal.append({ type: 'quarantine', leaseId: 'lease' });
      await expect(session.placeOrder(order)).rejects.toThrow();
      expect(signOrder).not.toHaveBeenCalled();
      await expect(session.cancelOrder('v1')).resolves.toBe(true);
      expect(request).toHaveBeenCalledWith(expect.objectContaining({ method: 'DELETE', origin }));
    },
  );

  it('rejects expired, future, mismatched and tampered signed specs', async () => {
    for (const bad of [
      signed({ ...payload, issuedAtMs: start - 10000, expiresAtMs: start }),
      signed({ ...payload, issuedAtMs: start + 1 }),
      signed({ ...payload, marketId: 'other' }),
      { ...signed(), payload: { ...payload, feeRateBps: 1 } },
      { ...signed(), kid: 'unknown' },
    ]) {
      spec = bad;
      await expect(session.placeOrder(order)).rejects.toThrow('market spec');
    }
    expect(wal.recover().lastSeq).toBe(0);
    expect(request).not.toHaveBeenCalled();
  });

  it('rejects a clock rollback before the issue time during signing', async () => {
    signOrder.mockImplementationOnce(async () => {
      now = start - 1;
      return { method: 'POST', path: '/orders' };
    });
    await expect(session.placeOrder(order)).rejects.toThrow('Invalid or expired market spec');
    expect(request).not.toHaveBeenCalled();
    expect(wal.recover().reservations.size).toBe(0);
  });

  it('rechecks expiry after signing and rolls back all undispatched holds', async () => {
    signOrder.mockImplementationOnce(async () => {
      now += 10000;
      return { method: 'POST', path: '/orders' };
    });
    await expect(session.placeOrderBatch([order, { ...order, id: 'two' }])).rejects.toThrow(
      'expired',
    );
    expect(request).not.toHaveBeenCalled();
    expect(wal.recover().reservations.size).toBe(0);
  });

  it('releases rejected orders and retries reporting after a failed handoff', async () => {
    result = { accepted: false };
    enqueue.mockImplementationOnce(() => Promise.reject(Error('offline')));
    await session.placeOrder({ ...order, size: 3 });
    expect(wal.recover().reservations.size).toBe(0);
    await jest.advanceTimersByTimeAsync(0);
    expect(wal.nextDropCopy()?.seq).toBe(2);
    await session.flushDropCopies();
    expect(enqueue.mock.calls.map(([event]) => event.seq)).toEqual([2, 2, 3]);
    expect(wal.nextDropCopy()).toBeUndefined();
  });

  it('keeps ambiguous submissions reserved without exposing wire errors', async () => {
    request.mockRejectedValueOnce(Error('sensitive detail'));
    await expect(session.placeOrder({ ...order, size: 3 })).rejects.toThrow(
      'Venue outcome unknown',
    );
    expect(wal.recover().pendingIntents.size).toBe(1);
    await expect(session.placeOrder({ ...order, id: 'two' })).rejects.toThrow('cap');
  });
});

describe('WarmVenuePool', () => {
  const req: VenueRequest = { origin, path: '/orders', method: 'POST' };
  it('limits warmup and dispatch to exact HTTPS origins without authority overrides', async () => {
    for (const invalid of [
      'http://venue.example',
      'https://venue.example.other',
      'https://a@venue.example',
      origin + '/path',
    ]) {
      await expect(pool.warmup(invalid)).rejects.toThrow();
      await expect(pool.request({ ...req, origin: invalid })).rejects.toThrow();
    }
    await expect(pool.request({ ...req, path: '//other' })).rejects.toThrow();
    await expect(pool.request({ ...req, headers: { Host: 'other' } })).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
    expect(warmup).not.toHaveBeenCalled();
  });

  it('rejects redirects without a second request and refuses work after close', async () => {
    request.mockResolvedValueOnce({ status: 307, body: Buffer.alloc(0) });
    await expect(pool.request(req)).rejects.toThrow();
    expect(pool.telemetry.errors).toBe(1);
    pool.close();
    await expect(pool.request(req)).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
  });
});
