// Compile-only guards keep prepared list controls out of exact lookups and series.
import type {
  CatalogProvenance,
  CursorPaginationParams,
  EventAggregates,
  EventSort,
  ExchangeClient,
  FetchEventParams,
  FetchEventsParams,
  FetchMarketParams,
  FetchMarketsParams,
  FetchMoversParams,
  FetchSeriesParams,
  MarketSort,
  MoverMarket,
  MoverResponseMeta,
  MoversDirection,
  MoversPublicationCoverage,
  MoversWindowCoverage,
  PageOf,
  PriceChangeWindow,
  ResponseMeta,
  RouterClient,
  UnifiedMarket,
} from '../src/index.js';

type IsExact<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? (<T>() => T extends B ? 1 : 2) extends <T>() => T extends A ? 1 : 2
      ? true
      : false
    : false;
type Assert<T extends true> = T;
// 2026-10-31: the maximum bounds join the market-only numeric filter guard.
type NumericFilters =
  | 'volume24hMin'
  | 'volume24hMax'
  | 'liquidityMin'
  | 'liquidityMax'
  | 'priceMin'
  | 'priceMax';
type NewListControls =
  | NumericFilters
  | 'venues'
  | 'sortDir'
  | 'priceChange24hMin'
  | 'rewardsOnly'
  | 'undated';
type MoversListSort =
  | 'priceChange24h'
  | 'priceChange7d'
  | 'priceChange30d'
  | 'price'
  | 'lifetimeVolume';

export type CatalogQueryContractGuard = [
  Assert<
    IsExact<
      Pick<ResponseMeta, 'sort' | 'sortDir'>,
      { sort?: 'totalVolume' | 'volume'; sortDir?: 'asc' | 'desc' }
    >
  >,
  Assert<
    IsExact<
      MarketSort,
      | 'volume'
      | 'totalVolume'
      | 'liquidity'
      | 'newest'
      | 'closeDate'
      | 'rewardsDailyRate'
      | 'updatedAt'
      | MoversListSort
    >
  >,
  // Rewards ranking and the write-time walk are market-list controls only.
  // Rewards and movers ranking stay on market lists; event lists keep the four shared sorts.
  // 2026-10-31: event lists now also expose totalVolume.
  Assert<
    IsExact<EventSort, Exclude<MarketSort, 'rewardsDailyRate' | 'updatedAt' | MoversListSort>>
  >,
  Assert<IsExact<Extract<FetchEventsParams['sort'], MoversListSort>, never>>,
  Assert<IsExact<Extract<FetchSeriesParams['sort'], MoversListSort>, never>>,
  Assert<IsExact<FetchMarketsParams['rewardsOnly'], boolean | undefined>>,
  Assert<IsExact<FetchMarketsParams['venues'], string[] | undefined>>,
  Assert<IsExact<FetchEventsParams['venues'], string[] | undefined>>,
  Assert<IsExact<FetchMarketsParams['sortDir'], 'asc' | 'desc' | undefined>>,
  Assert<IsExact<FetchEventsParams['sortDir'], 'asc' | 'desc' | undefined>>,
  Assert<IsExact<FetchEventsParams['undated'], FetchMarketsParams['undated']>>,
  Assert<IsExact<ResponseMeta['undated'], FetchEventsParams['undated']>>,
  // 2026-11-10 (T1 review L1): the closed-events pack marker is part of the served meta.
  Assert<
    IsExact<NonNullable<ResponseMeta['closedEventPack']>, { loadedAt: string; captureTime: string }>
  >,
  Assert<IsExact<FetchMarketsParams[NumericFilters], number | undefined>>,
  Assert<IsExact<FetchMarketsParams['priceChange24hMin'], number | undefined>>,
  // 2026-10-31: event lists gain only the two 24h bounds.
  Assert<IsExact<FetchEventsParams['volume24hMin'], number | undefined>>,
  Assert<IsExact<FetchEventsParams['volume24hMax'], number | undefined>>,
  Assert<IsExact<FetchEventsParams['eventAggregates'], boolean | undefined>>,
  // 2026-11-01: the known-member lifetime total sits beside the strict
  // one. It is null only when no matching member is known, so it carries memberCount too.
  Assert<
    IsExact<
      EventAggregates['volumeKnownUsd'],
      { value: number | null; knownMembers: number; memberCount: number }
    >
  >,
  // The strict total and the complete native 24h aggregate keep their existing shapes.
  Assert<
    IsExact<
      Pick<EventAggregates, 'memberCount' | 'volume24h' | 'volumeTotalUsd'>,
      {
        memberCount: number;
        volume24h: {
          value: number | null;
          unit: 'USD' | 'USDC' | 'CONTRACTS' | null;
          knownMembers: number;
        };
        volumeTotalUsd: { value: number | null; knownMembers: number };
      }
    >
  >,
  Assert<
    IsExact<
      Extract<
        keyof FetchEventsParams,
        'liquidityMin' | 'liquidityMax' | 'priceMin' | 'priceMax' | 'priceChange24hMin'
      >,
      never
    >
  >,
  Assert<
    IsExact<
      Extract<keyof FetchSeriesParams, 'volume24hMin' | 'volume24hMax' | 'eventAggregates'>,
      never
    >
  >,
  Assert<
    IsExact<Extract<keyof FetchSeriesParams, NewListControls | 'closeAfter' | 'closeBefore'>, never>
  >,
  Assert<IsExact<FetchSeriesParams['limit'], number | undefined>>,
  Assert<IsExact<Extract<keyof FetchEventParams, NewListControls>, never>>,
  Assert<IsExact<Extract<keyof FetchMarketParams, NewListControls>, never>>,
];

export type MoversContractGuard = [
  Assert<IsExact<PriceChangeWindow, '1m' | '5m' | '15m' | '1h' | '6h' | '24h' | '7d' | '30d'>>,
  Assert<IsExact<MoversDirection, 'gainers' | 'losers'>>,
  Assert<
    IsExact<
      Omit<FetchMoversParams, keyof CursorPaginationParams>,
      {
        profile?: 'landing-relative24h-v1';
        window?: PriceChangeWindow;
        direction?: MoversDirection;
        venues?: string[];
        volume24hMin?: number;
        volume24hMax?: number;
        liquidityMin?: number;
        priceMin?: number;
        priceMax?: number;
      }
    >
  >,
  Assert<IsExact<Pick<FetchMoversParams, keyof CursorPaginationParams>, CursorPaginationParams>>,
  Assert<IsExact<Omit<MoverMarket, 'mover'>, UnifiedMarket>>,
  Assert<
    IsExact<
      Extract<MoverMarket['mover'], { unit: 'probability_delta' }>,
      { outcomeId: string; window: PriceChangeWindow; change: number; unit: 'probability_delta' }
    >
  >,
  Assert<
    IsExact<
      MoversWindowCoverage,
      { eligible: number; evaluated: number; withValue: number; oldestEvaluatedAtMs: number | null }
    >
  >,
  // 2026-10-29: a bounded partial publication ships its own coverage object.
  Assert<
    IsExact<
      MoversPublicationCoverage,
      {
        partial: boolean;
        eligible: number;
        captured: number;
        omitted: number;
        reason: 'outcome_capacity' | 'failed_chunks' | null;
        pastCloseExcluded: number;
        failedChunks: number;
        staleOmitted: number;
        omittedByVenue?: Record<string, number>;
      }
    >
  >,
  Assert<
    IsExact<
      Pick<MoverResponseMeta, 'partial' | 'publication'>,
      { partial?: boolean; publication?: MoversPublicationCoverage }
    >
  >,
  Assert<
    IsExact<
      Pick<
        MoverResponseMeta,
        'asOf' | 'provenance' | 'generation' | 'coverage' | 'bounded' | 'resultLimit' | 'truncated'
      >,
      {
        asOf: string;
        provenance: CatalogProvenance;
        generation: number;
        coverage: Record<PriceChangeWindow, MoversWindowCoverage>;
        bounded: true;
        resultLimit: 10000;
        truncated: boolean;
      }
    >
  >,
  Assert<
    IsExact<
      Pick<ResponseMeta, 'generation' | 'coverage' | 'bounded' | 'resultLimit' | 'truncated'>,
      {
        generation?: number;
        coverage?: Record<PriceChangeWindow, MoversWindowCoverage>;
        bounded?: boolean;
        resultLimit?: number;
        truncated?: boolean;
      }
    >
  >,
  Assert<IsExact<Parameters<ExchangeClient['fetchMovers']>, [params?: FetchMoversParams]>>,
  Assert<IsExact<ReturnType<ExchangeClient['fetchMovers']>, Promise<PageOf<MoverMarket>>>>,
  Assert<IsExact<RouterClient['fetchMovers'], ExchangeClient['fetchMovers']>>,
];
