// pm-scanner-phase3.ts: mirrors the OpenAPI PmScannerPhase3* and PmScannerFuturesHedge* schemas
// (Board #81). The three GET feeds (neg-risk, logical, opposing-bids) answer the same bare page
// object as the other scanner feeds, with a 1..500 limit; POST /v1/pm-scanner/futures-hedge is a
// stateless calculator behind the usual `success` envelope. The strict checks below only judge
// wire shape and the honest arbitrage label; they hold no pricing math.
import { isIsoDateTime, type PmScannerLabel, type PmScannerPagingParams } from './pm-scanner.js';

/** Phase 3 pages allow up to 500 rows (Phase 1 and 2 feeds stop at 200). */
export const PM_SCANNER_PHASE3_MAX_LIMIT = 500;

// ---- GET feed params -----------------------------------------------------------------------

/** Filters shared by the three Phase 3 GET feeds. limit is 1..500 (default 50), offset 0..10000. */
export interface PmScannerPhase3Params extends PmScannerPagingParams {
  /** One of the 16 served prediction-market venues; matches a row when any leg is on it. */
  venue?: string;
  /** true keeps only executable rows; false applies no filter. */
  executableOnly?: boolean;
  /** USD; keeps rows whose worstCaseNetProfit is non-null and at least this value. */
  minWorstCaseNetProfit?: number;
}

export type PmScannerNegRiskStrategy =
  | 'all_yes_complete_set'
  | 'all_no_complete_set'
  | 'convert_no_to_yes';

export interface PmScannerNegRiskParams extends PmScannerPhase3Params {
  strategy?: PmScannerNegRiskStrategy;
}

/** logical and opposing-bids also filter on the verified match pair score, in [80, 100]. */
export interface PmScannerPairScoreParams extends PmScannerPhase3Params {
  minPairScore?: number;
}
export type PmScannerLogicalParams = PmScannerPairScoreParams;
export type PmScannerOpposingBidsParams = PmScannerPairScoreParams;

// ---- GET feed rows -------------------------------------------------------------------------

/** One walked leg: buy or sell one side of one venue market. */
export interface PmScannerPhase3Leg {
  venue: string;
  marketId: string;
  marketPk: string;
  outcomeIndex: number;
  side: 'yes' | 'no';
  action: 'buy' | 'sell';
  tokenId: string;
  /** Walked price strictly in (0, 1) dollars per contract. */
  price: number;
  depth: number;
  asOf: string;
}

/** Fields shared by every Phase 3 row. `label` is "arbitrage" only when every live gate passed. */
export interface PmScannerPhase3RowBase {
  rowKey: string;
  label: PmScannerLabel;
  executable: boolean;
  indicative: boolean;
  reasons: string[];
  contracts: number;
  totalCost: number;
  worstCaseNetProfit: number | null;
  bestCaseNetProfit: number | null;
  legs: PmScannerPhase3Leg[];
  asOf: string;
  expiresAtMs: number;
}

export interface PmScannerNegRiskRow extends PmScannerPhase3RowBase {
  negRiskMarketId: string;
  strategy: PmScannerNegRiskStrategy;
  siblingCount: number;
}

export interface PmScannerPhase3PairScore {
  propA: number;
  propB: number;
  score: number;
  relationKind: 'implies' | 'mutually_exclusive' | 'exhaustive_partition';
  evidenceSource: string;
}

export interface PmScannerLogicalRow extends PmScannerPhase3RowBase {
  relationId: string;
  pairScores: PmScannerPhase3PairScore[];
}

export interface PmScannerOpposingBidRow extends PmScannerPhase3RowBase {
  pairKey: string;
  pairScore: number;
  /** Bid on venue B minus ask on venue A, per contract. */
  spread: number;
}

// ---- POST /v1/pm-scanner/futures-hedge -----------------------------------------------------

export type PmScannerFuturesHedgeMode = 'equal_profit' | 'breakeven_hedge' | 'custom';

export interface PmScannerFuturesHedgeAskLevel {
  /** Strictly in (0, 1). */
  price: number;
  /** Positive contracts at this level. */
  size: number;
}

export interface PmScannerFuturesHedgeFeeMeta {
  category?: string;
  perMarketRate?: number | null;
  bookKind?: 'clob' | 'amm';
}

/** The existing position being hedged. */
export interface PmScannerFuturesHedgePosition {
  venue: string;
  contracts: number;
  /** Strictly in (0, 1). */
  entryPrice: number;
  feesPaidUsd?: number;
  costBasisIncludesFees?: boolean;
}

/** The hedge quote: a hypothetical `quotePrice`, or walked `askLevels`. */
export interface PmScannerFuturesHedgeQuote {
  venue: string;
  quotePrice?: number;
  askLevels?: PmScannerFuturesHedgeAskLevel[];
  liveBook?: boolean;
  synthetic?: boolean;
  bookAgeMs?: number;
  /** Freshness ceiling in ms (server default 60000). */
  maxBookAgeMs?: number;
  maxContracts?: number;
  feeMeta?: PmScannerFuturesHedgeFeeMeta;
}

export interface PmScannerFuturesHedgeRequest {
  position: PmScannerFuturesHedgePosition;
  hedge: PmScannerFuturesHedgeQuote;
  complementaryIdentityVerified: boolean;
  mode: PmScannerFuturesHedgeMode;
  /** Required non-negative integer when mode is custom; rejected for other modes. */
  customContracts?: number;
}

export interface PmScannerFuturesHedgeCost {
  askUsd: number;
  takerFeeUsd: number;
  upfrontGasUsd: number;
}

export interface PmScannerFuturesHedgeScenarios {
  positionWinsUsd: number;
  hedgeWinsUsd: number;
  worstCasePnlUsd: number;
  bestCasePnlUsd: number;
}

export interface PmScannerFuturesHedgeResult {
  mode: PmScannerFuturesHedgeMode | 'infeasible';
  quoteSource: 'live_orderbook' | 'caller_hypothetical';
  liveFillable: boolean;
  costBasisComplete: boolean;
  complementaryIdentityVerified: boolean;
  hedgeContracts: number | null;
  maxSearchContracts: number;
  hedgeCost: PmScannerFuturesHedgeCost | null;
  scenarios: PmScannerFuturesHedgeScenarios | null;
  /** Non-null only when identity is verified, the cost basis is complete and the worst case is
   *  positive. */
  lockedProfitUsd: number | null;
  reasons: string[];
  assessedAt: string;
}

// ---- Strict wire checks --------------------------------------------------------------------

type Rec = Record<string, unknown>;
const isRecord = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const isFinite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isFiniteOrNull = (v: unknown): boolean => v === null || isFinite(v);
const isNonBlank = (v: unknown): boolean => typeof v === 'string' && v.trim().length > 0;
const isStringList = (v: unknown): boolean =>
  Array.isArray(v) && v.length === Object.keys(v).length && v.every((s) => typeof s === 'string');
/** A dense, non-empty array (a sparse hole never counts as an element). */
const isDenseNonEmpty = (v: unknown): v is unknown[] =>
  Array.isArray(v) && v.length > 0 && v.length === Object.keys(v).length;

/** A Phase 3 row must carry a real zoned `asOf` on itself and on every leg, and may carry the
 *  "arbitrage" label only when it is executable, non-indicative and has a positive worst case. */
export function isPmScannerPhase3Row(item: unknown): boolean {
  if (!isRecord(item)) return false;
  const { label, executable, indicative, worstCaseNetProfit: worst } = item;
  if (label !== 'arbitrage' && label !== 'indicative price discrepancy') return false;
  const shapeOk =
    isNonBlank(item.rowKey) &&
    typeof executable === 'boolean' &&
    typeof indicative === 'boolean' &&
    isStringList(item.reasons) &&
    isFiniteOrNull(worst) &&
    isIsoDateTime(item.asOf) &&
    Number.isSafeInteger(item.expiresAtMs) &&
    (item.expiresAtMs as number) >= 1 &&
    isDenseNonEmpty(item.legs) &&
    item.legs.every((leg) => isRecord(leg) && isIsoDateTime(leg.asOf));
  if (!shapeOk) return false;
  return label !== 'arbitrage' || (executable && !indicative && isFinite(worst) && worst > 0);
}

const HEDGE_MODES = new Set(['equal_profit', 'breakeven_hedge', 'custom', 'infeasible']);
const QUOTE_SOURCES = new Set(['live_orderbook', 'caller_hypothetical']);

/** A hedge result must name a known mode and quote source, carry a zoned `assessedAt`, and may
 *  report `lockedProfitUsd` only under verified identity, a complete cost basis and a positive
 *  worst case. */
export function isPmScannerFuturesHedgeResult(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const v = value;
  const shapeOk =
    HEDGE_MODES.has(v.mode as string) &&
    QUOTE_SOURCES.has(v.quoteSource as string) &&
    typeof v.liveFillable === 'boolean' &&
    typeof v.costBasisComplete === 'boolean' &&
    typeof v.complementaryIdentityVerified === 'boolean' &&
    (v.hedgeContracts === null || Number.isSafeInteger(v.hedgeContracts)) &&
    (v.scenarios === null || isRecord(v.scenarios)) &&
    isStringList(v.reasons) &&
    isIsoDateTime(v.assessedAt);
  if (!shapeOk) return false;
  if (v.lockedProfitUsd === null) return true;
  const worst = isRecord(v.scenarios) ? v.scenarios.worstCasePnlUsd : undefined;
  return (
    isFinite(v.lockedProfitUsd) &&
    v.lockedProfitUsd > 0 &&
    v.complementaryIdentityVerified === true &&
    v.costBasisComplete === true &&
    isFinite(worst) &&
    worst > 0
  );
}
