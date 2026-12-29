"""Pure wire-protocol tests for the async stream client (no sockets, no network)."""

from __future__ import annotations

import json
from typing import Any, Dict, List, Optional

import pytest

from predictefy import ArbitrageSurfaceAssembler, PredictefyStreamError
from predictefy import _stream_protocol as proto
from predictefy._stream_types import StreamErrorEvent, StreamOrderBookEvent, StreamTradeEvent

# ---------- URL validation ----------


@pytest.mark.parametrize(
    "url",
    [
        "wss://stream.predictefy.com/v1/stream",
        "ws://localhost:8080/v1/stream",
        "ws://127.0.0.1/v1/stream",
        "ws://[::1]:9000/v1/stream",
        "wss://stream.predictefy.com/v1/stream?region=us",
    ],
)
def test_validate_stream_url_accepts_wss_and_loopback_ws(url: str) -> None:
    assert proto.validate_stream_url(url) == url


@pytest.mark.parametrize(
    "url",
    [
        "ws://stream.predictefy.com/v1/stream",
        "ws://10.0.0.5/v1/stream",
        "https://stream.predictefy.com/v1/stream",
        "wss://stream.predictefy.com/v1/stream?apiKey=pk_live_x",
        "wss://stream.predictefy.com/v1/stream?api_key=pk_live_x",
        "ws://localhost/v1/stream?APIKEY=x",
        "wss:///nohost",
        "",
        "   ",
    ],
)
def test_validate_stream_url_rejects_insecure_or_key_bearing_urls(url: str) -> None:
    with pytest.raises(PredictefyStreamError) as info:
        proto.validate_stream_url(url)
    assert info.value.code == "INVALID_STREAM_URL"
    assert "pk_live_x" not in str(info.value)


# ---------- frame builders ----------


def test_auth_frame_shape() -> None:
    assert proto.auth_frame("pk_1") == {"op": "auth", "apiKey": "pk_1"}


def test_routing_keys_lowercase_venue_and_feed_but_keep_id_case() -> None:
    book = proto.subscribe_orderbook_frame("  PolyMarket ", "0xAbC")
    assert book == {
        "op": "subscribe",
        "channel": "orderbook",
        "venue": "polymarket",
        "marketId": "0xAbC",
    }
    assert proto.unsubscribe_orderbook_frame("KALSHI", "KX-Fed")["op"] == "unsubscribe"
    feed = proto.subscribe_feed_ticker_frame(" Binance ", "BTC/USDT")
    assert feed == {"op": "subscribeFeedTicker", "feed": "binance", "symbol": "BTC/USDT"}
    assert proto.frame_key(feed) == ("feedTicker", "binance", "BTC/USDT")
    assert proto.frame_key(book) == ("orderbook", "polymarket", "0xAbC")


@pytest.mark.parametrize(
    ("venue", "status", "filters"),
    [
        ("polymarket", "pending", {"status": "pending"}),
        ("PolyMarket", "all", {"status": "all"}),
        ("polymarket", "confirmed", None),
        ("polymarket", None, None),
        ("sxbet", "all", None),
    ],
)
def test_trades_filters_only_for_polymarket_all_or_pending(
    venue: str, status: Optional[str], filters: Optional[Dict[str, str]]
) -> None:
    frame = proto.subscribe_trades_frame(venue, "M1", status)
    assert frame.get("filters") == filters
    assert proto.unsubscribe_trades_frame(venue, "M1") == {
        "op": "unsubscribe",
        "channel": "trades",
        "venue": venue.lower(),
        "marketId": "M1",
    }


@pytest.mark.parametrize("venue", ["kalshi", "Kalshi", "sxbet", "polymarket-mux"])
def test_trades_refuses_pending_where_no_pending_lane_exists(venue: str) -> None:
    # Omitting the filter would make the server serve confirmed trades instead.
    with pytest.raises(PredictefyStreamError) as info:
        proto.subscribe_trades_frame(venue, "M1", "pending")
    assert info.value.code == "NOT_SUPPORTED"
    assert "pending" in str(info.value)


def test_trades_rejects_unknown_status() -> None:
    with pytest.raises(PredictefyStreamError):
        proto.subscribe_trades_frame("polymarket", "M1", "everything")


def test_arbitrage_frame_filters() -> None:
    assert proto.subscribe_arbitrage_frame() == {"op": "subscribeArbitrage"}
    frame = proto.subscribe_arbitrage_frame(True, [" Kalshi", "kalshi", "POLYMARKET"], 0.02)
    assert frame == {
        "op": "subscribeArbitrage",
        "executableOnly": True,
        "venues": ["kalshi", "polymarket"],
        "minEdge": 0.02,
    }
    assert proto.unsubscribe_arbitrage_frame() == {"op": "unsubscribeArbitrage"}


@pytest.mark.parametrize(
    "kwargs",
    [
        {"executable_only": "yes"},
        {"venues": "kalshi"},
        {"venues": ["", "kalshi"]},
        {"venues": [None]},
        {"min_edge": float("nan")},
        {"min_edge": float("inf")},
        {"min_edge": True},
        {"min_edge": "0.1"},
    ],
)
def test_arbitrage_frame_rejects_bad_filters(kwargs: Dict[str, Any]) -> None:
    with pytest.raises(PredictefyStreamError) as info:
        proto.subscribe_arbitrage_frame(**kwargs)
    assert info.value.code == "BAD_MESSAGE"


@pytest.mark.parametrize("bad", [None, "", "   ", 7, ["x"]])
def test_frame_builders_reject_blank_ids(bad: Any) -> None:
    with pytest.raises(PredictefyStreamError):
        proto.subscribe_orderbook_frame("polymarket", bad)
    with pytest.raises(PredictefyStreamError):
        proto.subscribe_orderbook_frame(bad, "M1")
    with pytest.raises(PredictefyStreamError):
        proto.subscribe_feed_ticker_frame("binance", bad)


# ---------- server frame parsing ----------


@pytest.mark.parametrize(
    "raw",
    [
        "",
        "not json",
        "null",
        "[]",
        "[1,2]",
        "1e999",
        '"string"',
        "{}",
        '{"type": "mystery"}',
        '{"type": "auth", "status": "nope"}',
        '{"type": "snapshot"}',
        '{"type": "snapshot", "venue": "", "marketId": "m", "data": {"bids": [], "asks": []}}',
        '{"type": "snapshot", "venue": "p", "marketId": "m", "data": {"bids": [null], "asks": []}}',
        '{"type": "snapshot", "venue": "p", "marketId": "m", "data": {"bids": [{"price": true, "size": 1}], "asks": []}}',
        '{"type": "snapshot", "venue": "p", "marketId": "m", "data": {"bids": [{"price": NaN, "size": 1}], "asks": []}}',
        '{"type": "snapshot", "venue": "p", "marketId": "m", "data": {"bids": [{"price": 1e999, "size": 1}], "asks": []}}',
        '{"type": "snapshot", "venue": "p", "marketId": "m", "data": {"bids": {}, "asks": []}}',
        '{"type": "trade", "venue": "p", "marketId": "m", "data": []}',
        '{"type": "error", "message": "no code"}',
        '{"type": "error", "code": "X", "message": 5}',
        '{"type": "arbitrage", "data": []}',
        '{"type": "subscribed", "channel": "orderbook", "venue": "p"}',
        '{"type": "feedTicker", "feed": "binance", "symbol": "", "data": {}}',
        "[" * 5000 + "]" * 5000,
        b"\xff\xfe\x00",
    ],
)
def test_parse_server_frame_is_total(raw: Any) -> None:
    assert proto.parse_server_frame(raw) is None


def test_parse_auth_ack_and_disclosure() -> None:
    assert isinstance(proto.parse_server_frame('{"type":"auth","status":"ok"}'), proto.AuthOk)
    ack = proto.parse_server_frame(
        json.dumps(
            {
                "type": "subscribed",
                "channel": "trades",
                "venue": "Rain",
                "marketId": "Mkt-1",
                "status": "pending",
                "disclosure": {
                    "provenance": "chain-scan",
                    "latencyMs": 4000,
                    "completeness": "best-effort",
                },
            }
        )
    )
    assert isinstance(ack, proto.Ack) and ack.subscribed
    assert ack.key == ("trades", "rain", "Mkt-1")
    assert ack.status == "pending"
    assert ack.disclosure is not None and ack.disclosure.latency_ms == 4000
    assert ack.disclosure.completeness == "best-effort"
    arb = proto.parse_server_frame('{"type":"subscribed","channel":"arbitrage"}')
    assert isinstance(arb, proto.Ack) and arb.key == ("arbitrage",)
    feed = proto.parse_server_frame(
        '{"type":"unsubscribed","channel":"feedTicker","feed":"Binance","symbol":"BTC/USDT"}'
    )
    assert (
        isinstance(feed, proto.Ack)
        and not feed.subscribed
        and feed.key == ("feedTicker", "binance", "BTC/USDT")
    )


def test_parse_book_frame() -> None:
    frame = proto.parse_server_frame(
        json.dumps(
            {
                "type": "update",
                "venue": "myriad",
                "marketId": "M-9",
                "data": {
                    "bids": [{"price": 0.4, "size": 10}],
                    "asks": [],
                    "timestamp": 5,
                    "synthetic": True,
                },
                "ts": 9,
            }
        )
    )
    assert isinstance(frame, StreamOrderBookEvent)
    assert frame.type == "update" and frame.market_id == "M-9" and frame.ts == 9
    assert frame.book.bids[0].price == 0.4 and frame.book.synthetic is True


def test_parse_trade_frame_keeps_null_price_and_drop_reason() -> None:
    frame = proto.parse_server_frame(
        json.dumps(
            {
                "type": "trade",
                "venue": "polymarket",
                "marketId": "tok-1",
                "data": {"id": "t1", "price": None, "shares": 2},
                "ts": 3,
                "provenance": "mempool",
                "status": "dropped",
                "dropReason": "reverted",
                "seenAt": "2026-12-10T00:00:00Z",
                "blockNumber": 77,
            }
        )
    )
    assert isinstance(frame, StreamTradeEvent)
    assert frame.price is None and frame.trade["id"] == "t1"
    assert (frame.provenance, frame.status, frame.drop_reason) == ("mempool", "dropped", "reverted")
    assert frame.block_number == 77 and frame.seen_at == "2026-12-10T00:00:00Z"
    bogus = proto.parse_server_frame(
        '{"type":"trade","venue":"p","marketId":"m","data":{"price":0.5},"dropReason":"cosmic"}'
    )
    assert isinstance(bogus, StreamTradeEvent)
    assert bogus.price == 0.5 and bogus.drop_reason is None and bogus.status is None


@pytest.mark.parametrize(
    "status", ["bogus", "pending_unknown", "Confirmed", "", None, 42, ["confirmed"], {}]
)
def test_parse_trade_frame_rejects_unknown_status(status: Any) -> None:
    # Dropping only the bad status would make the frame look like a native confirmed trade.
    frame = {"type": "trade", "venue": "p", "marketId": "m", "data": {"price": 0.5}}
    assert isinstance(proto.parse_server_frame(json.dumps(frame)), StreamTradeEvent)
    assert proto.parse_server_frame(json.dumps({**frame, "status": status})) is None


@pytest.mark.parametrize(
    ("frame", "key"),
    [
        ({"channel": "arbitrage"}, ("arbitrage",)),
        (
            {"channel": "feedTicker", "feed": "Binance", "symbol": "BTC/USDT"},
            ("feedTicker", "binance", "BTC/USDT"),
        ),
        (
            {"channel": "orderbook", "venue": "Kalshi", "marketId": "KX"},
            ("orderbook", "kalshi", "KX"),
        ),
        ({"channel": "trades", "venue": "sxbet", "marketId": "M"}, ("trades", "sxbet", "M")),
        ({}, None),
        ({"channel": "orderbook", "venue": "kalshi"}, None),
        ({"channel": "fixture", "fixtureId": "F1"}, None),
    ],
)
def test_error_routing_keys(frame: Dict[str, Any], key: Any) -> None:
    err = proto.parse_server_frame(
        json.dumps({"type": "error", "code": "NOT_SUPPORTED", "message": "m", **frame})
    )
    assert isinstance(err, StreamErrorEvent)
    assert proto.error_key(err) == key


# ---------- arbitrage assembler ----------

ENV = {
    "exchange": "router",
    "computedAt": "2026-12-10T00:00:00Z",
    "publishedAt": "2026-12-10T00:00:01Z",
    "intervalMs": 30000,
    "heartbeatMs": 60000,
    "contracts": 100,
}


def row(cluster: str, **extra: Any) -> Dict[str, Any]:
    return {
        "clusterId": cluster,
        "label": "indicative price discrepancy",
        "executable": False,
        "reasons": ["fee_unverified"],
        "resolutionEquivalence": "unverified",
        "matchScore": 84,
        "matchBand": "scored",
        "matchDifferences": [{"kind": "wording"}],
        **extra,
    }


def snap(
    seq: int,
    rows: List[Dict[str, Any]],
    limit: int,
    part: Optional[Dict[str, int]] = None,
    **env: Any,
) -> Dict[str, Any]:
    frame = {**ENV, "kind": "snapshot", "seq": seq, "limit": limit, "rows": rows, **env}
    if part is not None:
        frame["part"] = part
    return frame


def delta(
    seq: int, upserts: List[Dict[str, Any]], removes: List[str], limit: int, **env: Any
) -> Dict[str, Any]:
    return {
        **ENV,
        "kind": "delta",
        "seq": seq,
        "limit": limit,
        "upserts": upserts,
        "removes": removes,
        "part": {"i": 1, "n": 1},
        **env,
    }


def test_assembler_chunked_snapshot_keeps_rows_verbatim() -> None:
    asm = ArbitrageSurfaceAssembler()
    assert asm.feed(snap(1, [row("a")], 2, {"i": 1, "n": 2}), ts=5) is None
    surface = asm.feed(snap(1, [row("b")], 2, {"i": 2, "n": 2}), ts=6)
    assert surface is not None
    assert surface.seq == 1 and surface.kind == "snapshot" and surface.ts == 6
    assert [r["clusterId"] for r in surface.rows] == ["a", "b"]
    assert surface.rows[0] == row("a")  # label, reasons, matchDifferences survive


def test_assembler_out_of_order_chunks_and_identical_duplicate_part() -> None:
    asm = ArbitrageSurfaceAssembler()
    second = snap(1, [row("b")], 2, {"i": 2, "n": 2})
    assert asm.feed(second) is None
    assert asm.feed(second) is None  # an identical resend is tolerated
    surface = asm.feed(snap(1, [row("a")], 2, {"i": 1, "n": 2}))
    assert surface is not None and [r["clusterId"] for r in surface.rows] == ["a", "b"]


def test_assembler_accepts_unchunked_v2_and_true_legacy_frames() -> None:
    asm = ArbitrageSurfaceAssembler()
    surface = asm.feed(snap(4, [row("a")], 1))  # no part -> {i:1, n:1}
    assert surface is not None and surface.seq == 4
    legacy = asm.feed(
        {**ENV, "limit": 1, "rows": [row("z")], "judge": {"model": "m", "promptHash": "h"}}
    )
    assert legacy is not None and legacy.seq is None and legacy.kind == "snapshot"
    assert legacy.judge == {"model": "m", "promptHash": "h"}
    assert asm.last_seq is None


def test_assembler_rejects_stale_and_non_monotonic_seq() -> None:
    asm = ArbitrageSurfaceAssembler()
    assert asm.feed(snap(5, [row("a")], 1)) is not None
    assert asm.feed(snap(5, [row("b")], 1)) is None
    assert asm.feed(snap(3, [row("b")], 1)) is None
    assert asm.feed(delta(6, [row("c")], ["a"], 1)) is not None


def test_assembler_envelope_mismatch_discards_frame() -> None:
    asm = ArbitrageSurfaceAssembler()
    assert asm.feed(snap(1, [row("a")], 2, {"i": 1, "n": 2})) is None
    assert (
        asm.feed(snap(1, [row("b")], 2, {"i": 2, "n": 2}, computedAt="2026-12-10T00:00:09Z"))
        is None
    )
    assert asm.feed(snap(1, [row("a")], 2, {"i": 2, "n": 3})) is None


def test_assembler_conflicting_duplicate_part_discards_frame() -> None:
    asm = ArbitrageSurfaceAssembler()
    assert asm.feed(snap(1, [row("a")], 2, {"i": 1, "n": 2})) is None
    assert asm.feed(snap(1, [row("x")], 2, {"i": 1, "n": 2})) is None
    assert asm.feed(snap(1, [row("b")], 2, {"i": 2, "n": 2})) is None


def test_assembler_requires_row_count_equal_limit_and_unique_cluster_ids() -> None:
    asm = ArbitrageSurfaceAssembler()
    assert asm.feed(snap(1, [row("a")], 2)) is None
    assert asm.feed(snap(2, [row("a"), row("a")], 2)) is None
    assert asm.feed(snap(3, [row("a"), row("b")], 2)) is not None
    assert asm.feed(delta(4, [row("c"), row("c")], ["a"], 2)) is None
    assert asm.awaiting_snapshot


def test_assembler_delta_apply_and_gap_waits_for_snapshot() -> None:
    asm = ArbitrageSurfaceAssembler()
    assert asm.feed(snap(1, [row("a"), row("b")], 2)) is not None
    upd = asm.feed(delta(2, [row("b", label="arbitrage", executable=True), row("c")], ["a"], 2))
    assert upd is not None and upd.kind == "delta" and upd.seq == 2
    assert {r["clusterId"]: r["label"] for r in upd.rows} == {
        "b": "arbitrage",
        "c": "indicative price discrepancy",
    }
    assert asm.feed(delta(4, [], [], 2)) is None  # gap 2 -> 4
    assert asm.awaiting_snapshot
    assert asm.feed(delta(5, [], [], 2)) is None
    healed = asm.feed(snap(6, [row("x"), row("y")], 2))
    assert healed is not None and not asm.awaiting_snapshot
    assert asm.feed(delta(7, [], ["x"], 1)) is not None


def test_assembler_delta_with_wrong_final_count_waits_for_snapshot() -> None:
    asm = ArbitrageSurfaceAssembler()
    asm.feed(snap(1, [row("a")], 1))
    assert asm.feed(delta(2, [row("b")], [], 1)) is None
    assert asm.awaiting_snapshot


def test_assembler_reset_clears_state() -> None:
    asm = ArbitrageSurfaceAssembler()
    asm.feed(snap(9, [row("a")], 1))
    asm.reset()
    assert asm.last_seq is None
    assert asm.feed(delta(10, [], [], 1)) is None  # deltas need a fresh snapshot
    assert asm.feed(snap(1, [row("a")], 1)) is not None  # sequence may restart


@pytest.mark.parametrize(
    "frame",
    [
        None,
        [],
        {},
        {**ENV, "exchange": "kalshi", "kind": "snapshot", "seq": 1, "limit": 0, "rows": []},
        {**ENV, "kind": "snapshot", "seq": -1, "limit": 0, "rows": []},
        {**ENV, "kind": "snapshot", "seq": 1.5, "limit": 0, "rows": []},
        {**ENV, "kind": "snapshot", "seq": True, "limit": 0, "rows": []},
        {**ENV, "kind": "snapshot", "seq": 1, "limit": -1, "rows": []},
        {**ENV, "kind": "snapshot", "seq": 1, "limit": 1, "rows": [{"clusterId": ""}]},
        {**ENV, "kind": "snapshot", "seq": 1, "limit": 1, "rows": [None]},
        {**ENV, "kind": "snapshot", "seq": 1, "limit": 0, "rows": [], "part": {"i": 2, "n": 1}},
        {**ENV, "kind": "snapshot", "seq": 1, "limit": 0, "rows": [], "part": {"i": 0, "n": 1}},
        {**ENV, "kind": "snapshot", "seq": 1, "limit": 0, "rows": [], "part": None},
        {**ENV, "kind": "delta", "seq": 1, "limit": 0, "upserts": [], "removes": [None]},
        {**ENV, "kind": "mystery", "seq": 1, "limit": 0, "rows": []},
        {**ENV, "limit": 0, "rows": [], "seq": 1},  # malformed v2 must not pass as legacy
        {**ENV, "intervalMs": float("inf"), "kind": "snapshot", "seq": 1, "limit": 0, "rows": []},
        {**ENV, "computedAt": "", "kind": "snapshot", "seq": 1, "limit": 0, "rows": []},
    ],
)
def test_assembler_adversarial_frames_are_ignored(frame: Any) -> None:
    asm = ArbitrageSurfaceAssembler()
    assert asm.feed(frame) is None
    assert asm.last_seq is None


# ---------- R1 review regressions ----------


def test_assembler_same_seq_kind_mismatch_is_corruption_not_a_fresh_frame() -> None:
    asm = ArbitrageSurfaceAssembler()
    assert asm.feed(snap(1, [row("a")], 1)) is not None
    assert asm.feed(snap(2, [row("a"), row("b")], 2, {"i": 1, "n": 2})) is None
    # A delta reusing the pending snapshot's seq must not replace it and get applied.
    assert asm.feed(delta(2, [row("b")], [], 2)) is None
    assert asm.awaiting_snapshot
    assert asm.feed(delta(3, [], [], 2)) is None
    assert asm.feed(snap(4, [row("x")], 1)) is not None and not asm.awaiting_snapshot


HUGE = "9" * 400  # valid JSON integer far past float range (about 1.8e308)


@pytest.mark.parametrize(
    "raw",
    [
        '{"type": "snapshot", "venue": "p", "marketId": "m", "data": {"bids": [{"price": %s, "size": 1}], "asks": []}}'
        % HUGE,
        '{"type": "snapshot", "venue": "p", "marketId": "m", "data": {"bids": [{"price": -%s, "size": 1}], "asks": []}}'
        % HUGE,
    ],
)
def test_parse_server_frame_rejects_out_of_range_integers(raw: str) -> None:
    assert proto.parse_server_frame(raw) is None


def test_out_of_range_integers_never_raise_anywhere_in_parsing() -> None:
    assert proto._num(10**400) is False and proto._num(-(10**400)) is False
    assert proto._num(10**300) is True and proto._num(1.5) is True
    t = proto.parse_server_frame(
        '{"type": "trade", "venue": "p", "marketId": "m", "ts": %s, "blockNumber": %s, '
        '"data": {"id": "t1", "price": %s}}' % (HUGE, HUGE, HUGE)
    )
    assert isinstance(t, StreamTradeEvent)
    assert (t.price, t.block_number, t.ts) == (None, None, 0)
    huge = json.loads(HUGE)
    asm = ArbitrageSurfaceAssembler()
    for field in ("intervalMs", "limit", "seq"):
        assert asm.feed({**snap(1, [row("a")], 1), field: huge}) is None
    assert asm.last_seq is None


def test_iso_seconds_accepts_any_fraction_length() -> None:
    from predictefy._stream_health import iso_seconds

    whole = iso_seconds("2026-12-10T00:00:00Z")
    assert whole is not None
    assert iso_seconds("2026-12-10T00:00:00.5Z") == whole + 0.5
    assert iso_seconds("2026-12-10T00:00:00.500Z") == whole + 0.5
    assert iso_seconds("2026-12-10T00:00:00.123456789Z") == iso_seconds(
        "2026-12-10T00:00:00.123456Z"
    )
    assert iso_seconds("2026-12-10T00:00:00.1234+00:00") is not None
    assert iso_seconds("not a date") is None and iso_seconds(None) is None


def test_surface_rows_are_copies_so_caller_mutation_cannot_corrupt_state() -> None:
    asm = ArbitrageSurfaceAssembler()
    first = asm.feed(snap(1, [row("a"), row("b")], 2))
    assert first is not None
    first.rows[0]["label"] = "arbitrage"
    first.rows[0]["reasons"].append("tampered")
    first.rows[1]["clusterId"] = "zzz"
    upd = asm.feed(delta(2, [row("c")], ["b"], 2))
    assert upd is not None
    assert {r["clusterId"] for r in upd.rows} == {"a", "c"}
    assert upd.rows[0] == row("a")


def test_parse_server_frame_uses_orjson_fast_path_and_stdlib_fallback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: List[Any] = []

    def fake_orjson_loads(raw: Any) -> Any:
        calls.append(raw)
        if isinstance(raw, (str, bytes)) and (
            (isinstance(raw, str) and HUGE in raw) or (isinstance(raw, bytes) and HUGE.encode() in raw)
        ):
            raise ValueError("number is infinity when parsed as double")
        return json.loads(raw)

    monkeypatch.setattr(proto, "_orjson_loads", fake_orjson_loads)
    ok = proto.parse_server_frame('{"type":"auth","status":"ok"}')
    assert isinstance(ok, proto.AuthOk) and len(calls) == 1

    # Huge >64-bit JSON integer fails orjson and falls back transparently to stdlib json.
    trade = proto.parse_server_frame(
        '{"type": "trade", "venue": "p", "marketId": "m", "ts": %s, "blockNumber": %s, '
        '"data": {"id": "t1", "price": %s}}' % (HUGE, HUGE, HUGE)
    )
    assert isinstance(trade, StreamTradeEvent)
    assert (trade.price, trade.block_number, trade.ts) == (None, None, 0)
    assert len(calls) == 2

    # Non-string/bytes input returns None cleanly without raising.
    assert proto.parse_server_frame(None) is None  # type: ignore[arg-type]
    assert proto.parse_server_frame(b"\xff\xfe\x00") is None

    # With _orjson_loads absent, stdlib json.loads handles everything identically.
    monkeypatch.setattr(proto, "_orjson_loads", None)
    assert isinstance(proto.parse_server_frame('{"type":"auth","status":"ok"}'), proto.AuthOk)
    assert proto.parse_server_frame("not json") is None


def test_validated_skips_dict_copy_for_normalized_v2_and_normalizes_variants() -> None:
    normalized = snap(1, [row("a")], 1, {"i": 1, "n": 1})
    assert proto._validated(normalized) is normalized

    unchunked = snap(1, [row("a")], 1)
    res_unchunked = proto._validated(unchunked)
    assert res_unchunked is not None and res_unchunked is not unchunked
    assert res_unchunked["part"] == {"i": 1, "n": 1}
    assert "part" not in unchunked

    float_part = snap(1, [row("a")], 1, {"i": 1.0, "n": 2.0})  # type: ignore[dict-item]
    res_float = proto._validated(float_part)
    assert res_float is not None and res_float is not float_part
    assert res_float["part"] == {"i": 1, "n": 2}
    assert type(res_float["part"]["i"]) is int and type(res_float["part"]["n"]) is int

    extra_part = snap(1, [row("a")], 1, {"i": 1, "n": 1, "extra": 9})
    res_extra = proto._validated(extra_part)
    assert res_extra is not None and res_extra["part"] == {"i": 1, "n": 1}
    assert extra_part["part"] == {"i": 1, "n": 1, "extra": 9}


def test_assembler_rejects_duplicate_cluster_ids_across_chunks_and_bad_rows() -> None:
    asm = ArbitrageSurfaceAssembler()
    assert asm.feed(snap(1, [row("a")], 2, {"i": 1, "n": 2})) is None
    assert asm.feed(snap(1, [row("a")], 2, {"i": 2, "n": 2})) is None
    assert asm.last_seq is None

    # Valid snapshot followed by multi-part delta with duplicate clusterId across upsert parts.
    assert asm.feed(snap(2, [row("a"), row("b")], 2)) is not None
    assert asm.feed(
        {
            **ENV,
            "kind": "delta",
            "seq": 3,
            "limit": 2,
            "upserts": [row("c")],
            "removes": ["a"],
            "part": {"i": 1, "n": 2},
        }
    ) is None
    assert asm.feed(
        {
            **ENV,
            "kind": "delta",
            "seq": 3,
            "limit": 2,
            "upserts": [row("c")],
            "removes": [],
            "part": {"i": 2, "n": 2},
        }
    ) is None
    assert asm.awaiting_snapshot

    # Adversarial row shapes: None, non-dict, blank/non-str clusterId, bool part.
    for bad in (
        snap(4, [None], 1, {"i": 1, "n": 1}),  # type: ignore[list-item]
        snap(4, ["not-a-dict"], 1, {"i": 1, "n": 1}),  # type: ignore[list-item]
        snap(4, [{"clusterId": ""}], 1, {"i": 1, "n": 1}),
        snap(4, [{"clusterId": 123}], 1, {"i": 1, "n": 1}),
        snap(4, [row("a")], 1, {"i": True, "n": 1}),
    ):
        assert proto._validated(bad) is None
