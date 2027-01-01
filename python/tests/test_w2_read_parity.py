"""W2 check 8 uses the same response envelopes as the TypeScript SDK."""

import json
from pathlib import Path
from typing import Any

import httpx
import pytest

from helpers import make_client, ok

# The Python package lives in sdks/python here, python in the public SDK repo,
# and at the root of its source distribution.
_PACKAGE = Path(__file__).resolve().parents[1]
_FIXTURE = Path("packages/sdk/test/fixtures/w2-ts-python-read-parity.json")
_ROOT = _PACKAGE.parent.parent if _PACKAGE.parent.name == "sdks" else _PACKAGE.parent
_PATH = _ROOT / _FIXTURE if (_ROOT / _FIXTURE).is_file() else _PACKAGE / _FIXTURE
GOLDEN = json.loads(_PATH.read_text(encoding="utf-8"))
MARKETS = GOLDEN["markets"]
READS = GOLDEN["reads"]


def _assert_json(actual: Any, expected: Any) -> None:
    # Python equality alone treats False as 0 and True as 1.
    assert json.dumps(actual, sort_keys=True, indent=2) == json.dumps(expected, sort_keys=True, indent=2)


def test_router_preserves_five_markets_in_order_and_page_metadata() -> None:
    with make_client(lambda _: httpx.Response(200, json=MARKETS)) as sdk:
        page = sdk.router.fetch_markets({"limit": 5, "status": "all"})

    venues = ["polymarket", "kalshi", "limitless", "myriad", "hyperliquid"]
    assert [market["sourceExchange"] for market in page] == venues
    assert [row["venue"] for row in READS] == venues
    _assert_json(list(page), MARKETS["data"])
    _assert_json(page.page, MARKETS["page"])
    _assert_json(page.meta, MARKETS["meta"])


@pytest.mark.parametrize("case", READS, ids=lambda row: row["venue"])
def test_market_detail_depth_and_hourly_coverage(case: dict[str, Any]) -> None:
    venue = case["venue"]
    market = next(row for row in MARKETS["data"] if row["sourceExchange"] == venue)
    replies = iter(
        [
            ok(market),
            httpx.Response(200, json=case["orderBook"]),
            httpx.Response(200, json=case["ohlcv"]),
        ]
    )
    calls = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append((request.url.path, dict(request.url.params)))
        return next(replies)

    with make_client(handler) as sdk:
        exchange = sdk.exchange(venue)
        detail = exchange.fetch_market(market["marketId"])
        _assert_json(detail, market)
        outcome_id = detail["outcomes"][0]["outcomeId"]
        book = exchange.fetch_order_book(outcome_id)
        series = exchange.fetch_ohlcv({"outcomeId": outcome_id, "resolution": "1h"})

    # Python retains the full envelope, including history completeness and coveredFrom.
    _assert_json(book, case["orderBook"])
    _assert_json(series, case["ohlcv"])
    assert calls == [
        (f"/api/{venue}/fetchMarket", {"marketId": market["marketId"]}),
        (f"/api/{venue}/fetchOrderBook", {"outcomeId": case["outcomeId"]}),
        (f"/api/{venue}/fetchOHLCV", {"outcomeId": case["outcomeId"], "resolution": "1h"}),
    ]
