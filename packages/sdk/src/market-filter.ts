// market-filter.ts: the PURE filter predicate, a FAITHFUL port of the upstream reference
// implementation's filterMarkets/filterEvents predicate (the vendored fork in this repo:
// core/src/BaseExchange.ts:1218/1378), running over the reference-shaped UnifiedMarket/
// UnifiedEvent objects the CALLER supplies. (Public Identity Zero: this file ships in the
// published SDK, so it never names the fork; provenance lives in the repo's own docs.)
//
// 2026-10-16: it MOVED here from the reads service so ONE published
// predicate serves both callers. The SDK is its home because the MCP ships to npm and cannot
// depend on a private workspace package, and
// because the SDK already owns the public A6 filter criteria types (./types.js) this module
// consumes. the hosted reads service re-exports it through a thin shim and re-maps FilterCriteriaError
// back to its ValidationError, so the hosted verbs answer exactly as before; packages/mcp
// applies filterMarkets/filterEvents LOCALLY over rows it already fetched (the hosted bulk
// filter route is a "bulk" entitlement, and a local filter needs no entitlement at all).
//
// This is a STATELESS filter of the caller's OWN data, NOT a catalog query. That is
// exactly how the upstream hosted `POST /api/{exchange}/filterMarkets` works: the request
// body is `args: [items, criteria]` and the response is the filtered subset of `items`
// (method-verbs.json:292/307, openapi.yaml:1701/1747). Because we apply the predicate to
// the caller's objects, EVERY criteria operator is honestly served: there is no catalog
// field-availability gap to lie about. The one thing the reference TS/PY signature allows
// that CANNOT cross HTTP, a filter FUNCTION (lambda), is rejected LOUDLY
// (parseMarket/EventCriteria), never silently ignored. Unknown criteria keys are likewise
// rejected (a typo'd `volume_24h` must throw, not silently match nothing).

// The A6 criteria types keep their single definitions in ./types.js (the public names), and the
// predicate consumes them directly, so nothing is declared or exported twice.
import type {
  EventFilterCriteria,
  EventSearchField,
  MarketFilterCriteria,
  MarketSearchField,
  PriceOutcome,
  RangeFilter,
} from './types.js';

/** Thrown for malformed criteria: unknown keys, bad ranges, the un-serializable function form,
 *  a bad searchIn field or price outcome. The hosted reads shim re-throws it as that package's
 *  ValidationError (same message) so the HTTP filter verbs keep answering 400 VALIDATION_ERROR. */
export class FilterCriteriaError extends Error {
  override name = 'FilterCriteriaError';
}

/** Defensive cap on the items array a caller filters; a filter body is not a bulk-ingest firehose. */
export const MAX_FILTER_ITEMS = 10_000;

/** The reference price-filter shape (the A6 interfaces in ./types.js spell it inline). Local
 *  alias only: it keeps the validator signatures readable, and nothing new is exported. */
type PriceFilter = { outcome: PriceOutcome; min?: number; max?: number };
const PRICE_CHANGE_FIELDS = [
  'priceChange1m',
  'priceChange5m',
  'priceChange15m',
  'priceChange1h',
  'priceChange6h',
  'priceChange24h',
  'priceChange7d',
  'priceChange30d',
] as const;
type PriceChangeField = (typeof PRICE_CHANGE_FIELDS)[number];

const MARKET_KEYS: ReadonlySet<string> = new Set<keyof MarketFilterCriteria>([
  'text',
  'searchIn',
  'volume24h',
  'volume',
  'liquidity',
  'openInterest',
  'resolutionDate',
  'category',
  'tags',
  'canonicalCategory',
  'canonicalTags',
  'price',
  ...PRICE_CHANGE_FIELDS,
]);
const EVENT_KEYS: ReadonlySet<string> = new Set<keyof EventFilterCriteria>([
  'text',
  'searchIn',
  'category',
  'tags',
  'canonicalCategory',
  'canonicalTags',
  'marketCount',
  'totalVolume',
]);
const MARKET_SEARCH_FIELDS = new Set<MarketSearchField>([
  'title',
  'description',
  'category',
  'tags',
  'outcomes',
]);
const EVENT_SEARCH_FIELDS = new Set<EventSearchField>(['title', 'description', 'category', 'tags']);
function isPriceOutcome(v: unknown): v is PriceOutcome {
  return v === 'yes' || v === 'no' || v === 'up' || v === 'down';
}
const PRICE_FILTER_KEYS = new Set(['outcome', 'min', 'max']);
const RANGE_KEYS = new Set(['min', 'max']);
const DATE_RANGE_KEYS = new Set(['before', 'after']);
const DATE_RANGE_BOUNDS = ['before', 'after'] as const;
const EMPTY_PRICE_CHANGES: readonly (readonly [PriceChangeField, PriceFilter])[] = [];
const MAX_ASCII_TAG_LIST = 8;

// -- validation ----------------------------------------------------------------
// Every parse* helper rejects malformed input LOUDLY (FilterCriteriaError; the hosted reads
// shim maps it back to HTTP 400 VALIDATION_ERROR). The filter itself never sees an
// unvalidated value, so it can be a straight port.

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function rejectUnknownKeys(
  v: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  name: string,
): void {
  for (const key in v) {
    if (Object.hasOwn(v, key) && !allowed.has(key)) {
      throw new FilterCriteriaError(`unknown ${name} filter field: ${key}`);
    }
  }
}

function parseRange(v: unknown, name: string): RangeFilter {
  if (!isPlainObject(v)) throw new FilterCriteriaError(`${name} must be an object { min?, max? }`);
  // A misspelled bound would leave the range open and match every item.
  rejectUnknownKeys(v, RANGE_KEYS, name);
  const out: RangeFilter = {};
  if (v.min !== undefined) {
    if (typeof v.min !== 'number' || !Number.isFinite(v.min)) {
      throw new FilterCriteriaError(`${name}.min must be a number`);
    }
    out.min = v.min;
  }
  if (v.max !== undefined) {
    if (typeof v.max !== 'number' || !Number.isFinite(v.max)) {
      throw new FilterCriteriaError(`${name}.max must be a number`);
    }
    out.max = v.max;
  }
  return out;
}

function parseStringArray(v: unknown, name: string): string[] {
  if (!Array.isArray(v)) {
    throw new FilterCriteriaError(`${name} must be an array of strings`);
  }
  for (let i = 0; i < v.length; i++) {
    if (typeof v[i] !== 'string') {
      throw new FilterCriteriaError(`${name} must be an array of strings`);
    }
  }
  return v as string[];
}

function parsePriceFilter(v: unknown, name: string): PriceFilter {
  if (!isPlainObject(v)) throw new FilterCriteriaError(`${name} must be an object`);
  rejectUnknownKeys(v, PRICE_FILTER_KEYS, name);
  if (!isPriceOutcome(v.outcome)) {
    throw new FilterCriteriaError(`${name}.outcome must be one of yes|no|up|down`);
  }
  const out: PriceFilter = { outcome: v.outcome };
  if (v.min !== undefined) {
    if (typeof v.min !== 'number' || !Number.isFinite(v.min)) {
      throw new FilterCriteriaError(`${name}.min must be a number`);
    }
    out.min = v.min;
  }
  if (v.max !== undefined) {
    if (typeof v.max !== 'number' || !Number.isFinite(v.max)) {
      throw new FilterCriteriaError(`${name}.max must be a number`);
    }
    out.max = v.max;
  }
  return out;
}

/** Reject the reference FUNCTION/lambda form (impossible over HTTP) and unknown keys. */
function assertSerializableCriteriaShape(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'function') {
    throw new FilterCriteriaError(
      'the filter-function form is client-only and cannot be sent over HTTP; use a string or a criteria object',
    );
  }
  if (!isPlainObject(raw)) {
    throw new FilterCriteriaError('criteria must be a string or a criteria object');
  }
  return raw;
}

/** Validate a market criteria value: a plain string (text search) OR a criteria object. */
export function parseMarketCriteria(raw: unknown): string | MarketFilterCriteria {
  if (typeof raw === 'string') return raw;
  const obj = assertSerializableCriteriaShape(raw);
  for (const key in obj) {
    if (Object.hasOwn(obj, key) && !MARKET_KEYS.has(key)) {
      throw new FilterCriteriaError(`unknown market filter field: ${key}`);
    }
  }
  const c: MarketFilterCriteria = {};
  if (obj.text !== undefined) {
    if (typeof obj.text !== 'string') throw new FilterCriteriaError('text must be a string');
    c.text = obj.text;
  }
  if (obj.searchIn !== undefined) {
    const fields = parseStringArray(obj.searchIn, 'searchIn');
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i]!;
      if (!MARKET_SEARCH_FIELDS.has(f as MarketSearchField)) {
        throw new FilterCriteriaError(`invalid searchIn field: ${f}`);
      }
    }
    c.searchIn = fields as MarketSearchField[];
  }
  if (obj.volume24h !== undefined) c.volume24h = parseRange(obj.volume24h, 'volume24h');
  if (obj.volume !== undefined) c.volume = parseRange(obj.volume, 'volume');
  if (obj.liquidity !== undefined) c.liquidity = parseRange(obj.liquidity, 'liquidity');
  if (obj.openInterest !== undefined) c.openInterest = parseRange(obj.openInterest, 'openInterest');
  if (obj.resolutionDate !== undefined) {
    if (!isPlainObject(obj.resolutionDate)) {
      throw new FilterCriteriaError('resolutionDate must be an object { before?, after? }');
    }
    rejectUnknownKeys(obj.resolutionDate, DATE_RANGE_KEYS, 'resolutionDate');
    const rd: { before?: string | number; after?: string | number } = {};
    for (let i = 0; i < DATE_RANGE_BOUNDS.length; i++) {
      const bound = DATE_RANGE_BOUNDS[i]!;
      const val = obj.resolutionDate[bound];
      if (val === undefined) continue;
      if (typeof val !== 'string' && typeof val !== 'number') {
        throw new FilterCriteriaError(`resolutionDate.${bound} must be an ISO string or epoch ms`);
      }
      if (!Number.isFinite(toEpoch(val))) {
        throw new FilterCriteriaError(`resolutionDate.${bound} is not a valid date`);
      }
      rd[bound] = val;
    }
    c.resolutionDate = rd;
  }
  if (obj.category !== undefined) {
    if (typeof obj.category !== 'string')
      throw new FilterCriteriaError('category must be a string');
    c.category = obj.category;
  }
  if (obj.tags !== undefined) c.tags = parseStringArray(obj.tags, 'tags');
  if (obj.canonicalCategory !== undefined) {
    if (typeof obj.canonicalCategory !== 'string') {
      throw new FilterCriteriaError('canonicalCategory must be a string');
    }
    c.canonicalCategory = obj.canonicalCategory;
  }
  if (obj.canonicalTags !== undefined) {
    c.canonicalTags = parseStringArray(obj.canonicalTags, 'canonicalTags');
  }
  if (obj.price !== undefined) c.price = parsePriceFilter(obj.price, 'price');
  for (let i = 0; i < PRICE_CHANGE_FIELDS.length; i++) {
    const field = PRICE_CHANGE_FIELDS[i]!;
    if (obj[field] !== undefined) c[field] = parsePriceFilter(obj[field], field);
  }
  return c;
}

/** Validate an event criteria value: a plain string (text search) OR a criteria object. */
export function parseEventCriteria(raw: unknown): string | EventFilterCriteria {
  if (typeof raw === 'string') return raw;
  const obj = assertSerializableCriteriaShape(raw);
  for (const key in obj) {
    if (Object.hasOwn(obj, key) && !EVENT_KEYS.has(key)) {
      throw new FilterCriteriaError(`unknown event filter field: ${key}`);
    }
  }
  const c: EventFilterCriteria = {};
  if (obj.text !== undefined) {
    if (typeof obj.text !== 'string') throw new FilterCriteriaError('text must be a string');
    c.text = obj.text;
  }
  if (obj.searchIn !== undefined) {
    const fields = parseStringArray(obj.searchIn, 'searchIn');
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i]!;
      if (!EVENT_SEARCH_FIELDS.has(f as EventSearchField)) {
        throw new FilterCriteriaError(`invalid searchIn field: ${f}`);
      }
    }
    c.searchIn = fields as EventSearchField[];
  }
  if (obj.category !== undefined) {
    if (typeof obj.category !== 'string')
      throw new FilterCriteriaError('category must be a string');
    c.category = obj.category;
  }
  if (obj.tags !== undefined) c.tags = parseStringArray(obj.tags, 'tags');
  if (obj.canonicalCategory !== undefined) {
    if (typeof obj.canonicalCategory !== 'string') {
      throw new FilterCriteriaError('canonicalCategory must be a string');
    }
    c.canonicalCategory = obj.canonicalCategory;
  }
  if (obj.canonicalTags !== undefined) {
    c.canonicalTags = parseStringArray(obj.canonicalTags, 'canonicalTags');
  }
  if (obj.marketCount !== undefined) c.marketCount = parseRange(obj.marketCount, 'marketCount');
  if (obj.totalVolume !== undefined) c.totalVolume = parseRange(obj.totalVolume, 'totalVolume');
  return c;
}

// ── field accessors (defensive: the caller's objects are untrusted JSON) ────────

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}
/** A finite number or `dflt` (mirrors the reference `market.volume || 0` fallbacks). */
function num(v: unknown, dflt = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : dflt;
}
/** A finite venue metric, or null when the venue did not publish one. */
function knownNum(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
/** ISO string or epoch ms -> epoch ms (NaN if unparseable). */
function toEpoch(v: string | number): number {
  return typeof v === 'number' ? v : parseEpoch(v);
}
function withinRange(value: number, range: RangeFilter): boolean {
  if (range.min !== undefined && value < range.min) return false;
  if (range.max !== undefined && value > range.max) return false;
  return true;
}
/** The reference yes/no/up/down convenience accessor as our DTO emits it (MarketOutcome). */
function outcomePrice(market: Record<string, unknown>, outcome: PriceOutcome): number | null {
  const o = market[outcome];
  if (!isPlainObject(o)) return null;
  return typeof o.price === 'number' && Number.isFinite(o.price) ? o.price : null;
}
function outcomePriceChange(
  market: Record<string, unknown>,
  outcome: PriceOutcome,
  field: PriceChangeField,
): number | undefined {
  const o = market[outcome];
  if (!isPlainObject(o)) return undefined;
  // #12/#18: NaN fails both range comparisons, so withinRange would MATCH it, and Infinity
  // matches every open-ended bound. A non-finite change is unknown, exactly like an absent one.
  const change = o[field];
  return typeof change === 'number' && Number.isFinite(change) ? change : undefined;
}

// ── in-place scans (no per-item intermediate arrays; non-string entries are skipped) ──

/** A lowercased text query, with the ASCII check done once per filter call. */
interface TextQuery {
  q: string;
  /** Scan without allocating: `q` is non-empty, pure ASCII and at most MAX_SCAN_QUERY long. */
  scan: boolean;
  first: number;
  firstUpper: number;
}

/** The scan below costs query length times text length at worst. Longer queries use the native
 *  search, so a hosted caller cannot send a query that makes the scan quadratic. */
const MAX_SCAN_QUERY = 64;

function isAsciiString(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) >= 128) return false;
  }
  return true;
}

function compileText(text: string): TextQuery {
  const q = text.toLowerCase();
  const scan = q.length > 0 && q.length <= MAX_SCAN_QUERY && isAsciiString(q);
  const first = scan ? q.charCodeAt(0) : 0;
  const firstUpper = first >= 97 && first <= 122 ? first - 32 : first;
  return { q, scan, first, firstUpper };
}

/** Lowercase an ASCII char code; every other code is returned unchanged. */
function foldAscii(code: number): number {
  return code >= 65 && code <= 90 ? code + 32 : code;
}

/** True when `v` is a string whose lowercase form contains the query. */
function lowerIncludes(v: unknown, text: TextQuery): boolean {
  if (typeof v !== 'string') return false;
  const { q } = text;
  const qLen = q.length;
  if (qLen === 0) return true;
  if (!text.scan) return v.toLowerCase().includes(q);
  const maxStart = v.length - qLen;
  if (maxStart < 0) return false;
  const { first, firstUpper } = text;
  for (let i = 0; i <= maxStart; i++) {
    const code = v.charCodeAt(i);
    // Unicode lowercasing can produce ASCII (the Kelvin sign becomes "k"), so defer to it.
    if (code >= 128) return v.toLowerCase().includes(q);
    if (code !== first && code !== firstUpper) continue;
    let j = 1;
    while (j < qLen) {
      const next = v.charCodeAt(i + j);
      if (next >= 128) return v.toLowerCase().includes(q);
      if (foldAscii(next) !== q.charCodeAt(j)) break;
      j++;
    }
    if (j === qLen) return true;
  }
  return false;
}
/** True when any string in the array `v` contains the query (lowercased compare). */
function someStringLowerIncludes(v: unknown, text: TextQuery): boolean {
  if (!Array.isArray(v)) return false;
  for (let i = 0; i < v.length; i++) if (lowerIncludes(v[i], text)) return true;
  return false;
}
/** True when any outcome object's string `label` contains the query (lowercased compare). */
function someLabelLowerIncludes(v: unknown, text: TextQuery): boolean {
  if (!Array.isArray(v)) return false;
  for (let i = 0; i < v.length; i++) {
    const o: unknown = v[i];
    if (isPlainObject(o) && lowerIncludes(o.label, text)) return true;
  }
  return false;
}

/** Case-insensitive tag criteria compiled once per filter call. */
interface CompiledTags {
  readonly set: ReadonlySet<string>;
  /** Populated when all criteria tags are pure ASCII and size <= MAX_ASCII_TAG_LIST, enabling
   *  zero-allocation matching against mixed-case ASCII item tags. */
  readonly asciiList: readonly string[] | null;
}

function compileTags(rawTags: readonly string[] | undefined): CompiledTags | null {
  if (!rawTags || rawTags.length === 0) return null;
  const set = new Set<string>();
  let allAscii = true;
  for (let i = 0; i < rawTags.length; i++) {
    const lower = rawTags[i]!.toLowerCase();
    if (allAscii && !isAsciiString(lower)) allAscii = false;
    set.add(lower);
  }
  const asciiList = allAscii && set.size <= MAX_ASCII_TAG_LIST ? [...set] : null;
  return { set, asciiList };
}

function equalsAsciiLower(s: string, lowerTarget: string): boolean {
  if (s.length !== lowerTarget.length) return false;
  for (let i = 0; i < s.length; i++) {
    if (foldAscii(s.charCodeAt(i)) !== lowerTarget.charCodeAt(i)) return false;
  }
  return true;
}

/** True when any string in the array `v` matches `tags` case-insensitively without per-item
 *  `.toLowerCase()` allocations on ASCII tags. */
function someStringInLower(v: unknown, tags: CompiledTags): boolean {
  if (!Array.isArray(v)) return false;
  const { set, asciiList } = tags;
  for (let i = 0; i < v.length; i++) {
    const s: unknown = v[i];
    if (typeof s !== 'string') continue;
    let hasUpper = false;
    let nonAscii = false;
    for (let k = 0; k < s.length; k++) {
      const code = s.charCodeAt(k);
      if (code >= 128) {
        nonAscii = true;
        break;
      }
      if (code >= 65 && code <= 90) hasUpper = true;
    }
    if (nonAscii) {
      if (set.has(s.toLowerCase())) return true;
    } else if (!hasUpper) {
      if (set.has(s)) return true;
    } else if (asciiList !== null) {
      for (let t = 0; t < asciiList.length; t++) {
        if (equalsAsciiLower(s, asciiList[t]!)) return true;
      }
    } else if (set.has(s.toLowerCase())) {
      return true;
    }
  }
  return false;
}

/** True when any string in the array `v` is an exact member of `wanted`. */
function someStringInExact(v: unknown, wanted: ReadonlySet<string>): boolean {
  if (!Array.isArray(v)) return false;
  for (let i = 0; i < v.length; i++) {
    const s: unknown = v[i];
    if (typeof s === 'string' && wanted.has(s)) return true;
  }
  return false;
}

// -- resolution dates ----------------------------------------------------------

/** The digits of s[from, to) as a number, or NaN when any char is not 0-9. */
function digits(s: string, from: number, to: number): number {
  let n = 0;
  for (let i = from; i < to; i++) {
    const d = s.charCodeAt(i) - 48;
    if (!(d >= 0 && d <= 9)) return NaN;
    n = n * 10 + d;
  }
  return n;
}

function daysInUtcMonth(year: number, month: number): number {
  if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

/** Date.parse(s), with an arithmetic path for a real `YYYY-MM-DDTHH:mm:ss(.sss)?Z` instant.
 *  Anything else (other formats, rollover days, hour 24, "TBD") goes to Date.parse itself. */
function parseEpoch(s: string): number {
  const len = s.length;
  const hasMs = len === 24;
  if (
    (hasMs ? s.charCodeAt(19) === 46 : len === 20) &&
    s.charCodeAt(4) === 45 &&
    s.charCodeAt(7) === 45 &&
    s.charCodeAt(10) === 84 &&
    s.charCodeAt(13) === 58 &&
    s.charCodeAt(16) === 58 &&
    s.charCodeAt(len - 1) === 90
  ) {
    const year = digits(s, 0, 4);
    const month = digits(s, 5, 7);
    const day = digits(s, 8, 10);
    const hour = digits(s, 11, 13);
    const minute = digits(s, 14, 16);
    const second = digits(s, 17, 19);
    const ms = hasMs ? digits(s, 20, 23) : 0;
    // NaN fails every check here. Date.UTC maps years 0-99 to 1900-1999, so those fall back.
    if (
      year >= 100 &&
      month >= 1 &&
      month <= 12 &&
      day >= 1 &&
      day <= daysInUtcMonth(year, month) &&
      hour <= 23 &&
      minute <= 59 &&
      second <= 59 &&
      ms <= 999
    ) {
      return Date.UTC(year, month - 1, day, hour, minute, second, ms);
    }
  }
  return Date.parse(s);
}

// -- compiled criteria ---------------------------------------------------------
// filterMarkets/filterEvents compile the criteria ONCE per call (lowercasing, the searchIn
// default, the tag sets, the resolutionDate epochs, the present price-change fields), so the
// per-item predicate does no repeated criteria work across up to MAX_FILTER_ITEMS items.

/** The criteria fields markets and events share, precomputed. */
interface CompiledCommon {
  /** Compiled text query, or null when there is no (truthy) text filter. */
  text: TextQuery | null;
  inTitle: boolean;
  inDescription: boolean;
  inCategory: boolean;
  inTags: boolean;
  inOutcomes: boolean;
  category: string | undefined;
  /** Compiled criteria tags (any-of, case-insensitive), or null when absent/empty. */
  tags: CompiledTags | null;
  canonicalCategory: string | undefined;
  /** Criteria canonical tags (any-of, exact), or null when absent/empty. */
  canonicalTags: ReadonlySet<string> | null;
}

function compileCommon(
  criteria: MarketFilterCriteria | EventFilterCriteria,
  allowOutcomes: boolean,
): CompiledCommon {
  const text = criteria.text ? compileText(criteria.text) : null;
  let inTitle = false;
  let inDescription = false;
  let inCategory = false;
  let inTags = false;
  let inOutcomes = false;
  if (text !== null) {
    const searchIn = criteria.searchIn;
    if (searchIn === undefined) {
      inTitle = true;
    } else {
      for (let i = 0; i < searchIn.length; i++) {
        const field = searchIn[i];
        if (field === 'title') inTitle = true;
        else if (field === 'description') inDescription = true;
        else if (field === 'category') inCategory = true;
        else if (field === 'tags') inTags = true;
        else if (allowOutcomes && field === 'outcomes') inOutcomes = true;
      }
    }
  }
  return {
    text,
    inTitle,
    inDescription,
    inCategory,
    inTags,
    inOutcomes,
    category: criteria.category || undefined,
    tags: compileTags(criteria.tags),
    canonicalCategory: criteria.canonicalCategory,
    canonicalTags:
      criteria.canonicalTags && criteria.canonicalTags.length > 0
        ? new Set(criteria.canonicalTags)
        : null,
  };
}

/** The reference text search: any searched field contains the query (case-insensitive). */
function matchesText(item: Record<string, unknown>, c: CompiledCommon, text: TextQuery): boolean {
  return (
    (c.inTitle && lowerIncludes(item.title, text)) ||
    (c.inDescription && lowerIncludes(item.description, text)) ||
    (c.inCategory && lowerIncludes(item.category, text)) ||
    (c.inTags && someStringLowerIncludes(item.tags, text)) ||
    (c.inOutcomes && someLabelLowerIncludes(item.outcomes, text))
  );
}

function matchesCommon(item: Record<string, unknown>, c: CompiledCommon): boolean {
  if (c.category && item.category !== c.category) return false;
  if (c.canonicalCategory !== undefined && item.canonicalCategory !== c.canonicalCategory) {
    return false;
  }
  if (c.canonicalTags && !someStringInExact(item.canonicalTags, c.canonicalTags)) return false;
  if (c.tags && !someStringInLower(item.tags, c.tags)) return false;
  if (c.text !== null && !matchesText(item, c, c.text)) return false;
  return true;
}

// -- the predicates (verbatim reference semantics; see BaseExchange.ts:1236 / 1396) --

interface CompiledMarket {
  common: CompiledCommon;
  volume24h: RangeFilter | undefined;
  volume: RangeFilter | undefined;
  liquidity: RangeFilter | undefined;
  openInterest: RangeFilter | undefined;
  /** Epoch-ms bounds, or null when there is no resolutionDate filter. */
  resolution: { before: number | undefined; after: number | undefined } | null;
  price: PriceFilter | undefined;
  /** Only the price-change fields the criteria actually set. */
  priceChanges: ReadonlyArray<readonly [PriceChangeField, PriceFilter]>;
}

function compileMarket(criteria: MarketFilterCriteria): CompiledMarket {
  const rd = criteria.resolutionDate;
  let priceChanges: Array<readonly [PriceChangeField, PriceFilter]> | undefined;
  for (let i = 0; i < PRICE_CHANGE_FIELDS.length; i++) {
    const field = PRICE_CHANGE_FIELDS[i]!;
    const range = criteria[field];
    if (range) {
      priceChanges ??= [];
      priceChanges.push([field, range]);
    }
  }
  return {
    common: compileCommon(criteria, true),
    volume24h: criteria.volume24h,
    volume: criteria.volume,
    liquidity: criteria.liquidity,
    openInterest: criteria.openInterest,
    resolution: rd
      ? {
          before: rd.before !== undefined ? toEpoch(rd.before) : undefined,
          after: rd.after !== undefined ? toEpoch(rd.after) : undefined,
        }
      : null,
    price: criteria.price,
    priceChanges: priceChanges ?? EMPTY_PRICE_CHANGES,
  };
}

function marketMatches(item: unknown, c: CompiledMarket): boolean {
  if (!isPlainObject(item)) return false; // a non-object can carry no fields to match
  const common = c.common;
  if (common.category && item.category !== common.category) return false;
  if (
    common.canonicalCategory !== undefined &&
    item.canonicalCategory !== common.canonicalCategory
  ) {
    return false;
  }
  if (c.volume24h) {
    const volume24h = knownNum(item.volume24h);
    if (volume24h === null || !withinRange(volume24h, c.volume24h)) return false;
  }
  if (c.volume && !withinRange(num(item.volume), c.volume)) return false;
  if (c.liquidity) {
    const liquidity = knownNum(item.liquidity);
    if (liquidity === null || !withinRange(liquidity, c.liquidity)) return false;
  }
  if (c.openInterest && !withinRange(num(item.openInterest), c.openInterest)) return false;
  if (c.price) {
    const price = outcomePrice(item, c.price.outcome);
    if (price === null) return false; // the reference: `if (!outcome) return false`
    if (c.price.min !== undefined && price < c.price.min) return false;
    if (c.price.max !== undefined && price > c.price.max) return false;
  }
  for (let i = 0; i < c.priceChanges.length; i++) {
    const entry = c.priceChanges[i]!;
    const change = outcomePriceChange(item, entry[1].outcome, entry[0]);
    // An absent reference is unknown, never a fabricated zero match.
    if (change === undefined || !withinRange(change, entry[1])) return false;
  }
  if (c.resolution) {
    const resDate = str(item.resolutionDate);
    if (!resDate) return false; // the reference: a missing resolutionDate never matches a date filter
    const res = parseEpoch(resDate);
    // An unparseable date (e.g. "TBD") is unknown: NaN fails every comparison, so without
    // this guard it would slip through both bounds and match any date filter.
    if (Number.isNaN(res)) return false;
    if (c.resolution.before !== undefined && res >= c.resolution.before) return false;
    if (c.resolution.after !== undefined && res <= c.resolution.after) return false;
  }
  if (common.canonicalTags && !someStringInExact(item.canonicalTags, common.canonicalTags)) {
    return false;
  }
  if (common.tags && !someStringInLower(item.tags, common.tags)) return false;
  if (common.text !== null && !matchesText(item, common, common.text)) return false;
  return true;
}

interface CompiledEvent {
  common: CompiledCommon;
  marketCount: RangeFilter | undefined;
  totalVolume: RangeFilter | undefined;
}

function eventMatches(item: unknown, c: CompiledEvent): boolean {
  if (!isPlainObject(item)) return false;
  if (!matchesCommon(item, c.common)) return false;
  const markets: unknown[] | null = Array.isArray(item.markets) ? item.markets : null;
  if (c.marketCount && !withinRange(markets?.length ?? 0, c.marketCount)) return false;
  if (c.totalVolume) {
    if (markets === null) return false; // no members, so no known total
    // Sum published member values; an all-unknown event has no numeric total to filter.
    let total: number | null = null;
    for (let i = 0; i < markets.length; i++) {
      const market = markets[i];
      const volume24h = isPlainObject(market) ? knownNum(market.volume24h) : null;
      if (volume24h !== null) total = (total ?? 0) + volume24h;
    }
    if (total === null || !withinRange(total, c.totalVolume)) return false;
  }
  return true;
}

/** The items `matches` accepts, in input order. */
function select<C>(
  items: unknown[],
  matches: (item: unknown, compiled: C) => boolean,
  compiled: C,
): unknown[] {
  // Untyped callers: a non-array still throws the native "filter is not a function" TypeError.
  if (!Array.isArray(items)) return (items as unknown[]).filter((item) => matches(item, compiled));
  const out: unknown[] = [];
  for (let i = 0; i < items.length; i++) if (matches(items[i], compiled)) out.push(items[i]);
  return out;
}

function titleMatches(item: unknown, text: TextQuery): boolean {
  return isPlainObject(item) && lowerIncludes(item.title, text);
}

/** The plain-string criteria form: a case-insensitive title substring match. */
function filterByTitle(items: unknown[], query: string): unknown[] {
  return select(items, titleMatches, compileText(query));
}

/** Filter the CALLER-supplied markets by criteria (reference filterMarkets parity). Echoes the
 *  matching input objects unchanged: we read fields, we never rewrite them. */
export function filterMarkets(
  items: unknown[],
  criteria: string | MarketFilterCriteria,
): unknown[] {
  if (typeof criteria === 'string') return filterByTitle(items, criteria);
  return select(items, marketMatches, compileMarket(criteria));
}

/** Filter the CALLER-supplied events by criteria (reference filterEvents parity). */
export function filterEvents(items: unknown[], criteria: string | EventFilterCriteria): unknown[] {
  if (typeof criteria === 'string') return filterByTitle(items, criteria);
  const compiled: CompiledEvent = {
    // Events have no outcomes field to search, as in the reference predicate.
    common: compileCommon(criteria, false),
    marketCount: criteria.marketCount,
    totalVolume: criteria.totalVolume,
  };
  return select(items, eventMatches, compiled);
}
