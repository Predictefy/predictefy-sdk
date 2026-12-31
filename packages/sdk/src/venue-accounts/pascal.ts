import {
  DirectExecutionOutcomeUnknownError,
  NetworkError,
  PredictefyError,
  ValidationError,
} from '../errors.js';
import type { AccountOpenOrderRow } from '../account/types.js';
import type {
  ExecAckOrderParams,
  ExecReservationDTO,
  ExecReserveOrderParams,
  ExecutionDTO,
} from '../types.js';
import type { PascalVenueCredentials } from './types.js';
import { subtractDecimal } from './lossless-decimal.js';
import { resolveFetch, finiteNumber, venueTransportReason } from './shared.js';
import { VenueVolumeSink, type VenueVolumeOptions } from './volume-sink.js';
import { sdkVolumeAmount } from '../volume-observations.js';

export const PASCAL_DATA_API_URL = 'https://data.pascal.trade';
export const PASCAL_TRADE_API_URL = 'https://trade.pascal.trade';

export const PASCAL_SERVER_BUILD_VERSION = 1;
export const PASCAL_PERMIT_VERSION = 1;
export const PASCAL_PRODUCTION_DEPLOYMENT_ID = 3;
export const PASCAL_PLACE_COMMAND = 1;
export const PASCAL_CANCEL_COMMAND = 2;
export const PASCAL_HEADER_LENGTH = 80;
export const PASCAL_PLACE_PERMIT_LENGTH = 232;
export const PASCAL_CANCEL_PERMIT_LENGTH = 96;
export const PASCAL_MAX_RECV_WINDOW_MS = 60_000;
export const PASCAL_DEFAULT_RECV_WINDOW_MS = 5_000;
/** Clock-skew tolerance around the server permit's bounded hosted-validity deadline. */
export const PASCAL_MAX_CLOCK_SKEW_MS = 5_000;
export const PASCAL_OFFCHAIN_FIELDS_DIGEST_HEX =
  'dcaf53738f1d5f06164660498a75888e7f0c78ed5f1bc17be1dd1cb3ccf53ce3';

const PASCAL_OFFCHAIN_FIELDS_DIGEST_BYTES = Buffer.from(PASCAL_OFFCHAIN_FIELDS_DIGEST_HEX, 'hex');
const BASE64_CANONICAL_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const MICROS_RE = /^(\d+)(?:\.(\d{1,6}))?$/;
const DECIMAL_ENDPOINT_RE = /^[+-]?(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i;
const NONZERO_DIGIT_RE = /[1-9]/;
const MICROS_SCALE: readonly bigint[] = [1_000_000n, 100_000n, 10_000n, 1_000n, 100n, 10n, 1n];
const PASCAL_AUTH_KEYS: readonly string[] = [
  'client_ts_ms',
  'recv_window_ms',
  'owner',
  'signer',
  'signature',
];
const PASCAL_PLACE_REQUEST_KEYS: readonly string[] = [
  'client_order_id',
  'symbol',
  'side',
  'price',
  'size',
  'tif',
  'post_only',
  'reduce_only',
  'allow_missing_replace',
  'replace_with_open_size',
  'auth',
];
const PASCAL_PLACE_REQUEST_KEYS_WITH_EXPIRY: readonly string[] = [
  'client_order_id',
  'symbol',
  'side',
  'price',
  'size',
  'tif',
  'post_only',
  'reduce_only',
  'allow_missing_replace',
  'replace_with_open_size',
  'expires_ts_ms',
  'auth',
];
const PASCAL_CANCEL_REQUEST_KEYS: readonly string[] = ['client_order_id', 'auth'];
const PASCAL_ARTIFACT_KEYS: readonly string[] = [
  'venue',
  'buildVersion',
  'permitVersion',
  'deploymentId',
  'commandType',
  'permit',
  'message',
  'envelope',
  'request',
];

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_CODES = new Int8Array(128).fill(-1);
for (let i = 0; i < BASE58_ALPHABET.length; i++) {
  BASE58_CODES[BASE58_ALPHABET.charCodeAt(i)] = i;
}

function decodeBase58(str: string): Uint8Array<ArrayBuffer> {
  const len = str.length;
  if (len === 0) return new Uint8Array(new ArrayBuffer(0));
  let leadingOnes = 0;
  while (leadingOnes < len && str.charCodeAt(leadingOnes) === 49) leadingOnes++;
  if (leadingOnes === len) return new Uint8Array(new ArrayBuffer(leadingOnes + 1));
  const capacity = Math.ceil((len - leadingOnes) * 0.733) + 2;
  const buf = new Uint8Array(capacity);
  let high = capacity;
  for (let i = leadingOnes; i < len; i++) {
    const code = str.charCodeAt(i);
    const val = code < 128 ? BASE58_CODES[code]! : -1;
    if (val < 0) throw new Error('invalid base58 character');
    let carry = val;
    for (let j = capacity - 1; j >= high || carry > 0; j--) {
      carry += buf[j]! * 58;
      buf[j] = carry & 0xff;
      carry >>= 8;
      if (j < high) high = j;
    }
  }
  const out = new Uint8Array(new ArrayBuffer(leadingOnes + (capacity - high)));
  out.set(buf.subarray(high), leadingOnes);
  return out;
}

export type PascalPermitSigner = (permit: Uint8Array) => Promise<string> | string;

export interface PascalDirectCreateOrderParams {
  idempotencyKey?: string;
  /** Pascal-native immutable market symbol, bound client-side before signing. */
  symbol: string;
  side: 'YES' | 'NO';
  isBuy: boolean;
  price: number;
  size: number;
  owner?: string;
  signer?: string;
  tif?: 'GTC' | 'GTT' | 'IOC';
  postOnly?: boolean;
  expiresAt?: number | bigint;
  /** How long Pascal accepts the signed permit, 1 to 60000 ms. Defaults to 60000.
   *  When set, a permit with any other window is refused before signing. */
  recvWindowMs?: number;
}

export interface PascalDirectCancelParams {
  idempotencyKey?: string;
  /** Original persisted order execution whose client order id the server will cancel. */
  executionId: string;
  /** Client order id shown by the original direct create result. */
  clientOrderId: string | number | bigint;
  owner?: string;
  signer?: string;
  /** How long Pascal accepts the signed permit, 1 to 60000 ms. Defaults to 60000.
   *  When set, a permit with any other window is refused before signing. */
  recvWindowMs?: number;
}

export interface PascalDirectOrderSubmission {
  executionId?: string;
  orderId?: string;
  clientOrderId?: string;
  status: string;
  fills: unknown[];
  raw: unknown;
  acknowledged: boolean;
  acknowledgmentError?: string;
}

export interface PascalDirectCancelResult {
  executionId?: string;
  orderId?: string;
  status: string;
  raw: unknown;
  acknowledged: boolean;
  acknowledgmentError?: string;
}

export interface PascalBuildOrder {
  venue: 'pascal';
  buildVersion: number;
  permitVersion: number;
  deploymentId: number;
  commandType: number;
  permit: string;
  message: string;
  envelope: {
    client_ts_ms: string;
    recv_window_ms: string;
    owner: string;
    signer: string;
    signature: string | null;
  };
  request: Record<string, unknown>;
}

function invalidServerOrder(message: string): ValidationError {
  return new ValidationError({
    status: 400,
    code: 'INVALID_SERVER_ORDER',
    message: `Server Pascal permit validation failed: ${message}`,
    retryable: false,
  });
}

/**
 * Once a signed permit has left for Pascal, a failure we cannot attribute is NOT safe to retry:
 * a transport throw can die after the bytes were sent, and a 5xx means Pascal took the request and
 * then failed somewhere inside it — either way a real order may already rest at the venue, so a
 * replay mints a second one. A 408, or a NetworkError made from an ambiguous venue code, is the
 * same. Other 4xx refusals (including 429) never reached matching and keep their own retryability. Returns the reconciliation handles instead of a retry invitation.
 */
function outcomeUnknown(
  error: unknown,
  executionId: string,
  clientOrderId: string,
  action: 'order' | 'cancel',
): DirectExecutionOutcomeUnknownError | null {
  const ambiguous =
    error instanceof NetworkError ||
    (error instanceof PredictefyError && (error.status === 408 || error.status >= 500));
  if (!ambiguous) return null;
  const cause = error instanceof Error ? error.message : String(error);
  return new DirectExecutionOutcomeUnknownError({
    status: 0,
    code: 'DIRECT_EXECUTION_OUTCOME_UNKNOWN',
    message:
      `Pascal did not confirm the outcome of this ${action} (${cause}). It may already have ` +
      `reached the venue, so this call must not be retried blindly — reconcile open orders and ` +
      `fill history for client order id ${clientOrderId} first.`,
    retryable: false,
    exchange: 'pascal',
    executionId,
    clientOrderId,
  });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function trimFast(value: string): string {
  const len = value.length;
  if (len === 0) return value;
  const first = value.charCodeAt(0);
  const last = value.charCodeAt(len - 1);
  if (first > 32 && first < 127 && last > 32 && last < 127) return value;
  return value.trim();
}

function stringValue(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = trimFast(value);
  return trimmed.length > 0 ? trimmed : null;
}

/** The first reply item, only when it states a known answer: 'success' accepts and 'error' refuses.
 *  Any other 2xx (unreadable body, empty list, 'pending') may mean the venue acted on the permit. */
function answeredItem(raw: unknown): Record<string, unknown> | null {
  const item = asRecord(Array.isArray(raw) ? raw[0] : raw);
  return item && (item.status === 'success' || item.status === 'error') ? item : null;
}

const MAX_ERROR_ENTRIES = 8;
const MAX_ERROR_FIELD_LENGTH = 4_096;
const ERROR_CODE_RE = /^[\w.-]{1,64}$/;
const MARKUP_RE = /^<[a-z!?]/i;

/** Pascal's own refusal text (`CODE: message`), or null when the body states none. The order and
 *  cancel routes answer with a list, and put the reason in `data` or `error`; other routes use a
 *  flat object. `redact` must also bound the length. An oversized or markup field is ignored. */
function pascalErrorText(payload: unknown, redact: (text: string) => string): string | null {
  const field = (value: unknown): string | null => {
    if (typeof value !== 'string' || value.length > MAX_ERROR_FIELD_LENGTH) return null;
    const text = stringValue(value);
    return text && !MARKUP_RE.test(text) ? text : null;
  };
  const entries = Array.isArray(payload) ? payload.slice(0, MAX_ERROR_ENTRIES) : [payload];
  for (const entry of entries) {
    const item = asRecord(entry);
    if (!item) continue;
    const data = asRecord(item.data);
    const error = asRecord(item.error);
    const rawCode = field(data?.code) ?? field(error?.code) ?? field(item.code);
    const rawMessage =
      field(data?.message) ?? field(error?.message) ?? field(item.message) ?? field(item.error);
    // Redact each part alone: joined, the code INVALID_TOKEN reads as `token: <secret>`.
    const code = rawCode && ERROR_CODE_RE.test(rawCode) ? redact(rawCode) : null;
    const message = rawMessage ? redact(rawMessage) : null;
    if (code && message && code !== message) return `${code}: ${message}`;
    if (code || message) return code || message;
  }
  return null;
}

/** Codes that do not prove Pascal refused the write: a duplicate means it already holds this
 *  request. Keep in step with PASCAL_UNKNOWN_OUTCOME_CODES in the execution package's Pascal lane.
 *  https://docs.pascal.trade/#apierrorcode */
const UNKNOWN_OUTCOME_CODES: ReadonlySet<string> = new Set([
  'DUPLICATE_REQUEST',
  'DUPLICATE_CLIENT_ORDER_ID',
  'WRITE_RESULT_UNAVAILABLE',
  'TIMEOUT',
  'INTERNAL_ERROR',
  'BAD_GATEWAY',
  'SERVICE_UNAVAILABLE',
]);
// Matches GATEWAY_TIMEOUT and "timed out", but not "time outside the window", which is a refusal.
const TIMEOUT_RE = /(?:timeout|time[_-]out|timed[ _-]?out)(?![a-z])/i;

/** True when any reason field of a write error leaves the outcome open. It reads the raw fields,
 *  because redaction or truncation of the displayed text could hide the code. */
function isAmbiguousWriteError(payload: unknown): boolean {
  const entries = Array.isArray(payload) ? payload.slice(0, MAX_ERROR_ENTRIES) : [payload];
  return entries.some((entry) => {
    const item = asRecord(entry);
    const data = asRecord(item?.data);
    const error = asRecord(item?.error);
    return [
      data?.code,
      data?.message,
      error?.code,
      error?.message,
      item?.code,
      item?.message,
      item?.error,
    ].some((value) => {
      const text = stringValue(value);
      return (
        text !== null && (UNKNOWN_OUTCOME_CODES.has(text.toUpperCase()) || TIMEOUT_RE.test(text))
      );
    });
  });
}

/** The error for a 2xx item with status 'error'. An ambiguous one is a NetworkError, which
 *  `outcomeUnknown` converts, so it never reaches the caller as a refusal. */
function writeRefusal(
  item: Record<string, unknown>,
  tradeApiUrl: string,
  code: string,
  fallback: string,
): PredictefyError {
  const init = {
    status: 0,
    code,
    message: pascalErrorText(item, (text) => venueTransportReason(text, tradeApiUrl)) ?? fallback,
    retryable: false,
    exchange: 'pascal',
  };
  return isAmbiguousWriteError(item) ? new NetworkError(init) : new PredictefyError(init);
}

function unreadableReply(): NetworkError {
  return new NetworkError({
    status: 0,
    code: 'VENUE_INVALID_RESPONSE',
    message: 'Pascal returned an unreadable or unrecognized reply',
    retryable: false,
    exchange: 'pascal',
  });
}

const UINT64_MAX = (1n << 64n) - 1n;

function exactKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  let count = 0;
  for (const key in value) {
    if (Object.hasOwn(value, key)) count++;
  }
  if (count !== allowed.length) {
    throw invalidServerOrder(`${label} has unexpected or missing fields`);
  }
  for (let i = 0; i < allowed.length; i++) {
    if (!Object.prototype.propertyIsEnumerable.call(value, allowed[i]!)) {
      throw invalidServerOrder(`${label} has unexpected or missing fields`);
    }
  }
}

function strictBase64(value: string): Buffer {
  if (!BASE64_CANONICAL_RE.test(value)) {
    throw invalidServerOrder('permit must be canonical base64');
  }
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value)
    throw invalidServerOrder('permit must be canonical base64');
  return bytes;
}

function publicKeyBytes(value: string, field: string): Uint8Array<ArrayBuffer> {
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = decodeBase58(value);
  } catch {
    throw invalidServerOrder(`${field} must be a base58 public key`);
  }
  if (bytes.length !== 32) throw invalidServerOrder(`${field} must decode to 32 bytes`);
  return bytes;
}

async function verifyEd25519(
  message: Uint8Array,
  signature: Uint8Array<ArrayBuffer>,
  signerBase58: string,
): Promise<void> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw invalidServerOrder('Ed25519 verification is unavailable in this runtime');
  try {
    const key = await subtle.importKey(
      'raw',
      publicKeyBytes(signerBase58, 'signer'),
      { name: 'Ed25519' },
      false,
      ['verify'],
    );
    const valid = await subtle.verify({ name: 'Ed25519' }, key, signature, new Uint8Array(message));
    if (!valid) throw new Error('signature mismatch');
  } catch {
    throw invalidServerOrder('signature does not match the declared signer');
  }
}

function u64(value: unknown, field: string): bigint {
  // BigInt('') and BigInt('  ') are both 0n, so a blank envelope field would otherwise pass as a
  // legitimate zero timestamp and skip every freshness bound below.
  if (typeof value === 'string' && trimFast(value).length === 0) {
    throw invalidServerOrder(`${field} must be an unsigned 64-bit integer`);
  }
  try {
    const parsed = BigInt(value as string | number | bigint);
    if (parsed < 0n || parsed > UINT64_MAX) throw new Error('out of range');
    return parsed;
  } catch {
    throw invalidServerOrder(`${field} must be an unsigned 64-bit integer`);
  }
}

function micros(value: unknown, field: string): bigint {
  const text = typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '';
  const match = MICROS_RE.exec(text);
  if (!match) throw invalidServerOrder(`${field} must be a decimal with at most 6 places`);
  const frac = match[2];
  return BigInt(match[1]!) * 1_000_000n + (frac ? BigInt(frac) * MICROS_SCALE[frac.length]! : 0n);
}

function booleanValue(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw invalidServerOrder(`${field} must be boolean`);
  return value;
}

function writeHeader(
  permit: Buffer,
  command: typeof PASCAL_PLACE_COMMAND | typeof PASCAL_CANCEL_COMMAND,
  envelope: PascalBuildOrder['envelope'],
  expectedOwner: string,
  expectedSigner: string,
  expectedNowMs: number,
  requestedWindowMs: number | undefined,
): void {
  const recvWindow = Number(u64(envelope.recv_window_ms, 'envelope.recv_window_ms'));
  const clientTs = u64(envelope.client_ts_ms, 'envelope.client_ts_ms');
  // A window the caller chose is part of the authorization, so the server cannot change it.
  if (requestedWindowMs !== undefined && recvWindow !== requestedWindowMs) {
    throw invalidServerOrder('recv_window_ms does not match the requested recvWindowMs');
  }
  // Pascal's documented range. The deadline check below bounds how long any window can last.
  if (recvWindow < 1 || recvWindow > PASCAL_MAX_RECV_WINDOW_MS) {
    throw invalidServerOrder(`recv_window_ms must be in 1..${PASCAL_MAX_RECV_WINDOW_MS}`);
  }
  // The caller's clock is mandatory: an omitted one silently skipped every freshness bound below.
  if (!Number.isSafeInteger(expectedNowMs) || expectedNowMs <= 0) {
    throw invalidServerOrder('client clock is invalid');
  }
  const now = BigInt(expectedNowMs);
  const validUntil = clientTs + BigInt(recvWindow);
  if (validUntil < now) throw invalidServerOrder('permit is expired');
  // Hosted builds use either a full window dated now or a short window dated forward. Bound the
  // resulting deadline to the requested window, or to Pascal's one-minute maximum when the caller
  // set none, plus only the caller/server clock skew.
  const maxWindowMs = requestedWindowMs ?? PASCAL_MAX_RECV_WINDOW_MS;
  if (validUntil > now + BigInt(maxWindowMs + PASCAL_MAX_CLOCK_SKEW_MS)) {
    throw invalidServerOrder('permit timestamp is too far in the future');
  }
  if (envelope.owner !== expectedOwner) throw invalidServerOrder('owner does not match intent');
  if (envelope.signer !== expectedSigner) throw invalidServerOrder('signer does not match intent');
  if (envelope.signature !== null)
    throw invalidServerOrder('unsigned envelope already has signature');
  permit[0] = PASCAL_PERMIT_VERSION;
  permit[1] = command;
  permit[2] = PASCAL_PRODUCTION_DEPLOYMENT_ID;
  permit.writeUInt32LE(recvWindow, 4);
  permit.writeBigUInt64LE(clientTs, 8);
  permit.set(publicKeyBytes(expectedOwner, 'owner'), 16);
  permit.set(publicKeyBytes(expectedSigner, 'signer'), 48);
}

function assertAuth(
  request: Record<string, unknown>,
  envelope: PascalBuildOrder['envelope'],
): void {
  const auth = asRecord(request.auth);
  if (!auth) throw invalidServerOrder('request.auth is required');
  exactKeys(auth, PASCAL_AUTH_KEYS, 'request.auth');
  if (
    String(auth.client_ts_ms) !== envelope.client_ts_ms ||
    String(auth.recv_window_ms) !== envelope.recv_window_ms ||
    auth.owner !== envelope.owner ||
    auth.signer !== envelope.signer ||
    auth.signature !== null
  ) {
    throw invalidServerOrder('request.auth does not match the signed envelope');
  }
}

function encodeExpectedPlace(
  request: Record<string, unknown>,
  envelope: PascalBuildOrder['envelope'],
  expected: PascalDirectCreateOrderParams,
  expectedOwner: string,
  expectedNowMs: number,
): Buffer {
  const expectedSigner = stringValue(expected.signer);
  if (!expectedSigner) throw invalidServerOrder('expected signer is required');
  const hasExpiry = request.expires_ts_ms !== undefined;
  exactKeys(
    request,
    hasExpiry ? PASCAL_PLACE_REQUEST_KEYS_WITH_EXPIRY : PASCAL_PLACE_REQUEST_KEYS,
    'place request',
  );
  assertAuth(request, envelope);
  if (request.symbol !== expected.symbol) throw invalidServerOrder('symbol does not match intent');
  const requestedPrice = micros(expected.price, 'expected price');
  if (requestedPrice <= 0n || requestedPrice >= 1_000_000n) {
    throw invalidServerOrder('expected price must be in (0, 1)');
  }
  if ((expected.side !== 'YES' && expected.side !== 'NO') || typeof expected.isBuy !== 'boolean') {
    throw invalidServerOrder('invalid outcome or order side');
  }
  const nativePrice = expected.side === 'YES' ? requestedPrice : 1_000_000n - requestedPrice;
  const nativeSide = (expected.side === 'YES') === expected.isBuy ? 'BID' : 'ASK';
  if (request.side !== nativeSide) throw invalidServerOrder('side does not match intent');
  if (micros(request.price, 'request.price') !== nativePrice) {
    throw invalidServerOrder('price does not match intent');
  }
  if (!Number.isSafeInteger(expected.size) || expected.size <= 0) {
    throw invalidServerOrder('expected size must be a positive safe integer');
  }
  const size = u64(expected.size, 'expected size');
  if (u64(request.size, 'request.size') !== size)
    throw invalidServerOrder('size does not match intent');
  const expiresAt = expected.expiresAt === undefined ? 0n : u64(expected.expiresAt, 'expiresAt');
  const tif = expected.tif ?? (expiresAt === 0n ? 'GTC' : 'GTT');
  if (request.tif !== tif) throw invalidServerOrder('tif does not match intent');
  if (u64(request.expires_ts_ms ?? 0, 'request.expires_ts_ms') !== expiresAt) {
    throw invalidServerOrder('expiration does not match intent');
  }
  const postOnly = expected.postOnly ?? false;
  if (
    booleanValue(request.post_only, 'post_only') !== postOnly ||
    booleanValue(request.reduce_only, 'reduce_only') ||
    booleanValue(request.allow_missing_replace, 'allow_missing_replace') ||
    booleanValue(request.replace_with_open_size, 'replace_with_open_size')
  ) {
    throw invalidServerOrder('order flags do not match intent');
  }

  const permit = Buffer.alloc(PASCAL_PLACE_PERMIT_LENGTH);
  writeHeader(
    permit,
    PASCAL_PLACE_COMMAND,
    envelope,
    expectedOwner,
    expectedSigner,
    expectedNowMs,
    expected.recvWindowMs,
  );
  // The trailing numbers below are byte OFFSETS into the PASCAL_PLACE_PERMIT_LENGTH-byte permit,
  // NOT field or permit lengths. The PASCAL_HEADER_LENGTH-byte header occupies everything before
  // them. An external reader once quoted offset 112 as the permit's size, so say which it is.
  permit.writeBigUInt64LE(size, 80);
  permit.writeBigUInt64LE(nativePrice, 88);
  permit.writeBigUInt64LE(u64(request.client_order_id, 'client_order_id'), 96);
  permit.writeBigUInt64LE(UINT64_MAX, 104);
  permit.writeBigUInt64LE(expiresAt, 112);
  const symbolLen = Buffer.byteLength(expected.symbol, 'utf8');
  if (symbolLen === 0 || symbolLen > 32 || expected.symbol.includes('\0')) {
    throw invalidServerOrder('symbol must be 1..32 non-NUL UTF-8 bytes');
  }
  permit.write(expected.symbol, 152, symbolLen, 'utf8');
  PASCAL_OFFCHAIN_FIELDS_DIGEST_BYTES.copy(permit, 188);
  permit[221] = nativeSide === 'BID' ? 0 : 1;
  permit[222] = 0;
  permit[223] = tif === 'GTC' ? 0 : tif === 'GTT' ? 1 : 2;
  permit[224] = postOnly ? 1 : 0;
  return permit;
}

function encodeExpectedCancel(
  request: Record<string, unknown>,
  envelope: PascalBuildOrder['envelope'],
  expected: PascalDirectCancelParams,
  expectedOwner: string,
  expectedNowMs: number,
): Buffer {
  exactKeys(request, PASCAL_CANCEL_REQUEST_KEYS, 'cancel request');
  assertAuth(request, envelope);
  const expectedSigner = stringValue(expected.signer);
  if (!expectedSigner) throw invalidServerOrder('expected signer is required');
  const clientOrderId = u64(expected.clientOrderId, 'expected clientOrderId');
  if (u64(request.client_order_id, 'request.client_order_id') !== clientOrderId) {
    throw invalidServerOrder('cancel id does not match intent');
  }
  const permit = Buffer.alloc(PASCAL_CANCEL_PERMIT_LENGTH);
  writeHeader(
    permit,
    PASCAL_CANCEL_COMMAND,
    envelope,
    expectedOwner,
    expectedSigner,
    expectedNowMs,
    expected.recvWindowMs,
  );
  permit[80] = 0;
  permit.writeBigUInt64LE(clientOrderId, 88);
  return permit;
}

function validatePascalServerPermitInternal(
  unsigned: unknown,
  expectedOwner: string,
  expectedParams: PascalDirectCreateOrderParams | PascalDirectCancelParams,
  expectedNowMs: number,
): { artifact: PascalBuildOrder; permitBytes: Buffer } {
  const payload = asRecord(unsigned);
  if (!payload) throw invalidServerOrder('must be an object');
  exactKeys(payload, PASCAL_ARTIFACT_KEYS, 'artifact');
  if (payload.venue !== 'pascal') throw invalidServerOrder('venue must be pascal');
  if (payload.buildVersion !== PASCAL_SERVER_BUILD_VERSION) {
    throw invalidServerOrder(`must use buildVersion ${PASCAL_SERVER_BUILD_VERSION}`);
  }
  if (payload.permitVersion !== PASCAL_PERMIT_VERSION) {
    throw invalidServerOrder(`must use permitVersion ${PASCAL_PERMIT_VERSION}`);
  }
  if (payload.deploymentId !== PASCAL_PRODUCTION_DEPLOYMENT_ID) {
    throw invalidServerOrder(`must use deploymentId ${PASCAL_PRODUCTION_DEPLOYMENT_ID}`);
  }
  if (typeof payload.permit !== 'string' || !payload.permit) {
    throw invalidServerOrder('permit base64 string is required');
  }
  const permit = strictBase64(payload.permit);
  const envelope = asRecord(payload.envelope);
  if (!envelope) throw invalidServerOrder('envelope object is required');
  const owner = stringValue(envelope.owner);
  const signer = stringValue(envelope.signer);
  if (!owner) throw invalidServerOrder('envelope.owner is required');
  if (!signer) throw invalidServerOrder('envelope.signer is required');

  if (owner !== expectedOwner) {
    throw invalidServerOrder('owner does not match original order intent');
  }

  const request = asRecord(payload.request);
  if (!request) throw invalidServerOrder('request object is required');

  const artifact: PascalBuildOrder = {
    venue: 'pascal',
    buildVersion: payload.buildVersion as number,
    permitVersion: payload.permitVersion as number,
    deploymentId: payload.deploymentId as number,
    commandType: payload.commandType as number,
    permit: payload.permit as string,
    message: String(payload.message ?? ''),
    envelope: {
      client_ts_ms: String(envelope.client_ts_ms ?? ''),
      recv_window_ms: String(envelope.recv_window_ms ?? ''),
      owner,
      signer,
      signature: (envelope.signature as string | null) ?? null,
    },
    request,
  };
  const isCancel = 'executionId' in expectedParams;
  const expectedPermit = isCancel
    ? encodeExpectedCancel(request, artifact.envelope, expectedParams, expectedOwner, expectedNowMs)
    : encodeExpectedPlace(request, artifact.envelope, expectedParams, expectedOwner, expectedNowMs);
  const expectedCommand = isCancel ? PASCAL_CANCEL_COMMAND : PASCAL_PLACE_COMMAND;
  if (payload.commandType !== expectedCommand || permit[1] !== expectedCommand) {
    throw invalidServerOrder('command type does not match intent');
  }
  if (permit.length !== expectedPermit.length || !permit.equals(expectedPermit)) {
    throw invalidServerOrder('permit bytes do not match the caller intent and request');
  }
  if (payload.message !== permit.toString('hex')) {
    throw invalidServerOrder('message hex does not match permit bytes');
  }
  return { artifact, permitBytes: permit };
}

export function validatePascalServerPermit(
  unsigned: unknown,
  expectedOwner: string,
  expectedParams: PascalDirectCreateOrderParams | PascalDirectCancelParams,
  /** Caller's own clock. Required - freshness cannot be checked without it. */
  expectedNowMs: number,
): PascalBuildOrder {
  return validatePascalServerPermitInternal(unsigned, expectedOwner, expectedParams, expectedNowMs)
    .artifact;
}

export async function signPascalServerPermit(
  unsigned: unknown,
  signer: PascalPermitSigner,
  expectedOwner: string,
  expectedParams: PascalDirectCreateOrderParams | PascalDirectCancelParams,
  /** Caller's own clock. Required - freshness cannot be checked without it. */
  expectedNowMs: number,
): Promise<{ signature: string; permit: Uint8Array; artifact: PascalBuildOrder }> {
  const { artifact: validated, permitBytes } = validatePascalServerPermitInternal(
    unsigned,
    expectedOwner,
    expectedParams,
    expectedNowMs,
  );
  const signature = await signer(permitBytes);
  if (typeof signature !== 'string') {
    throw invalidServerOrder('signer returned an empty signature');
  }
  const trimmedSig = trimFast(signature);
  if (trimmedSig.length === 0) {
    throw invalidServerOrder('signer returned an empty signature');
  }
  let decodedSig: Uint8Array<ArrayBuffer>;
  try {
    decodedSig = decodeBase58(trimmedSig);
  } catch {
    throw invalidServerOrder('signer returned an invalid base58 signature');
  }
  if (decodedSig.length !== 64) {
    throw invalidServerOrder(
      `signer returned signature with length ${decodedSig.length} bytes, expected 64 bytes`,
    );
  }
  await verifyEd25519(permitBytes, decodedSig, validated.envelope.signer);
  return { signature: trimmedSig, permit: permitBytes, artifact: validated };
}

const MIN_UTC_MS = -62_135_596_800_000; // 0001-01-01T00:00:00.000Z
const MAX_UTC_MS = 253_402_300_799_999; // 9999-12-31T23:59:59.999Z

// Formats epoch millis only when the UTC year has four digits, so a hostile or garbled venue
// timestamp yields null instead of a RangeError or a +010000-/0000- style string.
function isoFromMillis(ms: number | null): string | null {
  return ms !== null && Number.isFinite(ms) && ms >= MIN_UTC_MS && ms <= MAX_UTC_MS
    ? new Date(ms).toISOString()
    : null;
}

// True when a decimal or scientific string is mathematically past the endpoint that float64 rounded
// it onto (for example "253402300799999.001" parses to exactly 253402300799999). Fractional
// digits are checked as text so no precision is lost; hex and other non-decimal forms are exact.
function decimalStringPastEndpoint(text: string, endpoint: number): boolean {
  const match = DECIMAL_ENDPOINT_RE.exec(text);
  if (!match) return false;
  const [, intDigits = '', fracDigits = '', exponent = '0'] = match;
  const point = intDigits.length + Number(exponent);
  // A value below one cannot sit on an endpoint, so only a positive decimal point needs checking.
  if (point <= 0) return false;
  const digits = intDigits + fracDigits;
  const whole = BigInt(digits.slice(0, point).padEnd(point, '0') || '0');
  const limit = BigInt(Math.abs(endpoint));
  return whole > limit || (whole === limit && NONZERO_DIGIT_RE.test(digits.slice(point)));
}

// Milliseconds from a venue timestamp field. A string whose exact value overshoots an inclusive
// endpoint but rounds onto it in float64 is moved one ms outside, so the bounds check rejects it.
function pascalMillis(value: unknown): number | null {
  if (typeof value === 'string') {
    const trimmed = trimFast(value);
    if (trimmed.length === 0) return null;
    const ms = finiteNumber(trimmed);
    if ((ms === MAX_UTC_MS || ms === MIN_UTC_MS) && decimalStringPastEndpoint(trimmed, ms)) {
      return ms === MAX_UTC_MS ? ms + 1 : ms - 1;
    }
    return ms;
  }
  return finiteNumber(value);
}

export function normalizePascalOrder(
  data: unknown,
  accountId = 'owner',
): AccountOpenOrderRow | null {
  const row = asRecord(data);
  if (!row) return null;
  const orderId = stringValue(row.id) ?? stringValue(row.order_id);
  if (!orderId) return null;
  const symbol = stringValue(row.symbol) ?? '';
  const sideRaw = stringValue(row.side);
  const side: 'buy' | 'sell' | null = sideRaw === 'BID' ? 'buy' : sideRaw === 'ASK' ? 'sell' : null;
  const price = finiteNumber(row.price);
  const originalSize = finiteNumber(row.size) ?? finiteNumber(row.initial_size);
  // An absent fill count means the venue told us nothing, not that nothing filled. Defaulting it
  // to 0 manufactured an affirmative "zero filled, still OPEN" from an incomplete response.
  const filledSize = finiteNumber(row.filled_size);
  const remainingSize =
    finiteNumber(row.size_remaining) ??
    (originalSize !== null && filledSize !== null
      ? Math.max(0, subtractDecimal(originalSize, filledSize))
      : null);
  const status =
    stringValue(row.status) ??
    (remainingSize === null ? 'unknown' : remainingSize === 0 ? 'FILLED' : 'OPEN');
  const createdAtMs = pascalMillis(row.created_at) ?? pascalMillis(row.client_ts_ms);
  const createdAt = isoFromMillis(createdAtMs);

  return {
    venue: 'pascal',
    accountId,
    orderId,
    marketId: symbol,
    canonicalMarketId: symbol ? `pascal:${symbol}` : null,
    outcomeId: symbol || null,
    side,
    orderType: 'limit',
    limitPrice: price,
    originalSize,
    filledSize,
    remainingSize,
    status,
    createdAt,
    updatedAt: null,
    raw: row,
  };
}

/** The window to request. The server falls back to 5 s when none is sent, so always send one. */
function requestedRecvWindowMs(value: number | undefined): number {
  const recvWindowMs = value ?? PASCAL_MAX_RECV_WINDOW_MS;
  if (
    !Number.isSafeInteger(recvWindowMs) ||
    recvWindowMs < 1 ||
    recvWindowMs > PASCAL_MAX_RECV_WINDOW_MS
  ) {
    throw new ValidationError({
      status: 0,
      code: 'VALIDATION_ERROR',
      message: `recvWindowMs must be an integer in 1..${PASCAL_MAX_RECV_WINDOW_MS}`,
      retryable: false,
      exchange: 'pascal',
    });
  }
  return recvWindowMs;
}

export class PascalAccountClient {
  private readonly fetchImpl: typeof fetch;
  private readonly volume: VenueVolumeSink;
  readonly #credentials?: PascalVenueCredentials;
  readonly #dataApiUrl: string;
  readonly #tradeApiUrl: string;
  private readonly clock: () => number;
  private readonly buildOrder?: (params: PascalDirectCreateOrderParams) => Promise<ExecutionDTO>;
  private readonly buildCancel?: (params: PascalDirectCancelParams) => Promise<ExecutionDTO>;
  private readonly reserveOrder?: (params: ExecReserveOrderParams) => Promise<ExecReservationDTO>;
  private readonly ackOrder?: (params: ExecAckOrderParams) => Promise<ExecutionDTO>;

  constructor(
    opts: {
      credentials?: PascalVenueCredentials;
      fetchImpl?: typeof fetch;
      dataApiUrl?: string;
      tradeApiUrl?: string;
      clock?: () => number;
      buildOrder?: (params: PascalDirectCreateOrderParams) => Promise<ExecutionDTO>;
      buildCancel?: (params: PascalDirectCancelParams) => Promise<ExecutionDTO>;
      reserveOrder?: (params: ExecReserveOrderParams) => Promise<ExecReservationDTO>;
      ackOrder?: (params: ExecAckOrderParams) => Promise<ExecutionDTO>;
      volumeReporter?: VenueVolumeOptions['volumeReporter'];
      volumeAccountAlias?: VenueVolumeOptions['volumeAccountAlias'];
    } = {},
  ) {
    this.fetchImpl = resolveFetch(opts.fetchImpl);
    this.volume = new VenueVolumeSink('pascal', opts);
    this.#credentials = opts.credentials;
    this.#dataApiUrl = (opts.dataApiUrl ?? PASCAL_DATA_API_URL).replace(/\/+$/, '');
    this.#tradeApiUrl = (opts.tradeApiUrl ?? PASCAL_TRADE_API_URL).replace(/\/+$/, '');
    this.clock = opts.clock ?? Date.now;
    this.buildOrder = opts.buildOrder;
    this.buildCancel = opts.buildCancel;
    this.reserveOrder = opts.reserveOrder;
    this.ackOrder = opts.ackOrder;
  }

  isConfigured(): boolean {
    return Boolean(this.#credentials?.owner);
  }

  private async fetchJson<T>(
    method: 'GET' | 'POST',
    url: string,
    body?: unknown,
    headers: Record<string, string> = {},
    isWrite = false,
  ): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method,
        headers: {
          accept: 'application/json',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...headers,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        // Never forward Pascal auth headers or signed bodies across an origin redirect.
        redirect: 'error',
      });
    } catch (err) {
      throw new NetworkError({
        status: 0,
        code: 'VENUE_NETWORK_ERROR',
        message: `Pascal request failed: ${venueTransportReason(err, url, headers)}`,
        retryable: true,
      });
    }

    let parsed: unknown;
    try {
      parsed = await res.json();
    } catch {
      parsed = undefined;
    }

    if (res.ok) return parsed as T;

    const fallback =
      res.status === 403
        ? 'Pascal HTTP error 403: access denied or region blocked'
        : `Pascal HTTP error ${res.status}`;

    const init = {
      status: res.status,
      code: res.status === 403 ? 'VENUE_GEO_BLOCKED' : 'VENUE_HTTP_ERROR',
      // Venue text can echo the signed request, so it is redacted like a transport failure.
      message:
        pascalErrorText(parsed, (text) => venueTransportReason(text, url, headers)) ?? fallback,
      retryable: res.status === 429 || res.status >= 500,
      exchange: 'pascal',
    };
    // Only a write can have an unknown outcome; its caller converts the NetworkError.
    throw isWrite && isAmbiguousWriteError(parsed)
      ? new NetworkError(init)
      : new PredictefyError(init);
  }

  async createOrder(
    params: PascalDirectCreateOrderParams,
    signer: PascalPermitSigner,
  ): Promise<PascalDirectOrderSubmission> {
    if (!this.buildOrder || !this.ackOrder) {
      throw new PredictefyError({
        status: 0,
        code: 'EXEC_BASE_URL_REQUIRED',
        message:
          'Pascal venue-direct createOrder requires a configured Predictefy execution build client',
        retryable: false,
        exchange: 'pascal',
      });
    }
    const reserveOrder = this.reserveOrder;
    if (!reserveOrder) {
      throw new PredictefyError({
        status: 0,
        code: 'EXEC_RESERVATION_CLIENT_REQUIRED',
        message:
          'Pascal venue-direct createOrder requires a configured Predictefy execution reservation client',
        retryable: false,
        exchange: 'pascal',
      });
    }

    const owner = params.owner ?? this.#credentials?.owner;
    const signerAddress = params.signer ?? this.#credentials?.signer;
    if (!owner || !signerAddress) {
      throw invalidServerOrder('owner and registered signer are required');
    }
    // The intent keeps an unset window unset: older servers then answer with a shorter one, which is
    // safe to sign. A window the caller did set must come back unchanged.
    const intent: PascalDirectCreateOrderParams = { ...params, owner, signer: signerAddress };

    const built = await this.buildOrder({
      ...intent,
      recvWindowMs: requestedRecvWindowMs(intent.recvWindowMs),
    });
    if (built.venue !== 'pascal' || built.intent !== 'order') {
      throw invalidServerOrder('build response has the wrong venue or intent');
    }

    const { signature, artifact: unsigned } = await signPascalServerPermit(
      built.unsigned,
      signer,
      owner,
      intent,
      this.clock(),
    );
    const requestPayload = {
      ...unsigned.request,
      auth: {
        ...unsigned.envelope,
        signature,
      },
    };

    // Pinned before the write so an ambiguous failure can still name the order to reconcile.
    const sentClientOrderId = String(unsigned.request.client_order_id ?? '');
    // Reserve after signing so the 120 s token is not spent on the signer.
    const reservation = await reserveOrder({
      venue: 'pascal',
      executionId: built.executionId,
    });
    let raw: unknown;
    try {
      raw = await this.fetchJson<unknown>(
        'POST',
        `${this.#tradeApiUrl}/api/v1/orders`,
        [requestPayload],
        {},
        true,
      );
    } catch (err) {
      throw outcomeUnknown(err, built.executionId, sentClientOrderId, 'order') ?? err;
    }

    const firstItem = answeredItem(raw);
    if (!firstItem) {
      throw outcomeUnknown(unreadableReply(), built.executionId, sentClientOrderId, 'order');
    }
    if (firstItem.status !== 'success') {
      const refusal = writeRefusal(
        firstItem,
        this.#tradeApiUrl,
        'VENUE_ORDER_REJECTED',
        'Pascal order placement rejected',
      );
      throw outcomeUnknown(refusal, built.executionId, sentClientOrderId, 'order') ?? refusal;
    }

    const data = asRecord(firstItem.data);
    const order = asRecord(data?.order);
    const orderId = stringValue(order?.id);
    const clientOrderId =
      stringValue(order?.client_order_id) ??
      stringValue((requestPayload as Record<string, unknown>).client_order_id);
    const status = stringValue(order?.status) ?? 'OPEN';
    const fills = Array.isArray(data?.fills) ? data.fills : [];

    // 2026-12-02: one placed observation as soon as the venue accepts, before the hosted ack,
    // so an ack failure never hides it; never changes this result.
    if (orderId) {
      this.volume.placed({
        instrumentId: params.symbol,
        outcomeId: params.side,
        orderId,
        quantity: sdkVolumeAmount(params.size, 'contract'),
        limitPrice: sdkVolumeAmount(params.price, 'USD/contract', 'USD'),
        side: params.isBuy ? 'buy' : 'sell',
        orderType: 'limit',
        ...(params.tif ? { timeInForce: params.tif } : {}),
      });
    }
    // The ack is a receipt, not an authorization: the venue signature stays client-side.
    const acknowledgement = await this.acknowledge({
      venue: 'pascal',
      executionId: built.executionId,
      venueRef: orderId ?? '',
      owner,
      reservationToken: reservation.reservationToken,
    });
    return {
      executionId: built.executionId,
      orderId: orderId ?? undefined,
      clientOrderId: clientOrderId ?? undefined,
      status: status.toLowerCase(),
      fills,
      raw,
      ...acknowledgement,
    };
  }

  async cancelOrder(
    params: PascalDirectCancelParams,
    signer: PascalPermitSigner,
  ): Promise<PascalDirectCancelResult> {
    if (!this.buildCancel || !this.ackOrder) {
      throw new PredictefyError({
        status: 0,
        code: 'EXEC_BASE_URL_REQUIRED',
        message:
          'Pascal venue-direct cancelOrder requires a configured Predictefy execution build client',
        retryable: false,
        exchange: 'pascal',
      });
    }

    const owner = params.owner ?? this.#credentials?.owner;
    const signerAddress = params.signer ?? this.#credentials?.signer;
    if (!owner || !signerAddress) {
      throw invalidServerOrder('owner and registered signer are required');
    }
    // An unset window stays unset here, for the same reason as in createOrder.
    const cancelParams: PascalDirectCancelParams = { ...params, owner, signer: signerAddress };
    const built = await this.buildCancel({
      ...cancelParams,
      recvWindowMs: requestedRecvWindowMs(cancelParams.recvWindowMs),
    });
    if (built.venue !== 'pascal' || built.intent !== 'cancel') {
      throw invalidServerOrder('cancel build response has the wrong venue or intent');
    }

    const { signature, artifact: unsigned } = await signPascalServerPermit(
      built.unsigned,
      signer,
      owner,
      cancelParams,
      this.clock(),
    );
    const requestPayload = {
      ...unsigned.request,
      auth: {
        ...unsigned.envelope,
        signature,
      },
    };

    let raw: unknown;
    try {
      raw = await this.fetchJson<unknown>(
        'POST',
        `${this.#tradeApiUrl}/api/v1/cancels`,
        [requestPayload],
        {},
        true,
      );
    } catch (err) {
      throw (
        outcomeUnknown(err, built.executionId, String(cancelParams.clientOrderId), 'cancel') ?? err
      );
    }

    const firstItem = answeredItem(raw);
    if (!firstItem) {
      const id = String(cancelParams.clientOrderId);
      throw outcomeUnknown(unreadableReply(), built.executionId, id, 'cancel');
    }
    if (firstItem.status !== 'success') {
      const refusal = writeRefusal(
        firstItem,
        this.#tradeApiUrl,
        'VENUE_CANCEL_REJECTED',
        'Pascal cancel rejected',
      );
      throw (
        outcomeUnknown(refusal, built.executionId, String(cancelParams.clientOrderId), 'cancel') ??
        refusal
      );
    }

    const data = asRecord(firstItem.data);
    const orderId =
      stringValue(data?.order_id) ?? stringValue(data?.id) ?? String(params.clientOrderId);

    const acknowledgement = await this.acknowledge({
      venue: 'pascal',
      executionId: built.executionId,
      venueRef: orderId,
      owner,
    });

    // 2026-12-02: report the observed state after the venue confirms the cancel.
    this.volume.state({
      orderId,
      orderState: 'cancelled',
      instrumentId: null,
      outcomeId: null,
    });
    return {
      executionId: built.executionId,
      orderId,
      status: 'canceled',
      raw,
      ...acknowledgement,
    };
  }

  private async acknowledge(
    params: ExecAckOrderParams,
  ): Promise<{ acknowledged: boolean; acknowledgmentError?: string }> {
    if (!params.venueRef) {
      return {
        acknowledged: false,
        acknowledgmentError: 'venue response did not include an order id',
      };
    }
    const ackOrder = this.ackOrder;
    if (!ackOrder) {
      return { acknowledged: false, acknowledgmentError: 'acknowledgment client is unavailable' };
    }
    try {
      await ackOrder(params);
      return { acknowledged: true };
    } catch (error) {
      return {
        acknowledged: false,
        acknowledgmentError: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async fetchOpenOrders(owner: string, symbol: string): Promise<AccountOpenOrderRow[]> {
    const raw = await this.fetchJson<{ status?: string; data?: { orders?: unknown[] } }>(
      'GET',
      `${this.#dataApiUrl}/api/v1/accounts/${encodeURIComponent(owner)}?symbol=${encodeURIComponent(symbol)}`,
    );

    const orders = Array.isArray(raw?.data?.orders) ? raw.data.orders : [];
    const normalized: AccountOpenOrderRow[] = [];
    for (let i = 0; i < orders.length; i++) {
      const row = normalizePascalOrder(orders[i], owner);
      if (row !== null) normalized.push(row);
    }
    return normalized;
  }

  async fetchAccountFills(owner: string, symbol: string, limit = 100): Promise<unknown[]> {
    const raw = await this.fetchJson<{ status?: string; data?: { items?: unknown[] } }>(
      'GET',
      `${this.#dataApiUrl}/api/v1/accounts/${encodeURIComponent(owner)}/fills?symbols=${encodeURIComponent(symbol)}&limit=${limit}`,
    );
    return Array.isArray(raw?.data?.items) ? raw.data.items : [];
  }

  async fetchMarket(symbol: string): Promise<Record<string, unknown>> {
    const raw = await this.fetchJson<{ status?: string; data?: unknown[] }>(
      'POST',
      `${this.#dataApiUrl}/api/v1/markets/search`,
      { symbols: [symbol], events: [], games: [] },
    );
    const list = Array.isArray(raw?.data) ? raw.data : [];
    for (let i = 0; i < list.length; i++) {
      const rec = asRecord(list[i]);
      if (rec?.symbol === symbol) return rec;
    }
    throw new PredictefyError({
      status: 404,
      code: 'MARKET_NOT_FOUND',
      message: `Pascal market ${symbol} not found`,
      retryable: false,
      exchange: 'pascal',
    });
  }
}
