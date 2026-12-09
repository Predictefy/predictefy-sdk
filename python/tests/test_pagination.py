"""iterate_markets follows nextCursor across pages and stops; the loop guard fires.

2026-10-05: The walk also refuses a page from a server that ignored the close bounds.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

import httpx
import pytest

from helpers import make_client, ok
from predictefy import PredictefyError


# 2026-10-05: Cursor walks must retain close bounds and their explicit timezone offsets.
# Each page's markets carry a resolutionDate inside the window (`served`), as a
# bounds-aware server's do; the SDK refuses a page that proves the bounds were ignored.
@pytest.mark.parametrize(
    "bounds,expected,served",
    [
        pytest.param(
            {"closeAfter": "2026-10-05T00:00:00Z"},
            {"closeAfter": "2026-10-05T00:00:00Z"},
            "2026-10-05T12:00:00.000Z",
            id="after-only",
        ),
        pytest.param(
            {"closeBefore": "2026-10-06T00:00:00Z"},
            {"closeBefore": "2026-10-06T00:00:00Z"},
            "2026-10-05T12:00:00.000Z",
            id="before-only",
        ),
        # 2026-10-05: closeAfter=0 is a value the server refuses (epoch seconds guard), so a 200
        # page under it now always refuses; both bounds here are real epoch milliseconds.
        pytest.param(
            {"closeAfter": 1600000000000, "closeBefore": 1700000000123},
            {"closeAfter": "1600000000000", "closeBefore": "1700000000123"},
            "2023-11-14T22:13:20.122Z",
            id="epoch-milliseconds",
        ),
        pytest.param(
            {
                "closeAfter": datetime(2026, 10, 5, 1, tzinfo=timezone(timedelta(hours=1))),
                "closeBefore": datetime(2026, 10, 6, tzinfo=timezone.utc),
            },
            {
                "closeAfter": "2026-10-05T01:00:00+01:00",
                "closeBefore": "2026-10-06T00:00:00+00:00",
            },
            "2026-10-05T12:00:00.000Z",
            id="aware-datetimes",
        ),
        pytest.param({}, {}, None, id="omitted"),
    ],
)
def test_iterate_markets_preserves_close_filters(bounds, expected, served) -> None:
    calls: list[dict[str, str]] = []
    # 2026-10-10: Each bounded page carries a literal canonical echo.
    canonical = {
        "2026-10-05T00:00:00Z": "2026-10-05T00:00:00.000Z",
        "2026-10-06T00:00:00Z": "2026-10-06T00:00:00.000Z",
        "1600000000000": "2020-09-13T12:26:40.000Z",
        "1700000000123": "2023-11-14T22:13:20.123Z",
        "2026-10-05T01:00:00+01:00": "2026-10-05T00:00:00.000Z",
        "2026-10-06T00:00:00+00:00": "2026-10-06T00:00:00.000Z",
    }
    extra = {"meta": {name: canonical[value] for name, value in expected.items()}} if expected else {}

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/api/router/fetchMarkets"
        calls.append(dict(request.url.params))
        if len(calls) == 1:
            return ok([{"marketId": "m1", "resolutionDate": served}], nextCursor="c1", **extra)
        return ok([{"marketId": "m2", "resolutionDate": served}], **extra)

    params = {**bounds, "limit": 2}
    markets = list(make_client(handler).router.iterate_markets(params))
    assert [market["marketId"] for market in markets] == ["m1", "m2"]
    assert calls == [
        {**expected, "limit": "2", "snapshotTTL": "0"},
        {**expected, "limit": "2", "snapshotTTL": "0", "cursor": "c1"},
    ]
    assert params == {**bounds, "limit": 2}


# 2026-10-05: Cursor walks must reject naive close bounds before fetching the first page.
@pytest.mark.parametrize("venue", ["polymarket", "router"])
@pytest.mark.parametrize("bound", ["closeAfter", "closeBefore"])
def test_iterate_markets_refuses_naive_close_filters(venue, bound) -> None:
    calls: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        return ok([])

    value = datetime(2026, 10, 5)
    params = {bound: value, "limit": 2}
    with pytest.raises(ValueError, match=rf"{bound}.*timezone-aware"):
        list(getattr(make_client(handler), venue).iterate_markets(params))
    assert calls == []
    assert params == {bound: value, "limit": 2}


# 2026-10-05: The walk inherits fetch_markets' CLOSE_BOUNDS_IGNORED refusal on its first bad page.
@pytest.mark.parametrize("venue", ["polymarket", "router"])
@pytest.mark.parametrize(
    "bad_date",
    [
        pytest.param(None, id="undated"),
        pytest.param("2026-10-06T00:00:00.000Z", id="equal-to-before"),
    ],
)
def test_iterate_markets_refuses_the_first_ignored_page(venue, bad_date) -> None:
    # 2026-10-10: Valid echoes keep the second page's row as the refusal cause.
    meta = {"closeAfter": "2026-10-05T00:00:00.000Z", "closeBefore": "2026-10-06T00:00:00.000Z"}
    pages = [
        ok([{"marketId": "m1", "resolutionDate": "2026-10-05T12:00:00.000Z"}], nextCursor="c1", meta=meta),
        ok([{"marketId": "m2", "resolutionDate": bad_date}], nextCursor="c2", meta=meta),
        ok([{"marketId": "m3", "resolutionDate": "2026-10-05T12:00:00.000Z"}], meta=meta),
    ]
    calls: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        return pages[len(calls) - 1]

    seen: list[str] = []
    bounds = {"closeAfter": "2026-10-05T00:00:00Z", "closeBefore": "2026-10-06T00:00:00Z"}
    with pytest.raises(PredictefyError) as excinfo:
        for market in getattr(make_client(handler), venue).iterate_markets(bounds):
            seen.append(market["marketId"])
    assert excinfo.value.code == "CLOSE_BOUNDS_IGNORED"
    assert excinfo.value.status == 0
    assert excinfo.value.retryable is False
    # The bad page's rows never reach the caller, and the walk stops there.
    assert seen == ["m1"]
    assert len(calls) == 2


def test_iterate_markets_refuses_a_bad_first_page_before_yielding() -> None:
    calls: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        return ok([{"marketId": "m1"}], nextCursor="c1", meta={"closeAfter": "2026-10-05T00:00:00.000Z"})

    seen: list[str] = []
    with pytest.raises(PredictefyError) as excinfo:
        for market in make_client(handler).router.iterate_markets({"closeAfter": 1791158400000}):
            seen.append(market["marketId"])
    assert excinfo.value.code == "CLOSE_BOUNDS_IGNORED"
    assert seen == []
    assert len(calls) == 1


def test_iterate_markets_follows_cursor_three_pages() -> None:
    # page 1 → cursor "c1", page 2 → cursor "c2", page 3 → final (no nextCursor).
    pages = {
        None: ok([{"marketId": "m1"}, {"marketId": "m2"}], nextCursor="c1"),
        "c1": ok([{"marketId": "m3"}], nextCursor="c2"),
        "c2": ok([{"marketId": "m4"}]),  # final page, no nextCursor
    }
    seen_cursors: list[str | None] = []

    def handler(request: httpx.Request) -> httpx.Response:
        cursor = request.url.params.get("cursor")
        seen_cursors.append(cursor)
        # snapshotTTL:0 is injected by iterate_markets for stable walks.
        assert request.url.params.get("snapshotTTL") == "0"
        return pages[cursor]

    client = make_client(handler)
    ids = [m["marketId"] for m in client.polymarket.iterate_markets()]
    assert ids == ["m1", "m2", "m3", "m4"]
    assert seen_cursors == [None, "c1", "c2"]  # followed each cursor, then stopped


def test_iterate_markets_stops_on_empty_page() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        # Empty page WITH a nextCursor must still terminate (len == 0 stop).
        return ok([], nextCursor="c1")

    client = make_client(handler)
    assert list(client.polymarket.iterate_markets()) == []


def test_iterate_markets_aborts_on_repeated_cursor() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        # Server bug: echoes the same nextCursor forever.
        return ok([{"marketId": "m1"}], nextCursor="loop")

    client = make_client(handler)
    with pytest.raises(PredictefyError) as excinfo:
        list(client.polymarket.iterate_markets({"cursor": "loop"}))
    assert excinfo.value.code == "CURSOR_LOOP"


@pytest.mark.parametrize(
    "method_name,resource",
    [
        ("fetch_positions", "positions"),
        ("fetch_open_orders", "open-orders"),
        ("fetch_fills", "fills"),
    ],
)
def test_account_paginated_resources_thread_cursor(method_name: str, resource: str) -> None:
    seen: dict[str, object] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["path"] = request.url.path
        seen["params"] = dict(request.url.params)
        return ok([], nextCursor="next-2", meta={"cached": True})

    method = getattr(make_client(handler).account, method_name)
    result = method("polymarket", "acct-1", limit=25, cursor="cursor-1")

    assert seen["path"] == f"/v1/accounts/polymarket/acct-1/{resource}"
    assert seen["params"] == {"limit": "25", "cursor": "cursor-1"}
    assert result.next_cursor == "next-2"
    assert result.meta == {"cached": True}
