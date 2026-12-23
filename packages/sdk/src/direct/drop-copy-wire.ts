import { parseStrictTimestamp } from './lease-client.js';
import { toScaledDecimal } from './scaled-decimal.js';

const ORDER_STATUSES = [
  'in_flight',
  'submitted',
  'acked',
  'cancel_requested',
  'partly_filled',
  'filled',
  'canceled',
  'expired',
  'failed',
] as const;
const SETTLEMENT_STATUSES = ['matched', 'mined', 'confirmed', 'retrying', 'failed'] as const;
const EVENT_KINDS = [
  'in_flight',
  'acked',
  'cancel_requested',
  'canceled',
  'fill',
  'settlement',
  'lease_epoch',
] as const;

/** The batcher lifts leaseId out of each event into the batch envelope. */
export interface DropCopyEvent {
  leaseId: string;
  venue: string;
  accountRef: string;
  marketId: string;
  outcomeId: string;
  clientOrderId: string | null;
  venueOrderId: string | null;
  eventId: string;
  orderStatus: (typeof ORDER_STATUSES)[number];
  settlementStatus: (typeof SETTLEMENT_STATUSES)[number] | null;
  filledSize: string | number;
  remainingSize: string | number;
  sourceTimestamp: string | number;
  receivedAt: string | number;
  sequence: number;
  rawStatus: string | null;
  eventKind?: (typeof EVENT_KINDS)[number];
  tradeId?: string | null;
  price?: string | number | null;
  notional?: string | number | null;
  settlementGroupId?: string | null;
  metadata?: Record<string, unknown>;
  raw?: Record<string, unknown>;
}

const EVENT_FIELDS = [
  'leaseId',
  'venue',
  'accountRef',
  'marketId',
  'outcomeId',
  'clientOrderId',
  'venueOrderId',
  'eventId',
  'orderStatus',
  'settlementStatus',
  'filledSize',
  'remainingSize',
  'sourceTimestamp',
  'receivedAt',
  'sequence',
  'rawStatus',
  'eventKind',
  'tradeId',
  'price',
  'notional',
  'settlementGroupId',
] as const satisfies readonly (keyof DropCopyEvent)[];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SECRET_FIELD =
  /secret|passphrase|private|mnemonic|seed|password|credential|api[-_]?key|access[-_]?key|authorization|^(?:authToken|callerAccessToken|keyId|accessToken|refreshToken|sessionToken|clientId|oauthClientPair)$/i;
const UNSAFE_TEXT = /\u0000|[\uD800-\uDFFF]|-----BEGIN [A-Z ]*KEY-----|^Bearer\s/iu;
const MAX_EVENT_BYTES = 12_288;

function id(value: unknown, max = 128): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= max &&
    value.trim() === value &&
    !/[\p{Cc}\p{Cf}]/u.test(value) &&
    !UNSAFE_TEXT.test(value)
  );
}

function amount(value: unknown): boolean {
  if (typeof value === 'number') {
    return (
      Number.isFinite(value) && value >= 0 && value <= 1e12 && toScaledDecimal(value).scale <= 18
    );
  }
  if (typeof value !== 'string' || !/^\d{1,13}(?:\.\d{1,18})?$/.test(value)) return false;
  // Comparing the whole decimal as a double would round excess fractions down at the cap.
  const [whole, fraction = ''] = value.split('.');
  return Number(whole) < 1e12 || (Number(whole) === 1e12 && !/[1-9]/.test(fraction));
}

function timestamp(value: unknown): boolean {
  return (
    (typeof value !== 'number' || Number.isSafeInteger(value)) && !!parseStrictTimestamp(value)
  );
}

function plain(value: unknown): value is Record<string, unknown> {
  if (!record(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

// Never invoke a caller getter or keep a mutable reference for a later retry.
function field(obj: object, key: string): unknown {
  const prop = Object.getOwnPropertyDescriptor(obj, key);
  if (prop && (!prop.enumerable || !Object.hasOwn(prop, 'value'))) throw new TypeError();
  return prop?.value;
}

// Bound the copy before serialization, even for repeated references to large subtrees.
function snapshotJson(value: unknown, depth: number, budget: { left: number }): unknown {
  budget.left -= typeof value === 'string' ? value.length + 2 : 1;
  if (depth > 4 || budget.left < 0) throw new TypeError();
  if (value === null || typeof value === 'boolean' || Number.isFinite(value)) return value;
  if (typeof value === 'string' && !UNSAFE_TEXT.test(value)) return value;
  if (Array.isArray(value)) {
    const length = Object.getOwnPropertyDescriptor(value, 'length')?.value;
    if (!Number.isSafeInteger(length) || length < 0 || length > budget.left) throw new TypeError();
    return Array.from({ length }, (_, i) =>
      snapshotJson(field(value, String(i)), depth + 1, budget),
    );
  }
  if (!plain(value)) throw new TypeError();
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (
      ['__proto__', 'constructor', 'prototype'].includes(key) ||
      SECRET_FIELD.test(key) ||
      UNSAFE_TEXT.test(key)
    )
      throw new TypeError();
    budget.left -= key.length + 3;
    copy[key] = snapshotJson(field(value, key), depth + 1, budget);
  }
  return copy;
}

export function isFill(event: DropCopyEvent): boolean {
  if (event.eventKind !== undefined) return event.eventKind === 'fill';
  if (
    event.settlementStatus !== null &&
    (event.settlementStatus !== 'matched' || event.tradeId == null)
  )
    return false;
  return event.orderStatus === 'filled' || event.orderStatus === 'partly_filled';
}

export function parseEvent(raw: unknown): DropCopyEvent | undefined {
  if (!plain(raw)) return;
  const event = {} as DropCopyEvent;
  for (const key of EVENT_FIELDS) {
    const value = field(raw, key);
    if (value !== undefined) Object.assign(event, { [key]: value });
  }
  if (
    typeof event.leaseId !== 'string' ||
    !UUID_RE.test(event.leaseId) ||
    typeof event.venue !== 'string' ||
    !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(event.venue) ||
    !id(event.accountRef) ||
    !id(event.marketId, 256) ||
    !id(event.outcomeId, 256) ||
    !id(event.eventId) ||
    (event.clientOrderId !== null && !id(event.clientOrderId)) ||
    (event.venueOrderId !== null && !id(event.venueOrderId)) ||
    (event.clientOrderId === null && event.venueOrderId === null) ||
    (event.rawStatus !== null && !id(event.rawStatus)) ||
    (event.tradeId != null && !id(event.tradeId)) ||
    (event.settlementGroupId != null && !id(event.settlementGroupId)) ||
    !ORDER_STATUSES.includes(event.orderStatus) ||
    (event.settlementStatus !== null && !SETTLEMENT_STATUSES.includes(event.settlementStatus)) ||
    (event.eventKind !== undefined && !EVENT_KINDS.includes(event.eventKind)) ||
    !Number.isSafeInteger(event.sequence) ||
    event.sequence < 0 ||
    event.sequence > 2 ** 31 - 1 ||
    !timestamp(event.sourceTimestamp) ||
    !timestamp(event.receivedAt) ||
    !amount(event.filledSize) ||
    !amount(event.remainingSize) ||
    (event.price != null && !amount(event.price)) ||
    (event.notional != null && !amount(event.notional))
  )
    return;
  if (
    isFill(event) &&
    (!event.tradeId ||
      !event.venueOrderId ||
      Number(event.filledSize) <= 0 ||
      (event.orderStatus !== 'filled' && event.orderStatus !== 'partly_filled'))
  )
    return;
  const budget = { left: MAX_EVENT_BYTES };
  for (const key of ['metadata', 'raw'] as const) {
    const value = field(raw, key);
    if (value === undefined) continue;
    if (!plain(value)) return;
    event[key] = snapshotJson(value, 1, budget) as Record<string, unknown>;
  }
  if ((event.metadata || event.raw) && Buffer.byteLength(JSON.stringify(event)) > MAX_EVENT_BYTES)
    return;
  return event;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** The route returns totals only. A missing or inconsistent count cannot acknowledge a batch. */
export function rejectedCount(response: unknown, size: number): number {
  if (!record(response) || response.success !== true || !record(response.data)) return size;
  const { accepted, duplicates, rejected, serverTimeMs } = response.data;
  if (
    !count(accepted) ||
    !count(duplicates) ||
    !count(rejected) ||
    accepted + duplicates + rejected !== size ||
    (serverTimeMs !== undefined && !count(serverTimeMs))
  )
    return size;
  return rejected;
}
