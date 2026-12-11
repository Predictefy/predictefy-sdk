"""Typed events and errors for the async WebSocket stream client (``predictefy.stream``).

Every event is a frozen, slotted dataclass so a slow consumer can never mutate a
value another iterator also holds. Arbitrage rows stay opaque dicts on purpose: the
row DTO is owned by the server's arbitrage engine, and re-declaring it here would
silently drop the fields that justify a row's label (``label``, ``executable``,
``reasons``, ``resolutionEquivalence``, ``matchScore``, ``matchBand``,
``matchDifferences``). Rows are relayed whole.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Dict, Literal, Optional, Tuple

from .errors import PredictefyError

TradeProvenance = Literal["chain-scan", "mempool"]
TradeStatus = Literal["pending", "confirmed", "dropped"]
TradeDropReason = Literal["timeout", "reverted"]
TradeStatusFilter = Literal["confirmed", "all", "pending"]


@dataclass(frozen=True, slots=True)
class StreamOrderBookLevel:
    """One price level of a streamed order book."""

    price: float
    size: float


@dataclass(frozen=True, slots=True)
class StreamOrderBook:
    """A FULL order book. ``synthetic`` is ``True`` only for emulated (AMM) depth."""

    bids: Tuple[StreamOrderBookLevel, ...]
    asks: Tuple[StreamOrderBookLevel, ...]
    timestamp: int
    synthetic: Optional[bool] = None


@dataclass(frozen=True, slots=True)
class StreamOrderBookEvent:
    """A ``snapshot`` (on subscribe) or ``update`` (live tick); both carry a full book."""

    type: Literal["snapshot", "update"]
    venue: str
    market_id: str
    book: StreamOrderBook
    ts: int


@dataclass(frozen=True, slots=True)
class StreamTradeDisclosure:
    """Present when trades are reconstructed (chain scans) or observed (mempool)."""

    provenance: TradeProvenance
    latency_ms: int
    completeness: Optional[str] = None


@dataclass(frozen=True, slots=True)
class StreamTradeEvent:
    """One trade. ``dropped_count`` is how many older trades this iterator discarded
    since the previous delivered trade because the consumer fell behind."""

    venue: str
    market_id: str
    trade: Dict[str, Any]
    ts: int
    price: Optional[float] = None
    provenance: Optional[TradeProvenance] = None
    status: Optional[TradeStatus] = None
    drop_reason: Optional[TradeDropReason] = None
    seen_at: Optional[str] = None
    block_number: Optional[int] = None
    disclosure: Optional[StreamTradeDisclosure] = None
    dropped_count: int = 0


@dataclass(frozen=True, slots=True)
class StreamArbitrageSurface:
    """The WHOLE current cross-venue arbitrage surface after chunk assembly and deltas.

    ``seq`` is ``None`` only for a legacy (pre-sequence) publisher frame.
    """

    kind: Literal["snapshot", "delta"]
    seq: Optional[int]
    computed_at: str
    published_at: str
    interval_ms: int
    heartbeat_ms: int
    contracts: int
    limit: int
    rows: Tuple[Dict[str, Any], ...]
    judge: Optional[Dict[str, str]] = None
    ts: int = 0


@dataclass(frozen=True, slots=True)
class StreamArbitrageStatus:
    """Content staleness of the arbitrage surface (``publishedAt`` frozen, then advancing)."""

    status: Literal["stale", "recovered"]
    reason: str
    ts: int
    published_at: Optional[str] = None


@dataclass(frozen=True, slots=True)
class StreamFeedTickerEvent:
    """One Data Feeds reference ticker frame (Binance / Chainlink)."""

    feed: str
    symbol: str
    data: Dict[str, Any]
    ts: int


@dataclass(frozen=True, slots=True)
class StreamErrorEvent:
    """A server ``{"type": "error"}`` frame with its routing echo fields."""

    code: str
    message: str
    venue: Optional[str] = None
    market_id: Optional[str] = None
    fixture_id: Optional[str] = None
    channel: Optional[str] = None
    feed: Optional[str] = None
    symbol: Optional[str] = None


class PredictefyStreamError(PredictefyError):
    """Raised by stream iterators and the stream client.

    ``code`` is the server error code (``PLAN_UPGRADE_REQUIRED``, ``MARKET_NOT_FOUND``...)
    or a client code (``SUBSCRIBE_TIMEOUT``, ``STREAM_RECONNECT_EXHAUSTED``...).
    ``close_code`` is the WebSocket close code when the socket closing caused the error.
    """

    def __init__(
        self,
        code: str,
        message: str,
        *,
        retryable: bool = False,
        close_code: Optional[int] = None,
    ) -> None:
        super().__init__(status=0, code=code, message=message, retryable=retryable)
        self.close_code = close_code

    def __str__(self) -> str:
        suffix = f" (close {self.close_code})" if self.close_code is not None else ""
        return f"[{self.code}] {self.message}{suffix}"

    def __repr__(self) -> str:
        # Only these fields are ever shown; the API key is never stored on the error.
        return (
            f"PredictefyStreamError(code={self.code!r}, message={self.message!r}, "
            f"retryable={self.retryable!r}, close_code={self.close_code!r})"
        )


__all__ = [
    "PredictefyStreamError",
    "StreamArbitrageStatus",
    "StreamArbitrageSurface",
    "StreamErrorEvent",
    "StreamFeedTickerEvent",
    "StreamOrderBook",
    "StreamOrderBookEvent",
    "StreamOrderBookLevel",
    "StreamTradeDisclosure",
    "StreamTradeEvent",
    "TradeDropReason",
    "TradeProvenance",
    "TradeStatus",
    "TradeStatusFilter",
]
