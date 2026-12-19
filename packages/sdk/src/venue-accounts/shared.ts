import { DECIMAL_TEXT_RE } from '../account/normalize-shared.js';
import { mapApiError, NetworkError, PredictefyError } from '../errors.js';

export const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

export function resolveFetch(fetchImpl: typeof fetch | undefined): typeof fetch {
  return fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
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

export async function fetchVenueJson<T>(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
): Promise<T> {
  let res: Response;
  try {
    res = await fetchImpl(url, { ...init, redirect: 'error' });
  } catch (err) {
    const cause = err instanceof Error ? err.message : String(err);
    throw new NetworkError({
      status: 0,
      code: 'VENUE_NETWORK_ERROR',
      message: `venue request failed: ${cause}`,
      retryable: true,
    });
  }

  // Read text once so a plain-text error body is still available after JSON parsing fails.
  let raw = '';
  try {
    raw = await res.text();
  } catch {
    raw = '';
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
      venueErrorMessage(body === undefined ? raw : body) ??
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
    if (unknown && error.retryable) {
      // Kept on the same error object so its class, code and status stay unchanged for callers.
      Object.assign(error, {
        retryable: false,
        message: `${error.message}. The order may have reached the venue: ${reconcile} before sending it again.`,
      });
    }
    throw error;
  }
}

const MAX_VENUE_ERROR_LENGTH = 300;
const REDACTED = '(redacted)';
// An HTML error page (for example a Cloudflare 502) is markup, not a venue reason. A tag, doctype,
// comment or XML declaration starts with `<` plus a letter, `!` or `?`, so "<5 shares" survives.
const HTML_PAGE_RE = /^\s*<[a-z!?]/i;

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
    .replace(/[A-Za-z0-9+/_=-]{32,}/g, (token) => (EVM_ADDRESS_RE.test(token) ? token : REDACTED))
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
function venueErrorMessage(body: unknown): string | undefined {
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
    return sanitizeVenueText(value) || undefined;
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
