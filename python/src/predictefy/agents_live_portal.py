"""Live execution over the Portal agents-v1.3 API.

Use LiveHttpClient or AsyncLiveHttpClient with the Portal origin and bearer token.
Supply idempotency_key on the first call and every manual retry of the same write.
Omitting it creates a fresh UUID per call. USD amounts are decimal strings.
"""

from __future__ import annotations

import re
from typing import Literal, Mapping, Optional, Sequence, TypeAlias, TypedDict, TypeVar
from urllib.parse import quote
from uuid import uuid4

import httpx

from ._agents_requests import _invalid, _key, _sent
from ._http import HttpClient, _unwrap_data
from .agents_live_types import (
    AGENTS_CONTRACT_HEADER, AGENTS_LIVE_CONTRACT_VERSION, LegPolicy, LiveCancelSummary,
    LiveCaps, LiveHaltBody, LiveHaltReason, LiveLane, LiveLegRole, LiveCancelState, LiveOrderDetailState,
    LivePositionCheck, LiveReceiptsState, LiveRunBindingRef, LiveRunOrderCounts,
    LiveRunStatus, LiveRunUsage, LiveTradingState,
)
from .agents_types import (
    AgentKillSwitch, AgentPage, AgentPaperOrder, AgentPosition, AgentRunSummary,
    KillFence,
)
from .async_client import AsyncHttpClient
from .errors import NetworkError


class LiveCapsPatchBody(TypedDict, total=False):
    maxOrderUsd: str
    maxOpenExposureUsd: str
    maxDailySpendUsd: str
    maxDailyLossUsd: str
    maxOrdersPerMinute: int
    maxOpenOrders: int


class LiveSettings(TypedDict):
    caps: LiveCaps
    legPolicy: LegPolicy
    bindings: list[str]


class LiveStart(LiveSettings):
    confirmLive: Literal[True, "START_LIVE_TRADING"]


class LiveReadinessBody(TypedDict):
    strategyId: str
    revision: int
    mode: Literal["live"]
    live: LiveSettings


class StartLiveRunBody(TypedDict):
    revision: int
    mode: Literal["live"]
    readinessId: str
    confirm: Literal[True]
    live: LiveStart


class _Reason(TypedDict, total=False):
    reason: str


class LiveStopBody(_Reason):
    confirm: Literal[True]


class _RequiredLiveEligibility(TypedDict):
    eligible: bool
    planEntitled: bool
    consentActive: bool
    currentTermsVersion: Optional[str]
    limitsConfigured: bool
    activeLiveRuns: int
    maxLiveRuns: Literal[1]
    verifiedBindings: int
    enabledLanes: list[LiveLane]
    reasons: list[str]


class LiveEligibility(_RequiredLiveEligibility, total=False):
    # Additive in agents-v1.3; total=False keeps this NotRequired on Python 3.10 too.
    currentTermsHash: Optional[str]


class LiveConsentBody(TypedDict):
    termsVersion: str
    termsHash: str
    acknowledge: Literal["I_ACCEPT_LIVE_TRADING_RISK"]


class LiveConsent(TypedDict):
    id: str
    termsVersion: str
    termsHash: str
    actorType: Literal["account", "api_key"]
    acceptedAt: str
    revokedAt: Optional[str]


class CoreBindingInput(TypedDict):
    lane: Literal["core_execution"]
    venue: str
    credentialId: str


class _LinkCode(TypedDict, total=False):
    linkCode: str


class RelayBindingInput(_LinkCode):
    lane: Literal["delegated_wallet_relay"]
    venue: str
    relayId: str


LiveBindingInput: TypeAlias = CoreBindingInput | RelayBindingInput


class LiveBinding(LiveRunBindingRef):
    status: Literal["pending", "verified", "suspended", "revoked", "failed"]
    credentialId: Optional[str]
    relayId: Optional[str]
    walletAddress: Optional[str]
    dedicated: bool
    country: Optional[str]
    countryAttestedAt: Optional[str]
    verifiedAt: Optional[str]
    expiresAt: Optional[str]
    revokedAt: Optional[str]
    failureCode: Optional[str]
    createdAt: str
    updatedAt: str


class _RelayFields(TypedDict):
    name: str
    baseUrl: str
    keyId: str


class LiveRelayInput(_RelayFields):
    publicKey: str


class LiveRelay(_RelayFields):
    id: str
    kind: Literal["self", "partner"]
    status: Literal["pending", "verified", "suspended"]
    createdAt: str
    updatedAt: str


class LiveReadinessCheck(TypedDict):
    code: Literal[
        "REVISION_VALID", "KILL_SWITCH_CLEAR", "TARGETS_OPEN", "BOOKS_FRESH",
        "FEES_VERIFIED", "VENUE_CAPABLE", "PLAN_ENTITLED", "LIMITS_SET",
        "PAYOUT_COMPATIBLE", "LIVE_CONSENT", "LIVE_CAPS", "LIVE_BINDINGS",
        "LIVE_EXECUTOR", "LIVE_RUN_SLOT", "VENUE_BALANCE",
    ]
    passed: bool
    detail: str


class LiveReadiness(TypedDict):
    id: str
    passed: bool
    expiresAt: str
    killEpoch: int
    definitionHash: str
    checks: list[LiveReadinessCheck]


class LiveReconciliationStatus(TypedDict):
    runId: str
    tradingState: LiveTradingState
    haltReason: Optional[LiveHaltReason]
    orders: LiveRunOrderCounts
    liveCancelSummary: Optional[LiveCancelSummary]
    positionsLeftOpen: list[AgentPosition]
    positionsFinal: bool
    finalityVersion: int
    positionCheck: LivePositionCheck
    lastReconciledAt: Optional[str]
    stoppedAt: Optional[str]
    settledAt: Optional[str]


class LiveRun(LiveReconciliationStatus):
    caps: LiveCaps
    legPolicy: LegPolicy
    bindings: list[LiveRunBindingRef]
    usage: LiveRunUsage


class LiveRunEnvelope(TypedDict):
    id: str
    strategyId: str
    revision: int
    definitionHash: str
    mode: Literal["live"]
    status: LiveRunStatus
    statusReason: Optional[str]
    readinessId: str
    killEpoch: int
    lastSeq: int
    assumptions: list[str]
    summary: AgentRunSummary
    createdAt: str
    startedAt: Optional[str]
    endedAt: Optional[str]
    live: LiveRun


class _StoppedLiveRun(TypedDict):
    run: LiveRunEnvelope
    liveCancelSummary: LiveCancelSummary
    positionsLeftOpen: list[AgentPosition]
    positionsFinal: bool


class HaltLiveRunResult(_StoppedLiveRun, total=False):
    # Present when flatten=True was sent. True while the run is still selling its positions.
    flattening: Optional[bool]


class KillLiveRunResult(_StoppedLiveRun):
    killSwitch: AgentKillSwitch
    fence: KillFence


class LiveOrderDetail(TypedDict):
    state: LiveOrderDetailState
    heldUsd: str
    cancelState: LiveCancelState
    receiptsState: LiveReceiptsState
    sendStartedAt: Optional[str]
    idempotencyKey: str
    lane: LiveLane
    venueOrderId: Optional[str]
    executionId: Optional[str]
    legRole: LiveLegRole
    pairId: Optional[str]
    feeMicros: int
    expiresAt: Optional[str]


class LiveRunOrder(AgentPaperOrder):
    live: LiveOrderDetail


EligibilityResult = TypedDict("EligibilityResult", {"eligibility": LiveEligibility})
ConsentResult = TypedDict("ConsentResult", {"consent": LiveConsent})
Revoked = TypedDict("Revoked", {"revoked": Literal[True]})
LimitsResult = TypedDict("LimitsResult", {"limits": Optional[LiveCaps], "ceilings": LiveCaps})
LimitsUpdated = TypedDict("LimitsUpdated", {"limits": LiveCaps})
BindingResult = TypedDict("BindingResult", {"binding": LiveBinding})
BindingList = TypedDict("BindingList", {"bindings": list[LiveBinding], "page": AgentPage})
RelayResult = TypedDict("RelayResult", {"relay": LiveRelay})
RelayList = TypedDict("RelayList", {"relays": list[LiveRelay]})
ReadinessResult = TypedDict("ReadinessResult", {"readiness": LiveReadiness})
RunStarted = TypedDict("RunStarted", {"run": LiveRunEnvelope})
LiveResult = TypedDict("LiveResult", {"live": LiveRun})
OrderList = TypedDict("OrderList", {"orders": list[LiveRunOrder], "page": AgentPage})
ReconciliationResult = TypedDict("ReconciliationResult", {"reconciliation": LiveReconciliationStatus})

_Result = TypeVar("_Result")
_BASE = "/api/platform/v1/agents"


def _segment(value: str) -> str:
    if (
        type(value) is not str or not value or value in (".", "..") or value.strip() != value
        or re.search(r"[/\\\x00-\x1f\x7f-\x9f\ud800-\udfff]|%(?:25|2e|2f|5c|[01][a-f0-9]|7f)", value, re.I)
    ):
        raise _invalid("INVALID_PATH_SEGMENT", "Expected a single non-empty, unpadded path id")
    return quote(value, safe="")


def _run(run_id: str) -> str:
    return f"/runs/{_segment(run_id)}/live"


def _headers(method: str, key: Optional[str]) -> dict[str, str]:
    headers = {AGENTS_CONTRACT_HEADER: AGENTS_LIVE_CONTRACT_VERSION}
    if key is None and method != "GET":
        key = str(uuid4())
    if key is not None:
        headers.update(_key(key))
    return headers


def _page(limit: Optional[int], cursor: Optional[str], **filters: Optional[str]) -> dict[str, object]:
    if limit is not None and (type(limit) is not int or not 1 <= limit <= 100):
        raise _invalid("VALIDATION_ERROR", "limit must be an integer from 1 to 100")
    return _sent(limit=limit, cursor=cursor, **filters)


def _start(body: StartLiveRunBody) -> StartLiveRunBody:
    live = body.get("live") if isinstance(body, dict) else None
    confirmation = live.get("confirmLive") if isinstance(live, dict) else None
    if (confirmation is not True and confirmation != "START_LIVE_TRADING") or body.get("confirm") is not True:
        raise _invalid("LIVE_CONFIRMATION_REQUIRED", "Starting a live run requires both confirmations")
    return body


def _stop(body: Optional[LiveStopBody]) -> LiveStopBody:
    return {"confirm": True} if body is None else body


def _halt(body: Optional[LiveHaltBody | LiveStopBody], flatten: Optional[bool]) -> dict[str, object]:
    """Build the halt body. The ``flatten`` argument wins over ``body["flatten"]``."""
    sent: dict[str, object] = {**_stop(body)}
    if flatten is not None:
        sent["flatten"] = flatten
    if sent.get("flatten") is None:
        sent.pop("flatten", None)  # The server refuses null, so None is not sent.
    elif type(sent["flatten"]) is not bool:
        raise _invalid("VALIDATION_ERROR", "flatten must be a boolean")
    return sent


def _portal(envelope: Optional[dict[str, object]]) -> Optional[dict[str, object]]:
    """Translate only the Portal flag, leaving SDK error handling and redaction intact."""
    if envelope and "ok" in envelope and "success" not in envelope:
        return {**envelope, "success": envelope["ok"]}
    return envelope


class LiveHttpClient(HttpClient):
    def _decode(
        self,
        resp: httpx.Response,
        envelope: Optional[dict[str, object]] = None,
        *,
        headers: Optional[Mapping[str, str]] = None,
        extra_secrets: Sequence[str] = (),
    ) -> dict[str, object]:
        return super()._decode(
            resp, _portal(envelope), headers=headers, extra_secrets=extra_secrets
        )


class AsyncLiveHttpClient(AsyncHttpClient):
    def _decode(
        self,
        resp: httpx.Response,
        envelope: Optional[dict[str, object]] = None,
        *,
        headers: Optional[Mapping[str, str]] = None,
        extra_secrets: Sequence[str] = (),
    ) -> dict[str, object]:
        return super()._decode(
            resp, _portal(envelope), headers=headers, extra_secrets=extra_secrets
        )


def _data(result: type[_Result], envelope: Mapping[str, object]) -> _Result:
    if not isinstance(envelope.get("data"), dict):
        raise NetworkError(status=0, code="INVALID_RESPONSE", retryable=False,
                           message=f"Expected a {result.__name__} object")
    return _unwrap_data(envelope)


class AgentsLiveClient:
    """One request per call. Provide a Portal transport or a normalized SDK transport."""

    def __init__(self, http: HttpClient) -> None:
        self._http = http

    def _call(
        self, _result: type[_Result], method: str, path: str, key: Optional[str],
        body: Optional[Mapping[str, object]] = None, *,
        query: Optional[Mapping[str, object]] = None,
    ) -> _Result:
        env = self._http.request(
            method, _BASE + path, body=body, query=query, headers=_headers(method, key)
        )
        return _data(_result, env)

    def get_eligibility(self, *, idempotency_key: Optional[str] = None) -> EligibilityResult:
        return self._call(EligibilityResult, "GET", "/live/eligibility", idempotency_key)

    def record_consent(
        self, body: LiveConsentBody, *, idempotency_key: Optional[str] = None,
    ) -> ConsentResult:
        return self._call(ConsentResult, "POST", "/live/consents", idempotency_key, body)

    def revoke_consent(self, *, idempotency_key: Optional[str] = None) -> Revoked:
        return self._call(Revoked, "DELETE", "/live/consents/current", idempotency_key)

    def get_limits(self, *, idempotency_key: Optional[str] = None) -> LimitsResult:
        return self._call(LimitsResult, "GET", "/live/limits", idempotency_key)

    def update_limits(
        self, body: LiveCaps, *, idempotency_key: Optional[str] = None,
    ) -> LimitsUpdated:
        return self._call(LimitsUpdated, "PATCH", "/live/limits", idempotency_key, body)

    def list_bindings(
        self, *, limit: Optional[int] = None, cursor: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> BindingList:
        query = _page(limit, cursor)
        return self._call(BindingList, "GET", "/live/bindings", idempotency_key, query=query)

    def create_binding(
        self, body: LiveBindingInput, *, idempotency_key: Optional[str] = None,
    ) -> BindingResult:
        return self._call(BindingResult, "POST", "/live/bindings", idempotency_key, body)

    def get_binding(self, binding_id: str, *, idempotency_key: Optional[str] = None) -> BindingResult:
        path = f"/live/bindings/{_segment(binding_id)}"
        return self._call(BindingResult, "GET", path, idempotency_key)

    def revoke_binding(self, binding_id: str, *, idempotency_key: Optional[str] = None) -> Revoked:
        path = f"/live/bindings/{_segment(binding_id)}"
        return self._call(Revoked, "DELETE", path, idempotency_key)

    def list_relays(self, *, idempotency_key: Optional[str] = None) -> RelayList:
        return self._call(RelayList, "GET", "/live/relays", idempotency_key)

    def register_relay(
        self, body: LiveRelayInput, *, idempotency_key: Optional[str] = None,
    ) -> RelayResult:
        return self._call(RelayResult, "POST", "/live/relays", idempotency_key, body)

    def check_readiness(
        self, body: LiveReadinessBody, *, idempotency_key: Optional[str] = None,
    ) -> ReadinessResult:
        return self._call(ReadinessResult, "POST", "/live/readiness", idempotency_key, body)

    def start_live_run(
        self, strategy_id: str, body: StartLiveRunBody, *, idempotency_key: Optional[str] = None,
    ) -> RunStarted:
        path = f"/strategies/{_segment(strategy_id)}/live/runs"
        return self._call(RunStarted, "POST", path, idempotency_key, _start(body))

    def get_live_run(self, run_id: str, *, idempotency_key: Optional[str] = None) -> LiveResult:
        return self._call(LiveResult, "GET", _run(run_id), idempotency_key)

    def update_live_run_caps(
        self, run_id: str, body: LiveCapsPatchBody, *, idempotency_key: Optional[str] = None,
    ) -> LiveResult:
        return self._call(LiveResult, "PATCH", _run(run_id), idempotency_key, body)

    def halt_live_run(
        self, run_id: str, body: Optional[LiveHaltBody | LiveStopBody] = None, *,
        flatten: Optional[bool] = None, idempotency_key: Optional[str] = None,
    ) -> HaltLiveRunResult:
        path = _run(run_id) + "/halt"
        return self._call(HaltLiveRunResult, "POST", path, idempotency_key, _halt(body, flatten))

    def kill_live_run(
        self, run_id: str, body: Optional[LiveStopBody] = None, *,
        idempotency_key: Optional[str] = None,
    ) -> KillLiveRunResult:
        path = _run(run_id) + "/kill"
        return self._call(KillLiveRunResult, "POST", path, idempotency_key, _stop(body))

    def list_live_orders(
        self, run_id: str, *, state: Optional[LiveOrderDetailState] = None,
        receipts_state: Optional[LiveReceiptsState] = None, limit: Optional[int] = None,
        cursor: Optional[str] = None, idempotency_key: Optional[str] = None,
    ) -> OrderList:
        query = _page(limit, cursor, state=state, receiptsState=receipts_state)
        return self._call(OrderList, "GET", _run(run_id) + "/orders", idempotency_key, query=query)

    def get_live_reconciliation(
        self, run_id: str, *, idempotency_key: Optional[str] = None,
    ) -> ReconciliationResult:
        path = _run(run_id) + "/reconciliation"
        return self._call(ReconciliationResult, "GET", path, idempotency_key)


class AsyncAgentsLiveClient:
    """One request per call. Provide a Portal transport or a normalized SDK transport."""

    def __init__(self, http: AsyncHttpClient) -> None:
        self._http = http

    async def _call(
        self, _result: type[_Result], method: str, path: str, key: Optional[str],
        body: Optional[Mapping[str, object]] = None, *,
        query: Optional[Mapping[str, object]] = None,
    ) -> _Result:
        env = await self._http.request(
            method, _BASE + path, body=body, query=query, headers=_headers(method, key)
        )
        return _data(_result, env)

    async def get_eligibility(self, *, idempotency_key: Optional[str] = None) -> EligibilityResult:
        return await self._call(EligibilityResult, "GET", "/live/eligibility", idempotency_key)

    async def record_consent(
        self, body: LiveConsentBody, *, idempotency_key: Optional[str] = None,
    ) -> ConsentResult:
        return await self._call(ConsentResult, "POST", "/live/consents", idempotency_key, body)

    async def revoke_consent(self, *, idempotency_key: Optional[str] = None) -> Revoked:
        return await self._call(Revoked, "DELETE", "/live/consents/current", idempotency_key)

    async def get_limits(self, *, idempotency_key: Optional[str] = None) -> LimitsResult:
        return await self._call(LimitsResult, "GET", "/live/limits", idempotency_key)

    async def update_limits(
        self, body: LiveCaps, *, idempotency_key: Optional[str] = None,
    ) -> LimitsUpdated:
        return await self._call(LimitsUpdated, "PATCH", "/live/limits", idempotency_key, body)

    async def list_bindings(
        self, *, limit: Optional[int] = None, cursor: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> BindingList:
        query = _page(limit, cursor)
        return await self._call(BindingList, "GET", "/live/bindings", idempotency_key, query=query)

    async def create_binding(
        self, body: LiveBindingInput, *, idempotency_key: Optional[str] = None,
    ) -> BindingResult:
        return await self._call(BindingResult, "POST", "/live/bindings", idempotency_key, body)

    async def get_binding(self, binding_id: str, *, idempotency_key: Optional[str] = None) -> BindingResult:
        path = f"/live/bindings/{_segment(binding_id)}"
        return await self._call(BindingResult, "GET", path, idempotency_key)

    async def revoke_binding(self, binding_id: str, *, idempotency_key: Optional[str] = None) -> Revoked:
        path = f"/live/bindings/{_segment(binding_id)}"
        return await self._call(Revoked, "DELETE", path, idempotency_key)

    async def list_relays(self, *, idempotency_key: Optional[str] = None) -> RelayList:
        return await self._call(RelayList, "GET", "/live/relays", idempotency_key)

    async def register_relay(
        self, body: LiveRelayInput, *, idempotency_key: Optional[str] = None,
    ) -> RelayResult:
        return await self._call(RelayResult, "POST", "/live/relays", idempotency_key, body)

    async def check_readiness(
        self, body: LiveReadinessBody, *, idempotency_key: Optional[str] = None,
    ) -> ReadinessResult:
        return await self._call(ReadinessResult, "POST", "/live/readiness", idempotency_key, body)

    async def start_live_run(
        self, strategy_id: str, body: StartLiveRunBody, *, idempotency_key: Optional[str] = None,
    ) -> RunStarted:
        path = f"/strategies/{_segment(strategy_id)}/live/runs"
        return await self._call(RunStarted, "POST", path, idempotency_key, _start(body))

    async def get_live_run(self, run_id: str, *, idempotency_key: Optional[str] = None) -> LiveResult:
        return await self._call(LiveResult, "GET", _run(run_id), idempotency_key)

    async def update_live_run_caps(
        self, run_id: str, body: LiveCapsPatchBody, *, idempotency_key: Optional[str] = None,
    ) -> LiveResult:
        return await self._call(LiveResult, "PATCH", _run(run_id), idempotency_key, body)

    async def halt_live_run(
        self, run_id: str, body: Optional[LiveHaltBody | LiveStopBody] = None, *,
        flatten: Optional[bool] = None, idempotency_key: Optional[str] = None,
    ) -> HaltLiveRunResult:
        path = _run(run_id) + "/halt"
        return await self._call(HaltLiveRunResult, "POST", path, idempotency_key, _halt(body, flatten))

    async def kill_live_run(
        self, run_id: str, body: Optional[LiveStopBody] = None, *,
        idempotency_key: Optional[str] = None,
    ) -> KillLiveRunResult:
        path = _run(run_id) + "/kill"
        return await self._call(KillLiveRunResult, "POST", path, idempotency_key, _stop(body))

    async def list_live_orders(
        self, run_id: str, *, state: Optional[LiveOrderDetailState] = None,
        receipts_state: Optional[LiveReceiptsState] = None, limit: Optional[int] = None,
        cursor: Optional[str] = None, idempotency_key: Optional[str] = None,
    ) -> OrderList:
        query = _page(limit, cursor, state=state, receiptsState=receipts_state)
        return await self._call(OrderList, "GET", _run(run_id) + "/orders", idempotency_key, query=query)

    async def get_live_reconciliation(
        self, run_id: str, *, idempotency_key: Optional[str] = None,
    ) -> ReconciliationResult:
        path = _run(run_id) + "/reconciliation"
        return await self._call(ReconciliationResult, "GET", path, idempotency_key)
