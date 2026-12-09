"""NDJSON streaming, replay paging, and the kind merge — all served by MockTransport."""

from __future__ import annotations

import json
from functools import wraps
from inspect import signature
from pathlib import Path
from typing import Any, Iterator, get_type_hints

import httpx
import pytest

from helpers import err, make_client
from predictefy import NetworkError, PredictefyError, RateLimitError, ValidationError
from predictefy.backtest import (
    CandleEvent,
    NdjsonFileFeed,
    ReplayFeed,
    TobEvent,
    TradeEvent,
    availability_ts,
    parse_event,
)
from predictefy.backtest.feed import MarketScopedReplayClient, ReplayClient
from predictefy.client import ReplayKind

TOB = {
    "k": "tob",
    "ts": 1767225600123,
    "bid": 0.41,
    "ask": 0.43,
    "bidSize": 120,
    "askSize": 80,
    "mid": 0.42,
    "last": 0.42,
    "mechanism": "ws-lossless",
}
TRADE = {
    "k": "trade",
    "ts": 1767225600456,
    "tradeId": "0xabc:1",
    "price": 0.42,
    "size": 25,
    "side": "buy",
    "source": "venue-rest",
    "quality": "ok",
}
CANDLE = {
    "k": "candle",
    "ts": 1767225600000,
    "resolution": "1m",
    "open": 0.41,
    "high": 0.44,
    "low": 0.40,
    "close": 0.43,
    "volume": 128400,
    "source": "official",
    "sourceType": "true-candle",
    "quality": "ok",
    "isTrueCandle": True,
}


def ndjson(*rows: dict[str, Any]) -> httpx.Response:
    """One replay page: rows then the cursor line, newline-terminated."""
    body = "".join(f"{json.dumps(row)}\n" for row in rows)
    return httpx.Response(200, text=body, headers={"content-type": "application/x-ndjson"})


def page(rows: list[dict[str, Any]], next_cursor: str | None) -> httpx.Response:
    return ndjson(*rows, {"k": "cursor", "next": next_cursor, "rows": len(rows)})


# Static checkers must accept this assignment; importing the module makes no requests.
with make_client(lambda request: page([], None)) as sdk_replay_client:
    scoped_replay_client: MarketScopedReplayClient = sdk_replay_client


# -- parse_event / availability -------------------------------------------------


def test_parse_event_maps_camel_case_row_fields() -> None:
    tob = parse_event(TOB)
    assert isinstance(tob, TobEvent)
    assert (tob.bid_size, tob.ask_size, tob.mechanism) == (120.0, 80.0, "ws-lossless")

    trade = parse_event(TRADE)
    assert isinstance(trade, TradeEvent)
    assert trade.trade_id == "0xabc:1"

    candle = parse_event(CANDLE)
    assert isinstance(candle, CandleEvent)
    assert (candle.source_type, candle.is_true_candle) == ("true-candle", True)


def test_parse_event_is_strict() -> None:
    with pytest.raises(ValueError):
        parse_event({"k": "nope", "ts": 1})
    with pytest.raises(ValueError):
        parse_event({"k": "tob"})  # no ts
    with pytest.raises(ValueError):
        parse_event({**CANDLE, "resolution": "3m"})  # unknown bar length
    with pytest.raises(ValueError):
        parse_event({**CANDLE, "isTrueCandle": "yes"})


def test_nullable_numerics_survive_as_none() -> None:
    tob = parse_event({**TOB, "bid": None, "bidSize": None})
    assert tob.bid is None and tob.bid_size is None


def test_candle_availability_is_the_bar_close() -> None:
    # The whole no-look-ahead property in one assertion: a 1m bar stamped at its open
    # is not knowable until 60_000 ms later.
    assert availability_ts(parse_event(CANDLE)) == CANDLE["ts"] + 60_000
    assert availability_ts(parse_event(TOB)) == TOB["ts"]


def test_a_degraded_candle_is_flagged_either_way() -> None:
    assert parse_event(CANDLE).degraded is False
    assert parse_event({**CANDLE, "isTrueCandle": False}).degraded is True
    assert parse_event({**CANDLE, "quality": "partial"}).degraded is True


# -- client.replay_history: paging, errors --------------------------------------


def test_replay_history_pages_until_the_cursor_is_null() -> None:
    seen: list[dict[str, str]] = []
    first = {**TOB, "ts": 1}
    second = {**TOB, "ts": 2}

    def handler(request: httpx.Request) -> httpx.Response:
        params = dict(request.url.params)
        seen.append(params)
        assert request.url.path == "/v1/history/replay"
        if "cursor" not in params:
            return page([first], "CUR1")
        return page([second], None)

    client = make_client(handler)
    rows = list(
        client.replay_history("kalshi", "OUT", kind="tob", since=1000, until=2000, limit=1)
    )

    assert [r["ts"] for r in rows] == [1, 2]
    assert len(seen) == 2
    assert seen[0] == {
        "venue": "kalshi",
        "outcomeId": "OUT",
        "kind": "tob",
        "since": "1000",
        "until": "2000",
        "limit": "1",
    }
    # Strict paging: page two carries EXACTLY the cursor page one handed back.
    assert seen[1]["cursor"] == "CUR1"


def test_replay_history_sends_resolution_only_when_given() -> None:
    seen: dict[str, Any] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen.update(dict(request.url.params))
        return page([CANDLE], None)

    client = make_client(handler)
    list(
        make_client(handler).replay_history(
            "kalshi", "OUT", kind="candles", since=1, until=2, resolution="1m"
        )
    )
    assert seen["resolution"] == "1m"
    assert seen["kind"] == "candles"


def test_replay_history_is_lazy() -> None:
    """Nothing is requested until the generator is advanced (page-per-debit matters)."""
    calls = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        return page([TOB], None)

    rows = make_client(handler).replay_history("kalshi", "OUT", kind="tob", since=1, until=2)
    assert calls["n"] == 0
    next(rows)
    assert calls["n"] == 1


def test_replay_history_rejects_a_malformed_line() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, text='{"k":"tob","ts":1,"bid":0.4\nnot-json\n')

    with pytest.raises(NetworkError) as excinfo:
        list(make_client(handler).replay_history("kalshi", "OUT", kind="tob", since=1, until=2))
    assert excinfo.value.code == "INVALID_RESPONSE"


def test_replay_history_rejects_a_page_with_no_cursor_line() -> None:
    # A body that stops mid-flight must never be mistaken for the end of the window.
    def handler(request: httpx.Request) -> httpx.Response:
        return ndjson(TOB, TOB)

    with pytest.raises(NetworkError) as excinfo:
        list(make_client(handler).replay_history("kalshi", "OUT", kind="tob", since=1, until=2))
    assert "cursor line" in excinfo.value.message


def test_replay_history_aborts_on_an_echoed_cursor() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return page([TOB], "SAME")

    rows = make_client(handler).replay_history("kalshi", "OUT", kind="tob", since=1, until=2)
    with pytest.raises(PredictefyError) as excinfo:
        list(rows)
    assert excinfo.value.code == "CURSOR_LOOP"


def test_replay_history_raises_the_typed_error_from_the_envelope() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return err(400, "VALIDATION_ERROR", "kind must be tob, trades, or candles")

    with pytest.raises(ValidationError) as excinfo:
        list(make_client(handler).replay_history("kalshi", "OUT", kind="tob", since=1, until=2))
    assert excinfo.value.code == "VALIDATION_ERROR"


def test_stream_lines_retries_a_429_exactly_once() -> None:
    calls = {"n": 0}
    slept: list[int] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        if calls["n"] == 1:
            return err(429, "RATE_LIMITED", retryable=True, headers={"retry-after": "0"})
        return page([TOB], None)

    client = make_client(handler, sleep=lambda ms: slept.append(ms))
    rows = list(client.replay_history("kalshi", "OUT", kind="tob", since=1, until=2))
    assert (calls["n"], slept, len(rows)) == (2, [0], 1)


def test_stream_lines_gives_up_after_one_retry() -> None:
    calls = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        return err(429, "RATE_LIMITED", retryable=True, headers={"retry-after": "1"})

    client = make_client(handler)
    with pytest.raises(RateLimitError) as excinfo:
        list(make_client(handler, sleep=lambda ms: None).replay_history(
            "kalshi", "OUT", kind="tob", since=1, until=2
        ))
    assert excinfo.value.retry_after_ms == 1000
    assert client is not None


# -- ReplayFeed: the kind merge -------------------------------------------------


@pytest.mark.parametrize(
    "method", [MarketScopedReplayClient.replay_history, ReplayFeed._rows],
    ids=["scoped-client", "feed"],
)
def test_replay_kind_annotations_match_sdk_literal(method: Any) -> None:
    assert get_type_hints(scoped_replay_client.replay_history)["kind"] == ReplayKind
    assert get_type_hints(method)["kind"] == ReplayKind


def test_replay_feed_threads_market_id_to_every_kind_and_page() -> None:
    seen: list[dict[str, str]] = []
    pages = {
        kind: iter([page([row], "CUR1"), page([row], None)])
        for kind, row in [("tob", TOB), ("trades", TRADE), ("candles", CANDLE)]
    }

    def handler(request: httpx.Request) -> httpx.Response:
        params = dict(request.url.params)
        seen.append(params)
        return next(pages[params["kind"]])

    client: MarketScopedReplayClient = make_client(handler)
    assert isinstance(client, ReplayClient)
    assert isinstance(client, MarketScopedReplayClient)
    feed = ReplayFeed(
        client, "myriad", "0", 0, 1_767_225_660_001,
        market_id="ob:56:mkt1", kinds=("tob", "trades", "candles"),
        resolution="1m", page_rows=1,
    )

    assert [ev.k for ev in feed] == ["tob", "tob", "trade", "trade", "candle", "candle"]
    assert sorted((p["kind"], p["marketId"], p.get("cursor", "")) for p in seen) == [
        ("candles", "ob:56:mkt1", ""),
        ("candles", "ob:56:mkt1", "CUR1"),
        ("tob", "ob:56:mkt1", ""),
        ("tob", "ob:56:mkt1", "CUR1"),
        ("trades", "ob:56:mkt1", ""),
        ("trades", "ob:56:mkt1", "CUR1"),
    ]


@pytest.mark.parametrize("kwargs", [{}, {"market_id": None}], ids=["omitted", "none"])
def test_omitted_market_id_preserves_replay_feed_query_bytes(kwargs: dict[str, Any]) -> None:
    seen: list[bytes] = []
    pages = iter([page([TOB], "CUR1"), page([TOB], None)])

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request.url.query)
        return next(pages)

    feed = ReplayFeed(make_client(handler), "kalshi", "OUT", 1, 2, kinds=("tob",), **kwargs)
    assert len(list(feed)) == 2
    assert seen == [
        b"venue=kalshi&outcomeId=OUT&kind=tob&since=1&until=2&limit=5000",
        b"venue=kalshi&outcomeId=OUT&kind=tob&since=1&until=2&limit=5000&cursor=CUR1",
    ]


class ExistingReplayClient:
    def replay_history(
        self,
        venue: str,
        outcome_id: str,
        *,
        kind: str,
        since: Any,
        until: Any,
        resolution: str | None = None,
        limit: int = 5_000,
        cursor: str | None = None,
    ) -> Iterator[dict[str, Any]]:
        yield TOB


@pytest.mark.parametrize("kwargs", [{}, {"market_id": None}], ids=["omitted", "none"])
def test_omitted_market_id_preserves_existing_replay_client_signature(kwargs: dict[str, Any]) -> None:
    client: ReplayClient = ExistingReplayClient()
    # Runtime protocols check names only; also exercise every declared keyword default.
    call = signature(ReplayClient.replay_history).bind(
        client, "kalshi", "OUT", kind="tob", since=1, until=2,
    )
    call.apply_defaults()
    assert list(ExistingReplayClient.replay_history(*call.args, **call.kwargs)) == [TOB]
    assert isinstance(client, ReplayClient)
    feed = ReplayFeed(client, "kalshi", "OUT", 1, 2, kinds=("tob",), **kwargs)
    assert [ev.ts for ev in feed] == [TOB["ts"]]


def test_replay_feed_rejects_market_id_with_legacy_client_at_construction() -> None:
    with pytest.raises(TypeError, match=r"replay_history.*market_id.*keyword"):
        ReplayFeed(ExistingReplayClient(), "myriad", "0", 1, 2, market_id="ob:56:mkt1")


def test_replay_feed_accepts_market_id_through_keyword_arguments() -> None:
    class KeywordReplayClient:
        def replay_history(self, venue: str, outcome_id: str, **kwargs: Any) -> Iterator[dict[str, Any]]:
            assert kwargs["market_id"] == "ob:56:mkt1"
            yield TOB

    feed = ReplayFeed(
        KeywordReplayClient(), "myriad", "0", 1, 2, market_id="ob:56:mkt1", kinds=("tob",),
    )
    assert [ev.ts for ev in feed] == [TOB["ts"]]


def test_replay_feed_accepts_market_id_through_wrapped_keyword_arguments() -> None:
    class WrappedReplayClient:
        @wraps(ExistingReplayClient.replay_history)
        def replay_history(self, venue: str, outcome_id: str, **kwargs: Any) -> Iterator[dict[str, Any]]:
            assert kwargs["market_id"] == "ob:56:mkt1"
            yield TOB

    feed = ReplayFeed(
        WrappedReplayClient(), "myriad", "0", 1, 2, market_id="ob:56:mkt1", kinds=("tob",),
    )
    assert [ev.ts for ev in feed] == [TOB["ts"]]


def test_replay_feed_accepts_market_id_through_wrapped_explicit_selector() -> None:
    class WrappedReplayClient:
        @wraps(ExistingReplayClient.replay_history)
        def replay_history(
            self, venue: str, outcome_id: str, *, market_id: str | None = None, **kwargs: Any,
        ) -> Iterator[dict[str, Any]]:
            assert market_id == "ob:56:mkt1"
            yield TOB

    feed = ReplayFeed(
        WrappedReplayClient(), "myriad", "0", 1, 2, market_id="ob:56:mkt1", kinds=("tob",),
    )
    assert [ev.ts for ev in feed] == [TOB["ts"]]


def test_replay_feed_merges_kinds_by_availability() -> None:
    """A 1m candle opening at T sorts AFTER a tick at T+30s: it closes later."""
    base = 1_767_225_600_000
    tob_rows = [{**TOB, "ts": base + 30_000}, {**TOB, "ts": base + 90_000}]
    candle_rows = [{**CANDLE, "ts": base}]  # available at base + 60_000

    def handler(request: httpx.Request) -> httpx.Response:
        kind = dict(request.url.params)["kind"]
        return page(tob_rows if kind == "tob" else candle_rows, None)

    client = make_client(handler)
    feed = ReplayFeed(
        client, "kalshi", "OUT", base, base + 120_000, kinds=("tob", "candles"), resolution="1m"
    )
    got = [(ev.k, availability_ts(ev)) for ev in feed]
    assert got == [
        ("tob", base + 30_000),
        ("candle", base + 60_000),
        ("tob", base + 90_000),
    ]


def test_replay_feed_breaks_ties_book_first_then_trade() -> None:
    at = 1_767_225_600_000

    def handler(request: httpx.Request) -> httpx.Response:
        kind = dict(request.url.params)["kind"]
        row = {**TOB, "ts": at} if kind == "tob" else {**TRADE, "ts": at}
        return page([row], None)

    feed = ReplayFeed(make_client(handler), "kalshi", "OUT", 0, at + 1)
    assert [ev.k for ev in feed] == ["tob", "trade"]


def test_replay_feed_pages_each_kind_independently() -> None:
    requests: list[tuple[str, str | None]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        params = dict(request.url.params)
        requests.append((params["kind"], params.get("cursor")))
        if params["kind"] == "tob" and "cursor" not in params:
            return page([{**TOB, "ts": 1}], "TOB2")
        if params["kind"] == "tob":
            return page([{**TOB, "ts": 3}], None)
        return page([{**TRADE, "ts": 2}], None)

    feed = ReplayFeed(make_client(handler), "kalshi", "OUT", 0, 10)
    assert [ev.ts for ev in feed] == [1, 2, 3]
    assert ("tob", "TOB2") in requests


def test_replay_feed_rejects_an_unparsable_row() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return page([{"k": "tob", "ts": "not-a-number"}], None)

    feed = ReplayFeed(make_client(handler), "kalshi", "OUT", 0, 10, kinds=("tob",))
    with pytest.raises(NetworkError) as excinfo:
        list(feed)
    assert excinfo.value.code == "INVALID_RESPONSE"


def test_replay_feed_rejects_a_row_of_the_wrong_kind() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return page([TRADE], None)  # asked for tob

    feed = ReplayFeed(make_client(handler), "kalshi", "OUT", 0, 10, kinds=("tob",))
    with pytest.raises(NetworkError) as excinfo:
        list(feed)
    assert "returned a 'trade' row" in excinfo.value.message


def test_replay_feed_requires_a_resolution_for_candles() -> None:
    with pytest.raises(ValueError):
        ReplayFeed(make_client(lambda r: page([], None)), "kalshi", "OUT", 0, 1, kinds=("candles",))
    with pytest.raises(ValueError):
        ReplayFeed(make_client(lambda r: page([], None)), "kalshi", "OUT", 0, 1, kinds=("books",))


# -- NdjsonFileFeed -------------------------------------------------------------


def write_page(path: Path, rows: list[dict[str, Any]]) -> Path:
    lines = [*rows, {"k": "cursor", "next": None, "rows": len(rows)}]
    path.write_text("".join(f"{json.dumps(r)}\n" for r in lines), encoding="utf-8")
    return path


def test_ndjson_file_feed_merges_saved_pages(tmp_path: Path) -> None:
    base = 1_767_225_600_000
    tob_file = write_page(tmp_path / "tob.ndjson", [{**TOB, "ts": base + 30_000}])
    candle_file = write_page(tmp_path / "candles.ndjson", [{**CANDLE, "ts": base}])

    feed = NdjsonFileFeed([tob_file, candle_file])
    assert [ev.k for ev in feed] == ["tob", "candle"]
    # Re-iterable: a saved feed replays identically, which is what determinism needs.
    assert [ev.k for ev in feed] == ["tob", "candle"]


def test_ndjson_file_feed_rejects_an_out_of_order_file(tmp_path: Path) -> None:
    path = write_page(tmp_path / "mixed.ndjson", [{**TOB, "ts": 5000}, {**TOB, "ts": 4000}])
    with pytest.raises(ValueError) as excinfo:
        list(NdjsonFileFeed(path))
    assert "availability went backwards" in str(excinfo.value)


def test_ndjson_file_feed_accepts_a_single_path(tmp_path: Path) -> None:
    path = write_page(tmp_path / "one.ndjson", [TOB, TRADE])
    assert [ev.k for ev in NdjsonFileFeed(str(path))] == ["tob", "trade"]
