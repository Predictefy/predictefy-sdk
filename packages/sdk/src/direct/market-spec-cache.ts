// Mirror execution/src/direct/market-spec.ts without pulling the execution service into the SDK.
import { KeyObject, verify } from 'node:crypto';

export const MARKET_EXECUTION_SPEC_VERSION = 1;
export const MARKET_EXECUTION_SPEC_DOMAIN = 'predictefy.direct.market-spec.v1\n';
export const DEFAULT_MARKET_SPEC_TTL_MS = 5 * 60 * 1_000;
export const MAX_MARKET_SPEC_TTL_MS = 15 * 60 * 1_000;

export interface MarketExecutionSpecPayload {
  version: typeof MARKET_EXECUTION_SPEC_VERSION;
  venue: string;
  marketId: string;
  outcomeId: string;
  exchangeContract: string | null;
  tickSize: string;
  minOrderSize: string;
  feeRateBps: number;
  negRisk: boolean;
  takerDelayMs: number;
  issuedAtMs: number;
  expiresAtMs: number;
  specSeq: number;
  extra?: Record<string, string | number | boolean | null>;
}

export interface SignedMarketExecutionSpec {
  payload: MarketExecutionSpecPayload;
  kid: string;
  alg: 'Ed25519';
  sig: string;
}

export type MarketSpecKeyring =
  | ReadonlyMap<string, KeyObject>
  | Readonly<Record<string, KeyObject>>;

export interface MarketSpecVerificationOptions {
  maxClockSkewMs?: number;
  /** Defaults to auto. A custom loader must supply a trusted verifier. */
  nativeVerifier?: 'auto' | 'off' | (() => NativeAddon | undefined);
}

export type MarketSpecVerification =
  | { ok: true; payload: MarketExecutionSpecPayload }
  | {
      ok: false;
      code: 'INVALID_SHAPE' | 'UNKNOWN_KID' | 'BAD_SIGNATURE' | 'EXPIRED' | 'NOT_YET_VALID';
    };

type NativeResult =
  | { ok: true; payloadJson: string }
  | Extract<MarketSpecVerification, { ok: false }>;

interface NativeVerifier {
  verify(json: string, nowMs: number, skew: number): NativeResult;
  close(): void;
}

interface NativeAddon {
  MarketSpecVerifier?: new (keys: Record<string, Buffer>) => NativeVerifier;
  verifyMarketExecutionSpec?(
    json: string,
    keys: Record<string, Buffer>,
    nowMs: number,
    skew: number,
  ): NativeResult;
}

let addon: NativeAddon | null | undefined;

function nativeAddon(
  mode: MarketSpecVerificationOptions['nativeVerifier'],
): NativeAddon | undefined {
  if (mode === 'off') return;
  if (typeof mode === 'function') return mode();
  if (addon === undefined) {
    try {
      // Keep the optional Node loader out of browser dependency graphs.
      const { createRequire } = process.getBuiltinModule('node:module');
      addon = createRequire(import.meta.url)('@predictefy/exec-core-node') as NativeAddon;
    } catch {
      // Avoid retrying a missing or unsupported binary on every verification.
      addon = null;
    }
  }
  return addon ?? undefined;
}

const PAYLOAD_FIELDS = new Set([
  'version',
  'venue',
  'marketId',
  'outcomeId',
  'exchangeContract',
  'tickSize',
  'minOrderSize',
  'feeRateBps',
  'negRisk',
  'takerDelayMs',
  'issuedAtMs',
  'expiresAtMs',
  'specSeq',
  'extra',
] satisfies (keyof MarketExecutionSpecPayload)[]);
const ENVELOPE_FIELDS = new Set(['payload', 'kid', 'alg', 'sig']);

function invalid(): never {
  throw new TypeError('Invalid market execution spec');
}

// Snapshot only own JSON data properties. Never run getters or sign a different
// value from the one returned to the client.
function fields(raw: unknown, allowed?: ReadonlySet<string>): Record<string, unknown> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) invalid();
  const proto: unknown = Object.getPrototypeOf(raw);
  if (proto !== null && proto !== Object.prototype) invalid();
  const copy: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(raw)) {
    if (typeof key !== 'string' || key === '__proto__' || (allowed && !allowed.has(key))) invalid();
    const prop = Object.getOwnPropertyDescriptor(raw, key);
    if (!prop?.enumerable || !Object.hasOwn(prop, 'value')) invalid();
    copy[key] = prop.value;
  }
  return copy;
}

function validKid(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(value);
}

function uint(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// Rust strings cannot represent unpaired UTF-16 surrogates.
function validString(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    !/-----BEGIN [A-Z ]*KEY-----/.test(value) &&
    !/[\uD800-\uDFFF]/u.test(value) &&
    !/^\s*Bearer\s+\S/i.test(value)
  );
}

function identifier(value: unknown): value is string {
  return validString(value) && value.trim().length > 0;
}

function positiveDecimal(value: unknown): value is string {
  // Check positivity in decimal, without rounding through a binary float.
  return typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value) && /[1-9]/.test(value);
}

function parseExtra(raw: unknown): NonNullable<MarketExecutionSpecPayload['extra']> {
  const extra = fields(raw);
  if (Object.keys(extra).length > 16) invalid();
  for (const [key, value] of Object.entries(extra)) {
    // Upstream metadata must not carry HTTP credentials, even under header aliases.
    if (
      !validString(key) ||
      // Match the execution lease parser and credential field list.
      /secret|passphrase|private|mnemonic|seed|password|credential|api[-_]?key|access[-_]?key/i.test(
        key,
      ) ||
      /^(?:callerAccessToken|keyId|clientId|oauthClientPair)$/i.test(key) ||
      /^(?:authorization|proxy-authorization|(?:set-)?cookie|(?:access|auth|refresh|session)[_-]?token)$/i.test(
        key,
      )
    ) {
      invalid();
    }

    if (value === null || typeof value === 'boolean' || validString(value)) continue;
    if (typeof value !== 'number' || !Number.isFinite(value)) invalid();
  }
  return extra as NonNullable<MarketExecutionSpecPayload['extra']>;
}

function parsePayload(raw: unknown): MarketExecutionSpecPayload {
  const p = fields(raw, PAYLOAD_FIELDS);
  if (
    p.version !== MARKET_EXECUTION_SPEC_VERSION ||
    !identifier(p.venue) ||
    !identifier(p.marketId) ||
    !identifier(p.outcomeId) ||
    !(p.exchangeContract === null || identifier(p.exchangeContract)) ||
    !positiveDecimal(p.tickSize) ||
    !positiveDecimal(p.minOrderSize) ||
    !uint(p.feeRateBps) ||
    p.feeRateBps > 10_000 ||
    typeof p.negRisk !== 'boolean' ||
    !uint(p.takerDelayMs) ||
    !uint(p.issuedAtMs) ||
    !uint(p.expiresAtMs) ||
    p.expiresAtMs <= p.issuedAtMs ||
    p.expiresAtMs - p.issuedAtMs > MAX_MARKET_SPEC_TTL_MS ||
    !uint(p.specSeq)
  ) {
    invalid();
  }

  const payload: MarketExecutionSpecPayload = {
    version: p.version,
    venue: p.venue,
    marketId: p.marketId,
    outcomeId: p.outcomeId,
    exchangeContract: p.exchangeContract,
    tickSize: p.tickSize,
    minOrderSize: p.minOrderSize,
    feeRateBps: p.feeRateBps,
    negRisk: p.negRisk,
    takerDelayMs: p.takerDelayMs,
    issuedAtMs: p.issuedAtMs,
    expiresAtMs: p.expiresAtMs,
    specSeq: p.specSeq,
    ...(Object.hasOwn(p, 'extra') ? { extra: parseExtra(p.extra) } : {}),
  };
  return payload;
}

// Match the SDK's canonicalJson: sort object keys by UTF-16 code unit, then
// JSON.stringify (including its array-index key ordering and number formatting).
function signingBytes(payload: MarketExecutionSpecPayload): Buffer {
  const json = JSON.stringify(payload, (_key, value: unknown) => {
    if (value === null || typeof value !== 'object') return value;
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, record[key]]),
    );
  });
  return Buffer.from(MARKET_EXECUTION_SPEC_DOMAIN + json, 'utf8');
}

function lookup(keys: MarketSpecKeyring, kid: string): KeyObject | undefined {
  if (Symbol.iterator in keys) return keys.get(kid);
  return Object.getOwnPropertyDescriptor(keys, kid)?.value;
}

function publicKey(key: unknown): KeyObject {
  if (!(key instanceof KeyObject) || key.type !== 'public' || key.asymmetricKeyType !== 'ed25519') {
    invalid();
  }
  return key;
}

function keyEntries(keys: MarketSpecKeyring): Iterable<readonly [string, KeyObject]> {
  if (Symbol.iterator in keys) return keys;
  return Object.getOwnPropertyNames(keys).map((kid) => [kid, lookup(keys, kid)!] as const);
}

/** Export RFC 8410 SPKI bytes without treating key IDs as inherited properties. */
export function exportMarketSpecKeyring(keys: MarketSpecKeyring): Record<string, Buffer> {
  const result: Record<string, Buffer> = Object.create(null);
  for (const [kid, key] of keyEntries(keys)) {
    result[kid] = publicKey(key).export({ type: 'spki', format: 'der' });
  }
  return result;
}

type NativeCheck = (
  envelope: SignedMarketExecutionSpec,
  key: KeyObject,
  nowMs: number,
  skew: number,
) => NativeResult | undefined;

export function verifyMarketExecutionSpec(
  signed: unknown,
  keyring: MarketSpecKeyring,
  nowMs: number,
  options: MarketSpecVerificationOptions = {},
): MarketSpecVerification {
  return verifySpec(signed, keyring, nowMs, options.maxClockSkewMs, (envelope, key, now, skew) =>
    nativeAddon(options.nativeVerifier)?.verifyMarketExecutionSpec?.(
      JSON.stringify(envelope),
      { [envelope.kid]: key.export({ type: 'spki', format: 'der' }) },
      now,
      skew,
    ),
  );
}

function verifySpec(
  signed: unknown,
  keyring: MarketSpecKeyring,
  nowMs: number,
  maxClockSkewMs = 30_000,
  native?: NativeCheck,
): MarketSpecVerification {
  try {
    const { payload: raw, alg, kid, sig } = fields(signed, ENVELOPE_FIELDS);
    if (
      !uint(nowMs) ||
      !uint(maxClockSkewMs) ||
      alg !== 'Ed25519' ||
      !validKid(kid) ||
      typeof sig !== 'string'
    ) {
      invalid();
    }
    const payload = parsePayload(raw);
    const key = lookup(keyring, kid);
    if (!key) return { ok: false, code: 'UNKNOWN_KID' };
    publicKey(key);

    // Reject malformed signatures (including lone surrogates) before serialization.
    if (!/^[A-Za-z0-9_-]{86}$/.test(sig)) return { ok: false, code: 'BAD_SIGNATURE' };
    if (native) {
      try {
        const result = native({ payload, alg, kid, sig }, key, nowMs, maxClockSkewMs);
        if (result?.ok === false) return { ok: false, code: result.code };
        // Return the same validated snapshot as Node, preserving key order and negative zero.
        if (result?.ok === true && typeof result.payloadJson === 'string')
          return { ok: true, payload };
      } catch {
        // Only addon errors fall through. Verification failures are returned above.
      }
    }

    // Node's decoder accepts padding, whitespace and alternate encodings.
    const bytes = Buffer.from(sig, 'base64url');
    if (
      bytes.length !== 64 ||
      bytes.toString('base64url') !== sig ||
      !verify(null, signingBytes(payload), key, bytes)
    ) {
      return { ok: false, code: 'BAD_SIGNATURE' };
    }
    if (nowMs >= payload.expiresAtMs) return { ok: false, code: 'EXPIRED' };
    if (payload.issuedAtMs - nowMs > maxClockSkewMs) return { ok: false, code: 'NOT_YET_VALID' };
    return { ok: true, payload };
  } catch {
    return { ok: false, code: 'INVALID_SHAPE' };
  }
}

export interface MarketSpecCacheOptions extends MarketSpecVerificationOptions {
  keyring: MarketSpecKeyring;
  /** Resolve one signed envelope for this market and the caller's chosen outcome. */
  fetchSpec: (venue: string, marketId: string) => Promise<unknown>;
  nowMs?: () => number;
  refreshLeadMs?: number;
  maxEntries?: number;
}

interface CacheEntry {
  payload: MarketExecutionSpecPayload;
  timer?: NodeJS.Timeout;
}

/** Use a separate cache per outcome when a venue has multiple specs for one market. */
export class MarketSpecCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<MarketExecutionSpecPayload>>();
  private readonly now: () => number;
  private readonly lead: number;
  private readonly limit: number;
  private readonly skew: number;
  private closed = false;
  private native?: { verify: NativeCheck; close: () => void };

  constructor(private readonly options: MarketSpecCacheOptions) {
    this.now = options.nowMs ?? Date.now;
    this.lead = options.refreshLeadMs ?? 60_000;
    this.limit = options.maxEntries ?? 2048;
    this.skew = options.maxClockSkewMs ?? 30_000;
    if (!uint(this.lead) || !uint(this.limit) || !this.limit || !uint(this.skew)) invalid();

    try {
      const Verifier = nativeAddon(options.nativeVerifier)?.MarketSpecVerifier;
      if (Verifier) {
        const keys = new Map(keyEntries(options.keyring));
        const verifier = new Verifier(exportMarketSpecKeyring(keys));
        this.native = {
          // A replaced key must never be verified against the old native snapshot.
          verify: (envelope, key, now, skew) =>
            keys.get(envelope.kid) === key
              ? verifier.verify(JSON.stringify(envelope), now, skew)
              : undefined,
          close: () => verifier.close(),
        };
      }
    } catch {
      // Node validates the selected key even if another key prevented native setup.
    }
  }

  async get(venue: string, marketId: string): Promise<MarketExecutionSpecPayload> {
    if (this.closed) throw new Error('Market spec cache closed');
    if (!identifier(venue) || !identifier(marketId)) invalid();
    // Both components can contain colons.
    const key = JSON.stringify([venue, marketId]);
    const entry = this.entries.get(key);
    if (entry) {
      const now = this.now();
      if (!uint(now)) invalid();
      const { payload } = entry;
      if (now < payload.expiresAtMs && payload.issuedAtMs - now <= this.skew) {
        this.entries.delete(key);
        this.entries.set(key, entry);
        if (payload.expiresAtMs - now <= this.lead) this.background(key, venue, marketId);
        return payload;
      }
      if (!this.inflight.has(key)) this.remove(key);
    }
    const fresh = await this.load(key, venue, marketId);
    const now = this.now();
    if (!uint(now) || fresh.issuedAtMs - now > this.skew) invalid();
    if (now >= fresh.expiresAtMs) throw new Error('EXPIRED');
    return fresh;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.native?.close();
    } catch {
      // A broken addon must not prevent timer cleanup.
    }
    this.native = undefined;
    for (const key of this.entries.keys()) this.remove(key);
  }

  private remove(key: string): void {
    clearTimeout(this.entries.get(key)?.timer);
    this.entries.delete(key);
  }

  private background(key: string, venue: string, marketId: string): void {
    // A failed refresh leaves the verified entry usable only until its original expiry.
    if (!this.inflight.has(key)) void this.load(key, venue, marketId).catch(() => {});
  }

  private load(key: string, venue: string, marketId: string): Promise<MarketExecutionSpecPayload> {
    const pending = this.inflight.get(key);
    if (pending) return pending;
    if (this.inflight.size >= this.limit)
      return Promise.reject(new Error('Market spec cache busy'));
    const previous = this.entries.get(key);
    const request = Promise.resolve()
      .then(() => this.options.fetchSpec(venue, marketId))
      .then((snapshot) => {
        const now = this.now();
        const result = verifySpec(
          snapshot,
          this.options.keyring,
          now,
          this.skew,
          this.native?.verify,
        );
        if (!result.ok) throw new Error(result.code);
        const { payload } = result;
        if (payload.venue !== venue || payload.marketId !== marketId) {
          throw new Error('Market spec mismatch');
        }
        if (payload.extra) Object.freeze(payload.extra);
        Object.freeze(payload);
        // Never resurrect a market evicted during an idle refresh.
        if (this.closed || (previous && !this.entries.has(key))) return payload;
        if (!previous && this.entries.size >= this.limit) {
          this.remove(this.entries.keys().next().value!);
        }
        clearTimeout(previous?.timer);
        const entry: CacheEntry = { payload };
        this.entries.set(key, entry);
        const delay = payload.expiresAtMs - now - this.lead;
        // A server may return the same near-expiry snapshot. Avoid a zero-delay loop.
        if (this.lead > 0 && delay > 0) {
          entry.timer = setTimeout(() => this.background(key, venue, marketId), delay);
          entry.timer.unref();
        }
        return payload;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, request);
    return request;
  }
}
