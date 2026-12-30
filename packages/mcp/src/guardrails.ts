// guardrails.ts — the server-side rails every MCP tool call passes through
// (CLAUDE.md hard rule 9: MCP tools are guardrailed). The MODEL's asks are
// suggestions; these caps are enforced here regardless of the input.
import { AsyncLocalStorage } from 'node:async_hooks';

/** Hard max rows for every list tool (search_markets, get_events, get_trades…). */
export const MAX_LIST_LIMIT = 100;
/** Hard max candles per get_ohlcv call. */
export const MAX_OHLCV_LIMIT = 5000;
/** Hard max pagination offset matching Reads' default READS_MAX_OFFSET. */
export const MAX_OFFSET = 10_000;
/** Response byte budget: bigger payloads are truncated with an EXPLICIT marker. */
export const MAX_RESPONSE_BYTES = 50_000;
/** Per-request timeout: a hung upstream surfaces a clean error, never a hang. */
export const DEFAULT_TIMEOUT_MS = 15_000;

/** Clamp a requested limit into [1, max]; undefined → fallback. Never trusts the ask. */
export function clampLimit(requested: number | undefined, max: number, fallback: number): number {
  if (requested === undefined || Number.isNaN(requested)) return fallback;
  return Math.min(Math.max(Math.floor(requested), 1), max);
}

/** Clamp a requested offset into [0, max]; undefined stays undefined, non-finite/NaN becomes 0. */
export function clampOffset(requested: undefined, max?: number): undefined;
export function clampOffset(requested: number, max?: number): number;
export function clampOffset(requested: number | undefined, max?: number): number | undefined;
export function clampOffset(
  requested: number | undefined,
  max: number = MAX_OFFSET,
): number | undefined {
  if (requested === undefined) return undefined;
  if (!Number.isFinite(requested)) return 0;
  const cap = Number.isFinite(max) ? Math.max(0, Math.floor(max)) : MAX_OFFSET;
  return Math.min(Math.max(Math.floor(requested), 0), cap);
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/** Fast UTF-8 byte budget check avoiding Buffer.byteLength when UTF-16 length bounds decide it. */
export function fitsByteBudget(text: string, maxBytes: number): boolean {
  if (text.length * 3 <= maxBytes) return true;
  if (text.length > maxBytes) return false;
  return Buffer.byteLength(text, 'utf8') <= maxBytes;
}

function decimalDigitCount(n: number): number {
  if (n < 10) return 1;
  if (n < 100) return 2;
  if (n < 1_000) return 3;
  if (n < 10_000) return 4;
  return String(n).length;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) return true;
  // Cross-realm safe (e.g. Response.json() under Node/VM contexts): a plain object's
  // prototype sits directly at the root of its realm's chain and has tag [object Object].
  return (
    Object.getPrototypeOf(proto) === null &&
    Object.prototype.toString.call(value) === '[object Object]'
  );
}

/** Lift a plain-object `.meta` attached to an SDK array onto `extra`, because
 *  `JSON.stringify` drops custom properties on JavaScript arrays. */
export function withAttachedArrayMeta(
  data: unknown,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  if (!Array.isArray(data) || !Object.hasOwn(data, 'meta')) return extra;
  const attached: unknown = Reflect.get(data, 'meta');
  if (!isPlainObject(attached)) return extra;

  if (!Object.hasOwn(extra, 'meta') || extra.meta === undefined) {
    return { ...extra, meta: attached };
  }
  if (!isPlainObject(extra.meta)) return extra;

  const mergedMeta: Record<string, unknown> = { ...attached };
  for (const key in extra.meta) {
    if (!Object.hasOwn(extra.meta, key)) continue;
    const value = extra.meta[key];
    if (value === undefined) continue;
    if (key === '__proto__') {
      Object.defineProperty(mergedMeta, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else {
      mergedMeta[key] = value;
    }
  }
  return { ...extra, meta: mergedMeta };
}

/** Serialize `{...extra, data}` under a byte budget. Oversized arrays are sliced to
 *  the largest fitting prefix; anything else falls back to a marked string preview.
 *  Truncation includes a marker and note when the budget can hold them. */
export function capPayload(
  data: unknown,
  extra: Record<string, unknown> = {},
  maxBytes: number = MAX_RESPONSE_BYTES,
): string {
  const resolvedExtra = withAttachedArrayMeta(data, extra);
  const full = JSON.stringify({ ...resolvedExtra, data });
  if (fitsByteBudget(full, maxBytes)) return full;

  if (Array.isArray(data) && data.length > 0) {
    const total = data.length;
    const buildShell = (shown: number): string =>
      JSON.stringify({
        ...resolvedExtra,
        truncated: true,
        truncatedNote: `showing ${shown} of ${total} items (${maxBytes}-byte response budget)`,
        data: [],
      });
    const shell1 = buildShell(1);
    const shell1Bytes = byteLength(shell1);
    if (shell1Bytes <= maxBytes) {
      const serializedItems: string[] = [];
      let itemsBytes = 0;
      for (let i = 0; i < total; i += 1) {
        const serialized = JSON.stringify(data[i]) ?? 'null';
        const nextItemsBytes = itemsBytes + byteLength(serialized) + (i > 0 ? 1 : 0);
        const digitDelta = decimalDigitCount(i + 1) - 1;
        if (shell1Bytes + digitDelta + nextItemsBytes > maxBytes) break;
        itemsBytes = nextItemsBytes;
        serializedItems.push(serialized);
      }
      const kept = serializedItems.length;
      if (kept > 0) {
        if (!Object.hasOwn(resolvedExtra, 'data')) {
          const shell = kept === 1 ? shell1 : buildShell(kept);
          return `${shell.slice(0, -2)}${serializedItems.join(',')}]}`;
        }
        return JSON.stringify({
          ...resolvedExtra,
          truncated: true,
          truncatedNote: `showing ${kept} of ${total} items (${maxBytes}-byte response budget)`,
          data: data.slice(0, kept),
        });
      }
    }
    // Even one item blows the budget: fall through to the preview path.
  }

  // Non-array (or single-oversized-item) payload: a marked string preview.
  return previewPayloadResolved(data, resolvedExtra, maxBytes);
}

/** The marked JSON preview, shared by capPayload and the paged helper when no row fits. */
function previewPayload(data: unknown, extra: Record<string, unknown>, maxBytes: number): string {
  return previewPayloadResolved(data, withAttachedArrayMeta(data, extra), maxBytes);
}

function previewPayloadResolved(
  data: unknown,
  resolvedExtra: Record<string, unknown>,
  maxBytes: number,
): string {
  if (!(maxBytes >= 0)) throw new RangeError('response byte budget must be non-negative');
  const raw = JSON.stringify(data) ?? 'null';
  const note = `payload exceeded the ${maxBytes}-byte response budget; showing a JSON prefix`;
  const hasOwnPreview = Object.hasOwn(resolvedExtra, 'dataPreview');
  const buildEnvelope = (length: number): string =>
    JSON.stringify({
      ...resolvedExtra,
      truncated: true,
      truncatedNote: note,
      dataPreview: raw.slice(0, length),
    });
  let best = buildEnvelope(0);
  const room = Math.floor(maxBytes - byteLength(best));
  if (room < 0) {
    // Keep the documented note when it fits; otherwise fall back to the bare marker.
    const noted = JSON.stringify({ truncated: true, truncatedNote: note });
    if (maxBytes >= byteLength(noted)) return noted;
    const marker = '{"truncated":true}';
    if (maxBytes >= byteLength(marker)) return marker;
    if (maxBytes >= 2) return '{}';
    return maxBytes >= 1 ? '0' : '';
  }

  const shellPrefix = hasOwnPreview ? undefined : best.slice(0, -3);
  let lo = 0;
  let hi = Math.min(raw.length, room);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const last = raw.charCodeAt(mid - 1);
    // Back up to the previous complete character when the cut splits a surrogate pair.
    const cut = last >= 0xd800 && last <= 0xdbff ? mid - 1 : mid;
    const candidate =
      shellPrefix !== undefined
        ? `${shellPrefix}${JSON.stringify(raw.slice(0, cut))}}`
        : buildEnvelope(cut);
    if (fitsByteBudget(candidate, maxBytes)) {
      best = candidate;
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

/** 2026-10-29: a normalized page the byte-budget helper works on.
 *  `data` is the row array; every other key is an envelope field, kept in insertion order so a
 *  fitting page serializes byte-identically to the call site's current output. */
export interface PageResult {
  data: unknown[];
  /** The API's page envelope (offset, limit, nextCursor, hasMore, total...). */
  page?: Record<string, unknown>;
  [key: string]: unknown;
}

/** Continuation notes, each naming a key that exists on the reduced payload. */
const PAGE_CURSOR_NOTE = 'page.nextCursor continues after the last row shown';
const TOP_CURSOR_NOTE = 'nextCursor continues after the last row shown';
const OFFSET_NOTE = 'page.offset plus page.limit continues after the last row shown';
const END_OF_LIST_NOTE = 'no continuation: this page is the end of the list';
/** 2026-10-29: a page walk continues at its own resumeOffset. */
const RESUME_NOTE = 'page.resumeOffset continues after the last row shown';
/** The fallback sentence: the cursor is gone, so say why and how to resume. */
const CURSOR_WITHHELD_NOTE =
  'The byte budget dropped rows, so the server cursor is withheld: following it would skip ' +
  'them. Lower the limit or narrow the query, then repeat the page.';
/** 2026-12-16 (board #12): the documented refetch ceiling. A caller may lower it, never
 *  raise it, so an option of Infinity can no longer loop while rows keep growing. */
const MAX_REFETCHES = 2;
/** 2026-10-29: headroom kept between a refetch abort and the tool deadline. */
const REFETCH_MARGIN_MS = 2_000;

/** The abort signal of the refetch in progress, if any. The server's fetch and sleep hooks
 *  merge it with the tool signal, so an aborted refetch tears down its own request. */
const refetchSignalStorage = new AsyncLocalStorage<AbortSignal>();
export function refetchSignal(): AbortSignal | undefined {
  return refetchSignalStorage.getStore();
}

/** The epoch-ms deadline of the tool call in progress; server run() sets it. */
const toolDeadlineStorage = new AsyncLocalStorage<number>();
export function runWithToolDeadline<T>(deadline: number, work: () => T): T {
  return toolDeadlineStorage.run(deadline, work);
}

export function remainingToolTimeMs(): number {
  const deadline = toolDeadlineStorage.getStore();
  return deadline === undefined ? DEFAULT_TIMEOUT_MS : deadline - Date.now();
}

// A timeout races the tool promise but cannot stop a signer or an injected client.
export function assertToolDeadline(): void {
  if (!(remainingToolTimeMs() > 0)) {
    throw new Error('Tool timed out before local signing or submission could finish.');
  }
}

/** The API page object, or an empty one for envelope shapes without a page. */
function envelopePage(result: PageResult): Record<string, unknown> {
  return result.page ?? {};
}

/** 2026-10-29: name the key that actually continues this envelope.
 *  page.nextCursor when the page carries it, top-level nextCursor when the cursor is there,
 *  offset plus limit for an offset page that reports more rows, then the page walk's own
 *  resumeOffset, else say it is the end. */
function continuationNote(source: PageResult): string {
  const page = envelopePage(source);
  if (typeof page.nextCursor === 'string' && page.nextCursor !== '') return PAGE_CURSOR_NOTE;
  if (typeof source.nextCursor === 'string' && source.nextCursor !== '') return TOP_CURSOR_NOTE;
  if (page.hasMore === true && typeof page.offset === 'number' && typeof page.limit === 'number') {
    return OFFSET_NOTE;
  }
  // 2026-10-29: a page walk has no offset pair; its own
  // resumeOffset is the key that continues it after the last row shown.
  if (
    page.hasMore === true &&
    typeof page.resumeOffset === 'number' &&
    Number.isFinite(page.resumeOffset)
  ) {
    return RESUME_NOTE;
  }
  return END_OF_LIST_NOTE;
}

/** The resume note for a withheld page: the cursor is gone, so name the resume field. */
function withheldNote(hasOffset: boolean): string {
  return hasOffset
    ? RESUME_NOTE
    : 'no continuation: page.restartRequired is true, so repeat the page';
}

/** The marked envelope for a page that fits at `served` rows, cut from a `total` row page. */
function reducedResult(
  source: PageResult,
  served: number,
  requested: number,
  total: number,
  maxBytes: number,
  requests: number,
): PageResult {
  const data = source.data.slice(0, served);
  return {
    ...source,
    page: {
      ...envelopePage(source),
      limitReduced: {
        requested,
        served: data.length,
        reason: 'response_budget',
        requests,
        note: continuationNote(source),
      },
    },
    truncated: true,
    truncatedNote: `showing ${data.length} of ${total} items (${maxBytes}-byte response budget)`,
    data,
  };
}

/** The withheld-cursor fallback: no cursor survives, so a client cannot skip rows. */
function withheldResult(
  source: PageResult,
  served: number,
  requested: number,
  total: number,
  maxBytes: number,
  requests: number,
): PageResult {
  const data = source.data.slice(0, served);
  const page = { ...envelopePage(source) };
  const offset = page.offset;
  const resumeOffset =
    typeof offset === 'number' && Number.isFinite(offset) ? offset + data.length : undefined;
  // 2026-10-29: never carry a resumeOffset this fallback did
  // not compute. A page walk's own resumeOffset points past every row it examined, so following
  // it would skip the matches this fallback just dropped; restartRequired is the honest answer.
  if (resumeOffset === undefined) delete page.resumeOffset;
  // The top-level cursor would skip the dropped rows, so it never survives the fallback.
  const { nextCursor: _topCursor, ...rest } = source;
  return {
    ...rest,
    page: {
      ...page,
      // 2026-10-29: offset plus limit must land on resumeOffset.
      limit: data.length,
      nextCursor: null,
      hasMore: true,
      returned: data.length,
      ...(resumeOffset === undefined ? { restartRequired: true } : { resumeOffset }),
      limitReduced: {
        requested,
        served: data.length,
        reason: 'response_budget',
        requests,
        note: withheldNote(resumeOffset !== undefined),
      },
    },
    truncated: true,
    truncatedNote: `showing ${data.length} of ${total} items (${maxBytes}-byte response budget)`,
    cursorWithheld: CURSOR_WITHHELD_NOTE,
    data,
  };
}

/** The largest row prefix whose marked envelope fits the budget (same search as capPayload). */
function largestServed(
  hi: number,
  build: (served: number) => PageResult,
  serialize: (result: PageResult) => string,
  maxBytes: number,
): { served: number; text: string | undefined } {
  let lo = 0;
  let bestText: string | undefined;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = serialize(build(mid));
    if (fitsByteBudget(candidate, maxBytes)) {
      lo = mid;
      bestText = candidate;
    } else {
      hi = mid - 1;
    }
  }
  return { served: lo, text: bestText };
}

/** One stderr line per refetch: tool, requested, served and serialized bytes. */
function logRefetch(
  tool: string | undefined,
  requested: number,
  served: number,
  bytes: number,
): void {
  console.error(
    `mcp page refetch tool=${tool ?? 'unknown'} requested=${requested} served=${served} bytes=${bytes}`,
  );
}

/** One stderr line for a refetch that threw, in the same key=value shape as the refetch line. */
function logRefetchFailure(
  tool: string | undefined,
  requested: number,
  served: number,
  err: unknown,
): void {
  const name = err instanceof Error ? err.name : 'unknown';
  console.error(
    `mcp page refetch failed tool=${tool ?? 'unknown'} requested=${requested} served=${served} error=${name}`,
  );
}

/** The envelope keys of a result, without its rows. */
function withoutData(result: PageResult): Record<string, unknown> {
  const { data: _data, ...extra } = result;
  return extra;
}

/** 2026-10-29: optional rails for the paged helper. */
export interface PageBudgetOptions {
  /** Refetches allowed after the first fetch. 0 sends an oversized page straight to the
   *  withheld fallback (get_arbitrage: a walk is too expensive to repeat). */
  maxRefetches?: number;
  /** API requests one page fetch made. Defaults to 1; a walk reports its own page count. */
  requestsOf?: (result: PageResult) => number;
}

/** 2026-10-29: serialize a list page under the response byte budget
 *  without ever skipping rows. A fitting page returns byte-identically. An oversized page is
 *  fetched AGAIN at the largest fitting limit, so the API's own cursor continues exactly after
 *  the last row shown. At most two refetches, each bounded by the remaining tool budget; then
 *  the cursor is withheld and the page carries an honest resume position. k = 0 keeps
 *  capPayload's marked preview. Every refetch writes one stderr line. */
export async function fetchPageWithinBudget(
  fetchPage: (limit: number) => Promise<PageResult>,
  requestedLimit: number,
  serialize: (result: PageResult) => string,
  maxBytes: number = MAX_RESPONSE_BYTES,
  tool?: string,
  options: PageBudgetOptions = {},
): Promise<string> {
  // NaN means "no usable ceiling", so it fails closed to zero refetches.
  const askedRefetches = options.maxRefetches ?? MAX_REFETCHES;
  const maxRefetches = Number.isNaN(askedRefetches)
    ? 0
    : Math.min(Math.max(Math.floor(askedRefetches), 0), MAX_REFETCHES);
  const deadline = toolDeadlineStorage.getStore();
  let requests = 0;
  // Count the request when it is ISSUED, then add whatever a walk reports beyond its first page.
  const fetchOnce = async (limit: number): Promise<PageResult> => {
    requests += 1;
    const result = await fetchPage(limit);
    if (options.requestsOf !== undefined) {
      // Board #12: an upstream page count can be NaN, Infinity or fractional; such a count
      // adds nothing rather than turning limitReduced.requests into null or a fraction.
      const reported = options.requestsOf(result);
      if (Number.isFinite(reported)) requests += Math.max(0, Math.floor(reported) - 1);
    }
    return result;
  };

  const firstStarted = Date.now();
  const first = await fetchOnce(requestedLimit);
  const firstDuration = Date.now() - firstStarted;
  const full = serialize(first);
  if (fitsByteBudget(full, maxBytes)) return full;

  // N is the FIRST page's row count, the same N capPayload's note reports today.
  const total = first.data.length;
  let source = first;
  const fittingPrefix = (): number =>
    largestServed(
      source.data.length,
      (served) => reducedResult(source, served, requestedLimit, total, maxBytes, requests),
      serialize,
      maxBytes,
    ).served;
  let served = maxRefetches > 0 ? fittingPrefix() : source.data.length;

  for (let refetch = 0; refetch < maxRefetches; refetch += 1) {
    if (served === 0) break;
    // 2026-10-29: only refetch when the remaining tool budget can hold
    // another fetch of the same duration plus the margin; run it bound to that margin.
    const remaining = deadline === undefined ? undefined : deadline - Date.now();
    if (remaining !== undefined && remaining < firstDuration + REFETCH_MARGIN_MS) break;
    const bound = remaining === undefined ? undefined : remaining - REFETCH_MARGIN_MS;
    if (bound !== undefined && bound <= 0) break;
    const controller = new AbortController();
    let next: PageResult;
    try {
      const work = () => fetchOnce(served);
      next =
        bound === undefined
          ? await refetchSignalStorage.run(controller.signal, work)
          : await withTimeout(refetchSignalStorage.run(controller.signal, work), bound, controller);
    } catch (err) {
      // A failed or timed-out refetch must never become a skipped-row cursor: log the
      // failure, then fall back from the page we already hold.
      logRefetchFailure(tool, requestedLimit, served, err);
      break;
    }
    const attempt = reducedResult(
      next,
      next.data.length,
      requestedLimit,
      total,
      maxBytes,
      requests,
    );
    const text = serialize(attempt);
    const textBytes = byteLength(text);
    logRefetch(tool, requestedLimit, next.data.length, textBytes);
    if (textBytes <= maxBytes) return text;
    // Rows grew between the calls: recompute the prefix from this page and retry.
    source = next;
    served = fittingPrefix();
  }

  if (served === 0) return previewPayload(source.data, withoutData(source), maxBytes);
  const withheld = largestServed(
    source.data.length,
    (n) => withheldResult(source, n, requestedLimit, total, maxBytes, requests),
    serialize,
    maxBytes,
  );
  if (withheld.served === 0 || withheld.text === undefined) {
    return previewPayload(source.data, withoutData(source), maxBytes);
  }
  return withheld.text;
}

/** Thrown when a tool call exceeds its time budget. */
export class ToolTimeoutError extends Error {
  constructor(ms: number) {
    super(`request timed out after ${ms}ms`);
    this.name = 'ToolTimeoutError';
  }
}

/** Race `promise` against a timer; the timer is always cleared (no open handles).
 *  When `controller` is given, the timer ABORTS it before rejecting so the losing
 *  work (in-flight fetch, pending 429 retry sleep) is torn down instead of
 *  running on behind an already-returned tool response. */
export async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  controller?: AbortController,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The raced-out promise settles late by design; without a handler its
  // rejection (the fetch's AbortError) would become an unhandled rejection.
  promise.catch(() => {});
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller?.abort(new ToolTimeoutError(ms));
          reject(new ToolTimeoutError(ms));
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Run one of several parallel reads so it stops shortly before the tool deadline: one hung
 *  upstream then fails alone, and the tool can still answer with what the others returned. */
export function runWithinBudget<T>(work: () => Promise<T>): Promise<T> {
  const remaining = remainingToolTimeMs();
  const bound = Math.max(1, remaining - Math.min(REFETCH_MARGIN_MS, remaining / 4));
  const controller = new AbortController();
  return withTimeout(refetchSignalStorage.run(controller.signal, work), bound, controller);
}

/** Sleep that rejects as soon as `signal` fires (or immediately if it already
 *  has) — injected as the SDK's retry sleep so a timed-out tool call can never
 *  wake up and fire a late 429 retry. */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    // Initialized before fail(): the already-aborted path runs fail()
    // immediately, which must not hit `timer` in its TDZ (a second review).
    let timer: ReturnType<typeof setTimeout> | undefined = undefined;
    const fail = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error('aborted'));
    };
    if (signal?.aborted) {
      fail();
      return;
    }
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', fail);
      resolve();
    }, ms);
    signal?.addEventListener('abort', fail, { once: true });
  });
}

/** True when fetch can send `text` as a header value: tab, printable ASCII or Latin-1. */
export function isHeaderSafe(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code > 0xff || (code < 0x20 && code !== 0x09) || code === 0x7f) return false;
  }
  return true;
}
/** Completes "idempotencyKey ..." in a refusal. The key itself is never echoed. */
export const HEADER_UNSAFE_HELP =
  'must hold only characters an HTTP header can carry (use plain ASCII text)';

/** Strip every occurrence of the API key from outbound text (belt and braces -
 *  the SDK already redacts server messages; this covers OUR error paths too). */
export function redactSecret(text: string, secret: string | undefined): string {
  if (!secret || !text.includes(secret)) return text;
  return text.replaceAll(secret, '[redacted]');
}
