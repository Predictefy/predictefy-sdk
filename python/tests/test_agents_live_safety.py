"""TA1L live execution routing, payload, idempotency, and secret-redaction safety tests."""

from __future__ import annotations

import asyncio
import inspect
import json
import traceback
from typing import Any
from uuid import UUID

import httpx
import pytest

import predictefy.agents_live as direct_live
from predictefy import (
    AGENTS_CONTRACT_HEADER,
    AGENTS_LIVE_CONTRACT_VERSION,
    AgentsLiveClient,
    AsyncAgentsLiveClient,
    AsyncLiveHttpClient,
    AuthenticationError,
    LiveHttpClient,
    PredictefyError,
    RateLimitError,
    ScopeError,
    ServerError,
    ValidationError,
)
from predictefy.errors import redact_text_secrets, sanitize_error_detail

REF = "4f0c1b9e-0000-4000-8000-000000000001"
RUN_ID = "run-live-101"
STRAT_ID = "strat-live-202"
BINDING_ID = "bind-live-303"
RELAY_ID = "relay-live-404"
TERMS_HASH = "a" * 64

CAPS = {
    "maxOrderUsd": "5.00",
    "maxOpenExposureUsd": "25.00",
    "maxDailySpendUsd": "50.00",
    "maxDailyLossUsd": "15.00",
    "maxOrdersPerMinute": 5,
    "maxOpenOrders": 3,
}
SINGLE_POLICY = {"mode": "single_venue"}
CONSENT_BODY = {
    "termsVersion": "v1",
    "termsHash": TERMS_HASH,
    "acknowledge": "I_ACCEPT_LIVE_TRADING_RISK",
}
CORE_BINDING_BODY = {
    "lane": "core_execution",
    "venue": "polymarket",
    "credentialId": REF,
}
RELAY_BINDING_BODY = {
    "lane": "delegated_wallet_relay",
    "venue": "polymarket",
    "relayId": RELAY_ID,
    "linkCode": "opaque-custom-link-code-98765",
}
RELAY_BODY = {
    "name": "self-relay",
    "baseUrl": "https://relay.example.test",
    "keyId": "k1",
    "publicKey": "b" * 43,
}
LIVE_SETTINGS = {"caps": CAPS, "legPolicy": SINGLE_POLICY, "bindings": [BINDING_ID]}
READINESS_BODY = {
    "strategyId": STRAT_ID,
    "revision": 2,
    "mode": "live",
    "live": LIVE_SETTINGS,
}
START_BODY = {
    "revision": 2,
    "mode": "live",
    "readinessId": REF,
    "confirm": True,
    "live": {**LIVE_SETTINGS, "confirmLive": "START_LIVE_TRADING"},
}
CAPS_PATCH_BODY = {"maxOrderUsd": "2.50"}
STOP_BODY = {"confirm": True, "reason": "operator_halt"}

PORTAL_ROUTES: list[tuple[str, tuple[Any, ...], dict[str, Any], str, str, dict[str, str], Any]] = [
    ("get_eligibility", (), {}, "GET", "/api/platform/v1/agents/live/eligibility", {}, None),
    ("record_consent", (CONSENT_BODY,), {}, "POST", "/api/platform/v1/agents/live/consents", {}, CONSENT_BODY),
    ("revoke_consent", (), {}, "DELETE", "/api/platform/v1/agents/live/consents/current", {}, None),
    ("get_limits", (), {}, "GET", "/api/platform/v1/agents/live/limits", {}, None),
    ("update_limits", (CAPS,), {}, "PATCH", "/api/platform/v1/agents/live/limits", {}, CAPS),
    (
        "list_bindings",
        (),
        {"limit": 25, "cursor": "cur-1"},
        "GET",
        "/api/platform/v1/agents/live/bindings",
        {"limit": "25", "cursor": "cur-1"},
        None,
    ),
    ("create_binding", (CORE_BINDING_BODY,), {}, "POST", "/api/platform/v1/agents/live/bindings", {}, CORE_BINDING_BODY),
    ("get_binding", (BINDING_ID,), {}, "GET", f"/api/platform/v1/agents/live/bindings/{BINDING_ID}", {}, None),
    ("revoke_binding", (BINDING_ID,), {}, "DELETE", f"/api/platform/v1/agents/live/bindings/{BINDING_ID}", {}, None),
    ("list_relays", (), {}, "GET", "/api/platform/v1/agents/live/relays", {}, None),
    ("register_relay", (RELAY_BODY,), {}, "POST", "/api/platform/v1/agents/live/relays", {}, RELAY_BODY),
    ("check_readiness", (READINESS_BODY,), {}, "POST", "/api/platform/v1/agents/live/readiness", {}, READINESS_BODY),
    (
        "start_live_run",
        (STRAT_ID, START_BODY),
        {},
        "POST",
        f"/api/platform/v1/agents/strategies/{STRAT_ID}/live/runs",
        {},
        START_BODY,
    ),
    ("get_live_run", (RUN_ID,), {}, "GET", f"/api/platform/v1/agents/runs/{RUN_ID}/live", {}, None),
    (
        "update_live_run_caps",
        (RUN_ID, CAPS_PATCH_BODY),
        {},
        "PATCH",
        f"/api/platform/v1/agents/runs/{RUN_ID}/live",
        {},
        CAPS_PATCH_BODY,
    ),
    ("halt_live_run", (RUN_ID, STOP_BODY), {}, "POST", f"/api/platform/v1/agents/runs/{RUN_ID}/live/halt", {}, STOP_BODY),
    ("kill_live_run", (RUN_ID, STOP_BODY), {}, "POST", f"/api/platform/v1/agents/runs/{RUN_ID}/live/kill", {}, STOP_BODY),
    (
        "list_live_orders",
        (RUN_ID,),
        {"state": "working", "receipts_state": "pending", "limit": 10, "cursor": "ord-2"},
        "GET",
        f"/api/platform/v1/agents/runs/{RUN_ID}/live/orders",
        {"state": "working", "receiptsState": "pending", "limit": "10", "cursor": "ord-2"},
        None,
    ),
    (
        "get_live_reconciliation",
        (RUN_ID,),
        {},
        "GET",
        f"/api/platform/v1/agents/runs/{RUN_ID}/live/reconciliation",
        {},
        None,
    ),
]

MUTATING_PORTAL_ROUTES = [route for route in PORTAL_ROUTES if route[3] != "GET"]
READONLY_PORTAL_ROUTES = [route for route in PORTAL_ROUTES if route[3] == "GET"]


def _run_call(client: Any, method_name: str, *args: Any, **kwargs: Any) -> Any:
    result = getattr(client, method_name)(*args, **kwargs)
    return asyncio.run(result) if inspect.isawaitable(result) else result


@pytest.fixture(params=["sync", "async"])
def portal_env(request: pytest.FixtureRequest):
    sent: list[httpx.Request] = []
    replies: list[httpx.Response] = []
    api_key = "pfy_live_configured_9876543210"

    def handler(req: httpx.Request) -> httpx.Response:
        sent.append(req)
        return replies.pop(0)

    options: dict[str, Any] = {
        "base_url": "https://portal.test",
        "api_key": api_key,
        "retry_on_429": False,
        "transport": httpx.MockTransport(handler),
    }
    if request.param == "sync":
        http = LiveHttpClient(**options)
        try:
            yield AgentsLiveClient(http), sent, replies, api_key
        finally:
            http.close()
    else:
        http = AsyncLiveHttpClient(**options)
        try:
            yield AsyncAgentsLiveClient(http), sent, replies, api_key
        finally:
            asyncio.run(http.close())


# ---------------------------------------------------------------------------
# 1. Exact routing, HTTP methods, JSON payloads, and Idempotency-Key behavior
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("name,args,kwargs,method,path,query,expected_body", PORTAL_ROUTES)
def test_portal_live_routes_payloads_and_idempotency(
    portal_env: Any,
    name: str,
    args: tuple[Any, ...],
    kwargs: dict[str, Any],
    method: str,
    path: str,
    query: dict[str, str],
    expected_body: Any,
) -> None:
    client, sent, replies, _api_key = portal_env
    data = {"okRoute": path}
    replies.append(httpx.Response(200, json={"ok": True, "data": data}))

    assert _run_call(client, name, *args, **kwargs) == data
    assert len(sent) == 1
    req = sent[0]
    assert req.method == method
    assert req.url.path == path
    assert dict(req.url.params) == query
    assert req.headers[AGENTS_CONTRACT_HEADER] == AGENTS_LIVE_CONTRACT_VERSION
    actual_body = json.loads(req.content) if req.content else None
    assert actual_body == expected_body

    idem = req.headers.get("idempotency-key")
    if method == "GET":
        assert idem is None
    else:
        assert idem is not None
        parsed = UUID(idem)
        assert parsed.version == 4


@pytest.mark.parametrize("name,args,kwargs,method,path,_query,_body", MUTATING_PORTAL_ROUTES)
def test_mutating_live_methods_mint_distinct_uuids_and_preserve_retry_key(
    portal_env: Any,
    name: str,
    args: tuple[Any, ...],
    kwargs: dict[str, Any],
    method: str,
    path: str,
    _query: dict[str, str],
    _body: Any,
) -> None:
    client, sent, replies, _api_key = portal_env
    for _ in range(4):
        replies.append(httpx.Response(200, json={"ok": True, "data": {"path": path}}))

    # Two independent calls without an explicit key must mint two distinct UUIDv4 keys.
    _run_call(client, name, *args, **kwargs)
    _run_call(client, name, *args, **kwargs)

    # Two calls representing a caller retry with an explicit key must send the exact same key.
    retry_key = "11111111-2222-4333-8444-555555555555"
    _run_call(client, name, *args, **kwargs, idempotency_key=retry_key)
    _run_call(client, name, *args, **kwargs, idempotency_key=retry_key)

    assert len(sent) == 4
    first_key = sent[0].headers["idempotency-key"]
    second_key = sent[1].headers["idempotency-key"]
    assert UUID(first_key).version == 4
    assert UUID(second_key).version == 4
    assert first_key != second_key
    assert sent[2].headers["idempotency-key"] == retry_key
    assert sent[3].headers["idempotency-key"] == retry_key
    assert all(req.method == method and req.url.path == path for req in sent)


@pytest.mark.parametrize("name,args,kwargs,_method,path,_query,_body", READONLY_PORTAL_ROUTES)
def test_readonly_live_methods_omit_idempotency_key(
    portal_env: Any,
    name: str,
    args: tuple[Any, ...],
    kwargs: dict[str, Any],
    _method: str,
    path: str,
    _query: dict[str, str],
    _body: Any,
) -> None:
    client, sent, replies, _api_key = portal_env
    replies.append(httpx.Response(200, json={"ok": True, "data": {"path": path}}))

    _run_call(client, name, *args, **kwargs)
    assert len(sent) == 1
    assert "idempotency-key" not in sent[0].headers


def test_mutating_429_is_not_auto_retried_by_default_and_preserves_key_when_retry_enabled() -> None:
    # Default: POST is never auto-retried on 429.
    default_sent: list[httpx.Request] = []

    def default_handler(req: httpx.Request) -> httpx.Response:
        default_sent.append(req)
        return httpx.Response(
            429,
            headers={"retry-after": "0"},
            json={"ok": False, "error": {"code": "RATE_LIMITED", "message": "slow down", "retryable": True}},
        )

    http_default = LiveHttpClient(
        base_url="https://portal.test",
        api_key="pfy_live_retry_test_1234",
        retry_on_429=True,
        sleep=lambda _ms: None,
        transport=httpx.MockTransport(default_handler),
    )
    try:
        client = AgentsLiveClient(http_default)
        with pytest.raises(RateLimitError):
            client.halt_live_run(RUN_ID, STOP_BODY)
        assert len(default_sent) == 1
        assert UUID(default_sent[0].headers["idempotency-key"]).version == 4
    finally:
        http_default.close()

    # When retry_on_429=True is explicitly requested on LiveHttpClient.request, the exact same
    # Idempotency-Key header must be preserved on the retry attempt.
    retry_sent: list[httpx.Request] = []
    slept: list[int] = []

    def retry_handler(req: httpx.Request) -> httpx.Response:
        retry_sent.append(req)
        if len(retry_sent) == 1:
            return httpx.Response(
                429,
                headers={"retry-after": "0"},
                json={"ok": False, "error": {"code": "RATE_LIMITED", "message": "retry", "retryable": True}},
            )
        return httpx.Response(200, json={"ok": True, "data": {"ok": True}})

    http_retry = LiveHttpClient(
        base_url="https://portal.test",
        api_key="pfy_live_retry_test_1234",
        sleep=lambda ms: slept.append(ms),
        transport=httpx.MockTransport(retry_handler),
    )
    try:
        key = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
        out = http_retry.request(
            "POST",
            f"/api/platform/v1/agents/runs/{RUN_ID}/live/halt",
            body=STOP_BODY,
            headers={
                AGENTS_CONTRACT_HEADER: AGENTS_LIVE_CONTRACT_VERSION,
                "idempotency-key": key,
            },
            retry_on_429=True,
        )
        assert out["data"] == {"ok": True}
        assert len(retry_sent) == 2
        assert retry_sent[0].headers["idempotency-key"] == key
        assert retry_sent[1].headers["idempotency-key"] == key
        assert slept == [0]
    finally:
        http_retry.close()


@pytest.mark.parametrize("mode", ["sync", "async"])
def test_direct_agents_live_client_routes_payloads_and_idempotency(mode: str) -> None:
    sent: list[httpx.Request] = []
    replies: list[httpx.Response] = [
        httpx.Response(200, json={"success": True, "data": {"consent": {"id": "c1"}}}),
        httpx.Response(200, json={"success": True, "data": {"binding": {"id": BINDING_ID}}}),
        httpx.Response(200, json={"success": True, "data": {"revoked": True}}),
        httpx.Response(200, json={"success": True, "data": {"readiness": {"id": REF, "passed": True}}}),
        httpx.Response(200, json={"success": True, "data": {"run": {"id": RUN_ID}}}),
        httpx.Response(
            200,
            json={
                "success": True,
                "data": {
                    "run": {"id": RUN_ID},
                    "positionsLeftOpen": [],
                    "positionsFinal": True,
                    "cancelSummary": {"requested": 0, "acknowledged": 0, "failed": 0},
                    "liveCancelSummary": {
                        "total": 0,
                        "neverPlaced": 0,
                        "cancelRequested": 0,
                        "venueConfirmed": 0,
                        "filled": 0,
                        "unresolved": 0,
                    },
                },
            },
        ),
        httpx.Response(
            200,
            json={
                "success": True,
                "data": {
                    "run": {"id": RUN_ID},
                    "positionsLeftOpen": [],
                    "positionsFinal": True,
                    "cancelSummary": {"requested": 0, "acknowledged": 0, "failed": 0},
                    "liveCancelSummary": {
                        "total": 0,
                        "neverPlaced": 0,
                        "cancelRequested": 0,
                        "venueConfirmed": 0,
                        "filled": 0,
                        "unresolved": 0,
                    },
                    "killSwitch": {"active": True, "epoch": 1, "activeRuns": 0},
                    "fence": "postgres_only",
                },
            },
        ),
        httpx.Response(
            200,
            json={"success": True, "data": {"orders": [], "page": {"limit": 10, "nextCursor": None}}},
        ),
        httpx.Response(
            200,
            json={
                "success": True,
                "data": {
                    "live": {
                        "runId": RUN_ID,
                        "tradingState": "active",
                        "haltReason": None,
                        "caps": CAPS,
                        "legPolicy": SINGLE_POLICY,
                        "bindings": [{"id": BINDING_ID, "venue": "polymarket", "lane": "core_execution"}],
                        "usage": {
                            "exposureUsd": "0",
                            "spend24hUsd": "0",
                            "loss24hUsd": "0",
                            "unvaluedPositions": 0,
                            "openOrders": 0,
                            "ordersLastMinute": 0,
                        },
                        "orders": {
                            "reserved": 0,
                            "dispatching": 0,
                            "working": 0,
                            "unknown": 0,
                            "cancelPending": 0,
                            "receiptsPending": 0,
                        },
                        "liveCancelSummary": None,
                        "positionsLeftOpen": [],
                        "positionsFinal": True,
                        "finalityVersion": 1,
                        "positionCheck": "exact",
                        "lastReconciledAt": None,
                        "stoppedAt": None,
                        "settledAt": None,
                    }
                },
            },
        ),
    ]

    def handler(req: httpx.Request) -> httpx.Response:
        sent.append(req)
        return replies.pop(0)

    cls = direct_live.AgentsLiveClient if mode == "sync" else direct_live.AsyncAgentsLiveClient
    client = cls.create(
        api_key="pfy_live_direct_12345678",
        base_url="https://api.test",
        transport=httpx.MockTransport(handler),
    )
    try:
        _run_call(
            client,
            "record_live_consent",
            idempotency_key="11111111-1111-4111-8111-111111111111",
            terms_version="v1",
            terms_hash=TERMS_HASH,
            acknowledge="I_ACCEPT_LIVE_TRADING_RISK",
        )
        _run_call(
            client,
            "create_live_binding",
            idempotency_key="22222222-2222-4222-8222-222222222222",
            lane="delegated_wallet_relay",
            venue="polymarket",
            relay_id=RELAY_ID,
            link_code="relay_link_direct_secret99",
        )
        _run_call(
            client,
            "revoke_live_binding",
            BINDING_ID,
            idempotency_key="33333333-3333-4333-8333-333333333333",
        )
        _run_call(
            client,
            "check_live_readiness",
            idempotency_key="44444444-4444-4444-8444-444444444444",
            strategy_id=STRAT_ID,
            revision=2,
            caps=CAPS,
            leg_policy=SINGLE_POLICY,
            bindings=[BINDING_ID],
        )
        _run_call(
            client,
            "start_live_run",
            STRAT_ID,
            idempotency_key="55555555-5555-4555-8555-555555555555",
            revision=2,
            readiness_id=REF,
            caps=CAPS,
            leg_policy=SINGLE_POLICY,
            bindings=[BINDING_ID],
            confirm_live="START_LIVE_TRADING",
        )
        _run_call(
            client,
            "halt_live_run",
            RUN_ID,
            idempotency_key="66666666-6666-4666-8666-666666666666",
            confirm=True,
            reason="operator_halt",
        )
        _run_call(
            client,
            "kill_live_run",
            RUN_ID,
            idempotency_key="77777777-7777-4777-8777-777777777777",
            confirm=True,
            reason="operator_kill",
        )
        _run_call(client, "list_live_orders", RUN_ID, status="open", limit=10)
        _run_call(client, "get_live_reconciliation", RUN_ID)
    finally:
        _run_call(client, "close")

    expected = [
        ("POST", "/v1/agents/live/consents", True),
        ("POST", "/v1/agents/live/bindings", True),
        ("DELETE", f"/v1/agents/live/bindings/{BINDING_ID}", True),
        ("POST", "/v1/agents/readiness", True),
        ("POST", f"/v1/agents/strategies/{STRAT_ID}/runs", True),
        ("POST", f"/v1/agents/runs/{RUN_ID}/halt", True),
        ("POST", f"/v1/agents/runs/{RUN_ID}/kill", True),
        ("GET", f"/v1/agents/runs/{RUN_ID}/orders", False),
        ("GET", f"/v1/agents/runs/{RUN_ID}/live", False),
    ]
    assert [(r.method, r.url.path, "idempotency-key" in r.headers) for r in sent] == expected
    assert json.loads(sent[1].content) == {
        "lane": "delegated_wallet_relay",
        "venue": "polymarket",
        "relayId": RELAY_ID,
        "linkCode": "relay_link_direct_secret99",
    }
    assert json.loads(sent[5].content) == {"confirm": True, "reason": "operator_halt"}
    assert json.loads(sent[6].content) == {"confirm": True, "reason": "operator_kill"}


# ---------------------------------------------------------------------------
# 2. Secret redaction across 400/401/403/409/422/429/500 error responses
# ---------------------------------------------------------------------------

CONFIGURED_KEY = "pfy_live_configured_9876543210"
FOREIGN_PFY_KEY = "pfy_other_account_11223344"
FOREIGN_SK_KEY = "sk_live_foreign_55667788"
UNRELATED_BEARER = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJvdGhlcl91c2VyIn0.sigToken9988"
AUTH_TOKEN_CRED = "raw_auth_cred_778899"
RELAY_LINK_TOKEN = "relay_link_secret_abc12345"
PFY_RELAY_TOKEN = "pfy_relay_secret_xyz98765"
CUSTOM_LINK_CODE = RELAY_BINDING_BODY["linkCode"]
HEX_PRIVATE_KEY = "0x" + "ab12cd34" * 8
RAW_SIGNATURE_VAL = "0x" + "fe98dc76" * 8
SENSITIVE_RELAY_CODE_VAL = "rc_sensitive_value_4433"
SENSITIVE_TOKEN_VAL = "tok_sensitive_value_2211"
SENSITIVE_SECRET_VAL = "sec_sensitive_value_6655"
SENSITIVE_API_KEY_VAL = "custom_nonprefixed_key_8877"

BENIGN_MARKET_ID = "0x" + "10203040" * 8
BENIGN_ORDER_ID = "0x" + "50607080" * 8
BENIGN_TX_HASH = "0x" + "90a0b0c0" * 8

ALL_LEAKED_SECRETS = (
    CONFIGURED_KEY,
    FOREIGN_PFY_KEY,
    FOREIGN_SK_KEY,
    UNRELATED_BEARER,
    AUTH_TOKEN_CRED,
    RELAY_LINK_TOKEN,
    PFY_RELAY_TOKEN,
    CUSTOM_LINK_CODE,
    HEX_PRIVATE_KEY,
    RAW_SIGNATURE_VAL,
    SENSITIVE_RELAY_CODE_VAL,
    SENSITIVE_TOKEN_VAL,
    SENSITIVE_SECRET_VAL,
    SENSITIVE_API_KEY_VAL,
)

STATUS_CASES = [
    (400, "VALIDATION_ERROR", ValidationError),
    (401, "UNAUTHORIZED", AuthenticationError),
    (403, "LIVE_EXECUTION_DISABLED", ScopeError),
    (409, "KILL_SWITCH_ACTIVE", PredictefyError),
    (422, "LIVE_CAPS_EXCEEDED", PredictefyError),
    (429, "RATE_LIMITED", RateLimitError),
    (500, "INTERNAL_ERROR", ServerError),
]


def _poisoned_error_envelope(code: str) -> dict[str, Any]:
    return {
        "ok": False,
        "error": {
            "code": code,
            "message": (
                f"upstream rejected {CONFIGURED_KEY}, foreign {FOREIGN_PFY_KEY}, "
                f"stripe {FOREIGN_SK_KEY}, Authorization: Bearer {UNRELATED_BEARER}, "
                f"Authorization: Token {AUTH_TOKEN_CRED}, relay {RELAY_LINK_TOKEN} and "
                f"{PFY_RELAY_TOKEN}, body code {CUSTOM_LINK_CODE}, "
                f"private key {HEX_PRIVATE_KEY} on market {BENIGN_MARKET_ID} tx {BENIGN_TX_HASH}"
            ),
            "retryable": False,
            "requestId": f"req-{CONFIGURED_KEY}-{RELAY_LINK_TOKEN}",
            "exchange": f"venue-{FOREIGN_PFY_KEY}",
            "details": {
                "relayCode": SENSITIVE_RELAY_CODE_VAL,
                "relay_code": SENSITIVE_RELAY_CODE_VAL,
                "linkCode": CUSTOM_LINK_CODE,
                "link_code": RELAY_LINK_TOKEN,
                "token": SENSITIVE_TOKEN_VAL,
                "secret": SENSITIVE_SECRET_VAL,
                "privateKey": HEX_PRIVATE_KEY,
                "private_key": HEX_PRIVATE_KEY,
                "authorization": f"Bearer {UNRELATED_BEARER}",
                "apiKey": SENSITIVE_API_KEY_VAL,
                "api_key": FOREIGN_SK_KEY,
                "signature": RAW_SIGNATURE_VAL,
                "nested": {
                    "list": [
                        {
                            "note": f"leaked {PFY_RELAY_TOKEN} and Bearer {UNRELATED_BEARER}",
                            "privateKey": HEX_PRIVATE_KEY,
                            "relay_code": SENSITIVE_RELAY_CODE_VAL,
                            "secret": {"inner": SENSITIVE_SECRET_VAL},
                        }
                    ],
                    "marketId": BENIGN_MARKET_ID,
                    "orderId": BENIGN_ORDER_ID,
                    "txHash": BENIGN_TX_HASH,
                },
            },
        },
    }


@pytest.mark.parametrize("status,code,expected_cls", STATUS_CASES)
def test_live_http_errors_never_leak_secrets_on_any_surface(
    portal_env: Any, status: int, code: str, expected_cls: type[PredictefyError]
) -> None:
    client, _sent, replies, _api_key = portal_env
    replies.append(
        httpx.Response(
            status,
            headers={"x-request-id": f"hdr-{CONFIGURED_KEY}-{PFY_RELAY_TOKEN}"},
            json=_poisoned_error_envelope(code),
        )
    )

    with pytest.raises(expected_cls) as excinfo:
        _run_call(client, "create_binding", RELAY_BINDING_BODY)

    err = excinfo.value
    assert err.status == status
    assert err.code == code
    assert isinstance(err.details, dict)

    rendered_traceback = "".join(traceback.format_exception(type(err), err, err.__traceback__))
    surfaces = [
        err.message,
        str(err),
        repr(err),
        json.dumps(err.details),
        str(err.details),
        repr(err.details),
        str(err.request_id),
        str(err.exchange),
        err.code,
        rendered_traceback,
    ]
    for surface in surfaces:
        for secret in ALL_LEAKED_SECRETS:
            assert secret not in surface, f"secret {secret!r} leaked into surface: {surface!r}"

    assert "[redacted]" in err.message
    assert "[redacted]" in str(err)
    assert "[redacted]" in repr(err)
    for sensitive_key in (
        "relayCode",
        "relay_code",
        "linkCode",
        "link_code",
        "token",
        "secret",
        "privateKey",
        "private_key",
        "authorization",
        "apiKey",
        "api_key",
        "signature",
    ):
        assert err.details[sensitive_key] == "[redacted]"

    # Benign market/order/tx 64-hex identifiers must NOT be corrupted.
    assert BENIGN_MARKET_ID in err.message
    assert BENIGN_TX_HASH in err.message
    nested = err.details["nested"]
    assert isinstance(nested, dict)
    assert nested["marketId"] == BENIGN_MARKET_ID
    assert nested["orderId"] == BENIGN_ORDER_ID
    assert nested["txHash"] == BENIGN_TX_HASH


def test_portal_200_error_envelope_redacts_secrets(portal_env: Any) -> None:
    client, _sent, replies, _api_key = portal_env
    replies.append(httpx.Response(200, json=_poisoned_error_envelope("LIVE_CAPS_EXCEEDED")))

    with pytest.raises(PredictefyError) as excinfo:
        _run_call(client, "create_binding", RELAY_BINDING_BODY)

    err = excinfo.value
    combined = f"{err.message}\n{err}\n{err!r}\n{err.details!r}\n{err.request_id}\n{err.exchange}"
    for secret in ALL_LEAKED_SECRETS:
        assert secret not in combined


def test_poisoned_error_code_containing_secret_is_dropped_to_http_status(portal_env: Any) -> None:
    client, _sent, replies, _api_key = portal_env
    replies.append(
        httpx.Response(
            403,
            json={
                "ok": False,
                "error": {
                    "code": f"ERR_{FOREIGN_PFY_KEY}_{RELAY_LINK_TOKEN}",
                    "message": f"denied {FOREIGN_SK_KEY}",
                },
            },
        )
    )

    with pytest.raises(ScopeError) as excinfo:
        _run_call(client, "get_eligibility")

    err = excinfo.value
    assert err.code == "HTTP_403"
    for surface in (err.message, str(err), repr(err), err.code):
        assert FOREIGN_PFY_KEY not in surface
        assert RELAY_LINK_TOKEN not in surface
        assert FOREIGN_SK_KEY not in surface


# ---------------------------------------------------------------------------
# 3. Hex private keys, benign identifiers, cycles, and depth bounds
# ---------------------------------------------------------------------------


def test_hex_private_keys_redacted_in_secret_context_without_corrupting_benign_ids() -> None:
    bare_priv = "cd34ef56" * 8
    secret_texts = [
        (f"bad privateKey={HEX_PRIVATE_KEY}", HEX_PRIVATE_KEY),
        (f"bad private_key: {bare_priv}", bare_priv),
        (f"leaked private key {HEX_PRIVATE_KEY} during signing", HEX_PRIVATE_KEY),
        (f"wallet private key ({HEX_PRIVATE_KEY})", HEX_PRIVATE_KEY),
        (f"{HEX_PRIVATE_KEY} is not a valid private key", HEX_PRIVATE_KEY),
        (f"signer key is {bare_priv}", bare_priv),
    ]
    for raw, secret in secret_texts:
        redacted = redact_text_secrets(raw)
        assert secret not in redacted
        assert "[redacted]" in redacted

    benign_texts = [
        f"market {BENIGN_MARKET_ID} is closed",
        f"orderId={BENIGN_ORDER_ID} not found",
        f"txHash: {BENIGN_TX_HASH} reverted",
        f"conditionId={BENIGN_MARKET_ID} and termsHash={TERMS_HASH}",
        f"public key {BENIGN_MARKET_ID} verified",
        "RISK_LIMIT_EXCEEDED: ask_price_12345678 out of bounds",
        "Missing Bearer token; signature: invalid",
    ]
    for benign in benign_texts:
        assert redact_text_secrets(benign) == benign


def test_sanitize_error_detail_bounds_cycles_shared_refs_and_deep_nesting() -> None:
    # Cyclic dict and cyclic list must terminate cleanly without RecursionError.
    cyclic_dict: dict[str, Any] = {
        "relayCode": SENSITIVE_RELAY_CODE_VAL,
        "safe": "kept",
    }
    cyclic_dict["self"] = cyclic_dict

    cyclic_list: list[Any] = [f"token {FOREIGN_PFY_KEY}"]
    cyclic_list.append(cyclic_list)

    shared_leaf = {"marketId": BENIGN_MARKET_ID, "apiKey": FOREIGN_SK_KEY}

    detail = sanitize_error_detail(
        {
            "code": "CONFLICT",
            "message": cyclic_dict,
            "details": {
                "cycleDict": cyclic_dict,
                "cycleList": cyclic_list,
                "firstRef": shared_leaf,
                "secondRef": shared_leaf,
            },
        },
        CONFIGURED_KEY,
        409,
    )
    assert detail is not None
    assert SENSITIVE_RELAY_CODE_VAL not in str(detail)
    assert FOREIGN_PFY_KEY not in str(detail)
    assert FOREIGN_SK_KEY not in str(detail)

    details = detail["details"]
    assert isinstance(details, dict)
    assert details["cycleDict"] == {
        "relayCode": "[redacted]",
        "safe": "kept",
        "self": "[circular]",
    }
    assert details["cycleList"] == ["token [redacted]", "[circular]"]
    # Shared non-cyclic DAG references are preserved cleanly (not falsely flagged circular).
    assert details["firstRef"] == {"marketId": BENIGN_MARKET_ID, "apiKey": "[redacted]"}
    assert details["secondRef"] == {"marketId": BENIGN_MARKET_ID, "apiKey": "[redacted]"}

    # Deeply nested details (>32) must truncate containers without crashing or leaking outer secrets.
    deep: dict[str, Any] = {"token": SENSITIVE_TOKEN_VAL}
    for _ in range(45):
        deep = {"next": deep}
    deep_detail = sanitize_error_detail(
        {"code": "INTERNAL_ERROR", "message": "deep", "details": deep},
        CONFIGURED_KEY,
        500,
    )
    assert deep_detail is not None
    assert SENSITIVE_TOKEN_VAL not in str(deep_detail)
    assert "[truncated]" in str(deep_detail)


# ---------------------------------------------------------------------------
# 4. Round 1 regressions: key-rewrite sensitivity, literal-first ordering,
#    sk_/pfy_ word boundaries, and TS SDK sensitive-key parity
# ---------------------------------------------------------------------------


def test_sensitive_detail_key_redacts_value_even_when_key_text_is_rewritten(
    portal_env: Any,
) -> None:
    client, _sent, replies, api_key = portal_env
    rewritten_foreign_key = f"{FOREIGN_PFY_KEY}_privateKey"
    rewritten_configured_key = f"{api_key}_privateKey"
    rewritten_session_key = f"{FOREIGN_PFY_KEY}_sessionToken"
    session_val = "sess_opaque_value_9911"

    replies.append(
        httpx.Response(
            400,
            json={
                "ok": False,
                "error": {
                    "code": "VALIDATION_ERROR",
                    "message": "bad payload",
                    "details": {
                        rewritten_foreign_key: HEX_PRIVATE_KEY,
                        rewritten_configured_key: HEX_PRIVATE_KEY,
                        rewritten_session_key: session_val,
                    },
                },
            },
        )
    )

    with pytest.raises(ValidationError) as excinfo:
        _run_call(client, "create_binding", CORE_BINDING_BODY)

    err = excinfo.value
    assert isinstance(err.details, dict)
    combined = f"{err.message}\n{err}\n{err!r}\n{json.dumps(err.details)}"
    for leaked in (FOREIGN_PFY_KEY, api_key, HEX_PRIVATE_KEY, session_val):
        assert leaked not in combined
    assert all(val == "[redacted]" for val in err.details.values())

    # Direct unit check on the exact Codex Round 1 evidence payload.
    detail = sanitize_error_detail(
        {
            "code": "BAD_REQUEST",
            "message": "bad key",
            "details": {"pfy_other_account_11223344_privateKey": HEX_PRIVATE_KEY},
        },
        CONFIGURED_KEY,
        400,
    )
    assert detail is not None
    assert detail["details"] == {"[redacted]": "[redacted]"}
    assert HEX_PRIVATE_KEY not in json.dumps(detail)


def test_known_credential_with_embedded_pfy_suffix_is_fully_redacted(portal_env: Any) -> None:
    client, _sent, replies, _api_key = portal_env
    composite_link_code = "opaque-custom-link-code-98765-pfy_12345678"
    opaque_prefix = "opaque-custom-link-code-98765-"
    body = {**RELAY_BINDING_BODY, "linkCode": composite_link_code}

    replies.append(
        httpx.Response(
            400,
            json={
                "ok": False,
                "error": {
                    "code": "INVALID_LINK_CODE",
                    "message": f"link code rejected: {composite_link_code}",
                    "requestId": f"req-{composite_link_code}",
                    "details": {"echo": f"supplied {composite_link_code}"},
                },
            },
        )
    )

    with pytest.raises(ValidationError) as excinfo:
        _run_call(client, "create_binding", body)

    err = excinfo.value
    combined = f"{err.message}\n{err}\n{err!r}\n{err.request_id}\n{json.dumps(err.details)}"
    for leaked in (composite_link_code, opaque_prefix, "pfy_12345678"):
        assert leaked not in combined
    assert err.message == "link code rejected: [redacted]"
    assert err.request_id == "req-[redacted]"
    assert err.details == {"echo": "supplied [redacted]"}

    # Direct helper check: longest-first literal match and redaction-marker preservation.
    assert (
        redact_text_secrets(f"failed {composite_link_code}", composite_link_code)
        == "failed [redacted]"
    )
    assert (
        redact_text_secrets("already [redacted] and redac_val", "redac")
        == "already [redacted] and [redacted]_val"
    )


def test_sk_and_pfy_prefix_boundaries_preserve_benign_identifiers() -> None:
    benign_cases = [
        "risk_limit_exceeded",
        "task_12345678",
        "ask_price_cents",
        "my_sk_12345678",
        "foo_pfy_12345678",
        "code=risk_limit_exceeded details=ask_price_cents id=task_12345678",
    ]
    for benign in benign_cases:
        assert redact_text_secrets(benign, CONFIGURED_KEY) == benign

    # Real standalone sk_/pfy_ tokens still redact.
    for token in (FOREIGN_PFY_KEY, FOREIGN_SK_KEY, "pfy_12345678", "sk_12345678"):
        redacted = redact_text_secrets(f"bad token {token} in request", CONFIGURED_KEY)
        assert token not in redacted
        assert redacted == "bad token [redacted] in request"


def test_sensitive_detail_keys_parity_with_ts_sdk() -> None:
    sensitive_values = {
        "x-api-key": "opaque_x_api_key_val_111",
        "proxy-authorization": "Basic dXNlcjpwYXNz",
        "sessionToken": "opaque_session_camel_222",
        "session_token": "opaque_session_snake_333",
        "password": "opaque_password_val_444",
        "passphrase": "opaque_passphrase_val_555",
    }
    detail = sanitize_error_detail(
        {
            "code": "UNAUTHORIZED",
            "message": "auth failed",
            "details": {
                **sensitive_values,
                "nested": dict(sensitive_values),
                "risk_limit_exceeded": True,
                "ask_price_cents": 42,
            },
        },
        CONFIGURED_KEY,
        401,
    )
    assert detail is not None
    details = detail["details"]
    assert isinstance(details, dict)
    serialized = json.dumps(details)
    for key, raw_val in sensitive_values.items():
        assert raw_val not in serialized
        assert details[key] == "[redacted]"
        assert isinstance(details["nested"], dict)
        assert details["nested"][key] == "[redacted]"
    assert details["risk_limit_exceeded"] is True
    assert details["ask_price_cents"] == 42


def test_known_credential_matching_suffix_sensitive_detail_key_still_redacts_value(
    portal_env: Any,
) -> None:
    client, _sent, replies, _api_key = portal_env
    supplied_link_code = "pfy_other_account_11223344_sessionToken"
    leaked_session_token = "sess_opaque_value_9911"
    body = {**RELAY_BINDING_BODY, "linkCode": supplied_link_code}

    replies.append(
        httpx.Response(
            400,
            json={
                "ok": False,
                "error": {
                    "code": "VALIDATION_ERROR",
                    "message": "bad payload",
                    "details": {supplied_link_code: leaked_session_token},
                },
            },
        )
    )

    with pytest.raises(ValidationError) as excinfo:
        _run_call(client, "create_binding", body)

    err = excinfo.value
    assert isinstance(err.details, dict)
    assert err.details == {"[redacted]": "[redacted]"}
    for surface in (json.dumps(err.details), str(err.details), repr(err.details), str(err), repr(err)):
        assert leaked_session_token not in surface
        assert supplied_link_code not in surface
