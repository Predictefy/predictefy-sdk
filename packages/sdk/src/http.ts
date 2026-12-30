// http.ts — the one fetch core every SDK method goes through: URL/query building,
// Bearer auth, envelope decode, error mapping, key redaction, and the single
// automatic 429 retry (honoring Retry-After AND the envelope's `retryable` flag,
// which is authoritative). Uses the global fetch (global since
// Node 18; the package floor is 20.19+ for transitive require(esm)),
// injectable for tests — zero dependencies, zero logging.
import {
  flatResponseError,
  headerRequestId,
  mapApiError,
  NetworkError,
  PredictefyError,
  redactTransportText,
  responseErrorDetail,
  ValidationError,
} from './errors.js';
import type { ErrorDetail, Page, ResponseMeta } from './types.js';
import { SDK_VERSION } from './version.js';

/** Sent on every request unless the client options or the caller override it. The ops
 *  dashboard counts adoption by client from the START of this header, and the server's parser
 *  accepts exactly `predictefy-(sdk|mcp|cli|python)/<version>`. The history replay path builds
 *  its own request and sends this same default. */
export const DEFAULT_USER_AGENT = `predictefy-sdk/${SDK_VERSION}`;

/** The success envelope every route returns. */
export interface SuccessEnvelope<T, TMeta = ResponseMeta> {
  success: true;
  data: T;
  meta?: TMeta;
  page?: Page;
  nextCursor?: string | null;
  /** Route-specific advisories; execution order builds use these before signing. */
  warnings?: string[];
}

export interface HttpClientOptions {
  baseUrl: string;
  apiKey?: string;
  /** Auto-retry GETs once on 429 (default true). POSTs are NEVER auto-retried
   *  unless a request opts in per call — see the request opts. */
  retryOn429?: boolean;
  /** Deadline for one request in ms, response body and transport retries included (default
   *  DEFAULT_TIMEOUT_MS). A 429 retry starts a new deadline after its Retry-After wait. */
  timeoutMs?: number;
  /** Injectable fetch (tests). Defaults to the global fetch. */
  fetchFn?: typeof fetch;
  /** Injectable delay (tests). Defaults to a setTimeout that also ENDS on `signal`, so a
   *  stopped caller never sits out a long Retry-After. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** How long the 429 retry waits for the envelope that decides it, in ms (tests).
   *  Defaults to RETRY_BODY_DEADLINE_MS. */
  retryBodyDeadlineMs?: number;
  /** The User-Agent on every request (default `predictefy-sdk/<version>`). The CLI and the
   *  MCP server pass their own `predictefy-<name>/<version>`. */
  userAgent?: string;
}

/** The `{success,error}` shape both decode paths reason about before the typed cast. */
type RawEnvelope = { success?: unknown; error?: Partial<ErrorDetail> | string } | undefined;

/** Wait `ms`, resolving EARLY when `signal` aborts — otherwise a stop would sit out the rest
 *  of the delay before anyone noticed it. Shared by the 429 backoff and the fire loop. */
export function sleepUntilAborted(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** Without a deadline a request on a stuck server hangs for undici's five minutes. */
export const DEFAULT_TIMEOUT_MS = 30_000;
export const MAX_TIMER_MS = 2_147_483_647; // a longer timer fires at once

const DEFAULT_RETRY_AFTER_MS = 1_000; // the platform's rate window is one second
const MAX_RETRY_AFTER_MS = 30_000; // never stall a caller longer than this
// How long the retry waits for the 429 envelope before giving up on it and cancelling the
// body. Generous for a body already on the wire, short enough that a stalled one cannot
// hold a caller hostage — the status alone then decides the retry.
const RETRY_BODY_DEADLINE_MS = 2_000;
// Hard ceiling on the bytes that read will buffer. A rate-limit envelope is well under a
// kilobyte, so anything past this is not an envelope worth waiting for — and a body that
// arrives fast enough would otherwise slip past the TIME bound and buffer without limit.
const RETRY_BODY_MAX_BYTES = 256 * 1024;
// 2026-09-30 (KFETCH): the wait before each transport retry of a replayable request (a socket
// reset or a DNS blip while a backend rolls). Two retries, each wait longer than the last so a
// backend still coming back gets more time, and one second of waiting in all so a single
// order-book read never stalls for long before its error surfaces.
const TRANSPORT_RETRY_DELAYS_MS: readonly number[] = [250, 750];
// 2026-09-30 (KFETCH): undici's response-phase timeouts. The server accepted the request
// and never answered in time (five minutes each by default): a stuck server, not a blip a short
// backoff rides out, and a replay would triple that wait. These are never retried.
const RESPONSE_TIMEOUT_CODES: ReadonlySet<string> = new Set([
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

/** Redirect-refusal wording across runtimes (undici, node-fetch, spec 'manual' mode). */
const REDIRECT_MESSAGE = /unexpected redirect|redirect mode is set to error|manual redirect/i;

const MONTH_MAP: ReadonlyMap<string, number> = new Map([
  ['jan', 0],
  ['feb', 1],
  ['mar', 2],
  ['apr', 3],
  ['may', 4],
  ['jun', 5],
  ['jul', 6],
  ['aug', 7],
  ['sep', 8],
  ['oct', 9],
  ['nov', 10],
  ['dec', 11],
]);
const WEEKDAY_MAP: ReadonlyMap<string, number> = new Map([
  ['sun', 0],
  ['mon', 1],
  ['tue', 2],
  ['wed', 3],
  ['thu', 4],
  ['fri', 5],
  ['sat', 6],
]);
const WEEKDAY_SHORT = '(?<wd>Mon|Tue|Wed|Thu|Fri|Sat|Sun)';
const WEEKDAY_LONG = '(?<wd>Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)';
const MONTH = '(?<mon>[A-Za-z]{3})';
const TIME = '(?<h>\\d{2}):(?<mi>\\d{2}):(?<s>\\d{2})';
/** The three HTTP-date formats of RFC 9110 section 5.6.7, each with named parts: IMF-fixdate,
 *  obsolete RFC 850 (two-digit year) and asctime (no zone, so GMT is implied). Anything else is
 *  junk: V8's Date.parse reads 'abc 5' as the year 2001, which would mean "retry right now", so
 *  the parts are read here and checked against the calendar instead. */
const HTTP_DATE_FORMATS: readonly RegExp[] = [
  new RegExp(`^${WEEKDAY_SHORT}, (?<day>\\d{2}) ${MONTH} (?<yr>\\d{4}) ${TIME} GMT$`, 'i'),
  new RegExp(`^${WEEKDAY_LONG}, (?<day>\\d{2})-${MONTH}-(?<yr>\\d{2}) ${TIME} GMT$`, 'i'),
  new RegExp(`^${WEEKDAY_SHORT} ${MONTH} (?<day>[ \\d]\\d) ${TIME} (?<yr>\\d{4})$`, 'i'),
];

/** Epoch ms of an HTTP-date, or NaN when it is not one or names an impossible moment.
 *  `now` anchors RFC 850's two-digit year: per RFC 9110 section 5.6.7 a timestamp that appears
 *  more than 50 years ahead means the most recent year in the past with those last two digits. */
function parseHttpDate(value: string, now: number): number {
  let parts: Record<string, string> | undefined;
  for (let i = 0; i < HTTP_DATE_FORMATS.length; i++) {
    const match = HTTP_DATE_FORMATS[i]!.exec(value);
    if (match?.groups) {
      parts = match.groups;
      break;
    }
  }
  if (!parts) return NaN;
  const weekday = WEEKDAY_MAP.get((parts['wd'] ?? '').slice(0, 3).toLowerCase()) ?? -1;
  const month = MONTH_MAP.get((parts['mon'] ?? '').toLowerCase()) ?? -1;
  const day = Number(parts['day']);
  const hour = Number(parts['h']);
  const minute = Number(parts['mi']);
  const second = Number(parts['s']);
  if (weekday < 0 || month < 0 || day < 1 || hour > 23 || minute > 59 || second > 60) return NaN;
  const yr = parts['yr'] ?? '';
  let year = Number(yr);
  if (yr.length === 2) {
    const nowDate = new Date(now);
    const currentYear = nowDate.getUTCFullYear();
    year += Math.floor(currentYear / 100) * 100;
    if (year - currentYear > 50) year -= 100;
    else if (currentYear - year >= 50) year += 100;
    const cutoff = Date.UTC(
      currentYear + 50,
      nowDate.getUTCMonth(),
      nowDate.getUTCDate(),
      nowDate.getUTCHours(),
      nowDate.getUTCMinutes(),
      nowDate.getUTCSeconds(),
      nowDate.getUTCMilliseconds(),
    );
    if (Date.UTC(year, month, day, hour, minute, second) > cutoff) year -= 100;
  }
  const probe = new Date(Date.UTC(year, month, day));
  // Date.UTC rolls 31 Feb into March, so a date that does not round-trip never existed.
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month ||
    probe.getUTCDate() !== day ||
    probe.getUTCDay() !== weekday
  ) {
    return NaN;
  }
  // A UTC leap second (60) is only valid at 23:59:60 on the final day of a month.
  if (second === 60) {
    const nextDay = new Date(Date.UTC(year, month, day + 1));
    if (hour !== 23 || minute !== 59 || nextDay.getUTCDate() !== 1) return NaN;
  }
  return Date.UTC(year, month, day, hour, minute, second);
}

function isAsciiWhitespace(code: number): boolean {
  return code === 0x20 || (code >= 0x09 && code <= 0x0d);
}

function isAsciiDigits(value: string): boolean {
  if (value.length === 0) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

/** Parse a Retry-After header (RFC 9110 section 10.2.3: delta-seconds or HTTP-date) into a
 *  clamped ms delay. Anything that is neither falls back to the default wait. `now` is the
 *  clock, injectable so tests can pin it. */
export function parseRetryAfter(header: string | null, now: number = Date.now()): number {
  if (!header) return DEFAULT_RETRY_AFTER_MS;
  const first = header.charCodeAt(0);
  const last = header.charCodeAt(header.length - 1);
  const trimmed =
    first < 128 && last < 128 && !isAsciiWhitespace(first) && !isAsciiWhitespace(last)
      ? header
      : header.trim();
  if (trimmed.length === 0) return DEFAULT_RETRY_AFTER_MS;
  // delta-seconds is digits only: Number() would also accept '0x10', '1e1', '+2' and '' (as 0).
  if (isAsciiDigits(trimmed)) return clampDelay(Number(trimmed) * 1000);
  const date = parseHttpDate(trimmed, now);
  if (Number.isFinite(date)) return clampDelay(date - now);
  return DEFAULT_RETRY_AFTER_MS;
}

function clampDelay(ms: number): number {
  return Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS);
}

/** Lookup table matching WHATWG application/x-www-form-urlencoded ASCII serialization.
 *  Empty string means the byte stays unencoded. */
const FORM_ENCODE_TABLE: readonly string[] = Array.from({ length: 128 }, (_, code) => {
  if (code === 0x20) return '+';
  if (
    code === 0x2a ||
    code === 0x2d ||
    code === 0x2e ||
    code === 0x5f ||
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a)
  ) {
    return '';
  }
  return `%${code.toString(16).toUpperCase().padStart(2, '0')}`;
});

function encodeFormComponent(value: string): string {
  let out = '';
  let lastSafe = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 128) {
      // Delegate non-ASCII and lone surrogates to URLSearchParams for exact WHATWG parity.
      return new URLSearchParams([['x', value]]).toString().slice(2);
    }
    const replacement = FORM_ENCODE_TABLE[code]!;
    if (replacement !== '') {
      if (i > lastSafe) out += value.slice(lastSafe, i);
      out += replacement;
      lastSafe = i + 1;
    }
  }
  if (lastSafe === 0) return value;
  return lastSafe < value.length ? out + value.slice(lastSafe) : out;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Serialize params: skip undefined/null, Date -> ISO, everything else -> String. */
/** Judges a bare (envelope-free) body for an HTTP status. */
export type BareBodyClassifier = (
  body: unknown,
  status: number,
) => 'ok' | 'unavailable' | 'invalid';

/** One query value as sent. Also used by client.ts for the values it turns into text itself. */
export function serializeQueryScalar(key: string, value: unknown): string {
  // #12/#18: NaN, Infinity and an invalid Date have no honest wire form. String() would send
  // "NaN" (a route that reads it as "unset" silently drops the caller's bound) and an invalid
  // Date would throw a raw RangeError, so both fail here as a typed error before any request.
  const invalidNumber = typeof value === 'number' && !Number.isFinite(value);
  if (invalidNumber || (value instanceof Date && Number.isNaN(value.getTime()))) {
    throw new ValidationError({
      status: 400,
      code: 'INVALID_QUERY_PARAM',
      message: `query parameter ${key} must be a finite number or a valid Date`,
      retryable: false,
    });
  }
  if (value === undefined || value === null) return '';
  return value instanceof Date ? value.toISOString() : String(value);
}

function buildQuery(query: object | undefined): string {
  if (!isObjectRecord(query)) return '';
  let out = '';
  for (const key in query) {
    if (!Object.hasOwn(query, key)) continue;
    const value = query[key];
    if (value === undefined || value === null) continue;
    let serialized: string;
    if (Array.isArray(value)) {
      serialized = '';
      for (let i = 0; i < value.length; i++) {
        if (i > 0) serialized += ',';
        serialized += serializeQueryScalar(key, value[i]);
      }
    } else {
      serialized = serializeQueryScalar(key, value);
    }
    if (out.length > 0) out += '&';
    out += `${encodeFormComponent(key)}=${encodeFormComponent(serialized)}`;
  }
  return out;
}

function encodeBodyReplacer(this: Record<string, unknown>, key: string, value: unknown): unknown {
  // `value` has already been through toJSON (an invalid Date is null there), so read the raw.
  const raw = this[key];
  if (
    (typeof raw === 'number' && !Number.isFinite(raw)) ||
    (raw instanceof Date && Number.isNaN(raw.getTime()))
  ) {
    throw new ValidationError({
      status: 400,
      code: 'INVALID_BODY_PARAM',
      message: `body field ${key} must be a finite number or a valid Date`,
      retryable: false,
    });
  }
  return value;
}

/** #12: JSON.stringify writes NaN, Infinity and an invalid Date as null, which a route can read
 *  as "not set" and so drop the caller's price, size or bound. Refuse them before any request. */
function encodeBody(body: unknown): string {
  return JSON.stringify(body, encodeBodyReplacer);
}

function isTrimPadded(value: string): boolean {
  const len = value.length;
  if (len === 0) return false;
  const first = value.charCodeAt(0);
  const last = value.charCodeAt(len - 1);
  if (first < 128 && last < 128) {
    return isAsciiWhitespace(first) || isAsciiWhitespace(last);
  }
  return value.trim() !== value;
}

function throwInvalidPathSegment(): never {
  throw new ValidationError({
    status: 400,
    code: 'INVALID_PATH_SEGMENT',
    message: 'request path has an empty, blank, padded or dot (. or ..) segment; check the ids',
    retryable: false,
  });
}

/** #12/#18: refuse a request path whose segments a URL parser would rewrite or that names no
 *  resource. Every id is encodeURIComponent'd into its path, but that leaves `.` and `..` intact,
 *  and fetch resolves `/orders/../cancel` to a SIBLING route that carries the same Bearer key.
 *  An empty, blank or padded segment (an id of '', '  ' or ' x') instead hits a list route or an
 *  unmatched one. Each segment is checked decoded, as the URL parser sees it (`%2e` is a dot). */
function assertSafePath(path: string): void {
  const len = path.length;
  if (len === 0) return;
  // A path is absolute ('/v1/...'), so the first character must be '/'.
  if (path.charCodeAt(0) !== 47) throwInvalidPathSegment();
  let start = 1;
  for (;;) {
    const slash = path.indexOf('/', start);
    const end = slash === -1 ? len : slash;
    if (end === start) throwInvalidPathSegment();
    const pct = path.indexOf('%', start);
    if (pct !== -1 && pct < end) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(path.slice(start, end));
      } catch {
        throwInvalidPathSegment(); // a malformed escape is not a segment any route matches
      }
      if (decoded === '' || decoded === '.' || decoded === '..' || isTrimPadded(decoded)) {
        throwInvalidPathSegment();
      }
    } else {
      const segLen = end - start;
      if (
        (segLen === 1 && path.charCodeAt(start) === 46) ||
        (segLen === 2 && path.charCodeAt(start) === 46 && path.charCodeAt(start + 1) === 46)
      ) {
        throwInvalidPathSegment();
      }
      const first = path.charCodeAt(start);
      const last = path.charCodeAt(end - 1);
      if (first < 128 && last < 128) {
        if (isAsciiWhitespace(first) || isAsciiWhitespace(last)) throwInvalidPathSegment();
      } else {
        const segment = path.slice(start, end);
        if (segment.trim() !== segment) throwInvalidPathSegment();
      }
    }
    if (slash === -1) return;
    start = slash + 1;
  }
}

function isValidHeaderValue(raw: string): boolean {
  const value = typeof raw === 'string' ? raw : String(raw);
  let hasCrLf = false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0x0d || code === 0x0a) {
      hasCrLf = true;
    } else if ((code < 0x20 && code !== 0x09) || code === 0x7f || code > 0xff) {
      return false;
    }
  }
  if (!hasCrLf) return true;
  const trimmed = value.trim();
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code === 0x0d || code === 0x0a) return false;
  }
  return true;
}

function throwInvalidHeaderValue(name: string): never {
  throw new ValidationError({
    status: 400,
    code: 'INVALID_HEADER_VALUE',
    message: `the ${name} header value contains a line break or a character HTTP cannot send`,
    retryable: false,
  });
}

/** Refuse a header value fetch cannot send. fetch's own error quotes the value (the API key) and
 *  looks like a dropped connection, so an order that was never sent would read as "may have been
 *  placed". Only the header is named. Outer whitespace is fine, because fetch trims it. */
export function assertHeaderValues(headers: Record<string, string>): void {
  for (const name in headers) {
    if (!Object.hasOwn(headers, name)) continue;
    if (!isValidHeaderValue(headers[name]!)) throwInvalidHeaderValue(name);
  }
}

/** One request's deadline, joined with the caller's own signal. Shared with the venue-direct
 *  fetch (venue-accounts/shared.ts). */
export class RequestDeadline {
  private readonly controller = new AbortController();
  readonly signal: AbortSignal = this.controller.signal;
  timedOut = false;
  private readonly timeout: AbortSignal;
  private readonly expired: Promise<never>;
  private expire!: (reason: unknown) => void;
  private readonly onCallerAbort: (() => void) | undefined;

  constructor(
    ms: number,
    private readonly caller?: AbortSignal,
  ) {
    this.expired = new Promise<never>((_, reject) => (this.expire = reject));
    this.expired.catch(() => {}); // nothing may be racing it when the deadline passes
    this.timeout = AbortSignal.timeout(Math.ceil(ms)); // Node refuses a fractional delay
    this.timeout.addEventListener('abort', this.onTimeout, { once: true });
    if (caller) {
      if (caller.aborted) {
        this.controller.abort(caller.reason);
      } else {
        this.onCallerAbort = () => this.controller.abort(caller.reason);
        caller.addEventListener('abort', this.onCallerAbort, { once: true });
      }
    }
  }

  /** Settle by the deadline even when a custom fetch ignores its signal. */
  race<T>(work: Promise<T>): Promise<T> {
    return Promise.race([work, this.expired]);
  }

  clear(): void {
    this.timeout.removeEventListener('abort', this.onTimeout);
    if (this.onCallerAbort) this.caller?.removeEventListener('abort', this.onCallerAbort);
  }

  private readonly onTimeout = (): void => {
    this.timedOut = true;
    this.controller.abort(this.timeout.reason);
    this.expire(this.timeout.reason);
  };
}

export class HttpClient {
  readonly #baseUrl: string;
  /** ES private (#) rather than a TypeScript `private`: `util.inspect`, `console.log`,
   *  `JSON.stringify`, `Object.keys` and spread cannot reach it, so a client printed while
   *  debugging never carries the key into a log, an issue or an agent transcript. */
  readonly #apiKey: string | undefined;
  readonly #authHeader: string | undefined;
  readonly #authHeaderValid: boolean;
  private readonly retryOn429: boolean;
  private readonly fetchFn: typeof fetch;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly retryBodyDeadlineMs: number;
  private readonly userAgent: string;
  private readonly userAgentValid: boolean;
  private readonly timeoutMs: number;

  constructor(opts: HttpClientOptions) {
    this.#baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.#apiKey = opts.apiKey;
    this.#authHeader = opts.apiKey ? `Bearer ${opts.apiKey}` : undefined;
    this.#authHeaderValid =
      this.#authHeader === undefined ? true : isValidHeaderValue(this.#authHeader);
    this.retryOn429 = opts.retryOn429 ?? true;
    this.retryBodyDeadlineMs = opts.retryBodyDeadlineMs ?? RETRY_BODY_DEADLINE_MS;
    // Wrap the global so an unbound reference stays safe on every runtime.
    this.fetchFn = opts.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
    this.sleep = opts.sleep ?? sleepUntilAborted;
    this.userAgent = opts.userAgent ?? DEFAULT_USER_AGENT;
    this.userAgentValid = isValidHeaderValue(this.userAgent);
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!(this.timeoutMs > 0 && this.timeoutMs <= MAX_TIMER_MS)) {
      throw new ValidationError({
        status: 0,
        code: 'INVALID_TIMEOUT',
        message: `timeoutMs must be a number of milliseconds from 1 to ${MAX_TIMER_MS}`,
        retryable: false,
      });
    }
  }

  /** Perform one API call and return the raw success envelope (callers unwrap).
   *  `opts.retryOn429` is a per-request override of the 429 auto-retry (opt a POST
   *  in, or a GET out); when absent, only GETs follow the client-level flag.
   *  `opts.retryOnTransportFailure` overrides the transport retry the same way; when
   *  absent, only GETs retry a transport failure (fetch itself threw). */
  async request<T, TMeta = ResponseMeta>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    opts: {
      query?: object;
      body?: unknown;
      retryOn429?: boolean;
      retryOnTransportFailure?: boolean;
      /** Idempotent batches can retry any 5xx unless the server explicitly opts out. */
      defaultRetryable5xx?: boolean;
      /** Preserve the HTTP status for routes with per-item failures inside a 2xx. */
      onResponseStatus?: (status: number) => void;
      headers?: Record<string, string>;
      /** The route answers a bare JSON object with no `success` envelope (the PM scanner
       *  pages). The classifier judges a non-envelope object body: `ok` is returned as `data`,
       *  `unavailable` (a 503) maps to PlatformUnavailableError, `invalid` is INVALID_RESPONSE. */
      bareBody?: BareBodyClassifier;
      /** Aborts the in-flight request AND any retry backoff (429 or transport), and
       *  suppresses the retries. */
      signal?: AbortSignal;
    } = {},
  ): Promise<SuccessEnvelope<T, TMeta>> {
    // GET-only by default: a GET is safe to replay, but a POST can hit an upstream
    // 429 AFTER partial route work (e.g. a live batch fan-out) or a credit debit,
    // so an automatic replay could double both. POSTs opt in explicitly per request.
    const retryOn429 = opts.retryOn429 ?? (method === 'GET' && this.retryOn429);
    // 2026-09-30 (KFETCH): the same GET-only default for a transport failure. A POST or a
    // DELETE may have reached the server before its connection dropped, so a replay could
    // double a write or a credit debit. Those opt in explicitly per request.
    const retryOnTransportFailure = opts.retryOnTransportFailure ?? method === 'GET';
    assertSafePath(path);
    const qs = opts.query !== undefined ? buildQuery(opts.query) : '';
    const url = qs ? `${this.#baseUrl}${path}?${qs}` : `${this.#baseUrl}${path}`;
    let headers: Record<string, string>;
    if (opts.headers === undefined) {
      if (!this.#authHeaderValid) throwInvalidHeaderValue('authorization');
      if (!this.userAgentValid) throwInvalidHeaderValue('user-agent');
      headers =
        this.#authHeader !== undefined
          ? {
              accept: 'application/json',
              authorization: this.#authHeader,
              'user-agent': this.userAgent,
            }
          : {
              accept: 'application/json',
              'user-agent': this.userAgent,
            };
    } else {
      headers = { accept: 'application/json' };
      let hasUserAgent = false;
      for (const name in opts.headers) {
        if (!Object.hasOwn(opts.headers, name)) continue;
        if (
          !hasUserAgent &&
          name.length === 10 &&
          (name === 'user-agent' || name.toLowerCase() === 'user-agent')
        ) {
          hasUserAgent = true;
        }
        headers[name] = opts.headers[name]!;
      }
      if (this.#authHeader !== undefined) headers.authorization = this.#authHeader;
      // A caller's own User-Agent wins in ANY case: a plain object keeps 'User-Agent' and
      // 'user-agent' as two keys, and fetch would join them into one unparseable value. A
      // browser may drop this header silently when sending; this plain-object write cannot throw.
      if (!hasUserAgent) headers['user-agent'] = this.userAgent;
      assertHeaderValues(headers);
    }
    // `redirect: 'error'`: this request carries the Bearer key, and a followed redirect could
    // hand it to another host. fetch rejects instead (see isRedirectError).
    const init: RequestInit = { method, headers, redirect: 'error' };
    if (opts.body !== undefined) {
      headers['content-type'] ??= 'application/json';
      init.body = encodeBody(opts.body);
    }

    // A timed-out write may have been processed, so only replayable requests are marked retryable.
    const replayable = retryOnTransportFailure || opts.defaultRetryable5xx === true;

    for (let attempt = 0; ; attempt++) {
      let limited: { res: Response; envelope: RawEnvelope };
      // Set once this attempt's headers arrive, so a body timeout can report them.
      let received: Response | undefined;
      const deadline = new RequestDeadline(this.timeoutMs, opts.signal);
      // Handed to fetch so an abort cancels a request already on the wire, not just the wait.
      init.signal = deadline.signal;
      try {
        // 2026-09-30 (KFETCH): transport retries run in send()'s own loop, so `attempt` still
        // counts 429 retries alone and a reset socket can never spend the 429's one retry.
        const res = await this.send(url, init, retryOnTransportFailure, deadline);
        received = res;
        // Non-429 responses keep the read UNBOUNDED in size: a normal payload is legitimately
        // large (a full catalog page), and truncating one would lose data, not protect anyone.
        if (res.status !== 429) {
          if (res.ok) opts.onResponseStatus?.(res.status);
          return await this.decode<T, TMeta>(
            res,
            deadline,
            retryOnTransportFailure,
            opts.bareBody,
            opts.defaultRetryable5xx,
          );
        }
        // EVERY 429 goes through the bounded read, not just the one a retry would discard.
        // Read the envelope BEFORE deciding: the server's `retryable` flag is authoritative,
        // not the 429 status. The read always leaves the body consumed or cancelled, because a
        // discarded body keeps its connection open.
        // Raced, so a deadline that passes during the read ends the request as a timeout. The read
        // itself resolves to "no body" on an abort, which would start a retry for expired work.
        const envelope = await deadline.race(this.readRetryEnvelope(res, deadline.signal));
        // ONE automatic retry, honoring Retry-After (gating decided above). A caller that
        // already stopped skips it, and so does a limit the server declared permanent.
        const mayRetry = retryOn429 && attempt === 0 && !opts.signal?.aborted;
        const error = envelope?.error;
        if (!mayRetry || (typeof error !== 'string' && error?.retryable === false)) {
          // Map the body ALREADY read: this response is spent, so decode() would find nothing.
          return this.decodeBody<T, TMeta>(res, envelope, opts.bareBody);
        }
        limited = { res, envelope };
      } catch (err) {
        if (deadline.timedOut && !(err instanceof PredictefyError)) {
          throw this.timeoutError(replayable, received);
        }
        throw err;
      } finally {
        deadline.clear();
      }
      await this.sleep(parseRetryAfter(limited.res.headers.get('retry-after')), opts.signal);
      // Stopped DURING the backoff: surface the rate limit rather than issuing another
      // request on behalf of a caller that has gone away.
      if (opts.signal?.aborted) {
        return this.decodeBody<T, TMeta>(limited.res, limited.envelope, opts.bareBody);
      }
    }
  }

  /** Send the request, retrying a TRANSPORT failure (fetch itself threw) when `retry` allows
   *  it: one more attempt after each TRANSPORT_RETRY_DELAYS_MS wait, through the injectable
   *  sleep. A caller that has stopped is never retried, whether it stopped before the failure
   *  or during the wait, and the last failure surfaces as a retryable NetworkError. */
  private async send(
    url: string,
    init: RequestInit,
    retry: boolean,
    deadline: RequestDeadline,
  ): Promise<Response> {
    const { signal } = deadline;
    for (let retries = 0; ; retries++) {
      try {
        return await deadline.race(this.fetchFn(url, init));
      } catch (err) {
        if (deadline.timedOut) throw err; // request() reports it as a timeout
        const delay = TRANSPORT_RETRY_DELAYS_MS[retries];
        // Surface it now: a write that did not opt in, a spent budget, a failure a short
        // backoff cannot fix, or a caller that had already stopped (one attempt, no backoff).
        if (!retry || delay === undefined || !isTransientNetworkFailure(err) || signal.aborted) {
          throw this.transportError(err);
        }
        await deadline.race(this.sleep(delay, signal));
        // 2026-09-30 (KFETCH): the default sleep RESOLVES early on an abort rather than
        // rejecting, so look again: nothing more is sent for a caller that has gone away
        // (the 429 path makes the same check after its wait).
        if (deadline.timedOut) throw err;
        if (signal.aborted) throw this.transportError(err);
      }
    }
  }

  /** Wrap a transport failure as the retryable NetworkError callers see, redacting the key
   *  from any driver message: the WHOLE text, cause included. The raw error is deliberately
   *  NOT attached as `cause`, since it could carry the key into `util.inspect` output. */
  private transportError(err: unknown, replayable = true): NetworkError {
    const reason = err instanceof Error ? err.message : String(err);
    // 2026-09-30 (KFETCH): undici's own message is a bare `fetch failed` and the real reason
    // rides on `cause`; without it a server reset and a Wi-Fi drop read exactly the same.
    const cause = describeCause(err);
    const text = cause === undefined ? reason : `${reason} (${cause})`;
    return new NetworkError({
      status: 0,
      code: 'NETWORK_ERROR',
      message: redactTransportText(`request failed: ${text}`, this.#apiKey),
      // A refused redirect fails the same way every time: never worth another attempt.
      retryable: replayable && !isRedirectError(err),
    });
  }

  /** `received` is the response whose body timed out; without one, no response arrived. */
  private timeoutError(replayable: boolean, received?: Response): NetworkError {
    return new NetworkError({
      status: received?.status ?? 0,
      code: 'REQUEST_TIMEOUT',
      message:
        `request timed out after ${this.timeoutMs}ms` +
        (replayable
          ? ''
          : '; the server may have processed it, so check its state before retrying'),
      retryable: replayable,
      requestId: received ? headerRequestId(received, this.#apiKey) : null,
    });
  }

  /** Read a 429's envelope under a BOUNDED deadline, always leaving the body finished.
   *  The retry decision needs the body, but a body that never arrives must not stall the
   *  retry, and an ABANDONED body keeps its connection open (undici). Resolves undefined
   *  when the deadline or the caller's abort wins — the status then decides alone.
   *
   *  Reads through our OWN reader rather than `res.json()`: json() locks `res.body`, and
   *  cancelling a locked stream throws ("Invalid state: ReadableStream is locked"), which
   *  would leave the socket open — exactly the leak this read exists to close. */
  private readRetryEnvelope(res: Response, signal?: AbortSignal): Promise<RawEnvelope> {
    const reader = bodyReader(res);
    if (!reader) return Promise.resolve(undefined); // no body to read, and none to leak
    return new Promise<RawEnvelope>((resolve) => {
      let settled = false;
      // Whoever wins drops the timer and the listener, so a body that arrives normally
      // never leaves a live deadline timer holding the event loop open.
      const stopWaiting = (): void => {
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abandon);
      };
      const giveUp = async (): Promise<void> => {
        if (settled) return;
        stopWaiting();
        await reader.cancel().catch(() => {});
        resolve(undefined);
      };
      const abandon = (): void => void giveUp();
      // A REAL timer, never the injectable sleep: tests inject a no-op sleep, and a body
      // that arrives normally must still win this race.
      const timer = setTimeout(abandon, this.retryBodyDeadlineMs);
      signal?.addEventListener('abort', abandon, { once: true });
      // `addEventListener` never fires on a signal that aborted BEFORE it was attached, so
      // an already-stopped caller would sit out the whole deadline for a body nobody will
      // look at. Release it now instead.
      if (signal?.aborted) {
        abandon();
        return;
      }
      void readJson(reader).then((body) => {
        if (settled) return;
        stopWaiting();
        resolve(body);
      });
    });
  }

  private async decode<T, TMeta = ResponseMeta>(
    res: Response,
    deadline: RequestDeadline,
    replayable: boolean,
    bareBody?: BareBodyClassifier,
    defaultRetryable5xx = false,
  ): Promise<SuccessEnvelope<T, TMeta>> {
    let body: unknown;
    try {
      body = await deadline.race(res.json());
    } catch (err) {
      if (deadline.timedOut) throw err; // request() reports it as a timeout
      // A SyntaxError is a complete body that is not JSON. Anything else means the connection
      // (or the caller's abort) ended the body early, which is a network failure and not a bad
      // answer. The server already accepted this request, so only a replayable one is retryable.
      if (res.ok && (err as { name?: unknown } | null)?.name !== 'SyntaxError') {
        throw this.transportError(err, replayable);
      }
      body = undefined;
    }
    return this.decodeBody<T, TMeta>(res, body, bareBody, defaultRetryable5xx);
  }

  /** Everything after the body read — split out so the 429 retry path can map the envelope
   *  it ALREADY read instead of reading a spent response a second time. */
  private decodeBody<T, TMeta = ResponseMeta>(
    res: Response,
    body: unknown,
    bareBody?: BareBodyClassifier,
    defaultRetryable5xx = false,
  ): SuccessEnvelope<T, TMeta> {
    const envelope = body as RawEnvelope;
    const flatError = res.ok ? undefined : flatResponseError(envelope, res.status);
    // A bare-body route (the PM scanner pages) never returns a `success` envelope. A 2xx plain
    // object is always vetted by the classifier, so `{success:true,data:{}}` is INVALID_RESPONSE.
    // Only vet 503 pages without a structured error or a `success` flag.
    if (
      bareBody &&
      !flatError &&
      typeof body === 'object' &&
      body !== null &&
      !Array.isArray(body) &&
      (res.ok || (res.status === 503 && envelope?.success === undefined))
    ) {
      const kind = bareBody(body, res.status);
      if (res.ok && kind === 'ok') return { success: true, data: body as T };
      if (!res.ok && kind === 'unavailable') {
        throw mapApiError(res.status, responseErrorDetail(undefined, this.#apiKey, res));
      }
      throw new NetworkError({
        status: res.status,
        code: 'INVALID_RESPONSE',
        message: 'unexpected response body from API',
        retryable: false,
        requestId: headerRequestId(res, this.#apiKey),
      });
    }
    if (res.ok && envelope?.success === true) return envelope as SuccessEnvelope<T, TMeta>;
    // A 2xx carrying {success:false} is still a server-shaped error (a mis-statused
    // envelope) — let it FALL THROUGH to the funnel so its code/message survive.
    if (res.ok && envelope?.success !== false) {
      // 2xx without our envelope (proxy page, truncated body, …).
      throw new NetworkError({
        status: res.status,
        code: 'INVALID_RESPONSE',
        message: 'unexpected response body from API',
        retryable: false,
        requestId: headerRequestId(res, this.#apiKey),
      });
    }
    // Error path: NEVER swallow the body's code/message — map them onto the funnel
    // (redacting the key from EVERY field defensively; the server never echoes it, but
    // belt-and-braces, and these fields are enumerable on the thrown error).
    const detail = responseErrorDetail(flatError ?? envelope?.error, this.#apiKey, res);
    throw mapApiError(
      res.status,
      defaultRetryable5xx && res.status >= 500 ? { retryable: true, ...detail } : detail,
      res.status === 429
        ? { retryAfterMs: parseRetryAfter(res.headers.get('retry-after')) }
        : undefined,
    );
  }
}

type BodyReader = Pick<ReadableStreamDefaultReader<Uint8Array>, 'read' | 'cancel'>;

/** A reader over the response body. An injected node-fetch returns a Node stream, which has no
 *  getReader(), so it is read by iteration and destroyed on cancel. */
function bodyReader(res: Response): BodyReader | undefined {
  const body = res.body as
    | (Partial<ReadableStream<Uint8Array>> & {
        [Symbol.asyncIterator]?: () => AsyncIterator<Uint8Array>;
        destroy?: () => void;
      })
    | null
    | undefined;
  if (typeof body?.getReader === 'function') return body.getReader();
  const iterator = body?.[Symbol.asyncIterator]?.();
  if (!iterator) return undefined;
  return {
    read: () => iterator.next() as ReturnType<BodyReader['read']>,
    // Not iterator.return(): it waits for a pending read, which may never settle.
    cancel: async () => body?.destroy?.(),
  };
}

/** Drain a body reader and parse it as JSON. Undefined for a truncated, cancelled,
 *  oversized or non-JSON body — the 429 retry then falls back to the status rather than
 *  guessing. Bounded by RETRY_BODY_MAX_BYTES as well as by the caller's deadline. */
async function readJson(reader: BodyReader): Promise<RawEnvelope> {
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value?.length ?? 0;
      // Past the cap this is not a rate-limit envelope. Release the body (an abandoned one
      // holds its connection open) and let the status decide, exactly like the deadline.
      if (bytes > RETRY_BODY_MAX_BYTES) {
        await reader.cancel().catch(() => {});
        return undefined;
      }
      // Streaming decode: a multi-byte character may straddle two chunks.
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return JSON.parse(text) as RawEnvelope;
  } catch {
    return undefined;
  }
}

/** 2026-09-30 (KFETCH): only a transient network failure is retried. The Fetch standard rejects
 *  with a TypeError for a network failure (undici's `fetch failed`, a browser's `Failed to
 *  fetch`), while an abort rejects with an AbortError, and anything else a custom fetch throws
 *  is not known to be transient. Checked by NAME, not instanceof: under Jest, Node's own fetch
 *  throws a TypeError from outside the test's vm realm, and that fails `instanceof TypeError`
 *  there. A response timeout is a TypeError too, but excluded (see RESPONSE_TIMEOUT_CODES). */
function isTransientNetworkFailure(err: unknown): boolean {
  if (isRedirectError(err)) return false;
  const { name, cause } = (err ?? {}) as { name?: unknown; cause?: unknown };
  if (name !== 'TypeError') return false;
  const code = (cause as { code?: unknown } | null | undefined)?.code;
  return typeof code !== 'string' || !RESPONSE_TIMEOUT_CODES.has(code);
}

/** True when fetch refused a redirect (`redirect: 'error'`). The shape depends on the runtime:
 *  - Node/undici: `TypeError('fetch failed')` whose `cause` is `Error('unexpected redirect')`
 *    with NO `code`;
 *  - node-fetch v2/v3: a `FetchError` with `type: 'no-redirect'` and a message like
 *    'uri requested responds with a redirect, redirect mode is set to error: ...';
 *  - browsers: a bare TypeError, which carries no marker (indistinguishable from offline).
 *  The error and its cause chain are matched by `type`, `code` and message. Shared with the
 *  history replay path, which sends the same Bearer key. */
export function isRedirectError(err: unknown): boolean {
  let current: unknown = err;
  // Bounded walk: a cyclic `cause` chain must not hang the error path.
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth++) {
    const { type, code, message, cause } = current as {
      type?: unknown;
      code?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    if (type === 'no-redirect' || code === 'ERR_UNEXPECTED_REDIRECT') return true;
    if (typeof message === 'string' && REDIRECT_MESSAGE.test(message)) return true;
    current = cause;
  }
  return false;
}

/** What undici hides behind its bare `fetch failed`: the cause's string `code` (e.g.
 *  'ECONNRESET', a server-side reset rather than a Wi-Fi drop), else its message, else
 *  undefined, so no placeholder ('undefined', '()') ever reaches the error text. */
function describeCause(err: unknown): string | undefined {
  const cause = (err as { cause?: unknown } | null | undefined)?.cause;
  if (typeof cause !== 'object' || cause === null) return undefined;
  const { code, message } = cause as { code?: unknown; message?: unknown };
  if (typeof code === 'string' && code !== '') return code;
  if (typeof message === 'string' && message !== '') return message;
  return undefined;
}
