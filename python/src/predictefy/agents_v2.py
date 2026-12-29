"""``AgentsV2Client`` and ``AsyncAgentsV2Client`` for the ``agents-v2`` contract.

Every call sends ``X-Predictefy-Agents-Contract: agents-v2`` over the shared SDK HTTP
transport, enforces fail-closed client-side input guards, forbids ``Idempotency-Key`` on
GET requests, and validates every response envelope strictly.
"""

from __future__ import annotations

from typing import Any, Callable, Literal, Mapping, Optional, Sequence, TypeAlias

from ._agents_v2_guards import (
    AGENTS_V2_CONTRACT_HEADER,
    AGENTS_V2_CONTRACT_VERSION,
    AGENTS_V2_ROOT,
    IDEMPOTENCY_KEY_HEADER,
    MAX_PAGE_LIMIT,
    build_page_query,
    build_v2_headers,
    validate_confirm_true,
    validate_int,
    validate_path_id,
)
from ._agents_v2_parsers import (
    parse_apply_proposal_response,
    parse_backtest_signals_response,
    parse_changed_response,
    parse_org_viewers_response,
    parse_proposal_list_response,
    parse_proposal_response,
    parse_run_parity_response,
    parse_run_signals_response,
    parse_schema_v2_response,
    parse_strategy_list_response,
    parse_strategy_response,
    parse_sweep_list_response,
    parse_sweep_response,
    parse_sweep_results_response,
    parse_unshare_response,
)
from ._agents_v2_requests import (
    MAX_AXIS_VALUES,
    MAX_SWEEP_AXES,
    MAX_SWEEP_COMBINATIONS,
    MAX_SWEEP_INDEX,
    build_apply_proposal_request,
    build_approve_proposal_request,
    build_create_proposal_request,
    build_fork_request,
    build_list_proposals_query,
    build_list_shares_query,
    build_share_request,
    build_sweep_proposal_request,
    build_sweep_request,
    build_sweep_results_query,
)
from ._http import HttpClient, _unwrap_data
from .async_client import AsyncHttpClient

SweepMetric: TypeAlias = Literal[
    "returnBps", "realizedPnlMicros", "maxDrawdownMicros", "feesMicros"
]
SweepSort: TypeAlias = Literal["rank", "index"]
ProposalStatus: TypeAlias = Literal["proposed", "applied", "rejected", "expired", "superseded"]
ProposalKind: TypeAlias = Literal["definition", "rules", "code"]
ShareAccess: TypeAlias = Literal["viewer", "editor"]

__all__ = [
    "AGENTS_V2_CONTRACT_HEADER",
    "AGENTS_V2_CONTRACT_VERSION",
    "AGENTS_V2_ROOT",
    "IDEMPOTENCY_KEY_HEADER",
    "MAX_AXIS_VALUES",
    "MAX_PAGE_LIMIT",
    "MAX_SWEEP_AXES",
    "MAX_SWEEP_COMBINATIONS",
    "MAX_SWEEP_INDEX",
    "ProposalKind",
    "ProposalStatus",
    "ShareAccess",
    "SweepMetric",
    "SweepSort",
    "AgentsV2Client",
    "AsyncAgentsV2Client",
]


def _seg(value: object, name: str) -> str:
    return validate_path_id(value, name)


class AgentsV2Client:
    """Synchronous client for Trading Agent Studio Part 2 (``agents-v2``) endpoints."""

    def __init__(self, http: HttpClient) -> None:
        self._http = http

    def _call(
        self, method: str, path: str, parser: Callable[[object], dict[str, Any]], *,
        query: Optional[Mapping[str, Any]] = None, body: Optional[Mapping[str, Any]] = None,
        idempotency_key: Optional[str] = None, headers: Optional[Mapping[str, str]] = None,
    ) -> dict[str, Any]:
        req_headers = build_v2_headers(method, idempotency_key=idempotency_key, extra_headers=headers)
        env = self._http.request(method, path, query=query, body=body, headers=req_headers)
        return parser(_unwrap_data(env))

    # -- Capabilities discovery --

    def get_capabilities(self) -> dict[str, Any]:
        """GET /v1/agents/schema with ``agents-v2``: discover v1 and v2 studio capabilities."""
        return self._call("GET", f"{AGENTS_V2_ROOT}/schema", parse_schema_v2_response)

    def get_schema(self) -> dict[str, Any]:
        """Alias for :meth:`get_capabilities` matching Section 6.7 ``getStrategySchema``."""
        return self.get_capabilities()

    # -- Bounded parameter sweeps --

    def create_sweep(
        self, strategy_id: str, *, idempotency_key: str, revision: int, window: Mapping[str, str],
        axes: Optional[Sequence[Mapping[str, Any]]] = None, proposal_id: Optional[str] = None,
        initial_cash_cents: Optional[int] = None, seed: Optional[int] = None,
        rank_by: Optional[SweepMetric] = None, constraints: Optional[Mapping[str, Any]] = None,
    ) -> dict[str, Any]:
        """POST /v1/agents/strategies/{id}/sweeps: queue a bounded, deterministic sweep."""
        sid = _seg(strategy_id, "strategy_id")
        body = build_sweep_request(
            revision=revision, window=window, axes=axes, proposal_id=proposal_id,
            initial_cash_cents=initial_cash_cents, seed=seed, rank_by=rank_by, constraints=constraints,
        )
        return self._call(
            "POST", f"{AGENTS_V2_ROOT}/strategies/{sid}/sweeps", parse_sweep_response,
            body=body, idempotency_key=idempotency_key,
        )

    def get_sweep(self, sweep_id: str) -> dict[str, Any]:
        """GET /v1/agents/sweeps/{id}: fetch one sweep's status, hashes, and work totals."""
        sid = _seg(sweep_id, "sweep_id")
        return self._call("GET", f"{AGENTS_V2_ROOT}/sweeps/{sid}", parse_sweep_response)

    def list_sweeps(
        self, strategy_id: str, *, limit: Optional[int] = None, cursor: Optional[str] = None
    ) -> dict[str, Any]:
        """GET /v1/agents/strategies/{id}/sweeps: newest first."""
        sid = _seg(strategy_id, "strategy_id")
        query = build_page_query(limit=limit, cursor=cursor)
        return self._call("GET", f"{AGENTS_V2_ROOT}/strategies/{sid}/sweeps", parse_sweep_list_response, query=query)

    def cancel_sweep(self, sweep_id: str, *, idempotency_key: str) -> dict[str, Any]:
        """POST /v1/agents/sweeps/{id}/cancel: stop a queued or running sweep."""
        sid = _seg(sweep_id, "sweep_id")
        return self._call("POST", f"{AGENTS_V2_ROOT}/sweeps/{sid}/cancel", parse_sweep_response, idempotency_key=idempotency_key)

    def get_sweep_results(
        self, sweep_id: str, *, sort: Optional[SweepSort] = None,
        limit: Optional[int] = None, cursor: Optional[str] = None,
    ) -> dict[str, Any]:
        """GET /v1/agents/sweeps/{id}/results: ranked or indexed combinations."""
        sid = _seg(sweep_id, "sweep_id")
        query = build_sweep_results_query(sort=sort, limit=limit, cursor=cursor)
        return self._call("GET", f"{AGENTS_V2_ROOT}/sweeps/{sid}/results", parse_sweep_results_response, query=query)

    def propose_sweep_result(
        self, sweep_id: str, index: int, *, idempotency_key: str, note: Optional[str] = None
    ) -> dict[str, Any]:
        """POST /v1/agents/sweeps/{id}/results/{index}/proposal: propose one sweep winner."""
        sid = _seg(sweep_id, "sweep_id")
        idx = validate_int(index, "index", min_value=0, max_value=MAX_SWEEP_INDEX)
        body = build_sweep_proposal_request(note=note)
        return self._call(
            "POST", f"{AGENTS_V2_ROOT}/sweeps/{sid}/results/{idx}/proposal",
            parse_proposal_response, body=body, idempotency_key=idempotency_key,
        )

    # -- Propose-only proposals --

    def create_proposal(
        self, strategy_id: str, *, idempotency_key: str, base_revision: int,
        changes: Optional[Sequence[Mapping[str, Any]]] = None,
        code: Optional[Mapping[str, Any]] = None, note: Optional[str] = None,
    ) -> dict[str, Any]:
        """POST /v1/agents/strategies/{id}/proposals: create a rule or code proposal."""
        sid = _seg(strategy_id, "strategy_id")
        body = build_create_proposal_request(base_revision=base_revision, changes=changes, code=code, note=note)
        return self._call(
            "POST", f"{AGENTS_V2_ROOT}/strategies/{sid}/proposals", parse_proposal_response,
            body=body, idempotency_key=idempotency_key,
        )

    def get_proposal(self, proposal_id: str) -> dict[str, Any]:
        """GET /v1/agents/proposals/{proposalId}: fetch one v2 proposal."""
        pid = _seg(proposal_id, "proposal_id")
        return self._call("GET", f"{AGENTS_V2_ROOT}/proposals/{pid}", parse_proposal_response)

    def list_proposals(
        self, strategy_id: str, *, status: Optional[ProposalStatus] = None,
        kind: Optional[ProposalKind] = None, limit: Optional[int] = None, cursor: Optional[str] = None,
    ) -> dict[str, Any]:
        """GET /v1/agents/strategies/{id}/proposals: newest first."""
        sid = _seg(strategy_id, "strategy_id")
        query = build_list_proposals_query(status=status, kind=kind, limit=limit, cursor=cursor)
        return self._call("GET", f"{AGENTS_V2_ROOT}/strategies/{sid}/proposals", parse_proposal_list_response, query=query)

    def approve_proposal(
        self, proposal_id: str, *, idempotency_key: str, expected_parent_revision: int,
        base_definition_hash: str, name: Optional[str] = None,
    ) -> dict[str, Any]:
        """POST /v1/agents/proposals/{proposalId}/apply with explicit revision and hash pins."""
        pid = _seg(proposal_id, "proposal_id")
        body = build_approve_proposal_request(
            expected_parent_revision=expected_parent_revision,
            base_definition_hash=base_definition_hash, name=name,
        )
        return self._call(
            "POST", f"{AGENTS_V2_ROOT}/proposals/{pid}/apply",
            parse_apply_proposal_response, body=body, idempotency_key=idempotency_key,
        )

    def apply_proposal(
        self, proposal_id: str, *, idempotency_key: str, expected_parent_revision: Optional[int],
        base_definition_hash: Optional[str] = None, name: Optional[str] = None,
    ) -> dict[str, Any]:
        """POST /v1/agents/proposals/{proposalId}/apply (supports template proposals)."""
        pid = _seg(proposal_id, "proposal_id")
        body = build_apply_proposal_request(
            expected_parent_revision=expected_parent_revision,
            base_definition_hash=base_definition_hash, name=name,
        )
        return self._call(
            "POST", f"{AGENTS_V2_ROOT}/proposals/{pid}/apply",
            parse_apply_proposal_response, body=body, idempotency_key=idempotency_key,
        )

    def reject_proposal(self, proposal_id: str, *, idempotency_key: str) -> dict[str, Any]:
        """POST /v1/agents/proposals/{proposalId}/reject: reject an open proposal."""
        pid = _seg(proposal_id, "proposal_id")
        return self._call("POST", f"{AGENTS_V2_ROOT}/proposals/{pid}/reject", parse_proposal_response, idempotency_key=idempotency_key)

    # -- Org sharing, revocation, and fork --

    def create_share(
        self, strategy_id: str, *, idempotency_key: str, org_id: str,
        access: ShareAccess, confirm: Literal[True],
    ) -> dict[str, Any]:
        """PUT /v1/agents/strategies/{id}/share: share a strategy with an organization."""
        sid = _seg(strategy_id, "strategy_id")
        body = build_share_request(org_id=org_id, access=access, confirm=confirm)
        return self._call(
            "PUT", f"{AGENTS_V2_ROOT}/strategies/{sid}/share", parse_strategy_response,
            body=body, idempotency_key=idempotency_key,
        )

    def share_strategy(
        self, strategy_id: str, *, idempotency_key: str, org_id: str,
        access: ShareAccess, confirm: Literal[True],
    ) -> dict[str, Any]:
        """Alias for :meth:`create_share` matching Section 6.7 ``shareStrategy``."""
        return self.create_share(strategy_id, idempotency_key=idempotency_key, org_id=org_id, access=access, confirm=confirm)

    def update_share(
        self, strategy_id: str, *, idempotency_key: str, org_id: str,
        access: ShareAccess, confirm: Literal[True],
    ) -> dict[str, Any]:
        """PUT /v1/agents/strategies/{id}/share: update an active organization share."""
        return self.create_share(strategy_id, idempotency_key=idempotency_key, org_id=org_id, access=access, confirm=confirm)

    def list_shares(
        self, org_id: str, *, limit: Optional[int] = None, cursor: Optional[str] = None
    ) -> dict[str, Any]:
        """GET /v1/agents/strategies?scope=org&orgId=...: list strategies shared with an org."""
        query = build_list_shares_query(org_id=org_id, limit=limit, cursor=cursor)
        return self._call("GET", f"{AGENTS_V2_ROOT}/strategies", parse_strategy_list_response, query=query)

    def revoke_share(self, strategy_id: str, *, idempotency_key: str) -> dict[str, Any]:
        """DELETE /v1/agents/strategies/{id}/share: end an active organization share."""
        sid = _seg(strategy_id, "strategy_id")
        return self._call("DELETE", f"{AGENTS_V2_ROOT}/strategies/{sid}/share", parse_unshare_response, idempotency_key=idempotency_key)

    def unshare_strategy(self, strategy_id: str, *, idempotency_key: str) -> dict[str, Any]:
        """Alias for :meth:`revoke_share` matching Section 6.7 ``unshareStrategy``."""
        return self.revoke_share(strategy_id, idempotency_key=idempotency_key)

    def list_org_viewers(self, org_id: str) -> dict[str, Any]:
        """GET /v1/agents/orgs/{orgId}/strategy-viewers: list org billing-member viewers."""
        oid = _seg(org_id, "org_id")
        return self._call("GET", f"{AGENTS_V2_ROOT}/orgs/{oid}/strategy-viewers", parse_org_viewers_response)

    def allow_org_viewer(
        self, org_id: str, account_id: str, *, idempotency_key: str, confirm: Literal[True]
    ) -> dict[str, Any]:
        """PUT /v1/agents/orgs/{orgId}/strategy-viewers/{accountId}: grant viewer access."""
        oid, aid = _seg(org_id, "org_id"), _seg(account_id, "account_id")
        return self._call(
            "PUT", f"{AGENTS_V2_ROOT}/orgs/{oid}/strategy-viewers/{aid}", parse_changed_response,
            body={"confirm": validate_confirm_true(confirm)}, idempotency_key=idempotency_key,
        )

    def remove_org_viewer(self, org_id: str, account_id: str, *, idempotency_key: str) -> dict[str, Any]:
        """DELETE /v1/agents/orgs/{orgId}/strategy-viewers/{accountId}: revoke viewer access."""
        oid, aid = _seg(org_id, "org_id"), _seg(account_id, "account_id")
        return self._call(
            "DELETE", f"{AGENTS_V2_ROOT}/orgs/{oid}/strategy-viewers/{aid}",
            parse_changed_response, idempotency_key=idempotency_key,
        )

    def fork_strategy(
        self, strategy_id: str, *, idempotency_key: str, revision: Optional[int] = None,
        name: Optional[str] = None, org_id: Optional[str] = None,
    ) -> dict[str, Any]:
        """POST /v1/agents/strategies/{id}/fork: copy a strategy or shared strategy under v2."""
        sid = _seg(strategy_id, "strategy_id")
        body = build_fork_request(revision=revision, name=name, org_id=org_id)
        return self._call(
            "POST", f"{AGENTS_V2_ROOT}/strategies/{sid}/fork", parse_strategy_response,
            body=body, idempotency_key=idempotency_key,
        )

    # -- Signal samples and replay parity --

    def get_backtest_signals(
        self, backtest_id: str, *, limit: Optional[int] = None, cursor: Optional[str] = None
    ) -> dict[str, Any]:
        """GET /v1/agents/backtests/{id}/signals: signal samples of a completed backtest."""
        bid = _seg(backtest_id, "backtest_id")
        return self._call("GET", f"{AGENTS_V2_ROOT}/backtests/{bid}/signals", parse_backtest_signals_response, query=build_page_query(limit=limit, cursor=cursor))

    def get_run_signals(
        self, run_id: str, *, limit: Optional[int] = None, cursor: Optional[str] = None
    ) -> dict[str, Any]:
        """GET /v1/agents/runs/{id}/signals: signal samples recorded by a run."""
        rid = _seg(run_id, "run_id")
        return self._call("GET", f"{AGENTS_V2_ROOT}/runs/{rid}/signals", parse_run_signals_response, query=build_page_query(limit=limit, cursor=cursor))

    def get_run_parity(
        self, run_id: str, *, limit: Optional[int] = None, cursor: Optional[str] = None
    ) -> dict[str, Any]:
        """GET /v1/agents/runs/{id}/parity: recorded vs replayed hash parity segments."""
        rid = _seg(run_id, "run_id")
        return self._call("GET", f"{AGENTS_V2_ROOT}/runs/{rid}/parity", parse_run_parity_response, query=build_page_query(limit=limit, cursor=cursor))


class AsyncAgentsV2Client:
    """Async counterpart of :class:`AgentsV2Client` with identical guards and parsers."""

    def __init__(self, http: AsyncHttpClient) -> None:
        self._http = http

    async def _call(
        self, method: str, path: str, parser: Callable[[object], dict[str, Any]], *,
        query: Optional[Mapping[str, Any]] = None, body: Optional[Mapping[str, Any]] = None,
        idempotency_key: Optional[str] = None, headers: Optional[Mapping[str, str]] = None,
    ) -> dict[str, Any]:
        req_headers = build_v2_headers(method, idempotency_key=idempotency_key, extra_headers=headers)
        env = await self._http.request(method, path, query=query, body=body, headers=req_headers)
        return parser(_unwrap_data(env))

    async def get_capabilities(self) -> dict[str, Any]:
        return await self._call("GET", f"{AGENTS_V2_ROOT}/schema", parse_schema_v2_response)

    async def get_schema(self) -> dict[str, Any]:
        return await self.get_capabilities()

    async def create_sweep(
        self, strategy_id: str, *, idempotency_key: str, revision: int, window: Mapping[str, str],
        axes: Optional[Sequence[Mapping[str, Any]]] = None, proposal_id: Optional[str] = None,
        initial_cash_cents: Optional[int] = None, seed: Optional[int] = None,
        rank_by: Optional[SweepMetric] = None, constraints: Optional[Mapping[str, Any]] = None,
    ) -> dict[str, Any]:
        sid = _seg(strategy_id, "strategy_id")
        body = build_sweep_request(
            revision=revision, window=window, axes=axes, proposal_id=proposal_id,
            initial_cash_cents=initial_cash_cents, seed=seed, rank_by=rank_by, constraints=constraints,
        )
        return await self._call(
            "POST", f"{AGENTS_V2_ROOT}/strategies/{sid}/sweeps", parse_sweep_response,
            body=body, idempotency_key=idempotency_key,
        )

    async def get_sweep(self, sweep_id: str) -> dict[str, Any]:
        sid = _seg(sweep_id, "sweep_id")
        return await self._call("GET", f"{AGENTS_V2_ROOT}/sweeps/{sid}", parse_sweep_response)

    async def list_sweeps(
        self, strategy_id: str, *, limit: Optional[int] = None, cursor: Optional[str] = None
    ) -> dict[str, Any]:
        sid = _seg(strategy_id, "strategy_id")
        return await self._call("GET", f"{AGENTS_V2_ROOT}/strategies/{sid}/sweeps", parse_sweep_list_response, query=build_page_query(limit=limit, cursor=cursor))

    async def cancel_sweep(self, sweep_id: str, *, idempotency_key: str) -> dict[str, Any]:
        sid = _seg(sweep_id, "sweep_id")
        return await self._call("POST", f"{AGENTS_V2_ROOT}/sweeps/{sid}/cancel", parse_sweep_response, idempotency_key=idempotency_key)

    async def get_sweep_results(
        self, sweep_id: str, *, sort: Optional[SweepSort] = None,
        limit: Optional[int] = None, cursor: Optional[str] = None,
    ) -> dict[str, Any]:
        sid = _seg(sweep_id, "sweep_id")
        query = build_sweep_results_query(sort=sort, limit=limit, cursor=cursor)
        return await self._call("GET", f"{AGENTS_V2_ROOT}/sweeps/{sid}/results", parse_sweep_results_response, query=query)

    async def propose_sweep_result(
        self, sweep_id: str, index: int, *, idempotency_key: str, note: Optional[str] = None
    ) -> dict[str, Any]:
        sid = _seg(sweep_id, "sweep_id")
        idx = validate_int(index, "index", min_value=0, max_value=MAX_SWEEP_INDEX)
        return await self._call(
            "POST", f"{AGENTS_V2_ROOT}/sweeps/{sid}/results/{idx}/proposal", parse_proposal_response,
            body=build_sweep_proposal_request(note=note), idempotency_key=idempotency_key,
        )

    async def create_proposal(
        self, strategy_id: str, *, idempotency_key: str, base_revision: int,
        changes: Optional[Sequence[Mapping[str, Any]]] = None,
        code: Optional[Mapping[str, Any]] = None, note: Optional[str] = None,
    ) -> dict[str, Any]:
        sid = _seg(strategy_id, "strategy_id")
        body = build_create_proposal_request(base_revision=base_revision, changes=changes, code=code, note=note)
        return await self._call(
            "POST", f"{AGENTS_V2_ROOT}/strategies/{sid}/proposals", parse_proposal_response,
            body=body, idempotency_key=idempotency_key,
        )

    async def get_proposal(self, proposal_id: str) -> dict[str, Any]:
        pid = _seg(proposal_id, "proposal_id")
        return await self._call("GET", f"{AGENTS_V2_ROOT}/proposals/{pid}", parse_proposal_response)

    async def list_proposals(
        self, strategy_id: str, *, status: Optional[ProposalStatus] = None,
        kind: Optional[ProposalKind] = None, limit: Optional[int] = None, cursor: Optional[str] = None,
    ) -> dict[str, Any]:
        sid = _seg(strategy_id, "strategy_id")
        query = build_list_proposals_query(status=status, kind=kind, limit=limit, cursor=cursor)
        return await self._call("GET", f"{AGENTS_V2_ROOT}/strategies/{sid}/proposals", parse_proposal_list_response, query=query)

    async def approve_proposal(
        self, proposal_id: str, *, idempotency_key: str, expected_parent_revision: int,
        base_definition_hash: str, name: Optional[str] = None,
    ) -> dict[str, Any]:
        pid = _seg(proposal_id, "proposal_id")
        body = build_approve_proposal_request(
            expected_parent_revision=expected_parent_revision,
            base_definition_hash=base_definition_hash, name=name,
        )
        return await self._call(
            "POST", f"{AGENTS_V2_ROOT}/proposals/{pid}/apply",
            parse_apply_proposal_response, body=body, idempotency_key=idempotency_key,
        )

    async def apply_proposal(
        self, proposal_id: str, *, idempotency_key: str, expected_parent_revision: Optional[int],
        base_definition_hash: Optional[str] = None, name: Optional[str] = None,
    ) -> dict[str, Any]:
        pid = _seg(proposal_id, "proposal_id")
        body = build_apply_proposal_request(
            expected_parent_revision=expected_parent_revision,
            base_definition_hash=base_definition_hash, name=name,
        )
        return await self._call(
            "POST", f"{AGENTS_V2_ROOT}/proposals/{pid}/apply",
            parse_apply_proposal_response, body=body, idempotency_key=idempotency_key,
        )

    async def reject_proposal(self, proposal_id: str, *, idempotency_key: str) -> dict[str, Any]:
        pid = _seg(proposal_id, "proposal_id")
        return await self._call("POST", f"{AGENTS_V2_ROOT}/proposals/{pid}/reject", parse_proposal_response, idempotency_key=idempotency_key)

    async def create_share(
        self, strategy_id: str, *, idempotency_key: str, org_id: str,
        access: ShareAccess, confirm: Literal[True],
    ) -> dict[str, Any]:
        sid = _seg(strategy_id, "strategy_id")
        body = build_share_request(org_id=org_id, access=access, confirm=confirm)
        return await self._call(
            "PUT", f"{AGENTS_V2_ROOT}/strategies/{sid}/share", parse_strategy_response,
            body=body, idempotency_key=idempotency_key,
        )

    async def share_strategy(
        self, strategy_id: str, *, idempotency_key: str, org_id: str,
        access: ShareAccess, confirm: Literal[True],
    ) -> dict[str, Any]:
        return await self.create_share(strategy_id, idempotency_key=idempotency_key, org_id=org_id, access=access, confirm=confirm)

    async def update_share(
        self, strategy_id: str, *, idempotency_key: str, org_id: str,
        access: ShareAccess, confirm: Literal[True],
    ) -> dict[str, Any]:
        return await self.create_share(strategy_id, idempotency_key=idempotency_key, org_id=org_id, access=access, confirm=confirm)

    async def list_shares(
        self, org_id: str, *, limit: Optional[int] = None, cursor: Optional[str] = None
    ) -> dict[str, Any]:
        query = build_list_shares_query(org_id=org_id, limit=limit, cursor=cursor)
        return await self._call("GET", f"{AGENTS_V2_ROOT}/strategies", parse_strategy_list_response, query=query)

    async def revoke_share(self, strategy_id: str, *, idempotency_key: str) -> dict[str, Any]:
        sid = _seg(strategy_id, "strategy_id")
        return await self._call("DELETE", f"{AGENTS_V2_ROOT}/strategies/{sid}/share", parse_unshare_response, idempotency_key=idempotency_key)

    async def unshare_strategy(self, strategy_id: str, *, idempotency_key: str) -> dict[str, Any]:
        return await self.revoke_share(strategy_id, idempotency_key=idempotency_key)

    async def list_org_viewers(self, org_id: str) -> dict[str, Any]:
        oid = _seg(org_id, "org_id")
        return await self._call("GET", f"{AGENTS_V2_ROOT}/orgs/{oid}/strategy-viewers", parse_org_viewers_response)

    async def allow_org_viewer(
        self, org_id: str, account_id: str, *, idempotency_key: str, confirm: Literal[True]
    ) -> dict[str, Any]:
        oid, aid = _seg(org_id, "org_id"), _seg(account_id, "account_id")
        return await self._call(
            "PUT", f"{AGENTS_V2_ROOT}/orgs/{oid}/strategy-viewers/{aid}", parse_changed_response,
            body={"confirm": validate_confirm_true(confirm)}, idempotency_key=idempotency_key,
        )

    async def remove_org_viewer(self, org_id: str, account_id: str, *, idempotency_key: str) -> dict[str, Any]:
        oid, aid = _seg(org_id, "org_id"), _seg(account_id, "account_id")
        return await self._call(
            "DELETE", f"{AGENTS_V2_ROOT}/orgs/{oid}/strategy-viewers/{aid}",
            parse_changed_response, idempotency_key=idempotency_key,
        )

    async def fork_strategy(
        self, strategy_id: str, *, idempotency_key: str, revision: Optional[int] = None,
        name: Optional[str] = None, org_id: Optional[str] = None,
    ) -> dict[str, Any]:
        sid = _seg(strategy_id, "strategy_id")
        body = build_fork_request(revision=revision, name=name, org_id=org_id)
        return await self._call(
            "POST", f"{AGENTS_V2_ROOT}/strategies/{sid}/fork", parse_strategy_response,
            body=body, idempotency_key=idempotency_key,
        )

    async def get_backtest_signals(
        self, backtest_id: str, *, limit: Optional[int] = None, cursor: Optional[str] = None
    ) -> dict[str, Any]:
        bid = _seg(backtest_id, "backtest_id")
        return await self._call("GET", f"{AGENTS_V2_ROOT}/backtests/{bid}/signals", parse_backtest_signals_response, query=build_page_query(limit=limit, cursor=cursor))

    async def get_run_signals(
        self, run_id: str, *, limit: Optional[int] = None, cursor: Optional[str] = None
    ) -> dict[str, Any]:
        rid = _seg(run_id, "run_id")
        return await self._call("GET", f"{AGENTS_V2_ROOT}/runs/{rid}/signals", parse_run_signals_response, query=build_page_query(limit=limit, cursor=cursor))

    async def get_run_parity(
        self, run_id: str, *, limit: Optional[int] = None, cursor: Optional[str] = None
    ) -> dict[str, Any]:
        rid = _seg(run_id, "run_id")
        return await self._call("GET", f"{AGENTS_V2_ROOT}/runs/{rid}/parity", parse_run_parity_response, query=build_page_query(limit=limit, cursor=cursor))
