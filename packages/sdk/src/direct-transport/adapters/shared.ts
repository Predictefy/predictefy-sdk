import { createRequire } from 'node:module';
import { parseUnits } from 'ethers';
import type { DirectOrder } from '../direct-session.js';
import type { MarketExecutionSpec } from '../market-spec.js';
import type { VenueResponse } from '../warm-pool.js';
import { validId } from '../wal-state.js';

export interface PolymarketSigner {
  signOrder(record: Uint8Array, out: Uint8Array): number;
  close(): void;
}

export interface KalshiSigner {
  signRequest(
    keyId: string,
    timestampMs: number,
    method: string,
    path: string,
  ): {
    accessKey: string;
    timestamp: string;
    signature: string;
  };
  close(): void;
}

export interface PolymarketUsSigner {
  signRequest(
    timestampMs: number,
    method: string,
    path: string,
  ): {
    accessKey: string;
    timestamp: string;
    signature: string;
  };
  close(): void;
}

export interface NativeAddon {
  ABI_VERSION: number;
  RECORD_LEN: number;
  PolymarketSigner?: new (key: Uint8Array) => PolymarketSigner;
  PolymarketUsSigner?: new (
    accessKey: string,
    secretKey: string | Uint8Array,
  ) => PolymarketUsSigner;
  KalshiSigner?: new (pem: string) => KalshiSigner;
}

export function nativeAddon(): NativeAddon | undefined {
  try {
    const addon = createRequire(import.meta.url)('@predictefy/exec-core-node') as NativeAddon;
    if (addon.ABI_VERSION === 1 && addon.RECORD_LEN === 192) return addon;
  } catch {
    // The optional binary may be absent or unsupported on this platform.
  }
}

export function check(condition: unknown): asserts condition {
  if (!condition) throw Error('Invalid venue data');
}

// Four price decimals cover all supported CLOB ticks, including 0.0025.
export function priceUnits(
  order: Readonly<DirectOrder>,
  spec: MarketExecutionSpec,
  venue: string,
  salt: number,
): bigint {
  check(
    validId(order.id) &&
      validId(order.marketId) &&
      validId(order.outcomeId) &&
      (order.side === 'buy' || order.side === 'sell') &&
      Number.isSafeInteger(salt) &&
      salt >= 0 &&
      spec.version === 1 &&
      spec.venue === venue &&
      spec.marketId === order.marketId &&
      spec.outcomeId === order.outcomeId &&
      Number.isFinite(order.price) &&
      order.price > 0 &&
      order.price < 1 &&
      Number.isFinite(order.size) &&
      order.size > 0 &&
      typeof spec.tickSize === 'string' &&
      /^\d+(?:\.\d+)?$/.test(spec.tickSize),
  );
  const tick = parseUnits(spec.tickSize, 4);
  const price = parseUnits(String(order.price), 4);
  check(tick > 0n && price % tick === 0n);
  return price;
}

export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// A false acknowledgement releases the WAL reservation. Unreadable replies and
// transport errors must instead propagate as unknown outcomes.
export function receipt(response: VenueResponse): Record<string, unknown> {
  try {
    check(Number.isInteger(response.status) && response.status >= 200 && response.status < 300);
    check(Buffer.isBuffer(response.body));
    const body: unknown = JSON.parse(response.body.toString('utf8'));
    check(record(body));
    return body;
  } catch {
    throw Error('Invalid venue response');
  }
}

// Not 409: an order that gets it can already be live.
const REFUSED_HTTP: readonly number[] = [400, 401, 403, 404, 422, 425, 429];

/** Like `receipt`, but it also reads a reply whose HTTP status says that the venue refused the request. */
export function refusableReceipt(
  response: VenueResponse,
  alsoRefused: readonly number[] = [],
): { body: Record<string, unknown>; refused: boolean } {
  const refused = [...REFUSED_HTTP, ...alsoRefused].includes(response.status);
  return { body: receipt(refused ? { ...response, status: 200 } : response), refused };
}

export function quantity(value: unknown): number {
  check(typeof value === 'number' || (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value)));
  const amount = Number(value);
  check(amount >= 0 && amount <= Number.MAX_SAFE_INTEGER);
  return amount;
}
