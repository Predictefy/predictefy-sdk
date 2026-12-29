"""Unit and adversarial boundary tests for ``predictefy.agents_live`` (ZERO network).

Every endpoint runs on both :class:`AgentsLiveClient` and :class:`AsyncAgentsLiveClient`.
Strictly venue-neutral and free of static secret fixtures.
"""

from __future__ import annotations

import asyncio
import inspect
import json
from decimal import Decimal
from pathlib import Path
from typing import Any, Callable, Mapping, Optional, get_type_hints

import httpx
import pytest
from helpers import err, ok

from predictefy import NetworkError, NotFoundError, Predictefy, PredictefyError, ScopeError, ValidationError
from predictefy.agents_live import (
    AGENTS_CONTRACT_HEADER, AGENTS_LIVE_CONTRACT_VERSION, CONFIRM_LIVE_TOKEN, CONSENT_ACKNOWLEDGE_TOKEN,
    AgentsLiveClient, AsyncAgentsLiveClient, build_live_headers, encode_path_segment,
    parse_live_cancel_summary, parse_usd_micros, validate_leg_policy, validate_live_caps,
)

STRATEGY_ID, READINESS_ID, RUN_ID = (
    "4f0c1b9e-0000-4000-8000-000000000101", "4f0c1b9e-0000-4000-8000-000000000102", "4f0c1b9e-0000-4000-8000-000000000103",
)
BINDING_ID, BINDING_ID_2, CRED_ID, RELAY_ID = (
    "4f0c1b9e-0000-4000-8000-000000000104", "4f0c1b9e-0000-4000-8000-000000000105",
    "4f0c1b9e-0000-4000-8000-000000000106", "4f0c1b9e-0000-4000-8000-000000000107",
)
TERMS_HASH, DEMO_TOKEN, IK = "a" * 64, "demo-auth-token", "live-op-key-1"

VALID_CAPS: dict[str, Any] = {
    "maxOrderUsd": "25.50", "maxOpenExposureUsd": "100",
    "maxDailySpendUsd": "250.123456", "maxDailyLossUsd": "50",
    "maxOrdersPerMinute": 10, "maxOpenOrders": 20,
}
SINGLE_POLICY: dict[str, Any] = {"mode": "single_venue"}
MULTI_POLICY: dict[str, Any] = {
    "mode": "bounded_multi_leg", "maxUnhedgedUsd": "50",
    "hedgeTimeoutMs": 2500, "maxUnwindLossUsd": "10.5",
}
VALID_CANCEL_SUMMARY: dict[str, int] = {
    "total": 10, "neverPlaced": 2, "cancelRequested": 3,
    "venueConfirmed": 2, "filled": 2, "unresolved": 1,
}
SAMPLE_ORDER: dict[str, Any] = {
    "id": "ord-1", "intentKey": "agent:run:1:0", "venue": "venue-alpha",
    "marketId": "mkt-1", "outcomeId": "out-yes", "side": "buy",
    "priceMicros": 450000, "sizeMicros": 1000000, "filledMicros": 0,
    "status": "open", "reason": None,
    "createdAt": "2026-12-28T00:00:00Z", "updatedAt": "2026-12-28T00:00:01Z",
    "live": {
        "state": "working", "heldUsd": "0.46", "cancelState": "none",
        "receiptsState": "open", "sendStartedAt": "2026-12-28T00:00:00Z",
        "idempotencyKey": "agent:run:1:0", "lane": "core_execution",
        "venueOrderId": "vord-1", "executionId": "exec-1",
        "legRole": "single", "pairId": None, "feeMicros": 10000,
        "expiresAt": "2026-12-28T00:01:00Z",
    },
}
SAMPLE_RECONCILIATION: dict[str, Any] = {
    "live": {
        "runId": RUN_ID, "tradingState": "stopping", "haltReason": "OWNER_HALT",
        "caps": VALID_CAPS, "legPolicy": SINGLE_POLICY,
        "bindings": [{"id": BINDING_ID, "venue": "venue-alpha", "lane": "core_execution"}],
        "usage": {
            "exposureUsd": "12.50", "spend24hUsd": "25.00", "loss24hUsd": "1.25",
            "unvaluedPositions": 0, "openOrders": 1, "ordersLastMinute": 2,
        },
        "orders": {
            "reserved": 0, "dispatching": 0, "working": 1,
            "unknown": 0, "cancelPending": 1, "receiptsPending": 0,
        },
        "liveCancelSummary": VALID_CANCEL_SUMMARY, "positionsLeftOpen": [],
        "positionsFinal": False, "finalityVersion": 1, "positionCheck": "exact",
        "lastReconciledAt": "2026-12-28T00:00:05Z",
        "stoppedAt": "2026-12-28T00:00:04Z", "settledAt": None,
    }
}

Handler = Callable[[httpx.Request], httpx.Response]
Call = Callable[..., Any]


def _halt_payload(summary: Optional[dict[str, Any]] = None, positions_final: Any = False) -> dict[str, Any]:
    return {
        "run": {"id": RUN_ID, "mode": "live", "status": "halted"},
        "cancelSummary": {"requested": 0, "acknowledged": 0, "failed": 0},
        "positionsLeftOpen": [], "liveCancelSummary": VALID_CANCEL_SUMMARY if summary is None else summary,
        "positionsFinal": positions_final,
    }


def _kill_payload(summary: Optional[dict[str, Any]] = None, positions_final: Any = False) -> dict[str, Any]:
    return {
        **_halt_payload(summary, positions_final),
        "killSwitch": {"active": True, "epoch": 2, "reason": "stop", "engagedAt": None, "clearedAt": None, "activeRuns": 0},
        "fence": "postgres_only",
    }


@pytest.fixture(params=["sync", "async"])
def call(request: pytest.FixtureRequest) -> Call:
    def run_sync(handler: Handler, method: str, *args: Any, **kwargs: Any) -> Any:
        with AgentsLiveClient.create(
            api_key=DEMO_TOKEN, base_url="https://api.test",
            transport=httpx.MockTransport(handler), sleep=lambda ms: None,
        ) as client:
            return getattr(client, method)(*args, **kwargs)

    def run_async(handler: Handler, method: str, *args: Any, **kwargs: Any) -> Any:
        async def main() -> Any:
            async def no_sleep(ms: int) -> None:
                return None

            async with AsyncAgentsLiveClient.create(
                api_key=DEMO_TOKEN, base_url="https://api.test",
                transport=httpx.MockTransport(handler), sleep=no_sleep,
            ) as client:
                return await getattr(client, method)(*args, **kwargs)

        return asyncio.run(main())

    return run_sync if request.param == "sync" else run_async


def recorder(seen: list[httpx.Request], data: Any) -> Handler:
    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return ok(data)

    return handler


def refused(call: Call, method: str, *args: Any, **kwargs: Any) -> ValidationError:
    seen: list[httpx.Request] = []
    with pytest.raises(ValidationError) as caught:
        call(recorder(seen, {}), method, *args, **kwargs)
    assert seen == []
    assert caught.value.retryable is False
    return caught.value


def same_json(a: Any, b: Any) -> bool:
    if type(a) is not type(b):
        return False
    if isinstance(a, dict):
        return a.keys() == b.keys() and all(same_json(a[k], b[k]) for k in a)
    if isinstance(a, list):
        return len(a) == len(b) and all(map(same_json, a, b))
    return bool(a == b)


# -- Endpoint serialization, headers, and sync/async parity --------------------

ENDPOINT_CASES: list[tuple[Any, ...]] = [
    ("record_live_consent", (), {"idempotency_key": IK, "terms_version": "2026-12-v1", "terms_hash": TERMS_HASH, "acknowledge": CONSENT_ACKNOWLEDGE_TOKEN},
     "POST", "/v1/agents/live/consents", {}, {"termsVersion": "2026-12-v1", "termsHash": TERMS_HASH, "acknowledge": CONSENT_ACKNOWLEDGE_TOKEN},
     {"consent": {"termsVersion": "2026-12-v1", "acceptedAt": "2026-12-28T00:00:00Z"}}),
    ("create_live_binding", (), {"idempotency_key": IK, "lane": "core_execution", "venue": "venue-alpha", "credential_id": CRED_ID},
     "POST", "/v1/agents/live/bindings", {}, {"lane": "core_execution", "venue": "venue-alpha", "credentialId": CRED_ID},
     {"binding": {"id": BINDING_ID, "lane": "core_execution", "venue": "venue-alpha"}}),
    ("create_live_binding", (), {"idempotency_key": IK, "lane": "delegated_wallet_relay", "venue": "venue-beta", "relay_id": RELAY_ID, "link_code": "pair-code-9"},
     "POST", "/v1/agents/live/bindings", {}, {"lane": "delegated_wallet_relay", "venue": "venue-beta", "relayId": RELAY_ID, "linkCode": "pair-code-9"},
     {"binding": {"id": BINDING_ID_2, "lane": "delegated_wallet_relay", "venue": "venue-beta"}}),
    ("revoke_live_binding", (BINDING_ID,), {"idempotency_key": IK},
     "DELETE", f"/v1/agents/live/bindings/{BINDING_ID}", {}, None, {"revoked": True}),
    ("check_live_readiness", (), {"idempotency_key": IK, "strategy_id": STRATEGY_ID, "revision": 3, "caps": VALID_CAPS, "leg_policy": SINGLE_POLICY, "bindings": [BINDING_ID]},
     "POST", "/v1/agents/readiness", {}, {"strategyId": STRATEGY_ID, "revision": 3, "mode": "live", "live": {"caps": VALID_CAPS, "legPolicy": SINGLE_POLICY, "bindings": [BINDING_ID]}},
     {"readiness": {"id": READINESS_ID, "passed": True, "checks": []}}),
    ("start_live_run", (STRATEGY_ID,), {"idempotency_key": IK, "revision": 3, "readiness_id": READINESS_ID, "caps": VALID_CAPS, "leg_policy": MULTI_POLICY, "bindings": [BINDING_ID, BINDING_ID_2], "confirm_live": CONFIRM_LIVE_TOKEN},
     "POST", f"/v1/agents/strategies/{STRATEGY_ID}/runs", {}, {"revision": 3, "mode": "live", "readinessId": READINESS_ID, "confirm": True, "live": {"caps": VALID_CAPS, "legPolicy": MULTI_POLICY, "bindings": [BINDING_ID, BINDING_ID_2], "confirmLive": CONFIRM_LIVE_TOKEN}},
     {"run": {"id": RUN_ID, "mode": "live", "status": "starting"}}),
    ("halt_live_run", (RUN_ID,), {"idempotency_key": IK, "confirm": True, "reason": "operator check"},
     "POST", f"/v1/agents/runs/{RUN_ID}/halt", {}, {"confirm": True, "reason": "operator check"}, _halt_payload()),
    ("kill_live_run", (RUN_ID,), {"idempotency_key": IK, "confirm": True},
     "POST", f"/v1/agents/runs/{RUN_ID}/kill", {}, {"confirm": True}, _kill_payload()),
    ("list_live_orders", (RUN_ID,), {"status": "open", "limit": 25, "cursor": "cur-1"},
     "GET", f"/v1/agents/runs/{RUN_ID}/orders", {"status": "open", "limit": "25", "cursor": "cur-1"},
     None, {"orders": [SAMPLE_ORDER], "page": {"nextCursor": None, "limit": 25}}),
    ("get_live_reconciliation", (RUN_ID,), {},
     "GET", f"/v1/agents/runs/{RUN_ID}/live", {}, None, SAMPLE_RECONCILIATION),
]


@pytest.mark.parametrize("case", ENDPOINT_CASES, ids=[f"{i}-{c[0]}" for i, c in enumerate(ENDPOINT_CASES)])
def test_every_endpoint_wire_contract(call: Call, case: tuple[Any, ...]) -> None:
    method, args, kwargs, verb, path, query, body, resp_data = case
    seen: list[httpx.Request] = []
    assert same_json(call(recorder(seen, resp_data), method, *args, **kwargs), resp_data)
    assert not same_json({"v": True}, {"v": 1}) and not same_json({"v": False}, {"v": 0})
    (req,) = seen
    assert (req.method, req.url.path) == (verb, path)
    assert dict(req.url.params) == query
    assert same_json(json.loads(req.content) if req.content else None, body)
    assert AGENTS_CONTRACT_HEADER == "x-predictefy-agents-contract"
    assert AGENTS_LIVE_CONTRACT_VERSION == "agents-v1.3"
    assert req.headers.get_list("x-predictefy-agents-contract") == ["agents-v1.3"]
    assert req.headers["authorization"] == f"Bearer {DEMO_TOKEN}"
    if verb == "GET":
        assert "idempotency-key" not in req.headers
    else:
        assert req.headers["idempotency-key"] == kwargs["idempotency_key"]


def test_sync_and_async_clients_have_exact_method_parity() -> None:
    skip = {"create", "close"}
    sync_methods = {
        n: f for n, f in inspect.getmembers(AgentsLiveClient, inspect.isfunction)
        if not n.startswith("_") and n not in skip
    }
    async_methods = {
        n: f for n, f in inspect.getmembers(AsyncAgentsLiveClient, inspect.isfunction)
        if not n.startswith("_") and n not in skip
    }
    expected = {
        "record_live_consent", "create_live_binding", "revoke_live_binding",
        "check_live_readiness", "start_live_run", "halt_live_run",
        "kill_live_run", "list_live_orders", "get_live_reconciliation",
    }
    assert set(sync_methods) == set(async_methods) == expected
    for name, fn in sync_methods.items():
        assert inspect.signature(fn) == inspect.signature(async_methods[name]), name
        assert not inspect.iscoroutinefunction(fn)
        assert inspect.iscoroutinefunction(async_methods[name])
        assert get_type_hints(fn) == get_type_hints(async_methods[name]), name


def test_transport_injection_via_existing_client_and_custom_double() -> None:
    seen_http: list[httpx.Request] = []
    with Predictefy(
        api_key=DEMO_TOKEN, base_url="https://api.test",
        transport=httpx.MockTransport(recorder(seen_http, SAMPLE_RECONCILIATION)), sleep=lambda ms: None,
    ) as base_client:
        assert same_json(AgentsLiveClient(base_client._http).get_live_reconciliation(RUN_ID), SAMPLE_RECONCILIATION)
    assert seen_http[0].headers.get_list("x-predictefy-agents-contract") == ["agents-v1.3"]

    captured: list[tuple[str, str, Optional[Mapping[str, str]]]] = []

    class FakeTransport:
        def request(
            self, method: str, path: str, *, query: Optional[Mapping[str, Any]] = None,
            body: Any = None, headers: Optional[Mapping[str, str]] = None,
        ) -> Mapping[str, Any]:
            captured.append((method, path, headers))
            return {"success": True, "data": {"revoked": True}}

    assert same_json(AgentsLiveClient(FakeTransport()).revoke_live_binding(BINDING_ID, idempotency_key=IK), {"revoked": True})
    assert captured[0][0] == "DELETE" and captured[0][2] is not None
    assert captured[0][2]["x-predictefy-agents-contract"] == "agents-v1.3" and captured[0][2]["idempotency-key"] == IK


# -- Path-traversal & URL path-segment guards ----------------------------------

BAD_PATH_SEGMENTS: list[Any] = [
    "", "   ", " leading", "trailing ", ".", "..", "../other", "a/b", "a\\b", "a..b",
    "%2e%2e", "%2E%2E", "%2f", "%5c", "%252e%252e", "%25252e%25252e",
    "id\x00null", "id\nline", "id\rret", "id\x7fdel", "id?query=1", "id#frag",
    None, 123, True,
]


@pytest.mark.parametrize("bad_id", BAD_PATH_SEGMENTS)
def test_path_segment_refuses_traversal_slashes_and_control_chars(bad_id: Any) -> None:
    with pytest.raises(ValidationError) as caught:
        encode_path_segment(bad_id, "run_id")
    assert caught.value.code == "INVALID_PATH_SEGMENT"


@pytest.mark.parametrize(
    ("method", "kwargs"),
    [
        ("revoke_live_binding", {"idempotency_key": IK}),
        ("halt_live_run", {"idempotency_key": IK, "confirm": True}),
        ("kill_live_run", {"idempotency_key": IK, "confirm": True}),
        ("list_live_orders", {}),
        ("get_live_reconciliation", {}),
    ],
)
@pytest.mark.parametrize("bad_id", ["../escape", "a/b", "id\x00x", "%2e%2e", "."])
def test_endpoints_refuse_path_traversal_before_network(
    call: Call, method: str, kwargs: dict[str, Any], bad_id: str
) -> None:
    assert refused(call, method, bad_id, **kwargs).code == "INVALID_PATH_SEGMENT"


# -- Idempotency-Key rules (required on mutations, strictly forbidden on GET) --

BAD_KEYS: list[Any] = [
    None, "", "   ", " key-1", "key-1 ", "key 1", "key-1,key-2",
    "k" * 201, "key\n1", "key\x001", "null", "None", "UNDEFINED", 123, True,
]


@pytest.mark.parametrize("bad_key", BAD_KEYS)
def test_mutating_endpoints_refuse_invalid_idempotency_key(call: Call, bad_key: Any) -> None:
    assert refused(call, "revoke_live_binding", BINDING_ID, idempotency_key=bad_key).code == "INVALID_IDEMPOTENCY_KEY"


@pytest.mark.parametrize("header_name", ["Idempotency-Key", "idempotency-key", "IDEMPOTENCY-KEY", " Idempotency-Key "])
def test_idempotency_key_and_contract_header_protection(header_name: str) -> None:
    with pytest.raises(ValidationError) as caught_arg:
        build_live_headers("GET", idempotency_key=IK)
    assert caught_arg.value.code == "IDEMPOTENCY_KEY_FORBIDDEN"
    with pytest.raises(ValidationError) as caught_hdr:
        build_live_headers("GET", extra_headers={header_name: IK})
    assert caught_hdr.value.code == "IDEMPOTENCY_KEY_FORBIDDEN"
    with pytest.raises(ValidationError) as caught_post_ik:
        build_live_headers("POST", idempotency_key=IK, extra_headers={header_name: IK})
    assert caught_post_ik.value.code == "VALIDATION_ERROR"
    for contract_hdr in (
        "x-predictefy-agents-contract", "X-Predictefy-Agents-Contract",
        "X-PREDICTEFY-AGENTS-CONTRACT", " X-Predictefy-Agents-Contract ",
    ):
        for verb, ik in (("GET", None), ("POST", IK)):
            for val in ("agents-v1.2", "agents-v1.3"):
                with pytest.raises(ValidationError) as caught_ct:
                    build_live_headers(verb, idempotency_key=ik, extra_headers={contract_hdr: val})
                assert caught_ct.value.code == "VALIDATION_ERROR"
    with pytest.raises(ValidationError) as caught_dup:
        build_live_headers("GET", extra_headers={"X-Trace": "1", "x-trace": "2"})
    assert caught_dup.value.code == "VALIDATION_ERROR"
    ok_hdrs = build_live_headers("GET", extra_headers={"X-Trace-Id": "t-1"})
    assert ok_hdrs == {"x-predictefy-agents-contract": "agents-v1.3", "X-Trace-Id": "t-1"}
    for method in ("list_live_orders", "get_live_reconciliation"):
        assert "idempotency_key" not in inspect.signature(getattr(AgentsLiveClient, method)).parameters


# -- Six-cap adversarial boundary validation -----------------------------------

@pytest.mark.parametrize(
    ("field", "bad_val"),
    [
        ("maxOrderUsd", True), ("maxOrderUsd", False), ("maxOrderUsd", 25), ("maxOrderUsd", 25.5),
        ("maxOrderUsd", float("nan")), ("maxOrderUsd", float("inf")), ("maxOrderUsd", float("-inf")),
        ("maxOrderUsd", Decimal("NaN")), ("maxOrderUsd", "NaN"), ("maxOrderUsd", "Infinity"),
        ("maxOrderUsd", "-Infinity"), ("maxOrderUsd", "-1"), ("maxOrderUsd", "+10"),
        ("maxOrderUsd", "0"), ("maxOrderUsd", "0.000000"), ("maxOrderUsd", "01.5"),
        ("maxOrderUsd", "1e2"), ("maxOrderUsd", "1.1234567"), ("maxOrderUsd", "10\n"), ("maxOrderUsd", None),
        ("maxDailyLossUsd", "0"), ("maxDailyLossUsd", "-5"),
        ("maxOrdersPerMinute", True), ("maxOrdersPerMinute", False), ("maxOrdersPerMinute", 0),
        ("maxOrdersPerMinute", -1), ("maxOrdersPerMinute", 601), ("maxOrdersPerMinute", 1.0),
        ("maxOrdersPerMinute", 1.5), ("maxOrdersPerMinute", float("nan")), ("maxOrdersPerMinute", float("inf")),
        ("maxOrdersPerMinute", "10"), ("maxOrdersPerMinute", None),
        ("maxOpenOrders", True), ("maxOpenOrders", False), ("maxOpenOrders", 0),
        ("maxOpenOrders", -5), ("maxOpenOrders", 1001), ("maxOpenOrders", 5.0),
        ("maxOpenOrders", float("-inf")), ("maxOpenOrders", "20"),
    ],
)
def test_six_caps_rejects_bad_types_non_finite_negative_and_out_of_bounds(field: str, bad_val: Any) -> None:
    with pytest.raises(ValidationError) as caught:
        validate_live_caps({**VALID_CAPS, field: bad_val})
    assert caught.value.code == "LIVE_CAPS_REQUIRED"


def test_six_caps_rejects_unknown_missing_and_cross_field_violations() -> None:
    with pytest.raises(ValidationError):
        validate_live_caps(None)
    with pytest.raises(ValidationError):
        validate_live_caps({**VALID_CAPS, "extraCap": "10"})
    for required_key in VALID_CAPS:
        with pytest.raises(ValidationError):
            validate_live_caps({k: v for k, v in VALID_CAPS.items() if k != required_key})
    with pytest.raises(ValidationError):
        validate_live_caps({**VALID_CAPS, "maxOrderUsd": "50", "maxOpenExposureUsd": "49.999999"})
    with pytest.raises(ValidationError):
        validate_live_caps({**VALID_CAPS, "maxOrderUsd": "50", "maxDailySpendUsd": "49.999999"})
    assert parse_usd_micros("0.1", "x") == 100_000
    assert parse_usd_micros("0", "x", allow_zero=True) == 0


# -- LegPolicy, confirm_live, consent, bindings, and query guards --------------

@pytest.mark.parametrize(
    "bad_policy",
    [
        None, "single_venue", {}, {"mode": "unknown"}, {"mode": "single_venue", "extra": 1},
        {"mode": "bounded_multi_leg"}, {**MULTI_POLICY, "extra": True},
        {**MULTI_POLICY, "maxUnhedgedUsd": "0"}, {**MULTI_POLICY, "maxUnhedgedUsd": "-1"},
        {**MULTI_POLICY, "maxUnwindLossUsd": "-0.01"}, {**MULTI_POLICY, "hedgeTimeoutMs": True},
        {**MULTI_POLICY, "hedgeTimeoutMs": 499}, {**MULTI_POLICY, "hedgeTimeoutMs": 10001},
        {**MULTI_POLICY, "hedgeTimeoutMs": 1000.0}, {**MULTI_POLICY, "hedgeTimeoutMs": float("nan")},
        {**MULTI_POLICY, "hedgeTimeoutMs": float("inf")},
    ],
)
def test_leg_policy_rejects_malformed_inputs(bad_policy: Any) -> None:
    with pytest.raises(ValidationError) as caught:
        validate_leg_policy(bad_policy)
    assert caught.value.code == "INVALID_LEG_POLICY"


def test_leg_policy_zero_unwind_loss_allowed_and_unhedged_exposure_bound_enforced() -> None:
    zero_loss = {**MULTI_POLICY, "maxUnwindLossUsd": "0"}
    assert validate_leg_policy(zero_loss, max_open_exposure_micros=100_000_000)["maxUnwindLossUsd"] == "0"
    with pytest.raises(ValidationError) as caught:
        validate_leg_policy(MULTI_POLICY, max_open_exposure_micros=49_999_999)
    assert caught.value.code == "INVALID_LEG_POLICY"


@pytest.mark.parametrize("bad_confirm", [True, False, None, 1, "", "start_live_trading", " START_LIVE_TRADING"])
def test_start_live_run_refuses_invalid_confirm_live(call: Call, bad_confirm: Any) -> None:
    err_obj = refused(
        call, "start_live_run", STRATEGY_ID, idempotency_key=IK, revision=1,
        readiness_id=READINESS_ID, caps=VALID_CAPS, leg_policy=SINGLE_POLICY,
        bindings=[BINDING_ID], confirm_live=bad_confirm,
    )
    assert err_obj.code == "LIVE_CONFIRMATION_REQUIRED"


@pytest.mark.parametrize(
    "bad_kwargs",
    [
        {"terms_version": "", "terms_hash": TERMS_HASH, "acknowledge": CONSENT_ACKNOWLEDGE_TOKEN},
        {"terms_version": "v1", "terms_hash": "A" * 64, "acknowledge": CONSENT_ACKNOWLEDGE_TOKEN},
        {"terms_version": "v1", "terms_hash": "deadbeef", "acknowledge": CONSENT_ACKNOWLEDGE_TOKEN},
        {"terms_version": "v1", "terms_hash": TERMS_HASH, "acknowledge": True},
        {"terms_version": "v1", "terms_hash": TERMS_HASH, "acknowledge": "YES"},
    ],
)
def test_record_live_consent_refuses_bad_fields(call: Call, bad_kwargs: dict[str, Any]) -> None:
    refused(call, "record_live_consent", idempotency_key=IK, **bad_kwargs)


@pytest.mark.parametrize(
    "bad_kwargs",
    [
        {"lane": "invalid_lane", "venue": "venue-alpha", "credential_id": CRED_ID},
        {"lane": "core_execution", "venue": "BAD VENUE", "credential_id": CRED_ID},
        {"lane": "core_execution", "venue": "venue-alpha", "credential_id": None},
        {"lane": "core_execution", "venue": "venue-alpha", "credential_id": CRED_ID, "relay_id": RELAY_ID},
        {"lane": "core_execution", "venue": "venue-alpha", "credential_id": CRED_ID, "link_code": "c"},
        {"lane": "delegated_wallet_relay", "venue": "venue-beta", "relay_id": None},
        {"lane": "delegated_wallet_relay", "venue": "venue-beta", "relay_id": RELAY_ID, "credential_id": CRED_ID},
    ],
)
def test_create_live_binding_refuses_lane_or_venue_violations(call: Call, bad_kwargs: dict[str, Any]) -> None:
    refused(call, "create_live_binding", idempotency_key=IK, **bad_kwargs)


@pytest.mark.parametrize("bad_bindings", [[], [BINDING_ID, BINDING_ID], [BINDING_ID, BINDING_ID_2, "b3"], BINDING_ID, [None]])
def test_check_live_readiness_refuses_bad_bindings(call: Call, bad_bindings: Any) -> None:
    err_obj = refused(
        call, "check_live_readiness", idempotency_key=IK, strategy_id=STRATEGY_ID,
        revision=1, caps=VALID_CAPS, leg_policy=SINGLE_POLICY, bindings=bad_bindings,
    )
    assert err_obj.code in ("INVALID_BINDINGS", "INVALID_PATH_SEGMENT")


@pytest.mark.parametrize("bad_query", [{"status": "working"}, {"limit": True}, {"limit": 0}, {"limit": 101}, {"limit": float("nan")}, {"cursor": ""}])
def test_list_live_orders_refuses_bad_query_params(call: Call, bad_query: dict[str, Any]) -> None:
    refused(call, "list_live_orders", RUN_ID, **bad_query)


# -- Five-disjoint liveCancelSummary & malformed response rejection ------------

@pytest.mark.parametrize(
    "bad_summary",
    [
        None, [], {**VALID_CANCEL_SUMMARY, "total": 9}, {**VALID_CANCEL_SUMMARY, "total": 11},
        {**VALID_CANCEL_SUMMARY, "filled": -1, "total": 7}, {**VALID_CANCEL_SUMMARY, "unresolved": True},
        {**VALID_CANCEL_SUMMARY, "neverPlaced": False, "total": 8}, {**VALID_CANCEL_SUMMARY, "filled": 2.0},
        {**VALID_CANCEL_SUMMARY, "extra": 0},
        {k: v for k, v in VALID_CANCEL_SUMMARY.items() if k != "unresolved"},
    ],
)
def test_live_cancel_summary_invariant_rejects_malformed_objects(bad_summary: Any) -> None:
    with pytest.raises(NetworkError) as caught:
        parse_live_cancel_summary(bad_summary)
    assert caught.value.code == "INVALID_RESPONSE"


@pytest.mark.parametrize("method", ["halt_live_run", "kill_live_run"])
def test_halt_and_kill_reject_bad_summary_fence_and_non_bool_positions_final(call: Call, method: str) -> None:
    builder = _halt_payload if method == "halt_live_run" else _kill_payload
    bad_payloads: list[Any] = [
        builder({**VALID_CANCEL_SUMMARY, "total": 999}), builder({**VALID_CANCEL_SUMMARY, "unresolved": True}),
        builder(positions_final=1), builder(positions_final="false"),
        {k: v for k, v in builder().items() if k != "liveCancelSummary"}, {**builder(), "liveCancelSummary": None},
        {k: v for k, v in builder().items() if k != "cancelSummary"}, {**builder(), "cancelSummary": None},
        {**builder(), "cancelSummary": {"requested": 2, "acknowledged": 1, "failed": 0}},
        {**builder(), "cancelSummary": {"requested": True, "acknowledged": 1, "failed": 0}},
        {**builder(), "cancelSummary": {"requested": 0, "acknowledged": 0}},
        {**builder(), "positionsLeftOpen": [None]}, "not-a-dict",
    ]
    if method == "kill_live_run":
        bad_payloads.extend([
            {k: v for k, v in builder().items() if k != "killSwitch"},
            {**builder(), "killSwitch": {**builder()["killSwitch"], "active": 1}},
            {k: v for k, v in builder().items() if k != "fence"},
            {**builder(), "fence": None}, {**builder(), "fence": ""},
            {**builder(), "fence": "redis_and_postgres"}, {**builder(), "fence": True}, {**builder(), "fence": ["postgres_only"]},
        ])
    for payload in bad_payloads:
        with pytest.raises(NetworkError) as caught:
            call(lambda req, p=payload: ok(p), method, RUN_ID, idempotency_key=IK, confirm=True)
        assert caught.value.code == "INVALID_RESPONSE"


def test_reconciliation_allows_null_summary_before_stop_and_rejects_malformed(call: Call) -> None:
    base = SAMPLE_RECONCILIATION["live"]
    before_stop = {"live": {**base, "tradingState": "active", "haltReason": None, "liveCancelSummary": None, "stoppedAt": None}}
    assert same_json(call(lambda req: ok(before_stop), "get_live_reconciliation", RUN_ID), before_stop)
    multi = {"live": {**base, "legPolicy": MULTI_POLICY, "bindings": [
        {"id": BINDING_ID, "venue": "venue-alpha", "lane": "core_execution"},
        {"id": BINDING_ID_2, "venue": "venue-beta", "lane": "delegated_wallet_relay"},
    ]}}
    assert same_json(call(lambda req: ok(multi), "get_live_reconciliation", RUN_ID), multi)
    malformed = [
        {"live": {**base, "liveCancelSummary": {**VALID_CANCEL_SUMMARY, "total": 0}}},
        {"live": {k: v for k, v in base.items() if k != "liveCancelSummary"}},
        {"live": {**base, "tradingState": "bogus"}}, {"live": {**base, "haltReason": "NOT_A_REAL_REASON"}},
        {"live": {**base, "finalityVersion": True}}, {"live": {**base, "positionsFinal": 0}},
        {"live": {**base, "positionCheck": "approx"}}, {"live": "bad"},
        {"live": {k: v for k, v in base.items() if k != "caps"}}, {"live": {**base, "caps": None}},
        {"live": {**base, "caps": {**VALID_CAPS, "maxOrdersPerMinute": True}}},
        {"live": {**base, "caps": {**VALID_CAPS, "maxOrderUsd": "101"}}},
        {"live": {k: v for k, v in base.items() if k != "legPolicy"}}, {"live": {**base, "legPolicy": None}},
        {"live": {**base, "legPolicy": {**MULTI_POLICY, "maxUnhedgedUsd": "101"}}},
        {"live": {**base, "legPolicy": {**MULTI_POLICY, "hedgeTimeoutMs": True}}},
        {"live": {k: v for k, v in base.items() if k != "bindings"}}, {"live": {**base, "bindings": []}},
        {"live": {**base, "bindings": [{"id": BINDING_ID, "venue": "venue-alpha", "lane": "bad"}]}},
        {"live": {**base, "bindings": [{"id": BINDING_ID, "venue": "venue-alpha", "lane": "core_execution"}] * 2}},
        {"live": {k: v for k, v in base.items() if k != "usage"}}, {"live": {**base, "usage": None}},
        {"live": {**base, "usage": {**base["usage"], "exposureUsd": 12.5}}},
        {"live": {**base, "usage": {**base["usage"], "openOrders": True}}},
        {"live": {**base, "usage": {k: v for k, v in base["usage"].items() if k != "loss24hUsd"}}},
        {"live": {k: v for k, v in base.items() if k != "orders"}}, {"live": {**base, "orders": None}},
        {"live": {**base, "orders": {**base["orders"], "working": False}}},
        {"live": {**base, "orders": {**base["orders"], "unknown": -1}}},
        {"live": {**base, "orders": {k: v for k, v in base["orders"].items() if k != "receiptsPending"}}},
    ]
    for payload in malformed:
        with pytest.raises(NetworkError) as caught:
            call(lambda req, p=payload: ok(p), "get_live_reconciliation", RUN_ID)
        assert caught.value.code == "INVALID_RESPONSE"


def test_list_live_orders_and_api_errors_fail_closed(call: Call) -> None:
    live_base = SAMPLE_ORDER["live"]
    paired = {**SAMPLE_ORDER, "live": {**live_base, "legRole": "first", "pairId": "pair-1", "sendStartedAt": None}}
    ok_paired = {"orders": [paired], "page": {"nextCursor": "cur-2", "limit": 10}}
    assert same_json(call(lambda req: ok(ok_paired), "list_live_orders", RUN_ID), ok_paired)
    bad_live_variants: list[Any] = [
        None, {**live_base, "state": "invalid"}, {**live_base, "state": ["working"]},
        {**live_base, "feeMicros": True}, {**live_base, "lane": "bad_lane"},
        {k: v for k, v in live_base.items() if k != "legRole"}, {**live_base, "legRole": None},
        {**live_base, "legRole": "bogus"}, {**live_base, "legRole": "first", "pairId": None},
        {**live_base, "legRole": "single", "pairId": "pair-1"},
        {k: v for k, v in live_base.items() if k != "pairId"}, {**live_base, "pairId": ""},
        {**live_base, "pairId": 123},
        {k: v for k, v in live_base.items() if k != "idempotencyKey"}, {**live_base, "idempotencyKey": None},
        {**live_base, "idempotencyKey": ""}, {**live_base, "idempotencyKey": "bad\nkey"}, {**live_base, "idempotencyKey": 123},
        {k: v for k, v in live_base.items() if k != "sendStartedAt"}, {**live_base, "expiresAt": 123},
    ]
    bad_order_payloads = [
        {"orders": [{**SAMPLE_ORDER, "live": lv}], "page": {"nextCursor": None, "limit": 10}} for lv in bad_live_variants
    ] + [{"orders": [SAMPLE_ORDER], "page": {"nextCursor": 123, "limit": 10}}]
    for payload in bad_order_payloads:
        with pytest.raises(NetworkError) as caught:
            call(lambda req, p=payload: ok(p), "list_live_orders", RUN_ID)
        assert caught.value.code == "INVALID_RESPONSE"

    for status_code, err_code, exc_cls, method, args, kw in (
        (403, "LIVE_EXECUTION_DISABLED", ScopeError, "get_live_reconciliation", (RUN_ID,), {}),
        (404, "RUN_NOT_FOUND", NotFoundError, "get_live_reconciliation", (RUN_ID,), {}),
        (409, "LIVE_SETTLEMENT_PENDING", PredictefyError, "revoke_live_binding", (BINDING_ID,), {"idempotency_key": IK}),
    ):
        with pytest.raises(exc_cls) as caught:
            call(lambda req, sc=status_code, ec=err_code: err(sc, ec), method, *args, **kw)
        assert caught.value.code == err_code


def test_new_files_stay_venue_neutral_secret_free_and_within_loc_limit() -> None:
    root = Path(__file__).resolve().parents[1]
    files = [
        root / "src/predictefy/agents_live_types.py",
        root / "src/predictefy/_agents_live_guards.py",
        root / "src/predictefy/agents_live.py",
        Path(__file__).resolve(),
    ]
    forbidden_venue_a, forbidden_venue_b = "kal" + "shi", "poly" + "market"
    forbidden_secret_a, forbidden_secret_b = "pk_" + "live_", "-----BEGIN " + "PRIVATE KEY-----"
    for path in files:
        text = path.read_text(encoding="utf-8")
        lower = text.lower()
        assert len(text.splitlines()) <= 600, f"{path.name} exceeded 600 LOC"
        assert forbidden_venue_a not in lower, path.name
        assert forbidden_venue_b not in lower, path.name
        assert forbidden_secret_a not in text, path.name
        assert forbidden_secret_b not in text, path.name
        assert "\u2014" not in text, path.name
