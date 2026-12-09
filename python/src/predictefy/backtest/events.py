"""The replay event vocabulary — one frozen dataclass per NDJSON row shape.

``GET /v1/history/replay`` answers one JSON object per line, ordered by ``ts``
ascending, and finishes with a cursor line. These types are the parsed form of the
three ROW kinds; the cursor line is paging machinery and never becomes an event.

The one piece of judgement here is :func:`availability_ts`. A tick or a trade is
known the instant it happens, so its availability IS its timestamp. A candle is
stamped with the bar's OPEN, but nobody knows its high, low, or close until the
bar CLOSES — so a backtest that lets a strategy see a candle at its ``ts`` has
handed it the future. Availability is therefore ``ts + resolution_ms``, and the
engine orders the whole event stream by it.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Literal, Mapping, Union

#: Bar length in milliseconds, keyed by the ``resolution`` the replay route echoes.
#: Same enum as ``fetchOHLCV`` (packages/reads/src/history-routes.ts).
RESOLUTION_MS: dict[str, int] = {
    "1s": 1_000,
    "5s": 5_000,
    "10s": 10_000,
    "30s": 30_000,
    "1m": 60_000,
    "5m": 300_000,
    "15m": 900_000,
    "30m": 1_800_000,
    "1h": 3_600_000,
    "4h": 14_400_000,
    "6h": 21_600_000,
    "1d": 86_400_000,
}

#: Quality labels a row can carry (candles and trades). ``ok`` is the only clean one.
Quality = Literal["ok", "partial", "suspect", "mixed"]

#: Candle qualities that make a bar untrustworthy INSIDE its own range — the engine
#: refuses intrabar fills on these and counts them as degraded (see ``engine.py``).
DEGRADED_QUALITIES: frozenset[str] = frozenset({"partial", "suspect", "mixed"})


@dataclass(frozen=True, slots=True)
class TobEvent:
    """One top-of-book tick. Nullable numerics arrive as JSON ``null`` when unknown."""

    ts: int
    bid: Union[float, None]
    ask: Union[float, None]
    bid_size: Union[float, None]
    ask_size: Union[float, None]
    mid: Union[float, None]
    last: Union[float, None]
    mechanism: Union[str, None]
    # Last because a dataclass field with a default cannot precede one without.
    k: Literal["tob"] = "tob"


@dataclass(frozen=True, slots=True)
class TradeEvent:
    """One printed trade off the venue tape."""

    ts: int
    trade_id: str
    price: float
    size: Union[float, None]
    side: Union[str, None]
    source: str
    quality: str
    k: Literal["trade"] = "trade"


@dataclass(frozen=True, slots=True)
class CandleEvent:
    """One OHLCV bar. ``ts`` is the bar's OPEN; it is only KNOWN at its close."""

    ts: int
    resolution: str
    open: float
    high: float
    low: float
    close: float
    volume: Union[float, None]
    source: str
    source_type: str
    quality: str
    is_true_candle: bool
    k: Literal["candle"] = "candle"

    @property
    def degraded(self) -> bool:
        """True when the bar's INSIDE cannot be trusted: reconstructed, or quality-flagged.

        A reconstructed bar's high/low are inferred rather than observed, so an
        intrabar fill against them would be inventing a price that may never have
        traded. Such bars trade close-only (engine rule) and are counted.
        """
        return not self.is_true_candle or self.quality in DEGRADED_QUALITIES


#: Any replayed row, parsed. The engine's loop is typed on this union.
Event = Union[TobEvent, TradeEvent, CandleEvent]


def resolution_ms(resolution: str) -> int:
    """Bar length in ms, or ``ValueError`` for a resolution this SDK does not know."""
    ms = RESOLUTION_MS.get(resolution)
    if ms is None:
        raise ValueError(f"unknown resolution {resolution!r}")
    return ms


def availability_ts(ev: Event) -> int:
    """When a replayed row first becomes KNOWABLE — the engine's ordering key.

    Candles: the bar close (``ts + resolution_ms``). Ticks and trades: ``ts`` itself.
    """
    if isinstance(ev, CandleEvent):
        return ev.ts + resolution_ms(ev.resolution)
    return ev.ts


def _require(row: Mapping[str, Any], key: str) -> Any:
    if key not in row:
        raise ValueError(f"replay row is missing {key!r}")
    return row[key]


def _int(row: Mapping[str, Any], key: str) -> int:
    value = _require(row, key)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"replay row field {key!r} must be a number, got {value!r}")
    return int(value)


def _float(row: Mapping[str, Any], key: str) -> float:
    value = _require(row, key)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"replay row field {key!r} must be a number, got {value!r}")
    return float(value)


def _opt_float(row: Mapping[str, Any], key: str) -> Union[float, None]:
    """A nullable numeric: absent or JSON ``null`` both mean unknown."""
    value = row.get(key)
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"replay row field {key!r} must be a number or null, got {value!r}")
    return float(value)


def _str(row: Mapping[str, Any], key: str) -> str:
    value = _require(row, key)
    if not isinstance(value, str):
        raise ValueError(f"replay row field {key!r} must be a string, got {value!r}")
    return value


def _opt_str(row: Mapping[str, Any], key: str) -> Union[str, None]:
    value = row.get(key)
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError(f"replay row field {key!r} must be a string or null, got {value!r}")
    return value


def parse_event(row: Mapping[str, Any]) -> Event:
    """Parse one replay row into its event type. STRICT: a bad row raises ``ValueError``.

    Strictness is the point — a silently dropped or coerced row is a backtest that
    reports numbers for data it never had.
    """
    kind = row.get("k")
    if kind == "tob":
        return TobEvent(
            ts=_int(row, "ts"),
            bid=_opt_float(row, "bid"),
            ask=_opt_float(row, "ask"),
            bid_size=_opt_float(row, "bidSize"),
            ask_size=_opt_float(row, "askSize"),
            mid=_opt_float(row, "mid"),
            last=_opt_float(row, "last"),
            mechanism=_opt_str(row, "mechanism"),
        )
    if kind == "trade":
        return TradeEvent(
            ts=_int(row, "ts"),
            trade_id=_str(row, "tradeId"),
            price=_float(row, "price"),
            size=_opt_float(row, "size"),
            side=_opt_str(row, "side"),
            source=_str(row, "source"),
            quality=_str(row, "quality"),
        )
    if kind == "candle":
        resolution = _str(row, "resolution")
        resolution_ms(resolution)  # reject an unknown bar length at PARSE time
        is_true_candle = row.get("isTrueCandle")
        if not isinstance(is_true_candle, bool):
            raise ValueError(
                f"replay row field 'isTrueCandle' must be a bool, got {is_true_candle!r}"
            )
        return CandleEvent(
            ts=_int(row, "ts"),
            resolution=resolution,
            open=_float(row, "open"),
            high=_float(row, "high"),
            low=_float(row, "low"),
            close=_float(row, "close"),
            volume=_opt_float(row, "volume"),
            source=_str(row, "source"),
            source_type=_str(row, "sourceType"),
            quality=_str(row, "quality"),
            is_true_candle=is_true_candle,
        )
    raise ValueError(f"unknown replay row kind {kind!r}")
