// client.ts — the public SDK surface. Familiar exchange-style ergonomics:
//   const client = new Predictefy({ apiKey });
//   await client.polymarket.fetchMarkets({ limit: 10 });
//   await client.exchange('kalshi').fetchOrderBook({ outcomeId });
//   await client.router.fetchMarkets({ query: 'fed' });
// Every method is a thin typed call over the hosted REST API — zero venue logic here.
import { keccak256, toUtf8Bytes } from 'ethers';
import { unwrapObjectEnvelope, withNormalizedBatchIds } from './batch-resilience.js';
import { recordCursor } from './cursor.js';
import {
  HttpClient,
  serializeQueryScalar,
  sleepUntilAborted,
  type SuccessEnvelope,
} from './http.js';
import {
  execWriteError,
  NetworkError,
  NotSupportedError,
  PredictefyError,
  ValidationError,
  type ExecWriteKey,
} from './errors.js';
import { executionArtifactDigest, signClobOrder } from './signers.js';
import { AccountClient } from './account/index.js';
import { AgentsClient } from './agents.js';
import { FundingClient } from './funding/index.js';
import { SdkVolumeReporter } from './volume-reporter.js';
import { resolveDefaultWebSocket } from './default-websocket.js';
import {
  fatalCloseError,
  reconnectDelayMs,
  runReconnectingStream,
  type StreamHandle,
  type WatchReconnectOptions,
} from './stream-reconnect.js';
import { createVenueAccountsClient, type VenueAccountsClient } from './venue-accounts/index.js';
import { signKalshiCallerRequest } from './venue-accounts/kalshi-caller-signed.js';
import { signNovigCallerRequest } from './venue-accounts/novig-caller-signed.js';
// The NDJSON replay path lives in its own module: its body is not a JSON envelope, so it
// cannot go through HttpClient.request. Aliased so the class methods below read clearly.
import {
  historyReplay as replayPage,
  historyReplayPages as replayPageWalk,
  type HistoryReplayPage,
  type HistoryReplayParams,
  type HistoryReplayTransport,
  type ReplayKind,
  type ReplayRowFor,
} from './history-replay.js';
import type {
  CompareFixturePricesParams,
  FetchFixturePriceHistoryParams,
  FixturePriceHistory,
  FixturePriceHistoryDegradedReason,
  FixturePriceHistoryMeta,
  FixturePriceHistoryResult,
  SportsCompetition,
  SportsCompetitionsParams,
  SportsFacets,
  SportsFacetsParams,
  SportsFacetsResult,
  SportsFixtureDetail,
  SportsFixtureListRow,
  SportsFixtureMeta,
  SportsFixtureResult,
  SportsFixtureRow,
  SportsFixturesParams,
  SportsLaunchesData,
  SportsListOf,
  SportsMarketBlock,
  SportsMeta,
  SportsPage,
  SportsPageOf,
  SportsScreenMeta,
  SportsScreenParams,
  SportsTeam,
  SportsTeamsParams,
} from './sports.js';
import type {
  PmScannerArbitrageParams,
  PmScannerArbitragePage,
  PmScannerBestOddsParams,
  PmScannerBestOddsRow,
  PmScannerLineMovementRow,
  PmScannerLineMovementsParams,
  PmScannerLowHoldParams,
  PmScannerLowHoldRow,
  PmScannerMiddleRow,
  PmScannerMiddlesParams,
  PmScannerPage,
  PmScannerPlusEvParams,
  PmScannerPlusEvRow,
} from './pm-scanner.js';
import { classifyPmScannerBody, isPmScannerArbitrageItem, pmScannerQuery } from './pm-scanner.js';
import type {
  PmScannerFuturesHedgeRequest,
  PmScannerFuturesHedgeResult,
  PmScannerLogicalParams,
  PmScannerLogicalRow,
  PmScannerNegRiskParams,
  PmScannerNegRiskRow,
  PmScannerOpposingBidRow,
  PmScannerOpposingBidsParams,
} from './pm-scanner-phase3.js';
import {
  PM_SCANNER_PHASE3_MAX_LIMIT,
  isPmScannerFuturesHedgeResult,
  isPmScannerPhase3Row,
} from './pm-scanner-phase3.js';
import type {
  ArchivedOrderBookSeries,
  ArchivedOrderBookSeriesMeta,
  ArbitrageAssessment,
  BillingPortalSession,
  BookEvent,
  BookEventsMeta,
  BookEventsParams,
  CanonicalCategory,
  CanonicalTag,
  CheckoutParams,
  CheckoutSession,
  ClaimCheckoutParams,
  ClaimCheckoutResult,
  Cluster,
  ClusterDetail,
  ClustersParams,
  DiscrepanciesParams,
  DiscrepancyHistoryEntry,
  DiscrepancyHistoryParams,
  EventMetadata,
  EventMatchResult,
  EventMatchesParams,
  ExchangeName,
  ExecutionPriceResult,
  ExecuteSqlParams,
  FetchArbitrageParams,
  FetchEventMetadataParams,
  FetchEventParams,
  FetchEventsParams,
  FetchFeedHistoricalPricesParams,
  FetchMarketParams,
  FetchMarketsParams,
  FetchMoversParams,
  FetchOHLCVParams,
  FetchPortfolioParams,
  FetchOrderBookParams,
  FetchOrderBookRangeParams,
  FetchOrderBookSingleParams,
  FetchSeriesParams,
  FetchTradesParams,
  FetchVenueMetricsParams,
  HistoryMeta,
  HolderRow,
  HoldersParams,
  IndicativeDiscrepancy,
  LeaderboardRow,
  MappingPair,
  MappingResult,
  MoverMarket,
  OrderBook,
  OrderBookUpdate,
  OrderSide,
  PageOf,
  ResponseMeta,
  TradePage,
  // Paper trading (/v1/paper/*)
  PaperAccount,
  PaperAccountResetParams,
  PaperFill,
  PaperListMeta,
  PaperListParams,
  PaperOrder,
  PaperOrdersParams,
  PaperPage,
  PaperPortfolio,
  PaperPosition,
  PlacePaperOrderParams,
  PriceCandle,
  PriceCandleSeries,
  PortfolioResponse,
  PriceUpdate,
  FeedTicker,
  SdkWebSocket,
  StreamPriceFrame,
  StreamTrade,
  Trade,
  TradeUpdate,
  UnifiedEvent,
  UnifiedMarket,
  UnifiedSeries,
  ArbitrageUpdate,
  StreamArbitrageDeltaFrame,
  StreamArbitrageFrame,
  StreamArbitrageSnapshotFrame,
  StreamArbitrageV2Frame,
  StreamErrorFrame,
  WatchArbitrageOptions,
  WatchAllOrderBooksParams,
  WatchFeedTickerParams,
  WatchOrderBookParams,
  WatchOrderBooksParams,
  WatchPricesParams,
  WatchStreamOptions,
  WatchTradesParams,
  WebSocketCtor,
  // Cross-match / router verbs
  CompareMarketPricesParams,
  FetchHedgesParams,
  FetchMarketMatchesParams,
  FetchMatchedMarketsParams,
  FetchMatchedEventClustersParams,
  FetchMatchedMarketClustersParams,
  FetchRelatedMarketsParams,
  HedgeCandidate,
  MatchResult,
  MatchedMarketPair,
  MatchedEventCluster,
  MatchedMarketCluster,
  PriceComparison,
  QualifyDiscrepancyParams,
  QualificationResponse,
  RelatedMarket,
  // A6 filter verbs
  MarketFilterCriteria,
  EventFilterCriteria,
  ExecAckOrderParams,
  ExecAccountReadParams,
  AuthScopes,
  ExecBuildOrderParams,
  ExecBuildOrderResult,
  ExecCallerAuthRequest,
  ExecKalshiCallerSignedCancelParams,
  ExecKalshiCallerSignedParams,
  ExecKalshiCallerSignedSubmitParams,
  ExecNovigCallerSignedBatchCancelParams,
  ExecNovigCallerSignedCancelParams,
  ExecNovigCallerSignedParams,
  ExecNovigCallerSignedSubmitParams,
  ExecCreateOrderResult,
  ExecCreateOrderOptions,
  ExecClobSignSubmitParams,
  ExecArtifactConfirmer,
  ExecClobSubmitFields,
  ExecCancelOrderParams,
  ExecBatchCancelParams,
  ExecBatchCancelResult,
  ExecCancelAllLimitlessOrdersParams,
  ExecCancelOpenOrdersParams,
  ExecCancelOrdersByMarketParams,
  ExecDryRunBuild,
  ExecDryRunBuildResult,
  ExecDryRunGroupBuild,
  ExecDryRunGroupBuildResult,
  ExecMultiOrderLeg,
  ExecOrderGroupResult,
  ExecExecutionResult,
  ExecFetchOrderParams,
  ExecListParams,
  ExecModifyOrderParams,
  ExecPosition,
  ExecOrderInput,
  ExecPrecheckOrderResult,
  ExecRefreshOrderStatusParams,
  ExecReservationDTO,
  ExecReserveOrderParams,
  ExecResult,
  ExecSigner,
  ClobTypedDataSigner,
  ExecSubmitOrderParams,
  ExecTrade,
  ExecVenueCapability,
  ExecOrderStatus,
  ExecutionDTO,
  // Conditional (take-profit / stop-loss) orders
  ConditionalCancelParams,
  ConditionalListMeta,
  ConditionalListParams,
  ConditionalOrder,
  ConditionalReportParams,
  ExecArmConditionalParams,
  ServeConditionalOptions,
  // Data Feeds REST namespace
  FeedDirectoryEntry,
  FeedMarket,
  FeedOHLCV,
  FeedOHLCVParams,
  FeedOrderBookParams,
  FeedOracleHistoryParams,
  FeedOracleRoundParams,
  FeedTickerParams,
  FeedTickersParams,
  OracleRound,
  // Platform: subscriptions + webhooks
  CreateWebhookParams,
  SubscribeParams,
  SmartMoneyParams,
  SmartMoneyRow,
  SqlResult,
  TopTradersParams,
  TraderLeaderboardParams,
  TraderListParams,
  TraderTrade,
  UsageParams,
  UsageSnapshot,
  WalletProfile,
  WebhookEndpoint,
  WebhookEndpointRotated,
  WebhookEndpointWithSecret,
  WebhookDeliveriesPage,
  WebhookDeliveriesParams,
  VenueMetricsResponse,
} from './types.js';
import type {
  FetchSparklinesOptions,
  SparklineBatch,
  SparklineMeta,
  SparklineRequestItem,
  SparklineSeries,
} from './types.js';
import type { VenueCredentials } from './venue-accounts/index.js';
// A8 capability map (grouped separately to keep the parallel SDK edits rebase-clean).
import type { ExchangeHas } from './types.js';

/** The hosted Predictefy Unified Data API. */
export const DEFAULT_BASE_URL = 'https://data.predictefy.com';

/** The hosted Predictefy WebSocket streaming service (order books/trades + Data
 *  Feeds watch* reference tickers). A SEPARATE origin from the REST API. */
export const DEFAULT_STREAM_URL = 'wss://stream.predictefy.com/v1/stream';

/** The hosted Predictefy execution service. It is the default `execBaseUrl` only while `baseUrl`
 *  is the hosted `DEFAULT_BASE_URL`; execution never falls back to the reads API. */
export const PREDICTEFY_EXEC_BASE_URL = 'https://exec.predictefy.com';
const STREAM_MAX_SUBS_PER_CONN = 50;

export interface PredictefyOptions {
  /** API key. Falls back to the PREDICTEFY_API_KEY environment variable. */
  apiKey?: string;
  /** API origin (default: the hosted production API). */
  baseUrl?: string;
  /** Execution service origin. Defaults to the hosted `PREDICTEFY_EXEC_BASE_URL` when `baseUrl` is
   *  the hosted default. A custom `baseUrl` gets no default, so your API key never reaches an
   *  origin you did not choose. Pass `null` to turn `client.exec` off. */
  execBaseUrl?: string | null;
  /**
   * Venue credentials for direct client-side account access and trading.
   * These credentials are never sent to Predictefy reads, stream, or exec origins.
   */
  venueCredentials?: VenueCredentials;
  /**
   * Predictefy-issued account alias (`acct_` plus 32 hexadecimal characters) used for
   * best-effort volume reporting of accepted venue-direct orders. Reporting is inactive
   * until the service enables intake, and venue orders are not reported without this alias.
   */
  volumeAccountAlias?: string;
  /** Advanced/testing override for Rain's direct venue API origin. */
  rainApiUrl?: string;
  /** Advanced/testing override for Hyperliquid's direct public API origin. */
  hyperliquidBaseUrl?: string;
  /** Auto-retry GET requests once on 429, honoring Retry-After (default true).
   *  POSTs (batch books, execution price, checkout) are never auto-retried. */
  retryOn429?: boolean;
  /** Auto-retry GETs once on transient 502/503/504 (default false); POSTs never auto-retry. */
  retryOn5xx?: boolean;
  /** Deadline in ms for each hosted API and execution request, reading the body and retries after a
   *  dropped connection included (default 30_000). The one automatic retry after a 429 gets a new
   *  deadline, and the wait before it is not counted. A timeout throws NetworkError with code
   *  REQUEST_TIMEOUT, or ExecutionOutcomeUnknownError for an order write, and is never retried
   *  automatically. History replay, the `watch*` streams and requests sent directly to a venue are
   *  not covered. */
  timeoutMs?: number;
  /** Injectable transport for Predictefy-hosted requests. It never receives venue credentials. */
  fetch?: typeof fetch;
  /** User-Agent for API, exec and history replay requests (default `predictefy-sdk/<version>`).
   *  The CLI and the MCP server pass their own `predictefy-<name>/<version>` so the API can
   *  count adoption by client. Direct venue requests never carry it. */
  userAgent?: string;
  /**
   * Trusted transport for direct venue requests. It may receive venue API credentials and signed
   * authentication headers, so do not use an observability proxy or other untrusted wrapper.
   * Defaults to the platform fetch independently of `fetch`.
   */
  venueFetch?: typeof fetch;
  /** Injectable venue clock for deterministic direct-signing tests. */
  venueClock?: () => number;
  /** Injectable delay used by the 429 retry (tests). */
  sleep?: (ms: number) => Promise<void>;
  /** Hosted WebSocket stream origin for watchFeedTicker (default the hosted stream
   *  service — a SEPARATE origin from baseUrl). */
  streamUrl?: string;
  /** Injectable WebSocket constructor for the stream helpers (tests / runtimes without a
   *  global WebSocket). It always wins. Otherwise Node < 24 uses the optional `ws` package
   *  when installed (it negotiates permessage-deflate, which Node 20/22's global omits),
   *  and every other runtime, or Node without `ws`, uses globalThis.WebSocket. */
  webSocket?: WebSocketCtor;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalidResponseError(message = 'unexpected list response body from API'): NetworkError {
  return new NetworkError({
    status: 200,
    code: 'INVALID_RESPONSE',
    message,
    retryable: false,
  });
}

function optionalCursor(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw invalidResponseError(`unexpected ${field} cursor in API response`);
  }
  return value;
}

/** Unwrap {success,data,meta?,page?}: return data with page/meta/nextCursor attached. */
function unwrapList<T>(env: SuccessEnvelope<T[]>): PageOf<T> {
  if (!Array.isArray(env.data)) throw invalidResponseError();
  if (env.page !== undefined && !isPlainObject(env.page)) throw invalidResponseError();
  if (env.meta !== undefined && !isPlainObject(env.meta)) throw invalidResponseError();
  const out = env.data as PageOf<T>;
  if (env.page !== undefined) out.page = env.page;
  if (env.meta !== undefined) out.meta = env.meta;
  // A malformed cursor is refused, because dropping it would end a walk early without an error.
  const next = optionalCursor(env.nextCursor ?? env.page?.nextCursor, 'nextCursor');
  if (next !== undefined) out.nextCursor = next;
  return out;
}

/** Unwrap {success,data,meta?} for list routes with route-specific meta. */
function unwrapArrayWithMeta<T, M>(env: SuccessEnvelope<T[], M>): T[] & { meta?: M } {
  if (!Array.isArray(env.data)) throw invalidResponseError();
  if (env.meta !== undefined && !isPlainObject(env.meta)) throw invalidResponseError();
  const out = env.data as T[] & { meta?: M };
  if (env.meta !== undefined) out.meta = env.meta;
  return out;
}

// 2026-10-05: The exact forms reads `parseCloseBounds` accepts.
const CLOSE_INSTANT_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?([Zz]|([+-])(\d{2}):(\d{2})))?$/;
const MIN_VALID_EPOCH_MS = -62_135_596_800_000; // 0001-01-01T00:00:00.000Z
const MAX_VALID_EPOCH_MS = 253_402_300_799_999; // 9999-12-31T23:59:59.999Z
const MS_PER_400_YEARS = 12_622_780_800_000; // 146097 * 86_400_000
const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function parseAsciiDigits(raw: string, start: number, len: number): number {
  let out = 0;
  for (let i = 0; i < len; i++) {
    const code = raw.charCodeAt(start + i) - 48;
    if (code < 0 || code > 9) return -1;
    out = out * 10 + code;
  }
  return out;
}

function isAsciiSignedInt(raw: string): boolean {
  const len = raw.length;
  if (len === 0) return false;
  let i = raw.charCodeAt(0) === 45 ? 1 : 0;
  if (i === len) return false;
  for (; i < len; i++) {
    const code = raw.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

function parseFractionMs(frac: string | undefined): number {
  if (frac === undefined || frac.length === 0) return 0;
  const c0 = frac.charCodeAt(0) - 48;
  const c1 = frac.length > 1 ? frac.charCodeAt(1) - 48 : 0;
  const c2 = frac.length > 2 ? frac.charCodeAt(2) - 48 : 0;
  return c0 * 100 + c1 * 10 + c2;
}

function utcEpochMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  millisecond: number,
): number | undefined {
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return undefined;
  const maxDay =
    month === 2 && ((year % 4 === 0 && year % 100 !== 0) || year % 400 === 0)
      ? 29
      : DAYS_IN_MONTH[month]!;
  if (day < 1 || day > maxDay) return undefined;
  return year >= 100
    ? Date.UTC(year, month - 1, day, hour, minute, second, millisecond)
    : Date.UTC(year + 400, month - 1, day, hour, minute, second, millisecond) - MS_PER_400_YEARS;
}

/** 2026-10-05: Read a close instant the way the reads server does: integer epoch milliseconds,
 *  YYYY-MM-DD as UTC midnight, or RFC 3339 with extra fraction digits truncated to milliseconds.
 *  Undefined means a value the server would answer 400 for (or a date form it never serves). */
function closeInstantMs(raw: string): number | undefined {
  const len = raw.length;
  let epoch: number | undefined;
  // Fast paths for canonical UTC ISO and YYYY-MM-DD forms avoid RegExp and Date allocations.
  if (
    len === 24 &&
    raw.charCodeAt(4) === 45 &&
    raw.charCodeAt(7) === 45 &&
    (raw.charCodeAt(10) === 84 || raw.charCodeAt(10) === 116) &&
    raw.charCodeAt(13) === 58 &&
    raw.charCodeAt(16) === 58 &&
    raw.charCodeAt(19) === 46 &&
    (raw.charCodeAt(23) === 90 || raw.charCodeAt(23) === 122)
  ) {
    const year = parseAsciiDigits(raw, 0, 4);
    const month = parseAsciiDigits(raw, 5, 2);
    const day = parseAsciiDigits(raw, 8, 2);
    const hour = parseAsciiDigits(raw, 11, 2);
    const minute = parseAsciiDigits(raw, 14, 2);
    const second = parseAsciiDigits(raw, 17, 2);
    const ms = parseAsciiDigits(raw, 20, 3);
    if (year >= 0 && month >= 0 && day >= 0 && hour >= 0 && minute >= 0 && second >= 0 && ms >= 0) {
      epoch = utcEpochMs(year, month, day, hour, minute, second, ms);
    } else {
      return undefined;
    }
  } else if (
    len === 20 &&
    raw.charCodeAt(4) === 45 &&
    raw.charCodeAt(7) === 45 &&
    (raw.charCodeAt(10) === 84 || raw.charCodeAt(10) === 116) &&
    raw.charCodeAt(13) === 58 &&
    raw.charCodeAt(16) === 58 &&
    (raw.charCodeAt(19) === 90 || raw.charCodeAt(19) === 122)
  ) {
    const year = parseAsciiDigits(raw, 0, 4);
    const month = parseAsciiDigits(raw, 5, 2);
    const day = parseAsciiDigits(raw, 8, 2);
    const hour = parseAsciiDigits(raw, 11, 2);
    const minute = parseAsciiDigits(raw, 14, 2);
    const second = parseAsciiDigits(raw, 17, 2);
    if (year >= 0 && month >= 0 && day >= 0 && hour >= 0 && minute >= 0 && second >= 0) {
      epoch = utcEpochMs(year, month, day, hour, minute, second, 0);
    } else {
      return undefined;
    }
  } else if (len === 10 && raw.charCodeAt(4) === 45 && raw.charCodeAt(7) === 45) {
    const year = parseAsciiDigits(raw, 0, 4);
    const month = parseAsciiDigits(raw, 5, 2);
    const day = parseAsciiDigits(raw, 8, 2);
    if (year >= 0 && month >= 0 && day >= 0) {
      epoch = utcEpochMs(year, month, day, 0, 0, 0, 0);
    } else {
      return undefined;
    }
  } else if (isAsciiSignedInt(raw)) {
    const parsed = Number(raw);
    // The server refuses likely epoch seconds or compact dates instead of reading them.
    if (parsed >= 0 && parsed < 100_000_000_000) return undefined;
    epoch = parsed;
  } else {
    const parts = CLOSE_INSTANT_RE.exec(raw);
    if (!parts) return undefined;
    const year = Number(parts[1]);
    const month = Number(parts[2]);
    const day = Number(parts[3]);
    const hour = parts[4] === undefined ? 0 : Number(parts[4]);
    const minute = parts[5] === undefined ? 0 : Number(parts[5]);
    const second = parts[6] === undefined ? 0 : Number(parts[6]);
    const millisecond = parseFractionMs(parts[7]);
    const offsetHour = parts[10] === undefined ? 0 : Number(parts[10]);
    const offsetMinute = parts[11] === undefined ? 0 : Number(parts[11]);
    if (offsetHour > 23 || offsetMinute > 59) return undefined;
    const baseMs = utcEpochMs(year, month, day, hour, minute, second, millisecond);
    if (baseMs === undefined) return undefined;
    const offset = (offsetHour * 60 + offsetMinute) * 60_000;
    epoch = baseMs + (parts[9] === '-' ? offset : -offset);
  }
  if (
    epoch === undefined ||
    !Number.isFinite(epoch) ||
    epoch < MIN_VALID_EPOCH_MS ||
    epoch > MAX_VALID_EPOCH_MS
  ) {
    return undefined;
  }
  return epoch;
}

/** An older server may ignore the query; only its exact acknowledgement admits the record. */
function assertNativeDetailProfile(
  requested: string | undefined,
  meta: ResponseMeta | undefined,
): void {
  if (
    requested != null && // buildQuery never sends null, so there is nothing to acknowledge
    (requested !== 'polymarket-native-catalog-v1' || meta?.detailProfile !== requested)
  ) {
    throw new PredictefyError({
      status: 0,
      code: 'DETAIL_PROFILE_IGNORED',
      retryable: false,
      message: 'the server did not acknowledge the requested catalog detail profile',
    });
  }
}

// Python str.strip() and re \s include four extra separators and differ from JS \s.
const EVENT_NON_WHITESPACE = /[^\p{White_Space}\u001c-\u001f]+/gu;
const EVENT_HAS_NON_WHITESPACE = /[^\p{White_Space}\u001c-\u001f]/u;

function isAsciiEventWhitespace(code: number): boolean {
  return code === 0x20 || (code >= 0x09 && code <= 0x0d) || (code >= 0x1c && code <= 0x1f);
}

function normalizeEventKeyword(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const len = raw.length;
  if (len === 0) return undefined;
  let alreadyNormalized = true;
  let inWord = false;
  let hasWord = false;
  for (let i = 0; i < len; i++) {
    const code = raw.charCodeAt(i);
    if (code >= 0x80) {
      return raw.match(EVENT_NON_WHITESPACE)?.join(' ').toLowerCase();
    }
    if (isAsciiEventWhitespace(code)) {
      if (!inWord || code !== 0x20 || i === len - 1) alreadyNormalized = false;
      inWord = false;
    } else {
      if (code >= 65 && code <= 90) alreadyNormalized = false;
      inWord = true;
      hasWord = true;
    }
  }
  if (!hasWord) return undefined;
  if (alreadyNormalized) return raw;
  let out = '';
  let start = -1;
  for (let i = 0; i < len; i++) {
    const code = raw.charCodeAt(i);
    if (isAsciiEventWhitespace(code)) {
      if (start !== -1) {
        const token = raw.slice(start, i).toLowerCase();
        out = out.length === 0 ? token : `${out} ${token}`;
        start = -1;
      }
    } else if (start === -1) {
      start = i;
    }
  }
  if (start !== -1) {
    const token = raw.slice(start).toLowerCase();
    out = out.length === 0 ? token : `${out} ${token}`;
  }
  return out.length > 0 ? out : undefined;
}

function resolveEventKeyword(params: FetchEventsParams | null | undefined): string | undefined {
  if (params == null) return undefined;
  const { query, q } = params;
  if (query == null) return normalizeEventKeyword(q);
  const keyword = normalizeEventKeyword(query);
  return q == null || normalizeEventKeyword(q) === keyword ? keyword : undefined;
}

function hasEventNonWhitespace(raw: string): boolean {
  if (raw.length === 0) return false;
  const c0 = raw.charCodeAt(0);
  if (c0 > 0x20 && c0 < 0x7f) return true;
  return EVENT_HAS_NON_WHITESPACE.test(raw);
}

function hasInvalidEventSummary(event: UnifiedEvent): boolean {
  const summary = event?.catalogSummary;
  const firstMarketId = Array.isArray(event?.markets) ? event.markets[0]?.marketId : undefined;
  return (
    summary?.scope !== 'eligible-members-v1' ||
    summary.membershipComplete !== true ||
    typeof firstMarketId !== 'string' ||
    !hasEventNonWhitespace(firstMarketId) ||
    summary.representativeMarketId !== firstMarketId
  );
}

function assertNativeIdentityLookupValues(
  kind: FetchMarketParams['nativeLookupKind'],
  rawValue: FetchMarketParams['nativeLookupValue'],
  meta: ResponseMeta | undefined,
  market: UnifiedMarket,
): void {
  if (kind == null && rawValue == null) return;
  const value =
    typeof rawValue === 'string'
      ? kind === 'conditionId'
        ? rawValue.toLowerCase()
        : rawValue
      : undefined;
  const ack = meta?.nativeLookup;
  if (
    (kind !== 'tokenId' && kind !== 'conditionId') ||
    !value ||
    ack?.kind !== kind ||
    ack.value !== value ||
    typeof market?.marketId !== 'string' ||
    !market.marketId ||
    ack.marketId !== market.marketId ||
    market.sourceExchange !== 'polymarket'
  ) {
    throw new PredictefyError({
      status: 0,
      code: 'NATIVE_IDENTITY_LOOKUP_IGNORED',
      retryable: false,
      message: 'the server did not acknowledge the requested native identity lookup',
    });
  }
}

interface PreparedCloseBounds<T> {
  query: T | undefined;
  afterRaw: string | undefined;
  beforeRaw: string | undefined;
  keepUndated: boolean;
}

/** 2026-10-06 (review round 9): When closeAfter/closeBefore are present, replace them on a
 *  shallow copy with the exact strings http.ts sends (Date as toISOString(), anything else
 *  String()) before the request, so caller mutation in flight cannot move the check. When
 *  neither bound is set, skip the copy because http.ts serializes synchronously before await. */
function prepareCloseBounds<
  T extends Pick<FetchMarketsParams, 'closeAfter' | 'closeBefore' | 'undated'>,
>(params: T | null | undefined, defaultUndatedInclude = false): PreparedCloseBounds<T> {
  if (params == null) {
    return { query: undefined, afterRaw: undefined, beforeRaw: undefined, keepUndated: false };
  }
  const hasAfter = params.closeAfter !== undefined && params.closeAfter !== null;
  const hasBefore = params.closeBefore !== undefined && params.closeBefore !== null;
  const needsUndatedDefault = defaultUndatedInclude && params.undated == null;
  const keepUndated = needsUndatedDefault || params.undated === 'include';
  if (!hasAfter && !hasBefore) {
    return {
      query: needsUndatedDefault ? { ...params, undated: 'include' } : params,
      afterRaw: undefined,
      beforeRaw: undefined,
      keepUndated,
    };
  }
  const afterRaw = hasAfter ? serializeQueryScalar('closeAfter', params.closeAfter) : undefined;
  const beforeRaw = hasBefore ? serializeQueryScalar('closeBefore', params.closeBefore) : undefined;
  const frozen: T = needsUndatedDefault ? { ...params, undated: 'include' } : { ...params };
  if (afterRaw !== undefined) frozen.closeAfter = afterRaw;
  if (beforeRaw !== undefined) frozen.closeBefore = beforeRaw;
  return { query: frozen, afterRaw, beforeRaw, keepUndated };
}

function throwUnparseableCloseBound(name: 'closeAfter' | 'closeBefore', raw: string): never {
  throw new PredictefyError({
    status: 0,
    code: 'CLOSE_BOUNDS_IGNORED',
    message:
      'the server ignored closeAfter/closeBefore: a current server answers 400 to ' +
      `${name}=${raw}, so a 200 page can only come from a server that did not ` +
      "apply it (or this client is older than the server's accepted forms; update the " +
      'client); refusing the page',
    retryable: false,
  });
}

function assertCloseBoundEcho(
  name: 'closeAfter' | 'closeBefore',
  sent: boolean,
  ms: number | undefined,
  meta: ResponseMeta | undefined,
): void {
  if (!sent && meta != null && Object.prototype.hasOwnProperty.call(meta, name)) {
    throw new PredictefyError({
      status: 0,
      code: 'CLOSE_BOUNDS_IGNORED',
      message: `the server returned an unexpected meta.${name} echo for an unsent bound; refusing the page`,
      retryable: false,
    });
  }
  if (ms !== undefined && meta?.[name] !== new Date(ms).toISOString()) {
    throw new PredictefyError({
      status: 0,
      code: 'CLOSE_BOUNDS_IGNORED',
      message:
        `the server returned a missing or mismatched meta.${name} echo for ${name}; ` +
        'refusing the page',
      retryable: false,
    });
  }
}

function assertCloseBoundsMeta(
  afterRaw: string | undefined,
  beforeRaw: string | undefined,
  meta: ResponseMeta | undefined,
): { after: number | undefined; before: number | undefined } {
  const after = afterRaw === undefined ? undefined : closeInstantMs(afterRaw);
  const before = beforeRaw === undefined ? undefined : closeInstantMs(beforeRaw);
  if (afterRaw !== undefined && after === undefined) {
    throwUnparseableCloseBound('closeAfter', afterRaw);
  }
  if (beforeRaw !== undefined && before === undefined) {
    throwUnparseableCloseBound('closeBefore', beforeRaw);
  }
  assertCloseBoundEcho('closeAfter', afterRaw !== undefined, after, meta);
  assertCloseBoundEcho('closeBefore', beforeRaw !== undefined, before, meta);
  return { after, before };
}

function checkMarketCloseBound(
  market: Partial<UnifiedMarket> | null | undefined,
  after: number | undefined,
  before: number | undefined,
  keepUndated: boolean,
): void {
  const served: unknown = market?.resolutionDate;
  const ms = typeof served === 'string' ? closeInstantMs(served) : undefined;
  const ignored =
    (served === undefined && !keepUndated) ||
    (served === null && !keepUndated) ||
    (ms !== undefined &&
      ((after !== undefined && ms <= after) || (before !== undefined && ms >= before)));
  if (ignored) {
    throw new PredictefyError({
      status: 0,
      code: 'CLOSE_BOUNDS_IGNORED',
      message:
        `the server ignored closeAfter/closeBefore: market ${String(market?.marketId)} ` +
        `(resolutionDate ${JSON.stringify(served ?? null)}) is outside the requested ` +
        'exclusive window; refusing the page',
      retryable: false,
    });
  }
}

/**
 * 2026-10-05: Refuse a page from a reads server that ignored closeAfter/closeBefore.
 * Verifies echo headers first, then validates every market row without flattening intermediate arrays.
 */
function assertMarketsCloseBounds(
  bounds: PreparedCloseBounds<FetchMarketsParams>,
  meta: ResponseMeta | undefined,
  markets: ReadonlyArray<Partial<UnifiedMarket> | null | undefined>,
): void {
  const { after, before } = assertCloseBoundsMeta(bounds.afterRaw, bounds.beforeRaw, meta);
  if (bounds.afterRaw === undefined && bounds.beforeRaw === undefined) return;
  for (let i = 0; i < markets.length; i++) {
    checkMarketCloseBound(markets[i], after, before, bounds.keepUndated);
  }
}

function assertEventsCloseBounds(
  bounds: PreparedCloseBounds<FetchEventsParams>,
  meta: ResponseMeta | undefined,
  events: ReadonlyArray<UnifiedEvent>,
): void {
  const { after, before } = assertCloseBoundsMeta(bounds.afterRaw, bounds.beforeRaw, meta);
  if (bounds.afterRaw === undefined && bounds.beforeRaw === undefined) return;
  for (let i = 0; i < events.length; i++) {
    const members = events[i]?.markets;
    if (!Array.isArray(members)) continue;
    for (let j = 0; j < members.length; j++) {
      checkMarketCloseBound(members[j], after, before, bounds.keepUndated);
    }
  }
}

/** Flatten a paper list envelope: the route carries its cursor and count inside `meta`.
 *  `nextCursor` is dropped rather than kept as null, so `if (page.nextCursor)` reads the
 *  same way it does on every other paged verb in this client. */
function paperPage<T>(env: SuccessEnvelope<T[], PaperListMeta>): PaperPage<T> {
  if (!Array.isArray(env.data)) throw invalidResponseError();
  if (env.meta !== undefined && !isPlainObject(env.meta)) throw invalidResponseError();
  const page: PaperPage<T> = { data: env.data };
  const nextCursor = optionalCursor(env.meta?.nextCursor, 'meta.nextCursor');
  if (nextCursor !== undefined) page.nextCursor = nextCursor;
  if (typeof env.meta?.total === 'number') page.total = env.meta.total;
  return page;
}

// WHY (2026-09-23, L12): Sports list metadata is required and carries degraded state.
function sportsList<T, M>(env: SuccessEnvelope<T[], M>): SportsListOf<T, M> {
  if (!Array.isArray(env.data) || !isPlainObject(env.meta)) throw invalidResponseError();
  return Object.assign(env.data, { meta: env.meta as M });
}

// WHY (2026-09-23, L12): Sports pages have no offset/total and end with a null wire cursor.
function sportsPage<T>(env: SuccessEnvelope<T[], SportsScreenMeta>): SportsPageOf<T> {
  if (!isPlainObject(env.page)) throw invalidResponseError();
  const out: SportsPageOf<T> = Object.assign(sportsList(env), { page: env.page as SportsPage });
  const next = optionalCursor(env.nextCursor ?? env.page.nextCursor, 'nextCursor');
  if (next !== undefined) out.nextCursor = next;
  return out;
}

function formatSportsAvgWeights(value: unknown): string {
  if (typeof value !== 'object' || value === null) return '';
  let out = '';
  for (const [venue, weight] of Object.entries(value)) {
    const serialized = serializeQueryScalar('avgWeights', weight);
    out = out.length === 0 ? `${venue}:${serialized}` : `${out},${venue}:${serialized}`;
  }
  return out;
}

// WHY (2026-09-23, L12): REST expects CSV lists and weight pairs; buildQuery handles Dates.
function sportsQuery(params: object): object {
  let query: Record<string, unknown> | undefined;
  const entries = Object.entries(params);
  for (let i = 0; i < entries.length; i++) {
    const [key, value] = entries[i]!;
    if ((key === 'status' || key === 'venues' || key === 'avgVenues') && Array.isArray(value)) {
      if (query === undefined) {
        query = {};
        for (let j = 0; j < i; j++) {
          const [prevKey, prevVal] = entries[j]!;
          query[prevKey] = prevVal;
        }
      }
      query[key] = value.join(',');
    } else if (key === 'avgWeights' && value != null) {
      if (query === undefined) {
        query = {};
        for (let j = 0; j < i; j++) {
          const [prevKey, prevVal] = entries[j]!;
          query[prevKey] = prevVal;
        }
      }
      query[key] = formatSportsAvgWeights(value);
    } else if (query !== undefined) {
      query[key] = value;
    }
  }
  return query ?? params;
}

const SPORTS_CATALOG_MAX_LIMIT = 200;
/** The longest delay setTimeout honours. */
const MAX_TIMER_MS = 2_147_483_647;

// WHY: The catalog routes cap limit at 1..200, so a bad value fails here instead of costing a call.
function sportsCatalogQuery(params: { limit?: number }, method: string): object {
  const { limit } = params;
  const valid =
    limit === undefined ||
    (Number.isInteger(limit) && limit >= 1 && limit <= SPORTS_CATALOG_MAX_LIMIT);
  if (!valid) {
    throw new ValidationError({
      status: 400,
      code: 'VALIDATION_ERROR',
      message: `${method}: limit must be an integer between 1 and ${SPORTS_CATALOG_MAX_LIMIT}`,
      retryable: false,
    });
  }
  return sportsQuery(params);
}

function execResult<T extends object>(data: T, warnings: string[] | undefined): ExecResult<T> {
  return warnings === undefined ? data : { ...data, warnings };
}

const BYTE_TO_HEX: readonly string[] = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, '0'),
);

function idempotencyKey(): string {
  const cryptoObj = globalThis.crypto as
    | { randomUUID?: () => string; getRandomValues?: (array: Uint8Array) => Uint8Array }
    | undefined;
  if (cryptoObj?.randomUUID) return cryptoObj.randomUUID();
  const bytes = new Uint8Array(16);
  if (cryptoObj?.getRandomValues) cryptoObj.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  return (
    `${BYTE_TO_HEX[bytes[0]!]!}${BYTE_TO_HEX[bytes[1]!]!}${BYTE_TO_HEX[bytes[2]!]!}${BYTE_TO_HEX[bytes[3]!]!}-` +
    `${BYTE_TO_HEX[bytes[4]!]!}${BYTE_TO_HEX[bytes[5]!]!}-` +
    `${BYTE_TO_HEX[bytes[6]!]!}${BYTE_TO_HEX[bytes[7]!]!}-` +
    `${BYTE_TO_HEX[bytes[8]!]!}${BYTE_TO_HEX[bytes[9]!]!}-` +
    `${BYTE_TO_HEX[bytes[10]!]!}${BYTE_TO_HEX[bytes[11]!]!}${BYTE_TO_HEX[bytes[12]!]!}` +
    `${BYTE_TO_HEX[bytes[13]!]!}${BYTE_TO_HEX[bytes[14]!]!}${BYTE_TO_HEX[bytes[15]!]!}`
  );
}

/** Guard for the calls whose key is REQUIRED and never minted. A plain-JavaScript caller can
 *  omit `idempotencyKey` despite the TypeScript type, and fetch stringifies the resulting
 *  `undefined` into the literal header value "undefined" — a key the server accepts, so every
 *  later keyless call REPLAYS the first one. Reject before a request is built. */
function requireIdempotencyKey(key: unknown, method: string): string {
  const trimmed = typeof key === 'string' ? key.trim() : '';
  // A client that stringified a missing value sends "undefined"/"null" — never a real key.
  if (!trimmed || /^(undefined|null)$/i.test(trimmed)) {
    throw new ValidationError({
      status: 400,
      code: 'INVALID_IDEMPOTENCY_KEY',
      message: `${method}: idempotencyKey is required and must be a non-empty string; reuse the SAME key when you retry`,
      retryable: false,
    });
  }
  return trimmed;
}

/** The key for one order write. A missing key is minted and marked as such, so a failure can never
 *  invite a retry that would mint another. A blank or stringified-missing key is refused. */
function execWriteKey(key: unknown, method: string): ExecWriteKey {
  return key === undefined || key === null
    ? { value: idempotencyKey(), callerSupplied: false }
    : { value: requireIdempotencyKey(key, method), callerSupplied: true };
}

/** An order build also accepts the caller's own `clientOrderId` as its key. */
function execOrderKey(params: ExecOrderInput, method: string): ExecWriteKey {
  const { clientOrderId } = params as { clientOrderId?: unknown };
  const fallback =
    typeof clientOrderId === 'string' && clientOrderId.trim() ? clientOrderId : undefined;
  return execWriteKey(params.idempotencyKey ?? fallback, method);
}

/** Optional base key for a cancel sweep: omitted stays on `fallback`, blank/invalid fails before
 *  any HTTP call. Unlike single-order keys, a sweep key never makes repeating a sweep safe. */
function optionalSweepKey(key: unknown, method: string, fallback: string): string {
  if (key === undefined || key === null) return fallback;
  const trimmed = typeof key === 'string' ? key.trim() : '';
  if (!trimmed || /^(undefined|null)$/i.test(trimmed)) {
    throw new ValidationError({
      status: 400,
      code: 'INVALID_IDEMPOTENCY_KEY',
      message: `${method}: idempotencyKey must be a non-empty string when provided`,
      retryable: false,
    });
  }
  return trimmed;
}

function signedBody(signed: unknown): Record<string, unknown> {
  if (signed && typeof signed === 'object' && !Array.isArray(signed)) {
    return signed as Record<string, unknown>;
  }
  return { signedArtifact: signed };
}

/** The Limitless market slug stored on an execution's unsigned artifact, when present. */
function limitlessMarketSlug(unsigned: unknown): string | null {
  if (!isPlainObject(unsigned) || typeof unsigned.marketSlug !== 'string') return null;
  const trimmed = unsigned.marketSlug.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** The bound owner wallet stored beside a Limitless order. One batch intent must be ONE wallet. */
function limitlessOwner(unsigned: unknown): string | null {
  if (!isPlainObject(unsigned) || typeof unsigned.owner !== 'string') return null;
  const trimmed = unsigned.owner.trim();
  return trimmed.length > 0 ? trimmed.toLowerCase() : null;
}

/** Default batch-cancel key suffix: 128 bits of a digest over the venue, the market scope and
 *  the COMPLETE ordered execution id list, so batches [A] and [A, B] never share a key (a shared
 *  key replays [A] and silently leaves B open; audit #7, 2026-12-12). JSON of string arrays is
 *  canonical, and each id is length-delimited by its quotes. */
function batchCancelKeyDigest(
  venue: string,
  scope: string | null,
  executionIds: readonly string[],
): string {
  return keccak256(toUtf8Bytes(JSON.stringify([venue, scope, executionIds]))).slice(2, 34);
}

const HYPERLIQUID_OUTCOME_ASSET_BASE = 100_000_000;
/** The venue's cloid width: 0x + exactly 32 hex chars (128 bits). */
const HYPERLIQUID_CLOID_PATTERN = /^0x[0-9a-fA-F]{32}$/;
const ORDER_WIRE_DECIMAL = /^(0|[1-9]\d*)(?:\.(\d{1,8}))?$/;

function invalidHyperliquidFundingPlan(message: string): ValidationError {
  return new ValidationError({
    status: 400,
    code: 'INVALID_HYPERLIQUID_FUNDING_STEP',
    message,
    retryable: false,
    exchange: 'hyperliquid',
  });
}

function invalidExecutionBuild(message: string, exchange: string): ValidationError {
  return new ValidationError({
    status: 400,
    code: 'INVALID_EXECUTION_BUILD',
    message,
    retryable: false,
    exchange,
  });
}

function persistedBuildData(result: ExecBuildOrderResult, venue: string): ExecutionDTO {
  if (result.dryRun === true) {
    throw invalidExecutionBuild('A dry-run preview cannot be signed or submitted', venue);
  }
  return result;
}

/** Every status past `built`. An object literal, so a status added to the type must be added here. */
const PROGRESSED_STATUSES: Record<Exclude<ExecOrderStatus, 'built'>, true> = {
  signed: true,
  submitted: true,
  acked: true,
  partly_filled: true,
  filled: true,
  failed: true,
  expired: true,
  canceled: true,
};

/** Whether a cancel or modify build still has to be signed and submitted. False means a replay of
 *  an execution that already progressed. Any other answer, including an execution of another venue,
 *  throws: returning it would report a cancel or modify that never happened. */
function needsSubmit(
  built: ExecutionDTO | null | undefined,
  intent: 'cancel' | 'modify',
  venue: string,
  method: string,
): boolean {
  if (
    typeof built?.executionId === 'string' &&
    built.executionId.trim() !== '' &&
    built.venue === venue &&
    built.intent === intent
  ) {
    if (built.status === 'built') return true;
    if (Object.hasOwn(PROGRESSED_STATUSES, String(built.status))) return false;
  }
  throw invalidExecutionBuild(
    `${method}: the service did not return a valid ${intent} execution. Nothing was signed or ` +
      'submitted, so the order may still be live',
    venue,
  );
}

function assertStructuralSigningVenue(venue: string): void {
  if (venue !== 'predictfun') return;
  throw new ValidationError({
    status: 400,
    code: 'INVALID_CLOB_UNSIGNED_PAYLOAD',
    message:
      'Predict.fun server-built order requires original intent and trusted market mapping before signing',
    retryable: false,
    exchange: 'predictfun',
  });
}

function hyperliquidRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw invalidHyperliquidFundingPlan(`Hyperliquid ${label} is invalid`);
  }
  return value as Record<string, unknown>;
}

const HL_ORDER_TYPE_KEYS: ReadonlySet<string> = new Set(['limit', 'trigger']);
const HL_LIMIT_KEYS: ReadonlySet<string> = new Set(['tif']);
const HL_TRIGGER_KEYS: ReadonlySet<string> = new Set(['isMarket', 'triggerPx', 'tpsl']);
const HL_ACTION_KEYS: ReadonlySet<string> = new Set(['type', 'orders', 'grouping']);
const HL_ORDER_KEYS: ReadonlySet<string> = new Set(['a', 'b', 'p', 's', 'r', 't', 'c']);

function requireOnlyKeys(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): void {
  for (const key in value) {
    if (Object.hasOwn(value, key) && !allowed.has(key)) {
      throw invalidHyperliquidFundingPlan(`Hyperliquid ${label} contains an unsupported field`);
    }
  }
}

type ValidatedHyperliquidOrderType =
  | { limit: { tif: 'Alo' | 'Ioc' | 'Gtc' } }
  | { trigger: { isMarket: boolean; triggerPx: string; tpsl: 'tp' | 'sl' } };

function validateOrderType(value: unknown): ValidatedHyperliquidOrderType {
  const orderType = hyperliquidRecord(value, 'order type');
  requireOnlyKeys(orderType, HL_ORDER_TYPE_KEYS, 'order type');
  const hasLimit = Object.prototype.hasOwnProperty.call(orderType, 'limit');
  const hasTrigger = Object.prototype.hasOwnProperty.call(orderType, 'trigger');
  if (hasLimit === hasTrigger) {
    throw invalidHyperliquidFundingPlan('Hyperliquid order type must be limit or trigger');
  }
  if (hasLimit) {
    const limit = hyperliquidRecord(orderType.limit, 'limit order type');
    requireOnlyKeys(limit, HL_LIMIT_KEYS, 'limit order type');
    if (limit.tif !== 'Alo' && limit.tif !== 'Ioc' && limit.tif !== 'Gtc') {
      throw invalidHyperliquidFundingPlan('Hyperliquid limit order tif is invalid');
    }
    return { limit: { tif: limit.tif } };
  }
  const trigger = hyperliquidRecord(orderType.trigger, 'trigger order type');
  requireOnlyKeys(trigger, HL_TRIGGER_KEYS, 'trigger order type');
  if (
    typeof trigger.isMarket !== 'boolean' ||
    typeof trigger.triggerPx !== 'string' ||
    !ORDER_WIRE_DECIMAL.test(trigger.triggerPx) ||
    Number(trigger.triggerPx) <= 0 ||
    (trigger.tpsl !== 'tp' && trigger.tpsl !== 'sl')
  ) {
    throw invalidHyperliquidFundingPlan('Hyperliquid trigger order type is invalid');
  }
  return {
    trigger: {
      isMarket: trigger.isMarket,
      triggerPx: trigger.triggerPx,
      tpsl: trigger.tpsl,
    },
  };
}

function wireDecimal(value: unknown, field: string): { units: bigint; scale: bigint } {
  if (typeof value !== 'string') {
    throw invalidHyperliquidFundingPlan(`Hyperliquid order ${field} is invalid`);
  }
  const match = ORDER_WIRE_DECIMAL.exec(value);
  if (!match) throw invalidHyperliquidFundingPlan(`Hyperliquid order ${field} is invalid`);
  const fraction = match[2] ?? '';
  const scale = 10n ** BigInt(fraction.length);
  const units = BigInt(match[1]!) * scale + BigInt(fraction || '0');
  if (units <= 0n) throw invalidHyperliquidFundingPlan(`Hyperliquid order ${field} is invalid`);
  return { units, scale };
}

interface ValidatedHyperliquidOrder {
  asset: number;
  reduceOnly: boolean;
}

function intentNumber(value: unknown, field: string): number {
  let number: number;
  try {
    number = typeof value === 'number' ? value : Number(value);
  } catch {
    throw invalidHyperliquidFundingPlan(`Hyperliquid caller ${field} is invalid`);
  }
  if (!Number.isFinite(number)) {
    throw invalidHyperliquidFundingPlan(`Hyperliquid caller ${field} is invalid`);
  }
  return number;
}

function intentWireDecimal(value: unknown, field: string, maximum?: number): string {
  const number = intentNumber(value, field);
  if (number <= 0 || (maximum !== undefined && number > maximum)) {
    throw invalidHyperliquidFundingPlan(`Hyperliquid caller ${field} is invalid`);
  }
  const rounded = number.toFixed(8);
  if (Math.abs(Number(rounded) - number) >= 1e-12) {
    throw invalidHyperliquidFundingPlan(`Hyperliquid caller ${field} would lose precision`);
  }
  const normalized = rounded.replace(/\.?0+$/, '') || '0';
  if (!ORDER_WIRE_DECIMAL.test(normalized)) {
    throw invalidHyperliquidFundingPlan(`Hyperliquid caller ${field} is invalid`);
  }
  return normalized;
}

function intentAsset(params: ExecBuildOrderParams): number {
  if (params.asset !== undefined) {
    const asset = intentNumber(params.asset, 'asset');
    if (!Number.isSafeInteger(asset) || asset < 0) {
      throw invalidHyperliquidFundingPlan('Hyperliquid caller asset is invalid');
    }
    return asset;
  }
  const outcome = intentNumber(params.outcome, 'outcome');
  if (!Number.isSafeInteger(outcome) || outcome < 0) {
    throw invalidHyperliquidFundingPlan('Hyperliquid caller outcome is invalid');
  }
  if (params.outcomeSide !== 'YES' && params.outcomeSide !== 'NO') {
    throw invalidHyperliquidFundingPlan('Hyperliquid caller outcomeSide is invalid');
  }
  const asset =
    HYPERLIQUID_OUTCOME_ASSET_BASE + 10 * outcome + (params.outcomeSide === 'YES' ? 0 : 1);
  if (!Number.isSafeInteger(asset)) {
    throw invalidHyperliquidFundingPlan('Hyperliquid caller outcome is invalid');
  }
  return asset;
}

function intentOrderType(params: ExecBuildOrderParams): ValidatedHyperliquidOrderType {
  if (params.trigger === undefined) {
    const tif = params.tif ?? 'Gtc';
    if (tif !== 'Alo' && tif !== 'Ioc' && tif !== 'Gtc') {
      throw invalidHyperliquidFundingPlan('Hyperliquid caller tif is invalid');
    }
    return { limit: { tif } };
  }
  if (params.tif !== undefined) {
    throw invalidHyperliquidFundingPlan('Hyperliquid caller cannot combine tif and trigger');
  }
  const trigger = hyperliquidRecord(params.trigger, 'caller trigger');
  if (
    (trigger.isMarket !== undefined && typeof trigger.isMarket !== 'boolean') ||
    (trigger.tpsl !== 'tp' && trigger.tpsl !== 'sl')
  ) {
    throw invalidHyperliquidFundingPlan('Hyperliquid caller trigger is invalid');
  }
  return {
    trigger: {
      isMarket: trigger.isMarket !== false,
      triggerPx: intentWireDecimal(trigger.triggerPx, 'trigger price', 1),
      tpsl: trigger.tpsl,
    },
  };
}

function sameOrderType(
  actual: ValidatedHyperliquidOrderType,
  expected: ValidatedHyperliquidOrderType,
): boolean {
  if ('limit' in actual || 'limit' in expected) {
    return 'limit' in actual && 'limit' in expected && actual.limit.tif === expected.limit.tif;
  }
  return (
    actual.trigger.isMarket === expected.trigger.isMarket &&
    actual.trigger.triggerPx === expected.trigger.triggerPx &&
    actual.trigger.tpsl === expected.trigger.tpsl
  );
}

function validatedHyperliquidOrder(
  unsigned: unknown,
  params: ExecBuildOrderParams,
): ValidatedHyperliquidOrder {
  const payload = hyperliquidRecord(unsigned, 'unsigned order payload');
  if (payload.venue !== 'hyperliquid') {
    throw invalidHyperliquidFundingPlan('Hyperliquid unsigned order venue is invalid');
  }
  if (
    typeof params.owner !== 'string' ||
    typeof payload.owner !== 'string' ||
    payload.owner.toLowerCase() !== params.owner.toLowerCase()
  ) {
    throw invalidExecutionBuild(
      'Hyperliquid build owner does not match caller intent',
      'hyperliquid',
    );
  }
  if (!Number.isSafeInteger(payload.nonce) || Number(payload.nonce) <= 0) {
    throw invalidExecutionBuild('Hyperliquid build nonce is invalid', 'hyperliquid');
  }
  if (params.nonce !== undefined && Number(payload.nonce) !== intentNumber(params.nonce, 'nonce')) {
    throw invalidExecutionBuild(
      'Hyperliquid build nonce does not match caller intent',
      'hyperliquid',
    );
  }
  const expectedExpiry =
    params.expiresAfter === undefined
      ? undefined
      : intentNumber(params.expiresAfter, 'expiresAfter');
  if (
    (expectedExpiry !== undefined &&
      (!Number.isSafeInteger(expectedExpiry) || expectedExpiry <= 0)) ||
    payload.expiresAfter !== expectedExpiry
  ) {
    throw invalidExecutionBuild(
      'Hyperliquid build expiry does not match caller intent',
      'hyperliquid',
    );
  }
  const action = hyperliquidRecord(payload.action, 'unsigned order action');
  requireOnlyKeys(action, HL_ACTION_KEYS, 'unsigned order action');
  if (
    action.type !== 'order' ||
    action.grouping !== 'na' ||
    !Array.isArray(action.orders) ||
    action.orders.length !== 1
  ) {
    throw invalidHyperliquidFundingPlan('Hyperliquid unsigned order action shape is invalid');
  }
  const order = hyperliquidRecord(action.orders[0], 'unsigned order');
  requireOnlyKeys(order, HL_ORDER_KEYS, 'unsigned order');
  if (
    !Number.isSafeInteger(order.a) ||
    Number(order.a) < 0 ||
    typeof order.b !== 'boolean' ||
    typeof order.r !== 'boolean' ||
    (order.c !== undefined && (typeof order.c !== 'string' || !order.c))
  ) {
    throw invalidHyperliquidFundingPlan('Hyperliquid unsigned order fields are invalid');
  }
  const actualType = validateOrderType(order.t);
  wireDecimal(order.p, 'price');
  wireDecimal(order.s, 'size');
  const expectedAsset = intentAsset(params);
  if (typeof params.isBuy !== 'boolean') {
    throw invalidHyperliquidFundingPlan('Hyperliquid caller isBuy is invalid');
  }
  if (
    params.reduceOnly !== undefined &&
    params.reduceOnly !== true &&
    params.reduceOnly !== false
  ) {
    throw invalidHyperliquidFundingPlan('Hyperliquid caller reduceOnly is invalid');
  }
  const expectedCloid =
    params.cloid === undefined || params.cloid === null || params.cloid === ''
      ? undefined
      : typeof params.cloid === 'string'
        ? params.cloid
        : null;
  if (expectedCloid === null) {
    throw invalidHyperliquidFundingPlan('Hyperliquid caller cloid is invalid');
  }
  const expectedType = intentOrderType(params);
  const expectedReduceOnly = params.reduceOnly === true;
  if (
    Number(order.a) !== expectedAsset ||
    order.b !== params.isBuy ||
    order.p !== intentWireDecimal(params.price, 'price', 1) ||
    order.s !== intentWireDecimal(params.size, 'size') ||
    order.r !== expectedReduceOnly ||
    // A caller-SUPPLIED cloid still binds EXACTLY. When the caller supplied none, the server
    // stamps its own derived client order id onto every hyperliquid order (it is the handle
    // cancelByCloid targets), so a present `c` is expected rather than a bait-and-switch —
    // comparing it to `undefined` would reject every such order. The SDK cannot re-derive that
    // value, so it binds what it still can: the venue's exact 128-bit cloid WIDTH. Arbitrary
    // junk in `c` stays rejected before signing.
    (expectedCloid === undefined
      ? typeof order.c !== 'string' || !HYPERLIQUID_CLOID_PATTERN.test(order.c)
      : order.c !== expectedCloid) ||
    !sameOrderType(actualType, expectedType)
  ) {
    throw invalidHyperliquidFundingPlan(
      'Hyperliquid returned order does not match the caller intent',
    );
  }
  return { asset: expectedAsset, reduceOnly: expectedReduceOnly };
}

type HyperliquidSpotCollateral = { ledger: 'spot'; destinationDex: null };

function validateHyperliquidCollateralDescriptor(
  value: unknown,
  label: string,
): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw invalidExecutionBuild(`Hyperliquid ${label} is missing or invalid`, 'hyperliquid');
  }
  for (const key in value) {
    if (Object.hasOwn(value, key) && key !== 'ledger' && key !== 'destinationDex') {
      throw invalidExecutionBuild(
        `Hyperliquid ${label} contains an unsupported field`,
        'hyperliquid',
      );
    }
  }
  return value;
}

function hyperliquidSpotCollateral(built: ExecutionDTO): HyperliquidSpotCollateral {
  const response = validateHyperliquidCollateralDescriptor(
    built.collateral,
    'build collateral descriptor',
  );
  const unsigned = hyperliquidRecord(built.unsigned, 'unsigned order payload');
  const embedded = validateHyperliquidCollateralDescriptor(
    unsigned.collateral,
    'unsigned collateral descriptor',
  );
  if (
    response.ledger !== 'spot' ||
    response.destinationDex !== null ||
    embedded.ledger !== 'spot' ||
    embedded.destinationDex !== null
  ) {
    throw invalidExecutionBuild(
      'Hyperliquid HIP-4 collateral must remain in spot with no destination DEX',
      'hyperliquid',
    );
  }
  return { ledger: 'spot', destinationDex: null };
}

/** The hosted ack route marks a client-direct reference; the server refuses it in a batch. */
function isClientDirectAcknowledgment(order: ExecutionDTO): boolean {
  const artifact = order.submittedArtifact;
  return (
    artifact !== null &&
    typeof artifact === 'object' &&
    (artifact as Record<string, unknown>).source === 'client-direct'
  );
}

/** Exchange-style execution/account client over the isolated execution service.
 *  It uses `execBaseUrl`, not the reads API origin. The SDK never accepts raw
 *  private keys: `createOrder`/`cancelOrder` call your signer callback client-side. */
export class ExecClient {
  readonly #venuePrefixes = new Map<string, string>();

  constructor(private readonly http: HttpClient) {}

  /** GET /v1/exec/venues — armed venues from the isolated execution service.
   *  Accepts an API key with the `read` or `trade` scope. */
  async execListVenues(): Promise<ExecVenueCapability[]> {
    return (await this.http.request<ExecVenueCapability[]>('GET', '/v1/exec/venues')).data;
  }

  private path(venue: string, suffix: string): string {
    let prefix = this.#venuePrefixes.get(venue);
    if (prefix === undefined) {
      prefix = `/v1/exec/${encodeURIComponent(venue)}`;
      if (this.#venuePrefixes.size < 64) this.#venuePrefixes.set(venue, prefix);
    }
    return `${prefix}${suffix}`;
  }

  private async post<T extends object>(
    venue: string,
    suffix: string,
    body: unknown,
    key: string | undefined,
    extraHeaders?: Record<string, string>,
  ): Promise<T> {
    return this.postResult<T>(venue, suffix, body, key, extraHeaders);
  }

  private async postResult<T extends object>(
    venue: string,
    suffix: string,
    body: unknown,
    key: string | undefined,
    extraHeaders?: Record<string, string>,
    retryableTransportError = false,
  ): Promise<ExecResult<T>> {
    const headers: Record<string, string> =
      extraHeaders === undefined
        ? { 'idempotency-key': key ?? idempotencyKey() }
        : { 'idempotency-key': key ?? idempotencyKey(), ...extraHeaders };
    const response = await this.http.request<T>('POST', this.path(venue, suffix), {
      body,
      headers,
      ...(retryableTransportError ? { retryableTransportError: true } : {}),
    });
    return execResult(response.data, response.warnings);
  }

  /** Send one order write (build, submit, cancel, modify). `executionId` names the execution a
   *  caller must check when the response is lost; see execWriteError. */
  private async write<T extends object>(
    venue: string,
    suffix: string,
    body: unknown,
    key: ExecWriteKey,
    executionId: string | null,
    extraHeaders?: Record<string, string>,
  ): Promise<ExecResult<T>> {
    try {
      return await this.postResult<T>(
        venue,
        suffix,
        body,
        key.value,
        extraHeaders,
        key.callerSupplied && !key.sweep,
      );
    } catch (error) {
      const relays = suffix === '/orders/submit';
      throw execWriteError(error, { venue, executionId, key, relays });
    }
  }

  /** The build key must reach the service unchanged: replay lookup and the venue client order id
   *  (Hyperliquid's cloid) are both derived from it. */
  private async writeBuild(
    params: ExecOrderInput,
    key: ExecWriteKey,
  ): Promise<ExecBuildOrderResult> {
    const { venue, idempotencyKey: _key, ...body } = params;
    type Built = ExecutionDTO | ExecDryRunBuild | ExecDryRunGroupBuild;
    // A preview stores nothing, so a dropped connection stays retryable without auto-retrying.
    return params.dryRun === true
      ? this.postResult<Built>(venue, '/orders/build', body, key.value, undefined, true)
      : this.write<Built>(venue, '/orders/build', body, key, null);
  }

  private async writeSubmit(
    params: ExecSubmitOrderParams,
    key: ExecWriteKey,
  ): Promise<ExecutionDTO> {
    const { venue, idempotencyKey: _key, ...body } = params;
    return this.write<ExecutionDTO>(venue, '/orders/submit', body, key, params.executionId);
  }

  private async writeCancel(
    params: ExecCancelOrderParams,
    key: ExecWriteKey,
  ): Promise<ExecutionDTO> {
    const { venue, executionId, body = {} } = params;
    const suffix = `/orders/${encodeURIComponent(executionId)}/cancel`;
    return this.write<ExecutionDTO>(venue, suffix, body, key, executionId);
  }

  private async writeBatchCancel(
    params: ExecBatchCancelParams,
    key: ExecWriteKey,
  ): Promise<ExecutionDTO> {
    const { venue, executionIds } = params;
    return this.write<ExecutionDTO>(venue, '/orders/batch-cancel', { executionIds }, key, null);
  }

  /** Build an unsigned persisted execution, or a non-persisted preview when `dryRun` is true. */
  async buildOrder<P extends ExecOrderInput & { dryRun: true; orders: ExecMultiOrderLeg[] }>(
    params: P,
  ): Promise<ExecDryRunGroupBuildResult>;
  async buildOrder<P extends ExecOrderInput & { dryRun?: false; orders: ExecMultiOrderLeg[] }>(
    params: P,
  ): Promise<ExecOrderGroupResult>;
  async buildOrder<P extends ExecOrderInput & { dryRun: true; orders?: undefined }>(
    params: P,
  ): Promise<ExecDryRunBuildResult>;
  async buildOrder<P extends ExecOrderInput & { dryRun?: false; orders?: undefined }>(
    params: P,
  ): Promise<ExecExecutionResult>;
  async buildOrder<P extends ExecOrderInput>(params: P): Promise<ExecBuildOrderResult>;
  async buildOrder(params: ExecOrderInput): Promise<ExecBuildOrderResult> {
    return this.writeBuild(params, execOrderKey(params, 'buildOrder'));
  }

  /**
   * Check whether the builder accepts this market now without persisting an execution.
   * Typed server refusals are returned; transport failures still throw because no decision arrived.
   * @see https://docs.predictefy.com/guides/trading/#precheck-market-executability
   */
  async precheckOrder<P extends ExecOrderInput & { dryRun?: never }>(
    params: P,
  ): Promise<ExecPrecheckOrderResult> {
    try {
      // dryRun is forced here, so the result is a preview even when `orders` is present. The
      // overload set cannot prove that from a spread params object, hence the explicit narrow.
      const preview = (await this.buildOrder({ ...params, dryRun: true })) as
        | ExecDryRunBuildResult
        | ExecDryRunGroupBuildResult;
      return { ok: true, result: preview };
    } catch (error) {
      if (!(error instanceof PredictefyError) || error instanceof NetworkError) throw error;
      return { ok: false, refusal: error };
    }
  }

  /** POST /v1/exec/:venue/orders/submit — submits a client-signed artifact. */
  async submitOrder(params: ExecSubmitOrderParams): Promise<ExecutionDTO> {
    return this.writeSubmit(params, execWriteKey(params.idempotencyKey, 'submitOrder'));
  }

  /** Reserve stored notional before one caller-direct venue submission. */
  async reserveOrder(params: ExecReserveOrderParams): Promise<ExecReservationDTO> {
    const { venue, executionId, idempotencyKey: key, unsigned } = params;
    return this.post<ExecReservationDTO>(
      venue,
      `/orders/${encodeURIComponent(executionId)}/reserve`,
      unsigned === undefined ? {} : { unsigned },
      key ?? `reserve:${executionId}`,
    );
  }

  /** Record one caller-direct venue receipt without relaying the order through Predictefy. */
  async ackOrder(params: ExecAckOrderParams): Promise<ExecutionDTO> {
    const { venue, executionId, idempotencyKey: key, reservationToken, ...body } = params;
    return this.post<ExecutionDTO>(
      venue,
      `/orders/${encodeURIComponent(executionId)}/ack`,
      body,
      key ?? `ack:${executionId}`,
      reservationToken === undefined ? undefined : { 'x-reservation-token': reservationToken },
    );
  }

  /** Build a CLOB order, sign its complete EIP-712 envelope locally, then submit it.
   *  Build warnings remain on the result; the signer still receives only `unsigned`.
   *  Venue credentials are forwarded only in this call and are never retained. */
  async buildSignSubmit(
    params: ExecClobSignSubmitParams,
    signer: ClobTypedDataSigner,
    confirm: ExecArtifactConfirmer,
    submitFields: ExecClobSubmitFields = {},
  ): Promise<ExecExecutionResult> {
    assertStructuralSigningVenue(params.venue);
    const key = execOrderKey(params, 'buildSignSubmit');
    const result = await this.writeBuild(params, key);
    const built = persistedBuildData(result, params.venue);
    // A replayed build that already progressed is returned as is: never sign or submit it again.
    if (built.status !== 'built') return execResult(built, result.warnings);
    assertStructuralSigningVenue(built.venue);
    // The submit goes to `built.venue` with the caller's venue credentials, as in createOrder.
    if (built.venue !== params.venue) {
      throw invalidExecutionBuild(
        'Execution build venue does not match the requested venue',
        params.venue,
      );
    }
    // Intent comes from the CALLER's own params, never from the artifact being checked.
    // PRED signs with the EOA controlling its Safe; every other venue signs as `owner`.
    const digest = executionArtifactDigest(built);
    const confirmed = await confirm({ execution: built, digest });
    if (typeof confirmed !== 'string' || confirmed.toLowerCase() !== digest.toLowerCase()) {
      throw new ValidationError({
        status: 400,
        code: 'EXEC_ARTIFACT_NOT_CONFIRMED',
        message: 'the caller did not confirm the exact unsigned execution digest',
        retryable: false,
        exchange: params.venue,
      });
    }
    const { signature } = await signClobOrder(built.unsigned, signer, {
      venue: params.venue,
      owner: params.signer ?? params.owner,
      isBuy: params.isBuy,
      ...(params.funder === undefined ? {} : { funder: params.funder }),
    });
    return execResult(
      await this.writeSubmit(
        {
          ...submitFields,
          venue: built.venue,
          executionId: built.executionId,
          signature,
          owner: params.owner,
        },
        key,
      ),
      result.warnings,
    );
  }

  /**
   * Build, validate and sign, then submit an order. Hyperliquid HIP-4 auto-funding defaults on, but
   * its spot source and destination match, so the SDK validates the collateral descriptor and
   * returns a typed no-op without reading a balance or signing a transfer. Build warnings remain
   * on the result; the signer still receives only `unsigned`.
   *
   * Pass an `idempotencyKey` you have stored before the call. Build and submit both use it, so
   * repeating the same call after a lost response resumes that one execution. Without it, a lost
   * response throws ExecutionOutcomeUnknownError with `retryable: false`.
   */
  async createOrder<P extends ExecOrderInput & { dryRun: true }>(
    params: P,
    signer: ExecSigner,
    options?: ExecCreateOrderOptions,
  ): Promise<ExecDryRunBuildResult>;
  async createOrder<P extends ExecOrderInput & { dryRun?: false }>(
    params: P,
    signer: ExecSigner,
    options?: ExecCreateOrderOptions,
  ): Promise<ExecExecutionResult>;
  async createOrder<P extends ExecOrderInput>(
    params: P,
    signer: ExecSigner,
    options?: ExecCreateOrderOptions,
  ): Promise<ExecCreateOrderResult>;
  async createOrder(
    params: ExecBuildOrderParams,
    signer: ExecSigner,
    options: ExecCreateOrderOptions = {},
  ): Promise<ExecCreateOrderResult> {
    const key = execOrderKey(params, 'createOrder');
    const result = await this.writeBuild(params, key);
    if (result.dryRun === true) return result;
    const built = result;
    // Idempotent build replay: only a fresh `built` row may be signed, funded, or submitted.
    if (built.status !== 'built') return result;
    if (built.venue !== params.venue) {
      throw invalidExecutionBuild(
        'Execution build venue does not match the requested venue',
        params.venue,
      );
    }
    // A multi-order action is signed ONCE and submitted through its leader. This convenience
    // path validates a single-order artifact, so it names the supported route instead of
    // rejecting the ladder with a misleading funding error.
    if (built.groupId !== undefined) {
      throw invalidExecutionBuild(
        'Hyperliquid multi-order builds use buildOrder, then submitOrder with the leader execution',
        params.venue,
      );
    }
    let funding: ExecutionDTO['funding'];
    if (built.venue === 'hyperliquid') {
      const order = validatedHyperliquidOrder(built.unsigned, params);
      if (order.asset >= HYPERLIQUID_OUTCOME_ASSET_BASE) {
        const collateral = hyperliquidSpotCollateral(built);
        if (options.autoFund !== false && !order.reduceOnly) {
          funding = {
            status: 'not_required',
            reason: 'collateral_destination_matches_source',
            collateral,
          };
        }
      }
    }
    const signed = await signer(built.unsigned);

    const submitted = await this.writeSubmit(
      // Signer payload rides first so it can never override the validated venue or executionId.
      { ...signedBody(signed), venue: built.venue, executionId: built.executionId },
      key,
    );
    return execResult(funding ? { ...submitted, funding } : submitted, result.warnings);
  }

  /** Build an unsigned cancel intent for an existing execution. */
  async buildCancel(params: ExecCancelOrderParams): Promise<ExecutionDTO> {
    return this.writeCancel(params, execWriteKey(params.idempotencyKey, 'buildCancel'));
  }

  /** Build ONE unsigned batch-cancel intent for 1-20 owned executions. Submit the returned
   *  execution with `submitOrder` and the caller's own transient venue credentials. */
  async buildBatchCancel(params: ExecBatchCancelParams): Promise<ExecutionDTO> {
    return this.writeBatchCancel(params, execWriteKey(params.idempotencyKey, 'buildBatchCancel'));
  }

  /** Build, client-sign, then submit a cancel intent for an existing execution. */
  async cancelOrder(params: ExecCancelOrderParams, signer: ExecSigner): Promise<ExecutionDTO> {
    const key = execWriteKey(params.idempotencyKey, 'cancelOrder');
    const built = await this.writeCancel(params, key);
    // A replayed build that already progressed is returned as is: never sign or submit it again.
    if (!needsSubmit(built, 'cancel', params.venue, 'cancelOrder')) return built;
    const signed = await signer(built.unsigned);
    return this.writeSubmit(
      // Signer payload rides first so it can never override the validated venue or executionId.
      { ...signedBody(signed), venue: built.venue, executionId: built.executionId },
      key,
    );
  }

  /** One page of open orders for a cancel sweep. Once the sweep has sent a cancel (`wrote`), a
   *  failed read must not invite a repeat, because a new sweep could cancel orders placed since. */
  private async sweepPage(params: ExecListParams, wrote: boolean): Promise<PageOf<ExecutionDTO>> {
    try {
      return await this.fetchOpenOrders(params);
    } catch (error) {
      if (!wrote) throw error;
      const key: ExecWriteKey = { value: '', callerSupplied: false, sweep: true };
      throw execWriteError(error, { venue: params.venue, executionId: null, key, sent: false });
    }
  }

  /** Cancel every open Limitless order Predictefy tracks for you in one market. Only your own
   *  open orders in that market are canceled; orders in other markets, and other accounts'
   *  orders, are never touched.
   *
   *  The helper pages the caller's own open executions, groups them by the bound owner wallet,
   *  builds batch-cancel intents of at most 20 per wallet, and submits each intent through the
   *  normal execution lifecycle (build, then submit). One batch is ONE delegated identity, so a
   *  mixed-wallet batch would be refused by the server; grouping keeps every intent valid.
   *  Idempotency, billing, ownership and audit are the shared single-cancel machinery; no server
   *  route exists, and Limitless cancel intents need no client signature. Available only when the
   *  deployment enables Limitless order types: the shared batch-cancel route answers 501 while
   *  the lane has no batch verb.
   *
   *  A failed cancel is never `retryable`: a repeat reads your open orders again and could cancel
   *  orders placed since. List your open orders first. */
  async cancelAllOrders(params: ExecCancelAllLimitlessOrdersParams): Promise<ExecutionDTO[]> {
    const marketSlug = params.marketSlug?.trim();
    if (!marketSlug) {
      throw new ValidationError({
        status: 400,
        code: 'INVALID_MARKET_SLUG',
        message: 'cancelAllOrders requires a non-empty Limitless marketSlug',
        retryable: false,
      });
    }
    optionalSweepKey(
      (params as { idempotencyKey?: unknown }).idempotencyKey,
      'cancelAllOrders',
      'cancel-all',
    );
    const cancelled: ExecutionDTO[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await this.sweepPage(
        { venue: params.venue, cursor, limit: params.pageLimit ?? 200 },
        cancelled.length > 0,
      );
      // Group by the stored owner BEFORE chunking: the lane refuses one batch that mixes wallets
      // or profiles, so a naive 20-item chunk could make the first intent fail and stop the rest.
      const groups = new Map<string, string[]>();
      for (const order of page) {
        if (
          order.intent !== 'order' ||
          // Must match the server OPEN_STATUSES: a partly_filled order still has a live remainder.
          (order.status !== 'submitted' &&
            order.status !== 'acked' &&
            order.status !== 'partly_filled') ||
          limitlessMarketSlug(order.unsigned) !== marketSlug
        ) {
          continue;
        }
        const key = limitlessOwner(order.unsigned) ?? '';
        let ids = groups.get(key);
        if (ids === undefined) {
          ids = [];
          groups.set(key, ids);
        }
        ids.push(order.executionId);
      }
      for (const ids of groups.values()) {
        for (let index = 0; index < ids.length; index += 20) {
          const chunk = ids.slice(index, index + 20);
          const buildKey = `cancel-all:${marketSlug}:${batchCancelKeyDigest(params.venue, marketSlug, chunk)}`;
          const built = await this.writeBatchCancel(
            { venue: params.venue, executionIds: chunk },
            { value: buildKey, callerSupplied: false, sweep: true },
          );
          if (!needsSubmit(built, 'cancel', params.venue, 'cancelAllOrders')) {
            cancelled.push(built);
            continue;
          }
          cancelled.push(
            await this.writeSubmit(
              { venue: params.venue, executionId: built.executionId },
              { value: `${buildKey}:submit`, callerSupplied: false, sweep: true },
            ),
          );
        }
      }
      recordCursor(seen, page.nextCursor);
      cursor = page.nextCursor;
    } while (cursor);
    return cancelled;
  }

  /**
   * Cancel every open order you own in one market, on any venue whose batch cancel is enabled.
   * Reads your open orders page by page, sends batch-cancel requests of at most 20, and attaches
   * your `submit` fields to each request (Polymarket: owner and CLOB credentials). Client-direct
   * acknowledgments and orders with no venue order id are skipped; a venue without batch cancel
   * answers 501. A missing or blank `marketId` throws before any request is sent; use
   * {@link cancelOpenOrders} to sweep every market on purpose.
   *
   * A failed cancel is never `retryable`, even with your own `idempotencyKey`: a repeat reads your
   * open orders again and could cancel orders placed since. List your open orders first.
   */
  async cancelOrdersByMarket(
    params: ExecCancelOrdersByMarketParams,
  ): Promise<ExecBatchCancelResult> {
    // Runtime guard for untyped callers: without a market filter the sweep covers the venue.
    const marketId: unknown = params?.marketId;
    if (typeof marketId !== 'string' || marketId.trim() === '') {
      throw new ValidationError({
        status: 400,
        code: 'INVALID_MARKET_ID',
        message: 'cancelOrdersByMarket requires a non-empty marketId',
        retryable: false,
      });
    }
    const idempotencyKey =
      params.idempotencyKey === undefined || params.idempotencyKey === null
        ? undefined
        : optionalSweepKey(params.idempotencyKey, 'cancelOrdersByMarket', 'cancel-open');
    return this.cancelOpenOrders({ ...params, marketId, idempotencyKey });
  }

  /**
   * Cancel every open order you own at one venue, on any venue whose batch cancel is enabled.
   * Same paging, batching, skip and retry rules as {@link cancelOrdersByMarket}, with no market
   * filter.
   * This never calls a venue-wide cancel endpoint, so orders outside Predictefy are untouched.
   */
  async cancelOpenOrders(params: ExecCancelOpenOrdersParams): Promise<ExecBatchCancelResult> {
    const baseKey = optionalSweepKey(params.idempotencyKey, 'cancelOpenOrders', 'cancel-open');
    const batches: ExecutionDTO[] = [];
    const skipped: string[] = [];
    let batchIndex = 0;
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await this.sweepPage(
        { venue: params.venue, cursor, limit: params.limit ?? 100 },
        batches.length > 0,
      );
      const eligibleIds: string[] = [];
      for (const order of page) {
        if (params.marketId !== undefined && order.marketId !== params.marketId) continue;
        // A client-direct ack cannot prove venue ownership (two accounts may share one owner), so
        // the server refuses it in a batch. Skip it here rather than fail the whole sweep.
        // A redeem row is acked with a transaction hash and a modify or cancel row carries a
        // venue id, so only the intent filter keeps them out of a batch build, which refuses a
        // non-order artifact after earlier batches were already built and charged.
        if (
          order.intent !== 'order' ||
          isClientDirectAcknowledgment(order) ||
          order.venueRef === null
        ) {
          skipped.push(order.executionId);
          continue;
        }
        eligibleIds.push(order.executionId);
      }
      for (let index = 0; index < eligibleIds.length; index += 20) {
        const executionIds = eligibleIds.slice(index, index + 20);
        batchIndex += 1;
        const digest = batchCancelKeyDigest(params.venue, params.marketId ?? null, executionIds);
        const key: ExecWriteKey = {
          value: `${baseKey}:${batchIndex}:${digest}`,
          callerSupplied: false,
          sweep: true,
        };
        const built = await this.writeBatchCancel({ venue: params.venue, executionIds }, key);
        // A replayed build that already progressed is kept as is: never submit it again.
        if (!needsSubmit(built, 'cancel', params.venue, 'cancelOpenOrders')) {
          batches.push(built);
          continue;
        }
        batches.push(
          await this.writeSubmit(
            // Submit fields ride FIRST: the batch's own execution is pinned after them, and
            // writeSubmit drops a stray key, so `submit` can never redirect or re-key this POST.
            { ...params.submit, venue: params.venue, executionId: built.executionId },
            key,
          ),
        );
      }
      recordCursor(seen, page.nextCursor);
      cursor = page.nextCursor;
    } while (cursor);
    return { batches, skipped };
  }

  /** Build, client-sign, then submit a Hyperliquid modify intent for a resting execution. */
  async modifyOrder(params: ExecModifyOrderParams, signer: ExecSigner): Promise<ExecutionDTO> {
    const { venue, executionId, idempotencyKey: callerKey, ...body } = params;
    const key = execWriteKey(callerKey, 'modifyOrder');
    const built = await this.write<ExecutionDTO>(
      venue,
      `/orders/${encodeURIComponent(executionId)}/modify`,
      body,
      key,
      executionId,
    );
    // A replayed build that already progressed is returned as is: never sign or submit it again.
    if (!needsSubmit(built, 'modify', venue, 'modifyOrder')) return built;
    const signed = await signer(built.unsigned);
    return this.writeSubmit(
      // Signer payload rides first so it can never override the validated venue or executionId.
      { ...signedBody(signed), venue: built.venue, executionId: built.executionId },
      key,
    );
  }

  /** GET /v1/exec/:venue/orders/:executionId — one execution plus any fills. */
  async fetchOrder(params: ExecFetchOrderParams): Promise<ExecutionDTO> {
    return (
      await this.http.request<ExecutionDTO>(
        'GET',
        this.path(params.venue, `/orders/${encodeURIComponent(params.executionId)}`),
      )
    ).data;
  }

  /** Read venue status with the caller's transient credential because the server never stores it. */
  async refreshOrderStatus(params: ExecRefreshOrderStatusParams): Promise<ExecutionDTO> {
    const { venue, executionId, ...body } = params;
    return (
      await this.http.request<ExecutionDTO>(
        'POST',
        this.path(venue, `/orders/${encodeURIComponent(executionId)}/refresh`),
        { body },
      )
    ).data;
  }

  /**
   * GET /v1/exec/:venue/orders/:executionId/caller-auth-request.
   * Returns the exact method, path and body the caller must authenticate itself. Core never
   * receives the private key. A venue without a caller-signed path answers 501.
   */
  async callerAuthRequest(params: {
    venue: string;
    executionId: string;
    purpose?: 'submit' | 'refresh';
    /** Echoed in the described body so it matches the submit Core will relay. */
    subaccount?: number;
  }): Promise<ExecCallerAuthRequest> {
    let query: { purpose?: 'submit' | 'refresh'; subaccount?: number } | undefined;
    if (params.purpose !== undefined || params.subaccount !== undefined) {
      query = {};
      if (params.purpose !== undefined) query.purpose = params.purpose;
      if (params.subaccount !== undefined) query.subaccount = params.subaccount;
    }
    return (
      await this.http.request<ExecCallerAuthRequest>(
        'GET',
        this.path(
          params.venue,
          `/orders/${encodeURIComponent(params.executionId)}/caller-auth-request`,
        ),
        query === undefined ? undefined : { query },
      )
    ).data;
  }

  /**
   * Submit a built Kalshi order with a caller-signed request. The caller's WebCrypto key signs
   * the exact method/path returned by Core; the private key never leaves this process. Core
   * forwards the three KALSHI-ACCESS-* headers unchanged and accepts no key in the body.
   * The key may be non-extractable: only `subtle.sign` is used.
   */
  async submitKalshiCallerSigned(
    params: ExecKalshiCallerSignedSubmitParams,
  ): Promise<ExecutionDTO> {
    return this.writeKalshiSubmit(
      params,
      execWriteKey(params.idempotencyKey, 'submitKalshiCallerSigned'),
    );
  }

  /** Read the request the caller must sign for `purpose: 'submit'`. Nothing is sent to the venue
   *  yet, but a call without its own key still must not invite a repeat. */
  private async submitAuthRequest(
    params: { venue: string; executionId: string; subaccount?: number },
    key: ExecWriteKey,
  ): Promise<ExecCallerAuthRequest> {
    const { venue, executionId } = params;
    try {
      return await this.callerAuthRequest({ ...params, purpose: 'submit' });
    } catch (error) {
      throw execWriteError(error, { venue, executionId, key, sent: false });
    }
  }

  private async writeKalshiSubmit(
    params: ExecKalshiCallerSignedSubmitParams,
    key: ExecWriteKey,
  ): Promise<ExecutionDTO> {
    const { venue, executionId, apiKeyId, privateKey, subaccount } = params;
    const request = await this.submitAuthRequest({ venue, executionId, subaccount }, key);
    const headers = await signKalshiCallerRequest({
      apiKeyId,
      privateKey,
      method: request.method,
      path: request.path,
    });
    return this.write<ExecutionDTO>(
      venue,
      '/orders/submit',
      { executionId, ...(subaccount === undefined ? {} : { subaccount }) },
      key,
      executionId,
      headers,
    );
  }

  /**
   * Read Kalshi order truth with a caller-signed GET. The caller signs the exact status path
   * Core returns; the body stays empty because the execution is named by the URL.
   */
  async refreshKalshiCallerSigned(params: ExecKalshiCallerSignedParams): Promise<ExecutionDTO> {
    const { venue, executionId, apiKeyId, privateKey } = params;
    const request = await this.callerAuthRequest({ venue, executionId, purpose: 'refresh' });
    const headers = await signKalshiCallerRequest({
      apiKeyId,
      privateKey,
      method: request.method,
      path: request.path,
    });
    return (
      await this.http.request<ExecutionDTO>(
        'POST',
        this.path(venue, `/orders/${encodeURIComponent(executionId)}/refresh`),
        { body: {}, headers },
      )
    ).data;
  }

  /**
   * Cancel one owned Kalshi execution with caller-signed requests. Builds the bounded cancel
   * intent first, then signs and submits it; the private key never reaches Core.
   */
  async cancelKalshiCallerSigned(
    params: ExecKalshiCallerSignedCancelParams,
  ): Promise<ExecutionDTO> {
    const { venue, executionId, apiKeyId, privateKey } = params;
    // One key covers build and submit, so a lost submit reports the key that resumes this cancel.
    const key = execWriteKey(params.idempotencyKey, 'cancelKalshiCallerSigned');
    const cancel = await this.writeCancel({ venue, executionId }, key);
    // A replayed build that already progressed is returned as is: never sign or submit it again.
    if (!needsSubmit(cancel, 'cancel', venue, 'cancelKalshiCallerSigned')) return cancel;
    return this.writeKalshiSubmit(
      { venue, executionId: cancel.executionId, apiKeyId, privateKey },
      key,
    );
  }

  /** Sign one Novig V3 request from the exact instructions Core returned. The private key never
   *  leaves this process, and the signer hashes the exact bodyString Core will relay. */
  private async signNovigRequest(
    request: ExecCallerAuthRequest,
    params: ExecNovigCallerSignedParams,
  ): Promise<Record<string, string>> {
    return signNovigCallerRequest({
      keyId: params.keyId,
      privateKey: params.privateKey,
      method: request.method,
      path: request.path,
      canonicalQuery: request.canonicalQuery ?? '',
      ...(request.bodyString === undefined ? {} : { bodyString: request.bodyString }),
      ...(request.bodySha256 === undefined ? {} : { bodySha256: request.bodySha256 }),
    });
  }

  /**
   * Submit a built Novig V3 order with a caller-signed request. Core never receives the key:
   * the SDK signs the exact method, path, query and body bytes Core returned, then sends the
   * three Novig-* headers plus the same bodyString for Core's byte-for-byte check.
   */
  async submitNovigCallerSigned(params: ExecNovigCallerSignedSubmitParams): Promise<ExecutionDTO> {
    return this.writeNovigSubmit(
      params,
      execWriteKey(params.idempotencyKey, 'submitNovigCallerSigned'),
    );
  }

  private async writeNovigSubmit(
    params: ExecNovigCallerSignedSubmitParams,
    key: ExecWriteKey,
  ): Promise<ExecutionDTO> {
    const { venue, executionId } = params;
    const request = await this.submitAuthRequest({ venue, executionId }, key);
    const headers = await this.signNovigRequest(request, params);
    return this.write<ExecutionDTO>(
      venue,
      '/orders/submit',
      {
        executionId,
        ...(request.bodyString === undefined ? {} : { bodyString: request.bodyString }),
      },
      key,
      executionId,
      headers,
    );
  }

  /** Read Novig V3 order truth with a caller-signed GET. The body stays empty. */
  async refreshNovigCallerSigned(params: ExecNovigCallerSignedParams): Promise<ExecutionDTO> {
    const { venue, executionId } = params;
    const request = await this.callerAuthRequest({ venue, executionId, purpose: 'refresh' });
    const headers = await this.signNovigRequest(request, params);
    return (
      await this.http.request<ExecutionDTO>(
        'POST',
        this.path(venue, `/orders/${encodeURIComponent(executionId)}/refresh`),
        { body: {}, headers },
      )
    ).data;
  }

  /** Cancel one owned Novig V3 execution, then sign its bodyless DELETE. */
  async cancelNovigCallerSigned(params: ExecNovigCallerSignedCancelParams): Promise<ExecutionDTO> {
    const { venue, executionId, keyId, privateKey } = params;
    const key = execWriteKey(params.idempotencyKey, 'cancelNovigCallerSigned');
    const cancel = await this.writeCancel({ venue, executionId }, key);
    // A replayed build that already progressed is returned as is: never sign or submit it again.
    if (!needsSubmit(cancel, 'cancel', venue, 'cancelNovigCallerSigned')) return cancel;
    return this.writeNovigSubmit(
      { venue, executionId: cancel.executionId, keyId, privateKey },
      key,
    );
  }

  /** Cancel 1-20 owned Novig V3 executions with one signed DELETE /v3/orders/batch. */
  async cancelNovigBatchCallerSigned(
    params: ExecNovigCallerSignedBatchCancelParams,
  ): Promise<ExecutionDTO> {
    const { venue, executionIds, keyId, privateKey } = params;
    const key = execWriteKey(params.idempotencyKey, 'cancelNovigBatchCallerSigned');
    const cancel = await this.writeBatchCancel({ venue, executionIds }, key);
    // A replayed build that already progressed is returned as is: never sign or submit it again.
    if (!needsSubmit(cancel, 'cancel', venue, 'cancelNovigBatchCallerSigned')) return cancel;
    return this.writeNovigSubmit(
      { venue, executionId: cancel.executionId, keyId, privateKey },
      key,
    );
  }

  private async fetchOrders(
    params: ExecListParams,
    status: 'open' | 'closed' | 'all',
  ): Promise<PageOf<ExecutionDTO>> {
    return unwrapList(
      await this.http.request<ExecutionDTO[]>('GET', this.path(params.venue, '/orders'), {
        query: {
          status,
          cursor: params.cursor,
          limit: params.limit,
          endUserRef: params.endUserRef,
        },
      }),
    );
  }

  /** GET /v1/exec/:venue/orders?status=open. */
  fetchOpenOrders(params: ExecListParams): Promise<PageOf<ExecutionDTO>> {
    return this.fetchOrders(params, 'open');
  }

  /** GET /v1/exec/:venue/orders?status=closed. */
  fetchClosedOrders(params: ExecListParams): Promise<PageOf<ExecutionDTO>> {
    return this.fetchOrders(params, 'closed');
  }

  /** GET /v1/exec/:venue/orders?status=all. */
  fetchAllOrders(params: ExecListParams): Promise<PageOf<ExecutionDTO>> {
    return this.fetchOrders(params, 'all');
  }

  /** GET /v1/exec/:venue/trades — this account's fills. */
  async fetchMyTrades(params: ExecListParams): Promise<PageOf<ExecTrade>> {
    return unwrapList(
      await this.http.request<ExecTrade[]>('GET', this.path(params.venue, '/trades'), {
        query: { cursor: params.cursor, limit: params.limit },
      }),
    );
  }

  /** Native or derived positions via GET; caller credentials select a transient POST read. */
  async fetchPositions(params: ExecAccountReadParams): Promise<PageOf<ExecPosition>> {
    return unwrapList(
      await this.http.request<ExecPosition[]>(
        params.credentials === undefined ? 'GET' : 'POST',
        this.path(params.venue, '/positions'),
        params.credentials === undefined ? undefined : { body: params.credentials },
      ),
    );
  }

  /** Native balance via GET or credentialed POST; unsupported paths throw NotSupportedError. */
  async fetchBalance(params: ExecAccountReadParams): Promise<unknown> {
    return (
      await this.http.request<unknown>(
        params.credentials === undefined ? 'GET' : 'POST',
        this.path(params.venue, '/balance'),
        params.credentials === undefined ? undefined : { body: params.credentials },
      )
    ).data;
  }

  // ── Conditional (take-profit / stop-loss) orders ──────────────────────────────
  // Arm a trigger rule on an already-BUILT execution, then let Predictefy watch the book.
  // `conditional` is a reserved venue slug, so the venue-path helper above builds the whole
  // family's paths. Live BY PLAN since 2026-09-11 (Pro and above; the beta allowlist was
  // emptied), so a plan below Pro gets 403 PLAN_REQUIRED and 404 ROUTE_NOT_FOUND is now only
  // the service switch. Automatic firing remains off: a hosted order arms and triggers,
  // and nothing fires it automatically.

  /** POST /v1/exec/:venue/orders/:executionId/arm — attach a trigger to a built execution.
   *  `idempotencyKey` is REQUIRED and is never minted here: a fresh key per retry would arm a
   *  SECOND conditional on the same execution, so reuse the SAME key when you retry. */
  async armConditionalOrder(params: ExecArmConditionalParams): Promise<ConditionalOrder> {
    const { venue, executionId, idempotencyKey: rawKey, ...body } = params;
    // Checked here, not in post(): post() DEFAULTS a missing key, so a JS caller who omitted
    // one would silently arm a second conditional on retry.
    const key = requireIdempotencyKey(rawKey, 'armConditionalOrder');
    return this.post<ConditionalOrder>(
      venue,
      `/orders/${encodeURIComponent(executionId)}/arm`,
      body,
      key,
    );
  }

  /** GET /v1/exec/conditional — your conditional orders across every venue, newest first.
   *  `fireMode` is filtered server-side where supported and locally otherwise, so a narrowed
   *  page can be SHORT of `limit` while its cursor still pages you forward. */
  async listConditionalOrders(
    params: ConditionalListParams = {},
  ): Promise<PageOf<ConditionalOrder>> {
    const { status, fireMode, signal, ...rest } = params;
    const query = {
      ...rest,
      fireMode,
      status: Array.isArray(status) ? status.join(',') : status,
    };
    const response = await this.http.request<ConditionalOrder[], ConditionalListMeta>(
      'GET',
      '/v1/exec/conditional',
      signal === undefined ? { query } : { query, signal },
    );
    // Narrowed here as well: a server that does not yet honor the query parameter returns
    // every mode, and a caller who ASKED for one mode must never be handed another.
    if (!Array.isArray(response.data)) throw invalidResponseError();
    if (response.meta !== undefined && !isPlainObject(response.meta)) throw invalidResponseError();
    const rows = response.data;
    const page = (
      fireMode === undefined ? rows : rows.filter((order) => order.fireMode === fireMode)
    ) as PageOf<ConditionalOrder>;
    // What the SERVER sent, so a caller can see that narrowing shortened this page — and
    // that an EMPTY narrowed page is not the end of the window, only its cursor says that.
    page.meta = { ...response.meta, rawCount: rows.length };
    // The cursor rides inside `meta` here, not top-level, so unwrapList would leave it unset.
    // A null cursor is DROPPED so `if (page.nextCursor)` reads like every other paged verb.
    const nextCursor = optionalCursor(response.meta?.nextCursor, 'meta.nextCursor');
    if (nextCursor !== undefined) page.nextCursor = nextCursor;
    return page;
  }

  /** GET /v1/exec/conditional/:id — one order plus the `events` trail that says why it fired. */
  async getConditionalOrder(conditionalId: string): Promise<ConditionalOrder> {
    return (
      await this.http.request<ConditionalOrder>(
        'GET',
        `/v1/exec/conditional/${encodeURIComponent(conditionalId)}`,
      )
    ).data;
  }

  /** POST /v1/exec/conditional/:id/cancel — armed → canceled, erasing any stored artifact.
   *  Cancelling an already-canceled order is a no-op success, so the key defaults to a STABLE
   *  per-order value rather than a fresh uuid. */
  async cancelConditionalOrder(
    conditionalId: string,
    params: ConditionalCancelParams = {},
  ): Promise<ConditionalOrder> {
    return this.post<ConditionalOrder>(
      'conditional',
      `/${encodeURIComponent(conditionalId)}/cancel`,
      {},
      params.idempotencyKey ?? `cancel-conditional:${conditionalId}`,
    );
  }

  /** POST /v1/exec/conditional/:id/report — CLIENT mode: close a triggered order yourself, either
   *  by linking the execution your own submit became (`outcome: 'fired'`, the default) or by
   *  saying the venue never accepted it (`outcome: 'not_submitted'`, which settles it
   *  `fire_failed`). Only a triggered order accepts a report. This is the way out of an order
   *  cancel refuses because a reservation was taken for its execution. */
  async reportConditionalOrder(
    conditionalId: string,
    params: ConditionalReportParams = {},
  ): Promise<ConditionalOrder> {
    const { idempotencyKey: key, ...body } = params;
    return this.post<ConditionalOrder>(
      'conditional',
      `/${encodeURIComponent(conditionalId)}/report`,
      body,
      key ?? `report-conditional:${conditionalId}`,
    );
  }

  /** The CLIENT-mode fire loop: poll for triggered CLIENT-mode orders and hand each to `onTriggered`
   *  exactly once, then submit it yourself and call reportConditionalOrder. Dedupe is in memory
   *  and lives as long as this call, so a restarted loop sees still-triggered orders again.
   *  Every poll walks all pages; `maxPages` bounds one poll's walk and the next poll RESUMES
   *  where it stopped. A FAILED poll goes to `onError` and is retried on the next tick rather
   *  than ending the loop.
   *  Resolves when `signal` aborts, and runs forever without one; a throw from `onTriggered`
   *  propagates and ends the loop. An abort stops the batch AT ONCE: no callback runs after it. */
  async serveConditional(options: ServeConditionalOptions): Promise<void> {
    const { onTriggered, onError, pollMs = 2000, maxPages = 20, signal } = options;
    assertPollOptions(pollMs, maxPages);
    const served = new Set<string>();
    // Read the flag through a call so each check sees the CURRENT value: a narrowed
    // `signal.aborted` would be frozen at its first observed value across the awaits.
    const stopped = (): boolean => signal?.aborted === true;
    // Carried BETWEEN polls: `maxPages` is a safety bound, not a horizon, so a walk it cut
    // short continues from here on the next tick. Without that, a trigger deeper than
    // maxPages pages would sit behind a full bound of already-served ids forever.
    const seen = new Set<string>();
    let resume: string | undefined;
    while (!stopped()) {
      // Each poll walks the window, newest page first (or onward from where the bound stopped
      // the last one), so an older trigger is reached instead of starved behind served ids.
      if (resume === undefined) seen.clear();
      let cursor = resume;
      resume = undefined;
      for (let pages = 0; pages < maxPages; pages++) {
        // Checked before every FETCH too: a callback that stopped us on the previous page's
        // last order leaves the batch check below with nothing to look at, and a stopped loop
        // must not put another request on the wire.
        if (stopped()) return;
        let page: PageOf<ConditionalOrder>;
        try {
          const listParams: ConditionalListParams = {
            status: 'triggered',
            fireMode: 'client',
          };
          if (signal !== undefined) listParams.signal = signal;
          if (cursor !== undefined) listParams.cursor = cursor;
          page = await this.listConditionalOrders(listParams);
        } catch (error) {
          // A stop that cancelled the request (or cut its backoff short) is the caller's own
          // doing, not a poll failure worth reporting.
          if (stopped()) return;
          // A lost poll must NOT end the loop: report it and retry on the next tick with the
          // dedupe intact. Only the LIST call is caught here — a throw from onTriggered is
          // the caller's own error and still propagates.
          await onError?.(error);
          break;
        }
        for (const order of page) {
          // Re-checked BEFORE every callback: a stop can land while the list call is in flight,
          // and a callback can stop us mid-batch. Shutdown must never start another submission.
          if (stopped()) return;
          // Filtered again here so an older server without the query filter still behaves: a
          // hosted order is Predictefy's to fire, and the caller's report would be rejected.
          if (order.fireMode !== 'client') continue;
          if (served.has(order.id)) continue;
          served.add(order.id);
          await onTriggered(order);
        }
        // Paging is decided by the SERVER's cursor alone: local fireMode narrowing can empty
        // a page whose continuation cursor is still good, and stopping there would restart at
        // page one every poll and never reach the client order behind it.
        if (page.nextCursor === undefined) break; // window exhausted
        if (stopped()) return;
        try {
          recordCursor(seen, page.nextCursor);
        } catch (error) {
          await onError?.(error);
          break;
        }
        cursor = page.nextCursor;
        // Out of pages with the window unfinished: hand this cursor to the next poll. A
        // FAILED page leaves it unset instead, so a bad cursor cannot pin the loop deep in
        // the window — that poll simply restarts at page one.
        if (pages + 1 === maxPages) resume = cursor;
      }
      if (stopped()) return;
      await sleepUntilAborted(pollMs, signal);
    }
  }
}

/** #12: a timer turns NaN, zero or an over-long delay into 1 ms, so the loop would hammer the
 *  API. A NaN or zero `maxPages` would never fetch, so no trigger would ever fire. */
function assertPollOptions(pollMs: number, maxPages: number): void {
  const pollOk = Number.isFinite(pollMs) && pollMs >= 1 && pollMs <= MAX_TIMER_MS;
  const pagesOk = maxPages === Infinity || (Number.isInteger(maxPages) && maxPages >= 1);
  if (pollOk && pagesOk) return;
  throw new ValidationError({
    status: 400,
    code: 'INVALID_POLL_OPTION',
    message: pollOk
      ? 'serveConditional maxPages must be a positive whole number'
      : `serveConditional pollMs must be a number of milliseconds in 1..${MAX_TIMER_MS}`,
    retryable: false,
  });
}

/** All normalized verbs for one exchange (`router` is served narrowed — see RouterClient). */
export class ExchangeClient {
  private readonly apiPrefix: string;
  private readonly traderPrefix: string;

  constructor(
    private readonly http: HttpClient,
    /** The path segment: a venue id or 'router'. */
    readonly name: string,
  ) {
    const encoded = encodeURIComponent(name);
    this.apiPrefix = `/api/${encoded}/`;
    this.traderPrefix = `/v1/traders/${encoded}`;
  }

  private path(verb: string): string {
    return `${this.apiPrefix}${verb}`;
  }

  private traderPath(suffix: string): string {
    return `${this.traderPrefix}${suffix}`;
  }

  /** GET /api/{exchange}/fetchMarkets — a page of catalog markets. */
  async fetchMarkets(params: FetchMarketsParams = {}): Promise<PageOf<UnifiedMarket>> {
    // 2026-10-06: Send and check one frozen copy when bounds are set, so wire and check match.
    const bounds = prepareCloseBounds(params);
    const page = unwrapList(
      await this.http.request<UnifiedMarket[]>('GET', this.path('fetchMarkets'), {
        query: withNormalizedBatchIds(bounds.query),
      }),
    );
    // 2026-10-05: Under close bounds, a page from a server that ignored them throws
    // CLOSE_BOUNDS_IGNORED. The alias and iterateMarkets delegate here, so they inherit it.
    assertMarketsCloseBounds(bounds, page.meta, page);
    return page;
  }

  /** Documented alias. Delegates to fetchMarkets and preserves its page envelope. */
  fetchMarketsPaginated(params: FetchMarketsParams = {}): Promise<PageOf<UnifiedMarket>> {
    return this.fetchMarkets(params);
  }

  /** Iterate every market, transparently following nextCursor page by page. */
  async *iterateMarkets(
    params: FetchMarketsParams = {},
  ): AsyncGenerator<UnifiedMarket, void, undefined> {
    // Long walks outlive the server's 60s default cursor TTL (a slow consumer or a
    // 429 retry would hit 400 mid-iteration, losing all progress) — so default
    // snapshotTTL:0 (no expiry) unless the caller explicitly chose a lifetime.
    // On the published arbitrage surface 0 does not disable expiry: there it means the
    // server's 600,000 ms cap per page hop (see iterateArbitrage). A replaced page is kept
    // for up to ten minutes (600,000 ms); a host under load may keep a page for less,
    // and the expiry error states the actual lifetime it had.
    // The computed path accepts up to 86,400,000 ms; 0 disables its per-hop expiry.
    const base = params.snapshotTTL == null ? { ...params, snapshotTTL: 0 } : params;
    const seen = new Set<string>();
    let cursor = base.cursor ?? undefined;
    for (;;) {
      recordCursor(seen, cursor);
      const page = await this.fetchMarkets(cursor === undefined ? base : { ...base, cursor });
      yield* page;
      if (page.nextCursor === undefined || page.length === 0) return;
      cursor = page.nextCursor;
    }
  }

  /** GET /api/{exchange}/fetchMovers ranks open markets from one captured publication. */
  async fetchMovers(params: FetchMoversParams = {}): Promise<PageOf<MoverMarket>> {
    return unwrapList(
      await this.http.request<MoverMarket[]>('GET', this.path('fetchMovers'), { query: params }),
    );
  }

  /** GET /api/{exchange}/fetchMarket — one market by ID, slug, or explicit native identity. */
  async fetchMarket(params: FetchMarketParams | string): Promise<UnifiedMarket> {
    const isString = typeof params === 'string';
    const detailProfile = isString ? undefined : params?.detailProfile;
    const nativeLookupKind = isString ? undefined : params?.nativeLookupKind;
    const nativeLookupValue = isString ? undefined : params?.nativeLookupValue;
    const query: FetchMarketParams = isString ? { marketId: params } : params;
    const envelope = await this.http.request<UnifiedMarket>('GET', this.path('fetchMarket'), {
      query,
    });
    const data = unwrapObjectEnvelope(envelope, 'market');
    assertNativeDetailProfile(detailProfile, envelope.meta);
    assertNativeIdentityLookupValues(nativeLookupKind, nativeLookupValue, envelope.meta, data);
    return data;
  }

  /** GET /api/{exchange}/fetchEvents — a page of catalog-derived events. */
  async fetchEvents(params: FetchEventsParams = {}): Promise<PageOf<UnifiedEvent>> {
    const profile = params?.searchProfile === 'event-keyword-full-v1';
    const topicProfile = params?.topicProfile === 'event-native-topic-v1';
    const expectedKeyword = profile ? resolveEventKeyword(params) : undefined;
    const expectedTopic = topicProfile ? params?.topic : undefined;
    // 2026-10-06: Send and check one frozen copy when bounds/defaults need rewriting.
    const bounds = prepareCloseBounds(params, profile || topicProfile);
    const envelope = await this.http.request<UnifiedEvent[]>('GET', this.path('fetchEvents'), {
      query: bounds.query,
    });
    const page = unwrapList(envelope);
    // 2026-10-05: Under close bounds, a page from a server that ignored them throws
    // CLOSE_BOUNDS_IGNORED. The server filters member markets before grouping, so every
    // member must pass; the alias delegates here.
    assertEventsCloseBounds(bounds, page.meta, page);
    if (profile) {
      const meta = page.meta;
      if (
        expectedKeyword === undefined ||
        meta?.searchProfile !== 'event-keyword-full-v1' ||
        meta.searchCorpus !== 'member-question-title-v1' ||
        meta.searchMode !== 'lexical' ||
        meta.searchMatch !== 'word' ||
        meta.query !== expectedKeyword ||
        meta.searchSynonymsRevision !== 'search-synonyms-v1' ||
        meta.aggregateScope !== 'eligible-members-v1' ||
        meta.aggregatePolicy !== 'all-known-compatible-units-v1' ||
        meta.representativePolicy !== 'full-group-price-volume-liquidity-v1' ||
        meta.sort !== 'volume' ||
        meta.sortDir !== 'desc' ||
        meta.undated !== 'include' ||
        meta.pagination !== 'mutable-offset' ||
        page.nextCursor != null ||
        page.page?.nextCursor != null ||
        page.some(hasInvalidEventSummary)
      ) {
        throw new PredictefyError({
          status: 0,
          code: 'EVENT_SEARCH_PROFILE_IGNORED',
          retryable: false,
          message:
            'the server did not acknowledge the complete mutable-offset event keyword profile; refusing the page',
        });
      }
    }
    if (topicProfile) {
      const meta = page.meta;
      if (
        expectedTopic === undefined ||
        meta?.topicProfile !== 'event-native-topic-v1' ||
        meta.topic !== expectedTopic ||
        meta.topicCorpus !== 'member-native-category-tags-v1' ||
        meta.topicMatch !== 'ascii-case-whitespace-whole-field-v1' ||
        meta.aggregateScope !== 'eligible-members-v1' ||
        meta.aggregatePolicy !== 'all-known-compatible-units-v1' ||
        meta.representativePolicy !== 'full-group-price-volume-liquidity-v1' ||
        meta.sort !== 'volume' ||
        meta.sortDir !== 'desc' ||
        meta.undated !== 'include' ||
        meta.pagination !== 'mutable-offset' ||
        envelope.nextCursor !== null ||
        envelope.page?.nextCursor !== null ||
        !Number.isSafeInteger(page.page?.total) ||
        (page.page?.total ?? -1) < 0 ||
        page.some(hasInvalidEventSummary)
      ) {
        throw new PredictefyError({
          status: 0,
          code: 'EVENT_TOPIC_PROFILE_IGNORED',
          retryable: false,
          message:
            'the server did not acknowledge the complete mutable-offset native event topic profile; refusing the page',
        });
      }
    }
    return page;
  }

  /** Documented alias. Delegates to fetchEvents and preserves its page envelope. */
  fetchEventsPaginated(params: FetchEventsParams = {}): Promise<PageOf<UnifiedEvent>> {
    return this.fetchEvents(params);
  }

  /** GET /api/{exchange}/fetchEvent — one event by eventId (string form) or slug. */
  async fetchEvent(params: FetchEventParams | string): Promise<UnifiedEvent> {
    const isString = typeof params === 'string';
    const detailProfile = isString ? undefined : params?.detailProfile;
    const query = isString ? { eventId: params } : params;
    const envelope = await this.http.request<UnifiedEvent>('GET', this.path('fetchEvent'), {
      query,
    });
    assertNativeDetailProfile(detailProfile, envelope.meta);
    return envelope.data;
  }

  /** GET /api/{exchange}/fetchEventMetadata — venue-native Kalshi metadata.
   *  Other served venues honestly surface the route's typed NOT_SUPPORTED error. */
  async fetchEventMetadata(params: FetchEventMetadataParams | string): Promise<EventMetadata> {
    const query = typeof params === 'string' ? { eventId: params } : params;
    return (
      await this.http.request<EventMetadata>('GET', this.path('fetchEventMetadata'), { query })
    ).data;
  }

  /** GET /api/{exchange}/fetchSeries — a page of series (empty where venues have none). */
  async fetchSeries(params: FetchSeriesParams = {}): Promise<PageOf<UnifiedSeries>> {
    return unwrapList(
      await this.http.request<UnifiedSeries[]>('GET', this.path('fetchSeries'), { query: params }),
    );
  }

  /** GET /api/{exchange}/fetchCategories — Predictefy canonical-taxonomy extension. */
  async fetchCategories(): Promise<CanonicalCategory[]> {
    return (await this.http.request<CanonicalCategory[]>('GET', this.path('fetchCategories'))).data;
  }

  /** GET /api/{exchange}/fetchTags — Predictefy canonical-taxonomy extension. */
  async fetchTags(params: { category?: string } = {}): Promise<CanonicalTag[]> {
    return (
      await this.http.request<CanonicalTag[]>('GET', this.path('fetchTags'), { query: params })
    ).data;
  }

  /** GET /api/{exchange}/fetchOHLCV — historical candles for one outcome. */
  async fetchOHLCV(params: FetchOHLCVParams): Promise<PriceCandleSeries> {
    const response = await this.http.request<PriceCandle[], HistoryMeta>(
      'GET',
      this.path('fetchOHLCV'),
      { query: params },
    );
    // History provenance is load-bearing and has a route-specific bare-string shape.
    return unwrapArrayWithMeta(response);
  }

  /** POST /api/{exchange}/fetchSparklines — closes for up to 50 outcomes over one trailing
   *  window, store-only (never a venue call). One series per item, in request order; see
   *  each item's `status` before drawing it. */
  async fetchSparklines(
    items: ReadonlyArray<string | SparklineRequestItem>,
    options: FetchSparklinesOptions = {},
  ): Promise<SparklineBatch> {
    const args: unknown[] = [items];
    if (options.hours !== undefined || options.resolution !== undefined) args.push(options);
    const response = await this.http.request<SparklineSeries[], SparklineMeta>(
      'POST',
      this.path('fetchSparklines'),
      { body: { args } },
    );
    return unwrapArrayWithMeta(response);
  }

  /** GET /api/{exchange}/fetchOrderBook — live depth without archive selectors;
   *  otherwise persisted point-in-time L2 snapshots for capture-enabled venues.
   *  These snapshots are not a live book. Known capture gaps are recorded in
   *  docs/history-coverage.md. Range reads are oldest-first and preserve the
   *  server's coverage/truncation metadata. Every call uses endpoint-weighted
   *  credits; HTTP failures use the SDK's typed error mapping. */
  async fetchOrderBook(params: FetchOrderBookRangeParams): Promise<ArchivedOrderBookSeries>;
  async fetchOrderBook(params: FetchOrderBookSingleParams | string): Promise<OrderBook>;
  async fetchOrderBook(
    params: FetchOrderBookParams | string,
  ): Promise<OrderBook | ArchivedOrderBookSeries>;
  async fetchOrderBook(
    params: FetchOrderBookParams | string,
  ): Promise<OrderBook | ArchivedOrderBookSeries> {
    const query = typeof params === 'string' ? { outcomeId: params } : params;
    // A null selector is never sent, so it does not make this a range read.
    const isRange = query.since != null && query.until != null;
    const response = await this.http.request<OrderBook | OrderBook[], ArchivedOrderBookSeriesMeta>(
      'GET',
      this.path('fetchOrderBook'),
      { query },
    );
    if (isRange) {
      // Range metadata is load-bearing: without it callers cannot detect a capped window.
      return unwrapArrayWithMeta(
        response as SuccessEnvelope<OrderBook[], ArchivedOrderBookSeriesMeta>,
      );
    }
    if (!isPlainObject(response.data)) {
      throw invalidResponseError('unexpected response body from API');
    }
    const book = response.data as OrderBook;
    if (response.meta !== undefined) {
      if (!isPlainObject(response.meta)) {
        throw invalidResponseError('unexpected response body from API');
      }
      return Object.assign(book, { meta: response.meta });
    }
    return book;
  }

  /** POST /api/{exchange}/fetchOrderBooks - batch books, keyed by outcome id. */
  async fetchOrderBooks(outcomeIds: string[]): Promise<Record<string, OrderBook>> {
    const envelope = await this.http.request<Record<string, OrderBook>>(
      'POST',
      this.path('fetchOrderBooks'),
      { body: { args: [outcomeIds] } },
    );
    return unwrapObjectEnvelope(envelope, 'order books');
  }

  /** GET /api/{exchange}/fetchTrades — recent tape for one outcome, optionally
   *  narrowed by start/end. Not a deep raw-trade archive. */
  async fetchTrades(params: FetchTradesParams | string): Promise<TradePage> {
    const query = typeof params === 'string' ? { outcomeId: params } : params;
    // 2026-10-29: TradePageMeta types archive coverage as {from,to}|null.
    const page = unwrapList(
      await this.http.request<Trade[]>('GET', this.path('fetchTrades'), { query }),
    ) as TradePage;
    // Archive trade pages carry their continuation cursor inside meta.nextCursor.
    if (page.nextCursor === undefined) {
      const metaCursor = optionalCursor(page.meta?.nextCursor, 'meta.nextCursor');
      if (metaCursor !== undefined) page.nextCursor = metaCursor;
    }
    return page;
  }

  /** GET /v1/traders/{venue}/markets/{marketId}/trades — wallet-attributed tape. */
  async fetchTraderTrades(
    marketId: string,
    params: TraderListParams = {},
  ): Promise<PageOf<TraderTrade>> {
    return unwrapList(
      await this.http.request<TraderTrade[]>(
        'GET',
        this.traderPath(`/markets/${encodeURIComponent(marketId)}/trades`),
        { query: params },
      ),
    );
  }

  /** GET /v1/traders/{venue}/markets/{marketId}/holders — top outcome holders. */
  async fetchHolders(marketId: string, params: HoldersParams = {}): Promise<PageOf<HolderRow>> {
    return unwrapList(
      await this.http.request<HolderRow[]>(
        'GET',
        this.traderPath(`/markets/${encodeURIComponent(marketId)}/holders`),
        { query: params },
      ),
    );
  }

  /** GET /v1/traders/{venue}/leaderboard — native or stored score ranking. */
  async fetchLeaderboard(params: TraderLeaderboardParams = {}): Promise<PageOf<LeaderboardRow>> {
    return unwrapList(
      await this.http.request<LeaderboardRow[]>('GET', this.traderPath('/leaderboard'), {
        query: params,
      }),
    );
  }

  /** GET /v1/traders/{venue}/wallets/{addr} — scored wallet profile. */
  async fetchWalletProfile(addr: string): Promise<WalletProfile> {
    return (
      await this.http.request<WalletProfile>(
        'GET',
        this.traderPath(`/wallets/${encodeURIComponent(addr)}`),
      )
    ).data;
  }

  /** GET /v1/traders/{venue}/wallets/{addr}/trades — wallet trade history. */
  async fetchWalletTrades(
    addr: string,
    params: TraderListParams = {},
  ): Promise<PageOf<TraderTrade>> {
    return unwrapList(
      await this.http.request<TraderTrade[]>(
        'GET',
        this.traderPath(`/wallets/${encodeURIComponent(addr)}/trades`),
        { query: params },
      ),
    );
  }

  /** POST /api/{exchange}/getExecutionPrice — VWAP to fill `size` (0 if unfillable).
   *  Stateless order-book calculator: you pass the book from fetchOrderBook. */
  async getExecutionPrice(orderBook: OrderBook, side: OrderSide, size: number): Promise<number> {
    return (
      await this.http.request<number>('POST', this.path('getExecutionPrice'), {
        body: { args: [orderBook, side, size] },
      })
    ).data;
  }

  /** POST /api/{exchange}/getExecutionPriceDetailed — VWAP + partial-fill breakdown. */
  async getExecutionPriceDetailed(
    orderBook: OrderBook,
    side: OrderSide,
    size: number,
  ): Promise<ExecutionPriceResult> {
    return (
      await this.http.request<ExecutionPriceResult>(
        'POST',
        this.path('getExecutionPriceDetailed'),
        {
          body: { args: [orderBook, side, size] },
        },
      )
    ).data;
  }

  /** GET /api/{exchange}/has — the venue's exchange-style capability map.
   *  Each verb is true, false, or 'emulated' (a reconstructed book or disclosed
   *  chain-scan stream). The server derives it from served behavior. Router 400s. */
  async has(): Promise<ExchangeHas> {
    return (await this.http.request<ExchangeHas>('GET', this.path('has'))).data;
  }

  // ---------------------------------------------------------------------------
  // Cross-match / router verbs (ROUTER-ONLY — venues 400; served on client.router).
  // Stored matcher output, no live books; scores are `similarity`, never
  // "confidence"; price gaps are INDICATIVE, never "arbitrage". Dark behind
  // the clusters switch (503 MATCHES_UNAVAILABLE until enabled).
  // ---------------------------------------------------------------------------

  /** GET /api/router/fetchEventMatches — cross-venue EVENT matches (the SAME real-world
   *  event on ≥2 venues). Omit `eventId` for browse mode; pass the canonical
   *  "{venue}:{eventId}" for lookup mode. Scores are `similarity`, never "confidence";
   *  this is discovery/navigation, never an "arbitrage" claim (no prices at event grain). */
  async fetchEventMatches(params: EventMatchesParams = {}): Promise<PageOf<EventMatchResult>> {
    return unwrapList(
      await this.http.request<EventMatchResult[]>('GET', this.path('fetchEventMatches'), {
        query: params,
      }),
    );
  }

  /** GET /api/router/fetchMarketMatches — cross-venue matches for one anchor market
   *  (marketId|slug) OR a browse page (no id). */
  async fetchMarketMatches(params: FetchMarketMatchesParams = {}): Promise<PageOf<MatchResult>> {
    return unwrapList(
      await this.http.request<MatchResult[]>('GET', this.path('fetchMarketMatches'), {
        query: params,
      }),
    );
  }

  /** GET /api/router/fetchMatches — DEPRECATED legacy alias of fetchMarketMatches.
   *  It delegates identically with the same request/response shape; prefer
   *  fetchMarketMatches in new code.
   *  @deprecated use {@link fetchMarketMatches} */
  async fetchMatches(params: FetchMarketMatchesParams = {}): Promise<PageOf<MatchResult>> {
    return unwrapList(
      await this.http.request<MatchResult[]>('GET', this.path('fetchMatches'), {
        query: params,
      }),
    );
  }

  /** GET /api/router/fetchMatchedMarkets — browse INDICATIVE cross-venue price-difference pairs. */
  async fetchMatchedMarkets<IncludeUnpriced extends boolean = false>(
    params: FetchMatchedMarketsParams<IncludeUnpriced> = {},
  ): Promise<PageOf<MatchedMarketPair<IncludeUnpriced>>> {
    return unwrapList(
      await this.http.request<MatchedMarketPair<IncludeUnpriced>[]>(
        'GET',
        this.path('fetchMatchedMarkets'),
        {
          query: params,
        },
      ),
    );
  }

  /** GET /api/router/fetchMatchedPrices — deprecated legacy alias of fetchMatchedMarkets. */
  async fetchMatchedPrices<IncludeUnpriced extends boolean = false>(
    params: FetchMatchedMarketsParams<IncludeUnpriced> = {},
  ): Promise<PageOf<MatchedMarketPair<IncludeUnpriced>>> {
    return unwrapList(
      await this.http.request<MatchedMarketPair<IncludeUnpriced>[]>(
        'GET',
        this.path('fetchMatchedPrices'),
        {
          query: params,
        },
      ),
    );
  }

  /** GET /api/router/compareMarketPrices — one anchor's per-venue INDICATIVE snapshot
   *  prices. Accepts a marketId string shorthand or a {marketId|slug} object. */
  async compareMarketPrices(
    params: CompareMarketPricesParams | string,
  ): Promise<PageOf<PriceComparison>> {
    const query = typeof params === 'string' ? { marketId: params } : params;
    return unwrapList(
      await this.http.request<PriceComparison[]>('GET', this.path('compareMarketPrices'), {
        query,
      }),
    );
  }

  /** GET /api/router/fetchHedges — INDICATIVE hedge CANDIDATES (the opposite No side)
   *  for one anchor. Accepts a marketId string shorthand or a {marketId|slug} object. */
  async fetchHedges(params: FetchHedgesParams | string): Promise<PageOf<HedgeCandidate>> {
    const query = typeof params === 'string' ? { marketId: params } : params;
    return unwrapList(
      await this.http.request<HedgeCandidate[]>('GET', this.path('fetchHedges'), { query }),
    );
  }

  /** GET /api/router/fetchMatchedMarketClusters — full cross-venue market clusters. */
  async fetchMatchedMarketClusters(market: UnifiedMarket): Promise<PageOf<MatchedMarketCluster>>;
  async fetchMatchedMarketClusters(
    params?: FetchMatchedMarketClustersParams,
  ): Promise<PageOf<MatchedMarketCluster>>;
  async fetchMatchedMarketClusters(
    marketOrParams: UnifiedMarket | FetchMatchedMarketClustersParams = {},
  ): Promise<PageOf<MatchedMarketCluster>> {
    const direct = 'outcomes' in marketOrParams;
    const params: FetchMatchedMarketClustersParams = direct
      ? { market: marketOrParams as UnifiedMarket }
      : (marketOrParams as FetchMatchedMarketClustersParams);
    let query: object;
    if (params.market === undefined) {
      query = params;
    } else {
      const { market, ...filters } = params;
      const marketId =
        filters.marketId ??
        (market.sourceExchange ? `${market.sourceExchange}:${market.marketId}` : market.marketId);
      const slug = filters.slug ?? (marketId === undefined ? market.slug : undefined);
      query = { ...filters, marketId, slug };
    }
    return unwrapList(
      await this.http.request<MatchedMarketCluster[]>(
        'GET',
        this.path('fetchMatchedMarketClusters'),
        { query },
      ),
    );
  }

  /** GET /api/router/fetchMatchedEventClusters — full cross-venue event clusters. */
  async fetchMatchedEventClusters(event: UnifiedEvent): Promise<PageOf<MatchedEventCluster>>;
  async fetchMatchedEventClusters(
    params?: FetchMatchedEventClustersParams,
  ): Promise<PageOf<MatchedEventCluster>>;
  async fetchMatchedEventClusters(
    eventOrParams: UnifiedEvent | FetchMatchedEventClustersParams = {},
  ): Promise<PageOf<MatchedEventCluster>> {
    const direct = 'markets' in eventOrParams && 'id' in eventOrParams;
    const params: FetchMatchedEventClustersParams = direct
      ? { event: eventOrParams as UnifiedEvent }
      : (eventOrParams as FetchMatchedEventClustersParams);
    let query: object;
    if (params.event === undefined) {
      query = params;
    } else {
      const { event, ...filters } = params;
      const eventId =
        filters.eventId ??
        (event.sourceExchange ? `${event.sourceExchange}:${event.id}` : event.id);
      const slug = filters.slug ?? (eventId === undefined ? event.slug : undefined);
      query = { ...filters, eventId, slug };
    }
    return unwrapList(
      await this.http.request<MatchedEventCluster[]>(
        'GET',
        this.path('fetchMatchedEventClusters'),
        { query },
      ),
    );
  }

  /** GET /api/router/fetchArbitrage — assess discrepancy clusters against live books. */
  async fetchArbitrage(params: FetchArbitrageParams = {}): Promise<PageOf<ArbitrageAssessment>> {
    const { stake } = params;
    if (stake != null) {
      // WHY (2026-09-29, SPORTS-3.1): Round-trip cents so binary floats like 0.29 stay valid.
      if (
        !Number.isFinite(stake) ||
        stake <= 0 ||
        stake > 1_000_000 ||
        Math.round(stake * 100) / 100 !== stake
      ) {
        throw new ValidationError({
          status: 400,
          code: 'VALIDATION_ERROR',
          message: 'fetchArbitrage: stake must be > 0, <= 1000000 and have at most 2 decimals',
          retryable: false,
        });
      }
      if (params.limit !== undefined && params.limit > 100) {
        throw new ValidationError({
          status: 400,
          code: 'VALIDATION_ERROR',
          message: 'fetchArbitrage: limit with stake must be <= 100',
          retryable: false,
        });
      }
    }
    return unwrapList(
      await this.http.request<ArbitrageAssessment[]>('GET', this.path('fetchArbitrage'), {
        // WHY (2026-09-29, SPORTS-3.1): Fixed cents satisfy the wire grammar; omission stays exact.
        query: stake == null ? params : { ...params, stake: stake.toFixed(2) },
      }),
    );
  }

  /** Iterate arbitrage pages without stopping on filter-empty candidate pages. */
  async *iterateArbitrage(
    params: FetchArbitrageParams = {},
  ): AsyncGenerator<ArbitrageAssessment, void, undefined> {
    // WHY (2026-10-11): Large pages reduce expiry risk; stake validation caps pages at 100.
    // snapshotTTL:0 does not mean "never expires" on the published surface: there it means the
    // server's 600,000 ms cap per page hop. A replaced page is kept for up to ten minutes
    // (600,000 ms); a host under load may keep a page for less, and the expiry error states
    // the actual lifetime it had. The computed path accepts up to
    // 86,400,000 ms and 0 disables its per-hop expiry. A cursor expiry throws ValidationError;
    // discard the partial walk and restart from page 1.
    const base = {
      ...params,
      limit: params.limit ?? (params.stake == null ? 500 : 100),
      snapshotTTL: params.snapshotTTL ?? 0,
    };
    const seen = new Set<string>();
    let cursor = base.cursor ?? undefined;
    for (;;) {
      recordCursor(seen, cursor);
      const page = await this.fetchArbitrage(cursor === undefined ? base : { ...base, cursor });
      yield* page;
      if (page.nextCursor === undefined) return;
      cursor = page.nextCursor;
    }
  }

  /** GET /api/router/fetchRelatedMarkets — verified subset/superset outcome-implication
   *  edges for one anchor. Scores are `similarity` (never confidence); `bestBid`/`bestAsk`
   *  are null until live quote plumbing backs them.
   *  Accepts a marketId string shorthand or a {marketId|slug} object. Dark server-side behind
   *  the related-markets switch (404 until enabled). */
  async fetchRelatedMarkets(
    params: FetchRelatedMarketsParams | string,
  ): Promise<PageOf<RelatedMarket>> {
    const query = typeof params === 'string' ? { marketId: params } : params;
    return unwrapList(
      await this.http.request<RelatedMarket[]>('GET', this.path('fetchRelatedMarkets'), { query }),
    );
  }

  /** POST /api/router/filterMarkets — a PURE stateless filter
   *  of the markets you pass (typically from fetchMarkets), returning the matching subset.
   *  `criteria` is a string (title substring) or a MarketFilterCriteria object; the
   *  filter-FUNCTION form is client-only and cannot be sent over HTTP. Dark behind
   *  the hosted filter switch (404 until enabled). Router only. */
  async filterMarkets(
    markets: UnifiedMarket[],
    criteria: string | MarketFilterCriteria,
  ): Promise<UnifiedMarket[]> {
    return (
      await this.http.request<UnifiedMarket[]>('POST', this.path('filterMarkets'), {
        body: { args: [markets, criteria] },
      })
    ).data;
  }

  /** POST /api/router/filterEvents — a PURE stateless filter of
   *  the events you pass, returning the matching subset. `criteria` is a string (title
   *  substring) or an EventFilterCriteria object. Off behind the hosted filter switch. Router only. */
  async filterEvents(
    events: UnifiedEvent[],
    criteria: string | EventFilterCriteria,
  ): Promise<UnifiedEvent[]> {
    return (
      await this.http.request<UnifiedEvent[]>('POST', this.path('filterEvents'), {
        body: { args: [events, criteria] },
      })
    ).data;
  }
}

/** The verbs the server actually serves for `router` (the all-venues union):
 *  the list verbs, fetchEvent (400 only on a cross-venue ambiguous key), and the
 *  stateless execution-price calculators. fetchMarket/fetchOHLCV/order-book/trades
 *  are venue-scoped — the server 400s them for router, so the type omits them
 *  (autocomplete can't suggest a guaranteed-400 call). Runtime is still the same
 *  ExchangeClient; this is a compile-time narrowing only. */
export type RouterClient = Pick<
  ExchangeClient,
  | 'name'
  | 'fetchMarkets'
  | 'fetchMarketsPaginated'
  | 'iterateMarkets'
  | 'fetchMovers'
  | 'fetchEvents'
  | 'fetchEventsPaginated'
  | 'fetchEvent'
  | 'fetchSeries'
  | 'fetchCategories'
  | 'fetchTags'
  | 'getExecutionPrice'
  | 'getExecutionPriceDetailed'
  // Cross-match verbs are inherently CROSS-venue — served only on 'router'.
  | 'fetchEventMatches'
  | 'fetchMarketMatches'
  | 'fetchMatches'
  | 'fetchMatchedMarkets'
  | 'fetchMatchedPrices'
  | 'compareMarketPrices'
  | 'fetchHedges'
  | 'fetchMatchedMarketClusters'
  | 'fetchMatchedEventClusters'
  | 'fetchArbitrage'
  | 'iterateArbitrage'
  | 'fetchRelatedMarkets'
  // A6 filter verbs — cross-venue pure filters, served on 'router'.
  | 'filterMarkets'
  | 'filterEvents'
>;

/** `client.paper`: practice trading against real books, with simulated money. Each method is a
 *  short name for the matching paper method on `Predictefy`. */
export class PaperClient {
  // ES private, so JSON.stringify(client) never walks back into its own parent.
  readonly #client: Predictefy;

  constructor(client: Predictefy) {
    this.#client = client;
  }

  /** The simulated cash account, created on first use. Same as `paperAccount`. */
  async account(): Promise<PaperAccount> {
    return this.#client.paperAccount();
  }

  /** Restart the simulation and keep fills as history. Same as `resetPaperAccount`. */
  async reset(params: PaperAccountResetParams = {}): Promise<PaperAccount> {
    return this.#client.resetPaperAccount(params);
  }

  /** Place a simulated order. Same as `placePaperOrder`: `idempotencyKey` is required and never
   *  generated for you, so reuse the SAME key when you retry. */
  async place(params: PlacePaperOrderParams): Promise<PaperOrder> {
    return this.#client.placePaperOrder(params);
  }

  /** Your simulated orders, newest first. Same as `listPaperOrders`. */
  async orders(params: PaperOrdersParams = {}): Promise<PaperPage<PaperOrder>> {
    return this.#client.listPaperOrders(params);
  }

  /** One simulated order with its fills. Same as `getPaperOrder`. */
  async order(orderId: string): Promise<PaperOrder> {
    return this.#client.getPaperOrder(orderId);
  }

  /** Cancel a working simulated order. Same as `cancelPaperOrder`. */
  async cancel(orderId: string): Promise<PaperOrder> {
    return this.#client.cancelPaperOrder(orderId);
  }

  /** Your simulated fills, newest first. Same as `listPaperFills`. */
  async fills(params: PaperListParams = {}): Promise<PaperPage<PaperFill>> {
    return this.#client.listPaperFills(params);
  }

  /** Your simulated positions. Same as `paperPositions`. */
  async positions(): Promise<PaperPosition[]> {
    return this.#client.paperPositions();
  }

  /** The account, its positions and their totals in one call. Same as `paperPortfolio`. */
  async portfolio(): Promise<PaperPortfolio> {
    return this.#client.paperPortfolio();
  }
}

/** `client.bet`: check a real-money order before you commit to it. It is preview-only. To trade,
 *  build, sign and submit explicitly through `client.exec`. */
export class BetClient {
  // Read on each call, because `client.exec` throws while no execution origin is set.
  readonly #exec: () => ExecClient;

  constructor(exec: () => ExecClient) {
    this.#exec = exec;
  }

  /** Check whether Predictefy can build a dry-run preview of this order. Nothing is submitted, and
   *  a successful preview does not guarantee that the venue will accept the order. Same as
   *  `client.exec.precheckOrder`: a refusal is returned as `{ ok: false, refusal }`, and a
   *  transport failure throws. */
  async prepare<P extends ExecOrderInput & { dryRun?: never }>(
    params: P,
  ): Promise<ExecPrecheckOrderResult> {
    // Dry run of POST /v1/exec/:venue/orders/build: nothing is stored, signed or submitted.
    return this.#exec().precheckOrder(params);
  }
}

/** `client.auth`: what the calling API key is allowed to do. */
export class AuthClient {
  readonly #http: HttpClient;

  constructor(http: HttpClient) {
    this.#http = http;
  }

  /** GET /v1/auth/scopes: the permissions on the calling API key, such as `read` and `trade`. */
  async scopes(): Promise<AuthScopes> {
    return (await this.#http.request<AuthScopes>('GET', '/v1/auth/scopes')).data;
  }
}

/** Credit purchasing (Stripe Checkout). */
export class BillingClient {
  constructor(private readonly http: HttpClient) {}

  /** POST /v1/billing/checkout — create a Checkout session for a credit pack.
   *  Redirect the buyer to the returned `url`; credits land via webhook after payment. */
  async checkout(params: CheckoutParams): Promise<CheckoutSession> {
    return (
      await this.http.request<CheckoutSession>('POST', '/v1/billing/checkout', { body: params })
    ).data;
  }

  /** POST /v1/billing/subscribe — create a subscription Checkout session for a plan.
   *  Redirect the buyer to `url`; the credit grant lands via webhook after payment — one
   *  month per paid invoice, or twelve months up-front with `interval: 'year'`.
   *  One open subscription per account (the server 409s a second). */
  async subscribe(params: SubscribeParams): Promise<CheckoutSession> {
    return (
      await this.http.request<CheckoutSession>('POST', '/v1/billing/subscribe', { body: params })
    ).data;
  }

  /** POST /v1/billing/claim-checkout — attach a plan bought on predictefy.com before signing
   *  in to this account, by the Stripe Checkout `sessionId` from the success page. Invoices
   *  paid before the claim are granted once; repeating the claim returns the same result.
   *  409 `SUBSCRIPTION_EXISTS` while the account already has a live subscription;
   *  409 `GUEST_CHECKOUT_PENDING` (retryable) while Stripe is still finishing the checkout;
   *  404 `GUEST_CHECKOUT_NOT_FOUND` for an unknown session. */
  async claimCheckout(params: ClaimCheckoutParams): Promise<ClaimCheckoutResult> {
    return (
      await this.http.request<ClaimCheckoutResult>('POST', '/v1/billing/claim-checkout', {
        body: params,
      })
    ).data;
  }

  /** POST /v1/billing/portal — create a short-lived Stripe customer portal session. */
  async createBillingPortalSession(): Promise<BillingPortalSession> {
    return (await this.http.request<BillingPortalSession>('POST', '/v1/billing/portal')).data;
  }
}

/** Data Feeds REST namespace (client.feeds.*) — Binance/Chainlink REFERENCE prices,
 *  behind the data-feeds switch. Separate from prediction-market venues; the watch*
 *  streaming path is Predictefy.watchFeedTicker. */
export class FeedsClient {
  readonly #feedPrefixes = new Map<string, string>();

  constructor(private readonly http: HttpClient) {}

  private path(feed: string, verb: string): string {
    let prefix = this.#feedPrefixes.get(feed);
    if (prefix === undefined) {
      prefix = `/api/feeds/${encodeURIComponent(feed)}/`;
      if (this.#feedPrefixes.size < 32) this.#feedPrefixes.set(feed, prefix);
    }
    return `${prefix}${verb}`;
  }

  /** GET /api/feeds — the static feed directory (names + honest capability maps). */
  async list(): Promise<FeedDirectoryEntry[]> {
    return (await this.http.request<FeedDirectoryEntry[]>('GET', '/api/feeds')).data;
  }

  /** GET /api/feeds/:feed/loadMarkets — static reference-market metadata (no upstream call). */
  async loadMarkets(feed: string): Promise<Record<string, FeedMarket>> {
    return (
      await this.http.request<Record<string, FeedMarket>>('GET', this.path(feed, 'loadMarkets'))
    ).data;
  }

  /** GET /api/feeds/:feed/fetchTicker?symbol= — one reference ticker. */
  async fetchTicker(params: FeedTickerParams): Promise<FeedTicker> {
    const { feed, symbol } = params;
    return (
      await this.http.request<FeedTicker>('GET', this.path(feed, 'fetchTicker'), {
        query: { symbol },
      })
    ).data;
  }

  /** GET /api/feeds/:feed/fetchTickers?symbols= — a symbol→ticker map (csv; omit
   *  `symbols` for the feed's curated set). */
  async fetchTickers(params: FeedTickersParams): Promise<Record<string, FeedTicker>> {
    const { feed, symbols } = params;
    const query = symbols && symbols.length > 0 ? { symbols: symbols.join(',') } : undefined;
    return (
      await this.http.request<Record<string, FeedTicker>>('GET', this.path(feed, 'fetchTickers'), {
        query,
      })
    ).data;
  }

  /** GET /api/feeds/:feed/fetchOHLCV — OHLCV tuples [openTime,open,high,low,close,volume]. */
  async fetchOHLCV(params: FeedOHLCVParams): Promise<FeedOHLCV[]> {
    const { feed, symbol, timeframe, since, limit } = params;
    const response = await this.http.request<FeedOHLCV[]>('GET', this.path(feed, 'fetchOHLCV'), {
      query: { symbol, timeframe, since, limit },
    });
    if (!Array.isArray(response.data)) throw invalidResponseError();
    return response.data;
  }

  /** GET /api/feeds/:feed/fetchOrderBook — permanent capability gap.
   *  Reference feeds publish prices, not depth, so the served route always surfaces
   *  a typed 501 NOT_SUPPORTED error. Prediction-market depth uses ExchangeClient. */
  async feedFetchOrderBook(params: FeedOrderBookParams): Promise<never> {
    const { feed, symbol } = params;
    return (
      await this.http.request<never>('GET', this.path(feed, 'fetchOrderBook'), {
        query: { symbol },
      })
    ).data;
  }

  /** GET /api/feeds/:feed/fetchOracleRound?feed=<pair> — the latest decoded oracle round.
   *  `pair` is carried in the backward-compatible ?feed= query param (the path :feed is the FEED id). */
  async fetchOracleRound(params: FeedOracleRoundParams): Promise<OracleRound> {
    const { feed, pair } = params;
    return (
      await this.http.request<OracleRound>('GET', this.path(feed, 'fetchOracleRound'), {
        query: { feed: pair },
      })
    ).data;
  }

  /** GET /api/feeds/:feed/fetchOracleHistory?feed=<pair>&limit= — a clamped walk back from
   *  the latest round (may return FEWER rounds than asked — honest, never padded). */
  async fetchOracleHistory(params: FeedOracleHistoryParams): Promise<OracleRound[]> {
    const { feed, pair, limit } = params;
    return (
      await this.http.request<OracleRound[]>('GET', this.path(feed, 'fetchOracleHistory'), {
        query: { feed: pair, limit },
      })
    ).data;
  }

  /** GET /api/feeds/:feed/fetchHistoricalPrices — timestamp-ranged reference prices as
   *  tickers, shaped server-side from each feed's EXISTING source (Chainlink on-chain
   *  oracle rounds / Binance candle history) — never a hosted indexer. `feed` selects
   *  the path segment and is NOT echoed as a query param. */
  async fetchHistoricalPrices(params: FetchFeedHistoricalPricesParams): Promise<FeedTicker[]> {
    const { feed, ...query } = params;
    return (
      await this.http.request<FeedTicker[]>('GET', this.path(feed, 'fetchHistoricalPrices'), {
        query,
      })
    ).data;
  }
}

/** Developer webhook-endpoint management (client.webhooks.*) — account-scoped CRUD
 *  on the platform /v1 surface. URLs must be public https (SSRF-guarded server-side). */
export class WebhooksClient {
  constructor(private readonly http: HttpClient) {}

  /** POST /v1/webhooks — register a target; the signing `secret` is returned ONCE here. */
  async create(params: CreateWebhookParams): Promise<WebhookEndpointWithSecret> {
    return (
      await this.http.request<WebhookEndpointWithSecret>('POST', '/v1/webhooks', { body: params })
    ).data;
  }

  /** GET /v1/webhooks — this account's endpoints (secrets are NEVER returned). */
  async list(): Promise<WebhookEndpoint[]> {
    return (await this.http.request<WebhookEndpoint[]>('GET', '/v1/webhooks')).data;
  }

  /** DELETE /v1/webhooks/:id — delete this account's endpoint (cascades its deliveries).
   *  404s (NotFoundError) when the id is not THIS account's. */
  async delete(id: string): Promise<void> {
    await this.http.request<{ deleted: boolean }>(
      'DELETE',
      `/v1/webhooks/${encodeURIComponent(id)}`,
    );
  }

  /** POST /v1/webhooks/:id/rotate replaces the secret, returning the new secret ONCE.
   *  404s (NotFoundError) when the id is not this account's. */
  async rotate(id: string): Promise<WebhookEndpointRotated> {
    return (
      await this.http.request<WebhookEndpointRotated>(
        'POST',
        `/v1/webhooks/${encodeURIComponent(id)}/rotate`,
      )
    ).data;
  }

  /** GET /v1/webhooks/:id/deliveries — stable account-scoped delivery polling. */
  async deliveries(
    id: string,
    params: WebhookDeliveriesParams = {},
  ): Promise<WebhookDeliveriesPage> {
    return (
      await this.http.request<WebhookDeliveriesPage>(
        'GET',
        `/v1/webhooks/${encodeURIComponent(id)}/deliveries`,
        { query: params },
      )
    ).data;
  }
}

/** The stream server lower-cases venue and feed names and echoes them that way, so a watcher must
 *  match on that form or it drops every frame. Market ids and symbols keep their exact case. */
function streamName(name: string): string {
  return typeof name === 'string' ? name.toLowerCase() : name;
}

/** Fast case-insensitive match when `requestedLower` is already lowercased via streamName().
 *  Avoids calling `.toLowerCase()` on every incoming lowercase server frame. */
function sameLowerKey(received: unknown, requestedLower: string): received is string {
  if (typeof received !== 'string') return false;
  return received === requestedLower || received.toLowerCase() === requestedLower;
}

function parseStreamJson(event: { data?: unknown } | undefined): unknown {
  if (!event || typeof event.data !== 'string') return null;
  try {
    return JSON.parse(event.data);
  } catch {
    return null; // ignore non-JSON frames
  }
}

/** Parse a raw stream frame into an OrderBookUpdate iff it is a snapshot/update
 *  book frame for the wanted venue (and marketId, when following a single market).
 *  Returns null for acks, errors, non-JSON, and other subscriptions' frames. */
function parseBookFrame(
  event: { data?: unknown } | undefined,
  venueLower: string,
  marketId?: string,
): OrderBookUpdate | null {
  const update = parseAnyBookFrame(event);
  if (!update || !sameLowerKey(update.venue, venueLower)) return null;
  if (marketId !== undefined && update.marketId !== marketId) return null;
  return update;
}

function parseAnyBookFrame(event: { data?: unknown } | undefined): OrderBookUpdate | null {
  const msg = parseStreamJson(event);
  if (msg === null) return null;
  const m = msg as { type?: string; venue?: string; marketId?: string; data?: OrderBook };
  if (m.type !== 'snapshot' && m.type !== 'update') return null; // acks/errors are not books
  if (typeof m.venue !== 'string' || typeof m.marketId !== 'string' || !m.data) return null;
  return { venue: m.venue, marketId: m.marketId, type: m.type, book: m.data };
}

/** Parse a raw stream frame into a TradeUpdate iff it is a live 'trade' frame for
 *  the wanted (venue, marketId). Returns null for acks, errors, non-JSON, unknown trade
 *  statuses, and other subscriptions' frames on the shared socket. */
function parseTradeFrame(
  event: { data?: unknown } | undefined,
  venueLower: string,
  marketId: string,
): TradeUpdate | null {
  const msg = parseStreamJson(event);
  if (msg === null) return null;
  const m = msg as {
    type?: string;
    venue?: string;
    marketId?: string;
    data?: StreamTrade;
    provenance?: unknown;
    status?: unknown;
    seenAt?: unknown;
    blockNumber?: unknown;
    dropReason?: unknown;
  };
  if (m.type !== 'trade') return null; // acks/errors/books are not trades
  if (!sameLowerKey(m.venue, venueLower) || m.marketId !== marketId || !m.data) return null;
  // Native trades omit `status` and count as confirmed, so a bad status must reject the frame.
  if (
    m.status !== undefined &&
    m.status !== 'pending' &&
    m.status !== 'confirmed' &&
    m.status !== 'dropped'
  ) {
    return null;
  }
  const hasProvenance = m.provenance === 'chain-scan' || m.provenance === 'mempool';
  const hasStatus = m.status !== undefined;
  const hasSeenAt = typeof m.seenAt === 'string';
  const hasBlockNumber = typeof m.blockNumber === 'number';
  const hasDropReason = m.dropReason === 'timeout' || m.dropReason === 'reverted';
  if (!hasProvenance && !hasStatus && !hasSeenAt && !hasBlockNumber && !hasDropReason) {
    return { venue: m.venue, marketId: m.marketId, trade: m.data };
  }
  const out: Omit<TradeUpdate, 'trade'> & { trade?: StreamTrade } = {
    venue: m.venue,
    marketId: m.marketId,
  };
  if (m.provenance === 'chain-scan' || m.provenance === 'mempool') out.provenance = m.provenance;
  if (m.status !== undefined) out.status = m.status;
  if (typeof m.seenAt === 'string') out.seenAt = m.seenAt;
  if (typeof m.blockNumber === 'number') out.blockNumber = m.blockNumber;
  if (m.dropReason === 'timeout' || m.dropReason === 'reverted') out.dropReason = m.dropReason;
  return Object.assign(out, { trade: m.data });
}

/** Whether a trade belongs to the requested status. Only mempool frames carry a status. 'pending'
 *  follows a mempool trade through its later 'confirmed' or 'dropped' frame, so it keeps every frame
 *  that has one. The default keeps confirmed trades only. */
function matchesTradeStatus(
  status: TradeUpdate['status'],
  requested: WatchTradesParams['status'],
): boolean {
  if (requested === 'all') return true;
  if (requested === 'pending') return status !== undefined;
  return status === undefined || status === 'confirmed';
}

/** Parse a raw stream frame into a PriceUpdate iff it is a live 'price' frame for the
 *  wanted (venue, marketId). Returns null for acks, errors, non-JSON, and other
 *  subscriptions' frames on the shared socket. */
function parsePriceFrame(
  event: { data?: unknown } | undefined,
  venueLower: string,
  marketId: string,
): PriceUpdate | null {
  const msg = parseStreamJson(event);
  if (msg === null) return null;
  const m = msg as {
    type?: string;
    venue?: string;
    marketId?: string;
    marketAddress?: string;
    data?: StreamPriceFrame;
  };
  if (m.type !== 'price') return null; // acks/errors/books are not price frames
  if (!sameLowerKey(m.venue, venueLower) || m.marketId !== marketId) return null;
  if (typeof m.marketAddress !== 'string' || !m.data) return null;
  return { venue: m.venue, marketId: m.marketId, marketAddress: m.marketAddress, frame: m.data };
}

function streamString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function streamNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

type ParsedArbitrageFrame =
  | { version: 'legacy'; frame: StreamArbitrageFrame }
  | { version: 'v2'; frame: StreamArbitrageV2Frame };

function streamInteger(value: unknown): value is number {
  return streamNumber(value) && Number.isInteger(value);
}

function streamArbitrageRows(value: unknown): value is ArbitrageAssessment[] {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i++) {
    const row = value[i];
    if (!isPlainObject(row) || !streamString(row.clusterId)) return false;
  }
  return true;
}

/** Parse legacy and v2 wire frames only after their promised envelope is complete. */
function parseArbitrageMessage(msg: unknown): ParsedArbitrageFrame | null {
  if (msg === null) return null;
  const m = msg as { type?: string; data?: unknown };
  if (m.type !== 'arbitrage') return null; // acks/errors/books are not arb frames
  if (!isPlainObject(m.data)) return null;
  const frame = m.data;
  if (frame.exchange !== 'router') return null;
  if (!streamString(frame.computedAt) || !streamString(frame.publishedAt)) return null;
  if (!streamNumber(frame.intervalMs) || !streamNumber(frame.heartbeatMs)) return null;
  if (!streamNumber(frame.contracts) || !streamInteger(frame.limit) || frame.limit < 0) return null;

  if (frame.kind === 'snapshot' || frame.kind === 'delta') {
    const part = frame.part;
    if (!streamInteger(frame.seq) || frame.seq < 0) return null;
    if (!isPlainObject(part)) return null;
    const { i, n } = part;
    if (!streamInteger(i) || !streamInteger(n) || i < 1 || n < 1 || i > n) return null;
    if (frame.kind === 'snapshot') {
      if (!streamArbitrageRows(frame.rows)) return null;
      return { version: 'v2', frame: frame as unknown as StreamArbitrageSnapshotFrame };
    }
    if (!streamArbitrageRows(frame.upserts)) return null;
    if (!Array.isArray(frame.removes)) return null;
    for (let idx = 0; idx < frame.removes.length; idx++) {
      if (!streamString(frame.removes[idx])) return null;
    }
    return { version: 'v2', frame: frame as unknown as StreamArbitrageDeltaFrame };
  }

  // A malformed v2 envelope must not slip through the one-release legacy path.
  if (frame.seq !== undefined || frame.part !== undefined || frame.kind !== undefined) return null;
  if (!streamArbitrageRows(frame.rows)) return null;
  return { version: 'legacy', frame: frame as unknown as StreamArbitrageFrame };
}

function reconstructedArbitrageFrame(
  source: StreamArbitrageV2Frame,
  rows: ArbitrageAssessment[],
): StreamArbitrageFrame {
  return {
    exchange: source.exchange,
    computedAt: source.computedAt,
    publishedAt: source.publishedAt,
    intervalMs: source.intervalMs,
    heartbeatMs: source.heartbeatMs,
    contracts: source.contracts,
    limit: source.limit,
    rows,
  };
}

function parseStreamErrorMessage(msg: unknown): StreamErrorFrame | null {
  if (msg === null) return null;
  const m = msg as Partial<StreamErrorFrame>;
  if (m.type !== 'error' || !streamString(m.code) || typeof m.message !== 'string') return null;
  if (streamString(m.channel)) {
    return { type: 'error', code: m.code, message: m.message, channel: m.channel };
  }
  return { type: 'error', code: m.code, message: m.message };
}

/** Parse a raw stream frame into a server error frame, or null when it is anything
 *  else. Each watcher owns its own socket, so every error on it belongs to it. */
function parseStreamErrorFrame(event: { data?: unknown } | undefined): StreamErrorFrame | null {
  return parseStreamErrorMessage(parseStreamJson(event));
}

/** Best-effort text for a transport 'error' event: runtimes disagree on its shape
 *  (Node's ws passes a message string, a browser an opaque Event). */
function transportErrorMessage(event?: { message?: unknown }): string {
  const message = event?.message;
  return typeof message === 'string' && message.length > 0 ? message : 'stream socket error';
}

/** Attach the transport lifecycle listeners EVERY watcher needs. Without them a
 *  dropped socket is silent: the callback simply stops firing, so a dead stream is
 *  indistinguishable from a quiet market and the caller waits forever. A deliberate
 *  close() disposes first, so teardown is never reported as a drop. */
function attachStreamLifecycle(ws: SdkWebSocket, options: WatchStreamOptions): StreamHandle {
  let disposed = false;
  ws.addEventListener('error', (event) => {
    if (disposed) return;
    // Not a server frame — a transport failure, given its own code so the caller can tell.
    options.onError?.({
      type: 'error',
      code: 'STREAM_TRANSPORT_ERROR',
      message: transportErrorMessage(event),
    });
  });
  ws.addEventListener('close', (event) => {
    if (disposed) return;
    const detail: { code?: number; reason?: string } = {};
    if (typeof event?.code === 'number') detail.code = event.code;
    if (typeof event?.reason === 'string') detail.reason = event.reason;
    options.onClose?.(detail);
  });
  return {
    ws,
    disposed: () => disposed,
    dispose: () => {
      disposed = true;
    },
  };
}

export class Predictefy {
  /** Reporting core for normalized SDK observations. Venue emission adapters ship separately. */
  readonly volumeReporter: SdkVolumeReporter;
  readonly polymarket: ExchangeClient;
  readonly kalshi: ExchangeClient;
  readonly smarkets: ExchangeClient;
  readonly opinion: ExchangeClient;
  readonly myriad: ExchangeClient;
  readonly gemini: ExchangeClient;
  readonly hyperliquid: ExchangeClient;
  readonly limitless: ExchangeClient;
  readonly polymarket_us: ExchangeClient;
  readonly rain: ExchangeClient;
  readonly predictfun: ExchangeClient;
  readonly sxbet: ExchangeClient;
  /**
   * Catalog, books and a public trades tape. The hosted execution route shipped
   * 2026-08-12 and has been production-armed since 2026-08-15: build + submit + cancel.
   */
  readonly pascal: ExchangeClient;
  /** Catalog/books plus a hosted execution route armed 2026-08-15: build + submit (no cancel). */
  readonly xo: ExchangeClient;
  /** Catalog/books plus a Base Safe-maker execution route, switched off on 2026-08-13 by venue refusal. */
  readonly pred: ExchangeClient;
  /** PredictStreet: keyless catalog/books; hosted execution armed 2026-08-15 (build + submit). */
  readonly predictstreet: ExchangeClient;
  /** Novig, the 17th venue (#988, 2026-08-22): catalog reads; hosted path armed same morning. */
  readonly novig: ExchangeClient;
  /** The all-venues union — typed to only the verbs the server accepts for router. */
  readonly router: RouterClient;
  readonly billing: BillingClient;
  /** Permissions on the calling API key. */
  readonly auth: AuthClient;
  /** Practice trading with simulated money. */
  readonly paper: PaperClient;
  /** Preview a real-money order without building, signing or submitting it. */
  readonly bet: BetClient;
  /** Data Feeds REST namespace (Binance/Chainlink reference prices). */
  readonly feeds: FeedsClient;
  /** Developer webhook-endpoint management (account-scoped CRUD). */
  readonly webhooks: WebhooksClient;
  /** Trading Agent Studio: strategies, backtests, paper runs and the kill switch. */
  readonly agents: AgentsClient;
  /**
   * Unified Account Intelligence. Public reads use the hosted API; configured
   * owner-authenticated reads route locally through client.accounts.
   */
  readonly account: AccountClient;
  /** Hosted requirements/bridge reads plus local unsigned finite approval builders. */
  readonly funding: FundingClient;
  /**
   * Local credentialed direct-to-venue readers and traders. Credentials stay in this
   * process and never transit Predictefy servers. This is the owner-data security boundary.
   */
  readonly accounts: VenueAccountsClient;

  private readonly http: HttpClient;
  /** Kept for the NDJSON replay path, which builds its own request off the same origin. */
  readonly #baseUrl: string;
  readonly #execBaseUrl?: string | null;
  private readonly retryOn429?: boolean;
  private readonly retryOn5xx?: boolean;
  private readonly timeoutMs?: number;
  private readonly fetchFn?: typeof fetch;
  private readonly sleepFn?: (ms: number) => Promise<void>;
  private readonly userAgent?: string;
  private execClient?: ExecClient;
  private readonly exchanges = new Map<string, ExchangeClient>();
  /** Kept for the WebSocket path (watchFeedTicker); the REST path uses http. ES private (#)
   *  rather than a TypeScript `private`: `util.inspect`, `console.log`, `JSON.stringify`,
   *  `Object.keys` and spread cannot reach it, so a client printed while debugging never
   *  carries the key into a log, an issue or an agent transcript. */
  readonly #apiKey?: string;
  readonly #hasStreamAuth: boolean;
  readonly #streamUrl: string;
  #replayTransport?: HistoryReplayTransport;
  private readonly webSocketCtor?: WebSocketCtor;

  constructor(options: PredictefyOptions = {}) {
    // Env fallback — guarded so non-Node runtimes (edge/workers) don't crash.
    const apiKey =
      options.apiKey ??
      (typeof process !== 'undefined' ? process.env.PREDICTEFY_API_KEY : undefined);
    this.#apiKey = apiKey;
    this.#hasStreamAuth = typeof apiKey === 'string' && apiKey.trim().length > 0;
    this.retryOn429 = options.retryOn429;
    this.retryOn5xx = options.retryOn5xx;
    this.timeoutMs = options.timeoutMs;
    this.fetchFn = options.fetch;
    this.sleepFn = options.sleep;
    this.userAgent = options.userAgent;
    this.#streamUrl = options.streamUrl ?? DEFAULT_STREAM_URL;
    this.webSocketCtor = options.webSocket;
    this.#baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
    // Hosted reads imply hosted execution. Only an omitted value defaults: `null` opts out, and a
    // custom `baseUrl` never sends the API key to the hosted execution origin.
    this.#execBaseUrl =
      options.execBaseUrl === undefined && this.#baseUrl.replace(/\/+$/, '') === DEFAULT_BASE_URL
        ? PREDICTEFY_EXEC_BASE_URL
        : options.execBaseUrl;
    this.volumeReporter = new SdkVolumeReporter({
      apiKey,
      baseUrl: this.#baseUrl,
      fetch: options.fetch,
      userAgent: options.userAgent,
    });
    this.http = new HttpClient({
      baseUrl: this.#baseUrl,
      apiKey,
      retryOn429: options.retryOn429,
      retryOn5xx: options.retryOn5xx,
      timeoutMs: options.timeoutMs,
      fetchFn: options.fetch,
      sleep: options.sleep,
      userAgent: options.userAgent,
    });
    this.polymarket = this.exchange('polymarket');
    this.kalshi = this.exchange('kalshi');
    this.smarkets = this.exchange('smarkets');
    this.opinion = this.exchange('opinion');
    this.myriad = this.exchange('myriad');
    this.gemini = this.exchange('gemini');
    this.hyperliquid = this.exchange('hyperliquid');
    this.limitless = this.exchange('limitless');
    this.polymarket_us = this.exchange('polymarket_us');
    this.rain = this.exchange('rain');
    this.predictfun = this.exchange('predictfun');
    this.sxbet = this.exchange('sxbet');
    this.pascal = this.exchange('pascal');
    this.xo = this.exchange('xo');
    this.pred = this.exchange('pred');
    this.predictstreet = this.exchange('predictstreet');
    this.novig = this.exchange('novig');
    this.router = this.exchange('router');
    this.billing = new BillingClient(this.http);
    this.auth = new AuthClient(this.http);
    this.paper = new PaperClient(this);
    this.bet = new BetClient(() => this.exec);
    this.feeds = new FeedsClient(this.http);
    this.webhooks = new WebhooksClient(this.http);
    this.agents = new AgentsClient(this.http);
    this.funding = new FundingClient(this.http, options.fetch);
    this.accounts = createVenueAccountsClient({
      venueCredentials: options.venueCredentials,
      venueFetch: options.venueFetch,
      clock: options.venueClock,
      volumeReporter: this.volumeReporter,
      volumeAccountAlias: options.volumeAccountAlias,
      hyperliquidBaseUrl: options.hyperliquidBaseUrl,
      rainApiUrl: options.rainApiUrl,
      // Only unsigned build requests cross these seams. Wallet signatures and venue credentials
      // remain inside the venue-direct account clients and never reach exec.
      polymarketBuildOrder: async (params) =>
        persistedBuildData(await this.exec.buildOrder(params), params.venue),
      polymarketReserveOrder: (params) => this.exec.reserveOrder(params),
      polymarketAckOrder: (params) => this.exec.ackOrder(params),
      opinionBuildOrder: async (params) =>
        persistedBuildData(await this.exec.buildOrder(params), params.venue),
      opinionReserveOrder: (params) => this.exec.reserveOrder(params),
      opinionAckOrder: (params) => this.exec.ackOrder(params),
      predictfunBuildOrder: async (params) =>
        persistedBuildData(await this.exec.buildOrder(params), params.venue),
      predictfunReserveOrder: (params) => this.exec.reserveOrder(params),
      predictfunAckOrder: (params) => this.exec.ackOrder(params),
      pascalBuildOrder: async (params) => {
        const { idempotencyKey, symbol, ...body } = params;
        return persistedBuildData(
          await this.exec.buildOrder({
            venue: 'pascal',
            idempotencyKey,
            market: symbol,
            ...body,
          }),
          'pascal',
        );
      },
      pascalReserveOrder: (params) => this.exec.reserveOrder(params),
      pascalBuildCancel: async (params) =>
        persistedBuildData(
          await this.exec.buildCancel({
            venue: 'pascal',
            executionId: params.executionId,
            idempotencyKey: params.idempotencyKey,
            body: {
              signer: params.signer,
              ...(params.recvWindowMs !== undefined ? { recvWindowMs: params.recvWindowMs } : {}),
            },
          }),
          'pascal',
        ),
      pascalAckOrder: (params) => this.exec.ackOrder(params),
    });
    this.account = new AccountClient(this.http, this.accounts, {
      reporter: this.volumeReporter,
      accountAlias: options.volumeAccountAlias,
    });
  }

  /** Exchange-style trading/account API over the isolated execution service.
   *  Ready by default on the hosted API. Throws `EXEC_BASE_URL_REQUIRED` when `execBaseUrl` is
   *  `null`, or when a custom `baseUrl` has none; the reads API does NOT proxy execution. */
  get exec(): ExecClient {
    if (!this.#execBaseUrl) {
      throw new PredictefyError({
        status: 0,
        code: 'EXEC_BASE_URL_REQUIRED',
        message: 'execBaseUrl is required for client.exec; the reads API does not proxy execution',
        retryable: false,
      });
    }
    this.execClient ??= new ExecClient(
      new HttpClient({
        baseUrl: this.#execBaseUrl,
        apiKey: this.#apiKey,
        retryOn429: this.retryOn429,
        retryOn5xx: this.retryOn5xx,
        timeoutMs: this.timeoutMs,
        fetchFn: this.fetchFn,
        sleep: this.sleepFn,
        userAgent: this.userAgent,
      }),
    );
    return this.execClient;
  }

  /** Get (and cache) a client for any exchange name — incl. ones newer than this SDK.
   *  The 'router' LITERAL is narrowed to RouterClient like `client.router` (no typed
   *  escape hatch); a runtime-variable string always escapes TS narrowing — accepted. */
  exchange(name: 'router'): RouterClient;
  exchange(name: ExchangeName): ExchangeClient;
  exchange(name: ExchangeName): ExchangeClient {
    let client = this.exchanges.get(name);
    if (!client) {
      client = new ExchangeClient(this.http, name);
      this.exchanges.set(name, client);
    }
    return client;
  }

  /** GET /v1/portfolio — one bounded cross-venue public-address valuation. */
  async fetchPortfolio(params: FetchPortfolioParams): Promise<PortfolioResponse> {
    return (
      await this.http.request<PortfolioResponse>('GET', '/v1/portfolio', {
        query: {
          address: params.address,
          venues: params.venues?.join(','),
        },
      })
    ).data;
  }

  // ── Paper trading (/v1/paper/*) ───────────────────────────────────────────────
  // A simulated per-account trading surface: the same order parameters as live
  // execution, filled by the paper engine against real books, settling no money.
  // Every route accepts a personal API key with the `read` or `trade` scope and rejects
  // organization keys. Live for every account by plan since 2026-09-11
  // (per-plan cap on open orders; 403 PLAN_REQUIRED only if a plan ever loses access);
  // 404 ROUTE_NOT_FOUND is reserved for the service switch when paper trading is off.

  /** GET /v1/paper/account — the virtual cash account, created on first touch.
   *  `reserved` is a HOLD inside `cash`, so free cash is `cash - reserved`. */
  async paperAccount(): Promise<PaperAccount> {
    return (await this.http.request<PaperAccount>('GET', '/v1/paper/account')).data;
  }

  /** POST /v1/paper/account/reset — restart the simulation. Working orders are canceled
   *  and positions flattened; fills and realized PnL are KEPT as history. */
  async resetPaperAccount(params: PaperAccountResetParams = {}): Promise<PaperAccount> {
    return (
      await this.http.request<PaperAccount>('POST', '/v1/paper/account/reset', { body: params })
    ).data;
  }

  /** POST /v1/paper/orders — place a simulated order (201) or replay a stored one (200).
   *  `idempotencyKey` is REQUIRED and is never minted here: a fresh per-retry key would
   *  turn a retry into a second order, so reuse the SAME key when you retry. */
  async placePaperOrder(params: PlacePaperOrderParams): Promise<PaperOrder> {
    const { idempotencyKey: rawKey, ...body } = params;
    // Checked before the request so no order is ever placed under a literal "undefined" key.
    const key = requireIdempotencyKey(rawKey, 'placePaperOrder');
    return (
      await this.http.request<PaperOrder>('POST', '/v1/paper/orders', {
        body,
        headers: { 'idempotency-key': key },
      })
    ).data;
  }

  /** GET /v1/paper/orders — the calling account's own orders, newest first. */
  async listPaperOrders(params: PaperOrdersParams = {}): Promise<PaperPage<PaperOrder>> {
    return paperPage(
      await this.http.request<PaperOrder[], PaperListMeta>('GET', '/v1/paper/orders', {
        query: params,
      }),
    );
  }

  /** GET /v1/paper/orders/:id — one owned order together with its `fills`. */
  async getPaperOrder(orderId: string): Promise<PaperOrder> {
    return (
      await this.http.request<PaperOrder>('GET', `/v1/paper/orders/${encodeURIComponent(orderId)}`)
    ).data;
  }

  /** POST /v1/paper/orders/:id/cancel — cancel a working order and release its unspent hold. */
  async cancelPaperOrder(orderId: string): Promise<PaperOrder> {
    return (
      await this.http.request<PaperOrder>(
        'POST',
        `/v1/paper/orders/${encodeURIComponent(orderId)}/cancel`,
      )
    ).data;
  }

  /** GET /v1/paper/fills — every simulated fill for the account, newest first. */
  async listPaperFills(params: PaperListParams = {}): Promise<PaperPage<PaperFill>> {
    return paperPage(
      await this.http.request<PaperFill[], PaperListMeta>('GET', '/v1/paper/fills', {
        query: params,
      }),
    );
  }

  /** GET /v1/paper/positions — per-outcome size, cost, and a catalog mark. */
  async paperPositions(): Promise<PaperPosition[]> {
    return (await this.http.request<PaperPosition[]>('GET', '/v1/paper/positions')).data;
  }

  /** GET /v1/paper/portfolio — the account, its positions, and their totals in one call. */
  async paperPortfolio(): Promise<PaperPortfolio> {
    return (await this.http.request<PaperPortfolio>('GET', '/v1/paper/portfolio')).data;
  }

  /** GET /v1/clusters — cross-venue matched clusters (stable clusterId, `similarity`). */
  async fetchClusters(params: ClustersParams = {}): Promise<PageOf<Cluster>> {
    return unwrapList(await this.http.request<Cluster[]>('GET', '/v1/clusters', { query: params }));
  }

  /** GET /v1/clusters/:id — one cluster with its per-venue members. */
  async fetchCluster(clusterId: string): Promise<ClusterDetail> {
    return (
      await this.http.request<ClusterDetail>('GET', `/v1/clusters/${encodeURIComponent(clusterId)}`)
    ).data;
  }

  /** GET /v1/discrepancies — indicative price discrepancies (never "arbitrage").
   *  Pass { live: true } to recompute from live order-book mids (meta.live === true).
   *  Pass { expand: ['markets'] } to add the market object to every leg at no extra metering weight. */
  async fetchDiscrepancies(
    params: DiscrepanciesParams = {},
  ): Promise<PageOf<IndicativeDiscrepancy>> {
    if (params.expand === undefined) {
      return unwrapList(
        await this.http.request<IndicativeDiscrepancy[]>('GET', '/v1/discrepancies', {
          query: params,
        }),
      );
    }
    const { expand, ...query } = params;
    return unwrapList(
      await this.http.request<IndicativeDiscrepancy[]>('GET', '/v1/discrepancies', {
        query: { ...query, expand: expand.join(',') },
      }),
    );
  }

  /** GET /v1/discrepancies/:clusterId/qualification — standard-envelope live evidence. */
  async qualifyDiscrepancy(params: QualifyDiscrepancyParams): Promise<QualificationResponse> {
    const { clusterId, size, venues } = params;
    return (
      await this.http.request<QualificationResponse>(
        'GET',
        `/v1/discrepancies/${encodeURIComponent(clusterId)}/qualification`,
        {
          query: { size, venues: venues?.join(',') },
        },
      )
    ).data;
  }

  /** GET /v1/discrepancies/history — the PERSISTED trail behind the live list: what a
   *  cluster's gap looked like and when, newest first. A row is written only when the
   *  content changes, so the series is event-spaced rather than evenly sampled.
   *  OFFSET-paged, not cursor-paged: walk it with `page.hasMore` and a growing `offset`.
   *  The window defaults to the last 24 hours and a span over 90 days is REJECTED.
   *  Metered with the `history` weight. */
  async fetchDiscrepancyHistory(
    params: DiscrepancyHistoryParams = {},
  ): Promise<PageOf<DiscrepancyHistoryEntry>> {
    return unwrapList(
      await this.http.request<DiscrepancyHistoryEntry[]>('GET', '/v1/discrepancies/history', {
        query: params,
      }),
    );
  }

  /** GET /v1/sports/facets. Metered with the sports_facets weight.
   *  On a deployment where the operator has it switched off, every call rejects with NotFoundError
   *  code ROUTE_NOT_FOUND and is not charged.
   *  A price comparison, not an arbitrage claim; fair and edge are Predictefy's definitions. */
  async fetchSportsFacets(params: SportsFacetsParams = {}): Promise<SportsFacetsResult> {
    const { sport, competition } = params;
    const env = await this.http.request<SportsFacets, SportsMeta>('GET', '/v1/sports/facets', {
      query: { sport, competition },
    });
    if (!isPlainObject(env.data) || !isPlainObject(env.meta)) {
      throw invalidResponseError('unexpected response body from API');
    }
    return { ...env.data, meta: env.meta };
  }

  /** GET /v1/sports/screen. Metered with the sports_screen weight.
   *  On a deployment where the operator has it switched off (the screen has a second switch),
   *  every call rejects with NotFoundError code ROUTE_NOT_FOUND and is not charged.
   *  Keyset cursor paging; nextCursor is absent on the last page. The default window is
   *  -12 hours / +7 days; a span over 31 days is refused.
   *  A price comparison, not an arbitrage claim; fair and edge are Predictefy's definitions. */
  async fetchSportsScreen(
    params: SportsScreenParams = {},
  ): Promise<SportsPageOf<SportsFixtureRow>> {
    return sportsPage(
      await this.http.request<SportsFixtureRow[], SportsScreenMeta>('GET', '/v1/sports/screen', {
        query: sportsQuery(params),
      }),
    );
  }

  /** GET /v1/sports/competitions. Metered with the sports weight.
   *  On a deployment where the operator has it switched off, every call rejects with NotFoundError
   *  code ROUTE_NOT_FOUND and is not charged.
   *  A price comparison, not an arbitrage claim; fair and edge are Predictefy's definitions. */
  async fetchSportsCompetitions(
    params: SportsCompetitionsParams = {},
  ): Promise<SportsListOf<SportsCompetition>> {
    return sportsList(
      await this.http.request<SportsCompetition[], SportsMeta>('GET', '/v1/sports/competitions', {
        query: sportsCatalogQuery(params, 'fetchSportsCompetitions'),
      }),
    );
  }

  /** GET /v1/sports/teams. Metered with the sports weight.
   *  On a deployment where the operator has it switched off, every call rejects with NotFoundError
   *  code ROUTE_NOT_FOUND and is not charged.
   *  A price comparison, not an arbitrage claim; fair and edge are Predictefy's definitions. */
  async fetchSportsTeams(params: SportsTeamsParams = {}): Promise<SportsListOf<SportsTeam>> {
    return sportsList(
      await this.http.request<SportsTeam[], SportsMeta>('GET', '/v1/sports/teams', {
        query: sportsCatalogQuery(params, 'fetchSportsTeams'),
      }),
    );
  }

  /** GET /v1/sports/fixtures. Metered with the sports weight.
   *  On a deployment where the operator has it switched off, every call rejects with NotFoundError
   *  code ROUTE_NOT_FOUND and is not charged.
   *  Keyset cursor paging; nextCursor is absent on the last page. The default window is
   *  -12 hours / +7 days; a span over 31 days is refused.
   *  A price comparison, not an arbitrage claim; fair and edge are Predictefy's definitions. */
  async fetchSportsFixtures(
    params: SportsFixturesParams = {},
  ): Promise<SportsPageOf<SportsFixtureListRow>> {
    return sportsPage(
      await this.http.request<SportsFixtureListRow[], SportsScreenMeta>(
        'GET',
        '/v1/sports/fixtures',
        {
          query: sportsQuery(params),
        },
      ),
    );
  }

  /** GET /v1/sports/fixtures/:fixtureId. Metered with the sports_screen weight.
   *  On a deployment where the operator has it switched off, every call rejects with NotFoundError
   *  code ROUTE_NOT_FOUND and is not charged.
   *  A price comparison, not an arbitrage claim; fair and edge are Predictefy's definitions. */
  async fetchSportsFixture(fixtureId: string): Promise<SportsFixtureResult> {
    // WHY (2026-09-23, L12): A blank id would hit an unmatched route and falsely look dark.
    if (!fixtureId.trim()) {
      throw new ValidationError({
        status: 400,
        code: 'VALIDATION_ERROR',
        message: 'fetchSportsFixture: fixtureId is required',
        retryable: false,
      });
    }
    const env = await this.http.request<SportsFixtureDetail, SportsFixtureMeta>(
      'GET',
      `/v1/sports/fixtures/${encodeURIComponent(fixtureId)}`,
    );
    if (!isPlainObject(env.data) || !isPlainObject(env.meta)) {
      throw invalidResponseError('unexpected response body from API');
    }
    return { ...env.data, meta: env.meta };
  }

  /** GET /v1/sports/fixtures/:fixtureId/compare. Metered with the sports_screen weight.
   *  On a deployment where the operator has it switched off, every call rejects with NotFoundError
   *  code ROUTE_NOT_FOUND and is not charged. Returns every line; no line filter is exposed.
   *  A price comparison, not an arbitrage claim; fair and edge are Predictefy's definitions. */
  async compareFixturePrices(
    params: CompareFixturePricesParams,
  ): Promise<SportsListOf<SportsMarketBlock, SportsFixtureMeta>> {
    const { fixtureId, marketType, period, lineTeam, venues, avgVenues, avgWeights } = params;
    // WHY (2026-09-23, L12): A blank id would hit an unmatched route and falsely look dark.
    if (!fixtureId.trim()) {
      throw new ValidationError({
        status: 400,
        code: 'VALIDATION_ERROR',
        message: 'compareFixturePrices: fixtureId is required',
        retryable: false,
      });
    }
    return sportsList(
      await this.http.request<SportsMarketBlock[], SportsFixtureMeta>(
        'GET',
        `/v1/sports/fixtures/${encodeURIComponent(fixtureId)}/compare`,
        {
          query: {
            marketType,
            period,
            lineTeam,
            venues: Array.isArray(venues) ? venues.join(',') : venues,
            avgVenues: Array.isArray(avgVenues) ? avgVenues.join(',') : avgVenues,
            avgWeights: avgWeights != null ? formatSportsAvgWeights(avgWeights) : avgWeights,
          },
        },
      ),
    );
  }

  /** GET /v1/sports/fixtures/:fixtureId/history. Metered at the history weight (sports_history).
   *  Off by default behind the sports and sports history switches.
   *  Returns recorded History database prices with recorder metadata attached. */
  async fetchFixturePriceHistory(
    params: FetchFixturePriceHistoryParams,
  ): Promise<FixturePriceHistoryResult> {
    const { fixtureId, marketType, period, lineTeam, line, venues, from, to, interval } = params;
    // WHY (2026-09-29, SPORTS-3.1): A blank id would hit an unmatched route and falsely look dark.
    if (!fixtureId.trim()) {
      throw new ValidationError({
        status: 400,
        code: 'VALIDATION_ERROR',
        message: 'fetchFixturePriceHistory: fixtureId is required',
        retryable: false,
      });
    }
    // WHY (2026-09-30, SPORTS-3.1): the server omits degradedReason on a healthy response; the SDK's
    // sports metas are uniformly nullable, so an omitted reason is normalised to null here.
    type WireHistoryMeta = Omit<FixturePriceHistoryMeta, 'degradedReason'> & {
      degradedReason?: FixturePriceHistoryDegradedReason | null;
    };
    const env = await this.http.request<FixturePriceHistory, WireHistoryMeta>(
      'GET',
      `/v1/sports/fixtures/${encodeURIComponent(fixtureId)}/history`,
      {
        query: {
          marketType,
          period,
          lineTeam,
          line,
          venues: Array.isArray(venues) ? venues.join(',') : venues,
          from,
          to,
          interval,
        },
      },
    );
    if (!isPlainObject(env.data) || !isPlainObject(env.meta)) {
      throw invalidResponseError('unexpected response body from API');
    }
    const meta = env.meta;
    return { ...env.data, meta: { ...meta, degradedReason: meta.degradedReason ?? null } };
  }

  /** GET /v1/sports/launches. Metered with the sports weight; the answer is static and cached.
   *  Off by default behind the sports switch; an unavailable call rejects with NotFoundError code
   *  ROUTE_NOT_FOUND and is not charged. One row per canonical sport, preview sports included,
   *  with the launch record for a launched sport and the soccer settlement disclosure on the
   *  soccer row. launchStatus is launched or preview; see the Launch status section of the
   *  sports guide. */
  async fetchSportsLaunches(): Promise<SportsLaunchesData> {
    const env = await this.http.request<SportsLaunchesData>('GET', '/v1/sports/launches');
    return env.data;
  }

  /** One PM scanner feed. The route answers a bare page object, so this skips the envelope unwrap. */
  private async pmScannerFeed<T>(
    path: string,
    params: object,
    checkItem?: (item: unknown) => boolean,
    maxLimit?: number,
  ): Promise<PmScannerPage<T>> {
    const env = await this.http.request<PmScannerPage<T>>('GET', path, {
      query: pmScannerQuery(params),
      bareBody: (body, status) => classifyPmScannerBody(body, status, checkItem, maxLimit),
    });
    return env.data;
  }

  /** GET /v1/pm-scanner/arbitrage: live evaluated basket opportunities across prediction-market
   *  venues. A row is labeled "arbitrage" only when every executable gate passes. Needs the
   *  arbitrage plan feature. A 503 (no live snapshot) throws PlatformUnavailableError. */
  async fetchPmScannerArbitrage(
    params: PmScannerArbitrageParams = {},
  ): Promise<PmScannerArbitragePage> {
    return this.pmScannerFeed('/v1/pm-scanner/arbitrage', params, isPmScannerArbitrageItem);
  }

  /** GET /v1/pm-scanner/middles: alternate-line middles and guaranteed middles. Needs the
   *  arbitrage plan feature. */
  async fetchPmScannerMiddles(
    params: PmScannerMiddlesParams = {},
  ): Promise<PmScannerPage<PmScannerMiddleRow>> {
    return this.pmScannerFeed('/v1/pm-scanner/middles', params);
  }

  /** GET /v1/pm-scanner/plus-ev: positive expected-value asks against a cross-venue fair price.
   *  `winProbability` is the consensus win probability on strict markets and the
   *  martingale-implied expected settlement payout on LFMP markets. Needs the price_gap plan
   *  feature. */
  async fetchPmScannerPlusEv(
    params: PmScannerPlusEvParams = {},
  ): Promise<PmScannerPage<PmScannerPlusEvRow>> {
    return this.pmScannerFeed('/v1/pm-scanner/plus-ev', params);
  }

  /** GET /v1/pm-scanner/low-hold: zero and low hold alternate-line curves. Needs the price_gap
   *  plan feature. */
  async fetchPmScannerLowHold(
    params: PmScannerLowHoldParams = {},
  ): Promise<PmScannerPage<PmScannerLowHoldRow>> {
    return this.pmScannerFeed('/v1/pm-scanner/low-hold', params);
  }

  /** GET /v1/pm-scanner/best-odds: every admitted ask per selection, ranked best price first.
   *  Open to every plan. */
  async fetchPmScannerBestOdds(
    params: PmScannerBestOddsParams = {},
  ): Promise<PmScannerPage<PmScannerBestOddsRow>> {
    return this.pmScannerFeed('/v1/pm-scanner/best-odds', params);
  }

  /** GET /v1/pm-scanner/line-movements: recent main-line and venue price changes. Open to every
   *  plan. */
  async fetchPmScannerLineMovements(
    params: PmScannerLineMovementsParams = {},
  ): Promise<PmScannerPage<PmScannerLineMovementRow>> {
    return this.pmScannerFeed('/v1/pm-scanner/line-movements', params);
  }

  /** One Phase 3 feed (Board #81): pages hold up to 500 rows, and every row must carry a real
   *  asOf and may say "arbitrage" only when executable, non-indicative and positive. */
  private async pmScannerPhase3Feed<T>(path: string, params: object): Promise<PmScannerPage<T>> {
    return this.pmScannerFeed(path, params, isPmScannerPhase3Row, PM_SCANNER_PHASE3_MAX_LIMIT);
  }

  /** GET /v1/pm-scanner/neg-risk: negative-risk multi-outcome baskets across the served
   *  prediction-market venues. Needs the arbitrage plan feature. A 503 (no live snapshot) throws
   *  PlatformUnavailableError. */
  async fetchPmScannerNegRisk(
    params: PmScannerNegRiskParams = {},
  ): Promise<PmScannerPage<PmScannerNegRiskRow>> {
    return this.pmScannerPhase3Feed('/v1/pm-scanner/neg-risk', params);
  }

  /** GET /v1/pm-scanner/logical: cross-market logical implication baskets backed by verified pair
   *  scores (>= 80). Needs the arbitrage plan feature. */
  async fetchPmScannerLogical(
    params: PmScannerLogicalParams = {},
  ): Promise<PmScannerPage<PmScannerLogicalRow>> {
    return this.pmScannerPhase3Feed('/v1/pm-scanner/logical', params);
  }

  /** GET /v1/pm-scanner/opposing-bids: buy at the ask on one venue while a higher opposing bid
   *  sits on a matched venue (pair score >= 80). Needs the arbitrage plan feature. */
  async fetchPmScannerOpposingBids(
    params: PmScannerOpposingBidsParams = {},
  ): Promise<PmScannerPage<PmScannerOpposingBidRow>> {
    return this.pmScannerPhase3Feed('/v1/pm-scanner/opposing-bids', params);
  }

  /** POST /v1/pm-scanner/futures-hedge: stateless hedge sizing calculator for an existing
   *  position. Read-only (no order, no signing, no persistence) and open to every plan. The POST
   *  is never replayed automatically. A result whose lockedProfitUsd breaks the documented gates
   *  is rejected as INVALID_RESPONSE. */
  async evaluatePmScannerFuturesHedge(
    request: PmScannerFuturesHedgeRequest,
  ): Promise<PmScannerFuturesHedgeResult> {
    const env = await this.http.request<PmScannerFuturesHedgeResult>(
      'POST',
      '/v1/pm-scanner/futures-hedge',
      { body: request },
    );
    if (!isPmScannerFuturesHedgeResult(env.data)) {
      throw new NetworkError({
        status: 200,
        code: 'INVALID_RESPONSE',
        message: 'unexpected response body from API',
        retryable: false,
      });
    }
    return env.data;
  }

  /** GET /v1/traders/smart-money — ranked cross-venue scored-trade feed. */
  async fetchSmartMoney(params: SmartMoneyParams = {}): Promise<PageOf<SmartMoneyRow>> {
    return unwrapList(
      await this.http.request<SmartMoneyRow[]>('GET', '/v1/traders/smart-money', {
        query: params,
      }),
    );
  }

  /** GET /v1/traders/leaderboard?by=score — merged venue-tagged score ranking. */
  async fetchTopTraders(params: TopTradersParams = {}): Promise<PageOf<LeaderboardRow>> {
    return unwrapList(
      await this.http.request<LeaderboardRow[]>('GET', '/v1/traders/leaderboard', {
        query: { ...params, by: 'score' },
      }),
    );
  }

  /** GET /v1/history/books/events — the immutable order-book capture tape for one outcome:
   *  the rows UNDERNEATH a snapshot series. `since` and `until` are both required, and the
   *  cursor continues the tape strictly after the last returned `(ts, seq)` key, so a page
   *  never re-reads or skips a row. An empty FIRST page is a `404 MARKET_NOT_FOUND`; an empty
   *  page behind a cursor is simply the end.
   *  `gap` rows are the point: capture discontinuities are recorded rather than papered over. */
  async fetchBookEvents(params: BookEventsParams): Promise<PageOf<BookEvent>> {
    const response = await this.http.request<BookEvent[], BookEventsMeta>(
      'GET',
      '/v1/history/books/events',
      { query: params },
    );
    const page = unwrapArrayWithMeta(response) as PageOf<BookEvent>;
    // This route names its cursor `meta.cursor`, so unwrapList would leave `nextCursor`
    // unset on a page that actually has one. Lifted here so `if (page.nextCursor)` reads
    // the same way it does on every other paged verb in this client.
    const cursor = optionalCursor(response.meta?.cursor, 'meta.cursor');
    if (cursor !== undefined) page.nextCursor = cursor;
    return page;
  }

  /** GET /v1/history/replay — ONE NDJSON page of the tape for a single outcome: top-of-book
   *  ticks, printed trades, or stored candles. Returns the page's rows, its `next` cursor
   *  (null on the last page) and the row count the page declared. Pro plan and above;
   *  a Free or Builder key gets 403 PLAN_REQUIRED. Each page is metered as one history read. */
  historyReplay<K extends ReplayKind>(
    params: HistoryReplayParams<K>,
  ): Promise<HistoryReplayPage<ReplayRowFor<K>>> {
    return replayPage(this.replayTransport(), params);
  }

  /** GET /v1/history/replay — every page of the window, following each page's cursor until
   *  the server says there is no next one. ONE kind per walk (three keysets cannot share a
   *  cursor); merge kinds client-side. Abandoning the iterator stops the walk. */
  historyReplayPages<K extends ReplayKind>(
    params: HistoryReplayParams<K>,
  ): AsyncGenerator<HistoryReplayPage<ReplayRowFor<K>>, void, undefined> {
    return replayPageWalk(this.replayTransport(), params);
  }

  /** The replay path's transport: the same base URL, key, injected fetch and User-Agent as
   *  `http`. */
  private replayTransport(): HistoryReplayTransport {
    this.#replayTransport ??= {
      baseUrl: this.#baseUrl,
      apiKey: this.#apiKey,
      fetch: this.fetchFn,
      userAgent: this.userAgent,
    };
    return this.#replayTransport;
  }

  /** @deprecated Use `client.router.fetchEventMatches` instead. */
  fetchEventMatches(params: EventMatchesParams = {}): Promise<PageOf<EventMatchResult>> {
    return this.router.fetchEventMatches(params);
  }

  /** POST /v1/mappings — bulk (venue, marketId) → canonical marketPk/clusterId/status
   *  lookup, for correlating WebSocket frames with catalog identity (Wave B). Unknown
   *  or sandbox-venue pairs resolve with marketPk/clusterId/status all null. */
  async fetchMappings(pairs: MappingPair[]): Promise<MappingResult[]> {
    return (await this.http.request<MappingResult[]>('POST', '/v1/mappings', { body: { pairs } }))
      .data;
  }

  /** GET /v1/venues/metrics — latest source-qualified venue size metrics. Send `from` or `to`
   *  to add one row per venue per UTC day (at most 366 days); a day with no stored value is
   *  null with `reason: 'no_stored_value'`. */
  async fetchVenueMetrics(params: FetchVenueMetricsParams = {}): Promise<VenueMetricsResponse> {
    return (
      await this.http.request<VenueMetricsResponse>('GET', '/v1/venues/metrics', {
        query: params,
      })
    ).data;
  }

  /** GET /v1/usage — the CALLING account's credit balance, this period's totals, and one
   *  page of its credit ledger. The verified key supplies the account, so no tenant can be
   *  selected; only the LEDGER is paged, and `balance`/`period` describe the whole period on
   *  every page. Read `effect`, not `delta`, to reconcile spend: an execution billing marker
   *  stores `delta: 0` because the trade already moved the balance directly.
   *  Needs the `read` scope and costs 1 credit. */
  async fetchUsage(params: UsageParams = {}): Promise<UsageSnapshot> {
    const response = await this.http.request<Omit<UsageSnapshot, 'hasMore' | 'nextCursor'>>(
      'GET',
      '/v1/usage',
      { query: params },
    );
    if (
      !isPlainObject(response.data) ||
      (response.page !== undefined && !isPlainObject(response.page))
    ) {
      throw invalidResponseError('unexpected response body from API');
    }
    // The route reports the ledger's page beside `data` rather than inside it; lifted onto
    // the snapshot so a caller walks the ledger without unpacking a second envelope.
    const snapshot: UsageSnapshot = { ...response.data, hasMore: response.page?.hasMore === true };
    const next = optionalCursor(response.nextCursor ?? response.page?.nextCursor, 'nextCursor');
    if (next !== undefined) snapshot.nextCursor = next;
    return snapshot;
  }

  /** POST /v1/sql — enterprise read-only SQL. Requires an API key with the `sql` scope. */
  async executeSql(params: ExecuteSqlParams): Promise<SqlResult> {
    return (await this.http.request<SqlResult>('POST', '/v1/sql', { body: params })).data;
  }

  /**
   * Stream a Data Feeds reference ticker with watchTicker semantics over the hosted
   * WebSocket: Binance spot ('binance', real socket) or Chainlink oracle ('chainlink',
   * poll-backed — each frame discloses sourceMetadata.transport). Authenticates over
   * the SAFE first-frame handshake ({op:'auth'}), never a ?apiKey= URL. Returns a
   * close function that unsubscribes and closes the socket.
   *
   *   const close = client.watchFeedTicker(
   *     { feed: 'binance', symbol: 'BTC/USDT' },
   *     (ticker) => console.log(ticker.last),
   *     { onError: (e) => console.error(e.code, e.message) },
   *   );
   *   // later: close();
   */
  watchFeedTicker(
    params: WatchFeedTickerParams,
    onTicker?: (ticker: FeedTicker) => void,
    options: WatchReconnectOptions = {},
  ): () => void {
    const { symbol } = params;
    const feed = streamName(params.feed);
    return this.watchStream(
      'watchFeedTicker',
      { op: 'subscribeFeedTicker', feed, symbol },
      [{ op: 'unsubscribeFeedTicker', feed, symbol }],
      (event) => {
        const msg = parseStreamJson(event);
        if (msg === null) return false;
        const m = msg as { type?: string; feed?: string; symbol?: string; data?: FeedTicker };
        if (
          m.type !== 'feedTicker' ||
          !sameLowerKey(m.feed, feed) ||
          m.symbol !== symbol ||
          !m.data
        ) {
          return false;
        }
        onTicker?.(m.data);
        return true;
      },
      options,
    );
  }

  /** The hosted stream authenticates on the FIRST frame and closes an unauthenticated
   *  socket with 4001, so opening one without a key is always a doomed socket the
   *  caller never hears about. Refuse before constructing it. */
  private requireStreamAuth(): void {
    if (this.#hasStreamAuth) return;
    throw new PredictefyError({
      status: 0,
      code: 'STREAM_AUTH_REQUIRED',
      message:
        'the hosted stream requires an API key — pass options.apiKey or set PREDICTEFY_API_KEY',
      retryable: false,
    });
  }

  /** Open a socket to the hosted stream origin and, on 'open', send the SAFE
   *  first-frame auth handshake ({op:'auth'}, never a ?apiKey= URL) followed by
   *  the given subscribe frame(s). Shared by the order-book streaming helpers.
   *  Throws NO_WEBSOCKET when no WebSocket implementation is available and
   *  STREAM_AUTH_REQUIRED when no API key is configured. */
  private openStream(
    subscribeFrame: Record<string, unknown> | Array<Record<string, unknown>>,
    options: WatchStreamOptions = {},
  ): StreamHandle {
    const Ctor = this.webSocketCtor ?? resolveDefaultWebSocket();
    if (!Ctor) {
      throw new PredictefyError({
        status: 0,
        code: 'NO_WEBSOCKET',
        message:
          'no WebSocket implementation found — pass options.webSocket (Node <22 / custom runtime)',
        retryable: false,
      });
    }
    this.requireStreamAuth();
    const ws = new Ctor(this.#streamUrl);
    const handle = attachStreamLifecycle(ws, options);
    const frames = Array.isArray(subscribeFrame) ? subscribeFrame : [subscribeFrame];
    ws.addEventListener('open', () => {
      if (this.#apiKey) ws.send(JSON.stringify({ op: 'auth', apiKey: this.#apiKey }));
      for (const frame of frames) ws.send(JSON.stringify(frame));
    });
    return handle;
  }

  /** Run one watcher that reconnects and resubscribes after a drop. `onData` returns false for a
   *  frame that is not this watcher's data. */
  private watchStream(
    name: string,
    subscribe: Record<string, unknown> | Array<Record<string, unknown>>,
    unsubscribe: Array<Record<string, unknown>>,
    onData: (event: { data?: unknown } | undefined) => boolean,
    options: WatchReconnectOptions,
  ): () => void {
    return runReconnectingStream({
      name,
      options,
      subscribe: Array.isArray(subscribe) ? subscribe : [subscribe],
      unsubscribe,
      onData,
      open: (lifecycle) => this.openStream(subscribe, lifecycle),
      parseError: parseStreamErrorFrame,
    });
  }

  /**
   * Stream ONE market's live order book with watchOrderBook semantics over the
   * hosted WebSocket. Keyless venues stream today (Polymarket, Hyperliquid);
   * venues needing venue credentials answer a NOT_SUPPORTED frame, which reaches
   * `options.onError` — without it the callback simply never fires. Every frame is
   * a FULL book. A dropped socket reconnects and resubscribes automatically (see
   * WatchReconnectOptions). Returns a close() that unsubscribes and closes the socket.
   *
   *   const close = client.watchOrderBook(
   *     { venue: 'polymarket', marketId: '0xabc…' },
   *     ({ book }) => console.log(book.bids[0], book.asks[0]),
   *     { onError: (e) => console.error(e.code, e.message) },
   *   );
   *   // later: close();
   */
  watchOrderBook(
    params: WatchOrderBookParams,
    onBook?: (update: OrderBookUpdate) => void,
    options: WatchReconnectOptions = {},
  ): () => void {
    const { marketId } = params;
    const venue = streamName(params.venue);
    return this.watchStream(
      'watchOrderBook',
      { op: 'subscribe', channel: 'orderbook', venue, marketId },
      [{ op: 'unsubscribe', channel: 'orderbook', venue, marketId }],
      (event) => {
        const update = parseBookFrame(event, venue, marketId);
        if (!update) return false;
        onBook?.(update);
        return true;
      },
      options,
    );
  }

  /**
   * Stream MANY order books for one venue over ONE hosted WebSocket. The stream
   * server accepts at most 50 subscriptions per connection.
   */
  watchOrderBooks(
    params: WatchOrderBooksParams,
    onBook?: (update: OrderBookUpdate) => void,
    options: WatchReconnectOptions = {},
  ): () => void {
    const { marketIds } = params;
    const venue = streamName(params.venue);
    if (marketIds.length === 0) {
      throw new PredictefyError({
        status: 0,
        code: 'STREAM_EMPTY_SUBSCRIPTION',
        message: 'watchOrderBooks requires at least one marketId',
        retryable: false,
      });
    }
    if (marketIds.length > STREAM_MAX_SUBS_PER_CONN) {
      throw new PredictefyError({
        status: 0,
        code: 'STREAM_SUBSCRIPTION_LIMIT_EXCEEDED',
        message: `watchOrderBooks supports at most STREAM_MAX_SUBS_PER_CONN=${STREAM_MAX_SUBS_PER_CONN} marketIds per connection; got ${marketIds.length}`,
        retryable: false,
      });
    }

    const wanted = new Set(marketIds);
    return this.watchStream(
      'watchOrderBooks',
      marketIds.map((marketId) => ({ op: 'subscribe', channel: 'orderbook', venue, marketId })),
      marketIds.map((marketId) => ({ op: 'unsubscribe', channel: 'orderbook', venue, marketId })),
      (event) => {
        const update = parseBookFrame(event, venue);
        if (!update || !wanted.has(update.marketId)) return false;
        onBook?.(update);
        return true;
      },
      options,
    );
  }

  /**
   * Stream a venue-wide order-book feed with watchAllOrderBooks semantics.
   * Served today by 'polymarket-mux' and 'hyperliquid' over real
   * multiplexed/shared venue sockets; no hidden per-market polling is used.
   * Venues without a venue-wide stream answer NOT_SUPPORTED, which reaches
   * `options.onError` — without it the callback never fires. Each frame carries its
   * own marketId. Returns a close() that unsubscribes and closes the socket.
   *
   *   const close = client.watchAllOrderBooks(
   *     { venue: 'polymarket-mux' },
   *     ({ marketId, book }) => console.log(marketId, book.asks[0]),
   *   );
   */
  watchAllOrderBooks(
    params: WatchAllOrderBooksParams,
    onBook?: (update: OrderBookUpdate) => void,
    options: WatchReconnectOptions = {},
  ): () => void {
    const rawVenues = params.venues ?? [params.venue];
    const venues: string[] = [];
    const wanted = new Set<string>();
    for (let i = 0; i < rawVenues.length; i++) {
      const raw = rawVenues[i];
      if (typeof raw === 'string' && raw.length > 0) {
        const lower = streamName(raw);
        venues.push(lower);
        wanted.add(lower);
      }
    }
    if (venues.length === 0) {
      throw new PredictefyError({
        status: 0,
        code: 'STREAM_EMPTY_SUBSCRIPTION',
        message: 'watchAllOrderBooks requires at least one venue',
        retryable: false,
      });
    }
    if (venues.length > STREAM_MAX_SUBS_PER_CONN) {
      throw new PredictefyError({
        status: 0,
        code: 'STREAM_SUBSCRIPTION_LIMIT_EXCEEDED',
        message: `watchAllOrderBooks supports at most STREAM_MAX_SUBS_PER_CONN=${STREAM_MAX_SUBS_PER_CONN} venues per connection; got ${venues.length}`,
        retryable: false,
      });
    }

    return this.watchStream(
      'watchAllOrderBooks',
      venues.map((venue) => ({ op: 'subscribeAll', channel: 'orderbook', venue })),
      venues.map((venue) => ({ op: 'unsubscribeAll', channel: 'orderbook', venue })),
      (event) => {
        const update = parseAnyBookFrame(event);
        if (!update || (!wanted.has(update.venue) && !wanted.has(update.venue.toLowerCase()))) {
          return false;
        }
        onBook?.(update);
        return true;
      },
      options,
    );
  }

  /**
   * Stream ONE market's live trade tape with watchTrades semantics over the hosted
   * WebSocket. Rain, XO, and PRED are chain-scan-backed rather than native and
   * their subscribed ack discloses provenance, cadence, and completeness. Unsupported
   * venues answer NOT_SUPPORTED, which reaches `options.onError`. Returns a close()
   * that unsubscribes and closes the socket.
   *
   *   const close = client.watchTrades(
   *     { venue: 'sxbet', marketId: 'M1' },
   *     ({ trade }) => console.log(trade.type, trade.price, trade.shares),
   *   );
   *   // later: close();
   *
   * Polymarket Pro+ callers can follow the mempool lifecycle (800 credits per
   * connection-minute). Pending fills are public-mempool observations, not guaranteed;
   * Predictefy never acts on them. Confirmation or drop retains the same trade id and
   * transactionHash. Use 'all' for native frames plus pending and dropped frames.
   *
   *   const closePending = client.watchTrades(
   *     { venue: 'polymarket', marketId: 'tok-1', status: 'pending' },
   *     ({ trade, status }) => console.log(trade.id, status),
   *   );
   *   // later: closePending();
   */
  watchTrades(
    params: WatchTradesParams,
    onTrade?: (update: TradeUpdate) => void,
    options: WatchReconnectOptions = {},
  ): () => void {
    const { marketId, status } = params;
    const venue = streamName(params.venue);
    // Only Polymarket reports pending trades. Refused here, as in the Python SDK, so that no other
    // venue's confirmed trades can be taken for pending ones.
    if (status === 'pending' && venue !== 'polymarket') {
      throw new NotSupportedError({
        status: 0,
        code: 'NOT_SUPPORTED',
        message: `status 'pending' is available for polymarket only, not '${params.venue}'`,
        retryable: false,
      });
    }
    return this.watchStream(
      'watchTrades',
      {
        op: 'subscribe',
        channel: 'trades',
        venue,
        marketId,
        // Older servers reject unknown keys, so only non-default statuses send filters.
        ...(status === 'all' || status === 'pending' ? { filters: { status } } : {}),
      },
      [{ op: 'unsubscribe', channel: 'trades', venue, marketId }],
      (event) => {
        const update = parseTradeFrame(event, venue, marketId);
        if (!update || !matchesTradeStatus(update.status, status)) return false;
        onTrade?.(update);
        return true;
      },
      options,
    );
  }

  /**
   * Stream ONE market's live option PRICES with watchPrices semantics over the hosted
   * WebSocket. Served by venues that relay option-price frames rather than order
   * books ('rain' today, keyed by the on-chain market contract address); venues
   * without one answer a NOT_SUPPORTED frame, which reaches `options.onError` —
   * without it the callback never fires. Each frame is a full set of the market's
   * option prices. Returns a close() that unsubscribes and closes the socket.
   *
   *   const close = client.watchPrices(
   *     { venue: 'rain', marketId: 'mkt-123', marketAddress: '0xabc…' },
   *     ({ frame }) => console.log(frame.prices.map((p) => p.price01)),
   *   );
   *   // later: close();
   */
  watchPrices(
    params: WatchPricesParams,
    onPrice?: (update: PriceUpdate) => void,
    options: WatchReconnectOptions = {},
  ): () => void {
    const { marketId, marketAddress } = params;
    const venue = streamName(params.venue);
    return this.watchStream(
      'watchPrices',
      { op: 'subscribePrice', venue, marketId, marketAddress },
      [{ op: 'unsubscribePrice', venue, marketId, marketAddress }],
      (event) => {
        const update = parsePriceFrame(event, venue, marketId);
        if (!update) return false;
        onPrice?.(update);
        return true;
      },
      options,
    );
  }

  /**
   * Stream the CROSS-VENUE executable-arbitrage surface over the hosted WebSocket —
   * the streaming twin of fetchArbitrage. The SDK reassembles snapshot chunks and
   * applies deltas by clusterId, so every callback still receives the WHOLE current
   * surface. Indicative rows retain the evidence behind their label.
   *
   * HONEST CADENCE: this is a shared server-side recompute, NOT a tick-by-tick feed.
   * `frame.intervalMs` is the publish cadence of the stream; rows are repriced once per pricing
   * pass, which takes tens of seconds to a few minutes. A frame is sent only when the surface
   * changed, plus a heartbeat at least every `frame.heartbeatMs` — the delivered
   * bound the server computed, so a healthy publisher is never quieter than that.
   *
   * PASS `options.onError` FOR ANY LONG-LIVED WATCHER. Requires a plan entitling the
   * 'arbitrage' feature, and the entitlement is re-checked while the socket is open,
   * so a denial or a mid-stream revocation arrives as a PLAN_UPGRADE_REQUIRED error
   * frame on a socket that stays open. Without the callback that is indistinguishable
   * from a quiet market. Deployments without the publisher answer NOT_SUPPORTED the
   * same way. Transport drops and heartbeat silence reconnect automatically; pass
   * `onResync` to observe replacement subscriptions and sequence gaps. After a sequence gap,
   * the SDK ignores deltas until it applies a complete snapshot. `onStalenessChange`
   * independently reports a frozen `publishedAt` without touching the socket.
   *
   *   const close = client.watchArbitrage(
   *     ({ rows, seq, kind }) => {
   *       for (const row of rows) console.log(seq, kind, row.label, row.netEdge);
   *     },
   *     { onError: (e) => console.error(e.code, e.message) },
   *   );
   *   // later: close();
   */
  watchArbitrage(
    onUpdate?: (update: ArbitrageUpdate) => void,
    options: WatchArbitrageOptions = {},
  ): () => void {
    const validReconnectNumber = (
      value: number | undefined,
      fallback: number,
      minimum: number,
    ): number =>
      // A delay above MAX_TIMER_MS would fire at once, so a huge window means the longest one.
      value !== undefined && Number.isFinite(value) && value >= minimum
        ? Math.min(value, MAX_TIMER_MS)
        : fallback;

    // Defaults favor quick recovery without hammering the hosted stream.
    const maxRetries = Math.floor(validReconnectNumber(options.reconnect?.maxRetries, 5, 0));
    const initialBackoffMs = validReconnectNumber(options.reconnect?.initialBackoffMs, 500, 0);
    const maxBackoffMs = validReconnectNumber(options.reconnect?.maxBackoffMs, 30_000, 0);
    const heartbeatTimeoutMs = validReconnectNumber(
      options.reconnect?.heartbeatTimeoutMs,
      60_000,
      1,
    );
    const staleAfterMs = validReconnectNumber(options.staleness?.staleAfterMs, 90_000, 1);

    type ArbitrageConnection = {
      handle: StreamHandle;
      onMessage: (event?: { data?: unknown }) => void;
    };

    type PendingLogicalArbitrageFrame = {
      seq: number;
      kind: StreamArbitrageV2Frame['kind'];
      n: number;
      first: StreamArbitrageV2Frame;
      parts: Map<number, StreamArbitrageV2Frame>;
    };

    let disposed = false;
    let terminalReported = false;
    let reconnectAttempts = 0;
    let latestPublishedAt: string | undefined;
    let latestPublishedAtMs: number | undefined;
    let contentStale = false;
    let current: ArbitrageConnection | undefined;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let heartbeatTimer: ReturnType<typeof setTimeout> | undefined;
    let stalenessTimer: ReturnType<typeof setTimeout> | undefined;
    let rowsByCluster = new Map<string, ArbitrageAssessment>();
    let lastSeq: number | undefined;
    let awaitingSnapshot = false;
    let pendingLogical: PendingLogicalArbitrageFrame | undefined;

    const sameLogicalEnvelope = (
      left: StreamArbitrageV2Frame,
      right: StreamArbitrageV2Frame,
    ): boolean =>
      left.seq === right.seq &&
      left.kind === right.kind &&
      left.computedAt === right.computedAt &&
      left.publishedAt === right.publishedAt &&
      left.intervalMs === right.intervalMs &&
      left.heartbeatMs === right.heartbeatMs &&
      left.contracts === right.contracts &&
      left.limit === right.limit &&
      left.part.n === right.part.n;

    const collectLogicalFrame = (
      connection: ArbitrageConnection,
      frame: StreamArbitrageV2Frame,
    ): StreamArbitrageV2Frame[] | undefined => {
      if (lastSeq !== undefined && frame.seq <= lastSeq) return undefined;
      if (pendingLogical !== undefined && frame.seq < pendingLogical.seq) return undefined;
      const startsFresh =
        pendingLogical === undefined ||
        pendingLogical.seq !== frame.seq ||
        pendingLogical.kind !== frame.kind;
      if (startsFresh && frame.part.n === 1) {
        pendingLogical = undefined;
        return [frame];
      }
      if (startsFresh) {
        pendingLogical = {
          seq: frame.seq,
          kind: frame.kind,
          n: frame.part.n,
          first: frame,
          parts: new Map(),
        };
      } else if (
        pendingLogical !== undefined &&
        !sameLogicalEnvelope(pendingLogical.first, frame)
      ) {
        pendingLogical = undefined;
        return undefined;
      }

      if (pendingLogical === undefined) return undefined;
      const existing = pendingLogical.parts.get(frame.part.i);
      if (existing !== undefined) {
        if (JSON.stringify(existing) !== JSON.stringify(frame)) pendingLogical = undefined;
        return undefined;
      }
      pendingLogical.parts.set(frame.part.i, frame);
      if (pendingLogical.parts.size !== pendingLogical.n) {
        // New parts keep a slow transfer alive. Only an applied update restores retries.
        armHeartbeat(connection);
        return undefined;
      }

      const partMap = pendingLogical.parts;
      const total = pendingLogical.n;
      pendingLogical = undefined;
      const parts: StreamArbitrageV2Frame[] = [];
      for (let i = 1; i <= total; i++) {
        const part = partMap.get(i);
        if (part === undefined) return undefined;
        parts.push(part);
      }
      return parts;
    };

    const emitSurface = (source: StreamArbitrageV2Frame, rows: ArbitrageAssessment[]): void => {
      if (!current || disposed) return;
      observeUpdate(current, source.publishedAt);
      if (disposed) return;
      onUpdate?.({
        rows,
        seq: source.seq,
        kind: source.kind,
        frame: reconstructedArbitrageFrame(source, rows),
      });
    };

    const applyLogicalFrame = (parts: StreamArbitrageV2Frame[]): void => {
      const first = parts[0];
      if (first === undefined) return;
      if (lastSeq !== undefined && first.seq !== lastSeq + 1 && !awaitingSnapshot) {
        awaitingSnapshot = true;
        options.onResync?.({
          reason: 'sequence-gap',
          expectedSeq: lastSeq + 1,
          receivedSeq: first.seq,
        });
      }

      if (first.kind === 'snapshot') {
        let totalRows = 0;
        for (let i = 0; i < parts.length; i++) {
          const part = parts[i]!;
          if (part.kind !== 'snapshot') return;
          totalRows += part.rows.length;
        }
        if (totalRows !== first.limit) return;
        const nextMap = new Map<string, ArbitrageAssessment>();
        const rows: ArbitrageAssessment[] = [];
        for (let i = 0; i < parts.length; i++) {
          const part = parts[i]!;
          if (part.kind !== 'snapshot') return;
          const partRows = part.rows;
          for (let j = 0; j < partRows.length; j++) {
            const row = partRows[j]!;
            if (nextMap.has(row.clusterId)) return;
            nextMap.set(row.clusterId, row);
            rows.push(row);
          }
        }
        rowsByCluster = nextMap;
        lastSeq = first.seq;
        awaitingSnapshot = false;
        emitSurface(first, rows);
        return;
      }

      if (awaitingSnapshot || lastSeq === undefined) return;
      for (let i = 0; i < parts.length; i++) {
        if (parts[i]!.kind !== 'delta') return;
      }
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i]!;
        if (part.kind !== 'delta') return;
        const removes = part.removes;
        for (let j = 0; j < removes.length; j++) rowsByCluster.delete(removes[j]!);
      }
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i]!;
        if (part.kind !== 'delta') return;
        const upserts = part.upserts;
        for (let j = 0; j < upserts.length; j++) {
          const row = upserts[j]!;
          rowsByCluster.set(row.clusterId, row);
        }
      }
      if (rowsByCluster.size !== first.limit) {
        awaitingSnapshot = true;
        return;
      }
      lastSeq = first.seq;
      emitSurface(first, Array.from(rowsByCluster.values()));
    };

    const unrefTimer = (timer: ReturnType<typeof setTimeout>): void => {
      (timer as { unref?: () => void }).unref?.();
    };

    const clearReconnectTimer = (): void => {
      if (reconnectTimer === undefined) return;
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    };

    const clearHeartbeatTimer = (): void => {
      if (heartbeatTimer === undefined) return;
      clearTimeout(heartbeatTimer);
      heartbeatTimer = undefined;
    };

    const clearStalenessTimer = (): void => {
      if (stalenessTimer === undefined) return;
      clearTimeout(stalenessTimer);
      stalenessTimer = undefined;
    };

    const reportTerminal = (error: StreamErrorFrame): void => {
      if (disposed || terminalReported) return;
      terminalReported = true;
      clearReconnectTimer();
      clearHeartbeatTimer();
      options.onError?.({ ...error, channel: 'arbitrage' });
    };

    const reportExhaustion = (): void =>
      reportTerminal({
        type: 'error',
        code: 'STREAM_RECONNECT_EXHAUSTED',
        message: `watchArbitrage exhausted ${maxRetries} reconnect attempts`,
      });

    const retireConnection = (connection: ArbitrageConnection): boolean => {
      if (current !== connection) return false;
      clearHeartbeatTimer();
      pendingLogical = undefined;
      connection.handle.dispose();
      connection.handle.ws.removeEventListener?.('message', connection.onMessage);
      current = undefined;
      return true;
    };

    const scheduleReconnect = (closeCode?: number): void => {
      if (disposed || terminalReported || reconnectTimer !== undefined) return;
      if (reconnectAttempts >= maxRetries) {
        reportExhaustion();
        return;
      }

      reconnectAttempts += 1;
      const delayMs = reconnectDelayMs(
        reconnectAttempts,
        initialBackoffMs,
        maxBackoffMs,
        closeCode,
      );
      // Not unref'd: no socket is open now, so a process whose only work is this stream would
      // exit during the backoff.
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined;
        if (disposed || terminalReported) return;
        try {
          connect(true);
        } catch {
          // A replacement that cannot be constructed consumes this attempt too.
          scheduleReconnect();
        }
      }, delayMs);
    };

    const disconnect = (
      connection: ArbitrageConnection,
      forceClose: boolean,
      closeCode?: number,
    ): void => {
      if (disposed || !retireConnection(connection)) return;
      if (forceClose) {
        try {
          connection.handle.ws.close();
        } catch {
          /* stale socket already closed */
        }
      }
      const fatal = fatalCloseError('watchArbitrage', closeCode);
      if (fatal) reportTerminal(fatal);
      else scheduleReconnect(closeCode);
    };

    const armHeartbeat = (connection: ArbitrageConnection): void => {
      clearHeartbeatTimer();
      const timer = setTimeout(() => disconnect(connection, true), heartbeatTimeoutMs);
      heartbeatTimer = timer;
      unrefTimer(timer);
    };

    const armStaleness = (publishedAt: string, publishedAtMs: number): void => {
      clearStalenessTimer();
      // Capped again: a server clock ahead of ours can push the sum past the longest timer.
      const delayMs = Math.min(
        Math.max(0, publishedAtMs + staleAfterMs - Date.now()),
        MAX_TIMER_MS,
      );
      const timer = setTimeout(() => {
        stalenessTimer = undefined;
        if (
          disposed ||
          contentStale ||
          latestPublishedAt !== publishedAt ||
          latestPublishedAtMs !== publishedAtMs
        ) {
          return;
        }
        contentStale = true;
        options.onStalenessChange?.({
          status: 'stale',
          ageMs: Math.max(0, Date.now() - publishedAtMs),
          publishedAt,
        });
      }, delayMs);
      stalenessTimer = timer;
      unrefTimer(timer);
    };

    const observeUpdate = (connection: ArbitrageConnection, publishedAt: string): void => {
      // Auth, subscription acks and unfinished parts can arrive without a usable feed.
      reconnectAttempts = 0;
      armHeartbeat(connection);
      const publishedAtMs = Date.parse(publishedAt);
      if (!Number.isFinite(publishedAtMs)) return;
      if (latestPublishedAtMs !== undefined && publishedAtMs <= latestPublishedAtMs) return;

      const recovered = contentStale;
      latestPublishedAt = publishedAt;
      latestPublishedAtMs = publishedAtMs;
      contentStale = false;
      armStaleness(publishedAt, publishedAtMs);
      if (recovered) options.onStalenessChange?.({ status: 'recovered', publishedAt });
    };

    const connect = (isReconnect: boolean): void => {
      if (isReconnect) {
        // 2026-11-17 (AW121 6): A replacement snapshot can reuse or restart the sequence.
        pendingLogical = undefined;
        lastSeq = undefined;
        awaitingSnapshot = true;
      }
      const handle = this.openStream(
        {
          op: 'subscribeArbitrage',
          executableOnly: options.executableOnly,
          venues: options.venues,
          minEdge: options.minEdge,
        },
        options,
      );
      const onMessage = (event?: { data?: unknown }): void => {
        if (disposed || current !== connection) return;
        const msg = parseStreamJson(event);
        if (msg === null) return;
        const parsed = parseArbitrageMessage(msg);
        if (parsed) {
          if (parsed.version === 'legacy') {
            observeUpdate(connection, parsed.frame.publishedAt);
            if (disposed) return;
            pendingLogical = undefined;
            lastSeq = undefined;
            awaitingSnapshot = false;
            rowsByCluster = new Map(parsed.frame.rows.map((row) => [row.clusterId, row]));
            onUpdate?.({
              rows: parsed.frame.rows,
              seq: null,
              kind: 'snapshot',
              frame: parsed.frame,
            });
          } else {
            const parts = collectLogicalFrame(connection, parsed.frame);
            if (parts) applyLogicalFrame(parts);
          }
          return;
        }
        const error = parseStreamErrorMessage(msg);
        if (error) options.onError?.(error);
      };
      const connection: ArbitrageConnection = { handle, onMessage };
      current = connection;
      handle.ws.addEventListener('message', onMessage);
      handle.ws.addEventListener('close', (event) => disconnect(connection, false, event?.code));

      // Start immediately so a socket whose 'open' event never arrives also recovers.
      armHeartbeat(connection);
      let opened = false;
      handle.ws.addEventListener('open', () => {
        if (opened || disposed || current !== connection) return;
        opened = true;
        armHeartbeat(connection);
        // openStream registered its auth+subscribe listener first, so resync is now safe.
        if (isReconnect) options.onResync?.({ reason: 'reconnect' });
      });
    };

    connect(false);

    return () => {
      if (disposed) return;
      disposed = true;
      clearReconnectTimer();
      clearHeartbeatTimer();
      clearStalenessTimer();
      const connection = current;
      if (!connection) return;
      retireConnection(connection);
      try {
        connection.handle.ws.send(JSON.stringify({ op: 'unsubscribeArbitrage' }));
      } catch {
        /* socket already closing */
      }
      try {
        connection.handle.ws.close();
      } catch {
        /* already closed */
      }
    };
  }
}
