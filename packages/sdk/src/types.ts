// types.ts — @predictefy/sdk public types (zero runtime; aligned with package conventions).
// Hand-written from openapi/openapi.yaml (the drift-gated spec) + the /v1
// cluster/discrepancy DTOs and the /v1/billing/checkout contract. The SDK is a THIN
// typed client: these mirror the wire shapes, they never reinterpret them.
import type {
  AccountBalanceRow,
  AccountPositionRow,
  AccountResourceResult,
} from './account/types.js';
import type { PredictefyError } from './errors.js';

/** Product venues served by the hosted API. */
export type Exchange =
  | 'polymarket'
  | 'kalshi'
  | 'smarkets'
  | 'opinion'
  | 'myriad'
  | 'gemini'
  | 'hyperliquid'
  | 'limitless'
  | 'polymarket_us'
  | 'rain'
  | 'predictfun'
  | 'sxbet'
  // Phase-1 read venues (#641/#644/#647): catalog + order books, plus a public tape on
  // pascal only. Their isolated execution routes are no longer default-off — pascal and XO
  // were production-armed 2026-08-15 (pascal build/submit/cancel, XO build/submit), while
  // PRED stays switched off since 2026-08-13 because the venue refuses platform-key submits.
  | 'pascal'
  | 'xo'
  | 'pred'
  // Keyless reads plus a server execution route production-armed 2026-08-15 (build + submit).
  | 'predictstreet'
  // CFTC-regulated US sports prediction exchange (NBX v2 REST API).
  | 'novig';

/** A venue, or `router` — the all-venues union (list verbs only). */
export type ExchangeOrRouter = Exchange | 'router';

/** Autocompletes the known set but accepts any string (future venues, sandboxes). */
export type ExchangeName = ExchangeOrRouter | (string & {});

// ---------------------------------------------------------------------------
// Envelope pieces ({success, data, meta?, page?} — see openapi.yaml BaseResponse)
// ---------------------------------------------------------------------------

/** Catalog rows can be serve-time overlaid; archives never create catalog rows.
 *  'overlay-stale' (2026-11-20): a Kalshi price from an older overlay observation, still newer
 *  than the catalog, served on market, event and related-market reads only. */
export type CatalogProvenanceSource =
  | 'venue-rest'
  | 'predictefy-live'
  | 'fixture'
  | 'overlay'
  | 'overlay-stale';

/** How a served 24-hour market-volume value was obtained. */
export type Volume24hSource = 'venue' | 'derived_cumulative' | 'derived_tape';

/** Provenance summary for an event's sum of member-market 24-hour volumes. */
export interface Volume24hAggregateSource {
  sources: Volume24hSource[];
  partial: boolean;
}

/** Books and trades can contain historical observations; inspect their timestamps. */
export type LiveDataProvenanceSource = 'venue-rest' | 'predictefy-live' | 'archive' | 'fixture';

/** Trader Intelligence either reads Predictefy's store or the venue directly. */
export type TraderProvenanceSource = 'predictefy-store' | 'venue-rest';

/** Bridge metadata names the provider that produced the quote or status response. */
export type BridgeProvenanceSource = 'glide' | 'lifi';

/** Stored matched-cluster projections are never serve-time price-overlaid. */
export type StoredCatalogProvenanceSource = Exclude<
  CatalogProvenanceSource,
  'overlay' | 'overlay-stale'
>;

/** Closed union across public prediction-market object-form provenance. */
export type ProvenanceSource =
  | CatalogProvenanceSource
  | LiveDataProvenanceSource
  | TraderProvenanceSource
  | BridgeProvenanceSource;

/** Broad SDK envelope provenance; record DTOs use the narrower shapes below. */
export interface Provenance {
  source: ProvenanceSource;
}

export interface CatalogProvenance {
  source: CatalogProvenanceSource;
}

export interface LiveDataProvenance {
  source: LiveDataProvenanceSource;
}

export interface StoredCatalogProvenance {
  source: StoredCatalogProvenanceSource;
}

export interface TraderProvenance {
  source: TraderProvenanceSource;
}

export interface BridgeProvenance {
  source: BridgeProvenanceSource;
}

/** Per-venue capability flags carried on every market. */
export interface Capabilities {
  read: boolean;
  trade: boolean;
  depth: boolean;
  history: boolean;
}

export interface DiscrepancyTimings {
  booksMs: number;
  recomputeMs: number;
  totalMs: number;
}

/** The short-window venue-read acknowledgement on fetchMarket (2026-11-10, issue #2899).
 *  Present only when the server's dark lane is on and served the request. */
export interface ShortWindowResponseMeta {
  /** exact-venue-read serves a mapped venue record for a catalog miss; fresh-price replaces
   *  the stored price of an open market closing within the hour. */
  lane: 'exact-venue-read' | 'fresh-price';
  source: 'venue-rest';
  /** exact-venue-read only: the request key that resolved the venue record. */
  lookup?: 'market_id' | 'slug';
  /** The venue read instant; for a cache hit it is the original read, not the hit time. */
  fetchedAt: string;
  cache: 'hit' | 'miss';
  ttlSeconds: number;
  /** fresh-price only: the served outcomes whose price this read replaced. */
  refreshedOutcomes?: string[];
}

/** Envelope metadata: list summaries and explicit exact-detail acknowledgements. */
export interface ResponseMeta {
  /** Exact Polymarket detail only; confirms catalog serving, not execution eligibility. */
  detailProfile?: 'polymarket-native-catalog-v1';
  nativeLookup?: { kind: 'tokenId' | 'conditionId'; value: string; marketId: string };
  /** 2026-11-10: the short-window venue-read acknowledgement; never with detailProfile. */
  shortWindow?: ShortWindowResponseMeta;
  /** Explicit bounded full-group event profile acknowledgements, including empty pages. */
  searchProfile?: 'event-keyword-full-v1';
  topicProfile?: 'event-native-topic-v1';
  topic?: 'iran' | 'geopolitics';
  topicCorpus?: 'member-native-category-tags-v1';
  topicMatch?: 'ascii-case-whitespace-whole-field-v1';
  searchCorpus?: 'member-question-title-v1';
  searchMode?: 'lexical';
  /** 2026-11-07: Lexical fallback disclosure, retained on cursor pages; absent otherwise. */
  searchFallback?: {
    requestedMode: 'semantic' | 'hybrid';
    servedMode: 'lexical';
    reason: 'timeout' | 'index_unavailable';
  };
  searchMatch?: 'word';
  query?: string;
  searchSynonymsRevision?: string;
  aggregateScope?: 'eligible-members-v1';
  aggregatePolicy?: 'all-known-compatible-units-v1';
  representativePolicy?: 'full-group-price-volume-liquidity-v1';
  pagination?: 'mutable-offset';

  /** Applied totalVolume catalog ordering, or volume with the explicit event keyword profile. */
  sort?: 'totalVolume' | 'volume';
  sortDir?: 'asc' | 'desc';
  /** Applied explicit event-list undated mode, including empty pages; absent when omitted. */
  undated?: 'exclude' | 'include' | 'only';
  /** 2026-11-10 (T1): present only on a page served by the closed-events pack, which is off
   *  by default. captureTime is RFC 3339 and precedes the grouped rank scan. Ranks and
   *  totals age until refresh; member rows are current observations. */
  closedEventPack?: { loadedAt: string; captureTime: string };
  /** Snapshot freshness (ISO); for a stale cluster total, its last exact-count time. */
  asOf?: string | null;
  provenance?: Provenance;
  /** True when the response includes live order-book values. */
  live?: boolean;
  /** True when live quotes were requested/defaulted but the server has no book fetcher wired. */
  liveUnavailable?: boolean;
  /** Present ⇔ `page.total` is null: why the matches were not counted. */
  totalUnavailable?: string;
  /** Populated on discrepancies-list responses when the request passed `live=true`. */
  timings?: DiscrepancyTimings;
  /** 2026-10-05: Venues the server applied for pairVenues; if missing, the filter was not applied. */
  pairVenues?: string[];
  // 2026-10-10: Applied UTC ISO millisecond bounds, present only when supplied and accepted.
  closeAfter?: string;
  closeBefore?: string;
  /** 2026-10-05: Exposes the label cap without dropping pairs or changing pagination.
   *  Present and true only when a page has more than 1,000 pairs to label; absent otherwise.
   *  Applies to fetchMarketMatches, fetchMatches, fetchMatchedMarkets, fetchMatchedPrices,
   *  compareMarketPrices, fetchHedges, fetchMatchedMarketClusters (rawMatches across the page),
   *  and /v1/discrepancies (stored or live). Pairs beyond the cap have unavailable labels. */
  matchQualityTruncated?: true;
  /** 2026-12-24: True when resolution verdicts could not be loaded for some pairs, on the same
   *  routes. Those pairs have unavailable labels, or are withheld from /v1/discrepancies when it
   *  requires a verdict, so a later request can return more. Absent otherwise and on older servers. */
  matchQualityDegraded?: true;
  /** Rows the SERVER sent for this page, before any client-side narrowing (conditional
   *  lists set it): `rawCount > length` means the page was narrowed, and its cursor still
   *  belongs to the unnarrowed page. */
  rawCount?: number;
  /** Captured enrichment generation and per-window coverage for publication-backed lists. */
  generation?: number;
  coverage?: Record<PriceChangeWindow, MoversWindowCoverage>;
  /** WHY (2026-11-06): Older servers omit freshness disclosure. */
  freshness?: 'fresh' | 'bounded_stale';
  ageSeconds?: number;
  hardExpiresAt?: string;
  /** Totals count at most resultLimit matching rows; truncated marks additional matches. */
  bounded?: boolean;
  resultLimit?: number;
  truncated?: boolean;
  [extra: string]: unknown;
}

export interface MoversWindowCoverage {
  eligible: number;
  evaluated: number;
  withValue: number;
  oldestEvaluatedAtMs: number | null;
}

/** 2026-10-29: counts for a bounded partial publication served instead of a 503. */
export interface MoversPublicationCoverage {
  partial: boolean;
  eligible: number;
  captured: number;
  omitted: number;
  /** @deprecated Always null. Use `partial` to know whether the list is incomplete. */
  reason: 'outcome_capacity' | 'failed_chunks' | null;
  pastCloseExcluded: number;
  /** @deprecated Always 0. Use `partial` and `omitted`. */
  failedChunks: number;
  staleOmitted: number;
  /** Present only when the producer breaks the omitted count out by venue. */
  omittedByVenue?: Record<string, number>;
}

/** Required publication metadata on the dedicated movers response. */
export interface MoverResponseMeta extends ResponseMeta {
  /** WHY (2026-11-06): Optional even on movers for older-server compatibility. */
  freshness?: 'fresh' | 'bounded_stale';
  ageSeconds?: number;
  hardExpiresAt?: string;
  /** Only the explicit landing-relative24h-v1 profile emits these acknowledgements. */
  profile?: 'landing-relative24h-v1';
  unit?: 'relative_change';
  window?: '24h';
  rowPolicy?:
    | 'representative-sxbet-both-predictfun-index1-v1'
    | 'representative-sxbet-predictfun-hyperliquid-native-v1';
  volumePolicy?: 'native-24h-floor-v1';
  volume24hMin?: 100 | 500;
  venues?: string[];
  measuredCoverage?: Record<string, { eligible: number; measured: number; unavailable: number }>;
  /** 2026-10-29: true when this response is a bounded partial publication. */
  partial?: boolean;
  publication?: MoversPublicationCoverage;
  asOf: string;
  provenance: CatalogProvenance;
  generation: number;
  coverage: Record<PriceChangeWindow, MoversWindowCoverage>;
  bounded: true;
  resultLimit: 10000;
  truncated: boolean;
}

/** Offset/limit page envelope on list verbs. */
export interface Page {
  limit: number;
  offset: number;
  /** Total matching rows, or `null` when the total was NOT computed — never a fabricated
   *  0. The page is the product and the count is metadata, so routes may warm the count
   *  off-request or abandon a budget overrun while the page still ships.
   *  Walk the result set with `hasMore` / `nextCursor`, which stay correct either way. */
  total: number | null;
  /** Whether another page exists — decided by a row fetched beyond the requested limit,
   *  so it remains honest when `total` is null. */
  hasMore: boolean;
  /** Opaque cursor for the next page; null for the explicit mutable-offset event profile. */
  nextCursor?: string | null;
}

/** The error payload inside a `{success:false}` envelope. */
export interface ErrorDetail {
  message: string;
  code: string;
  retryable?: boolean;
  /** Opaque server request id for support, logs, and incident quotes. */
  requestId?: string;
  exchange?: string | null;
  /** Structured context for this `code`, for example `{ headRevision }` or `{ issues }`. */
  details?: Record<string, unknown>;
}

/** A list result: the data array itself, with page/meta attached. The nextCursor convenience property omits wire nulls. */
export type PageOf<T> = T[] & { page?: Page; meta?: ResponseMeta; nextCursor?: string };

/** 2026-10-29: trade pages type archive coverage as a page range,
 *  not the movers per-window record that ResponseMeta carries. */
export type TradePageMeta = Omit<ResponseMeta, 'coverage'> & {
  /** Restated: ResponseMeta's `[extra: string]: unknown` index signature survives Omit,
   *  so the named fields needed on a trade page are declared here explicitly. */
  asOf?: string | null;
  provenance?: Provenance;
  /** Archive page bounds; null when coverageStatus is none or unavailable. */
  coverage?: { from: string; to: string } | null;
  /** Archive trade-page coverage outcome; present when `provenance.source` is `archive`. */
  coverageStatus?: 'complete' | 'none' | 'unavailable';
  /** Archive pagination cursor emitted inside meta on paginated archive responses. */
  nextCursor?: string | null;
  /** Present on empty archived responses when the server classified why no trades were returned. */
  emptyReason?: string;
};

/** fetchTrades list result: Trade[] with its page and trade-page meta attached. */
export type TradePage = Trade[] & { page?: Page; meta?: TradePageMeta; nextCursor?: string };

// ---------------------------------------------------------------------------
// Request params (public API vocabulary — mirrored from openapi.yaml)
// ---------------------------------------------------------------------------

export type MarketStatus = 'active' | 'inactive' | 'closed' | 'resolved' | 'all';
export type MarketSort =
  | 'volume'
  | 'totalVolume'
  | 'liquidity'
  | 'newest'
  | 'closeDate'
  | 'rewardsDailyRate'
  | 'updatedAt'
  | 'priceChange24h'
  | 'priceChange7d'
  | 'priceChange30d'
  | 'price'
  | 'lifetimeVolume';
// 2026-10-31: totalVolume ranks the all-USD lifetime sum.
// 2026-11-01: it ranks the known-member sum, so unknown members sort on
// what is known instead of nulling the whole event.
export type EventSort = 'volume' | 'totalVolume' | 'newest' | 'liquidity' | 'closeDate';
export type PriceChangeWindow = '1m' | '5m' | '15m' | '1h' | '6h' | '24h' | '7d' | '30d';
export type MoversDirection = 'gainers' | 'losers';
export type SearchIn = 'title' | 'description' | 'both';
export type SearchMode = 'lexical' | 'semantic' | 'hybrid';
export type Resolution =
  | '1s'
  | '5s'
  | '10s'
  | '30s'
  | '1m'
  | '5m'
  | '15m'
  | '30m'
  | '1h'
  | '4h'
  | '6h'
  | '1d';
export type OrderSide = 'buy' | 'sell';
export type ClusterSort = 'spread' | 'similarity' | 'venues' | 'newest';

export interface FetchPortfolioParams {
  address: string;
  venues?: string[];
}

export interface PortfolioMark {
  valueUsd: number;
  price: number;
  source: 'hot_catalog';
  asOf: string | null;
}

export interface PortfolioPnl {
  unrealizedUsd: number;
  basis: 'fills_window';
  complete: false;
}

export type PortfolioMarkReason =
  | 'catalog_unavailable'
  | 'market_not_resolvable'
  | 'price_unavailable'
  | 'size_unavailable';

export interface PortfolioPositionRow extends AccountPositionRow {
  mark: PortfolioMark | null;
  markReason?: PortfolioMarkReason;
  pnl: PortfolioPnl | null;
}

export interface PortfolioVenue {
  balances: AccountResourceResult<AccountBalanceRow[]> & { totalCount: number | null };
  positions: AccountResourceResult<PortfolioPositionRow[]> & { totalCount: number | null };
}

export interface PortfolioTotals {
  markValueUsd: number | null;
  byVenue: Record<string, number | null>;
}

export interface PortfolioResponse {
  address: string;
  venues: Record<string, PortfolioVenue>;
  totals: PortfolioTotals;
  asOf: string;
}

// ---------------------------------------------------------------------------
// Paper trading (/v1/paper/*) — a simulated per-account trading surface. Live for
// every account BY PLAN since 2026-09-11 (the beta allowlist was emptied; the per-plan
// cap is on open orders), the paper-trading switch is now only the service switch, and
// every route accepts a personal `read` or `trade` key and rejects organization keys.
// ---------------------------------------------------------------------------

export type PaperOrderStatus =
  | 'open'
  | 'partially_filled'
  | 'filled'
  | 'canceled'
  | 'expired'
  | 'rejected';

/** The virtual USD account. `reserved` is a HOLD inside `cash`; free cash is the difference. */
export interface PaperAccount {
  cash: number;
  createdAt: string;
  currency: 'USD';
  /** cash + marked position value; null when any open position cannot be marked. */
  equity: number | null;
  initialCash: number;
  reserved: number;
  resetAt: string | null;
}

/** POST /v1/paper/orders body. The Idempotency-Key header is REQUIRED alongside it. */
export interface PaperOrderCreateRequest {
  clientOrderId?: string;
  expiresAt?: string;
  marketId: string;
  outcomeId: string;
  price: number;
  side: OrderSide;
  size: number;
  tif?: 'GTC' | 'IOC' | 'FOK';
  venue: string;
}

export interface PaperFill {
  bookTs: string | null;
  fee: number;
  /** How the fee was proven; 'unverified' is a labelled zero, never a silent one. */
  feeModel: 'verified' | 'per_market' | 'unverified';
  id: string;
  liquidity: 'maker' | 'taker';
  orderId: string;
  price: number;
  rule: 'marketable_walk' | 'resting_cross' | 'settlement';
  size: number;
  ts: string;
}

export interface PaperOrder {
  avgFillPrice: number | null;
  clientOrderId: string | null;
  createdAt: string;
  expiresAt: string | null;
  feesPaid: number;
  filledSize: number;
  /** Present only on the single-order read. */
  fills?: PaperFill[];
  id: string;
  marketId: string;
  outcomeId: string;
  price: number;
  reason: string | null;
  side: OrderSide;
  size: number;
  status: PaperOrderStatus;
  tif: 'GTC' | 'IOC' | 'FOK';
  updatedAt: string;
  venue: string;
}

export interface PaperPosition {
  avgCost: number | null;
  mark: number | null;
  /** Reads mark from the catalog only; the engine owns book-bus marks. */
  markSource: 'bus' | 'catalog' | null;
  marketId: string;
  outcomeId: string;
  realizedPnl: number;
  settlement: 'pending' | 'settled' | null;
  size: number;
  unrealizedPnl: number | null;
  venue: string;
}

export interface PaperPortfolioTotals {
  equity: number | null;
  realizedPnl: number;
  unrealizedPnl: number | null;
}

export interface PaperPortfolio {
  account: PaperAccount;
  asOf: string;
  positions: PaperPosition[];
  totals: PaperPortfolioTotals;
}

/** `meta` on the paper list routes: an exact count plus a cursor that is null on the last page. */
export interface PaperListMeta {
  nextCursor: string | null;
  total: number;
}

/** One page from a paper list route, with the route's `meta` flattened onto the result. */
export interface PaperPage<T> {
  data: T[];
  /** Pass back as `cursor`; ABSENT on the last page (where the route sends null). */
  nextCursor?: string;
  /** Exact row count for the applied filter. */
  total?: number;
}

/** Cursor paging shared by every paper list route. */
export interface PaperListParams {
  cursor?: string;
  limit?: number;
}

/** listPaperOrders filters. The cursor pins the filter set it was issued for. */
export interface PaperOrdersParams extends PaperListParams {
  status?: PaperOrderStatus;
  venue?: string;
}

/** resetPaperAccount body. Omit `initialCash` to reuse the account's current baseline. */
export interface PaperAccountResetParams {
  initialCash?: number;
}

/** placePaperOrder input: the create body plus the route's REQUIRED replay key. */
export type PlacePaperOrderParams = PaperOrderCreateRequest & { idempotencyKey: string };

// ---------------------------------------------------------------------------
// Public execution service DTOs (isolated service, not proxied by reads)
// ---------------------------------------------------------------------------

export type ExecOrderStatus =
  | 'built'
  | 'signed'
  | 'submitted'
  | 'acked'
  | 'partly_filled'
  | 'filled'
  | 'failed'
  | 'expired'
  | 'canceled';

/** Server DTO from packages/execution. The SDK signs client-side and never
 *  accepts raw private keys. */
export interface ExecutionDTO {
  executionId: string;
  venue: string;
  intent: string;
  status: ExecOrderStatus;
  unsigned: unknown;
  submittedArtifact: unknown;
  venueRef: string | null;
  notionalUsd: number | null;
  feeEstimate: unknown;
  /** Platform end-user reference from the build, or null when unattributed. Present only while the
   *  platform-accounts feature is enabled on the connected execution service. */
  endUserRef?: string | null;
  error: string | null;
  /** Catalog market id recorded on the execution, when the server supplies it. */
  marketId?: string | null;
  /** Present on Hyperliquid HIP-4 builds so callers never have to infer the collateral ledger. */
  collateral?: { ledger: 'spot'; destinationDex: null };
  /** Present only on a member of a Hyperliquid multi-order (scale-order) action. */
  groupId?: string;
  /** Zero-based position of this order in the group action. Present only with groupId. */
  groupIndex?: number;
  /** Sum of the group's member notionals. Present on a multi-order build/submit response. */
  groupNotionalUsd?: number;
  /** Every order of the group, in action order. Present on a multi-order build/submit response. */
  executions?: ExecOrderGroupMember[];
  /** SDK-only result of the optional Hyperliquid funding composition step. */
  funding?: {
    status: 'not_required';
    reason: 'collateral_destination_matches_source';
    collateral: { ledger: 'spot'; destinationDex: null };
  };
  /** Venue-shaped fill payloads (opaque jsonb server-side). Present on fetchOrder and
   *  submit/create/cancel results; absent from list endpoints. */
  fills?: unknown[];
  /** Optional venue observation from status refresh, including reasons status stayed unchanged. */
  observation?: unknown;
}

/** ONE order of a Hyperliquid multi-order action. The action is placed and signed once. */
export interface ExecOrderGroupMember extends ExecutionDTO {
  /** THIS order's fills (submit responses only). */
  fills?: unknown[];
}

/** A persisted Hyperliquid multi-order (scale-order) action: the leader execution plus every
 *  member. Submit uses the leader's `executionId`; client-direct reserve and acknowledgment are
 *  refused for a group. */
export interface ExecOrderGroup extends ExecutionDTO {
  groupId: string;
  groupNotionalUsd: number;
  executions: ExecOrderGroupMember[];
}

/** One leg of a multi-order build body. `asset`/`isBuy`/`owner`/`reduceOnly` are shared. */
export interface ExecMultiOrderLeg {
  price: number | string;
  size: number | string;
  tif?: 'Alo' | 'Ioc' | 'Gtc';
  trigger?: { triggerPx: number | string; tpsl: 'tp' | 'sl'; isMarket?: boolean };
  cloid?: string;
}

/** Non-persisted order-build preview. It deliberately has no execution id or status. */
export interface ExecDryRunBuild {
  dryRun: true;
  venue: string;
  intent: 'order' | 'redeem';
  unsigned: unknown;
  notionalUsd: number;
  feeEstimate: unknown;
  /** Echo of the validated build-time end-user reference, when one was supplied. */
  endUserRef?: string | null;
  collateral?: { ledger: 'spot'; destinationDex: null };
}

/** Non-persisted multi-order preview. It has no execution id and no group id. */
export interface ExecDryRunGroupBuild {
  dryRun: true;
  venue: string;
  intent: 'order';
  orders: Array<{
    unsigned: unknown;
    notionalUsd: number;
    feeEstimate: unknown;
    collateral?: { ledger: 'spot'; destinationDex: null };
  }>;
  /** Sum of the member notionals. */
  notionalUsd: number;
  /** Summed group fee estimate, or null when any member is unverified. */
  feeEstimate: unknown;
  collateral?: { ledger: 'spot'; destinationDex: null };
  /** Echo of the validated build-time end-user reference, when one was supplied. */
  endUserRef?: string | null;
}

/** Adds the order-build advisories to an SDK execution result without hiding its data fields. */
export type ExecResult<T extends object> = T & {
  /** Pre-signing advisories emitted by order builds. */
  warnings?: string[];
};

export type ExecExecutionResult = ExecResult<ExecutionDTO & { dryRun?: false }>;
export type ExecOrderGroupResult = ExecResult<ExecOrderGroup & { dryRun?: false }>;
export type ExecDryRunBuildResult = ExecResult<ExecDryRunBuild>;
export type ExecDryRunGroupBuildResult = ExecResult<ExecDryRunGroupBuild>;
export type ExecBuildOrderResult =
  | ExecExecutionResult
  | ExecOrderGroupResult
  | ExecDryRunBuildResult
  | ExecDryRunGroupBuildResult;
export type ExecCreateOrderResult = ExecBuildOrderResult;

export type ExecSigner = (unsigned: unknown) => unknown | Promise<unknown>;

export interface ExecCreateOrderOptions {
  /**
   * Hyperliquid convenience-path funding composition. Defaults on for `makeHyperliquidSigner`.
   * First-party HIP-4 builds validate the server collateral descriptor and return a typed no-op:
   * their spot source and destination ledgers already match, so no balance move is attempted.
   * Set false to omit the SDK-only funding result.
   */
  autoFund?: boolean;
  /**
   * Reserved transfer ceiling for a future build whose named collateral destination differs from
   * spot. It has no effect on first-party HIP-4 orders.
   */
  autoFundMax?: string | number;
}

/** One EIP-712 field declaration from a server-built CLOB unsigned payload. */
export interface ClobTypedDataField {
  name: string;
  type: string;
}

/** Structural typed-data seam accepted by `signClobOrder`. It matches a bound viem
 *  WalletClient or LocalAccount without making viem an SDK runtime dependency. */
export interface ClobTypedDataSigner {
  signTypedData(args: {
    domain: Record<string, unknown>;
    types: Record<string, readonly ClobTypedDataField[]>;
    primaryType: string;
    message: Record<string, unknown>;
  }): string | Promise<string>;
}

export interface ClobOrderSignature {
  signature: string;
}

/** Order fields shared by every venue. Your own named order interface satisfies this type as it
 *  is; `buildOrder`, `precheckOrder` and `createOrder` accept it with its venue fields. */
export interface ExecOrderInput {
  venue: string;
  /** Your own stable id for this order. Store it before the call and reuse it to retry: the same
   *  key resumes the same execution, while a call without one can place a second order. When it is
   *  omitted, a string `clientOrderId` is used instead, and otherwise the SDK generates a UUID and
   *  marks a lost response as not retryable. */
  idempotencyKey?: string;
  /** Build and validate an artifact without persisting an execution. */
  dryRun?: boolean;
  /** Hyperliquid multi-order (scale-order) legs: 2 to 20 orders for ONE asset, signed as ONE
   *  action. Scale orders are not yet enabled on the hosted API; a request that carries `orders`
   *  is refused until they are. */
  orders?: ExecMultiOrderLeg[];
}

/** An order with open-ended venue fields, for code that assembles the build body dynamically. */
export interface ExecBuildOrderParams extends ExecOrderInput {
  [key: string]: unknown;
}

/** Limitless order-build fields, available when the deployment enables Limitless order types.
 *  Without that enablement FAK answers the existing orderType error and postOnly is an
 *  unexpected field, exactly as before. */
export interface ExecLimitlessBuildOrderFields {
  /** GTC (the default), FOK, or FAK (fill what it can, then kill the remainder). */
  orderType?: 'GTC' | 'FAK' | 'FOK';
  /** Maker-only GTC placement. Refused with FAK or FOK. */
  postOnly?: boolean;
}

/** Order-build parameters for a non-persisted executability precheck. */
export type ExecPrecheckOrderParams = ExecBuildOrderParams & { dryRun?: never };

/** A passing preview or the typed server refusal that prevented one. */
export type ExecPrecheckOrderResult =
  | { ok: true; result: ExecDryRunBuildResult | ExecDryRunGroupBuildResult }
  | { ok: false; refusal: PredictefyError };

interface ExecClobBuildOrderBase extends ExecBuildOrderParams {
  /** Client-controlled maker wallet. PRED requires its Gnosis Safe proxy here. */
  owner: string;
  /** Caller-owned buy/sell intent. The signing envelope refuses when this is absent. */
  isBuy: boolean;
  /** Polymarket only: optional Proxy/Safe maker for signature types 1/2.
   *  The server enforces the signatureType/funder relationship. */
  funder?: string;
}

/** Plain server-built CLOB order params. PRED's discriminated branch requires the EOA
 *  controlling its Safe; the server remains authoritative for all venue semantics. */
export type ExecClobBuildOrderParams =
  | (ExecClobBuildOrderBase & {
      venue: 'pred';
      signer: string;
    })
  | (ExecClobBuildOrderBase &
      ExecPolymarketBuildOrderFields & {
        venue: 'polymarket';
        signer?: string;
      })
  | (ExecClobBuildOrderBase & {
      venue: 'opinion' | 'predictfun' | 'myriad' | 'xo';
      signer?: string;
    });

/** Polymarket-only build fields. `orderType`, `amount` and signature type `3` are available when
 *  the deployment enables Polymarket deposit wallets and market orders; otherwise the server
 *  rejects them exactly as before. */
export interface ExecPolymarketBuildOrderFields {
  /** 0 EOA, 1 Proxy, 2 Gnosis Safe, or 3 Deposit Wallet. For 3, `funder` is the wallet (the
   *  order's maker and signer) and `owner` is the EOA that signs Polymarket's ERC-7739
   *  `TypedDataSign` wrap and owns the CLOB credentials. */
  signatureType?: 0 | 1 | 2 | 3;
  /** FAK (fill what it can, cancel the rest) or FOK (fill all or nothing) builds a market order
   *  whose `price` is the worst acceptable price and whose expiration is 0. GTC refuses
   *  `expiresAt`; GTD requires it. Omitted keeps GTC or GTD from `expiresAt`. */
  orderType?: 'GTC' | 'GTD' | 'FAK' | 'FOK';
  /** USD to spend on a FAK/FOK market BUY, sent instead of `size`. A market SELL keeps `size`
   *  (shares). Spend caps and reservations use this worst-price notional. */
  amount?: number | string;
  /** Maker-only for GTC/GTD limit orders: the venue refuses the order instead of taking
   *  liquidity. Refused with FAK/FOK. Available when the deployment enables Polymarket post-only
   *  orders; the flag rides beside the signed order, so it never changes the signature. */
  postOnly?: boolean;
}

/** CLOB venues whose server-built envelope can be signed structurally. */
export type ExecClobSignSubmitParams = ExecClobBuildOrderParams & {
  venue: Exclude<ExecClobBuildOrderParams['venue'], 'predictfun'>;
};

/** Gemini's documented time-in-force values for prediction-market orders. */
export type GeminiTimeInForce = 'good-til-cancel' | 'immediate-or-cancel' | 'fill-or-kill';

interface ExecGeminiBuildOrderBase extends ExecBuildOrderParams {
  venue: 'gemini';
  isBuy: boolean;
  /** Limit price in (0, 1) dollars. Also the worst-case spend price for a stop-limit. */
  price: number;
  size: number;
  timeInForce?: GeminiTimeInForce;
}

/** Gemini order-build parameters. Stop-limit and post-only require the hosted API to have order
 *  types enabled; without it, the server refuses the new fields with its standard
 *  unexpected-field error and builds the same limit order as before. */
export type ExecGeminiBuildOrderParams =
  | (ExecGeminiBuildOrderBase & {
      orderType?: 'limit';
      stopPrice?: never;
      /** Post-only maker-or-cancel order. It must rest, so it requires good-til-cancel. */
      makerOrCancel?: boolean;
    })
  | (ExecGeminiBuildOrderBase & {
      orderType: 'stop-limit';
      /** Trigger price in (0, 1). Buy builds need stopPrice <= price; sell builds stopPrice >= price. */
      stopPrice: number;
      makerOrCancel?: never;
    });

export interface ExecArtifactConfirmation {
  execution: ExecutionDTO;
  digest: string;
}

/** Echo the digest only after the complete unsigned execution has been approved. */
export type ExecArtifactConfirmer = (
  confirmation: ExecArtifactConfirmation,
) => string | Promise<string>;

/** Venue submit fields forwarded once, verbatim, after local signing. Common fields include
 *  Polymarket's L2 credentials, Myriad's HMAC pair, Predict.fun's authToken, and PRED's
 *  caller-owned partner/JWT material. The SDK never stores this object. */
export interface ExecClobSubmitFields {
  apiKey?: string;
  apiSecret?: string;
  apiPassphrase?: string;
  userApiKey?: string;
  authToken?: string;
  accessToken?: string;
  refreshToken?: string;
  safeAddress?: string;
  [key: string]: unknown;
}

export interface ExecSubmitOrderParams {
  venue: string;
  executionId: string;
  /** Your own stable id for this submit. Without it the SDK generates a UUID and marks a lost
   *  response as not retryable. */
  idempotencyKey?: string;
  [key: string]: unknown;
}

/** The exact venue request a caller must authenticate itself.
 *  `GET /v1/exec/{venue}/orders/{executionId}/caller-auth-request`. */
export interface ExecCallerAuthRequest {
  venue: string;
  purpose: 'submit' | 'refresh';
  intent: string;
  method: 'GET' | 'POST' | 'DELETE';
  /** Exact path Core will send, including the venue API prefix, with no query string. */
  path: string;
  /** Header names the caller must return on the matching submit or refresh call. */
  headers: string[];
  timestampUnit: 'milliseconds' | 'seconds';
  /** Symmetric freshness bound Core enforces before any venue call. The shared default is 60 s. */
  timestampWindowMs: number;
  messageFormat: string;
  signatureAlgorithms: string[];
  /** Venue canonical query string, when the venue signs the query as its own line (Novig V3). */
  canonicalQuery?: string;
  /** Exact JSON body Core will send, when the request has one. */
  body?: unknown;
  /** Exact wire bytes when the venue's signature covers the body (Gemini, Myriad, Novig V3). */
  bodyString?: string;
  /** Lowercase hex SHA-256 of `bodyString`, when the venue signs the raw body. For a bodyless
   *  request this is the SHA-256 of zero bytes. */
  bodySha256?: string;
  /** Gemini only: the Base64 payload header whose value the caller signs. */
  payloadHeader?: string;
}

/** The WebCrypto key surface the Kalshi caller signer needs. A real CryptoKey (including a
 *  non-extractable private key) satisfies it structurally, so no DOM lib is required. */
export interface ExecKalshiCallerSigningKey {
  readonly type: string;
  readonly algorithm: {
    readonly name: string;
    readonly hash?: { readonly name: string };
  };
}

/** Caller-signed Kalshi parameters for one stored execution. */
export interface ExecKalshiCallerSignedParams {
  venue: 'kalshi';
  executionId: string;
  /** The Kalshi API key id (public; never the private key). */
  apiKeyId: string;
  /** An RSA-PSS (SHA-256) or Ed25519 WebCrypto private key. Non-extractable keys work. */
  privateKey: ExecKalshiCallerSigningKey;
}

export interface ExecKalshiCallerSignedSubmitParams extends ExecKalshiCallerSignedParams {
  /** Optional non-negative Kalshi subaccount routed with the order. */
  subaccount?: number;
  /** Optional override; otherwise the SDK generates one UUID for this submit call. */
  idempotencyKey?: string;
}

export interface ExecKalshiCallerSignedCancelParams extends ExecKalshiCallerSignedParams {
  /** Optional override for the cancel-build POST and its submit. */
  idempotencyKey?: string;
}

/** The WebCrypto key surface the Novig V3 caller signer needs. A real CryptoKey (including a
 *  non-extractable private key) satisfies it structurally, so no DOM lib is required. */
export interface ExecNovigCallerSigningKey {
  readonly type: string;
  readonly algorithm: {
    readonly name: string;
    /** Present on an ECDSA key; Novig accepts only P-256. */
    readonly namedCurve?: string;
  };
}

/** Caller-signed Novig V3 parameters for one stored execution. */
export interface ExecNovigCallerSignedParams {
  venue: 'novig';
  executionId: string;
  /** The Novig key UUID (public; never the private key). */
  keyId: string;
  /** An Ed25519 or ECDSA P-256 WebCrypto private key. Non-extractable keys work. */
  privateKey: ExecNovigCallerSigningKey;
}

export interface ExecNovigCallerSignedSubmitParams extends ExecNovigCallerSignedParams {
  /** Optional override; otherwise the SDK generates one UUID for this submit call. */
  idempotencyKey?: string;
}

export interface ExecNovigCallerSignedCancelParams extends ExecNovigCallerSignedParams {
  /** Optional override for the cancel-build POST and its submit. */
  idempotencyKey?: string;
}

/** A batch cancel names executions, not one execution, so it does not carry `executionId`. */
export interface ExecNovigCallerSignedBatchCancelParams {
  venue: 'novig';
  /** 1-20 owned execution ids, in the caller's order. */
  executionIds: string[];
  /** The Novig key UUID (public; never the private key). */
  keyId: string;
  /** An Ed25519 or ECDSA P-256 WebCrypto private key. Non-extractable keys work. */
  privateKey: ExecNovigCallerSigningKey;
  /** Optional override for the batch-cancel build POST and its submit. */
  idempotencyKey?: string;
}

export interface ExecReserveOrderParams {
  venue: string;
  executionId: string;
  /** Exact build artifact to bind to the reservation; required for every Predict.fun order on the
   *  PREDICT protocol and for Predict.fun MARKET orders on either protocol. */
  unsigned?: unknown;
  /** Stable across retries; defaults to `reserve:<executionId>`. */
  idempotencyKey?: string;
}

export interface ExecReservationDTO {
  reservationToken: string;
  expiresAt: string;
  reservedNotional: number;
}

export interface ExecAckOrderParams {
  venue: string;
  executionId: string;
  venueRef: string;
  /** Single-use token from reserveOrder; sent as X-Reservation-Token. */
  reservationToken?: string;
  /** Stable across retries; defaults to `ack:<executionId>`. */
  idempotencyKey?: string;
  owner?: string;
}

export interface ExecCancelOrderParams {
  venue: string;
  executionId: string;
  /** Optional override for the unsigned-cancel build POST. */
  idempotencyKey?: string;
  /** Optional venue-shaped cancel-build body. */
  body?: Record<string, unknown>;
}

/** Build ONE batch-cancel intent for 1-20 of the caller's own executions. The caller submits the
 *  resulting execution through `submitOrder` with its own transient venue credentials. */
export interface ExecBatchCancelParams {
  venue: string;
  /** 1-20 owned execution ids. The venue receives them in this order. */
  executionIds: string[];
  /** Optional override for the batch-cancel build POST. */
  idempotencyKey?: string;
}

/** `ExecClient.cancelAllOrders`: cancel every live order Predictefy tracks for one Limitless
 *  market. The helper pages the caller's own open executions, groups them by the bound owner
 *  wallet (one batch intent must be one delegated identity), builds one batch-cancel intent per
 *  wallet per 20, and submits each through the shared execution lifecycle. No server route
 *  exists. */
export interface ExecCancelAllLimitlessOrdersParams {
  venue: 'limitless';
  marketSlug: string;
  /** Open-execution page size (1 to 200; default 200). */
  pageLimit?: number;
}

/** Input shared by `cancelOrdersByMarket` and `cancelOpenOrders`: reads open orders page by page
 *  and cancels them in batches of at most 20. */
export interface ExecCancelOpenOrdersParams {
  venue: string;
  /** Hosted submit fields for this venue (Polymarket: owner + apiKey/apiSecret/apiPassphrase). */
  submit: Record<string, unknown>;
  /** Only cancel executions whose build recorded this catalog market id. */
  marketId?: string;
  /** Base idempotency key; each batch derives `<base>:<index>:<digest>`, where the digest covers
   *  the venue, the market scope and the complete ordered execution id list of that batch. It does
   *  not make a repeated sweep safe: a repeat reads your open orders again. */
  idempotencyKey?: string;
  /** Open-order page size (1..100, default 100). The walk follows every next cursor. */
  limit?: number;
}

/** Input for `cancelOrdersByMarket`: the market scope is required and must be non-blank, so an
 *  omitted id can never widen the sweep to every market at the venue. */
export interface ExecCancelOrdersByMarketParams extends ExecCancelOpenOrdersParams {
  marketId: string;
}

export interface ExecBatchCancelResult {
  /** One submitted batch-cancel execution per venue call, in walk order. */
  batches: ExecutionDTO[];
  /** Execution ids skipped: rows whose intent is not an order (redeem, modify or cancel),
   *  client-direct acknowledgments, or rows with no venue order id. */
  skipped: string[];
}

export interface ExecHyperliquidModifyTrigger {
  triggerPx: number;
  tpsl: 'tp' | 'sl';
  isMarket?: boolean;
}

interface ExecModifyOrderBase {
  venue: 'hyperliquid';
  executionId: string;
  /** Optional override for both the unsigned-modify build and submit POSTs. */
  idempotencyKey?: string;
}

/** Hyperliquid-only for now. The union requires at least one requested change at compile time. */
export type ExecModifyOrderParams = ExecModifyOrderBase &
  (
    | { price: number; size?: number; trigger?: ExecHyperliquidModifyTrigger }
    | { price?: number; size: number; trigger?: ExecHyperliquidModifyTrigger }
    | { price?: number; size?: number; trigger: ExecHyperliquidModifyTrigger }
  );

export interface ExecFetchOrderParams {
  venue: string;
  executionId: string;
}

export interface ExecPolymarketRefreshBody {
  apiKey: string;
  apiSecret: string;
  apiPassphrase: string;
}

export interface ExecOpinionRefreshBody {
  userApiKey: string;
}

export interface ExecPredictfunRefreshBody {
  authToken: string;
}

/** Caller-authenticated status refresh for venues whose user credentials are never stored. */
export type ExecRefreshOrderStatusParams =
  | ({ venue: 'polymarket'; executionId: string } & ExecPolymarketRefreshBody)
  | ({ venue: 'opinion'; executionId: string } & ExecOpinionRefreshBody)
  | ({ venue: 'predictfun'; executionId: string } & ExecPredictfunRefreshBody)
  | { venue: 'pred'; executionId: string; owner: string; signer?: string; accessToken: string }
  | { venue: 'sxbet'; executionId: string; apiKey: string }
  | { venue: 'myriad'; executionId: string; apiKey?: string; apiSecret?: string }
  | { venue: 'hyperliquid'; executionId: string };

export interface ExecListParams {
  venue: string;
  cursor?: string;
  limit?: number;
  /** Restrict the order list to one platform end-user reference. Ignored by the trade list. */
  endUserRef?: string;
}

export interface ExecAccountReadParams extends ExecListParams {
  /** Caller-owned venue credentials and filters, sent once in a POST body; omitted for GET. */
  credentials?: Record<string, unknown>;
}

export interface ExecTrade {
  fillId: string;
  executionId: string;
  venue: string;
  fill: unknown;
  filledAt: string;
  /** Owning execution's platform end-user reference, or null. Present only while the
   *  platform-accounts feature is enabled. */
  endUserRef?: string | null;
}

export interface ExecPosition {
  venue: string;
  marketId: string;
  outcomeId: string;
  netSize: number;
}

/** Deployment-derived execution gating reported by GET /v1/exec/venues. */
export interface ExecVenueGating {
  armed: true;
  artifactBounds: boolean;
  geoRestricted: boolean;
}

/** Why a venue's server-built order path cannot build right now. */
export type ExecVenueReadinessReason =
  /** The server cannot verify the venue's on-chain contracts right now. */
  | 'contract_check_unavailable'
  /** The venue's contracts moved off the reviewed version, so building stays closed until review. */
  | 'contracts_changed'
  /** No verified market or exchange is enabled for this venue in this deployment. */
  | 'no_verified_markets';

/** Whether the server can build an order for a venue right now, derived from the same fail-closed
 *  checks the build runs. A false answer means every order build for that venue is refused. */
export interface ExecVenueReadiness {
  buildable: boolean;
  /** Present only when `buildable` is false because a runtime precondition failed. */
  reason?: ExecVenueReadinessReason;
}

/** One execution route currently armed on the configured execution service. */
/** Which take-profit / stop-loss modes a venue can serve. `native` = the venue holds the trigger
 *  itself; `hosted` = Predictefy may replay an encrypted, already-signed submit body; `client` is
 *  always available (Predictefy watches, you submit). */
export interface ExecVenueConditional {
  native: boolean;
  hosted: boolean;
  client: true;
}

/** The order vocabulary the RUNNING execution service accepts for a venue on the build path.
 *  Tokens are exactly what the build body accepts, so casing follows the venue. A switched-off
 *  feature is never listed. A venue with no order-type field lists the one shape it builds.
 *  When `clientEchoed` is present, top-level fields describe plain server builds and that member
 *  describes client-echoed SDK builds. */
export interface ExecVenueOrderTypes {
  /** Order-type tokens, or the one order shape the builder produces. */
  types: string[];
  /** Time-in-force tokens the build body accepts. */
  timeInForce: string[];
  /** True when the build body accepts a literal `postOnly` field. */
  postOnly: boolean;
  /** True when the build body accepts a `reduceOnly` field. */
  reduceOnly: boolean;
  /** True for Gemini, whose post-only control is named `makerOrCancel`. */
  makerOrCancel: boolean;
  /** Polymarket only: the accepted `signatureType` values (3 only while its switch is on). */
  signatureTypes?: number[];
  /** Predict.fun plain LIMIT builds: present only while its market switch is on. */
  isPostOnly?: boolean;
  /** Predict.fun plain MARKET builds: present only while its market switch is on. */
  isFillOrKill?: boolean;
  /** Predict.fun SDK echoes, supplied at the top level or under `buildResult`. */
  clientEchoed?: {
    /** Accepted `strategy` values. */
    types: string[];
    /** True when SDK echoes accept the literal `isPostOnly` field. */
    isPostOnly: boolean;
    /** True when SDK echoes accept the literal `isFillOrKill` field. */
    isFillOrKill: boolean;
  };
}

/** One credential or signing capability the caller needs before trading a venue. */
export interface ExecVenueCredentialRequirement {
  field: string;
  kind:
    | 'venue_api_key'
    | 'venue_api_secret'
    | 'venue_api_passphrase'
    | 'session_token'
    | 'oauth_client_pair'
    | 'wallet_signer'
    | 'access_token'
    | 'none';
  description: string;
  /** How the caller obtains this credential without giving Predictefy custody. */
  acquisition: string;
}

/** Where trading funds live for a venue, and in which asset. */
export interface ExecVenueFundingRequirement {
  custody: 'venue' | 'self' | 'none';
  asset: string;
  chain: string | null;
  note: string;
}

/** What a caller must set up before trading a venue. */
export interface ExecVenueTradingRequirements {
  /** Hosted execution services available for this venue. */
  lanes: 'hosted'[];
  /** Why `lanes` is empty; null when a hosted service exists. */
  reason: 'venue_api_agreement_pending' | 'venue_darked' | 'client_signed_only' | null;
  credentials: ExecVenueCredentialRequirement[];
  funding: ExecVenueFundingRequirement;
  /** Eligibility summary, or null when no verified summary exists. */
  geo: string | null;
  onboardingUrl: string | null;
  /** Path of the venue's trading guide on the Predictefy docs site. */
  guideUrl: string;
}

export interface ExecVenueCapability {
  venue: string;
  build: boolean;
  submit: boolean;
  cancel: boolean;
  modify: boolean;
  /** Present only when this venue serves POST /orders/batch-cancel for 1-20 owned executions. */
  cancelMany?: boolean;
  redeem: boolean;
  approveAgent: boolean;
  /** How a submit authenticates. `caller-signed` means the caller signs the venue request with a
   *  device-held key and sends the declared headers. Omitted for hosted lanes to preserve
   *  flag-off responses; callers treat absence as `hosted`. */
  submissionAuth?: 'caller-signed' | 'hosted';
  conditional: ExecVenueConditional;
  gating: ExecVenueGating;
  orderTypes: ExecVenueOrderTypes;
  readiness: ExecVenueReadiness;
  /** Credentials, funding and onboarding for this venue; null when none are recorded. */
  requirements: ExecVenueTradingRequirements | null;
}

/** The permissions on the calling API key, from GET /v1/auth/scopes. */
export interface AuthScopes {
  scopes: string[];
}

// ---------------------------------------------------------------------------
// Conditional (take-profit / stop-loss) orders — /v1/exec/conditional
// ---------------------------------------------------------------------------

/** The knobs both trigger shapes share. Every optional field has a server default that is
 *  stored EXPLICITLY on the armed row, so an order always says what it meant. */
interface TriggerSpecOptions {
  /** The probability the reference must reach, in (0,1). */
  price: number;
  /** `mark` (default) is the median of best bid, best ask and a fresh last trade. */
  reference?: 'mark' | 'bid' | 'ask';
  /** Consecutive qualifying samples required before the order triggers (default 2). */
  confirmations?: number;
  /** How long the condition must hold, on book timestamps (default 2000). */
  dwellMs?: number;
  /** No trigger while the book's spread is wider than this (default 0.1). */
  maxSpread?: number;
  /** The qualifying quote must show at least this size (default 1). */
  minSize?: number;
}

/** A rule that names its direction outright. The STORED rule is always this shape: `tpsl` is
 *  rewritten into `when` at arm time and only echoed back alongside it. */
export interface StoredTriggerSpec extends TriggerSpecOptions {
  /** The direction the reference price must cross. */
  when: 'at_or_above' | 'at_or_below';
  /** Sugar: rewritten to `when` from the stored order's side, and echoed on the stored rule. */
  tpsl?: 'tp' | 'sl';
}

/** The documented shorthand: give `tpsl` and the route derives `when` from the stored order's
 *  side (it 400s only when that order names no side). */
export interface TpslTriggerSpec extends TriggerSpecOptions {
  /** Sugar: rewritten to `when` from the stored order's side, and echoed on the stored rule. */
  tpsl: 'tp' | 'sl';
  /** Optional here: `tpsl` supplies the direction when this is omitted. */
  when?: 'at_or_above' | 'at_or_below';
}

/** The trigger rule attached to a built execution: it names its direction with `when`, or
 *  leaves `tpsl` to derive one — never neither. */
export type TriggerSpec = StoredTriggerSpec | TpslTriggerSpec;

export type ConditionalStatus =
  | 'armed'
  | 'triggered'
  | 'firing'
  | 'fired'
  | 'fire_failed'
  | 'canceled'
  | 'expired'
  | 'superseded';

export type ConditionalFireMode = 'hosted' | 'client';
export type ConditionalActor = 'api' | 'trigger_engine' | 'exec_fire' | 'expiry';

/** One append-only transition, with the evidence that caused it. */
export interface ConditionalEvent {
  actor: ConditionalActor;
  evidence: Record<string, unknown> | null;
  fromStatus: string | null;
  id: number;
  toStatus: string;
  ts: string;
}

/** An armed take-profit / stop-loss order. The stored hosted artifact, its hash, its key id and
 *  any fire lease are deliberately absent from this shape and are never returned. */
export interface ConditionalOrder {
  /** The trusted-edge country at arm time, re-applied to the venue geofence at fire. */
  armCountry: string | null;
  createdAt: string;
  /** Present on the single-order read only. */
  events?: ConditionalEvent[];
  executionId: string;
  expiresAt: string;
  fireAttempts: number;
  fireMode: ConditionalFireMode;
  id: string;
  lastError: string | null;
  marketId: string;
  ocoGroupId: string | null;
  outcomeId: string;
  status: ConditionalStatus;
  /** Always the explicit shape: the server stores the derived `when` on the armed row. */
  trigger: StoredTriggerSpec;
  triggerEvidence: Record<string, unknown> | null;
  triggeredAt: string | null;
  updatedAt: string;
  venue: string;
}

/** POST /v1/exec/:venue/orders/:executionId/arm. `idempotencyKey` is REQUIRED and is never
 *  minted here: a fresh per-retry key would arm a SECOND conditional on the same execution. */
export interface ExecArmConditionalParams {
  venue: string;
  /** One of your own executions that is still `built`. */
  executionId: string;
  fireMode: ConditionalFireMode;
  trigger: TriggerSpec;
  /** ISO 8601. Future, within a year, and at or before the market close when we know it. */
  expiresAt: string;
  /** One-cancels-other group (uuid); triggering one member cancels its still-armed siblings. */
  ocoGroupId?: string;
  /** HOSTED ONLY, and required there: the already-signed submit body you would have posted
   *  yourself. Stored encrypted and never returned. It must carry no credential field. */
  artifact?: Record<string, unknown>;
  /** Consulted only when the stored artifact does not name the market/outcome itself. */
  marketId?: string;
  outcomeId?: string;
  /** Reuse the SAME key when you retry. */
  idempotencyKey: string;
}

/** GET /v1/exec/conditional. `status` accepts `all` (default) or any subset of the lifecycle. */
export interface ConditionalListParams {
  status?: ConditionalStatus | 'all' | readonly (ConditionalStatus | 'all')[];
  venue?: string;
  /** Narrow to one fire mode. The client-fire loop asks for `client`: a hosted order is
   *  Predictefy's to fire, never the caller's. Filtered server-side where supported and
   *  locally otherwise, so a narrowed page can be SHORT of `limit`. */
  fireMode?: ConditionalFireMode;
  /** The previous page's last conditional order id. */
  cursor?: string;
  limit?: number;
  /** Aborts the request on the wire and any 429 backoff, so a stopped caller is never
   *  waiting on a retry it no longer wants. */
  signal?: AbortSignal;
}

/** The conditional list route carries its cursor inside `meta`, and nulls it on the last page. */
export interface ConditionalListMeta {
  nextCursor: string | null;
}

/** POST /v1/exec/conditional/:id/report — client mode only. */
export interface ConditionalReportParams {
  /** What happened after the trigger. `'fired'` (the default) means you submitted and the order is
   *  live; `'not_submitted'` means the venue never accepted it, and settles the order
   *  `fire_failed`. Send neither `executionId` nor `venueRef` with `'not_submitted'` — and expect a
   *  409 if Predictefy recorded a submission of its own for that execution. */
  outcome?: ConditionalReportOutcome;
  /** The execution you submitted yourself. Defaults to the armed one. */
  executionId?: string;
  /** The venue's order id, recorded on the order's event trail. */
  venueRef?: string;
  /** Stable across retries; defaults to `report-conditional:<id>`. */
  idempotencyKey?: string;
}

/** The outcomes POST /v1/exec/conditional/:id/report accepts. */
export type ConditionalReportOutcome = 'fired' | 'not_submitted';

/** POST /v1/exec/conditional/:id/cancel. */
export interface ConditionalCancelParams {
  /** Stable across retries; defaults to `cancel-conditional:<id>`. */
  idempotencyKey?: string;
}

/** Options for the client-fire loop. */
export interface ServeConditionalOptions {
  /** Called ONCE per conditional order id, for as long as this loop runs. */
  onTriggered: (order: ConditionalOrder) => void | Promise<void>;
  /** Gap between polls (default 2000 ms). */
  pollMs?: number;
  /** Pages one poll may walk before it waits for the next tick (default 20). The bound keeps
   *  a server that always hands back a cursor from pinning the loop inside one poll. */
  maxPages?: number;
  /** Called with whatever a failed POLL threw. The loop reports and retries on the next tick
   *  rather than ending; without a handler the failure is swallowed. A throw from
   *  `onTriggered` is the caller's own error and still ends the loop. */
  onError?: (error: unknown) => void | Promise<void>;
  /** Abort to stop the loop; the wait between polls ends immediately. */
  signal?: AbortSignal;
}

/** Cursor pagination shared by the list verbs. `cursor` overrides offset/page.
 *
 * Market cursors capture membership and order at cursor creation.
 * Later pages return current row contents in that order.
 * Deleted rows consume their captured positions.
 * Inserts, sort changes, and status updates cannot change the walk.
 * Market walks cover at most 5,000 markets.
 * Semantic and hybrid walks cover at most 5,000 results.
 * Lexical walks report the full matching total when counted; `total` is `null` if counting times out.
 * Open-market lexical lists can retain values and observation times from the first page.
 * `snapshotTTL` (ms) on page one sets a fixed walk lifetime (default 60,000 ms).
 * `snapshotTTL: 0` uses the 86,400,000 ms ceiling; retention limits still apply.
 * An unavailable cursor returns the cursor expiry error.
 * Restart from page one after cursor expiry or unavailability.
 * Older timestamp-only cursors expire.
 *
 * Other list cursors use a per-hop lifetime (default 60,000 ms).
 * Computed arbitrage accepts up to 86,400,000 ms and `0` disables expiry.
 * On the published arbitrage surface, `0` means the server's 600,000 ms cap.
 * A replaced published page is kept for up to ten minutes (600,000 ms).
 * A host under load may keep a page for less; the expiry error states its actual lifetime.
 */
export interface CursorPaginationParams {
  limit?: number;
  offset?: number;
  page?: number;
  cursor?: string;
  snapshotTTL?: number;
}

/** Open markets ranked by captured probability delta, with native volume bounds. */
export interface FetchMoversParams extends CursorPaginationParams {
  /** Opt-in measured ratio, ten qualified terminal venues only, 24h and limit1..4. Fixed native floors:
   * gainers500/losers100. Other filters and wider movers/SEO use cases are unsupported. */
  profile?: 'landing-relative24h-v1';
  /** Defaults to 24h. Missing representative references do not rank. */
  window?: PriceChangeWindow;
  /** Defaults to gainers. Zero deltas belong to neither direction. */
  direction?: MoversDirection;
  venues?: string[];
  volume24hMin?: number;
  volume24hMax?: number;
  liquidityMin?: number;
  priceMin?: number;
  priceMax?: number;
}

export interface FetchMarketsParams extends CursorPaginationParams {
  /** At most 500 markets per page; server default 20. */
  limit?: number;
  /** Lexical catalog ordering only. Defaults: closeDate asc; other sorts desc. Nulls last, ID asc ties. */
  sortDir?: 'asc' | 'desc';
  /** Finite, nonnegative inclusive bound on native 24-hour volume; unavailable values do not match. */
  volume24hMin?: number;
  /** 2026-10-31: inclusive upper bound on native 24-hour volume; unavailable values
   * do not match. Must be at least volume24hMin. */
  volume24hMax?: number;
  /** Inclusive signed minimum [-1, 1] on the representative's captured 24h probability delta. */
  priceChange24hMin?: number;
  /** Finite, nonnegative inclusive bound on native liquidity; unavailable values do not match. */
  liquidityMin?: number;
  /** 2026-10-31: inclusive upper bound on native liquidity; unavailable values do
   * not match. Must be at least liquidityMin. */
  liquidityMax?: number;
  /** Catalog Yes-price bounds [0, 1], which can differ from returned updated prices. */
  priceMin?: number;
  priceMax?: number;
  /** Nonempty served venue subset, at most 50 entries; serialized comma-separated.
   * Duplicates are ignored and the set is canonicalized for cursor binding. A concrete
   * exchange path accepts only itself; use router for multiple venues. */
  venues?: string[];
  // 2026-10-05: Match the public reads close-window contract.
  /** Exclusive lower bound: epoch milliseconds (not seconds), YYYY-MM-DD (UTC midnight), or RFC 3339 with Z/+HH:MM/-HH:MM. Dates serialize as ISO.
   *  2026-10-05: A page from a server that ignored the bounds throws PredictefyError code
   *  CLOSE_BOUNDS_IGNORED (a returned market with no resolutionDate, one outside the window, or a
   *  sent bound this client cannot read, which a current server answers 400 to).
   *  Requires a matching meta.closeAfter echo: normalized UTC ISO with millisecond precision.
   *  Missing or contradictory echoes raise the same error, including empty pages and older servers.
   *  The error has status 0, retryable false, and names meta.closeAfter. */
  closeAfter?: string | number | Date;
  /** Exclusive upper bound: epoch milliseconds (not seconds), YYYY-MM-DD (UTC midnight), or RFC 3339 with Z/+HH:MM/-HH:MM. Dates serialize as ISO.
   *  2026-10-05: A page from a server that ignored the bounds throws PredictefyError code
   *  CLOSE_BOUNDS_IGNORED (a returned market with no resolutionDate, one outside the window, or a
   *  sent bound this client cannot read, which a current server answers 400 to).
   *  Requires a matching meta.closeBefore echo: normalized UTC ISO with millisecond precision.
   *  Missing or contradictory echoes raise the same error, including empty pages and older servers.
   *  The error has status 0, retryable false, and names meta.closeBefore. */
  closeBefore?: string | number | Date;
  // 2026-10-19 (terminal catalog): Mirror the null-date, batch-id and write-time read controls.
  /** exclude (default) excludes markets without a stored close date when either close bound is set;
   *  include keeps them and applies close bounds to dated markets only; only returns undated markets
   *  and rejects closeAfter or closeBefore. */
  undated?: 'exclude' | 'include' | 'only';
  /** One ordered list of up to 80 venue-prefixed market ids, serialized comma-separated; the response
   *  keeps the requested order and meta.count reports the returned match count. */
  ids?: string[];
  /** Exclusive lower bound on the row write time (updated_at), applied before paging and counts;
   *  it requires an ISO timestamp with seconds, a timezone, and at most six fractional digits. */
  updatedAfter?: string;
  /** volume uses native 24-hour volume; newest uses observation time, not listing creation time;
   *  totalVolume orders stored cumulative native volume (missing/invalid values retained, null last);
   *  rewardsDailyRate orders the summed liquidity-reward daily rate, null last; updatedAt orders
   *  row write time ascending, then market ID ascending, and requires lexical search. */
  sort?: MarketSort;
  /** true keeps only markets whose venue currently pays liquidity rewards (rewardsDailyRate > 0). */
  rewardsOnly?: boolean;
  /** Any active programme, or selected native types. Independent of the stored USD daily rate.
   *  Programme coverage currently includes only Kalshi; other venues report unknown.
   *  Some requests require active status and at most 5,000 candidates.
   *  Unsupported status or overflow returns non-retryable 400; catalog not ready returns retryable 503. */
  incentives?: 'any' | RewardProgramType[];
  status?: MarketStatus;
  searchIn?: SearchIn;
  /** 2026-10-29: word matches whole tokens; prefix matches token prefixes.
   *  Prefix requires searchMode=lexical and searchIn=title or absent. */
  searchMatch?: 'word' | 'prefix';
  /** Semantic/hybrid require a query. Vector timeouts or unavailable vector support serve lexical
   *  results with meta.searchFallback, retained on cursor continuation pages. */
  searchMode?: SearchMode;
  query?: string;
  category?: string;
  /** Predictefy canonical taxonomy filters; each list is serialized comma-separated. */
  categories?: string[];
  excludeCategories?: string[];
  tags?: string[];
  excludeTags?: string[];
  /** Venue raw id, or canonical "{venue}:{marketId}" when its venue matches the exchange.
   *  Other venue prefixes stay literal and do not change the venue.
   *  Router matches the raw id literally. */
  marketId?: string;
  slug?: string;
  eventId?: string;
  /** Accepted for backward compatibility but ignored on catalog markets verbs. */
  outcomeId?: string;
}

/** fetchMarket requires marketId, slug, or an exclusive explicit Polymarket native
 *  identity pair. Ordinary requests retain marketId precedence when both are supplied. */
export type FetchMarketParams =
  | ((
      | { marketId: string; slug?: string; outcomeId?: string }
      | { slug: string; marketId?: string; outcomeId?: string }
    ) & {
      detailProfile?: 'polymarket-native-catalog-v1';
      nativeLookupKind?: never;
      nativeLookupValue?: never;
    })
  | {
      detailProfile: 'polymarket-native-catalog-v1';
      nativeLookupKind: 'tokenId' | 'conditionId';
      nativeLookupValue: string;
      marketId?: never;
      slug?: never;
      outcomeId?: never;
    };

export interface FetchEventsParams extends CursorPaginationParams {
  /** Bounded native category/tag topic; rejects cursors and unsupported controls. */
  topicProfile?: 'event-native-topic-v1';
  topic?: 'iran' | 'geopolitics';
  /** Opt-in bounded Polymarket/open keyword profile; rejects cursors and unsupported controls. */
  searchProfile?: 'event-keyword-full-v1';
  searchMode?: 'lexical';
  searchMatch?: 'word';
  /** At most 500 events per page; marketsLimit caps each event's children. Server default 20 events. */
  limit?: number;
  /** Child markets per event, from 1 to 100; server default 20. Detail and series stay complete. */
  marketsLimit?: number;
  /** Nonempty served venue subset, at most 50 entries; serialized comma-separated.
   * Duplicates are ignored and the set is canonicalized for cursor binding. A concrete
   * exchange path accepts only itself; use router for multiple venues. */
  venues?: string[];
  /** For volume, orders the sum of known native member volume24h; totalVolume orders the
   * known-member all-USD lifetime sum; other sorts order members before grouping.
   * Defaults: closeDate asc; other sorts desc. Nulls last; volume and totalVolume ties use
   * group identity, other sorts use market ID, both ascending. Event search is lexical only. */
  sortDir?: 'asc' | 'desc';
  // 2026-10-05: Close bounds filter member markets before event grouping.
  /** Exclusive lower bound: epoch milliseconds (not seconds), YYYY-MM-DD (UTC midnight), or RFC 3339 with Z/+HH:MM/-HH:MM. Dates serialize as ISO.
   *  2026-10-05: A page from a server that ignored the bounds throws PredictefyError code
   *  CLOSE_BOUNDS_IGNORED (a dated member outside the window, an undated member unless undated=include, or a
   *  sent bound this client cannot read, which a current server answers 400 to).
   *  Requires a matching meta.closeAfter echo: normalized UTC ISO with millisecond precision.
   *  Missing or contradictory echoes raise the same error, including empty pages and older servers.
   *  The error has status 0, retryable false, and names meta.closeAfter. */
  closeAfter?: string | number | Date;
  /** Exclusive upper bound: epoch milliseconds (not seconds), YYYY-MM-DD (UTC midnight), or RFC 3339 with Z/+HH:MM/-HH:MM. Dates serialize as ISO.
   *  2026-10-05: A page from a server that ignored the bounds throws PredictefyError code
   *  CLOSE_BOUNDS_IGNORED (a dated member outside the window, an undated member unless undated=include, or a
   *  sent bound this client cannot read, which a current server answers 400 to).
   *  Requires a matching meta.closeBefore echo: normalized UTC ISO with millisecond precision.
   *  Missing or contradictory echoes raise the same error, including empty pages and older servers.
   *  The error has status 0, retryable false, and names meta.closeBefore. */
  closeBefore?: string | number | Date;
  /** Filters members before grouping. Default exclude omits unknown close dates only when
   * bounds are set; without bounds, exclude/include retain them. include retains unknown dates
   * beside dated members that pass bounds. only selects unknown dates and rejects close bounds.
   * An explicit mode is acknowledged by meta.undated, even on empty pages. */
  undated?: 'exclude' | 'include' | 'only';
  status?: MarketStatus;
  /** Volume ranks full matching member sums; other sorts order members before grouping. newest means observation time, not event creation. */
  sort?: EventSort;
  category?: string;
  /** Predictefy canonical taxonomy filters; each list is serialized comma-separated. */
  categories?: string[];
  excludeCategories?: string[];
  tags?: string[];
  excludeTags?: string[];
  query?: string;
  /** Forwarded unchanged as an alias for query. Ordinary searches prefer query.
   *  The keyword profile requires nonblank aliases that agree after normalization. */
  q?: string;
  series?: string;
  // 2026-10-31: event-aggregate controls, enabled per deployment.
  /** Complete native member 24h sum bound, inclusive. Unknown members never match. */
  volume24hMin?: number;
  /** Complete native member 24h sum bound, inclusive. Unknown members never match. */
  volume24hMax?: number;
  /** Attach the aggregates object without another marker. Served where the deployment enables event aggregates. */
  eventAggregates?: boolean;
}

// NOTE: the server-side fetchSeries `series` filter fix lands on a separate reads
// branch — the param shape here is already correct and stays as-is.
// The series contract keeps its existing pagination limit and has no event-list-only controls.
export type FetchSeriesParams = Omit<
  FetchEventsParams,
  | 'closeAfter'
  | 'closeBefore'
  | 'undated'
  | 'venues'
  | 'sortDir'
  | 'limit'
  | 'marketsLimit'
  | 'searchProfile'
  | 'searchMode'
  | 'searchMatch'
  // 2026-10-31: the aggregate controls are event-list only.
  | 'volume24hMin'
  | 'volume24hMax'
  | 'eventAggregates'
> &
  CursorPaginationParams;

/** fetchEvent requires eventId OR slug (the server 400s without one). */
export type FetchEventParams = (
  | { eventId: string; slug?: string }
  | { slug: string; eventId?: string }
) & { detailProfile?: 'polymarket-native-catalog-v1' };

export interface FetchEventMetadataParams {
  eventId: string;
}

/** Kalshi venue-native event metadata; `raw` is intentionally not normalized. */
export interface EventMetadata {
  venue: 'kalshi';
  eventId: string;
  nativeEventId: string;
  provenance: { source: 'venue-rest' };
  asOf: string;
  raw: Record<string, unknown>;
}

interface FetchOHLCVBase {
  resolution: Resolution;
  /** Optional narrowing to one market (the outcome id is what selects the series). */
  marketId?: string;
  /** ISO timestamp, epoch ms, or Date. */
  start?: string | number | Date;
  /** ISO timestamp, epoch ms, or Date. */
  end?: string | number | Date;
  limit?: number;
}

/** fetchOHLCV requires outcomeId OR its backward-compatible alias `id` (the server 400s a
 *  marketId-only call — the union makes that a compile error). */
export type FetchOHLCVParams =
  | (FetchOHLCVBase & { outcomeId: string; id?: string })
  | (FetchOHLCVBase & { id: string; outcomeId?: string });

interface FetchOrderBookBaseParams {
  outcomeId: string;
  limit?: number;
}

type OrderBookArchiveTime = string | number | Date;
type ArchivedOrderBookSide = 'bids' | 'asks';

/** The market that lists the outcome. Required when `outcomeId` is only an index inside one market. */
type ArchivedOrderBookMarketId = string;

/** A live book, or one archived snapshot selected by `at` or `since`. */
export type FetchOrderBookSingleParams =
  | (FetchOrderBookBaseParams & {
      at?: never;
      since?: never;
      until?: never;
      side?: never;
      marketId?: never;
    })
  | (FetchOrderBookBaseParams & {
      /** Latest persisted snapshot whose timestamp is at or before this time. */
      at: OrderBookArchiveTime;
      since?: never;
      until?: never;
      side?: ArchivedOrderBookSide;
      marketId?: ArchivedOrderBookMarketId;
    })
  | (FetchOrderBookBaseParams & {
      at?: never;
      /** First persisted snapshot whose timestamp is at or after this time. */
      since: OrderBookArchiveTime;
      until?: never;
      side?: ArchivedOrderBookSide;
      marketId?: ArchivedOrderBookMarketId;
    });

/** An inclusive persisted-snapshot range, returned oldest first. */
export type FetchOrderBookRangeParams = FetchOrderBookBaseParams & {
  at?: never;
  since: OrderBookArchiveTime;
  until: OrderBookArchiveTime;
  side?: ArchivedOrderBookSide;
  marketId?: ArchivedOrderBookMarketId;
};

export type FetchOrderBookParams = FetchOrderBookSingleParams | FetchOrderBookRangeParams;

// Trades share outcomeId/limit only; book archive selectors must never leak onto this route.
export interface FetchTradesParams {
  outcomeId: string;
  /** Optional market selector when an outcome id is ambiguous across markets. */
  marketId?: string;
  limit?: number;
  /** ISO timestamp, epoch ms, or Date. Narrows the reachable recent venue tape. */
  start?: string | number | Date;
  /** ISO timestamp, epoch ms, or Date. Narrows the reachable recent venue tape. */
  end?: string | number | Date;
  /** Archive pagination cursor returned on a previous trade page. */
  cursor?: string;
}

// ---------------------------------------------------------------------------
// Trader Intelligence (/v1/traders/*)
// ---------------------------------------------------------------------------

export type TraderWindow = 'day' | 'week' | 'month' | 'all';
export type TraderLeaderboardSort = 'profit' | 'volume' | 'score';

export interface TraderListParams {
  limit?: number;
  cursor?: string;
}

export interface HoldersParams {
  limit?: number;
}

export interface TraderLeaderboardParams {
  /** Server default: profit. */
  by?: TraderLeaderboardSort;
  /** Server default: all. */
  window?: TraderWindow;
  limit?: number;
}

/** Cross-venue score leaderboard. `by` is pinned to score by the SDK. */
export interface TopTradersParams {
  by?: 'score';
  /** Server default: all. */
  window?: TraderWindow;
  limit?: number;
}

export interface SmartMoneyParams extends TraderListParams {
  venue?: string;
  minScore?: number;
  market?: string;
  wallet?: string;
  category?: string;
  window?: TraderWindow;
}

/** One wallet-attributed venue trade. */
export interface TraderTrade {
  venue: string;
  marketId: string;
  outcomeId: string | null;
  tradeId: string;
  ts: string;
  wallet: string;
  displayName?: string | null;
  side: 'buy' | 'sell' | null;
  price: number | null;
  amount: number | null;
  usdSize: number | null;
  /** Display evidence from the same native fill; absent when the venue supplies none. */
  marketTitle?: string;
  marketSlug?: string;
  marketIcon?: string;
  outcomeLabel?: string;
  /** Native transaction hash, when the venue supplies a valid one. */
  transactionHash?: string;
}

export interface HolderRow {
  wallet: string;
  displayName?: string | null;
  outcomeId: string;
  shares: number;
  usdValue: number | null;
}

/**
 * What a wallet's volume actually covers.
 * - `lifetime` — the venue's own all-time aggregate, or a page proven complete.
 * - `sampled`  — a bounded page of venue rows, NOT the wallet's whole history.
 * - `tick`     — volume seen in one Predictefy scan tick only.
 * - `unknown`  — recorded before coverage was tracked; assume nothing.
 */
export type StatCoverage = 'lifetime' | 'sampled' | 'tick' | 'unknown';

export interface WalletStats {
  walletAgeDays: number | null;
  /**
   * Volume Predictefy actually measured. Read `volumeCoverage` before comparing it
   * with a venue leaderboard: only `lifetime` coverage is an all-time figure.
   */
  observedVolumeUsd: number | null;
  /** Distinct markets in the SAME rows as `observedVolumeUsd` — safe to divide. */
  observedMarketsTraded: number | null;
  /** All-time volume. Null unless `volumeCoverage` is `lifetime`. */
  totalVolumeUsd: number | null;
  /** Venue-reported all-time markets count. Null when the venue reports none. */
  marketsTraded: number | null;
  volumeCoverage: StatCoverage;
  /** Human-readable provenance, e.g. 'polymarket /activity oldest 500 rows'. */
  volumeSource: string | null;
  /** Rows the volume was summed over; null when the venue returned an aggregate. */
  volumeSampleRows: number | null;
  winRate: number | null;
  realizedPnlUsd: number | null;
  firstSeen: string | null;
  lastSeen: string | null;
  depositFirstAt: string | null;
}

/** Stored profiles have scores; a live fill-in may return null until scoring runs. */
export interface WalletProfile {
  venue: string;
  wallet: string;
  displayName?: string | null;
  score: number | null;
  scoreVersion: string | null;
  factors: Record<string, number> | null;
  category: string | null;
  stats: WalletStats;
  positions?: unknown[];
  refreshedAt?: string;
  refreshState?: string;
  note?: string;
  asOf: string;
  provenance: TraderProvenance;
}

/** Native profit/volume rows and stored score rows share this list surface. */
export interface LeaderboardRow {
  venue: string;
  wallet: string;
  displayName?: string | null;
  rank: number;
  window: string;
  profitUsd?: number | null;
  volumeUsd?: number | null;
  score?: number | null;
  scoreVersion?: string | null;
  factors?: Record<string, number> | null;
  category?: string | null;
  stats?: WalletStats;
  refreshedAt?: string;
  refreshState?: string;
  asOf?: string;
  provenance?: TraderProvenance;
}

/** A scored trade in the cross-venue smart-money feed. */
export interface SmartMoneyRow extends TraderTrade {
  tradeScore: number;
  tradeFactors: Record<string, number>;
  scoreVersion: string;
  walletScoreAtTrade: number;
  categoryAtTrade: string;
}

export interface ClustersParams {
  sort?: ClusterSort;
  category?: string;
  hasDiscrepancy?: boolean;
  limit?: number;
  offset?: number;
}

export interface DiscrepanciesParams {
  category?: string;
  /** Stored requests may use up to 100 (default 20); with `live: true`, the effective max is 10 or the server returns 400 because every live cluster recomputes against real order books. */
  limit?: number;
  offset?: number;
  /** Recompute from live order-book mids (inert unless live reads are enabled server-side). */
  live?: boolean;
  /** @deprecated Ignored; held rows are never returned. */
  includeHeld?: boolean;
  /** Only `markets` is supported today; the server returns 400 for anything else. */
  expand?: 'markets'[];
}

export interface QualifyDiscrepancyParams {
  clusterId: string;
  /** Total USDC size walked across the paired YES and NO asks. */
  size: number;
  /** Optional served-venue allowlist; serialized as the OpenAPI comma-separated value. */
  venues?: string[];
}

export type QualificationCheckName =
  | 'resolutionEquivalence'
  | 'bothOpenTradable'
  | 'freshLiveAsks'
  | 'depthForSize'
  | 'costsIncluded'
  | 'routesAvailable'
  | 'requirementsSurfaced'
  | 'netPositive'
  | 'priceSanity';

/** 2026-10-24 (price sanity review): venue evidence only, never inferred from a price gap.
 * Polymarket stored spread >= 0.9, a missing side, or bid <= 0.02 and ask >= 0.98
 * means no_quote. Other venues use the side and bid/ask rules when book data exists.
 * Matched states use catalog metadata and served outcome book evidence, including an
 * overlaid one-sided price basis. No stored book evidence means unknown, treated as quoted. A non-synthetic live
 * book decides alone wherever read; stale catalog evidence cannot veto it. */
export type QuoteState = 'quoted' | 'no_quote' | 'unknown';

/** Identity pairs only, absent for subset/superset. Absolute returned YES gap >= 10 percentage points when neither leg is no_quote; unknown remains eligible. Matched rows remain available; indicative discrepancies exclude flagged pairs. Executable arbitrage has separate live-book requirements. */
export type PriceGapFlag = 'large_price_gap';

export type DifferenceKind =
  | 'event_identity'
  | 'resolution_authority'
  | 'cancellation_handling'
  | 'deadline_handling'
  | 'successor_handling'
  | 'polarity'
  | 'other';

export type MatchBand = 'verified' | 'minor' | 'material' | 'hidden' | 'unscored';

export interface MatchDifference {
  /** Confidence is a score deduction, separate from resolution difference kinds. */
  kind: DifferenceKind | 'confidence';
  /** Fixed public sentence when customer difference text is enabled. */
  detail: string;
  points: number;
}

export interface ResolutionEquivalenceCheck {
  pass: boolean;
  /** @deprecated Always null. */
  basis: 'match-only' | 'rules-compared' | 'rules-differ' | 'rules-unavailable' | null;
  /** @deprecated No longer returned. */
  model?: string;
  judgedAt?: string;
  /** Fixed public sentences when customer difference text is enabled. */
  differences?: string[];
  matchScore?: number | null;
  matchBand?: MatchBand;
  differenceKinds?: DifferenceKind[];
  /** Fixed public sentences when enabled; hidden results then have empty deductions. */
  matchDeductions?: MatchDifference[];
}

/** Raw success body from GET /v1/discrepancies/{clusterId}/qualification. */
export interface QualificationResponse {
  label: 'indicative price discrepancy' | 'execution-qualified opportunity';
  /** 2026-11-11: present when either qualified leg has unconfirmed settlement rules. */
  settlementDisclaimer?: SettlementDisclaimer;
  asOf: string;
  requestedSize: number;
  checks: {
    /** 2026-10-24 (price sanity review): live books alone decide the selected buy-YES/buy-NO
     * states. The gap uses unrounded budget-walked YES prices (NO cost complemented).
     * Failed evidence names priceSanity in disqualifiedBy and retains both legs. */
    priceSanity?: {
      quoteStateYes: QuoteState;
      quoteStateNo: QuoteState;
      priceGapFlag: PriceGapFlag | null;
      pass: boolean;
    };
    resolutionEquivalence: ResolutionEquivalenceCheck;
    bothOpenTradable: { pass: boolean; evidence: Record<string, unknown> };
    freshLiveAsks: {
      pass: boolean;
      bookAgeMs: Record<string, number | null>;
      evidence: unknown;
    };
    depthForSize: { pass: boolean; availableAtAsk: number; executableSize: number };
    costsIncluded: {
      pass: boolean;
      fees: Record<string, unknown>;
      gas: Record<string, unknown>;
      slippageModel: 'ask-level walk';
      slippage: number | null;
      reason?: string;
    };
    routesAvailable: { pass: boolean; lanes: string[]; evidence: Record<string, unknown> };
    requirementsSurfaced: {
      pass: 'conditional' | false;
      requirements: unknown[];
      reason?: string;
    };
    netPositive: { pass: boolean; grossEdge: number | null; netEdge: number | null };
  };
  risks: string[];
  disqualifiedBy: QualificationCheckName[];
  /** Always present on success because qualification inherently uses live order books. */
  meta?: { timings: DiscrepancyTimings };
}

export interface FetchArbitrageParams extends CursorPaginationParams {
  /** Position size to assess; live depth and fees are judged at this size. */
  contracts?: number;
  /** USD budget, > 0 and <= 1,000,000, with at most two decimals.
   *  Requires the stake switch and limit <= 100; adds no credits. */
  stake?: number;
  category?: string;
  /** Serve only rows that passed every executable-arbitrage gate. */
  executableOnly?: boolean;
  /** Keep rows whose YES or NO leg touches this venue. */
  venue?: string;
  /** Same filter as `venue` for several venues; a list is serialized comma-separated. */
  venues?: string | string[];
}

/** Query for fetchEventMatches (cross-venue EVENT matching). Omit `eventId` for browse mode. */
export interface EventMatchesParams {
  /** Lookup mode: the canonical "{venue}:{eventId}" of the anchor event. Omit → browse mode. */
  eventId?: string;
  category?: string;
  /** Minimum cluster-level match score (never "confidence"). */
  minSimilarity?: number;
  /** Keyword filter over the event cluster title. */
  query?: string;
  limit?: number;
  offset?: number;
}

/** A lean reference to one cross-venue event (hydrate full markets via fetchEvent). */
export interface EventRef {
  venue: string;
  /** The venue-native event id. */
  eventId: string;
  /** The canonical "{venue}:{eventId}". */
  eventPk: string;
  title: string | null;
  marketCount: number | null;
}

/** One cross-venue EVENT match (fetchEventMatches). Discovery/navigation — NOT a price
 *  signal (there are no prices at event grain), so nothing here is an "arbitrage" claim. */
export interface EventMatchResult {
  /** 2026-10-05: Event pairs stay not_judged; market verdicts do not transfer. */
  matchQuality: MatchQuality;
  /** The matched event (the other side). */
  event: EventRef;
  /** Browse mode only (this side of the pair); absent in lookup mode. */
  sourceEvent?: EventRef;
  /** Ties the match back to the stable event cluster. */
  clusterId: string;
  /** The match score — `similarity`, never `confidence`. */
  similarity: number | null;
  /** No per-match rationale is produced yet — honestly null. */
  /** @deprecated Always null. */
  reasoning: null;
  /** Stored data-as-of (the event cluster's computed_at) — never implies live. */
  asOf: string | null;
}

/** One venue-native (venue, marketId) pair to resolve to canonical identity (Wave B). */
export interface MappingPair {
  venue: string;
  marketId: string;
}

/** A resolved (or unresolved) pair: marketPk/clusterId/status are null together when unknown. */
export interface MappingResult extends MappingPair {
  marketPk: string | null;
  clusterId: string | null;
  status: string | null;
}

export interface FetchVenueMetricsParams {
  venue?: string;
  /** First UTC day of the daily series (YYYY-MM-DD). Send it or `to` to add the series. */
  from?: string;
  /** Last UTC day of the daily series (YYYY-MM-DD). Defaults to the current UTC day. */
  to?: string;
  /** Return only this metric in the daily series. Requires `from` or `to`. */
  metric?: string;
}

export interface VenueMetricValue {
  value: number;
  asOf: string;
  source: string;
}

/** One metric on one UTC day. `reason` is present only when no value is stored. */
export interface VenueMetricDayValue {
  value: number | null;
  asOf: string | null;
  source: string | null;
  /** `no_stored_value` when the venue stored nothing for this metric and UTC day. */
  reason?: string;
}

export interface VenueMetricDay {
  venue: string;
  date: string;
  metrics: Record<string, VenueMetricDayValue>;
}

export interface VenueMetricsResponse {
  venues: Record<string, Record<string, VenueMetricValue>>;
  /** First UTC day of the daily series. Present only when a range is requested. */
  from?: string;
  /** Last UTC day of the daily series. Present only when a range is requested. */
  to?: string;
  /** One row per venue per UTC day. Present only when a range is requested. */
  series?: VenueMetricDay[];
}

export interface CheckoutParams {
  /** Credit-pack id (server-defined; see the Predictefy portal/docs). */
  packId: string;
}

/** A Stripe Checkout session for a credit pack. Redirect the buyer to `url`. */
export interface CheckoutSession {
  url: string | null;
}

/** A short-lived Stripe customer portal session. */
export interface BillingPortalSession {
  url: string;
}

export interface ExecuteSqlParams {
  /** One read-only statement. Requires an API key with the `sql` scope. */
  query: string;
}

export interface SqlField {
  name: string;
}

/** Enterprise SQL result; rows preserve their database column names and JSON values. */
export interface SqlResult {
  rows: Record<string, unknown>[];
  fields: SqlField[];
  rowCount: number;
  truncated: boolean;
}

// ---------------------------------------------------------------------------
// Data DTOs (openapi.yaml components/schemas)
// ---------------------------------------------------------------------------

export type PriceBasis =
  | 'venue-composite'
  | 'mid'
  | 'book_mid'
  | 'ask'
  | 'bid'
  | 'last-trade'
  | 'amm-spot'
  | 'pool-share'
  | 'odds-implied'
  | 'complement'
  // 2026-10-16 (kalshi-basis): the Kalshi order-book rules, first-class vocabulary members.
  // book-mid: both book sides quote, so their midpoint. book-last-inside: the last trade sits
  // within the two-sided book. book-one-sided: one side quotes, so that side's quote.
  // venue-price-chain: no book side quotes, so the venue's own price fields apply.
  | 'book-mid'
  | 'book-last-inside'
  | 'book-one-sided'
  | 'venue-price-chain';

export type CoverageMechanism =
  | 'ws-lossless'
  | 'ws-top20'
  | 'rest-adaptive'
  | 'rest-top-of-book'
  | 'synthetic-spot';

export interface MarketOutcomeCoverage {
  mechanism: CoverageMechanism;
  tapeSince: string | null;
  effectiveIntervalMs: number | null;
  gaps24h: number;
  lastGapAt: string | null;
}

/** Where `imageResolved` came from (MKT-IMG D4). `venue` is the venue's own art (the URL `image`
 *  held when the image stage last ran); `league`, `team`, `sibling` and `category` are substitutes
 *  Predictefy stored for a market whose venue publishes none; `series` and `event` are reserved. */
export type ImageSource = 'venue' | 'series' | 'event' | 'league' | 'team' | 'sibling' | 'category';

/** Explicit catalog evidence; absent is unknown, never inferred from an outcome ID. */
export type PolymarketTokenProvenance =
  | { source: 'gamma-clobTokenIds'; tokenId: string }
  | { source: 'gamma-positionIds'; tokenId: string }
  | { source: 'ordinal-fallback'; tokenId?: never };

export interface MarketOutcome {
  outcomeId: string;
  label: string;
  /** 2026-11-08: the label to show. It is derived from the cross-venue catalog when a trusted
   *  canonical name exists, and otherwise the venue's own label cleaned for display. Current
   *  servers always emit it; optional so a client pointed at an older server stays
   *  type-compatible. `label` remains the venue's own text. */
  displayLabel?: string;
  /** 2026-11-08: a compact team code for dense layouts, only when a trusted code exists. */
  displayShortLabel?: string;
  /** Stable binary side when the venue asserts one; absent for non-binary/unstamped outcomes. */
  side?: 'yes' | 'no';
  /** Probability 0..1, or null when the venue exposes no price. */
  price: number | null;
  priceUnavailable?: boolean;
  /** What the numeric price represents at the venue. */
  priceBasis?: PriceBasis;
  marketId?: string;
  /** Absolute probability delta over the past hour; absent means no reference history, never zero.
   *  For Kalshi, absent also means a recorded change in how Predictefy prices Kalshi (order-book
   *  prices on or off) falls between the reference and the evaluation, or Predictefy cannot
   *  confirm that none did, so the two prices are not comparable; it still never means zero. */
  priceChange1h?: number;
  /** Absolute probability delta over the past six hours; absent means no reference history, never zero.
   *  For Kalshi, absent also means a recorded change in how Predictefy prices Kalshi (order-book
   *  prices on or off) falls between the reference and the evaluation, or Predictefy cannot
   *  confirm that none did, so the two prices are not comparable; it still never means zero. */
  priceChange6h?: number;
  /** Absolute probability delta over the past 24 hours; absent means no reference history, never zero.
   *  For Kalshi, absent also means a recorded change in how Predictefy prices Kalshi (order-book
   *  prices on or off) falls between the reference and the evaluation, or Predictefy cannot
   *  confirm that none did, so the two prices are not comparable; it still never means zero. */
  priceChange24h?: number;
  /** Absolute probability delta over the past seven days; absent means no reference history, never zero.
   *  For Kalshi, absent also means a recorded change in how Predictefy prices Kalshi (order-book
   *  prices on or off) falls between the reference and the evaluation, or Predictefy cannot
   *  confirm that none did, so the two prices are not comparable; it still never means zero. */
  priceChange7d?: number;
  /** Absolute probability delta over the past 30 days; absent means no reference history, never zero.
   *  For Kalshi, absent also means a recorded change in how Predictefy prices Kalshi (order-book
   *  prices on or off) falls between the reference and the evaluation, or Predictefy cannot
   *  confirm that none did, so the two prices are not comparable; it still never means zero. */
  priceChange30d?: number;
  /** Absolute probability delta over the past minute, from the top-of-book tape; no freshness tolerance (unlike the candle-derived windows above). Absent means no reference tick, never zero.
   *  For Kalshi, absent also means a recorded change in how Predictefy prices Kalshi (order-book
   *  prices on or off) falls between the reference and the evaluation, or Predictefy cannot
   *  confirm that none did, so the two prices are not comparable; it still never means zero. */
  priceChange1m?: number;
  /** Absolute probability delta over the past five minutes, from the top-of-book tape; no freshness tolerance. Absent means no reference tick, never zero.
   *  For Kalshi, absent also means a recorded change in how Predictefy prices Kalshi (order-book
   *  prices on or off) falls between the reference and the evaluation, or Predictefy cannot
   *  confirm that none did, so the two prices are not comparable; it still never means zero. */
  priceChange5m?: number;
  /** Absolute probability delta over the past 15 minutes, from the top-of-book tape; no freshness tolerance. Absent means no reference tick, never zero.
   *  For Kalshi, absent also means a recorded change in how Predictefy prices Kalshi (order-book
   *  prices on or off) falls between the reference and the evaluation, or Predictefy cannot
   *  confirm that none did, so the two prices are not comparable; it still never means zero. */
  priceChange15m?: number;
  /** Per-outcome tape coverage metadata; null when unknown (no market_coverage row, or not yet computed). Present only alongside the priceChange fields above. */
  coverage?: MarketOutcomeCoverage | null;
  /** Venue-stated art for this outcome (a team logo on a sports leg), https; absent when none. */
  image?: string;
  metadata?: Record<string, unknown> & {
    polymarketToken?: PolymarketTokenProvenance;
    /** The venue's own outcome id, when the venue states one. Predict.fun: the ERC-1155
     *  token id as a decimal string. Hyperliquid: the HIP-4 asset id. Absent when the
     *  stored row carries no outcome id. Opaque; it is not execution authorization. */
    nativeOutcomeId?: string;
  };
}

/** Venue-published execution collateral. Missing members are unknown and never defaulted. */
export interface CollateralToken {
  /** EVM token address as published, preserving case. */
  address?: string;
  /** Token decimal count, an integer from 0 through 36. */
  decimals?: number;
  /** Published symbol, 1 to 32 characters, excluding blank strings and control characters. */
  symbol?: string;
}

/** Exact Kalshi raw subtitles; omission is unknown, not an empty value or a label fallback. */
export interface KalshiSubtitleFields {
  yesSubTitle?: string | null;
  noSubTitle?: string | null;
}

/** 2026-10-29: the verified per-record Polymarket catalog observation (explicit native detail
 *  profile only). Clocks are Predictefy's request issue times, never a walk completion or a
 *  venue field; upstream cache or indexer lag is not visible in them. */
export interface PolymarketCatalogObservation {
  version: 'polymarket-catalog-observation-v1';
  producer: 'catalog-keyset-walk' | 'exact-open-refresh';
  /** The oldest observation among the certified native, side, token, price and lifecycle facts. */
  observedAt: string;
  gammaObservedAt: string;
  /** The adopted CLOB sampling page, never earlier than gammaObservedAt; null when none. */
  clobObservedAt: string | null;
}

/** Programme mechanism, independent of the stored USD liquidity-reward daily rate. */
export type RewardProgramType = 'liquidity' | 'maker_rebate' | 'volume' | 'points' | 'fee_share';

export interface RewardAmount {
  kind: 'budget' | 'rate';
  /** Exact decimal string in the native denomination, without conversion or allocation. */
  value: string;
  /** Includes the denominator when the amount is a rate. */
  unit: string;
  currency: string | null;
}

export interface RewardPeriod {
  start: string | null;
  end: string | null;
  cadence?: string;
}

export interface RewardConstraint {
  name: string;
  value: string;
  unit: string;
  /** What this parameter measures, such as aggregate book depth. */
  basis: string;
}

export interface RewardSource {
  url: string;
  observedAt: string;
}

interface RewardProgramFacts {
  id: string;
  /** Shared pool references must never be summed as per-market money. */
  poolId: string;
  scope: 'market' | 'event' | 'category' | 'product';
  period: RewardPeriod;
  constraints: RewardConstraint[];
  source: RewardSource;
  provenance: 'published' | 'derived';
}

/** Points carry no currency and never enter a USD sort or filter. */
export type RewardProgram = RewardProgramFacts &
  (
    | { type: 'points'; amount: RewardAmount & { currency: null } }
    | { type: Exclude<RewardProgramType, 'points'>; amount: RewardAmount }
  );

export interface MarketRewards {
  coverage: 'verified' | 'none' | 'unknown';
  programs: RewardProgram[];
}

export interface UnifiedMarket {
  marketId: string;
  title: string;
  /** A title you can show as is: the event name and the market title, for example
   *  "BLG vs TI: Match Winner". Equal to title when the title already names the event, no
   *  event name is known, or the market is a multi-leg combo. Always emitted; `title` and
   *  `eventTitle` never change. */
  displayTitle: string;
  description: string;
  outcomes: MarketOutcome[];
  /** null means the venue publishes no such figure; 0 is a real venue-published zero */
  volume24h: number | null;
  /** Metric-specific provenance. Omitted until a source-aware value is available. */
  volume24hSource?: Volume24hSource;
  /** 2026-10-05: Expose finite USD volume (USDC at par); otherwise null. */
  volume24hUsd?: number | null;
  /** 2026-10-05: Identify native volume units; null for unsupported or unknown units. */
  volume24hUnit?: 'usd' | 'usdc' | 'contracts' | null;
  /** 2026-10-05: Separate volume freshness from quotes (ISO date-time); null when unknown. */
  volume24hAsOf?: string | null;
  /** 2026-10-05: Track oldest cached enrichment (ISO date-time); null without enrichment or in SQL. */
  priceChangeAsOf?: string | null;
  /** Representative outcome's 24h probability delta in [-1, 1]; null when unavailable or closed. */
  priceChange24h?: number | null;
  /** 2026-11-20 (AW270 b, AW273): 24 hour dollar volume; null exactly when the basis is unknown. Behind READS_DOLLAR_VOLUME. */
  dollarVolume24h?: number | null;
  /** 2026-11-20 (AW273 Q7): how dollarVolume24h was obtained. */
  dollarVolume24hBasis?: 'exact' | 'estimated' | 'unknown';
  /** 2026-10-18: Venue creation instant as an RFC 3339 date-time in UTC with millisecond precision; null means no validated stored value. */
  createdAt: string | null;
  /** 2026-10-19 (incremental catalog): row write time (RFC 3339, UTC); always served, legacy caller-supplied records may omit it. */
  updatedAt?: string;
  /** null means the venue publishes no such figure; 0 is a real venue-published zero */
  liquidity: number | null;
  url: string;
  /** Price observation time (ISO). Polymarket uses the later snapshot or verified catalog observation, never later than now. */
  asOf: string | null;
  provenance: CatalogProvenance;
  capabilities: Capabilities;
  /** 2026-10-29: present only with `detailProfile: 'polymarket-native-catalog-v1'` on a server
   *  that supports it; null when no verified observation is available. Apply your own age
   *  limit to `observedAt`; absence on an older server is unavailable, not fresh. */
  catalogObservation?: PolymarketCatalogObservation | null;
  eventId?: string;
  slug?: string;
  resolutionDate?: string | null;
  /** True when the market is still open and its stored close date (`resolutionDate`) is
   *  earlier than the response time; false for a closed market or when no close date is
   *  stored. Always emitted; never changes `status` or listing membership. A past close date
   *  does not mean the market stopped trading. */
  closeDatePassed: boolean;
  /** 2026-11-07: the venue's stated expected resolution (settlement) instant as an RFC 3339
   *  date-time in UTC; always emitted, null when the venue states none. Never derived from
   *  `resolutionDate` or the close date. */
  expectedResolutionDate: string | null;
  volume?: number;
  openInterest?: number | null;
  openInterestUnit?: string | null;
  /** Summed venue-published liquidity-reward daily rate (USD/day); null = none published. */
  rewardsDailyRate?: number | null;
  /** Typed native programme evidence; older servers may omit it. Currently only Kalshi
   *  programmes are covered; other venues report unknown. */
  rewards?: MarketRewards;
  volumeUnit?: string;
  volumeAsOf?: string;
  image?: string | null;
  /** Event/parent-level artwork, distinct from the market's own image. */
  eventImage?: string | null;
  /** The parent event's own title as the venue states it; null when Predictefy stores none.
   *  `title` can compose "Event - Question", so read the event's name here, not from `title`. */
  eventTitle: string | null;
  /** The parent event's own slug as the venue states it; null when Predictefy stores none, as
   *  for venues that publish no event slug. Read it here rather than parsing it out of `url`. */
  eventSlug: string | null;
  /** The picture to show. It is the venue's art when it has any, else a stored substitute (see
   *  imageSource); null until the image-resolve stage has written this market. Thumbnail rule:
   *  `imageResolved ?? image ?? eventImage`. */
  imageResolved: string | null;
  /** Why `imageResolved` is what it is; null exactly when `imageResolved` is null. */
  imageSource: ImageSource | null;
  category?: string;
  tags?: string[];
  canonicalCategory?: string | null;
  canonicalTags?: string[];
  /** Price increment in decimal probability units (0, 1]. Rain publishes none, so it remains absent. */
  tickSize?: number;
  /** Reserved minimum in venue-published units, without conversion. No venue publishes it today; absent, including for Rain. */
  minOrderSize?: number;
  status?: string;
  /** Rain venue-published EVM market address, preserving case; omitted when unavailable, absent elsewhere. */
  contractAddress?: string;
  /** Rain execution collateral from the pool's token fields; absent elsewhere or when unpublished. */
  collateralToken?: CollateralToken;
  sourceMetadata?: Record<string, unknown> & KalshiSubtitleFields;
  sourceExchange?: string;
  yes?: MarketOutcome;
  no?: MarketOutcome;
  up?: MarketOutcome;
  down?: MarketOutcome;
}

export interface MoverMarket extends UnifiedMarket {
  mover:
    | {
        outcomeId: string;
        window: PriceChangeWindow;
        change: number;
        unit: 'probability_delta';
      }
    | {
        outcomeId: string;
        window: '24h';
        /** Decimal relative change; 1 means +100%. */
        change: number;
        unit: 'relative_change';
        marketKey: string;
        profile: 'landing-relative24h-v1';
        referencePrice: number;
        currentPrice: number;
        referenceAtMs: number;
        currentAtMs: number;
        evaluatedAtMs: number;
        currentSource: 'catalog' | 'overlay' | 'tape';
        /** SX Bet native hash#0/#1 or Hyperliquid native YES/NO coin index. */
        nativeOutcomeIndex?: 0 | 1;
        /** Validated selected native ID for SX, Gemini, Predictfun or Hyperliquid (ERC-1155 token for Predictfun). */
        nativeOutcomeId?: string;
      };
}

export interface EventCatalogSummary {
  scope: 'eligible-members-v1';
  membershipComplete: true;
  matchedMarketCount: number;
  representativeMarketId: string;
  volume24h: {
    value: number | null;
    unit: 'USD' | 'USDC' | 'CONTRACTS' | null;
    knownMembers: number;
  };
  volume24hUsd: { value: number | null; knownMembers: number };
  volumeTotalUsd: { value: number | null; knownMembers: number };
  liquidityUsd: { value: number | null; knownMembers: number };
}

/**
 * 2026-10-31: the plain event-list aggregate, present only when the
 * request carries sort=totalVolume, volume24hMin, volume24hMax or eventAggregates=true.
 * Covers every matching member before marketsLimit projects the page.
 */
export interface EventAggregates {
  memberCount: number;
  /** Complete native 24h sum in the venue's declared unit; null unless every member contributes. */
  volume24h: {
    value: number | null;
    /** Common member label, or null when a label is unknown or the labels differ. */
    unit: 'USD' | 'USDC' | 'CONTRACTS' | null;
    knownMembers: number;
  };
  /** Strict all-USD lifetime sum (USD and USDC at par); null when any member is unknown or not USD. */
  volumeTotalUsd: { value: number | null; knownMembers: number };
  /** 2026-11-01: the all-USD lifetime
   *  sum over matching members with a known value (unknown or non-USD members are skipped);
   *  null only when no member is known. This is the sort=totalVolume rank key. */
  volumeKnownUsd: { value: number | null; knownMembers: number; memberCount: number };
}

export interface UnifiedEvent {
  /** Present only with an explicit complete-member event keyword or native-topic profile. */
  catalogSummary?: EventCatalogSummary;
  /** 2026-10-31: event-list aggregates, only on a requested marker. */
  aggregates?: EventAggregates;
  id: string;
  title: string;
  description: string;
  slug: string;
  markets: UnifiedMarket[];
  /** 2026-10-18: Full matching member count before any event-list cap. */
  marketCount: number;
  /** 2026-10-18: True when the event-list cap omitted matching members; detail and series stay complete. */
  marketsTruncated: boolean;
  /** Normally sums known values; the explicit event keyword profile requires complete compatible values. */
  volume24h: number | null;
  /** 2026-10-19 (event volume): agreeing parent fact at the newest member snapshot, else null. */
  venueVolume24h: number | null;
  /** Venue-reported lifetime parent event USD volume (including closed/resolved and truncated sub-markets) when available, else null. */
  venueVolume: number | null;
  /** Present whenever volume24h is known; sources stay distinct and partial flags null members. */
  volume24hSource?: Volume24hAggregateSource;
  /** 2026-10-05: Require every member's USD volume (USDC at par) and a finite sum; otherwise null. */
  volume24hUsd?: number | null;
  /** 2026-10-05: Identify common member units; null for mixed, unsupported or unknown units. */
  volume24hUnit?: 'usd' | 'usdc' | 'contracts' | null;
  /** 2026-10-05: Track oldest contributing volume (ISO date-time); null if absent or any age is unknown. */
  volume24hAsOf?: string | null;
  /** 2026-10-05: Track oldest member enrichment (ISO date-time); null without enrichment or in SQL. */
  priceChangeAsOf?: string | null;
  /** 2026-10-18: Venue creation instant as an RFC 3339 date-time in UTC with millisecond precision; null means no validated stored value. */
  createdAt: string | null;
  /** Time used for newest ordering, when available. */
  newestAt?: string | null;
  /** 2026-11-10 (Terminal T8): the stored fact behind newestAt. */
  newestAtSource?: 'venue-event' | 'venue-market' | 'first-seen' | null;
  url: string;
  volume?: number;
  image?: string;
  category?: string;
  tags?: string[];
  canonicalCategory?: string | null;
  canonicalTags?: string[];
  sourceExchange?: string;
  sourceMetadata?: Record<string, unknown>;
  asOf?: string;
  provenance?: { source?: CatalogProvenanceSource };
}

export interface UnifiedSeries {
  id: string;
  title: string;
  ticker?: string;
  slug?: string;
  description?: string;
  recurrence?: string;
  events?: UnifiedEvent[];
  url?: string;
  /** The venue's series art where Predictefy stores one (Kalshi); absent otherwise. */
  image?: string;
  sourceExchange?: string;
  sourceMetadata?: Record<string, unknown>;
}

/** One canonical category returned by the Predictefy taxonomy discovery verb. */
export interface CanonicalCategory {
  slug: string;
  label: string;
  marketCount: number;
  volume24h: number;
  /** Omitted when the aggregate spans missing or mixed provenance. */
  volume24hSource?: Volume24hAggregateSource;
}

/** One canonical tag returned by the Predictefy taxonomy discovery verb. */
export interface CanonicalTag {
  slug: string;
  label: string;
  category: string;
  marketCount: number;
}

// ---------------------------------------------------------------------------
// A6 — filter criteria (client.router.filterMarkets / filterEvents). These are
// PURE stateless filters: you pass items + criteria and get the matching subset back.
// The filter-FUNCTION form is client-only (cannot cross HTTP) — use a string
// (title substring) or one of these criteria objects.
// ---------------------------------------------------------------------------

/** Inclusive numeric range; omit a bound to leave that side open. */
export interface RangeFilter {
  min?: number;
  max?: number;
}

export type PriceOutcome = 'yes' | 'no' | 'up' | 'down';

/** Fields a market text search can cover (MarketFilterCriteria.searchIn). */
export type MarketSearchField = 'title' | 'description' | 'category' | 'tags' | 'outcomes';

/** Fields an event text search can cover (EventFilterCriteria.searchIn). */
export type EventSearchField = 'title' | 'description' | 'category' | 'tags';

/** Structured market filter (MarketFilterCriteria). resolutionDate bounds are ISO
 *  strings or epoch ms (a Date cannot cross HTTP). The pure predicate that applies these
 *  criteria to rows you already hold is exported from this package's market-filter module. */
export interface MarketFilterCriteria {
  text?: string;
  searchIn?: MarketSearchField[];
  volume24h?: RangeFilter;
  volume?: RangeFilter;
  liquidity?: RangeFilter;
  openInterest?: RangeFilter;
  resolutionDate?: { before?: string | number; after?: string | number };
  category?: string;
  tags?: string[];
  canonicalCategory?: string;
  canonicalTags?: string[];
  price?: { outcome: PriceOutcome; min?: number; max?: number };
  priceChange1m?: { outcome: PriceOutcome; min?: number; max?: number };
  priceChange5m?: { outcome: PriceOutcome; min?: number; max?: number };
  priceChange15m?: { outcome: PriceOutcome; min?: number; max?: number };
  priceChange1h?: { outcome: PriceOutcome; min?: number; max?: number };
  priceChange6h?: { outcome: PriceOutcome; min?: number; max?: number };
  priceChange24h?: { outcome: PriceOutcome; min?: number; max?: number };
  priceChange7d?: { outcome: PriceOutcome; min?: number; max?: number };
  priceChange30d?: { outcome: PriceOutcome; min?: number; max?: number };
}

/** Structured event filter (EventFilterCriteria). */
export interface EventFilterCriteria {
  text?: string;
  searchIn?: EventSearchField[];
  category?: string;
  tags?: string[];
  canonicalCategory?: string;
  canonicalTags?: string[];
  marketCount?: RangeFilter;
  totalVolume?: RangeFilter;
}

export interface OrderLevel {
  /** Probability 0..1. */
  price: number;
  size: number;
  orderCount?: number;
}

export interface OrderBook {
  /** Archived point reads attach the snapshot metadata to the book. */
  meta?: {
    snapshotTs: string;
    source: 'tape' | 'poll';
    gapsInWindow?: number;
    provenance: { source: 'archive' };
    reconstruction: 'snapshot-series';
  };
  bids: OrderLevel[];
  asks: OrderLevel[];
  /** Epoch ms. */
  timestamp?: number;
  datetime?: string;
  /** Whether the venue marks this snapshot as a negative-risk market. */
  isNegRisk?: boolean;
  /** Last traded price when the venue includes it with the book snapshot. */
  lastTradePrice?: number;
  /** Superset: freshness (ISO). */
  asOf?: string;
  provenance?: { source?: LiveDataProvenanceSource };
  /** Honesty flags (synthetic, cached). */
  sourceMetadata?: Record<string, unknown>;
}

/** Range metadata emitted with persisted order-book snapshots. */
export interface ArchivedOrderBookSeriesMeta {
  count: number;
  truncated: boolean;
  coverage: { from: string; to: string };
  provenance: { source: 'archive' };
  reconstruction: 'snapshot-series';
}

/** Oldest-first persisted books with the route's coverage/truncation disclosure attached. */
export type ArchivedOrderBookSeries = OrderBook[] & {
  meta?: ArchivedOrderBookSeriesMeta;
};

// ── Order-book event tape (GET /v1/history/books/events) ─────────────────────
// The rows UNDERNEATH a snapshot series: the immutable per-outcome capture tape.

/** What one tape row is. `gap` is the point — a capture discontinuity is RECORDED
 *  rather than papered over, so a backtest can see where the tape is incomplete
 *  instead of reading a missing stretch as a quiet market. */
export type BookEventKind = 'snapshot' | 'delta' | 'gap' | 'heartbeat';

/** One row of the order-book capture tape. A `delta` carries `side`/`price`/`size`, a
 *  `snapshot` carries `levels`, and `gap`/`heartbeat` carry neither. */
export interface BookEvent {
  /** When Predictefy received the row — the tape's own clock and its sort key. */
  ts: string;
  /** The venue's own timestamp where it publishes one; null where it does not. */
  tsVenue?: string | null;
  /** Per-outcome capture sequence. A string so a bigint cannot be rounded. */
  seq: string;
  kind: BookEventKind;
  side?: 'bid' | 'ask';
  price?: number;
  /** Delta rows only; ZERO removes the level rather than resting a zero-size quote. */
  size?: number;
  /** Present on a `snapshot` row: the whole book as it was captured. */
  levels?: { bids: OrderLevel[]; asks: OrderLevel[] };
}

export interface BookEventsParams {
  /** Served venue slug; history is venue-scoped, so `router` is rejected. */
  venue: string;
  /** The VENUE-NATIVE outcome id: the tape is keyed by what the capture subscribed to. */
  outcomeId: string;
  /** Optional market selector required when `outcomeId` is a per-market index. */
  marketId?: string;
  /** Window start (ISO timestamp, epoch ms, or Date). REQUIRED because the route has no default. */
  since: string | number | Date;
  /** Window end, and never before `since`. REQUIRED for the same reason. */
  until: string | number | Date;
  /** Rows per page, 1..5,000 (default 500). */
  limit?: number;
  /** Opaque cursor: continues the immutable tape strictly after the last returned row,
   *  so a cursor never re-reads or skips one. */
  cursor?: string;
}

/** `truncated` says the window held more rows than this page returned.
 *  A type alias, not an interface: only an alias gets the implicit index signature that
 *  makes it assignable to the open-ended `ResponseMeta` on `PageOf`. */
export type BookEventsMeta = {
  truncated: boolean;
  /** The route names its cursor `cursor`, not `nextCursor`; the client lifts it. */
  cursor?: string;
};

export interface Trade {
  id: string;
  /** Epoch ms. */
  timestamp: number;
  /** Null on parimutuel venues — no execution price exists at bet time; the effective
   * payout multiple is fixed only at settlement. This is the deliberate contract precedent
   * for the unknown-vs-zero family (testers' PDF-041). */
  price: number | null;
  amount: number;
  side: 'buy' | 'sell' | 'unknown';
  outcomeId?: string;
  asOf?: string;
  provenance?: { source?: LiveDataProvenanceSource };
}

export type PriceCandleSource = 'official' | 'onchain' | 'write-forward' | 'derived';
export type PriceCandleSourceType =
  | 'true-candle'
  | 'point-derived'
  | 'trade-derived'
  | 'rest-derived'
  | 'book-derived'
  | 'rollup';
export type PriceCandleQuality = 'ok' | 'partial' | 'suspect' | 'mixed';

export interface PriceCandle {
  /** Unix ms for the candle bucket. */
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number | null;
  source: PriceCandleSource;
  /** Distinguishes true candles from derived candles, including rollup candles. */
  sourceType: PriceCandleSourceType;
  /** `mixed` means the candle includes inputs of differing quality. */
  quality: PriceCandleQuality;
  isTrueCandle: boolean;
}

/** History envelope provenance is deliberately a bare string, not `{ source: ... }`. */
export type HistoryProvenance = 'venue-native' | 'predictefy-store' | 'merged';

/** The complete optional meta object emitted by prediction-market fetchOHLCV. */
export interface HistoryMeta {
  asOf?: string;
  provenance: HistoryProvenance;
  /** Sent only as `false`: a read was cut, failed or timed out, so candles may be missing. */
  complete?: boolean;
  /**
   * ISO start of the earliest returned candle, when only older candles may be missing. If
   * `complete` is `false` without it, candles may be missing anywhere, including the newest.
   */
  coveredFrom?: string;
  /** Present on empty responses when the server classified why no candles were returned. */
  emptyReason?: string;
}

/** Candle data with history-only envelope metadata attached to the returned array. */
export type PriceCandleSeries = PriceCandle[] & { meta?: HistoryMeta };

/** One fetchSparklines item: a catalog or venue-native outcome id, optionally narrowed. */
export interface SparklineRequestItem {
  outcomeId: string;
  /** Narrow to one stored market when a native id is shared by several (e.g. myriad). */
  marketId?: string;
}

export interface FetchSparklinesOptions {
  /** Trailing window ending now, 1–720; defaults to 168. */
  hours?: number;
  /** Bucket size; defaults to `1h`. */
  resolution?: '1h' | '1d';
}

export type SparklineStatus = 'ok' | 'empty' | 'unknown' | 'unchecked';
export type SparklineLane = 'stored' | 'trade-derived' | 'rest-derived' | 'rollup';

export interface SparklineSeries {
  /** The outcome id exactly as requested. */
  id: string;
  marketId: string | null;
  /**
   * `empty` = known outcome, nothing in the window; `unknown` = never captured;
   * `unchecked` = nothing in the window and the coverage probe did not finish inside its
   * budget, so neither of the other two labels is claimed.
   */
  status: SparklineStatus;
  /** The stored outcome id the points came from; null without points. */
  outcomeId: string | null;
  /** True when the id matched several stored outcomes; the densest one was kept. */
  ambiguous: boolean;
  lane: SparklineLane | null;
  /** Unix ms per bucket, ascending; parallel to `closes`. */
  timestamps: number[];
  closes: number[];
  sourceTypes: PriceCandleSourceType[];
  quality: PriceCandleQuality | null;
  /** True only when every returned point is a venue-issued true candle. */
  isTrueCandle: boolean;
}

export interface SparklineMeta {
  provenance: 'predictefy-store';
  resolution: '1h' | '1d';
  start: string;
  end: string;
  /**
   * True when the plan's trailing history window moved `start`. Decided on the bucket-aligned
   * start, so a request for exactly the entitled window is clamped too; `start` is then the
   * first bucket boundary at or after the cutoff, never before it.
   */
  clampedToPlanWindow: boolean;
  /** Total points returned; also the metered units. */
  points: number;
  /**
   * 2026-11-10: requested items answered from the reads service's short-TTL per-item series
   * cache (60 seconds by default). A cached series may trail the store by at most that TTL.
   */
  cacheHits?: number;
}

/** Batch sparklines with their envelope metadata attached to the returned array. */
export type SparklineBatch = SparklineSeries[] & { meta?: SparklineMeta };

/** One book level the fill walk consumed — derived entirely from the book YOU passed in. */
export interface ExecutionPriceLevel {
  /** The level's price, exactly as supplied. */
  price: number;
  /** How much of the requested size this level filled. */
  size: number;
  /** Running filled total through this level. */
  cumulativeSize: number;
  /** Running cost through this level (price x size, summed), 6dp. */
  cumulativeCost: number;
}

export interface ExecutionPriceResult {
  /** VWAP of the filled portion (probability 0..1). */
  price: number;
  /** Contracts/shares filled. */
  filledAmount: number;
  fullyFilled: boolean;
  /** Predictefy extension: the per-level breakdown behind the VWAP, in
   *  consumption order. Empty when nothing filled. */
  levels: ExecutionPriceLevel[];
}

// ---------------------------------------------------------------------------
// Cluster / discrepancy DTOs (/v1 surface)
// ---------------------------------------------------------------------------

export interface Cluster {
  clusterId: string;
  question: string | null;
  normalizedQuestion: string | null;
  category: string | null;
  aggAvgYes: number | null;
  aggSpread: number | null;
  venueCount: number | null;
  venues: string[];
  hasDiscrepancy: boolean;
  maxSpread: number | null;
  /** Match score — `similarity`, never "confidence". */
  similarity: number | null;
  closeDate: string | null;
  /** Data-as-of (earliest member asOf). NOT the row write-time. */
  asOf: string | null;
  updatedAt: string;
}

export interface ClusterMember {
  clusterId: string;
  marketPk: string;
  venue: string | null;
  yesPrice: number | null;
  noPrice: number | null;
  volume24h: number | null;
  /** Metric-specific provenance copied from the current market when available. */
  volume24hSource?: Volume24hSource;
  liquidity: number | null;
  similarity: number | null;
}

export type ClusterDetail = Cluster & { members: ClusterMember[] };

/** Nullable fields follow this SDK's known-absent-is-null convention.
 *  Every key is present except `volume24hSource`, the one optional key. */
export interface DiscrepancyLegMarket {
  title: string;
  venue: string;
  status: string;
  closeDate: string | null;
  image: string | null;
  /** The picture to show and why (MKT-IMG D8); both null until the image-resolve stage wrote it. */
  imageResolved: string | null;
  imageSource: ImageSource | null;
  volume24h: number | null;
  /** Provenance for `volume24h`; absent when the catalog row carries none. */
  volume24hSource?: Volume24hSource;
  liquidity: number | null;
}

/** One venue leg of a discrepancy. `canonicalMarketId` = "{venue}:{marketId}". */
export interface DiscrepancyLeg {
  venue: string;
  canonicalMarketId: string;
  yesPrice: number;
  /** Both selected legs disclose basis when either selected price is a midpoint. */
  priceBasis?: PriceBasis;
  /** Present only when the list request passed expand=markets. */
  market?: DiscrepancyLegMarket;
}

/** A cross-venue price gap — INDICATIVE only, never labeled "arbitrage". */
export interface IndicativeDiscrepancy {
  /** Recorded resolution verdict, separate from similarity and indicative price differences. */
  matchQuality: MatchQuality;
  /** 2026-11-11: present when either leg has unconfirmed settlement rules. */
  settlementDisclaimer?: SettlementDisclaimer;
  clusterId: string;
  question: string;
  venues: string[];
  /** high.yesPrice - low.yesPrice across distinct venues — indicative, not executable. */
  spread: number;
  low: DiscrepancyLeg;
  high: DiscrepancyLeg;
  /** Raw voyage-3.5 cosine — `similarity`, never "confidence". */
  similarity: number;
  /** Optional indicative match confidence in [0,1], separate from similarity. Not a settlement-equivalence guarantee. Absent when unavailable; older responses can omit it. */
  matchProbability?: number;
  label: 'indicative price discrepancy';
  asOf: string;
}

// ── Persisted discrepancy history (GET /v1/discrepancies/history) ────────────
// The stored trail behind the live list: what a cluster's gap looked like, when.

/** One leg as it stood when the row was recorded. `low` is the cheap venue and `high`
 *  the dear one — the same model the live discrepancy uses. */
export interface DiscrepancyHistoryLeg {
  venue: string;
  /** Composite "{venue}:{marketId}" identifier. */
  canonicalMarketId: string;
  /** The leg's recorded price, or null when none was computable at the time. */
  price: number | null;
}

/** One recorded observation of a cluster's discrepancy. A row is written only when the
 *  content CHANGES, so consecutive `observedAt` values are not evenly spaced and a
 *  repeated `contentHash` never appears back to back. */
export interface DiscrepancyHistoryEntry {
  /** bigserial, kept as a string so JavaScript cannot round it. */
  id: string;
  clusterId: string;
  observedAt: string;
  /** Which publisher wrote the row. */
  source: string;
  /** Per-cluster change key over the content fields only — identity and clock stay out. */
  contentHash: string;
  contracts: number;
  netEdge: number | null;
  roi: number | null;
  executable: boolean;
  /** 2026-11-11: present when either recorded leg has unconfirmed settlement rules. */
  settlementDisclaimer?: SettlementDisclaimer;
  legs: { low: DiscrepancyHistoryLeg; high: DiscrepancyHistoryLeg };
}

export interface DiscrepancyHistoryParams {
  /** Window start (ISO timestamp, epoch ms, or Date). Defaults to 24 hours before `to`. */
  from?: string | number | Date;
  /** Window end; defaults to now. The span is REJECTED above 90 days, never clamped. */
  to?: string | number | Date;
  /** Narrow to one cluster's own trail. */
  clusterId?: string;
  /** Rows per page, 1..100 (default 20). */
  limit?: number;
  /** This route is OFFSET-paged, not cursor-paged: walk it with `page.hasMore`. */
  offset?: number;
}

export type ArbitrageLegReason =
  | 'unverified_fees'
  | 'market_not_open'
  | 'synthetic_book'
  | 'book_unavailable'
  | 'no_asks'
  | 'insufficient_depth'
  | 'below_min_order_value';

/** One taker-buy leg priced from a live order book at the requested contract size. */
export interface ArbitrageLeg {
  venue: string;
  /** Composite "{venue}:{marketId}" identifier. */
  canonicalMarketId: string;
  side: 'yes' | 'no';
  /** This leg's ISO-8601 book observation time; null when missing, omitted by older servers; clocks follow `assessedAt`. */
  asOf?: string | null;
  /** Book source: predictefy-live for the live hub or venue-rest for a direct venue read; null when missing or unknown. */
  bookSource?: string | null;
  /** `live` describes liveness at assessment time, not venue capability or current freshness. `false` can mean a venue observation (bookSource: "venue-rest") or a Predictefy observation up to 60 seconds old (bookSource: "predictefy-live"). Some venues, including Gemini, Opinion and SX Bet, do not report liveness and can have live: false with bookSource: "predictefy-live". Missing books have null live, asOf and bookSource. Older stream messages can omit these keys. For a venue observation, inspect bookSource. */
  live?: boolean | null;
  /** Real-world outcome this leg buys: 'home', 'away', 'draw', 'over', 'under', 'yes', 'no' or 'team:<team_id>'. Optional string; vocabulary can grow. When absent, side alone describes the leg. A selection does not imply executability or verified settlement equivalence; unresolved mappings remain indicative price discrepancies. */
  selection?: string;
  executable: boolean;
  reasons: ArbitrageLegReason[];
  /** Research note when the venue has no verified fee model. */
  note?: string;
  vwap: number | null;
  cost: number | null;
  fee: number | null;
  /** The verified fee schedule variant applied to this fill. */
  feeBasis?: string;
  filled: number;
  fullyFilled: boolean;
  /** Size in the venue book unit at bestAsk, or null when unavailable. Served with sports data. */
  sizeAtPrice?: number | null;
  /** Best ask used for liquidityUsd, or null when unavailable. Older servers omit it. */
  bestAsk?: number | null;
}

export type ArbitrageResolutionReason =
  | ''
  | 'threshold_conflict'
  | 'stage_conflict'
  | 'source_conflict';

/** Why the requested USD budget has no allocation. */
export type ArbitrageStakeReason = 'not_executable' | 'fills_unavailable' | 'below_one_contract';

/** One taker-buy leg in the server's whole-contract stake allocation. */
export interface ArbitrageStakeLeg {
  venue: string;
  canonicalMarketId: string;
  side: 'yes' | 'no';
  selection?: string;
  contracts: number;
  cost: number;
  fee: number;
}

/** Largest affordable whole-contract allocation within the recorded assessed depth. */
export interface ArbitrageStakeAllocation {
  contracts: number;
  /** The allocation equals the assessed contract size. */
  exact: boolean;
  /** The budget exceeds the assessed total cost, so recorded depth caps the allocation. */
  capped: boolean;
  legs: { buyYes: ArbitrageStakeLeg; buyNo: ArbitrageStakeLeg };
  settlementFee: number;
  totalCost: number;
  payout: number;
  profit: number;
  /** Small allocations can lose money because of per-order minimum fees. */
  profitable: boolean;
  /** Profit / totalCost, rounded down to four decimals; null when totalCost is zero. */
  roi: number | null;
  unallocated: number;
}

/** Optional USD projection, with either an allocation or the reason it cannot be priced. */
export type ArbitrageStake = {
  requested: number;
} & (
  | { reason: null; allocation: ArbitrageStakeAllocation }
  | { reason: ArbitrageStakeReason; allocation: null }
);

export interface DisruptionSettlementClause {
  term:
    | 'resolves_no'
    | 'resolves_yes'
    | 'fifty_fifty'
    | 'last_fair_price'
    | 'void_refund'
    | 'stays_open'
    | 'not_stated';
  cutoff: string | null;
  source: 'market_text' | 'house_rule';
}
export interface VenueDisruptionDisclosure {
  venue: string;
  postponement: DisruptionSettlementClause;
  cancellation:
    | DisruptionSettlementClause
    | {
        term: 'resolves_by_win_threshold';
        cutoff: string;
        source: 'market_text';
        ifThresholdMet: 'yes';
        otherwise: 'no';
      };
}
export interface DisruptionDisclosure {
  code: 'disruption_terms_differ' | 'disruption_payout_risk';
  message: string;
  venues: VenueDisruptionDisclosure[];
}
/** A discrepancy cluster assessed against live books and every executable gate. */
export interface ArbitrageAssessment {
  disruptionDisclosure?: DisruptionDisclosure;
  clusterId: string;
  question: string;
  /** Candidate similarity from matching; NOT the match score. */
  similarity: number;
  contracts: number;
  legs: { buyYes: ArbitrageLeg; buyNo: ArbitrageLeg };
  resolution: {
    compatible: boolean;
    reason: ArbitrageResolutionReason;
    auditReasons: string[];
  };
  settlementFee: number | null;
  totalCost: number | null;
  payout: number;
  netEdge: number | null;
  roi: number | null;
  /** Recorded resolution verdict. Verified only while a high-confidence recorded verdict exists for both markets' current rules text; a rules change clears verified status. 'unverified' makes the row an 'indicative price discrepancy' and adds 'resolution_equivalence_unverified' to reasons. */
  resolutionEquivalence: 'verified' | 'unverified';
  matchScore: number | null;
  matchBand: MatchBand;
  /** Whether the pair is on the list. */
  listed?: boolean;
  /**
   * `proven`: The two markets' rules were checked to match.
   * `scored`: Listed on its match score.
   */
  listMark?: 'proven' | 'scored';
  /** For a numeric feed score, points sum to 100 minus matchScore. */
  matchDifferences: MatchDifference[];
  /** For an arbitrage row, liquidity is the dollar amount available on every side at each side's best ask.
   *  It is the smallest leg size at its best ask (in contracts that pay $1) times the sum of the legs'
   *  best asks, rounded to cents, with no fees. Null when a leg has no size at its best ask or its
   *  book is not live. Omitted by older servers. */
  liquidityUsd?: number | null;
  executable: boolean;
  /** Pair-level failing gates; empty when the row is executable. */
  reasons: string[];
  label: 'arbitrage' | 'indicative price discrepancy';
  /** Earliest live-book freshness; null when either book is unavailable. */
  asOf: string | null;
  /** ISO-8601 assessment time; non-null when present, omitted by older responses. A row without assessedAt has unknown freshness. Allow at least 30 seconds between published or streamed updates. meta.asOf is publication time; assessedAt can precede it by a minute or more. live: true describes liveness at assessedAt, not at publication. Use per-leg asOf for book freshness. */
  assessedAt?: string;
  /** Present only when a stake budget was requested. */
  stake?: ArbitrageStake;
  /** 2026-11-11: present when either priced leg has unconfirmed settlement rules. Carried on
   *  computed, targeted, published and streamed rows alike, because they share this type. */
  settlementDisclaimer?: SettlementDisclaimer;
}

// ---------------------------------------------------------------------------
// Data Feeds watch* (streaming reference tickers over the hosted WebSocket)
// ---------------------------------------------------------------------------

/** Feed provenance is separate from prediction-market provenance. */
export type FeedProvenanceSource = 'binance-rest' | 'binance-ws' | 'chainlink-onchain';

export interface FeedProvenance {
  source: FeedProvenanceSource;
}

/** A normalized reference ticker (Binance spot / Chainlink oracle). Mirrors the
 *  hosted feedTicker frame's `data`. `sourceMetadata.transport` discloses how it was
 *  sourced ('websocket' for Binance, 'poll' for Chainlink — poll-backed). */
export interface FeedTicker {
  symbol: string;
  timestamp?: number;
  datetime?: string;
  high?: number;
  low?: number;
  bid?: number;
  ask?: number;
  vwap?: number;
  open?: number;
  close?: number;
  last?: number;
  previousClose?: number;
  change?: number;
  percentage?: number;
  baseVolume?: number;
  quoteVolume?: number;
  /** Upstream event time (never a local Date.now()). */
  asOf: string;
  provenance: FeedProvenance;
  sourceMetadata?: Record<string, unknown>;
}

/** Reference feeds that expose a live ticker stream. */
export type FeedName = 'binance' | 'chainlink' | (string & {});

export interface WatchFeedTickerParams {
  /** 'binance' (spot, real WebSocket) or 'chainlink' (oracle, poll-backed). */
  feed: FeedName;
  /** Symbol, e.g. 'BTC/USDT' (binance) or 'BTC/USD' (chainlink). */
  symbol: string;
  /** Optional client-side label (not sent over the wire; for your own logging). */
  id?: string;
}

/** feeds.fetchHistoricalPrices params (GET /api/feeds/{feed}/fetchHistoricalPrices).
 *  Shaped server-side from each feed's EXISTING source — Chainlink on-chain oracle
 *  rounds ('chainlink', symbol e.g. 'BTC/USD') or Binance candle history ('binance',
 *  symbol e.g. 'BTC/USDT') — never a hosted indexer. */
export interface FetchFeedHistoricalPricesParams {
  feed: FeedName;
  /** Symbol, e.g. 'BTC/USD' (chainlink) or 'BTC/USDT' (binance). */
  symbol: string;
  /** Inclusive lower bound, epoch SECONDS. */
  fromTimestamp?: number;
  /** Inclusive upper bound, epoch SECONDS. */
  untilTimestamp?: number;
  /** Max records to return (server-clamped). */
  maxSize?: number;
  /** Sort by upstream event time; server default is 'desc' (newest first). */
  order?: 'asc' | 'desc';
}

/** One order-book frame from the streaming service. The venue book is always a
 *  FULL book, so an 'update' replaces the previous view exactly like a 'snapshot'. */
export interface OrderBookUpdate {
  /** Venue id the book belongs to (echoed — the venue-wide firehose needs it). */
  venue: string;
  /** Venue-native market id (Polymarket asset_id, Hyperliquid coin, …). */
  marketId: string;
  /** 'snapshot' (on subscribe / after backpressure coalescing) or 'update' (live tick). */
  type: 'snapshot' | 'update';
  /** The full book: bids/asks (probability 0..1 + size) and the source timestamp. */
  book: OrderBook;
}

export interface WatchOrderBookParams {
  /** Venue id, e.g. 'polymarket' or 'hyperliquid' (the keyless live streams today). */
  venue: string;
  /** Venue-native market id (Polymarket asset_id, Hyperliquid coin, …). */
  marketId: string;
  /** Optional client-side label (not sent over the wire; for your own logging). */
  id?: string;
}

export interface WatchOrderBooksParams {
  /** Venue id shared by every requested market id. */
  venue: string;
  /** Venue-native market ids. The stream service allows 50 subscriptions per connection. */
  marketIds: string[];
  /** Optional client-side label (not sent over the wire; for your own logging). */
  id?: string;
}

export type WatchAllOrderBooksParams =
  | {
      /** Venue id whose real shared/multiplexed order-book stream to follow,
       *  e.g. 'polymarket-mux' or 'hyperliquid'. Each frame carries its own venue
       *  + marketId. */
      venue: string;
      venues?: never;
      /** Optional client-side label (not sent over the wire; for your own logging). */
      id?: string;
    }
  | {
      /** Venue ids whose real shared/multiplexed order-book streams to follow. */
      venues: string[];
      venue?: never;
      /** Optional client-side label (not sent over the wire; for your own logging). */
      id?: string;
    };

// ---------------------------------------------------------------------------
// Streaming trades (watchTrades — native or disclosed chain-scan tapes over WebSocket)
// ---------------------------------------------------------------------------

/** One live trade from the streaming service (mirrors the hosted 'trade' frame's
 *  `data`). Rain, XO, and PRED emit chain-scanner-observed fills at the
 *  disclosed scan cadence; supported native venues retain their venue-feed semantics. */
export interface StreamTrade {
  id: string;
  /** ISO time string. */
  time: string;
  /** Epoch ms. */
  timestamp: number;
  /** Taker side. */
  type: 'Buy' | 'Sell';
  /** Null on parimutuel venues — no execution price exists at bet time; the effective
   * payout multiple is fixed only at settlement. This is the deliberate contract precedent
   * for the unknown-vs-zero family (testers' PDF-041). */
  usd: number | null;
  /** Outcome label. */
  outcome: string;
  outcomeIndex?: number | null;
  /** Filled size in shares/contracts. */
  shares: number;
  /** Null on parimutuel venues — no execution price exists at bet time; the effective
   * payout multiple is fixed only at settlement. This is the deliberate contract precedent
   * for the unknown-vs-zero family (testers' PDF-041). */
  price: number | null;
  /** Venue the fill came from (kept open — new venues stream without an SDK bump). */
  maker: string;
  transactionHash: string;
  wallet?: string | null;
  /** Counterparty wallet (known on orderbook fills, e.g. hyperliquid). */
  counterparty?: string | null;
}

/** One trade frame from the streaming service, echoing its venue + marketId. */
export interface TradeUpdate {
  /** Venue id the trade belongs to (echoed on the shared socket). */
  venue: string;
  /** Venue-native market id. */
  marketId: string;
  /** Present on frames reconstructed from the chain-scanner tape or public mempool. */
  provenance?: 'chain-scan' | 'mempool';
  /** Mempool lifecycle state when present; native frames omit it. */
  status?: 'pending' | 'confirmed' | 'dropped';
  /** ISO time the fill was first observed in the mempool, when supplied. */
  seenAt?: string;
  /** Mined block number, when supplied on confirmation. */
  blockNumber?: number;
  /** Why a mempool fill was dropped, when supplied on a dropped frame. */
  dropReason?: 'timeout' | 'reverted';
  /** The live trade. */
  trade: StreamTrade;
}

/** 'confirmed' is the default tape; 'all' adds pending and dropped frames to native
 *  frames; 'pending' follows only the mempool lifecycle through confirmation or drop. */
export type TradeStatusFilter = 'confirmed' | 'all' | 'pending';

export interface WatchTradesParams {
  /** Venue id with a native or disclosed chain-scanner trade stream. */
  venue: string;
  /** Venue-native market id. */
  marketId: string;
  /** Polymarket status filter (default 'confirmed'); pending fills require Pro+. */
  status?: TradeStatusFilter;
  /** Optional client-side label (not sent over the wire; for your own logging). */
  id?: string;
}

// ---------------------------------------------------------------------------
// Streaming prices (watchPrices — venue option-PRICE frames; Rain today)
// ---------------------------------------------------------------------------

/** One option-price row inside a price frame (mirrors the hosted frame). */
export interface StreamOptionPrice {
  choiceIndex: number | null;
  label: string | null;
  /** Probability 0..1. */
  price01: number;
  /** The venue-native raw price string (wei-style fixed point for Rain). */
  rawPrice: string | null;
}

/** A venue option-PRICE frame from the streaming service (mirrors the hosted 'price'
 *  frame's `data`). Rain relays option PRICES, not order books, so this is NOT a book. */
export interface StreamPriceFrame {
  provider: string;
  marketId: string;
  marketAddress: string;
  prices: StreamOptionPrice[];
  triggeredBy: {
    eventName: string | null;
    transactionHash: string | null;
    blockNumber: string | null;
    logIndex: number | null;
  } | null;
  /** Upstream event time (ISO). */
  asOfISO: string;
}

/** One price frame from the streaming service, echoing its venue + market identity. */
export interface PriceUpdate {
  venue: string;
  marketId: string;
  marketAddress: string;
  frame: StreamPriceFrame;
}

export interface WatchPricesParams {
  /** Venue with a live option-price stream ('rain' today). */
  venue: string;
  /** Venue-native market id. */
  marketId: string;
  /** The on-chain market contract address (Rain markets are keyed by it). */
  marketAddress: string;
  /** Optional client-side label (not sent over the wire; for your own logging). */
  id?: string;
}

// ---------------------------------------------------------------------------
// Streaming arbitrage (watchArbitrage — the cross-venue executable-arb surface)
// ---------------------------------------------------------------------------

/** Legacy one-frame surface retained for one compatibility release. */
export interface StreamArbitrageFrame {
  /** Cross-venue surface marker; matches fetchArbitrage's required exchange. */
  exchange: 'router';
  /** When this pass ran (ISO). Advances on every frame, heartbeats included. */
  computedAt: string;
  /** When the server handed the frame to its relay (ISO). Subtracting `computedAt`
   *  gives the compute→publish latency; the relay adds no buffering on top. */
  publishedAt: string;
  /** The publish cadence of the stream in ms, not a tick-by-tick feed. Rows are repriced once
   *  per pricing pass, which takes tens of seconds to a few minutes. */
  intervalMs: number;
  /** Longest gap between frames when nothing changes, ms. This is the DELIVERED
   *  bound the server computed from its own cadence, not a nominal target, so a
   *  healthy publisher republishes at least this often. Sustained silence past it
   *  means the publisher is down or the plan lost the channel — not a quiet market. */
  heartbeatMs: number;
  /** Contract size the depth gates were judged at. */
  contracts: number;
  /** Clusters priced in this pass. */
  limit: number;
  rows: ArbitrageAssessment[];
}

/** One-based chunk position within a v2 logical frame. */
export interface StreamArbitragePart {
  i: number;
  n: number;
}

/** Fields carried verbatim by every v2 snapshot and delta chunk. */
export interface StreamArbitrageV2Base {
  exchange: 'router';
  seq: number;
  computedAt: string;
  publishedAt: string;
  intervalMs: number;
  heartbeatMs: number;
  contracts: number;
  /** Rows in the complete reconstructed surface, not this chunk. */
  limit: number;
  part: StreamArbitragePart;
}

export interface StreamArbitrageSnapshotFrame extends StreamArbitrageV2Base {
  kind: 'snapshot';
  rows: ArbitrageAssessment[];
}

export interface StreamArbitrageDeltaFrame extends StreamArbitrageV2Base {
  kind: 'delta';
  upserts: ArbitrageAssessment[];
  /** Stable clusterIds removed from the reconstructed surface. */
  removes: string[];
}

export type StreamArbitrageV2Frame = StreamArbitrageSnapshotFrame | StreamArbitrageDeltaFrame;

/** One complete reconstructed surface emitted after a logical v2 frame. */
export interface ArbitrageUpdate {
  rows: ArbitrageAssessment[];
  /** Legacy servers have no sequence, represented honestly as null. */
  seq: number | null;
  /** Legacy single-frame surfaces are snapshots. */
  kind: StreamArbitrageV2Frame['kind'];
  /** Legacy-compatible full-frame view retained for current SDK consumers. */
  frame: StreamArbitrageFrame;
}

/** Documented streaming error codes, left open so an unrecognized future code is
 *  still delivered rather than dropped (the `FeedName` idiom). */
export type StreamErrorCode =
  | 'BAD_MESSAGE'
  | 'NOT_SUPPORTED'
  | 'NOT_SUBSCRIBED'
  | 'MARKET_NOT_FOUND'
  | 'SUBSCRIPTION_LIMIT'
  | 'CONNECTION_LIMIT'
  | 'RATE_LIMITED'
  | 'UNAUTHORIZED'
  | 'INSUFFICIENT_CREDITS'
  | 'PLATFORM_UNAVAILABLE'
  /** The key is valid but its plan does not entitle this channel — upgrade, do not
   *  re-authenticate. Also sent mid-stream if the plan loses the entitlement. */
  | 'PLAN_UPGRADE_REQUIRED'
  | (string & {});

/** A non-fatal server error frame. The socket stays OPEN after one, which is why a
 *  watcher that ignores them can sit in a silence indistinguishable from "nothing to
 *  report" — a denied or revoked arbitrage channel looks exactly like a quiet market. */
export interface StreamErrorFrame {
  type: 'error';
  code: StreamErrorCode;
  message: string;
  /** Echoed for channel-scoped errors ('arbitrage', 'feedTicker', 'price', …). */
  channel?: string;
}

/** Lifecycle callbacks every watch verb accepts. A long-lived watcher that ignores
 *  these cannot tell a quiet market from a dead socket. */
export interface WatchStreamOptions {
  /** A server StreamErrorFrame (NOT_SUPPORTED, PLAN_UPGRADE_REQUIRED, …) on an open socket. */
  onError?: (error: StreamErrorFrame) => void;
  /** The socket closed. `code`/`reason` are the WebSocket close values when the runtime supplies them. */
  onClose?: (event: { code?: number; reason?: string }) => void;
}

/** Content-freshness transition for watchArbitrage, independent of socket liveness. */
export type ArbitrageStalenessStatus =
  | {
      status: 'stale';
      /** Age of the last known publishedAt when the stale window elapsed. */
      ageMs: number;
      publishedAt: string;
    }
  | {
      status: 'recovered';
      /** First advancing publishedAt observed after the stale transition. */
      publishedAt: string;
    };

export interface WatchArbitrageFilters {
  executableOnly?: boolean;
  venues?: string[];
  minEdge?: number;
}

export type ArbitrageResyncEvent =
  | { reason: 'reconnect' }
  | { reason: 'sequence-gap'; expectedSeq: number; receivedSeq: number };

export interface WatchArbitrageOptions extends WatchStreamOptions, WatchArbitrageFilters {
  /** Receives every server error frame on this socket — at minimum a
   *  `PLAN_UPGRADE_REQUIRED` denial, which is otherwise silent and unrecoverable. */
  onError?: (error: StreamErrorFrame) => void;
  /** Runs after replacement resubscription or when a v2 sequence gap requires the
   *  next snapshot. Never runs for the initial connection. */
  onResync?: (event: ArbitrageResyncEvent) => void;
  /** Reports one stale transition and the first subsequent recovery. This content
   *  signal never closes or reconnects an otherwise healthy socket. */
  onStalenessChange?: (status: ArbitrageStalenessStatus) => void;
  /** Client-owned reconnect policy. Retry n uses full jitter from zero through
   *  min(maxBackoffMs, initialBackoffMs * 2 ** (n - 1)); maxRetries counts NEW
   *  sockets after the initial one. Exhaustion reports STREAM_RECONNECT_EXHAUSTED
   *  through onError. Close codes 4001, 4002 and 4004 are never retried and report
   *  STREAM_CLOSED; 4008 waits at least 60s. Defaults: 5 retries, 500ms initial, 30s cap,
   *  60s heartbeat. */
  reconnect?: {
    maxRetries?: number;
    initialBackoffMs?: number;
    maxBackoffMs?: number;
    /** Maximum wait after socket open, a new snapshot or delta part, or an applied update. */
    heartbeatTimeoutMs?: number;
  };
  /** Subscription-content freshness policy, independent of reconnect heartbeat. */
  staleness?: {
    /** Static window before stale; defaults to 90_000ms and never derives from heartbeatMs. */
    staleAfterMs?: number;
  };
}

// ---------------------------------------------------------------------------
// Cross-match / router verbs (off behind the clusters switch; router-only,
// venues 400). Stored matcher output, NEVER live books: every score is
// `similarity` (never "confidence"), price gaps carry an explicit indicative
// `label` and are never framed as "arbitrage". Mirrors the reads service's matches DTO.
// Wire ground truth: the reads service's matches DTO defines emitted fields;
// the reads service's matches routes define the direct-pair query filters.
// ---------------------------------------------------------------------------

/** Router-verb sort: by indicative served priceDifference or by match similarity. */
export type MatchSort = 'priceDifference' | 'similarity';

/** Recorded resolution labels, not live verification. Event pairs always return not_judged; market verdicts do not transfer to events or whole clusters. */
export interface MatchQuality {
  /** Resolution verdict: judged_equivalent, likely_equivalent, judged_not_equivalent, insufficient_evidence, not_judged or unavailable. judged_equivalent means equivalent, high confidence, sufficient evidence, rules available, no polarity difference, and close dates at most 21 days apart. likely_equivalent has lower confidence or unavailable rules. Insufficient evidence makes no equivalence claim. Negative verdicts remain visible. not_judged makes no equivalence claim; unavailable means no label is available. An unavailable label preserves the page without a 503. */
  verdict:
    | 'judged_equivalent'
    | 'likely_equivalent'
    | 'judged_not_equivalent'
    | 'insufficient_evidence'
    | 'not_judged'
    | 'unavailable';
  /** 2026-10-05: Records the judgment's ISO date-time, or null when not_judged or unavailable. */
  judgedAt: string | null;
  /** Confidence in the recorded resolution verdict, separate from similarity or confidence in the label. Null when not_judged or unavailable. */
  confidence: 'high' | 'medium' | 'low' | null;
  /** Recorded resolution difference kinds, de-duplicated in first-seen order. Empty when none, not_judged or unavailable; vetoes is separate. */
  differenceKinds: Array<
    | 'event_identity'
    | 'resolution_authority'
    | 'cancellation_handling'
    | 'deadline_handling'
    | 'successor_handling'
    | 'polarity'
    | 'other'
  >;
  /** Reasons the pair does not qualify as equivalent. close_dates indicates close dates more than 21 days apart and a judged_not_equivalent verdict. Empty for other labels. More kinds may be added later. */
  vetoes: MatchQualityVeto[];
}

/** 2026-10-06 (review R4): an execution veto kind carried in MatchQuality.vetoes. */
export type MatchQualityVeto = 'close_dates';

/** 2026-11-11: why a venue's settlement rules were not confirmed against the other leg.
 *  rules_not_compared means the two rule sets were not compared. rules_unpublished means the
 *  venue does not publish settlement rules we can compare. */
export type SettlementDisclaimerReason = 'rules_not_compared' | 'rules_unpublished';

/** The exact public sentence per reason. Pinned to the service text by a type parity test. */
export type SettlementDisclaimerMessage =
  | 'settlement rules for this market were not compared; settlement is assumed to match'
  | 'rules not published by the venue; settlement assumed to match the paired venue';

/** One venue of a returned pair whose settlement rules were not compared. */
export interface SettlementDisclaimerReasonEntry {
  /** The venue this reason describes. */
  venue: string;
  reason: SettlementDisclaimerReason;
  /** Customer-readable sentence stating the settlement assumption for this venue. */
  message: SettlementDisclaimerMessage;
}

/** 2026-11-11: the shared assumed-settlement marker on a returned pair. Present when at least
 *  one leg's settlement rules were not compared with the other leg's, so settlement is assumed
 *  to match rather than proven. A pair that carries it is never a proven equivalent. Absent on
 *  a pair whose rules were compared and matched, and on stored subset and superset relation
 *  rows, which make no settlement-equivalence claim. */
export interface SettlementDisclaimer {
  code: 'assumed_standard';
  /** Nonempty, sorted and duplicate-free assumed venues of the returned pair. */
  assumedVenues: string[];
  /** One entry per assumed venue, in the same sorted order. */
  reasons: SettlementDisclaimerReasonEntry[];
}

/** One cross-venue match (fetchMarketMatches). Lookup mode omits `sourceMarket`;
 *  browse mode carries both sides. `bestBid`/`bestAsk` are ALWAYS null (stored
 *  surface, no live books); verified relation edges may carry stored reasoning. */
export interface MatchResult {
  /** 2026-11-11: present when at least one leg's settlement rules were not compared. Absent on
   *  stored subset and superset relation rows. */
  settlementDisclaimer?: SettlementDisclaimer;
  /** 2026-10-24 (price sanity review): catalog metadata and served outcome book evidence for market. */
  quoteState?: QuoteState;
  /** Catalog metadata and served outcome book evidence for sourceMarket in browse mode. */
  sourceQuoteState?: QuoteState;
  priceGapFlag?: PriceGapFlag;
  /** Recorded resolution verdict, separate from similarity and indicative price differences. */
  matchQuality: MatchQuality;
  market: UnifiedMarket;
  /** Present in browse mode only (the other side of the pair), absent in lookup mode. */
  sourceMarket?: UnifiedMarket;
  /** Null for relation rows, which are not identity-cluster memberships. */
  clusterId: string | null;
  relation: MatchedClusterRelation;
  /** Match score — `similarity`, never "confidence". */
  similarity: number | null;
  /** @deprecated Always null. */
  reasoning: string | null;
  bestBid: null;
  bestAsk: null;
  /** Stored data-as-of (cluster computed_at); never implies a live read. */
  asOf: string | null;
}

export const SELECTED_OUTCOME_DESCRIPTION =
  "Some game-winner markets list the two teams as outcomes and have no Yes or No. For these, a matched pair compares one team's outcome with the same team's win market on the other venue. The fields selectedOutcomeIdA and selectedOutcomeIdB name the compared outcomes, and priceA, priceB and priceDifference are the prices of those outcomes. The same two markets can appear in two pairs, one for each team. Both fields are null on all other pairs.";

export interface TieDisclosure {
  code: 'tie_terms_differ';
  message: string;
  venues: Array<{
    venue: string;
    term:
      | 'resolves_no'
      | 'resolves_yes'
      | 'fifty_fifty'
      | 'last_fair_price'
      | 'void_refund'
      | 'stays_open'
      | 'not_stated';
    cutoff: string | null;
    source: 'market_text' | 'house_rule';
    condition: 'tie' | 'draw' | 'no_contest';
    evidence: string;
  }>;
}
/** One cross-venue INDICATIVE price-difference pair (fetchMatchedMarkets / the
 *  deprecated fetchMatchedPrices alias). A is the market with the lower Yes price when both prices exist,
 *  never buy/sell framing. Pair prices equal the embedded served Yes outcomes. */
export interface MatchedMarketPair<IncludeUnpriced extends boolean = false> {
  /** Some game-winner markets list the two teams as outcomes and have no Yes or No. For these, a matched pair compares one team's outcome with the same team's win market on the other venue. The fields selectedOutcomeIdA and selectedOutcomeIdB name the compared outcomes, and priceA, priceB and priceDifference are the prices of those outcomes. The same two markets can appear in two pairs, one for each team. Both fields are null on all other pairs. */
  selectedOutcomeIdA?: string | null;
  /** the venues settle differently if the event ends in a tie, a draw or a no contest */
  tieDisclosure?: TieDisclosure | null;
  /** Some game-winner markets list the two teams as outcomes and have no Yes or No. For these, a matched pair compares one team's outcome with the same team's win market on the other venue. The fields selectedOutcomeIdA and selectedOutcomeIdB name the compared outcomes, and priceA, priceB and priceDifference are the prices of those outcomes. The same two markets can appear in two pairs, one for each team. Both fields are null on all other pairs. */
  selectedOutcomeIdB?: string | null;
  /** How the pair was admitted: an admitted partial-cluster outright pair, or an exact pair
   *  served from its outcome proposition under an enabled serving switch. Absent otherwise. */
  servingClass?: 'partial-cluster outright pair' | 'exact';
  /** 2026-11-11: present when at least one leg's settlement rules were not compared. */
  settlementDisclaimer?: SettlementDisclaimer;
  /** 2026-10-24 (price sanity review): catalog metadata and served outcome book evidence in served A/B order. */
  quoteStateA?: QuoteState;
  quoteStateB?: QuoteState;
  priceGapFlag?: PriceGapFlag;
  /** Recorded resolution verdict, separate from similarity and indicative price differences. */
  matchQuality: MatchQuality;
  marketA: UnifiedMarket;
  marketB: UnifiedMarket;
  /** The venue of the market with the lower Yes price. When either price is null, the two markets are listed in market ID order, not by price. */
  venueA: string;
  /** The venue of the market with the higher Yes price. When either price is null, the two markets are listed in market ID order, not by price. */
  venueB: string;
  /** Lower Yes price, from 0 to 1. Null only when includeUnpricedPairs is true and this market has no usable price. When either price is null, the two markets are listed in market ID order, not by price. */
  priceA: IncludeUnpriced extends false ? number : number | null;
  /** Higher Yes price, from 0 to 1. Null only when includeUnpricedPairs is true and this market has no usable price. When either price is null, the two markets are listed in market ID order, not by price. */
  priceB: IncludeUnpriced extends false ? number : number | null;
  /** Both are present when either selected YES price has basis mid. */
  priceBasisA?: PriceBasis;
  priceBasisB?: PriceBasis;
  /** Per-leg timestamps for the served prices and their embedded market provenance. */
  priceAAsOf: string | null;
  priceBAsOf: string | null;
  /** priceB minus priceA. priceAAsOf and priceBAsOf give the time of each price. Indicative only, not executable. Null when either price is null. */
  priceDifference: IncludeUnpriced extends false ? number : number | null;
  /** Null for relation rows, which are not identity-cluster memberships. */
  clusterId: string | null;
  relation: MatchedClusterRelation;
  similarity: number | null;
  /** @deprecated Always null. */
  reasoning: string | null;
  label: 'indicative price difference';
  asOf: string | null;
}

export type LiveQuoteMeta = { asOf: string; source: 'live-book' } | { error: 'book_unavailable' };

/** One venue's prices for an anchor market (compareMarketPrices). Stored member prices
 *  stay in indicative*; bestBid/bestAsk are live quotes only when available. */
export interface PriceComparison {
  /** 2026-11-11: present when the anchor or this row's market has unconfirmed settlement rules. */
  settlementDisclaimer?: SettlementDisclaimer;
  /** 2026-10-05: Labels the anchor/candidate pair without implying live verification. */
  matchQuality: MatchQuality;
  market: UnifiedMarket;
  venue: string;
  clusterId: string;
  similarity: number | null;
  /** @deprecated Always null. */
  reasoning: null;
  bestBid: number | null;
  bestAsk: number | null;
  bestBidMeta?: LiveQuoteMeta;
  bestAskMeta?: LiveQuoteMeta;
  /** Stored snapshot member prices — indicative, never executable quotes. */
  indicativeYesPrice: number | null;
  indicativeNoPrice: number | null;
  /** Q5: the served leg's YES basis, present only for a derived book_mid. */
  priceBasis?: PriceBasis;
  label: 'indicative price comparison';
  asOf: string | null;
}

/** An INDICATIVE hedge CANDIDATE (fetchHedges): a same-proposition cross-venue market
 *  whose OPPOSITE (No) side is the natural hedge instrument. No profitability/lock math
 *  is computed (that would be an executability claim). */
export interface HedgeCandidate {
  /** 2026-11-11: present when the anchor or this row's market has unconfirmed settlement rules. */
  settlementDisclaimer?: SettlementDisclaimer;
  /** 2026-10-05: Labels the anchor/candidate pair without asserting hedge equivalence. */
  matchQuality: MatchQuality;
  market: UnifiedMarket;
  venue: string;
  clusterId: string;
  similarity: number | null;
  /** @deprecated Always null. */
  reasoning: null;
  bestBid: null;
  bestAsk: null;
  hedgeSide: 'no';
  /** Stored snapshot No price — indicative, never an executable quote. */
  indicativeNoPrice: number | null;
  /** Q5: the served leg's YES basis, present only for a derived book_mid. */
  priceBasis?: PriceBasis;
  label: 'indicative hedge candidate';
  asOf: string | null;
}

/** Relations the persisted cluster stores can answer honestly. */
export type MatchedClusterRelation = 'identity' | 'subset' | 'superset';
export type MatchedClusterSort = 'spread' | 'similarity' | 'venues' | 'newest' | 'volume';
export type MatchedEventClusterSort = 'similarity' | 'venues' | 'newest';

/** Shared filters for the matched-cluster projections, reconciled to similarity. */
export interface MatchedClusterFilterParams {
  query?: string;
  category?: string;
  relation?: MatchedClusterRelation;
  relations?: MatchedClusterRelation | MatchedClusterRelation[] | string;
  /** Raw cosine-like matcher score, never calibrated confidence. */
  minSimilarity?: number;
  venues?: string | string[];
  excludeVenues?: string | string[];
  minVenues?: number;
  hasDiscrepancy?: boolean;
  updatedSince?: string | Date;
  includeRawMatches?: boolean;
  sort?: MatchedClusterSort;
  limit?: number;
  offset?: number;
  page?: number;
}

export interface FetchMatchedMarketClustersParams extends MatchedClusterFilterParams {
  status?: 'open' | 'closed' | 'all';
  market?: UnifiedMarket;
  /** Canonical "{venue}:{marketId}" anchor. */
  marketId?: string;
  slug?: string;
}

export interface FetchMatchedEventClustersParams extends MatchedClusterFilterParams {
  sort?: MatchedEventClusterSort;
  event?: UnifiedEvent;
  /** Canonical "{venue}:{eventId}" anchor. */
  eventId?: string;
  slug?: string;
}

export interface MatchedMarketClusterEdge {
  /** Recorded resolution verdict, separate from similarity and indicative price differences. */
  matchQuality: MatchQuality;
  marketAId: string;
  marketBId: string;
  relation: MatchedClusterRelation;
  /** 2026-11-11: present on an identity pair with an unconfirmed leg only; typed relation
   *  edges make no settlement-equivalence claim, so they never carry it. */
  settlementDisclaimer?: SettlementDisclaimer;
  similarity: number | null;
  asOf: string | null;
}

export interface MatchedEventClusterEdge {
  /** 2026-10-05: Event pairs stay not_judged; market verdicts do not transfer. */
  matchQuality: MatchQuality;
  eventAId: string;
  eventBId: string;
  /** Present on verified market_relation_edges rows; absent on event identity membership. */
  marketAId?: string;
  marketBId?: string;
  relation: MatchedClusterRelation;
  similarity: number | null;
  asOf: string | null;
}

export interface MatchedMarketCluster {
  clusterId: string;
  status: 'open' | 'closed';
  /** 2026-10-19 (cluster volume): ISO date-time present only on closed rows. */
  closedAt?: string;
  canonicalTitle: string | null;
  category: string | null;
  similarity: number | null;
  venues: string[];
  venueCount: number | null;
  hasDiscrepancy: boolean;
  aggSpread: number | null;
  maxSpread: number | null;
  aggAvgYes: number | null;
  markets: UnifiedMarket[];
  /** 2026-10-19 (cluster volume): Stored USD sum; null if any leg lacks a complete USD figure. */
  volume24hUsd: number | null;
  /** 2026-11-20 (AW270 b, AW273 Q5): sum of the served members' dollarVolume24h; null when no member is known. Behind READS_DOLLAR_VOLUME. */
  dollarVolume24h?: number | null;
  /** 2026-11-20 (AW273 Q5): partial means some members are unknown, so the value is a floor. */
  dollarVolume24hBasis?: 'exact' | 'estimated' | 'partial' | 'unknown';
  /** 2026-11-20 (AW273 Q5): served members with a known dollarVolume24h. */
  dollarVolume24hKnownMembers?: number;
  /** 2026-11-20 (AW273 Q5): served members counted, known or not. */
  dollarVolume24hTotalMembers?: number;
  /** 2026-10-19 (cluster volume): First computation, stable across recomputes and revivals.
   *  Null only for clusters archived before this field existed; archives expire after 30 days. */
  createdAt: string | null;
  asOf: string | null;
  provenance: StoredCatalogProvenance;
  rawMatches?: MatchedMarketClusterEdge[];
  rawMatchesTruncated?: boolean;
}

export interface MatchedEventCluster {
  clusterId: string;
  canonicalTitle: string | null;
  category: string | null;
  similarity: number | null;
  venues: string[];
  venueCount: number | null;
  events: UnifiedEvent[];
  asOf: string | null;
  provenance: StoredCatalogProvenance;
  rawMatches?: MatchedEventClusterEdge[];
  rawMatchesTruncated?: boolean;
}

/** Directional outcome-implication relation. Anchor-oriented:
 *  subset = anchor YES implies related YES; superset = related YES implies anchor YES. */
export type RelatedRelation = 'subset' | 'superset';

/** One verified related market (fetchRelatedMarkets). HONESTY: rows come only from stored
 *  subset/superset implication edges; event siblings are not returned unless a relation
 *  producer verified the implication. Scores are `similarity` (never "confidence");
 *  `bestBid`/`bestAsk` are null until live quote plumbing backs them; nothing here is an
 *  "arbitrage" claim. */
export interface RelatedMarket {
  market: UnifiedMarket;
  venue: string;
  relation: RelatedRelation;
  eventClusterId: string | null;
  /** Relation/model score. Never "confidence". */
  similarity: number | null;
  /** @deprecated Always null. */
  reasoning: string | null;
  /** Producer name, for example manual_seed, threshold_rule, or a classifier id. */
  method: string;
  /** Compatibility fields; null until live books back them. */
  bestBid: null;
  bestAsk: null;
  /** Explicit honesty label — implication discovery, not a tradeable arbitrage claim. */
  label: 'verified outcome implication';
  /** Relation observation time; never a live quote timestamp. */
  asOf: string | null;
}

/** fetchRelatedMarkets requires marketId OR slug (the server 400s without one — the union
 *  makes `{}` a compile error; marketId wins when both are supplied). */
export interface FetchRelatedMarketsOptions {
  category?: string;
  relation?: RelatedRelation;
  relations?: RelatedRelation | `${RelatedRelation},${RelatedRelation}`;
  limit?: number;
  offset?: number;
}

export type FetchRelatedMarketsParams =
  | ({ marketId: string; slug?: string } & FetchRelatedMarketsOptions)
  | ({ slug: string; marketId?: string } & FetchRelatedMarketsOptions);

/** fetchMarketMatches: lookup (marketId|slug) OR browse (no id). All params optional. */
export interface FetchMarketMatchesParams {
  marketId?: string;
  slug?: string;
  category?: string;
  /** Filter to matches at or above this raw cosine similarity (0..1). */
  minSimilarity?: number;
  query?: string;
  relation?: MatchedClusterRelation;
  relations?: MatchedClusterRelation | MatchedClusterRelation[] | string;
  venue?: string;
  venues?: string | string[];
  /** 2026-10-05: Browse only; both legs must be on these venues (at least two distinct). The
   *  server answers 400 for a venue it does not serve. page.meta.pairVenues lists the venues
   *  the server applied; if it is missing, the filter was not applied. */
  pairVenues?: string | string[];
  updatedSince?: string | Date;
  sort?: MatchSort;
  limit?: number;
  offset?: number;
}

/** fetchMatchedMarkets / fetchMatchedPrices: browse indicative price-difference pairs. */
export interface FetchMatchedMarketsParams<IncludeUnpriced extends boolean = false> {
  /** When true, also return pairs where one market has no usable price. Those pairs have a null price and a null priceDifference. Default false keeps the response unchanged. */
  includeUnpricedPairs?: IncludeUnpriced;
  category?: string;
  minSimilarity?: number;
  /** Drop pairs whose indicative priceDifference is below this (0..1). */
  minDifference?: number;
  query?: string;
  relation?: MatchedClusterRelation;
  relations?: MatchedClusterRelation | MatchedClusterRelation[] | string;
  venue?: string;
  venues?: string | string[];
  /** 2026-10-05: Browse only; both legs must be on these venues (at least two distinct). The
   *  server answers 400 for a venue it does not serve. page.meta.pairVenues lists the venues
   *  the server applied; if it is missing, the filter was not applied. */
  pairVenues?: string | string[];
  updatedSince?: string | Date;
  sort?: MatchSort;
  limit?: number;
  offset?: number;
}

/** compareMarketPrices / fetchHedges require marketId OR slug (the server 400s without
 *  one — the union makes `{}` a compile error; marketId wins when both are supplied). */
export type CompareMarketPricesParams =
  | { marketId: string; slug?: string; live?: boolean; limit?: number; offset?: number }
  | { slug: string; marketId?: string; live?: boolean; limit?: number; offset?: number };

export type FetchHedgesParams =
  | { marketId: string; slug?: string; limit?: number; offset?: number }
  | { slug: string; marketId?: string; limit?: number; offset?: number };

// ---------------------------------------------------------------------------
// Data Feeds REST namespace (/api/feeds/... — Binance/Chainlink REFERENCE prices,
// behind the data-feeds switch; the watch* streaming path is separate. See
// watchFeedTicker). Mirrors packages/feeds/src/types.ts.
// ---------------------------------------------------------------------------

/** The feed verb set (honest capability map keys). */
export type FeedCapabilityName =
  | 'loadMarkets'
  | 'fetchTicker'
  | 'fetchTickers'
  | 'fetchOHLCV'
  | 'fetchOrderBook'
  | 'fetchOracleRound'
  | 'fetchOracleHistory'
  | 'fetchHistoricalPrices';

/** One entry in GET /api/feeds — a feed's name, description, and honest capability map. */
export interface FeedDirectoryEntry {
  feed: string;
  description: string;
  capabilities: Record<FeedCapabilityName, boolean>;
}

/** Static normalized reference-market metadata. Config, not data — no asOf. */
export interface FeedMarket {
  id: string;
  symbol: string;
  base: string;
  quote: string;
  active: boolean;
  type: 'spot';
  info: Record<string, unknown>;
}

/** OHLCV tuple: [openTime ms, open, high, low, close, baseVolume]. */
export type FeedOHLCV = [number, number, number, number, number, number];

/** A decoded Chainlink AggregatorV3 round normalized as OracleRound. startedAt/updatedAt
 *  are epoch SECONDS exactly as returned on-chain. */
export interface OracleRound {
  feed: string;
  roundId: string;
  answer: number;
  startedAt: number;
  updatedAt: number;
  answeredInRound: string;
  decimals: number;
  asOf: string;
  provenance: FeedProvenance;
}

export interface FeedTickerParams {
  /** Feed id: 'binance' or 'chainlink'. */
  feed: FeedName;
  /** Symbol, e.g. 'BTC/USDT' (binance) or 'BTC/USD' (chainlink). */
  symbol: string;
}

export interface FeedOrderBookParams {
  feed: FeedName;
  symbol?: string;
}

export interface FeedTickersParams {
  feed: FeedName;
  /** Symbols to fetch (sent as a csv ?symbols=). Omit for the feed's curated set. */
  symbols?: string[];
}

export interface FeedOHLCVParams {
  feed: FeedName;
  symbol: string;
  /** Timeframe, e.g. '1h' (server default when omitted). */
  timeframe?: string;
  /** Epoch ms lower bound (Binance startTime). */
  since?: number;
  limit?: number;
}

export interface FeedOracleRoundParams {
  feed: FeedName;
  /** The oracle pair, e.g. 'BTC/USD' (sent as the backward-compatible ?feed=<pair>). */
  pair: string;
}

export interface FeedOracleHistoryParams {
  feed: FeedName;
  /** The oracle pair, e.g. 'BTC/USD' (sent as ?feed=<pair>). */
  pair: string;
  limit?: number;
}

// ---------------------------------------------------------------------------
// Platform: account usage, subscriptions + developer webhooks (/v1 surface)
// ---------------------------------------------------------------------------

// ── Account usage and the credit ledger (GET /v1/usage) ──────────────────────
// Key-authenticated and READ-ONLY: the verified request context supplies the only
// account id, so a caller can never select another tenant.

/** Consumption for one metered weight key inside the period. */
export interface UsageBreakdownRow {
  /** The route's metering weight key, or null for requests that carried none. */
  weightKey: string | null;
  requests: number;
  credits: number;
}

/** The current billing period's totals, with the per-weight-key breakdown behind them. */
export interface UsagePeriod {
  startsAt: string;
  endsAt: string;
  requests: number;
  credits: number;
  breakdown: UsageBreakdownRow[];
}

/** What an execution billing marker recorded. */
export type BillingMarkerKind = 'debit' | 'refund';

/** One credit-ledger entry. */
export interface CreditLedgerEntry {
  /** bigint, kept as a string so JavaScript cannot round it. */
  id: string;
  /** The stored ledger column verbatim, and 0 on an execution billing marker — read
   *  `effect` for the amount that actually moved. */
  delta: number;
  reason: string;
  createdAt: string;
  /** What this entry actually moved the balance by; identical to `delta` for every
   *  ordinary entry. Execution billing decrements the balance directly and writes an
   *  audit marker with delta 0, so `delta` alone cannot reconcile trade spend. */
  effect: number;
  /** Set only on an execution billing marker, so a trade stays distinguishable from the
   *  genuine operator corrections that share reason 'adjustment'. */
  billingKind: BillingMarkerKind | null;
}

export interface UsageParams {
  /** Ledger entries per page, 1..100 (default 25). */
  limit?: number;
  /** Opaque ledger cursor from the previous page's `nextCursor`. */
  cursor?: string;
}

/** The calling account's own usage. Only the LEDGER is paged — `balance` and `period`
 *  describe the whole period on every page. */
export interface UsageSnapshot {
  /** Credits left on the account. */
  balance: number;
  period: UsagePeriod;
  /** One page of the credit ledger, newest first. */
  ledger: CreditLedgerEntry[];
  /** Whether another ledger page exists. */
  hasMore: boolean;
  /** Opaque cursor for the next ledger page; omitted on the last one. */
  nextCursor?: string;
}

export interface SubscribeParams {
  /** Plan id (server-defined; must be an active, priced plan). */
  planId: string;
  /** Billing interval; omitted = `'month'`. `'year'` charges the plan's annual price
   *  (12 x monthly) and grants twelve months of credits up-front once the annual invoice is
   *  paid. A plan with no annual price answers 404 `PLAN_NOT_FOUND`. */
  interval?: 'month' | 'year';
}

export interface ClaimCheckoutParams {
  /** The Stripe Checkout session id (`cs_...`) of a plan bought on predictefy.com before
   *  signing in: the `session_id` on the checkout success page. */
  sessionId: string;
}

/** A signed-out plan purchase, now on the calling account. */
export interface ClaimCheckoutResult {
  planId: string;
  interval: 'month' | 'year';
  status: 'claimed';
  /** Credits granted for invoices paid before the claim (the same value on a repeated claim).
   *  Invoices paid after the claim are granted as they are paid. */
  creditsGranted: number;
}

export interface CreateWebhookParams {
  /** Public https target (SSRF-guarded server-side at registration and delivery). */
  url: string;
  /** Event names to subscribe to (e.g. 'ingest.run.completed'). Non-empty. */
  events: string[];
}

/** A registered webhook endpoint (secret NEVER included on reads). */
export interface WebhookEndpoint {
  id: string;
  url: string;
  events: string[];
  active: boolean;
  createdAt: string;
}

/** The create response — the signing `secret` is returned exactly ONCE, never again. */
export type WebhookEndpointWithSecret = WebhookEndpoint & { secret: string };

/** The rotation response includes the new one-time secret and rotation timestamp. */
export type WebhookEndpointRotated = WebhookEndpointWithSecret & { rotatedAt: string };

export type WebhookEvent =
  | 'ingest.run.completed'
  | 'matcher.run.completed'
  | 'execution.status.changed'
  // Conditional (take-profit / stop-loss) lifecycle, emitted by the execution service.
  | 'conditional.triggered'
  | 'conditional.fired'
  | 'conditional.fire_failed'
  | 'conditional.expired';

export interface WebhookDelivery {
  id: string;
  event: WebhookEvent;
  payload: Record<string, unknown>;
  status: 'pending' | 'delivered' | 'failed';
  createdAt: string;
  deliveredAt: string | null;
}

export interface WebhookDeliveriesParams {
  /** Stable delivery id returned by an earlier page. */
  after?: string;
  /** Page size. Defaults to 50; maximum 200. */
  limit?: number;
}

export interface WebhookDeliveriesPage {
  /** Rows are ordered oldest-to-newest for direct processing. */
  deliveries: WebhookDelivery[];
  nextCursor: string | null;
}

/** The WHATWG WebSocket subset watchFeedTicker uses (single loose addEventListener
 *  signature so browser/Node globals AND test fakes are assignable). The event also
 *  carries the optional 'close'/'error' fields, which runtimes shape differently. */
export interface SdkWebSocket {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: string,
    listener: (event?: {
      data?: unknown;
      code?: number;
      reason?: string;
      message?: unknown;
    }) => void,
  ): void;
  /** Optional so existing custom sockets stay valid. Watchers detach on dispose
   *  where it exists, and guard the callback themselves where it does not. */
  removeEventListener?(type: string, listener: (event?: { data?: unknown }) => void): void;
}

export type WebSocketCtor = new (url: string) => SdkWebSocket;

// ---------------------------------------------------------------------------
// Capability map (GET /api/{exchange}/has — exchange-style `has` semantics)
// ---------------------------------------------------------------------------

/** A single capability value: true, false, or 'emulated' (a reconstructed order book
 *  or disclosed chain-scan stream rather than a native feed). Mirrors OpenAPI. */
export type Capability = true | false | 'emulated';

/** The venue's per-verb capability map. Account/create verbs stay false on the reads origin;
 *  build/submit/cancel describe the separate isolated execution service. Mirrors OpenAPI. */
export interface ExchangeHas {
  /** Venue-level volume mechanism; false means no honest serving mechanism exists. */
  volume24h: Volume24hSource | false;
  fetchMarkets: Capability;
  fetchMarket: Capability;
  fetchMarketsPaginated: Capability;
  // Canonical taxonomy discovery — available when its routes are enabled.
  fetchCategories: Capability;
  fetchTags: Capability;
  fetchOrderBook: Capability;
  fetchOrderBooks: Capability;
  getExecutionPrice: Capability;
  getExecutionPriceDetailed: Capability;
  fetchTrades: Capability;
  fetchOHLCV: Capability;
  createOrder: Capability;
  cancelOrder: boolean;
  fetchOrder: Capability;
  fetchOpenOrders: Capability;
  fetchClosedOrders: Capability;
  fetchAllOrders: Capability;
  fetchMyTrades: Capability;
  fetchPositions: Capability;
  fetchBalance: Capability;
  buildOrder: boolean;
  submitOrder: boolean;
  watchOrderBook: Capability;
  watchOrderBooks: Capability;
  unwatchOrderBook: Capability;
  watchTrades: Capability;
  // Trader Intelligence — native per-venue capabilities.
  traderTrades: Capability;
  holders: Capability;
  leaderboard: Capability;
  walletProfile: Capability;
  smartMoney: Capability;
}
