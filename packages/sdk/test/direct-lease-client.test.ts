import { afterEach, describe, expect, it, jest } from '@jest/globals';
import {
  DirectLeaseClient,
  MAX_LEASE_TAG,
  MAX_LEASE_TTL_SEC,
  parseStrictTimestamp,
} from '../src/direct/index.js';
import { NetworkError, PredictefyError, ValidationError } from '../src/errors.js';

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
});
