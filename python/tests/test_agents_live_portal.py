"""Exercise every live route with sync and async transports, without opening sockets."""

from __future__ import annotations

import asyncio
import inspect
import json
from typing import get_type_hints
from uuid import UUID

import httpx
import pytest

from predictefy.agents_live_portal import (
    AgentsLiveClient, AsyncAgentsLiveClient, AsyncLiveHttpClient, LiveHttpClient,
)
from predictefy.errors import NetworkError, ServerError, ValidationError

ID = "a?b#c %é"
ENCODED = "a%3Fb%23c%20%25%C3%A9"
RUN = f"/runs/{ENCODED}/live"
BINDING = f"/live/bindings/{ENCODED}"
REF = "4f0c1b9e-0000-4000-8000-000000000001"
CONSENT = {
    "termsVersion": "v1", "termsHash": "a" * 64,
    "acknowledge": "I_ACCEPT_LIVE_TRADING_RISK",
}
CAPS = {
    "maxOrderUsd": "0.000001", "maxOpenExposureUsd": "20", "maxDailySpendUsd": "50",
    "maxDailyLossUsd": "10", "maxOrdersPerMinute": 5, "maxOpenOrders": 3,
}
CORE = {"lane": "core_execution", "venue": "example", "credentialId": REF}
RELAY = {"name": "relay", "baseUrl": "https://relay.test", "keyId": "k1", "publicKey": "a" * 43}
SETTINGS = {"caps": CAPS, "legPolicy": {"mode": "single_venue"}, "bindings": [REF]}
READINESS = {"strategyId": REF, "revision": 3, "mode": "live", "live": SETTINGS}
START = {
    "revision": 3, "mode": "live", "readinessId": REF, "confirm": True,
    "live": {**SETTINGS, "confirmLive": "START_LIVE_TRADING"},
}
PATCH = {"maxOrderUsd": "0.000001"}
STOP = {"confirm": True, "reason": "manual"}
PAGE = {"limit": 100, "cursor": "a+/="}
PAGE_QUERY = {"limit": "100", "cursor": "a+/="}
ORDERS = {**PAGE, "state": "working", "receipts_state": "pending"}
ORDER_QUERY = {**PAGE_QUERY, "state": "working", "receiptsState": "pending"}

# Method name, positional and keyword arguments, HTTP verb, path, query and JSON body.
ROUTES = [
    ("get_eligibility", (), {}, "GET", "/live/eligibility", {}, None),
    ("record_consent", (CONSENT,), {}, "POST", "/live/consents", {}, CONSENT),
    ("revoke_consent", (), {}, "DELETE", "/live/consents/current", {}, None),
    ("get_limits", (), {}, "GET", "/live/limits", {}, None),
    ("update_limits", (CAPS,), {}, "PATCH", "/live/limits", {}, CAPS),
    ("list_bindings", (), PAGE, "GET", "/live/bindings", PAGE_QUERY, None),
    ("create_binding", (CORE,), {}, "POST", "/live/bindings", {}, CORE),
    ("get_binding", (ID,), {}, "GET", BINDING, {}, None),
    ("revoke_binding", (ID,), {}, "DELETE", BINDING, {}, None),
    ("list_relays", (), {}, "GET", "/live/relays", {}, None),
    ("register_relay", (RELAY,), {}, "POST", "/live/relays", {}, RELAY),
    ("check_readiness", (READINESS,), {}, "POST", "/live/readiness", {}, READINESS),
    ("start_live_run", (ID, START), {}, "POST", f"/strategies/{ENCODED}/live/runs", {}, START),
    ("get_live_run", (ID,), {}, "GET", RUN, {}, None),
    ("update_live_run_caps", (ID, PATCH), {}, "PATCH", RUN, {}, PATCH),
    ("halt_live_run", (ID, STOP), {}, "POST", RUN + "/halt", {}, STOP),
    ("kill_live_run", (ID, STOP), {}, "POST", RUN + "/kill", {}, STOP),
    ("list_live_orders", (ID,), ORDERS, "GET", RUN + "/orders", ORDER_QUERY, None),
    ("get_live_reconciliation", (ID,), {}, "GET", RUN + "/reconciliation", {}, None),
]


@pytest.fixture(params=["sync", "async"])
def transport(request):
    sent = []
    replies = []

    def handler(req):
        sent.append(req)
        return replies.pop(0)

    options = {
        "base_url": "https://portal.test", "api_key": "testkey",
        "transport": httpx.MockTransport(handler),
    }
    if request.param == "sync":
        http = LiveHttpClient(**options)
        try:
            yield AgentsLiveClient(http), sent, replies
        finally:
            http.close()
    else:
        http = AsyncLiveHttpClient(**options)
        try:
            yield AsyncAgentsLiveClient(http), sent, replies
        finally:
            asyncio.run(http.close())


def invoke(client, name, *args, **kwargs):
    result = getattr(client, name)(*args, **kwargs)
    return asyncio.run(result) if inspect.isawaitable(result) else result


@pytest.mark.parametrize("name,args,kwargs,method,path,query,body", ROUTES)
def test_route(transport, name, args, kwargs, method, path, query, body):
    client, sent, replies = transport
    data = {"path": path, "page": {"limit": 100, "nextCursor": None}}
    for flag in ("ok", "success", "success"):
        replies.append(httpx.Response(200, json={flag: True, "data": data}))
    assert invoke(client, name, *args, **kwargs) == data
    for _ in range(2):
        assert invoke(client, name, *args, **kwargs, idempotency_key="retry-1") == data
    assert len(sent) == 3
    for index, req in enumerate(sent):
        assert req.method == method
        assert req.url.host == "portal.test"
        assert req.url.raw_path.split(b"?")[0].decode() == "/api/platform/v1/agents" + path
        assert dict(req.url.params) == query
        assert (json.loads(req.content) if req.content else None) == body
        assert req.headers["authorization"] == "Bearer testkey"
        assert req.headers["x-predictefy-agents-contract"] == "agents-v1.3"
        key = req.headers.get("idempotency-key")
        if index:
            assert key == "retry-1"
        elif method == "GET":
            assert key is None
        else:
            assert UUID(key).version == 4


def test_matching_signatures():
    for name, *_ in ROUTES:
        sync = getattr(AgentsLiveClient, name)
        asynchronous = getattr(AsyncAgentsLiveClient, name)
        assert inspect.iscoroutinefunction(asynchronous)
        assert inspect.signature(sync) == inspect.signature(asynchronous)
        assert get_type_hints(sync) == get_type_hints(asynchronous)


def test_default_stops_have_independent_keys(transport):
    client, sent, replies = transport
    for name in ("halt_live_run", "halt_live_run", "kill_live_run"):
        replies.append(httpx.Response(200, json={"ok": True, "data": {}}))
        invoke(client, name, ID)
    assert len({req.headers["idempotency-key"] for req in sent}) == 3
    for req in sent:
        assert json.loads(req.content) == {"confirm": True}


@pytest.mark.parametrize("bad", [
    None, False, 123, [], {}, "", " ", " padded", ".", "..", "a/b", "a%2fb", "%252f", "%00", "a\\b",
    "a\nb", "a\0b", "a\x7fb", "a\x85b", "\ud800",
])
def test_invalid_id(transport, bad):
    client, sent, _ = transport
    for name, args, *_ in ROUTES:
        if args and args[0] == ID:
            with pytest.raises(ValidationError):
                invoke(client, name, bad, *args[1:])
    assert not sent


@pytest.mark.parametrize("bad", ["", " bad", "a,b", "a\nb", "null", "undefined", "x" * 201])
def test_invalid_key(transport, bad):
    client, sent, _ = transport
    with pytest.raises(ValidationError) as error:
        invoke(client, "revoke_consent", idempotency_key=bad)
    assert error.value.code == "INVALID_IDEMPOTENCY_KEY"
    assert not sent


@pytest.mark.parametrize("bad", [0, 101, False, 1.5, float("nan"), float("inf"), 1e308])
def test_invalid_limit(transport, bad):
    client, sent, _ = transport
    with pytest.raises(ValidationError):
        invoke(client, "list_live_orders", ID, limit=bad)
    assert not sent


def test_start_requires_both_confirmations(transport):
    client, sent, _ = transport
    for body in ({**START, "confirm": 1}, {**START, "live": SETTINGS}):
        with pytest.raises(ValidationError) as error:
            invoke(client, "start_live_run", ID, body)
        assert error.value.code == "LIVE_CONFIRMATION_REQUIRED"
    assert not sent


def test_malformed_data(transport):
    client, _, replies = transport
    replies.append(httpx.Response(200, json={"ok": True, "data": None}))
    with pytest.raises(NetworkError) as error:
        invoke(client, "get_limits")
    assert error.value.code == "INVALID_RESPONSE"


def test_control_timeout_propagates_without_retry(transport):
    client, sent, replies = transport
    detail = {
        "code": "CONTROL_TIMEOUT", "message": "unconfirmed", "retryable": True,
        "details": {"outcome": "unknown"},
    }
    replies.append(httpx.Response(
        503, json={"ok": False, "error": detail}, headers={"x-request-id": "req1"},
    ))
    with pytest.raises(ServerError) as error:
        invoke(client, "kill_live_run", ID)
    assert error.value.status == 503
    assert error.value.code == "CONTROL_TIMEOUT"
    assert error.value.request_id == "req1"
    assert error.value.retryable is True
    assert error.value.details == detail["details"]
    assert len(sent) == 1
