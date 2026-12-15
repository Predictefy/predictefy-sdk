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

  constructor(init: PredictefyErrorInit) {
    super(init.message);
    this.name = new.target.name;
    this.status = init.status;
    this.code = init.code;
    this.retryable = init.retryable;
    this.requestId = init.requestId ?? null;
    this.exchange = init.exchange ?? null;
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

/** Replace every occurrence of the API key in a message — keys never leak into
 *  error strings (and the SDK never logs). */
export function redactSecret(text: string, secret: string | undefined): string {
  if (!secret) return text;
  return text.split(secret).join('[redacted]');
}

/**
 * Narrow an envelope's `error` down to the five fields the funnel maps, keeping the key out
 * of every one. Redacting only `message` was not enough: `code`, `requestId` and `exchange`
 * are enumerable on the thrown error, so `JSON.stringify(err)` (or an agent logging the
 * object whole) would still ship a key a server ever echoed back.
 *
 * `message`, `requestId` and `exchange` are redacted in place. `code` is different: it is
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
  if (typeof error !== 'object' || error === null) return undefined;
  const raw = error as Record<string, unknown>;
  // The message keeps its historical coercion (any shape becomes a string) so a server
  // message is never silently lost; the rest are type-gated.
  const detail: Partial<ErrorDetail> = {
    message: redactSecret(String(raw.message ?? `HTTP ${status}`), secret),
  };
  // Kept only when the key is nowhere in it (see above: a rewritten code is a changed
  // discriminant). `!secret` mirrors redactSecret's own no-op guard.
  if (typeof raw.code === 'string' && (!secret || !raw.code.includes(secret))) {
    detail.code = raw.code;
  }
  if (typeof raw.retryable === 'boolean') detail.retryable = raw.retryable;
  if (typeof raw.requestId === 'string') detail.requestId = redactSecret(raw.requestId, secret);
  if (typeof raw.exchange === 'string') detail.exchange = redactSecret(raw.exchange, secret);
  return detail;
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
  opts: { retryAfterMs?: number } = {},
): PredictefyError {
  const code = detail?.code ?? `HTTP_${status}`;
  const message = detail?.message ?? (status === 425 ? TOO_EARLY_MESSAGE : `HTTP ${status}`);
  // Server-declared retryable wins; otherwise 429/503 (the platform funnel), bare 502/504
  // (transient gateway blips, e.g. Railway edge restart pages) and 425 Too Early (venue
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
  };

  if (code === 'INSUFFICIENT_CREDITS' || status === 402) return new InsufficientCreditsError(init);
  if (code === 'UNAUTHORIZED' || code === 'AUTHENTICATION_ERROR' || status === 401) {
    return new UnauthorizedError(init);
  }
  if (code === 'RATE_LIMITED' || code === 'RATE_LIMIT_EXCEEDED' || status === 429) {
    // `init.retryable` already says "explicit server setting wins, else 429 → true". Forcing
    // true here would claim a quota the server declared exhausted is worth retrying.
    return new RateLimitedError({ ...init, retryAfterMs: opts.retryAfterMs });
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
  if (WALLET_APPROVAL_REQUIRED_CODE_RE.test(code)) {
    // The hosted envelope carries no verified spender, and its message may name spender addresses
    // the SDK cannot check, so a neutral message replaces it.
    return new WalletApprovalRequiredError({ ...init, message: HOSTED_WALLET_APPROVAL_MESSAGE });
  }
  if (status === 404 || NOT_FOUND_CODES.has(code)) return new NotFoundError(init);
  if (status === 400) return new ValidationError(init);
  if (status === 503) return new PlatformUnavailableError(init);
  if (code === 'BRIDGE_UPSTREAM') {
    // An explicit server setting wins; otherwise the STATUS decides — a 5xx upstream is a
    // transient bridge blip, a 4xx is the provider permanently refusing (403/422). Forcing
    // true told callers to replay a refusal that can never succeed.
    const upstreamRetryable =
      typeof detail?.retryable === 'boolean' ? detail.retryable : status >= 500;
    return new PlatformUnavailableError({ ...init, retryable: upstreamRetryable });
  }
  return new PredictefyError(init);
}
