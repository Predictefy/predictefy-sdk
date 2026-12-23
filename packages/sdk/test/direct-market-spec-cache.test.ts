import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import {
  exportMarketSpecKeyring,
  MarketSpecCache,
  verifyMarketExecutionSpec,
  type MarketExecutionSpecPayload,
  type MarketSpecCacheOptions,
} from '../src/direct/index.js';

const now = 1_700_000_000_000;
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const keys = new Map([['current', publicKey]]);
const payload: MarketExecutionSpecPayload = {
  version: 1,
  venue: 'venue_a',
  marketId: 'm1',
  outcomeId: 'o1',
  exchangeContract: null,
  tickSize: '0.01',
  minOrderSize: '2.50',
  feeRateBps: 12,
  negRisk: false,
  takerDelayMs: 100,
  specSeq: 7,
  issuedAtMs: now,
  expiresAtMs: now + 300_000,
  extra: { z: 'é"✓', b: true, c: null, a: 0.25 },
};

// Fixed bytes and signature from execution/test/direct-market-spec.test.ts.
const golden = Buffer.from(
  'predictefy.direct.market-spec.v1\n' +
    '{"exchangeContract":null,"expiresAtMs":1700000300000,' +
    '"extra":{"a":0.25,"b":true,"c":null,"z":"é\\"✓"},"feeRateBps":12,' +
    '"issuedAtMs":1700000000000,"marketId":"m1","minOrderSize":"2.50","negRisk":false,' +
    '"outcomeId":"o1","specSeq":7,"takerDelayMs":100,"tickSize":"0.01","venue":"venue_a","version":1}',
);
const signed = {
  kid: 'current',
  alg: 'Ed25519',
  payload,
  sig: sign(null, golden, privateKey).toString('base64url'),
};

function snapshot(overrides: Partial<MarketExecutionSpecPayload>) {
  const body = { ...payload, ...overrides };
  const fields = [...Object.keys(body), ...Object.keys(body.extra ?? {})].sort();
  const bytes = Buffer.from('predictefy.direct.market-spec.v1\n' + JSON.stringify(body, fields));
  return { ...signed, payload: body, sig: sign(null, bytes, privateKey).toString('base64url') };
}

describe('verifyMarketExecutionSpec', () => {
  it('matches the execution golden vector and a fresh signature on the exact bytes', () => {
    const pinned = createPublicKey({
      format: 'jwk',
      key: { kty: 'OKP', crv: 'Ed25519', x: '2oOH4nx-bSOIrNRQ-4r84rAKJCX9spxCLsSlC_b_WwU' },
    });
    const sig =
      't00KUOW7d-wB_GlVan1artY_QVh1ALGqYJmCHXXOTyDCGOubPB_VvSfj7wqw8u_Xm5Q9xdI4RWpJEISO9BymBw';
    expect(verifyMarketExecutionSpec({ ...signed, sig }, { current: pinned }, now)).toEqual({
      ok: true,
      payload,
    });
    expect(verifyMarketExecutionSpec(signed, keys, now)).toEqual({ ok: true, payload });
  });

  it('rejects tampering, noncanonical encoding, and the wrong key or role', () => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const alias = signed.sig.slice(0, -1) + alphabet[alphabet.indexOf(signed.sig.at(-1)!) + 1];
    expect(Buffer.from(alias, 'base64url')).toEqual(Buffer.from(signed.sig, 'base64url'));
    for (const change of [
      { sig: alias },
      { sig: signed.sig + '==' },
      { payload: { ...payload, tickSize: '0.02' } },
    ]) {
      expect(verifyMarketExecutionSpec({ ...signed, ...change }, keys, now)).toEqual({
        ok: false,
        code: 'BAD_SIGNATURE',
      });
    }
    for (const kid of ['missing', 'constructor', '__proto__']) {
      expect(verifyMarketExecutionSpec({ ...signed, kid }, {}, now)).toEqual({
        ok: false,
        code: 'UNKNOWN_KID',
      });
    }
    expect(verifyMarketExecutionSpec(signed, { current: privateKey }, now).ok).toBe(false);
  });

  it('applies skew only to issue time and enforces the exact TTL bound', () => {
    expect(verifyMarketExecutionSpec(signed, keys, now - 30_000).ok).toBe(true);
    expect(verifyMarketExecutionSpec(signed, keys, now - 30_001)).toEqual({
      ok: false,
      code: 'NOT_YET_VALID',
    });
    expect(verifyMarketExecutionSpec(signed, keys, now - 1, { maxClockSkewMs: 0 }).ok).toBe(false);
    expect(verifyMarketExecutionSpec(signed, keys, payload.expiresAtMs)).toEqual({
      ok: false,
      code: 'EXPIRED',
    });
    expect(verifyMarketExecutionSpec(snapshot({ expiresAtMs: now + 900_000 }), keys, now).ok).toBe(
      true,
    );
    expect(verifyMarketExecutionSpec(snapshot({ expiresAtMs: now + 900_001 }), keys, now).ok).toBe(
      false,
    );
  });

  it('rejects malformed plain data before signature checks and never calls getters', () => {
    const getter = jest.fn(() => payload.marketId);
    const invalid = { ok: false, code: 'INVALID_SHAPE' };
    for (const raw of [null, Array(2), { ...signed, alg: 'other' }, { ...signed, unknown: 1 }]) {
      expect(verifyMarketExecutionSpec(raw, keys, now)).toEqual(invalid);
    }
    for (const raw of [
      Object.defineProperty({ ...payload }, 'marketId', { get: getter }),
      ...[
        { marketId: ' ' },
        { specSeq: Number.MAX_VALUE },
        { feeRateBps: NaN },
        { tickSize: '1e-2' },
        { version: 2 },
        { negRisk: 0 },
        { extra: Array(2) },
        { extra: { apiKey: 'x' } },
        { extra: { a: Infinity } },
      ].map((change) => ({ ...payload, ...change })),
    ])
      expect(verifyMarketExecutionSpec({ ...signed, payload: raw }, keys, now)).toEqual(invalid);
    expect(getter).not.toHaveBeenCalled();
    expect(verifyMarketExecutionSpec(signed, keys, NaN)).toEqual(invalid);
  });
});

type NativeLoader = Exclude<MarketSpecCacheOptions['nativeVerifier'], string | undefined>;
type Addon = NonNullable<ReturnType<NativeLoader>>;

function installedAddon(): Addon | undefined {
  // Bypass Jest's workspace alias for @predictefy/* so an installed binary is visible.
  const require = process.getBuiltinModule('node:module').createRequire(import.meta.url);
  try {
    return require('@predictefy/exec-core-node') as Addon;
  } catch {
    // The binary may be absent or unsupported on this platform.
  }
}

const mockVerify: NonNullable<Addon['verifyMarketExecutionSpec']> = (json, ring, time, skew) => {
  const envelope = JSON.parse(json) as typeof signed;
  const key = createPublicKey({ key: ring[envelope.kid]!, type: 'spki', format: 'der' });
  const result = verifyMarketExecutionSpec(envelope, { [envelope.kid]: key }, time, {
    nativeVerifier: 'off',
    maxClockSkewMs: skew,
  });
  return result.ok ? { ok: true, payloadJson: JSON.stringify(result.payload) } : result;
};

describe('native market spec verification', () => {
  it('exports only Ed25519 public keys as DER for both keyring shapes', () => {
    const der = publicKey.export({ type: 'spki', format: 'der' });
    expect(exportMarketSpecKeyring(keys)).toEqual({ current: der });
    const ring = exportMarketSpecKeyring({ ['__proto__']: publicKey });
    expect(Object.hasOwn(ring, '__proto__')).toBe(true);
    expect(ring['__proto__']).toEqual(der);
    expect(() => exportMarketSpecKeyring({ current: privateKey })).toThrow(TypeError);
    expect(() =>
      exportMarketSpecKeyring({ current: generateKeyPairSync('x25519').publicKey }),
    ).toThrow(TypeError);
  });

  const installed = installedAddon();
  for (const [name, addon] of [
    ['mock', { verifyMarketExecutionSpec: mockVerify }],
    ['installed', installed],
  ] as const) {
    const run = addon?.verifyMarketExecutionSpec ? it : it.skip;
    run(`matches Node results and serialized bytes with the ${name} addon`, () => {
      const verify = jest.fn(addon!.verifyMarketExecutionSpec!);
      const options = {
        nativeVerifier: () => ({ verifyMarketExecutionSpec: verify }),
        maxClockSkewMs: 1,
      };
      const getter = jest.fn(() => 'm1');
      const otherKey = generateKeyPairSync('x25519').publicKey;
      const cases = [
        [signed, now, keys],
        [snapshot({ extra: { value: -0, large: Number.MAX_VALUE } }), now - 1, keys],
        [{ ...signed, payload: { ...payload, specSeq: 8 } }, now, keys],
        [signed, payload.expiresAtMs, keys],
        [signed, now - 2, keys],
        [{ ...signed, kid: 'missing' }, now, keys],
        [signed, now, { current: otherKey }],
        [
          {
            ...signed,
            payload: Object.defineProperty({ ...payload }, 'marketId', { get: getter }),
          },
          now,
          keys,
        ],
        [{ ...signed, payload: { ...payload, marketId: '\ud800' } }, now, keys],
        [{ ...signed, payload: { ...payload, extra: { x: '\udfff' } } }, now, keys],
        [{ ...signed, sig: '\ud800' }, now, keys],
        [{ ...signed, unsigned: 1 }, now, keys],
        [{ ...signed, payload: { ...payload, unsigned: 1 } }, now, keys],
      ] as const;
      for (const [raw, time, ring] of cases) {
        const expected = verifyMarketExecutionSpec(raw, ring, time, {
          ...options,
          nativeVerifier: 'off',
        });
        const actual = verifyMarketExecutionSpec(raw, ring, time, options);
        expect(actual).toStrictEqual(expected);
        expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
      }
      expect(getter).not.toHaveBeenCalled();
      expect(verify).toHaveBeenCalledTimes(5);
      expect(verify.mock.results).toMatchObject([
        { value: { ok: true } },
        { value: { ok: true } },
        { value: { code: 'BAD_SIGNATURE' } },
        { value: { code: 'EXPIRED' } },
        { value: { code: 'NOT_YET_VALID' } },
      ]);
    });
  }

  const withInstalledCache = installed?.MarketSpecVerifier ? it : it.skip;
  withInstalledCache('verifies and closes with the installed native class', async () => {
    const Verifier = installed!.MarketSpecVerifier!;
    const verify = jest.spyOn(Verifier.prototype, 'verify');
    const close = jest.spyOn(Verifier.prototype, 'close');
    try {
      const cache = new MarketSpecCache({
        keyring: { current: publicKey },
        fetchSpec: async () => signed,
        nowMs: () => now,
        refreshLeadMs: 0,
      });
      const result = await cache.get('venue_a', 'm1');
      expect({ ok: true, payload: result }).toStrictEqual(
        verifyMarketExecutionSpec(signed, keys, now, { nativeVerifier: 'off' }),
      );
      expect(verify).toHaveReturnedWith(expect.objectContaining({ ok: true }));
      cache.close();
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      verify.mockRestore();
      close.mockRestore();
    }
  });

  it.each(['UNKNOWN_KID', 'BAD_SIGNATURE', 'EXPIRED', 'NOT_YET_VALID', 'INVALID_SHAPE'] as const)(
    'honors native %s even when Node would accept the signature',
    (code) => {
      const result = { ok: false as const, code };
      expect(
        verifyMarketExecutionSpec(signed, keys, now, {
          nativeVerifier: () => ({ verifyMarketExecutionSpec: () => result }),
        }),
      ).toEqual(result);
    },
  );

  it('uses Node for unavailable, unsupported and throwing addons', () => {
    const fail = () => {
      throw new Error('internal');
    };
    for (const nativeVerifier of [
      () => undefined,
      () => ({}),
      fail,
      () => ({ verifyMarketExecutionSpec: fail }),
    ]) {
      expect(verifyMarketExecutionSpec(signed, keys, now, { nativeVerifier })).toEqual({
        ok: true,
        payload,
      });
      expect(
        verifyMarketExecutionSpec(signed, keys, payload.expiresAtMs, { nativeVerifier }),
      ).toEqual({
        ok: false,
        code: 'EXPIRED',
      });
    }
  });

  it('shares one native keyring, respects rotation and releases it once on close', async () => {
    const ring = new Map(keys);
    const init = jest.fn();
    const close = jest.fn();
    const verify = jest.fn(mockVerify);
    class Verifier {
      constructor(private readonly bytes: Record<string, Buffer>) {
        init(bytes);
      }
      verify(json: string, time: number, skew: number) {
        return verify(json, this.bytes, time, skew);
      }
      close = close;
    }
    const cache = new MarketSpecCache({
      keyring: ring,
      fetchSpec: async (_, marketId) => snapshot({ marketId }),
      nativeVerifier: () => ({ MarketSpecVerifier: Verifier }),
      nowMs: () => now,
      refreshLeadMs: 0,
    });
    await cache.get('venue_a', 'm1');
    await cache.get('venue_a', 'm2');
    ring.set('current', generateKeyPairSync('ed25519').publicKey);
    await expect(cache.get('venue_a', 'm3')).rejects.toThrow('BAD_SIGNATURE');
    expect(init).toHaveBeenCalledTimes(1);
    expect(verify).toHaveBeenCalledTimes(2);
    cache.close();
    cache.close();
    expect(close).toHaveBeenCalledTimes(1);
    await expect(cache.get('venue_a', 'm1')).rejects.toThrow('closed');
  });

  it('falls back on cache construction or verify errors and propagates native failures', async () => {
    class Verifier {
      verify(): never {
        throw new Error('internal');
      }
      close() {}
    }
    class Broken extends Verifier {
      constructor() {
        super();
        throw new Error('unsupported');
      }
    }
    for (const MarketSpecVerifier of [Broken, Verifier]) {
      const cache = new MarketSpecCache({
        keyring: keys,
        fetchSpec: async () => signed,
        nowMs: () => now,
        nativeVerifier: () => ({ MarketSpecVerifier }),
      });
      await expect(cache.get('venue_a', 'm1')).resolves.toEqual(payload);
      cache.close();
    }
    const cache = new MarketSpecCache({
      keyring: keys,
      fetchSpec: async () => signed,
      nowMs: () => now,
      nativeVerifier: () => ({
        MarketSpecVerifier: class {
          verify() {
            return { ok: false, code: 'INVALID_SHAPE' } as const;
          }
          close() {}
        },
      }),
    });
    await expect(cache.get('venue_a', 'm1')).rejects.toThrow('INVALID_SHAPE');
    cache.close();
  });
});

describe('MarketSpecCache', () => {
  const fetchSpec = jest.fn<MarketSpecCacheOptions['fetchSpec']>();
  let cache: MarketSpecCache;
  beforeEach(() => {
    jest.useFakeTimers({ now });
    fetchSpec.mockReset().mockResolvedValue(signed);
    cache = new MarketSpecCache({ keyring: keys, fetchSpec });
  });
  afterEach(() => {
    cache.close();
    expect(jest.getTimerCount()).toBe(0);
    jest.useRealTimers();
  });

  it('shares one fetch for 50 orders and protects cached payloads from mutation', async () => {
    const orders = await Promise.all(Array.from({ length: 50 }, () => cache.get('venue_a', 'm1')));
    expect(fetchSpec).toHaveBeenCalledTimes(1);
    expect(orders.every((order) => order === orders[0])).toBe(true);
    expect(Object.isFrozen(orders[0])).toBe(true);
    expect(Object.isFrozen(orders[0]?.extra)).toBe(true);
    expect(await cache.get('venue_a', 'm1')).toBe(orders[0]);
  });

  it('refreshes while idle, serves hits immediately, and joins the pending refresh at expiry', async () => {
    const first = await cache.get('venue_a', 'm1');
    let finish!: (result: unknown) => void;
    fetchSpec.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    await jest.advanceTimersByTimeAsync(240_000);
    expect(fetchSpec).toHaveBeenCalledTimes(2);
    expect(await cache.get('venue_a', 'm1')).toBe(first);
    await jest.advanceTimersByTimeAsync(60_000);
    const waiting = cache.get('venue_a', 'm1');
    const next = snapshot({
      issuedAtMs: Date.now(),
      expiresAtMs: Date.now() + 300_000,
      specSeq: 8,
    });
    finish(next);
    expect(await waiting).toEqual(next.payload);
    expect(await cache.get('venue_a', 'm1')).toEqual(next.payload);
    expect(fetchSpec).toHaveBeenCalledTimes(2);
  });

  it('never falls back after expiry and can recover after a failed refresh', async () => {
    await cache.get('venue_a', 'm1');
    fetchSpec.mockRejectedValue(new Error('offline'));
    await jest.advanceTimersByTimeAsync(300_000);
    await expect(cache.get('venue_a', 'm1')).rejects.toThrow('offline');
    fetchSpec.mockResolvedValueOnce(signed);
    await expect(cache.get('venue_a', 'm1')).rejects.toThrow('EXPIRED');
    fetchSpec.mockResolvedValueOnce(snapshot({ expiresAtMs: now + 600_000 }));
    await expect(cache.get('venue_a', 'm1')).resolves.toMatchObject({ marketId: 'm1' });
  });

  it('rejects wrong-market responses, separates venue IDs and evicts the least recently used', async () => {
    cache.close();
    cache = new MarketSpecCache({ keyring: keys, fetchSpec, maxEntries: 2 });
    await expect(cache.get('other', 'm1')).rejects.toThrow('mismatch');
    fetchSpec
      .mockReset()
      .mockImplementation(async (venue, marketId) => snapshot({ venue, marketId }));
    for (const [venue, id] of [
      ['a:b', 'c'],
      ['a', 'b:c'],
      ['a:b', 'c'],
      ['d', 'e'],
      ['a', 'b:c'],
    ] as const) {
      expect(await cache.get(venue, id)).toMatchObject({ venue, marketId: id });
    }
    expect(fetchSpec).toHaveBeenCalledTimes(4);
    expect(jest.getTimerCount()).toBe(2);
  });
});
