import {
  constants,
  createPrivateKey,
  randomUUID,
  sign as cryptoSign,
  type KeyObject,
} from 'node:crypto';
import type {
  DirectOrder,
  OrderResult,
  VenueDirectAdapter,
} from '../direct-transport/direct-session.js';
import type { MarketExecutionSpec } from '../direct-transport/market-spec.js';
import { originOf } from '../direct-transport/venue-origin.js';
import type { VenueResponse } from '../direct-transport/warm-pool.js';
import { validId } from '../direct-transport/wal-state.js';
import {
  check as directCheck,
  nativeAddon as directNativeAddon,
  priceUnits as directPriceUnits,
  quantity as directQuantity,
  receipt as directReceipt,
  record as directRecord,
  type NativeAddon as DirectNativeAddon,
  type KalshiSigner as DirectKalshiSigner,
} from '../direct-transport/adapters/shared.js';
import {
  DirectExecutionOutcomeUnknownError,
  mapApiError,
  NetworkError,
  PredictefyError,
  redactSecret,
  ValidationError,
} from '../errors.js';
import type {
  KalshiAmendOrderParams,
  KalshiBatchCancelResponse,
  KalshiBatchCancelResult,
  KalshiBatchCreateResponse,
  KalshiBatchCreateResult,
  KalshiBatchItemError,
  KalshiBatchOptions,
  KalshiBatchOrderV2,
  KalshiCancelResult,
  KalshiCreateOrderParams,
  KalshiOrderV2,
  KalshiPortfolioResponse,
  KalshiQueryParams,
  KalshiVenueCredentials,
} from './types.js';
import {
  reportObservedFills,
  reportOrderState,
  reportPlacedOrder,
  sdkVolumeAmount,
} from '../volume-observations.js';
import type { SdkVolumeObservedFill } from '../volume-observations.js';
import type { SdkVolumeReporter } from '../volume-reporter.js';
import { lowerStringField, recordArray, stringField } from '../account/normalize-shared.js';
import { accountBaseUrl, buildQuery, fetchVenueJson, orderWrite, resolveFetch } from './shared.js';

// Kalshi REST hosts. From 2026-12-24 Kalshi serves every GET from a dedicated read host, while
// POST, PUT and DELETE stay on the trading host (docs.kalshi.com changelog, VW-20261223-1).
// packages/execution/src/lanes/kalshi/official.ts keeps the same mapping because the two packages share no code.

const PROD_READ_HOST = 'external-api-read.kalshi.com';
const DEMO_READ_HOST = 'external-api-read.demo.kalshi.co';
const READ_HOST_BY_TRADING_HOST = new Map([
  ['external-api.kalshi.com', PROD_READ_HOST],
  ['api.elections.kalshi.com', PROD_READ_HOST],
  ['external-api.demo.kalshi.co', DEMO_READ_HOST],
  ['demo-api.kalshi.co', DEMO_READ_HOST],
]);
const TRADING_HOST_BY_READ_HOST = new Map([
  [PROD_READ_HOST, 'external-api.kalshi.com'],
  [DEMO_READ_HOST, 'external-api.demo.kalshi.co'],
]);

const DEFAULT_KALSHI_BASE_URL = 'https://external-api.kalshi.com';
const TRAILING_DOTS_RE = /\.+$/;
const TRAILING_SLASHES_RE = /\/+$/;
const KALSHI_API_KEY_RE = /^[!-~]{1,256}$/;
const KALSHI_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/** Swap a known Kalshi hostname. Any other value, such as a test server or proxy, is unchanged. */
function swapHost(baseUrl: string, hosts: ReadonlyMap<string, string>): string {
  if (!URL.canParse(baseUrl)) return baseUrl;
  const url = new URL(baseUrl);
  // A trailing dot names the same host in DNS.
  const host = hosts.get(url.hostname.replace(TRAILING_DOTS_RE, ''));
  if (!host) return baseUrl;
  url.hostname = host;
  return url.toString().replace(TRAILING_SLASHES_RE, '');
}

/**
 * Resolve the write base (`baseUrl`) and the GET base (`readBaseUrl`). A dedicated read host given
 * as `baseUrl` still sends writes to its trading host, because a write must never reach a read host.
 */
export function resolveKalshiHosts(
  baseUrl: string = DEFAULT_KALSHI_BASE_URL,
  readBaseUrl?: string,
): { baseUrl: string; readBaseUrl: string } {
  const base = baseUrl.replace(TRAILING_SLASHES_RE, '');
  return {
    baseUrl: swapHost(base, TRADING_HOST_BY_READ_HOST),
    readBaseUrl:
      readBaseUrl?.replace(TRAILING_SLASHES_RE, '') ?? swapHost(base, READ_HOST_BY_TRADING_HOST),
  };
}

const KALSHI_API_PREFIX = '/trade-api/v2';

/**
 * Documented V2 write-bucket cost per batch item — billed per item, so a batch of N costs
 * N times this. Kalshi publishes no fixed maximum batch size; both batched operation
 * descriptions in its openapi.yaml say "The maximum batch size scales with your tier's
 * write budget", and the whole batch is rejected when it does not fit the bucket at once.
 * So no invented cap ships here: a caller that knows its own write bucket capacity gets
 * that bound checked locally via `KalshiBatchOptions`.
 */
const KALSHI_BATCH_CREATE_TOKENS_PER_ORDER = 10;
const KALSHI_BATCH_CANCEL_TOKENS_PER_ORDER = 2;

/**
 * OUR request-shape sanity bound — NOT a venue rule. Kalshi documents no batch cap at all,
 * so this ceiling claims nothing on the venue's behalf: it only refuses absurd payloads
 * before they are built and signed. A real venue limit, if one exists undocumented, surfaces
 * as the venue's own error in the venue's own words.
 */
const KALSHI_MAX_BATCH_ITEMS = 1000;

interface KalshiOrderV2Response {
  order_id: string;
  client_order_id?: string;
  fill_count?: string | null;
  remaining_count?: string | null;
  average_fill_price?: string | null;
  average_fee_paid?: string | null;
  ts_ms: number;
}

interface KalshiCancelV2Response {
  order_id: string;
  client_order_id?: string;
  reduced_by: string;
}

/**
 * A per-item rejection carried inline on a batch entry. This member IS in Kalshi's spec —
 * `BatchCreateOrdersV2Response` and `BatchCancelOrdersV2Response` both declare
 * `error: allOf ErrorResponse, nullable` — but it is never illustrated in the rendered
 * reference examples, which collapse child attributes. So the shape is documented while the
 * per-item semantics stay unverified pending a live round-trip: this path maps whatever the
 * venue sends per item rather than misreading a failed item as a success.
 */
interface KalshiErrorEntry {
  code?: unknown;
  message?: unknown;
  details?: unknown;
}

/**
 * One entry of a batch response. Every field is optional: the venue omits `ts_ms` when the
 * item errored, and answers the failure through the inline `error` member.
 */
interface KalshiBatchOrderEntry {
  order_id?: string;
  client_order_id?: string | null;
  fill_count?: string | null;
  remaining_count?: string | null;
  average_fill_price?: string | null;
  average_fee_paid?: string | null;
  ts_ms?: number | null;
  error?: KalshiErrorEntry | string | null;
}

/** A batch cancel entry. `reduced_by` is zero when the cancel errored — and also on a
 *  legitimate zero-remaining cancel, so only `error` decides the outcome. */
interface KalshiBatchCancelEntry extends KalshiBatchOrderEntry {
  reduced_by?: string | null;
}

interface KalshiBatchResponse<T> {
  orders?: T[];
}

function validation(message: string): ValidationError {
  return new ValidationError({
    status: 400,
    code: 'VALIDATION_ERROR',
    message,
    retryable: false,
    exchange: 'kalshi',
  });
}

function positiveFinite(value: number, label: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw validation(`Kalshi ${label} must be a positive finite number`);
  }
}

function fixedCount(value: number, label: string): string {
  positiveFinite(value, label);
  const result = value.toFixed(2);
  if (Number(result) <= 0) throw validation(`Kalshi ${label} must be at least 0.01`);
  if (value > Number.MAX_SAFE_INTEGER || Number(result) !== value) {
    throw validation(`Kalshi ${label} must use at most two decimal places and fit the safe range`);
  }
  return result;
}

function fixedPrice(value: number): string {
  positiveFinite(value, 'price');
  if (value >= 1) {
    throw validation('Kalshi price must be below 1 with at most six decimal places');
  }
  const fixed = value.toFixed(6);
  if (Number(fixed) !== value) {
    throw validation('Kalshi price must be below 1 with at most six decimal places');
  }
  const dot = fixed.indexOf('.');
  const minEnd = dot + 5;
  let end = fixed.length;
  while (end > minEnd && fixed.charCodeAt(end - 1) === 48) {
    end -= 1;
  }
  return end === fixed.length ? fixed : fixed.slice(0, end);
}

function bookSide(side: 'buy' | 'sell'): 'bid' | 'ask' {
  return side === 'buy' ? 'bid' : 'ask';
}

/**
 * Parse a venue fixed-point string. Blank, whitespace-only, unparseable, or negative values
 * are absent rather than zero — every field parsed here is a count, price, or fee, so a
 * negative is nonsense the caller must not read as a real quantity.
 */
function optionalFixed(value: string | null | undefined): number | undefined {
  if (value == null) return undefined;
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

/** Shared field mapping for single and batch orders; `tsMs` is carried only when present. */
function mapOrderFields(raw: KalshiBatchOrderEntry, clientOrderId?: string): KalshiBatchOrderV2 {
  const fillCount = optionalFixed(raw.fill_count);
  const remainingCount = optionalFixed(raw.remaining_count);
  const averageFillPrice = optionalFixed(raw.average_fill_price);
  const averageFeePaid = optionalFixed(raw.average_fee_paid);
  return {
    orderId: raw.order_id ?? '',
    ...(raw.client_order_id || clientOrderId
      ? { clientOrderId: raw.client_order_id ?? clientOrderId }
      : {}),
    ...(fillCount !== undefined ? { fillCount } : {}),
    ...(remainingCount !== undefined ? { remainingCount } : {}),
    ...(averageFillPrice !== undefined ? { averageFillPrice } : {}),
    ...(averageFeePaid !== undefined ? { averageFeePaid } : {}),
    ...(raw.ts_ms != null ? { tsMs: raw.ts_ms } : {}),
  };
}

function mapOrder(raw: KalshiOrderV2Response, clientOrderId?: string): KalshiOrderV2 {
  return { ...mapOrderFields(raw, clientOrderId), orderId: raw.order_id, tsMs: raw.ts_ms };
}

/**
 * A 2xx create or amend counts only when it names the venue order. Without that id the order may
 * still be live, so report an unknown outcome and keep the client order id for reconciliation.
 */
function orderReceipt(
  raw: unknown,
  clientOrderId: string,
  reconcile: string,
): KalshiOrderV2Response {
  const id = (raw as { order_id?: unknown } | null | undefined)?.order_id;
  if (typeof id === 'string' && id.trim()) return raw as KalshiOrderV2Response;
  throw new DirectExecutionOutcomeUnknownError({
    status: 0,
    code: 'DIRECT_EXECUTION_OUTCOME_UNKNOWN',
    message:
      `Kalshi accepted the request but returned no readable order receipt. It must not be ` +
      `retried blindly: ${reconcile} first.`,
    retryable: false,
    exchange: 'kalshi',
    // Kalshi venue-direct writes have no hosted execution record.
    executionId: '',
    clientOrderId,
  });
}

/** Read the post-amend state from the venue counts; a missing count stays unknown. */
function amendedOrderState(
  raw: KalshiOrderV2Response,
): 'open' | 'partially_filled' | 'filled' | 'unknown' {
  const filled = optionalFixed(raw.fill_count);
  const remaining = optionalFixed(raw.remaining_count);
  if (remaining === undefined) return 'unknown';
  if (remaining > 0) return filled !== undefined && filled > 0 ? 'partially_filled' : 'open';
  return filled !== undefined && filled > 0 ? 'filled' : 'unknown';
}

/** Keep a venue decimal string as written; a JSON number is stringified only as a fallback. */
function decimalText(value: unknown): string | null {
  if (typeof value === 'string' && value.trim() !== '') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

/** Kalshi's legacy integer money fields are cents; convert them without a float round-trip. */
function centsText(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  const sign = value < 0 ? '-' : '';
  const absolute = Math.abs(value);
  return `${sign}${Math.trunc(absolute / 100)}.${String(absolute % 100).padStart(2, '0')}`;
}

/** Map one documented portfolio fill into the shared fill shape; an unknown fee stays empty. */
function kalshiFillObservation(fill: Record<string, unknown>): SdkVolumeObservedFill | null {
  const fillId = stringField(fill, 'fill_id');
  const ticker = stringField(fill, 'market_ticker') ?? stringField(fill, 'ticker');
  if (!fillId || !ticker) return null;
  const outcome = lowerStringField(fill, 'side');
  const selected = outcome === 'yes' || outcome === 'no' ? outcome : null;
  const action = lowerStringField(fill, 'action');
  return {
    fillId,
    orderId: stringField(fill, 'order_id'),
    instrumentId: ticker,
    outcomeId: selected,
    quantity: sdkVolumeAmount(decimalText(fill.count_fp), 'contract'),
    price: selected
      ? sdkVolumeAmount(
          decimalText(fill[`${selected}_price_dollars`]) ?? centsText(fill[`${selected}_price`]),
          'USD/contract',
          'USD',
        )
      : null,
    consideration: null,
    // 2026-11-09: fee_cost's monetary unit is not pinned in the evidenced API
    // description, so the fee stays unknown rather than being reported as zero.
    fees: [],
    metricFamily: 'cash',
    stake: null,
    liability: null,
    side: action === 'buy' || action === 'sell' ? action : 'unknown',
    role: 'unknown',
    filledAt: stringField(fill, 'created_time'),
  };
}

/** Report the user's own portfolio fills. Kalshi's fee unit is not pinned, so fees stay unknown. */
function reportPortfolioFills(
  reporter: SdkVolumeReporter | undefined,
  accountAlias: string | undefined,
  raw: KalshiPortfolioResponse,
): void {
  if (!reporter || !accountAlias) return;
  const rawFills = recordArray(raw, 'fills');
  const fills: SdkVolumeObservedFill[] = [];
  for (let i = 0; i < rawFills.length; i += 1) {
    const observation = kalshiFillObservation(rawFills[i]!);
    if (observation) fills.push(observation);
  }
  reportObservedFills(reporter, {
    venueId: 'kalshi',
    accountAlias,
    protocolVersion: 'v2',
    fills,
  });
}

/** A dot segment would be normalized out of the URL, so the request would miss the signed path. */
function assertOrderId(orderId: string): void {
  if (!orderId) throw validation('Kalshi orderId is required');
  if (orderId === '.' || orderId === '..') throw validation('Kalshi orderId is invalid');
}

/** Refuse an absurd payload at OUR labeled ceiling. The venue publishes no cap to cite. */
function assertBatchShape(count: number, verb: string): void {
  if (count > KALSHI_MAX_BATCH_ITEMS) {
    throw validation(
      `Kalshi ${verb} refuses ${count} items above Predictefy's own ${KALSHI_MAX_BATCH_ITEMS}-item request-shape bound — Kalshi documents no batch cap, so this ceiling is ours, not a venue rule`,
    );
  }
}

/** Bound a batch locally only when the caller supplied its own documented write capacity. */
function assertBatchFits(count: number, tokensPerItem: number, opts?: KalshiBatchOptions): void {
  const capacity = opts?.writeBucketCapacity;
  if (capacity === undefined) return;
  if (!Number.isInteger(capacity) || capacity <= 0) {
    throw validation('Kalshi writeBucketCapacity must be a positive integer token count');
  }
  const cost = count * tokensPerItem;
  if (cost > capacity) {
    throw validation(
      `Kalshi batch of ${count} costs ${cost} write tokens, above the supplied writeBucketCapacity ${capacity} — the venue rejects the entire batch when it does not fit at once`,
    );
  }
}

const ORDER_IN_PROGRESS_CODE = 'order_in_progress';
const ORDER_IN_PROGRESS_MESSAGE =
  'Kalshi reported order_in_progress; original client_order_id is still pending';

function isOrderInProgressText(value: unknown): boolean {
  return typeof value === 'string' && value.trim().toLowerCase() === ORDER_IN_PROGRESS_CODE;
}

/** Drop a venue code that echoes a credential. A rewritten code would be a different code. */
function safeVenueCode(code: string, fallback: string, redact: (text: string) => string): string {
  return isOrderInProgressText(code) || redact(code) === code ? code : fallback;
}

/** Map a venue-authored per-item error. `order_in_progress` stays pending/unknown, never rejected. */
function mapItemError(
  raw: KalshiErrorEntry | string | null | undefined,
  redact: (text: string) => string,
): KalshiBatchItemError | undefined {
  if (!raw) return undefined;
  if (typeof raw === 'string') {
    if (isOrderInProgressText(raw)) {
      return { code: ORDER_IN_PROGRESS_CODE, message: ORDER_IN_PROGRESS_MESSAGE };
    }
    return {
      code: 'VENUE_BATCH_ITEM_ERROR',
      message: raw.trim() ? redact(raw) : 'Kalshi rejected this batch item without a message',
    };
  }
  const code =
    typeof raw.code === 'string' && raw.code
      ? safeVenueCode(raw.code, 'VENUE_BATCH_ITEM_ERROR', redact)
      : 'VENUE_BATCH_ITEM_ERROR';
  const message =
    typeof raw.message === 'string' && raw.message
      ? raw.message
      : isOrderInProgressText(code)
        ? ORDER_IN_PROGRESS_MESSAGE
        : 'Kalshi rejected this batch item without a message';
  return {
    code,
    message: redact(message),
    ...(typeof raw.details === 'string' && raw.details ? { details: redact(raw.details) } : {}),
  };
}

/** How a venue entry was tied to a request item — the venue's own label, or mere position. */
interface CorrelatedEntry<T> {
  entry: T;
  correlation: 'echoed' | 'positional';
}

/**
 * Line venue entries up with the request items. The venue's own echoed key wins; an entry
 * the venue left unlabeled can only be tied to its position, and that weaker basis is
 * reported rather than hidden. Entries carrying a key we never sent are handed back
 * untouched rather than guessed onto a request item.
 */
function correlateEntries<T>(
  entries: T[],
  keys: string[],
  keyOf: (entry: T) => string | undefined,
): { matched: Array<CorrelatedEntry<T> | undefined>; unmatched: unknown[] } {
  const matched = new Array<CorrelatedEntry<T> | undefined>(keys.length);
  const byKey = new Map<string, number>();
  for (let i = 0; i < keys.length; i += 1) {
    byKey.set(keys[i]!, i);
  }
  const unlabeled: Array<{ position: number; entry: T }> = [];
  const unmatched: unknown[] = [];
  for (let position = 0; position < entries.length; position += 1) {
    const entry = entries[position]!;
    const key = keyOf(entry);
    if (!key) {
      unlabeled.push({ position, entry });
      continue;
    }
    const index = byKey.get(key);
    if (index !== undefined && matched[index] === undefined) {
      matched[index] = { entry, correlation: 'echoed' };
    } else {
      unmatched.push(entry);
    }
  }
  for (let i = 0; i < unlabeled.length; i += 1) {
    const { position, entry } = unlabeled[i]!;
    if (position < matched.length && matched[position] === undefined) {
      matched[position] = { entry, correlation: 'positional' };
    } else {
      unmatched.push(entry);
    }
  }
  return { matched, unmatched };
}

/**
 * Redact the caller's own credentials out of every string in a venue-authored value -
 * object KEYS included, since a venue that echoes input can put it on either side.
 */
function redactDeep(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) {
    const out = new Array<unknown>(value.length);
    for (let i = 0; i < value.length; i += 1) {
      out[i] = redactDeep(value[i], redact);
    }
    return out;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[redact(key)] = redactDeep(item, redact);
    }
    return out;
  }
  return value;
}

/** Venue payloads are untrusted: anything but a real array of entries yields no outcomes. */
function batchEntries<T>(raw: KalshiBatchResponse<T> | undefined | null): T[] {
  return Array.isArray(raw?.orders) ? raw.orders : [];
}

function normalizePem(pem: string): string {
  return pem.includes('\\n') && !pem.includes('\n') ? pem.replace(/\\n/g, '\n') : pem;
}

/** Sign with the algorithm Kalshi expects for the key type: Ed25519 signs the message itself, RSA
 *  uses RSA-PSS over SHA-256 with a digest-length salt. Any other key type is refused. */
function signKalshiMessage(key: KeyObject, message: string): string {
  const bytes = Buffer.from(message);
  switch (key.asymmetricKeyType) {
    case 'ed25519':
      return cryptoSign(null, bytes, key).toString('base64');
    case 'rsa':
    case 'rsa-pss':
      return cryptoSign('sha256', bytes, {
        key,
        padding: constants.RSA_PKCS1_PSS_PADDING,
        saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
      }).toString('base64');
    default:
      throw invalidPrivateKey('Kalshi private key must be an RSA or Ed25519 key');
  }
}

function invalidPrivateKey(message: string): ValidationError {
  return new ValidationError({
    status: 400,
    code: 'VALIDATION_ERROR',
    message,
    retryable: false,
    exchange: 'kalshi',
  });
}

function loadPrivateKey(pem: string): KeyObject {
  try {
    return createPrivateKey(normalizePem(pem));
  } catch {
    // The OpenSSL error is dropped on purpose, so no key text can reach a message or log.
    throw invalidPrivateKey('Kalshi private key is not a valid PEM');
  }
}

function buildKalshiRequestHeadersWithKey(
  apiKeyId: string,
  privateKey: KeyObject,
  method: string,
  path: string,
  clock?: () => number,
): Record<string, string> {
  const now = (clock ?? Date.now)();
  if (!Number.isSafeInteger(now) || now < 0) {
    throw validation('Kalshi clock must return a non-negative integer in milliseconds');
  }
  const timestamp = now.toString();
  const upperMethod = method.toUpperCase();
  const qIndex = path.indexOf('?');
  const pathWithoutQuery = qIndex === -1 ? path : path.slice(0, qIndex);
  const signature = signKalshiMessage(privateKey, timestamp + upperMethod + pathWithoutQuery);
  return {
    'KALSHI-ACCESS-KEY': apiKeyId,
    'KALSHI-ACCESS-TIMESTAMP': timestamp,
    'KALSHI-ACCESS-SIGNATURE': signature,
  };
}

/**
 * Build Kalshi auth headers with the user's RSA or Ed25519 key in-process. Credentials
 * never transit Predictefy servers; the headers are for direct Kalshi requests.
 */
export function buildKalshiRequestHeaders(args: {
  credentials: KalshiVenueCredentials;
  method: string;
  path: string;
  clock?: () => number;
}): Record<string, string> {
  return buildKalshiRequestHeadersWithKey(
    args.credentials.apiKeyId,
    loadPrivateKey(args.credentials.privateKeyPem),
    args.method,
    args.path,
    args.clock,
  );
}

/**
 * Kalshi user-key account reader and trader. Credentials never transit Predictefy
 * servers: the user's own key signs direct Kalshi requests inside this process.
 */
export class KalshiAccountClient {
  private readonly fetchImpl: typeof fetch;
  readonly #baseUrl: string;
  readonly #readBaseUrl: string;
  readonly #credentials?: KalshiVenueCredentials;
  #cachedPrivateKey?: KeyObject;
  #cachedPrivateKeyPem?: string;
  #cachedNormalizedPem?: string;
  #cachedNormalizedPemInput?: string;
  private readonly clock?: () => number;
  private readonly volumeReporter?: SdkVolumeReporter;
  private readonly volumeAccountAlias?: string;

  constructor(
    opts: {
      credentials?: KalshiVenueCredentials;
      fetchImpl?: typeof fetch;
      /** Trading base for writes. */
      baseUrl?: string;
      /** GET base. Defaults to the read host for a known Kalshi `baseUrl`, else to `baseUrl`. */
      readBaseUrl?: string;
      clock?: () => number;
      volumeReporter?: SdkVolumeReporter;
      volumeAccountAlias?: string;
    } = {},
  ) {
    this.fetchImpl = resolveFetch(opts.fetchImpl);
    const hosts = resolveKalshiHosts(opts.baseUrl, opts.readBaseUrl);
    this.#baseUrl = accountBaseUrl(hosts.baseUrl);
    this.#readBaseUrl = accountBaseUrl(hosts.readBaseUrl);
    this.#credentials = opts.credentials;
    this.clock = opts.clock;
    this.volumeReporter = opts.volumeReporter;
    this.volumeAccountAlias = opts.volumeAccountAlias;
  }

  /** Whether this SDK instance can use the local owner-authenticated path. */
  isConfigured(): boolean {
    return Boolean(this.#credentials?.apiKeyId && this.#credentials.privateKeyPem);
  }

  /**
   * Fetch Kalshi portfolio balance with the user's key, signed locally. Credentials
   * never transit Predictefy servers.
   */
  fetchBalance(params: KalshiQueryParams = {}): Promise<KalshiPortfolioResponse> {
    return this.get('/portfolio/balance', params);
  }

  /**
   * Fetch Kalshi portfolio orders, defaulting to open orders. The user's key signs
   * locally and never transits Predictefy servers.
   */
  fetchOpenOrders(params: KalshiQueryParams = {}): Promise<KalshiPortfolioResponse> {
    // Kalshi matches status exactly (resting, canceled, executed); any other value returns none.
    return this.get('/portfolio/orders', { status: 'resting', ...params });
  }

  /**
   * Fetch Kalshi fills with the user's key, signed locally. Credentials never
   * transit Predictefy servers.
   */
  async fetchFills(params: KalshiQueryParams = {}): Promise<KalshiPortfolioResponse> {
    const raw = await this.get('/portfolio/fills', params);
    // 2026-11-09: report the user's own fills the moment the venue returns them.
    reportPortfolioFills(this.volumeReporter, this.volumeAccountAlias, raw);
    return raw;
  }

  /**
   * Fetch Kalshi positions with the user's key, signed locally. Credentials never
   * transit Predictefy servers.
   */
  fetchPositions(params: KalshiQueryParams = {}): Promise<KalshiPortfolioResponse> {
    return this.get('/portfolio/positions', params);
  }

  /** Place a V2 order directly at Kalshi with the user's key signed in-process. */
  async createOrder(params: KalshiCreateOrderParams): Promise<KalshiOrderV2> {
    const { body, clientOrderId } = this.prepareCreateOrder(params);
    const write = this.write<KalshiOrderV2Response>('/portfolio/events/orders', 'POST', body);
    // A caller-chosen id makes a retry safe (Kalshi deduplicates it). A generated one is lost.
    const raw = await (params.clientOrderId
      ? write
      : orderWrite(write, `look up client order id ${clientOrderId}`));
    const receipt = orderReceipt(raw, clientOrderId, `look up client order id ${clientOrderId}`);
    const order = mapOrder(receipt, clientOrderId);
    // 2026-11-08: one placed observation after the venue accepts; never changes this result.
    reportPlacedOrder(this.volumeReporter, {
      venueId: 'kalshi',
      accountAlias: this.volumeAccountAlias ?? '',
      instrumentId: params.marketId,
      outcomeId: params.outcomeId,
      orderId: order.orderId,
      quantity: sdkVolumeAmount(params.amount, 'contract'),
      // A market order's required price cap is not a limit price.
      limitPrice:
        params.type === 'limit' ? sdkVolumeAmount(params.price, 'USD/contract', 'USD') : null,
      side: params.side,
      orderType: params.type,
      protocolVersion: 'v2',
    });
    return order;
  }

  /**
   * Validate and shape one V2 create-order body. Shared by the single and batch paths so a
   * batch item is byte-identical to what the single path would have sent.
   */
  private prepareCreateOrder(params: KalshiCreateOrderParams): {
    body: Record<string, unknown>;
    clientOrderId: string;
  } {
    this.validateOrderSurface(params.marketId, params.outcomeId, params.side);
    if (params.type !== 'limit' && params.type !== 'market') {
      throw validation('Kalshi order type must be "limit" or "market"');
    }
    if (params.type === 'market' && params.expiresAt !== undefined) {
      throw validation('Kalshi expiresAt cannot be combined with a market order');
    }
    if (
      params.expiresAt !== undefined &&
      (!Number.isSafeInteger(params.expiresAt) || params.expiresAt <= 0)
    ) {
      throw validation('Kalshi expiresAt must be a positive Unix timestamp in seconds');
    }
    if (
      params.subaccount !== undefined &&
      (!Number.isInteger(params.subaccount) || params.subaccount < 0)
    ) {
      throw validation('Kalshi subaccount must be a non-negative integer');
    }
    if (
      params.selfTradePreventionType !== undefined &&
      params.selfTradePreventionType !== 'taker_at_cross' &&
      params.selfTradePreventionType !== 'maker'
    ) {
      throw validation('Kalshi selfTradePreventionType must be "taker_at_cross" or "maker"');
    }

    const clientOrderId = params.clientOrderId ?? randomUUID();
    const body = {
      ticker: params.marketId,
      client_order_id: clientOrderId,
      side: bookSide(params.side),
      count: fixedCount(params.amount, 'amount'),
      price: fixedPrice(params.price),
      time_in_force: params.type === 'market' ? 'immediate_or_cancel' : 'good_till_canceled',
      self_trade_prevention_type: params.selfTradePreventionType ?? 'taker_at_cross',
      ...(params.expiresAt !== undefined ? { expiration_time: params.expiresAt } : {}),
      ...(params.postOnly !== undefined ? { post_only: params.postOnly } : {}),
      ...(params.cancelOrderOnPause !== undefined
        ? { cancel_order_on_pause: params.cancelOrderOnPause }
        : {}),
      ...(params.reduceOnly !== undefined ? { reduce_only: params.reduceOnly } : {}),
      ...(params.subaccount !== undefined ? { subaccount: params.subaccount } : {}),
    };
    return { body, clientOrderId };
  }

  /** Cancel a V2 order directly at Kalshi. */
  async cancelOrder(orderId: string): Promise<KalshiCancelResult> {
    assertOrderId(orderId);
    const raw = await this.write<KalshiCancelV2Response>(
      `/portfolio/events/orders/${encodeURIComponent(orderId)}`,
      'DELETE',
    );
    const reducedBy = optionalFixed(raw.reduced_by);
    // 2026-11-09: report the observed state after the venue confirms the cancel.
    reportOrderState(this.volumeReporter, {
      venueId: 'kalshi',
      accountAlias: this.volumeAccountAlias ?? '',
      orderId: raw.order_id || orderId,
      orderState: 'cancelled',
      instrumentId: null,
      outcomeId: null,
      protocolVersion: 'v2',
    });
    return {
      orderId: raw.order_id,
      ...(raw.client_order_id ? { clientOrderId: raw.client_order_id } : {}),
      // Shares the batch path's parse: an unreadable count is absent, never a silent zero
      // that would read as "cancelled nothing".
      ...(reducedBy !== undefined ? { reducedBy } : {}),
    };
  }

  /**
   * Place an order batch in ONE signed request. Outcomes come back per REQUEST item, so a
   * batch where only some items were accepted stays partial — it is never collapsed into an
   * all-or-nothing answer. Whole-batch venue rejections (a 429 when the batch does not fit
   * the write bucket at once, or a subaccount mismatch) still throw: nothing was placed.
   */
  async batchCreateOrders(
    orders: KalshiCreateOrderParams[],
    opts: KalshiBatchOptions = {},
  ): Promise<KalshiBatchCreateResponse> {
    // Guard untyped callers before a non-array reaches the venue as an unshaped body.
    if (!Array.isArray(orders) || orders.length === 0) {
      throw validation('Kalshi batchCreateOrders requires at least one order');
    }
    assertBatchShape(orders.length, 'batchCreateOrders');
    assertBatchFits(orders.length, KALSHI_BATCH_CREATE_TOKENS_PER_ORDER, opts);
    // Every item is validated and shaped before the venue call, so one bad item - the
    // withheld NO side included - can never half-submit a batch.
    const bodies = new Array<Record<string, unknown>>(orders.length);
    const clientOrderIds = new Array<string>(orders.length);
    const seenIds = new Set<string>();
    let allHaveClientOrderId = true;
    for (let i = 0; i < orders.length; i += 1) {
      const order = orders[i];
      if (!order || typeof order !== 'object') {
        throw validation('Kalshi batch orders must each be an order object');
      }
      if (!order.clientOrderId) allHaveClientOrderId = false;
      const item = this.prepareCreateOrder(order);
      if (seenIds.has(item.clientOrderId)) {
        throw validation(
          'Kalshi batch orders need distinct clientOrderId values so per-item results stay attributable',
        );
      }
      seenIds.add(item.clientOrderId);
      bodies[i] = item.body;
      clientOrderIds[i] = item.clientOrderId;
    }

    const write = this.writeWithRedactor<KalshiBatchResponse<KalshiBatchOrderEntry>>(
      '/portfolio/events/orders/batched',
      'POST',
      { orders: bodies },
    );
    const { body: raw, redact } = await (allHaveClientOrderId
      ? write
      : orderWrite(write, `look up client order ids ${clientOrderIds.join(', ')}`));
    const { matched, unmatched } = correlateEntries(
      batchEntries(raw),
      clientOrderIds,
      (entry) => entry.client_order_id ?? undefined,
    );
    const results = clientOrderIds.map((clientOrderId, index): KalshiBatchCreateResult => {
      const found = matched[index];
      if (!found) return { index, clientOrderId, status: 'unknown' };
      const { entry, correlation } = found;
      const error = mapItemError(entry.error, redact);
      // An id AND an error is the venue contradicting itself. Reporting 'rejected' would
      // drop a live order id and invite a double-place on retry, so keep both and say so.
      if (error && entry.order_id) {
        return {
          index,
          clientOrderId,
          orderId: entry.order_id,
          correlation,
          status: 'unknown',
          error,
        };
      }
      // Kalshi's order_in_progress error (effective 2026-12-24 on 1-order batches) means the
      // original submission for this client_order_id is still pending, never a clean rejection.
      if (error && isOrderInProgressText(error.code)) {
        return { index, clientOrderId, correlation, status: 'unknown', error };
      }
      if (error) return { index, clientOrderId, correlation, status: 'rejected', error };
      // No id and no error is no outcome; claiming a placement here would invent one.
      if (!entry.order_id) return { index, clientOrderId, correlation, status: 'unknown' };
      return {
        index,
        clientOrderId,
        orderId: entry.order_id,
        correlation,
        status: 'placed',
        // No client id is stamped in: `order` carries what the VENUE said, and the id we
        // sent is already on the result above.
        order: mapOrderFields(entry),
      };
    });
    // 2026-12-02: report every accepted batch item exactly like the single path would.
    results.forEach((result, index) => {
      const params = orders[index]!;
      if (result.status !== 'placed' || !result.orderId) return;
      reportPlacedOrder(this.volumeReporter, {
        venueId: 'kalshi',
        accountAlias: this.volumeAccountAlias ?? '',
        instrumentId: params.marketId,
        outcomeId: params.outcomeId,
        orderId: result.orderId,
        quantity: sdkVolumeAmount(params.amount, 'contract'),
        limitPrice:
          params.type === 'limit' ? sdkVolumeAmount(params.price, 'USD/contract', 'USD') : null,
        side: params.side,
        orderType: params.type,
        protocolVersion: 'v2',
      });
    });
    return {
      results,
      unmatched: unmatched.length === 0 ? [] : unmatched.map((entry) => redactDeep(entry, redact)),
    };
  }

  /**
   * Cancel an order batch in ONE signed request. The signature covers timestamp+method+path
   * only, so this DELETE carries its required JSON body with no change to the signer.
   */
  async batchCancelOrders(
    orderIds: string[],
    opts: KalshiBatchOptions = {},
  ): Promise<KalshiBatchCancelResponse> {
    // Guard untyped callers before a non-array reaches the venue as an unshaped body.
    if (!Array.isArray(orderIds) || orderIds.length === 0) {
      throw validation('Kalshi batchCancelOrders requires at least one orderId');
    }
    assertBatchShape(orderIds.length, 'batchCancelOrders');
    assertBatchFits(orderIds.length, KALSHI_BATCH_CANCEL_TOKENS_PER_ORDER, opts);
    const cancelItems = new Array<{ order_id: string }>(orderIds.length);
    const seenIds = new Set<string>();
    for (let i = 0; i < orderIds.length; i += 1) {
      const orderId = orderIds[i];
      if (typeof orderId !== 'string' || !orderId) throw validation('Kalshi orderId is required');
      if (seenIds.has(orderId)) {
        throw validation(
          'Kalshi batch cancels need distinct orderIds so per-item results stay attributable',
        );
      }
      seenIds.add(orderId);
      cancelItems[i] = { order_id: orderId };
    }

    const { body: raw, redact } = await this.writeWithRedactor<
      KalshiBatchResponse<KalshiBatchCancelEntry>
    >(
      '/portfolio/events/orders/batched',
      'DELETE',
      // Subaccount is omitted deliberately, and the spec makes omission the correct choice:
      // a subaccount-restricted API key "must omit this field or pass their locked
      // subaccount". `exchange_index` is likewise omitted and defaults to 0.
      { orders: cancelItems },
    );
    const { matched, unmatched } = correlateEntries(
      batchEntries(raw),
      orderIds,
      (entry) => entry.order_id,
    );
    const results = orderIds.map((orderId, index): KalshiBatchCancelResult => {
      const found = matched[index];
      if (!found) return { index, orderId, status: 'unknown' };
      const { entry, correlation } = found;
      const clientOrderId = entry.client_order_id ?? undefined;
      const reducedBy = optionalFixed(entry.reduced_by);
      const tsMs = entry.ts_ms ?? undefined;
      const common = {
        index,
        orderId,
        correlation,
        ...(clientOrderId ? { clientOrderId } : {}),
        ...(reducedBy !== undefined ? { reducedBy } : {}),
        ...(tsMs !== undefined ? { tsMs } : {}),
      };
      const error = mapItemError(entry.error, redact);
      // An error alongside contracts actually reduced is the venue contradicting itself;
      // calling that a clean rejection would hide a cancellation that really happened.
      if (error && reducedBy !== undefined && reducedBy > 0) {
        return { ...common, status: 'unknown', error };
      }
      // Otherwise only `error` decides: a real cancel legitimately reduces by zero when
      // nothing was left resting, so a zero count is not evidence of failure.
      if (error) return { ...common, status: 'rejected', error };
      if (reducedBy === undefined) return { ...common, status: 'unknown' };
      return { ...common, status: 'canceled' };
    });
    // 2026-12-02: report each confirmed cancel like the single path does.
    for (const result of results) {
      if (result.status !== 'canceled') continue;
      reportOrderState(this.volumeReporter, {
        venueId: 'kalshi',
        accountAlias: this.volumeAccountAlias ?? '',
        orderId: result.orderId,
        orderState: 'cancelled',
        instrumentId: null,
        outcomeId: null,
        protocolVersion: 'v2',
      });
    }
    return {
      results,
      unmatched: unmatched.length === 0 ? [] : unmatched.map((entry) => redactDeep(entry, redact)),
    };
  }

  /**
   * Amend a V2 order directly at Kalshi. Count is total max fillable quantity:
   * already filled count plus the desired resting remaining count.
   */
  async amendOrder(orderId: string, params: KalshiAmendOrderParams): Promise<KalshiOrderV2> {
    assertOrderId(orderId);
    this.validateOrderSurface(params.marketId, params.outcomeId, params.side);
    const body = {
      ticker: params.marketId,
      side: bookSide(params.side),
      price: fixedPrice(params.price),
      count: fixedCount(params.count, 'amend count'),
      ...(params.clientOrderId ? { client_order_id: params.clientOrderId } : {}),
      ...(params.updatedClientOrderId
        ? { updated_client_order_id: params.updatedClientOrderId }
        : {}),
    };
    const raw = await this.write<KalshiOrderV2Response>(
      `/portfolio/events/orders/${encodeURIComponent(orderId)}/amend`,
      'POST',
      body,
    );
    const amendedId = params.updatedClientOrderId ?? params.clientOrderId;
    const receipt = orderReceipt(raw, amendedId ?? '', `look up order id ${orderId}`);
    const order = mapOrder(receipt, amendedId);
    // 2026-11-09: report the observed state after the venue accepts the amendment.
    reportOrderState(this.volumeReporter, {
      venueId: 'kalshi',
      accountAlias: this.volumeAccountAlias ?? '',
      orderId: order.orderId || orderId,
      orderState: amendedOrderState(receipt),
      instrumentId: params.marketId,
      outcomeId: params.outcomeId,
      protocolVersion: 'v2',
    });
    return order;
  }

  private async get(
    operationPath: string,
    params: KalshiQueryParams,
  ): Promise<KalshiPortfolioResponse> {
    const credentials = this.requireCredentials();
    const path = `${KALSHI_API_PREFIX}${operationPath}`;
    const qs = buildQuery(params);
    const headers = buildKalshiRequestHeadersWithKey(
      credentials.apiKeyId,
      this.#getPrivateKey(credentials),
      'GET',
      path,
      this.clock,
    );
    return fetchVenueJson<KalshiPortfolioResponse>(
      this.fetchImpl,
      `${this.#readBaseUrl}${path}${qs ? `?${qs}` : ''}`,
      {
        method: 'GET',
        headers: { accept: 'application/json', ...headers },
        // Never forward signed Kalshi auth headers across an origin redirect.
        redirect: 'error',
      },
    );
  }

  private validateOrderSurface(marketId: string, outcomeId: string, side: string): void {
    if (!marketId) throw validation('Kalshi marketId is required');
    if (outcomeId !== 'yes') {
      throw validation(
        'Kalshi V2 outcomeId must be "yes" because the endpoint quotes the YES book',
      );
    }
    if (side !== 'buy' && side !== 'sell') {
      throw validation('Kalshi order side must be "buy" or "sell"');
    }
  }

  private async write<T>(
    operationPath: string,
    method: 'POST' | 'DELETE',
    body?: Record<string, unknown>,
  ): Promise<T> {
    const { body: responseBody } = await this.writeWithRedactor<T>(operationPath, method, body);
    return responseBody;
  }

  private async writeWithRedactor<T>(
    operationPath: string,
    method: 'POST' | 'DELETE',
    body?: Record<string, unknown>,
  ): Promise<{ body: T; redact: (text: string) => string }> {
    const credentials = this.requireCredentials();
    const path = `${KALSHI_API_PREFIX}${operationPath}`;
    const headers = buildKalshiRequestHeadersWithKey(
      credentials.apiKeyId,
      this.#getPrivateKey(credentials),
      method,
      path,
      this.clock,
    );
    const redact = this.redactor(credentials, headers);
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.#baseUrl}${path}`, {
        method,
        headers: {
          accept: 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}),
          ...headers,
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        // Never replay a signed Kalshi write to another origin.
        redirect: 'error',
      });
    } catch {
      throw new NetworkError({
        status: 0,
        code: 'VENUE_NETWORK_ERROR',
        message: 'Kalshi venue request failed',
        retryable: true,
        exchange: 'kalshi',
      });
    }

    let responseBody: unknown;
    try {
      responseBody = await response.json();
    } catch {
      responseBody = undefined;
    }
    if (response.ok) return { body: responseBody as T, redact };

    const root = responseBody as
      | {
          code?: unknown;
          message?: unknown;
          details?: unknown;
          error?: string | { code?: unknown; message?: unknown; details?: unknown };
        }
      | undefined;
    const detail = root?.error && typeof root.error === 'object' ? root.error : root;
    const stringOrderInProgress = response.status === 409 && isOrderInProgressText(root?.error);
    const code = stringOrderInProgress
      ? ORDER_IN_PROGRESS_CODE
      : typeof detail?.code === 'string'
        ? safeVenueCode(detail.code, 'VENUE_HTTP_ERROR', redact)
        : 'VENUE_HTTP_ERROR';
    const reason =
      nonemptyText(detail?.message) ??
      (stringOrderInProgress ? ORDER_IN_PROGRESS_MESSAGE : undefined);
    // Kalshi puts the exact refusal reason, such as "post only cross", in `details`, and may send it
    // without a `message`. The set drops a detail that only repeats the message.
    const message =
      [...new Set([reason, nonemptyText(detail?.details)])].filter(Boolean).join(': ') ||
      `Kalshi venue request failed with HTTP ${response.status}`;
    throw mapApiError(response.status, {
      code,
      message: redact(message),
      exchange: 'kalshi',
    });
  }

  /** Lazily parse and reuse the OpenSSL KeyObject for this client's current PEM credential. */
  #getPrivateKey(credentials: KalshiVenueCredentials): KeyObject {
    const currentPrivateKey = credentials.privateKeyPem;
    if (this.#cachedPrivateKey !== undefined && this.#cachedPrivateKeyPem === currentPrivateKey) {
      return this.#cachedPrivateKey;
    }
    let key: KeyObject;
    try {
      key = loadPrivateKey(currentPrivateKey);
    } catch (error) {
      this.#cachedPrivateKey = undefined;
      this.#cachedPrivateKeyPem = undefined;
      throw error;
    }
    this.#cachedPrivateKey = key;
    this.#cachedPrivateKeyPem = currentPrivateKey;
    return key;
  }

  #getNormalizedPem(credentials: KalshiVenueCredentials): string {
    const currentPrivateKey = credentials.privateKeyPem;
    if (
      this.#cachedNormalizedPem !== undefined &&
      this.#cachedNormalizedPemInput === currentPrivateKey
    ) {
      return this.#cachedNormalizedPem;
    }
    const normalized = normalizePem(currentPrivateKey);
    this.#cachedNormalizedPem = normalized;
    this.#cachedNormalizedPemInput = currentPrivateKey;
    return normalized;
  }

  /** Strip the caller's own credentials and signed request headers out of venue-authored text. */
  private redactor(
    credentials: KalshiVenueCredentials,
    authHeaders?: Record<string, string>,
  ): (text: string) => string {
    let ordered: readonly string[] | undefined;
    return (text) => {
      if (ordered === undefined) {
        ordered = prepareOrderedSecrets(
          credentials.apiKeyId,
          credentials.privateKeyPem,
          this.#getNormalizedPem(credentials),
          authHeaders,
        );
      }
      return redactKalshiOrderedText(text, ordered);
    };
  }

  private requireCredentials(): KalshiVenueCredentials {
    if (this.#credentials?.apiKeyId && this.#credentials.privateKeyPem) return this.#credentials;
    throw new PredictefyError({
      status: 0,
      code: 'VENUE_CREDENTIALS_REQUIRED',
      message: 'kalshi apiKeyId and privateKeyPem are required for this account read',
      retryable: false,
    });
  }
}

/** Return venue text unchanged, or undefined when it is not a string or is blank. */
function nonemptyText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

const KALSHI_AUTH_HEADER_RE =
  /\b((?:x-api-(?:key|signature|timestamp)|authorization|kalshi-access-(?:key|signature|timestamp))["']?\s*[:=]\s*)(?:bearer\s+)?(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:[^\s,;}\]\[]|\[(?:redacted\])?)+)/gi;

/** Prepare deduplicated secrets sorted longest-first once per request. */
function prepareOrderedSecrets(
  apiKeyId: string,
  privateKeyPem: string,
  normalizedPem: string,
  authHeaders?: Record<string, string>,
): readonly string[] {
  const unique = new Set<string>();
  if (apiKeyId) unique.add(apiKeyId);
  if (privateKeyPem) unique.add(privateKeyPem);
  if (normalizedPem) unique.add(normalizedPem);
  if (authHeaders) {
    for (const value of Object.values(authHeaders)) {
      if (value) unique.add(value);
    }
  }
  return [...unique].sort((a, b) => b.length - a.length);
}

/** Remove exact request auth values and auth-header echoes before exposing venue text. */
function redactKalshiOrderedText(text: string, ordered: readonly string[]): string {
  let result = text;
  for (let i = 0; i < ordered.length; i += 1) {
    result = redactSecret(result, ordered[i]!);
  }
  return result.replace(KALSHI_AUTH_HEADER_RE, '$1[redacted]');
}

// --- Wave 2 Direct zero-hop adapter ---

export interface KalshiDirectAdapterOptions {
  origin?: string;
  apiKeyId: string;
  privateKeyPem: string;
  nowMs?: () => number;
  /**
   * Order format. The default, 'events', is the only one Kalshi accepts: it removed the legacy
   * writes, which now return 410 Gone. Pass 'legacy' only for a compatible endpoint of your own.
   */
  orderApi?: 'legacy' | 'events';
  /** Instances are borrowed. Constructors create owned signers. False forces Node crypto. */
  nativeSigner?: DirectKalshiSigner | DirectNativeAddon['KalshiSigner'] | false;
}

const MAX_EVENT_ORDERS = 4096;

function outcome(value: unknown): 'yes' | 'no' {
  const side = typeof value === 'string' ? value.toLowerCase() : '';
  directCheck(side === 'yes' || side === 'no');
  return side;
}

function fillCost(value: unknown) {
  const cents = value === undefined ? 0 : directQuantity(value);
  directCheck(Number.isSafeInteger(cents));
  return cents;
}

function orderBody(
  order: Readonly<DirectOrder>,
  spec: MarketExecutionSpec,
  salt: number,
  events: boolean,
  side: 'yes' | 'no',
) {
  const price = directPriceUnits(order, spec, 'kalshi', salt);
  const ticker = spec.extra?.ticker ?? order.marketId;
  directCheck(validId(ticker));
  directCheck(Number.isSafeInteger(order.size) && price % 100n === 0n);
  const cents = Number(price / 100n);
  if (events) {
    // The event book always quotes YES. Buying NO is an ask at the complement.
    const bid = (side === 'yes') === (order.side === 'buy');
    return JSON.stringify({
      ticker,
      client_order_id: order.id,
      side: bid ? 'bid' : 'ask',
      count: order.size.toFixed(2),
      price: ((side === 'yes' ? cents : 100 - cents) / 100).toFixed(4),
      time_in_force: 'good_till_canceled',
      self_trade_prevention_type: 'taker_at_cross',
    });
  }
  return JSON.stringify({
    ticker,
    client_order_id: order.id,
    action: order.side,
    side,
    type: 'limit',
    count: order.size,
    [side + '_price']: cents,
  });
}

export class KalshiDirectAdapter implements VenueDirectAdapter {
  readonly venue = 'kalshi';
  readonly origin: string;
  readonly #path: string;
  readonly #events: boolean;
  readonly #eventOutcomes = new Map<string, 'yes' | 'no'>();
  readonly #now: () => number;
  #keyId: string;
  #privateKey?: KeyObject;
  #native?: DirectKalshiSigner;
  #owned = false;
  #closed = false;

  constructor(options: KalshiDirectAdapterOptions) {
    this.origin = originOf(options?.origin ?? 'https://api.elections.kalshi.com');
    try {
      const { apiKeyId, privateKeyPem, nativeSigner, orderApi = 'events' } = options;
      directCheck(orderApi === 'legacy' || orderApi === 'events');
      this.#events = orderApi === 'events';
      this.#path = '/trade-api/v2/portfolio/' + (this.#events ? 'events/orders' : 'orders');
      this.#now = options.nowMs ?? Date.now;
      directCheck(validId(apiKeyId) && KALSHI_API_KEY_RE.test(apiKeyId));
      this.#keyId = apiKeyId;
      directCheck(typeof privateKeyPem === 'string' && privateKeyPem.length <= 16384);
      const pem = privateKeyPem.replaceAll('\\n', '\n');
      let key: KeyObject | undefined;
      if (!nativeSigner) {
        const bytes = Buffer.from(pem);
        try {
          key = createPrivateKey(bytes);
        } finally {
          bytes.fill(0);
        }
      }
      const ed25519 = key?.asymmetricKeyType === 'ed25519';
      // The optional native addon loads RSA keys only, so Ed25519 always signs with node:crypto.
      const signer = nativeSigner ?? (ed25519 ? undefined : directNativeAddon()?.KalshiSigner);
      if (signer) {
        this.#owned = typeof signer === 'function';
        this.#native = typeof signer === 'function' ? new signer(pem) : signer;
      } else {
        const bits = key?.asymmetricKeyDetails?.modulusLength ?? 0;
        directCheck(ed25519 || (key?.asymmetricKeyType === 'rsa' && bits >= 2048 && bits <= 4096));
        this.#privateKey = key;
      }
    } catch {
      this.close();
      throw Error('Invalid Kalshi credentials');
    }
  }

  #request(method: 'POST' | 'DELETE', path: string, body?: string) {
    const timestamp = this.#now();
    directCheck(Number.isSafeInteger(timestamp) && timestamp >= 0);
    const ts = String(timestamp);
    const qIndex = path.indexOf('?');
    const unsignedPath = qIndex === -1 ? path : path.slice(0, qIndex);
    let signature: string;
    if (this.#native) {
      const result = this.#native.signRequest(this.#keyId, timestamp, method, unsignedPath);
      directCheck(result.accessKey === this.#keyId && result.timestamp === ts);
      signature = result.signature;
      directCheck(
        typeof signature === 'string' &&
          KALSHI_BASE64_RE.test(signature) &&
          Buffer.from(signature, 'base64').toString('base64') === signature,
      );
    } else {
      signature = signKalshiMessage(this.#privateKey!, ts + method + unsignedPath);
    }
    const headers = {
      'Content-Type': 'application/json',
      'KALSHI-ACCESS-KEY': this.#keyId,
      'KALSHI-ACCESS-TIMESTAMP': ts,
      'KALSHI-ACCESS-SIGNATURE': signature,
    };
    return { method, path, headers, body };
  }

  signOrder(order: Readonly<DirectOrder>, spec: MarketExecutionSpec, salt: number) {
    if (this.#closed) throw Error('Kalshi adapter closed');
    try {
      const side = outcome(order.outcomeId);
      const body = orderBody(order, spec, salt, this.#events, side);
      const request = this.#request('POST', this.#path, body);
      if (this.#events) {
        const previous = this.#eventOutcomes.get(order.id);
        directCheck(previous === undefined || previous === side);
        this.#eventOutcomes.set(order.id, side);
        // Lost replies must not grow the map indefinitely. Late fills fail closed.
        if (this.#eventOutcomes.size > MAX_EVENT_ORDERS) {
          this.#eventOutcomes.delete(this.#eventOutcomes.keys().next().value!);
        }
      }
      return request;
    } catch {
      throw Error('Kalshi order signing failed');
    }
  }

  signCancel(venueOrderId: string, marketTicker?: string) {
    if (this.#closed) throw Error('Kalshi adapter closed');
    try {
      directCheck(validId(venueOrderId) && venueOrderId !== '.' && venueOrderId !== '..');
      let path = this.#path + '/' + encodeURIComponent(venueOrderId);
      if (marketTicker !== undefined) {
        directCheck(validId(marketTicker));
        path += '?' + new URLSearchParams({ market_ticker: marketTicker });
      }
      return this.#request('DELETE', path);
    } catch {
      throw Error('Kalshi cancel signing failed');
    }
  }

  parseOrder(response: VenueResponse): OrderResult {
    const body = directReceipt(response);
    const order = this.#events ? body : body.order;
    directCheck(directRecord(order));
    const { order_id, client_order_id } = order;
    const clientId = this.#events && validId(client_order_id) ? client_order_id : undefined;
    const hasStatus = 'status' in order;
    const status = typeof order.status === 'string' ? order.status.toLowerCase() : undefined;
    if (status === 'rejected') {
      directCheck(order_id == null || order_id === '');
      directCheck(
        directQuantity(order.fill_count ?? 0) === 0 &&
          directQuantity(order.remaining_count ?? 0) === 0,
      );
      if (clientId) this.#eventOutcomes.delete(clientId);
      return { accepted: false };
    }
    directCheck(validId(order_id));
    const size = directQuantity(order.fill_count);
    const remaining = directQuantity(order.remaining_count);
    // Kalshi's V2 events CreateOrderV2Response omits `status`; derive acceptance from counts only
    // when the key is absent, and keep strict validation whenever `status` is present or legacy.
    if (!this.#events || hasStatus) {
      directCheck(status === 'resting' || status === 'executed' || status === 'canceled');
      directCheck(status === 'resting' ? remaining > 0 : remaining === 0);
    }
    if (!this.#events) directCheck(Number.isSafeInteger(size) && Number.isSafeInteger(remaining));
    const result: OrderResult = { accepted: size > 0 || remaining > 0, venueOrderId: order_id };
    if (size) {
      const price = this.#fillPrice(order, size, clientId);
      result.fills = [{ fillId: order_id, size, price }];
    }
    if (clientId && !remaining) this.#eventOutcomes.delete(clientId);
    return result;
  }

  #fillPrice(order: Record<string, unknown>, size: number, clientId?: string) {
    const eventOutcome = clientId ? this.#eventOutcomes.get(clientId) : undefined;
    if (this.#events) {
      // A bid or ask alone cannot identify the ordered outcome.
      directCheck(eventOutcome !== undefined);
      if (order.side !== undefined) {
        const side = typeof order.side === 'string' ? order.side.toLowerCase() : '';
        directCheck(side === 'ask' || side === 'bid');
      }
    } else {
      outcome(order.side);
    }
    // Limit prices do not establish an execution price.
    let price: number;
    if (order.average_fill_price != null) {
      const average = directQuantity(order.average_fill_price);
      price = eventOutcome === 'no' ? (10000 - Math.round(average * 10000)) / 10000 : average;
    } else {
      const cents = fillCost(order.taker_fill_cost) + fillCost(order.maker_fill_cost);
      directCheck(Number.isSafeInteger(cents));
      price = cents / (100 * size);
    }
    directCheck(price > 0 && price < 1);
    return price;
  }

  parseCancel(response: VenueResponse) {
    try {
      const body = directReceipt(response);
      if (this.#events) return validId(body.order_id) && directQuantity(body.reduced_by) > 0;
      const order = body.order;
      return (
        directRecord(order) &&
        validId(order.order_id) &&
        typeof order.status === 'string' &&
        order.status.toLowerCase() === 'canceled' &&
        (order.remaining_count == null || directQuantity(order.remaining_count) === 0)
      );
    } catch {
      return false;
    }
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#eventOutcomes.clear();
    this.#privateKey = undefined;
    this.#keyId = '';
    const signer = this.#native;
    this.#native = undefined;
    try {
      if (this.#owned) signer?.close();
    } catch {
      throw Error('Kalshi signer close failed');
    }
  }
}
