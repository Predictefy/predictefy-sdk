// pm-scanner.ts: mirrors the OpenAPI PmScanner* schemas for the six GET /v1/pm-scanner/* feeds
// (Board #79/#80). Each feed answers one bare page object, not the usual `success` envelope.

/** `ok` is a live snapshot page. `unavailable` is only ever served with a 503 (an error). */
export type PmScannerPageStatus = 'ok' | 'unavailable';

/** One page of a feed. `total` counts live rows that pass the filters, before pagination. */
export interface PmScannerPage<T> {
  status: PmScannerPageStatus;
  snapshotGeneratedAtMs: number | null;
  snapshotExpiresAtMs: number | null;
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
  items: T[];
  /** true only while an expired snapshot is inside its refresh grace window; omitted when fresh. */
  refreshing?: boolean;
}

/** Paging shared by every feed. limit is 1..200 (default 50); offset is 0..10000 on the Phase 2
 *  feeds and any non-negative integer on arbitrage. */
export interface PmScannerPagingParams {
  limit?: number;
  offset?: number;
}

// ---- GET /v1/pm-scanner/arbitrage ----------------------------------------------------------

export type PmScannerArbitrageKind =
  | 'two_way'
  | 'three_way_1x2'
  | 'same_line_spread'
  | 'same_line_total'
  | 'same_line_team_total'
  | 'same_line_player_prop'
  | 'same_market_yes_no'
  | 'multi_way_outright';

export interface PmScannerArbitrageParams extends PmScannerPagingParams {
  kind?: PmScannerArbitrageKind;
  venue?: string;
  fixtureId?: string;
  /** true keeps only rows that earned the "arbitrage" label. */
  executableOnly?: boolean;
  minNetEdge?: number;
  minRoi?: number;
}

export type PmScannerLabel = 'arbitrage' | 'indicative price discrepancy';

/** One priced leg. Fills, fee context and the selected outcome are internal and never served. */
export interface PmScannerArbitrageLeg {
  venue: string;
  canonicalMarketId: string;
  side: 'yes' | 'no';
  asOf: string | null;
  bookSource: string | null;
  live: boolean | null;
  executable: boolean;
  reasons: string[];
  note?: string;
  vwap: number | null;
  cost: number | null;
  fee: number | null;
  feeBasis?: string;
  filled: number;
  fullyFilled: boolean;
}

export interface PmScannerArbitrageAssessment {
  contracts: number;
  legs: PmScannerArbitrageLeg[];
  payouts: number[] | null;
  payout: number | null;
  settlementFee: number | null;
  networkFee: number | null;
  totalCost: number | null;
  netEdge: number | null;
  roi: number | null;
  executable: boolean;
  reasons: string[];
  label: PmScannerLabel;
}

export interface PmScannerArbitrageOpportunity {
  opportunityId: string;
  kind: PmScannerArbitrageKind;
  shape: string | null;
  outcomes: string[];
  line: number | null;
  period: string | null;
  /** Raw match score as supplied; never zero-imputed. */
  matchScore: number | null;
  fixtureId: string | null;
  lineTeamId: string | null;
  participantId: string | null;
  stat: string | null;
  venues: string[];
  executable: boolean;
  label: PmScannerLabel;
  contracts: number | null;
  netEdge: number | null;
  roi: number | null;
  asOf: string;
  reasons: string[];
  assessment: PmScannerArbitrageAssessment | null;
}

export type PmScannerArbitragePage = PmScannerPage<PmScannerArbitrageOpportunity>;

// ---- Phase 2 feeds -------------------------------------------------------------------------

export type PmScannerDiscreteLineKind = 'over' | 'under' | 'spread_home' | 'spread_away' | 'exact';
export type PmScannerPushPolicy = 'refund' | 'loss' | 'win';

/** Settlement rule of the bought position (the side is already applied). */
export interface PmScannerLineRule {
  kind: PmScannerDiscreteLineKind;
  line: number;
  pushPolicy?: PmScannerPushPolicy;
}

/** The ladder (one market family on one fixture) a row prices. */
export interface PmScannerLadderRef {
  ladderKey: string;
  fixtureId: string;
  marketType: string;
  period: string;
  lineTeamId: string | null;
  participantId: string | null;
  stat: string | null;
}

/** One bought position on one venue market. */
export interface PmScannerLeg {
  venue: string;
  marketId: string;
  marketPk: string;
  outcomeIndex: number;
  purchasedSide: 'yes' | 'no';
  tokenId: string;
  rule: PmScannerLineRule;
  price: number;
  depth: number;
  asOf: string;
}

/** Filters shared by every Phase 2 feed. */
export interface PmScannerFeedFilterParams extends PmScannerPagingParams {
  fixtureId?: string;
  marketType?: string;
  period?: string;
  /** Matches any leg, the target, the quote, or a venuePrice movement's venue. */
  venue?: string;
}
/** Ladder feeds also filter on the ladder's stat and participant. */
export interface PmScannerLadderFilterParams extends PmScannerFeedFilterParams {
  stat?: string;
  participantId?: string;
}

// ---- GET /v1/pm-scanner/middles and /low-hold ----------------------------------------------

export type PmScannerMiddleClass = 'guaranteed_middle' | 'middle';
export type PmScannerLowHoldClass = 'zero_hold' | 'low_hold';

export interface PmScannerMiddlesParams extends PmScannerLadderFilterParams {
  /** true keeps only guaranteed middles; false applies no filter. */
  guaranteedOnly?: boolean;
  classification?: PmScannerMiddleClass;
  minDoubleWinProfit?: number;
}

export interface PmScannerLowHoldParams extends PmScannerLadderFilterParams {
  maxEffectiveHold?: number;
  classification?: PmScannerLowHoldClass;
}

export interface PmScannerCurveRow<C extends string> extends PmScannerLadderRef {
  rowKey: string;
  classification: C;
  isGuaranteed: boolean;
  label: PmScannerLabel;
  contracts: number;
  worstCasePayoff: number;
  bestCasePayoff: number;
  totalCapitalAtRisk: number;
  effectiveHold: number;
  doubleWinProfit: number | null;
  middleRange: { from: number | null; to: number | null } | null;
  legs: PmScannerLeg[];
  /** Why the row is not a guarantee, for example 'guarantee_prohibited_cancellation_unmodeled'. */
  reasons?: string[];
  asOf: string;
  expiresAtMs: number;
}
export type PmScannerMiddleRow = PmScannerCurveRow<PmScannerMiddleClass>;
export type PmScannerLowHoldRow = PmScannerCurveRow<PmScannerLowHoldClass>;

// ---- GET /v1/pm-scanner/plus-ev ------------------------------------------------------------

/** There is deliberately no void-model flag: the feed always serves clean-row LFMP +EV. */
export interface PmScannerPlusEvParams extends PmScannerLadderFilterParams {
  minEvRoi?: number;
  /** 0..1. A row with a null confidence never passes. */
  minConfidence?: number;
}

export interface PmScannerPlusEvRow extends PmScannerLadderRef {
  rowKey: string;
  selectionKey: string;
  target: PmScannerLeg;
  contracts: number;
  fairProbability: number;
  /** The consensus win probability of the bought side on strict markets. On LFMP markets it is
   *  the martingale-implied expected settlement payout per $1 contract. */
  winProbability: number;
  evPerContract: number;
  evTotal: number;
  evRoi: number | null;
  confidence: number | null;
  sourceVenues: string[];
  label: 'indicative price discrepancy';
  asOf: string;
  expiresAtMs: number;
}

// ---- GET /v1/pm-scanner/best-odds ----------------------------------------------------------

export interface PmScannerBestOddsParams extends PmScannerLadderFilterParams {
  selectionKey?: string;
  /** 1..10000. maxRank=1 keeps the best surviving quote per selection. */
  maxRank?: number;
}

export interface PmScannerBestOddsRow extends PmScannerLadderRef {
  rowKey: string;
  selectionKey: string;
  rank: number;
  quote: PmScannerLeg;
  expiresAtMs: number;
}

// ---- GET /v1/pm-scanner/line-movements -----------------------------------------------------

export interface PmScannerLineMovementsParams extends PmScannerFeedFilterParams {
  kind?: 'mainLine' | 'venuePrice';
}

export interface PmScannerLineMovementRow {
  rowKey: string;
  kind: 'mainLine' | 'venuePrice';
  fixtureId: string;
  marketType: string;
  period: string;
  lineTeamId: string | null;
  line: number | null;
  selection: string | null;
  venue: string | null;
  marketId: string | null;
  outcomeId: string | null;
  priceBasis: 'gross' | 'net' | null;
  /** Lines for mainLine rows, basis points for venuePrice rows. */
  from: number;
  to: number;
  fromTs: string;
  toTs: string;
  expiresAtMs: number;
}

// ---- Strict wire-body checks ---------------------------------------------------------------

/** How a bare scanner body reads for a given HTTP status. */
export type PmScannerBodyKind = 'ok' | 'unavailable' | 'invalid';

const ISO_WITH_ZONE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/;

/** True for an ISO-8601 date-time string that carries a timezone and names a real calendar
 *  instant (rejects 2026-02-30, hour 24, minute or second 60, and offsets past 23:59). */
export function isIsoDateTime(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const m = ISO_WITH_ZONE.exec(value);
  if (!m) return false;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  if (hour > 23 || minute > 59 || second > 59) return false;
  if (m[7] !== undefined && (Number(m[7]) > 23 || Number(m[8]) > 59)) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day &&
    Number.isFinite(Date.parse(value))
  );
}

const isCount = (v: unknown): boolean => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const isPageLimit = (v: unknown, max: number): boolean =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 1 && v <= max;
const isMsOrNull = (v: unknown): boolean =>
  v === null || (typeof v === 'number' && Number.isInteger(v));

/** Classifies a bare page body. A 200 must be a full `ok` page, a 503 only the exact empty
 *  `unavailable` page without `refreshing`; anything else is `invalid`. `checkItem` lets a feed vet each row, and
 *  `maxLimit` is the feed's page-size ceiling (200, or 500 on the Phase 3 feeds). */
export function classifyPmScannerBody(
  body: unknown,
  status: number,
  checkItem?: (item: unknown) => boolean,
  maxLimit = 200,
): PmScannerBodyKind {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return 'invalid';
  const b = body as Record<string, unknown>;
  const shapeOk =
    isMsOrNull(b.snapshotGeneratedAtMs) &&
    isMsOrNull(b.snapshotExpiresAtMs) &&
    isCount(b.total) &&
    isPageLimit(b.limit, maxLimit) &&
    isCount(b.offset) &&
    typeof b.hasMore === 'boolean' &&
    Array.isArray(b.items) &&
    // Optional, but a present non-boolean fails closed (Python SDK parity).
    (!('refreshing' in b) || typeof b.refreshing === 'boolean');
  if (!shapeOk) return 'invalid';
  const items = b.items as unknown[];
  if (status === 200 && b.status === 'ok') {
    // A refreshing page never has rows, so one that claims rows or more pages fails closed.
    if (b.refreshing === true && (items.length > 0 || b.total !== 0 || b.hasMore !== false)) {
      return 'invalid';
    }
    return !checkItem || items.every((i) => checkItem(i)) ? 'ok' : 'invalid';
  }
  if (
    status === 503 &&
    b.status === 'unavailable' &&
    !('refreshing' in b) &&
    items.length === 0 &&
    b.total === 0 &&
    b.hasMore === false &&
    b.snapshotGeneratedAtMs === null &&
    b.snapshotExpiresAtMs === null
  ) {
    return 'unavailable';
  }
  return 'invalid';
}

/** An arbitrage row must carry a real, zoned ISO `asOf`. */
export function isPmScannerArbitrageItem(item: unknown): boolean {
  return (
    typeof item === 'object' &&
    item !== null &&
    isIsoDateTime((item as Record<string, unknown>).asOf)
  );
}

// ---- Query serialization -------------------------------------------------------------------

/** A finite number as a plain decimal string: never `1e-7`, and `-0` is `0`. A non-finite value
 *  is left as `String(value)` so the server rejects it. */
export function formatPlainDecimal(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  if (value === 0) return '0';
  const text = String(Math.abs(value));
  let plain = text;
  if (/e/i.test(text)) {
    const [mantissa = '', exp = '0'] = text.toLowerCase().split('e');
    const [whole = '', frac = ''] = mantissa.split('.');
    const digits = whole + frac;
    const point = whole.length + Number(exp);
    if (point <= 0) plain = `0.${'0'.repeat(-point)}${digits}`;
    else if (point >= digits.length) plain = digits + '0'.repeat(point - digits.length);
    else plain = `${digits.slice(0, point)}.${digits.slice(point)}`;
  }
  return value < 0 ? `-${plain}` : plain;
}

const DECIMAL_FILTERS = [
  'minNetEdge',
  'minRoi',
  'minDoubleWinProfit',
  'minEvRoi',
  'minConfidence',
  'maxEffectiveHold',
  'minWorstCaseNetProfit',
  'minPairScore',
] as const;

/** Copies the params, rewriting each decimal filter through formatPlainDecimal. */
export function pmScannerQuery(params: object): Record<string, unknown> {
  const out: Record<string, unknown> = { ...params };
  for (const key of DECIMAL_FILTERS) {
    const v = out[key];
    if (typeof v === 'number') out[key] = formatPlainDecimal(v);
  }
  return out;
}
