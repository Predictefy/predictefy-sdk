// http.ts — the one fetch core every SDK method goes through: URL/query building,
// Bearer auth, envelope decode, error mapping, key redaction, and the single
// automatic 429 retry (honoring Retry-After AND the envelope's `retryable` flag,
// which is authoritative). Uses the global fetch (global since
// Node 18; the package floor is 20.19+ for transitive require(esm)),
// injectable for tests — zero dependencies, zero logging.
import {
  mapApiError,
  NetworkError,
  redactSecret,
  sanitizeErrorDetail,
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
type RawEnvelope = { success?: unknown; error?: Partial<ErrorDetail> } | undefined;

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

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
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
  const parts = HTTP_DATE_FORMATS.map((format) => format.exec(value)?.groups).find(Boolean);
  if (!parts) return NaN;
  const weekday = WEEKDAYS.indexOf((parts['wd'] ?? '').slice(0, 3).toLowerCase());
  const month = MONTHS.indexOf((parts['mon'] ?? '').toLowerCase());
  const day = Number(parts['day']);
  const [hour, minute, second] = [Number(parts['h']), Number(parts['mi']), Number(parts['s'])];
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

/** Parse a Retry-After header (RFC 9110 section 10.2.3: delta-seconds or HTTP-date) into a
 *  clamped ms delay. Anything that is neither falls back to the default wait. `now` is the
 *  clock, injectable so tests can pin it. */
export function parseRetryAfter(header: string | null, now: number = Date.now()): number {
  const trimmed = header?.trim() ?? '';
  // delta-seconds is digits only: Number() would also accept '0x10', '1e1', '+2' and '' (as 0).
  if (/^\d+$/.test(trimmed)) return clampDelay(Number(trimmed) * 1000);
  const date = parseHttpDate(trimmed, now);
  if (Number.isFinite(date)) return clampDelay(date - now);
  return DEFAULT_RETRY_AFTER_MS;
}

function clampDelay(ms: number): number {
  return Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS);
}

/** Serialize params: skip undefined/null, Date → ISO, everything else → String. */
/** Judges a bare (envelope-free) body for an HTTP status. */
export type BareBodyClassifier = (
  body: unknown,
  status: number,
) => 'ok' | 'unavailable' | 'invalid';

function buildQuery(query: object | undefined): string {
  if (!query) return '';
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue;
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
    search.set(key, value instanceof Date ? value.toISOString() : String(value));
  }
  return search.toString();
}

/** #12: JSON.stringify writes NaN, Infinity and an invalid Date as null, which a route can read
 *  as "not set" and so drop the caller's price, size or bound. Refuse them before any request. */
function encodeBody(body: unknown): string {
  return JSON.stringify(body, function (this: Record<string, unknown>, key, value: unknown) {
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
  });
}

/** #12/#18: refuse a request path whose segments a URL parser would rewrite or that names no
 *  resource. Every id is encodeURIComponent'd into its path, but that leaves `.` and `..` intact,
 *  and fetch resolves `/orders/../cancel` to a SIBLING route that carries the same Bearer key.
 *  An empty, blank or padded segment (an id of '', '  ' or ' x') instead hits a list route or an
 *  unmatched one. Each segment is checked decoded, as the URL parser sees it (`%2e` is a dot). */
function assertSafePath(path: string): void {
  const segments = path.split('/');
  // A path is absolute ('/v1/...'), so the first segment is the empty string before that slash.
  const bad =
    segments[0] !== '' ||
    segments.slice(1).some((segment) => {
      let decoded: string;
      try {
        decoded = decodeURIComponent(segment);
      } catch {
        return true; // a malformed escape is not a segment any route matches
      }
      return decoded === '.' || decoded === '..' || decoded.trim() !== decoded || decoded === '';
    });
  if (bad) {
    throw new ValidationError({
      status: 400,
      code: 'INVALID_PATH_SEGMENT',
      message: 'request path has an empty, blank, padded or dot (. or ..) segment; check the ids',
      retryable: false,
    });
  }
}

export class HttpClient {
  private readonly baseUrl: string;
  /** ES private (#) rather than a TypeScript `private`: `util.inspect`, `console.log`,
   *  `JSON.stringify`, `Object.keys` and spread cannot reach it, so a client printed while
   *  debugging never carries the key into a log, an issue or an agent transcript. */
  readonly #apiKey: string | undefined;
  private readonly retryOn429: boolean;
  private readonly fetchFn: typeof fetch;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly retryBodyDeadlineMs: number;
  private readonly userAgent: string;

  constructor(opts: HttpClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.#apiKey = opts.apiKey;
    this.retryOn429 = opts.retryOn429 ?? true;
    this.retryBodyDeadlineMs = opts.retryBodyDeadlineMs ?? RETRY_BODY_DEADLINE_MS;
    // Wrap the global so an unbound reference stays safe on every runtime.
    this.fetchFn = opts.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
    this.sleep = opts.sleep ?? sleepUntilAborted;
    this.userAgent = opts.userAgent ?? DEFAULT_USER_AGENT;
  }

  /** Perform one API call and return the raw success envelope (callers unwrap).
   *  `opts.retryOn429` is a per-request override of the 429 auto-retry (opt a POST
   *  in, or a GET out); when absent, only GETs follow the client-level flag.
   *  `opts.retryOnTransportFailure` overrides the transport retry the same way; when
   *  absent, only GETs retry a transport failure (fetch itself threw). */
  async request<T, TMeta = ResponseMeta>(
    method: 'GET' | 'POST' | 'DELETE',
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
    const qs = buildQuery(opts.query);
    const url = `${this.baseUrl}${path}${qs ? `?${qs}` : ''}`;
    const headers: Record<string, string> = { accept: 'application/json', ...opts.headers };
    if (this.#apiKey) headers.authorization = `Bearer ${this.#apiKey}`;
    // A caller's own User-Agent wins in ANY case: a plain object keeps 'User-Agent' and
    // 'user-agent' as two keys, and fetch would join them into one unparseable value. A
    // browser may drop this header silently when sending; this plain-object write cannot throw.
    if (!Object.keys(headers).some((name) => name.toLowerCase() === 'user-agent')) {
      headers['user-agent'] = this.userAgent;
    }
    // `redirect: 'error'`: this request carries the Bearer key, and a followed redirect could
    // hand it to another host. fetch rejects instead (see isRedirectError).
    const init: RequestInit = { method, headers, redirect: 'error' };
    // Handed to fetch so an abort cancels a request already on the wire, not just the wait.
    if (opts.signal) init.signal = opts.signal;
    if (opts.body !== undefined) {
      headers['content-type'] ??= 'application/json';
      init.body = encodeBody(opts.body);
    }

    for (let attempt = 0; ; attempt++) {
      // 2026-09-30 (KFETCH): transport retries run in send()'s own loop, so `attempt` still
      // counts 429 retries alone and a reset socket can never spend the 429's one retry.
      const res = await this.send(url, init, retryOnTransportFailure, opts.signal);
      // EVERY 429 goes through the bounded read, not just the one a retry would discard:
      // the SECOND attempt's 429 (and one the caller opted out of retrying) would otherwise
      // reach decode()'s unbounded res.json() and hang forever on a body that never ends.
      if (res.status === 429) {
        // Read the envelope BEFORE deciding: the server's `retryable` flag is authoritative,
        // not the 429 status. The read always leaves the body consumed or cancelled — a
        // discarded body keeps its connection open.
        const envelope = await this.readRetryEnvelope(res, opts.signal);
        // ONE automatic retry, honoring Retry-After (gating decided above). A caller that
        // already stopped skips it, and so does a limit the server declared permanent.
        const mayRetry = retryOn429 && attempt === 0 && !opts.signal?.aborted;
        if (mayRetry && envelope?.error?.retryable !== false) {
          await this.sleep(parseRetryAfter(res.headers.get('retry-after')), opts.signal);
          // Stopped DURING the backoff: surface the rate limit rather than issuing another
          // request on behalf of a caller that has gone away.
          if (!opts.signal?.aborted) continue;
        }
        // A permanent rate limit, a spent retry or a stopped caller: map the body ALREADY
        // read — this response is spent, so decode() would find nothing left to parse.
        return this.decodeBody<T, TMeta>(res, envelope, opts.bareBody);
      }
      // Non-429 responses keep the UNBOUNDED read: a normal payload is legitimately large
      // (a full catalog page), and truncating one would lose data, not protect anyone.
      if (res.ok) opts.onResponseStatus?.(res.status);
      return this.decode<T, TMeta>(
        res,
        retryOnTransportFailure,
        opts.bareBody,
        opts.defaultRetryable5xx,
      );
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
    signal: AbortSignal | undefined,
  ): Promise<Response> {
    for (let retries = 0; ; retries++) {
      try {
        return await this.fetchFn(url, init);
      } catch (err) {
        const delay = TRANSPORT_RETRY_DELAYS_MS[retries];
        // Surface it now: a write that did not opt in, a spent budget, a failure a short
        // backoff cannot fix, or a caller that had already stopped (one attempt, no backoff).
        if (!retry || delay === undefined || !isTransientNetworkFailure(err) || signal?.aborted) {
          throw this.transportError(err);
        }
        await this.sleep(delay, signal);
        // 2026-09-30 (KFETCH): the default sleep RESOLVES early on an abort rather than
        // rejecting, so look again: nothing more is sent for a caller that has gone away
        // (the 429 path makes the same check after its wait).
        if (signal?.aborted) throw this.transportError(err);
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
      message: this.redact(`request failed: ${text}`),
      // A refused redirect fails the same way every time: never worth another attempt.
      retryable: replayable && !isRedirectError(err),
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
    const reader = res.body?.getReader();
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
    replayable: boolean,
    bareBody?: BareBodyClassifier,
    defaultRetryable5xx = false,
  ): Promise<SuccessEnvelope<T, TMeta>> {
    let body: unknown;
    try {
      body = await res.json();
    } catch (err) {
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
    // A bare-body route (the PM scanner pages) never returns a `success` envelope. A 2xx plain
    // object is always vetted by the classifier, so `{success:true,data:{}}` is INVALID_RESPONSE.
    // A 503 is vetted only without a `success` flag, so an error envelope still maps normally.
    if (
      bareBody &&
      typeof body === 'object' &&
      body !== null &&
      !Array.isArray(body) &&
      (res.ok || (res.status === 503 && envelope?.success === undefined))
    ) {
      const kind = bareBody(body, res.status);
      if (res.ok && kind === 'ok') return { success: true, data: body as T };
      if (!res.ok && kind === 'unavailable') {
        throw mapApiError(res.status, sanitizeErrorDetail(undefined, this.#apiKey, res.status), {});
      }
      throw new NetworkError({
        status: res.status,
        code: 'INVALID_RESPONSE',
        message: 'unexpected response body from API',
        retryable: false,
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
      });
    }
    // Error path: NEVER swallow the body's code/message — map them onto the funnel
    // (redacting the key from EVERY field defensively; the server never echoes it, but
    // belt-and-braces, and these fields are enumerable on the thrown error).
    const detail = sanitizeErrorDetail(envelope?.error, this.#apiKey, res.status);
    throw mapApiError(
      res.status,
      defaultRetryable5xx && res.status >= 500 ? { retryable: true, ...detail } : detail,
      res.status === 429 ? { retryAfterMs: parseRetryAfter(res.headers.get('retry-after')) } : {},
    );
  }

  private redact(text: string): string {
    return redactSecret(text, this.#apiKey);
  }
}

/** Drain a body reader and parse it as JSON. Undefined for a truncated, cancelled,
 *  oversized or non-JSON body — the 429 retry then falls back to the status rather than
 *  guessing. Bounded by RETRY_BODY_MAX_BYTES as well as by the caller's deadline. */
async function readJson(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<RawEnvelope> {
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
