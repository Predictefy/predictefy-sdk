"""AsyncPredictefyStream against a deterministic in-memory socket (zero network).

Time is faked: the client's ``clock`` and ``sleep`` hooks advance a virtual clock, so
60s backoff windows, 60s silence and 90s staleness run in milliseconds.
"""

from __future__ import annotations

import asyncio
import copy
import json
from types import SimpleNamespace
from typing import Any, Callable, Dict, List, Optional, Union

import pytest

from predictefy import AsyncPredictefyStream, PredictefyStreamError, StreamTransportClosed
from predictefy import _stream_protocol as proto
from predictefy._stream_types import StreamArbitrageStatus, StreamArbitrageSurface

pytestmark = pytest.mark.anyio

KEY = "pk_live_SECRET_123"
Handler = Callable[["FakeConn", Dict[str, Any]], bool]


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"


class FakeTime:
    def __init__(self) -> None:
        self.now = 1000.0
        self.sleeps: List[float] = []

    def clock(self) -> float:
        return self.now

    async def sleep(self, delay: float) -> None:
        self.sleeps.append(delay)
        self.now += max(0.0, delay)
        await asyncio.sleep(0)


class FakeConn:
    def __init__(self, server: "FakeServer", index: int) -> None:
        self.server = server
        self.index = index
        self.inbox: "asyncio.Queue[Union[str, StreamTransportClosed]]" = asyncio.Queue()
        self.sent: List[Dict[str, Any]] = []
        self.client_closed = False

    async def send(self, data: str) -> None:
        msg = json.loads(data)
        self.sent.append(msg)
        self.server.ops.append((self.server.time.now, msg))
        self.server.respond(self, msg)

    async def recv(self) -> str:
        item = await self.inbox.get()
        if isinstance(item, StreamTransportClosed):
            self.inbox.put_nowait(item)
            raise item
        return item

    async def close(self, code: int = 1000, reason: str = "") -> None:
        self.client_closed = True
        self.shut(code)

    def push(self, frame: Any) -> None:
        self.inbox.put_nowait(frame if isinstance(frame, str) else json.dumps(frame))

    def shut(self, code: Optional[int]) -> None:
        self.inbox.put_nowait(StreamTransportClosed(code))

    def ops(self, op: str) -> List[Dict[str, Any]]:
        return [m for m in self.sent if m["op"] == op]


class FakeServer:
    """Auto-auths and auto-acks unless a handler for that connection claims the frame."""

    def __init__(self, time: FakeTime, auto_ack: bool = True) -> None:
        self.time = time
        self.auto_ack = auto_ack
        self.conns: List[FakeConn] = []
        self.connect_times: List[float] = []
        self.ops: List[Any] = []
        self.handler: Optional[Handler] = None

    async def connect(self, url: str) -> FakeConn:
        assert "apiKey" not in url and KEY not in url
        conn = FakeConn(self, len(self.conns))
        self.conns.append(conn)
        self.connect_times.append(self.time.now)
        return conn

    def respond(self, conn: FakeConn, msg: Dict[str, Any]) -> None:
        if self.handler is not None and self.handler(conn, msg):
            return
        op = msg["op"]
        if op == "auth":
            conn.push({"type": "auth", "status": "ok"})
        elif not self.auto_ack:
            return
        elif op == "subscribe":
            conn.push(
                {
                    "type": "subscribed",
                    "channel": msg["channel"],
                    "venue": msg["venue"],
                    "marketId": msg["marketId"],
                }
            )
        elif op == "subscribeArbitrage":
            conn.push({"type": "subscribed", "channel": "arbitrage"})
        elif op == "subscribeFeedTicker":
            conn.push(
                {
                    "type": "subscribed",
                    "channel": "feedTicker",
                    "feed": msg["feed"],
                    "symbol": msg["symbol"],
                }
            )

    @property
    def last(self) -> FakeConn:
        return self.conns[-1]


async def until(pred: Callable[[], bool], timeout: float = 2.0) -> None:
    async def poll() -> None:
        while not pred():
            await asyncio.sleep(0.001)

    await asyncio.wait_for(poll(), timeout)


async def bounded(awaitable: Any, timeout: float = 2.0) -> Any:
    """Fail (never hang) when a regression stops an await from completing."""
    return await asyncio.wait_for(awaitable, timeout)


async def nxt(iterator: Any) -> Any:
    return await bounded(iterator.__anext__())


def make(server: FakeServer, **kwargs: Any) -> AsyncPredictefyStream:
    opts: Dict[str, Any] = dict(
        ws_connect=server.connect,
        clock=server.time.clock,
        sleep=server.time.sleep,
        subscribe_timeout=1.0,
        auth_timeout=1.0,
        watchdog_interval_s=0.005,
    )
    opts.update(kwargs)
    return AsyncPredictefyStream(KEY, **opts)


def book(venue: str, market: str, price: float, kind: str = "update") -> Dict[str, Any]:
    return {
        "type": kind,
        "venue": venue,
        "marketId": market,
        "data": {"bids": [{"price": price, "size": 1}], "asks": [], "timestamp": 1},
        "ts": 2,
    }


def trade(market: str, n: int, **extra: Any) -> Dict[str, Any]:
    return {
        "type": "trade",
        "venue": "polymarket",
        "marketId": market,
        "data": {"id": f"t{n}", "price": 0.5},
        "ts": n,
        **extra,
    }


@pytest.fixture
def ft() -> FakeTime:
    return FakeTime()


@pytest.fixture
def server(ft: FakeTime) -> FakeServer:
    return FakeServer(ft)


# ---------- auth, URL, redaction ----------


async def test_first_frame_is_auth_and_key_never_in_repr(server: FakeServer) -> None:
    stream = make(server)
    assert KEY not in repr(stream) and "'***'" in repr(stream)
    assert KEY not in repr(vars(stream))
    async with stream:
        assert server.conns[0].sent[0] == {"op": "auth", "apiKey": KEY}
        assert stream.connections == 1


async def test_constructor_rejects_missing_key_and_bad_urls(
    server: FakeServer, monkeypatch: Any
) -> None:
    monkeypatch.delenv("PREDICTEFY_API_KEY", raising=False)
    with pytest.raises(PredictefyStreamError) as missing:
        AsyncPredictefyStream(None)
    assert missing.value.code == "STREAM_AUTH_REQUIRED"
    for url in ("ws://stream.predictefy.com/v1/stream", f"wss://x.example/v1?apiKey={KEY}"):
        with pytest.raises(PredictefyStreamError) as info:
            AsyncPredictefyStream(KEY, stream_url=url)
        assert KEY not in str(info.value) and KEY not in repr(info.value)


async def test_auth_timeout_closes_socket_and_counts_as_failed_attempt(server: FakeServer) -> None:
    server.handler = lambda conn, msg: msg["op"] == "auth"  # never answer auth
    stream = make(server, auth_timeout=0.02, max_retries=0)
    with pytest.raises(PredictefyStreamError) as info:
        await bounded(stream.connect())
    assert info.value.code == "STREAM_RECONNECT_EXHAUSTED"
    assert server.conns[0].client_closed
    assert AsyncPredictefyStream(KEY)._auth_timeout == 10.0
    await stream.close()


# ---------- acks and per-subscription errors ----------


async def test_watch_waits_for_its_ack_before_yielding(ft: FakeTime) -> None:
    server = FakeServer(ft, auto_ack=False)
    async with make(server) as stream:
        books = stream.watch_order_book("polymarket", "M1")
        task = asyncio.ensure_future(books.start())
        await until(lambda: bool(server.last.ops("subscribe")))
        server.last.push(book("polymarket", "M1", 0.4, "snapshot"))
        await asyncio.sleep(0.01)
        assert not task.done()
        server.last.push(
            {"type": "subscribed", "channel": "orderbook", "venue": "polymarket", "marketId": "M1"}
        )
        await bounded(task)
        assert (await nxt(books)).book.bids[0].price == 0.4
        await books.aclose()


async def test_ack_timeout_rejects_and_releases_server_subscription(ft: FakeTime) -> None:
    server = FakeServer(ft, auto_ack=False)
    async with make(server, subscribe_timeout=0.02) as stream:
        with pytest.raises(PredictefyStreamError) as info:
            async with stream.watch_order_book("polymarket", "M1"):
                pass
        assert info.value.code == "SUBSCRIBE_TIMEOUT" and info.value.retryable
        assert server.last.ops("unsubscribe") == [
            {"op": "unsubscribe", "channel": "orderbook", "venue": "polymarket", "marketId": "M1"}
        ]


async def test_plan_upgrade_on_arbitrage_does_not_kill_sibling_book(server: FakeServer) -> None:
    errors: List[Any] = []

    def deny(conn: FakeConn, msg: Dict[str, Any]) -> bool:
        if msg["op"] != "subscribeArbitrage":
            return False
        conn.push(
            {
                "type": "error",
                "code": "PLAN_UPGRADE_REQUIRED",
                "message": "upgrade",
                "channel": "arbitrage",
            }
        )
        return True

    server.handler = deny
    async with make(server, on_error=errors.append) as stream:
        async with stream.watch_order_book("polymarket", "M1") as books:
            with pytest.raises(PredictefyStreamError) as info:
                async with stream.watch_arbitrage():
                    pass
            assert info.value.code == "PLAN_UPGRADE_REQUIRED"
            assert [e.code for e in errors] == ["PLAN_UPGRADE_REQUIRED"]
            server.last.push(book("polymarket", "M1", 0.55))
            assert (await nxt(books)).book.bids[0].price == 0.55


async def test_mid_stream_market_error_fails_only_that_iterator(server: FakeServer) -> None:
    async with make(server) as stream:
        a = await bounded(stream.watch_order_book("polymarket", "A").start())
        b = await bounded(stream.watch_order_book("polymarket", "B").start())
        server.last.push(
            {
                "type": "error",
                "code": "MARKET_NOT_FOUND",
                "message": "gone",
                "channel": "orderbook",
                "venue": "polymarket",
                "marketId": "A",
            }
        )
        with pytest.raises(PredictefyStreamError) as info:
            await nxt(a)
        assert info.value.code == "MARKET_NOT_FOUND"
        server.last.push(book("polymarket", "B", 0.3))
        assert (await nxt(b)).market_id == "B"
        await b.aclose()


async def test_bad_message_rejects_oldest_in_flight_subscribe(ft: FakeTime) -> None:
    server = FakeServer(ft, auto_ack=False)
    async with make(server) as stream:
        first = asyncio.ensure_future(stream.watch_order_book("polymarket", "FIRST").start())
        await until(lambda: len(server.last.ops("subscribe")) == 1)
        second = asyncio.ensure_future(stream.watch_trades("kalshi", "SECOND").start())
        await until(lambda: len(server.last.ops("subscribe")) == 2)
        server.last.push({"type": "error", "code": "BAD_MESSAGE", "message": "bad frame"})
        server.last.push(
            {"type": "subscribed", "channel": "trades", "venue": "kalshi", "marketId": "SECOND"}
        )
        with pytest.raises(PredictefyStreamError) as info:
            await bounded(first)
        assert info.value.code == "BAD_MESSAGE"
        await (await bounded(second)).aclose()


# ---------- close codes and the credit-burn guard ----------


@pytest.mark.parametrize(
    ("close_code", "code"),
    [
        (4001, "UNAUTHORIZED"),
        (4002, "INSUFFICIENT_CREDITS"),
        (4004, "CONNECTION_LIMIT"),
        (1008, "POLICY_VIOLATION"),
    ],
)
async def test_fatal_close_codes_fail_fast_without_retry(
    server: FakeServer, close_code: int, code: str
) -> None:
    async with make(server) as stream:
        books = await bounded(stream.watch_order_book("polymarket", "M1").start())
        trades = await bounded(stream.watch_trades("polymarket", "M1").start())
        server.last.shut(close_code)
        for it in (books, trades):
            with pytest.raises(PredictefyStreamError) as info:
                await nxt(it)
            assert info.value.code == code and info.value.close_code == close_code
            assert not info.value.retryable
        await asyncio.sleep(0.01)
        assert len(server.conns) == 1
        with pytest.raises(PredictefyStreamError):
            stream.watch_order_book("polymarket", "M2")
            await bounded(stream.connect())


async def test_bad_key_on_handshake_uses_server_message(server: FakeServer) -> None:
    def reject(conn: FakeConn, msg: Dict[str, Any]) -> bool:
        conn.push({"type": "error", "code": "UNAUTHORIZED", "message": "unknown key"})
        conn.shut(4001)
        return True

    server.handler = reject
    stream = make(server)
    with pytest.raises(PredictefyStreamError) as info:
        await bounded(stream.connect())
    assert (info.value.code, info.value.message, info.value.close_code) == (
        "UNAUTHORIZED",
        "unknown key",
        4001,
    )
    assert len(server.conns) == 1 and server.time.sleeps == []


async def test_auth_rate_limit_waits_at_least_60s(server: FakeServer, ft: FakeTime) -> None:
    def limited(conn: FakeConn, msg: Dict[str, Any]) -> bool:
        if conn.index == 0:
            conn.shut(4008)
            return True
        return False

    server.handler = limited
    async with make(server) as stream:
        assert stream.connections == 1 and len(server.conns) == 2
        assert ft.sleeps and ft.sleeps[0] >= 60.0


@pytest.mark.parametrize("close_code", [4003, 1001, None])
async def test_retryable_closes_reconnect_and_resubscribe(
    server: FakeServer, ft: FakeTime, close_code: Optional[int]
) -> None:
    async with make(server) as stream:
        async with stream.watch_order_book("polymarket", "M1") as books:
            server.last.shut(close_code)
            await until(lambda: len(server.conns) == 2 and bool(server.last.ops("subscribe")))
            assert 0 < ft.sleeps[0] < 60.0
            server.last.push(book("polymarket", "M1", 0.61))
            assert (await nxt(books)).book.bids[0].price == 0.61


async def test_flapping_link_does_not_reset_backoff_and_exhausts(
    server: FakeServer, ft: FakeTime
) -> None:
    def flap(conn: FakeConn, msg: Dict[str, Any]) -> bool:
        if msg["op"] == "auth" and conn.index > 0:
            conn.push({"type": "auth", "status": "ok"})
            conn.shut(1001)  # auth succeeds, then drops at once
            return True
        return False

    server.handler = flap
    async with make(server, max_retries=4, backoff_base=1.0, backoff_max=100.0) as stream:
        books = await bounded(stream.watch_order_book("polymarket", "M1").start())
        server.last.shut(1001)
        with pytest.raises(PredictefyStreamError) as info:
            await nxt(books)
        assert info.value.code == "STREAM_RECONNECT_EXHAUSTED"
    assert len(server.conns) == 5  # initial + 4 retries
    for n, delay in enumerate(ft.sleeps, start=1):
        assert 2 ** (n - 1) / 2 <= delay <= 2 ** (n - 1)  # grows: never reset by auth ok


async def test_backoff_resets_only_after_stable_connection(
    server: FakeServer, ft: FakeTime
) -> None:
    async with make(server, backoff_base=2.0, backoff_max=100.0):
        server.last.shut(1001)  # healthy 0s -> retry 1
        await until(lambda: len(server.conns) == 2 and len(ft.sleeps) == 1)
        server.last.shut(1001)  # healthy 0s -> retry 2
        await until(lambda: len(server.conns) == 3 and len(ft.sleeps) == 2)
        ft.now += 61.0
        server.last.shut(1001)  # healthy 61s -> budget reset, retry 1 again
        await until(lambda: len(server.conns) == 4 and len(ft.sleeps) == 3)
    assert 1.0 <= ft.sleeps[0] <= 2.0
    assert 2.0 <= ft.sleeps[1] <= 4.0
    assert 1.0 <= ft.sleeps[2] <= 2.0


async def test_reconnects_capped_per_minute(server: FakeServer, ft: FakeTime) -> None:
    async with make(server, max_retries=50, backoff_base=0.001, backoff_max=0.001):
        for _ in range(9):
            server.last.shut(1001)
            await until(lambda n=len(server.conns): len(server.conns) == n + 1)
    times = server.connect_times
    assert len(times) == 10
    for i in range(len(times)):
        assert sum(1 for t in times if times[i] <= t < times[i] + 60.0) <= 6
    assert max(ft.sleeps) > 59.0


# ---------- shared subscriptions, cap, pacing ----------


async def test_ref_counted_subscription_unsubscribes_on_last_exit(server: FakeServer) -> None:
    async with make(server) as stream:
        first = await bounded(stream.watch_order_book("PolyMarket", "M1").start())
        second = await bounded(stream.watch_order_book("polymarket", "M1").start())
        assert len(server.last.ops("subscribe")) == 1
        server.last.push(book("polymarket", "M1", 0.2))
        assert (await nxt(first)).book.bids[0].price == 0.2
        assert (await nxt(second)).book.bids[0].price == 0.2
        await first.aclose()
        assert server.last.ops("unsubscribe") == []
        await second.aclose()
        assert len(server.last.ops("unsubscribe")) == 1


async def test_conflicting_trade_status_rejected_immediately(server: FakeServer) -> None:
    async with make(server) as stream:
        async with stream.watch_trades("polymarket", "tok", status="pending"):
            with pytest.raises(PredictefyStreamError) as info:
                await bounded(stream.watch_trades("polymarket", "tok").start())
            assert info.value.code == "BAD_MESSAGE"
            assert len(server.last.ops("subscribe")) == 1
            # Refused before anything is sent: Kalshi would answer with confirmed trades.
            with pytest.raises(PredictefyStreamError) as refused:
                stream.watch_trades("kalshi", "K", status="pending")
            assert refused.value.code == "NOT_SUPPORTED"
            assert len(server.last.ops("subscribe")) == 1


async def test_fifty_subscription_cap_is_connection_wide(server: FakeServer) -> None:
    async with make(server) as stream:
        books = await bounded(
            stream.watch_order_books("polymarket", [f"M{i}" for i in range(49)]).start()
        )
        feed = await bounded(stream.watch_feed_ticker("binance", "BTC/USDT").start())
        sent = len(server.last.ops("subscribe")) + len(server.last.ops("subscribeFeedTicker"))
        with pytest.raises(PredictefyStreamError) as info:
            await bounded(stream.watch_arbitrage().start())
        assert info.value.code == "SUBSCRIPTION_LIMIT"
        assert len(server.last.ops("subscribeArbitrage")) == 0 and sent == 50
        with pytest.raises(PredictefyStreamError):
            stream.watch_order_books("polymarket", [])
        await feed.aclose()
        await books.aclose()


async def test_resubscribe_after_reconnect_is_paced_and_retries_rate_limited(
    server: FakeServer, ft: FakeTime
) -> None:
    limited: List[str] = []

    def rate_limit_once(conn: FakeConn, msg: Dict[str, Any]) -> bool:
        if conn.index == 1 and msg["op"] == "subscribe" and msg["marketId"] == "M7" and not limited:
            limited.append("M7")
            conn.push(
                {
                    "type": "error",
                    "code": "RATE_LIMITED",
                    "message": "slow down",
                    "channel": "orderbook",
                    "venue": "polymarket",
                    "marketId": "M7",
                }
            )
            return True
        return False

    server.handler = rate_limit_once
    async with make(server) as stream:
        ids = [f"M{i}" for i in range(50)]
        books = await bounded(stream.watch_order_books("polymarket", ids).start())
        server.last.shut(1001)
        await until(
            lambda: len(server.conns) == 2 and len(server.last.ops("subscribe")) == 51, timeout=5
        )
        subs = [(t, m) for t, m in server.ops if m["op"] == "subscribe"]
        for t0, _ in subs:
            assert sum(1 for t, _ in subs if t0 <= t < t0 + 10.0) <= 50
        server.last.push(book("polymarket", "M7", 0.7))
        event = await nxt(books)
        assert event.market_id == "M7" and limited == ["M7"]
        await books.aclose()


# ---------- lane backpressure ----------


async def test_books_are_conflated_latest_per_market(server: FakeServer) -> None:
    async with make(server) as stream:
        async with stream.watch_order_books("polymarket", ["A", "B"]) as books:
            for price in (0.1, 0.2, 0.3):
                server.last.push(book("polymarket", "A", price))
            server.last.push(book("polymarket", "B", 0.9))
            server.last.push(book("polymarket", "a", 0.5))  # market ids are case-sensitive
            await asyncio.sleep(0.01)
            got = [await nxt(books), await nxt(books)]
            assert [(e.market_id, e.book.bids[0].price) for e in got] == [("A", 0.3), ("B", 0.9)]


async def test_trades_bounded_queue_reports_dropped_count_and_disclosure(
    server: FakeServer,
) -> None:
    def disclose(conn: FakeConn, msg: Dict[str, Any]) -> bool:
        if msg["op"] != "subscribe":
            return False
        conn.push(
            {
                "type": "subscribed",
                "channel": "trades",
                "venue": "polymarket",
                "marketId": "tok",
                "status": "all",
                "disclosure": {"provenance": "mempool", "latencyMs": 250},
            }
        )
        return True

    server.handler = disclose
    async with make(server, max_trade_queue_size=2) as stream:
        async with stream.watch_trades("polymarket", "tok", status="all") as trades:
            assert server.last.ops("subscribe")[0]["filters"] == {"status": "all"}
            for n in range(1, 5):
                server.last.push(trade("tok", n))
            server.last.push(
                {
                    **trade("tok", 5, status="dropped", dropReason="timeout"),
                    "data": {"id": "t5", "price": None},
                }
            )
            await asyncio.sleep(0.01)
            fourth = await nxt(trades)
            assert (fourth.trade["id"], fourth.dropped_count) == ("t4", 3)
            fifth = await nxt(trades)
            assert (fifth.dropped_count, fifth.price, fifth.drop_reason) == (0, None, "timeout")
            assert fifth.disclosure is not None and fifth.disclosure.provenance == "mempool"


@pytest.mark.parametrize(
    ("status", "expected"),
    [
        (None, ["native", "confirmed"]),
        ("confirmed", ["native", "confirmed"]),
        ("pending", ["pending", "confirmed", "dropped"]),
        ("all", ["native", "pending", "confirmed", "dropped"]),
    ],
)
async def test_trades_match_the_requested_status(
    server: FakeServer, status: Optional[str], expected: List[str]
) -> None:
    async with make(server) as stream:
        async with stream.watch_trades("polymarket", "tok", status=status) as trades:
            for name in ("native", "pending", "confirmed", "dropped"):
                extra = {} if name == "native" else {"status": name}
                server.last.push({**trade("tok", 1, **extra), "data": {"id": name}})
            assert [(await nxt(trades)).trade["id"] for _ in expected] == expected
            with pytest.raises(asyncio.TimeoutError):  # nothing else was delivered
                await asyncio.wait_for(trades.__anext__(), 0.02)


@pytest.mark.parametrize("requested", [None, "confirmed", "pending", "all"])
async def test_trades_with_an_unknown_status_are_never_delivered(
    server: FakeServer, requested: Optional[str]
) -> None:
    async with make(server) as stream:
        async with stream.watch_trades("polymarket", "tok", status=requested) as trades:
            for name in ("bogus", "pending_unknown", "confirmed"):
                server.last.push({**trade("tok", 1, status=name), "data": {"id": name}})
            assert (await nxt(trades)).trade["id"] == "confirmed"


async def test_close_signal_is_never_dropped_under_backpressure(server: FakeServer) -> None:
    stream = await make(server, max_trade_queue_size=1).connect()
    trades = await bounded(stream.watch_trades("polymarket", "tok").start())
    for n in range(10):
        server.last.push(trade("tok", n))
    await asyncio.sleep(0.01)
    await stream.close()
    with pytest.raises(StopAsyncIteration):
        await nxt(trades)
    with pytest.raises(PredictefyStreamError) as info:
        await bounded(stream.connect())
    assert info.value.code == "STREAM_CLOSED"


# ---------- arbitrage lane ----------

ENV = {
    "exchange": "router",
    "computedAt": "2026-12-10T00:00:00Z",
    "intervalMs": 30000,
    "heartbeatMs": 60000,
    "contracts": 100,
}


def arb(
    seq: int, kind: str, published: str, limit: int, part: Dict[str, int], **body: Any
) -> Dict[str, Any]:
    return {
        "type": "arbitrage",
        "ts": seq,
        "data": {
            **ENV,
            "kind": kind,
            "seq": seq,
            "publishedAt": published,
            "limit": limit,
            "part": part,
            **body,
        },
    }


def r(cluster: str) -> Dict[str, Any]:
    return {
        "clusterId": cluster,
        "label": "indicative price discrepancy",
        "executable": False,
        "reasons": ["depth"],
    }


async def test_live_arbitrage_snapshot_and_heartbeat_conflate_before_copying_rows(
    server: FakeServer, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Replay the hosted snapshot's envelope and size with synthetic market IDs and rows.
    seq, limit, parts = 1840138427248640, 48848, 454
    copied_sizes: List[int] = []

    def record_copy(rows: Any) -> Any:
        copied_sizes.append(len(rows))
        return copy.deepcopy(rows)

    monkeypatch.setattr(proto, "copy", SimpleNamespace(deepcopy=record_copy))
    async with make(server) as stream:
        async with stream.watch_arbitrage() as surfaces:
            server.last.push(
                arb(seq - 1, "snapshot", "2026-12-11T17:29:38.000Z", limit,
                    {"i": 1, "n": parts}, rows=[r("abandoned")])
            )
            with pytest.raises(asyncio.TimeoutError):
                await bounded(surfaces.__anext__(), timeout=0.01)
            for i in range(1, parts + 1):
                start, stop = (i - 1) * limit // parts, i * limit // parts
                server.last.push(
                    arb(
                        seq, "snapshot", "2026-12-11T17:29:40.931Z", limit, {"i": i, "n": parts},
                        rows=[r(str(index)) for index in range(start, stop)], intervalMs=1000,
                        heartbeatMs=30000, computedAt="2026-12-11T17:29:37.976Z",
                    )
                )
            server.last.push(
                arb(
                    seq + 1, "delta", "2026-12-11T17:29:44.606Z", limit, {"i": 1, "n": 1},
                    upserts=[], removes=[], intervalMs=1000, heartbeatMs=30000,
                    computedAt="2026-12-11T17:29:41.749Z",
                )
            )
            await until(lambda: server.last.inbox.empty())
            assert copied_sizes == []
            event = await nxt(surfaces)
            assert isinstance(event, StreamArbitrageSurface)
            assert (event.kind, event.seq, len(event.rows)) == ("delta", seq + 1, limit)
            assert event.rows[-1] == r(str(limit - 1))


async def test_arbitrage_consumers_get_independent_rows(server: FakeServer) -> None:
    async with make(server) as stream:
        async with stream.watch_arbitrage() as left, stream.watch_arbitrage() as right:
            row = {**r("a"), "evidence": [None, {"value": 1.7976931348623157e308}]}
            server.last.push(
                arb(1, "snapshot", "2026-12-10T00:00:01Z", 1, {"i": 1, "n": 1}, rows=[row])
            )
            first = await nxt(left)
            assert first.rows[0] == row
            first.rows[0]["evidence"][1]["value"] = "tampered"
            assert (await nxt(right)).rows[0] == row
            server.last.push(
                arb(2, "delta", "2026-12-10T00:00:02Z", 1, {"i": 1, "n": 1}, upserts=[], removes=[])
            )
            assert (await nxt(left)).rows[0] == row


async def test_arbitrage_assembles_chunks_and_resets_on_reconnect(server: FakeServer) -> None:
    async with make(server) as stream:
        async with stream.watch_arbitrage(executable_only=False, venues=["Kalshi"]) as surfaces:
            assert server.last.ops("subscribeArbitrage")[0] == {
                "op": "subscribeArbitrage",
                "executableOnly": False,
                "venues": ["kalshi"],
            }
            server.last.push(
                arb(1, "snapshot", "2026-12-10T00:00:01Z", 2, {"i": 1, "n": 2}, rows=[r("a")])
            )
            server.last.push(
                arb(1, "snapshot", "2026-12-10T00:00:01Z", 2, {"i": 2, "n": 2}, rows=[r("b")])
            )
            first = await nxt(surfaces)
            assert isinstance(first, StreamArbitrageSurface) and [
                x["clusterId"] for x in first.rows
            ] == ["a", "b"]
            server.last.shut(1001)
            await until(
                lambda: len(server.conns) == 2 and bool(server.last.ops("subscribeArbitrage"))
            )
            # A delta continuing the old sequence is ignored until a fresh snapshot.
            server.last.push(
                arb(2, "delta", "2026-12-10T00:00:02Z", 2, {"i": 1, "n": 1}, upserts=[], removes=[])
            )
            server.last.push(
                arb(1, "snapshot", "2026-12-10T00:00:03Z", 1, {"i": 1, "n": 1}, rows=[r("z")])
            )
            fresh = await nxt(surfaces)
            assert (
                isinstance(fresh, StreamArbitrageSurface)
                and fresh.seq == 1
                and [x["clusterId"] for x in fresh.rows] == ["z"]
            )


async def test_arbitrage_silence_forces_reconnect(server: FakeServer, ft: FakeTime) -> None:
    async with make(server) as stream:
        async with stream.watch_arbitrage():
            ft.now += 61.0
            await until(
                lambda: len(server.conns) == 2 and bool(server.last.ops("subscribeArbitrage"))
            )
            assert server.conns[0].client_closed


async def _go_silent(server: FakeServer, ft: FakeTime, conn: int) -> None:
    """Wait for connection ``conn`` to subscribe, then let the arbitrage lane go quiet for 61s."""
    await until(
        lambda: len(server.conns) == conn and bool(server.last.ops("subscribeArbitrage"))
    )
    await asyncio.sleep(0.02)  # let the ack land, so the watchdog is watching this subscription
    ft.now += 61.0


@pytest.mark.parametrize("busy_book", [False, True])
async def test_repeated_silence_backs_off_and_exhausts(
    server: FakeServer, ft: FakeTime, busy_book: bool
) -> None:
    # Each connection outlives the 60s stability window only by waiting for the silence timeout.
    async with make(server, max_retries=3, backoff_base=1.0, backoff_max=100.0) as stream:
        if busy_book:  # a lively sibling must not vouch for the silent arbitrage lane
            await bounded(stream.watch_order_book("polymarket", "M1").start())
        surfaces = await bounded(stream.watch_arbitrage().start())
        for conn in range(1, 5):
            await _go_silent(server, ft, conn)
            if busy_book:
                server.last.push(book("polymarket", "M1", 0.5))
        with pytest.raises(PredictefyStreamError) as info:
            await nxt(surfaces)
        assert info.value.code == "STREAM_RECONNECT_EXHAUSTED"
    assert len(server.conns) == 4  # initial + 3 retries, not forever
    backoffs = [s for s in ft.sleeps if s <= 4.0]
    assert [1, 2, 4] == [
        cap for cap, delay in zip((1, 2, 4), backoffs) if cap / 2 <= delay <= cap
    ]


@pytest.mark.parametrize("busy_book", [False, True])
async def test_server_close_during_silent_arbitrage_does_not_reset_retry_budget(
    server: FakeServer, ft: FakeTime, busy_book: bool
) -> None:
    # Server acks arbitrage at 0.1s, sends no arbitrage data, then closes 1001 at 60.2s before
    # the next watchdog poll. The retry budget must not reset, even if another channel is busy.
    async with make(
        server,
        max_retries=3,
        backoff_base=1.0,
        backoff_max=100.0,
        watchdog_interval_s=10.0,
    ) as stream:
        if busy_book:
            await bounded(stream.watch_order_book("polymarket", "M1").start())
        ft.now += 0.1
        surfaces = await bounded(stream.watch_arbitrage().start())
        for conn in range(1, 5):
            await until(
                lambda c=conn: len(server.conns) == c
                and bool(server.last.ops("subscribeArbitrage"))
            )
            await asyncio.sleep(0.01)
            if conn > 1:
                ft.now += 0.1
            if busy_book:
                server.last.push(book("polymarket", "M1", 0.5))
                await asyncio.sleep(0.01)
            ft.now += 60.1
            server.last.shut(1001)
        with pytest.raises(PredictefyStreamError) as info:
            await nxt(surfaces)
        assert info.value.code == "STREAM_RECONNECT_EXHAUSTED"
        assert info.value.close_code == 1001
    assert len(server.conns) == 4  # initial + 3 retries, not forever
    backoffs = [s for s in ft.sleeps if s <= 4.0]
    assert [1, 2, 4] == [
        cap for cap, delay in zip((1, 2, 4), backoffs) if cap / 2 <= delay <= cap
    ]


async def test_server_close_after_healthy_arbitrage_resets_once_then_silent_exhausts(
    server: FakeServer, ft: FakeTime
) -> None:
    # Healthy arbitrage data before a 1001 close resets the budget (allowing conn 1 -> 2 -> 3
    # with max_retries=1), while a subsequent silent connection closing 1001 at 60.2s must not
    # inherit the previous connection's data_at and must exhaust immediately.
    async with make(
        server,
        max_retries=1,
        backoff_base=1.0,
        backoff_max=100.0,
        watchdog_interval_s=10.0,
    ) as stream:
        surfaces = await bounded(stream.watch_arbitrage().start())
        for conn in (1, 2):
            await until(
                lambda c=conn: len(server.conns) == c
                and bool(server.last.ops("subscribeArbitrage"))
            )
            await asyncio.sleep(0.01)
            ft.now += 65.0
            server.last.push(
                arb(1, "snapshot", f"2026-12-10T00:0{conn}:05Z", 1, {"i": 1, "n": 1}, rows=[r("a")])
            )
            await nxt(surfaces)
            ft.now += 1.0
            server.last.shut(1001)  # healthy 65s -> resets budget
        await until(
            lambda: len(server.conns) == 3 and bool(server.last.ops("subscribeArbitrage"))
        )
        await asyncio.sleep(0.01)
        ft.now += 60.2
        server.last.shut(1001)  # silent -> does not reset, exhausts max_retries=1
        with pytest.raises(PredictefyStreamError) as info:
            await nxt(surfaces)
        assert info.value.code == "STREAM_RECONNECT_EXHAUSTED"
        assert info.value.close_code == 1001
    assert len(server.conns) == 3


async def test_silence_after_a_healthy_run_of_data_still_resets_the_budget(
    server: FakeServer, ft: FakeTime
) -> None:
    async with make(server, max_retries=1, backoff_base=1.0) as stream:
        async with stream.watch_arbitrage() as surfaces:
            for conn in range(1, 4):  # more silences than max_retries allows without a reset
                await until(
                    lambda: len(server.conns) == conn
                    and bool(server.last.ops("subscribeArbitrage"))
                )
                await asyncio.sleep(0.02)
                for n in (1, 2):
                    ft.now += 35.0
                    server.last.push(
                        arb(n, "snapshot", f"2026-12-10T00:0{conn}:0{n}Z", 1, {"i": 1, "n": 1}, rows=[r("a")])
                    )
                    await nxt(surfaces)
                ft.now += 61.0
            await until(lambda: len(server.conns) == 4)


@pytest.mark.parametrize(
    ("ping_lag", "elapsed", "resets"),
    [
        (None, 500.0, False),  # no pings and no frames: elapsed time proves nothing
        (40.0, 99.0, False),  # pings prove 59s
        (40.0, 101.0, True),  # pings prove 61s
    ],
)
async def test_abnormal_drop_needs_proof_of_liveness(
    server: FakeServer, ft: FakeTime, ping_lag: Optional[float], elapsed: float, resets: bool
) -> None:
    stream = make(server)
    stream._ping_lag = ping_lag
    authed_at = stream._last_inbound = ft.now
    ft.now += elapsed
    assert (stream._healthy_for(authed_at, None) >= stream._stable_reset_s) is resets
    assert stream._healthy_for(authed_at, 1001) == elapsed  # a close frame is proof
    assert stream._healthy_for(None, 1001) == 0.0


async def test_frozen_published_at_emits_stale_then_recovered(
    server: FakeServer, ft: FakeTime
) -> None:
    statuses: List[StreamArbitrageStatus] = []
    async with make(
        server, on_arbitrage_status=statuses.append, arbitrage_silence_s=10_000
    ) as stream:
        async with stream.watch_arbitrage(include_status=True) as surfaces:
            server.last.push(
                arb(1, "snapshot", "2026-12-10T00:00:01Z", 1, {"i": 1, "n": 1}, rows=[r("a")])
            )
            assert isinstance(await nxt(surfaces), StreamArbitrageSurface)
            ft.now += 91.0
            await until(lambda: len(statuses) == 1)
            assert (statuses[0].status, statuses[0].reason) == ("stale", "published_at_frozen")
            assert statuses[0].published_at == "2026-12-10T00:00:01Z"
            server.last.push(
                arb(2, "delta", "2026-12-10T00:01:40Z", 1, {"i": 1, "n": 1}, upserts=[], removes=[])
            )
            await until(lambda: len(statuses) == 2)
            assert statuses[1].status == "recovered"
            inline = [await nxt(surfaces) for _ in range(3)]
            assert [type(x).__name__ for x in inline] == [
                "StreamArbitrageStatus",
                "StreamArbitrageStatus",
                "StreamArbitrageSurface",
            ]
    assert len(server.conns) == 1


async def test_feed_ticker_lowercases_feed_and_keeps_symbol(server: FakeServer) -> None:
    async with make(server) as stream:
        async with stream.watch_feed_ticker(" Binance", "BTC/USDT") as ticks:
            assert server.last.ops("subscribeFeedTicker")[0] == {
                "op": "subscribeFeedTicker",
                "feed": "binance",
                "symbol": "BTC/USDT",
            }
            server.last.push(
                {
                    "type": "feedTicker",
                    "feed": "binance",
                    "symbol": "btc/usdt",
                    "data": {"last": 1},
                    "ts": 1,
                }
            )
            server.last.push(
                {
                    "type": "feedTicker",
                    "feed": "binance",
                    "symbol": "BTC/USDT",
                    "data": {"last": 2},
                    "ts": 2,
                }
            )
            assert (await nxt(ticks)).data == {"last": 2}
        assert server.last.ops("unsubscribeFeedTicker") == [
            {"op": "unsubscribeFeedTicker", "feed": "binance", "symbol": "BTC/USDT"}
        ]


# ---------- real websockets adapter over loopback (no external network) ----------


async def test_real_websockets_adapter_on_loopback(caplog: Any) -> None:
    from websockets.asyncio.server import serve

    received: List[Dict[str, Any]] = []

    async def handler(ws: Any) -> None:
        received.append(json.loads(await ws.recv()))
        await ws.send(json.dumps({"type": "auth", "status": "ok"}))
        sub = json.loads(await ws.recv())
        await ws.send(
            json.dumps(
                {
                    "type": "subscribed",
                    "channel": "orderbook",
                    "venue": sub["venue"],
                    "marketId": sub["marketId"],
                }
            )
        )
        await ws.send(json.dumps(book("polymarket", "0xAbC", 0.42, "snapshot")))
        await ws.close(4002, "no credits")

    caplog.set_level("DEBUG")
    async with serve(handler, "127.0.0.1", 0) as srv:
        port = srv.sockets[0].getsockname()[1]
        stream = AsyncPredictefyStream(KEY, stream_url=f"ws://127.0.0.1:{port}/v1/stream")
        async with stream:
            async with stream.watch_order_book("PolyMarket", "0xAbC") as books:
                assert (await nxt(books)).book.bids[0].price == 0.42
                with pytest.raises(PredictefyStreamError) as info:
                    await nxt(books)
                assert (info.value.code, info.value.close_code) == ("INSUFFICIENT_CREDITS", 4002)
    assert received == [{"op": "auth", "apiKey": KEY}]
    client_records = [r for r in caplog.records if not r.name.startswith("websockets.server")]
    assert all(KEY not in r.getMessage() for r in client_records)


# ---------- R1 review regressions ----------


def test_backoff_delay_never_overflows_on_huge_retry_counts(server: FakeServer) -> None:
    stream = make(server, max_retries=5000, backoff_base=0.5, backoff_max=30.0)
    for retries in (0, 1, 1025, 2000, 10**6):
        delay = stream._backoff_delay(retries)
        assert 0.0 < delay <= 30.0
    assert 15.0 <= stream._backoff_delay(2000) <= 30.0  # capped, jitter keeps the top half


async def test_close_awaits_the_watchdog_so_no_task_lingers(server: FakeServer) -> None:
    started, unwound = asyncio.Event(), []

    async def slow_watchdog(transport: Any) -> None:
        started.set()
        try:
            await asyncio.Event().wait()
        finally:  # a real socket close takes several loop steps to unwind
            for _ in range(50):
                await asyncio.sleep(0)
            unwound.append(True)

    stream = make(server)
    stream._watchdog = slow_watchdog  # type: ignore[method-assign]
    await bounded(stream.connect())
    await bounded(started.wait())
    await bounded(stream.close())
    assert unwound == [True]


async def test_out_of_range_integer_frame_keeps_the_shared_socket(server: FakeServer) -> None:
    async with make(server) as stream:
        async with stream.watch_order_book("polymarket", "m1") as books:
            bad = json.dumps(book("polymarket", "m1", 0.1)).replace("0.1", "9" * 400)
            server.last.push(bad)
            server.last.push(book("polymarket", "m1", 0.42))
            assert (await nxt(books)).book.bids[0].price == 0.42
    assert len(server.conns) == 1


# ---------- watch_arbitrage fast-path regressions ----------


async def test_single_arbitrage_consumer_skips_row_deep_copy(
    server: FakeServer, monkeypatch: pytest.MonkeyPatch
) -> None:
    from predictefy import _stream_buffers as buffers

    copy_calls = 0
    real_copy = buffers._copy_json

    def spy_copy(value: Any) -> Any:
        nonlocal copy_calls
        copy_calls += 1
        return real_copy(value)

    monkeypatch.setattr(buffers, "_copy_json", spy_copy)
    async with make(server) as stream:
        async with stream.watch_arbitrage() as surfaces:
            server.last.push(
                arb(1, "snapshot", "2026-12-10T00:00:01Z", 2, {"i": 1, "n": 2}, rows=[r("a")])
            )
            server.last.push(
                arb(1, "snapshot", "2026-12-10T00:00:01Z", 2, {"i": 2, "n": 2}, rows=[r("b")])
            )
            first = await nxt(surfaces)
            assert isinstance(first, StreamArbitrageSurface)
            assert [row["clusterId"] for row in first.rows] == ["a", "b"]
            server.last.push(
                arb(
                    2,
                    "delta",
                    "2026-12-10T00:00:02Z",
                    2,
                    {"i": 1, "n": 1},
                    upserts=[r("c")],
                    removes=["a"],
                )
            )
            second = await nxt(surfaces)
            assert isinstance(second, StreamArbitrageSurface)
            assert {row["clusterId"] for row in second.rows} == {"b", "c"}
    assert copy_calls == 0


async def test_arbitrage_isolation_when_sibling_joins_or_leaves_before_pop(
    server: FakeServer,
) -> None:
    async with make(server) as stream:
        row = {**r("a"), "evidence": [None, {"value": 1.5}]}
        judge = {"model": "m1", "promptHash": "h1"}
        left = await bounded(stream.watch_arbitrage().start())
        server.last.push(
            arb(
                1,
                "snapshot",
                "2026-12-10T00:00:01Z",
                1,
                {"i": 1, "n": 1},
                rows=[row],
                judge=judge,
            )
        )
        await until(lambda: server.last.inbox.empty())
        # Sibling joins AFTER snapshot was buffered on left and BEFORE left pops.
        right = await bounded(stream.watch_arbitrage().start())
        first = await nxt(left)
        assert first.rows[0] == row and first.judge == judge
        first.rows[0]["evidence"][1]["value"] = "tampered"
        assert first.judge is not None
        first.judge["model"] = "tampered"
        server.last.push(
            arb(
                2,
                "delta",
                "2026-12-10T00:00:02Z",
                1,
                {"i": 1, "n": 1},
                upserts=[],
                removes=[],
                judge=judge,
            )
        )
        await until(lambda: server.last.inbox.empty())
        # Left pops and closes BEFORE right pops seq=2; both remain isolated.
        left_second = await nxt(left)
        left_second.rows[0]["evidence"][1]["value"] = "tampered-again"
        await left.aclose()
        right_second = await nxt(right)
        assert right_second.rows[0] == row
        assert right_second.judge == judge
        await right.aclose()


async def test_websockets_connect_passes_bounded_high_max_queue(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import websockets.asyncio.client as ws_client
    from predictefy import _stream_transport as transport

    captured: Dict[str, Any] = {}

    class DummyWs:
        async def send(self, data: str) -> None:
            pass

        async def recv(self) -> str:
            return ""

        async def close(self, code: int = 1000, reason: str = "") -> None:
            pass

    async def fake_connect(url: str, **kwargs: Any) -> DummyWs:
        captured["url"] = url
        captured.update(kwargs)
        return DummyWs()

    monkeypatch.setattr(ws_client, "connect", fake_connect)
    await transport.websockets_connect(
        "wss://stream.predictefy.com/v1/stream",
        20.0,
        20.0,
        open_timeout=10.0,
    )
    assert captured["max_queue"] == 2048
    assert captured["max_size"] == 4 * 1024 * 1024
    assert captured["logger"] is transport._SILENT_LOGGER


async def test_real_websockets_multi_part_arbitrage_burst_over_loopback() -> None:
    from websockets.asyncio.server import serve

    parts = 40

    async def handler(ws: Any) -> None:
        await ws.recv()
        await ws.send(json.dumps({"type": "auth", "status": "ok"}))
        await ws.recv()
        await ws.send(json.dumps({"type": "subscribed", "channel": "arbitrage"}))
        for i in range(1, parts + 1):
            await ws.send(
                json.dumps(
                    arb(
                        1,
                        "snapshot",
                        "2026-12-10T00:00:01Z",
                        parts,
                        {"i": i, "n": parts},
                        rows=[r(f"c{i}")],
                    )
                )
            )
        await ws.wait_closed()

    async with serve(handler, "127.0.0.1", 0) as srv:
        port = next(iter(srv.sockets)).getsockname()[1]
        async with AsyncPredictefyStream(KEY, stream_url=f"ws://127.0.0.1:{port}/v1/stream") as s:
            async with s.watch_arbitrage() as surfaces:
                surface = await nxt(surfaces)
                assert isinstance(surface, StreamArbitrageSurface)
                assert surface.seq == 1 and len(surface.rows) == parts
                assert surface.rows[0]["clusterId"] == "c1"
                assert surface.rows[-1]["clusterId"] == f"c{parts}"
