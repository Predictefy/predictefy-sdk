import { verify, type KeyObject } from 'node:crypto';
import { compareScaled, toScaledDecimal, type ScaledDecimal } from '../direct/scaled-decimal.js';
import { validId } from './wal-state.js';

export interface MarketExecutionSpec {
  version: 1;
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
  payload: MarketExecutionSpec;
  kid: string;
  alg: 'Ed25519';
  sig: string;
}

/** Local cache and independently pinned execution-service public keys. */
export interface MarketSpecProvider {
  get(venue: string, marketId: string, outcomeId: string): SignedMarketExecutionSpec | undefined;
  keysByKid: ReadonlyMap<string, KeyObject>;
}

function validExtra(extra: MarketExecutionSpec['extra']) {
  if (extra === undefined) return true;
  if (Object.prototype.toString.call(extra) !== '[object Object]') return false;
  const entries = Object.entries(extra);
  return (
    entries.length <= 16 &&
    entries.every(
      ([key, value]) =>
        key !== '__proto__' &&
        (value === null ||
          typeof value === 'string' ||
          typeof value === 'boolean' ||
          Number.isFinite(value)),
    )
  );
}

function decimal(value: string) {
  if (
    typeof value !== 'string' ||
    value.length > 512 ||
    !/^\d+(?:\.\d+)?$/.test(value) ||
    !/[1-9]/.test(value)
  )
    throw Error('Invalid decimal');
  return { units: BigInt(value.replace('.', '')), scale: value.split('.')[1]?.length ?? 0 };
}

function checkSizeAndTick(
  price: number,
  size: number,
  tick: ScaledDecimal,
  minimum: ScaledDecimal,
) {
  if (!Number.isFinite(price) || !Number.isFinite(size) || size <= 0)
    throw Error('Order outside market bounds');
  const p = toScaledDecimal(price);
  if (
    p.units <= 0n ||
    compareScaled(toScaledDecimal(size), minimum) < 0 ||
    (p.units * 10n ** BigInt(tick.scale)) % (tick.units * 10n ** BigInt(p.scale)) !== 0n
  )
    throw Error('Order outside market bounds');
}

export function verifiedSpec(
  provider: MarketSpecProvider,
  venue: string,
  order: { marketId: string; outcomeId: string; price: number; size: number },
  now: number,
) {
  let p: MarketExecutionSpec;
  let tick: ScaledDecimal;
  let minimum: ScaledDecimal;
  try {
    const { marketId, outcomeId } = order;
    const signed = structuredClone(provider.get(venue, marketId, outcomeId));
    if (
      !signed ||
      signed.alg !== 'Ed25519' ||
      typeof signed.kid !== 'string' ||
      !/^[A-Za-z0-9._-]{1,64}$/.test(signed.kid) ||
      typeof signed.sig !== 'string' ||
      !/^[A-Za-z0-9_-]{86}$/.test(signed.sig)
    )
      throw Error();
    const { sig, kid } = signed;
    p = signed.payload;
    const key = provider.keysByKid.get(kid);
    if (
      !key ||
      key.type !== 'public' ||
      key.asymmetricKeyType !== 'ed25519' ||
      p.version !== 1 ||
      !validExtra(p.extra) ||
      p.venue !== venue ||
      p.marketId !== marketId ||
      p.outcomeId !== outcomeId ||
      !(p.exchangeContract === null || validId(p.exchangeContract)) ||
      typeof p.negRisk !== 'boolean' ||
      ![now, p.specSeq, p.issuedAtMs, p.expiresAtMs, p.takerDelayMs, p.feeRateBps].every(
        (n) => Number.isSafeInteger(n) && n >= 0,
      ) ||
      p.feeRateBps > 10000 ||
      p.issuedAtMs > now ||
      p.expiresAtMs <= now ||
      p.expiresAtMs - p.issuedAtMs > 900000
    )
      throw Error();
    // Match execution/src/direct/market-spec.ts canonical signing bytes.
    const json = JSON.stringify(p, (_, v: unknown) => {
      if (!v || typeof v !== 'object') return v;
      return Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    });
    const bytes = Buffer.from('predictefy.direct.market-spec.v1\n' + json);
    const signature = Buffer.from(sig, 'base64url');
    if (signature.toString('base64url') !== sig || !verify(null, bytes, key, signature))
      throw Error();
    tick = decimal(p.tickSize);
    minimum = decimal(p.minOrderSize);
  } catch {
    throw Error('Invalid or expired market spec');
  }
  checkSizeAndTick(order.price, order.size, tick, minimum);
  return p;
}
