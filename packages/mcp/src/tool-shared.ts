// tool-shared.ts — the zod field builders, annotations, and payload helpers shared by the
// PARITY tool modules (intel-tools / data-tools / platform-tools and the exec lifecycle half
// of trade-tools). server.ts and trade-tools.ts keep the originals they shipped with; the new
// modules import from here so the venue list, cap wording, and page envelope cannot drift
// across five files.
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { PageOf, UnifiedEvent } from '@predictefy/sdk';
import { PRODUCT_VENUES } from './venues.js';
import {
  MAX_LIST_LIMIT,
  MAX_OFFSET,
  MAX_RESPONSE_BYTES,
  capPayload,
  fetchPageWithinBudget,
  withAttachedArrayMeta,
  type PageResult,
} from './guardrails.js';

const VENUE_LIST = PRODUCT_VENUES.join(', ');

/** 2026-10-29: the raw shape behind an input schema.
 *  Every read tool registers a raw shape today; a Zod object is accepted too. */
function readSchemaShape(inputSchema: unknown): z.ZodRawShape {
  if (inputSchema === undefined) return {};
  if (typeof inputSchema !== 'object' || inputSchema === null) {
    throw new Error('a read tool inputSchema must be a raw shape or a Zod object');
  }
  const asSchema = inputSchema as { _zod?: unknown; shape?: z.ZodRawShape };
  if (asSchema._zod !== undefined) return asSchema.shape ?? {};
  return inputSchema as z.ZodRawShape;
}

/** 2026-10-29: one strict schema for a READ tool. An undeclared
 *  argument becomes InvalidParams that names it and lists the arguments the tool accepts.
 *  z.strictObject is used instead of .strict(): only its error map can carry the accepted
 *  list, and it still advertises additionalProperties: false in the JSON schema. */
function strictReadSchema(inputSchema: unknown): z.ZodObject<z.ZodRawShape> {
  const shape = readSchemaShape(inputSchema);
  const accepted = Object.keys(shape);
  const acceptedText = accepted.length === 0 ? 'none' : accepted.join(', ');
  return z.strictObject(shape, {
    error: (issue) => {
      const unknownKeyIssue = issue as { code?: string; keys?: string[] };
      if (unknownKeyIssue.code !== 'unrecognized_keys') return undefined;
      const keys = Array.isArray(unknownKeyIssue.keys) ? unknownKeyIssue.keys : [];
      return `Unrecognized argument(s): ${keys.join(', ')}; accepted arguments: ${acceptedText}`;
    },
  });
}

/** 2026-10-29: apply the strict read-tool schema in ONE place.
 *  It patches registerTool on the server instance before any tool registers, so every read
 *  module inherits the guard and no registration is edited. Write tools keep their schemas. */
export function guardReadToolSchemas(server: McpServer): void {
  type Config = { annotations?: ToolAnnotations; inputSchema?: unknown };
  type Register = (
    name: string,
    config: Config,
    callback: (...args: never[]) => unknown,
  ) => unknown;
  const target = server as unknown as { registerTool: Register };
  const register = target.registerTool.bind(server);
  target.registerTool = (name, config, callback) =>
    register(
      name,
      config.annotations?.readOnlyHint === true
        ? { ...config, inputSchema: strictReadSchema(config.inputSchema) }
        : config,
      callback,
    );
}

function hasRegisterTool(
  value: unknown,
): value is { registerTool: (name: string, ...rest: never[]) => unknown } {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'registerTool') === 'function'
  );
}

/** 2026-12-15 (P2 #129 hosted remote): register only the tools the filter accepts. It patches
 *  registerTool on the server instance before any tool registers, like guardReadToolSchemas, so
 *  a rejected tool is never registered at all and no tool module is edited. */
export function restrictToolRegistrations(
  server: McpServer,
  accept: (name: string) => boolean,
): void {
  const target: unknown = server;
  if (!hasRegisterTool(target)) {
    throw new TypeError('McpServer missing registerTool');
  }
  const register = target.registerTool.bind(server);
  target.registerTool = (name, ...rest) => (accept(name) ? register(name, ...rest) : undefined);
}

/** Pure reads — nothing changes, so a host may call them speculatively. */
export const READ_ONLY: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true, // answers come from the hosted API
};

/** Writes that CREATE or build caller-owned state but destroy nothing (webhook create,
 *  billing session, unsigned funding build). Honest annotation matters: a host that trusts
 *  readOnlyHint must never be handed a write behind it. */
export const MUTATING: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};

/** Writes that REMOVE caller-owned state (webhook delete, order cancel build). */
export const DESTRUCTIVE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

export const venueRequired = z.string().describe(`Venue id. One of: ${VENUE_LIST}.`);

export const venueOptional = z
  .string()
  .optional()
  .describe(`Venue id (omit for the ALL-venues router). One of: ${VENUE_LIST}.`);

export const listLimit = z
  .number()
  .optional()
  .describe(`Max rows to return (server-side cap: ${MAX_LIST_LIMIT}).`);

export function offsetArg(maxOffset: number = MAX_OFFSET) {
  return z.number().optional().describe(`Pagination offset (server-side cap: ${maxOffset}).`);
}

export const cursorArg = z.string().optional().describe('Opaque cursor from the prior page.');

/** 2026-10-29: every market sort the REST route accepts.
 *  The event and series routes validate their narrower subset server-side. */
export const marketSortValues = [
  'volume',
  'totalVolume',
  'liquidity',
  'newest',
  'closeDate',
  'rewardsDailyRate',
  'updatedAt',
  'priceChange24h',
  'priceChange7d',
  'priceChange30d',
  'price',
  'lifetimeVolume',
] as const;

/** The shared per-call rails from server.ts: time budget, typed-error mapping, key redaction. */
export type ToolRunner = (work: () => Promise<string>) => Promise<CallToolResult>;

/** 2026-10-29: normalize an SDK page to the budget helper's
 *  envelope. Key order matches the old serializer, so a fitting page stays byte-identical. */
function pageResult(page: PageOf<unknown>): PageResult {
  // Built as a plain record so `data` stays LAST in insertion order (byte-identical output).
  const result: Record<string, unknown> = {};
  if (page.meta !== undefined) result.meta = page.meta;
  if (page.page !== undefined) result.page = page.page;
  if (page.nextCursor !== undefined) result.nextCursor = page.nextCursor;
  result.data = [...page];
  return result as PageResult;
}

/** 2026-10-29: serialize a list page without ever skipping rows. An
 *  oversized page is fetched AGAIN at the largest fitting limit, so its own cursor continues
 *  exactly after the last row shown; the fetch form is the ONLY form, so no caller can fall
 *  back to the old cursor-keeping serializer by accident. */
export function pagePayload(
  fetchPage: (limit: number) => Promise<PageOf<unknown>>,
  requestedLimit: number,
  tool: string,
): Promise<string> {
  return fetchPageWithinBudget(
    async (limit) => pageResult(await fetchPage(limit)),
    requestedLimit,
    (result) => JSON.stringify(result),
    MAX_RESPONSE_BYTES,
    tool,
  );
}

/** 2026-10-29: the paging sentence each list tool description carries,
 *  chosen to match the key its envelope actually continues with. */
export const PAGE_CURSOR_SENTENCE =
  ' Pages over 50 KB are served with a smaller limit; page.nextCursor always continues exactly after the last row shown.';
export const TOP_CURSOR_SENTENCE =
  ' Pages over 50 KB are served with a smaller limit; nextCursor always continues exactly after the last row shown.';
export const OFFSET_SENTENCE =
  ' Pages over 50 KB are served with a smaller limit; page.offset plus page.limit always continues exactly after the last row shown.';
/** For routes with no continuation at all: name the budget, claim no cursor. */
export const NO_CURSOR_SENTENCE = ' Pages over 50 KB are served with a smaller limit.';

/** 2026-10-29: the honest split of the market range filters.
 *  The server applies the yes-side bounds exactly; the bounds it cannot express walk pages
 *  under fixed caps and report meta.localFilter, so a partial scan never reads as complete. */
export const LOCAL_FILTER_SENTENCE =
  ' `price` with outcome=yes is applied by the server (priceMin/priceMax); every other price or' +
  ' priceChange bound (including priceChange24h with outcome=yes, which is always locally' +
  ' verified to require a literal YES outcome even when priceChange24hMin pre-filters the movers' +
  ' list) runs over a bounded page walk that stops at the requested count, the end of the' +
  ' catalog, 10 pages, 1,000 rows or 8 seconds. A walk response carries meta.localFilter' +
  ' (pagesScanned, rowsScanned, matched, unfilteredTotal, exhausted, scanCap, elapsedMs);' +
  ' page.total is the API unfiltered total, never the match count, and page.resumeOffset' +
  ' continues the walk when more rows remain.';

/** 2026-10-29: a complete-set array keeps slicing, and discloses both
 *  counts plus the input knob that narrows it. A fitting array stays byte-identical. */
export function capCompleteSet(
  data: unknown[],
  extra: Record<string, unknown>,
  narrowHint: string,
): string {
  const resolvedExtra = withAttachedArrayMeta(data, extra);
  const total = data.length;
  const full = JSON.stringify({ ...resolvedExtra, data });
  if (Buffer.byteLength(full, 'utf8') <= MAX_RESPONSE_BYTES) return full;
  const envelope = (slice: unknown[]): string =>
    JSON.stringify({
      ...resolvedExtra,
      truncated: true,
      truncatedNote: `showing ${slice.length} of ${total} items (${MAX_RESPONSE_BYTES}-byte response budget)`,
      returned: slice.length,
      // A caller-supplied total (such as an API page total) is kept; only the page count is a fallback.
      total: typeof resolvedExtra.total === 'number' ? resolvedExtra.total : total,
      narrowHint,
      data: slice,
    });
  let lo = 0;
  let hi = total;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(envelope(data.slice(0, mid)), 'utf8') <= MAX_RESPONSE_BYTES) lo = mid;
    else hi = mid - 1;
  }
  // Even one row does not fit: keep today's marked preview with no invented counts.
  if (lo === 0) return capPayload(data, resolvedExtra);
  return envelope(data.slice(0, lo));
}

/** The API's default direct-offset cap (reads the API's maximum offset setting); PREDICTEFY_API_MAX_OFFSET sets
 *  the one this server pages against. */
export const DEFAULT_API_MAX_OFFSET = MAX_OFFSET;

// 2026-10-08: Keep whole events first; cap markets only to avoid a string preview.
// 2026-10-09 (round 8): request.maxOffset is the configured API cap; single events never page.
export function eventsPayload(
  input: PageOf<UnifiedEvent> | UnifiedEvent,
  offset = 0,
  includeNextCursor = false,
  request: { cursor?: string; maxOffset?: number } = {},
): string {
  const isPage = Array.isArray(input);
  const events = isPage ? [...input] : [input];
  const extra: Record<string, unknown> = {};
  const page = isPage ? input.page : undefined;
  if (isPage && input.meta !== undefined) extra.meta = input.meta;
  if (page !== undefined) extra.page = page;
  if (isPage && includeNextCursor && input.nextCursor !== undefined) {
    extra.nextCursor = input.nextCursor;
  }
  const fits = (text: string): boolean => Buffer.byteLength(text, 'utf8') <= MAX_RESPONSE_BYTES;
  const full = JSON.stringify({ ...extra, data: isPage ? events : input });
  if (fits(full)) return full;

  // 2026-10-09: Replay cursor pages at a smaller limit to avoid the offset cap.
  // A cursor's absolute position must come from the upstream page, not the request offset.
  const pageOffset =
    typeof page?.offset === 'number' && Number.isFinite(page.offset)
      ? page.offset
      : request.cursor === undefined
        ? offset
        : NaN;
  const pageWithoutCursor = { ...page };
  delete pageWithoutCursor.nextCursor;
  let includeMarketIds = true;
  // 2026-10-09 (round 8): the configured cap replaces the hard-coded 10,000 in checks and notes.
  const maxOffset = request.maxOffset ?? DEFAULT_API_MAX_OFFSET;
  const maxOffsetText = maxOffset.toLocaleString('en-US');

  function envelope(rows: UnifiedEvent[], marketCap?: number): string {
    const dropped = isPage && rows.length < events.length;
    const resumeOffset = pageOffset + rows.length;
    const canResumeOffset =
      Number.isSafeInteger(resumeOffset) && resumeOffset >= 0 && resumeOffset <= maxOffset;
    // 2026-10-09 (round 8): the API already accepted a cursorless page's start offset, so it
    // replays whatever the cap; a cursor page's start offset replays only within the cap.
    const canReplayOffset =
      Number.isSafeInteger(pageOffset) &&
      pageOffset >= 0 &&
      (request.cursor === undefined || pageOffset <= maxOffset);
    const envelopeExtra = { ...extra };
    let note = `showing ${rows.length} of ${events.length} items (${MAX_RESPONSE_BYTES}-byte response budget)`;
    if (marketCap !== undefined) {
      note += `; markets capped at ${marketCap} per event (marketsShown of marketsTotal)`;
      note += includeMarketIds
        ? '; the omitted market ids are in omittedMarketIds, readable one at a time with get_market'
        : '; omitted market ids are not listed because they exceed the response byte budget';
    }
    if (dropped) {
      delete envelopeExtra.nextCursor;
      envelopeExtra.page = {
        ...pageWithoutCursor,
        hasMore: true,
        returned: rows.length,
        ...(request.cursor !== undefined
          ? { resumeCursor: request.cursor, resumeLimit: rows.length }
          : {}),
        // 2026-10-09 (round 10): both page kinds offer replay fields beside resumeOffset,
        // because the API's real cap can reject the continuation but accept the page's start.
        // A cursor page's start came from a signed cursor, so offer it only within the cap.
        ...(canResumeOffset ? { resumeOffset } : {}),
        ...(canReplayOffset ? { replayOffset: pageOffset, replayLimit: rows.length } : {}),
      };
      // 2026-10-09: offsets are positions in a snapshot that ingest refreshes,
      // so no note promises the shown rows back; agents dedupe replayed rows by venue and id
      // (event ids are venue-native: the hosted reads service map-unified keeps them and adds sourceExchange).
      if (request.cursor !== undefined) {
        // 2026-10-09 (round 10): MCP cursors use ttlMs: 0, but signing-key rotation can invalidate them.
        note += `; repeat this call with the same cursor and limit=${rows.length} and the same filters to walk on: the cursor's position is an offset into the snapshot's row set, so a catalog refresh can make the replay repeat, skip or omit rows without an error; process every replayed event whose sourceExchange and id pair has not been processed anywhere in this walk, earlier pages and retries included (ids are venue-native, so the same id can name different events on two venues; a refresh can move an event from an earlier page into the replay), then continue from the replay's nextCursor`;
        note += canResumeOffset
          ? `; if the API rejects the cursor (expired or invalid after a signing-key rotation), use offset=${resumeOffset} (page.resumeOffset) with the same filters and omit cursor; this starts a new snapshot, so dedupe by sourceExchange and id against the whole walk as well` +
            `; if the API refuses that offset (its real direct-offset cap can differ from the configured cap of ${maxOffsetText}), repeat with offset=${pageOffset} (page.replayOffset), limit=${rows.length} (page.replayLimit), the same filters and no cursor; this starts a new snapshot and returns a nextCursor; dedupe by sourceExchange and id against the whole walk`
          : canReplayOffset
            ? `; if the API rejects the cursor (expired or invalid after a signing-key rotation), repeat with offset=${pageOffset} (page.replayOffset), limit=${rows.length} (page.replayLimit), the same filters and no cursor; this starts a new snapshot and returns a nextCursor that continues past the API's direct-offset cap of ${maxOffsetText}; dedupe by sourceExchange and id against the whole walk`
            : `; if the API rejects the cursor (expired or invalid after a signing-key rotation), restart the walk without cursor or offset; no usable offset within the API's direct-offset cap of ${maxOffsetText} is available (signed cursor offsets are exempt)`;
        note += `; if that replay drops rows again, follow its own resume fields the same way: continue while a nextCursor is returned and stop when hasMore is false`;
      } else if (canResumeOffset) {
        note += `; repeat this call with offset=${resumeOffset} (page.resumeOffset) and the same filters; omit cursor from the next call because it overrides offset. page.hasMore is true and no cursor is returned because a cursor would skip the omitted events; offsets are positions in the current catalog, so dedupe by sourceExchange and id across the whole walk`;
        if (canReplayOffset) {
          note += `; if the API refuses that offset (it lies past the API's real direct-offset cap, which can differ from the configured cap of ${maxOffsetText}), repeat with offset=${pageOffset} (page.replayOffset) and limit=${rows.length} (page.replayLimit), the same filters and no cursor instead; this starts a new snapshot and returns a nextCursor; the replay repeats this page's rows only if the catalog did not change, so process every replayed event whose sourceExchange and id pair has not been processed anywhere in this walk and continue from that nextCursor; if that replay drops rows again, follow its own resume fields the same way: continue while a nextCursor is returned and stop when hasMore is false`;
        }
      } else if (canReplayOffset) {
        note += `; repeat this call with offset=${pageOffset} (page.replayOffset) and limit=${rows.length} (page.replayLimit), the same filters and no cursor; this starts a new snapshot and returns a nextCursor that continues past the API's direct-offset cap of ${maxOffsetText}; the replay repeats this page's rows only if the catalog did not change, so process every replayed event whose sourceExchange and id pair has not been processed anywhere in this walk and continue from that nextCursor; if that replay drops rows again, follow its own resume fields the same way: continue while a nextCursor is returned and stop when hasMore is false`;
      } else {
        note += `; restart the walk without cursor or offset; no usable offset is available within the API's direct-offset cap of ${maxOffsetText}`;
      }
      // 2026-10-09 (round 11): on a cursor page a configured cap above the real cap can make both
      // offsets fail; a cursorless page's start was accepted, so this covers a cap change between calls.
      if (canReplayOffset) note += '; if the API refuses the replay too, restart the walk';
    }
    return JSON.stringify({
      ...envelopeExtra,
      truncated: true,
      truncatedNote: note,
      data: isPage ? rows : rows[0],
    });
  }

  function prefixLength(rows: UnifiedEvent[], marketCap?: number): number {
    // A full page has different continuation metadata, so check it before searching prefixes.
    if (fits(envelope(rows, marketCap))) return rows.length;
    let lo = 0;
    let hi = rows.length - 1;
    // 2026-10-09 (round 11): crossing the cap shortens the note, so search each side separately.
    const capCrossing = maxOffset - pageOffset + 1;
    if (Number.isSafeInteger(capCrossing) && capCrossing > 1 && capCrossing <= hi) {
      if (fits(envelope(rows.slice(0, capCrossing), marketCap))) lo = capCrossing;
      else hi = capCrossing - 1;
    }
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (fits(envelope(rows.slice(0, mid), marketCap))) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  const wholeCount = prefixLength(events);
  if (wholeCount > 0) return envelope(events.slice(0, wholeCount));

  function shape(
    event: UnifiedEvent,
    marketCap: number,
  ): UnifiedEvent & {
    marketsShown?: number;
    marketsTotal?: number;
    omittedMarketIds?: string[];
  } {
    if (event.markets.length <= marketCap) return event;
    return {
      ...event,
      markets: event.markets.slice(0, marketCap),
      marketsShown: marketCap,
      marketsTotal: event.markets.length,
      ...(includeMarketIds
        ? { omittedMarketIds: event.markets.slice(marketCap).map((market) => market.marketId) }
        : {}),
    };
  }

  const first = events[0];
  // 2026-10-09 (round 11): a longer shaped prefix can fit even when the first row alone cannot.
  const fitsMarketCap = (marketCap: number): boolean =>
    prefixLength(
      events.map((event) => shape(event, marketCap)),
      marketCap,
    ) > 0;
  // 2026-10-08 review R3-2: IDs share the budget; omit them explicitly if even cap zero fails.
  if (first !== undefined && !fitsMarketCap(0)) {
    includeMarketIds = false;
  }
  if (first === undefined || !fitsMarketCap(0)) {
    throw new Error(
      'Event identity and page metadata exceed the response byte budget; narrow the query.',
    );
  }
  // 2026-10-09 (round 11): maximize the market cap with a fitting prefix, then reuse it for all rows.
  let lo = 0;
  let hi = first.markets.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fitsMarketCap(mid)) lo = mid;
    else hi = mid - 1;
  }
  const shaped = events.map((event) => shape(event, lo));
  return envelope(shaped.slice(0, prefixLength(shaped, lo)), lo);
}

/** Split a comma-separated arg into a trimmed list, or undefined when absent/empty.
 *  MCP inputs are flat scalars by preference, so csv is the ergonomic array form. */
export function csvList(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const items = value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

/** Require exactly one of two mutually exclusive anchors, with an agent-readable error. */
export function requireAnchor(tool: string, fields: Record<string, string | undefined>): void {
  if (Object.values(fields).every((value) => value === undefined)) {
    throw new Error(`${tool} needs one of: ${Object.keys(fields).join(' or ')}.`);
  }
}

/** REFUSE params the selected `kind` cannot honor, naming them and where they DO work.
 *  A grouped tool shares one schema across every kind, so a param that only some kinds forward
 *  would otherwise be dropped in silence — and an agent would read an unfiltered, unpaged page as
 *  if its filter had applied. Failing loudly is the only honest option. */
export function rejectUnsupported(
  tool: string,
  kind: string,
  worksOn: string,
  candidates: Record<string, unknown>,
): void {
  const offending = Object.entries(candidates)
    .filter(([, value]) => value !== undefined)
    .map(([key]) => key);
  if (offending.length === 0) return;
  // Inflect for a single offender — "eventId … they are supported by" reads as a bug report.
  const one = offending.length === 1;
  throw new Error(
    `${tool} kind=${kind} does not support ${offending.join(', ')} — ` +
      `${one ? 'it is' : 'they are'} supported by ${worksOn}. ` +
      `Remove ${one ? 'it' : 'them'}, or switch kind.`,
  );
}

/** Slice an oversized INPUT list to the shared cap and report what was dropped. Truncation is
 *  always explicit (same rail as capPayload): an agent must never believe it sent more than it
 *  did. Returns the disclosure fields to merge into the response envelope. */
export function capInput<T>(
  items: T[],
  field: string,
  max: number = MAX_LIST_LIMIT,
): { items: T[]; disclosure: Record<string, unknown> } {
  if (items.length <= max) return { items, disclosure: { [`${field}Count`]: items.length } };
  return {
    items: items.slice(0, max),
    disclosure: {
      [`${field}Count`]: max,
      [`${field}Requested`]: items.length,
      truncatedInput: true,
      truncatedInputNote: `${field} was capped to the first ${max} of ${items.length} entries.`,
    },
  };
}
