"""Top-level barrel export and surface parity tests for TA1L live portal clients."""

from __future__ import annotations

import ast
import asyncio
import inspect
import pathlib
from typing import Optional, get_type_hints

import httpx
import pytest

import predictefy
import predictefy.agents_live_portal as portal_mod
from predictefy import (
    AGENTS_CONTRACT_HEADER,
    AGENTS_LIVE_CONTRACT_VERSION,
    AgentsClient,
    AgentsLiveClient,
    AsyncAgentsClient,
    AsyncAgentsLiveClient,
    AsyncLiveHttpClient,
    BindingList,
    BindingResult,
    ConsentResult,
    CoreBindingInput,
    EligibilityResult,
    HaltLiveRunResult,
    KillLiveRunResult,
    LegPolicy,
    LimitsResult,
    LimitsUpdated,
    LiveBinding,
    LiveBindingInput,
    LiveCancelState,
    LiveCancelSummary,
    LiveCaps,
    LiveCapsPatchBody,
    LiveConsent,
    LiveConsentBody,
    LiveEligibility,
    LiveHaltReason,
    LiveHttpClient,
    LiveLane,
    LiveLegRole,
    LiveOrderDetail,
    LiveOrderDetailState,
    LivePositionCheck,
    LiveReadiness,
    LiveReadinessBody,
    LiveReadinessCheck,
    LiveReceiptsState,
    LiveReconciliationStatus,
    LiveRelay,
    LiveRelayInput,
    LiveResult,
    LiveRun,
    LiveRunBindingRef,
    LiveRunEnvelope,
    LiveRunOrder,
    LiveRunOrderCounts,
    LiveRunUsage,
    LiveSettings,
    LiveStart,
    LiveStopBody,
    LiveTradingState,
    NetworkError,
    OrderList,
    ReadinessResult,
    ReconciliationResult,
    RelayBindingInput,
    RelayList,
    RelayResult,
    Revoked,
    RunStarted,
    StartLiveRunBody,
    ValidationError,
    parse_live_eligibility,
)

EXPECTED_EXPORTS: dict[str, object] = {
    "AGENTS_CONTRACT_HEADER": AGENTS_CONTRACT_HEADER,
    "AGENTS_LIVE_CONTRACT_VERSION": AGENTS_LIVE_CONTRACT_VERSION,
    "AgentsLiveClient": AgentsLiveClient,
    "AsyncAgentsLiveClient": AsyncAgentsLiveClient,
    "AsyncLiveHttpClient": AsyncLiveHttpClient,
    "BindingList": BindingList,
    "BindingResult": BindingResult,
    "ConsentResult": ConsentResult,
    "CoreBindingInput": CoreBindingInput,
    "EligibilityResult": EligibilityResult,
    "HaltLiveRunResult": HaltLiveRunResult,
    "KillLiveRunResult": KillLiveRunResult,
    "LegPolicy": LegPolicy,
    "LimitsResult": LimitsResult,
    "LimitsUpdated": LimitsUpdated,
    "LiveBinding": LiveBinding,
    "LiveBindingInput": LiveBindingInput,
    "LiveCancelState": LiveCancelState,
    "LiveCancelSummary": LiveCancelSummary,
    "LiveCaps": LiveCaps,
    "LiveCapsPatchBody": LiveCapsPatchBody,
    "LiveConsent": LiveConsent,
    "LiveConsentBody": LiveConsentBody,
    "LiveEligibility": LiveEligibility,
    "LiveHaltReason": LiveHaltReason,
    "LiveHttpClient": LiveHttpClient,
    "LiveLane": LiveLane,
    "LiveLegRole": LiveLegRole,
    "LiveOrderDetail": LiveOrderDetail,
    "LiveOrderDetailState": LiveOrderDetailState,
    "LivePositionCheck": LivePositionCheck,
    "LiveReadiness": LiveReadiness,
    "LiveReadinessBody": LiveReadinessBody,
    "LiveReadinessCheck": LiveReadinessCheck,
    "LiveReceiptsState": LiveReceiptsState,
    "LiveReconciliationStatus": LiveReconciliationStatus,
    "LiveRelay": LiveRelay,
    "LiveRelayInput": LiveRelayInput,
    "LiveResult": LiveResult,
    "LiveRun": LiveRun,
    "LiveRunBindingRef": LiveRunBindingRef,
    "LiveRunEnvelope": LiveRunEnvelope,
    "LiveRunOrder": LiveRunOrder,
    "LiveRunOrderCounts": LiveRunOrderCounts,
    "LiveRunUsage": LiveRunUsage,
    "LiveSettings": LiveSettings,
    "LiveStart": LiveStart,
    "LiveStopBody": LiveStopBody,
    "LiveTradingState": LiveTradingState,
    "OrderList": OrderList,
    "ReadinessResult": ReadinessResult,
    "ReconciliationResult": ReconciliationResult,
    "RelayBindingInput": RelayBindingInput,
    "RelayList": RelayList,
    "RelayResult": RelayResult,
    "Revoked": Revoked,
    "RunStarted": RunStarted,
    "StartLiveRunBody": StartLiveRunBody,
}

EXPECTED_METHODS = sorted(
    [
        "get_eligibility",
        "record_consent",
        "revoke_consent",
        "get_limits",
        "update_limits",
        "list_bindings",
        "create_binding",
        "get_binding",
        "revoke_binding",
        "list_relays",
        "register_relay",
        "check_readiness",
        "start_live_run",
        "get_live_run",
        "update_live_run_caps",
        "halt_live_run",
        "kill_live_run",
        "list_live_orders",
        "get_live_reconciliation",
    ]
)


def _public_portal_defs() -> set[str]:
    source = pathlib.Path(portal_mod.__file__ or "").read_text(encoding="utf-8")
    tree = ast.parse(source)
    names: set[str] = set()
    for node in tree.body:
        if isinstance(node, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
            if not node.name.startswith("_"):
                names.add(node.name)
        elif isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name) and not target.id.startswith("_"):
                    names.add(target.id)
        elif isinstance(node, ast.AnnAssign):
            if isinstance(node.target, ast.Name) and not node.target.id.startswith("_"):
                names.add(node.target.id)
    return names


def test_top_level_exports_match_portal_module() -> None:
    assert len(predictefy.__all__) == len(set(predictefy.__all__))
    all_set = set(predictefy.__all__)

    for name in all_set:
        assert hasattr(predictefy, name), f"Missing export listed in __all__: {name}"

    for name, imported in EXPECTED_EXPORTS.items():
        assert name in all_set, f"{name} missing from predictefy.__all__"
        canonical = getattr(portal_mod, name)
        assert imported is canonical
        assert getattr(predictefy, name) is canonical

    # Dynamic guard: every public symbol defined in agents_live_portal.py is exported at root.
    missing = _public_portal_defs() - all_set
    assert not missing, f"Public agents_live_portal symbols missing from __all__: {sorted(missing)}"

    # TA1 clients remain exported and distinct from TA1L live portal clients.
    assert AgentsClient is not AgentsLiveClient
    assert AsyncAgentsClient is not AsyncAgentsLiveClient


def test_top_level_sync_and_async_method_parity() -> None:
    sync_methods = sorted(
        name
        for name, _ in inspect.getmembers(AgentsLiveClient, predicate=inspect.isfunction)
        if not name.startswith("_")
    )
    async_methods = sorted(
        name
        for name, _ in inspect.getmembers(AsyncAgentsLiveClient, predicate=inspect.isfunction)
        if not name.startswith("_")
    )
    assert sync_methods == EXPECTED_METHODS
    assert async_methods == EXPECTED_METHODS
    for name in EXPECTED_METHODS:
        sync_fn = getattr(AgentsLiveClient, name)
        async_fn = getattr(AsyncAgentsLiveClient, name)
        assert inspect.iscoroutinefunction(async_fn)
        assert inspect.signature(sync_fn) == inspect.signature(async_fn)


@pytest.mark.parametrize("mode", ["sync", "async"])
def test_top_level_portal_client_smoke_and_validation(mode: str) -> None:
    sent: list[httpx.Request] = []
    payload = {
        "eligibility": {
            "eligible": True,
            "planEntitled": True,
            "consentActive": True,
            "currentTermsVersion": "v1",
            "limitsConfigured": True,
            "activeLiveRuns": 0,
            "maxLiveRuns": 1,
            "verifiedBindings": 1,
            "enabledLanes": ["core_execution"],
            "reasons": [],
        }
    }

    def handler(req: httpx.Request) -> httpx.Response:
        sent.append(req)
        return httpx.Response(200, json={"ok": True, "data": payload})

    options = {
        "base_url": "https://portal.test",
        "api_key": "testkey",
        "transport": httpx.MockTransport(handler),
    }

    if mode == "sync":
        http = LiveHttpClient(**options)
        try:
            client = AgentsLiveClient(http)
            assert client.get_eligibility() == payload
            with pytest.raises(ValidationError):
                client.get_binding("../escape")
            with pytest.raises(ValidationError) as exc:
                client.revoke_consent(idempotency_key="bad,key")
            assert exc.value.code == "INVALID_IDEMPOTENCY_KEY"
        finally:
            http.close()
    else:
        async def _run() -> None:
            http = AsyncLiveHttpClient(**options)
            try:
                client = AsyncAgentsLiveClient(http)
                assert await client.get_eligibility() == payload
                with pytest.raises(ValidationError):
                    await client.get_binding("../escape")
                with pytest.raises(ValidationError) as exc:
                    await client.revoke_consent(idempotency_key="bad,key")
                assert exc.value.code == "INVALID_IDEMPOTENCY_KEY"
            finally:
                await http.close()

        asyncio.run(_run())

    assert len(sent) == 1
    assert sent[0].method == "GET"
    assert sent[0].url.path == "/api/platform/v1/agents/live/eligibility"
    assert sent[0].headers[AGENTS_CONTRACT_HEADER] == AGENTS_LIVE_CONTRACT_VERSION


def test_live_eligibility_typed_dict_declares_optional_current_terms_hash() -> None:
    assert "currentTermsVersion" in LiveEligibility.__required_keys__
    assert "currentTermsHash" in LiveEligibility.__optional_keys__
    assert get_type_hints(LiveEligibility)["currentTermsHash"] == Optional[str]


@pytest.mark.parametrize("mode", ["sync", "async"])
@pytest.mark.parametrize(
    ("extra", "expected_hash"),
    [
        ({"currentTermsHash": "a" * 64}, "a" * 64),
        ({"currentTermsHash": None}, None),
        ({}, None),
    ],
)
def test_portal_client_eligibility_current_terms_hash_variants(
    mode: str, extra: dict[str, object], expected_hash: Optional[str]
) -> None:
    payload: dict[str, object] = {
        "eligibility": {
            "eligible": True,
            "planEntitled": True,
            "consentActive": True,
            "currentTermsVersion": "v1",
            "limitsConfigured": True,
            "activeLiveRuns": 0,
            "maxLiveRuns": 1,
            "verifiedBindings": 1,
            "enabledLanes": ["core_execution"],
            "reasons": [],
            **extra,
        }
    }

    def handler(_req: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"ok": True, "data": payload})

    options = {
        "base_url": "https://portal.test",
        "api_key": "testkey",
        "transport": httpx.MockTransport(handler),
    }

    if mode == "sync":
        http = LiveHttpClient(**options)
        try:
            result = AgentsLiveClient(http).get_eligibility()
        finally:
            http.close()
    else:
        async def _run() -> EligibilityResult:
            http = AsyncLiveHttpClient(**options)
            try:
                return await AsyncAgentsLiveClient(http).get_eligibility()
            finally:
                await http.close()

        result = asyncio.run(_run())

    assert result == payload
    parsed = parse_live_eligibility(result["eligibility"])
    assert parsed.current_terms_hash == expected_hash


@pytest.mark.parametrize("bad_hash", ["", "   ", 123, True, False, [], {}])
def test_live_eligibility_rejects_invalid_current_terms_hash_values(bad_hash: object) -> None:
    raw = {
        "eligible": True,
        "planEntitled": True,
        "consentActive": True,
        "currentTermsVersion": "v1",
        "currentTermsHash": bad_hash,
        "limitsConfigured": True,
        "activeLiveRuns": 0,
        "maxLiveRuns": 1,
        "verifiedBindings": 1,
        "enabledLanes": ["core_execution"],
        "reasons": [],
    }
    with pytest.raises(NetworkError, match="currentTermsHash") as caught:
        parse_live_eligibility(raw)
    assert caught.value.code == "INVALID_RESPONSE"
    assert caught.value.retryable is False
