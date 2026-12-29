import { afterEach, describe, expect, it, jest } from '@jest/globals';
import {
  DirectEngine,
  DirectLeaseClient,
  MAX_LEASE_TAG,
  MAX_LEASE_TTL_SEC,
  parseStrictTimestamp,
  type ReconcileLeaseParams,
} from '../src/direct/index.js';
import { NetworkError, PredictefyError, ValidationError } from '../src/errors.js';
import { HttpClient } from '../src/http.js';

type RecordedCall = { url: string; method: string; headers: Record<string, string>; body: string };

const BASE_URL = 'https://exec.example.test';
const T0 = 1_760_000_000_000;
const ISO = (ms: number) => new Date(ms).toISOString();

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeFakeFetch(
  handler: (call: RecordedCall, index: number) => Response | Promise<Response>,
) {
  const calls: RecordedCall[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const call: RecordedCall = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers,
      body: typeof init?.body === 'string' ? init.body : '',
    };
    calls.push(call);
    return handler(call, calls.length - 1);
  }) as typeof fetch;
  return { fetchFn, calls };
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('DirectLeaseClient', () => {
  it('replays identical response on idempotent acquire and surfaces 422 on hash mismatch', async () => {
    const stored = new Map<string, { body: string; grant: Record<string, unknown> }>();
    const { fetchFn, calls } = makeFakeFetch((call) => {
      const key = call.headers['idempotency-key'] ?? '';
      const prev = stored.get(key);
      if (prev) {
        if (prev.body !== call.body) {
          return jsonResponse(422, {
            success: false,
            error: { code: 'idempotency_hash_mismatch', message: 'payload differs' },
          });
        }
        return jsonResponse(200, { success: true, data: prev.grant });
      }
      const grant = {
        leaseId: 'lease-001',
        leaseTag: 42,
        epoch: 1,
        expiresAt: ISO(T0 + 60_000),
        serverNowMs: T0,
      };
      stored.set(key, { body: call.body, grant });
      return jsonResponse(201, { success: true, data: grant });
    });

    const client = new DirectLeaseClient({
      baseUrl: BASE_URL,
      fetchFn,
      monotonicNow: () => 10_000,
      wallNow: () => T0,
    });
    const req = {
      venue: 'venue-alpha',
      exposureSlice: 50,
      filledSlice: 100,
      ttlSec: 60,
      idempotencyKey: 'acq-1',
    };
    const first = await client.acquire(req);
    const replay = await client.acquire(req);
    expect(replay).toEqual(first);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.headers['idempotency-key']).toBe('acq-1');

    await expect(client.acquire({ ...req, filledSlice: 200 })).rejects.toMatchObject({
      status: 422,
      code: 'idempotency_hash_mismatch',
    });
  });

  it('retries acquire exactly once on 409 lease_tag_exhausted and stops if second fails', async () => {
    const { fetchFn, calls } = makeFakeFetch((_call, i) =>
      i === 0
        ? jsonResponse(409, {
            success: false,
            error: { code: 'lease_tag_exhausted', message: 'tag collision' },
          })
        : jsonResponse(201, {
            success: true,
            data: {
              leaseId: 'lease-retry-ok',
              leaseTag: MAX_LEASE_TAG,
              epoch: 1,
              expiresAt: ISO(T0 + 60_000),
              serverNowMs: T0,
            },
          }),
    );
    const client = new DirectLeaseClient({ baseUrl: BASE_URL, fetchFn, monotonicNow: () => 500 });
    const grant = await client.acquire({
      venue: 'venue-beta',
      exposureSlice: 10,
      filledSlice: 20,
      ttlSec: 60,
      idempotencyKey: 'tag-retry-1',
    });
    expect(grant.leaseId).toBe('lease-retry-ok');
    expect(grant.leaseTag).toBe(MAX_LEASE_TAG);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.headers['idempotency-key']).toBe('tag-retry-1');
    expect(calls[1]?.headers['idempotency-key']).toBe('tag-retry-1');

    // Second 409 lease_tag_exhausted must surface after exactly 2 total attempts.
    const { fetchFn: always409, calls: failCalls } = makeFakeFetch(() =>
      jsonResponse(409, {
        success: false,
        error: { code: 'lease_tag_exhausted', message: 'no free tag' },
      }),
    );
    const client2 = new DirectLeaseClient({ baseUrl: BASE_URL, fetchFn: always409 });
    await expect(
      client2.acquire({
        venue: 'venue-beta',
        exposureSlice: 10,
        filledSlice: 20,
        ttlSec: 60,
        idempotencyKey: 'tag-retry-2',
      }),
    ).rejects.toMatchObject({ status: 409, code: 'lease_tag_exhausted' });
    expect(failCalls).toHaveLength(2);
  });

  it('tracks monotonic clock skew from serverNowMs independently of wall clock jumps', async () => {
    let mono = 1_000;
    let wall = T0;
    const { fetchFn } = makeFakeFetch(() =>
      jsonResponse(200, {
        success: true,
        data: {
          leaseId: 'lease-clock',
          leaseTag: 7,
          epoch: 1,
          expiresAt: ISO(T0 + 60_000),
          serverNowMs: T0 + 2_000, // server is 2s ahead of local wall
        },
      }),
    );
    const client = new DirectLeaseClient({
      baseUrl: BASE_URL,
      fetchFn,
      monotonicNow: () => mono,
      wallNow: () => wall,
    });
    expect(client.estimateServerNowMs()).toBeUndefined();
    await client.acquire({
      venue: 'venue-a',
      exposureSlice: 5,
      filledSlice: 10,
      ttlSec: 60,
      idempotencyKey: 'clock-1',
    });
    expect(client.getClockSkewMs()).toBe(2_000);
    mono += 10_000;
    wall -= 30_000; // simulated backward NTP jump
    expect(client.estimateServerNowMs()).toBe(T0 + 12_000);
    expect(client.getClockSkewMs()).toBe(42_000);
  });

  it('validates renew and reconcile boundaries, including terminal restingOrders=0 rule', async () => {
    const { fetchFn } = makeFakeFetch((call) => {
      if (call.url.endsWith('/renew')) {
        return jsonResponse(200, {
          success: true,
          data: {
            leaseId: 'lease-1',
            epoch: 1,
            expiresAt: ISO(T0 + 90_000),
            serverNowMs: T0 + 15_000,
          },
        });
      }
      return jsonResponse(200, {
        success: true,
        data: {
          leaseId: 'lease-1',
          status: 'released',
          restingOrders: 1, // invalid terminal claim from broken server
          realizedNotional: 10,
          reconciledAt: ISO(T0 + 20_000),
        },
      });
    });
    const client = new DirectLeaseClient({ baseUrl: BASE_URL, fetchFn, monotonicNow: () => 0 });
    const renewed = await client.renew({ leaseId: 'lease-1', epoch: 1, idempotencyKey: 'ren-1' });
    expect(renewed.expiresAtMs).toBe(T0 + 90_000);

    await expect(
      client.reconcile({
        leaseId: 'lease-1',
        restingOrders: 1,
        realizedNotional: 10,
        evidence: { orderIds: ['o-1'] },
        idempotencyKey: 'rec-1',
      }),
    ).rejects.toBeInstanceOf(NetworkError);
  });

  it.each<[string, Record<string, unknown>]>([
    ['null params', null as unknown as Record<string, unknown>],
    [
      'blank venue',
      { venue: '   ', exposureSlice: 1, filledSlice: 2, ttlSec: 60, idempotencyKey: 'k' },
    ],
    [
      'blank idempotency key',
      { venue: 'v', exposureSlice: 1, filledSlice: 2, ttlSec: 60, idempotencyKey: ' ' },
    ],
    [
      'NaN exposureSlice',
      { venue: 'v', exposureSlice: NaN, filledSlice: 2, ttlSec: 60, idempotencyKey: 'k' },
    ],
    [
      '1e308 filledSlice',
      { venue: 'v', exposureSlice: 1, filledSlice: 1e308, ttlSec: 60, idempotencyKey: 'k' },
    ],
    [
      'negative exposureSlice',
      { venue: 'v', exposureSlice: -0.01, filledSlice: 2, ttlSec: 60, idempotencyKey: 'k' },
    ],
    [
      'negative filledSlice',
      { venue: 'v', exposureSlice: 0, filledSlice: -5, ttlSec: 60, idempotencyKey: 'k' },
    ],
    [
      'exposureSlice > filledSlice',
      { venue: 'v', exposureSlice: 10.01, filledSlice: 10, ttlSec: 60, idempotencyKey: 'k' },
    ],
    [
      'ttlSec > 3600',
      {
        venue: 'v',
        exposureSlice: 1,
        filledSlice: 2,
        ttlSec: MAX_LEASE_TTL_SEC + 1,
        idempotencyKey: 'k',
      },
    ],
    [
      'ttlSec = 0',
      { venue: 'v', exposureSlice: 1, filledSlice: 2, ttlSec: 0, idempotencyKey: 'k' },
    ],
    [
      'fractional ttlSec',
      { venue: 'v', exposureSlice: 1, filledSlice: 2, ttlSec: 30.5, idempotencyKey: 'k' },
    ],
  ])('rejects invalid acquire input (%s) before calling fetch', async (_label, payload) => {
    const { fetchFn, calls } = makeFakeFetch(() => jsonResponse(200, { success: true, data: {} }));
    const client = new DirectLeaseClient({ baseUrl: BASE_URL, fetchFn });
    await expect(client.acquire(payload as never)).rejects.toBeInstanceOf(ValidationError);
    expect(calls).toHaveLength(0);
  });

  it('rejects malformed timestamps, sparse arrays, throwing getters, and out-of-range tags', async () => {
    for (const bad of ['not-a-date', 'abc 5', '2026-02-31T00:00:00Z', '', null, NaN, 1e308, -1]) {
      expect(parseStrictTimestamp(bad)).toBeUndefined();
    }
    expect(parseStrictTimestamp('2026-12-14T18:30:00.000Z')?.ms).toBeGreaterThan(0);

    const { fetchFn, calls } = makeFakeFetch(() =>
      jsonResponse(200, {
        success: true,
        data: {
          leaseId: 'lease-bad',
          leaseTag: MAX_LEASE_TAG + 1,
          epoch: 1,
          expiresAt: ISO(T0 + 60_000),
          serverNowMs: T0,
        },
      }),
    );
    const client = new DirectLeaseClient({ baseUrl: BASE_URL, fetchFn });
    await expect(
      client.acquire({
        venue: 'v',
        exposureSlice: 1,
        filledSlice: 2,
        ttlSec: 60,
        idempotencyKey: 'k-tag',
      }),
    ).rejects.toBeInstanceOf(NetworkError);
    expect(calls).toHaveLength(1);

    const sparse: unknown[] = ['ok'];
    sparse.length = 3; // sparse holes
    await expect(
      client.reconcile({
        leaseId: 'lease-1',
        restingOrders: 0,
        realizedNotional: 0,
        evidence: { ids: sparse },
        idempotencyKey: 'rec-sparse',
      }),
    ).rejects.toBeInstanceOf(ValidationError);

    const hostile = {
      get venue() {
        throw new Error('hostile-getter');
      },
    };
    await expect(client.acquire(hostile as never)).rejects.toBeInstanceOf(ValidationError);
  });

  it('never leaks caller private keys, secrets, or passphrases in body, headers, errors, or logs', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const { fetchFn, calls } = makeFakeFetch(() =>
      jsonResponse(200, {
        success: true,
        data: {
          leaseId: 'lease-safe',
          leaseTag: 3,
          epoch: 1,
          expiresAt: ISO(T0 + 60_000),
          serverNowMs: T0,
        },
      }),
    );
    const client = new DirectLeaseClient({ baseUrl: BASE_URL, fetchFn });

    const secrets = [
      '0xdeadbeefcafebabe1234567890abcdef',
      'caller-l2-api-secret-xyz',
      'ultra-secret-passphrase-999',
    ];
    for (const [field, secret] of [
      ['privateKey', secrets[0]],
      ['apiSecret', secrets[1]],
      ['passphrase', secrets[2]],
    ] as const) {
      let caught: unknown;
      try {
        await client.acquire({
          venue: 'venue-x',
          exposureSlice: 10,
          filledSlice: 20,
          ttlSec: 60,
          idempotencyKey: 'k-sec',
          [field]: secret,
        } as never);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ValidationError);
      const serialized = JSON.stringify(caught) + String((caught as Error).message);
      for (const s of secrets) expect(serialized).not.toContain(s);
    }

    // Also reject nested secret keys inside reconcile evidence.
    await expect(
      client.reconcile({
        leaseId: 'lease-safe',
        restingOrders: 0,
        realizedNotional: 0,
        evidence: { nested: { passphrase: secrets[2] } },
        idempotencyKey: 'rec-sec',
      }),
    ).rejects.toBeInstanceOf(ValidationError);

    expect(calls).toHaveLength(0);

    // Clean acquire must send strictly allowlisted body and zero caller secrets.
    await client.acquire({
      venue: 'venue-x',
      exposureSlice: 10,
      filledSlice: 20,
      ttlSec: 60,
      idempotencyKey: 'k-clean',
    });
    expect(calls).toHaveLength(1);
    const wire = JSON.stringify(calls);
    for (const s of secrets) expect(wire).not.toContain(s);
    expect(JSON.parse(calls[0]!.body)).toEqual({
      venue: 'venue-x',
      exposureSlice: 10,
      filledSlice: 20,
      ttlSec: 60,
    });
    expect(logSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errSpy).not.toHaveBeenCalled();
    expect(PredictefyError).toBeDefined();
  });

  it('never moves server clock anchor backward on idempotent replay and rejects expiresAt > serverNowMs + MAX_LEASE_TTL_SEC', async () => {
    let mono = 0;
    let mode: 'grant' | 'too_long' = 'grant';
    const { fetchFn } = makeFakeFetch(() => {
      if (mode === 'too_long') {
        return jsonResponse(200, {
          success: true,
          data: {
            leaseId: 'lease-over-ttl',
            leaseTag: 10,
            epoch: 1,
            expiresAt: ISO(T0 + MAX_LEASE_TTL_SEC * 1_000 + 1),
            serverNowMs: T0,
          },
        });
      }
      // Idempotent replay always returns the original grant verbatim (serverNowMs=T0, expiresAt=T0+60s).
      return jsonResponse(200, {
        success: true,
        data: {
          leaseId: 'lease-replay-clock',
          leaseTag: 11,
          epoch: 1,
          expiresAt: ISO(T0 + 60_000),
          serverNowMs: T0,
        },
      });
    });

    const client = new DirectLeaseClient({
      baseUrl: BASE_URL,
      fetchFn,
      monotonicNow: () => mono,
      wallNow: () => T0 + mono,
    });
    const req = {
      venue: 'venue-alpha',
      exposureSlice: 10,
      filledSlice: 50,
      ttlSec: 60,
      idempotencyKey: 'replay-mono-1',
    };

    // Acquire at t=0 -> anchor offset is T0.
    await client.acquire(req);
    expect(client.estimateServerNowMs()).toBe(T0);

    // Advance monotonic clock to t=40s and replay acquire returning serverNowMs=T0.
    mono = 40_000;
    await client.acquire(req);
    // Anchor must NOT move backward: estimated server time remains T0 + 40_000, not T0.
    expect(client.estimateServerNowMs()).toBe(T0 + 40_000);

    // Reject expiresAt beyond serverNowMs + MAX_LEASE_TTL_SEC * 1000 (3600s) without poisoning anchor.
    mode = 'too_long';
    mono = 45_000;
    await expect(client.acquire({ ...req, idempotencyKey: 'over-ttl-1' })).rejects.toBeInstanceOf(
      NetworkError,
    );
    expect(client.estimateServerNowMs()).toBe(T0 + 45_000);
  });

  describe('execution server contract parity', () => {
    // A stub transport can carry NaN and undefined, which a JSON body cannot.
    const clientFor = (data: unknown) => {
      const http = new HttpClient({ baseUrl: BASE_URL });
      jest.spyOn(http, 'request').mockResolvedValue({ success: true, data });
      return new DirectLeaseClient({ http, monotonicNow: () => 0 });
    };
    const GRANT = {
      leaseId: 'lease-cap',
      leaseTag: 9,
      epoch: 1,
      expiresAt: ISO(T0 + 60_000),
      serverNowMs: T0,
    };
    const acquire = (data: unknown) =>
      clientFor(data).acquire({
        venue: 'venue-a',
        exposureSlice: 5,
        filledSlice: 10,
        ttlSec: 60,
        idempotencyKey: 'cap-1',
      });

    // Exact reply of POST /v1/exec/leases/:id/reconcile (packages/execution/src/leases/routes.ts).
    const LEASE_ID = '7b0c5c1e-3f0a-4c56-9a53-0d9f3a1f2b44';
    const LIVE = {
      leaseId: LEASE_ID,
      leaseTag: 9,
      epoch: 1,
      expiresAt: ISO(T0 + 60_000),
      serverNowMs: T0 + 5_000,
      status: 'closed',
    };
    const request = {
      leaseId: LEASE_ID,
      restingOrders: 0,
      realizedNotional: 12.5,
      evidence: { orderIds: ['o-1'] },
      idempotencyKey: 'rec-live',
    };
    const reconcile = (
      data: unknown,
      over: Partial<ReconcileLeaseParams> & { apiSecret?: string } = {},
    ) => clientFor(data).reconcile({ ...request, ...over });

    it('preserves maxPerOrderUsd on acquire and renew', async () => {
      const data = { ...GRANT, maxPerOrderUsd: 250.5 };
      expect((await acquire(data)).maxPerOrderUsd).toBe(250.5);
      const renewed = await clientFor(data).renew({
        leaseId: GRANT.leaseId,
        epoch: 1,
        idempotencyKey: 'cap-renew',
      });
      expect(renewed.maxPerOrderUsd).toBe(250.5);
    });

    it.each([
      ['absent', GRANT],
      ['undefined', { ...GRANT, maxPerOrderUsd: undefined }],
    ])('omits the maxPerOrderUsd key when the server value is %s', async (_label, data) => {
      expect(await acquire(data)).not.toHaveProperty('maxPerOrderUsd');
    });

    it.each([null, 0, -1, NaN, Infinity, 1e308, '250', true, {}, [250]])(
      'rejects malformed maxPerOrderUsd %p',
      async (maxPerOrderUsd) => {
        await expect(acquire({ ...GRANT, maxPerOrderUsd })).rejects.toMatchObject({
          code: 'INVALID_RESPONSE',
        });
      },
    );

    it.each(['closed', 'released'])('accepts the live %s reconcile reply', async (status) => {
      expect(await reconcile({ ...LIVE, status })).toEqual({
        leaseId: LEASE_ID,
        status,
        restingOrders: 0,
        realizedNotional: 12.5,
        reconciledAt: ISO(T0 + 5_000),
        reconciledAtMs: T0 + 5_000,
        serverNowMs: T0 + 5_000,
      });
    });

    it.each(['reconciledAt', 'releasedAt', 'closedAt'])(
      'prefers an explicit %s over serverNowMs',
      async (field) => {
        const res = await reconcile({ ...LIVE, [field]: ISO(T0 + 4_000) });
        expect(res.reconciledAtMs).toBe(T0 + 4_000);
        expect(res.reconciledAt).toBe(ISO(T0 + 4_000));
      },
    );

    it.each<[string, Record<string, unknown>]>([
      ['negative restingOrders', { restingOrders: -1 }],
      ['null restingOrders', { restingOrders: null }],
      ['terminal restingOrders above 0', { restingOrders: 1 }],
      ['NaN realizedNotional', { realizedNotional: NaN }],
      ['null realizedNotional', { realizedNotional: null }],
      ['string realizedNotional', { realizedNotional: '12.5' }],
      ['unknown status', { status: 'done' }],
      ['another leaseId', { leaseId: 'lease-other' }],
      ['malformed reconciledAt', { reconciledAt: 'soon' }],
      ['null reconciledAt', { reconciledAt: null }],
      ['malformed releasedAt', { releasedAt: '2026-02-31T00:00:00Z' }],
      ['malformed closedAt behind a valid reconciledAt', { reconciledAt: ISO(T0), closedAt: -1 }],
      ['malformed serverNowMs', { serverNowMs: 'now' }],
      ['no reconcile time at all', { serverNowMs: undefined }],
      ['non-terminal status with omitted counts', { status: 'quarantined' }],
    ])('rejects a reconcile reply with %s', async (_label, patch) => {
      await expect(reconcile({ ...LIVE, ...patch })).rejects.toMatchObject({
        code: 'INVALID_RESPONSE',
      });
    });

    const BAD_METADATA: [string, Record<string, unknown>][] = [
      ['epoch 0', { epoch: 0 }],
      ['fractional epoch', { epoch: 1.5 }],
      ['null epoch', { epoch: null }],
      ['negative leaseTag', { leaseTag: -1 }],
      ['leaseTag above the maximum', { leaseTag: MAX_LEASE_TAG + 1 }],
      ['null leaseTag', { leaseTag: null }],
      ['malformed expiresAt', { expiresAt: 'bad' }],
      ['null expiresAt', { expiresAt: null }],
    ];
    const LEGACY = {
      leaseId: LEASE_ID,
      status: 'closed',
      restingOrders: 0,
      realizedNotional: 7,
      reconciledAt: ISO(T0 + 4_000),
    };

    it.each<[string, Record<string, unknown>]>([
      ...BAD_METADATA,
      ['no epoch', { epoch: undefined }],
      ['no leaseTag', { leaseTag: undefined }],
    ])('rejects a compact reconcile reply with %s', async (_label, patch) => {
      const client = clientFor({ ...LIVE, ...patch });
      await expect(client.reconcile(request)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
      // A rejected reply must not set the server clock.
      expect(client.estimateServerNowMs()).toBeUndefined();
    });

    it.each(BAD_METADATA)('rejects a full reconcile reply with %s', async (_label, patch) => {
      await expect(reconcile({ ...LEGACY, ...patch })).rejects.toMatchObject({
        code: 'INVALID_RESPONSE',
      });
    });

    const OTHER_LEASE: [string, Record<string, unknown>][] = [
      ['another epoch', { epoch: 2 }],
      ['another leaseTag', { leaseTag: 10 }],
    ];
    const replies = OTHER_LEASE.flatMap(([label, patch]) => [
      { label: `a compact reply with ${label}`, reply: { ...LIVE, ...patch } },
      { label: `a full reply with ${label}`, reply: { ...LEGACY, ...patch } },
    ]);

    it.each(replies)('rejects $label when the caller names the held lease', async ({ reply }) => {
      const client = clientFor({ ...reply, serverNowMs: T0 + 5_000 });
      await expect(client.reconcile({ ...request, epoch: 1, leaseTag: 9 })).rejects.toMatchObject({
        code: 'INVALID_RESPONSE',
      });
      expect(client.estimateServerNowMs()).toBeUndefined();
    });

    it.each(replies)('keeps the engine reservation on $label', async ({ reply }) => {
      const answers: unknown[] = [{ ...GRANT, leaseId: LEASE_ID }, reply, LIVE];
      const { fetchFn, calls } = makeFakeFetch((_call, index) =>
        jsonResponse(200, { success: true, data: answers[index] }),
      );
      const leaseClient = new DirectLeaseClient({
        baseUrl: BASE_URL,
        fetchFn,
        monotonicNow: () => 0,
      });
      const engine = new DirectEngine({ leaseClient, accountId: 'acct-1' });
      await engine.acquire({
        venue: 'venue-a',
        exposureSlice: 5,
        filledSlice: 10,
        ttlSec: 60,
        idempotencyKey: 'held-1',
      });
      const { leaseId: _leaseId, ...params } = request;
      await expect(engine.reconcile(params)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
      expect(engine.getSnapshot()).toMatchObject({
        status: 'quarantined',
        lease: { leaseId: LEASE_ID, epoch: 1, leaseTag: 9 },
        reservedNotional: 5,
      });
      // The matching reply still releases it. The server accepts no lease identity in the body.
      await engine.reconcile(params);
      expect(engine.getSnapshot()).toMatchObject({ status: 'reconciled', reservedNotional: 0 });
      expect(Object.keys(JSON.parse(calls[2]!.body)).sort()).toEqual([
        'evidence',
        'realizedNotional',
        'restingOrders',
      ]);
      engine.dispose();
    });

    it.each([
      ['epoch 0', { epoch: 0 }],
      ['NaN epoch', { epoch: NaN }],
      ['negative leaseTag', { leaseTag: -1 }],
      ['leaseTag above the maximum', { leaseTag: MAX_LEASE_TAG + 1 }],
    ])('rejects a reconcile request with %s', async (_label, over) => {
      await expect(reconcile(LIVE, over)).rejects.toBeInstanceOf(ValidationError);
    });

    it('accepts a compact reply without expiresAt', async () => {
      const res = await reconcile({ ...LIVE, expiresAt: undefined });
      expect(res.reconciledAtMs).toBe(T0 + 5_000);
    });

    it('accepts legacy replies that carry no lease metadata', async () => {
      expect(await reconcile(LEGACY)).toEqual({ ...LEGACY, reconciledAtMs: T0 + 4_000 });
      const open = { ...LEGACY, status: 'quarantined', restingOrders: 2, reconciledAt: undefined };
      expect(await reconcile(open)).toMatchObject({ status: 'quarantined', reconciledAt: null });
    });

    it('rejects a terminal reply that omits restingOrders when the caller reported some', async () => {
      await expect(reconcile(LIVE, { restingOrders: 2 })).rejects.toMatchObject({
        code: 'INVALID_RESPONSE',
      });
    });

    it('rejects secret keys in the request and never surfaces one from the reply', async () => {
      await expect(reconcile(LIVE, { apiSecret: 'x' })).rejects.toBeInstanceOf(ValidationError);
      await expect(reconcile(LIVE, { evidence: { privateKey: 'x' } })).rejects.toBeInstanceOf(
        ValidationError,
      );
      const res = await reconcile({ ...LIVE, apiSecret: 'leaked-value' });
      expect(JSON.stringify(res)).not.toContain('leaked-value');
    });
  });
});
