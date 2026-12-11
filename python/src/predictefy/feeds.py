"""Data Feeds wire types for ``/api/feeds`` and ``/api/feeds/{feed}/*``.

Reference prices from Binance and Chainlink, a lane apart from prediction-market venues.
Mirrors the OpenAPI ``Feed*`` schemas. The client methods live on
``predictefy.client.FeedsClient`` (``client.feeds``).
"""

from __future__ import annotations

from typing import Literal, Optional, TypeAlias, TypedDict

FeedName: TypeAlias = Literal["binance", "chainlink"]
FeedProvenanceSource: TypeAlias = Literal["binance-rest", "binance-ws", "chainlink-onchain"]


class FeedProvenance(TypedDict):
    """Where a reference price came from."""

    source: FeedProvenanceSource


class FeedCapabilities(TypedDict):
    """Operations one feed supports. ``False`` means that operation answers 501 NOT_SUPPORTED."""

    loadMarkets: bool
    fetchTicker: bool
    fetchTickers: bool
    fetchOHLCV: bool
    fetchOrderBook: bool
    fetchOracleRound: bool
    fetchOracleHistory: bool
    fetchHistoricalPrices: bool


class FeedDirectoryEntry(TypedDict):
    """One entry of GET /api/feeds."""

    feed: FeedName
    description: str
    capabilities: FeedCapabilities


class _RequiredFeedMarket(TypedDict):
    id: str
    symbol: str
    base: str
    quote: str
    active: bool
    type: Literal["spot"]


class FeedMarket(_RequiredFeedMarket, total=False):
    """A price pair one feed supports. Static configuration, so it carries no ``asOf``."""

    info: dict[str, object]


class _RequiredFeedTicker(TypedDict):
    symbol: str
    #: Time the feed observed the price. A saved price keeps its original timestamp.
    asOf: str
    provenance: FeedProvenance


class FeedTicker(_RequiredFeedTicker, total=False):
    """A reference price plus any statistics the feed supplies. Some feeds publish only ``last``."""

    #: Observation time in Unix milliseconds.
    timestamp: float
    datetime: str
    high: float
    low: float
    bid: float
    ask: float
    vwap: float
    open: float
    close: float
    last: float
    previousClose: float
    change: float
    percentage: float
    baseVolume: float
    quoteVolume: float
    #: Details from the feed, such as a Chainlink update id; ``cached`` marks a saved price.
    sourceMetadata: dict[str, object]


class FeedOracleRound(TypedDict):
    """One Chainlink price update. ``startedAt`` and ``updatedAt`` are Unix seconds."""

    #: The oracle pair, for example ``BTC/USD``.
    feed: str
    #: Chainlink's update id as a decimal string (it exceeds a 64-bit integer).
    roundId: str
    answer: float
    startedAt: float
    updatedAt: float
    answeredInRound: str
    decimals: float
    asOf: str
    provenance: FeedProvenance


class FeedListMeta(TypedDict):
    """List metadata attached as ``.meta`` on the oracle history and historical price lists."""

    #: Time of the latest observation in the response; ``None`` for an empty list.
    asOf: Optional[str]
    provenance: FeedProvenance
    #: True when the response uses recently saved prices.
    cached: bool


class _RequiredFetchFeedHistoricalPricesParams(TypedDict):
    #: Price pair, for example ``BTC/USDT`` on Binance or ``BTC/USD`` on Chainlink.
    symbol: str


class FetchFeedHistoricalPricesParams(_RequiredFetchFeedHistoricalPricesParams, total=False):
    """GET /api/feeds/{feed}/fetchHistoricalPrices query. Both bounds are inclusive Unix seconds."""

    fromTimestamp: int
    untilTimestamp: int
    #: Most price updates to return after the time filter, 1 to 500 (default 100).
    maxSize: int
    #: Time order; the server default is ``desc`` (newest first).
    order: Literal["asc", "desc"]
