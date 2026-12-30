import { DECIMAL_TEXT_RE } from '../account/normalize-shared.js';
import { readBoundedText } from '../bounded-body.js';
import { mapApiError, NetworkError, PredictefyError } from '../errors.js';
import { DEFAULT_TIMEOUT_MS, RequestDeadline } from '../http.js';

export const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

export function accountBaseUrl(raw: string): string {
  if (typeof raw !== 'string' || !URL.canParse(raw)) throw Error('Invalid venue base URL');
  const url = new URL(raw);
  // Account tests use local HTTP servers. Require a literal loopback host before URL normalization.
  const local = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/.test(raw);
  if (
    (!/^https:\/\//i.test(raw) && !local) ||
    url.username ||
    url.password ||
    raw.includes('?') ||
    raw.includes('#')
  ) {
    throw Error('Invalid venue base URL');
  }
  return raw.replace(/\/+$/, '');
}

/** Deadline for one request sent directly to a venue, response body included. */
export const VENUE_TIMEOUT_MS = DEFAULT_TIMEOUT_MS;
/** Far above any real venue page: it only stops a body that would exhaust the process. */
export const VENUE_RESPONSE_MAX_BYTES = 32 * 1024 * 1024;

/** Fetches resolveFetch already bounded, so a client can hand its own to a helper. */
const boundedFetches = new WeakSet<typeof fetch>();

/** The fetch every venue client uses. Without a deadline a silent venue would hang an order call,
 *  so each request ends after VENUE_TIMEOUT_MS even when a custom fetch ignores its signal. */
export function resolveFetch(fetchImpl: typeof fetch | undefined): typeof fetch {
  if (fetchImpl && boundedFetches.has(fetchImpl)) return fetchImpl;
  // Wrap the global so an unbound reference stays safe on every runtime.
  const send = fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const bounded: typeof fetch = async (input, init) => {
    const deadline = new RequestDeadline(VENUE_TIMEOUT_MS, init?.signal ?? undefined);
    try {
      const response = await deadline.race(send(input, { ...init, signal: deadline.signal }));
      return boundResponse(response, deadline);
    } catch (err) {
      deadline.clear();
      throw err;
    }
  };
  boundedFetches.add(bounded);
  return bounded;
}

/** Keep the deadline running through the body read, and cap its size. The response object itself is
 *  returned, so its `url`, `redirected` and `body` stay as the runtime set them. */
function boundResponse(response: Response, deadline: RequestDeadline): Response {
  // Duck-typed: a custom fetch such as node-fetch returns its own response class.
  if (typeof response?.text !== 'function') return response;
  const replacedText = Object.hasOwn(response, 'text');
  const original = { text: response.text.bind(response), clone: response.clone?.bind(response) };
  const text = async (): Promise<string> => {
    // `body` is read here, not earlier: clone() replaces it. A wrapper that replaced text() is
    // honored instead of the raw stream.
    const body = replacedText ? null : response.body;
    const source = { status: response.status, body, text: original.text };
    try {
      const read = readBoundedText(source as Response, VENUE_RESPONSE_MAX_BYTES, true);
      return (await deadline.race(read)) ?? '';
    } finally {
      deadline.clear();
    }
  };
  const json = async (): Promise<unknown> => JSON.parse(await text()) as unknown;
  const clone = (): Response => boundResponse(original.clone(), deadline);
  for (const [name, value] of Object.entries({ text, json, clone })) {
    Object.defineProperty(response, name, { value, configurable: true, writable: true });
  }
  return response;
}

export function finiteNumber(value: unknown): number | null {
  // #12/#18: base-10 decimals only, so '0x10' or '0b1' never reads as a number.
  if (typeof value === 'string' && !DECIMAL_TEXT_RE.test(value.trim())) return null;
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

export function requireAddress(address: string | undefined, venue: string): string {
  if (!address) {
    throw new PredictefyError({
      status: 0,
      code: 'VENUE_ADDRESS_REQUIRED',
      message: `${venue} address is required for this account read`,
      retryable: false,
    });
  }
  if (!EVM_ADDRESS_RE.test(address)) {
    throw new PredictefyError({
      status: 0,
      code: 'VENUE_ADDRESS_INVALID',
      message: `${venue} address must be a 42-character hex address`,
      retryable: false,
    });
  }
  return address;
}

export function buildQuery(params: Record<string, unknown> | undefined): string {
  if (!params) return '';
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    query.set(key, String(value));
  }
  return query.toString();
}

const HTTP_URL_RE = /\bhttps?:\/\/[^\s"'<>]+/gi;

/** Why a venue request got no answer, safe to surface. Runtimes put the rejected header value or
 *  the whole URL in the message ("Failed to parse URL from ..."), and an RPC URL carries its key. */
export function venueTransportReason(
  err: unknown,
  url: string,
  headers: RequestInit['headers'] = {},
): string {
  const values: unknown[] = Object.values(headers);
  const secrets = [url, ...values].filter(
    // Shorter values ('0', 'GET') are not secrets, and removing them would garble the reason.
    (value): value is string => typeof value === 'string' && value.trim().length >= 4,
  );
  let text = err instanceof Error ? err.message : String(err);
  // Exact values first: a malformed one is not recognizable by shape.
  for (const secret of secrets) text = text.replaceAll(secret.trim(), REDACTED);
  return sanitizeVenueText(text.replace(HTTP_URL_RE, REDACTED));
}

export async function fetchVenueJson<T>(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
): Promise<T> {
  let res: Response;
  try {
    res = await fetchImpl(url, { ...init, redirect: 'error' });
  } catch (err) {
    throw new NetworkError({
      status: 0,
      code: 'VENUE_NETWORK_ERROR',
      message: `venue request failed: ${venueTransportReason(err, url, init.headers)}`,
      retryable: true,
    });
  }

  // Read text once so a plain-text error body is still available after JSON parsing fails.
  let raw = '';
  try {
    raw = await res.text();
  } catch (err) {
    // A 2xx whose body never arrived is a lost answer, not an empty success. An HTTP error keeps
    // its status below.
    if (res.ok) {
      if (err instanceof NetworkError) throw err;
      throw new NetworkError({
        status: 0,
        code: 'VENUE_NETWORK_ERROR',
        message: `venue response was cut off: ${venueTransportReason(err, url, init.headers)}`,
        retryable: true,
      });
    }
  }
  let body: unknown;
  try {
    body = raw ? JSON.parse(raw) : undefined;
  } catch {
    body = undefined;
  }
  if (res.ok) return body as T;

  const error = (body as { error?: unknown } | undefined)?.error;
  const code = (error as { code?: unknown } | undefined)?.code;
  throw mapApiError(res.status, {
    code: typeof code === 'string' ? code : 'VENUE_HTTP_ERROR',
    message:
      venueErrorMessage(body === undefined ? raw : body, url) ??
      `venue request failed with HTTP ${res.status}`,
  });
}

/** Await an order-create call. With no answer or a 5xx the order may be live, so the SDK must not
 *  call a retry safe. 4xx refusals, including 429, keep their own retryability. */
export async function orderWrite<T>(write: Promise<T>, reconcile: string): Promise<T> {
  try {
    return await write;
  } catch (error) {
    const unknown = error instanceof PredictefyError && (error.status === 0 || error.status >= 500);
    if (unknown && error.retryable) markOrderUnknown(error, reconcile);
    throw error;
  }
}

/** Turn a venue error into "the order may be live". Kept on the same error object so its class,
 *  code and status stay unchanged for callers. */
export function markOrderUnknown(error: PredictefyError, reconcile: string): void {
  Object.assign(error, {
    retryable: false,
    message: `${error.message}. The order may have reached the venue: ${reconcile} before sending it again.`,
  });
}

const MAX_VENUE_ERROR_LENGTH = 300;
const REDACTED = '(redacted)';
// An HTML error page (for example a Cloudflare 502) is markup, not a venue reason. A tag, doctype,
// comment or XML declaration starts with `<` plus a letter, `!` or `?`, so "<5 shares" survives.
const HTML_PAGE_RE = /^\s*<[a-z!?]/i;

const CREDENTIAL_WORD_RE =
  /\b(?:keys?|secrets?|tokens?|passwords?|passphrases?|bearers?|auth(?:orization)?|credentials?|signatures?|cookies?|sessions?|hmac|jwt|private)\b/i;
const SECRET_SEGMENT_RE =
  /^(?:SECRET|PASSWORD|PASSPHRASE|BEARER|PRIVATE|CREDENTIAL|CREDENTIALS|TOKEN|TOKENS|COOKIE|SESSION|HMAC|JWT)$/;
const ERROR_SEGMENT_RE =
  /^(?:INSUFFICIENT|INVALID|EXPIRED|MISSING|DENIED|FORBIDDEN|UNAUTHORIZED|REJECTED|EXCEEDED|FAILED|UNSUPPORTED|DISABLED|LIMIT|PERMISSION|PERMISSIONS|BALANCE|ORDER|MARKET|ACCOUNT|NONCE|TIMEOUT|UNAVAILABLE|SUSPENDED|RESTRICTED|PAUSED|DUPLICATE|CONFLICT|ERROR|TOO|MANY|NOT|FOUND|BAD|MINIMUM|MAXIMUM|CLOSED|HALTED)$/;

function isPreservedScreamingSnakeCode(token: string, fullText: string, offset: number): boolean {
  // A venue can echo a credential long after naming it, even across sentences.
  if (CREDENTIAL_WORD_RE.test(fullText.slice(0, offset))) return false;
  if (token.length > 64 || !/^[A-Z]{2,}(?:_[A-Z]{2,}){1,7}$/.test(token)) return false;
  const segments = token.split('_');
  return (
    !segments.some((segment) => SECRET_SEGMENT_RE.test(segment)) &&
    segments.some((segment) => ERROR_SEGMENT_RE.test(segment))
  );
}

/** Make venue text safe to surface and log: no control characters, one-line whitespace, no
 *  credential-shaped tokens (whole `Authorization` header values, Bearer/Basic/Digest
 *  credentials, JWTs, 64+ hex keys or signatures, `secret=` style pairs including quoted JSON
 *  fields, long opaque tokens), and a bounded length. A 0x wallet address is public chain data
 *  and stays readable. Same patterns as the execution lane's `sanitizeUpstreamReason`. */
function sanitizeVenueText(raw: string): string {
  const text = raw
    // The whole header value goes, scheme and every Digest parameter included. A quoted JSON
    // value is read escape-aware, so `\"` cannot end it early. A bare header value runs to the
    // end of its line, so this pass runs BEFORE line breaks become spaces.
    .replace(
      /\b((?:proxy-)?authorization)(["']?[ \t]*[:=][ \t]*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n]+)/gi,
      `$1$2${REDACTED}`,
    )
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ')
    // A bare Digest credential carries comma-separated `key=value` parameters: redact them all.
    .replace(
      /\bDigest\s+(?:[\w-]+\s*=\s*(?:"(?:\\.|[^"\\])*"|[^\s,;]+)(?:\s*,\s*)?)+/gi,
      `Digest ${REDACTED}`,
    )
    .replace(/\b(Bearer|Basic|Digest)\s+\S+/gi, `$1 ${REDACTED}`)
    .replace(/\beyJ[\w-]+\.[\w-]+(?:\.[\w-]+)?/g, REDACTED)
    .replace(/\b(?:0x)?[0-9a-fA-F]{64,}\b/g, REDACTED)
    // The optional quote after the key covers JSON such as `{"token":"x"}`. The value may be
    // double-quoted, single-quoted (both escape-aware) or bare.
    .replace(
      /\b([\w-]*(?:api[-_]?key|secret|token|password|passphrase)|lmts-[a-z-]+)(["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}\]]+)/gi,
      `$1$2${REDACTED}`,
    )
    .replace(/[A-Za-z0-9+/_=-]{32,}/g, (token, offset: number, fullText: string) =>
      EVM_ADDRESS_RE.test(token) || isPreservedScreamingSnakeCode(token, fullText, offset)
        ? token
        : REDACTED,
    )
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > MAX_VENUE_ERROR_LENGTH
    ? `${text.slice(0, MAX_VENUE_ERROR_LENGTH - 3).trimEnd()}...`
    : text;
}

/** Pull a readable message out of the error shapes venues use: nested `{ error: { message } }`,
 *  flat `{ error: "..." }`, NestJS `{ message: string | string[] }`, `{ detail }`, or plain text.
 *  HTML pages and blank values yield undefined so the caller falls back to the HTTP status.
 *  Credentials are redacted and the result is bounded so a large error page cannot flood logs. */
function venueErrorMessage(body: unknown, url: string): string | undefined {
  const clean = (value: unknown): string | undefined => {
    if (Array.isArray(value)) {
      // Blank entries are dropped first, so `["", " "]` falls through instead of joining to ";".
      value = value
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter(Boolean)
        .join('; ');
    }
    if (typeof value !== 'string' || HTML_PAGE_RE.test(value)) return undefined;
    // An RPC provider can echo the request URL, and that URL carries the caller's key.
    return venueTransportReason(value, url) || undefined;
  };
  if (typeof body === 'string') return clean(body);
  if (!body || typeof body !== 'object') return undefined;
  const { error, message, detail } = body as Record<string, unknown>;
  return (
    clean((error as { message?: unknown } | null | undefined)?.message) ??
    // NestJS puts the HTTP reason phrase ("Bad Request") in `error`, so its `message` wins.
    clean(message) ??
    clean(error) ??
    clean(detail)
  );
}
