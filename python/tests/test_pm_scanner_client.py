"""Unit tests for the six /v1/pm-scanner/* feeds wired onto Predictefy."""

from __future__ import annotations

import json
import math
import traceback
from collections.abc import Callable
from typing import Any, get_type_hints

import httpx
import predictefy
import predictefy._pm_scanner_validators as pm_scanner_validators
import predictefy.pm_scanner as pm_scanner_mod
import pytest
from predictefy import (
    AuthenticationError,
    FeatureDisabledError,
    InsufficientCreditsError,
    NetworkError,
    NotFoundError,
    PmScannerArbitrageAssessment,
    PmScannerArbitrageKind,
    PmScannerArbitrageLeg,
    PmScannerArbitrageOpportunity,
    PmScannerArbitragePage,
    PmScannerArbitrageParams,
    PmScannerBestOddsPage,
    PmScannerBestOddsParams,
    PmScannerBestOddsRow,
    PmScannerBodyKind,
    PmScannerCurveRow,
    PmScannerDiscreteLineKind,
    PmScannerFeed,
    PmScannerFeedFilterParams,
    PmScannerLabel,
    PmScannerLadderFilterParams,
    PmScannerLadderRef,
    PmScannerLeg,
    PmScannerLineMovementKind,
    PmScannerLineMovementRow,
    PmScannerLineMovementsPage,
    PmScannerLineMovementsParams,
    PmScannerLineRule,
    PmScannerLowHoldClass,
    PmScannerLowHoldPage,
    PmScannerLowHoldParams,
    PmScannerLowHoldRow,
    PmScannerMiddleClass,
    PmScannerMiddleRange,
    PmScannerMiddleRow,
    PmScannerMiddlesPage,
    PmScannerMiddlesParams,
    PmScannerPage,
    PmScannerPageBase,
    PmScannerPageStatus,
    PmScannerPagingParams,
    PmScannerPlusEvPage,
    PmScannerPlusEvParams,
    PmScannerPlusEvRow,
    PmScannerPriceBasis,
    PmScannerPushPolicy,
    PmScannerUnavailablePage,
    Predictefy,
    PredictefyError,
    RateLimitError,
    PlanRequiredError,
    ScopeError,
    ServerError,
    ValidationError,
    __version__,
)

ISO_TS = "2026-12-07T12:00:00.000Z"

FEEDS: tuple[tuple[str, str, type[Any], type[Any]], ...] = (
    ("fetch_pm_scanner_arbitrage", "/v1/pm-scanner/arbitrage", PmScannerArbitrageParams, PmScannerArbitragePage),
    ("fetch_pm_scanner_middles", "/v1/pm-scanner/middles", PmScannerMiddlesParams, PmScannerMiddlesPage),
    ("fetch_pm_scanner_plus_ev", "/v1/pm-scanner/plus-ev", PmScannerPlusEvParams, PmScannerPlusEvPage),
    ("fetch_pm_scanner_low_hold", "/v1/pm-scanner/low-hold", PmScannerLowHoldParams, PmScannerLowHoldPage),
    ("fetch_pm_scanner_best_odds", "/v1/pm-scanner/best-odds", PmScannerBestOddsParams, PmScannerBestOddsPage),
    (
        "fetch_pm_scanner_line_movements",
        "/v1/pm-scanner/line-movements",
        PmScannerLineMovementsParams,
        PmScannerLineMovementsPage,
    ),
)

PUBLIC_PM_SCANNER_TYPES: tuple[tuple[str, object], ...] = (
    ("PmScannerArbitrageAssessment", PmScannerArbitrageAssessment),
    ("PmScannerArbitrageKind", PmScannerArbitrageKind),
    ("PmScannerArbitrageLeg", PmScannerArbitrageLeg),
    ("PmScannerArbitrageOpportunity", PmScannerArbitrageOpportunity),
    ("PmScannerArbitragePage", PmScannerArbitragePage),
    ("PmScannerArbitrageParams", PmScannerArbitrageParams),
    ("PmScannerBestOddsPage", PmScannerBestOddsPage),
    ("PmScannerBestOddsParams", PmScannerBestOddsParams),
    ("PmScannerBestOddsRow", PmScannerBestOddsRow),
    ("PmScannerBodyKind", PmScannerBodyKind),
    ("PmScannerCurveRow", PmScannerCurveRow),
    ("PmScannerDiscreteLineKind", PmScannerDiscreteLineKind),
    ("PmScannerFeed", PmScannerFeed),
    ("PmScannerFeedFilterParams", PmScannerFeedFilterParams),
    ("PmScannerLabel", PmScannerLabel),
    ("PmScannerLadderFilterParams", PmScannerLadderFilterParams),
    ("PmScannerLadderRef", PmScannerLadderRef),
    ("PmScannerLeg", PmScannerLeg),
    ("PmScannerLineMovementKind", PmScannerLineMovementKind),
    ("PmScannerLineMovementRow", PmScannerLineMovementRow),
    ("PmScannerLineMovementsPage", PmScannerLineMovementsPage),
    ("PmScannerLineMovementsParams", PmScannerLineMovementsParams),
    ("PmScannerLineRule", PmScannerLineRule),
    ("PmScannerLowHoldClass", PmScannerLowHoldClass),
    ("PmScannerLowHoldPage", PmScannerLowHoldPage),
    ("PmScannerLowHoldParams", PmScannerLowHoldParams),
    ("PmScannerLowHoldRow", PmScannerLowHoldRow),
    ("PmScannerMiddleClass", PmScannerMiddleClass),
    ("PmScannerMiddleRange", PmScannerMiddleRange),
    ("PmScannerMiddleRow", PmScannerMiddleRow),
    ("PmScannerMiddlesPage", PmScannerMiddlesPage),
    ("PmScannerMiddlesParams", PmScannerMiddlesParams),
    ("PmScannerPage", PmScannerPage),
    ("PmScannerPageBase", PmScannerPageBase),
    ("PmScannerPageStatus", PmScannerPageStatus),
    ("PmScannerPagingParams", PmScannerPagingParams),
    ("PmScannerPlusEvPage", PmScannerPlusEvPage),
    ("PmScannerPlusEvParams", PmScannerPlusEvParams),
    ("PmScannerPlusEvRow", PmScannerPlusEvRow),
    ("PmScannerPriceBasis", PmScannerPriceBasis),
    ("PmScannerPushPolicy", PmScannerPushPolicy),
    ("PmScannerUnavailablePage", PmScannerUnavailablePage),
)


def _make_client(
    handler: Callable[[httpx.Request], httpx.Response],
    *,
    api_key: str = "pk_test_pm_scanner",
    retry_on_429: bool = True,
    sleep: Callable[[int], None] | None = None,
) -> Predictefy:
    return Predictefy(
        api_key=api_key,
        base_url="https://api.test",
        retry_on_429=retry_on_429,
        transport=httpx.MockTransport(handler),
        sleep=sleep or (lambda _ms: None),
    )


def _record(
    factory: Callable[[], httpx.Response],
) -> tuple[Callable[[httpx.Request], httpx.Response], dict[str, Any]]:
    seen: dict[str, Any] = {"count": 0, "requests": []}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["count"] += 1
        entry = {
            "method": request.method,
            "path": request.url.path,
            "params": dict(request.url.params),
            "query": request.url.query,
            "auth": request.headers.get("authorization", ""),
            "ua": request.headers.get("user-agent", ""),
            "body": json.loads(request.content) if request.content else None,
        }
        seen.update(entry)
        seen["requests"].append(entry)
        return factory()

    return handler, seen


def _page(items: list[Any] | None = None, **overrides: Any) -> dict[str, Any]:
    rows = [] if items is None else items
    body: dict[str, Any] = {
        "status": "ok",
        "snapshotGeneratedAtMs": 1_000,
        "snapshotExpiresAtMs": 31_000,
        "total": len(rows),
        "limit": 50,
        "offset": 0,
        "hasMore": False,
        "items": rows,
    }
    body.update(overrides)
    return body


def _unavailable_page(**overrides: Any) -> dict[str, Any]:
    body = _page(
        [],
        status="unavailable",
        snapshotGeneratedAtMs=None,
        snapshotExpiresAtMs=None,
        total=0,
        hasMore=False,
    )
    body.update(overrides)
    return body


def _err(
    status: int,
    code: str,
    message: str = "boom",
    *,
    retryable: bool = False,
    exchange: str | None = None,
    headers: dict[str, str] | None = None,
) -> httpx.Response:
    error: dict[str, Any] = {"code": code, "message": message, "retryable": retryable}
    if exchange is not None:
        error["exchange"] = exchange
    return httpx.Response(status, json={"success": False, "error": error}, headers=headers or {})


def _indicative_arb_row(**overrides: Any) -> dict[str, Any]:
    row: dict[str, Any] = {
        "opportunityId": "arb|two_way|kalshi:m1|polymarket:m2",
        "kind": "two_way",
        "shape": "yes_no",
        "outcomes": ["home", "away"],
        "line": None,
        "period": None,
        "matchScore": 91.0,
        "fixtureId": "fx1",
        "lineTeamId": None,
        "participantId": None,
        "stat": None,
        "venues": ["kalshi", "polymarket"],
        "executable": False,
        "label": "indicative price discrepancy",
        "contracts": None,
        "netEdge": None,
        "roi": None,
        "asOf": ISO_TS,
        "reasons": ["no_positive_edge"],
        "assessment": None,
    }
    row.update(overrides)
    return row


def _exec_arb_row(**overrides: Any) -> dict[str, Any]:
    leg_a = {
        "venue": "kalshi",
        "canonicalMarketId": "kalshi:m1",
        "side": "yes",
        "asOf": ISO_TS,
        "bookSource": "ws",
        "live": True,
        "executable": True,
        "reasons": [],
        "vwap": 0.45,
        "cost": 45.0,
        "fee": 0.5,
        "filled": 100.0,
        "fullyFilled": True,
    }
    leg_b = {
        "venue": "polymarket",
        "canonicalMarketId": "polymarket:m2",
        "side": "no",
        "asOf": ISO_TS,
        "bookSource": "ws",
        "live": True,
        "executable": True,
        "reasons": [],
        "vwap": 0.45,
        "cost": 45.0,
        "fee": 0.5,
        "filled": 100.0,
        "fullyFilled": True,
    }
    row: dict[str, Any] = {
        "opportunityId": "arb|two_way|kalshi:m1|polymarket:m2",
        "kind": "two_way",
        "shape": "yes_no",
        "outcomes": ["home", "away"],
        "line": None,
        "period": None,
        "matchScore": 95.0,
        "fixtureId": "fx1",
        "lineTeamId": None,
        "participantId": None,
        "stat": None,
        "venues": ["kalshi", "polymarket"],
        "executable": True,
        "label": "arbitrage",
        "contracts": 100.0,
        "netEdge": 8.9,
        "roi": 0.0977,
        "asOf": ISO_TS,
        "reasons": [],
        "assessment": {
            "contracts": 100.0,
            "legs": [leg_a, leg_b],
            "payouts": [100.0, 100.0],
            "payout": 100.0,
            "settlementFee": 0.0,
            "networkFee": 0.1,
            "totalCost": 91.1,
            "netEdge": 8.9,
            "roi": 0.0977,
            "executable": True,
            "reasons": [],
            "label": "arbitrage",
        },
    }
    row.update(overrides)
    return row


def _plus_ev_row(**overrides: Any) -> dict[str, Any]:
    row: dict[str, Any] = {
        "ladderKey": "l1",
        "fixtureId": "fx1",
        "marketType": "total",
        "period": "full",
        "lineTeamId": None,
        "participantId": None,
        "stat": None,
        "rowKey": "r1",
        "selectionKey": "sel2|x",
        "target": {
            "venue": "kalshi",
            "marketId": "m1",
            "marketPk": "kalshi:m1",
            "outcomeIndex": 0,
            "purchasedSide": "yes",
            "tokenId": "t1",
            "rule": {"kind": "over", "line": 2.5},
            "price": 0.42,
            "depth": 100.0,
            "asOf": ISO_TS,
        },
        "contracts": 10.0,
        "fairProbability": 0.5,
        "winProbability": 0.47,
        "evPerContract": 0.05,
        "evTotal": 0.5,
        "evRoi": 0.11,
        "confidence": 0.9,
        "sourceVenues": ["kalshi", "polymarket"],
        "label": "indicative price discrepancy",
        "asOf": ISO_TS,
        "expiresAtMs": 31_000,
    }
    row.update(overrides)
    return row


def _leg(**overrides: Any) -> dict[str, Any]:
    leg: dict[str, Any] = {
        "venue": "kalshi",
        "marketId": "KXTOT-26DEC07-O2.5",
        "marketPk": "kalshi:KXTOT-26DEC07-O2.5",
        "outcomeIndex": 0,
        "purchasedSide": "yes",
        "tokenId": "kalshi:KXTOT-26DEC07-O2.5:yes",
        "rule": {"kind": "over", "line": 2.5},
        "price": 0.42,
        "depth": 100.0,
        "asOf": ISO_TS,
    }
    leg.update(overrides)
    return leg


def _middles_row(**overrides: Any) -> dict[str, Any]:
    leg_b = _leg(
        venue="polymarket",
        marketId="pm-tot-3.5",
        marketPk="polymarket:pm-tot-3.5",
        outcomeIndex=1,
        tokenId="polymarket:pm-tot-3.5:under",
        rule={"kind": "under", "line": 3.5, "pushPolicy": "refund"},
        price=0.48,
    )
    row: dict[str, Any] = {
        "rowKey": "mid|soccer|f1|total|full",
        "ladderKey": "soccer|f1|total|full",
        "fixtureId": "f1",
        "marketType": "total",
        "period": "full",
        "lineTeamId": None,
        "participantId": None,
        "stat": None,
        "classification": "guaranteed_middle",
        "isGuaranteed": True,
        "label": "indicative price discrepancy",
        "contracts": 100.0,
        "worstCasePayoff": 10.0,
        "bestCasePayoff": 110.0,
        "totalCapitalAtRisk": 90.0,
        "effectiveHold": -0.111111,
        "doubleWinProfit": 110.0,
        "middleRange": {"from": 2.5, "to": 3.5},
        "legs": [_leg(), leg_b],
        "asOf": ISO_TS,
        "expiresAtMs": 1_796_644_830_000,
    }
    row.update(overrides)
    return row


def _low_hold_row(**overrides: Any) -> dict[str, Any]:
    row: dict[str, Any] = {
        "rowKey": "low|soccer|f1|total|full",
        "ladderKey": "soccer|f1|total|full",
        "fixtureId": "f1",
        "marketType": "total",
        "period": "full",
        "lineTeamId": None,
        "participantId": None,
        "stat": None,
        "classification": "low_hold",
        "isGuaranteed": False,
        "label": "indicative price discrepancy",
        "contracts": 100.0,
        "worstCasePayoff": -1.0,
        "bestCasePayoff": 99.0,
        "totalCapitalAtRisk": 101.0,
        "effectiveHold": 0.01,
        "doubleWinProfit": None,
        "middleRange": None,
        "legs": [_leg()],
        "asOf": ISO_TS,
        "expiresAtMs": 1_796_644_830_000,
    }
    row.update(overrides)
    return row


def _best_odds_row(**overrides: Any) -> dict[str, Any]:
    row: dict[str, Any] = {
        "rowKey": "best|soccer|f1|total|full|1",
        "selectionKey": "sel2|f1|total|full|over|2.5",
        "ladderKey": "soccer|f1|total|full",
        "fixtureId": "f1",
        "marketType": "total",
        "period": "full",
        "lineTeamId": None,
        "participantId": None,
        "stat": None,
        "rank": 1,
        "quote": _leg(),
        "expiresAtMs": 1_796_644_830_000,
    }
    row.update(overrides)
    return row


def _line_movement_row(**overrides: Any) -> dict[str, Any]:
    row: dict[str, Any] = {
        "rowKey": "move|venuePrice|f1|kalshi|m1",
        "kind": "venuePrice",
        "fixtureId": "f1",
        "marketType": "total",
        "period": "full",
        "lineTeamId": None,
        "line": 2.5,
        "selection": "over",
        "venue": "kalshi",
        "marketId": "KXTOT-26DEC07-O2.5",
        "outcomeId": "kalshi:KXTOT-26DEC07-O2.5:yes",
        "priceBasis": "net",
        "from": 4100.0,
        "to": 4200.0,
        "fromTs": "2026-12-07T11:50:00.000Z",
        "toTs": ISO_TS,
        "expiresAtMs": 1_796_644_830_000,
    }
    row.update(overrides)
    return row


FEED_ROW_MATRIX: tuple[tuple[str, str, Callable[[], dict[str, Any]], Callable[[object], bool]], ...] = (
    ("arbitrage", "fetch_pm_scanner_arbitrage", _indicative_arb_row, pm_scanner_mod.is_pm_scanner_arbitrage_item),
    ("middles", "fetch_pm_scanner_middles", _middles_row, pm_scanner_validators.is_pm_scanner_middles_item),
    ("plus-ev", "fetch_pm_scanner_plus_ev", _plus_ev_row, pm_scanner_validators.is_pm_scanner_plus_ev_item),
    ("low-hold", "fetch_pm_scanner_low_hold", _low_hold_row, pm_scanner_validators.is_pm_scanner_low_hold_item),
    ("best-odds", "fetch_pm_scanner_best_odds", _best_odds_row, pm_scanner_validators.is_pm_scanner_best_odds_item),
    (
        "line-movements",
        "fetch_pm_scanner_line_movements",
        _line_movement_row,
        pm_scanner_validators.is_pm_scanner_line_movements_item,
    ),
)


@pytest.mark.parametrize(("method_name", "path", "params_type", "page_type"), FEEDS)
def test_all_six_feeds_default_request_and_bare_page_return(
    method_name: str,
    path: str,
    params_type: type[Any],
    page_type: type[Any],
) -> None:
    expected = _page([])
    handler, seen = _record(lambda: httpx.Response(200, json=expected))
    client = _make_client(handler)

    result = getattr(client, method_name)()

    assert seen["count"] == 1
    assert seen["method"] == "GET"
    assert seen["path"] == path
    assert seen["params"] == {}
    assert seen["query"] == b""
    assert seen["body"] is None
    assert seen["auth"] == "Bearer pk_test_pm_scanner"
    assert seen["ua"] == f"predictefy-python/{__version__}"
    assert result == expected
    assert "data" not in result

    hints = get_type_hints(getattr(Predictefy, method_name))
    assert hints["return"] is page_type
    assert params_type in getattr(hints["params"], "__args__", ())


def test_all_six_feeds_serialize_snake_case_and_mapping_queries() -> None:
    expected_page = _page([_plus_ev_row()], total=9, hasMore=True)
    handler, seen = _record(lambda: httpx.Response(200, json=_page([])))
    client = _make_client(handler)

    client.fetch_pm_scanner_arbitrage(
        kind="three_way_1x2",
        venue="kalshi",
        fixture_id="fx 1",
        executable_only=True,
        min_net_edge=-0.0,
        min_roi=1e-7,
        limit=25,
        offset=50_000,
    )
    client.fetch_pm_scanner_middles(
        {
            "guaranteedOnly": True,
            "classification": "guaranteed_middle",
            "minDoubleWinProfit": 1.5,
            "stat": "points",
            "participantId": "p1",
        }
    )
    client.fetch_pm_scanner_plus_ev(
        min_ev_roi=0.05,
        min_confidence=0.8,
        venue="kalshi",
        fixture_id="fx1",
        market_type="total",
        period="full",
        limit=10,
        offset=0,
    )
    client.fetch_pm_scanner_low_hold(
        {"maxEffectiveHold": 0.01, "classification": "zero_hold"},
        venue="polymarket",
    )
    client.fetch_pm_scanner_best_odds(selection_key="sel2|x", max_rank=3, period="full")
    client.fetch_pm_scanner_line_movements({"kind": "venuePrice", "marketType": "total"})

    reqs = seen["requests"]
    assert len(reqs) == 6
    assert reqs[0]["path"] == "/v1/pm-scanner/arbitrage"
    assert reqs[0]["params"] == {
        "kind": "three_way_1x2",
        "venue": "kalshi",
        "fixtureId": "fx 1",
        "executableOnly": "true",
        "minNetEdge": "0",
        "minRoi": "0.0000001",
        "limit": "25",
        "offset": "50000",
    }
    assert reqs[1]["path"] == "/v1/pm-scanner/middles"
    assert reqs[1]["params"] == {
        "guaranteedOnly": "true",
        "classification": "guaranteed_middle",
        "minDoubleWinProfit": "1.5",
        "stat": "points",
        "participantId": "p1",
    }
    assert reqs[2]["path"] == "/v1/pm-scanner/plus-ev"
    assert reqs[2]["params"] == {
        "minEvRoi": "0.05",
        "minConfidence": "0.8",
        "venue": "kalshi",
        "fixtureId": "fx1",
        "marketType": "total",
        "period": "full",
        "limit": "10",
        "offset": "0",
    }
    assert reqs[3]["path"] == "/v1/pm-scanner/low-hold"
    assert reqs[3]["params"] == {
        "maxEffectiveHold": "0.01",
        "classification": "zero_hold",
        "venue": "polymarket",
    }
    assert reqs[4]["path"] == "/v1/pm-scanner/best-odds"
    assert reqs[4]["params"] == {"selectionKey": "sel2|x", "maxRank": "3", "period": "full"}
    assert reqs[5]["path"] == "/v1/pm-scanner/line-movements"
    assert reqs[5]["params"] == {"kind": "venuePrice", "marketType": "total"}

    # Verify bare page rows and pagination fields survive intact without envelope unwrapping.
    ev_handler, _ = _record(lambda: httpx.Response(200, json=expected_page))
    ev_result = _make_client(ev_handler).fetch_pm_scanner_plus_ev()
    assert ev_result["status"] == "ok"
    assert ev_result["total"] == 9
    assert ev_result["hasMore"] is True
    assert ev_result["items"][0]["winProbability"] == 0.47
    assert "voidAssumption" not in PmScannerPlusEvRow.__required_keys__
    assert "voidAssumption" not in PmScannerPlusEvRow.__optional_keys__
    assert "includeLfmpVoidModel" not in PmScannerPlusEvParams.__optional_keys__


@pytest.mark.parametrize(("method_name", "_path", "_params_type", "_page_type"), FEEDS)
def test_503_bare_unavailable_page_raises_server_error_without_retry(
    method_name: str,
    _path: str,
    _params_type: type[Any],
    _page_type: type[Any],
) -> None:
    handler, seen = _record(
        lambda: httpx.Response(503, json=_unavailable_page(), headers={"retry-after": "5"})
    )
    client = _make_client(handler)

    with pytest.raises(ServerError) as excinfo:
        getattr(client, method_name)()

    assert seen["count"] == 1
    assert excinfo.value.status == 503
    assert excinfo.value.code == "HTTP_503"
    assert excinfo.value.retryable is True


def test_503_error_envelope_preserves_feature_disabled_error() -> None:
    handler, seen = _record(
        lambda: _err(503, "ARBITRAGE_UNAVAILABLE", "scanner dark", retryable=False)
    )
    client = _make_client(handler)

    with pytest.raises(FeatureDisabledError) as excinfo:
        client.fetch_pm_scanner_arbitrage()

    assert seen["count"] == 1
    assert excinfo.value.status == 503
    assert excinfo.value.code == "ARBITRAGE_UNAVAILABLE"
    assert excinfo.value.message == "scanner dark"
    assert excinfo.value.retryable is False


def test_503_non_json_proxy_body_maps_to_server_error() -> None:
    handler, seen = _record(lambda: httpx.Response(503, text="<html>Service Unavailable</html>"))
    client = _make_client(handler)

    with pytest.raises(ServerError) as excinfo:
        client.fetch_pm_scanner_middles()

    assert seen["count"] == 1
    assert excinfo.value.status == 503
    assert excinfo.value.code == "HTTP_503"


@pytest.mark.parametrize(
    "bad_503",
    [
        _unavailable_page(status="ok"),
        _unavailable_page(items=[_plus_ev_row()]),
        _unavailable_page(total=1),
        _unavailable_page(hasMore=True),
        _unavailable_page(snapshotGeneratedAtMs=5),
        {"error": "upstream unavailable"},
    ],
)
def test_503_malformed_bare_object_raises_invalid_response(bad_503: dict[str, Any]) -> None:
    handler, seen = _record(lambda: httpx.Response(503, json=bad_503))
    client = _make_client(handler)

    with pytest.raises(NetworkError) as excinfo:
        client.fetch_pm_scanner_middles()

    assert seen["count"] == 1
    assert excinfo.value.status == 503
    assert excinfo.value.code == "INVALID_RESPONSE"
    assert excinfo.value.retryable is False


@pytest.mark.parametrize(
    ("status", "code", "expected_cls"),
    [
        (400, "INVALID_QUERY", ValidationError),
        (401, "UNAUTHORIZED", AuthenticationError),
        (402, "INSUFFICIENT_CREDITS", InsufficientCreditsError),
        (403, "PLAN_REQUIRED", PlanRequiredError),
        (404, "ROUTE_NOT_FOUND", NotFoundError),
        (500, "INTERNAL_ERROR", ServerError),
        (502, "UPSTREAM_FAILURE", ServerError),
    ],
)
def test_standard_api_error_envelopes_map_to_exact_sdk_errors(
    status: int,
    code: str,
    expected_cls: type[PredictefyError],
) -> None:
    secret = "pk_secret_pm_scanner"
    handler, seen = _record(
        lambda: _err(
            status,
            code,
            f"denied for {secret}",
            retryable=(status >= 500),
            exchange="kalshi",
        )
    )
    client = _make_client(handler, api_key=secret)

    with pytest.raises(expected_cls) as excinfo:
        client.fetch_pm_scanner_plus_ev()

    assert seen["count"] == 1
    assert excinfo.value.status == status
    assert excinfo.value.code == code
    assert secret not in excinfo.value.message
    assert "[redacted]" in excinfo.value.message
    assert excinfo.value.exchange == "kalshi"


def test_429_retries_once_and_returns_bare_page() -> None:
    calls = {"n": 0}
    slept: list[int] = []
    expected = _page([_plus_ev_row()])

    def handler(_request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        if calls["n"] == 1:
            return _err(429, "RATE_LIMITED", retryable=True, headers={"retry-after": "1"})
        return httpx.Response(200, json=expected)

    client = _make_client(handler, sleep=slept.append)
    result = client.fetch_pm_scanner_plus_ev()

    assert calls["n"] == 2
    assert slept == [1000]
    assert result == expected


def test_429_declared_not_retryable_is_never_replayed() -> None:
    calls = {"n": 0}
    slept: list[int] = []

    def handler(_request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        return _err(429, "RATE_LIMITED", "quota exhausted", retryable=False, headers={"retry-after": "2"})

    client = _make_client(handler, sleep=slept.append)
    with pytest.raises(RateLimitError) as excinfo:
        client.fetch_pm_scanner_low_hold()

    assert calls["n"] == 1
    assert slept == []
    assert excinfo.value.status == 429
    assert excinfo.value.code == "RATE_LIMITED"
    assert excinfo.value.retryable is False
    assert excinfo.value.retry_after_ms == 2000


def test_429_retries_exhausted_raises_rate_limit_error() -> None:
    calls = {"n": 0}
    slept: list[int] = []

    def handler(_request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        return _err(429, "RATE_LIMITED", retryable=True, headers={"retry-after": "0"})

    client = _make_client(handler, sleep=slept.append)
    with pytest.raises(RateLimitError) as excinfo:
        client.fetch_pm_scanner_best_odds()

    assert calls["n"] == 2
    assert slept == [0]
    assert excinfo.value.status == 429
    assert excinfo.value.retryable is True
    assert excinfo.value.retry_after_ms == 0


def test_transport_error_wraps_as_network_error_with_redacted_key() -> None:
    secret = "pk_secret_transport"

    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError(f"dial failed for {secret}", request=request)

    client = _make_client(handler, api_key=secret)
    with pytest.raises(NetworkError) as excinfo:
        client.fetch_pm_scanner_line_movements()

    exc = excinfo.value
    assert exc.status == 0
    assert exc.code == "NETWORK_ERROR"
    assert exc.retryable is True
    assert "[redacted]" in exc.message
    assert exc.__cause__ is None
    rendered = "".join(traceback.format_exception(type(exc), exc, exc.__traceback__))
    assert secret not in rendered


@pytest.mark.parametrize(
    "response_factory",
    [
        lambda: httpx.Response(200, json={"success": True, "data": _page([])}),
        lambda: httpx.Response(200, json={"success": False, "error": {"code": "BOOM"}}),
        lambda: httpx.Response(200, json={"error": "upstream unavailable"}),
        lambda: httpx.Response(200, json=_page([], status="unavailable")),
        lambda: httpx.Response(200, json=_page([], limit=0)),
        lambda: httpx.Response(200, json=_page([], limit=201)),
        lambda: httpx.Response(200, json=_page([], offset=-1)),
        lambda: httpx.Response(200, json=_page([], hasMore=True)),
        lambda: httpx.Response(200, json={**_page([]), "items": {}}),
        lambda: httpx.Response(200, json=[]),
        lambda: httpx.Response(200, json="text"),
        lambda: httpx.Response(200, json=None),
        lambda: httpx.Response(200, text="<html>proxy error</html>"),
        lambda: httpx.Response(201, json=_page([])),
    ],
)
def test_malformed_2xx_bodies_raise_invalid_response(
    response_factory: Callable[[], httpx.Response],
) -> None:
    handler, seen = _record(response_factory)
    client = _make_client(handler)

    with pytest.raises(NetworkError) as excinfo:
        client.fetch_pm_scanner_middles()

    assert seen["count"] == 1
    assert excinfo.value.code == "INVALID_RESPONSE"
    assert excinfo.value.retryable is False


def test_arbitrage_accepts_valid_executable_and_indicative_items() -> None:
    valid_page = _page([_exec_arb_row(), _indicative_arb_row(asOf="2026-12-07T12:00:00+01:00")])
    handler, seen = _record(lambda: httpx.Response(200, json=valid_page))
    client = _make_client(handler)

    result = client.fetch_pm_scanner_arbitrage(kind="two_way")

    assert seen["count"] == 1
    assert result == valid_page
    assert result["items"][0]["label"] == "arbitrage"
    assert result["items"][1]["label"] == "indicative price discrepancy"


@pytest.mark.parametrize(
    "bad_item",
    [
        _indicative_arb_row(label="arbitrage"),
        _exec_arb_row(label="indicative price discrepancy"),
        _indicative_arb_row(asOf=None),
        _indicative_arb_row(asOf="2026-12-07T12:00:00"),
        _exec_arb_row(netEdge=0.0),
        _exec_arb_row(assessment=None),
    ],
)
def test_arbitrage_rejects_contradictory_or_dishonest_item(bad_item: dict[str, Any]) -> None:
    handler, seen = _record(lambda: httpx.Response(200, json=_page([bad_item])))
    client = _make_client(handler)

    with pytest.raises(NetworkError) as excinfo:
        client.fetch_pm_scanner_arbitrage()

    assert seen["count"] == 1
    assert excinfo.value.status == 200
    assert excinfo.value.code == "INVALID_RESPONSE"
    assert excinfo.value.retryable is False


@pytest.mark.parametrize(
    ("method_name", "args", "kwargs"),
    [
        ("fetch_pm_scanner_arbitrage", (), {"min_net_edge": math.nan}),
        ("fetch_pm_scanner_arbitrage", (), {"min_roi": math.inf}),
        ("fetch_pm_scanner_arbitrage", (), {"limit": True}),
        ("fetch_pm_scanner_arbitrage", (), {"offset": False}),
        ("fetch_pm_scanner_best_odds", (), {"max_rank": True}),
        ("fetch_pm_scanner_arbitrage", (), {"unknown_kwarg": 1}),
        ("fetch_pm_scanner_arbitrage", (), {"feed": "middles"}),
        ("fetch_pm_scanner_plus_ev", (), {"include_lfmp_void_model": True}),
        ("fetch_pm_scanner_plus_ev", ({"includeLfmpVoidModel": True},), {}),
        ("fetch_pm_scanner_middles", ({"limit": 10},), {"limit": 20}),
        ("fetch_pm_scanner_middles", ({"offset": 10_001},), {}),
        ("fetch_pm_scanner_arbitrage", (["not-a-mapping"],), {}),
        ("fetch_pm_scanner_line_movements", (), {"kind": "two_way"}),
    ],
)
def test_invalid_query_params_raise_value_error_before_http_call(
    method_name: str,
    args: tuple[Any, ...],
    kwargs: dict[str, Any],
) -> None:
    handler, seen = _record(lambda: httpx.Response(200, json=_page([])))
    client = _make_client(handler)

    with pytest.raises(ValueError):
        getattr(client, method_name)(*args, **kwargs)

    assert seen["count"] == 0


def test_public_pm_scanner_exports_in_package_init_and_all() -> None:
    for name, symbol in PUBLIC_PM_SCANNER_TYPES:
        assert name in predictefy.__all__
        assert getattr(predictefy, name) is symbol
        assert getattr(pm_scanner_mod, name) is symbol

    # Drift guard: every public PmScanner* type defined in pm_scanner.py is re-exported.
    module_types = {
        name for name in dir(pm_scanner_mod) if name.startswith("PmScanner")
    }
    exported_types = {name for name, _ in PUBLIC_PM_SCANNER_TYPES}
    assert exported_types == module_types


@pytest.mark.parametrize(
    ("source_feed", "row_factory"),
    [(name, factory) for name, _method, factory, _validator in FEED_ROW_MATRIX],
)
@pytest.mark.parametrize(
    ("target_feed", "method_name", "validator"),
    [(name, method, validator) for name, method, _factory, validator in FEED_ROW_MATRIX],
)
def test_cross_feed_6x6_matrix_accepts_same_and_rejects_mismatched_rows(
    source_feed: str,
    row_factory: Callable[[], dict[str, Any]],
    target_feed: str,
    method_name: str,
    validator: Callable[[object], bool],
) -> None:
    row = row_factory()
    page = _page([row])
    handler, seen = _record(lambda: httpx.Response(200, json=page))
    client = _make_client(handler)

    if source_feed == target_feed:
        assert validator(row) is True
        result = getattr(client, method_name)()
        assert seen["count"] == 1
        assert result == page
    else:
        assert validator(row) is False
        with pytest.raises(NetworkError) as excinfo:
            getattr(client, method_name)()
        assert seen["count"] == 1
        assert excinfo.value.status == 200
        assert excinfo.value.code == "INVALID_RESPONSE"
        assert excinfo.value.retryable is False


def test_phase2_feeds_accept_variant_valid_rows() -> None:
    variants: list[tuple[str, dict[str, Any]]] = [
        ("fetch_pm_scanner_middles", _middles_row(classification="middle", isGuaranteed=False, worstCasePayoff=-5.0)),
        ("fetch_pm_scanner_middles", _middles_row(label="arbitrage", isGuaranteed=True, worstCasePayoff=10.0)),
        ("fetch_pm_scanner_low_hold", _low_hold_row(classification="zero_hold", worstCasePayoff=0.0, effectiveHold=0.0)),
        ("fetch_pm_scanner_plus_ev", _plus_ev_row(evRoi=None, confidence=None, sourceVenues=[])),
        ("fetch_pm_scanner_best_odds", _best_odds_row(rank=2, lineTeamId="team-1", participantId="p1", stat="pts")),
        (
            "fetch_pm_scanner_line_movements",
            _line_movement_row(
                kind="mainLine",
                selection=None,
                venue=None,
                marketId=None,
                outcomeId=None,
                priceBasis=None,
                fromTs="2026-12-07T11:50:00+02:00",
                toTs="2026-12-07T12:00:00-05:00",
            ),
        ),
    ]
    for method_name, row in variants:
        page = _page([row])

        def _make_resp(body: dict[str, Any] = page) -> httpx.Response:
            return httpx.Response(200, json=body)

        handler, _ = _record(_make_resp)
        result = getattr(_make_client(handler), method_name)()
        assert result == page


@pytest.mark.parametrize(
    ("method_name", "validator"),
    [(method, validator) for name, method, _factory, validator in FEED_ROW_MATRIX if name != "arbitrage"],
)
@pytest.mark.parametrize("raw_item", [[], {}, 10**400, None, True, False, "text", 42])
def test_phase2_feeds_reject_arbitrary_malformed_items_without_crashing(
    method_name: str,
    validator: Callable[[object], bool],
    raw_item: object,
) -> None:
    assert validator(raw_item) is False
    payload = json.dumps(_page([raw_item])).encode("utf-8")
    handler, seen = _record(
        lambda: httpx.Response(200, content=payload, headers={"content-type": "application/json"})
    )
    client = _make_client(handler)

    with pytest.raises(NetworkError) as excinfo:
        getattr(client, method_name)()

    assert seen["count"] == 1
    assert excinfo.value.status == 200
    assert excinfo.value.code == "INVALID_RESPONSE"
    assert excinfo.value.retryable is False


@pytest.mark.parametrize(
    ("method_name", "row_factory"),
    [(method, factory) for name, method, factory, _validator in FEED_ROW_MATRIX if name != "arbitrage"],
)
def test_phase2_feeds_reject_every_missing_required_key(
    method_name: str,
    row_factory: Callable[[], dict[str, Any]],
) -> None:
    base = row_factory()
    for key in list(base.keys()):
        broken = dict(base)
        del broken[key]

        def _make_resp(row: dict[str, Any] = broken) -> httpx.Response:
            return httpx.Response(200, json=_page([row]))

        handler, _ = _record(_make_resp)
        with pytest.raises(NetworkError) as excinfo:
            getattr(_make_client(handler), method_name)()
        assert excinfo.value.code == "INVALID_RESPONSE", f"{method_name} accepted row missing {key!r}"


@pytest.mark.parametrize(
    ("method_name", "bad_row"),
    [
        ("fetch_pm_scanner_middles", _middles_row(contracts=10**400)),
        ("fetch_pm_scanner_middles", _middles_row(expiresAtMs=10**400)),
        ("fetch_pm_scanner_middles", _middles_row(expiresAtMs=True)),
        ("fetch_pm_scanner_middles", _middles_row(asOf="2026-12-07T12:00:00")),
        ("fetch_pm_scanner_middles", _middles_row(legs=[])),
        ("fetch_pm_scanner_middles", _middles_row(label="arbitrage", isGuaranteed=False)),
        ("fetch_pm_scanner_middles", _middles_row(label="arbitrage", isGuaranteed=True, worstCasePayoff=-1.0)),
        ("fetch_pm_scanner_middles", _middles_row(middleRange={"from": 10**400, "to": 3.5})),
        ("fetch_pm_scanner_low_hold", _low_hold_row(effectiveHold=10**400)),
        ("fetch_pm_scanner_low_hold", _low_hold_row(isGuaranteed="no")),
        ("fetch_pm_scanner_low_hold", _low_hold_row(legs=[_leg(price=10**400)])),
        ("fetch_pm_scanner_low_hold", _low_hold_row(legs=[_leg(outcomeIndex=True)])),
        ("fetch_pm_scanner_low_hold", _low_hold_row(legs=[_leg(rule={"kind": "over", "line": 2.5, "pushPolicy": "bad"})])),
        ("fetch_pm_scanner_plus_ev", _plus_ev_row(voidAssumption="no_void")),
        ("fetch_pm_scanner_plus_ev", _plus_ev_row(includeLfmpVoidModel=True)),
        ("fetch_pm_scanner_plus_ev", _plus_ev_row(label="arbitrage")),
        ("fetch_pm_scanner_plus_ev", _plus_ev_row(fairProbability=1.5)),
        ("fetch_pm_scanner_plus_ev", _plus_ev_row(fairProbability=10**400)),
        ("fetch_pm_scanner_plus_ev", _plus_ev_row(confidence=-0.01)),
        ("fetch_pm_scanner_plus_ev", _plus_ev_row(sourceVenues=["kalshi", "   "])),
        ("fetch_pm_scanner_plus_ev", _plus_ev_row(target=_leg(asOf="not-a-date"))),
        ("fetch_pm_scanner_best_odds", _best_odds_row(rank=0)),
        ("fetch_pm_scanner_best_odds", _best_odds_row(rank=True)),
        ("fetch_pm_scanner_best_odds", _best_odds_row(rank=10**400)),
        ("fetch_pm_scanner_best_odds", _best_odds_row(selectionKey="  ")),
        ("fetch_pm_scanner_best_odds", _best_odds_row(quote=_leg(purchasedSide="both"))),
        ("fetch_pm_scanner_line_movements", _line_movement_row(kind="two_way")),
        ("fetch_pm_scanner_line_movements", _line_movement_row(priceBasis="mid")),
        ("fetch_pm_scanner_line_movements", {"from": 10**400, **{k: v for k, v in _line_movement_row().items() if k != "from"}}),
        ("fetch_pm_scanner_line_movements", _line_movement_row(to=True)),
        ("fetch_pm_scanner_line_movements", _line_movement_row(fromTs="2026-02-30T12:00:00Z")),
        ("fetch_pm_scanner_line_movements", _line_movement_row(toTs="2026-12-07T12:00:00")),
        ("fetch_pm_scanner_line_movements", _line_movement_row(expiresAtMs=-1)),
    ],
)
def test_phase2_feeds_reject_invalid_field_values_and_disallowed_fields(
    method_name: str,
    bad_row: dict[str, Any],
) -> None:
    payload = json.dumps(_page([bad_row])).encode("utf-8")
    handler, seen = _record(
        lambda: httpx.Response(200, content=payload, headers={"content-type": "application/json"})
    )
    client = _make_client(handler)

    with pytest.raises(NetworkError) as excinfo:
        getattr(client, method_name)()

    assert seen["count"] == 1
    assert excinfo.value.status == 200
    assert excinfo.value.code == "INVALID_RESPONSE"
    assert excinfo.value.retryable is False
