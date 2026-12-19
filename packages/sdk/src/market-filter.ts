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

const MARKET_KEYS = new Set<keyof MarketFilterCriteria>([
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
const EVENT_KEYS = new Set<keyof EventFilterCriteria>([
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
const PRICE_OUTCOMES = new Set<PriceOutcome>(['yes', 'no', 'up', 'down']);
const PRICE_FILTER_KEYS = new Set(['outcome', 'min', 'max']);

// ── validation ─────────────────────────────────────────────────────────────────
// Every parse* helper rejects malformed input LOUDLY (FilterCriteriaError; the hosted reads
// shim maps it back to HTTP 400 VALIDATION_ERROR). The filter itself never sees an
// unvalidated value, so it can be a straight port.

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseRange(v: unknown, name: string): RangeFilter {
  if (!isPlainObject(v)) throw new FilterCriteriaError(`${name} must be an object { min?, max? }`);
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
  if (!Array.isArray(v) || v.some((s) => typeof s !== 'string')) {
    throw new FilterCriteriaError(`${name} must be an array of strings`);
  }
  return v as string[];
}

function parsePriceFilter(v: unknown, name: string): PriceFilter {
  if (!isPlainObject(v)) throw new FilterCriteriaError(`${name} must be an object`);
  for (const key of Object.keys(v)) {
    if (!PRICE_FILTER_KEYS.has(key)) {
      throw new FilterCriteriaError(`unknown ${name} filter field: ${key}`);
    }
  }
  if (typeof v.outcome !== 'string' || !PRICE_OUTCOMES.has(v.outcome as PriceOutcome)) {
    throw new FilterCriteriaError(`${name}.outcome must be one of yes|no|up|down`);
  }
  const range = parseRange({ min: v.min, max: v.max }, name);
  return { outcome: v.outcome as PriceOutcome, ...range };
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
  for (const key of Object.keys(obj)) {
    if (!MARKET_KEYS.has(key as keyof MarketFilterCriteria)) {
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
    for (const f of fields) {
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
    const rd: { before?: string | number; after?: string | number } = {};
    for (const bound of ['before', 'after'] as const) {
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
  for (const field of PRICE_CHANGE_FIELDS) {
    if (obj[field] !== undefined) c[field] = parsePriceFilter(obj[field], field);
  }
  return c;
}

/** Validate an event criteria value: a plain string (text search) OR a criteria object. */
export function parseEventCriteria(raw: unknown): string | EventFilterCriteria {
  if (typeof raw === 'string') return raw;
  const obj = assertSerializableCriteriaShape(raw);
  for (const key of Object.keys(obj)) {
    if (!EVENT_KEYS.has(key as keyof EventFilterCriteria)) {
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
    for (const f of fields) {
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
/** ISO string or epoch ms → epoch ms (NaN if unparseable). */
function toEpoch(v: string | number): number {
  return typeof v === 'number' ? v : Date.parse(v);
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

/** True when `v` is a string whose lowercase form contains `q` (already lowercased). */
function lowerIncludes(v: unknown, q: string): boolean {
  return typeof v === 'string' && v.toLowerCase().includes(q);
}
/** True when any string in the array `v` contains `q` (lowercased compare). */
function someStringLowerIncludes(v: unknown, q: string): boolean {
  if (!Array.isArray(v)) return false;
  for (const s of v) if (lowerIncludes(s, q)) return true;
  return false;
}
/** True when any outcome object's string `label` contains `q` (lowercased compare). */
function someLabelLowerIncludes(v: unknown, q: string): boolean {
  if (!Array.isArray(v)) return false;
  for (const o of v) if (isPlainObject(o) && lowerIncludes(o.label, q)) return true;
  return false;
}
/** True when any string in the array `v` (lowercased when `lower`) is in `wanted`. */
function someStringIn(v: unknown, wanted: ReadonlySet<string>, lower: boolean): boolean {
  if (!Array.isArray(v)) return false;
  for (const s of v) {
    if (typeof s === 'string' && wanted.has(lower ? s.toLowerCase() : s)) return true;
  }
  return false;
}

// ── compiled criteria ─────────────────────────────────────────────────────────────
// filterMarkets/filterEvents compile the criteria ONCE per call (lowercasing, the searchIn
// default, the tag sets, the resolutionDate epochs, the present price-change fields), so the
// per-item predicate does no repeated criteria work across up to MAX_FILTER_ITEMS items.

/** The criteria fields markets and events share, precomputed. */
interface CompiledCommon {
  /** Lowercased text query, or null when there is no (truthy) text filter. */
  text: string | null;
  inTitle: boolean;
  inDescription: boolean;
  inCategory: boolean;
  inTags: boolean;
  inOutcomes: boolean;
  category: string | undefined;
  /** Lowercased criteria tags (any-of, case-insensitive), or null when absent/empty. */
  tags: ReadonlySet<string> | null;
  canonicalCategory: string | undefined;
  /** Criteria canonical tags (any-of, exact), or null when absent/empty. */
  canonicalTags: ReadonlySet<string> | null;
}

function compileCommon(
  criteria: MarketFilterCriteria | EventFilterCriteria,
  searchIn: readonly string[],
): CompiledCommon {
  const fields = new Set(searchIn);
  return {
    text: criteria.text ? criteria.text.toLowerCase() : null,
    inTitle: fields.has('title'),
    inDescription: fields.has('description'),
    inCategory: fields.has('category'),
    inTags: fields.has('tags'),
    inOutcomes: fields.has('outcomes'),
    category: criteria.category || undefined,
    tags:
      criteria.tags && criteria.tags.length > 0
        ? new Set(criteria.tags.map((t) => t.toLowerCase()))
        : null,
    canonicalCategory: criteria.canonicalCategory,
    canonicalTags:
      criteria.canonicalTags && criteria.canonicalTags.length > 0
        ? new Set(criteria.canonicalTags)
        : null,
  };
}

/** The reference text search: any searched field contains the query (case-insensitive). */
function matchesText(item: Record<string, unknown>, c: CompiledCommon, q: string): boolean {
  return (
    (c.inTitle && lowerIncludes(item.title, q)) ||
    (c.inDescription && lowerIncludes(item.description, q)) ||
    (c.inCategory && lowerIncludes(item.category, q)) ||
    (c.inTags && someStringLowerIncludes(item.tags, q)) ||
    (c.inOutcomes && someLabelLowerIncludes(item.outcomes, q))
  );
}

function matchesCommon(item: Record<string, unknown>, c: CompiledCommon): boolean {
  if (c.text !== null && !matchesText(item, c, c.text)) return false;
  if (c.category && item.category !== c.category) return false;
  if (c.tags && !someStringIn(item.tags, c.tags, true)) return false;
  if (c.canonicalCategory !== undefined && item.canonicalCategory !== c.canonicalCategory) {
    return false;
  }
  if (c.canonicalTags && !someStringIn(item.canonicalTags, c.canonicalTags, false)) return false;
  return true;
}

// ── the predicates (verbatim reference semantics; see BaseExchange.ts:1236 / 1396) ────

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
  const priceChanges: Array<readonly [PriceChangeField, PriceFilter]> = [];
  for (const field of PRICE_CHANGE_FIELDS) {
    const range = criteria[field];
    if (range) priceChanges.push([field, range]);
  }
  return {
    common: compileCommon(criteria, criteria.searchIn ?? ['title']),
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
    priceChanges,
  };
}

function marketMatches(item: unknown, c: CompiledMarket): boolean {
  if (!isPlainObject(item)) return false; // a non-object can carry no fields to match
  if (!matchesCommon(item, c.common)) return false;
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
  if (c.resolution) {
    const resDate = str(item.resolutionDate);
    if (!resDate) return false; // the reference: a missing resolutionDate never matches a date filter
    const res = Date.parse(resDate);
    // An unparseable date (e.g. "TBD") is unknown: NaN fails every comparison, so without
    // this guard it would slip through both bounds and match any date filter.
    if (Number.isNaN(res)) return false;
    if (c.resolution.before !== undefined && res >= c.resolution.before) return false;
    if (c.resolution.after !== undefined && res <= c.resolution.after) return false;
  }
  if (c.price) {
    const price = outcomePrice(item, c.price.outcome);
    if (price === null) return false; // the reference: `if (!outcome) return false`
    if (c.price.min !== undefined && price < c.price.min) return false;
    if (c.price.max !== undefined && price > c.price.max) return false;
  }
  for (const [field, range] of c.priceChanges) {
    const change = outcomePriceChange(item, range.outcome, field);
    // An absent reference is unknown, never a fabricated zero match.
    if (change === undefined || !withinRange(change, range)) return false;
  }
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
  const markets = Array.isArray(item.markets) ? item.markets : [];
  if (c.marketCount && !withinRange(markets.length, c.marketCount)) return false;
  if (c.totalVolume) {
    // Sum published member values; an all-unknown event has no numeric total to filter.
    let total: number | null = null;
    for (const market of markets) {
      const volume24h = isPlainObject(market) ? knownNum(market.volume24h) : null;
      if (volume24h !== null) total = (total ?? 0) + volume24h;
    }
    if (total === null || !withinRange(total, c.totalVolume)) return false;
  }
  return true;
}

/** The plain-string criteria form: a case-insensitive title substring match. */
function filterByTitle(items: unknown[], query: string): unknown[] {
  const q = query.toLowerCase();
  return items.filter((item) => isPlainObject(item) && lowerIncludes(item.title, q));
}

/** Filter the CALLER-supplied markets by criteria (reference filterMarkets parity). Echoes the
 *  matching input objects unchanged: we read fields, we never rewrite them. */
export function filterMarkets(
  items: unknown[],
  criteria: string | MarketFilterCriteria,
): unknown[] {
  if (typeof criteria === 'string') return filterByTitle(items, criteria);
  const compiled = compileMarket(criteria);
  return items.filter((m) => marketMatches(m, compiled));
}

/** Filter the CALLER-supplied events by criteria (reference filterEvents parity). */
export function filterEvents(items: unknown[], criteria: string | EventFilterCriteria): unknown[] {
  if (typeof criteria === 'string') return filterByTitle(items, criteria);
  const compiled: CompiledEvent = {
    // Events have no outcomes field to search, as in the reference predicate.
    common: { ...compileCommon(criteria, criteria.searchIn ?? ['title']), inOutcomes: false },
    marketCount: criteria.marketCount,
    totalVolume: criteria.totalVolume,
  };
  return items.filter((e) => eventMatches(e, compiled));
}
