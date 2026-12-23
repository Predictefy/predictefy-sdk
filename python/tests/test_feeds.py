"""Data Feeds verbs (``client.feeds``): Binance and Chainlink reference prices.

Mocked reads transport only (ZERO network). Fixtures mirror the OpenAPI examples for
``/api/feeds`` and ``/api/feeds/{feed}/*``.
"""

from __future__ import annotations

from typing import Any, get_args, get_type_hints

import httpx
import predictefy
import predictefy.feeds as feeds_mod
import pytest
from helpers import err, make_client, ok
from predictefy import (
    FeatureDisabledError,
    FeedsClient,
    NotFoundError,
    NotSupportedError,
    PageList,
    ServerError,
    ValidationError,
)

PROVENANCE = {"source": "binance-rest"}
TICKER = {
    "symbol": "BTC/USDT",
    "last": 95750.25,
    "timestamp": 1795694400000,
    "asOf": "2026-11-26T12:00:00Z",
    "provenance": PROVENANCE,
}
ROUND = {
    "feed": "BTC/USD",
    "roundId": "18446744073709551617",
    "answer": 95748.62,
    "startedAt": 1795694395,
    "updatedAt": 1795694400,
    "answeredInRound": "18446744073709551617",
    "decimals": 8,
    "asOf": "2026-11-26T12:00:00Z",
    "provenance": {"source": "chainlink-onchain"},
}
LIST_META = {"asOf": "2026-11-26T12:00:00Z", "provenance": PROVENANCE, "cached": False}
CAPABILITIES = {
    "loadMarkets": True,
    "fetchTicker": True,
    "fetchTickers": True,
    "fetchOHLCV": True,
    "fetchOrderBook": False,
    "fetchOracleRound": False,
    "fetchOracleHistory": False,
    "fetchHistoricalPrices": True,
}


def _record(response_factory):
    """Record (method, path, raw path, params, body) and return a fixed response."""
    seen: dict[str, Any] = {"count": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["count"] += 1
        seen["method"] = request.method
        seen["host"] = request.url.host
        seen["path"] = request.url.path
        seen["raw_path"] = request.url.raw_path.split(b"?", 1)[0].decode()
        seen["params"] = dict(request.url.params)
        seen["body"] = request.content
        return response_factory()

    return handler, seen


def _feeds(handler) -> FeedsClient:
    return make_client(handler).feeds


def test_feeds_is_a_namespace_on_the_reads_origin() -> None:
    handler, seen = _record(lambda: ok([]))
    client = make_client(handler, exec_base_url="https://exec.test")

    assert isinstance(client.feeds, FeedsClient)
    client.feeds.list()

    assert seen["host"] == "api.test"


def test_list_returns_the_feed_directory() -> None:
    directory = [
        {"feed": "binance", "description": "Binance spot market prices", "capabilities": CAPABILITIES}
    ]
    handler, seen = _record(lambda: ok(directory))

    feeds = _feeds(handler).list()

    assert seen["method"] == "GET"
    assert seen["path"] == "/api/feeds"
    assert seen["params"] == {}
    assert feeds == directory
    assert feeds[0]["capabilities"]["fetchOrderBook"] is False


def test_load_markets_returns_markets_keyed_by_pair() -> None:
    markets = {
        "BTC/USDT": {
            "id": "BTCUSDT",
            "symbol": "BTC/USDT",
            "base": "BTC",
            "quote": "USDT",
            "active": True,
            "type": "spot",
        }
    }
    handler, seen = _record(lambda: ok(markets))

    result = _feeds(handler).load_markets("binance")

    assert seen["method"] == "GET"
    assert seen["path"] == "/api/feeds/binance/loadMarkets"
    assert seen["params"] == {}
    assert result == markets


def test_fetch_ticker_sends_the_symbol() -> None:
    handler, seen = _record(lambda: ok(TICKER))

    ticker = _feeds(handler).fetch_ticker("binance", "BTC/USDT")

    assert seen["method"] == "GET"
    assert seen["path"] == "/api/feeds/binance/fetchTicker"
    assert seen["params"] == {"symbol": "BTC/USDT"}
    assert ticker == TICKER


def test_fetch_tickers_joins_symbols_as_csv() -> None:
    tickers = {"BTC/USDT": TICKER, "ETH/USDT": {**TICKER, "symbol": "ETH/USDT", "last": 3500.5}}
    handler, seen = _record(lambda: ok(tickers, meta=LIST_META))

    result = _feeds(handler).fetch_tickers("binance", ["BTC/USDT", "ETH/USDT"])

    assert seen["path"] == "/api/feeds/binance/fetchTickers"
    assert seen["params"] == {"symbols": "BTC/USDT,ETH/USDT"}
    assert result == tickers


@pytest.mark.parametrize("symbols", [None, [], ()])
def test_fetch_tickers_omits_symbols_for_the_whole_feed(symbols: Any) -> None:
    handler, seen = _record(lambda: ok({"BTC/USDT": TICKER}, meta=LIST_META))

    feeds = _feeds(handler)
    result = feeds.fetch_tickers("binance") if symbols is None else feeds.fetch_tickers("binance", symbols)

    assert seen["params"] == {}
    assert result == {"BTC/USDT": TICKER}


def test_fetch_tickers_rejects_a_bare_string_of_symbols() -> None:
    # A str is a sequence of characters: joining it would send "B,T,C,/,U,S,D,T".
    handler, seen = _record(lambda: ok({}))

    with pytest.raises(TypeError):
        _feeds(handler).fetch_tickers("binance", "BTC/USDT")  # type: ignore[arg-type]

    assert seen["count"] == 0


def test_fetch_oracle_round_sends_the_pair_as_symbol() -> None:
    handler, seen = _record(lambda: ok(ROUND))

    oracle_round = _feeds(handler).fetch_oracle_round("chainlink", "BTC/USD")

    assert seen["method"] == "GET"
    assert seen["path"] == "/api/feeds/chainlink/fetchOracleRound"
    # `symbol` is the documented parameter; the older `feed` query alias is deprecated.
    assert seen["params"] == {"symbol": "BTC/USD"}
    assert oracle_round == ROUND
    assert oracle_round["roundId"] == "18446744073709551617"


def test_fetch_oracle_history_keeps_the_list_meta() -> None:
    meta = {**LIST_META, "provenance": {"source": "chainlink-onchain"}}
    handler, seen = _record(lambda: ok([ROUND, {**ROUND, "roundId": "18446744073709551616"}], meta=meta))

    rounds = _feeds(handler).fetch_oracle_history("chainlink", "BTC/USD", limit=2)

    assert seen["path"] == "/api/feeds/chainlink/fetchOracleHistory"
    assert seen["params"] == {"symbol": "BTC/USD", "limit": "2"}
    assert isinstance(rounds, PageList)
    assert [r["roundId"] for r in rounds] == ["18446744073709551617", "18446744073709551616"]
    assert rounds.meta == meta


def test_fetch_oracle_history_omits_limit_by_default() -> None:
    handler, seen = _record(lambda: ok([], meta={**LIST_META, "asOf": None}))

    rounds = _feeds(handler).fetch_oracle_history("chainlink", "ETH/USD")

    assert seen["params"] == {"symbol": "ETH/USD"}
    assert rounds == []
    assert rounds.meta["asOf"] is None


def test_fetch_historical_prices_sends_the_window() -> None:
    handler, seen = _record(lambda: ok([TICKER], meta=LIST_META))

    prices = _feeds(handler).fetch_historical_prices(
        "binance",
        {
            "symbol": "BTC/USDT",
            "fromTimestamp": 1795690800,
            "untilTimestamp": 1795694400,
            "maxSize": 500,
            "order": "asc",
        },
    )

    assert seen["method"] == "GET"
    assert seen["path"] == "/api/feeds/binance/fetchHistoricalPrices"
    assert seen["params"] == {
        "symbol": "BTC/USDT",
        "fromTimestamp": "1795690800",
        "untilTimestamp": "1795694400",
        "maxSize": "500",
        "order": "asc",
    }
    assert isinstance(prices, PageList)
    assert prices == [TICKER]
    assert prices.meta == LIST_META


def test_fetch_historical_prices_omits_unset_bounds_and_never_echoes_the_feed() -> None:
    handler, seen = _record(lambda: ok([], meta={**LIST_META, "asOf": None}))

    prices = _feeds(handler).fetch_historical_prices(
        "chainlink", {"symbol": "BTC/USD", "fromTimestamp": None}
    )

    assert seen["params"] == {"symbol": "BTC/USD"}
    assert prices == []


@pytest.mark.parametrize(
    ("call", "verb", "data"),
    [
        (lambda feeds: feeds.load_markets("bin/ance"), "loadMarkets", []),
        (lambda feeds: feeds.fetch_ticker("bin/ance", "BTC/USDT"), "fetchTicker", {}),
        (lambda feeds: feeds.fetch_tickers("bin/ance"), "fetchTickers", {}),
        (lambda feeds: feeds.fetch_oracle_round("bin/ance", "BTC/USD"), "fetchOracleRound", {}),
        (lambda feeds: feeds.fetch_oracle_history("bin/ance", "BTC/USD"), "fetchOracleHistory", []),
        (
            lambda feeds: feeds.fetch_historical_prices("bin/ance", {"symbol": "BTC/USD"}),
            "fetchHistoricalPrices",
            [],
        ),
    ],
)
def test_the_feed_path_segment_is_url_encoded(call, verb: str, data: object) -> None:
    handler, seen = _record(lambda: ok(data))

    call(_feeds(handler))

    assert seen["raw_path"] == f"/api/feeds/bin%2Fance/{verb}"


@pytest.mark.parametrize(
    ("status", "code", "error_type"),
    [
        (400, "VALIDATION_ERROR", ValidationError),
        (404, "FEED_NOT_FOUND", NotFoundError),
        (501, "NOT_SUPPORTED", NotSupportedError),
        (502, "FEED_UPSTREAM", ServerError),
        (503, "FEEDS_UNAVAILABLE", ServerError),
    ],
)
def test_feed_errors_map_to_typed_errors(status: int, code: str, error_type: type[Exception]) -> None:
    handler, _ = _record(lambda: err(status, code, retryable=status >= 502))

    with pytest.raises(error_type) as excinfo:
        _feeds(handler).fetch_oracle_round("binance", "BTC/USD")

    assert excinfo.value.code == code  # type: ignore[attr-defined]


def test_the_dark_feature_flag_is_a_typed_feature_disabled_error() -> None:
    handler, _ = _record(lambda: err(503, "FEEDS_UNAVAILABLE", retryable=True))

    with pytest.raises(FeatureDisabledError):
        _feeds(handler).list()


def test_feed_types_are_exported_and_match_openapi() -> None:
    public = {
        "FeedCapabilities",
        "FeedDirectoryEntry",
        "FeedListMeta",
        "FeedMarket",
        "FeedName",
        "FeedOracleRound",
        "FeedProvenance",
        "FeedProvenanceSource",
        "FeedTicker",
        "FetchFeedHistoricalPricesParams",
        "FeedsClient",
    }
    assert public <= set(predictefy.__all__)
    for name in public - {"FeedsClient"}:
        assert getattr(predictefy, name) is getattr(feeds_mod, name)

    assert set(get_args(feeds_mod.FeedName)) == {"binance", "chainlink"}
    assert set(get_args(feeds_mod.FeedProvenanceSource)) == {
        "binance-rest",
        "binance-ws",
        "chainlink-onchain",
    }
    assert set(get_type_hints(feeds_mod.FeedCapabilities)) == set(CAPABILITIES)
    assert feeds_mod.FeedTicker.__required_keys__ == {"symbol", "asOf", "provenance"}
    assert set(TICKER) <= set(get_type_hints(feeds_mod.FeedTicker))
    assert feeds_mod.FeedOracleRound.__required_keys__ == set(ROUND)
    assert feeds_mod.FeedMarket.__required_keys__ == {"id", "symbol", "base", "quote", "active", "type"}
    assert feeds_mod.FeedMarket.__optional_keys__ == {"info"}
    assert feeds_mod.FeedListMeta.__required_keys__ == {"asOf", "provenance", "cached"}
    assert feeds_mod.FetchFeedHistoricalPricesParams.__required_keys__ == {"symbol"}
    assert feeds_mod.FetchFeedHistoricalPricesParams.__optional_keys__ == {
        "fromTimestamp",
        "untilTimestamp",
        "maxSize",
        "order",
    }
