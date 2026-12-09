import { randomUUID } from 'node:crypto';
import { types } from 'node:util';
import { SDK_VERSION } from './version.js';
import type { SdkVolumeReporter } from './volume-reporter.js';

// 2026-12-06: Same product-token rule as the gateway CLIENT_AGENT parser, so a spoofed or
// malformed User-Agent can never become an arbitrary sdk.name.
const CLIENT_AGENT = /^predictefy-(sdk|mcp|cli|python)\/[0-9A-Za-z][0-9A-Za-z.+-]{0,31}(?=\s|$)/;

/** Maps a client User-Agent to its observation sdk.name, defaulting to `predictefy-sdk`. */
export function sdkObservationNameFromUserAgent(userAgent?: string): string {
  const match = typeof userAgent === 'string' ? CLIENT_AGENT.exec(userAgent) : null;
  return match ? `predictefy-${match[1]}` : 'predictefy-sdk';
}

// Minimal reporter doubles may omit sdkName, so the default name stays the fallback.
function reporterSdkName(reporter: SdkVolumeReporter): string {
  return typeof reporter.sdkName === 'string' && reporter.sdkName
    ? reporter.sdkName
    : 'predictefy-sdk';
}

/** 2026-11-08: Closed alias statuses. An unavailable reason pairs with a null alias. */
export const SDK_VOLUME_ACCOUNT_STATUSES = Object.freeze([
  'verifiable',
  'self_reported',
  'unavailable:alias_refused_malformed',
  'unavailable:alias_refused_unknown_venue',
  'unavailable:alias_refused_tenant_mismatch',
  'unavailable:alias_rate_limited',
  'unavailable:alias_service_unreachable',
] as const);
export type SdkVolumeAccountStatus = (typeof SDK_VOLUME_ACCOUNT_STATUSES)[number];

/** SDK-owned wire contract, derived from sdk-volume-contract.md and the reads intake. */
export interface SdkVolumeAmount {
  value: string;
  unit: string;
  asset: string | null;
  network: string | null;
  scale: number | null;
}
export interface SdkVolumeFee {
  componentId: string;
  category: 'venue_fee' | 'builder_fee' | 'rebate' | 'network_cost';
  amount: SdkVolumeAmount;
  includedIn: string | null;
}
export interface SdkVolumeReportedAmounts {
  quantity: SdkVolumeAmount | null;
  price: SdkVolumeAmount | null;
  consideration: SdkVolumeAmount | null;
  fees: SdkVolumeFee[];
  metricFamily: 'cash' | 'perpetual' | 'fixed_odds';
  stake: SdkVolumeAmount | null;
  liability: SdkVolumeAmount | null;
  side: 'buy' | 'sell' | 'back' | 'lay' | 'unknown';
  role: 'maker' | 'taker' | 'unknown';
}
/** 2026-11-08: submitted intent, kept separate from executed amounts. */
export interface SdkVolumePlacedAmounts {
  orderId: string;
  quantity: SdkVolumeAmount | null;
  limitPrice: SdkVolumeAmount | null;
  side: 'buy' | 'sell' | 'back' | 'lay' | 'unknown';
  orderType: 'limit' | 'market' | 'unknown';
  timeInForce?: string | null;
}
interface ObservationFields {
  kind: 'sdk_observation';
  eventId: string;
  sdk: { name: string; language: 'typescript' | 'python'; version: string };
  namespace: {
    venueId: string;
    environment: string;
    productId: string;
    protocolVersion: string;
    deploymentId: string | null;
  };
  // 2026-11-08: Null only with an unavailable status; a refusal never drops the report.
  accountAlias: string | null;
  accountStatus: SdkVolumeAccountStatus;
  instrumentId: string | null;
  outcomeId: string | null;
  references: { orderId: string | null; fillId: string | null; transactionId: string | null };
  reportedAt: string;
  orderState:
    | 'accepted'
    | 'open'
    | 'partially_filled'
    | 'filled'
    | 'cancelled'
    | 'rejected'
    | 'unknown';
}
export type SdkVolumeObservation = ObservationFields &
  (
    | {
        eventKind: 'order_reference';
        reportedAmounts?: never;
        placedAmounts?: SdkVolumePlacedAmounts;
      }
    | {
        eventKind: 'observed_fill';
        reportedAmounts: SdkVolumeReportedAmounts;
        placedAmounts?: never;
      }
  );

export const SDK_VOLUME_LIMITS = Object.freeze({
  observationBytes: 4096,
  fees: 16,
  batchItems: 100,
  batchBytes: 256 * 1024,
});

type Shape =
  | { pattern: RegExp; max: number }
  | { choices: readonly string[] }
  | { fields: Record<string, Shape>; optional?: readonly string[] }
  | { items: Shape; maxItems: number }
  | { integer: true }
  | { nullable: Shape };

const id: Shape = { pattern: /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/, max: 128 };
const nullable = (shape: Shape): Shape => ({ nullable: shape });
const choices = (...values: string[]): Shape => ({ choices: values });
const object = (fields: Record<string, Shape>, optional?: string[]): Shape => ({
  fields,
  optional,
});
const amount = object({
  value: { pattern: /^(?!-0(?:\.0+)?$)-?(0|[1-9][0-9]*)(\.[0-9]+)?$/, max: 256 },
  unit: id,
  asset: nullable(id),
  network: nullable(id),
  scale: nullable({ integer: true }),
});
const reportedAmounts = object({
  quantity: nullable(amount),
  price: nullable(amount),
  consideration: nullable(amount),
  fees: {
    items: object({
      componentId: id,
      category: choices('venue_fee', 'builder_fee', 'rebate', 'network_cost'),
      amount,
      includedIn: nullable(id),
    }),
    maxItems: SDK_VOLUME_LIMITS.fees,
  },
  metricFamily: choices('cash', 'perpetual', 'fixed_odds'),
  stake: nullable(amount),
  liability: nullable(amount),
  side: choices('buy', 'sell', 'back', 'lay', 'unknown'),
  role: choices('maker', 'taker', 'unknown'),
});
// 2026-11-08: Mirrors the merged placed amendment: no fees, execution price, or consideration.
const placedAmounts = object(
  {
    orderId: id,
    quantity: nullable(amount),
    limitPrice: nullable(amount),
    side: choices('buy', 'sell', 'back', 'lay', 'unknown'),
    orderType: choices('limit', 'market', 'unknown'),
    timeInForce: nullable(id),
  },
  ['timeInForce'],
);
// Field rules intentionally mirror the frozen intake. The reads parity test detects drift.
const REPORTED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const observationShape = object(
  {
    kind: choices('sdk_observation'),
    eventId: id,
    sdk: object({ name: id, language: choices('typescript', 'python'), version: id }),
    eventKind: choices('order_reference', 'observed_fill'),
    namespace: object({
      venueId: id,
      environment: id,
      productId: id,
      protocolVersion: id,
      deploymentId: nullable(id),
    }),
    accountAlias: nullable({ pattern: /^acct_[a-f0-9]{32}$/, max: 37 }),
    accountStatus: choices(...SDK_VOLUME_ACCOUNT_STATUSES),
    instrumentId: nullable(id),
    outcomeId: nullable(id),
    references: object({
      orderId: nullable(id),
      fillId: nullable(id),
      transactionId: nullable({ pattern: /^0x[a-fA-F0-9]{64}$/, max: 66 }),
    }),
    reportedAt: { pattern: REPORTED_AT, max: 128 },
    reportedAmounts,
    placedAmounts,
    orderState: choices(
      'accepted',
      'open',
      'partially_filled',
      'filled',
      'cancelled',
      'rejected',
      'unknown',
    ),
  },
  ['reportedAmounts', 'placedAmounts'],
);

function snapshot(value: unknown, shape: Shape): unknown {
  // Proxy reflection can execute arbitrary caller code, even without reading getters.
  if (types.isProxy(value)) throw 0;
  if ('nullable' in shape) return value === null ? null : snapshot(value, shape.nullable);
  if ('pattern' in shape) {
    if (
      typeof value !== 'string' ||
      value.length > shape.max ||
      shape.pattern.exec(value)?.[0] !== value
    )
      throw 0;
    return value;
  }
  if ('choices' in shape) {
    if (typeof value !== 'string' || !shape.choices.includes(value)) throw 0;
    return value;
  }
  if ('integer' in shape) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw 0;
    return value;
  }
  if ('items' in shape) {
    if (!Array.isArray(value) || value.length > shape.maxItems) throw 0;
    if (Reflect.ownKeys(value).length !== value.length + 1) throw 0;
    return Array.from({ length: value.length }, (_, i) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
      if (!descriptor || !('value' in descriptor)) throw 0;
      return snapshot(descriptor.value, shape.items);
    });
  }
  if (!value || typeof value !== 'object') throw 0;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && Object.getPrototypeOf(prototype) !== null) throw 0;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (
    Reflect.ownKeys(value).some(
      (key) => typeof key !== 'string' || !Object.hasOwn(shape.fields, key),
    )
  )
    throw 0;
  const out: Record<string, unknown> = Object.create(null);
  for (const [key, child] of Object.entries(shape.fields)) {
    const descriptor = descriptors[key];
    if (!descriptor && shape.optional?.includes(key)) continue;
    if (!descriptor || !('value' in descriptor)) throw 0;
    out[key] = snapshot(descriptor.value, child);
  }
  return out;
}

/** Returns a detached, validated allowlist snapshot, or undefined. Never throws. */
export function buildSdkVolumeObservation(
  input: SdkVolumeObservation,
): SdkVolumeObservation | undefined {
  try {
    const out = snapshot(input, observationShape) as SdkVolumeObservation;
    // 2026-11-08: The alias and status are one pair; validate the cross-field rule.
    if ((out.accountAlias === null) !== out.accountStatus.startsWith('unavailable:')) return;
    if ((out.eventKind === 'observed_fill') !== Object.hasOwn(out, 'reportedAmounts')) return;
    if (Object.hasOwn(out, 'placedAmounts')) {
      // Submitted intent belongs to order references and must name its own venue order id.
      if (out.eventKind !== 'order_reference') return;
      const placed = out.placedAmounts;
      if (!placed || placed.orderId !== out.references.orderId) return;
      // A market marker carries no limit price.
      if (placed.orderType === 'market' && placed.limitPrice !== null) return;
    }
    if (Buffer.byteLength(JSON.stringify(out)) > SDK_VOLUME_LIMITS.observationBytes) return;
    return out;
  } catch {
    return undefined;
  }
}

const DECIMAL_AMOUNT = /^(?!-0(?:\.0+)?$)-?(0|[1-9][0-9]*)(\.[0-9]+)?$/;

/** 2026-11-08: Exact decimal amount for placed intent. Null when missing or unusable. */
export function sdkVolumeAmount(
  value: number | string | null | undefined,
  unit: string,
  asset: string | null = null,
  network: string | null = null,
): SdkVolumeAmount | null {
  if (value === null || value === undefined) return null;
  const text = typeof value === 'string' ? value.trim() : String(value);
  // Submitted quantities and prices are non-negative; the general amount shape is not.
  if (text.startsWith('-') || !DECIMAL_AMOUNT.test(text)) return null;
  return { value: text, unit, asset, network, scale: null };
}

export interface SdkVolumePlacedOrder {
  /** Normalized venue key, for example `polymarket` or `kalshi`. */
  venueId: string;
  /** Predictefy-issued account alias (`acct_` plus 32 hexadecimal characters). */
  accountAlias: string;
  instrumentId: string | null;
  outcomeId: string | null;
  /** Venue order id returned after the venue accepted the order. */
  orderId: string;
  quantity: SdkVolumeAmount | null;
  limitPrice: SdkVolumeAmount | null;
  side: 'buy' | 'sell' | 'back' | 'lay' | 'unknown';
  orderType: 'limit' | 'market' | 'unknown';
  timeInForce?: string | null;
  environment?: string;
  productId?: string;
  protocolVersion?: string;
  reportedAt?: string;
}

// 2026-11-08: One placed count per venue order id in this process, including caller retries.
const reportedPlacedOrders = new Set<string>();

/**
 * Reports one accepted venue order as submitted intent. Synchronous and never throwing, so
 * reporting cannot change a trade request or its result. It does nothing without a reporter
 * or a Predictefy-issued account alias.
 */
export function reportPlacedOrder(
  reporter: SdkVolumeReporter | undefined,
  order: SdkVolumePlacedOrder,
): void {
  try {
    if (!reporter || !order.accountAlias || !order.orderId) return;
    const key = `${order.venueId}\u0000${order.accountAlias}\u0000${order.orderId}`;
    if (reportedPlacedOrders.has(key)) return;
    const observation: SdkVolumeObservation = {
      kind: 'sdk_observation',
      eventId: randomUUID(),
      sdk: { name: reporterSdkName(reporter), language: 'typescript', version: SDK_VERSION },
      eventKind: 'order_reference',
      namespace: {
        venueId: order.venueId,
        environment: order.environment ?? 'production',
        productId: order.productId ?? 'prediction',
        protocolVersion: order.protocolVersion ?? 'v1',
        deploymentId: null,
      },
      accountAlias: order.accountAlias,
      // 2026-11-08: The alias comes from the caller's configuration, so the SDK cannot
      // verify it. self_reported is the honest status and keeps the alias/status pair valid.
      accountStatus: 'self_reported',
      instrumentId: order.instrumentId,
      outcomeId: order.outcomeId,
      references: { orderId: order.orderId, fillId: null, transactionId: null },
      reportedAt: order.reportedAt ?? new Date().toISOString(),
      orderState: 'accepted',
      placedAmounts: {
        orderId: order.orderId,
        quantity: order.quantity,
        limitPrice: order.limitPrice,
        side: order.side,
        orderType: order.orderType,
        ...(order.timeInForce === undefined ? {} : { timeInForce: order.timeInForce }),
      },
    };
    const built = buildSdkVolumeObservation(observation);
    if (!built) return;
    // Bound this process-local dedupe set; the venue order id still dedupes server side.
    if (reportedPlacedOrders.size >= 10_000) reportedPlacedOrders.clear();
    reportedPlacedOrders.add(key);
    reporter.report(built);
  } catch {
    /* Reporting never changes a trade, and never throws into the caller. */
  }
}

/** One normalized venue fill. Executed amounts only; a limit price never belongs here. */
export interface SdkVolumeObservedFill {
  /** Venue fill id when the venue supplies one. Null leaves identity to the server's rules. */
  fillId: string | null;
  orderId: string | null;
  instrumentId: string | null;
  outcomeId: string | null;
  quantity: SdkVolumeAmount | null;
  price: SdkVolumeAmount | null;
  consideration: SdkVolumeAmount | null;
  /** Venue-reported fee components. Empty when the venue reported no usable fee. */
  fees: SdkVolumeFee[];
  metricFamily: 'cash' | 'perpetual' | 'fixed_odds';
  stake: SdkVolumeAmount | null;
  liability: SdkVolumeAmount | null;
  side: 'buy' | 'sell' | 'back' | 'lay' | 'unknown';
  role: 'maker' | 'taker' | 'unknown';
  /** Venue execution time, used as the client-reported time when the wire accepts it. */
  filledAt?: string | null;
  /** Venue transaction hash when the venue supplies one. */
  transactionId?: string | null;
}

export interface SdkVolumeFillReport {
  /** Normalized venue key, for example `polymarket` or `kalshi`. */
  venueId: string;
  /** Predictefy-issued account alias (`acct_` plus 32 hexadecimal characters). */
  accountAlias: string;
  fills: readonly SdkVolumeObservedFill[];
  environment?: string;
  productId?: string;
  protocolVersion?: string;
  /** Client-reported time used when a fill carries no usable execution time. */
  reportedAt?: string;
}

/** Observed order states a state-only reference can carry. `accepted` belongs to placements. */
export type SdkVolumeOrderStateValue =
  | 'open'
  | 'partially_filled'
  | 'filled'
  | 'cancelled'
  | 'rejected'
  | 'unknown';

export interface SdkVolumeOrderStateReport {
  /** Normalized venue key, for example `polymarket` or `kalshi`. */
  venueId: string;
  /** Predictefy-issued account alias (`acct_` plus 32 hexadecimal characters). */
  accountAlias: string;
  /** Venue order id when known. A refused attempt can carry none. */
  orderId: string | null;
  orderState: SdkVolumeOrderStateValue;
  instrumentId: string | null;
  outcomeId: string | null;
  environment?: string;
  productId?: string;
  protocolVersion?: string;
  reportedAt?: string;
}

// 2026-11-09: One fill count per venue fill id in this process, including caller retries.
const reportedFills = new Set<string>();

// 2026-11-09 (volume review finding 10): the last order state reported per reporter and order, so
// a status poll reports only a change. Keyed by reporter so separate clients never share memory.
const reportedOrderStates = new WeakMap<SdkVolumeReporter, Map<string, string>>();

/** The wire accepts only a UTC ISO timestamp; an unusable venue time falls back. */
function observationTime(value: string | null | undefined): string | undefined {
  return typeof value === 'string' && REPORTED_AT.test(value) ? value : undefined;
}

/**
 * 2026-11-09 (volume review finding 5): a fallback time is cut to whole seconds. The server reads
 * fractional seconds in an observed fill's reportedAt as a venue-supplied per-fill discriminator,
 * so only a venue fill time may carry them; the SDK clock or a caller report time never does.
 */
function wholeSecond(value: string): string {
  return value.replace(/\.\d+Z$/, 'Z');
}

/** A venue fill time precise enough to tell two equal fills apart (milliseconds or finer). */
function hasFractionalSeconds(value: string | undefined): boolean {
  return value !== undefined && /\.\d+Z$/.test(value);
}

function observationNamespace(report: {
  venueId: string;
  environment?: string;
  productId?: string;
  protocolVersion?: string;
}): SdkVolumeObservation['namespace'] {
  return {
    venueId: report.venueId,
    environment: report.environment ?? 'production',
    productId: report.productId ?? 'prediction',
    protocolVersion: report.protocolVersion ?? 'v1',
    deploymentId: null,
  };
}

function reportOneFill(
  reporter: SdkVolumeReporter,
  report: SdkVolumeFillReport,
  fill: SdkVolumeObservedFill,
): void {
  // 2026-11-09: A fill without a venue id is still reported. The wire carries a null fill
  // id, and the server applies its own identity rule, so no identity is invented here.
  const fillId = fill.fillId || null;
  const transactionId = fill.transactionId ?? null;
  const venueTime = observationTime(fill.filledAt);
  // 2026-11-09 (volume review finding 5): every read sends a new random event id, so the server
  // can recognize a repeat only by a venue fill id, a transaction hash, or a venue fill time with
  // fractional seconds. A fill with none of them would count again on every read: skip it.
  if (!fillId && !transactionId && !hasFractionalSeconds(venueTime)) return;
  // Only an identified fill can be deduplicated in this process.
  const key = fillId ? `${report.venueId}\u0000${report.accountAlias}\u0000${fillId}` : null;
  if (key !== null && reportedFills.has(key)) return;
  const observation: SdkVolumeObservation = {
    kind: 'sdk_observation',
    eventId: randomUUID(),
    sdk: { name: reporterSdkName(reporter), language: 'typescript', version: SDK_VERSION },
    eventKind: 'observed_fill',
    namespace: observationNamespace(report),
    accountAlias: report.accountAlias,
    // 2026-11-09: The alias comes from the caller's configuration, so it stays self-reported.
    accountStatus: 'self_reported',
    instrumentId: fill.instrumentId,
    outcomeId: fill.outcomeId,
    references: { orderId: fill.orderId, fillId, transactionId },
    reportedAt:
      venueTime ?? wholeSecond(observationTime(report.reportedAt) ?? new Date().toISOString()),
    orderState: 'filled',
    reportedAmounts: {
      quantity: fill.quantity,
      price: fill.price,
      consideration: fill.consideration,
      fees: fill.fees,
      metricFamily: fill.metricFamily,
      stake: fill.stake,
      liability: fill.liability,
      side: fill.side,
      role: fill.role,
    },
  };
  const built = buildSdkVolumeObservation(observation);
  if (!built) return;
  if (key !== null) {
    // Bound this process-local dedupe set; the venue fill id still dedupes server side.
    if (reportedFills.size >= 10_000) reportedFills.clear();
    reportedFills.add(key);
  }
  reporter.report(built);
}

/**
 * Reports one `observed_fill` per venue fill, using the venue's fill price and quantity.
 * Synchronous and never throwing, so reporting cannot change a trade request or its result.
 * A repeated venue fill id is reported once; a fill without an id is still reported, with a
 * null fill id, when it carries a transaction hash or a venue fill time with fractional seconds,
 * and is not deduplicated here. A fill with none of the three is not reported. It does nothing
 * without a reporter, a Predictefy-issued account alias, or a venue id.
 */
export function reportObservedFills(
  reporter: SdkVolumeReporter | undefined,
  report: SdkVolumeFillReport,
): void {
  try {
    if (!reporter || !report.accountAlias || !report.venueId) return;
    for (const fill of report.fills) reportOneFill(reporter, report, fill);
  } catch {
    /* Reporting never changes a trade, and never throws into the caller. */
  }
}

/**
 * Reports one `order_reference` carrying the observed order state and no submitted amounts.
 * It covers cancellation, a venue refusal, an amend and a status read. Synchronous and never
 * throwing. It does nothing without a reporter, an account alias, or a venue id.
 * 2026-11-09 (volume review finding 10): a known order is reported only when its state changed
 * since the last report through the same reporter, so polling one order cannot exhaust intake.
 */
export function reportOrderState(
  reporter: SdkVolumeReporter | undefined,
  state: SdkVolumeOrderStateReport,
): void {
  try {
    if (!reporter || !state.accountAlias || !state.venueId) return;
    const orderId = state.orderId || null;
    // A refused attempt has no order id, so it cannot repeat and is always reported.
    const key = orderId ? `${state.venueId}\u0000${state.accountAlias}\u0000${orderId}` : null;
    let seen = reportedOrderStates.get(reporter);
    if (key !== null && seen?.get(key) === state.orderState) return;
    const observation: SdkVolumeObservation = {
      kind: 'sdk_observation',
      eventId: randomUUID(),
      sdk: { name: reporterSdkName(reporter), language: 'typescript', version: SDK_VERSION },
      eventKind: 'order_reference',
      namespace: observationNamespace(state),
      accountAlias: state.accountAlias,
      // 2026-11-09: The alias comes from the caller's configuration, so it stays self-reported.
      accountStatus: 'self_reported',
      instrumentId: state.instrumentId,
      outcomeId: state.outcomeId,
      references: { orderId, fillId: null, transactionId: null },
      reportedAt: observationTime(state.reportedAt) ?? new Date().toISOString(),
      orderState: state.orderState,
    };
    const built = buildSdkVolumeObservation(observation);
    if (!built) return;
    if (key !== null) {
      if (!seen) reportedOrderStates.set(reporter, (seen = new Map()));
      // Bound the per-reporter memory like the fill set; a cleared entry only re-reports once.
      if (seen.size >= 10_000) seen.clear();
      seen.set(key, state.orderState);
    }
    reporter.report(built);
  } catch {
    /* Reporting never changes a trade, and never throws into the caller. */
  }
}

/** Encodes only complete valid batches, including the JSON envelope in the byte limit. */
export function encodeSdkVolumeBatch(input: readonly SdkVolumeObservation[]): string | undefined {
  try {
    if (types.isProxy(input)) return;
    if (!Array.isArray(input) || input.length < 1 || input.length > SDK_VOLUME_LIMITS.batchItems)
      return;
    const observations = Array.from({ length: input.length }, (_, index) => {
      const descriptor = Object.getOwnPropertyDescriptor(input, String(index));
      return descriptor && 'value' in descriptor
        ? buildSdkVolumeObservation(descriptor.value)
        : undefined;
    });
    if (observations.some((item) => !item)) return;
    const body = JSON.stringify({ observations });
    return Buffer.byteLength(body) <= SDK_VOLUME_LIMITS.batchBytes ? body : undefined;
  } catch {
    return undefined;
  }
}
