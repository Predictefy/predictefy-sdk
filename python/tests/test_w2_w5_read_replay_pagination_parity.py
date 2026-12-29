"""W2/W5 parity regression tests for read, replay, pagination, sports, and PM scanner paths.

Every test here verifies a concrete behavior where sdks/python must match @predictefy/sdk
and the OpenAPI contract, with mocked transports only (zero network).
"""

from __future__ import annotations

import json
import threading
from pathlib import Path
from typing import Any, Callable

import httpx
import pytest

from helpers import err, make_client, ok
from predictefy import NetworkError, PredictefyError, ValidationError
from predictefy.backtest import NdjsonFileFeed, parse_event
from predictefy.client import (
    _unwrap_book_event_list,
    _unwrap_conditional_list,
    _unwrap_paper_list,
)

TOB = {
    "k": "tob",
    "ts": 1767225600123,
    "bid": 0.41,
    "ask": 0.43,
    "bidSize": 100,
    "askSize": 100,
    "mid": 0.42,
    "last": 0.42,
    "mechanism": "ws-lossless",
}
TRADE = {
    "k": "trade",
    "ts": 1767225600456,
    "tradeId": "tr-1",
    "price": 0.42,
    "size": 10,
    "side": "buy",
    "source": "venue-rest",
    "quality": "ok",
}


def _ndjson(*lines: dict[str, Any]) -> httpx.Response:
    body = "".join(f"{json.dumps(line)}\n" for line in lines)
    return httpx.Response(200, text=body, headers={"content-type": "application/x-ndjson"})


def _pm_scanner_ok(items: list[Any] | None = None) -> httpx.Response:
    rows = [] if items is None else items
    return httpx.Response(
        200,
        json={
            "status": "ok",
            "snapshotGeneratedAtMs": 1_000,
            "snapshotExpiresAtMs": 31_000,
            "total": len(rows),
            "limit": 50,
            "offset": 0,
            "hasMore": False,
            "items": rows,
        },
    )


# ---------------------------------------------------------------------------
# 1. W5/W2: replay_history JSON, cursor, trailing-data, and limit strictness
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("token", ["NaN", "Infinity", "-Infinity"])
def test_replay_history_refuses_non_json_constants(token: str) -> None:
    raw = (
        f'{{"k":"trade","ts":1767225600456,"tradeId":"t1","price":{token},'
        f'"size":1,"side":"buy","source":"venue-rest","quality":"ok"}}\n'
        '{"k":"cursor","next":null,"rows":1}\n'
    )
    client = make_client(lambda _req: httpx.Response(200, text=raw))
    with pytest.raises(NetworkError) as excinfo:
        list(client.replay_history("kalshi", "OUT", kind="trades", since=1, until=2))
    assert excinfo.value.code == "INVALID_RESPONSE"
    assert excinfo.value.retryable is False


@pytest.mark.parametrize(
    "bad_next",
    [
        pytest.param("", id="empty-string"),
        pytest.param("   ", id="blank-string"),
        pytest.param(" cur", id="leading-space"),
        pytest.param("cur ", id="trailing-space"),
        pytest.param("x" * 4097, id="over-max-length"),
        pytest.param(123, id="int"),
        pytest.param(True, id="bool"),
        pytest.param({"secret": "pk_live_never_echo"}, id="dict"),
        pytest.param(["c1"], id="list"),
    ],
)
def test_replay_history_refuses_invalid_cursor_next_without_doubling_rows(bad_next: Any) -> None:
    calls = 0

    def handler(_req: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return _ndjson(TRADE, {"k": "cursor", "next": bad_next, "rows": 1})

    client = make_client(handler)
    with pytest.raises(NetworkError) as excinfo:
        list(client.replay_history("kalshi", "OUT", kind="trades", since=1, until=2))
    assert excinfo.value.code == "INVALID_RESPONSE"
    assert excinfo.value.retryable is False
    assert "pk_live_never_echo" not in excinfo.value.message
    # Must fail on page 1 without issuing a second request that would double page 1 trades.
    assert calls == 1


def test_replay_history_refuses_trailing_data_after_cursor_line() -> None:
    def handler(_req: httpx.Request) -> httpx.Response:
        return _ndjson(TRADE, {"k": "cursor", "next": None, "rows": 1}, TRADE)

    client = make_client(handler)
    with pytest.raises(NetworkError) as excinfo:
        list(client.replay_history("kalshi", "OUT", kind="trades", since=1, until=2))
    assert excinfo.value.code == "INVALID_RESPONSE"
    assert "after replay cursor" in excinfo.value.message


def test_replay_history_refuses_page_exceeding_requested_limit() -> None:
    def handler(_req: httpx.Request) -> httpx.Response:
        return _ndjson(TRADE, TRADE, {"k": "cursor", "next": None, "rows": 2})

    client = make_client(handler)
    with pytest.raises(NetworkError) as excinfo:
        list(client.replay_history("kalshi", "OUT", kind="trades", since=1, until=2, limit=1))
    assert excinfo.value.code == "INVALID_RESPONSE"
    assert "row limit" in excinfo.value.message


@pytest.mark.parametrize("bad_limit", [0, -1, 20_001, True, False, 1.5, "10"])
def test_replay_history_rejects_out_of_range_or_non_int_limit_before_network(bad_limit: Any) -> None:
    calls = 0

    def handler(_req: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return _ndjson({"k": "cursor", "next": None, "rows": 0})

    client = make_client(handler)
    with pytest.raises(ValidationError) as excinfo:
        client.replay_history("kalshi", "OUT", kind="trades", since=1, until=2, limit=bad_limit)
    assert excinfo.value.code == "INVALID_REPLAY_LIMIT"
    assert excinfo.value.status == 400
    assert excinfo.value.retryable is False
    assert calls == 0


def test_replay_history_sends_ndjson_accept_header() -> None:
    seen_accept: list[str] = []

    def handler(req: httpx.Request) -> httpx.Response:
        seen_accept.append(req.headers.get("accept", ""))
        return _ndjson(TRADE, {"k": "cursor", "next": None, "rows": 1})

    client = make_client(handler)
    rows = list(client.replay_history("kalshi", "OUT", kind="trades", since=1, until=2))
    assert rows == [TRADE]
    assert seen_accept == ["application/x-ndjson"]


def test_replay_history_enforces_max_page_cap(monkeypatch: pytest.MonkeyPatch) -> None:
    import predictefy.client as client_mod

    monkeypatch.setattr(client_mod, "_MAX_REPLAY_PAGES", 2)
    page_num = 0

    def handler(_req: httpx.Request) -> httpx.Response:
        nonlocal page_num
        page_num += 1
        return _ndjson(TRADE, {"k": "cursor", "next": f"cur-{page_num}", "rows": 1})

    client = make_client(handler)
    with pytest.raises(NetworkError) as excinfo:
        list(client.replay_history("kalshi", "OUT", kind="trades", since=1, until=2))
    assert excinfo.value.code == "INVALID_RESPONSE"
    assert "page limit" in excinfo.value.message
    assert page_num == 2


# ---------------------------------------------------------------------------
# 2. W2: Strict non-string cursor validation on paper, book-events, conditional, usage
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "unwrap,cursor_key",
    [
        pytest.param(_unwrap_paper_list, "nextCursor", id="paper"),
        pytest.param(_unwrap_book_event_list, "cursor", id="book-events"),
        pytest.param(_unwrap_conditional_list, "nextCursor", id="conditional"),
    ],
)
@pytest.mark.parametrize("bad_cursor", [123, True, {"next": "x"}, ["c1"]])
def test_sibling_list_unwrappers_reject_non_string_cursor(
    unwrap: Callable[[Any], Any], cursor_key: str, bad_cursor: Any
) -> None:
    with pytest.raises(NetworkError) as excinfo:
        unwrap({"success": True, "data": [], "meta": {cursor_key: bad_cursor}})
    assert excinfo.value.code == "INVALID_RESPONSE"
    assert excinfo.value.retryable is False


def test_fetch_usage_ignores_non_string_cursor_and_does_not_skip_empty_top_cursor() -> None:
    responses = iter(
        [
            ok({"balance": 10}, page={"hasMore": True, "nextCursor": "page-c"}, nextCursor=123),
            ok({"balance": 10}, page={"hasMore": False, "nextCursor": "stale-page-c"}, nextCursor=""),
        ]
    )
    client = make_client(lambda _req: next(responses))

    first = client.fetch_usage()
    assert "nextCursor" not in first
    assert first["hasMore"] is True

    second = client.fetch_usage()
    assert second["nextCursor"] == ""


# ---------------------------------------------------------------------------
# 3. W2: fetch_event detailProfile fail-closed acknowledgement
# ---------------------------------------------------------------------------


def test_fetch_event_refuses_unacknowledged_or_unknown_detail_profile() -> None:
    responses = iter(
        [
            ok({"id": "e1"}),
            ok({"id": "e1"}, meta={"detailProfile": "other"}),
            ok({"id": "e1"}, meta={"detailProfile": "polymarket-native-catalog-v1"}),
        ]
    )
    client = make_client(lambda _req: next(responses))

    with pytest.raises(PredictefyError) as missing_ack:
        client.polymarket.fetch_event(
            {"eventId": "e1", "detailProfile": "polymarket-native-catalog-v1"}
        )
    assert missing_ack.value.code == "DETAIL_PROFILE_IGNORED"
    assert missing_ack.value.retryable is False

    with pytest.raises(PredictefyError) as unknown_profile:
        client.polymarket.fetch_event({"eventId": "e1", "detailProfile": "other"})
    assert unknown_profile.value.code == "DETAIL_PROFILE_IGNORED"

    accepted = client.polymarket.fetch_event(
        {"eventId": "e1", "detailProfile": "polymarket-native-catalog-v1"}
    )
    assert accepted == {"id": "e1"}


def test_fetch_event_detail_profile_check_survives_in_flight_param_mutation() -> None:
    params: dict[str, Any] = {"eventId": "e1", "detailProfile": "polymarket-native-catalog-v1"}

    def handler(_req: httpx.Request) -> httpx.Response:
        params.pop("detailProfile")
        return ok({"id": "e1"})

    with pytest.raises(PredictefyError) as excinfo:
        make_client(handler).polymarket.fetch_event(params)
    assert excinfo.value.code == "DETAIL_PROFILE_IGNORED"


# ---------------------------------------------------------------------------
# 4. W2: CSV & empty-list query serialization across read verbs
# ---------------------------------------------------------------------------


def test_matched_verbs_serialize_relations_as_csv_and_preserve_empty_list() -> None:
    calls: list[httpx.Request] = []

    def handler(req: httpx.Request) -> httpx.Response:
        calls.append(req)
        return ok([])

    router = make_client(handler).router
    for method in (
        router.fetch_market_matches,
        router.fetch_matches,
        router.fetch_matched_markets,
        router.fetch_matched_prices,
    ):
        method({"relations": ["identity", "subset"], "venues": ["venue-a", "venue-b"]})
        method({"relations": []})

    assert len(calls) == 8
    for i in range(0, 8, 2):
        assert calls[i].url.params.get_list("relations") == ["identity,subset"]
        assert calls[i].url.params.get_list("venues") == ["venue-a,venue-b"]
        assert calls[i + 1].url.params.get_list("relations") == [""]


def test_fetch_series_serializes_taxonomy_lists_as_csv_and_preserves_empty_lists() -> None:
    calls: list[httpx.Request] = []

    def handler(req: httpx.Request) -> httpx.Response:
        calls.append(req)
        return ok([])

    client = make_client(handler)
    client.router.fetch_series(
        {
            "categories": ["politics", "crypto"],
            "excludeCategories": ["other"],
            "tags": ["fed", "cpi"],
            "excludeTags": ["memes", "ai"],
        }
    )
    client.router.fetch_series({"categories": []})

    params = calls[0].url.params
    assert params.get_list("categories") == ["politics,crypto"]
    assert params.get_list("excludeCategories") == ["other"]
    assert params.get_list("tags") == ["fed,cpi"]
    assert params.get_list("excludeTags") == ["memes,ai"]
    assert calls[1].url.params.get_list("categories") == [""]


def test_fetch_discrepancies_preserves_empty_expand_list() -> None:
    calls: list[httpx.Request] = []

    def handler(req: httpx.Request) -> httpx.Response:
        calls.append(req)
        return ok([])

    make_client(handler).fetch_discrepancies(expand=[])
    assert "expand" in calls[0].url.params
    assert calls[0].url.params["expand"] == ""


def test_fetch_movers_preserves_empty_venues_list() -> None:
    calls: list[httpx.Request] = []

    def handler(req: httpx.Request) -> httpx.Response:
        calls.append(req)
        return ok([])

    make_client(handler).router.fetch_movers({"venues": []})
    assert "venues" in calls[0].url.params
    assert calls[0].url.params["venues"] == ""


def test_matched_clusters_extract_anchor_from_market_or_event_object() -> None:
    calls: list[httpx.Request] = []

    def handler(req: httpx.Request) -> httpx.Response:
        calls.append(req)
        return ok([])

    router = make_client(handler).router
    market = {"marketId": "m-1", "sourceExchange": "venue-a", "slug": "mkt-slug", "outcomes": []}
    event = {"id": "e-1", "sourceExchange": "venue-b", "slug": "evt-slug", "markets": []}

    router.fetch_matched_market_clusters({"market": market, "limit": 5})  # type: ignore[arg-type]
    router.fetch_matched_market_clusters(market)  # type: ignore[arg-type]
    router.fetch_matched_event_clusters({"event": event, "limit": 5})
    router.fetch_matched_event_clusters(event)

    assert dict(calls[0].url.params) == {"limit": "5", "marketId": "venue-a:m-1"}
    assert dict(calls[1].url.params) == {"marketId": "venue-a:m-1"}
    assert dict(calls[2].url.params) == {"limit": "5", "eventId": "venue-b:e-1"}
    assert dict(calls[3].url.params) == {"eventId": "venue-b:e-1"}


# ---------------------------------------------------------------------------
# 5. W2: Sports catalog limit parameter & 1..200 validation
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "method_name,path",
    [
        ("fetch_sports_competitions", "/v1/sports/competitions"),
        ("fetch_sports_teams", "/v1/sports/teams"),
    ],
)
def test_sports_catalog_methods_forward_valid_limit_and_reject_invalid_before_network(
    method_name: str, path: str
) -> None:
    calls: list[httpx.Request] = []

    def handler(req: httpx.Request) -> httpx.Response:
        calls.append(req)
        return ok([])

    client = make_client(handler)
    method = getattr(client, method_name)

    method(sport="soccer", limit=25)
    assert len(calls) == 1
    assert calls[0].url.path == path
    assert dict(calls[0].url.params) == {"sport": "soccer", "limit": "25"}

    for bad_limit in (0, -1, 201, True, False, 1.5, "10"):
        with pytest.raises(ValidationError) as excinfo:
            method(limit=bad_limit)
        assert excinfo.value.status == 400
        assert excinfo.value.code == "VALIDATION_ERROR"
        assert excinfo.value.retryable is False
    assert len(calls) == 1


# ---------------------------------------------------------------------------
# 6. W2: PM scanner query encoding & dropped-GET connection retries
# ---------------------------------------------------------------------------


def test_pm_scanner_query_encodes_percent_and_tilde_identically_to_ts() -> None:
    calls: list[httpx.Request] = []

    def handler(req: httpx.Request) -> httpx.Response:
        calls.append(req)
        return _pm_scanner_ok([])

    make_client(handler).fetch_pm_scanner_best_odds(
        fixture_id="a%2Fb~c", selection_key="sel%2F1~x"
    )
    assert calls[0].url.query == b"fixtureId=a%252Fb%7Ec&selectionKey=sel%252F1%7Ex"


def test_pm_scanner_retries_dropped_get_connection_twice_and_separately_from_429() -> None:
    slept: list[int] = []
    events = iter(
        [
            httpx.ReadError("reset-1"),
            err(429, "RATE_LIMITED", retryable=True, headers={"retry-after": "1"}),
            httpx.ConnectError("reset-2"),
            httpx.RemoteProtocolError("reset-3"),
            _pm_scanner_ok([]),
        ]
    )
    calls = 0

    def handler(_req: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        item = next(events)
        if isinstance(item, Exception):
            raise item
        return item

    page = make_client(handler, sleep=slept.append).fetch_pm_scanner_arbitrage()
    assert page["status"] == "ok"
    assert calls == 5
    assert slept == [250, 1000, 250, 750]


def test_pm_scanner_does_not_retry_timeout_or_mid_body_drop() -> None:
    class _MidBodyDrop(httpx.SyncByteStream):
        def __iter__(self):
            yield b'{"status":"ok",'
            raise httpx.ReadError("mid-body")

    for item, code in (
        (httpx.ReadTimeout("slow"), "REQUEST_TIMEOUT"),
        (httpx.Response(200, stream=_MidBodyDrop()), "NETWORK_ERROR"),
    ):
        calls = 0

        def handler(_req: httpx.Request, current: Any = item) -> httpx.Response:
            nonlocal calls
            calls += 1
            if isinstance(current, Exception):
                raise current
            return current

        with pytest.raises(NetworkError) as excinfo:
            make_client(handler).fetch_pm_scanner_arbitrage()
        assert excinfo.value.code == code
        assert calls == 1


# ---------------------------------------------------------------------------
# 7. W2: Optional params parity for fetch_leaderboard and fetch_top_traders
# ---------------------------------------------------------------------------


def test_fetch_leaderboard_and_fetch_top_traders_accept_omitted_params() -> None:
    calls: list[httpx.Request] = []

    def handler(req: httpx.Request) -> httpx.Response:
        calls.append(req)
        return ok([])

    client = make_client(handler)
    assert list(client.polymarket.fetch_leaderboard()) == []
    assert list(client.fetch_top_traders()) == []

    assert calls[0].url.path == "/v1/traders/polymarket/leaderboard"
    assert calls[0].url.query == b""
    assert calls[1].url.path == "/v1/traders/leaderboard"
    assert dict(calls[1].url.params) == {"by": "score"}


# ---------------------------------------------------------------------------
# 8. W5: Offline NdjsonFileFeed and parse_event refuse NaN / Infinity
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("token", ["NaN", "Infinity", "-Infinity"])
def test_ndjson_file_feed_refuses_non_json_constants(tmp_path: Path, token: str) -> None:
    bad_file = tmp_path / "trades.ndjson"
    bad_file.write_text(
        f'{{"k":"trade","ts":1767225600456,"tradeId":"t1","price":{token},'
        f'"size":1,"side":"buy","source":"venue-rest","quality":"ok"}}\n',
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="not JSON"):
        list(NdjsonFileFeed(bad_file))


@pytest.mark.parametrize("bad_num", [float("nan"), float("inf"), float("-inf")])
def test_parse_event_refuses_non_finite_numerics(bad_num: float) -> None:
    with pytest.raises(ValueError, match="finite"):
        parse_event({**TRADE, "price": bad_num})
    with pytest.raises(ValueError, match="finite"):
        parse_event({**TOB, "bid": bad_num})
    with pytest.raises(ValueError, match="finite"):
        parse_event({**TRADE, "ts": bad_num})


# ---------------------------------------------------------------------------
# 9. Concurrency / interleaving self-check on shared client hot paths
# ---------------------------------------------------------------------------


def test_concurrent_pm_scanner_and_replay_reads_keep_isolated_retry_and_cursor_state() -> None:
    workers = 6
    lock = threading.Lock()
    barrier = threading.Barrier(workers, timeout=10)
    scanner_attempts: dict[str, int] = {}

    def handler(req: httpx.Request) -> httpx.Response:
        if req.url.path == "/v1/pm-scanner/best-odds":
            fixture = req.url.params["fixtureId"]
            with lock:
                scanner_attempts[fixture] = attempt = scanner_attempts.get(fixture, 0) + 1
            if attempt == 1:
                barrier.wait()
            if attempt < 3:
                raise httpx.ReadError("transient reset")
            return _pm_scanner_ok([])
        if req.url.path == "/v1/history/replay":
            outcome = req.url.params["outcomeId"]
            cursor = req.url.params.get("cursor")
            if cursor is None:
                return _ndjson(
                    {**TRADE, "tradeId": f"{outcome}-1"},
                    {"k": "cursor", "next": f"{outcome}-cur", "rows": 1},
                )
            return _ndjson(
                {**TRADE, "tradeId": f"{outcome}-2"},
                {"k": "cursor", "next": None, "rows": 1},
            )
        raise AssertionError(f"unexpected path {req.url.path}")

    client = make_client(handler, sleep=lambda _ms: None)
    scanner_results: dict[str, str] = {}
    replay_results: dict[str, list[str]] = {}
    errors: list[BaseException] = []

    def run_worker(idx: int) -> None:
        fixture = f"fx-{idx}"
        outcome = f"out-{idx}"
        try:
            page = client.fetch_pm_scanner_best_odds(fixture_id=fixture)
            scanner_results[fixture] = page["status"]
            rows = list(
                client.replay_history("kalshi", outcome, kind="trades", since=1, until=2, limit=1)
            )
            replay_results[outcome] = [r["tradeId"] for r in rows]
        except BaseException as exc:  # pragma: no cover
            errors.append(exc)

    threads = [threading.Thread(target=run_worker, args=(i,)) for i in range(workers)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=20)

    assert errors == []
    assert scanner_results == {f"fx-{i}": "ok" for i in range(workers)}
    assert scanner_attempts == {f"fx-{i}": 3 for i in range(workers)}
    assert replay_results == {f"out-{i}": [f"out-{i}-1", f"out-{i}-2"] for i in range(workers)}
