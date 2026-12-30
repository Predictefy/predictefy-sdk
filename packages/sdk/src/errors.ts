// errors.ts — the SDK's typed error funnel. Hosted platform/reads envelopes preserve
// server code/message. Direct signed venue paths intentionally replace upstream text
// with generic typed errors so signature-adjacent failures cannot echo sensitive data.
import type { ErrorDetail, ExecutionDTO } from './types.js';

export interface PredictefyErrorInit {
  status: number;
  code: string;
  message: string;
  retryable: boolean;
  requestId?: string | null;
  exchange?: string | null;
  details?: Record<string, unknown>;
}

/** Base class for every SDK error. `instanceof PredictefyError` catches them all. */
export class PredictefyError extends Error {
  /** HTTP status (0 for transport-level failures). */
  readonly status: number;
  /** The error body's machine code, verbatim (e.g. 'MARKET_NOT_FOUND'). */
  readonly code: string;
  /** Whether retrying the same request can succeed (server-declared when present). */
  readonly retryable: boolean;
  /** Opaque server request id for support, logs, and incident quotes. */
  readonly requestId: string | null;
  /** The venue the error came from, when the server attributed one. */
  readonly exchange: string | null;
  /** Structured context the server sent with this `code`, for example `headRevision` on
   *  REVISION_CONFLICT or `issues` on STRATEGY_INVALID. Undefined when it sent none. */
  readonly details?: Record<string, unknown>;

  constructor(init: PredictefyErrorInit) {
    super(init.message);
    this.name = new.target.name;
    this.status = init.status;
    this.code = init.code;
    this.retryable = init.retryable;
    this.requestId = init.requestId ?? null;
    this.exchange = init.exchange ?? null;
    if (init.details !== undefined) this.details = init.details;
  }
}

/** 400 — bad input (VALIDATION_ERROR / BAD_REQUEST / INVALID_SIGNATURE). */
export class ValidationError extends PredictefyError {}

/** 401 — missing/unknown/revoked API key (UNAUTHORIZED, AUTHENTICATION_ERROR). */
export class UnauthorizedError extends PredictefyError {}

/** 402 INSUFFICIENT_CREDITS — the account balance cannot cover this request. */
export class InsufficientCreditsError extends PredictefyError {
  /** How to top up — surfaced so agents/CLIs can print an actionable next step. */
  readonly topUpHint =
    'Top up credits: client.billing.checkout({ packId }) (POST /v1/billing/checkout) ' +
    'or visit the Predictefy portal.';
}

/** PLAN_REQUIRED (402 or 403): the account's plan does not include this feature. It is not an
 *  InsufficientCreditsError, because buying credits cannot fix it. */
export class PlanRequiredError extends PredictefyError {
  /** How to upgrade, so agents and CLIs can print an actionable next step. */
  readonly upgradeHint =
    'Upgrade your plan: client.billing.subscribe({ planId }) (POST /v1/billing/subscribe) ' +
    'or visit the Predictefy portal.';
}

/** 404 — unknown exchange/market/event/outcome/cluster/route. `.code` says which. */
export class NotFoundError extends PredictefyError {}

/** NOT_SUPPORTED (400/501) — an honest "this venue/param can't do that". */
export class NotSupportedError extends PredictefyError {}

/** 429 RATE_LIMITED / RATE_LIMIT_EXCEEDED — retryable unless the server says otherwise.
 *  The client retries a GET once automatically unless `retryOn429: false` or the envelope
 *  declares `retryable: false` (a quota that a second request cannot satisfy). */
export class RateLimitedError extends PredictefyError {
  /** Parsed Retry-After delay (ms) when the server sent one. */
  readonly retryAfterMs?: number;

  constructor(init: PredictefyErrorInit & { retryAfterMs?: number }) {
    super(init);
    if (init.retryAfterMs !== undefined) this.retryAfterMs = init.retryAfterMs;
  }
}

/** 503 — platform unavailability or a fail-closed safety refusal; retryability stays server-authored. */
export class PlatformUnavailableError extends PredictefyError {}

/** Transport-level failure (fetch threw) or an unparseable response body. */
export class NetworkError extends PredictefyError {}

export interface ExecutionOutcomeUnknownErrorInit extends PredictefyErrorInit {
  executionId: string | null;
  idempotencyKey: string;
}

/** A hosted order write lost its response, so the service may or may not have acted on it.
 *  It extends NetworkError, so code that already catches transport failures still catches it. */
export class ExecutionOutcomeUnknownError extends NetworkError {
  /** The execution to look up with `fetchOrder`. For a cancel or modify build this is the target
   *  order. Null when the lost response was the one that would have named it. */
  readonly executionId: string | null;
  /** The key this write was sent with, including one the SDK generated. Repeating the same call
   *  with this key addresses the same execution instead of creating another. After a cancel sweep
   *  such as `cancelOpenOrders` it is the key of one batch, so do not pass it to a new sweep. */
  readonly idempotencyKey: string;
  /** Always true: reconcile, or repeat with the same key, before placing the order again. */
  readonly outcomeUnknown = true as const;

  constructor(init: ExecutionOutcomeUnknownErrorInit) {
    super(init);
    this.executionId = init.executionId;
    this.idempotencyKey = init.idempotencyKey;
  }
}

export interface DirectExecutionOutcomeUnknownErrorInit extends PredictefyErrorInit {
  /** Persisted build that callers must reconcile before considering another venue write. */
  executionId: string;
  /** Venue client-order identity used to search open orders and fill history. */
  clientOrderId: string;
}

/** A client-direct write may have reached the venue, so replaying it is unsafe. */
export class DirectExecutionOutcomeUnknownError extends PredictefyError {
  readonly executionId: string;
  readonly clientOrderId: string;
  /** Always true: the order may be live, so the caller must reconcile before any retry. */
  readonly outcomeUnknown = true as const;

  constructor(init: DirectExecutionOutcomeUnknownErrorInit) {
    super(init);
    this.executionId = init.executionId;
    this.clientOrderId = init.clientOrderId;
  }
}

export interface FundingUnavailableErrorInit extends PredictefyErrorInit {
  /** Order-submit failure observed after the SDK degraded to a no-transfer attempt. */
  orderError?: PredictefyError | null;
  /** Failed execution response when the server returned a terminal DTO instead of an HTTP error. */
  orderResult?: ExecutionDTO | null;
}

/** The connected server does not expose the funding capability required by this SDK flow. */
export class FundingUnavailableError extends PredictefyError {
  /** Preserves a venue/order failure without hiding the missing funding capability. */
  readonly orderError: PredictefyError | null;
  /** Preserves a terminal failed execution response from the no-transfer attempt. */
  readonly orderResult: ExecutionDTO | null;

  constructor(init: FundingUnavailableErrorInit) {
    super(init);
    this.orderError = init.orderError ?? null;
    this.orderResult = init.orderResult ?? null;
  }
}

export interface HyperliquidFundingReconciliationErrorInit extends PredictefyErrorInit {
  /** Execution whose order must not trigger another automatic transfer. */
  executionId: string;
  /** Signed transfer nonce callers use when reconciling venue state. */
  nonce: number;
}

/** A signed funding transfer may have landed, so automatic replay is unsafe. */
export class HyperliquidFundingReconciliationError extends PredictefyError {
  readonly executionId: string;
  readonly nonce: number;

  constructor(init: HyperliquidFundingReconciliationErrorInit) {
    super(init);
    this.executionId = init.executionId;
    this.nonce = init.nonce;
  }
}

/** A confirmed transfer did not become visible within the SDK's bounded balance poll. */
export class HyperliquidFundingTimeoutError extends HyperliquidFundingReconciliationError {}

/** A verified approval target: the token and the exact spender(s) the order needs. */
export interface WalletApprovalTarget {
  tokenAddress: string;
  tokenSymbol: string;
  chainId: number;
  spenders: readonly string[];
  /** Human-readable wallet prompt naming the token and spender(s). */
  prompt: string;
}

export interface WalletApprovalRequiredErrorInit extends PredictefyErrorInit {
  /** Only set when the SDK verified the spender(s) from the order itself. */
  approval?: WalletApprovalTarget | null;
}

/**
 * The venue needs an explicit wallet token approval before it accepts the order. The SDK never
 * signs or broadens an approval itself. Token and spender fields are filled ONLY from a verified
 * order context; a hosted error envelope carries none, so they stay null/empty and the error never
 * recommends approving a contract it could not verify.
 */
export class WalletApprovalRequiredError extends PredictefyError {
  readonly requiresExplicitWalletAuthorization = true as const;
  readonly tokenAddress: string | null;
  readonly tokenSymbol: string | null;
  readonly chainId: number | null;
  readonly spenders: readonly string[];
  readonly walletPrompt: string | null;

  constructor(init: WalletApprovalRequiredErrorInit) {
    const { approval, ...base } = init;
    super({ ...base, retryable: false });
    this.tokenAddress = approval?.tokenAddress ?? null;
    this.tokenSymbol = approval?.tokenSymbol ?? null;
    this.chainId = approval?.chainId ?? null;
    this.spenders = approval ? [...approval.spenders] : [];
    this.walletPrompt = approval?.prompt ?? null;
  }
}

type NormalizedSecret = { readonly raw: string; readonly trimmed: string } | null;

function isAsciiWhitespace(code: number): boolean {
  return code === 0x20 || (code >= 0x09 && code <= 0x0d);
}

function fastTrim(value: string): string {
  const len = value.length;
  if (len === 0) return value;
  const first = value.charCodeAt(0);
  const last = value.charCodeAt(len - 1);
  if (first < 128 && last < 128 && !isAsciiWhitespace(first) && !isAsciiWhitespace(last)) {
    return value;
  }
  return value.trim();
}

function normalizeSecret(secret: string | undefined): NormalizedSecret {
  if (!secret) return null;
  const trimmed = fastTrim(secret);
  if (!trimmed) return null;
  return { raw: secret, trimmed };
}

function redactSecretNormalized(text: string, secret: NormalizedSecret): string {
  if (secret === null) return text;
  let out = text.includes(secret.raw) ? text.replaceAll(secret.raw, '[redacted]') : text;
  if (secret.trimmed !== secret.raw && out.includes(secret.trimmed)) {
    out = out.replaceAll(secret.trimmed, '[redacted]');
  }
  return out;
}

/** Replace every occurrence of the API key in a message - keys never leak into
 *  error strings (and the SDK never logs). The trimmed key is matched as well, because fetch trims
 *  a header value: a key pasted with a newline is echoed back without it. */
export function redactSecret(text: string, secret: string | undefined): string {
  return redactSecretNormalized(text, normalizeSecret(secret));
}

const REDACTED = '[REDACTED]';
const REDACT_ASSIGNMENT_REPLACEMENT = '$1' + REDACTED;
const SECRET_NAME =
  /(?:proxy-)?authorization|x-api-key|(?:api|private)[_ -]?key|(?:relay(?:[_ -]?link)?|link|pairing)[_ -]?code|(?:(?:relay|link|pairing|api|client)[_ -]?)?secret|(?:(?:access|refresh|session)[_ -]?)?token|password|passphrase|signature/;
const SECRET_FIELD = new RegExp('^(?:' + SECRET_NAME.source + ')$', 'i');
// Diagnostics can contain quoted JSON fields or plain key=value pairs.
const SECRET_ASSIGNMENT = new RegExp(
  String.raw`(\b(?:${SECRET_NAME.source})["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|[^\s,;&"']+)`,
  'gi',
);
const BEARER_RE = /\b(Bearer\s+)([^\s,;&"')]+)/gi;
const AUTH_SCHEME_RE = /(\bauthorization["']?\s*[:=]\s*)[a-z][\w.-]*[ \t]+[^\s,;&"']+/gi;
const HEX_KEY_ASSIGNMENT_RE =
  /(\b(?:private[_ -]?key|key|secret)\b["']?(?:\s*[:=]\s*|\s+(?:is\s+)?)["']?)0x[a-f\d]{64}\b/gi;
const PREFIXED_TOKEN_RE =
  /(?<![A-Za-z0-9_])(?:(?:pfy_|sk_)[a-zA-Z0-9_-]{8,}|(?:relay_link_|pfy_relay_)[a-zA-Z0-9_-]+)/g;
const URL_CREDENTIALS_RE = /\/\/[^\s/?#]*@/g;
const KEY_FIELD_RE = /^key$/i;
const HEX64_RE = /^0x[a-f\d]{64}$/i;
const FLAT_ERROR_CODE_RE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/;

function replaceBearer(_match: string, prefix: string, token: string): string {
  return prefix + (token === '[redacted]' ? token : REDACTED);
}

function containsAsciiBearer(text: string): boolean {
  const end = text.length - 6;
  for (let i = 0; i <= end; i++) {
    const c0 = text.charCodeAt(i);
    if (c0 !== 66 && c0 !== 98) continue;
    const c1 = text.charCodeAt(i + 1);
    if (c1 !== 69 && c1 !== 101) continue;
    const c2 = text.charCodeAt(i + 2);
    if (c2 !== 65 && c2 !== 97) continue;
    const c3 = text.charCodeAt(i + 3);
    if (c3 !== 82 && c3 !== 114) continue;
    const c4 = text.charCodeAt(i + 4);
    if (c4 !== 69 && c4 !== 101) continue;
    const c5 = text.charCodeAt(i + 5);
    if (c5 === 82 || c5 === 114) return true;
  }
  return false;
}

/** Scrub recognizable credentials even when the client has no API key. */
function redactErrorTextNormalized(text: string, secret: NormalizedSecret): string {
  // Match the whole configured key before a prefix pattern can leave a suffix behind.
  let out = redactSecretNormalized(text, secret);
  // Preserve the existing configured-key marker in transport diagnostics.
  if (out.length >= 8 && containsAsciiBearer(out)) {
    out = out.replace(BEARER_RE, replaceBearer);
  }
  if (out.length >= 5 && (out.includes(':') || out.includes('='))) {
    if (out.length >= 17) {
      out = out.replace(AUTH_SCHEME_RE, REDACT_ASSIGNMENT_REPLACEMENT);
    }
    out = out.replace(SECRET_ASSIGNMENT, REDACT_ASSIGNMENT_REPLACEMENT);
  }
  // A transaction hash looks just like a private key. Require a key or secret label.
  if (out.length >= 70 && (out.includes('0x') || out.includes('0X'))) {
    out = out.replace(HEX_KEY_ASSIGNMENT_RE, REDACT_ASSIGNMENT_REPLACEMENT);
  }
  if (
    out.length >= 11 &&
    (out.includes('sk_') || out.includes('pfy_') || out.includes('relay_link_'))
  ) {
    out = out.replace(PREFIXED_TOKEN_RE, REDACTED);
  }
  return out;
}

/** Redact a fetch or driver error message. It can quote the whole request URL, so a
 *  `user:password@` in the caller's base URL is removed along with the key. */
export function redactTransportText(text: string, secret: string | undefined): string {
  const withoutCreds =
    text.includes('@') && text.includes('//')
      ? text.replace(URL_CREDENTIALS_RE, '//[redacted]@')
      : text;
  return redactErrorTextNormalized(withoutCreds, normalizeSecret(secret));
}

/** A server message as text. A JSON object can carry a null `toString`, which makes String() throw
 *  and would replace the typed error, so that falls back to the status. */
function messageText(message: unknown, status: number): string {
  try {
    return String(message ?? `HTTP ${status}`);
  } catch {
    return `HTTP ${status}`;
  }
}

// Far deeper than any real payload. It stops a hostile body from overflowing the stack, which
// would replace the typed server error with a RangeError.
const MAX_DETAILS_DEPTH = 32;

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function setSafeProperty(out: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__') {
    Object.defineProperty(out, '__proto__', {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    out[key] = value;
  }
}

/** Injected responses can contain cycles even though JSON cannot. */
function redactJson(value: unknown, secret: NormalizedSecret, ancestors: Set<object>): unknown {
  if (typeof value === 'string') return redactErrorTextNormalized(value, secret);
  if (!isObjectRecord(value)) return value;
  if (ancestors.size >= MAX_DETAILS_DEPTH || ancestors.has(value)) return '[truncated]';
  ancestors.add(value);
  let result: unknown;
  if (Array.isArray(value)) {
    const out = new Array<unknown>(value.length);
    for (let i = 0; i < value.length; i++) {
      if (i in value) out[i] = redactJson(value[i], secret, ancestors);
    }
    result = out;
  } else {
    result = redactRecord(value, secret, ancestors);
  }
  ancestors.delete(value);
  return result;
}

function redactRecord(
  value: Record<string, unknown>,
  secret: NormalizedSecret,
  ancestors: Set<object> | null = null,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const name in value) {
    if (!Object.hasOwn(value, name)) continue;
    const item = value[name];
    const redactedName = redactErrorTextNormalized(name, secret);
    let redactedItem: unknown;
    if (
      SECRET_FIELD.test(name) ||
      (name.length === 3 &&
        KEY_FIELD_RE.test(name) &&
        typeof item === 'string' &&
        item.length === 66 &&
        HEX64_RE.test(item))
    ) {
      redactedItem = REDACTED;
    } else if (typeof item === 'string') {
      redactedItem = redactErrorTextNormalized(item, secret);
    } else if (isObjectRecord(item)) {
      ancestors ??= new Set<object>([value]);
      redactedItem = redactJson(item, secret, ancestors);
    } else {
      redactedItem = item;
    }
    setSafeProperty(out, redactedName, redactedItem);
  }
  return out;
}

const HALT_MESSAGE = 'trading is halted';

/** Normalize flat execution failures before sanitizing. Only copy known fields from the body. */
export function flatResponseError(
  body: Record<string, unknown> | undefined,
  status: number,
): Record<string, unknown> | undefined {
  if (!body || body.success !== undefined) return undefined;
  const { error: code, reason, since, message, retryable, requestId, exchange } = body;
  if (typeof code !== 'string' || !FLAT_ERROR_CODE_RE.test(code)) return undefined;
  const halted = code === 'TRADING_HALTED';
  if (!halted && status !== 503) return undefined;

  const details: Record<string, unknown> = {};
  let hasDetails = false;
  if (typeof reason === 'string' || reason === null) {
    details.reason = reason;
    hasDetails = true;
  }
  if (typeof since === 'string' || since === null) {
    details.since = since;
    hasDetails = true;
  }
  const explanation = typeof reason === 'string' ? fastTrim(reason) : '';
  const serverMessage = !halted && typeof message === 'string' ? fastTrim(message) : '';
  const haltMessage = explanation ? `${HALT_MESSAGE}: ${explanation}` : HALT_MESSAGE;
  return {
    code,
    message: halted ? haltMessage : serverMessage || explanation || code,
    retryable: halted && typeof retryable !== 'boolean' ? false : retryable,
    requestId,
    exchange,
    details: hasDetails ? details : undefined,
  };
}

/**
 * Narrow an envelope's `error` down to the six fields the funnel maps, keeping the key out
 * of every one. Redacting only `message` was not enough: `code`, `requestId` and `exchange`
 * are enumerable on the thrown error, so `JSON.stringify(err)` (or an agent logging the
 * object whole) would still ship a key a server ever echoed back.
 *
 * `message`, `requestId`, `exchange` and `details` are redacted. `code` is different: it is
 * the discriminant `mapApiError` switches on FIRST, so rewriting it could change the class
 * a caller catches (a key that is a substring of a machine code would turn
 * `MARKET_NOT_FOUND` into `[redacted]_NOT_FOUND` and lose `NotFoundError`). A code carrying
 * the key is therefore DROPPED, never rewritten.
 *
 * Wrongly-typed fields are dropped too, so `mapApiError`'s own fallbacks apply
 * (`HTTP_<status>` for a code, `null` for requestId/exchange) instead of the funnel
 * carrying `[object Object]` around. Returns undefined for anything that is not an object.
 */
export function sanitizeErrorDetail(
  error: unknown,
  secret: string | undefined,
  status: number,
): Partial<ErrorDetail> | undefined {
  // The legacy string envelope keeps the status default for retryability.
  if (error === 'TRADING_HALTED') error = { code: error, message: HALT_MESSAGE };
  if (!isObjectRecord(error)) return undefined;
  const normSecret = normalizeSecret(secret);
  // The message keeps its historical coercion (any shape becomes a string) so a server
  // message is never silently lost; the rest are type-gated.
  const detail: Partial<ErrorDetail> = {
    message: redactErrorTextNormalized(messageText(error.message, status), normSecret),
  };
  // Kept only when the key is nowhere in it (see above: a rewritten code is a changed
  // discriminant).
  if (
    typeof error.code === 'string' &&
    redactErrorTextNormalized(error.code, normSecret) === error.code
  ) {
    detail.code = error.code;
  }
  if (typeof error.retryable === 'boolean') detail.retryable = error.retryable;
  if (typeof error.requestId === 'string') {
    detail.requestId = redactErrorTextNormalized(error.requestId, normSecret);
  }
  if (typeof error.exchange === 'string') {
    detail.exchange = redactErrorTextNormalized(error.exchange, normSecret);
  }
  if (isObjectRecord(error.details) && !Array.isArray(error.details)) {
    detail.details = redactRecord(error.details, normSecret);
  }
  return detail;
}

/** The error detail of one response. A proxy page or a stripped body has no `requestId`, so the
 *  `x-request-id` header supplies it. */
export function responseErrorDetail(
  error: unknown,
  secret: string | undefined,
  res: Pick<Response, 'status' | 'headers'>,
): Partial<ErrorDetail> | undefined {
  const detail = sanitizeErrorDetail(error, secret, res.status);
  if (detail?.requestId) return detail;
  const requestId = headerRequestId(res, secret);
  if (!requestId) return detail;
  if (detail) {
    detail.requestId = requestId;
    return detail;
  }
  return { requestId };
}

export function headerRequestId(
  res: Pick<Response, 'headers'>,
  secret: string | undefined,
): string | null {
  const value = res.headers.get('x-request-id');
  return value ? redactErrorTextNormalized(value, normalizeSecret(secret)) : null;
}

// 404-family codes the reads funnel emits (plus venue-propagated NOT_FOUND).
const NOT_FOUND_CODES = new Set([
  'EXCHANGE_NOT_AVAILABLE',
  'MARKET_NOT_FOUND',
  'EVENT_NOT_FOUND',
  'OUTCOME_NOT_FOUND',
  'CLUSTER_NOT_FOUND',
  'PACK_NOT_FOUND',
  'ROUTE_NOT_FOUND',
  'NOT_FOUND',
]);

// Venue codes asking for an explicit wallet approval (for example <VENUE>_MAX_PUSD_APPROVAL_REQUIRED).
const WALLET_APPROVAL_REQUIRED_CODE_RE = /^[A-Z0-9]+(?:_[A-Z0-9]+)*_APPROVAL_REQUIRED$/;
const PLAN_REQUIRED_MESSAGE = 'This feature requires a higher plan. Upgrade your plan to use it.';
const TOO_EARLY_MESSAGE =
  'HTTP 425 Too Early: the venue is paused or close-only (maintenance window). Retry after the window.';
const HOSTED_WALLET_APPROVAL_MESSAGE =
  'The venue requires an explicit wallet approval before accepting this order. No spender is ' +
  'verified for this response, so confirm the spender for this order in your wallet before ' +
  'authorizing any allowance.';

/**
 * Map a {status, error} pair onto the typed funnel. Code-first (the platform's
 * codes are the contract), status as fallback so unknown codes still land in the
 * right class. Anything unmapped stays a base PredictefyError with code preserved.
 */
export function mapApiError(
  status: number,
  detail: Partial<ErrorDetail> | undefined,
  opts?: { retryAfterMs?: number },
): PredictefyError {
  const code = detail?.code ?? `HTTP_${status}`;
  const message = detail?.message ?? (status === 425 ? TOO_EARLY_MESSAGE : `HTTP ${status}`);
  // Server-declared retryable wins; otherwise 429/503 (the platform funnel), bare 502/504
  // (transient gateway or load balancer errors) and 425 Too Early (venue
  // matching paused or close-only) default to true.
  const retryable =
    typeof detail?.retryable === 'boolean'
      ? detail.retryable
      : status === 425 || status === 429 || status === 502 || status === 503 || status === 504;
  const init: PredictefyErrorInit = {
    status,
    code,
    message,
    retryable,
    requestId: detail?.requestId ?? null,
    exchange: detail?.exchange ?? null,
    details: detail?.details,
  };

  // Before the 402 fallback: a plan refusal can arrive as 402, and credits do not fix it.
  if (code === 'PLAN_REQUIRED') {
    // `HTTP <status>` is the placeholder for a missing server message.
    if (message === `HTTP ${status}`) init.message = PLAN_REQUIRED_MESSAGE;
    return new PlanRequiredError(init);
  }
  if (code === 'INSUFFICIENT_CREDITS' || status === 402) return new InsufficientCreditsError(init);
  if (code === 'UNAUTHORIZED' || code === 'AUTHENTICATION_ERROR' || status === 401) {
    return new UnauthorizedError(init);
  }
  if (code === 'RATE_LIMITED' || code === 'RATE_LIMIT_EXCEEDED' || status === 429) {
    // `init.retryable` already says "explicit server setting wins, else 429 -> true". Forcing
    // true here would claim a quota the server declared exhausted is worth retrying.
    return opts?.retryAfterMs !== undefined
      ? new RateLimitedError({ ...init, retryAfterMs: opts.retryAfterMs })
      : new RateLimitedError(init);
  }
  if (
    code === 'NOT_SUPPORTED' ||
    code === 'TRADERS_UNSUPPORTED' ||
    code === 'ACCOUNTS_UNSUPPORTED' ||
    code === 'BRIDGE_UNSUPPORTED' ||
    status === 501
  ) {
    return new NotSupportedError(init);
  }
  if (code.endsWith('_APPROVAL_REQUIRED') && WALLET_APPROVAL_REQUIRED_CODE_RE.test(code)) {
    // The hosted envelope carries no verified spender, and its message may name spender addresses
    // the SDK cannot check, so a neutral message replaces it. `details` is dropped for the same
    // reason.
    init.message = HOSTED_WALLET_APPROVAL_MESSAGE;
    init.details = undefined;
    return new WalletApprovalRequiredError(init);
  }
  if (status === 404 || NOT_FOUND_CODES.has(code)) return new NotFoundError(init);
  if (status === 400) return new ValidationError(init);
  if (status === 503) return new PlatformUnavailableError(init);
  if (code === 'BRIDGE_UPSTREAM') {
    // An explicit server setting wins; otherwise the STATUS decides - a 5xx upstream is a
    // transient bridge blip, a 4xx is the provider permanently refusing (403/422). Forcing
    // true told callers to replay a refusal that can never succeed.
    init.retryable = typeof detail?.retryable === 'boolean' ? detail.retryable : status >= 500;
    return new PlatformUnavailableError(init);
  }
  return new PredictefyError(init);
}

/** The Idempotency-Key of one order write. `callerSupplied` decides whether a retry is safe: only
 *  a key the caller holds is sent again when the caller repeats the call. */
export interface ExecWriteKey {
  value: string;
  callerSupplied: boolean;
  /** One batch of a cancel sweep. Repeating the sweep reads the open orders again, so no key makes
   *  that safe, and `callerSupplied` is always false. */
  sweep?: true;
}

const REPEAT_SWEEP_WARNING =
  'Do not repeat this sweep as a retry: it reads your open orders again and could cancel orders ' +
  'placed since. List your open orders first.';

/** The 503 codes that prove the service refused an order before the venue could accept it. The pool
 *  safety code carries a venue prefix. */
const PRE_EXECUTION_REFUSAL_RE =
  /^(?:TRADING_HALTED|VENUE_REGION_BLOCKED|CALLER_VERIFICATION_BUSY|[A-Z0-9]+_POOL_SAFETY_CHECK_FAILED)$/;

function isPreExecutionRefusal(code: string): boolean {
  if (
    code === 'TRADING_HALTED' ||
    code === 'VENUE_REGION_BLOCKED' ||
    code === 'CALLER_VERIFICATION_BUSY'
  ) {
    return true;
  }
  return code.endsWith('_POOL_SAFETY_CHECK_FAILED') && PRE_EXECUTION_REFUSAL_RE.test(code);
}

function isHttp5xxCode(code: string): boolean {
  if (code.length !== 8 || !code.startsWith('HTTP_5')) return false;
  const c6 = code.charCodeAt(6);
  const c7 = code.charCodeAt(7);
  return c6 >= 48 && c6 <= 57 && c7 >= 48 && c7 <= 57;
}

/**
 * Classify a failed hosted order write (build, submit, cancel, modify).
 *
 * - A lost or unreadable response becomes ExecutionOutcomeUnknownError. That includes a bare 5xx
 *   from a gateway, which says nothing about whether the service acted. A bare 501 is excluded,
 *   because the request was not taken. A 503 is excluded only when its code proves a refusal:
 *   PRE_EXECUTION_REFUSAL_RE, or EXEC_UNAVAILABLE on a build, which never reaches the venue. On a
 *   submit, EXEC_UNAVAILABLE can also mean that saving the venue's answer failed.
 * - Any other retryable error (425, 429, 5xx, or any status the server marks retryable) keeps its
 *   class and code, but loses `retryable` when the SDK generated the key: repeating that call
 *   mints a new key and could place a second order. A cancel sweep loses it too, because repeating
 *   it could cancel orders placed since.
 * - Everything else passes through unchanged.
 *
 * `relays` marks a submit, the only write that reaches the venue. `sent: false` marks a failure
 * while preparing the write, so its outcome is never unknown.
 */
export function execWriteError(
  error: unknown,
  write: {
    venue: string;
    executionId: string | null;
    key: ExecWriteKey;
    relays?: boolean;
    sent?: boolean;
  },
): unknown {
  if (!(error instanceof PredictefyError)) return error;
  const { venue, executionId, key, relays = false, sent = true } = write;
  const preExecRefusal = isPreExecutionRefusal(error.code);
  const refused = preExecRefusal || (!relays && error.code === 'EXEC_UNAVAILABLE');
  const lostResponse =
    sent &&
    (error instanceof NetworkError ||
      (error.status === 503 && !refused) ||
      (error.status !== 501 && isHttp5xxCode(error.code)));
  if (!lostResponse && (key.callerSupplied || !error.retryable)) return error;

  // A 4xx or a proven refusal is definite, so only the other answers leave the effect in doubt.
  const mayHaveActed = sent && !preExecRefusal && !(error.status >= 400 && error.status < 500);

  // Only the SDK's own timeout is a NetworkError. A server error with this code keeps the server's
  // `retryable`.
  const localTimeout = error instanceof NetworkError && error.code === 'REQUEST_TIMEOUT';
  const init = {
    status: error.status,
    code: error.code,
    message:
      `${error.message}. ` +
      (mayHaveActed ? 'The request may still have taken effect. ' : '') +
      (executionId === null ? '' : `Check execution ${executionId} first. `) +
      (key.sweep
        ? REPEAT_SWEEP_WARNING
        : `To retry safely, repeat the call with idempotencyKey "${key.value}".`),
    // Outside this path a timed-out POST is never retryable. With the caller's key, repeating it
    // resumes the same execution, exactly like any other lost connection.
    retryable: key.callerSupplied && (error.retryable || localTimeout),
    requestId: error.requestId,
    exchange: error.exchange ?? venue,
    details: error.details,
  };
  if (lostResponse) {
    return new ExecutionOutcomeUnknownError({
      ...init,
      code: 'EXECUTION_OUTCOME_UNKNOWN',
      executionId,
      idempotencyKey: key.value,
    });
  }
  if (error instanceof NetworkError) return new NetworkError(init);
  return mapApiError(
    error.status,
    { ...init, requestId: error.requestId ?? undefined },
    error instanceof RateLimitedError ? { retryAfterMs: error.retryAfterMs } : undefined,
  );
}
