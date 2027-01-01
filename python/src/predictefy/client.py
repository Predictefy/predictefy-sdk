"""The public SDK surface — a thin typed client over the hosted Predictefy REST API.

Familiar exchange-style ergonomics::

    client = Predictefy(api_key="pk_...")
    client.polymarket.fetch_markets({"limit": 10, "query": "fed"})
    client.exchange("kalshi").fetch_order_book("KXFED-26MAR-T4.00")
    client.router.fetch_markets({"query": "election"})   # all venues
    client.fetch_discrepancies(live=True)                # indicative price discrepancies

Every method is a thin call over the hosted API — zero venue logic here. Responses are
returned as plain dicts/lists (list verbs return a :class:`PageList`, a ``list`` subclass
carrying ``.page`` / ``.meta`` / ``.next_cursor`` / ``.total_count``).
"""

from __future__ import annotations

import json
import math
import os
import re
import threading
import time
import uuid
from datetime import date, datetime, timedelta, timezone
from typing import (
    Any,
    Callable,
    Iterable,
    Iterator,
    Literal,
    Mapping,
    Optional,
    Sequence,
    TypeAlias,
    TypedDict,
    TypeVar,
    Union,
    cast,
)
from urllib.parse import quote

import httpx

from ._http import (
    _DROPPED_CONNECTION_ERRORS,
    _ERROR_BODY_BYTES,
    _MAX_RESPONSE_BYTES,
    TRANSPORT_RETRY_DELAYS_MS,
    HttpClient,
    _assert_safe_path,
    _declared_not_retryable,
    _is_non_finite,
    _json_object,
    _query_text,
    _read_bounded_bytes,
    _refuse_json_constant,
    _unwrap_data,
    _with_query,
    parse_retry_after,
)
from ._pm_scanner_phase3_validators import (
    is_pm_scanner_futures_hedge_result,
    is_pm_scanner_logical_item,
    is_pm_scanner_neg_risk_item,
    is_pm_scanner_opposing_bids_item,
)
from ._pm_scanner_validators import (
    is_pm_scanner_best_odds_item,
    is_pm_scanner_line_movements_item,
    is_pm_scanner_low_hold_item,
    is_pm_scanner_middles_item,
    is_pm_scanner_plus_ev_item,
)
from ._read_boundary import (
    serialize_csv_list_items,
    unwrap_object_response,
    with_normalized_batch_ids,
)
from .agents import AgentsClient
from .errors import (
    NetworkError,
    PredictefyError,
    ValidationError,
    _MaskedSecret,
    redact_url_userinfo,
    validate_api_key,
)
from .feeds import (
    FeedDirectoryEntry,
    FeedMarket,
    FeedOracleRound,
    FeedTicker,
    FetchFeedHistoricalPricesParams,
)
from .pm_scanner import (
    PmScannerArbitragePage,
    PmScannerArbitrageParams,
    PmScannerBestOddsPage,
    PmScannerBestOddsParams,
    PmScannerFeed,
    PmScannerLineMovementsPage,
    PmScannerLineMovementsParams,
    PmScannerLowHoldPage,
    PmScannerLowHoldParams,
    PmScannerMiddlesPage,
    PmScannerMiddlesParams,
    PmScannerPlusEvPage,
    PmScannerPlusEvParams,
    build_pm_scanner_query,
    is_pm_scanner_arbitrage_item,
    validate_pm_scanner_page,
)
from .pm_scanner_phase3 import (
    PmScannerFuturesHedgeRequest,
    PmScannerFuturesHedgeResult,
    PmScannerLogicalPage,
    PmScannerLogicalParams,
    PmScannerNegRiskPage,
    PmScannerNegRiskParams,
    PmScannerOpposingBidsPage,
    PmScannerOpposingBidsParams,
    PmScannerPhase3Feed,
    build_pm_scanner_futures_hedge_body,
    build_pm_scanner_phase3_query,
)
from .signers import _caller_auth
from .sports import (
    SportsFacetsResponse,
    SportsFixtureResponse,
    SportsFixtureStatus,
    SportsLaunchesResponse,
    SportsLineTeam,
    SportsPriceHistoryResponse,
    SportsScreenMarketType,
    SportsScreenSort,
)
from .volume_reporter import SdkVolumeReporter

#: The hosted Predictefy Unified Data API.
DEFAULT_BASE_URL = "https://data.predictefy.com"

#: The hosted Predictefy execution service. It is the default ``exec_base_url`` only while
#: ``base_url`` is the hosted ``DEFAULT_BASE_URL``; the reads API does NOT proxy execution.
PREDICTEFY_EXEC_BASE_URL = "https://exec.predictefy.com"

#: Marks an omitted ``exec_base_url``, so an explicit ``None`` can mean "keep execution off".
_EXEC_BASE_URL_OMITTED: Any = object()

#: The 16 product venues served by the hosted API (plus ``router``, the all-venues union).
#: Smarkets went dark on 2026-09-02 (not served; the API answers 404 EXCHANGE_NOT_AVAILABLE) and
#: left the documented enum; ``client.smarkets`` stays as an accessor for source compatibility.
#: Mirrors the ``Exchange`` path-parameter enum in ``packages/reads/openapi.yaml`` — the
#: documented set — and is asserted against it in ``tests/test_methods.py``.
EXCHANGES = (
    "polymarket",
    "kalshi",
    "opinion",
    "myriad",
    "gemini",
    "hyperliquid",
    "limitless",
    "polymarket_us",
    "rain",
    "predictfun",
    "sxbet",
    # Phase-1 read venues (#641/#644/#647): catalog reads and real order books on all
    # three, plus a public tape on Pascal. XO/PRED answer 501 NOT_SUPPORTED for
    # fetchTrades. Hosted execution is separate from this read-only client: Pascal and
    # XO were armed 2026-08-15, PRED stays darked since 2026-08-13.
    "pascal",
    "xo",
    "pred",
    # Keyless reads plus a server execution lane armed 2026-08-15 (build + submit).
    "predictstreet",
    # 17th venue (#988): joined the Exchange enum 2026-08-22; ingest walks start same day.
    "novig",
)

# A JSON object param bag (marketId, limit, query, …) or None.
Params = Optional[Mapping[str, Any]]
JsonDict = dict[str, Any]
SearchMode = Literal["lexical", "semantic", "hybrid"]
MatchSort = Literal["priceDifference", "similarity"]
# 2026-10-19 (cluster volume): Only market clusters rank by the stored USD sum.
MatchedClusterSort = Literal["spread", "similarity", "venues", "newest", "volume"]
MarketSort: TypeAlias = Literal[
    "volume", "totalVolume", "liquidity", "newest", "closeDate", "rewardsDailyRate", "updatedAt",
    "priceChange24h", "priceChange7d", "priceChange30d", "price", "lifetimeVolume",
]
PriceChangeWindow: TypeAlias = Literal["1m", "5m", "15m", "1h", "6h", "24h", "7d", "30d"]
MoversDirection: TypeAlias = Literal["gainers", "losers"]
Volume24hSource: TypeAlias = Literal["venue", "derived_cumulative", "derived_tape"]
Volume24hCapability: TypeAlias = Union[Volume24hSource, Literal[False]]
# MKT-IMG D4: where ``imageResolved`` came from. ``venue`` is the venue's own art (the URL ``image``
# held when the image stage last ran); ``league``/``team``/``sibling``/``category`` are stored substitutes; ``series`` and
# ``event`` are reserved.
ImageSource: TypeAlias = Literal["venue", "series", "event", "league", "team", "sibling", "category"]
#: One kind per /v1/history/replay request — the three keysets cannot share a cursor.
ReplayKind: TypeAlias = Literal["tob", "trades", "candles"]
#: A replay window bound: ISO-8601 string, epoch milliseconds, or a ``datetime``.
ReplayTimestamp: TypeAlias = Union[str, int, datetime]


class Volume24hAggregateSource(TypedDict):
    """Provenance summary for an event's sum of member-market 24-hour volumes."""

    sources: list[Volume24hSource]
    partial: bool


class FetchMoversParams(TypedDict, total=False):
    """Open markets ranked by captured probability delta, with native volume bounds."""

    # 2026-10-29 (card 563): #2477 added the opt-in measured-relative landing profile.
    profile: Literal["landing-relative24h-v1"]
    window: PriceChangeWindow
    direction: MoversDirection
    venues: list[str]
    volume24hMin: float
    volume24hMax: float
    liquidityMin: float
    priceMin: float
    priceMax: float
    limit: int
    offset: int
    page: int
    cursor: str
    snapshotTTL: int


RewardProgramType: TypeAlias = Literal["liquidity", "maker_rebate", "volume", "points", "fee_share"]


class _RewardAmountFields(TypedDict):
    kind: Literal["budget", "rate"]
    # Exact decimal strings preserve native units without conversion or pool allocation.
    value: str
    unit: str


class RewardAmount(_RewardAmountFields):
    currency: Optional[str]


class _PointsRewardAmount(_RewardAmountFields):
    currency: None


class _RequiredRewardPeriod(TypedDict):
    start: Optional[str]
    end: Optional[str]


class RewardPeriod(_RequiredRewardPeriod, total=False):
    cadence: str


class RewardConstraint(TypedDict):
    name: str
    value: str
    unit: str
    basis: str


class RewardSource(TypedDict):
    url: str
    observedAt: str


class _RewardProgramFacts(TypedDict):
    id: str
    # Shared pool references must never be summed as per-market money.
    poolId: str
    scope: Literal["market", "event", "category", "product"]
    period: RewardPeriod
    constraints: list[RewardConstraint]
    source: RewardSource
    provenance: Literal["published", "derived"]


class _PointsRewardProgram(_RewardProgramFacts):
    type: Literal["points"]
    amount: _PointsRewardAmount


class _CurrencyRewardProgram(_RewardProgramFacts):
    type: Literal["liquidity", "maker_rebate", "volume", "fee_share"]
    amount: RewardAmount


# Points carry no currency and never enter a USD sort or filter.
RewardProgram: TypeAlias = Union[_PointsRewardProgram, _CurrencyRewardProgram]


class MarketRewards(TypedDict):
    coverage: Literal["verified", "none", "unknown"]
    programs: list[RewardProgram]


class FetchMarketsParams(TypedDict, total=False):
    """Optional fetchMarkets parameters, including the semantic-search mode.

    closeAfter and closeBefore are exclusive bounds accepting str, int, datetime or date.
    Strings accept epoch milliseconds (not seconds), YYYY-MM-DD (UTC midnight), or RFC 3339
    with Z or a +HH:MM/-HH:MM offset. Strings and epoch-millisecond integers pass through unchanged.
    Datetimes must be timezone-aware; naive datetimes raise ValueError.
    Aware datetimes use UTC with millisecond precision. Dates use YYYY-MM-DD.
    2026-10-05: A page from a server that ignored the bounds raises PredictefyError code
    CLOSE_BOUNDS_IGNORED (a returned market with no resolutionDate, one outside the window, or a
    sent bound this client cannot read, which a current server answers 400 to).
    2026-10-19 (terminal catalog): ids is one ordered list of up to 80 venue-prefixed market ids,
    serialized as one comma-separated query value; the response keeps the requested order.
    """

    closeAfter: Union[str, int, datetime, date]
    closeBefore: Union[str, int, datetime, date]
    undated: Literal["exclude", "include", "only"]
    ids: list[str]
    updatedAfter: str
    sort: MarketSort
    sortDir: Literal["asc", "desc"]
    venues: list[str]
    volume24hMin: float
    volume24hMax: float
    liquidityMin: float
    liquidityMax: float
    priceMin: float
    priceMax: float
    # Inclusive signed probability delta in [-1, 1]; missing references do not match.
    priceChange24hMin: float
    rewardsOnly: bool
    # Active native programme membership, independent of stored USD daily-rate controls.
    # SQL fallback requires active status on an open-scoped catalog and at most 5,000 candidates.
    # Unsupported status or overflow returns non-retryable 400; catalog not ready returns retryable 503.
    incentives: Union[Literal["any"], list[RewardProgramType]]
    status: Literal["active", "inactive", "closed", "resolved", "all"]
    query: str
    searchIn: Literal["title", "description", "both"]
    # word matches whole tokens; prefix needs searchMode=lexical and searchIn=title or absent.
    searchMatch: Literal["word", "prefix"]
    # 2026-11-07: Semantic/hybrid require query; vector timeouts or unavailable vector support
    # serve lexical results with meta["searchFallback"], retained on cursor pages.
    searchMode: SearchMode
    category: str
    categories: list[str]
    excludeCategories: list[str]
    tags: list[str]
    excludeTags: list[str]
    marketId: str
    slug: str
    eventId: str
    outcomeId: str
    limit: int
    offset: int
    page: int
    cursor: str
    snapshotTTL: int


# 2026-10-05: Event callers need the same close-bound units and timezone policy as markets.
class FetchEventsParams(TypedDict, total=False):
    """Optional fetchEvents parameters, including exclusive member-market close bounds.

    closeAfter and closeBefore accept str, int, datetime or date.
    Strings accept epoch milliseconds (not seconds), YYYY-MM-DD (UTC midnight), or RFC 3339
    with Z or a +HH:MM/-HH:MM offset. Strings and epoch-millisecond integers pass through unchanged.
    Datetimes must be timezone-aware; naive datetimes raise ValueError.
    Aware datetimes use isoformat(). Dates use YYYY-MM-DD.
    2026-10-05: A page from a server that ignored the bounds raises PredictefyError code
    CLOSE_BOUNDS_IGNORED (a dated member outside the window, an undated member unless undated=include, or a
    sent bound this client cannot read, which a current server answers 400 to).
    """

    topicProfile: Literal["event-native-topic-v1"]
    topic: Literal["iran", "geopolitics"]
    searchProfile: Literal["event-keyword-full-v1"]
    searchMode: Literal["lexical"]
    searchMatch: Literal["word"]
    closeAfter: Union[str, int, datetime, date]
    closeBefore: Union[str, int, datetime, date]
    # Applied before grouping. exclude/default retains unknown dates unless bounds are set;
    # include retains them beside dated matches. only selects unknown dates and rejects bounds.
    # Explicit modes are acknowledged by meta.undated, including empty pages.
    undated: Literal["exclude", "include", "only"]
    venues: list[str]
    status: Literal["active", "inactive", "closed", "resolved", "all"]
    sort: Literal["volume", "totalVolume", "newest", "liquidity", "closeDate"]
    sortDir: Literal["asc", "desc"]
    category: str
    categories: list[str]
    excludeCategories: list[str]
    tags: list[str]
    excludeTags: list[str]
    query: str
    q: str
    series: str
    volume24hMin: float
    volume24hMax: float
    eventAggregates: bool
    limit: int
    # Child markets per event on event lists only, from 1 to 100; server default 20.
    marketsLimit: int
    offset: int
    page: int
    cursor: str
    snapshotTTL: int


PriceCandleSource = Literal["official", "onchain", "write-forward", "derived"]
PriceCandleSourceType = Literal[
    "true-candle", "point-derived", "trade-derived", "rest-derived", "book-derived", "rollup"
]
PriceCandleQuality = Literal["ok", "partial", "suspect", "mixed"]
ArbitrageLegSide = Literal["yes", "no"]
ArbitrageLegReason = Literal[
    "unverified_fees",
    "market_not_open",
    "synthetic_book",
    "book_unavailable",
    "no_asks",
    "insufficient_depth",
    "below_min_order_value",
]
ArbitrageResolutionReason = Literal[
    "", "threshold_conflict", "stage_conflict", "source_conflict"
]
ArbitrageLabel = Literal["arbitrage", "indicative price discrepancy"]


class FetchArbitrageParams(TypedDict, total=False):
    """Optional fetchArbitrage query parameters, matching the OpenAPI contract.

    Stake sizing is available only where supported. A USD budget must
    be positive, at most 1,000,000, and have at most 2 decimals; limit must be <= 100
    with stake. Sizing adds no credits to the existing request weight.
    """

    contracts: int
    stake: float
    category: str
    executableOnly: bool
    venue: str
    venues: Union[str, list[str]]
    limit: int
    offset: int
    page: int
    cursor: str
    snapshotTTL: int


class FetchMarketMatchesParams(TypedDict, total=False):
    """Optional fetchMarketMatches/fetchMatches lookup or browse filters."""

    marketId: str
    slug: str
    category: str
    minSimilarity: float
    query: str
    # 2026-10-05: Browse only; both legs must be on these venues (at least two distinct).
    # The server answers 400 for a venue it does not serve. page.meta["pairVenues"] lists
    # the venues the server applied; if it is missing, the filter was not applied.
    pairVenues: Union[str, list[str]]
    sort: MatchSort
    limit: int
    offset: int


class FetchMatchedMarketsParams(TypedDict, total=False):
    """Optional fetchMatchedMarkets/fetchMatchedPrices browse filters."""

    category: str
    minSimilarity: float
    minDifference: float
    query: str
    # 2026-10-05: Browse only; both legs must be on these venues (at least two distinct).
    # The server answers 400 for a venue it does not serve. page.meta["pairVenues"] lists
    # the venues the server applied; if it is missing, the filter was not applied.
    pairVenues: Union[str, list[str]]
    sort: MatchSort
    limit: int
    offset: int


class FetchMatchedMarketClustersParams(TypedDict, total=False):
    """Optional filters for the stored market-cluster projection."""

    marketId: str
    slug: str
    query: str
    category: str
    relation: Literal["identity", "subset", "superset"]
    relations: Union[str, list[str]]
    minSimilarity: float
    venues: Union[str, list[str]]
    excludeVenues: Union[str, list[str]]
    minVenues: int
    hasDiscrepancy: bool
    updatedSince: Union[str, datetime]
    includeRawMatches: bool
    status: Literal["open", "closed", "all"]
    sort: MatchedClusterSort
    limit: int
    offset: int
    page: int


class _RequiredCompareMarketPricesByMarketId(TypedDict):
    marketId: str


class _CompareMarketPricesByMarketId(_RequiredCompareMarketPricesByMarketId, total=False):
    slug: str
    live: bool
    limit: int
    offset: int


class _RequiredCompareMarketPricesBySlug(TypedDict):
    slug: str


class _CompareMarketPricesBySlug(_RequiredCompareMarketPricesBySlug, total=False):
    marketId: str
    live: bool
    limit: int
    offset: int


CompareMarketPricesParams: TypeAlias = Union[
    _CompareMarketPricesByMarketId, _CompareMarketPricesBySlug
]


class _RequiredFetchHedgesByMarketId(TypedDict):
    marketId: str


class _FetchHedgesByMarketId(_RequiredFetchHedgesByMarketId, total=False):
    slug: str
    limit: int
    offset: int


class _RequiredFetchHedgesBySlug(TypedDict):
    slug: str


class _FetchHedgesBySlug(_RequiredFetchHedgesBySlug, total=False):
    marketId: str
    limit: int
    offset: int


FetchHedgesParams: TypeAlias = Union[_FetchHedgesByMarketId, _FetchHedgesBySlug]
RelatedRelation = Literal["subset", "superset"]


class _RequiredFetchRelatedMarketsByMarketId(TypedDict):
    marketId: str


class _FetchRelatedMarketsByMarketId(_RequiredFetchRelatedMarketsByMarketId, total=False):
    slug: str
    category: str
    relation: RelatedRelation
    relations: str
    limit: int
    offset: int


class _RequiredFetchRelatedMarketsBySlug(TypedDict):
    slug: str


class _FetchRelatedMarketsBySlug(_RequiredFetchRelatedMarketsBySlug, total=False):
    marketId: str
    category: str
    relation: RelatedRelation
    relations: str
    limit: int
    offset: int


FetchRelatedMarketsParams: TypeAlias = Union[
    _FetchRelatedMarketsByMarketId, _FetchRelatedMarketsBySlug
]


class RangeFilter(TypedDict, total=False):
    min: float
    max: float


PriceOutcome = Literal["yes", "no", "up", "down"]


class _RequiredPriceFilter(TypedDict):
    outcome: PriceOutcome


class PriceFilter(_RequiredPriceFilter, total=False):
    min: float
    max: float


class ResolutionDateFilter(TypedDict, total=False):
    before: Union[str, int, float]
    after: Union[str, int, float]


class MarketFilterCriteria(TypedDict, total=False):
    text: str
    searchIn: list[Literal["title", "description", "category", "tags", "outcomes"]]
    volume24h: RangeFilter
    volume: RangeFilter
    liquidity: RangeFilter
    openInterest: RangeFilter
    resolutionDate: ResolutionDateFilter
    category: str
    tags: list[str]
    canonicalCategory: str
    canonicalTags: list[str]
    price: PriceFilter
    priceChange1m: PriceFilter
    priceChange5m: PriceFilter
    priceChange15m: PriceFilter
    priceChange1h: PriceFilter
    priceChange6h: PriceFilter
    priceChange24h: PriceFilter
    priceChange7d: PriceFilter
    priceChange30d: PriceFilter


class EventFilterCriteria(TypedDict, total=False):
    text: str
    searchIn: list[Literal["title", "description", "category", "tags"]]
    category: str
    tags: list[str]
    canonicalCategory: str
    canonicalTags: list[str]
    marketCount: RangeFilter
    totalVolume: RangeFilter


class _RequiredQualifyDiscrepancyParams(TypedDict):
    clusterId: str
    size: float


class QualifyDiscrepancyParams(_RequiredQualifyDiscrepancyParams, total=False):
    """GET /v1/discrepancies/{clusterId}/qualification parameters."""

    venues: list[str]


class FetchTagsParams(TypedDict, total=False):
    """Optional fetchTags query parameters, matching the taxonomy route."""

    category: str


class FetchPortfolioParams(TypedDict, total=False):
    """GET /v1/portfolio parameters."""

    address: str
    venues: list[str]


# -- Paper trading (/v1/paper/*) ---------------------------------------------
# A simulated per-account trading surface, open to a personal key with the `read` or
# `trade` scope (real-money execution stays `trade`-only). A 404 ROUTE_NOT_FOUND
# means the operator has switched paper trading off.

PaperOrderSide = Literal["buy", "sell"]
PaperOrderTif = Literal["GTC", "IOC", "FOK"]
PaperOrderStatus = Literal[
    "open", "partially_filled", "filled", "canceled", "expired", "rejected"
]


class _RequiredPaperOrderCreateParams(TypedDict):
    venue: str
    marketId: str
    outcomeId: str
    side: PaperOrderSide
    price: float
    size: float


class PaperOrderCreateParams(_RequiredPaperOrderCreateParams, total=False):
    """POST /v1/paper/orders body. The ``Idempotency-Key`` header is REQUIRED alongside it."""

    tif: PaperOrderTif
    expiresAt: str
    clientOrderId: str


class _RequiredCanonicalCategory(TypedDict):
    slug: str
    label: str
    marketCount: int
    volume24h: float


class CanonicalCategory(_RequiredCanonicalCategory, total=False):
    """One canonical category returned by fetchCategories."""

    # Omitted when the aggregate spans missing or mixed provenance.
    volume24hSource: Volume24hAggregateSource


class CanonicalTag(TypedDict):
    """One canonical tag returned by fetchTags."""

    slug: str
    label: str
    category: str
    marketCount: int


#: One exchange-style capability value: true, false, or ``'emulated'`` (a reconstructed
#: book or a disclosed chain-scan stream rather than a native venue feed).
Capability: TypeAlias = Union[bool, Literal["emulated"]]


class ExchangeHas(TypedDict):
    """The venue's per-verb capability map (``has``) — honest adapter flags, never claims.

    Account/create verbs are false on this reads origin; ``buildOrder``/``submitOrder``/
    ``cancelOrder`` are plain booleans derived from the isolated execution registry.
    """

    # False means Predictefy has no honest serving mechanism for this venue.
    volume24h: Volume24hCapability
    fetchMarkets: Capability
    fetchMarket: Capability
    fetchMarketsPaginated: Capability
    fetchCategories: Capability
    fetchTags: Capability
    fetchOrderBook: Capability
    fetchOrderBooks: Capability
    getExecutionPrice: Capability
    getExecutionPriceDetailed: Capability
    fetchTrades: Capability
    fetchOHLCV: Capability
    createOrder: Capability
    cancelOrder: bool
    fetchOrder: Capability
    fetchOpenOrders: Capability
    fetchClosedOrders: Capability
    fetchAllOrders: Capability
    fetchMyTrades: Capability
    fetchPositions: Capability
    fetchBalance: Capability
    buildOrder: bool
    submitOrder: bool
    watchOrderBook: Capability
    watchOrderBooks: Capability
    unwatchOrderBook: Capability
    watchTrades: Capability
    traderTrades: Capability
    holders: Capability
    leaderboard: Capability
    walletProfile: Capability
    smartMoney: Capability


class EventMetadata(TypedDict):
    """Venue-native event metadata (Kalshi only) — ``raw`` is the venue body unchanged."""

    venue: str
    eventId: str
    nativeEventId: str
    provenance: JsonDict
    asOf: str
    raw: JsonDict


class VenueMetricValue(TypedDict):
    """One sourced venue metric at its latest available reporting date."""

    value: float
    asOf: str
    source: str


class _VenueMetricDayValueRequired(TypedDict):
    value: Optional[float]
    asOf: Optional[str]
    source: Optional[str]


class VenueMetricDayValue(_VenueMetricDayValueRequired, total=False):
    """One metric on one UTC day. ``reason`` is present only when no value is stored."""

    reason: str


class VenueMetricDay(TypedDict):
    """One venue's metrics on one UTC day."""

    venue: str
    date: str
    metrics: dict[str, VenueMetricDayValue]


class _VenueMetricsResponseRequired(TypedDict):
    venues: dict[str, dict[str, VenueMetricValue]]


# ``from`` is a Python keyword, so the optional series keys use the functional form
# (the same pattern as OrderBookCoverage below).
_VenueMetricsSeries = TypedDict(
    "_VenueMetricsSeries",
    {"from": str, "to": str, "series": list[VenueMetricDay]},
    total=False,
)


class VenueMetricsResponse(_VenueMetricsResponseRequired, _VenueMetricsSeries):
    """Venue metrics grouped by Predictefy venue ID and metric name.

    The ``from``, ``to`` and ``series`` keys appear only when a daily range is requested.
    """


CoverageMechanism = Literal[
    "ws-lossless",
    "ws-top20",
    "rest-adaptive",
    "rest-top-of-book",
    "synthetic-spot",
]


class _RequiredMarketOutcomeCoverage(TypedDict):
    mechanism: CoverageMechanism
    tapeSince: Optional[str]
    effectiveIntervalMs: Optional[int]
    gaps24h: int
    lastGapAt: Optional[str]


class MarketOutcomeCoverage(_RequiredMarketOutcomeCoverage, total=False):
    """Per-outcome tape coverage metadata."""

    pass


class _RequiredMarketOutcome(TypedDict):
    outcomeId: str
    label: str
    price: Optional[float]


class MarketOutcome(_RequiredMarketOutcome, total=False):
    """One outcome on a normalized market."""

    # The label to show. Derived from the cross-venue catalog when a trusted canonical name
    # exists; current servers always send it, and it is optional for older-server tolerance.
    displayLabel: str
    # A compact team code for dense layouts, present only when a trusted code exists.
    displayShortLabel: str
    side: Literal["yes", "no"]
    priceUnavailable: bool
    priceBasis: str
    marketId: str
    # Venue-stated art for this outcome (a team logo on a sports leg), https; present only when stated.
    image: str
    priceChange1m: Optional[float]
    priceChange5m: Optional[float]
    priceChange15m: Optional[float]
    priceChange1h: Optional[float]
    priceChange6h: Optional[float]
    priceChange24h: Optional[float]
    priceChange7d: Optional[float]
    priceChange30d: Optional[float]
    coverage: Optional[MarketOutcomeCoverage]
    metadata: JsonDict


class CollateralToken(TypedDict, total=False):
    """Published collateral identity; absent members are never defaulted."""

    # EVM address as published, preserving case.
    address: str
    # Token decimal count, an integer from 0 through 36.
    decimals: int
    # Published symbol, 1 to 32 characters, excluding blank strings and control characters.
    symbol: str


class _RequiredUnifiedMarket(TypedDict):
    """Venue metrics, creation time and resolved image provenance remain present when unknown."""

    # Venue creation instant as an RFC 3339 date-time in UTC with millisecond precision; None means no validated stored value.
    createdAt: Optional[str]
    # None means the venue publishes no such figure; 0 is a real venue-published zero.
    volume24h: Optional[float]
    liquidity: Optional[float]
    # MKT-IMG D8: the picture to show and why; both None until the matcher's image-resolve stage ran.
    imageResolved: Optional[str]
    imageSource: Optional[ImageSource]
    # 2026-11-07: the venue's stated expected settlement instant (RFC 3339, UTC); None when unstated.
    expectedResolutionDate: Optional[str]
    # 2026-11-08: True when the market is open and its stored close date has passed; always present.
    closeDatePassed: bool


class UnifiedMarket(_RequiredUnifiedMarket, total=False):
    """One normalized market returned by the catalog endpoints."""

    marketId: str
    title: str
    # 2026-11-08: a title to show as is; the event name and the market title, or the title alone
    # when it already names the event or no event name is known. Multi-leg combo markets keep
    # their own title. Older servers omit it.
    displayTitle: str
    description: str
    outcomes: list[MarketOutcome]
    # Metric-specific provenance; omitted until a source-aware value is available.
    volume24hSource: Volume24hSource
    # 2026-10-05: Expose finite USD volume (USDC at par); otherwise None.
    volume24hUsd: Optional[float]
    # 2026-10-05: Identify native units; None for unsupported or unknown units.
    volume24hUnit: Optional[Literal["usd", "usdc", "contracts"]]
    # 2026-10-05: Separate volume freshness from quotes (ISO date-time); None when unknown.
    volume24hAsOf: Optional[str]
    # 2026-10-05: Track oldest cached enrichment (ISO date-time); None without enrichment or in SQL.
    priceChangeAsOf: Optional[str]
    priceChange24h: Optional[float]
    dollarVolume24h: Optional[float]
    dollarVolume24hBasis: Literal["exact", "estimated", "unknown"]
    # 2026-10-19 (terminal catalog): row write time (RFC 3339, UTC); older servers may omit it.
    updatedAt: str
    url: str
    eventId: str
    slug: str
    resolutionDate: Optional[str]
    volume: float
    volumeUnit: str
    volumeAsOf: str
    openInterest: Optional[float]
    openInterestUnit: Optional[str]
    # Optional for older servers. Native points and budgets never become USD daily rates.
    rewards: MarketRewards
    rewardsDailyRate: Optional[float]
    image: Optional[str]
    # Parent event artwork, separate from the market's own image.
    eventImage: Optional[str]
    eventTitle: Optional[str]
    eventSlug: Optional[str]
    category: str
    tags: list[str]
    canonicalCategory: Optional[str]
    canonicalTags: list[str]
    # Price increment in decimal probability units (0, 1]. Rain publishes none, so it remains absent.
    tickSize: float
    # Reserved minimum in venue-published units. No venue publishes it today; absent, including for Rain.
    minOrderSize: float
    status: str
    # Rain venue-published EVM market address, preserving case; omitted when unavailable, absent elsewhere.
    contractAddress: str
    # Rain execution collateral from pool token fields; absent elsewhere or when unpublished.
    collateralToken: CollateralToken
    sourceMetadata: JsonDict
    sourceExchange: str
    yes: JsonDict
    no: JsonDict
    up: JsonDict
    down: JsonDict
    # Price observation time. Polymarket uses the later snapshot or verified observation, never later than now.
    asOf: Optional[str]
    provenance: JsonDict
    capabilities: JsonDict
    catalogObservation: Optional[JsonDict]


# 2026-10-29 (card 563): public name for the legacy branch, so typed callers can name the
# probability-delta shape without importing a private symbol.
class ProbabilityDeltaMover(TypedDict):
    outcomeId: str
    window: PriceChangeWindow
    change: float
    unit: Literal["probability_delta"]


# 2026-10-29 (card 563): old private name kept as an alias for existing internal references.
_Mover = ProbabilityDeltaMover


# 2026-10-29 (card 563): #2477 added the measured-relative landing profile. Native outcome
# identity is optional because only venues with a verified native binding emit it.
class _RequiredRelativeLandingMover(TypedDict):
    marketKey: str
    outcomeId: str
    window: Literal["24h"]
    change: float
    unit: Literal["relative_change"]
    profile: Literal["landing-relative24h-v1"]
    referencePrice: float
    currentPrice: float
    referenceAtMs: float
    currentAtMs: float
    evaluatedAtMs: float
    currentSource: Literal["catalog", "overlay", "tape"]


class RelativeLandingMover(_RequiredRelativeLandingMover, total=False):
    """A measured relative 24h mover; reference and current prices are captured inputs."""

    # 2026-10-29 (card 563): SX Bet hash#0/#1 or Hyperliquid native YES/NO coin index.
    nativeOutcomeIndex: Literal[0, 1]
    # Validated native ID; other venue representatives omit it.
    nativeOutcomeId: str


class MoverMarket(UnifiedMarket):
    """A catalog market with the representative change captured for its ranking."""

    # 2026-10-29 (card 563): the spec's oneOf keeps the legacy probability delta first
    # and the measured relative profile second; that order is part of the contract.
    mover: Union[ProbabilityDeltaMover, RelativeLandingMover]


class MoversWindowCoverage(TypedDict):
    eligible: int
    evaluated: int
    withValue: int
    oldestEvaluatedAtMs: Optional[int]


# Window names cannot be Python identifiers; the functional form keeps every key required.
_MoversCoverage = TypedDict(
    "_MoversCoverage",
    {
        "1m": MoversWindowCoverage,
        "5m": MoversWindowCoverage,
        "15m": MoversWindowCoverage,
        "1h": MoversWindowCoverage,
        "6h": MoversWindowCoverage,
        "24h": MoversWindowCoverage,
        "7d": MoversWindowCoverage,
        "30d": MoversWindowCoverage,
    },
)


# 2026-11-20: mirrors the OpenAPI CatalogProvenance enum, which markets and events share, so
# it lists "overlay-stale" (the Kalshi stale overlay tier) although movers never emit it.
class _MoverProvenance(TypedDict):
    source: Literal["venue-rest", "predictefy-live", "fixture", "overlay", "overlay-stale"]


# 2026-10-29 (card 563): per-venue outcome counts for the measured-relative profile.
class _MoversMeasuredCoverage(TypedDict):
    eligible: int
    measured: int
    unavailable: int


# 2026-10-29 (card 576): counts for a bounded partial publication served instead of a 503.
class _RequiredMoversPublicationCoverage(TypedDict):
    partial: bool
    eligible: int
    captured: int
    omitted: int
    # Deprecated. Always null. Use `partial` to know whether the list is incomplete.
    reason: Optional[Literal["outcome_capacity", "failed_chunks"]]
    pastCloseExcluded: int
    # Deprecated. Always 0. Use `partial` and `omitted`.
    failedChunks: int
    staleOmitted: int


class MoversPublicationCoverage(_RequiredMoversPublicationCoverage, total=False):
    """Per-venue omitted counts; present only when the producer breaks them out."""

    omittedByVenue: dict[str, int]


class _RequiredMoverResponseMeta(TypedDict):
    """Required publication metadata; totals count at most resultLimit matching rows."""

    asOf: str
    provenance: _MoverProvenance
    generation: int
    coverage: _MoversCoverage
    bounded: Literal[True]
    resultLimit: Literal[10000]
    truncated: bool


class MoverResponseMeta(_RequiredMoverResponseMeta, total=False):
    """Optional metadata, including acknowledgements for the explicit relative profile.

    2026-10-29 (card 576): a bounded partial publication also carries its own coverage.
    """

    # WHY (2026-11-06, card 755): total=False makes these NotRequired on Python 3.10 too.
    freshness: Literal["fresh", "bounded_stale"]
    ageSeconds: int
    hardExpiresAt: str

    # 2026-10-29 (card 563): #2477 added these; #2478 widened rowPolicy to two policies.
    profile: Literal["landing-relative24h-v1"]
    unit: Literal["relative_change"]
    window: Literal["24h"]
    rowPolicy: Literal[
        "representative-sxbet-both-predictfun-index1-v1",
        "representative-sxbet-predictfun-hyperliquid-native-v1",
    ]
    volumePolicy: Literal["native-24h-floor-v1"]
    volume24hMin: Literal[100, 500]
    venues: list[str]
    measuredCoverage: dict[str, _MoversMeasuredCoverage]
    # 2026-10-29 (card 576): true when coverage ships with a partial publication.
    partial: bool
    publication: MoversPublicationCoverage


class _RequiredUnifiedEvent(TypedDict):
    id: str
    title: str
    description: str
    slug: str
    markets: list[UnifiedMarket]
    # Full matching member count before the event-list cap.
    marketCount: int
    # True when matching members were omitted; detail and series stay complete.
    marketsTruncated: bool
    # Venue creation instant as an RFC 3339 date-time in UTC with millisecond precision; None means no validated stored value.
    createdAt: Optional[str]
    volume24h: Optional[float]
    # 2026-10-19 (event volume): retain the camel-case wire key, including an explicit None.
    venueVolume24h: Optional[float]
    # 2026-12-30 (DI1 event volume): venue-reported lifetime parent event USD volume
    # (including closed/resolved and truncated sub-markets) when available, else None.
    venueVolume: Optional[float]
    url: str
    canonicalCategory: Optional[str]
    canonicalTags: list[str]


class UnifiedEvent(_RequiredUnifiedEvent, total=False):
    """One catalog-derived event with optional aggregate volume provenance."""

    # 2026-11-10 (Terminal T8): the stored instant the flag-on New order ranks on.
    newestAt: Optional[str]
    # 2026-11-10 (Terminal T8): the stored fact behind newestAt.
    newestAtSource: Optional[Literal["venue-event", "venue-market", "first-seen"]]
    volume24hSource: Volume24hAggregateSource
    # 2026-10-05: Require every member's USD volume (USDC at par) and a finite sum; otherwise None.
    volume24hUsd: Optional[float]
    # 2026-10-05: Identify common units; None for mixed, unsupported or unknown units.
    volume24hUnit: Optional[Literal["usd", "usdc", "contracts"]]
    # 2026-10-05: Track oldest contributing volume (ISO date-time); None if absent or any age is unknown.
    volume24hAsOf: Optional[str]
    # 2026-10-05: Track oldest member enrichment (ISO date-time); None without enrichment or in SQL.
    priceChangeAsOf: Optional[str]
    volume: float
    image: str
    category: str
    tags: list[str]
    sourceExchange: str
    sourceMetadata: JsonDict
    asOf: Optional[str]
    provenance: JsonDict


_SettlementTerm: TypeAlias = Literal[
    "resolves_no", "resolves_yes", "fifty_fifty", "last_fair_price", "void_refund", "stays_open", "not_stated"
]


class DisruptionSettlementClause(TypedDict):
    term: _SettlementTerm
    cutoff: Optional[str]
    source: Literal["market_text", "house_rule"]


class WinThresholdCancellationClause(TypedDict):
    term: Literal["resolves_by_win_threshold"]
    cutoff: str
    source: Literal["market_text"]
    ifThresholdMet: Literal["yes"]
    otherwise: Literal["no"]


class VenueDisruptionDisclosure(TypedDict):
    venue: str
    postponement: DisruptionSettlementClause
    cancellation: Union[DisruptionSettlementClause, WinThresholdCancellationClause]


class DisruptionDisclosure(TypedDict):
    code: Literal["disruption_terms_differ"]
    message: str
    venues: list[VenueDisruptionDisclosure]


class TieDisclosureVenue(TypedDict):
    venue: str
    term: _SettlementTerm
    cutoff: Optional[str]
    source: Literal["market_text", "house_rule"]
    condition: Literal["tie", "draw", "no_contest"]
    evidence: str


class TieDisclosure(TypedDict):
    code: Literal["tie_terms_differ"]
    message: str
    venues: list[TieDisclosureVenue]


class MatchedMarketPair(TypedDict, total=False):
    # the venues settle differently if the event ends in a tie, a draw or a no contest
    tieDisclosure: Optional[TieDisclosure]
    # Some game-winner markets list the two teams as outcomes and have no Yes or No. For these, a matched pair compares one team's outcome with the same team's win market on the other venue. The fields selectedOutcomeIdA and selectedOutcomeIdB name the compared outcomes, and priceA, priceB and priceDifference are the prices of those outcomes. The same two markets can appear in two pairs, one for each team. Both fields are null on all other pairs.
    selectedOutcomeIdA: Optional[str]
    # Some game-winner markets list the two teams as outcomes and have no Yes or No. For these, a matched pair compares one team's outcome with the same team's win market on the other venue. The fields selectedOutcomeIdA and selectedOutcomeIdB name the compared outcomes, and priceA, priceB and priceDifference are the prices of those outcomes. The same two markets can appear in two pairs, one for each team. Both fields are null on all other pairs.
    selectedOutcomeIdB: Optional[str]
    servingClass: Literal["partial-cluster outright pair", "exact"]
    settlementDisclaimer: JsonDict
    disruptionDisclosure: DisruptionDisclosure
    quoteStateA: JsonDict
    quoteStateB: JsonDict
    priceGapFlag: JsonDict
    matchQuality: JsonDict
    marketA: UnifiedMarket
    marketB: UnifiedMarket
    venueA: str
    venueB: str
    priceA: Optional[float]
    priceB: Optional[float]
    priceDifference: Optional[float]
    priceBasisA: str
    priceBasisB: str
    priceAAsOf: Optional[str]
    priceBAsOf: Optional[str]
    clusterId: Optional[str]
    relation: Literal["identity", "subset", "superset"]
    similarity: Optional[float]
    reasoning: Optional[str]
    label: Literal["indicative price difference"]
    asOf: Optional[str]


class _RequiredMatchedMarketCluster(TypedDict):
    clusterId: str
    status: Literal["open", "closed"]
    canonicalTitle: Optional[str]
    category: Optional[str]
    similarity: Optional[float]
    venues: list[str]
    venueCount: Optional[int]
    hasDiscrepancy: bool
    aggSpread: Optional[float]
    maxSpread: Optional[float]
    aggAvgYes: Optional[float]
    markets: list[UnifiedMarket]
    # 2026-10-19 (cluster volume): Stored USD sum; None if any leg lacks a complete USD figure.
    volume24hUsd: Optional[float]
    # 2026-10-19 (cluster volume): First computation, stable across recomputes and revivals.
    # None only for clusters archived before this field existed; archives expire after 30 days.
    createdAt: Optional[str]
    asOf: Optional[str]
    provenance: JsonDict


class MatchedMarketCluster(_RequiredMatchedMarketCluster, total=False):
    """A stored market cluster with current market records for its legs."""

    closedAt: str
    rawMatches: list[JsonDict]
    rawMatchesTruncated: bool


class _RequiredArbitrageLeg(TypedDict):
    venue: str
    canonicalMarketId: str
    side: ArbitrageLegSide
    executable: bool
    reasons: list[ArbitrageLegReason]
    vwap: Optional[float]
    cost: Optional[float]
    fee: Optional[float]
    filled: float
    fullyFilled: bool


class ArbitrageLeg(_RequiredArbitrageLeg, total=False):
    """One live-book leg; notes and fee basis are omitted when unavailable."""

    # Older servers omit these keys; use .get() to default missing values to None.
    # This leg's ISO-8601 book observation time; None when missing; clocks follow assessedAt.
    asOf: Optional[str]
    # Book source: predictefy-live for the live hub or venue-rest for a direct read; None when missing or unknown.
    bookSource: Optional[str]
    # `live` reports the engine's judgement, not the venue's capability.
    # `true` means the engine read the book from a hub subscription it judged live at assessment
    # time.
    # `false` means a direct venue read (`bookSource: "venue-rest"`) or a hub snapshot accepted under
    # the 60-second rule (`bookSource: "predictefy-live"`).
    # That hub case includes upstreams without liveness reporting, such as Gemini, Opinion and SX
    # Bet, and planned Polymarket mux recycle windows.
    # In production, `live: null` means the book is missing or unavailable; `asOf` and `bookSource` are also `null`.
    # Older frames omit these keys.
    # Consumers needing a venue read must check `bookSource`, not `live`.
    live: Optional[bool]
    note: str
    feeBasis: str
    # Size in the venue book unit at bestAsk, or None when unavailable. Served with sports data.
    sizeAtPrice: Optional[float]
    # Best ask used for liquidityUsd, or None when unavailable. Older servers omit it.
    bestAsk: Optional[float]


class ArbitrageLegs(TypedDict):
    buyYes: ArbitrageLeg
    buyNo: ArbitrageLeg


class ArbitrageResolution(TypedDict):
    compatible: bool
    reason: ArbitrageResolutionReason
    auditReasons: list[str]


DifferenceKind = Literal[
    "event_identity", "resolution_authority", "cancellation_handling",
    "deadline_handling", "successor_handling", "polarity", "other",
]
MatchBand = Literal["verified", "minor", "material", "hidden", "unscored"]


class MatchDifference(TypedDict):
    """A score deduction; confidence is scoring-only, not a judge difference kind.

    Public text uses fixed sentences when enabled; hidden deductions are then empty.
    """

    kind: Literal[DifferenceKind, "confidence"]
    detail: str
    points: int


class _RequiredArbitrageStakeLeg(TypedDict):
    venue: str
    canonicalMarketId: str
    side: ArbitrageLegSide
    contracts: int
    cost: float
    fee: float


class ArbitrageStakeLeg(_RequiredArbitrageStakeLeg, total=False):
    """One allocated leg, with a canonical sports selection when available."""

    selection: str


class _ArbitrageStakeLegs(TypedDict):
    buyYes: ArbitrageStakeLeg
    buyNo: ArbitrageStakeLeg


class ArbitrageStakeAllocation(TypedDict):
    """Whole-contract allocation within recorded fills, including verified fees."""

    contracts: int
    exact: bool
    capped: bool
    legs: _ArbitrageStakeLegs
    settlementFee: float
    totalCost: float
    payout: float
    profit: float
    profitable: bool
    roi: Optional[float]
    unallocated: float


class ArbitrageStake(TypedDict):
    """Optional USD budget projection; a null allocation carries its refusal reason."""

    requested: float
    reason: Optional[Literal["not_executable", "fills_unavailable", "below_one_contract"]]
    allocation: Optional[ArbitrageStakeAllocation]


class _RequiredArbitrageAssessment(TypedDict):

    clusterId: str
    question: str
    # Candidate similarity from matching, not the match score.
    similarity: float
    contracts: float
    legs: ArbitrageLegs
    resolution: ArbitrageResolution
    settlementFee: Optional[float]
    totalCost: Optional[float]
    payout: float
    netEdge: Optional[float]
    roi: Optional[float]
    resolutionEquivalence: Literal["verified", "unverified"]
    matchScore: Optional[int]
    matchBand: MatchBand
    matchDifferences: list[MatchDifference]
    executable: bool
    reasons: list[str]
    label: ArbitrageLabel
    asOf: Optional[str]


class ArbitrageAssessment(_RequiredArbitrageAssessment, total=False):
    """A discrepancy cluster assessed against live books and every executable gate."""

    disruptionDisclosure: DisruptionDisclosure
    # Whether the pair is on the list.
    listed: bool
    # proven: The two markets' rules were checked to match.
    # scored: Listed on its match score.
    listMark: Literal["proven", "scored"]

    # ISO-8601 time when the engine computed the row; non-null when present.
    # The optional key is absent in older frames; .get() returns None.
    # Gate each row's currency on its `assessedAt` on published pages, computed-fallback pages and streamed frames alike.
    # A row without `assessedAt`, such as one from an arb-engine or reads build without PR 2020, has unknown currency and must not be treated as fresh.
    # On published and streamed rows, allow for at least the 30-second snapshot interval before treating `assessedAt` as stale.
    # `meta.asOf` is the surface publish time, not a row clock; computed-fallback pages omit it.
    # A published row keeps the `assessedAt` of the pass that priced it, which can be a minute or more before `meta.asOf`.
    # A leg's `live: true` means the engine judged its hub subscription live at `assessedAt`, not at `meta.asOf`.
    # An arb-engine built without PR 2020 omits `assessedAt` and the per-leg `asOf`, `bookSource` and `live` from published and streamed rows.
    # A reads build with PR 2020 carries them on computed-fallback pages.
    # Published and streamed rows carry them once the arb-engine is rebuilt with PR 2020, regardless of the reads build.
    # Published and streamed `assessedAt` and per-leg `asOf` refresh with the 30-second snapshot
    # or a material row change, like row `asOf`.
    # The row change key intentionally excludes those clocks.
    assessedAt: str
    stake: ArbitrageStake
    # For an arbitrage row, liquidity is the dollar amount available on every side at each side's best ask.
    # It is the smallest leg size at its best ask (in contracts that pay $1) times the sum of the legs'
    # best asks, rounded to cents, with no fees. None when a leg has no size at its best ask or its
    # book is not live. Older servers omit the key; .get() returns None.
    liquidityUsd: Optional[float]


QualificationCheckName = Literal[
    "resolutionEquivalence",
    "bothOpenTradable",
    "freshLiveAsks",
    "depthForSize",
    "costsIncluded",
    "routesAvailable",
    "requirementsSurfaced",
    "netPositive",
]
ResolutionEquivalenceBasis = Literal[
    "match-only", "rules-compared", "rules-differ", "rules-unavailable"
]


_RequiredResolutionEquivalenceCheck = TypedDict(
    "_RequiredResolutionEquivalenceCheck",
    {"pass": bool, "basis": Optional[ResolutionEquivalenceBasis]},
)


class ResolutionEquivalenceCheck(_RequiredResolutionEquivalenceCheck, total=False):
    """Deprecated diagnostics: basis is always None; model is no longer returned."""

    model: str
    judgedAt: str
    differences: list[str]
    matchScore: Optional[int]
    matchBand: MatchBand
    differenceKinds: list[DifferenceKind]
    matchDeductions: list[MatchDifference]


QualificationPassEvidence = TypedDict(
    "QualificationPassEvidence", {"pass": bool, "evidence": JsonDict}
)


QualificationFreshLiveAsks = TypedDict(
    "QualificationFreshLiveAsks",
    {"pass": bool, "bookAgeMs": dict[str, Optional[float]], "evidence": Any},
)


QualificationDepthForSize = TypedDict(
    "QualificationDepthForSize",
    {"pass": bool, "availableAtAsk": float, "executableSize": float},
)


_RequiredQualificationCostsIncluded = TypedDict(
    "_RequiredQualificationCostsIncluded",
    {
        "pass": bool,
        "fees": JsonDict,
        "gas": JsonDict,
        "slippageModel": Literal["ask-level walk"],
        "slippage": Optional[float],
    },
)


class QualificationCostsIncluded(_RequiredQualificationCostsIncluded, total=False):
    reason: str


QualificationRoutesAvailable = TypedDict(
    "QualificationRoutesAvailable",
    {"pass": bool, "lanes": list[str], "evidence": JsonDict},
)


_RequiredQualificationRequirementsSurfaced = TypedDict(
    "_RequiredQualificationRequirementsSurfaced",
    {"pass": Literal["conditional", False], "requirements": list[Any]},
)


class QualificationRequirementsSurfaced(
    _RequiredQualificationRequirementsSurfaced, total=False
):
    reason: str


QualificationNetPositive = TypedDict(
    "QualificationNetPositive",
    {"pass": bool, "grossEdge": Optional[float], "netEdge": Optional[float]},
)


class QualificationChecks(TypedDict):
    resolutionEquivalence: ResolutionEquivalenceCheck
    bothOpenTradable: QualificationPassEvidence
    freshLiveAsks: QualificationFreshLiveAsks
    depthForSize: QualificationDepthForSize
    costsIncluded: QualificationCostsIncluded
    routesAvailable: QualificationRoutesAvailable
    requirementsSurfaced: QualificationRequirementsSurfaced
    netPositive: QualificationNetPositive


class DiscrepancyTimings(TypedDict):
    booksMs: float
    recomputeMs: float
    totalMs: float


class QualificationMeta(TypedDict):
    timings: DiscrepancyTimings


class _RequiredQualificationResponse(TypedDict):
    label: Literal["indicative price discrepancy", "execution-qualified opportunity"]
    asOf: str
    requestedSize: float
    checks: QualificationChecks
    risks: list[str]
    disqualifiedBy: list[QualificationCheckName]


class QualificationResponse(_RequiredQualificationResponse, total=False):
    """Qualification payload returned inside the standard success envelope.

    ``meta`` is always present on success because qualification inherently uses live books.
    """

    meta: QualificationMeta


class _RequiredPriceCandle(TypedDict):
    timestamp: int
    open: float
    high: float
    low: float
    close: float


class PriceCandle(_RequiredPriceCandle, total=False):
    """A fetchOHLCV row with optional Predictefy provenance fields."""

    volume: Optional[float]
    source: PriceCandleSource
    sourceType: PriceCandleSourceType
    quality: PriceCandleQuality
    isTrueCandle: bool


class _RequiredHistoryMeta(TypedDict):
    provenance: Literal["venue-native", "predictefy-store", "merged"]


class HistoryMeta(_RequiredHistoryMeta, total=False):
    """History provenance and completeness from the fetchOHLCV response envelope.

    ``complete`` is sent only as ``False``: a read was cut, failed or timed out, so candles may
    be missing. ``coveredFrom`` is the ISO start of the earliest returned candle, when only older
    candles may be missing. Without it, candles may be missing anywhere, including the newest.
    """

    complete: bool
    coveredFrom: str
    asOf: str
    emptyReason: str


class _RequiredFetchOHLCVResponse(TypedDict):
    success: bool
    data: list[PriceCandle]


class FetchOHLCVResponse(_RequiredFetchOHLCVResponse, total=False):
    """The complete fetchOHLCV response, including optional history metadata."""

    meta: HistoryMeta


class _RequiredOrderLevel(TypedDict):
    price: float
    size: float


class OrderLevel(_RequiredOrderLevel, total=False):
    """One price level in an order book."""

    orderCount: float


class _RequiredOrderBook(TypedDict):
    bids: list[OrderLevel]
    asks: list[OrderLevel]


class OrderBook(_RequiredOrderBook, total=False):
    """A live or archived order-book snapshot."""

    timestamp: float
    datetime: str
    isNegRisk: bool
    lastTradePrice: float
    asOf: str
    provenance: JsonDict
    sourceMetadata: JsonDict


# Functional syntax preserves OpenAPI's reserved JSON key ``from`` exactly.
OrderBookCoverage = TypedDict("OrderBookCoverage", {"from": str, "to": str})


class ArchiveProvenance(TypedDict):
    """Archive provenance from the fetchOrderBook response envelope."""

    source: Literal["archive"]


class OrderBookMeta(TypedDict, total=False):
    """Archive metadata returned alongside order-book snapshots."""

    snapshotTs: str
    source: Literal["tape", "poll"]
    gapsInWindow: int
    count: int
    truncated: bool
    coverage: OrderBookCoverage
    provenance: ArchiveProvenance
    reconstruction: Literal["snapshot-series"]


OrderBookData: TypeAlias = Union[OrderBook, list[OrderBook]]


class _RequiredFetchOrderBookResponse(TypedDict):
    success: bool
    data: OrderBookData


class FetchOrderBookResponse(_RequiredFetchOrderBookResponse, total=False):
    """The complete fetchOrderBook response, including optional archive metadata."""

    meta: OrderBookMeta


_PageItem = TypeVar("_PageItem")


class SearchFallback(TypedDict):
    """2026-11-07: Lexical fallback disclosure retained on search cursor pages.

    Timeout covers the vector statement. Index unavailable covers vector support,
    columns, functions, settings, or permissions.
    """

    requestedMode: Literal["semantic", "hybrid"]
    servedMode: Literal["lexical"]
    reason: Literal["timeout", "index_unavailable"]


class MatchQualityMeta(TypedDict, total=False):
    """2026-12-24: Match-label flags in ``PageList.meta`` on pair and discrepancy lists.

    Both keys are optional: servers omit them on complete pages, and older servers never
    send ``matchQualityDegraded``.
    """

    #: True when the page holds more than 1,000 pairs to label; the rest are unavailable.
    matchQualityTruncated: bool
    #: True or absent. True when verdicts could not be loaded for some pairs. Those labels are
    #: unavailable, or the pairs are withheld from discrepancies that require a verdict; retry
    #: later.
    matchQualityDegraded: Literal[True]


class DiscrepancyMeta(MatchQualityMeta, total=False):
    """2026-12-24: ``.meta`` of a :meth:`Predictefy.fetch_discrepancies` page; all keys optional.

    Lists the other keys the route sends so typed callers can still read them by name.
    """

    #: True when prices were recomputed from live order books.
    live: bool
    provenance: JsonDict
    #: Live processing time in milliseconds: booksMs, recomputeMs, totalMs.
    timings: dict[str, float]
    #: Last exact-count time, present only while ``page["total"]`` is stale.
    asOf: str
    #: Why ``page["total"]`` is ``None``.
    totalUnavailable: str
    #: Candidates withheld by serve-time checks; add it to the next offset.
    withheldClusters: int
    judgeBeforeServe: JsonDict


class PageList(list[_PageItem]):
    """A list-verb result with page, metadata, cursor, and exact-count hints attached.

    Mirrors the wire envelope ``{success, data, meta?, page?, nextCursor?}``: ``data`` is
    the list, and the pagination hints ride alongside as attributes.
    """

    #: Offset/limit page envelope ({limit, offset, total, hasMore, nextCursor?}).
    #: ``total`` may be ``None`` when the server served the page but did not count the
    #: matches (never a fabricated 0); ``meta["totalUnavailable"]`` then says why, and
    #: ``hasMore``/``nextCursor`` stay correct regardless.
    page: Optional[JsonDict] = None
    #: List-verb summary meta ({asOf, provenance?, live?}).
    #: 2026-11-07: meta["searchFallback"] follows SearchFallback when semantic or hybrid
    #: search serves lexical rows. Cursor pages retain it; other responses omit it.
    #: 2026-10-05: meta["pairVenues"] lists the venues the server applied;
    #: if it is missing, the pairVenues filter was not applied.
    #: 2026-12-24: Pair and discrepancy lists can carry the MatchQualityMeta flags.
    meta: Optional[JsonDict] = None
    #: Opaque cursor for the next page; ``None`` on the final page.
    next_cursor: Optional[str] = None
    #: Exact total count when the endpoint supplies ``totalCount``.
    total_count: Optional[int] = None


class DiscrepancyPageList(PageList[_PageItem]):
    """A :class:`PageList` whose ``.meta`` statically types the match-quality flags."""

    # 2026-12-24: a subclass keeps every PageList[T] annotation valid; a second type parameter
    # would need TypeVar defaults (Python 3.13). At runtime both are plain dicts, but checkers
    # reject narrowing a mutable attribute, so the override is ignored here only.
    meta: Optional[DiscrepancyMeta] = None  # type: ignore[assignment]


ArbitrageAssessments: TypeAlias = PageList[ArbitrageAssessment]


class _RequiredSparklineRequestItem(TypedDict):
    outcomeId: str


class SparklineRequestItem(_RequiredSparklineRequestItem, total=False):
    """One fetchSparklines item. A bare outcome id string is accepted in its place."""

    #: Narrows to one stored market when several markets share a native outcome id.
    marketId: str


class FetchSparklinesOptions(TypedDict, total=False):
    #: Trailing window ending now, 1 to 720 hours (default 168).
    hours: int
    #: Bucket size (default ``1h``).
    resolution: Literal["1h", "1d"]


SparklineStatus: TypeAlias = Literal["ok", "empty", "unknown", "unchecked"]
SparklineLane: TypeAlias = Literal["stored", "trade-derived", "rest-derived", "rollup"]


class SparklineSeries(TypedDict):
    """Closing prices for one outcome; ``timestamps`` (Unix ms) pairs with ``closes``.

    Read ``status`` before drawing: ``empty`` means no points in the window, ``unknown``
    means no recorded history, and ``unchecked`` means the coverage check did not finish.
    """

    #: The outcome id exactly as requested.
    id: str
    marketId: Optional[str]
    status: SparklineStatus
    #: The stored outcome id the points came from; ``None`` without points.
    outcomeId: Optional[str]
    #: True when the id matched several stored outcomes and the densest series was kept.
    ambiguous: bool
    lane: Optional[SparklineLane]
    timestamps: list[float]
    closes: list[float]
    sourceTypes: list[PriceCandleSourceType]
    quality: Optional[PriceCandleQuality]
    #: True only when every returned point is a venue-issued true candle.
    isTrueCandle: bool


class _RequiredSparklineMeta(TypedDict):
    provenance: Literal["predictefy-store"]
    resolution: Literal["1h", "1d"]
    start: str
    end: str
    #: True when the plan's trailing history window moved ``start``.
    clampedToPlanWindow: bool
    #: Total points returned; also the metered units.
    points: int


class SparklineMeta(_RequiredSparklineMeta, total=False):
    """fetchSparklines batch metadata, attached as ``.meta`` on the returned list."""

    #: Requested outcomes served from recently saved results (up to 60 seconds old by default).
    cacheHits: int


class EventMatchesParams(TypedDict, total=False):
    """GET /api/router/fetchEventMatches query. Omit ``eventId`` to browse pairs."""

    #: The canonical ``{venue}:{eventId}`` anchor; its presence selects lookup mode.
    eventId: str
    query: str
    category: str
    #: Minimum uncalibrated similarity in [0, 1]. It is never a confidence.
    minSimilarity: float
    limit: int
    offset: int
    page: int


class EventRef(TypedDict):
    """A lean reference to one event; hydrate its markets with ``fetch_event``."""

    venue: str
    eventId: str
    #: The canonical ``{venue}:{eventId}``.
    eventPk: str
    title: Optional[str]
    marketCount: Optional[int]


class _RequiredEventMatchResult(TypedDict):
    matchQuality: JsonDict
    event: EventRef
    clusterId: str
    #: Uncalibrated similarity score, never a confidence.
    similarity: Optional[float]
    #: Deprecated. Always ``None``.
    reasoning: None
    asOf: Optional[str]


class EventMatchResult(_RequiredEventMatchResult, total=False):
    """One cross-venue event match. It is for discovery: events carry no prices, so a
    match is never a price claim."""

    #: Browse mode only: the first event of the pair.
    sourceEvent: EventRef


class ExecuteSqlParams(TypedDict):
    #: One read-only statement (``SELECT``, ``WITH`` ending in ``SELECT``, or ``EXPLAIN``).
    query: str


class SqlField(TypedDict):
    name: str


class SqlResult(TypedDict):
    """POST /v1/sql result. Check ``truncated`` before treating ``rows`` as complete."""

    rows: list[JsonDict]
    fields: list[SqlField]
    rowCount: int
    truncated: bool


class MappingPair(TypedDict):
    #: Venue id; it cannot contain ``:``.
    venue: str
    marketId: str


class MappingResult(TypedDict):
    """One POST /v1/mappings result. An unknown market has all three ids ``None``."""

    venue: str
    marketId: str
    #: Predictefy's combined market id in ``venue:marketId`` form.
    marketPk: Optional[str]
    #: Id of the group of matched markets.
    clusterId: Optional[str]
    status: Optional[str]


_REPLAY_MAX_PAGE_ROWS = 20_000
_MAX_REPLAY_PAGES = 10_000
_MAX_MARKET_PAGES = 10_000
_MAX_REPLAY_CURSOR_LENGTH = 4096
_SPORTS_CATALOG_MAX_LIMIT = 200
_SPORTS_AVG_WEIGHT_MAX = 10


def _require_positive_finite(value: Any, name: str, method: str) -> Union[int, float]:
    """Reject non-numbers, bools, NaN/Infinity, zero, and negative values before network I/O."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValidationError(
            status=400,
            code="VALIDATION_ERROR",
            message=f"{method}: {name} must be a finite number > 0",
            retryable=False,
        )
    try:
        numeric = float(value)
    except OverflowError:
        numeric = float("inf")
    if not math.isfinite(numeric) or numeric <= 0.0:
        raise ValidationError(
            status=400,
            code="VALIDATION_ERROR",
            message=f"{method}: {name} must be a finite number > 0",
            retryable=False,
        )
    return value


def _require_paper_price(value: Any, method: str) -> Union[int, float]:
    """Require a finite probability price strictly in (0, 1] (rejecting bool/NaN/Inf/<=0/>1)."""
    checked = _require_positive_finite(value, "price", method)
    if float(checked) > 1.0:
        raise ValidationError(
            status=400,
            code="VALIDATION_ERROR",
            message=f"{method}: price must be a finite number in (0, 1]",
            retryable=False,
        )
    return checked


def _require_nonblank_str(value: Any, name: str, method: str) -> str:
    """Require a non-empty string without control characters."""
    if (
        not isinstance(value, str)
        or not value.strip()
        or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value)
    ):
        raise ValidationError(
            status=400,
            code="VALIDATION_ERROR",
            message=f"{method}: {name} must be a non-empty string without control characters",
            retryable=False,
        )
    return value


def _format_avg_weights(avg_weights: Any, method: str) -> str:
    """Validate and serialize sports avgWeights (venue:int in 0..10) without injection."""
    if not isinstance(avg_weights, Mapping):
        raise ValidationError(
            status=400,
            code="VALIDATION_ERROR",
            message=f"{method}: avg_weights must be a mapping of venue to integer weight 0..{_SPORTS_AVG_WEIGHT_MAX}",
            retryable=False,
        )
    parts: list[str] = []
    for venue, weight in avg_weights.items():
        if (
            not isinstance(venue, str)
            or not venue
            or venue.strip() != venue
            or any(
                ch in ",:" or ord(ch) < 0x20 or ord(ch) == 0x7F or ch.isspace()
                for ch in venue
            )
        ):
            raise ValidationError(
                status=400,
                code="VALIDATION_ERROR",
                message=f"{method}: avg_weights venue must be a valid venue identifier",
                retryable=False,
            )
        if type(weight) is not int or weight < 0 or weight > _SPORTS_AVG_WEIGHT_MAX:
            raise ValidationError(
                status=400,
                code="VALIDATION_ERROR",
                message=f"{method}: avg_weights weight must be an integer between 0 and {_SPORTS_AVG_WEIGHT_MAX}",
                retryable=False,
            )
        parts.append(f"{venue}:{weight}")
    return ",".join(parts)


def _validate_pagination_cursor(cursor: str) -> str:
    """Reject empty, whitespace-padded, or overlong continuation cursors."""
    if not cursor or cursor.strip() != cursor or len(cursor) > _MAX_REPLAY_CURSOR_LENGTH:
        raise _invalid_list_envelope("server returned an invalid continuation cursor")
    return cursor


def _sports_catalog_limit(limit: Optional[int], method: str) -> Optional[int]:
    """Validate optional sports catalog limit (integer 1..200), matching TS sportsCatalogQuery."""
    if limit is None:
        return None
    if type(limit) is not int or limit < 1 or limit > _SPORTS_CATALOG_MAX_LIMIT:
        raise ValidationError(
            status=400,
            code="VALIDATION_ERROR",
            message=(
                f"{method}: limit must be an integer between 1 and {_SPORTS_CATALOG_MAX_LIMIT}"
            ),
            retryable=False,
        )
    return limit


def _record_cursor(seen: set[str], cursor: Optional[str]) -> None:
    """Refuse a cursor this walk already used. The whole walk is tracked, because a cycle can
    span several different cursors and would otherwise fetch (and bill) the same pages forever."""
    if cursor is None:
        return
    if cursor in seen:
        raise PredictefyError(
            status=0,
            code="CURSOR_LOOP",
            message="server returned a repeated cursor; aborting iteration",
            retryable=False,
        )
    seen.add(cursor)


def _invalid_list_envelope(message: str) -> NetworkError:
    """Build a non-retryable protocol error for a malformed list response envelope."""
    return NetworkError(
        status=0,
        code="INVALID_RESPONSE",
        message=message,
        retryable=False,
    )


def _unwrap_list_base(env: Mapping[str, Any]) -> tuple[PageList[Any], Optional[JsonDict]]:
    """Validate ``env``, ``data`` (list), and optional ``meta`` (object) for list envelopes."""
    if not isinstance(env, Mapping):
        raise _invalid_list_envelope(
            f"list response envelope was {_describe_json_type(env)}, expected an object"
        )
    if "data" not in env:
        raise _invalid_list_envelope("list response envelope is missing 'data'")
    raw_data = env["data"]
    if not isinstance(raw_data, list):
        raise _invalid_list_envelope(
            f"list response 'data' was {_describe_json_type(raw_data)}, expected an array"
        )
    out: PageList[Any] = PageList(raw_data)
    raw_meta = env.get("meta")
    meta: Optional[JsonDict] = None
    if raw_meta is not None:
        if not isinstance(raw_meta, Mapping):
            raise _invalid_list_envelope(
                f"list response 'meta' was {_describe_json_type(raw_meta)}, expected an object"
            )
        meta = dict(raw_meta)
        out.meta = meta
    return out, meta


def _unwrap_list(env: Mapping[str, Any]) -> PageList[Any]:
    """Unwrap ``{success,data,meta?,page?}``: return data as a PageList with hints attached."""
    out, _ = _unwrap_list_base(env)
    page = env.get("page")
    if page is not None:
        if not isinstance(page, Mapping):
            raise _invalid_list_envelope(
                f"list response 'page' was {_describe_json_type(page)}, expected an object"
            )
        out.page = dict(page)
    nxt = env.get("nextCursor")
    if nxt is None and isinstance(page, Mapping):
        nxt = page.get("nextCursor")
    if nxt is not None:
        if not isinstance(nxt, str):
            raise _invalid_list_envelope("unexpected nextCursor cursor in API response")
        out.next_cursor = nxt
    total = env.get("totalCount")
    if type(total) is int:
        out.total_count = total
    return out


def _checked_envelope(env: dict[str, Any], *, rows: bool) -> dict[str, Any]:
    """Return a whole candle or book envelope once ``data`` and ``meta`` have the right shape.

    Without this, a malformed 200 would look like an empty answer instead of an error.
    """
    data, meta = env.get("data"), env.get("meta")
    if not isinstance(data, list if rows else Mapping):
        raise _invalid_list_envelope(
            f"response 'data' was {_describe_json_type(data)}, "
            f"expected {'an array' if rows else 'an object'}"
        )
    if "meta" in env and not isinstance(meta, Mapping):
        raise _invalid_list_envelope(
            f"response 'meta' was {_describe_json_type(meta)}, expected an object"
        )
    return env


def _assert_native_detail_profile(profile: Any, meta: Any) -> None:
    """Refuse a lookup response when the server did not acknowledge detailProfile."""
    ack = meta if isinstance(meta, Mapping) else {}
    if profile is not None and (
        profile != "polymarket-native-catalog-v1" or ack.get("detailProfile") != profile
    ):
        raise PredictefyError(
            status=0,
            code="DETAIL_PROFILE_IGNORED",
            retryable=False,
            message="the server did not acknowledge the requested catalog detail profile",
        )


def _assert_native_lookup_acknowledged(
    query: Mapping[str, Any], meta: Any, market: Any
) -> None:
    """Refuse a market from a server that ignored detailProfile or the native lookup.

    An older server drops unknown parameters and answers 200 with ordinary data, so only its
    exact acknowledgement proves the request was applied. Mirrors the TypeScript SDK.
    """
    _assert_native_detail_profile(query.get("detailProfile"), meta)
    ack = meta if isinstance(meta, Mapping) else {}
    kind, value = query.get("nativeLookupKind"), query.get("nativeLookupValue")
    if kind is None and value is None:
        return
    if kind == "conditionId" and isinstance(value, str):
        value = value.lower()  # the server echoes a condition id in lowercase
    lookup = ack.get("nativeLookup")
    row = market if isinstance(market, Mapping) else {}
    market_id = row.get("marketId")
    if (
        kind not in ("tokenId", "conditionId")
        or not isinstance(value, str)
        or not value
        or not isinstance(lookup, Mapping)
        or lookup.get("kind") != kind
        or lookup.get("value") != value
        or not isinstance(market_id, str)
        or not market_id
        or lookup.get("marketId") != market_id
        or row.get("sourceExchange") != "polymarket"
    ):
        raise PredictefyError(
            status=0,
            code="NATIVE_IDENTITY_LOOKUP_IGNORED",
            retryable=False,
            message="the server did not acknowledge the requested native identity lookup",
        )


def _describe_json_type(value: Any) -> str:
    """Name a JSON value's type and size WITHOUT echoing its content.

    The HTTP layer redacts the caller's own key, but nothing redacts a value the SERVER
    put in the body, so a malformed footer is reported by shape alone.
    """
    if value is None:
        return "null"
    if isinstance(value, bool):  # checked before int: bool is a subclass of it
        return "a boolean"
    if isinstance(value, (int, float)):
        return "a number"
    if isinstance(value, str):
        return f"a string of length {len(value)}"
    if isinstance(value, list):
        return f"an array of size {len(value)}"
    if isinstance(value, Mapping):
        return f"an object of size {len(value)}"
    return "an unsupported type"


def _replay_row(line: str) -> JsonDict:
    """Decode one NDJSON replay line. A line that is not a JSON object is a broken contract."""
    try:
        # Refuse NaN and Infinity constants, which are not valid JSON and which the TS SDK rejects.
        row = json.loads(line, parse_constant=_refuse_json_constant)
    except ValueError as err:
        raise NetworkError(
            status=0,
            code="INVALID_RESPONSE",
            message="replay line is not valid JSON",
            retryable=False,
        ) from err
    if not isinstance(row, dict):
        raise NetworkError(
            status=0,
            code="INVALID_RESPONSE",
            message="replay line is not a JSON object",
            retryable=False,
        )
    return row


def _unwrap_paper_list(env: Mapping[str, Any]) -> PageList[Any]:
    """Unwrap a ``/v1/paper/*`` list envelope, whose cursor and count ride inside ``meta``.

    ``_unwrap_list`` looks for ``nextCursor`` at the top level or under ``page``, so on its
    own it would leave ``next_cursor`` unset on a paper page that actually has one.
    """
    out, meta = _unwrap_list_base(env)
    if meta is not None:
        cursor = meta.get("nextCursor")
        if cursor is not None:  # the route sends null on the last page
            if not isinstance(cursor, str):
                raise _invalid_list_envelope(
                    "unexpected meta.nextCursor cursor in API response"
                )
            out.next_cursor = cursor
        total = meta.get("total")
        if type(total) is int:
            out.total_count = total
    return out


def _unwrap_book_event_list(env: Mapping[str, Any]) -> PageList[Any]:
    """Unwrap ``GET /v1/history/books/events``, whose cursor rides in ``meta`` as ``cursor``.

    The key is ``cursor``, not ``nextCursor``, so ``_unwrap_list`` would leave
    ``next_cursor`` unset on a page that actually has one.
    """
    out, meta = _unwrap_list_base(env)
    if meta is not None:
        cursor = meta.get("cursor")
        if cursor is not None:  # absent entirely on the last page
            if not isinstance(cursor, str):
                raise _invalid_list_envelope(
                    "unexpected meta.cursor cursor in API response"
                )
            out.next_cursor = cursor
    return out


def _unwrap_conditional_list(env: Mapping[str, Any]) -> PageList[Any]:
    """Unwrap ``GET /v1/exec/conditional``, whose cursor rides inside ``meta`` (never a count).

    ``_unwrap_list`` looks for ``nextCursor`` at the top level or under ``page``, so on its
    own it would leave ``next_cursor`` unset on a conditional page that actually has one.
    """
    out, meta = _unwrap_list_base(env)
    if meta is not None:
        cursor = meta.get("nextCursor")
        if cursor is not None:  # the route sends null on the last page
            if not isinstance(cursor, str):
                raise _invalid_list_envelope(
                    "unexpected meta.nextCursor cursor in API response"
                )
            out.next_cursor = cursor
    return out


def _read_times(
    params: Params, keys: tuple[str, ...], *, mode: Literal["milliseconds", "archive", "offset"] = "milliseconds"
) -> JsonDict:
    """Match Date.toISOString() for market, candle and book reads.

    Preserve archive microseconds and the original offset for event filters.
    Dates use UTC midnight. Strings and epoch milliseconds pass through unchanged.
    """
    query = dict(params or {})
    for key in keys:
        value = query.get(key)
        if isinstance(value, datetime):
            if value.utcoffset() is None:
                # 2026-10-05: Match sports windows by refusing ambiguous local times.
                raise ValueError(f"{key} must be a timezone-aware datetime")
            if mode == "offset":
                query[key] = value.isoformat()
                continue
            utc = value.astimezone(timezone.utc)
            precise = mode == "archive" and utc.microsecond % 1000
            query[key] = utc.isoformat(timespec="microseconds" if precise else "milliseconds").replace("+00:00", "Z")
        elif isinstance(value, date):
            query[key] = value.isoformat()
    return query


def _csv_list_params(query: JsonDict, keys: tuple[str, ...]) -> JsonDict:
    """Serialize sequence query values for ``keys`` as one comma-separated string.

    Matches the TypeScript SDK buildQuery behavior (style=form, explode=false), including
    sending an explicit empty string for empty lists so server validation runs identically.
    """
    for key in keys:
        value = query.get(key)
        if not isinstance(value, (list, tuple)):
            continue
        query[key] = serialize_csv_list_items(key, value)
    return query


# 2026-10-19 (terminal catalog): The ids parameter is form style and not exploded, so Python
# lists must become one comma-separated value instead of repeated query keys.
def _market_list_params(params: Params) -> JsonDict:
    """Serialize market list controls: close bounds, validated batch ids, and CSV list filters."""
    query = with_normalized_batch_ids(_read_times(params, ("closeAfter", "closeBefore")))
    return _csv_list_params(
        query,
        ("ids", "incentives", "venues", "categories", "excludeCategories", "tags", "excludeTags"),
    )


def _event_list_params(params: Params) -> JsonDict:
    """Serialize event list controls: close bounds, profile undated default, and CSV lists."""
    query = _read_times(params, ("closeAfter", "closeBefore"), mode="offset")
    profile = query.get("searchProfile") == "event-keyword-full-v1"
    topic_profile = query.get("topicProfile") == "event-native-topic-v1"
    if (profile or topic_profile) and query.get("undated") is None:
        query["undated"] = "include"
    return _csv_list_params(
        query,
        ("venues", "categories", "excludeCategories", "tags", "excludeTags"),
    )


def _assert_event_profile_acknowledged(
    query: Mapping[str, Any], env: Mapping[str, Any], page: PageList[UnifiedEvent]
) -> None:
    """Mirror the TypeScript SDK fail-closed acknowledgements for event search/topic profiles."""
    meta = page.meta if isinstance(page.meta, Mapping) else {}
    page_info = page.page if isinstance(page.page, Mapping) else {}

    def _has_bad_summary() -> bool:
        for event in page:
            if not isinstance(event, Mapping):
                return True
            summary = event.get("catalogSummary")
            markets = event.get("markets")
            first_market_id = (
                markets[0].get("marketId")
                if isinstance(markets, list) and markets and isinstance(markets[0], Mapping)
                else None
            )
            if not isinstance(summary, Mapping):
                return True
            rep_market_id = summary.get("representativeMarketId")
            if (
                summary.get("scope") != "eligible-members-v1"
                or summary.get("membershipComplete") is not True
                or not isinstance(first_market_id, str)
                or not first_market_id.strip()
                or not isinstance(rep_market_id, str)
                or rep_market_id != first_market_id
            ):
                return True
        return False

    def _resolve_keyword_query() -> Optional[str]:
        def _normalize(raw: Any) -> Optional[str]:
            if not isinstance(raw, str):
                return None
            normalized = re.sub(r"\s+", " ", raw.strip().lower())
            return normalized or None

        raw_query = query.get("query")
        raw_q = query.get("q")
        norm_query = _normalize(raw_query)
        norm_q = _normalize(raw_q)
        if raw_query is not None and raw_q is not None:
            return norm_query if (norm_query is not None and norm_query == norm_q) else None
        if raw_query is not None:
            return norm_query
        if raw_q is not None:
            return norm_q
        return None

    if query.get("searchProfile") == "event-keyword-full-v1":
        normalized_query = _resolve_keyword_query()
        expected: dict[str, Any] = {
            "searchProfile": "event-keyword-full-v1",
            "searchCorpus": "member-question-title-v1",
            "searchMode": "lexical",
            "searchMatch": "word",
            "query": normalized_query,
            "searchSynonymsRevision": "search-synonyms-v1",
            "aggregateScope": "eligible-members-v1",
            "aggregatePolicy": "all-known-compatible-units-v1",
            "representativePolicy": "full-group-price-volume-liquidity-v1",
            "sort": "volume",
            "sortDir": "desc",
            "undated": "include",
            "pagination": "mutable-offset",
        }
        if (
            any(val is None or meta.get(k) != val for k, val in expected.items())
            or page.next_cursor is not None
            or page_info.get("nextCursor") is not None
            or _has_bad_summary()
        ):
            raise PredictefyError(
                status=0,
                code="EVENT_SEARCH_PROFILE_IGNORED",
                retryable=False,
                message=(
                    "the server did not acknowledge the complete mutable-offset event "
                    "keyword profile; refusing the page"
                ),
            )

    if query.get("topicProfile") == "event-native-topic-v1":
        expected_topic: dict[str, Any] = {
            "topicProfile": "event-native-topic-v1",
            "topic": query.get("topic"),
            "topicCorpus": "member-native-category-tags-v1",
            "topicMatch": "ascii-case-whitespace-whole-field-v1",
            "aggregateScope": "eligible-members-v1",
            "aggregatePolicy": "all-known-compatible-units-v1",
            "representativePolicy": "full-group-price-volume-liquidity-v1",
            "sort": "volume",
            "sortDir": "desc",
            "undated": "include",
            "pagination": "mutable-offset",
        }
        total = page_info.get("total")
        total_ok = type(total) is int and total >= 0
        if (
            any(val is None or meta.get(k) != val for k, val in expected_topic.items())
            or "nextCursor" not in env
            or env.get("nextCursor") is not None
            or "nextCursor" not in page_info
            or page_info.get("nextCursor") is not None
            or not total_ok
            or _has_bad_summary()
        ):
            raise PredictefyError(
                status=0,
                code="EVENT_TOPIC_PROFILE_IGNORED",
                retryable=False,
                message=(
                    "the server did not acknowledge the complete mutable-offset native "
                    "event topic profile; refusing the page"
                ),
            )


# 2026-10-05: The exact forms reads parseCloseBounds accepts (packages/reads/src/parse-utils.ts).
# re.ASCII keeps \d to 0-9 as in JavaScript; fullmatch() stops a trailing newline matching.
_CLOSE_INSTANT_RE = re.compile(
    r"(\d{4})-(\d{2})-(\d{2})"
    r"(?:[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?([Zz]|([+-])(\d{2}):(\d{2})))?",
    re.ASCII,
)
_EPOCH_MS_RE = re.compile(r"-?\d+", re.ASCII)
_EPOCH_ORDINAL = date(1970, 1, 1).toordinal()
# The server's UTC year range 0001..9999, as epoch milliseconds.
_MIN_CLOSE_MS = (1 - _EPOCH_ORDINAL) * 86_400_000
_MAX_CLOSE_MS = (date(9999, 12, 31).toordinal() + 1 - _EPOCH_ORDINAL) * 86_400_000 - 1


def _close_instant_ms(raw: Any) -> Optional[int]:
    """2026-10-05: Read a close instant the way the reads server does.

    Integer epoch milliseconds, YYYY-MM-DD as UTC midnight, or RFC 3339 with extra fraction
    digits truncated to milliseconds. ``None`` means a value the server would answer 400 for
    (or a date form it never serves). The UTC year range is checked after applying the
    offset, so a year-0000 local time that moves into year 0001 is accepted.
    """
    if not isinstance(raw, str):
        return None
    if _EPOCH_MS_RE.fullmatch(raw):
        epoch = int(raw)
        # The server refuses likely epoch seconds or compact dates instead of reading them.
        if 0 <= epoch < 100_000_000_000:
            return None
    else:
        parts = _CLOSE_INSTANT_RE.fullmatch(raw)
        if parts is None:
            return None
        # 2026-10-11 (API close-bound echo, round 9): datetime has no year zero; use the
        # same calendar 400 years later, then subtract its Gregorian cycle before the offset.
        year = int(parts[1])
        try:
            local = datetime(
                year if year else 400,
                int(parts[2]),
                int(parts[3]),
                int(parts[4] or 0),
                int(parts[5] or 0),
                int(parts[6] or 0),
            )
        except ValueError:
            return None
        offset_hour = int(parts[10] or 0)
        offset_minute = int(parts[11] or 0)
        if offset_hour > 23 or offset_minute > 59:
            return None
        millisecond = int((parts[7] or "").ljust(3, "0")[:3])
        offset = (offset_hour * 60 + offset_minute) * 60_000
        epoch = (
            (local.toordinal() - (146_097 if year == 0 else 0) - _EPOCH_ORDINAL) * 86_400_000
            + (local.hour * 3600 + local.minute * 60 + local.second) * 1000
            + millisecond
            + (offset if parts[9] == "-" else -offset)
        )
    return epoch if _MIN_CLOSE_MS <= epoch <= _MAX_CLOSE_MS else None


def _sent_bound(value: Any) -> str:
    """2026-10-05: The bound exactly as the query string carries it."""
    return _query_text(value)


def _close_bound_ms(value: Any) -> Optional[int]:
    """2026-10-05: The bound as sent, read the way the reads server reads it."""
    # Reading the sent text (not the Python value) judges the exact text the server saw.
    return None if value is None else _close_instant_ms(_sent_bound(value))


def _event_members(events: Iterable[Any]) -> Iterator[Any]:
    """2026-10-05: Every member market of a fetchEvents page, read lazily."""
    for event in events:
        if isinstance(event, Mapping):
            yield from event.get("markets") or []


def _assert_close_bounds_applied(
    query: Mapping[str, Any], meta: Any, markets: Iterable[Any]
) -> None:
    """2026-10-05: Refuse a page from a reads server that ignored closeAfter/closeBefore.

    An older reads image drops unknown query parameters and answers 200 with an unfiltered
    page. Under bounds a current server serves only markets whose close date is strictly
    inside the window (never one without a close date), and ``resolutionDate`` is that same
    close date. So one served market (or event member) with no resolutionDate, or one outside
    the exclusive window, proves the bounds were ignored. A date the client cannot read never
    refuses a page; a sent bound the client cannot read always refuses a 200 page.
    2026-10-19 (terminal catalog): undated=include keeps a market with no stored close date, so
    the row check skips the missing-date refusal in that mode; dated rows are still checked.

    Raises:
        PredictefyError: ``CLOSE_BOUNDS_IGNORED`` (status 0, not retryable).
    """
    # 2026-10-11 (API close-bound echo, round 5): Unsent bounds still require absent echoes.
    after = _close_bound_ms(query.get("closeAfter"))
    before = _close_bound_ms(query.get("closeBefore"))
    # 2026-10-05: A current server answers 400 to a bound the client cannot read (epoch seconds,
    # a date-time without an offset), so any 200 page under it, even an empty one, came from a
    # server that did not apply it. Refuse before the row loop.
    for name, ms in (("closeAfter", after), ("closeBefore", before)):
        if query.get(name) is not None and ms is None:
            raise PredictefyError(
                status=0,
                code="CLOSE_BOUNDS_IGNORED",
                message=(
                    "the server ignored closeAfter/closeBefore: a current server answers 400 to "
                    f"{name}={_sent_bound(query.get(name))}, so a 200 page can only come from a "
                    "server that did not apply it (or this client is older than the server's "
                    "accepted forms; update the client); refusing the page"
                ),
                retryable=False,
            )
    # 2026-10-10: Matching rows cannot prove filtering. Check the echo against
    # the frozen request before reading rows, including lazily read event members.
    for name, ms in (("closeAfter", after), ("closeBefore", before)):
        if ms is None:
            if isinstance(meta, Mapping) and name in meta:
                raise PredictefyError(
                    status=0,
                    code="CLOSE_BOUNDS_IGNORED",
                    message=(
                        f"the server returned an unexpected meta.{name} echo for an unsent bound; "
                        "refusing the page"
                    ),
                    retryable=False,
                )
            continue
        instant = datetime(1970, 1, 1, tzinfo=timezone.utc) + timedelta(milliseconds=ms)
        expected = instant.isoformat(timespec="milliseconds").replace("+00:00", "Z")
        echo = meta.get(name) if isinstance(meta, Mapping) else None
        if not isinstance(echo, str) or echo != expected:
            raise PredictefyError(
                status=0,
                code="CLOSE_BOUNDS_IGNORED",
                message=(
                    f"the server returned a missing or mismatched meta.{name} echo for {name}; "
                    "refusing the page"
                ),
                retryable=False,
            )
    if query.get("closeAfter") is None and query.get("closeBefore") is None:
        return
    # 2026-10-19 (terminal catalog): undated=include serves undated rows beside dated ones.
    keep_undated = query.get("undated") == "include"
    for market in markets:
        # A malformed (non-object) row cannot prove a close date either, so it reads as undated.
        row = market if isinstance(market, Mapping) else {}
        served = row.get("resolutionDate")
        ms = _close_instant_ms(served)
        if (served is None and not keep_undated) or (
            ms is not None
            and ((after is not None and ms <= after) or (before is not None and ms >= before))
        ):
            raise PredictefyError(
                status=0,
                code="CLOSE_BOUNDS_IGNORED",
                message=(
                    f"the server ignored closeAfter/closeBefore: market {row.get('marketId')} "
                    f"(resolutionDate {json.dumps(served)}) is outside the requested "
                    "exclusive window; refusing the page"
                ),
                retryable=False,
            )


def _path_segment(value: Any, name: str) -> str:
    """Quote one URL path segment, refusing None/bool so they never stringify to 'None'."""
    if value is None or isinstance(value, bool):
        raise ValidationError(
            status=400,
            code="INVALID_PATH_SEGMENT",
            message=f"{name} is required and must be a non-empty string",
            retryable=False,
        )
    return quote(str(value), safe="")


def _join_csv_arg(value: Any, name: str) -> str:
    """Join a sequence of strings as CSV, refusing bare str/bytes to prevent char-splitting."""
    if isinstance(value, (str, bytes, bytearray)):
        raise ValidationError(
            status=400,
            code="INVALID_QUERY_PARAM",
            message=f"{name} must be a sequence of strings, not a str",
            retryable=False,
        )
    try:
        items = list(value)
    except TypeError:
        raise ValidationError(
            status=400,
            code="INVALID_QUERY_PARAM",
            message=f"{name} must be a sequence of strings",
            retryable=False,
        ) from None
    if not all(isinstance(item, str) for item in items):
        raise ValidationError(
            status=400,
            code="INVALID_QUERY_PARAM",
            message=f"{name} must be a sequence of strings",
            retryable=False,
        )
    return ",".join(items)


class ExchangeClient:
    """All normalized verbs for one exchange. ``router`` is served narrowed — see RouterClient."""

    def __init__(self, http: HttpClient, name: str) -> None:
        self._http = http
        #: The path segment: a venue id or ``'router'``.
        self.name = name

    def _path(self, verb: str) -> str:
        return f"/api/{_path_segment(self.name, 'exchange')}/{verb}"

    def _trader_path(self, suffix: str) -> str:
        return f"/v1/traders/{_path_segment(self.name, 'exchange')}{suffix}"

    def fetch_movers(
        self, params: Optional[FetchMoversParams] = None
    ) -> PageList[MoverMarket]:
        """GET /api/{exchange}/fetchMovers with captured changes and bounded page metadata."""
        query: JsonDict = dict(params or {})
        # Keep an explicit empty venues list on the wire (?venues=) so the server rejects it.
        if isinstance(query.get("venues"), (list, tuple)) and len(query["venues"]) == 0:
            query["venues"] = ""
        return _unwrap_list(self._http.request("GET", self._path("fetchMovers"), query=query))

    def fetch_markets(
        self, params: Optional[FetchMarketsParams] = None
    ) -> PageList[UnifiedMarket]:
        """GET /api/{exchange}/fetchMarkets — a page of catalog markets."""
        query = _market_list_params(params)
        env = self._http.request("GET", self._path("fetchMarkets"), query=query)
        for key in ("meta", "page"):
            if key in env and env[key] is None:
                raise _invalid_list_envelope(f"market response '{key}' was null, expected an object")
        page = _unwrap_list(env)
        # 2026-10-05: Under close bounds, a page from a server that ignored them raises
        # CLOSE_BOUNDS_IGNORED. The alias, iterate_markets and the router delegate here.
        _assert_close_bounds_applied(query, page.meta, page)
        return page

    def fetch_markets_paginated(
        self, params: Optional[FetchMarketsParams] = None
    ) -> PageList[UnifiedMarket]:
        """Documented alias of fetchMarkets — delegates and keeps the page envelope.

        The hosted ``fetchMarketsPaginated`` path serves the identical handler (cursor
        pagination already lives on fetchMarkets), so this mirrors the TS alias exactly.
        """
        return self.fetch_markets(params)

    def iterate_markets(
        self, params: Optional[FetchMarketsParams] = None
    ) -> Iterator[JsonDict]:
        """Iterate every market, transparently following nextCursor page by page.

        Defaults ``snapshotTTL=0`` (no expiry) unless the caller set one — a long walk
        would otherwise outlive the server's 60s cursor TTL and 400 mid-iteration.
        """
        base: JsonDict = dict(params or {})
        if base.get("snapshotTTL") is None:
            base["snapshotTTL"] = 0
        cursor = base.get("cursor")
        seen: set[str] = set()
        for _ in range(_MAX_MARKET_PAGES):
            _record_cursor(seen, cursor)
            page = self.fetch_markets(base if cursor is None else {**base, "cursor": cursor})
            yield from page
            if page.next_cursor is None or len(page) == 0:
                return
            cursor = _validate_pagination_cursor(page.next_cursor)
        raise _invalid_list_envelope(
            "market pagination page limit exceeded; resume with the last next_cursor"
        )

    def fetch_market(self, params: Union[str, Mapping[str, Any]]) -> UnifiedMarket:
        """GET /api/{exchange}/fetchMarket: one market by marketId (string form) or slug.

        Raises ``DETAIL_PROFILE_IGNORED`` or ``NATIVE_IDENTITY_LOOKUP_IGNORED`` when the server
        does not acknowledge ``detailProfile`` or ``nativeLookupKind``/``nativeLookupValue``.
        """
        # A copy, so the check reads what was sent even if the caller changes params in flight.
        query = {"marketId": params} if isinstance(params, str) else dict(params)
        env = self._http.request("GET", self._path("fetchMarket"), query=query)
        data = unwrap_object_response(env, label="market")
        _assert_native_lookup_acknowledged(query, env.get("meta"), data)
        return data  # type: ignore[return-value]

    def fetch_events(self, params: Optional[FetchEventsParams] = None) -> PageList[UnifiedEvent]:
        """GET /api/{exchange}/fetchEvents — a page of catalog-derived events."""
        query = _event_list_params(params)
        env = self._http.request("GET", self._path("fetchEvents"), query=query)
        page = _unwrap_list(env)
        # 2026-10-05: Under close bounds, a page from a server that ignored them raises
        # CLOSE_BOUNDS_IGNORED. The server filters member markets before grouping, so every
        # member must pass; the alias and the router delegate here.
        _assert_close_bounds_applied(query, page.meta, _event_members(page))
        _assert_event_profile_acknowledged(query, env, page)
        return page

    def fetch_events_paginated(self, params: Optional[FetchEventsParams] = None) -> PageList[UnifiedEvent]:
        """Documented alias of fetchEvents — same handler, same page envelope."""
        return self.fetch_events(params)

    def fetch_event(self, params: Union[str, Mapping[str, Any]]) -> UnifiedEvent:
        """GET /api/{exchange}/fetchEvent - one event by eventId (string form) or slug.

        Raises ``DETAIL_PROFILE_IGNORED`` when the server does not acknowledge ``detailProfile``.
        """
        # Copy so the acknowledgement check uses the exact value sent even on caller mutation.
        query = {"eventId": params} if isinstance(params, str) else dict(params)
        env = self._http.request("GET", self._path("fetchEvent"), query=query)
        data = _unwrap_data(env)
        _assert_native_detail_profile(query.get("detailProfile"), env.get("meta"))
        return data

    def fetch_event_metadata(self, params: Union[str, Mapping[str, Any]]) -> EventMetadata:
        """GET /api/{exchange}/fetchEventMetadata — venue-native Kalshi event metadata.

        Takes an eventId (string form) or a params mapping. Every other known venue
        honestly answers the route's typed 501 ``NOT_SUPPORTED`` (:class:`NotSupportedError`).
        """
        query = {"eventId": params} if isinstance(params, str) else params
        return self._http.request("GET", self._path("fetchEventMetadata"), query=query)["data"]

    def fetch_series(self, params: Params = None) -> PageList:
        """GET /api/{exchange}/fetchSeries - a page of series (empty where venues have none)."""
        query = _csv_list_params(
            dict(params or {}),
            ("categories", "excludeCategories", "tags", "excludeTags"),
        )
        return _unwrap_list(self._http.request("GET", self._path("fetchSeries"), query=query))

    def fetch_categories(self) -> list[CanonicalCategory]:
        """GET /api/{exchange}/fetchCategories — canonical categories and market aggregates."""
        return self._http.request("GET", self._path("fetchCategories"))["data"]

    def fetch_tags(self, params: Optional[FetchTagsParams] = None) -> list[CanonicalTag]:
        """GET /api/{exchange}/fetchTags — canonical tags, optionally filtered by category."""
        return self._http.request(
            "GET", self._path("fetchTags"), query=params or {}
        )["data"]

    def has(self) -> ExchangeHas:
        """GET /api/{exchange}/has — the venue's per-verb capability map (never router)."""
        return self._http.request("GET", self._path("has"))["data"]

    def fetch_ohlcv(self, params: Mapping[str, Any]) -> FetchOHLCVResponse:
        """GET /api/{exchange}/fetchOHLCV — historical candles for one outcome.

        Requires ``outcomeId`` (or its backward-compatible alias ``id``) and ``resolution``.
        resolution: one of '1s', '5s', '10s', '30s', '1m', '5m', '15m', '30m',
            '1h', '4h', '6h', '1d' (server-validated).
            Sub-minute tiers are trade-derived and accrue from capture start (polymarket, kalshi).
            5m/15m/30m/4h/6h are aggregated by Predictefy from stored 1m/1h history.
        Returns the full ``{success, data, meta?}`` envelope so provenance is preserved.
        """
        query = _read_times(params, ("start", "end"))
        env = self._http.request("GET", self._path("fetchOHLCV"), query=query)
        return _checked_envelope(env, rows=True)

    def fetch_sparklines(
        self,
        items: Sequence[Union[str, SparklineRequestItem]],
        options: Optional[FetchSparklinesOptions] = None,
    ) -> PageList[SparklineSeries]:
        """POST /api/{exchange}/fetchSparklines: closing prices for up to 50 outcomes.

        Reads stored history only (never a venue call). One series per item, in request
        order, with the batch :class:`SparklineMeta` on ``.meta``. Venue-scoped: the router
        does not serve it.
        """
        if isinstance(items, str):  # a str would be sent as one item per character
            raise TypeError("items must be a sequence of outcome ids, not a str")
        args: list[Any] = [list(items)]
        chosen = {key: value for key, value in (options or {}).items() if value is not None}
        if chosen:
            args.append(chosen)
        return _unwrap_list(
            self._http.request("POST", self._path("fetchSparklines"), body={"args": args})
        )

    def fetch_order_book(
        self, params: Union[str, Mapping[str, Any]]
    ) -> FetchOrderBookResponse:
        """GET /api/{exchange}/fetchOrderBook — a live or archived book response.

        Returns the full envelope. ``data`` is one book, or an ASC list for ``since+until``.
        """
        query = {"outcomeId": params} if isinstance(params, str) else params
        query = _read_times(query, ("at", "since", "until"), mode="archive")
        is_range = query.get("since") is not None and query.get("until") is not None
        env = self._http.request("GET", self._path("fetchOrderBook"), query=query)
        return _checked_envelope(env, rows=is_range)

    def fetch_order_books(self, outcome_ids: list[str]) -> dict[str, JsonDict]:
        """POST /api/{exchange}/fetchOrderBooks - batch books, keyed by outcome id."""
        env = self._http.request(
            "POST", self._path("fetchOrderBooks"), body={"args": [outcome_ids]}
        )
        return unwrap_object_response(env, label="order books")

    def fetch_trades(self, params: Union[str, Mapping[str, Any]]) -> PageList:
        """GET /api/{exchange}/fetchTrades - the recent-trades tape for one outcome."""
        query = {"outcomeId": params} if isinstance(params, str) else params
        query = _read_times(query, ("start", "end"))
        env = self._http.request("GET", self._path("fetchTrades"), query=query)
        for key in ("meta", "page"):
            if key in env and env[key] is None:
                raise _invalid_list_envelope(
                    f"trade response '{key}' was null, expected an object"
                )
        page = _unwrap_list(env)
        # Archive trade pages carry their continuation cursor inside meta.nextCursor.
        if page.next_cursor is None and page.meta is not None and "nextCursor" in page.meta:
            raw_cursor = page.meta["nextCursor"]
            if raw_cursor is not None and not isinstance(raw_cursor, str):
                raise _invalid_list_envelope(
                    "unexpected meta.nextCursor cursor in API response"
                )
            if isinstance(raw_cursor, str):
                page.next_cursor = raw_cursor
        return page

    def fetch_trader_trades(self, market_id: str, params: Params = None) -> PageList:
        """GET /v1/traders/{venue}/markets/{marketId}/trades - wallet-attributed tape."""
        path = self._trader_path(f"/markets/{_path_segment(market_id, 'market_id')}/trades")
        return _unwrap_list(self._http.request("GET", path, query=params or {}))

    def fetch_holders(self, market_id: str, params: Params = None) -> PageList:
        """GET /v1/traders/{venue}/markets/{marketId}/holders - top outcome holders."""
        path = self._trader_path(f"/markets/{_path_segment(market_id, 'market_id')}/holders")
        return _unwrap_list(self._http.request("GET", path, query=params or {}))

    def fetch_leaderboard(self, params: Params = None) -> PageList:
        """GET /v1/traders/{venue}/leaderboard - native or stored score ranking."""
        return _unwrap_list(
            self._http.request("GET", self._trader_path("/leaderboard"), query=params or {})
        )

    def fetch_wallet_profile(self, addr: str) -> JsonDict:
        """GET /v1/traders/{venue}/wallets/{addr} - scored wallet profile."""
        path = self._trader_path(f"/wallets/{_path_segment(addr, 'addr')}")
        return self._http.request("GET", path)["data"]

    def fetch_wallet_trades(self, addr: str, params: Params = None) -> PageList:
        """GET /v1/traders/{venue}/wallets/{addr}/trades - wallet trade history."""
        path = self._trader_path(f"/wallets/{_path_segment(addr, 'addr')}/trades")
        return _unwrap_list(self._http.request("GET", path, query=params or {}))

    def get_execution_price(
        self, order_book: Mapping[str, Any], side: str, size: float
    ) -> float:
        """POST /api/{exchange}/getExecutionPrice — VWAP to fill ``size`` (0 if unfillable).

        Stateless calculator: pass ``fetch_order_book(...)["data"]`` for a single book.
        """
        checked_size = _require_positive_finite(size, "size", "get_execution_price")
        return _unwrap_data(
            self._http.request(
                "POST",
                self._path("getExecutionPrice"),
                body={"args": [order_book, side, checked_size]},
            )
        )

    def get_execution_price_detailed(
        self, order_book: Mapping[str, Any], side: str, size: float
    ) -> JsonDict:
        """POST /api/{exchange}/getExecutionPriceDetailed — VWAP + partial-fill breakdown."""
        checked_size = _require_positive_finite(size, "size", "get_execution_price_detailed")
        return _unwrap_data(
            self._http.request(
                "POST",
                self._path("getExecutionPriceDetailed"),
                body={"args": [order_book, side, checked_size]},
            )
        )


# The verbs the server actually serves for `router` (the all-venues union): the list
# verbs, fetch_event, and the stateless execution-price calculators. fetch_market /
# fetch_ohlcv / order-book / trades are venue-scoped (the server 400s them for router),
# so RouterClient omits them — a runtime narrowing mirroring the TS RouterClient type.
_ROUTER_VERBS = (
    "fetch_movers",
    "fetch_markets",
    "fetch_markets_paginated",
    "iterate_markets",
    "fetch_events",
    "fetch_events_paginated",
    "fetch_event",
    "fetch_series",
    "fetch_categories",
    "fetch_tags",
    "get_execution_price",
    "get_execution_price_detailed",
    "fetch_event_matches",
    "fetch_market_matches",
    "fetch_matches",
    "fetch_matched_markets",
    "fetch_matched_prices",
    "compare_market_prices",
    "fetch_hedges",
    "fetch_matched_market_clusters",
    "fetch_matched_event_clusters",
    "fetch_arbitrage",
    "fetch_related_markets",
    "filter_markets",
    "filter_events",
)


def _matched_query(params: Params) -> JsonDict:
    """Encode pairVenues/venues/relations sequences as one CSV without mutating caller params."""
    return _csv_list_params(dict(params or {}), ("pairVenues", "venues", "relations"))


def _matched_cluster_params(params: Params) -> JsonDict:
    """Encode matched-cluster list filters as CSV without mutating caller params."""
    return _csv_list_params(dict(params or {}), ("venues", "excludeVenues", "relations"))


def _matched_market_cluster_params(params: Params) -> JsonDict:
    """Extract optional UnifiedMarket anchor shorthand before CSV-encoding cluster filters."""
    if not isinstance(params, Mapping):
        return _matched_cluster_params(params)
    if "outcomes" in params:
        market: Any = params
        filters: JsonDict = {}
    else:
        filters = dict(params)
        market = filters.pop("market", None)
    if isinstance(market, Mapping):
        if filters.get("marketId") is None and market.get("marketId") is not None:
            source = market.get("sourceExchange")
            filters["marketId"] = f"{source}:{market['marketId']}" if source else market["marketId"]
        if filters.get("slug") is None and filters.get("marketId") is None and market.get("slug") is not None:
            filters["slug"] = market["slug"]
    return _matched_cluster_params(filters)


def _matched_event_cluster_params(params: Params) -> JsonDict:
    """Extract optional UnifiedEvent anchor shorthand before CSV-encoding cluster filters."""
    if not isinstance(params, Mapping):
        return _matched_cluster_params(params)
    if "markets" in params and "id" in params:
        event: Any = params
        filters: JsonDict = {}
    else:
        filters = dict(params)
        event = filters.pop("event", None)
    if isinstance(event, Mapping):
        if filters.get("eventId") is None and event.get("id") is not None:
            source = event.get("sourceExchange")
            filters["eventId"] = f"{source}:{event['id']}" if source else event["id"]
        if filters.get("slug") is None and filters.get("eventId") is None and event.get("slug") is not None:
            filters["slug"] = event["slug"]
    return _matched_cluster_params(filters)


class RouterClient:
    """The all-venues union (``router``) — narrowed to only the verbs the server accepts.

    Wraps an :class:`ExchangeClient`; the venue-scoped verbs are deliberately absent
    (calling them on router would be a guaranteed 400).
    """

    def __init__(self, exchange: ExchangeClient) -> None:
        self._ex = exchange
        self.name = exchange.name

    def fetch_movers(
        self, params: Optional[FetchMoversParams] = None
    ) -> PageList[MoverMarket]:
        """GET /api/router/fetchMovers across the selected venues."""
        return self._ex.fetch_movers(params)

    def fetch_markets(self, params: Optional[FetchMarketsParams] = None) -> PageList:
        """GET /api/router/fetchMarkets — a page across all venues."""
        return self._ex.fetch_markets(params)

    def fetch_markets_paginated(self, params: Optional[FetchMarketsParams] = None) -> PageList:
        """Documented alias of the router's fetchMarkets."""
        return self._ex.fetch_markets_paginated(params)

    def iterate_markets(self, params: Optional[FetchMarketsParams] = None) -> Iterator[JsonDict]:
        """Iterate every market across all venues, following nextCursor."""
        return self._ex.iterate_markets(params)

    def fetch_events(self, params: Optional[FetchEventsParams] = None) -> PageList[UnifiedEvent]:
        """GET /api/router/fetchEvents — a page of events across all venues."""
        return self._ex.fetch_events(params)

    def fetch_events_paginated(self, params: Optional[FetchEventsParams] = None) -> PageList[UnifiedEvent]:
        """Documented alias of the router's fetchEvents."""
        return self._ex.fetch_events_paginated(params)

    def fetch_event(self, params: Union[str, Mapping[str, Any]]) -> UnifiedEvent:
        """GET /api/router/fetchEvent — one event (400 only on a cross-venue ambiguous key)."""
        return self._ex.fetch_event(params)

    def fetch_series(self, params: Params = None) -> PageList:
        """GET /api/router/fetchSeries — a page of series across all venues."""
        return self._ex.fetch_series(params)

    def fetch_categories(self) -> list[CanonicalCategory]:
        """GET /api/router/fetchCategories — canonical categories across all venues."""
        return self._ex.fetch_categories()

    def fetch_tags(self, params: Optional[FetchTagsParams] = None) -> list[CanonicalTag]:
        """GET /api/router/fetchTags — canonical tags across all venues."""
        return self._ex.fetch_tags(params)

    def fetch_event_matches(
        self, params: Optional[EventMatchesParams] = None
    ) -> PageList[EventMatchResult]:
        """GET /api/router/fetchEventMatches: the same real-world event on other venues.

        Pass ``eventId`` as ``{venue}:{eventId}`` for a lookup, or omit it to browse pairs.
        ``similarity`` is an uncalibrated score, never a confidence. Events carry no prices,
        so use the market comparison verbs for any price question.
        """
        return _unwrap_list(
            self._ex._http.request(
                "GET", self._ex._path("fetchEventMatches"), query=dict(params or {})
            )
        )

    def fetch_market_matches(
        self, params: Optional[FetchMarketMatchesParams] = None
    ) -> PageList[JsonDict]:
        """GET /api/router/fetchMarketMatches — lookup or browse cross-venue matches."""
        return _unwrap_list(
            self._ex._http.request(
                "GET", self._ex._path("fetchMarketMatches"), query=_matched_query(params)
            )
        )

    def fetch_matches(
        self, params: Optional[FetchMarketMatchesParams] = None
    ) -> PageList[JsonDict]:
        """Deprecated exact alias of fetchMarketMatches; prefer ``fetch_market_matches``."""
        return _unwrap_list(
            self._ex._http.request(
                "GET", self._ex._path("fetchMatches"), query=_matched_query(params)
            )
        )

    def fetch_matched_markets(
        self, params: Optional[FetchMatchedMarketsParams] = None
    ) -> PageList[JsonDict]:
        """GET /api/router/fetchMatchedMarkets: browse indicative price pairs.

        Admitted partial-cluster outright pairs include the optional ``servingClass``
        field with value ``'partial-cluster outright pair'``. Complete-cluster pairs
        omit it. The marker proves only the two legs, not the whole cluster.
        """
        return _unwrap_list(
            self._ex._http.request(
                "GET", self._ex._path("fetchMatchedMarkets"), query=_matched_query(params)
            )
        )

    def fetch_matched_prices(
        self, params: Optional[FetchMatchedMarketsParams] = None
    ) -> PageList[JsonDict]:
        """Deprecated exact alias; prefer ``fetch_matched_markets``.

        The optional ``servingClass: 'partial-cluster outright pair'`` marker has
        the same meaning here and is absent on complete-cluster pairs.
        """
        return _unwrap_list(
            self._ex._http.request(
                "GET", self._ex._path("fetchMatchedPrices"), query=_matched_query(params)
            )
        )

    def compare_market_prices(
        self, params: Union[str, CompareMarketPricesParams]
    ) -> PageList[JsonDict]:
        """GET /api/router/compareMarketPrices — one anchor's indicative venue prices."""
        query = {"marketId": params} if isinstance(params, str) else params
        return _unwrap_list(
            self._ex._http.request(
                "GET", self._ex._path("compareMarketPrices"), query=query
            )
        )

    def fetch_hedges(self, params: Union[str, FetchHedgesParams]) -> PageList[JsonDict]:
        """GET /api/router/fetchHedges — indicative opposite-side hedge candidates."""
        query = {"marketId": params} if isinstance(params, str) else params
        return _unwrap_list(
            self._ex._http.request("GET", self._ex._path("fetchHedges"), query=query)
        )

    def fetch_matched_market_clusters(
        self, params: Optional[FetchMatchedMarketClustersParams] = None
    ) -> PageList[MatchedMarketCluster]:
        """GET /api/router/fetchMatchedMarketClusters - full matched market clusters."""
        return _unwrap_list(
            self._ex._http.request(
                "GET",
                self._ex._path("fetchMatchedMarketClusters"),
                query=_matched_market_cluster_params(params),
            )
        )

    def fetch_matched_event_clusters(self, params: Params = None) -> PageList:
        """GET /api/router/fetchMatchedEventClusters - full matched event clusters."""
        return _unwrap_list(
            self._ex._http.request(
                "GET",
                self._ex._path("fetchMatchedEventClusters"),
                query=_matched_event_cluster_params(params),
            )
        )

    def fetch_arbitrage(
        self, params: Optional[FetchArbitrageParams] = None
    ) -> ArbitrageAssessments:
        """GET /api/router/fetchArbitrage, assess discrepancy clusters against live books.

        Optional stake sizing is available only where supported.
        stake is a positive finite USD budget, at most 1,000,000 with at most 2 decimals;
        limit must be <= 100 with stake. Sizing adds no credits to the existing request
        weight and does not change contracts or provide deeper-book coverage.
        """
        query: JsonDict = _csv_list_params(dict(params or {}), ("venues",))
        stake = query.get("stake")
        if stake is not None:
            # Reject bool (subclass of int) and non-numbers before numeric comparisons;
            # check bounds before isfinite so a huge int cannot raise OverflowError.
            if (
                isinstance(stake, bool)
                or not isinstance(stake, (int, float))
                or stake <= 0
                or stake > 1_000_000
                or not math.isfinite(stake)
                or round(stake, 2) != stake
            ):
                raise ValidationError(
                    status=400, code="VALIDATION_ERROR",
                    message=(
                        "fetch_arbitrage: stake must be > 0, <= 1000000 "
                        "and have at most 2 decimals"
                    ),
                    retryable=False,
                )
            limit = query.get("limit")
            if limit is not None and (
                isinstance(limit, bool) or not isinstance(limit, (int, float)) or limit > 100
            ):
                raise ValidationError(
                    status=400, code="VALIDATION_ERROR",
                    message="fetch_arbitrage: limit with stake must be <= 100", retryable=False,
                )
            query["stake"] = f"{stake:.2f}"
        return _unwrap_list(
            self._ex._http.request("GET", self._ex._path("fetchArbitrage"), query=query)
        )

    def fetch_related_markets(
        self, params: Union[str, FetchRelatedMarketsParams]
    ) -> PageList[JsonDict]:
        """GET /api/router/fetchRelatedMarkets — verified outcome-implication edges."""
        query = {"marketId": params} if isinstance(params, str) else params
        return _unwrap_list(
            self._ex._http.request(
                "GET", self._ex._path("fetchRelatedMarkets"), query=query
            )
        )

    def filter_markets(
        self,
        markets: list[UnifiedMarket],
        criteria: Union[str, MarketFilterCriteria],
    ) -> list[UnifiedMarket]:
        """POST /api/router/filterMarkets — filter caller-supplied markets."""
        return self._ex._http.request(
            "POST",
            self._ex._path("filterMarkets"),
            body={"args": [markets, criteria]},
        )["data"]

    def filter_events(
        self,
        events: list[UnifiedEvent],
        criteria: Union[str, EventFilterCriteria],
    ) -> list[UnifiedEvent]:
        """POST /api/router/filterEvents — filter caller-supplied events."""
        return self._ex._http.request(
            "POST",
            self._ex._path("filterEvents"),
            body={"args": [events, criteria]},
        )["data"]

    def get_execution_price(self, order_book: Mapping[str, Any], side: str, size: float) -> float:
        """POST /api/router/getExecutionPrice — stateless VWAP calculator."""
        return self._ex.get_execution_price(order_book, side, size)

    def get_execution_price_detailed(
        self, order_book: Mapping[str, Any], side: str, size: float
    ) -> JsonDict:
        """POST /api/router/getExecutionPriceDetailed — stateless VWAP + partial fill."""
        return self._ex.get_execution_price_detailed(order_book, side, size)


class BillingClient:
    """Credit purchasing (Stripe Checkout)."""

    def __init__(self, http: HttpClient) -> None:
        self._http = http

    def checkout(self, params: Mapping[str, Any]) -> JsonDict:
        """POST /v1/billing/checkout — create a Checkout session for a credit pack.

        Redirect the buyer to the returned ``url``; credits land via webhook after payment.
        """
        return self._http.request("POST", "/v1/billing/checkout", body=params)["data"]


class WebhookEndpointRotated(TypedDict):
    """An endpoint with its new one-time signing secret and rotation timestamp."""

    id: str
    url: str
    events: list[str]
    active: bool
    createdAt: str
    secret: str
    rotatedAt: str


class FeedsClient:
    """Data Feeds (``client.feeds``): Binance and Chainlink REFERENCE prices.

    A lane apart from prediction-market venues. While the feature is off, every route
    answers 503 ``FEEDS_UNAVAILABLE`` (a :class:`FeatureDisabledError`). An operation a feed
    does not support answers 501 ``NOT_SUPPORTED``; ``list()`` reports each capability map.
    """

    def __init__(self, http: HttpClient) -> None:
        self._http = http

    def _path(self, feed: str, verb: str) -> str:
        return f"/api/feeds/{_path_segment(feed, 'feed')}/{verb}"

    def list(self) -> list[FeedDirectoryEntry]:
        """GET /api/feeds: the feed directory with each feed's capability map."""
        return self._http.request("GET", "/api/feeds")["data"]

    def load_markets(self, feed: str) -> dict[str, FeedMarket]:
        """GET /api/feeds/{feed}/loadMarkets: the feed's price pairs, keyed by symbol."""
        return self._http.request("GET", self._path(feed, "loadMarkets"))["data"]

    def fetch_ticker(self, feed: str, symbol: str) -> FeedTicker:
        """GET /api/feeds/{feed}/fetchTicker: the latest reference price for one pair."""
        return self._http.request(
            "GET", self._path(feed, "fetchTicker"), query={"symbol": symbol}
        )["data"]

    def fetch_tickers(
        self, feed: str, symbols: Optional[Sequence[str]] = None
    ) -> dict[str, FeedTicker]:
        """GET /api/feeds/{feed}/fetchTickers: reference prices keyed by symbol.

        Pass up to 20 symbols, or omit ``symbols`` for every pair on the feed.
        """
        if isinstance(symbols, str):  # a str would be joined one character at a time
            raise TypeError("symbols must be a sequence of symbols, not a str")
        query = {"symbols": ",".join(symbols)} if symbols else None
        return self._http.request("GET", self._path(feed, "fetchTickers"), query=query)["data"]

    def fetch_oracle_round(self, feed: str, symbol: str) -> FeedOracleRound:
        """GET /api/feeds/{feed}/fetchOracleRound: the latest Chainlink price update.

        ``symbol`` is the oracle pair, for example ``BTC/USD``. Binance answers 501.
        """
        return self._http.request(
            "GET", self._path(feed, "fetchOracleRound"), query={"symbol": symbol}
        )["data"]

    def fetch_oracle_history(
        self, feed: str, symbol: str, *, limit: Optional[int] = None
    ) -> PageList[FeedOracleRound]:
        """GET /api/feeds/{feed}/fetchOracleHistory: recent Chainlink updates, newest first.

        ``limit`` is 1 to 50 (default 10). The list can be shorter than ``limit``: an update
        with no recorded price is skipped, never padded. ``.meta`` holds the list metadata.
        """
        return _unwrap_list(
            self._http.request(
                "GET",
                self._path(feed, "fetchOracleHistory"),
                query={"symbol": symbol, "limit": limit},
            )
        )

    def fetch_historical_prices(
        self, feed: str, params: FetchFeedHistoricalPricesParams
    ) -> PageList[FeedTicker]:
        """GET /api/feeds/{feed}/fetchHistoricalPrices: reference prices in a time range.

        ``fromTimestamp`` and ``untilTimestamp`` are inclusive Unix seconds. A range with no
        observations is an empty list. ``.meta`` holds the list metadata.
        """
        return _unwrap_list(
            self._http.request("GET", self._path(feed, "fetchHistoricalPrices"), query=params)
        )


class WebhooksClient:
    """Account-scoped webhook endpoint management and delivery polling."""

    def __init__(self, http: HttpClient) -> None:
        self._http = http

    def create(self, params: Mapping[str, Any]) -> JsonDict:
        """POST /v1/webhooks — returns the signing secret exactly once."""
        return self._http.request("POST", "/v1/webhooks", body=params)["data"]

    def list(self) -> list[JsonDict]:
        """GET /v1/webhooks — list owned endpoints without signing secrets."""
        return self._http.request("GET", "/v1/webhooks")["data"]

    def delete(self, endpoint_id: str) -> None:
        """DELETE /v1/webhooks/{id} - delete one owned endpoint."""
        path = f"/v1/webhooks/{_path_segment(endpoint_id, 'endpoint_id')}"
        self._http.request("DELETE", path)

    def rotate(self, endpoint_id: str) -> WebhookEndpointRotated:
        """POST /v1/webhooks/{id}/rotate returns the new signing secret exactly once.

        Raises NotFoundError when the endpoint does not belong to this account.
        """
        path = f"/v1/webhooks/{_path_segment(endpoint_id, 'endpoint_id')}/rotate"
        return self._http.request("POST", path)["data"]

    def deliveries(self, endpoint_id: str, params: Params = None) -> JsonDict:
        """GET /v1/webhooks/{id}/deliveries - poll a stable newest-last page."""
        endpoint = _path_segment(endpoint_id, "endpoint_id")
        path = f"/v1/webhooks/{endpoint}/deliveries"
        return self._http.request("GET", path, query=params or {})["data"]


class AccountClient:
    """Hosted Account Intelligence reads for one explicit venue and account."""

    def __init__(self, http: HttpClient) -> None:
        self._http = http

    def _venue_path(self, venue: str, suffix: str) -> str:
        return f"/v1/accounts/{_path_segment(venue, 'venue')}{suffix}"

    def _account_path(self, venue: str, account_id: str, suffix: str = "") -> str:
        account = _path_segment(account_id, "account_id")
        return self._venue_path(venue, f"/{account}{suffix}")

    def _fetch_list(
        self,
        venue: str,
        account_id: str,
        resource: str,
        *,
        limit: Optional[int],
        cursor: Optional[str] = None,
    ) -> PageList:
        query = {"limit": limit, "cursor": cursor}
        path = self._account_path(venue, account_id, f"/{resource}")
        return _unwrap_list(self._http.request("GET", path, query=query))

    def fetch_capabilities(self, venue: str) -> JsonDict:
        """GET /v1/accounts/{venue}/capabilities — hosted resource registry."""
        path = self._venue_path(venue, "/capabilities")
        return self._http.request("GET", path)["data"]

    def fetch_snapshot(self, venue: str, account_id: str) -> JsonDict:
        """GET /v1/accounts/{venue}/{accountId} — bounded hosted account snapshot."""
        return self._http.request("GET", self._account_path(venue, account_id))["data"]

    def fetch_balances(
        self, venue: str, account_id: str, limit: Optional[int] = None
    ) -> PageList:
        """GET .../balances — hosted balances with ``total_count``; no cursor lane."""
        return self._fetch_list(venue, account_id, "balances", limit=limit)

    def fetch_positions(
        self,
        venue: str,
        account_id: str,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
    ) -> PageList:
        """GET .../positions — one hosted cursor page."""
        return self._fetch_list(
            venue, account_id, "positions", limit=limit, cursor=cursor
        )

    def fetch_open_orders(
        self,
        venue: str,
        account_id: str,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
    ) -> PageList:
        """GET .../open-orders — one hosted cursor page."""
        return self._fetch_list(
            venue, account_id, "open-orders", limit=limit, cursor=cursor
        )

    def fetch_fills(
        self,
        venue: str,
        account_id: str,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
    ) -> PageList:
        """GET .../fills — one hosted cursor page."""
        return self._fetch_list(venue, account_id, "fills", limit=limit, cursor=cursor)


# -- Execution (isolated execution service) -----------------------------------

#: Persisted execution lifecycle state. ``acked`` means the venue accepted and relayed the
#: artifact, NOT proof it is resting or filled; confirm with fetch/refresh. ``partly_filled`` means
#: the venue reported a partial fill and the remainder is still open (an open status).
ExecutionStatus = Literal[
    "built", "signed", "submitted", "acked", "partly_filled", "filled", "failed", "expired",
    "canceled",
]
ExecutionIntent = Literal["order", "cancel", "modify", "redeem"]


class ExecVenueGating(TypedDict):
    """Deployment gating for one armed lane."""

    armed: bool
    #: False means every build fails closed even though the lane is wired.
    artifactBounds: bool
    #: A caller-facing geofence, or a venue known to reject hosted submit from the relay.
    geoRestricted: bool


class ExecVenueConditional(TypedDict):
    """Which take-profit / stop-loss modes a venue can serve. Derived, never asserted."""

    #: The VENUE holds the trigger itself, so no Predictefy watcher is involved.
    native: bool
    #: Predictefy may replay an encrypted, already-signed submit body when the trigger fires.
    hosted: bool
    #: Always true: Predictefy watches the book, you submit with your own credentials.
    client: bool


class ExecVenueCredentialRequirement(TypedDict):
    """One credential or signing capability the caller needs before trading a venue."""

    field: str
    kind: Literal[
        "venue_api_key", "venue_api_secret", "venue_api_passphrase", "session_token",
        "oauth_client_pair", "wallet_signer", "access_token", "none",
    ]
    description: str
    #: How the caller obtains this credential without giving Predictefy custody.
    acquisition: str


class ExecVenueFundingRequirement(TypedDict):
    """Where trading funds live for a venue, and in which asset."""

    custody: Literal["venue", "self", "none"]
    asset: str
    chain: Optional[str]
    note: str


class ExecVenueTradingRequirements(TypedDict):
    """What a caller must set up before trading a venue."""

    #: Hosted execution services available for this venue.
    lanes: list[Literal["hosted"]]
    #: Why ``lanes`` is empty; None when a hosted service exists.
    reason: Optional[
        Literal["venue_api_agreement_pending", "venue_darked", "client_signed_only"]
    ]
    credentials: list[ExecVenueCredentialRequirement]
    funding: ExecVenueFundingRequirement
    #: Eligibility summary, or None when no verified summary exists.
    geo: Optional[str]
    onboardingUrl: Optional[str]
    #: Path of the venue's trading guide on the Predictefy docs site.
    guideUrl: str


class _RequiredExecVenueReadiness(TypedDict):
    buildable: bool


class ExecVenueReadiness(_RequiredExecVenueReadiness, total=False):
    """Whether the server can build an order for a venue right now."""

    #: Present only when ``buildable`` is False because a runtime precondition failed.
    reason: Literal["contract_check_unavailable", "contracts_changed", "no_verified_markets"]


class ExecVenueClientEchoed(TypedDict):
    """Predict.fun only: what client-echoed SDK orders accept."""

    types: list[str]
    isPostOnly: bool
    isFillOrKill: bool


class _RequiredExecVenueOrderTypes(TypedDict):
    types: list[str]
    timeInForce: list[str]
    postOnly: bool
    reduceOnly: bool
    makerOrCancel: bool


class ExecVenueOrderTypes(_RequiredExecVenueOrderTypes, total=False):
    """Order types and options the build accepts, in the venue's own casing."""

    #: Polymarket only: the accepted ``signatureType`` values.
    signatureTypes: list[int]
    #: Predict.fun plain LIMIT builds only.
    isPostOnly: bool
    #: Predict.fun plain MARKET builds only.
    isFillOrKill: bool
    clientEchoed: ExecVenueClientEchoed


class _RequiredExecVenueCapability(TypedDict):
    venue: str
    build: bool
    submit: bool
    cancel: bool
    modify: bool
    redeem: bool
    approveAgent: bool
    conditional: ExecVenueConditional
    gating: ExecVenueGating
    orderTypes: ExecVenueOrderTypes
    readiness: ExecVenueReadiness
    #: Credentials, funding and onboarding; None when none are recorded for this venue.
    requirements: Optional[ExecVenueTradingRequirements]


class ExecVenueCapability(_RequiredExecVenueCapability, total=False):
    """One venue row from ``list_venues``. A missing venue is not executable on this deployment."""

    #: Present only when this venue serves batch cancel for 1 to 20 owned executions.
    cancelMany: bool
    #: ``caller-signed`` means you sign the venue request with a key you hold. Absent means hosted.
    submissionAuth: Literal["caller-signed", "hosted"]


class ExecutionCollateral(TypedDict):
    """Hyperliquid HIP-4 collateral descriptor: spot, with no perp-DEX component."""

    ledger: Literal["spot"]
    destinationDex: None


class _RequiredExecution(TypedDict):
    executionId: str
    venue: str
    intent: ExecutionIntent
    status: ExecutionStatus
    #: The venue-shaped authless/unsigned artifact. Sign it OUTSIDE this SDK.
    unsigned: Any
    #: The validated relayed artifact, or None before submission (never credentials).
    submittedArtifact: Any
    venueRef: Optional[str]
    notionalUsd: Optional[float]
    feeEstimate: Any
    error: Optional[str]


class Execution(_RequiredExecution, total=False):
    """One persisted execution row (build, cancel-build, and modify-build responses)."""

    collateral: ExecutionCollateral
    #: Present only on a member of a Hyperliquid multi-order (scale-order) action.
    groupId: str
    #: Zero-based position of this order in the group action.
    groupIndex: int
    #: Hyperliquid multi-order response only: sum of every member's notional.
    groupNotionalUsd: float
    #: Hyperliquid multi-order response only: every order of the action, in order.
    executions: list[Any]
    #: Pre-signing advisories lifted from the response envelope (see :func:`_exec_result`).
    warnings: list[str]


class ExecMultiOrderLeg(TypedDict, total=False):
    """ONE leg of a Hyperliquid multi-order build: 2 to 20 orders for ONE asset.

    ``asset``/``isBuy``/``owner``/``reduceOnly`` stay on the build body. The whole action is
    signed once, and submit/reserve use the LEADER execution id.
    """

    price: Union[float, str]
    size: Union[float, str]
    tif: Literal["Alo", "Ioc", "Gtc"]
    trigger: Mapping[str, Any]
    cloid: str


class ExecutionWithFills(Execution):
    """An execution plus the venue-shaped fills observed for it (submit/fetch/refresh)."""

    fills: list[Any]


class _RequiredExecDryRunBuild(TypedDict):
    dryRun: Literal[True]
    venue: str
    intent: Literal["order", "redeem"]
    unsigned: Any
    notionalUsd: float
    feeEstimate: Any


class ExecDryRunBuild(_RequiredExecDryRunBuild, total=False):
    """A build preview: fully resolved and bounds-checked, but never persisted or bound."""

    collateral: ExecutionCollateral
    warnings: list[str]


class _RequiredExecDryRunGroupBuild(TypedDict):
    dryRun: Literal[True]
    venue: str
    intent: Literal["order"]
    #: One entry per order: the shared action plus that order's index, notional and fee.
    orders: list[Any]
    notionalUsd: float
    feeEstimate: Any


class ExecDryRunGroupBuild(_RequiredExecDryRunGroupBuild, total=False):
    """A non-persisted Hyperliquid multi-order preview. It has no execution id and no group id."""

    collateral: ExecutionCollateral
    warnings: list[str]


#: A build returns the persisted row (a multi-order build is an Execution with group fields),
#: or the preview when ``dryRun`` was set.
ExecBuildResult: TypeAlias = Union[Execution, ExecDryRunBuild, ExecDryRunGroupBuild]


class ExecPrecheckAccepted(TypedDict):
    """The builder accepted this market: ``result`` is the non-persisted preview."""

    ok: Literal[True]
    result: ExecDryRunBuild


class ExecPrecheckRefused(TypedDict):
    """The server refused, typed: ``refusal`` is the error it raised."""

    ok: Literal[False]
    refusal: PredictefyError


ExecPrecheckResult: TypeAlias = Union[ExecPrecheckAccepted, ExecPrecheckRefused]


ExecCallerAuthPurpose: TypeAlias = Literal["submit", "refresh"]


class _RequiredExecCallerAuthRequest(TypedDict):
    venue: str
    purpose: ExecCallerAuthPurpose
    intent: str
    method: Literal["GET", "POST", "DELETE"]
    #: Exact path Predictefy will send, including the venue API prefix.
    path: str
    #: Header names the caller must return on the matching submit or refresh.
    headers: list[str]
    timestampUnit: Literal["milliseconds"]
    #: Symmetric freshness bound enforced before any venue call.
    timestampWindowMs: int
    messageFormat: str
    signatureAlgorithms: list[str]


class ExecCallerAuthRequest(_RequiredExecCallerAuthRequest, total=False):
    """The exact venue request the caller must authenticate with its own key."""

    #: The venue canonical query line; present (possibly empty) when the venue signs it.
    canonicalQuery: str
    #: Exact JSON body Predictefy will send, when the request has one.
    body: Any
    #: Exact raw body bytes to authenticate and to return unchanged on submit.
    bodyString: str
    #: Lowercase hex SHA-256 of ``bodyString``, or of zero bytes for a bodyless request.
    bodySha256: str


class ExecTrade(TypedDict):
    """One observed fill for an owned execution."""

    fillId: str
    executionId: str
    venue: str
    #: Venue-shaped fill payload, verbatim.
    fill: Any
    filledAt: str


class ExecDerivedPosition(TypedDict):
    """A net position derived from owned fills (disclosed by ``meta['derivation']``)."""

    venue: str
    marketId: str
    outcomeId: str
    netSize: float


# -- Conditional (take-profit / stop-loss) orders -----------------------------
# Arm a trigger rule on an already-BUILT execution, then let Predictefy watch the book.
# DARK during the beta: an account outside the allowlist receives the same 404
# ROUTE_NOT_FOUND an unmounted route returns.

ConditionalStatus = Literal[
    "armed", "triggered", "firing", "fired", "fire_failed", "canceled", "expired", "superseded"
]
ConditionalFireMode = Literal["hosted", "client"]
ConditionalActor = Literal["api", "trigger_engine", "exec_fire", "expiry"]
#: What POST /v1/exec/conditional/{id}/report says happened after the trigger.
ConditionalReportOutcome = Literal["fired", "not_submitted"]


class _TriggerSpecOptions(TypedDict, total=False):
    """The knobs both trigger shapes share. Each has a server default stored EXPLICITLY on the
    armed row: reference ``mark``, confirmations 2, dwellMs 2000, maxSpread 0.1, minSize 1."""

    #: ``mark`` (default) is the median of best bid, best ask and a fresh last trade.
    reference: Literal["mark", "bid", "ask"]
    confirmations: int
    dwellMs: int
    maxSpread: float
    minSize: float


class _RequiredStoredTriggerSpec(_TriggerSpecOptions):
    #: The direction the reference price must cross.
    when: Literal["at_or_above", "at_or_below"]
    #: The probability the reference must reach, in (0,1).
    price: float


class StoredTriggerSpec(_RequiredStoredTriggerSpec, total=False):
    """A rule that names its direction outright. The STORED rule is always this shape: ``tpsl``
    is rewritten into ``when`` at arm time and only echoed back alongside it."""

    #: Sugar, rewritten to ``when`` from the stored order's side and echoed on the stored rule.
    tpsl: Literal["tp", "sl"]


class _RequiredTpslTriggerSpec(_TriggerSpecOptions):
    #: Sugar, rewritten to ``when`` from the stored order's side and echoed on the stored rule.
    tpsl: Literal["tp", "sl"]
    #: The probability the reference must reach, in (0,1).
    price: float


class TpslTriggerSpec(_RequiredTpslTriggerSpec, total=False):
    """The documented shorthand: give ``tpsl`` and the route derives ``when`` from the stored
    order's side (it 400s only when that order names no side)."""

    #: Optional here: ``tpsl`` supplies the direction when this is omitted.
    when: Literal["at_or_above", "at_or_below"]


class _RequiredTriggerSpecParams(_TriggerSpecOptions):
    #: The probability the reference must reach, in (0,1).
    price: float


class TriggerSpecParams(_RequiredTriggerSpecParams, total=False):
    """The trigger rule attached to a built execution, as ONE constructible dict: give exactly
    one of ``when`` or ``tpsl``.

    ``when`` names the direction outright; ``tpsl`` leaves the route to derive it from the
    stored order's side. No single TypedDict can state "exactly one of", so neither key is
    required here — annotate with :class:`StoredTriggerSpec` or :class:`TpslTriggerSpec` when
    you want a checker to enforce the choice.
    """

    #: The direction the reference price must cross.
    when: Literal["at_or_above", "at_or_below"]
    #: Sugar, rewritten to ``when`` from the stored order's side and echoed on the stored rule.
    tpsl: Literal["tp", "sl"]


class _RequiredConditionalArmParams(TypedDict):
    fireMode: ConditionalFireMode
    #: The loose dict OR either precise shape. TypedDict requiredness is invariant, so naming
    #: only the loose one would make a checker reject the shapes shipped for precision.
    trigger: Union[TriggerSpecParams, StoredTriggerSpec, TpslTriggerSpec]
    #: ISO 8601. Future, within a year, and at or before the market close when we know it.
    expiresAt: str


class ConditionalArmParams(_RequiredConditionalArmParams, total=False):
    """The arm body. The ``Idempotency-Key`` header is REQUIRED alongside it."""

    #: One-cancels-other group (uuid); triggering one member cancels its still-armed siblings.
    ocoGroupId: str
    #: HOSTED ONLY, and required there: the already-signed submit body you would have posted
    #: yourself. Stored encrypted and never returned. It must carry no credential field.
    artifact: JsonDict
    #: Consulted only when the stored artifact does not name the market/outcome itself.
    marketId: str
    outcomeId: str


class ConditionalEvent(TypedDict):
    """One append-only transition, with the evidence that caused it."""

    actor: ConditionalActor
    evidence: Optional[JsonDict]
    fromStatus: Optional[str]
    id: int
    toStatus: str
    ts: str


class _RequiredConditionalOrder(TypedDict):
    #: The trusted-edge country at arm time, re-applied to the venue geofence at fire.
    armCountry: Optional[str]
    createdAt: str
    executionId: str
    expiresAt: str
    fireAttempts: int
    fireMode: ConditionalFireMode
    id: str
    lastError: Optional[str]
    marketId: str
    ocoGroupId: Optional[str]
    outcomeId: str
    status: ConditionalStatus
    #: Always the explicit shape: the server stores the derived ``when`` on the armed row.
    trigger: StoredTriggerSpec
    triggerEvidence: Optional[JsonDict]
    triggeredAt: Optional[str]
    updatedAt: str
    venue: str


class ConditionalOrder(_RequiredConditionalOrder, total=False):
    """An armed take-profit / stop-loss order. The stored hosted artifact, its hash, its key id
    and any fire lease are deliberately absent from this shape and are never returned."""

    #: Present on the single-order read only.
    events: list[ConditionalEvent]


def _idempotency_key() -> str:
    """Mint an Idempotency-Key — build/cancel/modify/submit each require a unique one."""
    return str(uuid.uuid4())


def _require_idempotency_key(key: object, method: str) -> str:
    """Guard for the calls whose key is REQUIRED and never minted, as in the TS SDK.

    A missing key would be replaced by a fresh one, so a retry would act twice. A stringified
    missing value ("None") is a key the server accepts, so later calls would replay the first.
    Control characters and non-ASCII bytes are rejected before reaching HTTP headers.
    """
    trimmed = key.strip() if isinstance(key, str) else ""
    if (
        not trimmed
        or trimmed.lower() in ("none", "null", "undefined")
        or not trimmed.isascii()
        or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in trimmed)
    ):
        raise ValidationError(
            status=400,
            code="INVALID_IDEMPOTENCY_KEY",
            message=(
                f"{method}: idempotency_key is required and must be a non-empty ASCII string "
                "without control characters; reuse the SAME key when you retry"
            ),
            retryable=False,
        )
    return trimmed


def _optional_idempotency_key(key: object, method: str) -> str:
    """Mint a UUID when omitted (None), or validate an explicit caller-supplied key."""
    if key is None:
        return _idempotency_key()
    return _require_idempotency_key(key, method)


def _order_idempotency_key(
    params: Mapping[str, Any], idempotency_key: object, method: str
) -> str:
    """Resolve an order build key: explicit key, non-blank clientOrderId fallback, or fresh UUID."""
    if idempotency_key is not None:
        return _require_idempotency_key(idempotency_key, method)
    client_order_id = params.get("clientOrderId")
    if isinstance(client_order_id, str) and client_order_id.strip():
        return _require_idempotency_key(client_order_id, method)
    return _idempotency_key()


def _exec_result(env: Mapping[str, Any]) -> Any:
    """Unwrap an execution envelope, keeping top-level ``warnings`` reachable on the row.

    Build advisories (a region-blocked hosted relay, a Hyperliquid spot shortfall) ride
    beside ``data``; dropping them would hide them at exactly the moment they matter —
    before the caller funds or signs.
    """
    data = _unwrap_data(env)
    warnings = env.get("warnings")
    if warnings is None or not isinstance(data, dict):
        return data
    return {**data, "warnings": warnings}


# Safety cap on the ids ``serve_conditional`` remembers, for a server whose sweeps never finish.
_MAX_SERVED_IDS = 100_000


class ExecClient:
    """Execution over the ISOLATED execution service (``exec_base_url``), not the reads origin.

    PRE-SIGNED ARTIFACTS ONLY. This client never accepts, transports, or derives a private
    key, mnemonic, or seed, and it performs no signing: ``build_*`` returns the venue-shaped
    unsigned artifact, you sign it with your own wallet/tooling, and ``submit_order`` carries
    the resulting signature — or the caller's own transient venue credentials, exactly as the
    route contract defines them — back to the server.

    Every route needs the ``trade`` scope, except the :meth:`list_venues` route, which
    also accepts ``read``. Execution stays non-custodial with either key.
    """

    def __init__(self, http: HttpClient) -> None:
        self._http = http

    def _path(self, venue: str, suffix: str = "") -> str:
        return f"/v1/exec/{_path_segment(venue, 'venue')}{suffix}"

    def _order_path(self, execution_id: str, suffix: str = "") -> str:
        return f"/orders/{_path_segment(execution_id, 'execution_id')}{suffix}"

    def _post(
        self,
        venue: str,
        suffix: str,
        body: Any,
        idempotency_key: Optional[str],
        *,
        method: str = "exec",
        headers: Optional[Mapping[str, str]] = None,
    ) -> Any:
        """POST one execution route with the route-mandatory Idempotency-Key header."""
        key = _optional_idempotency_key(idempotency_key, method)
        return _exec_result(
            self._http.request(
                "POST",
                self._path(venue, suffix),
                body=body,
                headers={**(headers or {}), "idempotency-key": key},
            )
        )

    def list_venues(self) -> list[ExecVenueCapability]:
        """GET /v1/exec/venues: Lists available trading venues and the execution features each supports.

        Works with an API key that has the ``read`` or ``trade`` scope. This list moves no
        money. Preparing and submitting real orders still needs ``trade``.
        """
        return self._http.request("GET", "/v1/exec/venues")["data"]

    def build_order(
        self,
        venue: str,
        params: Mapping[str, Any],
        *,
        idempotency_key: Optional[str] = None,
    ) -> ExecBuildResult:
        """POST /v1/exec/{venue}/orders/build — a persisted unsigned artifact to sign.

        ``params`` is the venue-specific build body; a fresh Idempotency-Key is minted when
        one is not supplied. Pass ``dryRun=True`` inside it for a non-persisted preview.
        Pre-signing advisories stay reachable as ``result["warnings"]``.

        Hyperliquid multi-order (scale-order) builds: scale orders are not yet enabled on the
        hosted API, so a request that carries ``orders`` is refused until they are. When enabled,
        pass ``orders`` with 2 to 20 :class:`ExecMultiOrderLeg` entries for ONE asset. The result
        is an ordinary ``Execution`` for the LEADER plus ``groupId``, ``groupNotionalUsd`` and
        ``executions`` (every order, in action order). Sign the action ONCE, then submit with the
        leader's ``executionId``. Client-direct reserve and acknowledgment are refused for a group.
        """
        key = _order_idempotency_key(params, idempotency_key, "build_order")
        return self._post(venue, "/orders/build", dict(params), key, method="build_order")

    def precheck_order(
        self,
        venue: str,
        params: Mapping[str, Any],
        *,
        idempotency_key: Optional[str] = None,
    ) -> ExecPrecheckResult:
        """Check whether the builder accepts this market now, persisting nothing (dry run).

        A typed server refusal is RETURNED as ``{'ok': False, 'refusal': ...}``; a transport
        failure still raises, because no decision ever arrived.
        """
        try:
            preview = self.build_order(
                venue, {**params, "dryRun": True}, idempotency_key=idempotency_key
            )
        except NetworkError:  # no decision reached us — never report it as a refusal
            raise
        except PredictefyError as refusal:
            return {"ok": False, "refusal": refusal}
        return {"ok": True, "result": preview}

    def submit_order(
        self,
        venue: str,
        params: Mapping[str, Any],
        *,
        idempotency_key: Optional[str] = None,
        headers: Optional[Mapping[str, str]] = None,
        caller_auth_request: Optional[ExecCallerAuthRequest] = None,
    ) -> ExecutionWithFills:
        """POST /v1/exec/{venue}/orders/submit — relay the caller's ALREADY-SIGNED artifact.

        ``params`` carries the built ``executionId`` plus that venue's authorization fields:
        a signature produced elsewhere, or the caller's own transient venue credentials.
        Pass signed headers and the caller_auth_request to echo Novig's exact bodyString.
        ``acked`` means accepted and relayed, not filled.
        """
        with _caller_auth(venue, "submit", params, headers, caller_auth_request) as (body, auth):
            return self._post(
                venue, "/orders/submit", body, idempotency_key, method="submit_order", headers=auth
            )

    def fetch_order(self, venue: str, execution_id: str) -> ExecutionWithFills:
        """GET /v1/exec/{venue}/orders/{executionId} — persisted state and observed fills.

        This reads stored lifecycle state; use ``refresh_order_status`` first when the lane
        needs the caller's venue credential to obtain newer venue truth.
        """
        return self._http.request("GET", self._path(venue, self._order_path(execution_id)))["data"]

    def build_cancel(
        self,
        venue: str,
        execution_id: str,
        params: Params = None,
        *,
        idempotency_key: Optional[str] = None,
    ) -> Execution:
        """POST .../orders/{executionId}/cancel — a NEW unsigned cancel intent to sign.

        The path id names the target; sign and submit the RETURNED build's own
        ``executionId``. Lanes whose registry row has ``cancel: false`` answer
        ``NOT_IMPLEMENTED``.
        """
        suffix = self._order_path(execution_id, "/cancel")
        return self._post(venue, suffix, dict(params or {}), idempotency_key, method="build_cancel")

    def build_batch_cancel(
        self,
        venue: str,
        execution_ids: Sequence[str],
        *,
        idempotency_key: Optional[str] = None,
    ) -> Execution:
        """POST /v1/exec/{venue}/orders/batch-cancel: ONE unsigned cancel for 1 to 20 orders.

        ``execution_ids`` are distinct owned executions on this venue; results follow their
        order. Submit the RETURNED build's own ``executionId`` with ``submit_order``, then
        read ``submittedArtifact['results']`` for each target. A venue without batch
        cancellation answers ``NOT_IMPLEMENTED``.
        """
        if isinstance(execution_ids, str):  # a str would be sent as one id per character
            raise TypeError("execution_ids must be a sequence of execution ids, not a str")
        body = {"executionIds": list(execution_ids)}
        return self._post(
            venue, "/orders/batch-cancel", body, idempotency_key, method="build_batch_cancel"
        )

    def build_modify(
        self,
        venue: str,
        execution_id: str,
        params: Mapping[str, Any],
        *,
        idempotency_key: Optional[str] = None,
    ) -> Execution:
        """POST .../orders/{executionId}/modify — a NEW unsigned modify intent to sign.

        The target must be ``submitted`` or ``acked``, and ``params`` must carry at least one
        of ``price``, ``size``, or ``trigger``. Submit the returned build's own id.
        """
        suffix = self._order_path(execution_id, "/modify")
        return self._post(venue, suffix, dict(params), idempotency_key, method="build_modify")

    def refresh_order_status(
        self, venue: str, execution_id: str, params: Params = None, *,
        headers: Optional[Mapping[str, str]] = None,
        caller_auth_request: Optional[ExecCallerAuthRequest] = None,
    ) -> ExecutionWithFills:
        """POST .../orders/{executionId}/refresh — fold venue truth into the stored row.

        No Idempotency-Key: this only reads venue state. Lanes that cannot be reconciled
        without one take the caller's own transient venue credential in ``params``; it is
        used for this read only. For Novig V3 pass headers signed for purpose ``refresh``.
        """
        path = self._path(venue, self._order_path(execution_id, "/refresh"))
        with _caller_auth(venue, "refresh", params or {}, headers, caller_auth_request) as (body, auth):
            return self._http.request("POST", path, body=body, headers=auth)["data"]

    def caller_auth_request(
        self,
        venue: str,
        execution_id: str,
        *,
        purpose: Optional[ExecCallerAuthPurpose] = None,
        subaccount: Optional[int] = None,
    ) -> ExecCallerAuthRequest:
        """GET .../orders/{executionId}/caller-auth-request: the venue request to authenticate.

        Returns the exact method, path, body and header names. The caller authenticates that
        request with its own tooling and passes the header values to submit or refresh; this
        client never receives the key. ``purpose`` defaults to ``submit`` on the server.
        ``subaccount`` is the submit-only Kalshi subaccount. A venue without a caller-signed
        path answers 501.
        """
        path = self._path(venue, self._order_path(execution_id, "/caller-auth-request"))
        query = {"purpose": purpose, "subaccount": subaccount}
        return self._http.request("GET", path, query=query)["data"]

    def _fetch_orders(
        self,
        venue: str,
        status: Literal["open", "closed", "all"],
        cursor: Optional[str],
        limit: Optional[int],
        end_user_ref: Optional[str] = None,
    ) -> PageList[Execution]:
        query = {
            "status": status,
            "cursor": cursor,
            "limit": limit,
            "endUserRef": end_user_ref,
        }
        return _unwrap_list(self._http.request("GET", self._path(venue, "/orders"), query=query))

    def fetch_open_orders(
        self,
        venue: str,
        *,
        cursor: Optional[str] = None,
        limit: Optional[int] = None,
        end_user_ref: Optional[str] = None,
    ) -> PageList[Execution]:
        """GET /v1/exec/{venue}/orders?status=open: built, signed, submitted, acked, and partly_filled."""
        return self._fetch_orders(venue, "open", cursor, limit, end_user_ref)

    def fetch_closed_orders(
        self,
        venue: str,
        *,
        cursor: Optional[str] = None,
        limit: Optional[int] = None,
        end_user_ref: Optional[str] = None,
    ) -> PageList[Execution]:
        """GET /v1/exec/{venue}/orders?status=closed — filled, failed, expired, canceled."""
        return self._fetch_orders(venue, "closed", cursor, limit, end_user_ref)

    def fetch_all_orders(
        self,
        venue: str,
        *,
        cursor: Optional[str] = None,
        limit: Optional[int] = None,
        end_user_ref: Optional[str] = None,
    ) -> PageList[Execution]:
        """GET /v1/exec/{venue}/orders?status=all — every owned execution for the venue."""
        return self._fetch_orders(venue, "all", cursor, limit, end_user_ref)

    def fetch_my_trades(
        self, venue: str, *, cursor: Optional[str] = None, limit: Optional[int] = None
    ) -> PageList[ExecTrade]:
        """GET /v1/exec/{venue}/trades — the append-only fill tape for owned executions."""
        query = {"cursor": cursor, "limit": limit}
        return _unwrap_list(self._http.request("GET", self._path(venue, "/trades"), query=query))

    def _account_read(self, venue: str, suffix: str, params: Params) -> Any:
        path = self._path(venue, suffix)
        if params is None:
            return self._http.request("GET", path)
        return self._http.request("POST", path, body=dict(params))

    def fetch_positions(self, venue: str, params: Params = None) -> PageList:
        """GET /v1/exec/{venue}/positions — lane-native rows, or derived from owned fills.

        Supply ``params`` to POST transient credentials and filters in the body.
        The derived fallback discloses itself as ``result.meta['derivation'] == 'fills'``.
        """
        return _unwrap_list(self._account_read(venue, "/positions", params))

    def fetch_balance(self, venue: str, params: Params = None) -> Any:
        """GET /v1/exec/{venue}/balance — venue-native balance when the lane serves one.

        Supply ``params`` to POST transient credentials and filters in the body.
        Unsupported lanes raise :class:`NotSupportedError`.
        """
        return self._account_read(venue, "/balance", params)["data"]

    # -- Conditional (take-profit / stop-loss) orders ----------------------
    # ``conditional`` is a reserved venue slug, so ``_path`` builds the whole family's
    # paths. Live BY PLAN since 2026-09-11 (Pro and above; the beta allowlist was
    # emptied), so a plan below Pro receives 403 PLAN_REQUIRED and 404 ROUTE_NOT_FOUND
    # is now only the operator kill-switch. Hosted FIRING remains off: a hosted order
    # arms and triggers, and nothing fires it automatically.

    def arm_conditional_order(
        self,
        venue: str,
        execution_id: str,
        params: ConditionalArmParams,
        *,
        idempotency_key: str,
    ) -> ConditionalOrder:
        """POST .../orders/{executionId}/arm — attach a trigger rule to a BUILT execution.

        ``idempotency_key`` is REQUIRED and is never minted here: a fresh key per retry would
        arm a SECOND conditional on the same execution, so reuse the SAME key when you retry.
        A first-seen key returns 201 with the new order; a repeat returns 200 with the stored
        one plus ``Idempotency-Replay: true``.
        """
        key = _require_idempotency_key(idempotency_key, "arm_conditional_order")
        suffix = self._order_path(execution_id, "/arm")
        return self._post(venue, suffix, dict(params), key)

    def list_conditional_orders(
        self,
        *,
        status: Optional[Union[ConditionalStatus, str]] = None,
        venue: Optional[str] = None,
        fire_mode: Optional[ConditionalFireMode] = None,
        cursor: Optional[str] = None,
        limit: Optional[int] = None,
        should_stop: Optional[Callable[[], bool]] = None,
    ) -> PageList[ConditionalOrder]:
        """GET /v1/exec/conditional — your conditional orders across every venue, newest first.

        ``status`` accepts ``all`` (the default) or a comma-separated subset of the lifecycle.
        ``fire_mode`` narrows to ``client`` or ``hosted``: filtered server-side where supported
        and locally otherwise, so a narrowed page can be SHORT of ``limit`` while its cursor
        still pages you forward. ``should_stop`` cuts a 429 backoff short, so a caller that
        has stopped is never left waiting on a retry it no longer wants.
        """
        query = {
            "status": status,
            "venue": venue,
            "fireMode": fire_mode,
            "cursor": cursor,
            "limit": limit,
        }
        page = _unwrap_conditional_list(
            self._http.request(
                "GET", "/v1/exec/conditional", query=query, should_stop=should_stop
            )
        )
        raw_count = len(page)
        if fire_mode is not None:
            # Narrowed here as well: a server that does not yet honor the query parameter
            # returns every mode, and a caller who ASKED for one must never be handed another.
            # Sliced in place so the page keeps its cursor and meta.
            page[:] = [
                order
                for order in page
                if not isinstance(order, Mapping) or order.get("fireMode") == fire_mode
            ]
        # What the SERVER sent, so a caller can see that narrowing shortened this page - and
        # that an EMPTY narrowed page is not the end of the window, only its cursor says that.
        page.meta = {**(page.meta or {}), "rawCount": raw_count}
        return page

    def get_conditional_order(self, conditional_id: str) -> ConditionalOrder:
        """GET /v1/exec/conditional/{id} - one order plus the ``events`` trail behind it."""
        path = f"/v1/exec/conditional/{_path_segment(conditional_id, 'conditional_id')}"
        return self._http.request("GET", path)["data"]

    def cancel_conditional_order(
        self, conditional_id: str, *, idempotency_key: Optional[str] = None
    ) -> ConditionalOrder:
        """POST /v1/exec/conditional/{id}/cancel - armed -> canceled, erasing any artifact.

        Cancelling an already-canceled order is a no-op success, so the key defaults to a
        STABLE per-order value rather than a fresh uuid.
        """
        segment = _path_segment(conditional_id, "conditional_id")
        suffix = f"/{segment}/cancel"
        key = (
            f"cancel-conditional:{conditional_id}"
            if idempotency_key is None
            else _require_idempotency_key(idempotency_key, "cancel_conditional_order")
        )
        return self._post("conditional", suffix, {}, key, method="cancel_conditional_order")

    def report_conditional_order(
        self,
        conditional_id: str,
        *,
        outcome: Optional[ConditionalReportOutcome] = None,
        execution_id: Optional[str] = None,
        venue_ref: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> ConditionalOrder:
        """POST /v1/exec/conditional/{id}/report - CLIENT mode: close a triggered order
        yourself, so its trail is complete.

        ``outcome="fired"`` (the server default when omitted) links the execution your own
        submit became; ``execution_id`` defaults to the armed one. ``outcome="not_submitted"``
        says the venue never accepted it and settles the order ``fire_failed`` - send neither
        ``execution_id`` nor ``venue_ref`` with it, and expect a 409 if Predictefy recorded a
        submission of its own for that execution. Reporting is the way out of an order cancel
        refuses because a reservation was taken. Only a triggered order accepts a report.
        """
        body: JsonDict = {}
        if outcome is not None:
            body["outcome"] = outcome
        if execution_id is not None:
            body["executionId"] = execution_id
        if venue_ref is not None:
            body["venueRef"] = venue_ref
        segment = _path_segment(conditional_id, "conditional_id")
        suffix = f"/{segment}/report"
        key = (
            f"report-conditional:{conditional_id}"
            if idempotency_key is None
            else _require_idempotency_key(idempotency_key, "report_conditional_order")
        )
        return self._post("conditional", suffix, body, key, method="report_conditional_order")

    def serve_conditional(
        self,
        on_triggered: Callable[[ConditionalOrder], Any],
        *,
        poll_s: float = 2.0,
        stop: Optional[threading.Event] = None,
        max_pages: int = 20,
        on_error: Optional[Callable[[BaseException], Any]] = None,
    ) -> None:
        """The CLIENT-mode fire loop: poll for triggered CLIENT-mode orders and hand each one
        to ``on_triggered`` exactly once, then submit it yourself and call
        :meth:`report_conditional_order`.

        Blocks until ``stop`` is set (anything with ``is_set()``/``wait(timeout)`` works), and
        runs forever without one. Setting ``stop`` ends the wait between polls immediately
        rather than sitting out the rest of the gap, and stops the batch AT ONCE: no callback
        runs after it. Dedupe is in memory and lives as long as this call, so a restarted loop
        sees still-triggered orders again. An exception from ``on_triggered`` propagates and
        ends the loop.

        Every poll walks all pages; ``max_pages`` bounds one poll's walk and the next poll
        RESUMES where it stopped, so a trigger older than one page is served rather than
        starved. A FAILED poll goes to ``on_error`` and is retried on the next tick instead
        of ending the loop; without a handler it is swallowed.

        Memory stays bounded on a long-running loop. When a sweep walks the whole window to its
        end without a failed page, every served id that was NOT listed in it has left
        ``triggered`` and is forgotten; ids still listed stay deduped, so nothing is served
        twice. A sweep cut short by ``max_pages`` keeps its listed ids across polls until it
        finishes, and a failed sweep forgets nothing. As a last-resort cap the least recently
        seen ids are dropped once more than ``_MAX_SERVED_IDS`` are held.

        Raises ``ValueError`` before any request if ``max_pages`` is not an integer >= 1 or
        ``poll_s`` is not a finite number >= 0.
        """
        if isinstance(max_pages, bool) or not isinstance(max_pages, int) or max_pages < 1:
            raise ValueError("max_pages must be an integer >= 1")
        if isinstance(poll_s, bool) or not isinstance(poll_s, (int, float)):
            raise ValueError("poll_s must be a finite number >= 0")
        try:
            # The sign check comes first so a huge negative int is rejected as negative; a huge
            # positive int overflows ``isfinite`` and is rejected here as well.
            poll_ok = not poll_s < 0 and math.isfinite(poll_s)
        except OverflowError:
            poll_ok = False
        if not poll_ok:
            raise ValueError("poll_s must be a finite number >= 0")
        # order id -> id of the last sweep that listed it. Kept in least-recently-seen order
        # (a re-seen id is moved to the end) so the safety cap drops the stalest id first.
        served: dict[str, int] = {}
        # Generation counter for the full-window sweep (page one to the last page). It is bumped
        # when a sweep starts at page one and held while a ``max_pages`` cut resumes it.
        sweep_id = 0
        # Carried BETWEEN polls: ``max_pages`` is a safety bound, not a horizon, so a walk it
        # cut short continues from here on the next tick. Without that, a trigger deeper than
        # max_pages pages would sit behind a full bound of already-served ids forever.
        resume: Optional[str] = None
        seen: set[str] = set()  # cursors this sweep used, so a cycle restarts at page one
        while stop is None or not stop.is_set():
            # Each poll walks the window, newest page first (or onward from where the bound
            # stopped the last one), so an older trigger is reached instead of starved.
            cursor = resume
            resume = None
            if cursor is None:
                sweep_id += 1  # a poll from page one starts a fresh sweep
                seen.clear()
            for page_index in range(max_pages):
                # Checked before every FETCH too: a callback that stopped us on the previous
                # page's last order leaves the batch check below with nothing to look at, and
                # a stopped loop must not put another request on the wire.
                if stop is not None and stop.is_set():
                    return
                try:
                    page = self.list_conditional_orders(
                        status="triggered",
                        fire_mode="client",
                        cursor=cursor,
                        # Carried down so a stop cuts the 429 backoff short instead of the
                        # loop issuing one more poll after shutdown.
                        should_stop=None if stop is None else stop.is_set,
                    )
                except Exception as exc:  # noqa: BLE001 - a lost poll is retried, not fatal
                    # A stop that cut a backoff short is the caller's own doing, not a poll
                    # failure worth reporting.
                    if stop is not None and stop.is_set():
                        return
                    # Report it and retry on the next tick with the dedupe intact. Only the
                    # LIST call is caught here — an exception from ``on_triggered`` is the
                    # caller's own error and still propagates.
                    if on_error is not None:
                        on_error(exc)
                    break
                malformed = False
                for order in page:
                    # Re-checked BEFORE every callback: a stop can land while the list call is
                    # in flight, and a callback can stop us mid-batch. Shutdown must never
                    # start another submission.
                    if stop is not None and stop.is_set():
                        return
                    if not isinstance(order, Mapping):
                        if on_error is not None:
                            on_error(
                                _invalid_list_envelope(
                                    "conditional order row was "
                                    f"{_describe_json_type(order)}, expected an object"
                                )
                            )
                        malformed = True
                        break
                    # Filtered again here so an older server without the query filter still
                    # behaves: a hosted order is Predictefy's to fire, and the caller's report
                    # would be rejected.
                    if order.get("fireMode") != "client":
                        continue
                    oid = order.get("id")
                    if not isinstance(oid, str) or not oid.strip():
                        if on_error is not None:
                            on_error(
                                _invalid_list_envelope(
                                    "conditional order row is missing a valid string 'id'"
                                )
                            )
                        malformed = True
                        break
                    if oid in served:
                        # Already served: refresh its recency and stamp this sweep, no callback.
                        del served[oid]
                        served[oid] = sweep_id
                        continue
                    on_triggered(order)
                    served[oid] = sweep_id
                    while len(served) > _MAX_SERVED_IDS:
                        del served[next(iter(served))]  # least recently seen first
                if malformed:
                    break
                # Paging is decided by the SERVER's cursor alone: local fireMode narrowing
                # can empty a page whose continuation cursor is still good, and stopping there
                # would restart at page one every poll and never reach the order behind it.
                if page.next_cursor is None:
                    # Whole window walked with no failed page: an id this sweep never listed
                    # is no longer triggered, so its dedupe entry can go.
                    for stale in [k for k, sid in served.items() if sid != sweep_id]:
                        del served[stale]
                    break  # window exhausted
                try:
                    next_cursor = _validate_pagination_cursor(page.next_cursor)
                    _record_cursor(seen, next_cursor)
                except PredictefyError as exc:
                    if on_error is not None:
                        on_error(exc)
                    break
                cursor = next_cursor
                # Out of pages with the window unfinished: hand this cursor to the next poll.
                # A FAILED page leaves it unset instead, so a bad cursor cannot pin the loop
                # deep in the window - that poll simply restarts at page one.
                if page_index + 1 == max_pages:
                    resume = cursor
            if stop is None:
                time.sleep(poll_s)
            elif stop.wait(poll_s):  # True the moment the caller stops us
                return


# -- Funding & bridges --------------------------------------------------------

FundingClass = Literal["needs_deposit", "trade_from_wallet", "fiat_custodied", "not_applicable"]


class VenueFunding(TypedDict):
    """One venue's non-custodial funding registry entry (network-free, evidence-pinned)."""

    fundingClass: FundingClass
    bridgeProvider: Literal["lifi", "glide", "none"]
    chainId: Optional[int]
    chainKey: Optional[str]
    collateral: Optional[JsonDict]
    approval: Optional[JsonDict]
    depositStep: Optional[str]
    notes: str


class _RequiredPolymarketFundingStepsParams(TypedDict):
    amount: str
    sourceAsset: Literal["pusd", "usdce"]
    exchange: Literal["ctf", "neg_risk"]


class PolymarketFundingStepsParams(_RequiredPolymarketFundingStepsParams, total=False):
    """POST /v1/funding/polymarket/steps body; ``recipient`` is required for ``usdce``."""

    recipient: str


class _RequiredHyperliquidFundingStepsParams(TypedDict):
    owner: str


class HyperliquidFundingStepsParams(_RequiredHyperliquidFundingStepsParams, total=False):
    """POST /v1/funding/hyperliquid/steps body; the optional target drives ``shortfall``."""

    targetAmount: str


FundingStepsParams: TypeAlias = Union[
    PolymarketFundingStepsParams, HyperliquidFundingStepsParams
]


class _RequiredExecutableFundingStep(TypedDict):
    index: int
    id: Literal[
        "approve_usdce_to_onramp",
        "wrap_usdce_to_pusd",
        "approve_pusd_to_exchange",
        "approve_pusd_to_neg_risk_adapter",
    ]
    kind: Literal["erc20_approve", "collateral_wrap"]
    description: str
    #: Complete unsigned Polygon transaction: review, sign, and broadcast it yourself.
    unsignedTransaction: JsonDict


class ExecutableFundingStep(_RequiredExecutableFundingStep, total=False):
    """One ordered, finite, caller-signable Polymarket funding transaction."""

    #: Present (always True) only on finite pUSD approvals. Skip the step when the on-chain pUSD
    #: allowance for its spender is already uint256.max: approve() would replace that approval.
    skipIfMaxApproved: Literal[True]


class PolymarketFundingSteps(TypedDict):
    """Polymarket wrap/approval steps — sign and broadcast each one in index order."""

    venue: Literal["polymarket"]
    amount: str
    sourceAsset: Literal["pusd", "usdce"]
    exchange: Literal["ctf", "neg_risk"]
    steps: list[ExecutableFundingStep]


class _RequiredHyperliquidFundingReadiness(TypedDict):
    #: Canonical human-decimal spot USDC total minus hold.
    spotUsdcBalance: str


class HyperliquidFundingReadiness(_RequiredHyperliquidFundingReadiness, total=False):
    """Spot-USDC readiness; the target and shortfall appear only when a target was sent."""

    targetAmount: str
    shortfall: str


class HyperliquidFundingSteps(TypedDict):
    """Hyperliquid readiness. First-party HIP-4 collateral is spot, so ``steps`` stays empty."""

    venue: Literal["hyperliquid"]
    owner: str
    readiness: HyperliquidFundingReadiness
    reason: Literal["readiness_only", "collateral_already_in_place", "insufficient_spot_usdc"]
    steps: list[JsonDict]


FundingSteps: TypeAlias = Union[PolymarketFundingSteps, HyperliquidFundingSteps]


class _RequiredBridgeQuoteParams(TypedDict):
    fromChain: str
    fromToken: str
    #: Base-unit integer string (six-decimal funding amount on Glide-backed USDC venues).
    fromAmount: str
    fromAddress: str


class BridgeQuoteParams(_RequiredBridgeQuoteParams, total=False):
    """GET /v1/bridge/quote parameters. Explicit ``toChain``+``toToken`` stays on LI.FI."""

    toChain: str
    toVenue: str
    toToken: str
    #: Destination-chain recipient. LI.FI requires it for cross-VM routes such as EVM to Solana.
    toAddress: str
    slippage: str


class CreateBridgeSessionParams(TypedDict):
    """POST /v1/bridge/session body — every field comes from the preceding Glide quote."""

    fromChain: Union[str, int]
    fromToken: str
    fromAmount: str
    fromAddress: str
    toVenue: Literal["sxbet", "hyperliquid"]
    #: CAIP-19 currency chosen from one of the quote's returned payment options.
    paymentCurrency: str


class UpdateBridgeSessionPaymentParams(TypedDict):
    """POST /v1/bridge/session/{sessionId}/payment body."""

    #: Nonzero source-chain hash the caller's own wallet broadcast.
    paymentTransactionHash: str


class _RequiredBridgeStatusParams(TypedDict):
    #: The 32-byte sending or receiving chain hash; a bare transactionId is not proof.
    txHash: str


class BridgeStatusParams(_RequiredBridgeStatusParams, total=False):
    """GET /v1/bridge/status parameters."""

    fromChain: str
    toChain: str
    bridge: str


class BridgeMeta(TypedDict):
    """Bridge response metadata — ``provenance`` names the provider that answered."""

    provenance: JsonDict


class BridgePassthroughResponse(TypedDict):
    """A provider-native bridge response with its required ``meta`` provenance preserved."""

    success: bool
    #: The provider's own payload, verbatim (a LI.FI object or a Glide payment-option array).
    data: Any
    meta: BridgeMeta


class _RequiredTransferPlanParams(TypedDict):
    fromVenue: str
    toVenue: str
    #: Human decimal amount withdrawn from ``fromVenue``, before its flat withdrawal fee.
    amount: str
    #: The caller's own address: withdrawal destination, bridge payer and approver.
    owner: str


class TransferPlanParams(_RequiredTransferPlanParams, total=False):
    """GET /v1/funding/transfer-plan parameters."""

    #: Destination exchange for the final finite approval (default ``ctf``).
    exchange: Literal["ctf", "neg_risk"]
    #: Decimal fraction for the bridge leg, 0 to 1 (``"0.005"`` means 0.5%).
    slippage: str


class TransferPlanWithdrawRequest(TypedDict):
    """Server-built withdraw request. The caller signs it and posts it to the venue itself."""

    action: JsonDict
    #: Equals ``action['time']``; the venue rejects any other nonce.
    nonce: int
    typedData: JsonDict
    #: Flat fee the venue takes out of the withdrawal itself.
    feeUsdc: str
    #: What arrives on the destination chain: the requested amount minus ``feeUsdc``.
    netAmount: str
    #: Where the CALLER posts the signed request; Predictefy never submits it.
    submission: JsonDict


# Functional syntax because ``await`` is a Python keyword. Every leg has ``signer: "caller"``.
TransferPlanWithdrawLeg = TypedDict("TransferPlanWithdrawLeg", {
    "index": int, "kind": Literal["venue_withdraw"], "signer": Literal["caller"],
    "summary": str, "venue": str, "withdraw": TransferPlanWithdrawRequest, "await": str,
})
#: ``request`` is a reference to GET /v1/bridge/quote, not an embedded quote: quotes expire
#: while the withdrawal is in flight, so request one after the funds arrive.
TransferPlanBridgeLeg = TypedDict("TransferPlanBridgeLeg", {
    "index": int, "kind": Literal["bridge_quote"], "signer": Literal["caller"],
    "summary": str, "request": JsonDict, "destination": JsonDict, "await": str,
})
TransferPlanApproveLeg = TypedDict("TransferPlanApproveLeg", {
    "index": int, "kind": Literal["collateral_approve"], "signer": Literal["caller"],
    "summary": str, "venue": str, "steps": list[ExecutableFundingStep], "await": str,
})
TransferPlanLeg: TypeAlias = Union[
    TransferPlanWithdrawLeg, TransferPlanBridgeLeg, TransferPlanApproveLeg
]


class TransferPlan(TypedDict):
    """The ordered caller-signed legs that move collateral from one venue to another."""

    fromVenue: str
    toVenue: str
    owner: str
    amount: str
    #: What the bridge and approval legs move, after the withdrawal fee.
    bridgeAmount: str
    #: States that the caller signs and submits every leg and no funds transit Predictefy.
    custody: str
    legs: list[TransferPlanLeg]


class FundingClient:
    """Funding requirements, caller-signable step builders, and provider bridge passthroughs.

    Everything returned here is UNSIGNED material for the caller's own wallet to review,
    sign, and broadcast: Predictefy never holds funds or keys, and this SDK never signs.
    """

    def __init__(self, http: HttpClient) -> None:
        self._http = http

    def _venue_path(self, venue: str, suffix: str) -> str:
        return f"/v1/funding/{_path_segment(venue, 'venue')}{suffix}"

    def _session_path(self, session_id: str, suffix: str = "") -> str:
        return f"/v1/bridge/session/{_path_segment(session_id, 'session_id')}{suffix}"

    def get_requirements(self, venue: str) -> VenueFunding:
        """GET /v1/funding/{venue}/requirements — one venue's registry entry (no network).

        Covers all 16 product venues, including the honest fiat-custody and data-only
        exclusions; an unknown venue answers 404 ``VENUE_NOT_AVAILABLE``.
        """
        return self._http.request("GET", self._venue_path(venue, "/requirements"))["data"]

    def build_funding_steps(self, venue: str, params: FundingStepsParams) -> FundingSteps:
        """POST /v1/funding/{venue}/steps — readiness plus ordered caller-signable steps.

        ``polymarket`` deterministically builds the finite approval/wrap transactions to sign
        in index order (no network call, no key). ``hyperliquid`` reports spendable spot USDC
        and returns zero transfer steps for first-party HIP-4 outcomes.
        """
        path = self._venue_path(venue, "/steps")
        return self._http.request("POST", path, body=dict(params))["data"]

    def get_transfer_plan(self, params: TransferPlanParams) -> TransferPlan:
        """GET /v1/funding/transfer-plan: the ordered legs between two venues.

        Venues are custody islands: nothing moves between them through Predictefy. The plan
        lists a withdraw request, a bridge-quote reference and the destination approval, and
        the caller signs and submits every leg. The withdraw leg binds its own timestamp, so
        request a fresh plan instead of reusing one. An unsupported direction answers 400
        ``TRANSFER_PLAN_UNSUPPORTED``.
        """
        return self._http.request("GET", "/v1/funding/transfer-plan", query=params)["data"]

    def get_bridge_quote(self, params: BridgeQuoteParams) -> BridgePassthroughResponse:
        """GET /v1/bridge/quote — the provider's own quote, verbatim.

        Returns the full envelope: ``meta['provenance']`` names the provider that answered,
        which a bare ``data`` would discard. An empty Glide array means no affordable route
        exists for that pair and amount (provider unavailability is a 503 instead).
        """
        return self._http.request("GET", "/v1/bridge/quote", query=params)

    def create_bridge_session(
        self, params: CreateBridgeSessionParams
    ) -> BridgePassthroughResponse:
        """POST /v1/bridge/session — Glide session metadata and its unsigned payment envelope.

        Quote first and pass one returned ``paymentCurrency``. Your wallet signs and
        broadcasts ``data['unsignedTransaction']``; then report the hash.
        """
        return self._http.request("POST", "/v1/bridge/session", body=dict(params))

    def get_bridge_session(self, session_id: str) -> BridgePassthroughResponse:
        """GET /v1/bridge/session/{sessionId} — current provider-native session state.

        Poll with backoff until ``paymentStatus`` progresses and a sponsored hash lands; a
        mismatched session fails closed with 404 ``BRIDGE_SESSION_NOT_FOUND``.
        """
        return self._http.request("GET", self._session_path(session_id))

    def update_bridge_session_payment(
        self, session_id: str, params: UpdateBridgeSessionPaymentParams
    ) -> BridgePassthroughResponse:
        """POST /v1/bridge/session/{sessionId}/payment — report the caller-broadcast hash.

        Call this right after your own wallet broadcasts the session's unsigned transaction;
        Predictefy neither receives the key nor broadcasts anything.
        """
        path = self._session_path(session_id, "/payment")
        return self._http.request("POST", path, body=dict(params))

    def get_bridge_status(self, params: BridgeStatusParams) -> BridgePassthroughResponse:
        """GET /v1/bridge/status — LI.FI execution status, including recovery substates.

        There are no completion webhooks on this lane: poll with backoff and assume no
        completion time. Statuses go beyond PENDING/DONE/FAILED (REFUNDED, PARTIAL, …).
        """
        return self._http.request("GET", "/v1/bridge/status", query=params)


class AuthScopes(TypedDict):
    """The permissions on the calling API key, from GET /v1/auth/scopes."""

    scopes: list[str]


class AuthClient:
    """``client.auth``: what the calling API key is allowed to do."""

    def __init__(self, http: HttpClient) -> None:
        self._http = http

    def scopes(self) -> AuthScopes:
        """GET /v1/auth/scopes: the key's permissions, such as ``read`` and ``trade``."""
        return _unwrap_data(self._http.request("GET", "/v1/auth/scopes"))


class PaperClient:
    """``client.paper``: practice trading against real books, with simulated money.

    Each method is a short name for the matching paper method on :class:`Predictefy`.
    Needs a personal API key (organization keys are refused) with the ``read`` or
    ``trade`` scope.
    """

    def __init__(self, client: Predictefy) -> None:
        self._client = client

    def account(self) -> JsonDict:
        """The simulated cash account, created on first use. Same as ``paper_account``."""
        return self._client.paper_account()

    def reset(self, initial_cash: Optional[float] = None) -> JsonDict:
        """Restart the simulation, keeping fills. Same as ``reset_paper_account``."""
        return self._client.reset_paper_account(initial_cash)

    def place(
        self,
        venue: str,
        market_id: str,
        outcome_id: str,
        side: PaperOrderSide,
        price: float,
        size: float,
        *,
        idempotency_key: str,
        tif: Optional[PaperOrderTif] = None,
        expires_at: Optional[str] = None,
        client_order_id: Optional[str] = None,
    ) -> JsonDict:
        """Place a simulated order. Same as ``place_paper_order``.

        ``idempotency_key`` is required and never generated for you, so reuse the SAME key
        when you retry.
        """
        return self._client.place_paper_order(
            venue,
            market_id,
            outcome_id,
            side,
            price,
            size,
            idempotency_key=idempotency_key,
            tif=tif,
            expires_at=expires_at,
            client_order_id=client_order_id,
        )

    def orders(
        self,
        *,
        status: Optional[PaperOrderStatus] = None,
        venue: Optional[str] = None,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
    ) -> PageList[JsonDict]:
        """Your simulated orders, newest first. Same as ``list_paper_orders``."""
        return self._client.list_paper_orders(
            status=status, venue=venue, limit=limit, cursor=cursor
        )

    def order(self, order_id: str) -> JsonDict:
        """One simulated order with its fills. Same as ``get_paper_order``."""
        return self._client.get_paper_order(order_id)

    def cancel(self, order_id: str) -> JsonDict:
        """Cancel a working simulated order. Same as ``cancel_paper_order``."""
        return self._client.cancel_paper_order(order_id)

    def fills(
        self, *, limit: Optional[int] = None, cursor: Optional[str] = None
    ) -> PageList[JsonDict]:
        """Your simulated fills, newest first. Same as ``list_paper_fills``."""
        return self._client.list_paper_fills(limit=limit, cursor=cursor)

    def positions(self) -> list[JsonDict]:
        """Your simulated positions. Same as ``paper_positions``."""
        return self._client.paper_positions()

    def portfolio(self) -> JsonDict:
        """The account, its positions and their totals. Same as ``paper_portfolio``."""
        return self._client.paper_portfolio()


class BetClient:
    """``client.bet``: check a real-money order before you commit to it. Preview-only.

    To trade, build, sign and submit explicitly through ``client.exec``.
    """

    def __init__(self, client: Predictefy) -> None:
        self._client = client

    def prepare(
        self,
        venue: str,
        params: Mapping[str, Any],
        *,
        idempotency_key: Optional[str] = None,
    ) -> ExecPrecheckResult:
        """Check whether Predictefy can build a dry-run preview of this order.

        Nothing is stored, signed or submitted, and a successful preview does not guarantee that
        the venue will accept the order. Same as ``exec.precheck_order``: a refusal is returned
        as ``{"ok": False, "refusal": ...}``; a transport failure raises.
        """
        # ``exec`` is read here, not in __init__, because it raises while no origin is set.
        return self._client.exec.precheck_order(venue, params, idempotency_key=idempotency_key)


class Predictefy:
    """The hosted Predictefy Unified Data API client (synchronous).

    Args:
        api_key: API key. Falls back to the ``PREDICTEFY_API_KEY`` environment variable.
        base_url: API origin (default: the hosted production API).
        exec_base_url: Execution-service origin. Defaults to ``PREDICTEFY_EXEC_BASE_URL`` when
            ``base_url`` is the hosted default. A custom ``base_url`` gets no default, so your
            API key never reaches an origin you did not choose. Pass ``None`` to turn
            ``client.exec`` off.
        retry_on_429: Auto-retry GET requests once on 429, honoring Retry-After (default True).
            POSTs (batch books, execution price, checkout, every execution route) are never
            auto-retried.
        transport: Injectable ``httpx.BaseTransport`` (tests / custom transports).
        sleep: Injectable delay used by the 429 retry (tests), called with milliseconds.
        timeout: Per-request timeout in seconds.
    """

    def __init__(
        self,
        *,
        api_key: Optional[str] = None,
        base_url: str = DEFAULT_BASE_URL,
        exec_base_url: Optional[str] = _EXEC_BASE_URL_OMITTED,
        retry_on_429: bool = True,
        transport: Optional[httpx.BaseTransport] = None,
        sleep: Optional[Any] = None,
        timeout: float = 30.0,
    ) -> None:
        resolved_key = validate_api_key(
            api_key if api_key is not None else os.environ.get("PREDICTEFY_API_KEY")
        )
        self._api_key: Optional[_MaskedSecret] = _MaskedSecret(resolved_key) if resolved_key else None
        # Kept so the isolated execution pool can be built lazily with the same options.
        self._http_options: dict[str, Any] = {
            "retry_on_429": retry_on_429,
            "transport": transport,
            "sleep": sleep,
            "timeout": timeout,
        }
        self._http = HttpClient(base_url=base_url, api_key=resolved_key, **self._http_options)
        # Hosted reads imply hosted execution. Only an omitted value defaults: ``None`` opts out,
        # and a custom ``base_url`` never sends the API key to the hosted execution origin.
        if exec_base_url is _EXEC_BASE_URL_OMITTED:
            hosted = base_url.rstrip("/") == DEFAULT_BASE_URL
            exec_base_url = PREDICTEFY_EXEC_BASE_URL if hosted else None
        self._exec_base_url: Optional[str] = exec_base_url
        self._exec_lock = threading.Lock()
        self._exec_http: Optional[HttpClient] = None
        self._exec_client: Optional[ExecClient] = None
        self._exchanges: dict[str, ExchangeClient] = {}

        # Per-venue accessors (16) — attribute-style ergonomics matching the TS client.
        self.polymarket = self.exchange("polymarket")
        self.kalshi = self.exchange("kalshi")
        self.smarkets = self.exchange("smarkets")
        self.opinion = self.exchange("opinion")
        self.myriad = self.exchange("myriad")
        self.gemini = self.exchange("gemini")
        self.hyperliquid = self.exchange("hyperliquid")
        self.limitless = self.exchange("limitless")
        self.polymarket_us = self.exchange("polymarket_us")
        self.rain = self.exchange("rain")
        self.predictfun = self.exchange("predictfun")
        self.sxbet = self.exchange("sxbet")
        #: Catalog, books and a public trades tape; the hosted execution lane shipped
        #: 2026-08-12 and is production-armed since 2026-08-15 (build + submit + cancel).
        self.pascal = self.exchange("pascal")
        #: Catalog and books only (no public tape); hosted execution armed 2026-08-15
        #: (build + submit; no cancel).
        self.xo = self.exchange("xo")
        #: Catalog and books only (no public tape); execution darked 2026-08-13 after the
        #: venue refused platform-key submits.
        self.pred = self.exchange("pred")
        #: Keyless ADI Chain catalog/books; hosted execution armed 2026-08-15 (build + submit).
        self.predictstreet = self.exchange("predictstreet")
        #: 17th venue (#988, 2026-08-22): catalog reads; hosted lane armed the same morning.
        self.novig = self.exchange("novig")
        #: The all-venues union — narrowed to only the verbs the server accepts for router.
        self.router = RouterClient(self.exchange("router"))
        self.billing = BillingClient(self._http)
        #: Permissions on the calling API key.
        self.auth = AuthClient(self._http)
        #: Trading Agent Studio: strategies, backtests and simulated runs.
        self.agents = AgentsClient(self._http)
        #: Practice trading with simulated money.
        self.paper = PaperClient(self)
        #: Preview a real-money order without building, signing or submitting it.
        self.bet = BetClient(self)
        self.webhooks = WebhooksClient(self._http)
        #: Hosted account reads only; local credential lanes are intentionally separate.
        self.account = AccountClient(self._http)
        #: Hosted funding requirements/steps and bridge passthroughs — unsigned material only.
        self.funding = FundingClient(self._http)
        #: Binance and Chainlink reference prices; apart from prediction-market venues.
        self.feeds = FeedsClient(self._http)
        #: Reporting core for normalized SDK observations (card 552 lane 4).
        #: Best effort only: it never touches trade requests and never raises into them.
        #: Reporting stays inert without an API key. Venue emission adapters ship separately.
        self.volume_reporter = SdkVolumeReporter(
            api_key=resolved_key,
            base_url=base_url,
            transport=transport,
        )

    @property
    def exec(self) -> ExecClient:
        """Execution over the isolated execution service. Ready by default on the hosted API.

        The reads API deliberately does NOT proxy execution, so this raises
        ``EXEC_BASE_URL_REQUIRED`` when ``exec_base_url`` is ``None``, or when a custom
        ``base_url`` has none.
        """
        if not self._exec_base_url:
            raise PredictefyError(
                status=0,
                code="EXEC_BASE_URL_REQUIRED",
                message=(
                    "exec_base_url is required for client.exec; "
                    "the reads API does not proxy execution"
                ),
                retryable=False,
            )
        if self._exec_client is None:
            with self._exec_lock:
                if self._exec_client is None:
                    raw_key = self._api_key.reveal() if self._api_key is not None else None
                    self._exec_http = HttpClient(
                        base_url=self._exec_base_url, api_key=raw_key, **self._http_options
                    )
                    self._exec_client = ExecClient(self._exec_http)
        return self._exec_client

    def __repr__(self) -> str:
        key_state = "'***'" if self._api_key is not None else "None"
        safe_url = redact_url_userinfo(str(self._http._client.base_url))
        return f"Predictefy(base_url={safe_url!r}, api_key={key_state})"

    def exchange(self, name: str) -> ExchangeClient:
        """Get (and cache) a client for any exchange name — incl. ones newer than this SDK."""
        client = self._exchanges.get(name)
        if client is None:
            client = ExchangeClient(self._http, name)
            self._exchanges[name] = client
        return client

    # -- Top-level /v1 surface ------------------------------------------------

    def fetch_portfolio(
        self, address: str, *, venues: Optional[list[str]] = None
    ) -> JsonDict:
        """GET /v1/portfolio - bounded public-address valuation across venues."""
        query: JsonDict = {"address": address}
        if venues is not None:
            query["venues"] = _join_csv_arg(venues, "venues")
        return _unwrap_data(self._http.request("GET", "/v1/portfolio", query=query))

    # -- Paper trading (/v1/paper/*) ------------------------------------------
    # The same order parameters as live execution, filled by the paper engine against
    # real books, settling no money. Every route takes a personal key with the ``read``
    # or ``trade`` scope. Live for every account BY PLAN since 2026-09-11 (the beta
    # allowlist was emptied; the only per-plan difference is the cap on open orders, and
    # a full allowance answers 409 PAPER_WORKING_ORDER_CAP). A 404 now means the
    # operator kill-switch alone.

    def paper_account(self) -> JsonDict:
        """GET /v1/paper/account — the simulated cash account, created on first touch.

        ``reserved`` is a HOLD inside ``cash``, so free cash is ``cash - reserved``.
        """
        return _unwrap_data(self._http.request("GET", "/v1/paper/account"))

    def reset_paper_account(self, initial_cash: Optional[float] = None) -> JsonDict:
        """POST /v1/paper/account/reset — restart the simulation, keeping fills as history.

        Omit ``initial_cash`` to restart on the account's current baseline.
        """
        body: JsonDict = {}
        if initial_cash is not None:
            body["initialCash"] = _require_positive_finite(
                initial_cash, "initial_cash", "reset_paper_account"
            )
        return _unwrap_data(self._http.request("POST", "/v1/paper/account/reset", body=body))

    def place_paper_order(
        self,
        venue: str,
        market_id: str,
        outcome_id: str,
        side: PaperOrderSide,
        price: float,
        size: float,
        *,
        idempotency_key: str,
        tif: Optional[PaperOrderTif] = None,
        expires_at: Optional[str] = None,
        client_order_id: Optional[str] = None,
    ) -> JsonDict:
        """POST /v1/paper/orders — place a simulated order, or replay a stored one.

        ``idempotency_key`` is REQUIRED and is never minted here: a fresh per-retry key
        would turn a retry into a second order, so reuse the SAME key when you retry. A
        replay returns the stored order unchanged.
        """
        key = _require_idempotency_key(idempotency_key, "place_paper_order")
        checked_venue = _require_nonblank_str(venue, "venue", "place_paper_order")
        checked_market_id = _require_nonblank_str(market_id, "market_id", "place_paper_order")
        checked_outcome_id = _require_nonblank_str(outcome_id, "outcome_id", "place_paper_order")
        if side not in ("buy", "sell"):
            raise ValidationError(
                status=400,
                code="VALIDATION_ERROR",
                message="place_paper_order: side must be 'buy' or 'sell'",
                retryable=False,
            )
        checked_price = _require_paper_price(price, "place_paper_order")
        checked_size = _require_positive_finite(size, "size", "place_paper_order")
        body: PaperOrderCreateParams = {
            "venue": checked_venue,
            "marketId": checked_market_id,
            "outcomeId": checked_outcome_id,
            "side": side,
            "price": checked_price,
            "size": checked_size,
        }
        if tif is not None:
            body["tif"] = tif
        if expires_at is not None:
            body["expiresAt"] = expires_at
        if client_order_id is not None:
            body["clientOrderId"] = client_order_id
        return _unwrap_data(
            self._http.request(
                "POST",
                "/v1/paper/orders",
                body=body,
                headers={"idempotency-key": key},
            )
        )

    def list_paper_orders(
        self,
        *,
        status: Optional[PaperOrderStatus] = None,
        venue: Optional[str] = None,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
    ) -> PageList[JsonDict]:
        """GET /v1/paper/orders — the calling account's own orders, newest first.

        The page carries ``.next_cursor`` and ``.total_count`` from the route's ``meta``.
        """
        # _build_query drops every None entry, so unset filters never reach the URL.
        query: JsonDict = {"status": status, "venue": venue, "limit": limit, "cursor": cursor}
        return _unwrap_paper_list(self._http.request("GET", "/v1/paper/orders", query=query))

    def get_paper_order(self, order_id: str) -> JsonDict:
        """GET /v1/paper/orders/{id} - one owned order together with its ``fills``."""
        path = f"/v1/paper/orders/{_path_segment(order_id, 'order_id')}"
        return _unwrap_data(self._http.request("GET", path))

    def cancel_paper_order(self, order_id: str) -> JsonDict:
        """POST /v1/paper/orders/{id}/cancel - cancel a working order, releasing its hold."""
        path = f"/v1/paper/orders/{_path_segment(order_id, 'order_id')}/cancel"
        return _unwrap_data(self._http.request("POST", path))

    def list_paper_fills(
        self, *, limit: Optional[int] = None, cursor: Optional[str] = None
    ) -> PageList[JsonDict]:
        """GET /v1/paper/fills - every simulated fill for the account, newest first."""
        query: JsonDict = {"limit": limit, "cursor": cursor}
        return _unwrap_paper_list(self._http.request("GET", "/v1/paper/fills", query=query))

    def paper_positions(self) -> list[JsonDict]:
        """GET /v1/paper/positions - per-outcome size, cost, and a catalog mark."""
        return _unwrap_data(self._http.request("GET", "/v1/paper/positions"))

    def paper_portfolio(self) -> JsonDict:
        """GET /v1/paper/portfolio - the account, its positions, and their totals."""
        return _unwrap_data(self._http.request("GET", "/v1/paper/portfolio"))

    def fetch_clusters(self, params: Params = None) -> PageList:
        """GET /v1/clusters - cross-venue matched clusters (stable clusterId, ``similarity``)."""
        return _unwrap_list(self._http.request("GET", "/v1/clusters", query=params or {}))

    def fetch_cluster(self, cluster_id: str) -> JsonDict:
        """GET /v1/clusters/{id} - one cluster with its per-venue members."""
        path = f"/v1/clusters/{_path_segment(cluster_id, 'cluster_id')}"
        return self._http.request("GET", path)["data"]

    def fetch_mappings(self, pairs: Sequence[MappingPair]) -> list[MappingResult]:
        """POST /v1/mappings: look up Predictefy ids for 1 to 200 (venue, marketId) pairs.

        Results follow input order. An unknown market keeps its row with ``marketPk``,
        ``clusterId`` and ``status`` all ``None``.
        """
        body = {"pairs": [dict(pair) for pair in pairs]}
        return self._http.request("POST", "/v1/mappings", body=body)["data"]

    def fetch_venue_metrics(
        self,
        venue: Optional[str] = None,
        *,
        metric: Optional[str] = None,
        from_: Optional[str] = None,
        to: Optional[str] = None,
    ) -> VenueMetricsResponse:
        """GET /v1/venues/metrics — latest free-source metrics for tracked venues.

        Send ``from_`` or ``to`` (UTC days, YYYY-MM-DD) to add a daily series: one row per
        venue per day, at most 366 days. A day with no stored value is null with
        ``reason: "no_stored_value"``. ``metric`` narrows the series to one metric and needs
        a range. ``from_`` has a trailing underscore because ``from`` is a keyword.
        """
        query: JsonDict = {}
        if venue is not None:
            query["venue"] = venue
        if metric is not None:
            query["metric"] = metric
        if from_ is not None:
            query["from"] = from_
        if to is not None:
            query["to"] = to
        return self._http.request("GET", "/v1/venues/metrics", query=query)["data"]

    def fetch_usage(
        self, *, limit: Optional[int] = None, cursor: Optional[str] = None
    ) -> JsonDict:
        """GET /v1/usage — this account's credit balance, period totals, and ledger page.

        The verified key supplies the account, so no tenant can be selected. Only the
        LEDGER is paged: ``balance`` and ``period`` describe the whole period on every
        page, so the route's page hints are lifted onto the returned snapshot
        (``hasMore``, and ``nextCursor`` when another page exists) rather than wrapping it.

        Reconcile spend on ``effect``, never on ``delta``: an execution billing marker
        stores ``delta: 0`` because the trade already decremented the balance directly,
        and ``billingKind`` is what tells that marker from an operator adjustment.

        Needs the ``read`` scope and costs 1 credit.

        Args:
            limit: ledger entries per page, 1..100 (default 25).
            cursor: opaque ledger cursor from the previous page's ``nextCursor``.
        """
        env = self._http.request(
            "GET", "/v1/usage", query={"limit": limit, "cursor": cursor}
        )
        raw_data = _unwrap_data(env)
        if not isinstance(raw_data, Mapping):
            raise _invalid_list_envelope(
                f"usage response 'data' was {_describe_json_type(raw_data)}, expected an object"
            )
        raw_page = env.get("page")
        if raw_page is not None and not isinstance(raw_page, Mapping):
            raise _invalid_list_envelope(
                f"usage response 'page' was {_describe_json_type(raw_page)}, expected an object"
            )
        snapshot: JsonDict = dict(raw_data)
        page = raw_page or {}
        snapshot["hasMore"] = page.get("hasMore") is True
        next_cursor = env.get("nextCursor")
        if next_cursor is None:
            next_cursor = page.get("nextCursor")
        if isinstance(next_cursor, str):  # absent entirely on the last page
            snapshot["nextCursor"] = next_cursor
        return snapshot

    def execute_sql(self, params: Union[str, ExecuteSqlParams]) -> SqlResult:
        """POST /v1/sql: run one read-only SQL statement over the market catalog.

        Pass the statement itself or ``{"query": ...}``. Needs an Enterprise key with the
        ``sql`` scope; the route answers 404 when it is unavailable for the account. Check
        ``truncated`` before treating ``rows`` as the full result.
        """
        body = {"query": params} if isinstance(params, str) else dict(params)
        return self._http.request("POST", "/v1/sql", body=body)["data"]

    def fetch_discrepancies(
        self,
        *,
        live: bool = False,
        category: Optional[str] = None,
        limit: Optional[int] = None,
        offset: Optional[int] = None,
        expand: Optional[list[Literal["markets"]]] = None,
    ) -> DiscrepancyPageList[Any]:
        """GET /v1/discrepancies — indicative price discrepancies (never "arbitrage").

        All filters are KEYWORD-ONLY: a TS-style positional params dict raises TypeError
        instead of being truthy-coerced into ``live=True`` (silently dropping the rest).

        Pass ``live=True`` to recompute from live order-book mids (``meta.live is True``);
        inert unless live reads are enabled server-side.

        Stored requests default to 20 rows and accept up to 100. With ``live=True``, the
        effective maximum is 10; the server returns 400 above it because every live cluster
        recomputes against real order books.

        Pass ``expand=["markets"]`` to add a ``market`` dict to every leg at no extra
        metering weight. Its keys are ``title``, ``venue``, ``status``, ``closeDate``,
        ``image``, ``imageResolved``, ``imageSource``, ``volume24h``, ``liquidity``, and
        ``volume24hSource``. The optional key is ``volume24hSource``. It is present only
        when the market's volume source is known. The required keys except ``title``,
        ``venue``, and ``status`` are nullable. Only ``"markets"`` is supported today;
        an unrecognized value returns 400.

        ``(page.meta or {}).get("matchQualityDegraded")`` is ``True`` when some verdicts
        could not be loaded, so the page can be missing rows (see :class:`MatchQualityMeta`).
        """
        query: JsonDict = {}
        if category is not None:
            query["category"] = category
        if limit is not None:
            query["limit"] = limit
        if offset is not None:
            query["offset"] = offset
        if expand is not None:
            query["expand"] = _join_csv_arg(expand, "expand")
        if live:
            query["live"] = True
        page = _unwrap_list(self._http.request("GET", "/v1/discrepancies", query=query))
        out: DiscrepancyPageList[Any] = DiscrepancyPageList(page)
        vars(out).update(vars(page))  # carry over page, meta, next_cursor, and total_count
        return out

    def qualify_discrepancy(
        self, params: QualifyDiscrepancyParams
    ) -> QualificationResponse:
        """GET one discrepancy's fail-closed live execution qualification evidence."""
        path = (
            f"/v1/discrepancies/{_path_segment(params['clusterId'], 'clusterId')}/qualification"
        )
        size = _require_positive_finite(params["size"], "size", "qualify_discrepancy")
        query: JsonDict = {"size": size}
        venues = params.get("venues")
        if venues is not None:
            query["venues"] = _join_csv_arg(venues, "venues")
        return _unwrap_data(self._http.request("GET", path, query=query))

    def fetch_discrepancy_history(
        self,
        *,
        from_: Optional[ReplayTimestamp] = None,
        to: Optional[ReplayTimestamp] = None,
        cluster_id: Optional[str] = None,
        limit: Optional[int] = None,
        offset: Optional[int] = None,
    ) -> PageList:
        """GET /v1/discrepancies/history — the PERSISTED trail behind the live list.

        What a cluster's gap looked like and when, newest first. A row is written only
        when the content CHANGES, so the series is event-spaced rather than evenly
        sampled and the same ``contentHash`` never appears twice in a row.

        All filters are KEYWORD-ONLY, matching :meth:`fetch_discrepancies`. This route is
        OFFSET-paged, not cursor-paged: walk it with ``.page["hasMore"]`` and a growing
        ``offset``. Metered with the ``history`` weight.

        Args:
            from_: window start (ISO-8601, epoch ms, or ``datetime``); defaults to 24
                hours before ``to``. Trailing underscore because ``from`` is a keyword.
            to: window end; defaults to now. A span over 90 days is REJECTED, not clamped.
            cluster_id: narrow to one cluster's own trail.
            limit: rows per page, 1..100 (default 20).
            offset: rows to skip.
        """
        query: JsonDict = {
            "from": from_,
            "to": to,
            "clusterId": cluster_id,
            "limit": limit,
            "offset": offset,
        }
        # _build_query drops every None entry, so unset filters never reach the URL.
        return _unwrap_list(
            self._http.request("GET", "/v1/discrepancies/history", query=query)
        )

    def fetch_sports_facets(
        self,
        *,
        sport: Optional[str] = None,
        competition: Optional[str] = None,
    ) -> SportsFacetsResponse:
        """GET /v1/sports/facets, the full facet envelope including metadata.

        On a deployment where the operator has it switched off, calls raise NotFoundError
        with code ROUTE_NOT_FOUND and are not charged. The screen has a second switch.
        Metered with the sports_facets weight. Facets take no window.
        This is a price comparison, not an arbitrage claim; fair and edge are
        Predictefy's own definitions.
        """
        return self._http.request(
            "GET", "/v1/sports/facets", query={"sport": sport, "competition": competition}
        )

    def fetch_sports_screen(
        self,
        *,
        sport: Optional[str] = None,
        competition: Optional[str] = None,
        market_type: Optional[SportsScreenMarketType] = None,
        period: Optional[str] = None,
        line_team: Optional[SportsLineTeam] = None,
        line: Optional[float] = None,
        from_: Optional[Union[str, date, datetime]] = None,
        to: Optional[Union[str, date, datetime]] = None,
        status: Optional[list[SportsFixtureStatus]] = None,
        team: Optional[str] = None,
        venues: Optional[list[str]] = None,
        avg_venues: Optional[list[str]] = None,
        avg_weights: Optional[Mapping[str, int]] = None,
        sort: Optional[SportsScreenSort] = None,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
    ) -> PageList:
        """GET /v1/sports/screen, a cross-venue sports price comparison grid.

        On a deployment where the operator has it switched off (the screen has a second
        switch), calls raise NotFoundError with code ROUTE_NOT_FOUND and are not charged.
        Metered with the sports_screen weight. Keyset-paged via cursor;
        .meta and .page are retained and .next_cursor is None on the last page.

        The window defaults to 12 hours ago through 7 days ahead, capped at 31 days.
        from_ and to accept a timezone-aware datetime, a date, or an ISO string
        with seconds and an offset. The route refuses epoch numbers and naive
        datetimes. Limit is 1..200 (default 50); venue lists allow at most 16.

        This is a price comparison, not an arbitrage claim. Avg, fair, edge, and
        hold are Predictefy's own calculations; fair is the no-vig average and
        edge is fair / best - 1, which may be negative. Catalog and stale cells
        never win best; unknown fees have net=None and use gross with edgeOnGross.
        """
        query: JsonDict = {
            "sport": sport,
            "competition": competition,
            "marketType": market_type,
            "period": period,
            "lineTeam": line_team,
            "line": line,
            "from": from_,
            "to": to,
            "status": _join_csv_arg(status, "status") if status is not None else None,
            "team": team,
            "venues": _join_csv_arg(venues, "venues") if venues is not None else None,
            "avgVenues": _join_csv_arg(avg_venues, "avg_venues") if avg_venues is not None else None,
            "avgWeights": (
                _format_avg_weights(avg_weights, "fetch_sports_screen")
                if avg_weights is not None else None
            ),
            "sort": sort,
            "limit": limit,
            "cursor": cursor,
        }
        return _unwrap_list(self._http.request("GET", "/v1/sports/screen", query=query))

    def fetch_sports_competitions(
        self, *, sport: Optional[str] = None, limit: Optional[int] = None
    ) -> PageList:
        """GET /v1/sports/competitions, catalogue entries with .meta attached.

        On a deployment where the operator has it switched off, calls raise NotFoundError
        with code ROUTE_NOT_FOUND and are not charged. The screen has a second switch.
        Metered with the sports weight; no paging. ``limit`` caps returned rows (1..200).
        This is a price comparison catalogue, not an arbitrage claim; fair and
        edge are Predictefy's own definitions.
        """
        checked_limit = _sports_catalog_limit(limit, "fetch_sports_competitions")
        return _unwrap_list(
            self._http.request(
                "GET",
                "/v1/sports/competitions",
                query={"sport": sport, "limit": checked_limit},
            )
        )

    def fetch_sports_teams(
        self,
        *,
        sport: Optional[str] = None,
        competition: Optional[str] = None,
        q: Optional[str] = None,
        limit: Optional[int] = None,
    ) -> PageList:
        """GET /v1/sports/teams, up to 200 catalogue entries with .meta attached.

        On a deployment where the operator has it switched off, calls raise NotFoundError
        with code ROUTE_NOT_FOUND and are not charged. The screen has a second switch.
        Metered with the sports weight; no paging. q is 1..64 chars; limit is 1..200.
        This is a price comparison catalogue, not an arbitrage claim; fair and
        edge are Predictefy's own definitions.
        """
        checked_limit = _sports_catalog_limit(limit, "fetch_sports_teams")
        return _unwrap_list(self._http.request(
            "GET", "/v1/sports/teams",
            query={"sport": sport, "competition": competition, "q": q, "limit": checked_limit},
        ))

    def fetch_sports_fixtures(
        self,
        *,
        sport: Optional[str] = None,
        competition: Optional[str] = None,
        team: Optional[str] = None,
        from_: Optional[Union[str, date, datetime]] = None,
        to: Optional[Union[str, date, datetime]] = None,
        venue: Optional[str] = None,
        status: Optional[list[SportsFixtureStatus]] = None,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
    ) -> PageList:
        """GET /v1/sports/fixtures, fixture identity and block availability.

        On a deployment where the operator has it switched off, calls raise NotFoundError
        with code ROUTE_NOT_FOUND and are not charged. The screen has a second switch.
        Metered with the sports weight. Keyset-paged via cursor;
        .meta and .page are retained and .next_cursor is None on the last page.

        The window defaults to 12 hours ago through 7 days ahead, capped at 31 days.
        from_ and to accept a timezone-aware datetime, a date, or an ISO string
        with seconds and an offset. The route refuses epoch numbers and naive
        datetimes. Limit is 1..200 (default 50). team is an id, not a name.
        Final means our keyed markets closed, not a settlement claim. This is a
        price comparison catalogue, not an arbitrage claim; fair and edge are
        Predictefy's own definitions.
        """
        query: JsonDict = {
            "sport": sport,
            "competition": competition,
            "team": team,
            "from": from_,
            "to": to,
            "venue": venue,
            "status": _join_csv_arg(status, "status") if status is not None else None,
            "limit": limit,
            "cursor": cursor,
        }
        return _unwrap_list(self._http.request("GET", "/v1/sports/fixtures", query=query))

    def fetch_sports_fixture(self, fixture_id: str) -> SportsFixtureResponse:
        """GET /v1/sports/fixtures/{fixtureId}, the full detail envelope with meta.rev.

        On a deployment where the operator has it switched off, calls raise NotFoundError
        with code ROUTE_NOT_FOUND and are not charged. The screen has a second switch.
        SPORTS_FIXTURE_NOT_FOUND instead means the id is not in the current mirror.
        Metered with the sports_screen weight; no paging.
        This is a price comparison, not an arbitrage claim; fair, edge, and hold
        are Predictefy's own definitions. Final is not a settlement claim.
        """
        # WHY (2026-09-23, L12): an empty id would look like a dark unmatched route.
        if not isinstance(fixture_id, str) or not fixture_id.strip():
            raise ValidationError(
                status=400, code="VALIDATION_ERROR",
                message="fetch_sports_fixture: fixture_id is required", retryable=False,
            )
        path = f"/v1/sports/fixtures/{quote(fixture_id, safe='')}"
        return self._http.request("GET", path)

    def compare_fixture_prices(
        self,
        fixture_id: str,
        *,
        market_type: Optional[SportsScreenMarketType] = None,
        period: Optional[str] = None,
        line_team: Optional[SportsLineTeam] = None,
        venues: Optional[list[str]] = None,
        avg_venues: Optional[list[str]] = None,
        avg_weights: Optional[Mapping[str, int]] = None,
    ) -> PageList:
        """GET /v1/sports/fixtures/{fixtureId}/compare, all lines in ascending order.

        On a deployment where the operator has it switched off, calls raise NotFoundError
        with code ROUTE_NOT_FOUND and are not charged. The screen has a second switch.
        SPORTS_FIXTURE_NOT_FOUND and SPORTS_BLOCK_NOT_FOUND retain their meanings.
        Metered with the sports_screen weight; .meta includes rev,
        with no paging. There is no line filter because the route ignores it.

        This is a price comparison, not an arbitrage claim. Avg, fair, edge, and
        hold are Predictefy's own calculations; fair is the no-vig average and
        edge is fair / best - 1, which may be negative. Unknown fees have net=None
        and use gross with edgeOnGross; catalog and stale cells never win best.
        """
        # WHY (2026-09-23, L12): an empty id would look like a dark unmatched route.
        if not isinstance(fixture_id, str) or not fixture_id.strip():
            raise ValidationError(
                status=400, code="VALIDATION_ERROR",
                message="compare_fixture_prices: fixture_id is required", retryable=False,
            )
        path = f"/v1/sports/fixtures/{quote(fixture_id, safe='')}/compare"
        query: JsonDict = {
            "marketType": market_type,
            "period": period,
            "lineTeam": line_team,
            "venues": _join_csv_arg(venues, "venues") if venues is not None else None,
            "avgVenues": _join_csv_arg(avg_venues, "avg_venues") if avg_venues is not None else None,
            "avgWeights": (
                _format_avg_weights(avg_weights, "compare_fixture_prices")
                if avg_weights is not None else None
            ),
        }
        return _unwrap_list(self._http.request("GET", path, query=query))

    def fetch_fixture_price_history(
        self,
        fixture_id: str,
        *,
        market_type: Optional[SportsScreenMarketType] = None,
        period: Optional[str] = None,
        line_team: Optional[SportsLineTeam] = None,
        line: Optional[float] = None,
        venues: Optional[list[str]] = None,
        from_: Optional[Union[str, date, datetime]] = None,
        to: Optional[Union[str, date, datetime]] = None,
        interval: Optional[Literal["1m", "5m", "15m", "1h", "6h", "1d"]] = None,
    ) -> SportsPriceHistoryResponse:
        """GET /v1/sports/fixtures/{fixtureId}/history, the full history envelope.

        When unavailable, calls raise NotFoundError with code
        ROUTE_NOT_FOUND and are not charged. Metered at the history weight (sports_history).

        Available with priceBasis best_ask and 90-day sample
        retention; opening and closing marks are kept forever. closing is the recorded
        kickoff state. net is non-null only when feeUnknown is false and a net price is
        available. Available history can be incomplete; retained history and metadata remain available.

        from_ and to accept a timezone-aware datetime, a date, or an ISO string. The
        window defaults to the seven days before the resolved to, never earlier than the
        plan's history-window cutoff, and is capped at 31 days. A from_ or to before that
        cutoff raises PlanRequiredError (code PLAN_REQUIRED).
        Omitted interval selects the finest supported interval with at most 1000 buckets.
        No pagination; line and venues filter samples, while permanent marks can still
        contribute series for other lines and venues.
        """
        # An empty id would look like a dark unmatched route.
        if not isinstance(fixture_id, str) or not fixture_id.strip():
            raise ValidationError(
                status=400, code="VALIDATION_ERROR",
                message="fetch_fixture_price_history: fixture_id is required", retryable=False,
            )
        path = f"/v1/sports/fixtures/{quote(fixture_id, safe='')}/history"
        query: JsonDict = {
            "marketType": market_type,
            "period": period,
            "lineTeam": line_team,
            "line": line,
            "venues": _join_csv_arg(venues, "venues") if venues is not None else None,
            "from": from_.isoformat() if isinstance(from_, (date, datetime)) else from_,
            "to": to.isoformat() if isinstance(to, (date, datetime)) else to,
            "interval": interval,
        }
        return self._http.request("GET", path, query=query)

    def fetch_sports_launches(self) -> SportsLaunchesResponse:
        """GET /v1/sports/launches, the static launch answer.

        When unavailable, a call raises NotFoundError with
        code ROUTE_NOT_FOUND and is not charged. Metered with the sports weight. One row
        per canonical sport, preview sports included, with the launch record for a
        launched sport and the soccer settlement disclosure on the soccer row. launchStatus
        is launched or preview; see the Launch status section of the sports guide. The answer
        is static and cached with an ETag; generatedAt is the answer clock.
        """
        return self._http.request("GET", "/v1/sports/launches")

    # -- PM Scanner (/v1/pm-scanner/*) ----------------------------------------

    def _pm_scanner_feed(
        self,
        feed: PmScannerFeed,
        path: str,
        params: Mapping[str, Any] | None,
        extra: Mapping[str, Any],
        check_item: Callable[[object], bool],
    ) -> dict[str, Any]:
        """Fetch one bare-page /v1/pm-scanner/* feed (no {success, data} envelope)."""
        if "feed" in extra:
            raise ValueError("invalid or duplicate pm-scanner query parameter: 'feed'")
        query = build_pm_scanner_query(params, feed=feed, **extra)
        return self._pm_scanner_page(path, query, check_item)

    def _pm_scanner_page(
        self,
        path: str,
        query: Mapping[str, str],
        check_item: Callable[[object], bool],
        max_limit: int = 200,
    ) -> dict[str, Any]:
        """GET one bare page: dropped-GET and 429 retries, then fail-closed page/row checks."""
        _assert_safe_path(path)
        http = self._http
        url = _with_query(path, query)
        attempt = 0
        drops = 0  # counted apart from `attempt`, so a drop never spends the 429 retry
        while True:
            retry_delay: Optional[int] = None
            responded = False
            try:
                with http._client.stream("GET", url) as resp:
                    responded = True
                    if resp.status_code == 429 and http._retry_on_429 and attempt == 0:
                        raw = _read_bounded_bytes(resp, _ERROR_BODY_BYTES)
                        body = _json_object(raw) if raw is not None else None
                        if _declared_not_retryable(body):
                            http._raise_api_error(resp, body)
                        retry_delay = parse_retry_after(resp.headers.get("retry-after"))
                    elif resp.is_success:
                        raw = _read_bounded_bytes(resp, _MAX_RESPONSE_BYTES)
                        if raw is None:
                            raise NetworkError(
                                status=resp.status_code,
                                code="RESPONSE_TOO_LARGE",
                                message=(
                                    "response body exceeded maximum size of "
                                    f"{_MAX_RESPONSE_BYTES} bytes"
                                ),
                                retryable=False,
                                request_id=http._header_request_id(resp),
                            )
                        body = _json_object(raw)
                        return validate_pm_scanner_page(
                            body, status=resp.status_code, check_item=check_item, max_limit=max_limit
                        )
                    else:
                        raw = _read_bounded_bytes(resp, _ERROR_BODY_BYTES)
                        body = _json_object(raw) if raw is not None else None
                        if (
                            resp.status_code == 503
                            and body is not None
                            and "success" not in body
                        ):
                            return validate_pm_scanner_page(
                                body, status=resp.status_code, check_item=check_item, max_limit=max_limit
                            )
                        http._raise_api_error(resp, body)
            except httpx.HTTPError as err:
                if (
                    not responded
                    and isinstance(err, _DROPPED_CONNECTION_ERRORS)
                    and drops < len(TRANSPORT_RETRY_DELAYS_MS)
                ):
                    http._backoff(TRANSPORT_RETRY_DELAYS_MS[drops], None)
                    drops += 1
                    continue
                raise http._transport_error(err, method="GET") from None
            assert retry_delay is not None
            http._backoff(retry_delay, None)
            attempt += 1
            drops = 0  # the repeated request gets its own budget, as in HttpClient.request

    def fetch_pm_scanner_arbitrage(
        self,
        params: PmScannerArbitrageParams | None = None,
        **kwargs: Any,
    ) -> PmScannerArbitragePage:
        """GET /v1/pm-scanner/arbitrage: live evaluated basket opportunities.

        Returns the bare page object directly. Rows are labeled "arbitrage" only when
        every executable gate passes; contradictory claims raise NetworkError. A 503
        unavailable page raises ServerError.
        """
        return cast(
            PmScannerArbitragePage,
            self._pm_scanner_feed(
                "arbitrage",
                "/v1/pm-scanner/arbitrage",
                params,
                kwargs,
                check_item=is_pm_scanner_arbitrage_item,
            ),
        )

    def fetch_pm_scanner_middles(
        self,
        params: PmScannerMiddlesParams | None = None,
        **kwargs: Any,
    ) -> PmScannerMiddlesPage:
        """GET /v1/pm-scanner/middles: alternate-line middles and guaranteed middles."""
        return cast(
            PmScannerMiddlesPage,
            self._pm_scanner_feed(
                "middles",
                "/v1/pm-scanner/middles",
                params,
                kwargs,
                check_item=is_pm_scanner_middles_item,
            ),
        )

    def fetch_pm_scanner_plus_ev(
        self,
        params: PmScannerPlusEvParams | None = None,
        **kwargs: Any,
    ) -> PmScannerPlusEvPage:
        """GET /v1/pm-scanner/plus-ev: positive EV asks against a cross-venue fair price."""
        return cast(
            PmScannerPlusEvPage,
            self._pm_scanner_feed(
                "plus-ev",
                "/v1/pm-scanner/plus-ev",
                params,
                kwargs,
                check_item=is_pm_scanner_plus_ev_item,
            ),
        )

    def fetch_pm_scanner_low_hold(
        self,
        params: PmScannerLowHoldParams | None = None,
        **kwargs: Any,
    ) -> PmScannerLowHoldPage:
        """GET /v1/pm-scanner/low-hold: zero and low hold alternate-line curves."""
        return cast(
            PmScannerLowHoldPage,
            self._pm_scanner_feed(
                "low-hold",
                "/v1/pm-scanner/low-hold",
                params,
                kwargs,
                check_item=is_pm_scanner_low_hold_item,
            ),
        )

    def fetch_pm_scanner_best_odds(
        self,
        params: PmScannerBestOddsParams | None = None,
        **kwargs: Any,
    ) -> PmScannerBestOddsPage:
        """GET /v1/pm-scanner/best-odds: every admitted ask per selection, ranked best first."""
        return cast(
            PmScannerBestOddsPage,
            self._pm_scanner_feed(
                "best-odds",
                "/v1/pm-scanner/best-odds",
                params,
                kwargs,
                check_item=is_pm_scanner_best_odds_item,
            ),
        )

    def fetch_pm_scanner_line_movements(
        self,
        params: PmScannerLineMovementsParams | None = None,
        **kwargs: Any,
    ) -> PmScannerLineMovementsPage:
        """GET /v1/pm-scanner/line-movements: recent main-line and venue price changes."""
        return cast(
            PmScannerLineMovementsPage,
            self._pm_scanner_feed(
                "line-movements",
                "/v1/pm-scanner/line-movements",
                params,
                kwargs,
                check_item=is_pm_scanner_line_movements_item,
            ),
        )

    def _pm_scanner_phase3_feed(
        self,
        feed: PmScannerPhase3Feed,
        params: Mapping[str, Any] | None,
        extra: Mapping[str, Any],
        check_item: Callable[[object], bool],
    ) -> dict[str, Any]:
        """Fetch one Phase 3 bare page (up to 500 rows) through the shared page transport."""
        if "feed" in extra:
            raise ValueError("invalid or duplicate pm-scanner query parameter: 'feed'")
        query = build_pm_scanner_phase3_query(params, feed=feed, **extra)
        return self._pm_scanner_page(f"/v1/pm-scanner/{feed}", query, check_item, max_limit=500)

    def fetch_pm_scanner_neg_risk(
        self,
        params: PmScannerNegRiskParams | None = None,
        **kwargs: Any,
    ) -> PmScannerNegRiskPage:
        """GET /v1/pm-scanner/neg-risk: negative-risk multi-outcome basket opportunities.

        Returns the bare page object directly. A row is labeled "arbitrage" only when it is
        executable, not indicative and its worst case is positive; every other row stays an
        "indicative price discrepancy" with reason codes. A contradictory row raises
        NetworkError, and a 503 unavailable page raises ServerError.
        """
        return cast(
            PmScannerNegRiskPage,
            self._pm_scanner_phase3_feed("neg-risk", params, kwargs, is_pm_scanner_neg_risk_item),
        )

    def fetch_pm_scanner_logical(
        self,
        params: PmScannerLogicalParams | None = None,
        **kwargs: Any,
    ) -> PmScannerLogicalPage:
        """GET /v1/pm-scanner/logical: cross-market logical implication opportunities.

        Every pair on a row has a verified score of at least 80. Labels and errors follow
        ``fetch_pm_scanner_neg_risk``.
        """
        return cast(
            PmScannerLogicalPage,
            self._pm_scanner_phase3_feed("logical", params, kwargs, is_pm_scanner_logical_item),
        )

    def fetch_pm_scanner_opposing_bids(
        self,
        params: PmScannerOpposingBidsParams | None = None,
        **kwargs: Any,
    ) -> PmScannerOpposingBidsPage:
        """GET /v1/pm-scanner/opposing-bids: an ask on one venue under a bid on another.

        Each row pairs two matched venues with a score of at least 80. Labels and errors
        follow ``fetch_pm_scanner_neg_risk``.
        """
        return cast(
            PmScannerOpposingBidsPage,
            self._pm_scanner_phase3_feed(
                "opposing-bids", params, kwargs, is_pm_scanner_opposing_bids_item
            ),
        )

    def evaluate_pm_scanner_futures_hedge(
        self, request: PmScannerFuturesHedgeRequest
    ) -> PmScannerFuturesHedgeResult:
        """POST /v1/pm-scanner/futures-hedge: size a hedge for an existing position.

        A stateless calculator: it places no order and stores nothing. The request is checked
        locally first, so a malformed body raises ValueError before any network call.
        ``lockedProfitUsd`` is non-null only with a verified complementary identity, a
        complete cost basis and a positive worst case; a result that contradicts that raises
        NetworkError. Against a ``caller_hypothetical`` quote the figure is relative to that
        quote and is not a live fillable lock.
        """
        body = build_pm_scanner_futures_hedge_body(request)
        result = self._http.request("POST", "/v1/pm-scanner/futures-hedge", body=body)["data"]
        if not is_pm_scanner_futures_hedge_result(result):
            raise NetworkError(
                status=200,
                code="INVALID_RESPONSE",
                message="unexpected PM scanner futures hedge body from API",
                retryable=False,
            )
        return cast(PmScannerFuturesHedgeResult, result)

    def fetch_smart_money(self, params: Params = None) -> PageList:
        """GET /v1/traders/smart-money — ranked cross-venue scored-trade feed."""
        return _unwrap_list(
            self._http.request("GET", "/v1/traders/smart-money", query=params or {})
        )

    def fetch_top_traders(self, params: Params = None) -> PageList:
        """GET /v1/traders/leaderboard?by=score - merged venue-tagged score ranking."""
        query = {**(params or {}), "by": "score"}
        return _unwrap_list(self._http.request("GET", "/v1/traders/leaderboard", query=query))

    def fetch_book_events(
        self,
        venue: str,
        outcome_id: str,
        *,
        since: ReplayTimestamp,
        until: ReplayTimestamp,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
    ) -> PageList:
        """GET /v1/history/books/events — the order-book capture tape for one outcome.

        The rows UNDERNEATH a snapshot series: ``snapshot``, ``delta``, ``gap`` and
        ``heartbeat``. The ``gap`` rows are the point — a capture discontinuity is
        RECORDED rather than papered over, so a backtest can see where the tape is
        incomplete instead of reading a missing stretch as a quiet market.

        Paging uses opaque cursors that continue the immutable tape strictly after the
        last returned ``(ts, seq)`` key, so a cursor never re-reads or skips a row. The
        route names its cursor ``meta["cursor"]``; it is lifted onto ``.next_cursor``
        here so it reads like every other paged verb. ``meta["truncated"]`` says the
        window held more rows than this page returned.

        Args:
            venue: served venue slug (``router`` is rejected — history is venue-scoped).
            outcome_id: the VENUE-NATIVE outcome id — the tape is keyed by what the
                capture subscribed to.
            since / until: window bounds (ISO-8601, epoch ms, or ``datetime``). BOTH are
                required; the route has no default for either.
            limit: rows per page, 1..5,000 (default 500).
            cursor: resume token — a previous page's ``.next_cursor``.

        Raises:
            NotFoundError: ``MARKET_NOT_FOUND`` when the FIRST page is empty (nothing was
                captured). An empty page behind a cursor is simply the end of the window.
        """
        query: JsonDict = {
            "venue": venue,
            "outcomeId": outcome_id,
            "since": since,
            "until": until,
            "limit": limit,
            "cursor": cursor,
        }
        return _unwrap_book_event_list(
            self._http.request("GET", "/v1/history/books/events", query=query)
        )

    def replay_history(
        self,
        venue: str,
        outcome_id: str,
        *,
        kind: ReplayKind,
        since: ReplayTimestamp,
        until: ReplayTimestamp,
        market_id: Optional[str] = None,
        resolution: Optional[str] = None,
        limit: int = 5_000,
        cursor: Optional[str] = None,
    ) -> Iterator[JsonDict]:
        """GET /v1/history/replay — every historical row for one outcome, page by page.

        Yields the parsed NDJSON ROWS (``{"k": "tob"|"trade"|"candle", ...}``) and
        follows each page's cursor until the server says there is no next one, so a
        caller iterates a window rather than a page. Rows stream: nothing buffers a
        whole page, and abandoning the iterator stops the download.

        ONE kind per request (three heterogeneous keysets cannot share one cursor);
        ``predictefy.backtest.ReplayFeed`` merges kinds client-side.

        Args:
            venue: served venue slug (``router`` is rejected by the route).
            outcome_id: canonical stored id OR the venue-native id.
            market_id: optional market selector when the outcome id is ambiguous on a venue.
            kind: ``'tob'``, ``'trades'``, or ``'candles'``.
            since / until: window bounds (ISO-8601, epoch ms, or ``datetime``);
                the server caps the window at 31 days.
            resolution: required when ``kind='candles'``; one of the seven stored or
                continuous-aggregate grains ``1s 5s 10s 30s 1m 1h 1d`` (the five query-time
                rollups fetchOHLCV also serves have no stable keyset and are not replayable).
            limit: rows per page, 1..20,000 (default 5,000). One flat debit per page.
            cursor: resume token — start mid-window from a previous page's ``next``.

        Raises:
            NetworkError: ``INVALID_RESPONSE`` when a line is not a JSON object, a
                page ends without its cursor line, or that line omits ``next`` or
                disagrees with the rows actually delivered (a truncated page must
                never look like the end of the window).
            PredictefyError: ``CURSOR_LOOP`` if the server repeats a cursor this walk used.
        """
        if type(limit) is not int or limit < 1 or limit > _REPLAY_MAX_PAGE_ROWS:
            raise ValidationError(
                status=400,
                code="INVALID_REPLAY_LIMIT",
                message=(
                    f"limit must be a whole number of rows in 1..{_REPLAY_MAX_PAGE_ROWS} "
                    f"(the server's per-page ceiling); received {limit!r}"
                ),
                retryable=False,
            )

        def _iter_replay() -> Iterator[JsonDict]:
            query: JsonDict = {
                "venue": venue,
                "outcomeId": outcome_id,
                "kind": kind,
                "since": since,
                "until": until,
                "limit": limit,
            }
            # Keep the selector on every cursor page without changing unscoped requests.
            if market_id is not None:
                query["marketId"] = market_id
            if resolution is not None:
                query["resolution"] = resolution
            seen: set[str] = set()
            next_token = cursor
            for _ in range(_MAX_REPLAY_PAGES):
                _record_cursor(seen, next_token)
                page_query = dict(query)
                if next_token is not None:
                    page_query["cursor"] = next_token
                next_cursor: Optional[str] = None
                saw_cursor_line = False
                delivered = 0
                for line in self._http.stream_lines(
                    "GET",
                    "/v1/history/replay",
                    query=page_query,
                    headers={"accept": "application/x-ndjson"},
                ):
                    if saw_cursor_line:
                        raise NetworkError(
                            status=0,
                            code="INVALID_RESPONSE",
                            message="unexpected data after replay cursor",
                            retryable=False,
                        )
                    row = _replay_row(line)
                    if row.get("k") == "cursor":
                        # The cursor line terminates the page; anything after it is a protocol error.
                        # The route ALWAYS sends both keys, so a footer missing one is a rewritten
                        # or truncated body: an absent `next` reads as None, which is exactly what
                        # the last page sends, and would report a short window as complete.
                        if "next" not in row:
                            raise NetworkError(
                                status=0,
                                code="INVALID_RESPONSE",
                                message="replay cursor line is missing 'next' (truncated body)",
                                retryable=False,
                            )
                        declared = row.get("rows")
                        # `type(...) is int` on purpose: bool subclasses int and True == 1, so
                        # isinstance would let a `rows: true` footer pass on a one-row page.
                        if type(declared) is not int:
                            raise NetworkError(
                                status=0,
                                code="INVALID_RESPONSE",
                                message=(
                                    "replay page declared its row count as "
                                    f"{_describe_json_type(declared)}, expected an integer "
                                    "(truncated body)"
                                ),
                                retryable=False,
                            )
                        if declared != delivered:
                            # Only OUR count is named: the footer's own value is never echoed.
                            raise NetworkError(
                                status=0,
                                code="INVALID_RESPONSE",
                                message=(
                                    f"replay page delivered {delivered} rows but its footer "
                                    "declared a different count (truncated body)"
                                ),
                                retryable=False,
                            )
                        raw_next = row["next"]
                        if raw_next is not None:
                            if not isinstance(raw_next, str):
                                raise NetworkError(
                                    status=0,
                                    code="INVALID_RESPONSE",
                                    message=(
                                        "replay cursor line carries "
                                        f"{_describe_json_type(raw_next)} as next, "
                                        "expected a string or null (truncated body)"
                                    ),
                                    retryable=False,
                                )
                            if (
                                not raw_next
                                or raw_next.strip() != raw_next
                                or len(raw_next) > _MAX_REPLAY_CURSOR_LENGTH
                            ):
                                raise NetworkError(
                                    status=0,
                                    code="INVALID_RESPONSE",
                                    message=(
                                        "replay cursor line carries an invalid next "
                                        "(truncated body)"
                                    ),
                                    retryable=False,
                                )
                        next_cursor = raw_next
                        saw_cursor_line = True
                        continue
                    if delivered >= limit:
                        raise NetworkError(
                            status=0,
                            code="INVALID_RESPONSE",
                            message="replay page exceeded its row limit",
                            retryable=False,
                        )
                    delivered += 1
                    yield row
                if not saw_cursor_line:
                    raise NetworkError(
                        status=0,
                        code="INVALID_RESPONSE",
                        message="replay page ended without a cursor line (truncated body)",
                        retryable=False,
                    )
                if next_cursor is None:
                    return
                next_token = next_cursor
            raise NetworkError(
                status=0,
                code="INVALID_RESPONSE",
                message="replay page limit exceeded; resume with the last next cursor",
                retryable=False,
            )

        return _iter_replay()

    # -- Lifecycle ------------------------------------------------------------

    def close(self) -> None:
        """Close the HTTP pool(s) and stop volume reporting; safe to call more than once."""
        try:
            # shutdown() is idempotent and never raises; the guard keeps pool closing certain.
            self.volume_reporter.shutdown()
        except Exception:
            pass
        try:
            self._http.close()
        finally:
            with self._exec_lock:
                exec_http = self._exec_http
            if exec_http is not None:
                exec_http.close()

    def __enter__(self) -> "Predictefy":
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()
