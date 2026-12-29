"""Cross-toolkit parity tests mirroring packages/sdk/test/cross-toolkit-parity.test.ts.

Verifies query parameter serialization, default values, pagination cursors, response unwrapping,
input bounds, idempotency validation, and error/retry mapping match the TypeScript SDK using
synthetic venue slugs only.
"""

from __future__ import annotations

import asyncio
import json
from datetime import datetime, timezone
from decimal import Decimal
from typing import Any

import httpx
import pytest

from helpers import err, make_client, ok
from predictefy import (
    AsyncPredictefyClient,
    NetworkError,
    NotSupportedError,
    PredictefyError,
    RateLimitError,
    ValidationError,
)

EXEC_URL = "https://exec.parity.test"


def _queue(*responses: httpx.Response):
    items = iter(responses)
    calls: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        return next(items)

    return handler, calls


def test_fetch_markets_serializes_csv_arrays_empty_lists_booleans_and_omits_defaults() -> None:
    handler, calls = _queue(ok([]), ok([]), ok([]))
    client = make_client(handler)

    client.router.fetch_markets()
    client.router.fetch_markets(
        {
            "venues": ["venue-a", "venue-b"],
            "categories": ["politics", "crypto"],
            "excludeCategories": ["mentions", "other"],
            "tags": ["nfl", "nba"],
            "excludeTags": ["alpha", "beta"],
            "ids": ["venue-a:m1", "venue-b:m2"],
            "incentives": ["liquidity", "volume"],
            "rewardsOnly": True,
            "limit": 25,
            "offset": 5,
        }
    )
    client.router.fetch_markets({"venues": []})

    assert str(calls[0].url.query.decode()) == ""

    params = calls[1].url.params
    assert params.get_list("venues") == ["venue-a,venue-b"]
    assert params.get_list("categories") == ["politics,crypto"]
    assert params.get_list("excludeCategories") == ["mentions,other"]
    assert params.get_list("tags") == ["nfl,nba"]
    assert params.get_list("excludeTags") == ["alpha,beta"]
    assert params.get_list("ids") == ["venue-a:m1,venue-b:m2"]
    assert params.get_list("incentives") == ["liquidity,volume"]
    assert params["rewardsOnly"] == "true"
    assert params["limit"] == "25"
    assert params["offset"] == "5"

    # Empty list stays explicit (?venues=) so the server rejects it with 400 just like TS.
    assert "venues" in calls[2].url.params
    assert calls[2].url.params["venues"] == ""


def test_fetch_markets_iterate_injects_snapshot_ttl_zero_even_for_explicit_none() -> None:
    handler, calls = _queue(ok([{"marketId": "m-1"}]))
    client = make_client(handler)

    rows = list(client.router.iterate_markets({"snapshotTTL": None}))  # type: ignore[dict-item]

    assert rows == [{"marketId": "m-1"}]
    assert calls[0].url.params["snapshotTTL"] == "0"


def test_fetch_events_serializes_csv_arrays_empty_lists_and_profile_defaults() -> None:
    keyword_meta = {
        "searchProfile": "event-keyword-full-v1",
        "searchCorpus": "member-question-title-v1",
        "searchMode": "lexical",
        "searchMatch": "word",
        "query": "rate cut",
        "searchSynonymsRevision": "search-synonyms-v1",
        "aggregateScope": "eligible-members-v1",
        "aggregatePolicy": "all-known-compatible-units-v1",
        "representativePolicy": "full-group-price-volume-liquidity-v1",
        "sort": "volume",
        "sortDir": "desc",
        "undated": "include",
        "pagination": "mutable-offset",
    }
    topic_meta = {
        "topicProfile": "event-native-topic-v1",
        "topic": "iran",
        "topicCorpus": "member-native-category-tags-v1",
        "topicMatch": "ascii-case-whitespace-whole-field-v1",
        "aggregateScope": "eligible-members-v1",
        "aggregatePolicy": "all-known-compatible-units-v1",
        "representativePolicy": "full-group-price-volume-liquidity-v1",
        "sort": "volume",
        "sortDir": "desc",
        "undated": "include",
        "pagination": "mutable-offset",
    }
    handler, calls = _queue(
        ok([]),
        ok([]),
        ok([], meta=keyword_meta, page={"nextCursor": None}),
        ok([], meta=topic_meta, page={"nextCursor": None, "total": 0}, nextCursor=None),
        ok([], meta={"sort": "volume"}),
        ok([], meta={"sort": "volume"}),
    )
    client = make_client(handler)

    client.router.fetch_events(
        {
            "venues": ["venue-a", "venue-b"],
            "categories": ["sports", "culture"],
            "excludeCategories": ["other"],
            "tags": ["nba", "nfl"],
            "excludeTags": ["ai", "memes"],
            "eventAggregates": False,
        }
    )
    client.router.fetch_events({"venues": []})
    client.router.fetch_events({"searchProfile": "event-keyword-full-v1", "query": "  RATE   cut "})
    client.router.fetch_events({"topicProfile": "event-native-topic-v1", "topic": "iran"})

    params = calls[0].url.params
    assert params.get_list("venues") == ["venue-a,venue-b"]
    assert params.get_list("categories") == ["sports,culture"]
    assert params.get_list("excludeCategories") == ["other"]
    assert params.get_list("tags") == ["nba,nfl"]
    assert params.get_list("excludeTags") == ["ai,memes"]
    assert params["eventAggregates"] == "false"

    assert calls[1].url.params["venues"] == ""
    assert calls[2].url.params["undated"] == "include"
    assert calls[3].url.params["undated"] == "include"

    with pytest.raises(PredictefyError) as search_err:
        client.router.fetch_events({"searchProfile": "event-keyword-full-v1", "query": "rate cut"})
    assert search_err.value.code == "EVENT_SEARCH_PROFILE_IGNORED"

    with pytest.raises(PredictefyError) as topic_err:
        client.router.fetch_events({"topicProfile": "event-native-topic-v1", "topic": "iran"})
    assert topic_err.value.code == "EVENT_TOPIC_PROFILE_IGNORED"


@pytest.mark.parametrize(
    "bad_event",
    [
        {
            "eventId": "e-missing-both",
            "markets": [],
            "catalogSummary": {
                "scope": "eligible-members-v1",
                "membershipComplete": True,
            },
        },
        {
            "eventId": "e-none-both",
            "markets": [{"marketId": None}],
            "catalogSummary": {
                "scope": "eligible-members-v1",
                "membershipComplete": True,
                "representativeMarketId": None,
            },
        },
        {
            "eventId": "e-empty-both",
            "markets": [{"marketId": ""}],
            "catalogSummary": {
                "scope": "eligible-members-v1",
                "membershipComplete": True,
                "representativeMarketId": "",
            },
        },
        {
            "eventId": "e-blank-both",
            "markets": [{"marketId": "   "}],
            "catalogSummary": {
                "scope": "eligible-members-v1",
                "membershipComplete": True,
                "representativeMarketId": "   ",
            },
        },
        {
            "eventId": "e-non-string-both",
            "markets": [{"marketId": 123}],
            "catalogSummary": {
                "scope": "eligible-members-v1",
                "membershipComplete": True,
                "representativeMarketId": 123,
            },
        },
        {
            "eventId": "e-mismatch",
            "markets": [{"marketId": "m-1"}],
            "catalogSummary": {
                "scope": "eligible-members-v1",
                "membershipComplete": True,
                "representativeMarketId": "m-2",
            },
        },
    ],
)
def test_fetch_events_profile_validator_fails_closed_on_missing_or_invalid_representative_market_id(
    bad_event: dict[str, Any],
) -> None:
    keyword_meta = {
        "searchProfile": "event-keyword-full-v1",
        "searchCorpus": "member-question-title-v1",
        "searchMode": "lexical",
        "searchMatch": "word",
        "query": "rate cut",
        "searchSynonymsRevision": "search-synonyms-v1",
        "aggregateScope": "eligible-members-v1",
        "aggregatePolicy": "all-known-compatible-units-v1",
        "representativePolicy": "full-group-price-volume-liquidity-v1",
        "sort": "volume",
        "sortDir": "desc",
        "undated": "include",
        "pagination": "mutable-offset",
    }
    topic_meta = {
        "topicProfile": "event-native-topic-v1",
        "topic": "iran",
        "topicCorpus": "member-native-category-tags-v1",
        "topicMatch": "ascii-case-whitespace-whole-field-v1",
        "aggregateScope": "eligible-members-v1",
        "aggregatePolicy": "all-known-compatible-units-v1",
        "representativePolicy": "full-group-price-volume-liquidity-v1",
        "sort": "volume",
        "sortDir": "desc",
        "undated": "include",
        "pagination": "mutable-offset",
    }
    handler, _ = _queue(
        ok([bad_event], meta=keyword_meta, page={"nextCursor": None}),
        ok([bad_event], meta=topic_meta, page={"nextCursor": None, "total": 1}, nextCursor=None),
    )
    client = make_client(handler)

    with pytest.raises(PredictefyError) as search_err:
        client.router.fetch_events({"searchProfile": "event-keyword-full-v1", "query": "rate cut"})
    assert search_err.value.code == "EVENT_SEARCH_PROFILE_IGNORED"

    with pytest.raises(PredictefyError) as topic_err:
        client.router.fetch_events({"topicProfile": "event-native-topic-v1", "topic": "iran"})
    assert topic_err.value.code == "EVENT_TOPIC_PROFILE_IGNORED"


def test_fetch_events_keyword_profile_resolves_q_alias_and_validates_nonempty_representative_id() -> None:
    keyword_meta = {
        "searchProfile": "event-keyword-full-v1",
        "searchCorpus": "member-question-title-v1",
        "searchMode": "lexical",
        "searchMatch": "word",
        "query": "rate cut",
        "searchSynonymsRevision": "search-synonyms-v1",
        "aggregateScope": "eligible-members-v1",
        "aggregatePolicy": "all-known-compatible-units-v1",
        "representativePolicy": "full-group-price-volume-liquidity-v1",
        "sort": "volume",
        "sortDir": "desc",
        "undated": "include",
        "pagination": "mutable-offset",
    }
    valid_event = {
        "eventId": "e-1",
        "markets": [{"marketId": "m-1"}],
        "catalogSummary": {
            "scope": "eligible-members-v1",
            "membershipComplete": True,
            "representativeMarketId": "m-1",
        },
    }
    handler, calls = _queue(
        ok([valid_event], meta=keyword_meta, page={"nextCursor": None}),
        ok([valid_event], meta=keyword_meta, page={"nextCursor": None}),
        ok([valid_event], meta=keyword_meta, page={"nextCursor": None}),
        ok([valid_event], meta={**keyword_meta, "query": ""}, page={"nextCursor": None}),
        ok([valid_event], meta=keyword_meta, page={"nextCursor": None}),
    )
    client = make_client(handler)

    # Caller supplies q alone: resolves identically to query after trimming/lowercasing/collapsing spaces.
    by_q = client.router.fetch_events({"searchProfile": "event-keyword-full-v1", "q": "  RATE   cut "})
    assert len(by_q) == 1
    assert calls[0].url.params["q"] == "  RATE   cut "
    assert calls[0].url.params["undated"] == "include"

    # Caller supplies both query and q with matching normalized text: succeeds.
    by_both = client.router.fetch_events(
        {"searchProfile": "event-keyword-full-v1", "query": "  RATE   cut ", "q": "rate\tcut"}
    )
    assert len(by_both) == 1

    # Conflicting query and q must fail closed even if a server echoes one of them.
    with pytest.raises(PredictefyError) as conflict_err:
        client.router.fetch_events(
            {"searchProfile": "event-keyword-full-v1", "query": "rate cut", "q": "bitcoin"}
        )
    assert conflict_err.value.code == "EVENT_SEARCH_PROFILE_IGNORED"

    # Blank q alone must fail closed even if a server echoes an empty query string.
    with pytest.raises(PredictefyError) as blank_err:
        client.router.fetch_events({"searchProfile": "event-keyword-full-v1", "q": "   "})
    assert blank_err.value.code == "EVENT_SEARCH_PROFILE_IGNORED"

    # Blank query combined with non-blank q disagrees with the server contract and must fail closed.
    with pytest.raises(PredictefyError) as blank_conflict_err:
        client.router.fetch_events(
            {"searchProfile": "event-keyword-full-v1", "query": "", "q": "rate cut"}
        )
    assert blank_conflict_err.value.code == "EVENT_SEARCH_PROFILE_IGNORED"


def test_fetch_matched_market_clusters_serializes_csv_arrays_booleans_and_timestamps() -> None:
    handler, calls = _queue(ok([]), ok([]))
    client = make_client(handler)

    client.router.fetch_matched_market_clusters(
        {
            "venues": ["venue-a", "venue-b"],
            "excludeVenues": ["venue-c"],
            "relations": ["identity", "subset"],
            "hasDiscrepancy": True,
            "includeRawMatches": False,
            "updatedSince": datetime(2026, 7, 1, 0, 0, tzinfo=timezone.utc),
            "limit": 10,
        }
    )
    client.router.fetch_matched_market_clusters({"venues": []})

    params = calls[0].url.params
    assert params.get_list("venues") == ["venue-a,venue-b"]
    assert params.get_list("excludeVenues") == ["venue-c"]
    assert params.get_list("relations") == ["identity,subset"]
    assert params["hasDiscrepancy"] == "true"
    assert params["includeRawMatches"] == "false"
    assert params["updatedSince"] == "2026-07-01T00:00:00+00:00"
    assert params["limit"] == "10"

    assert calls[1].url.params["venues"] == ""


def test_fetch_arbitrage_csv_venues_and_strict_stake_type_bounds() -> None:
    handler, calls = _queue(ok([]))
    client = make_client(handler)

    client.router.fetch_arbitrage(
        {
            "contracts": 50,
            "stake": 100,
            "executableOnly": True,
            "venues": ["venue-a", "venue-b"],
            "limit": 50,
        }
    )
    assert calls[0].url.params.get_list("venues") == ["venue-a,venue-b"]
    assert calls[0].url.params["stake"] == "100.00"
    assert calls[0].url.params["executableOnly"] == "true"

    for bad_stake in (True, False, "100", 0, -5, float("nan"), float("inf"), 1.005, 1_000_000.01):
        with pytest.raises(ValidationError):
            client.router.fetch_arbitrage({"stake": bad_stake})  # type: ignore[typeddict-item]

    for bad_limit in (101, True, "50"):
        with pytest.raises(ValidationError):
            client.router.fetch_arbitrage(
                {"stake": 50, "limit": bad_limit}  # type: ignore[typeddict-item]
            )
    assert len(calls) == 1


def test_fetch_ohlcv_order_book_order_books_and_sparklines_match_wire_shapes() -> None:
    handler, calls = _queue(
        ok(
            [{"timestamp": 1700000000000, "open": 0.4, "high": 0.6, "low": 0.35, "close": 0.55}],
            meta={"provenance": "predictefy-store"},
        ),
        ok({"bids": [{"price": 0.49, "size": 10}], "asks": [{"price": 0.51, "size": 12}]}),
        ok({"o-1": {"bids": [], "asks": []}}),
        ok([], meta={"provenance": "predictefy-store", "resolution": "1h", "points": 0}),
    )
    ex = make_client(handler).exchange("venue-a")

    candles = ex.fetch_ohlcv(
        {
            "outcomeId": "o-1",
            "resolution": "1h",
            "start": 1700000000000,
            "end": datetime(2026, 1, 1, 0, 0, tzinfo=timezone.utc),
            "limit": 24,
        }
    )
    book = ex.fetch_order_book({"outcomeId": "o-1", "limit": 5})
    books = ex.fetch_order_books(["o-1", "o-2"])
    sparks = ex.fetch_sparklines(["o-1"], {"hours": 24, "resolution": "1h"})

    assert dict(calls[0].url.params) == {
        "outcomeId": "o-1",
        "resolution": "1h",
        "start": "1700000000000",
        "end": "2026-01-01T00:00:00.000Z",
        "limit": "24",
    }
    assert candles["meta"] == {"provenance": "predictefy-store"}

    assert dict(calls[1].url.params) == {"outcomeId": "o-1", "limit": "5"}
    assert book["data"]["bids"][0] == {"price": 0.49, "size": 10}

    assert calls[2].method == "POST"
    assert json.loads(calls[2].content) == {"args": [["o-1", "o-2"]]}
    assert books["o-1"] == {"bids": [], "asks": []}

    assert calls[3].method == "POST"
    assert json.loads(calls[3].content) == {"args": [["o-1"], {"hours": 24, "resolution": "1h"}]}
    assert sparks.meta == {"provenance": "predictefy-store", "resolution": "1h", "points": 0}


def test_fetch_trades_lifts_meta_next_cursor_and_rejects_non_string_cursor() -> None:
    trade = {"id": "t-1", "timestamp": 1700000000000, "price": 0.52, "amount": 10, "side": "buy"}
    handler, calls = _queue(
        ok(
            [trade],
            meta={
                "asOf": "2026-01-01T00:00:00.000Z",
                "provenance": {"source": "archive"},
                "coverage": {
                    "from": "2025-12-01T00:00:00.000Z",
                    "to": "2026-01-01T00:00:00.000Z",
                },
                "coverageStatus": "complete",
                "nextCursor": "trades-cursor-2",
            },
        ),
        ok(
            [],
            meta={
                "asOf": None,
                "provenance": {"source": "archive"},
                "coverage": None,
                "coverageStatus": "none",
            },
        ),
        ok([], meta={"nextCursor": 12345}),
    )
    ex = make_client(handler).exchange("venue-a")

    first = ex.fetch_trades(
        {"outcomeId": "o-1", "marketId": "m-1", "start": 1700000000000, "limit": 50}
    )
    assert list(first) == [trade]
    assert first.next_cursor == "trades-cursor-2"

    second = ex.fetch_trades({"outcomeId": "o-1", "marketId": "m-1", "cursor": first.next_cursor})
    assert list(second) == []
    assert second.next_cursor is None
    assert dict(calls[1].url.params) == {
        "outcomeId": "o-1",
        "marketId": "m-1",
        "cursor": "trades-cursor-2",
    }

    with pytest.raises(NetworkError) as bad:
        ex.fetch_trades("o-1")
    assert bad.value.code == "INVALID_RESPONSE"
    assert bad.value.retryable is False


def test_exec_open_orders_end_user_ref_balance_and_idempotency_parity() -> None:
    handler, calls = _queue(
        ok([{"executionId": "e-1", "status": "acked"}], nextCursor="ord-2"),
        ok({"available": "100.00"}),
        ok({"executionId": "e-1", "venue": "venue-a", "status": "built"}),
    )
    client = make_client(handler, exec_base_url=EXEC_URL)

    orders = client.exec.fetch_open_orders(
        "venue-a", cursor="ord-1", limit=20, end_user_ref="user-42"
    )
    balance = client.exec.fetch_balance("venue-a")
    client.exec.build_order("venue-a", {"clientOrderId": "cid-99", "price": 0.5, "size": 10})

    assert calls[0].url.path == "/v1/exec/venue-a/orders"
    assert dict(calls[0].url.params) == {
        "status": "open",
        "cursor": "ord-1",
        "limit": "20",
        "endUserRef": "user-42",
    }
    assert orders.next_cursor == "ord-2"

    assert calls[1].method == "GET"
    assert calls[1].url.path == "/v1/exec/venue-a/balance"
    assert balance == {"available": "100.00"}

    assert calls[2].headers["idempotency-key"] == "cid-99"

    for bad_key in ("", "   ", "undefined", "null", "None"):
        with pytest.raises(ValidationError) as raised:
            client.exec.build_order("venue-a", {"price": 0.5}, idempotency_key=bad_key)
        assert raised.value.code == "INVALID_IDEMPOTENCY_KEY"
        with pytest.raises(ValidationError) as submit_raised:
            client.exec.submit_order(
                "venue-a", {"executionId": "e-1"}, idempotency_key=bad_key
            )
        assert submit_raised.value.code == "INVALID_IDEMPOTENCY_KEY"
        with pytest.raises(ValidationError) as cancel_raised:
            client.exec.build_cancel("venue-a", "e-1", idempotency_key=bad_key)
        assert cancel_raised.value.code == "INVALID_IDEMPOTENCY_KEY"
    assert len(calls) == 3


@pytest.mark.parametrize(
    "bad_body",
    [
        {"price": float("nan")},
        {"price": float("inf")},
        {"price": float("-inf")},
        {"nested": {"bounds": [1.0, float("nan")]}},
        {"price": Decimal("NaN")},
        {"price": Decimal("Infinity")},
        {"price": Decimal("sNaN")},
    ],
)
def test_non_finite_json_body_rejected_before_network_sync_and_async(
    bad_body: dict[str, Any],
) -> None:
    handler, calls = _queue(ok({}))
    client = make_client(handler, exec_base_url=EXEC_URL)

    with pytest.raises(ValidationError) as raised:
        client.exec.build_order("venue-a", bad_body)
    assert raised.value.code == "INVALID_BODY_PARAM"
    assert raised.value.status == 400
    assert raised.value.retryable is False
    assert calls == []

    async def check_async() -> None:
        async_calls: list[httpx.Request] = []

        async def async_handler(request: httpx.Request) -> httpx.Response:
            async_calls.append(request)
            return ok({})

        async with AsyncPredictefyClient(
            api_key="pk_test",
            base_url="https://api.test",
            transport=httpx.MockTransport(async_handler),
        ) as async_client:
            with pytest.raises(ValidationError) as async_raised:
                await async_client._http.request("POST", "/v1/test", body=bad_body)
            assert async_raised.value.code == "INVALID_BODY_PARAM"
        assert async_calls == []

    asyncio.run(check_async())


def test_error_mapping_parity_for_425_trading_halted_bridge_unsupported_and_429() -> None:
    handler, calls = _queue(
        httpx.Response(425, json={"success": False, "error": {"code": "TOO_EARLY"}}),
        httpx.Response(503, json={"success": False, "error": "TRADING_HALTED"}),
        err(400, "BRIDGE_UNSUPPORTED", "bridge disabled"),
        err(429, "RATE_LIMITED", "quota exhausted", retryable=False, headers={"retry-after": "5"}),
    )
    ex = make_client(handler).exchange("venue-a")

    with pytest.raises(PredictefyError) as e425:
        ex.fetch_markets()
    assert e425.value.status == 425
    assert e425.value.retryable is True

    with pytest.raises(PredictefyError) as halted:
        ex.fetch_markets()
    assert halted.value.status == 503
    assert halted.value.code == "TRADING_HALTED"
    assert halted.value.message == "trading is halted"
    assert halted.value.retryable is True

    with pytest.raises(NotSupportedError) as bridge:
        ex.fetch_markets()
    assert bridge.value.status == 400
    assert bridge.value.code == "BRIDGE_UNSUPPORTED"

    with pytest.raises(RateLimitError) as limited:
        ex.fetch_markets()
    assert limited.value.status == 429
    assert limited.value.retryable is False
    assert limited.value.retry_after_ms == 5000
    assert len(calls) == 4
