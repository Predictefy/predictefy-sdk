"""Typed ``agents-v1.3`` live trading client (sync and async) over ``/v1/agents/*``.

Implements Section 10 of the TA1L contract with fail-closed client-side input guards
and strict response parsing. Every request sends ``X-Predictefy-Agents-Contract: agents-v1.3``.
"""

from __future__ import annotations

import os
from typing import Any, Awaitable, Callable, Literal, Mapping, Optional, Protocol, Sequence

import httpx

from ._agents_live_guards import (
    _strict_int,
    build_live_headers,
    encode_path_segment,
    parse_live_binding_response,
    parse_live_binding_revoked_response,
    parse_live_cancel_summary,
    parse_live_consent_response,
    parse_live_orders_response,
    parse_live_readiness_response,
    parse_live_reconciliation_response,
    parse_live_run_started_response,
    parse_live_stop_response,
    parse_usd_micros,
    validate_binding_body,
    validate_confirm_live,
    validate_consent_body,
    validate_idempotency_key,
    validate_leg_policy,
    validate_list_orders_query,
    validate_live_bindings,
    validate_live_caps,
    validate_path_segment,
    validate_stop_body,
)
from ._http import HttpClient, _unwrap_data
from .agents_live_types import (
    AGENTS_CONTRACT_HEADER,
    AGENTS_LIVE_CONTRACT_VERSION,
    CONFIRM_LIVE_TOKEN,
    CONSENT_ACKNOWLEDGE_TOKEN,
    LIVE_CANCEL_STATES,
    LIVE_HALT_REASONS,
    LIVE_KILL_FENCES,
    LIVE_LANES,
    LIVE_LEG_ROLES,
    LIVE_ORDER_DETAIL_STATES,
    LIVE_ORDER_QUERY_STATUSES,
    LIVE_POSITION_CHECKS,
    LIVE_RECEIPTS_STATES,
    LIVE_TRADING_STATES,
    BoundedMultiLegPolicy,
    LegPolicy,
    LiveBindingResult,
    LiveBindingRevokedResult,
    LiveCancelState,
    LiveCancelSummary,
    LiveCaps,
    LiveConsentResult,
    LiveHaltReason,
    LiveLane,
    LiveLegRole,
    LiveOrder,
    LiveOrderDetail,
    LiveOrderDetailState,
    LiveOrdersResult,
    LivePositionCheck,
    LiveReadinessResult,
    LiveReceiptsState,
    LiveReconciliationResult,
    LiveRunBindingRef,
    LiveRunHalted,
    LiveRunKilled,
    LiveRunOrderCounts,
    LiveRunReconciliation,
    LiveRunResult,
    LiveRunUsage,
    LiveTradingState,
    SingleVenueLegPolicy,
)
from .agents_types import AgentOrderStatus
from .async_client import AsyncHttpClient

_ROOT = "/v1/agents"


class SyncLiveTransport(Protocol):
    """Transport protocol satisfied by :class:`HttpClient` and sync test doubles."""

    def request(
        self,
        method: str,
        path: str,
        *,
        query: Optional[Mapping[str, Any]] = None,
        body: Any = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> Mapping[str, Any]: ...


class AsyncLiveTransport(Protocol):
    """Transport protocol satisfied by :class:`AsyncHttpClient` and async test doubles."""

    async def request(
        self,
        method: str,
        path: str,
        *,
        query: Optional[Mapping[str, Any]] = None,
        body: Any = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> Mapping[str, Any]: ...


def _readiness_body(
    strategy_id: str, revision: int, caps: LiveCaps, leg_policy: LegPolicy, bindings: Sequence[str]
) -> dict[str, Any]:
    sid = validate_path_segment(strategy_id, "strategy_id")
    rev = _strict_int(revision, "revision", min_value=1, max_value=None, code="INVALID_REVISION")
    clean_caps, max_exposure = validate_live_caps(caps)
    clean_policy = validate_leg_policy(leg_policy, max_open_exposure_micros=max_exposure)
    clean_bindings = validate_live_bindings(bindings)
    return {
        "strategyId": sid,
        "revision": rev,
        "mode": "live",
        "live": {"caps": clean_caps, "legPolicy": clean_policy, "bindings": clean_bindings},
    }


def _start_run_body(
    revision: int,
    readiness_id: str,
    caps: LiveCaps,
    leg_policy: LegPolicy,
    bindings: Sequence[str],
    confirm_live: Literal["START_LIVE_TRADING"],
) -> dict[str, Any]:
    rev = _strict_int(revision, "revision", min_value=1, max_value=None, code="INVALID_REVISION")
    rid = validate_path_segment(readiness_id, "readiness_id")
    confirmed = validate_confirm_live(confirm_live)
    clean_caps, max_exposure = validate_live_caps(caps)
    clean_policy = validate_leg_policy(leg_policy, max_open_exposure_micros=max_exposure)
    clean_bindings = validate_live_bindings(bindings)
    return {
        "revision": rev,
        "mode": "live",
        "readinessId": rid,
        "confirm": True,
        "live": {
            "caps": clean_caps,
            "legPolicy": clean_policy,
            "bindings": clean_bindings,
            "confirmLive": confirmed,
        },
    }


class AgentsLiveClient:
    """Synchronous ``agents-v1.3`` live trading client over ``/v1/agents/*``."""

    def __init__(self, http: SyncLiveTransport, *, _owns_http: bool = False) -> None:
        self._http = http
        self._owns_http = _owns_http

    @classmethod
    def create(
        cls,
        *,
        api_key: Optional[str] = None,
        base_url: Optional[str] = None,
        retry_on_429: bool = True,
        transport: Optional[httpx.BaseTransport] = None,
        sleep: Optional[Callable[[int], None]] = None,
        timeout: float = 30.0,
    ) -> "AgentsLiveClient":
        """Build a standalone sync live client with optional injected ``httpx`` transport."""
        from .client import DEFAULT_BASE_URL

        http = HttpClient(
            base_url=DEFAULT_BASE_URL if base_url is None else base_url,
            api_key=api_key if api_key is not None else os.environ.get("PREDICTEFY_API_KEY"),
            retry_on_429=retry_on_429,
            transport=transport,
            sleep=sleep,
            timeout=timeout,
        )
        return cls(http, _owns_http=True)

    def close(self) -> None:
        if self._owns_http and isinstance(self._http, HttpClient):
            self._http.close()

    def __enter__(self) -> "AgentsLiveClient":
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    def _call(
        self,
        method: str,
        path: str,
        *,
        idempotency_key: Optional[object] = None,
        query: Optional[Mapping[str, Any]] = None,
        body: Optional[Mapping[str, Any]] = None,
    ) -> Any:
        headers = build_live_headers(method, idempotency_key=idempotency_key)
        env = self._http.request(method, path, query=query, body=body, headers=headers)
        return _unwrap_data(env)

    def record_live_consent(
        self, *, idempotency_key: str, terms_version: str, terms_hash: str,
        acknowledge: Literal["I_ACCEPT_LIVE_TRADING_RISK"],
    ) -> LiveConsentResult:
        """POST /v1/agents/live/consents: record explicit acceptance of live risk terms."""
        body = validate_consent_body(terms_version, terms_hash, acknowledge)
        data = self._call("POST", f"{_ROOT}/live/consents", idempotency_key=idempotency_key, body=body)
        return parse_live_consent_response(data)  # type: ignore[return-value]

    def create_live_binding(
        self, *, idempotency_key: str, lane: LiveLane, venue: str,
        credential_id: Optional[str] = None, relay_id: Optional[str] = None,
        link_code: Optional[str] = None,
    ) -> LiveBindingResult:
        """POST /v1/agents/live/bindings: create a verified lane binding for a venue."""
        body = validate_binding_body(lane, venue, credential_id, relay_id, link_code)
        data = self._call("POST", f"{_ROOT}/live/bindings", idempotency_key=idempotency_key, body=body)
        return parse_live_binding_response(data)  # type: ignore[return-value]

    def revoke_live_binding(
        self, binding_id: str, *, idempotency_key: str
    ) -> LiveBindingRevokedResult:
        """DELETE /v1/agents/live/bindings/{id}: revoke a binding and halt its runs."""
        path = f"{_ROOT}/live/bindings/{encode_path_segment(binding_id, 'binding_id')}"
        data = self._call("DELETE", path, idempotency_key=idempotency_key)
        return parse_live_binding_revoked_response(data)  # type: ignore[return-value]

    def check_live_readiness(
        self, *, idempotency_key: str, strategy_id: str, revision: int,
        caps: LiveCaps, leg_policy: LegPolicy, bindings: Sequence[str],
    ) -> LiveReadinessResult:
        """POST /v1/agents/readiness: run live-mode readiness checks with caps and bindings."""
        body = _readiness_body(strategy_id, revision, caps, leg_policy, bindings)
        data = self._call("POST", f"{_ROOT}/readiness", idempotency_key=idempotency_key, body=body)
        return parse_live_readiness_response(data)  # type: ignore[return-value]

    def start_live_run(
        self, strategy_id: str, *, idempotency_key: str, revision: int, readiness_id: str,
        caps: LiveCaps, leg_policy: LegPolicy, bindings: Sequence[str],
        confirm_live: Literal["START_LIVE_TRADING"],
    ) -> LiveRunResult:
        """POST /v1/agents/strategies/{id}/runs: start a live run after explicit confirmation."""
        path = f"{_ROOT}/strategies/{encode_path_segment(strategy_id, 'strategy_id')}/runs"
        body = _start_run_body(revision, readiness_id, caps, leg_policy, bindings, confirm_live)
        data = self._call("POST", path, idempotency_key=idempotency_key, body=body)
        return parse_live_run_started_response(data)  # type: ignore[return-value]

    def halt_live_run(
        self, run_id: str, *, idempotency_key: str, confirm: Literal[True],
        reason: Optional[str] = None,
    ) -> LiveRunHalted:
        """POST /v1/agents/runs/{id}/halt: halt a live run and validate liveCancelSummary."""
        path = f"{_ROOT}/runs/{encode_path_segment(run_id, 'run_id')}/halt"
        body = validate_stop_body(confirm, reason)
        data = self._call("POST", path, idempotency_key=idempotency_key, body=body)
        return parse_live_stop_response(data, require_kill_switch=False)  # type: ignore[return-value]

    def kill_live_run(
        self, run_id: str, *, idempotency_key: str, confirm: Literal[True],
        reason: Optional[str] = None,
    ) -> LiveRunKilled:
        """POST /v1/agents/runs/{id}/kill: kill a live run and validate liveCancelSummary."""
        path = f"{_ROOT}/runs/{encode_path_segment(run_id, 'run_id')}/kill"
        body = validate_stop_body(confirm, reason)
        data = self._call("POST", path, idempotency_key=idempotency_key, body=body)
        return parse_live_stop_response(data, require_kill_switch=True)  # type: ignore[return-value]

    def list_live_orders(
        self, run_id: str, *, status: Optional[AgentOrderStatus] = None,
        limit: Optional[int] = None, cursor: Optional[str] = None,
    ) -> LiveOrdersResult:
        """GET /v1/agents/runs/{id}/orders: list live orders with LiveOrderDetail."""
        path = f"{_ROOT}/runs/{encode_path_segment(run_id, 'run_id')}/orders"
        query = validate_list_orders_query(status, limit, cursor)
        data = self._call("GET", path, query=query or None)
        return parse_live_orders_response(data)  # type: ignore[return-value]

    def get_live_reconciliation(self, run_id: str) -> LiveReconciliationResult:
        """GET /v1/agents/runs/{id}/live: read live reconciliation, cancel summary, and finality."""
        path = f"{_ROOT}/runs/{encode_path_segment(run_id, 'run_id')}/live"
        data = self._call("GET", path)
        return parse_live_reconciliation_response(data)  # type: ignore[return-value]


class AsyncAgentsLiveClient:
    """Asynchronous ``agents-v1.3`` live trading client mirroring :class:`AgentsLiveClient`."""

    def __init__(self, http: AsyncLiveTransport, *, _owns_http: bool = False) -> None:
        self._http = http
        self._owns_http = _owns_http

    @classmethod
    def create(
        cls,
        *,
        api_key: Optional[str] = None,
        base_url: Optional[str] = None,
        retry_on_429: bool = True,
        transport: Optional[httpx.AsyncBaseTransport] = None,
        sleep: Optional[Callable[[int], Awaitable[None]]] = None,
        timeout: float = 30.0,
    ) -> "AsyncAgentsLiveClient":
        """Build a standalone async live client with optional injected ``httpx`` transport."""
        from .client import DEFAULT_BASE_URL

        http = AsyncHttpClient(
            base_url=DEFAULT_BASE_URL if base_url is None else base_url,
            api_key=api_key if api_key is not None else os.environ.get("PREDICTEFY_API_KEY"),
            retry_on_429=retry_on_429,
            transport=transport,
            sleep=sleep,
            timeout=timeout,
        )
        return cls(http, _owns_http=True)

    async def close(self) -> None:
        if self._owns_http and isinstance(self._http, AsyncHttpClient):
            await self._http.close()

    async def __aenter__(self) -> "AsyncAgentsLiveClient":
        return self

    async def __aexit__(self, *exc: object) -> None:
        await self.close()

    async def _call(
        self,
        method: str,
        path: str,
        *,
        idempotency_key: Optional[object] = None,
        query: Optional[Mapping[str, Any]] = None,
        body: Optional[Mapping[str, Any]] = None,
    ) -> Any:
        headers = build_live_headers(method, idempotency_key=idempotency_key)
        env = await self._http.request(method, path, query=query, body=body, headers=headers)
        return _unwrap_data(env)

    async def record_live_consent(
        self, *, idempotency_key: str, terms_version: str, terms_hash: str,
        acknowledge: Literal["I_ACCEPT_LIVE_TRADING_RISK"],
    ) -> LiveConsentResult:
        body = validate_consent_body(terms_version, terms_hash, acknowledge)
        data = await self._call("POST", f"{_ROOT}/live/consents", idempotency_key=idempotency_key, body=body)
        return parse_live_consent_response(data)  # type: ignore[return-value]

    async def create_live_binding(
        self, *, idempotency_key: str, lane: LiveLane, venue: str,
        credential_id: Optional[str] = None, relay_id: Optional[str] = None,
        link_code: Optional[str] = None,
    ) -> LiveBindingResult:
        body = validate_binding_body(lane, venue, credential_id, relay_id, link_code)
        data = await self._call("POST", f"{_ROOT}/live/bindings", idempotency_key=idempotency_key, body=body)
        return parse_live_binding_response(data)  # type: ignore[return-value]

    async def revoke_live_binding(
        self, binding_id: str, *, idempotency_key: str
    ) -> LiveBindingRevokedResult:
        path = f"{_ROOT}/live/bindings/{encode_path_segment(binding_id, 'binding_id')}"
        data = await self._call("DELETE", path, idempotency_key=idempotency_key)
        return parse_live_binding_revoked_response(data)  # type: ignore[return-value]

    async def check_live_readiness(
        self, *, idempotency_key: str, strategy_id: str, revision: int,
        caps: LiveCaps, leg_policy: LegPolicy, bindings: Sequence[str],
    ) -> LiveReadinessResult:
        body = _readiness_body(strategy_id, revision, caps, leg_policy, bindings)
        data = await self._call("POST", f"{_ROOT}/readiness", idempotency_key=idempotency_key, body=body)
        return parse_live_readiness_response(data)  # type: ignore[return-value]

    async def start_live_run(
        self, strategy_id: str, *, idempotency_key: str, revision: int, readiness_id: str,
        caps: LiveCaps, leg_policy: LegPolicy, bindings: Sequence[str],
        confirm_live: Literal["START_LIVE_TRADING"],
    ) -> LiveRunResult:
        path = f"{_ROOT}/strategies/{encode_path_segment(strategy_id, 'strategy_id')}/runs"
        body = _start_run_body(revision, readiness_id, caps, leg_policy, bindings, confirm_live)
        data = await self._call("POST", path, idempotency_key=idempotency_key, body=body)
        return parse_live_run_started_response(data)  # type: ignore[return-value]

    async def halt_live_run(
        self, run_id: str, *, idempotency_key: str, confirm: Literal[True],
        reason: Optional[str] = None,
    ) -> LiveRunHalted:
        path = f"{_ROOT}/runs/{encode_path_segment(run_id, 'run_id')}/halt"
        body = validate_stop_body(confirm, reason)
        data = await self._call("POST", path, idempotency_key=idempotency_key, body=body)
        return parse_live_stop_response(data, require_kill_switch=False)  # type: ignore[return-value]

    async def kill_live_run(
        self, run_id: str, *, idempotency_key: str, confirm: Literal[True],
        reason: Optional[str] = None,
    ) -> LiveRunKilled:
        path = f"{_ROOT}/runs/{encode_path_segment(run_id, 'run_id')}/kill"
        body = validate_stop_body(confirm, reason)
        data = await self._call("POST", path, idempotency_key=idempotency_key, body=body)
        return parse_live_stop_response(data, require_kill_switch=True)  # type: ignore[return-value]

    async def list_live_orders(
        self, run_id: str, *, status: Optional[AgentOrderStatus] = None,
        limit: Optional[int] = None, cursor: Optional[str] = None,
    ) -> LiveOrdersResult:
        path = f"{_ROOT}/runs/{encode_path_segment(run_id, 'run_id')}/orders"
        query = validate_list_orders_query(status, limit, cursor)
        data = await self._call("GET", path, query=query or None)
        return parse_live_orders_response(data)  # type: ignore[return-value]

    async def get_live_reconciliation(self, run_id: str) -> LiveReconciliationResult:
        path = f"{_ROOT}/runs/{encode_path_segment(run_id, 'run_id')}/live"
        data = await self._call("GET", path)
        return parse_live_reconciliation_response(data)  # type: ignore[return-value]


__all__ = [
    "AGENTS_CONTRACT_HEADER", "AGENTS_LIVE_CONTRACT_VERSION", "CONFIRM_LIVE_TOKEN",
    "CONSENT_ACKNOWLEDGE_TOKEN", "LIVE_CANCEL_STATES", "LIVE_HALT_REASONS", "LIVE_KILL_FENCES",
    "LIVE_LANES", "LIVE_LEG_ROLES", "LIVE_ORDER_DETAIL_STATES", "LIVE_ORDER_QUERY_STATUSES", "LIVE_POSITION_CHECKS",
    "LIVE_RECEIPTS_STATES", "LIVE_TRADING_STATES", "AgentsLiveClient", "AsyncAgentsLiveClient",
    "AsyncLiveTransport", "BoundedMultiLegPolicy", "LegPolicy", "LiveBindingResult",
    "LiveBindingRevokedResult", "LiveCancelState", "LiveCancelSummary", "LiveCaps",
    "LiveConsentResult", "LiveHaltReason", "LiveLane", "LiveLegRole", "LiveOrder",
    "LiveOrderDetail", "LiveOrderDetailState", "LiveOrdersResult", "LivePositionCheck",
    "LiveReadinessResult", "LiveReceiptsState", "LiveReconciliationResult", "LiveRunBindingRef",
    "LiveRunHalted", "LiveRunKilled", "LiveRunOrderCounts", "LiveRunReconciliation",
    "LiveRunResult", "LiveRunUsage", "LiveTradingState", "SingleVenueLegPolicy",
    "SyncLiveTransport", "build_live_headers", "encode_path_segment", "parse_live_cancel_summary",
    "parse_usd_micros", "validate_idempotency_key", "validate_leg_policy", "validate_live_caps",
    "validate_path_segment",
]
