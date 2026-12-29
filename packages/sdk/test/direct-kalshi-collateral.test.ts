import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serialize } from 'node:v8';
import {
  DirectEngine,
  DirectLeaseClient,
  scaledToNumber,
  validateOrderBatch,
} from '../src/direct/index.js';
import {
  DirectSession,
  DirectWal,
  WarmVenuePool,
  type DirectOrder,
  type DropCopy,
  type OrderResult,
  type Reservation,
  type VenueDirectAdapter,
  type VenueTransport,
  type WalRecord,
} from '../src/direct-transport/index.js';

// Same vectors as crates/exec-core/tests/kalshi_boundary.rs, packages/execution/test and
// sdks/python/tests.
const GOLDEN: [string, 'yes' | 'no', 'buy' | 'sell', number, number, number][] = [
  ['BuyYes', 'yes', 'buy', 0.01, 1000, 10],
  ['SellYes', 'yes', 'sell', 0.01, 1000, 990],
  ['BuyNo', 'no', 'buy', 0.01, 1000, 10],
  ['SellNo', 'no', 'sell', 0.01, 1000, 990],
  ['SellYes high', 'yes', 'sell', 0.99, 1000, 10],
  ['SellNo float trap', 'no', 'sell', 0.7, 3, 0.9],
];

const now = 1760000000000;
const origin = 'https://venue.example';
const keys = generateKeyPairSync('ed25519');
const order: DirectOrder = {
  id: 'one',
  marketId: 'market',
  outcomeId: 'yes',
  side: 'sell',
  price: 0.01,
  size: 1000,
};
const reserve: Reservation = { ...order, type: 'reserve', leaseId: 'lease', salt: 1 };

let dir: string;
let path: string;
let wal: DirectWal;
let session: DirectSession | undefined;
let engine: DirectEngine;
let leaseClient: DirectLeaseClient;
let result: OrderResult;
let canceled: boolean;
const request = jest.fn<VenueTransport['request']>();
const signOrder = jest.fn<VenueDirectAdapter['signOrder']>();
const held = () => scaledToNumber(wal.leaseState('lease').reserved);

beforeEach(() => {
  jest.resetAllMocks();
  result = { accepted: true, venueOrderId: 'v1' };
  canceled = true;
  request.mockResolvedValue({ status: 200, body: Buffer.alloc(0), reused: true });
  signOrder.mockReturnValue({ method: 'POST', path: '/orders' });
  dir = mkdtempSync(join(tmpdir(), 'direct-kalshi-'));
  path = join(dir, 'orders');
  wal = new DirectWal(path);
});
afterEach(() => {
  session?.close();
  session = undefined;
  wal.close();
  rmSync(dir, { recursive: true, force: true });
});

function specFor(venue: string, outcomeId: string) {
  const payload = {
    version: 1 as const,
    venue,
    marketId: 'market',
    outcomeId,
    exchangeContract: null,
    tickSize: '0.01',
    minOrderSize: '1',
    feeRateBps: 0,
    negRisk: false,
    takerDelayMs: 0,
    issuedAtMs: now,
    expiresAtMs: now + 10000,
    specSeq: 1,
  };
  const canonical = JSON.stringify(payload, Object.keys(payload).sort());
  const bytes = Buffer.from('predictefy.direct.market-spec.v1\n' + canonical);
  const sig = sign(null, bytes, keys.privateKey).toString('base64url');
  return { alg: 'Ed25519' as const, kid: 'test', payload, sig };
}

async function start(exposureSlice: number, venue = 'kalshi', maxPerOrderUsd?: number) {
  leaseClient = new DirectLeaseClient({
    baseUrl: 'https://exec.example',
    fetchFn: async () =>
      Response.json(
        {
          success: true,
          data: {
            leaseId: 'lease',
            leaseTag: 1,
            epoch: 1,
            expiresAt: new Date(now + 60000).toISOString(),
            serverNowMs: now,
          },
        },
        { status: 201 },
      ),
    monotonicNow: () => 0,
    wallNow: () => now,
  });
  if (maxPerOrderUsd !== undefined) {
    const grant = leaseClient.acquire.bind(leaseClient);
    leaseClient.acquire = async (params) => ({ ...(await grant(params)), maxPerOrderUsd });
  }
  engine = new DirectEngine({
    leaseClient,
    accountId: 'account',
    initialSeq32: wal.leaseState('lease').nextSeq32,
  });
  await engine.acquire({
    venue,
    ttlSec: 60,
    exposureSlice,
    filledSlice: exposureSlice,
    idempotencyKey: 'acquire',
  });
  session = new DirectSession({
    engine,
    wal,
    pool: new WarmVenuePool({
      allowedOrigins: [origin],
      transport: { request, async warmup() {}, close() {} },
    }),
    adapter: {
      venue,
      origin,
      signOrder,
      parseOrder: () => result,
      signCancel: (id) => ({ method: 'DELETE', path: '/orders/' + id }),
      parseCancel: () => canceled,
    },
    marketSpecs: {
      get: (v, _market, outcome) => specFor(v, outcome),
      keysByKid: new Map([['test', keys.publicKey]]),
    },
    dropCopies: { enqueue() {} },
    killSwitch: () => ({
      halts: [],
      breakers: { walError: false, feedStaleMs: 0, leaseQuarantined: false },
    }),
    nowMs: () => now,
  });
  return session;
}

/** One raw journal frame, for files that append() and compact() no longer write. */
function frame(kind: number, data: unknown) {
  const body = serialize(data);
  const crc32 = (bytes: Buffer) => {
    let c = 0xffffffff;
    for (const byte of bytes) {
      c ^= byte;
      for (let bit = 0; bit < 8; bit++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
    return ~c >>> 0;
  };
  const header = Buffer.alloc(16);
  header.writeUInt32LE(kind);
  header.writeUInt32LE(body.length, 4);
  header.writeUInt32LE(crc32(header.subarray(0, 8)), 8);
  header.writeUInt32LE(crc32(body), 12);
  return Buffer.concat([header, body]);
}

/** A file written by compact() before reservations carried a venue. */
function legacyCheckpoint(unflushedDropCopies: DropCopy[] = []) {
  return frame(0x534e5031, {
    reservedExposureByLease: new Map([['lease', { units: 1000n, scale: 2 }]]),
    reservations: new Map([[JSON.stringify(['lease', 'one']), reserve]]),
    pendingIntents: new Map(),
    quarantinedLeases: new Set(),
    lastSaltByLease: new Map([['lease', 1]]),
    unflushedDropCopies,
    lastSeq: 1 + unflushedDropCopies.length,
  });
}

/** A file written record by record, before append() refused used IDs. */
const legacyJournal = (records: WalRecord[]) =>
  Buffer.concat(records.map((record, i) => frame(0x57414c31, { seq: i + 1, record })));

const fill = { fillId: 'f1', size: 400, price: 0.01 };
const reopen = () => {
  session?.close();
  wal.close();
  wal = new DirectWal(path);
};

describe('Kalshi Direct fills and cancellation', () => {
  // A better price, or the other leg's cost, must not change what a sell consumed.
  it.each([0.01, 0.02, 0.99])(
    'keeps $396 spent after 400 fills at $%d and reconciliation, across replay and compaction',
    async (price) => {
      await (await start(990)).placeOrder(order);
      session!.recordFill('one', { ...fill, price });
      expect(held()).toBe(990);
      await expect(session!.cancelOrder('v1')).resolves.toBe(true);
      expect(held()).toBe(990);
      session!.reconcileOrder('one', 400);
      expect(held()).toBe(396);
      reopen();
      expect(held()).toBe(396);
      wal.compact();
      reopen();
      expect(held()).toBe(396);
      await start(990);
      const over = { ...order, id: 'over', size: 601 };
      await expect(session!.placeOrder(over)).rejects.toThrow('Lease cap exceeded');
      await session!.placeOrder({ ...over, id: 'rest', size: 600 });
      expect(held()).toBe(990);
    },
  );

  it('frees an unfilled canceled sell across a session restart', async () => {
    await (await start(990)).placeOrder(order);
    reopen();
    expect(held()).toBe(990);
    await (await start(990)).cancelOrder('v1');
    reopen();
    expect(held()).toBe(990);
    (await start(990)).reconcileOrder('one', 0);
    expect(wal.hasReservation('lease', 'one')).toBe(false);
    reopen();
    expect(wal.recover().reservedExposureByLease.size).toBe(0);
    result = { accepted: true, venueOrderId: 'v2' };
    await (await start(990)).placeOrder({ ...order, id: 'again' });
    expect(held()).toBe(990);
  });

  it('keeps the hold whether the cancel is confirmed, refused or fails', async () => {
    await (await start(990)).placeOrder(order);
    const { lastSeq } = wal.recover();
    await expect(session!.cancelOrder('v1')).resolves.toBe(true);
    canceled = false;
    await expect(session!.cancelOrder('v1')).resolves.toBe(false);
    request.mockRejectedValueOnce(Error('offline'));
    await expect(session!.cancelOrder('v1')).rejects.toThrow('Cancellation failed');
    expect(wal.recover().lastSeq).toBe(lastSeq);
    expect(held()).toBe(990);
  });

  it('counts fills during and after the cancel and after reconciliation, once per fill ID', async () => {
    await (await start(990)).placeOrder(order);
    request.mockImplementationOnce(async () => {
      session!.recordFill('one', { ...fill, size: 100 });
      return { status: 200, body: Buffer.alloc(0), reused: true };
    });
    await session!.cancelOrder('v1');
    expect(held()).toBe(990);
    session!.reconcileOrder('one', 100);
    expect(held()).toBe(99);
    // The venue corrects its final report. The spend must still count.
    const late = { ...fill, fillId: 'f2', size: 300 };
    session!.recordFill('one', late);
    expect(held()).toBe(396);
    reopen();
    wal.compact();
    await start(990);
    const { lastSeq } = wal.recover();
    session!.recordFill('one', late);
    expect(() => session!.recordFill('one', { ...late, size: 1 })).toThrow('Conflicting fill');
    expect(wal.recover().lastSeq).toBe(lastSeq);
    expect(held()).toBe(396);
  });

  it('refuses fills for rejected or never dispatched orders', async () => {
    result = { accepted: false };
    await (await start(990)).placeOrder(order);
    expect(() => session!.recordFill('one', fill)).toThrow('Missing reservation');
    wal.append({ ...reserve, id: 'unsent', salt: 2 ** 33 });
    wal.append({ type: 'release', leaseId: 'lease', id: 'unsent' });
    expect(() => session!.recordFill('unsent', fill)).toThrow('Missing reservation');
    expect(held()).toBe(0);
  });

  it('keeps a fill journaled before the intent or a contradictory rejection', () => {
    const ref = { leaseId: 'lease', id: 'one' };
    wal.append({ ...reserve, venue: 'kalshi' });
    wal.append({ ...ref, type: 'fill', ...fill });
    wal.append({ ...ref, type: 'submit_intent' });
    wal.append({ ...ref, type: 'venue_ack', accepted: false });
    wal.append({ ...ref, type: 'release' });
    expect(held()).toBe(396);
    reopen();
    expect(held()).toBe(396);
  });

  it('charges other fills at their own price', async () => {
    await (await start(10)).placeOrder({ ...order, side: 'buy' });
    session!.recordFill('one', { ...fill, price: 0.005 });
    session!.reconcileOrder('one', 400);
    expect(held()).toBe(2);
  });

  it('rejects a $990 replacement until the delayed $396 fill is reconciled', async () => {
    await (await start(990)).placeOrder(order);
    await session!.cancelOrder('v1');
    const replacement = { ...order, id: 'replacement' };
    await expect(session!.placeOrder(replacement)).rejects.toThrow('Lease cap exceeded');
    // The venue already reports 400 filled, but the feed has not delivered that fill yet.
    expect(() => session!.reconcileOrder('one', 400)).toThrow('do not match');
    reopen();
    await start(990);
    await expect(session!.placeOrder(replacement)).rejects.toThrow('Lease cap exceeded');
    session!.recordFill('one', fill);
    expect(held()).toBe(990);
    expect(() => session!.reconcileOrder('one', 0)).toThrow('do not match');
    session!.reconcileOrder('one', 400);
    session!.reconcileOrder('one', 400);
    expect(held()).toBe(396);
    await expect(session!.placeOrder({ ...replacement, size: 601 })).rejects.toThrow('cap');
    await session!.placeOrder({ ...replacement, size: 600 });
    expect(held()).toBe(990);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('refuses to reconcile unknown or unconfirmed orders and malformed sizes', async () => {
    await start(990);
    expect(() => session!.reconcileOrder('one', 0)).toThrow('Missing acknowledged order');
    request.mockRejectedValueOnce(Error('offline'));
    await expect(session!.placeOrder(order)).rejects.toThrow('unknown');
    expect(() => session!.reconcileOrder('one', 0)).toThrow('Missing acknowledged order');
    wal.append({ type: 'venue_ack', leaseId: 'lease', id: 'one', accepted: true });
    for (const bad of [-1, NaN, Infinity, 1001, null, undefined, '0'])
      expect(() => session!.reconcileOrder('one', bad as number)).toThrow('Invalid final filled');
    expect(held()).toBe(990);
  });

  it.each(['canceled', 'reconciled', 'rejected'])(
    'never reuses the ID of a %s order, across restart, compaction and leases',
    async (end) => {
      if (end === 'rejected') result = { accepted: false };
      await (await start(990)).placeOrder(order);
      if (end !== 'rejected') await session!.cancelOrder('v1');
      if (end === 'reconciled') session!.reconcileOrder('one', 0);
      const buy: DirectOrder = { ...order, side: 'buy' };
      for (const step of [() => {}, reopen, () => wal.compact(), reopen]) {
        step();
        await start(2000);
        const { lastSeq } = wal.recover();
        await expect(session!.placeOrder(buy)).rejects.toThrow('Client order ID already used');
        for (const leaseId of ['lease', 'other'])
          expect(() =>
            wal.append({ ...buy, type: 'reserve', leaseId, venue: 'kalshi', salt: 2 ** 40 }),
          ).toThrow('Client order ID already used');
        expect(wal.recover().lastSeq).toBe(lastSeq);
      }
      if (end === 'rejected') return;
      session!.recordFill('one', fill);
      if (end === 'canceled') session!.reconcileOrder('one', 400);
      expect(held()).toBe(396);
    },
  );
});

describe('Kalshi Direct opening collateral', () => {
  it.each(GOLDEN)(
    'reserves, replays and releases exactly: %s',
    async (_name, outcomeId, side, price, size, usd) => {
      const golden = { ...order, outcomeId, side, price, size };
      await expect((await start(usd - 0.0001)).placeOrder(golden)).rejects.toThrow('cap');
      expect(request).not.toHaveBeenCalled();
      session!.close();
      wal = new DirectWal(path);
      await (await start(usd)).placeOrder(golden);
      expect(held()).toBe(usd);
      wal.compact();
      session!.close();
      wal = new DirectWal(path);
      expect(held()).toBe(usd);
      wal.append({ type: 'release', leaseId: 'lease', id: 'one' });
      expect(wal.recover().reservedExposureByLease.size).toBe(0);
    },
  );

  it.each([10, 500])('rejects 1,000 YES sells at $0.01 against a $%d lease', async (slice) => {
    await expect((await start(slice)).placeOrder(order)).rejects.toThrow('cap');
    expect(engine.validateSignedBatch([order])).toMatchObject({ code: 'notional_exceeds_cap' });
    expect(wal.recover().lastSeq).toBe(0);
    expect(request).not.toHaveBeenCalled();
  });

  it('counts a held sell at its complement and frees it on rejection', async () => {
    await start(1000);
    await session!.placeOrder(order);
    const next = { ...order, id: 'two', size: 11 };
    await expect(session!.placeOrder(next)).rejects.toThrow('Lease cap exceeded');
    result = { accepted: false };
    await session!.placeOrder({ ...next, size: 10 });
    expect(held()).toBe(990);
  });

  it('keeps Polymarket sells at price times size', async () => {
    await (await start(10, 'polymarket')).placeOrder(order);
    expect(held()).toBe(10);
  });

  it('replays records without a venue at the larger leg and releases them to zero', () => {
    wal.append(reserve);
    expect(held()).toBe(990);
    wal.append({ type: 'release', leaseId: 'lease', id: 'one' });
    expect(held()).toBe(0);
  });

  it('keeps fills still queued for reporting in an older checkpoint', async () => {
    wal.close();
    const copy = { ...fill, type: 'fill' as const, leaseId: 'lease', id: 'one', seq: 3 };
    const ack = { type: 'venue_ack' as const, leaseId: 'lease', id: 'one', accepted: true };
    writeFileSync(path, legacyCheckpoint([{ ...ack, venueOrderId: 'v1', seq: 2 }, copy]));
    wal = new DirectWal(path);
    expect(held()).toBe(990);
    (await start(990)).reconcileOrder('one', 400);
    expect(held()).toBe(396);
  });

  // The first sell is 1,000 at $0.01 ($990). The buy that reused its ID holds $10.
  const ref = { leaseId: 'lease', id: 'one' };
  const ack: WalRecord = { ...ref, type: 'venue_ack', accepted: true, venueOrderId: 'v1' };
  const early: WalRecord = { ...ref, ...fill, type: 'fill', fillId: 'f0', size: 100 };
  it.each<[string, WalRecord[], number]>([
    ['canceled', [ack], 990],
    ['partly filled and canceled', [ack, early], 990],
    ['rejected', [{ ...ref, type: 'venue_ack', accepted: false }], 0],
  ])('replays an older journal that reused the ID of a %s sell', (_name, end, spent) => {
    wal.close();
    const journal: WalRecord[] = [
      reserve,
      { ...ref, type: 'submit_intent' },
      ...end,
      { ...ref, type: 'release' },
      { ...reserve, side: 'buy', salt: 2 },
      { ...ref, type: 'submit_intent' },
      { ...ack, venueOrderId: 'v2' },
    ];
    writeFileSync(path, legacyJournal(journal));
    wal = new DirectWal(path);
    expect(held()).toBe(spent + 10);
    // This delayed fill may belong to the first sell. It must not shrink that order's exposure.
    wal.append({ ...ref, ...fill, type: 'fill' });
    expect(held()).toBe(spent + 10);
    wal.reconcile('lease', 'one', 400);
    expect(held()).toBe(spent + 4);
    reopen();
    wal.compact();
    reopen();
    expect(held()).toBe(spent + 4);
  });

  it('re-sums the understated balance in an older checkpoint', () => {
    wal.close();
    writeFileSync(path, legacyCheckpoint());
    wal = new DirectWal(path);
    expect(held()).toBe(990);
    wal.append({ type: 'release', leaseId: 'lease', id: 'one' });
    expect(wal.recover().reservedExposureByLease.size).toBe(0);
  });

  it('applies the sell rule to any venue casing, through a fill before release and replay', () => {
    const ref = { leaseId: 'lease', id: 'one' };
    wal.append({ ...reserve, venue: 'KALSHI' });
    wal.append({ ...ref, type: 'submit_intent' });
    wal.append({ ...ref, ...fill, type: 'fill', price: 0.02 });
    expect(held()).toBe(990);
    reopen();
    wal.append({ ...ref, type: 'release' });
    expect(held()).toBe(396);
  });

  it('matches only the exact venue name and fails closed on a sell without a side', () => {
    const sell = { id: 'a', side: 'sell', price: 0.01, size: 1000 };
    const check = (raw: object, venue: string) =>
      validateOrderBatch([raw], { maxGrossNotional: 10, venue });
    for (const venue of ['kalshi', ' KALSHI '])
      expect(check(sell, venue)).toMatchObject({ code: 'notional_exceeds_cap' });
    for (const venue of ['kalshi2', 'not-kalshi']) expect(check(sell, venue).ok).toBe(true);
    expect(check({ ...sell, side: undefined }, 'Kalshi')).toMatchObject({ code: 'bad_side' });
  });

  it('rejects a blank or malformed venue before writing', () => {
    for (const venue of ['', ' ', null, 7])
      expect(() => wal.append({ ...reserve, venue } as never)).toThrow('Invalid WAL record');
    expect(wal.recover().lastSeq).toBe(0);
  });
});

describe('Direct per-order cap', () => {
  const buy = (usd: number, id = 'one'): DirectOrder => ({
    ...order,
    id,
    side: 'buy',
    price: 0.5,
    size: usd * 2,
  });
  const refused = { code: 'max_per_order_exceeded', retryable: false };

  it('dispatches a $100 order under a $100 cap and refuses $101', async () => {
    await start(500, 'polymarket', 100);
    await expect(session!.placeOrder(buy(101))).rejects.toMatchObject(refused);
    expect(signOrder).not.toHaveBeenCalled();
    expect(wal.recover().lastSeq).toBe(0);
    await expect(session!.placeOrder(buy(100))).resolves.toEqual(result);
    expect(request).toHaveBeenCalledTimes(1);
    await expect(session!.cancelOrder('v1')).resolves.toBe(true);
  });

  it('refuses a whole $500 batch when one order is $150', async () => {
    await start(500, 'polymarket', 100);
    const batch = [100, 100, 150, 100, 50].map((usd, i) => buy(usd, `o${i}`));
    await expect(session!.placeOrderBatch(batch)).rejects.toMatchObject(refused);
    expect(signOrder).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(wal.recover().lastSeq).toBe(0);
  });

  it('refuses a $198 Kalshi sell of 200 YES at $0.01', async () => {
    await start(500, 'kalshi', 100);
    await expect(session!.placeOrder({ ...order, size: 200 })).rejects.toMatchObject(refused);
    expect(signOrder).not.toHaveBeenCalled();
    expect(wal.recover().lastSeq).toBe(0);
  });

  it('refuses to send and frees the hold when a renewal lowers the cap during signing', async () => {
    await start(500, 'polymarket', 100);
    leaseClient.renew = async () => ({
      ...engine.getSnapshot().lease!,
      serverNowMs: now,
      maxPerOrderUsd: 50,
    });
    signOrder.mockImplementation(async () => {
      await engine.renewNow();
      return { method: 'POST', path: '/orders' };
    });
    await expect(session!.placeOrder(buy(100))).rejects.toMatchObject(refused);
    expect(request).not.toHaveBeenCalled();
    expect(held()).toBe(0);
  });
});
