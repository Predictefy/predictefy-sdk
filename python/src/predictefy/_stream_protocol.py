"""Wire protocol for ``wss://stream.predictefy.com/v1/stream`` (pure, no I/O).

Mirrors ``packages/stream/src/protocol.ts`` and the TypeScript SDK's stream parsers.
Parsing is total: malformed JSON, non-object JSON, and unknown frame types return
``None`` and never raise. Venue and feed keys are lowercased (the server's topic keys);
market ids and symbols are venue-native and keep their exact case.
"""

from __future__ import annotations

import copy
import importlib
import json
import math
from collections.abc import Iterable
from dataclasses import dataclass, replace
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple, Union
from urllib.parse import parse_qsl, urlsplit

from ._stream_types import (
    PredictefyStreamError,
    StreamArbitrageSurface,
    StreamErrorEvent,
    StreamFeedTickerEvent,
    StreamOrderBook,
    StreamOrderBookEvent,
    StreamOrderBookLevel,
    StreamTradeDisclosure,
    StreamTradeEvent,
)

DEFAULT_STREAM_URL = "wss://stream.predictefy.com/v1/stream"
#: Server cap on active subscriptions per connection (all channels together).
STREAM_MAX_SUBS_PER_CONN = 50
AUTH_HANDSHAKE_TIMEOUT_S = 10.0
#: No arbitrage frame for this long means the publisher link is dead: reconnect.
ARBITRAGE_SILENCE_RECONNECT_S = 60.0
#: ``publishedAt`` frozen this long means stale content (socket stays open).
ARBITRAGE_FROZEN_STALE_S = 90.0
#: A connection must prove itself alive for this long before the reconnect backoff resets.
#: Time spent waiting for a silence timeout never counts (see ``stream._healthy_for``), so this
#: may safely equal ``ARBITRAGE_SILENCE_RECONNECT_S``.
STABLE_CONNECTION_RESET_S = 60.0
MAX_RECONNECTS_PER_MINUTE = 6
#: Server subscribe-operation budget per account window.
SUB_RATE_MAX_OPS = 50
SUB_RATE_WINDOW_S = 10.0
#: Upper bound on chunked arbitrage parts per sequence to prevent unbounded pending-chunk growth.
MAX_ARBITRAGE_PARTS = 1024

#: Close codes that must never be retried (bad key, no credits, connection cap, policy).
FATAL_CLOSE_CODES = {
    4001: "UNAUTHORIZED",
    4002: "INSUFFICIENT_CREDITS",
    4004: "CONNECTION_LIMIT",
    1008: "POLICY_VIOLATION",
}
#: Auth rate limit: retry, but only after a long wait.
AUTH_RATE_LIMIT_CLOSE_CODE = 4008
AUTH_RATE_LIMIT_WAIT_S = 60.0

_LOOPBACK_HOSTS = {"localhost", "127.0.0.1", "::1"}
_KEY_PARAMS = {"apikey", "api_key", "api-key"}

SubKey = Tuple[str, ...]


def validate_stream_url(url: str) -> str:
    """Accept ``wss://`` (or ``ws://`` on loopback only); reject any URL carrying a key."""
    if not isinstance(url, str) or not url.strip():
        raise PredictefyStreamError("INVALID_STREAM_URL", "stream_url must be a non-empty string")
    if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in url):
        raise PredictefyStreamError(
            "INVALID_STREAM_URL", "stream_url must not contain control characters"
        )
    stripped = url.strip()
    try:
        parts = urlsplit(stripped)
        port = parts.port
    except ValueError:
        raise PredictefyStreamError("INVALID_STREAM_URL", "stream_url has an invalid port") from None
    if port == 0:
        raise PredictefyStreamError("INVALID_STREAM_URL", "stream_url has an invalid port")
    scheme = parts.scheme.lower()
    host = (parts.hostname or "").lower()
    if not host:
        raise PredictefyStreamError("INVALID_STREAM_URL", "stream_url must include a host")
    if scheme == "ws":
        if host not in _LOOPBACK_HOSTS:
            raise PredictefyStreamError(
                "INVALID_STREAM_URL", "ws:// is allowed only for loopback hosts; use wss://"
            )
    elif scheme != "wss":
        raise PredictefyStreamError("INVALID_STREAM_URL", "stream_url must use wss://")
    # The key travels only in the first-frame auth op; a URL ends up in proxy logs.
    if any(
        name.lower() in _KEY_PARAMS for name, _ in parse_qsl(parts.query, keep_blank_values=True)
    ):
        raise PredictefyStreamError(
            "INVALID_STREAM_URL", "stream_url must not carry an API key; auth uses the first frame"
        )
    return stripped


def _required(value: Any, name: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise PredictefyStreamError("BAD_MESSAGE", f"{name} must be a non-empty string")
    return value


def normalize_venue(venue: Any) -> str:
    return _required(venue, "venue").strip().lower()


def normalize_feed(feed: Any) -> str:
    return _required(feed, "feed").strip().lower()


def require_id(value: Any, name: str) -> str:
    """Market ids and symbols keep exact case (the server echoes them verbatim)."""
    return _required(value, name)


def effective_trade_status(venue: str, status: Optional[str]) -> Optional[str]:
    """The status filter actually sent: only Polymarket ``all``/``pending``.

    Only Polymarket has a pending lane. Dropping ``pending`` elsewhere would subscribe to the
    server default and serve confirmed trades as if they were pending, so it is refused.
    """
    if status is not None and status not in ("confirmed", "all", "pending"):
        raise PredictefyStreamError("BAD_MESSAGE", "status must be 'confirmed', 'all' or 'pending'")
    if status == "pending" and venue != "polymarket":
        raise PredictefyStreamError(
            "NOT_SUPPORTED", f"status='pending' is available for polymarket only, not {venue!r}"
        )
    return status if venue == "polymarket" and status in ("all", "pending") else None


def matches_trade_status(status: Optional[str], requested: Optional[str]) -> bool:
    """Whether a trade frame belongs to the requested status (same rule as the TypeScript SDK).

    Only mempool frames carry a status. ``pending`` follows a mempool trade through its later
    ``confirmed`` or ``dropped`` frame, so it keeps every frame that has one.
    """
    if requested == "all":
        return True
    if requested == "pending":
        return status is not None
    return status in (None, "confirmed")


# ---------- client -> server frames ----------


def auth_frame(api_key: str) -> Dict[str, Any]:
    return {"op": "auth", "apiKey": api_key}


def subscribe_orderbook_frame(venue: str, market_id: str) -> Dict[str, Any]:
    return {
        "op": "subscribe",
        "channel": "orderbook",
        "venue": normalize_venue(venue),
        "marketId": require_id(market_id, "market_id"),
    }


def unsubscribe_orderbook_frame(venue: str, market_id: str) -> Dict[str, Any]:
    return {**subscribe_orderbook_frame(venue, market_id), "op": "unsubscribe"}


def subscribe_trades_frame(
    venue: str, market_id: str, status: Optional[str] = None
) -> Dict[str, Any]:
    v = normalize_venue(venue)
    frame: Dict[str, Any] = {
        "op": "subscribe",
        "channel": "trades",
        "venue": v,
        "marketId": require_id(market_id, "market_id"),
    }
    sent = effective_trade_status(v, status)
    if sent is not None:  # older servers reject unknown keys, so only non-defaults send filters
        frame["filters"] = {"status": sent}
    return frame


def unsubscribe_trades_frame(venue: str, market_id: str) -> Dict[str, Any]:
    return {
        "op": "unsubscribe",
        "channel": "trades",
        "venue": normalize_venue(venue),
        "marketId": require_id(market_id, "market_id"),
    }


def subscribe_arbitrage_frame(
    executable_only: Optional[bool] = None,
    venues: Optional[Sequence[str]] = None,
    min_edge: Optional[float] = None,
) -> Dict[str, Any]:
    frame: Dict[str, Any] = {"op": "subscribeArbitrage"}
    if executable_only is not None:
        if not isinstance(executable_only, bool):
            raise PredictefyStreamError("BAD_MESSAGE", "executable_only must be a bool")
        frame["executableOnly"] = executable_only
    if venues is not None:
        if isinstance(venues, (str, bytes)) or not isinstance(venues, Iterable):
            raise PredictefyStreamError("BAD_MESSAGE", "venues must be a list of strings")
        frame["venues"] = list(dict.fromkeys(normalize_venue(v) for v in venues))
    if min_edge is not None:
        if not _num(min_edge):
            raise PredictefyStreamError("BAD_MESSAGE", "min_edge must be a finite number")
        frame["minEdge"] = min_edge
    return frame


def unsubscribe_arbitrage_frame() -> Dict[str, Any]:
    return {"op": "unsubscribeArbitrage"}


def subscribe_feed_ticker_frame(feed: str, symbol: str) -> Dict[str, Any]:
    return {
        "op": "subscribeFeedTicker",
        "feed": normalize_feed(feed),
        "symbol": require_id(symbol, "symbol"),
    }


def unsubscribe_feed_ticker_frame(feed: str, symbol: str) -> Dict[str, Any]:
    return {**subscribe_feed_ticker_frame(feed, symbol), "op": "unsubscribeFeedTicker"}


def frame_key(frame: Dict[str, Any]) -> SubKey:
    """The routing key a (un)subscribe frame's ack and errors come back on."""
    op = frame["op"]
    if op in ("subscribeArbitrage", "unsubscribeArbitrage"):
        return ("arbitrage",)
    if op in ("subscribeFeedTicker", "unsubscribeFeedTicker"):
        return ("feedTicker", frame["feed"], frame["symbol"])
    return (frame["channel"], frame["venue"], frame["marketId"])


# ---------- server -> client frames ----------


@dataclass(frozen=True)
class AuthOk:
    pass


@dataclass(frozen=True)
class Ack:
    subscribed: bool
    key: SubKey
    disclosure: Optional[StreamTradeDisclosure] = None
    status: Optional[str] = None


@dataclass(frozen=True)
class ArbitrageMessage:
    data: Dict[str, Any]
    ts: int


ServerFrame = Union[
    AuthOk,
    Ack,
    StreamOrderBookEvent,
    StreamTradeEvent,
    StreamFeedTickerEvent,
    ArbitrageMessage,
    StreamErrorEvent,
]


def _s(value: Any) -> Optional[str]:
    return value if isinstance(value, str) and value else None


def _num(value: Any) -> bool:
    ok = isinstance(value, (int, float)) and not isinstance(value, bool)
    try:  # a JSON int past float range raises OverflowError: reject it, never crash parsing
        return ok and math.isfinite(value)
    except OverflowError:
        return False


def _int(value: Any) -> bool:
    return _num(value) and float(value).is_integer()


def _ts(value: Any) -> int:
    return int(value) if _num(value) else 0


def _levels(raw: Any) -> Optional[Tuple[StreamOrderBookLevel, ...]]:
    if not isinstance(raw, list):
        return None
    out: List[StreamOrderBookLevel] = []
    for level in raw:
        if (
            not isinstance(level, dict)
            or not _num(level.get("price"))
            or not _num(level.get("size"))
        ):
            return None  # never yield a partially corrupt book
        price = float(level["price"])
        size = float(level["size"])
        if price < 0.0 or size < 0.0:
            return None
        out.append(StreamOrderBookLevel(price, size))
    return tuple(out)


def _disclosure(raw: Any) -> Optional[StreamTradeDisclosure]:
    if not isinstance(raw, dict) or raw.get("provenance") not in ("chain-scan", "mempool"):
        return None
    if not _num(raw.get("latencyMs")):
        return None
    return StreamTradeDisclosure(
        raw["provenance"], int(raw["latencyMs"]), _s(raw.get("completeness"))
    )


def _ack(m: Dict[str, Any]) -> Optional[Ack]:
    subscribed = m["type"] == "subscribed"
    channel = m.get("channel")
    if channel == "arbitrage":
        return Ack(subscribed, ("arbitrage",))
    if channel == "feedTicker":
        feed, symbol = _s(m.get("feed")), _s(m.get("symbol"))
        return Ack(subscribed, ("feedTicker", feed.lower(), symbol)) if feed and symbol else None
    venue, market_id = _s(m.get("venue")), _s(m.get("marketId"))
    if channel not in ("orderbook", "trades") or not venue or not market_id:
        return None
    status = m.get("status") if m.get("status") in ("all", "pending") else None
    return Ack(
        subscribed, (channel, venue.lower(), market_id), _disclosure(m.get("disclosure")), status
    )


def _load_orjson_loads() -> Optional[Callable[[Union[str, bytes]], Any]]:
    try:
        mod = importlib.import_module("orjson")
    except ImportError:
        return None
    loads = getattr(mod, "loads", None)
    return loads if callable(loads) else None


_orjson_loads: Optional[Callable[[Union[str, bytes]], Any]] = _load_orjson_loads()


def _loads_json(raw: Union[str, bytes]) -> Any:
    if _orjson_loads is not None:
        try:
            return _orjson_loads(raw)
        except ValueError:
            # orjson rejects valid arbitrary-precision JSON integers (and non-standard floats)
            # that stdlib json accepts; fall back only on the rare error path.
            return json.loads(raw)
    return json.loads(raw)


def parse_server_frame(raw: Union[str, bytes]) -> Optional[ServerFrame]:
    """Parse one server frame. Total: returns ``None`` for anything unrecognized."""
    try:
        m = _loads_json(raw)
    except (ValueError, TypeError, RecursionError):
        return None
    if not isinstance(m, dict):
        return None
    kind = m.get("type")
    if kind == "auth":
        return AuthOk() if m.get("status") == "ok" else None
    if kind in ("subscribed", "unsubscribed"):
        return _ack(m)
    if kind in ("snapshot", "update"):
        venue, market_id, data = _s(m.get("venue")), _s(m.get("marketId")), m.get("data")
        if not venue or not market_id or not isinstance(data, dict):
            return None
        bids, asks = _levels(data.get("bids")), _levels(data.get("asks"))
        if bids is None or asks is None:
            return None
        synthetic = True if data.get("synthetic") is True else None
        book = StreamOrderBook(bids, asks, _ts(data.get("timestamp")), synthetic)
        return StreamOrderBookEvent(kind, venue.lower(), market_id, book, _ts(m.get("ts")))
    if kind == "trade":
        venue, market_id, data = _s(m.get("venue")), _s(m.get("marketId")), m.get("data")
        if not venue or not market_id or not isinstance(data, dict):
            return None
        # Native trades omit ``status`` and count as confirmed, so a bad status rejects the frame.
        if "status" in m and m["status"] not in ("pending", "confirmed", "dropped"):
            return None
        return StreamTradeEvent(
            venue=venue.lower(),
            market_id=market_id,
            trade=data,
            ts=_ts(m.get("ts")),
            price=float(data["price"]) if _num(data.get("price")) else None,
            provenance=m.get("provenance")
            if m.get("provenance") in ("chain-scan", "mempool")
            else None,
            status=m.get("status"),
            drop_reason=m.get("dropReason")
            if m.get("dropReason") in ("timeout", "reverted")
            else None,
            seen_at=_s(m.get("seenAt")),
            block_number=int(m["blockNumber"]) if _int(m.get("blockNumber")) else None,
        )
    if kind == "feedTicker":
        feed, symbol, data = _s(m.get("feed")), _s(m.get("symbol")), m.get("data")
        if not feed or not symbol or not isinstance(data, dict):
            return None
        return StreamFeedTickerEvent(feed.lower(), symbol, data, _ts(m.get("ts")))
    if kind == "arbitrage":
        data = m.get("data")
        return ArbitrageMessage(data, _ts(m.get("ts"))) if isinstance(data, dict) else None
    if kind == "error":
        code, message = _s(m.get("code")), m.get("message")
        if not code or not isinstance(message, str):
            return None
        venue = _s(m.get("venue"))
        feed = _s(m.get("feed"))
        return StreamErrorEvent(
            code=code,
            message=message,
            venue=venue.lower() if venue else None,
            market_id=_s(m.get("marketId")),
            fixture_id=_s(m.get("fixtureId")),
            channel=_s(m.get("channel")),
            feed=feed.lower() if feed else None,
            symbol=_s(m.get("symbol")),
        )
    return None


def error_key(err: StreamErrorEvent) -> Optional[SubKey]:
    """The subscription an error frame targets, or ``None`` when it carries no routing."""
    if err.channel == "arbitrage":
        return ("arbitrage",)
    if err.channel == "feedTicker" and err.feed and err.symbol:
        return ("feedTicker", err.feed, err.symbol)
    if err.channel in ("orderbook", "trades") and err.venue and err.market_id:
        return (err.channel, err.venue, err.market_id)
    return None


# ---------- arbitrage surface assembly ----------

_ENVELOPE = (
    "kind",
    "seq",
    "computedAt",
    "publishedAt",
    "intervalMs",
    "heartbeatMs",
    "contracts",
    "limit",
)


def _rows(value: Any) -> bool:
    if not isinstance(value, list):
        return False
    for row in value:
        if not isinstance(row, dict):
            return False
        cluster_id = row.get("clusterId")
        if not isinstance(cluster_id, str) or not cluster_id:
            return False
    return True


def _validated(frame: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """Return a normalized v2 or legacy frame, or ``None`` when the envelope is incomplete."""
    if frame.get("exchange") != "router":
        return None
    if not _s(frame.get("computedAt")) or not _s(frame.get("publishedAt")):
        return None
    if (
        not _num(frame.get("intervalMs"))
        or not _num(frame.get("heartbeatMs"))
        or not _num(frame.get("contracts"))
    ):
        return None
    limit: Any = frame.get("limit")
    if not _int(limit) or limit < 0:
        return None
    kind = frame.get("kind")
    if kind in ("snapshot", "delta"):
        seq: Any = frame.get("seq")
        if not _int(seq) or seq < 0:
            return None
        raw_part = frame.get("part")
        if raw_part is None and "part" not in frame:
            part_i, part_n = 1, 1  # an unchunked v2 frame is one part
            normalized_part = False
        else:
            if not isinstance(raw_part, dict):
                return None
            raw_i: Any = raw_part.get("i")
            raw_n: Any = raw_part.get("n")
            if not _int(raw_i) or not _int(raw_n) or not 1 <= raw_i <= raw_n <= MAX_ARBITRAGE_PARTS:
                return None
            part_i, part_n = int(raw_i), int(raw_n)
            normalized_part = type(raw_i) is int and type(raw_n) is int and len(raw_part) == 2
        if kind == "snapshot" and not _rows(frame.get("rows")):
            return None
        if kind == "delta":
            removes = frame.get("removes")
            if (
                not _rows(frame.get("upserts"))
                or not isinstance(removes, list)
                or not all(_s(r) for r in removes)
            ):
                return None
        if normalized_part:
            return frame
        return {**frame, "part": {"i": part_i, "n": part_n}}
    # A malformed v2 envelope must not slip through the legacy path.
    if "seq" in frame or "part" in frame or "kind" in frame or not _rows(frame.get("rows")):
        return None
    return {**frame, "kind": "legacy"}


class ArbitrageSurfaceAssembler:
    """Reassemble chunked arbitrage frames and apply deltas by ``clusterId``.

    Ports the TypeScript SDK's invariants: stale ``seq`` is dropped, chunks of one
    logical frame must share their envelope, duplicate ``clusterId`` and a row count
    other than ``limit`` corrupt the frame, and after a gap or corruption every delta
    is ignored until a complete snapshot arrives. ``reset()`` runs on every reconnect.
    """

    def __init__(self) -> None:
        self.reset()

    def reset(self) -> None:
        self._rows: Dict[str, Dict[str, Any]] = {}
        self._last_seq: Optional[int] = None
        self._pending: Optional[Dict[str, Any]] = None
        self.awaiting_snapshot = False

    @property
    def last_seq(self) -> Optional[int]:
        return self._last_seq

    def _corrupt(self) -> None:
        self._pending = None
        if self._last_seq is not None:
            self.awaiting_snapshot = True

    def _collect(self, frame: Dict[str, Any]) -> Optional[List[Dict[str, Any]]]:
        seq, part = frame["seq"], frame["part"]
        if self._last_seq is not None and seq <= self._last_seq:
            return None
        pending = self._pending
        if pending is not None and seq < pending["seq"]:
            return None
        if pending is None or pending["seq"] != seq:  # same-seq kind change: envelope mismatch
            pending = self._pending = {
                "seq": seq,
                "kind": frame["kind"],
                "first": frame,
                "parts": {},
            }
        elif (
            any(pending["first"].get(k) != frame.get(k) for k in _ENVELOPE)
            or pending["first"]["part"]["n"] != part["n"]
        ):
            self._corrupt()
            return None
        existing = pending["parts"].get(part["i"])
        if existing is not None and existing != frame:
            self._corrupt()
            return None
        pending["parts"][part["i"]] = frame
        if len(pending["parts"]) != part["n"]:
            return None
        self._pending = None
        return [pending["parts"][i] for i in range(1, part["n"] + 1)]

    def _surface(
        self, first: Dict[str, Any], seq: Optional[int], kind: str, ts: int
    ) -> StreamArbitrageSurface:
        judge = first.get("judge")
        ok_judge = isinstance(judge, dict) and all(isinstance(v, str) for v in judge.values())
        return StreamArbitrageSurface(
            kind=kind,  # type: ignore[arg-type]
            seq=seq,
            computed_at=first["computedAt"],
            published_at=first["publishedAt"],
            interval_ms=int(first["intervalMs"]),
            heartbeat_ms=int(first["heartbeatMs"]),
            contracts=int(first["contracts"]),
            limit=int(first["limit"]),
            rows=tuple(self._rows.values()),
            judge=dict(judge) if ok_judge else None,
            ts=ts,
        )

    def feed(self, data: Any, ts: int = 0) -> Optional[StreamArbitrageSurface]:
        """Consume one wire frame; return the whole surface when a logical frame completes."""
        surface = self._assemble(data, ts)
        return replace(surface, rows=copy.deepcopy(surface.rows)) if surface is not None else None

    def _assemble(self, data: Any, ts: int) -> Optional[StreamArbitrageSurface]:
        """Assemble a surface with shared rows for the stream's internal buffers."""
        frame = _validated(data) if isinstance(data, dict) else None
        if frame is None:
            return None
        if frame["kind"] == "legacy":
            raw_rows = frame["rows"]
            rows_by_id: Dict[str, Dict[str, Any]] = {}
            for row in raw_rows:
                rows_by_id[row["clusterId"]] = row
            if len(rows_by_id) != len(raw_rows):
                return None
            self.reset()
            self._rows = rows_by_id
            return self._surface(frame, None, "snapshot", ts)
        parts = self._collect(frame)
        if parts is None:
            return None
        first = parts[0]
        if self._last_seq is not None and first["seq"] != self._last_seq + 1:
            self.awaiting_snapshot = True  # sequence gap
        if first["kind"] == "snapshot":
            limit = int(first["limit"])
            total_rows = sum(len(p["rows"]) for p in parts)
            if total_rows != limit:
                self._corrupt()
                return None
            rows_by_id = {}
            for p in parts:
                for row in p["rows"]:
                    rows_by_id[row["clusterId"]] = row
            if len(rows_by_id) != limit:
                self._corrupt()
                return None
            self._rows = rows_by_id
            self._last_seq, self.awaiting_snapshot = first["seq"], False
            return self._surface(first, first["seq"], "snapshot", ts)
        if self.awaiting_snapshot or self._last_seq is None:
            return None
        upserts_by_id: Dict[str, Dict[str, Any]] = {}
        total_upserts = 0
        for p in parts:
            part_upserts = p["upserts"]
            total_upserts += len(part_upserts)
            for row in part_upserts:
                upserts_by_id[row["clusterId"]] = row
        if len(upserts_by_id) != total_upserts:
            self._corrupt()
            return None
        nxt = dict(self._rows)
        for p in parts:
            for cluster_id in p["removes"]:
                nxt.pop(cluster_id, None)
        nxt.update(upserts_by_id)
        if len(nxt) != first["limit"]:
            self._corrupt()
            return None
        self._rows, self._last_seq = nxt, first["seq"]
        return self._surface(first, first["seq"], "delta", ts)


def encode(frame: Dict[str, Any]) -> str:
    return json.dumps(frame, separators=(",", ":"))


__all__ = [
    "ARBITRAGE_FROZEN_STALE_S",
    "ARBITRAGE_SILENCE_RECONNECT_S",
    "AUTH_HANDSHAKE_TIMEOUT_S",
    "Ack",
    "ArbitrageMessage",
    "ArbitrageSurfaceAssembler",
    "AuthOk",
    "DEFAULT_STREAM_URL",
    "MAX_RECONNECTS_PER_MINUTE",
    "STABLE_CONNECTION_RESET_S",
    "STREAM_MAX_SUBS_PER_CONN",
    "SUB_RATE_MAX_OPS",
    "SUB_RATE_WINDOW_S",
    "auth_frame",
    "error_key",
    "frame_key",
    "parse_server_frame",
    "subscribe_arbitrage_frame",
    "subscribe_feed_ticker_frame",
    "subscribe_orderbook_frame",
    "subscribe_trades_frame",
    "unsubscribe_arbitrage_frame",
    "unsubscribe_feed_ticker_frame",
    "unsubscribe_orderbook_frame",
    "unsubscribe_trades_frame",
    "validate_stream_url",
]
