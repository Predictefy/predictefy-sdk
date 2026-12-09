"""Trader Intelligence SDK verbs — mocked reads transport only."""

from __future__ import annotations

import json

import httpx
import pytest

from helpers import err, make_client, ok
from predictefy import NotSupportedError


def _record(response_factory):
    seen: dict[str, object] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["path"] = request.url.path
        seen["raw_path"] = request.url.raw_path.split(b"?", 1)[0].decode()
        seen["params"] = dict(request.url.params)
        seen["body"] = json.loads(request.content) if request.content else None
        return response_factory()

    return handler, seen


TRADE = {
    "venue": "polymarket",
    "marketId": "m/1",
    "outcomeId": "yes",
    "tradeId": "t1",
    "ts": "2026-07-12T00:00:00.000Z",
    "wallet": "0xabc",
    "side": "buy",
    "price": 0.62,
    "amount": 10,
    "usdSize": 6.2,
}


def test_fetch_trader_trades_serializes_market_limit_and_cursor() -> None:
    handler, seen = _record(lambda: ok([TRADE], nextCursor="next"))
    rows = make_client(handler).polymarket.fetch_trader_trades(
        "m/1", {"limit": 25, "cursor": "cur/1"}
    )
    assert seen["raw_path"] == "/v1/traders/polymarket/markets/m%2F1/trades"
    assert seen["params"] == {"limit": "25", "cursor": "cur/1"}
    assert rows[0] == TRADE
    assert rows.next_cursor == "next"


def test_fetch_holders_serializes_limit() -> None:
    holder = {"wallet": "0xabc", "outcomeId": "yes", "shares": 20, "usdValue": 12.4}
    handler, seen = _record(lambda: ok([holder]))
    rows = make_client(handler).limitless.fetch_holders("market-1", {"limit": 10})
    assert seen["path"] == "/v1/traders/limitless/markets/market-1/holders"
    assert seen["params"] == {"limit": "10"}
    assert rows[0] == holder


def test_fetch_leaderboard_serializes_filters() -> None:
    row = {"venue": "hyperliquid", "wallet": "0xabc", "rank": 1, "window": "week"}
    handler, seen = _record(lambda: ok([row]))
    rows = make_client(handler).hyperliquid.fetch_leaderboard(
        {"by": "profit", "window": "week", "limit": 5}
    )
    assert seen["path"] == "/v1/traders/hyperliquid/leaderboard"
    assert seen["params"] == {"by": "profit", "window": "week", "limit": "5"}
    assert rows[0] == row


def test_fetch_wallet_profile_preserves_score_version_and_factors() -> None:
    profile = {
        "venue": "polymarket",
        "wallet": "0xabc",
        "score": 70,
        "scoreVersion": "w1",
        "factors": {"trackRecord": 63, "experience": 82},
        "category": "whale",
        "stats": {"walletAgeDays": 10, "marketsTraded": 3},
    }
    handler, seen = _record(lambda: ok(profile))
    result = make_client(handler).polymarket.fetch_wallet_profile("0x/a")
    assert seen["raw_path"] == "/v1/traders/polymarket/wallets/0x%2Fa"
    assert result["scoreVersion"] == "w1"
    assert result["factors"]["trackRecord"] == 63


def test_fetch_wallet_trades_serializes_wallet_limit_and_cursor() -> None:
    handler, seen = _record(lambda: ok([TRADE], nextCursor="wallet-next"))
    rows = make_client(handler).limitless.fetch_wallet_trades(
        "wallet/1", {"limit": 8, "cursor": "wallet-cur"}
    )
    assert seen["raw_path"] == "/v1/traders/limitless/wallets/wallet%2F1/trades"
    assert seen["params"] == {"limit": "8", "cursor": "wallet-cur"}
    assert rows.next_cursor == "wallet-next"


def test_fetch_smart_money_serializes_filters_and_preserves_scores() -> None:
    scored = {
        **TRADE,
        "tradeScore": 88,
        "tradeFactors": {"size": 91, "timing": 84},
        "scoreVersion": "w1",
        "walletScoreAtTrade": 76,
        "categoryAtTrade": "whale",
    }
    handler, seen = _record(lambda: ok([scored], nextCursor="feed-next"))
    rows = make_client(handler).fetch_smart_money(
        {
            "venue": "polymarket",
            "minScore": 75,
            "market": "m1",
            "wallet": "0xabc",
            "category": "whale",
            "window": "month",
            "limit": 20,
            "cursor": "feed-cur",
        }
    )
    assert seen["path"] == "/v1/traders/smart-money"
    assert seen["params"] == {
        "venue": "polymarket",
        "minScore": "75",
        "market": "m1",
        "wallet": "0xabc",
        "category": "whale",
        "window": "month",
        "limit": "20",
        "cursor": "feed-cur",
    }
    assert rows[0]["scoreVersion"] == "w1"
    assert rows[0]["tradeFactors"]["timing"] == 84
    assert rows.next_cursor == "feed-next"


def test_fetch_top_traders_pins_score_ranking() -> None:
    handler, seen = _record(lambda: ok([]))
    make_client(handler).fetch_top_traders({"by": "score", "window": "all", "limit": 10})
    assert seen["path"] == "/v1/traders/leaderboard"
    assert seen["params"] == {"by": "score", "window": "all", "limit": "10"}


def test_traders_unsupported_maps_to_not_supported_error() -> None:
    client = make_client(
        lambda request: err(
            400, "TRADERS_UNSUPPORTED", "market holders are unsupported for sxbet"
        )
    )
    with pytest.raises(NotSupportedError) as excinfo:
        client.sxbet.fetch_holders("m1")
    assert excinfo.value.code == "TRADERS_UNSUPPORTED"
    assert excinfo.value.retryable is False
