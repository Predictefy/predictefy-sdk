"""PM Scanner Phase 3: the three bare-page feeds and the futures hedge calculator.

Mocked transport only (ZERO network). Fixtures mirror the OpenAPI examples for
``/v1/pm-scanner/neg-risk``, ``/logical``, ``/opposing-bids`` and ``/futures-hedge``.
"""

from __future__ import annotations

import copy
import json
import math
from collections.abc import Callable
from typing import Any, get_args, get_type_hints

import httpx
import predictefy
import predictefy.pm_scanner_phase3 as phase3_mod
import pytest
from predictefy import (
    AuthenticationError,
    NetworkError,
    Predictefy,
    RateLimitError,
    PlanRequiredError,
    ScopeError,
    ServerError,
    ValidationError,
)
from predictefy._pm_scanner_phase3_validators import (
    is_pm_scanner_futures_hedge_result,
    is_pm_scanner_logical_item,
    is_pm_scanner_neg_risk_item,
    is_pm_scanner_opposing_bids_item,
)
from predictefy.pm_scanner_phase3 import (
    build_pm_scanner_futures_hedge_body,
    build_pm_scanner_phase3_query,
)

ISO_TS = "2026-12-08T11:59:59.000Z"


def _make_client(
    handler: Callable[[httpx.Request], httpx.Response],
    *,
    retry_on_429: bool = True,
) -> Predictefy:
    return Predictefy(
        api_key="pk_test_pm_scanner_phase3",
        base_url="https://api.test",
        retry_on_429=retry_on_429,
        transport=httpx.MockTransport(handler),
        sleep=lambda _ms: None,
    )


def _record(
    factory: Callable[[], httpx.Response],
) -> tuple[Callable[[httpx.Request], httpx.Response], dict[str, Any]]:
    seen: dict[str, Any] = {"count": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["count"] += 1
        seen["method"] = request.method
        seen["path"] = request.url.path
        seen["params"] = dict(request.url.params)
        seen["raw_body"] = request.content
        seen["body"] = json.loads(request.content) if request.content else None
        return factory()

    return handler, seen


def _page(items: list[Any] | None = None, **overrides: Any) -> dict[str, Any]:
    rows = [] if items is None else items
    body: dict[str, Any] = {
        "status": "ok",
        "snapshotGeneratedAtMs": 1_796_731_200_000,
        "snapshotExpiresAtMs": 1_796_731_259_000,
        "total": len(rows),
        "limit": 50,
        "offset": 0,
        "hasMore": False,
        "items": rows,
    }
    body.update(overrides)
    return body


def _unavailable_page() -> dict[str, Any]:
    return _page(status="unavailable", snapshotGeneratedAtMs=None, snapshotExpiresAtMs=None)


def _leg(**overrides: Any) -> dict[str, Any]:
    leg: dict[str, Any] = {
        "venue": "polymarket",
        "marketId": "pm-1",
        "marketPk": "polymarket:pm-1",
        "outcomeIndex": 0,
        "side": "yes",
        "action": "buy",
        "tokenId": "pm-1#yes",
        "price": 0.45,
        "depth": 200,
        "asOf": ISO_TS,
    }
    leg.update(overrides)
    return leg


def _base_row(**overrides: Any) -> dict[str, Any]:
    row: dict[str, Any] = {
        "rowKey": "row-1",
        "label": "indicative price discrepancy",
        "executable": False,
        "indicative": True,
        "reasons": ["network_cost_unverified"],
        "contracts": 100,
        "totalCost": 94,
        "worstCaseNetProfit": 6,
        "bestCaseNetProfit": 6,
        "legs": [_leg(), _leg(marketId="pm-2", marketPk="polymarket:pm-2", tokenId="pm-2#yes")],
        "asOf": ISO_TS,
        "expiresAtMs": 1_796_731_250_000,
    }
    row.update(overrides)
    return row


def _neg_risk_row(**overrides: Any) -> dict[str, Any]:
    return _base_row(
        **{
            "rowKey": "nr|event-1|all_yes_complete_set",
            "negRiskMarketId": "0x" + "0" * 63 + "1",
            "strategy": "all_yes_complete_set",
            "siblingCount": 2,
            **overrides,
        }
    )


def _logical_row(**overrides: Any) -> dict[str, Any]:
    pair = {
        "propA": 0,
        "propB": 1,
        "score": 92,
        "relationKind": "implies",
        "evidenceSource": "market_relation_edges",
    }
    return _base_row(**{"rowKey": "lg|rel-1", "relationId": "rel-1", "pairScores": [pair], **overrides})


def _opposing_row(**overrides: Any) -> dict[str, Any]:
    return _base_row(
        **{"rowKey": "ob|pair-1", "pairKey": "pair-1", "pairScore": 95, "spread": 0.04, **overrides}
    )


def _proven(row: dict[str, Any]) -> dict[str, Any]:
    """The same row with every live gate passed, so its honest label is arbitrage."""
    return {**row, "label": "arbitrage", "executable": True, "indicative": False, "reasons": []}


#: (wire feed, client method, row factory, row validator)
FEEDS: tuple[tuple[str, str, Callable[..., dict[str, Any]], Callable[[object], bool]], ...] = (
    ("neg-risk", "fetch_pm_scanner_neg_risk", _neg_risk_row, is_pm_scanner_neg_risk_item),
    ("logical", "fetch_pm_scanner_logical", _logical_row, is_pm_scanner_logical_item),
    (
        "opposing-bids",
        "fetch_pm_scanner_opposing_bids",
        _opposing_row,
        is_pm_scanner_opposing_bids_item,
    ),
)
FEED_IDS = [feed for feed, *_ in FEEDS]


# ---- GET feeds: request shaping --------------------------------------------------------------


@pytest.mark.parametrize(("feed", "method_name", "row_factory", "_validator"), FEEDS, ids=FEED_IDS)
def test_feed_returns_the_bare_page(
    feed: str, method_name: str, row_factory: Callable[..., dict[str, Any]], _validator: Any
) -> None:
    body = _page([row_factory(), _proven(row_factory(rowKey="row-2"))])
    handler, seen = _record(lambda: httpx.Response(200, json=body))

    page = getattr(_make_client(handler), method_name)()

    assert seen["method"] == "GET"
    assert seen["path"] == f"/v1/pm-scanner/{feed}"
    assert seen["params"] == {}
    assert page == body
    assert page["items"][1]["label"] == "arbitrage"


def test_shared_filters_serialize_to_the_openapi_wire_keys() -> None:
    handler, seen = _record(lambda: httpx.Response(200, json=_page(limit=500, offset=10_000, total=0)))

    _make_client(handler).fetch_pm_scanner_neg_risk(
        {"venue": "polymarket", "strategy": "convert_no_to_yes"},
        executable_only=True,
        min_worst_case_net_profit=-2.5,
        limit=500,
        offset=10_000,
    )

    assert seen["params"] == {
        "venue": "polymarket",
        "strategy": "convert_no_to_yes",
        "executableOnly": "true",
        "minWorstCaseNetProfit": "-2.5",
        "limit": "500",
        "offset": "10000",
    }


@pytest.mark.parametrize("method_name", ["fetch_pm_scanner_logical", "fetch_pm_scanner_opposing_bids"])
def test_pair_score_filter_serializes_as_a_plain_decimal(method_name: str) -> None:
    handler, seen = _record(lambda: httpx.Response(200, json=_page()))

    getattr(_make_client(handler), method_name)({"minPairScore": 87.5, "executableOnly": False})

    assert seen["params"] == {"minPairScore": "87.5", "executableOnly": "false"}


def test_none_values_are_omitted_from_the_query() -> None:
    assert build_pm_scanner_phase3_query({"venue": None, "limit": None}, feed="logical") == {}


def test_tiny_and_large_profit_floors_never_use_exponent_notation() -> None:
    query = build_pm_scanner_phase3_query(feed="logical", min_worst_case_net_profit=1e-7)
    assert query == {"minWorstCaseNetProfit": "0.0000001"}
    query = build_pm_scanner_phase3_query(feed="logical", min_worst_case_net_profit=-1e9)
    assert query == {"minWorstCaseNetProfit": "-1000000000"}


@pytest.mark.parametrize(
    ("feed", "params", "kwargs"),
    [
        ("neg-risk", {"minPairScore": 90}, {}),  # logical and opposing-bids only
        ("logical", {"strategy": "all_yes_complete_set"}, {}),  # neg-risk only
        ("opposing-bids", {"strategy": "all_yes_complete_set"}, {}),
        ("neg-risk", {"strategy": "two_way"}, {}),
        ("neg-risk", {"strategy": None, "bogus": 1}, {}),
        ("neg-risk", {"fixtureId": "f1"}, {}),  # a Phase 2 filter
        ("logical", {"minPairScore": 79.999}, {}),
        ("logical", {"minPairScore": 100.001}, {}),
        ("logical", {"minPairScore": math.nan}, {}),
        ("logical", {"minPairScore": "90"}, {}),
        ("logical", {"minPairScore": True}, {}),
        ("logical", {"minPairScore": 80.1234567}, {}),  # the server reads at most 6 decimals
        ("logical", {"minWorstCaseNetProfit": 1_000_000_000.5}, {}),
        ("logical", {"minWorstCaseNetProfit": math.inf}, {}),
        ("logical", {"minWorstCaseNetProfit": -math.inf}, {}),
        ("logical", {"minWorstCaseNetProfit": "5"}, {}),
        ("logical", {"executableOnly": "true"}, {}),
        ("logical", {"executableOnly": 1}, {}),
        ("logical", {"venue": ""}, {}),
        ("logical", {"venue": " kalshi"}, {}),
        ("logical", {"venue": "k" * 65}, {}),
        ("logical", {"venue": 7}, {}),
        ("logical", {"limit": 0}, {}),
        ("logical", {"limit": 501}, {}),
        ("logical", {"limit": True}, {}),
        ("logical", {"limit": 10.0}, {}),
        ("logical", {"offset": -1}, {}),
        ("logical", {"offset": 10_001}, {}),
        ("logical", {"limit": 10}, {"limit": 20}),  # duplicate across params and kwargs
        ("logical", {"executableOnly": True}, {"executable_only": True}),
        ("logical", ["not-a-mapping"], {}),
        ("logical", {1: "x"}, {}),
    ],
)
def test_invalid_query_raises_value_error(feed: str, params: Any, kwargs: dict[str, Any]) -> None:
    with pytest.raises(ValueError):
        build_pm_scanner_phase3_query(params, feed=feed, **kwargs)


def test_unknown_feed_raises_value_error() -> None:
    with pytest.raises(ValueError):
        build_pm_scanner_phase3_query(feed="arbitrage")  # a Phase 2 feed, not a Phase 3 one


@pytest.mark.parametrize(
    ("method_name", "args", "kwargs"),
    [
        ("fetch_pm_scanner_neg_risk", (), {"min_pair_score": 90}),
        ("fetch_pm_scanner_logical", (), {"strategy": "all_yes_complete_set"}),
        ("fetch_pm_scanner_opposing_bids", (), {"limit": 501}),
        ("fetch_pm_scanner_opposing_bids", (), {"feed": "logical"}),
        ("fetch_pm_scanner_logical", ({"offset": 1},), {"offset": 2}),
    ],
)
def test_client_rejects_invalid_params_before_any_http_call(
    method_name: str, args: tuple[Any, ...], kwargs: dict[str, Any]
) -> None:
    handler, seen = _record(lambda: httpx.Response(200, json=_page()))

    with pytest.raises(ValueError):
        getattr(_make_client(handler), method_name)(*args, **kwargs)

    assert seen["count"] == 0


# ---- GET feeds: response handling ------------------------------------------------------------


@pytest.mark.parametrize(("_feed", "method_name", "_factory", "_validator"), FEEDS, ids=FEED_IDS)
def test_unavailable_page_raises_a_retryable_server_error(
    _feed: str, method_name: str, _factory: Any, _validator: Any
) -> None:
    handler, seen = _record(
        lambda: httpx.Response(503, json=_unavailable_page(), headers={"retry-after": "5"})
    )

    with pytest.raises(ServerError) as excinfo:
        getattr(_make_client(handler), method_name)()

    assert excinfo.value.status == 503
    assert seen["count"] == 1


def test_platform_outage_keeps_its_error_envelope() -> None:
    envelope = {
        "success": False,
        "error": {"code": "PLATFORM_UNAVAILABLE", "message": "try later", "retryable": True},
    }
    handler, _ = _record(lambda: httpx.Response(503, json=envelope))

    with pytest.raises(ServerError) as excinfo:
        _make_client(handler).fetch_pm_scanner_logical()

    assert excinfo.value.code == "PLATFORM_UNAVAILABLE"


@pytest.mark.parametrize(
    ("status", "code", "error_type"),
    [
        (400, "INVALID_QUERY", ValidationError),
        (401, "UNAUTHORIZED", AuthenticationError),
        (403, "SCOPE_MISSING", ScopeError),
        (403, "PLAN_REQUIRED", PlanRequiredError),
    ],
)
def test_error_envelopes_map_to_typed_errors(
    status: int, code: str, error_type: type[Exception]
) -> None:
    envelope = {"success": False, "error": {"code": code, "message": "no", "retryable": False}}
    handler, _ = _record(lambda: httpx.Response(status, json=envelope))

    with pytest.raises(error_type) as excinfo:
        _make_client(handler).fetch_pm_scanner_opposing_bids()

    assert excinfo.value.code == code  # type: ignore[attr-defined]


def test_get_feed_retries_once_on_429() -> None:
    responses = iter(
        [
            httpx.Response(429, json={"success": False, "error": {"code": "RATE_LIMITED"}}),
            httpx.Response(200, json=_page([_neg_risk_row()])),
        ]
    )
    handler, seen = _record(lambda: next(responses))

    page = _make_client(handler).fetch_pm_scanner_neg_risk()

    assert seen["count"] == 2
    assert page["total"] == 1


def test_phase3_pages_accept_the_500_row_limit_and_reject_501() -> None:
    handler, _ = _record(lambda: httpx.Response(200, json=_page(limit=500)))
    assert _make_client(handler).fetch_pm_scanner_logical()["limit"] == 500

    handler, _ = _record(lambda: httpx.Response(200, json=_page(limit=501)))
    with pytest.raises(NetworkError) as excinfo:
        _make_client(handler).fetch_pm_scanner_logical()
    assert excinfo.value.code == "INVALID_RESPONSE"


def test_phase2_pages_still_reject_limits_above_200() -> None:
    handler, _ = _record(lambda: httpx.Response(200, json=_page(limit=201)))

    with pytest.raises(NetworkError) as excinfo:
        _make_client(handler).fetch_pm_scanner_middles()

    assert excinfo.value.code == "INVALID_RESPONSE"


@pytest.mark.parametrize(
    "body",
    [
        {"success": True, "data": []},  # the standard envelope is not a bare page
        [],
        _page(total=1),  # total says one row but the page is empty
        _page(hasMore=True),
        {k: v for k, v in _page().items() if k != "snapshotExpiresAtMs"},
    ],
)
def test_malformed_pages_raise_invalid_response(body: Any) -> None:
    handler, _ = _record(lambda: httpx.Response(200, json=body))

    with pytest.raises(NetworkError) as excinfo:
        _make_client(handler).fetch_pm_scanner_neg_risk()

    assert excinfo.value.code == "INVALID_RESPONSE"


@pytest.mark.parametrize(("_feed", "method_name", "row_factory", "_validator"), FEEDS, ids=FEED_IDS)
def test_a_dishonest_arbitrage_label_fails_the_whole_page(
    _feed: str, method_name: str, row_factory: Callable[..., dict[str, Any]], _validator: Any
) -> None:
    dishonest = row_factory(label="arbitrage")  # still executable=False and indicative=True
    handler, _ = _record(lambda: httpx.Response(200, json=_page([row_factory(), dishonest])))

    with pytest.raises(NetworkError) as excinfo:
        getattr(_make_client(handler), method_name)()

    assert excinfo.value.code == "INVALID_RESPONSE"


@pytest.mark.parametrize(("feed", "method_name", "_factory", "_validator"), FEEDS, ids=FEED_IDS)
def test_rows_from_another_feed_are_rejected(
    feed: str, method_name: str, _factory: Any, _validator: Any
) -> None:
    for other_feed, _method, other_factory, _other_validator in FEEDS:
        if other_feed == feed:
            continue
        handler, _ = _record(lambda: httpx.Response(200, json=_page([other_factory()])))
        with pytest.raises(NetworkError):
            getattr(_make_client(handler), method_name)()


# ---- Row validators: the honest arbitrage boundary -------------------------------------------


@pytest.mark.parametrize(("_feed", "_method", "row_factory", "validator"), FEEDS, ids=FEED_IDS)
def test_validators_accept_openapi_shaped_rows(
    _feed: str, _method: str, row_factory: Callable[..., dict[str, Any]], validator: Callable[[object], bool]
) -> None:
    assert validator(row_factory())
    assert validator(_proven(row_factory()))
    # A row with no computed profit stays an indicative price discrepancy.
    assert validator(row_factory(worstCaseNetProfit=None, bestCaseNetProfit=None))
    # Unknown extra keys are tolerated so an additive server field does not break callers.
    assert validator({**row_factory(), "futureField": 1})


@pytest.mark.parametrize(("_feed", "_method", "row_factory", "validator"), FEEDS, ids=FEED_IDS)
@pytest.mark.parametrize(
    "overrides",
    [
        # 'arbitrage' needs executable, non-indicative and a positive worst case at 6 dp.
        {"label": "arbitrage"},
        {"label": "arbitrage", "executable": True, "indicative": True},
        {"label": "arbitrage", "executable": True, "indicative": False, "worstCaseNetProfit": 0},
        {"label": "arbitrage", "executable": True, "indicative": False, "worstCaseNetProfit": 4e-7},
        {"label": "arbitrage", "executable": True, "indicative": False, "worstCaseNetProfit": -1},
        {
            "label": "arbitrage",
            "executable": True,
            "indicative": False,
            "worstCaseNetProfit": None,
            "bestCaseNetProfit": None,
        },
        # A proven row may not hide behind the weaker label either.
        {"executable": True, "indicative": False},
        # Never executable and indicative at once.
        {"executable": True, "indicative": True, "worstCaseNetProfit": 0, "bestCaseNetProfit": 0},
        {"bestCaseNetProfit": 5},  # below the worst case of 6
        {"label": "confidence"},
        {"label": None},
        {"executable": "false"},
        {"indicative": 1},
        {"reasons": "network_cost_unverified"},
        {"reasons": [""]},
        {"reasons": [None]},
        {"rowKey": " "},
        {"rowKey": 7},
        {"contracts": 0},
        {"contracts": -1},
        {"contracts": math.inf},
        {"contracts": True},
        {"totalCost": math.nan},
        {"totalCost": "94"},
        {"worstCaseNetProfit": math.inf},
        {"bestCaseNetProfit": "6"},
        {"legs": []},
        {"legs": None},
        {"legs": [None]},
        {"legs": [_leg(), None]},
        {"asOf": "2026-12-08"},
        {"asOf": None},
        {"expiresAtMs": 0},
        {"expiresAtMs": 1.5},
        {"expiresAtMs": True},
    ],
)
def test_validators_reject_malformed_or_contradictory_rows(
    _feed: str,
    _method: str,
    row_factory: Callable[..., dict[str, Any]],
    validator: Callable[[object], bool],
    overrides: dict[str, Any],
) -> None:
    assert validator(row_factory(**overrides)) is False


@pytest.mark.parametrize(
    "leg_overrides",
    [
        {"price": 0},
        {"price": 1},
        {"price": 1.01},
        {"price": math.nan},
        {"price": "0.45"},
        {"depth": 0},
        {"depth": -5},
        {"depth": 1e400},  # parses to inf
        {"venue": ""},
        {"venue": None},
        {"marketId": "  "},
        {"marketPk": 5},
        {"tokenId": ""},
        {"outcomeIndex": -1},
        {"outcomeIndex": 0.0},
        {"outcomeIndex": False},
        {"side": "maybe"},
        {"side": None},
        {"action": "hold"},
        {"asOf": "not-a-date"},
        {"asOf": 1_796_731_199_000},
    ],
)
def test_validators_reject_malformed_legs(leg_overrides: dict[str, Any]) -> None:
    for _feed, _method, row_factory, validator in FEEDS:
        assert validator(row_factory(legs=[_leg(**leg_overrides)])) is False


def test_validators_reject_rows_missing_any_required_key() -> None:
    for _feed, _method, row_factory, validator in FEEDS:
        row = row_factory()
        for key in row:
            assert validator({k: v for k, v in row.items() if k != key}) is False, key
        leg = _leg()
        for key in leg:
            partial = {k: v for k, v in leg.items() if k != key}
            assert validator(row_factory(legs=[partial])) is False, key


@pytest.mark.parametrize(
    ("validator", "row_factory", "overrides"),
    [
        (is_pm_scanner_neg_risk_item, _neg_risk_row, {"siblingCount": 1}),
        (is_pm_scanner_neg_risk_item, _neg_risk_row, {"siblingCount": 2.0}),
        (is_pm_scanner_neg_risk_item, _neg_risk_row, {"strategy": "all_yes"}),
        (is_pm_scanner_neg_risk_item, _neg_risk_row, {"negRiskMarketId": ""}),
        (is_pm_scanner_logical_item, _logical_row, {"relationId": " "}),
        (is_pm_scanner_logical_item, _logical_row, {"pairScores": []}),
        (is_pm_scanner_logical_item, _logical_row, {"pairScores": [None]}),
        (is_pm_scanner_logical_item, _logical_row, {"pairScores": [{"propA": 0}]}),
        (
            is_pm_scanner_logical_item,
            _logical_row,
            {
                "pairScores": [
                    {
                        "propA": 0,
                        "propB": 1,
                        "score": 79.9,  # below the verified-pair floor of 80
                        "relationKind": "implies",
                        "evidenceSource": "market_relation_edges",
                    }
                ]
            },
        ),
        (
            is_pm_scanner_logical_item,
            _logical_row,
            {
                "pairScores": [
                    {
                        "propA": 0,
                        "propB": 1,
                        "score": 92,
                        "relationKind": "equivalent",
                        "evidenceSource": "market_relation_edges",
                    }
                ]
            },
        ),
        (is_pm_scanner_opposing_bids_item, _opposing_row, {"pairScore": 79}),
        (is_pm_scanner_opposing_bids_item, _opposing_row, {"pairScore": 101}),
        (is_pm_scanner_opposing_bids_item, _opposing_row, {"pairScore": None}),
        (is_pm_scanner_opposing_bids_item, _opposing_row, {"spread": math.nan}),
        (is_pm_scanner_opposing_bids_item, _opposing_row, {"pairKey": ""}),
    ],
)
def test_feed_specific_fields_are_checked(
    validator: Callable[[object], bool],
    row_factory: Callable[..., dict[str, Any]],
    overrides: dict[str, Any],
) -> None:
    assert validator(row_factory(**overrides)) is False


@pytest.mark.parametrize(
    "value",
    [
        None,
        True,
        0,
        1e308,
        -1e308,
        math.nan,
        math.inf,
        "",
        " ",
        "row",
        b"row",
        [],
        [None],
        [None, None, None],
        (),
        {},
        {"rowKey": ""},
        {"legs": [{}]},
        object(),
    ],
)
def test_public_validators_never_raise_on_adversarial_input(value: Any) -> None:
    for validator in (
        is_pm_scanner_neg_risk_item,
        is_pm_scanner_logical_item,
        is_pm_scanner_opposing_bids_item,
        is_pm_scanner_futures_hedge_result,
    ):
        assert validator(value) is False


def test_validators_never_mutate_their_input() -> None:
    for _feed, _method, row_factory, validator in FEEDS:
        row = row_factory()
        snapshot = copy.deepcopy(row)
        validator(row)
        assert row == snapshot


# ---- Futures hedge calculator ----------------------------------------------------------------


def _hedge_request(**overrides: Any) -> dict[str, Any]:
    request: dict[str, Any] = {
        "position": {"venue": "sxbet", "contracts": 100, "entryPrice": 0.3, "feesPaidUsd": 0},
        "hedge": {"venue": "sxbet", "quotePrice": 0.5, "maxContracts": 500},
        "complementaryIdentityVerified": True,
        "mode": "equal_profit",
    }
    request.update(overrides)
    return request


def _hedge_result(**overrides: Any) -> dict[str, Any]:
    result: dict[str, Any] = {
        "mode": "equal_profit",
        "quoteSource": "caller_hypothetical",
        "liveFillable": False,
        "costBasisComplete": True,
        "complementaryIdentityVerified": True,
        "hedgeContracts": 100,
        "maxSearchContracts": 500,
        "hedgeCost": {"askUsd": 50, "takerFeeUsd": 0, "upfrontGasUsd": 0},
        "scenarios": {
            "positionWinsUsd": 20,
            "hedgeWinsUsd": 20,
            "worstCasePnlUsd": 20,
            "bestCasePnlUsd": 20,
        },
        "lockedProfitUsd": 20,
        "reasons": [],
        "assessedAt": "2026-12-08T12:00:00.000Z",
    }
    result.update(overrides)
    return result


def _hedge_envelope(result: dict[str, Any]) -> dict[str, Any]:
    return {"success": True, "data": result, "meta": {"asOf": "2026-12-08T12:00:00.000Z"}}


def test_futures_hedge_posts_the_request_and_returns_the_result() -> None:
    handler, seen = _record(lambda: httpx.Response(200, json=_hedge_envelope(_hedge_result())))

    result = _make_client(handler).evaluate_pm_scanner_futures_hedge(_hedge_request())

    assert seen["method"] == "POST"
    assert seen["path"] == "/v1/pm-scanner/futures-hedge"
    assert seen["params"] == {}
    assert seen["body"] == _hedge_request()
    assert result == _hedge_result()
    assert result["lockedProfitUsd"] == 20


def test_futures_hedge_sends_walked_ask_levels_and_fee_meta() -> None:
    request = _hedge_request(
        hedge={
            "venue": "kalshi",
            "askLevels": [{"price": 0.48, "size": 250}, {"price": 0.49, "size": 100.5}],
            "liveBook": True,
            "synthetic": False,
            "bookAgeMs": 1_200,
            "maxBookAgeMs": 60_000,
            "feeMeta": {"category": "politics", "perMarketRate": None, "bookKind": "clob"},
        },
        mode="custom",
        customContracts=40,
    )
    handler, seen = _record(
        lambda: httpx.Response(200, json=_hedge_envelope(_hedge_result(mode="custom")))
    )

    _make_client(handler).evaluate_pm_scanner_futures_hedge(request)

    assert seen["body"] == request
    # perMarketRate null is a documented value and must reach the wire as JSON null.
    assert seen["body"]["hedge"]["feeMeta"]["perMarketRate"] is None


def test_futures_hedge_body_omits_none_for_optional_fields() -> None:
    request = _hedge_request()
    request["position"]["costBasisIncludesFees"] = None
    request["hedge"]["askLevels"] = None
    request["customContracts"] = None

    body = build_pm_scanner_futures_hedge_body(request)

    assert "costBasisIncludesFees" not in body["position"]
    assert "askLevels" not in body["hedge"]
    assert "customContracts" not in body


def test_futures_hedge_body_never_mutates_the_caller_request() -> None:
    request = _hedge_request()
    snapshot = copy.deepcopy(request)

    body = build_pm_scanner_futures_hedge_body(request)

    assert request == snapshot
    assert body == request
    assert body["position"] is not request["position"]


def test_custom_mode_with_zero_contracts_needs_no_quote() -> None:
    request = _hedge_request(hedge={"venue": "sxbet"}, mode="custom", customContracts=0)
    assert build_pm_scanner_futures_hedge_body(request)["hedge"] == {"venue": "sxbet"}


def _mutated(path: tuple[str, ...], value: Any, *, drop: bool = False) -> dict[str, Any]:
    request = _hedge_request()
    target = request
    for key in path[:-1]:
        target = target[key]
    if drop:
        del target[path[-1]]
    else:
        target[path[-1]] = value
    return request


@pytest.mark.parametrize(
    "request_body",
    [
        None,
        [],
        "request",
        {},
        _mutated(("position",), None),
        _mutated(("position",), [1, 2]),
        _mutated(("hedge",), "sxbet"),
        _mutated(("mode",), "infeasible"),
        _mutated(("mode",), None, drop=True),
        _mutated(("complementaryIdentityVerified",), "true"),
        _mutated(("complementaryIdentityVerified",), 1),
        _mutated(("complementaryIdentityVerified",), None, drop=True),
        _mutated(("unknownField",), 1),
        _mutated(("customContracts",), 5),  # only allowed when mode is custom
        _hedge_request(mode="custom"),  # custom needs customContracts
        _hedge_request(mode="custom", customContracts=-1),
        _hedge_request(mode="custom", customContracts=2.5),
        _hedge_request(mode="custom", customContracts=True),
        _hedge_request(mode="custom", customContracts=2**53),
        _mutated(("position", "venue"), ""),
        _mutated(("position", "venue"), "  "),
        _mutated(("position", "venue"), 7),
        _mutated(("position", "venue"), None, drop=True),
        _mutated(("position", "contracts"), 0),
        _mutated(("position", "contracts"), -1),
        _mutated(("position", "contracts"), math.nan),
        _mutated(("position", "contracts"), math.inf),
        _mutated(("position", "contracts"), "100"),
        _mutated(("position", "contracts"), True),
        _mutated(("position", "contracts"), 10**400),
        _mutated(("position", "entryPrice"), 0),
        _mutated(("position", "entryPrice"), 1),
        _mutated(("position", "entryPrice"), -0.0),
        _mutated(("position", "entryPrice"), None),
        _mutated(("position", "feesPaidUsd"), -0.01),
        _mutated(("position", "costBasisIncludesFees"), "yes"),
        _mutated(("position", "secretNote"), "x"),
        _mutated(("hedge", "venue"), None),
        _mutated(("hedge", "quotePrice"), 1.5),
        _mutated(("hedge", "quotePrice"), None, drop=True),  # no quote and no ask levels
        _mutated(("hedge", "liveBook"), 1),
        _mutated(("hedge", "synthetic"), "false"),
        _mutated(("hedge", "bookAgeMs"), -1),
        _mutated(("hedge", "maxBookAgeMs"), 0),
        _mutated(("hedge", "maxContracts"), -1),
        _mutated(("hedge", "maxContracts"), math.inf),
        _mutated(("hedge", "askLevels"), {"price": 0.5, "size": 1}),
        _mutated(("hedge", "askLevels"), "0.5x1"),
        _mutated(("hedge", "askLevels"), [None]),
        _mutated(("hedge", "askLevels"), [{"price": 0.5}]),
        _mutated(("hedge", "askLevels"), [{"price": 0.5, "size": 1, "venue": "kalshi"}]),
        _mutated(("hedge", "askLevels"), [{"price": 0, "size": 1}]),
        _mutated(("hedge", "askLevels"), [{"price": 0.5, "size": 0}]),
        _mutated(("hedge", "askLevels"), [{"price": 0.5, "size": math.nan}]),
        _mutated(("hedge", "askLevels"), [{"price": 0.5, "size": 1}] * 501),
        _mutated(("hedge", "feeMeta"), "clob"),
        _mutated(("hedge", "feeMeta"), {"category": ""}),
        _mutated(("hedge", "feeMeta"), {"category": "c" * 65}),
        _mutated(("hedge", "feeMeta"), {"perMarketRate": 1.01}),
        _mutated(("hedge", "feeMeta"), {"perMarketRate": -0.1}),
        _mutated(("hedge", "feeMeta"), {"bookKind": "hybrid"}),
        _mutated(("hedge", "feeMeta"), {"tier": "vip"}),
    ],
)
def test_futures_hedge_rejects_invalid_requests_before_any_http_call(request_body: Any) -> None:
    handler, seen = _record(lambda: httpx.Response(200, json=_hedge_envelope(_hedge_result())))

    with pytest.raises(ValueError):
        _make_client(handler).evaluate_pm_scanner_futures_hedge(request_body)

    assert seen["count"] == 0


def test_futures_hedge_errors_never_echo_caller_values() -> None:
    request = _hedge_request()
    request["position"]["contracts"] = -987654.321
    request["position"]["privateNote"] = "wallet-9f3c"

    for bad in (request, _mutated(("hedge", "venue"), 31337), _mutated(("mode",), "leak-me")):
        with pytest.raises(ValueError) as excinfo:
            build_pm_scanner_futures_hedge_body(bad)
        message = str(excinfo.value)
        for secret in ("987654", "wallet-9f3c", "privateNote", "31337", "leak-me"):
            assert secret not in message


def test_futures_hedge_is_never_auto_retried_on_429() -> None:
    envelope = {"success": False, "error": {"code": "RATE_LIMITED", "message": "slow down"}}
    handler, seen = _record(lambda: httpx.Response(429, json=envelope, headers={"retry-after": "1"}))

    with pytest.raises(RateLimitError):
        _make_client(handler).evaluate_pm_scanner_futures_hedge(_hedge_request())

    assert seen["count"] == 1


def test_futures_hedge_maps_invalid_request_to_validation_error() -> None:
    envelope = {
        "success": False,
        "error": {"code": "INVALID_REQUEST", "message": "position.venue is not an allowed venue"},
    }
    handler, _ = _record(lambda: httpx.Response(400, json=envelope))

    with pytest.raises(ValidationError) as excinfo:
        _make_client(handler).evaluate_pm_scanner_futures_hedge(_hedge_request())

    assert excinfo.value.code == "INVALID_REQUEST"


def test_futures_hedge_accepts_an_infeasible_result() -> None:
    infeasible = _hedge_result(
        mode="infeasible",
        hedgeContracts=None,
        maxSearchContracts=0,
        hedgeCost=None,
        scenarios=None,
        lockedProfitUsd=None,
        reasons=["hedge_quote_missing"],
    )
    handler, _ = _record(lambda: httpx.Response(200, json=_hedge_envelope(infeasible)))

    result = _make_client(handler).evaluate_pm_scanner_futures_hedge(_hedge_request())

    assert result["mode"] == "infeasible"
    assert result["lockedProfitUsd"] is None


_LOSING = {"positionWinsUsd": -5, "hedgeWinsUsd": 3, "worstCasePnlUsd": -5, "bestCasePnlUsd": 3}


@pytest.mark.parametrize(
    "overrides",
    [
        # A locked profit needs a verified identity, a complete cost basis and a positive worst case.
        {"complementaryIdentityVerified": False},
        {"costBasisComplete": False},
        {"scenarios": None},
        {"scenarios": _LOSING},
        {"lockedProfitUsd": 0},
        {"lockedProfitUsd": -1},
        {"lockedProfitUsd": math.nan},
        {"lockedProfitUsd": "20"},
        {"mode": "arbitrage"},
        {"quoteSource": "synthetic"},
        {"liveFillable": "false"},
        {"hedgeContracts": 1.5},
        {"hedgeContracts": True},
        {"maxSearchContracts": -1},
        {"maxSearchContracts": None},
        {"hedgeCost": {"askUsd": 50}},
        {"hedgeCost": {"askUsd": math.inf, "takerFeeUsd": 0, "upfrontGasUsd": 0}},
        {"hedgeCost": []},
        {"scenarios": {"positionWinsUsd": 20}},
        {"reasons": None},
        {"reasons": [1]},
        {"assessedAt": ""},
        {"assessedAt": None},
    ],
)
def test_futures_hedge_result_gate_rejects_contradictions(overrides: dict[str, Any]) -> None:
    assert is_pm_scanner_futures_hedge_result(_hedge_result(**overrides)) is False


def test_futures_hedge_result_gate_accepts_valid_results() -> None:
    assert is_pm_scanner_futures_hedge_result(_hedge_result())
    # No lock is claimed, so an unverified identity with a losing worst case is honest.
    assert is_pm_scanner_futures_hedge_result(
        _hedge_result(complementaryIdentityVerified=False, lockedProfitUsd=None, scenarios=_LOSING)
    )
    assert is_pm_scanner_futures_hedge_result({**_hedge_result(), "futureField": 1})


def test_futures_hedge_result_missing_any_required_key_is_rejected() -> None:
    result = _hedge_result()
    for key in result:
        partial = {k: v for k, v in result.items() if k != key}
        assert is_pm_scanner_futures_hedge_result(partial) is False, key


def test_a_contradictory_locked_profit_raises_invalid_response() -> None:
    dishonest = _hedge_result(complementaryIdentityVerified=False)  # lockedProfitUsd stays 20
    handler, _ = _record(lambda: httpx.Response(200, json=_hedge_envelope(dishonest)))

    with pytest.raises(NetworkError) as excinfo:
        _make_client(handler).evaluate_pm_scanner_futures_hedge(_hedge_request())

    assert excinfo.value.code == "INVALID_RESPONSE"
    assert excinfo.value.retryable is False


# ---- Public surface --------------------------------------------------------------------------

PUBLIC_PHASE3_TYPES = (
    "PmScannerFuturesHedgeAskLevel",
    "PmScannerFuturesHedgeCost",
    "PmScannerFuturesHedgeFeeMeta",
    "PmScannerFuturesHedgeMode",
    "PmScannerFuturesHedgePosition",
    "PmScannerFuturesHedgeQuote",
    "PmScannerFuturesHedgeQuoteSource",
    "PmScannerFuturesHedgeRequest",
    "PmScannerFuturesHedgeResult",
    "PmScannerFuturesHedgeResultMode",
    "PmScannerFuturesHedgeScenarios",
    "PmScannerLogicalPage",
    "PmScannerLogicalParams",
    "PmScannerLogicalRow",
    "PmScannerNegRiskPage",
    "PmScannerNegRiskParams",
    "PmScannerNegRiskRow",
    "PmScannerNegRiskStrategy",
    "PmScannerOpposingBidRow",
    "PmScannerOpposingBidsPage",
    "PmScannerOpposingBidsParams",
    "PmScannerPairScore",
    "PmScannerPhase3Feed",
    "PmScannerPhase3Leg",
    "PmScannerPhase3Params",
    "PmScannerRelationKind",
)


def test_public_phase3_types_are_exported_without_drift() -> None:
    for name in PUBLIC_PHASE3_TYPES:
        assert name in predictefy.__all__
        assert getattr(predictefy, name) is getattr(phase3_mod, name)

    # Drift guard: every Phase 3 type defined in the module is re-exported. Shared Phase 2
    # names the module imports (the label literal) are already exported from pm_scanner.
    defined = {
        name
        for name in dir(phase3_mod)
        if name.startswith("PmScanner") and name not in dir(predictefy.pm_scanner)
    }
    assert defined == set(PUBLIC_PHASE3_TYPES)


def test_phase3_types_match_the_openapi_enums_and_required_keys() -> None:
    assert set(get_args(phase3_mod.PmScannerPhase3Feed)) == {"neg-risk", "logical", "opposing-bids"}
    assert set(get_args(phase3_mod.PmScannerNegRiskStrategy)) == {
        "all_yes_complete_set",
        "all_no_complete_set",
        "convert_no_to_yes",
    }
    assert set(get_args(phase3_mod.PmScannerRelationKind)) == {
        "implies",
        "mutually_exclusive",
        "exhaustive_partition",
    }
    assert set(get_args(phase3_mod.PmScannerFuturesHedgeResultMode)) == {
        "equal_profit",
        "breakeven_hedge",
        "custom",
        "infeasible",
    }
    assert set(_neg_risk_row()) == set(get_type_hints(phase3_mod.PmScannerNegRiskRow))
    assert set(_logical_row()) == set(get_type_hints(phase3_mod.PmScannerLogicalRow))
    assert set(_opposing_row()) == set(get_type_hints(phase3_mod.PmScannerOpposingBidRow))
    assert set(_leg()) == set(get_type_hints(phase3_mod.PmScannerPhase3Leg))
    assert set(_hedge_result()) == set(get_type_hints(phase3_mod.PmScannerFuturesHedgeResult))
    assert phase3_mod.PmScannerFuturesHedgeRequest.__required_keys__ == {
        "position",
        "hedge",
        "complementaryIdentityVerified",
        "mode",
    }
    assert phase3_mod.PmScannerFuturesHedgePosition.__required_keys__ == {
        "venue",
        "contracts",
        "entryPrice",
    }
    assert phase3_mod.PmScannerFuturesHedgeQuote.__required_keys__ == {"venue"}
    assert phase3_mod.PmScannerNegRiskParams.__optional_keys__ == {
        "venue",
        "executableOnly",
        "minWorstCaseNetProfit",
        "limit",
        "offset",
        "strategy",
    }
    assert "minPairScore" in phase3_mod.PmScannerLogicalParams.__optional_keys__
    assert "minPairScore" in phase3_mod.PmScannerOpposingBidsParams.__optional_keys__
    assert "minPairScore" not in phase3_mod.PmScannerNegRiskParams.__optional_keys__
