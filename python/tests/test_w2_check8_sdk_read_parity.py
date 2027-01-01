"""W2 Check 8: TS and Python SDK shared-fixture read parity suite.

Runs against a byte-identical copy of packages/sdk/test/fixtures/w2-check8-sdk-read-parity.json
to guarantee identical market, order-book, and OHLCV read values, query normalization,
and adversarial boundary rejections across both toolkits.
"""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path
from typing import Any

import httpx
import pytest

from helpers import make_client, ok
from predictefy import NetworkError, ValidationError

_LOCAL_FIXTURE = Path(__file__).with_name("fixtures") / "w2_check8_sdk_read_parity.json"
_PACKAGE = Path(__file__).resolve().parents[1]
_REPO_ROOT = _PACKAGE.parent.parent if _PACKAGE.parent.name == "sdks" else _PACKAGE.parent
_TS_FIXTURE = _REPO_ROOT / "packages/sdk/test/fixtures/w2-check8-sdk-read-parity.json"

FIXTURE: dict[str, Any] = json.loads(_LOCAL_FIXTURE.read_text(encoding="utf-8"))
MARKETS = FIXTURE["markets"]
READS = FIXTURE["reads"]


def _assert_json(actual: Any, expected: Any) -> None:
    # Python equality treats False == 0 and True == 1; JSON serialization keeps types distinct.
    assert json.dumps(actual, sort_keys=True, indent=2) == json.dumps(
        expected, sort_keys=True, indent=2
    )


def _summarize_book(book: dict[str, Any]) -> dict[str, Any]:
    bids = book["bids"]
    asks = book["asks"]
    best_bid = bids[0]["price"] if bids else None
    best_ask = asks[0]["price"] if asks else None
    raw_spread = None if (best_bid is None or best_ask is None) else round(best_ask - best_bid, 12)
    spread: Any = 0 if raw_spread == 0 else raw_spread
    source_meta = book.get("sourceMetadata") or {}
    return {
        "bestBid": best_bid,
        "bestAsk": best_ask,
        "spread": spread,
        "bidCount": len(bids),
        "askCount": len(asks),
        "isEmpty": len(bids) == 0 and len(asks) == 0,
        "isSynthetic": source_meta.get("synthetic") is True,
    }


def test_shared_fixture_is_byte_identical_to_ts_copy() -> None:
    if not _TS_FIXTURE.is_file():
        pytest.skip("monorepo packages/sdk fixture not present outside checkout")
    assert _LOCAL_FIXTURE.read_text(encoding="utf-8") == _TS_FIXTURE.read_text(encoding="utf-8")


def test_router_preserves_seven_multi_venue_markets_outcomes_nulls_and_timestamps() -> None:
    calls: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        return httpx.Response(200, json=MARKETS)

    with make_client(handler) as sdk:
        page = sdk.router.fetch_markets({"limit": 7, "status": "all"})

    expected_venues = [
        "venue-a",
        "venue-b",
        "venue-c",
        "venue-d",
        "venue-e",
        "venue-f",
        "venue-g",
    ]
    assert [m["sourceExchange"] for m in page] == expected_venues
    assert [r["venue"] for r in READS] == expected_venues
    _assert_json(list(page), MARKETS["data"])
    _assert_json(page.page, MARKETS["page"])
    _assert_json(page.meta, MARKETS["meta"])

    for actual, expected in zip(page, MARKETS["data"]):
        for field in (
            "marketId",
            "sourceExchange",
            "title",
            "status",
            "volume",
            "volume24h",
            "liquidity",
            "resolutionDate",
            "expectedResolutionDate",
            "createdAt",
            "closeDatePassed",
            "outcomes",
        ):
            _assert_json(actual[field], expected[field])

    zero_volume = next(m for m in page if m["sourceExchange"] == "venue-b")
    assert zero_volume["volume24h"] == 0 and zero_volume["volume24h"] is not False
    assert zero_volume["liquidity"] is None
    assert all(o["price"] is None and o["priceUnavailable"] is True for o in zero_volume["outcomes"])

    zero_liquidity = next(m for m in page if m["sourceExchange"] == "venue-c")
    assert zero_liquidity["volume24h"] is None
    assert zero_liquidity["liquidity"] == 0 and zero_liquidity["liquidity"] is not False

    three_outcomes = next(m for m in page if m["sourceExchange"] == "venue-d")
    assert len(three_outcomes["outcomes"]) == 3
    assert three_outcomes["outcomes"][0]["price"] == 0.30000000000000004

    four_outcomes = next(m for m in page if m["sourceExchange"] == "venue-f")
    assert len(four_outcomes["outcomes"]) == 4
    assert four_outcomes["outcomes"][3]["price"] is None

    assert len(calls) == 1
    assert calls[0].url.path == "/api/router/fetchMarkets"
    assert dict(calls[0].url.params) == {"limit": "7", "status": "all"}


@pytest.mark.parametrize("case", READS, ids=lambda row: row["venue"])
def test_venue_preserves_market_detail_order_book_and_ohlcv_bounds(case: dict[str, Any]) -> None:
    venue = case["venue"]
    market_id = case["marketId"]
    outcome_id = case["outcomeId"]
    market = next(row for row in MARKETS["data"] if row["sourceExchange"] == venue)
    replies = iter(
        [
            ok(market),
            httpx.Response(200, json=case["orderBook"]),
            httpx.Response(200, json=case["ohlcv"]),
        ]
    )
    calls: list[tuple[str, dict[str, str]]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append((request.url.path, dict(request.url.params)))
        return next(replies)

    with make_client(handler) as sdk:
        exchange = sdk.exchange(venue)
        detail = exchange.fetch_market(market_id)
        book_env = exchange.fetch_order_book(outcome_id)
        ohlcv_env = exchange.fetch_ohlcv({"outcomeId": outcome_id, "resolution": "1h"})

    _assert_json(detail, market)
    _assert_json(book_env, case["orderBook"])
    _assert_json(ohlcv_env, case["ohlcv"])

    book = book_env["data"]
    assert isinstance(book, dict)
    _assert_json(_summarize_book(book), case["expectedBook"])

    # Verify bid descending and ask ascending order.
    bids = book["bids"]
    asks = book["asks"]
    for idx in range(1, len(bids)):
        assert bids[idx]["price"] <= bids[idx - 1]["price"]
    for idx in range(1, len(asks)):
        assert asks[idx]["price"] >= asks[idx - 1]["price"]

    candles = ohlcv_env["data"]
    expected_ohlcv = case["expectedOhlcv"]
    assert len(candles) == expected_ohlcv["count"]
    assert [c["timestamp"] for c in candles] == expected_ohlcv["timestamps"]
    _assert_json([c["volume"] for c in candles], expected_ohlcv["volumes"])
    assert sum(1 for c in candles if c["source"] == "write-forward") == (
        expected_ohlcv["carryForwardCount"]
    )

    for idx, candle in enumerate(candles):
        if idx > 0:
            assert candle["timestamp"] > candles[idx - 1]["timestamp"]
        assert candle["low"] <= candle["open"] <= candle["high"]
        assert candle["low"] <= candle["close"] <= candle["high"]
        if candle["source"] == "write-forward":
            assert candle["open"] == candle["high"] == candle["low"] == candle["close"]
            assert candle["isTrueCandle"] is False

    assert calls == [
        (f"/api/{venue}/fetchMarket", {"marketId": market_id}),
        (f"/api/{venue}/fetchOrderBook", {"outcomeId": outcome_id}),
        (f"/api/{venue}/fetchOHLCV", {"outcomeId": outcome_id, "resolution": "1h"}),
    ]


def test_archive_order_book_snapshot_range_and_batch_fetch_order_books() -> None:
    archive = FIXTURE["archiveOrderBook"]
    batch_payload = {
        READS[0]["outcomeId"]: READS[0]["orderBook"]["data"],
        READS[4]["outcomeId"]: READS[4]["orderBook"]["data"],
    }
    replies = iter(
        [
            httpx.Response(200, json=archive["pointResponse"]),
            httpx.Response(200, json=archive["rangeResponse"]),
            ok(batch_payload),
        ]
    )
    calls: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        return next(replies)

    with make_client(handler) as sdk:
        ex = sdk.exchange(archive["venue"])
        point = ex.fetch_order_book({"outcomeId": archive["outcomeId"], "at": archive["pointAt"]})
        series = ex.fetch_order_book(
            {
                "outcomeId": archive["outcomeId"],
                "since": archive["rangeSince"],
                "until": archive["rangeUntil"],
            }
        )
        batch_ids = list(batch_payload.keys())
        books = ex.fetch_order_books(batch_ids)

    _assert_json(point, archive["pointResponse"])
    _assert_json(series, archive["rangeResponse"])
    assert isinstance(series["data"], list)
    assert series["data"][0]["timestamp"] < series["data"][1]["timestamp"]
    _assert_json(books, batch_payload)
    assert calls[2].method == "POST"
    assert json.loads(calls[2].content) == {"args": [batch_ids]}


def test_batch_fetch_markets_trims_ids_and_formats_csv_array_datetimes_identically() -> None:
    batch = FIXTURE["batchMarkets"]
    subset = [m for m in MARKETS["data"] if m["marketId"] in batch["expectedMarketIds"]]
    replies = iter([ok(subset), ok([])])
    calls: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        return next(replies)

    raw_ids = list(batch["rawIds"])
    aware_dt = datetime(2026, 12, 27, 13, 0, 0, 123000, tzinfo=timezone(timedelta(hours=1)))
    with make_client(handler) as sdk:
        page = sdk.router.fetch_markets({"ids": raw_ids})
        sdk.router.fetch_markets({"tags": [aware_dt, None, "macro"]})  # type: ignore[list-item]

    assert [m["marketId"] for m in page] == batch["expectedMarketIds"]
    assert raw_ids == batch["rawIds"]
    assert calls[0].url.params["ids"] == batch["expectedIdsQuery"]
    assert calls[1].url.params["tags"] == "2026-12-27T12:00:00.123Z,,macro"


def test_adversarial_invalid_batch_ids_and_csv_bounds_reject_before_network() -> None:
    calls: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        return ok([])

    oversized = [f"venue-a:m-{i}" for i in range(81)]
    invalid_cases = [*FIXTURE["adversarialInvalidBatchIds"], oversized]

    with make_client(handler) as sdk:
        for bad_ids in invalid_cases:
            with pytest.raises(ValidationError) as excinfo:
                sdk.router.fetch_markets({"ids": bad_ids})  # type: ignore[typeddict-item]
            assert excinfo.value.status == 400
            assert excinfo.value.code == "INVALID_QUERY_PARAM"
            assert excinfo.value.retryable is False

        for bad_num in (
            float("nan"),
            float("inf"),
            float("-inf"),
            Decimal("NaN"),
            Decimal("Infinity"),
            Decimal("sNaN"),
        ):
            with pytest.raises(ValidationError) as excinfo:
                sdk.router.fetch_markets({"tags": ["macro", bad_num]})  # type: ignore[list-item]
            assert excinfo.value.status == 400
            assert excinfo.value.code == "INVALID_QUERY_PARAM"
            assert excinfo.value.retryable is False

        with pytest.raises(ValueError, match="timezone-aware"):
            sdk.router.fetch_markets(
                {"tags": [datetime(2026, 12, 27, 12, 0, 0)]}  # type: ignore[list-item]
            )

    assert calls == []


@pytest.mark.parametrize(
    "case",
    FIXTURE["adversarialMalformedEnvelopes"],
    ids=lambda row: row["name"],
)
def test_adversarial_malformed_200_envelopes_raise_invalid_response(case: dict[str, Any]) -> None:
    verb = case["verb"]
    body = case["body"]

    with make_client(lambda _: httpx.Response(200, json=body)) as sdk:
        ex = sdk.exchange("venue-a")
        with pytest.raises(NetworkError) as excinfo:
            if verb == "fetchMarkets":
                ex.fetch_markets()
            elif verb == "fetchMarket":
                ex.fetch_market("842701")
            elif verb == "fetchOrderBook":
                ex.fetch_order_book("912345678901234567890123456789")
            elif verb == "fetchOrderBooks":
                ex.fetch_order_books(["912345678901234567890123456789"])
            else:
                ex.fetch_ohlcv({"outcomeId": "912345678901234567890123456789", "resolution": "1h"})

    assert excinfo.value.code == "INVALID_RESPONSE"
    assert excinfo.value.retryable is False


def test_rejects_non_json_nan_payload_on_order_book() -> None:
    raw = b'{"success":true,"data":{"bids":[{"price":NaN,"size":1}],"asks":[]}}'
    with make_client(lambda _: httpx.Response(200, content=raw)) as sdk:
        with pytest.raises(NetworkError) as excinfo:
            sdk.exchange("venue-a").fetch_order_book("912345678901234567890123456789")
    assert excinfo.value.code == "INVALID_RESPONSE"
    assert excinfo.value.retryable is False
