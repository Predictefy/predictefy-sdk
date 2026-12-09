"""Movers preserve captured deltas, bounded pages, and unavailable errors."""

from copy import deepcopy

import httpx
import pytest

from helpers import err, make_client, ok
from predictefy import PageList, PredictefyError


@pytest.mark.parametrize("venue", ["router", "kalshi"])
def test_fetch_movers_wire_and_bounded_page(venue: str) -> None:
    market = {
        "marketId": "kalshi:m1",
        "title": "Fixture market",
        "description": "",
        "createdAt": None,
        "volume24h": 150,
        "liquidity": 50,
        "imageResolved": None,
        "imageSource": None,
        "sourceExchange": "kalshi",
        "outcomes": [
            {"outcomeId": "yes", "label": "Yes", "price": 0.4, "priceChange7d": -0.1},
            {"outcomeId": "no", "label": "No", "price": 0.6, "priceChange7d": 0.1},
        ],
        "mover": {
            "outcomeId": "yes", "window": "7d", "change": -0.1, "unit": "probability_delta"
        },
    }
    meta = {
        "asOf": "2026-10-19T12:00:00.000Z",
        "provenance": {"source": "fixture"},
        "generation": 7,
        "coverage": {
            window: {
                "eligible": 2, "evaluated": 2, "withValue": 2,
                "oldestEvaluatedAtMs": 1792411200000,
            }
            for window in ("1m", "5m", "15m", "1h", "6h", "24h", "7d", "30d")
        },
        "bounded": True,
        "resultLimit": 10000,
        "truncated": True,
    }
    page = {"limit": 500, "offset": 0, "total": 10000, "hasMore": True, "nextCursor": "movers-2"}
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return ok([market], meta=meta, page=page)

    params = {
        "window": "7d", "direction": "losers", "venues": ["kalshi"],
        "volume24hMin": 100, "volume24hMax": 200, "liquidityMin": 0,
        "priceMin": 0, "priceMax": 1, "limit": 500,
    }
    original = deepcopy(params)
    with make_client(handler) as client:
        rows = getattr(client, venue).fetch_movers(params)

    assert requests[0].method == "GET"
    assert requests[0].url.path == f"/api/{venue}/fetchMovers"
    assert dict(requests[0].url.params) == {
        "window": "7d", "direction": "losers", "venues": "kalshi",
        "volume24hMin": "100", "volume24hMax": "200", "liquidityMin": "0",
        "priceMin": "0", "priceMax": "1", "limit": "500",
    }
    assert params == original
    assert isinstance(rows, PageList)
    assert rows == [market]
    assert rows[0]["mover"] == {
        "outcomeId": "yes", "window": "7d", "change": -0.1, "unit": "probability_delta"
    }
    assert rows[0]["outcomes"][0]["priceChange7d"] == -0.1
    assert rows.meta == meta
    assert rows.page == page
    assert rows.next_cursor == "movers-2"


def test_fetch_movers_relative_profile_reaches_the_wire_and_returns_intact() -> None:
    # 2026-10-29 (card 563): profile must survive query serialization, and the relative row
    # plus its measuredCoverage acknowledgements must pass through unchanged.
    mover = {
        "marketKey": "kalshi:m1",
        "outcomeId": "yes",
        "window": "24h",
        "change": 0.125,
        "unit": "relative_change",
        "profile": "landing-relative24h-v1",
        "referencePrice": 0.4,
        "currentPrice": 0.45,
        "referenceAtMs": 1792400000000,
        "currentAtMs": 1792486400000,
        "evaluatedAtMs": 1792486401000,
        "currentSource": "tape",
        "nativeOutcomeIndex": 0,
    }
    market = {
        "marketId": "kalshi:m1",
        "title": "Fixture market",
        "description": "",
        "createdAt": None,
        "volume24h": 150,
        "liquidity": 50,
        "imageResolved": None,
        "imageSource": None,
        "sourceExchange": "kalshi",
        "outcomes": [
            {"outcomeId": "yes", "label": "Yes", "price": 0.45},
            {"outcomeId": "no", "label": "No", "price": 0.55},
        ],
        "mover": mover,
    }
    measured_coverage = {"kalshi": {"eligible": 2, "measured": 1, "unavailable": 1}}
    meta = {
        "asOf": "2026-10-20T12:00:00.000Z",
        "provenance": {"source": "fixture"},
        "generation": 8,
        "coverage": {
            window: {
                "eligible": 2, "evaluated": 2, "withValue": 2,
                "oldestEvaluatedAtMs": 1792486401000,
            }
            for window in ("1m", "5m", "15m", "1h", "6h", "24h", "7d", "30d")
        },
        "bounded": True,
        "resultLimit": 10000,
        "truncated": False,
        "profile": "landing-relative24h-v1",
        "unit": "relative_change",
        "window": "24h",
        "rowPolicy": "representative-sxbet-predictfun-hyperliquid-native-v1",
        "volumePolicy": "native-24h-floor-v1",
        "volume24hMin": 500,
        "venues": ["kalshi"],
        "measuredCoverage": measured_coverage,
    }
    page = {"limit": 4, "offset": 0, "total": 1, "hasMore": False}
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return ok([market], meta=meta, page=page)

    params = {"profile": "landing-relative24h-v1", "limit": 4}
    original = deepcopy(params)
    with make_client(handler) as client:
        rows = client.router.fetch_movers(params)

    assert requests[0].url.path == "/api/router/fetchMovers"
    assert dict(requests[0].url.params) == {"profile": "landing-relative24h-v1", "limit": "4"}
    assert params == original
    assert rows == [market]
    assert rows[0]["mover"]["unit"] == "relative_change"
    assert rows.meta == meta
    assert (rows.meta or {})["measuredCoverage"] == measured_coverage
    assert rows.page == page


@pytest.mark.parametrize("venue", ["router", "polymarket"])
def test_fetch_movers_preserves_unavailable_error(venue: str) -> None:
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return err(503, "MOVERS_UNAVAILABLE", "coverage unavailable", retryable=True)

    with make_client(handler) as client:
        with pytest.raises(PredictefyError) as excinfo:
            getattr(client, venue).fetch_movers()

    assert len(requests) == 1
    assert requests[0].url.path == f"/api/{venue}/fetchMovers"
    assert not requests[0].url.params
    assert excinfo.value.status == 503
    assert excinfo.value.code == "MOVERS_UNAVAILABLE"
    assert excinfo.value.message == "coverage unavailable"
    assert excinfo.value.retryable is True


def test_fetch_movers_continuation_keeps_controls_and_repeated_venues() -> None:
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return ok([], page={"limit": 2, "total": 2, "hasMore": False})

    params = {
        "window": "7d", "direction": "losers", "venues": ["kalshi", "polymarket"],
        "volume24hMin": 100, "volume24hMax": 200, "limit": 2,
        "cursor": "movers-2", "snapshotTTL": 0,
    }
    original = deepcopy(params)
    with make_client(handler) as client:
        rows = client.router.fetch_movers(params)

    assert requests[0].url.params.get_list("venues") == ["kalshi", "polymarket"]
    assert dict(requests[0].url.params) == {
        "window": "7d", "direction": "losers", "venues": "kalshi",
        "volume24hMin": "100", "volume24hMax": "200", "limit": "2",
        "cursor": "movers-2", "snapshotTTL": "0",
    }
    assert params == original
    assert rows == []
    assert rows.page == {"limit": 2, "total": 2, "hasMore": False}
    assert rows.next_cursor is None


# WHY (2026-11-06, card 755): An omitted server field remains unknown in either SDK.
@pytest.mark.parametrize("freshness", ["fresh", "bounded_stale", None])
def test_freshness_disclosure(freshness: str | None) -> None:
    meta: dict[str, object] = {"asOf": "2026-11-06T18:00:00.000Z"}
    if freshness is not None:
        meta.update({
            "freshness": freshness,
            "ageSeconds": 1200 if freshness == "fresh" else 2520,
            "hardExpiresAt": "2026-11-06T19:30:00.000Z",
        })

    def handler(request: httpx.Request) -> httpx.Response:
        return ok([], meta=meta)

    with make_client(handler) as client:
        for rows in [client.router.fetch_movers(), client.router.fetch_markets({"sort": "priceChange24h"})]:
            assert rows.meta == meta
            if freshness is None:
                assert all(key not in rows.meta for key in ("freshness", "ageSeconds", "hardExpiresAt"))
            else:
                assert rows.meta["freshness"] == freshness
                assert rows.meta["ageSeconds"] == (1200 if freshness == "fresh" else 2520)
                assert rows.meta["hardExpiresAt"] == "2026-11-06T19:30:00.000Z"


def test_freshness_fields_are_not_required() -> None:
    from predictefy.client import MoverResponseMeta

    fields = {"freshness", "ageSeconds", "hardExpiresAt"}
    assert fields <= MoverResponseMeta.__optional_keys__
    assert fields.isdisjoint(MoverResponseMeta.__required_keys__)
