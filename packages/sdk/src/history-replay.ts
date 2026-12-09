// history-replay.ts — GET /v1/history/replay: the historical tape for ONE outcome as
// newline-delimited JSON, page by page. Parity with the Python SDK's replay_history().
//
// WHY THIS REPLAY PATH DOES NOT USE HttpClient.request: that method always calls res.json() and
// demands a `{success:true,data}` envelope, and replay answers `application/x-ndjson` —
// rows, then a terminating cursor line. Everything else here is deliberately identical to
// the rest of the SDK: the same base URL, the same Bearer auth, the same typed error funnel
// (mapApiError) on any non-2xx envelope, and the same key redaction. The one difference the
// caller can observe is that a 429 is NOT auto-retried on this route; it surfaces as
// RateLimitedError with `.retryAfterMs`, and the caller re-requests the page.
//
// A page is buffered, not streamed, because the server buffers it too (one bounded page is
// the honest unit of charge. See the reads service's history replay routes.
import {
  mapApiError,
  NetworkError,
  PredictefyError,
  redactSecret,
  sanitizeErrorDetail,
  ValidationError,
} from './errors.js';
import { DEFAULT_USER_AGENT, isRedirectError, parseRetryAfter } from './http.js';
import type {
  CoverageMechanism,
  ErrorDetail,
  PriceCandleQuality,
  PriceCandleSource,
  PriceCandleSourceType,
} from './types.js';

const REPLAY_PATH = '/v1/history/replay';

/** Rows-per-page ceiling the route enforces. A bigger `limit` is a 400, never a clamp. */
export const REPLAY_MAX_PAGE_ROWS = 20_000;

/** ONE kind per request: three heterogeneous keysets cannot share one honest cursor. */
export type ReplayKind = 'tob' | 'trades' | 'candles';

/** The stored/continuous-aggregate grains replay can page. fetchOHLCV's query-time rollups
 *  (5m, 15m, 30m, 4h, 6h) are synthesized per request and have no stable keyset. */
export type ReplayResolution = '1s' | '5s' | '10s' | '30s' | '1m' | '1h' | '1d';

/** A window bound: ISO-8601, epoch milliseconds, or a Date. */
export type ReplayTimestamp = string | number | Date;

export interface HistoryReplayParams<K extends ReplayKind = ReplayKind> {
  /** Served venue slug. `router` is rejected — history is venue-scoped. */
  venue: string;
  /** The canonical catalog outcome id OR the venue-native id (resolved server-side). */
  outcomeId: string;
  /** Disambiguates a venue-native outcome id shared by several markets. The route answers
   *  400 VALIDATION_ERROR when it needs one; it rides along on every cursor page. */
  marketId?: string;
  kind: K;
  /** REQUIRED when `kind: 'candles'` (400 VALIDATION_ERROR without it); ignored otherwise. */
  resolution?: ReplayResolution;
  /** Window bounds. The route caps `until − since` at 31 days. */
  since: ReplayTimestamp;
  until: ReplayTimestamp;
  /** Rows per page, 1..20,000 (the server defaults to 5,000). One flat debit per page. */
  limit?: number;
  /** Resume token: a previous page's `next`. */
  cursor?: string;
  /** Aborts the in-flight page request. */
  signal?: AbortSignal;
}

/** Top-of-book tick. Every nullable numeric means "unknown", never zero. */
export interface ReplayTobRow {
  k: 'tob';
  /** Epoch milliseconds. */
  ts: number;
  bid: number | null;
  ask: number | null;
  bidSize: number | null;
  askSize: number | null;
  mid: number | null;
  last: number | null;
  /** How the book was captured, from the outcome's coverage record; null when coverage has
   *  no row for it. Open union: a new capture mechanism must not break an older SDK. */
  mechanism: CoverageMechanism | (string & {}) | null;
}

/** One printed trade. */
export interface ReplayTradeRow {
  k: 'trade';
  /** Epoch milliseconds. */
  ts: number;
  tradeId: string;
  price: number;
  size: number | null;
  side: 'buy' | 'sell' | (string & {}) | null;
  /** Capture provenance of the print, verbatim from the tape. */
  source: string;
  /** A single print is never `mixed` — `mixed` describes a bucket of differing inputs. */
  quality: 'ok' | 'partial' | 'suspect' | (string & {});
}

/** One stored candle, carrying the whole fetchOHLCV honesty vocabulary. */
export interface ReplayCandleRow {
  k: 'candle';
  /** Epoch milliseconds of the bucket's OPEN. */
  ts: number;
  resolution: ReplayResolution;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number | null;
  source: PriceCandleSource;
  sourceType: PriceCandleSourceType;
  quality: PriceCandleQuality;
  isTrueCandle: boolean;
}

export type ReplayRow = ReplayTobRow | ReplayTradeRow | ReplayCandleRow;

/** The line that CLOSES a page — the only signal that the page ended. */
export interface ReplayCursorLine {
  k: 'cursor';
  /** Null on the last page of the window. */
  next: string | null;
  /** How many rows preceded it on this page. */
  rows: number;
}

/** The rows one page carries: a `kind: 'trades'` page carries ONLY trade rows. */
export type ReplayRowFor<K extends ReplayKind> = K extends 'tob'
  ? ReplayTobRow
  : K extends 'trades'
    ? ReplayTradeRow
    : ReplayCandleRow;

/** One decoded page: its rows, its cursor, and the row count its footer declared. */
export interface HistoryReplayPage<R extends ReplayRow = ReplayRow> {
  rows: R[];
  /** Pass back as `cursor` for the next page; null means the window is finished. */
  next: string | null;
  rowCount: number;
}

/** What a replay page read needs: the same base URL, key, fetch and User-Agent the client uses. */
export interface HistoryReplayTransport {
  baseUrl: string;
  apiKey?: string;
  fetch?: typeof fetch;
  /** The client's `userAgent` option; absent, the SDK default `predictefy-sdk/<version>`. */
  userAgent?: string;
}

/** GET /v1/history/replay — ONE page of the tape. Returns the page's rows, its `next`
 *  cursor (null on the last page) and the row count the page declared. */
export async function historyReplay<K extends ReplayKind>(
  http: HistoryReplayTransport,
  params: HistoryReplayParams<K>,
): Promise<HistoryReplayPage<ReplayRowFor<K>>> {
  assertLimit(params.limit);
  return decodePage<K>(await fetchPage(http, params, params.cursor));
}

/** GET /v1/history/replay — every page of the window, following each page's `next` until
 *  the server says there is no next one. Each page is requested exactly once; abandoning
 *  the iterator stops before the following request. One kind per walk. */
export async function* historyReplayPages<K extends ReplayKind>(
  http: HistoryReplayTransport,
  params: HistoryReplayParams<K>,
): AsyncGenerator<HistoryReplayPage<ReplayRowFor<K>>, void, undefined> {
  assertLimit(params.limit);
  let cursor = params.cursor;
  for (;;) {
    const page = decodePage<K>(await fetchPage(http, params, cursor));
    yield page;
    if (page.next === null) return; // the window is finished
    // A server/proxy echoing the cursor just used would loop forever — abort LOUDLY
    // (silent truncation would hide the server regression).
    if (page.next === cursor) {
      throw new PredictefyError({
        status: 0,
        code: 'CURSOR_LOOP',
        message: 'server returned the same replay cursor twice; aborting iteration',
        retryable: false,
      });
    }
    cursor = page.next;
  }
}

/** Reject an out-of-range `limit` here rather than spending a request on a certain 400. */
function assertLimit(limit: number | undefined): void {
  if (limit === undefined) return;
  if (!Number.isInteger(limit) || limit < 1 || limit > REPLAY_MAX_PAGE_ROWS) {
    throw new ValidationError({
      status: 400,
      code: 'INVALID_REPLAY_LIMIT',
      message:
        `limit must be a whole number of rows in 1..${REPLAY_MAX_PAGE_ROWS} ` +
        `(the server's per-page ceiling); received ${String(limit)}`,
      retryable: false,
    });
  }
}

/** Serialize the route's query. Every selector rides along on cursor pages too — a page
 *  whose window or selector changed mid-walk would make its cursor dishonest. */
function replayQuery(params: HistoryReplayParams, cursor: string | undefined): string {
  const search = new URLSearchParams({
    venue: params.venue,
    outcomeId: params.outcomeId,
    kind: params.kind,
    since: timeParam(params.since),
    until: timeParam(params.until),
  });
  if (params.marketId !== undefined) search.set('marketId', params.marketId);
  if (params.resolution !== undefined) search.set('resolution', params.resolution);
  if (params.limit !== undefined) search.set('limit', String(params.limit));
  if (cursor !== undefined) search.set('cursor', cursor);
  return search.toString();
}

/** Date → ISO-8601; an ISO string or epoch-ms number rides verbatim (the route takes both). */
function timeParam(value: ReplayTimestamp): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

/** Fetch one page and return its raw body. Non-2xx goes through the SDK's typed funnel. */
async function fetchPage(
  http: HistoryReplayTransport,
  params: HistoryReplayParams,
  cursor: string | undefined,
): Promise<string> {
  const baseUrl = http.baseUrl.replace(/\/+$/, '');
  const url = `${baseUrl}${REPLAY_PATH}?${replayQuery(params, cursor)}`;
  // The same User-Agent as every HttpClient request, so replay traffic is labelled too.
  const headers: Record<string, string> = {
    accept: 'application/x-ndjson',
    'user-agent': http.userAgent ?? DEFAULT_USER_AGENT,
  };
  if (http.apiKey) headers.authorization = `Bearer ${http.apiKey}`;
  // `redirect: 'error'`: the Bearer key must never follow a redirect to another host.
  const init: RequestInit = { method: 'GET', headers, redirect: 'error' };
  // Handed to fetch so an abort cancels a request already on the wire.
  if (params.signal) init.signal = params.signal;
  // Wrap the global so an unbound reference stays safe on every runtime (as HttpClient does).
  const fetchFn: typeof fetch = http.fetch ?? ((input, i) => globalThis.fetch(input, i));

  let res: Response;
  try {
    res = await fetchFn(url, init);
  } catch (err) {
    // Transport failure — wrap it, redacting the key from any driver message.
    const cause = err instanceof Error ? err.message : String(err);
    throw new NetworkError({
      status: 0,
      code: 'NETWORK_ERROR',
      message: redactSecret(`request failed: ${cause}`, http.apiKey),
      // A refused redirect repeats identically, so the caller must not loop on it.
      retryable: !isRedirectError(err),
    });
  }

  let body = '';
  try {
    body = await res.text();
  } catch {
    // A body that died mid-read is a truncated page, which decodePage refuses below.
    body = '';
  }
  if (!res.ok) throw replayError(res, body, http.apiKey);
  return body;
}

/** Non-2xx: the route answers the same `{success:false,error}` envelope every other route
 *  does, so the body maps onto the SDK's typed funnel unchanged (403 PLAN_REQUIRED,
 *  400 VALIDATION_ERROR, 503 HISTORY_UNAVAILABLE, …). */
function replayError(res: Response, body: string, apiKey: string | undefined): PredictefyError {
  let envelope: { error?: Partial<ErrorDetail> } | undefined;
  try {
    envelope = JSON.parse(body) as { error?: Partial<ErrorDetail> };
  } catch {
    envelope = undefined;
  }
  // NEVER swallow the body's code/message — the platform's codes are the contract. The
  // redaction covers every field, not just the message: code/requestId/exchange are
  // enumerable on the thrown error and would otherwise ship an echoed key.
  const detail = sanitizeErrorDetail(envelope?.error, apiKey, res.status);
  return mapApiError(
    res.status,
    detail,
    res.status === 429 ? { retryAfterMs: parseRetryAfter(res.headers.get('retry-after')) } : {},
  );
}

/** Decode one NDJSON page: rows, then the cursor line that closes it. Tolerant of the
 *  route's trailing newline, of CRLF, and of blank lines — NDJSON has no blank rows, and a
 *  trailing newline must never look like one. */
function decodePage<K extends ReplayKind>(body: string): HistoryReplayPage<ReplayRowFor<K>> {
  const rows: ReplayRowFor<K>[] = [];
  for (const line of body.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    const parsed = parseLine(trimmed);
    if (parsed.k !== 'cursor') {
      // The route serves ONE kind per page and never mixes them, so the rows of a
      // `kind: K` page are K's rows.
      rows.push(parsed as unknown as ReplayRowFor<K>);
      continue;
    }
    // The cursor line terminates the page; anything after it is not a row.
    return { rows, next: cursorNext(parsed, rows.length), rowCount: rows.length };
  }
  // A body that ends without a cursor line was truncated in transport. Treating it as the
  // end of the window is how a backtest quietly loses a day of data and still prints a number.
  throw invalidResponse('replay page ended without a cursor line (truncated body)');
}

/** One NDJSON line. Anything that is not a JSON object is a broken contract. */
function parseLine(line: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw invalidResponse('replay line is not valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw invalidResponse('replay line is not a JSON object');
  }
  return parsed as Record<string, unknown>;
}

/** Validate the page footer and return its cursor. The route ALWAYS sends both keys, so a
 *  footer missing one is a rewritten or truncated body: an absent `next` reads as null,
 *  which is exactly what the last page sends, and would report a short window as complete. */
function cursorNext(line: Record<string, unknown>, delivered: number): string | null {
  if (!('next' in line)) {
    throw invalidResponse("replay cursor line is missing 'next' (truncated body)");
  }
  const declared = line.rows;
  // Number.isInteger also rejects a boolean `rows`, which would otherwise pass as 1.
  if (!Number.isInteger(declared)) {
    throw invalidResponse('replay page declared a non-integer row count (truncated body)');
  }
  if (declared !== delivered) {
    // Only OUR count is named: the footer's own value is never echoed back.
    throw invalidResponse(
      `replay page delivered ${delivered} rows but its footer declared a different count ` +
        '(truncated body)',
    );
  }
  const next = line.next;
  if (next !== null && typeof next !== 'string') {
    throw invalidResponse('replay cursor line carries a non-string next (truncated body)');
  }
  return next;
}

function invalidResponse(message: string): NetworkError {
  return new NetworkError({ status: 0, code: 'INVALID_RESPONSE', message, retryable: false });
}
