"""Replay page-footer strictness — a truncated page must never look like a whole one.

The route terminates every page with ``{"k":"cursor","next":...,"rows":N}``. Anything else
is a broken contract, so ``replay_history`` rejects it rather than reporting an incomplete
page as the end of the window. Served by MockTransport (ZERO network).
"""

from __future__ import annotations

import json
from typing import Any, Callable, Iterator

import httpx
import pytest

from helpers import make_client
from predictefy import NetworkError

TOB = {"k": "tob", "ts": 1767225600123, "bid": 0.41, "ask": 0.43, "mid": 0.42}

Handler = Callable[[httpx.Request], httpx.Response]


def ndjson(*lines: dict[str, Any]) -> httpx.Response:
    """One replay page, verbatim: whatever lines the test hands over."""
    body = "".join(f"{json.dumps(line)}\n" for line in lines)
    return httpx.Response(200, text=body, headers={"content-type": "application/x-ndjson"})


def replay(handler: Handler) -> Iterator[dict[str, Any]]:
    return make_client(handler).replay_history("kalshi", "OUT", kind="tob", since=1, until=2)


@pytest.mark.parametrize("cursor", [None, "START"])
def test_replay_history_forwards_market_id_on_first_and_cursor_pages(cursor: str | None) -> None:
    seen: list[dict[str, str]] = []
    pages = iter([
        ndjson(TOB, {"k": "cursor", "next": "CUR1", "rows": 1}),
        ndjson(TOB, {"k": "cursor", "next": None, "rows": 1}),
    ])

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/v1/history/replay"
        seen.append(dict(request.url.params))
        return next(pages)

    rows = list(make_client(handler).replay_history(
        "myriad", "0", kind="tob", since=1, until=2,
        market_id="ob:56:mkt1", cursor=cursor,
    ))

    assert rows == [TOB, TOB]
    assert [params["marketId"] for params in seen] == ["ob:56:mkt1", "ob:56:mkt1"]
    assert [params["outcomeId"] for params in seen] == ["0", "0"]
    assert [params.get("cursor") for params in seen] == [cursor, "CUR1"]


@pytest.mark.parametrize("kwargs", [{}, {"market_id": None}], ids=["omitted", "none"])
def test_omitted_market_id_preserves_replay_query_bytes(kwargs: dict[str, Any]) -> None:
    seen: list[bytes] = []
    pages = iter([
        ndjson(TOB, {"k": "cursor", "next": "CUR1", "rows": 1}),
        ndjson(TOB, {"k": "cursor", "next": None, "rows": 1}),
    ])

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request.url.query)
        return next(pages)

    list(make_client(handler).replay_history(
        "kalshi", "OUT", kind="tob", since=1, until=2, **kwargs
    ))

    assert seen == [
        b"venue=kalshi&outcomeId=OUT&kind=tob&since=1&until=2&limit=5000",
        b"venue=kalshi&outcomeId=OUT&kind=tob&since=1&until=2&limit=5000&cursor=CUR1",
    ]


def test_a_footer_without_next_is_a_protocol_error() -> None:
    """A missing key read as None is indistinguishable from the last page's null cursor."""

    def handler(request: httpx.Request) -> httpx.Response:
        return ndjson(TOB, {"k": "cursor", "rows": 2})

    with pytest.raises(NetworkError) as excinfo:
        list(replay(handler))
    assert excinfo.value.code == "INVALID_RESPONSE"
    assert "next" in excinfo.value.message


def test_a_footer_declaring_more_rows_than_it_delivered_is_a_protocol_error() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return ndjson(TOB, {"k": "cursor", "next": None, "rows": 2})

    with pytest.raises(NetworkError) as excinfo:
        list(replay(handler))
    assert excinfo.value.code == "INVALID_RESPONSE"
    # The count WE counted is safe to name; the footer's own value never is.
    assert "1" in excinfo.value.message


def test_a_footer_without_a_row_count_is_a_protocol_error() -> None:
    """Without the declared count there is nothing to check the page against."""

    def handler(request: httpx.Request) -> httpx.Response:
        return ndjson(TOB, {"k": "cursor", "next": None})

    with pytest.raises(NetworkError) as excinfo:
        list(replay(handler))
    assert excinfo.value.code == "INVALID_RESPONSE"


def test_a_footer_row_count_is_described_but_never_echoed() -> None:
    """A server that puts a secret where the count belongs must not leak it.

    The HTTP layer redacts the caller's own key, but nothing redacts a body value, so
    the message reports the JSON type and size and never the value itself.
    """
    secret = "pk_live_never_log_this"

    def handler(request: httpx.Request) -> httpx.Response:
        return ndjson(TOB, {"k": "cursor", "next": None, "rows": {"apiKey": secret}})

    with pytest.raises(NetworkError) as excinfo:
        list(replay(handler))
    assert excinfo.value.code == "INVALID_RESPONSE"
    assert secret not in excinfo.value.message
    assert "apiKey" not in excinfo.value.message
    # Still diagnosable: the shape is named even though the value is not.
    assert "object" in excinfo.value.message


def test_a_boolean_row_count_is_not_an_integer() -> None:
    """``isinstance(True, int)`` is True and ``True == 1``, so a bool would otherwise pass
    the count check on a one-row page."""

    def handler(request: httpx.Request) -> httpx.Response:
        return ndjson(TOB, {"k": "cursor", "next": None, "rows": True})

    with pytest.raises(NetworkError) as excinfo:
        list(replay(handler))
    assert excinfo.value.code == "INVALID_RESPONSE"
    assert "boolean" in excinfo.value.message


def test_a_well_formed_footer_still_ends_the_window() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return ndjson(TOB, TOB, {"k": "cursor", "next": None, "rows": 2})

    assert len(list(replay(handler))) == 2


def test_the_row_count_is_checked_per_page_across_a_walk() -> None:
    """The counter resets with each page: page two declares its OWN row count."""
    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        if "cursor" in dict(request.url.params):
            return ndjson(TOB, {"k": "cursor", "next": None, "rows": 1})
        return ndjson(TOB, TOB, {"k": "cursor", "next": "CUR1", "rows": 2})

    assert len(list(replay(handler))) == 3
    assert calls == 2
