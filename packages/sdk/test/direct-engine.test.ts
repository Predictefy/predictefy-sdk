import { afterEach, describe, expect, it, jest } from '@jest/globals';
import {
  CANCEL_CHUNK_SIZE,
  computeOrderSalt,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DirectEngine,
  DirectLeaseClient,
  MAX_BATCH_ORDERS,
  MAX_LEASE_TAG,
  MAX_SEQ32,
  type KillSwitchState,
} from '../src/direct/index.js';
import { PredictefyError, ValidationError } from '../src/errors.js';

const BASE_URL = 'https://exec.example.test';
const T0 = 1_760_000_000_000;
const ISO = (ms: number) => new Date(ms).toISOString();
const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('DirectEngine', () => {
  it('runs 15s off-hot-path heartbeat and clears all timers cleanly on dispose()', async () => {
    jest.useFakeTimers();
    let mono = 0;
    let renewCalls = 0;
    const fetchFn = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/v1/exec/leases')) {
        return jsonResponse(201, {
          success: true,
          data: {
            leaseId: 'lease-hb',
            leaseTag: 5,
            epoch: 1,
            expiresAt: ISO(T0 + 60_000),
            serverNowMs: T0,
          },
        });
      }
      if (url.endsWith('/renew')) {
        renewCalls += 1;
        return jsonResponse(200, {
          success: true,
          data: {
            leaseId: 'lease-hb',
            epoch: 1,
            expiresAt: ISO(T0 + mono + 60_000),
            serverNowMs: T0 + mono,
          },
        });
      }
      return jsonResponse(404, { success: false, error: { code: 'NOT_FOUND', message: '404' } });
    }) as typeof fetch;

    const client = new DirectLeaseClient({
      baseUrl: BASE_URL,
      fetchFn,
      monotonicNow: () => mono,
      wallNow: () => T0 + mono,
    });
    const engine = new DirectEngine({ leaseClient: client, accountId: 'acct-1' });
    await engine.acquire({
      venue: 'venue-1',
      exposureSlice: 25,
      filledSlice: 100,
      ttlSec: 60,
      idempotencyKey: 'hb-acq',
    });
    expect(jest.getTimerCount()).toBe(1);

    mono += DEFAULT_HEARTBEAT_INTERVAL_MS;
    await jest.advanceTimersByTimeAsync(DEFAULT_HEARTBEAT_INTERVAL_MS);
    expect(renewCalls).toBe(1);

    mono += DEFAULT_HEARTBEAT_INTERVAL_MS;
    await jest.advanceTimersByTimeAsync(DEFAULT_HEARTBEAT_INTERVAL_MS);
    expect(renewCalls).toBe(2);

    engine.dispose();
    expect(jest.getTimerCount()).toBe(0);
    await expect(engine.renewNow()).rejects.toBeInstanceOf(ValidationError);
  });

  it('self-quarantines on 2s clock skew at expiresAt - 5s, blocks place, refuses renew, allows cancel', async () => {
    jest.useFakeTimers();
    let mono = 10_000;
    let wall = T0;
    let fetchCalls = 0;
    const fetchFn = (async () => {
      fetchCalls += 1;
      return jsonResponse(201, {
        success: true,
        data: {
          leaseId: 'lease-skew',
          leaseTag: 12,
          epoch: 1,
          // Lease expires at T0 + 60_000, while server clock is already at T0 + 2_000 (2s skew).
          // Effective TTL on server is 58s, so expiresAt - 5s is reached after 53s monotonic time!
          expiresAt: ISO(T0 + 60_000),
          serverNowMs: T0 + 2_000,
        },
      });
    }) as typeof fetch;

    const client = new DirectLeaseClient({
      baseUrl: BASE_URL,
      fetchFn,
      monotonicNow: () => mono,
      wallNow: () => wall,
    });
    const quarantinedReasons: string[] = [];
    const engine = new DirectEngine({
      leaseClient: client,
      accountId: 'acct-1',
      heartbeatIntervalMs: 120_000, // keep heartbeat quiet so we test pure clock guard
      onQuarantine: (r) => quarantinedReasons.push(r),
    });
    await engine.acquire({
      venue: 'venue-1',
      exposureSlice: 40,
      filledSlice: 100,
      ttlSec: 60,
      idempotencyKey: 'skew-acq',
    });
    expect(client.getClockSkewMs()).toBe(2_000);

    // At +52_999ms monotonic: server time is T0 + 54_999 <= T0 + 55_000 (still active).
    mono += 52_999;
    wall += 52_999;
    expect(engine.isQuarantined()).toBe(false);
    expect(
      engine.evaluateIntent({
        intent: 'place',
        accountId: 'acct-1',
        venue: 'venue-1',
        marketId: 'm1',
      }),
    ).toEqual({ allow: true, code: 'ok' });

    // At +53_001ms monotonic: local wall is T0 + 53_001 (would falsely look safe without skew!),
    // but server time is T0 + 55_001 > expiresAt - 5_000 -> immediate self-quarantine!
    mono += 2;
    wall += 2;
    expect(engine.isQuarantined()).toBe(true);
    expect(quarantinedReasons).toEqual(['expiry_imminent']);

    // Place is blocked via EX-04 evaluateKillSwitch with code lease_quarantined.
    expect(
      engine.evaluateIntent({
        intent: 'place',
        accountId: 'acct-1',
        venue: 'venue-1',
        marketId: 'm1',
      }),
    ).toEqual({ allow: false, code: 'lease_quarantined' });

    // Cancel stays allowed even under quarantine, walError, AND global trading halt!
    const worstState: KillSwitchState = {
      halts: [{ scope: 'global', halted: true }],
      breakers: { feedStaleMs: 99_999, walError: true, leaseQuarantined: true },
    };
    expect(
      engine.evaluateIntent(
        { intent: 'cancel', accountId: 'acct-1', venue: 'venue-1', marketId: 'm1' },
        worstState,
      ),
    ).toEqual({ allow: true, code: 'cancel_exempt' });

    // Future renew is refused without hitting the network.
    const callsBefore = fetchCalls;
    await expect(engine.renewNow()).rejects.toMatchObject({
      status: 409,
      code: 'lease_quarantined',
    });
    expect(fetchCalls).toBe(callsBefore);
    engine.dispose();
  });

  it('self-quarantines on 409 lease_epoch_stale / lease_not_active and refuses further renew', async () => {
    let renewAttempts = 0;
    const fetchFn = (async (input: string | URL | Request) => {
      if (String(input).endsWith('/v1/exec/leases')) {
        return jsonResponse(201, {
          success: true,
          data: {
            leaseId: 'lease-stale',
            leaseTag: 9,
            epoch: 1,
            expiresAt: ISO(T0 + 60_000),
            serverNowMs: T0,
          },
        });
      }
      renewAttempts += 1;
      return jsonResponse(409, {
        success: false,
        error: { code: 'lease_epoch_stale', message: 'epoch stale' },
      });
    }) as typeof fetch;

    const client = new DirectLeaseClient({ baseUrl: BASE_URL, fetchFn, monotonicNow: () => 0 });
    const engine = new DirectEngine({ leaseClient: client, accountId: 'acct-1' });
    await engine.acquire({
      venue: 'venue-1',
      exposureSlice: 10,
      filledSlice: 50,
      ttlSec: 60,
      idempotencyKey: 'stale-acq',
    });

    await expect(engine.renewNow()).rejects.toMatchObject({
      status: 409,
      code: 'lease_epoch_stale',
    });
    expect(engine.isQuarantined()).toBe(true);
    expect(engine.getSnapshot().quarantineReason).toBe('lease_epoch_stale');
    expect(renewAttempts).toBe(1);

    // Renew after quarantine is refused locally (zero extra network calls).
    await expect(engine.renewNow()).rejects.toMatchObject({
      status: 409,
      code: 'lease_quarantined',
    });
    expect(renewAttempts).toBe(1);
    engine.dispose();
  });

  it('allocates unique monotonic 53-bit-safe salts and fails closed on seq32 exhaustion', async () => {
    expect(computeOrderSalt(MAX_LEASE_TAG, MAX_SEQ32)).toBe(Number.MAX_SAFE_INTEGER);
    expect(() => computeOrderSalt(MAX_LEASE_TAG + 1, 0)).toThrow(ValidationError);
    expect(() => computeOrderSalt(0, MAX_SEQ32 + 1)).toThrow(ValidationError);

    const fetchFn = (async () =>
      jsonResponse(201, {
        success: true,
        data: {
          leaseId: 'lease-salt',
          leaseTag: MAX_LEASE_TAG,
          epoch: 1,
          expiresAt: ISO(T0 + 60_000),
          serverNowMs: T0,
        },
      })) as typeof fetch;
    const client = new DirectLeaseClient({ baseUrl: BASE_URL, fetchFn, monotonicNow: () => 0 });
    const engine = new DirectEngine({
      leaseClient: client,
      accountId: 'acct-1',
      initialSeq32: MAX_SEQ32 - 1,
    });
    await engine.acquire({
      venue: 'venue-1',
      exposureSlice: 5,
      filledSlice: 10,
      ttlSec: 60,
      idempotencyKey: 'salt-acq',
    });

    const s1 = engine.allocateSalt();
    const s2 = engine.allocateSalt();
    expect(s1).toBe(Number.MAX_SAFE_INTEGER - 1);
    expect(s2).toBe(Number.MAX_SAFE_INTEGER);
    expect(s2).toBeGreaterThan(s1);
    expect(Number.isSafeInteger(s2)).toBe(true);

    // Exhausted seq32 fails closed and self-quarantines.
    expect(() => engine.allocateSalt()).toThrow(PredictefyError);
    expect(engine.isQuarantined()).toBe(true);
    expect(engine.getSnapshot().quarantineReason).toBe('salt_exhausted');
    engine.dispose();
  });

  it('chunks scoped cancels by 20 under halt/walError/quarantine, rejects bad scopes, and caps batches at 15', async () => {
    const fetchFn = (async () =>
      jsonResponse(201, {
        success: true,
        data: {
          leaseId: 'lease-cancel',
          leaseTag: 2,
          epoch: 1,
          expiresAt: ISO(T0 + 60_000),
          serverNowMs: T0,
        },
      })) as typeof fetch;
    const client = new DirectLeaseClient({ baseUrl: BASE_URL, fetchFn, monotonicNow: () => 0 });
    const engine = new DirectEngine({ leaseClient: client, accountId: 'acct-1' });
    await engine.acquire({
      venue: 'venue-1',
      exposureSlice: 10,
      filledSlice: 100,
      ttlSec: 60,
      idempotencyKey: 'cancel-acq',
    });

    // Signed order batch cap = MAX_BATCH_ORDERS (15) with exact ScaledDecimal math.
    expect(MAX_BATCH_ORDERS).toBe(15);
    const okOrders = Array.from({ length: 15 }, (_, i) => ({ id: `s-${i}`, size: 1, price: 0.5 }));
    expect(engine.validateSignedBatch(okOrders).ok).toBe(true);
    expect(
      engine.validateSignedBatch([...okOrders, { id: 's-15', size: 1, price: 0.5 }]),
    ).toMatchObject({ ok: false, code: 'too_many' });
    expect(
      engine.validateSignedBatch([{ id: 'exact', size: 3, price: 0.1 }], { maxGrossNotional: 0.3 }),
    ).toEqual({ ok: true, ids: ['exact'], grossNotional: 0.3 });

    const rows = [
      ...Array.from({ length: 45 }, (_, i) => ({
        executionId: uuid(45 - i),
        accountId: 'acct-1',
        venue: 'venue-1',
        marketId: 'mkt-1',
        leaseId: 'lease-cancel',
      })),
      {
        executionId: uuid(99),
        accountId: 'acct-other',
        venue: 'venue-1',
        marketId: 'mkt-1',
        leaseId: 'lease-cancel',
      },
    ];
    const dispatched: string[][] = [];
    const haltedAndWalErr: KillSwitchState = {
      halts: [{ scope: 'global', halted: true }],
      breakers: { feedStaleMs: 50_000, walError: true, leaseQuarantined: true },
    };
    const res = await engine.quarantineAndCancelAll(
      rows,
      { accountId: 'acct-1', venue: 'venue-1', marketId: 'mkt-1', leaseId: 'lease-cancel' },
      (chunk) => {
        dispatched.push([...chunk]);
      },
      'manual',
      haltedAndWalErr,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('unreachable');
    expect(res.matched).toBe(45);
    expect(res.skipped).toBe(1);
    expect(res.dispatchedChunks).toBe(3);
    expect(dispatched.map((c) => c.length)).toEqual([CANCEL_CHUNK_SIZE, CANCEL_CHUNK_SIZE, 5]);
    expect(dispatched.flat()).not.toContain(uuid(99));

    // Blank / unknown scope keys fail closed with zero dispatches.
    for (const badScope of [
      null,
      { accountId: ' ', venue: 'venue-1' },
      { accountId: 'acct-1', venue: '' },
      { accountId: 'acct-1', venue: 'venue-1', marketId: '' },
      { accountId: 'acct-1', venue: 'venue-1', leaseId: ' ' },
      { accountId: 'acct-1', venue: 'venue-1', market_id: 'mkt-1' },
    ]) {
      const calls: string[][] = [];
      const out = await engine.cancelScoped(rows, badScope, (c) => {
        calls.push([...c]);
      });
      expect(out).toEqual({ ok: false, code: 'bad_scope' });
      expect(calls).toHaveLength(0);
    }
    engine.dispose();
  });

  it('never releases local reserved state on restingOrders=1 and releases only on clean restingOrders=0', async () => {
    let stage: 'resting' | 'clean' = 'resting';
    const fetchFn = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/v1/exec/leases')) {
        return jsonResponse(201, {
          success: true,
          data: {
            leaseId: 'lease-rec',
            leaseTag: 4,
            epoch: 1,
            expiresAt: ISO(T0 + 60_000),
            serverNowMs: T0,
          },
        });
      }
      if (stage === 'resting') {
        return jsonResponse(200, {
          success: true,
          data: {
            leaseId: 'lease-rec',
            status: 'quarantined',
            restingOrders: 1,
            realizedNotional: 12.5,
            reconciledAt: null,
          },
        });
      }
      return jsonResponse(200, {
        success: true,
        data: {
          leaseId: 'lease-rec',
          status: 'released',
          restingOrders: 0,
          realizedNotional: 12.5,
          reconciledAt: ISO(T0 + 30_000),
          serverNowMs: T0 + 30_000,
        },
      });
    }) as typeof fetch;

    const client = new DirectLeaseClient({ baseUrl: BASE_URL, fetchFn, monotonicNow: () => 0 });
    const engine = new DirectEngine({ leaseClient: client, accountId: 'acct-1' });
    await engine.acquire({
      venue: 'venue-1',
      exposureSlice: 75,
      filledSlice: 100,
      ttlSec: 60,
      idempotencyKey: 'rec-acq',
    });

    // restingOrders=1 must reject and preserve reserved notional (75).
    await expect(
      engine.reconcile({
        restingOrders: 1,
        realizedNotional: 12.5,
        evidence: { openOrderIds: ['v-1'] },
        idempotencyKey: 'rec-try-1',
      }),
    ).rejects.toMatchObject({ status: 409, code: 'lease_reconcile_incomplete' });
    expect(engine.getSnapshot().reservedNotional).toBe(75);
    expect(engine.isQuarantined()).toBe(true);

    // Clean restingOrders=0 + terminal released status drops local reserved notional to 0.
    stage = 'clean';
    const done = await engine.reconcile({
      restingOrders: 0,
      realizedNotional: 12.5,
      evidence: { openOrderIds: [] },
      idempotencyKey: 'rec-try-2',
    });
    expect(done.status).toBe('released');
    expect(engine.getSnapshot().status).toBe('reconciled');
    expect(engine.getSnapshot().reservedNotional).toBe(0);
    expect(engine.getSnapshot().realizedNotional).toBe(12.5);
    engine.dispose();
  });

  it('self-quarantines at real T0+55s even after a t=40s idempotent replay with stale serverNowMs=T0', async () => {
    let mono = 0;
    const storedGrant = {
      leaseId: 'lease-replay',
      leaseTag: 6,
      epoch: 1,
      expiresAt: ISO(T0 + 60_000),
      serverNowMs: T0,
    };
    const fetchFn = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/v1/exec/leases')) {
        return jsonResponse(200, { success: true, data: storedGrant });
      }
      // Idempotent renew replay carrying original T0 serverNowMs and original expiresAt.
      return jsonResponse(200, {
        success: true,
        data: {
          leaseId: 'lease-replay',
          epoch: 1,
          expiresAt: ISO(T0 + 60_000),
          serverNowMs: T0,
        },
      });
    }) as typeof fetch;

    const client = new DirectLeaseClient({
      baseUrl: BASE_URL,
      fetchFn,
      monotonicNow: () => mono,
      wallNow: () => T0 + mono,
    });
    const req = {
      venue: 'venue-1',
      exposureSlice: 20,
      filledSlice: 100,
      ttlSec: 60,
      idempotencyKey: 'replay-k',
    };

    // Initial acquire at t=0 anchors server clock at T0.
    await client.acquire(req);

    // At t=40s, engine acquires via idempotent replay carrying serverNowMs=T0, expiresAt=T0+60s.
    mono = 40_000;
    const engine = new DirectEngine({
      leaseClient: client,
      accountId: 'acct-1',
      heartbeatIntervalMs: 120_000,
    });
    await engine.acquire(req);
    expect(client.estimateServerNowMs()).toBe(T0 + 40_000);
    expect(engine.isQuarantined()).toBe(false);

    // Even an idempotent renew replay with serverNowMs=T0 must not push expiry out.
    await engine.renewNow('renew-replay-k');
    expect(client.estimateServerNowMs()).toBe(T0 + 40_000);

    // At real T0 + 54_999ms, still active.
    mono = 54_999;
    expect(engine.isQuarantined()).toBe(false);

    // At real T0 + 55_000ms (expiresAt - 5s), engine MUST self-quarantine (not wait until T0 + 95s!).
    mono = 55_000;
    expect(engine.isQuarantined()).toBe(true);
    expect(engine.getSnapshot().quarantineReason).toBe('expiry_imminent');
    expect(
      engine.evaluateIntent({ intent: 'place', accountId: 'acct-1', venue: 'venue-1' }),
    ).toEqual({ allow: false, code: 'lease_quarantined' });
    expect(() => engine.allocateSalt()).toThrow(PredictefyError);
    engine.dispose();
  });

  it('quarantines and stops heartbeat before reconcile HTTP and ignores caller params.leaseId override', async () => {
    jest.useFakeTimers();
    let reconcileUrl = '';
    let resolveReconcile!: (res: Response) => void;
    let renewCalls = 0;

    const fetchFn = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/v1/exec/leases')) {
        return jsonResponse(201, {
          success: true,
          data: {
            leaseId: 'lease-held',
            leaseTag: 8,
            epoch: 1,
            expiresAt: ISO(T0 + 60_000),
            serverNowMs: T0,
          },
        });
      }
      if (url.endsWith('/renew')) {
        renewCalls += 1;
        return jsonResponse(200, {
          success: true,
          data: {
            leaseId: 'lease-held',
            epoch: 1,
            expiresAt: ISO(T0 + 90_000),
            serverNowMs: T0 + 15_000,
          },
        });
      }
      reconcileUrl = url;
      return new Promise<Response>((resolve) => {
        resolveReconcile = resolve;
      });
    }) as typeof fetch;

    const client = new DirectLeaseClient({ baseUrl: BASE_URL, fetchFn, monotonicNow: () => 0 });
    const engine = new DirectEngine({ leaseClient: client, accountId: 'acct-1' });
    await engine.acquire({
      venue: 'venue-1',
      exposureSlice: 50,
      filledSlice: 100,
      ttlSec: 60,
      idempotencyKey: 'rec-race-acq',
    });
    expect(jest.getTimerCount()).toBe(1);

    // Start reconcile with an injected runtime params.leaseId attempting to override held leaseId.
    const reconcilePromise = engine.reconcile({
      leaseId: 'attacker-other-lease',
      restingOrders: 0,
      realizedNotional: 5,
      evidence: { openOrderIds: [] },
      idempotencyKey: 'rec-race-1',
    } as never);

    // Before HTTP resolves: engine MUST already be quarantined with heartbeat stopped.
    expect(engine.isQuarantined()).toBe(true);
    expect(engine.getSnapshot().quarantineReason).toBe('reconciling');
    expect(jest.getTimerCount()).toBe(0);
    expect(
      engine.evaluateIntent({ intent: 'place', accountId: 'acct-1', venue: 'venue-1' }),
    ).toEqual({ allow: false, code: 'lease_quarantined' });
    expect(() => engine.allocateSalt()).toThrow(PredictefyError);
    await expect(engine.renewNow()).rejects.toMatchObject({
      status: 409,
      code: 'lease_quarantined',
    });
    expect(engine.validateSignedBatch([{ id: 'o-1', size: 1, price: 1 }])).toEqual({
      ok: false,
      code: 'lease_quarantined',
    });
    // Cancel stays exempt while reconciling.
    expect(
      engine.evaluateIntent({ intent: 'cancel', accountId: 'acct-1', venue: 'venue-1' }),
    ).toEqual({ allow: true, code: 'cancel_exempt' });

    await jest.advanceTimersByTimeAsync(DEFAULT_HEARTBEAT_INTERVAL_MS * 2);
    expect(renewCalls).toBe(0);

    // Held leaseId MUST win over caller params.leaseId.
    expect(reconcileUrl).toBe(`${BASE_URL}/v1/exec/leases/lease-held/reconcile`);

    resolveReconcile(
      jsonResponse(200, {
        success: true,
        data: {
          leaseId: 'lease-held',
          status: 'released',
          restingOrders: 0,
          realizedNotional: 5,
          reconciledAt: ISO(T0 + 10_000),
          serverNowMs: T0 + 10_000,
        },
      }),
    );
    const done = await reconcilePromise;
    expect(done.leaseId).toBe('lease-held');
    expect(engine.getSnapshot().status).toBe('reconciled');
    expect(engine.getSnapshot().reservedNotional).toBe(0);
    engine.dispose();
  });

  it('continues dispatching remaining cancel chunks on failure and returns structured partial_failure', async () => {
    const fetchFn = (async () =>
      jsonResponse(201, {
        success: true,
        data: {
          leaseId: 'lease-partial-cancel',
          leaseTag: 3,
          epoch: 1,
          expiresAt: ISO(T0 + 60_000),
          serverNowMs: T0,
        },
      })) as typeof fetch;
    const client = new DirectLeaseClient({ baseUrl: BASE_URL, fetchFn, monotonicNow: () => 0 });
    const engine = new DirectEngine({ leaseClient: client, accountId: 'acct-1' });
    await engine.acquire({
      venue: 'venue-1',
      exposureSlice: 20,
      filledSlice: 100,
      ttlSec: 60,
      idempotencyKey: 'partial-cancel-acq',
    });

    const rows = Array.from({ length: 45 }, (_, i) => ({
      executionId: uuid(i + 1),
      accountId: 'acct-1',
      venue: 'venue-1',
      marketId: 'mkt-1',
      leaseId: 'lease-partial-cancel',
    }));

    const attempted: number[] = [];
    const err0 = new Error('chunk-0-sync-boom');
    const err2 = new Error('chunk-2-async-503');
    let callIdx = 0;

    const res = await engine.cancelScoped(
      rows,
      { accountId: 'acct-1', venue: 'venue-1', marketId: 'mkt-1' },
      (chunk) => {
        const idx = callIdx++;
        attempted.push(chunk.length);
        if (idx === 0) throw err0;
        if (idx === 2) return Promise.reject(err2);
        return Promise.resolve();
      },
    );

    // All 3 chunks MUST be attempted even though chunk 0 threw synchronously.
    expect(attempted).toEqual([CANCEL_CHUNK_SIZE, CANCEL_CHUNK_SIZE, 5]);
    expect(res.ok).toBe(false);
    if (res.ok || res.code !== 'partial_failure') throw new Error('expected partial_failure');
    expect(res.matched).toBe(45);
    expect(res.dispatchedChunks).toBe(1);
    expect(res.succeededChunks).toHaveLength(1);
    expect(res.succeededChunks[0]).toHaveLength(CANCEL_CHUNK_SIZE);
    expect(res.failedChunks).toHaveLength(2);
    expect(res.failedChunks[0]).toMatchObject({ chunkIndex: 0, error: err0 });
    expect(res.failedChunks[0]!.ids).toHaveLength(CANCEL_CHUNK_SIZE);
    expect(res.failedChunks[1]).toMatchObject({ chunkIndex: 2, error: err2 });
    expect(res.failedChunks[1]!.ids).toHaveLength(5);
    engine.dispose();
  });

  it('enforces accountId and venue ownership in evaluateIntent and cancelScoped', async () => {
    const fetchFn = (async () =>
      jsonResponse(201, {
        success: true,
        data: {
          leaseId: 'lease-own',
          leaseTag: 7,
          epoch: 1,
          expiresAt: ISO(T0 + 60_000),
          serverNowMs: T0,
        },
      })) as typeof fetch;
    const client = new DirectLeaseClient({ baseUrl: BASE_URL, fetchFn, monotonicNow: () => 0 });
    const engine = new DirectEngine({ leaseClient: client, accountId: 'acct-1' });
    await engine.acquire({
      venue: 'venue-1',
      exposureSlice: 20,
      filledSlice: 100,
      ttlSec: 60,
      idempotencyKey: 'own-acq',
    });

    // Mismatched accountId or venue must be rejected for BOTH place and cancel.
    for (const intent of ['place', 'cancel'] as const) {
      expect(engine.evaluateIntent({ intent, accountId: 'acct-other', venue: 'venue-1' })).toEqual({
        allow: false,
        code: 'bad_request',
      });
      expect(engine.evaluateIntent({ intent, accountId: 'acct-1', venue: 'venue-other' })).toEqual({
        allow: false,
        code: 'bad_request',
      });
    }

    const rows = [
      { executionId: uuid(1), accountId: 'acct-other', venue: 'venue-1', marketId: 'm1' },
      { executionId: uuid(2), accountId: 'acct-1', venue: 'venue-other', marketId: 'm1' },
    ];
    let dispatches = 0;
    const wrongAcct = await engine.cancelScoped(
      rows,
      { accountId: 'acct-other', venue: 'venue-1' },
      () => {
        dispatches += 1;
      },
    );
    const wrongVenue = await engine.cancelScoped(
      rows,
      { accountId: 'acct-1', venue: 'venue-other' },
      () => {
        dispatches += 1;
      },
    );
    expect(wrongAcct).toEqual({ ok: false, code: 'bad_scope' });
    expect(wrongVenue).toEqual({ ok: false, code: 'bad_scope' });
    expect(dispatches).toBe(0);
    engine.dispose();
  });

  it('rejects concurrent acquire() calls without orphaning leases and releases lock on failure', async () => {
    let fetchCalls = 0;
    let resolveFirst!: (res: Response) => void;
    const fetchFn = (async () => {
      fetchCalls += 1;
      if (fetchCalls === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return jsonResponse(201, {
        success: true,
        data: {
          leaseId: 'lease-second',
          leaseTag: 15,
          epoch: 1,
          expiresAt: ISO(T0 + 60_000),
          serverNowMs: T0,
        },
      });
    }) as typeof fetch;

    const client = new DirectLeaseClient({ baseUrl: BASE_URL, fetchFn, monotonicNow: () => 0 });
    const engine = new DirectEngine({ leaseClient: client, accountId: 'acct-1' });
    const req = {
      venue: 'venue-1',
      exposureSlice: 15,
      filledSlice: 50,
      ttlSec: 60,
      idempotencyKey: 'conc-1',
    };

    const p1 = engine.acquire(req);
    await expect(engine.acquire({ ...req, idempotencyKey: 'conc-2' })).rejects.toMatchObject({
      status: 409,
      code: 'lease_acquire_in_progress',
    });
    expect(fetchCalls).toBe(1);

    // Fail the first acquire and confirm lock is released for a subsequent retry.
    resolveFirst(
      jsonResponse(503, { success: false, error: { code: 'UNAVAILABLE', message: 'down' } }),
    );
    await expect(p1).rejects.toBeInstanceOf(PredictefyError);
    expect(engine.getSnapshot().lease).toBeNull();

    const lease = await engine.acquire({ ...req, idempotencyKey: 'conc-3' });
    expect(lease.leaseId).toBe('lease-second');
    expect(fetchCalls).toBe(2);
    engine.dispose();
  });

  it('caps validateSignedBatch by exposureSlice (not filledSlice) and fails closed when missing or quarantined', async () => {
    const fetchFn = (async () =>
      jsonResponse(201, {
        success: true,
        data: {
          leaseId: 'lease-batch',
          leaseTag: 14,
          epoch: 1,
          expiresAt: ISO(T0 + 60_000),
          serverNowMs: T0,
        },
      })) as typeof fetch;
    const client = new DirectLeaseClient({ baseUrl: BASE_URL, fetchFn, monotonicNow: () => 0 });
    const engine = new DirectEngine({ leaseClient: client, accountId: 'acct-1' });

    // Missing lease -> fails closed.
    expect(engine.validateSignedBatch([{ id: 'o-1', size: 1, price: 1 }])).toEqual({
      ok: false,
      code: 'lease_quarantined',
    });

    await engine.acquire({
      venue: 'venue-1',
      exposureSlice: 10,
      filledSlice: 100,
      ttlSec: 60,
      idempotencyKey: 'batch-acq',
    });

    // Exactly exposureSlice (10) passes; above exposureSlice (10.01) fails even though filledSlice is 100.
    expect(engine.validateSignedBatch([{ id: 'o-ok', size: 20, price: 0.5 }])).toEqual({
      ok: true,
      ids: ['o-ok'],
      grossNotional: 10,
    });
    expect(engine.validateSignedBatch([{ id: 'o-hi', size: 10.01, price: 1 }])).toEqual({
      ok: false,
      code: 'notional_exceeds_cap',
      index: 0,
    });
    // Caller cannot raise maxGrossNotional above exposureSlice, and malformed bounds fail closed.
    expect(
      engine.validateSignedBatch([{ id: 'o-1', size: 1, price: 1 }], { maxGrossNotional: 50 }),
    ).toEqual({ ok: false, code: 'bad_bounds' });
    expect(engine.validateSignedBatch([{ id: 'o-1', size: 1, price: 1 }], null as never)).toEqual({
      ok: false,
      code: 'bad_bounds',
    });

    // Quarantined lease -> fails closed even for a tiny batch.
    await engine.quarantineAndCancelAll([], { accountId: 'acct-1', venue: 'venue-1' }, () => {});
    expect(engine.validateSignedBatch([{ id: 'o-tiny', size: 1, price: 0.1 }])).toEqual({
      ok: false,
      code: 'lease_quarantined',
    });
    engine.dispose();
  });
});
