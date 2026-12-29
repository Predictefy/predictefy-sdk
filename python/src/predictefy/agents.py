"""``client.agents``: Trading Agent Studio over ``/v1/agents/*``, sync and async.

Every run uses simulated money: there is no live mode. Each method returns the route's ``data``
object unchanged, so a list keeps its ``page`` (pass ``page["nextCursor"]`` back as ``cursor``).
Needs a personal API key; organization keys are refused.
"""

from __future__ import annotations

from typing import Any, Literal, Mapping, Optional

from . import agents_results as r
from ._agents_requests import (
    _ROOT,
    _backtest,
    _confirm,
    _id,
    _key,
    _kill_body,
    _optional_id,
    _path,
    _revision,
    _run,
    _sent,
    _strategy,
)
from ._http import HttpClient, _unwrap_data
from .agents_types import (
    AgentMode,
    AgentOrderStatus,
    AgentStrategyScope,
    AgentStrategyType,
    AgentTemplateSort,
    BacktestRange,
    BacktestWindow,
    KillSwitchScope,
    RunEventKind,
    RunRange,
    RunStatus,
    StrategyDefinition,
)
from .async_client import AsyncHttpClient


class AgentsClient:
    """``client.agents``: strategies, backtests, simulated runs and the kill switch.

    ``idempotency_key`` is required where a method takes it. Reuse the SAME key to retry: the API
    then returns the first answer instead of acting twice. The API keeps a key for 24 hours; after
    that, the same key runs the action again. A key must have 1 to 200
    visible printable ASCII characters with no whitespace or commas.
    """

    def __init__(self, http: HttpClient) -> None:
        self._http = http

    def _call(
        self,
        method: str,
        path: str,
        *,
        query: Optional[Mapping[str, Any]] = None,
        body: Optional[Mapping[str, Any]] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> Any:
        return _unwrap_data(
            self._http.request(method, path, query=query, body=body, headers=headers)
        )

    # -- Catalog and revisions --

    def list_public_templates(
        self, *, q: Optional[str] = None, venue: Optional[str] = None,
        type: Optional[AgentStrategyType] = None, sort: Optional[AgentTemplateSort] = None,
        limit: Optional[int] = None, cursor: Optional[str] = None,
    ) -> r.PublicTemplateList:
        """GET /public/templates: the templates, without any caller-specific field."""
        query = _sent(q=q, venue=venue, type=type, sort=sort, limit=limit, cursor=cursor)
        return self._call("GET", f"{_ROOT}/public/templates", query=query)

    def get_public_template(self, slug: str) -> r.PublicTemplateResult:
        """GET /public/templates/{slug}: one template with its docs."""
        return self._call("GET", _path("public/templates", slug, "slug"))

    def list_templates(
        self, *, q: Optional[str] = None, venue: Optional[str] = None,
        type: Optional[AgentStrategyType] = None, sort: Optional[AgentTemplateSort] = None,
        limit: Optional[int] = None, cursor: Optional[str] = None,
    ) -> r.TemplateList:
        """GET /templates: the templates, with your own ``starred`` flag."""
        query = _sent(q=q, venue=venue, type=type, sort=sort, limit=limit, cursor=cursor)
        return self._call("GET", f"{_ROOT}/templates", query=query)

    def get_template(self, slug: str) -> r.TemplateResult:
        """GET /templates/{slug}: one template with its definition and docs."""
        return self._call("GET", _path("templates", slug, "slug"))

    def get_schema(self) -> r.AgentSchemaResult:
        """GET /schema: allowed nodes, params, venues and plan limits."""
        return self._call("GET", f"{_ROOT}/schema")

    def list_strategies(
        self, *, scope: Optional[AgentStrategyScope] = None, limit: Optional[int] = None,
        cursor: Optional[str] = None,
    ) -> r.StrategyList:
        """GET /strategies: your own strategies, or the ones you starred."""
        query = _sent(scope=scope, limit=limit, cursor=cursor)
        return self._call("GET", f"{_ROOT}/strategies", query=query)

    def fork_strategy(
        self, strategy_id: str, *, idempotency_key: str, revision: Optional[int] = None,
        name: Optional[str] = None, org_id: Optional[str] = None,
    ) -> r.StrategyResult:
        """POST /strategies/{id}/fork: copy a template or strategy into a new private one."""
        body = _sent(revision=revision, name=name, orgId=_optional_id(org_id, "org_id"))
        path = _strategy(strategy_id, "/fork")
        return self._call("POST", path, body=body, headers=_key(idempotency_key))

    def get_strategy(self, strategy_id: str) -> r.StrategyResult:
        """GET /strategies/{id}: one strategy with its newest revision."""
        return self._call("GET", _strategy(strategy_id))

    def update_strategy(
        self, strategy_id: str, *, name: Optional[str] = None, description: Optional[str] = None
    ) -> r.StrategyResult:
        """PATCH /strategies/{id}: change the name or description. ``""`` clears a description."""
        body = _sent(name=name, description=description)
        return self._call("PATCH", _strategy(strategy_id), body=body)

    def archive_strategy(self, strategy_id: str) -> r.StrategyArchived:
        """DELETE /strategies/{id}: archive it. Refused while it has an active run."""
        return self._call("DELETE", _strategy(strategy_id))

    def list_revisions(
        self, strategy_id: str, *, limit: Optional[int] = None, cursor: Optional[str] = None
    ) -> r.RevisionList:
        """GET /strategies/{id}/revisions: newest first."""
        query = _sent(limit=limit, cursor=cursor)
        return self._call("GET", _strategy(strategy_id, "/revisions"), query=query)

    def get_revision(self, strategy_id: str, revision: int) -> r.RevisionResult:
        """GET /strategies/{id}/revisions/{revision}: one revision with its definition."""
        return self._call("GET", _revision(strategy_id, revision))

    def create_revision(
        self, strategy_id: str, *, idempotency_key: str, parent_revision: int,
        definition: Optional[StrategyDefinition] = None,
        restored_from_revision: Optional[int] = None, message: Optional[str] = None,
    ) -> r.RevisionResult:
        """POST /strategies/{id}/revisions: save a definition, or restore an older revision.

        Send ``definition`` or ``restored_from_revision``, not both. ``parent_revision`` must be the
        newest revision, else the API answers ``409 REVISION_CONFLICT``.
        """
        body = _sent(
            parentRevision=parent_revision, definition=definition,
            restoredFromRevision=restored_from_revision, message=message,
        )
        path = _strategy(strategy_id, "/revisions")
        return self._call("POST", path, body=body, headers=_key(idempotency_key))

    def validate_definition(self, definition: Any) -> r.DefinitionValidation:
        """POST /validate: check a definition without saving it. Faults come back as ``issues``."""
        return self._call("POST", f"{_ROOT}/validate", body={"definition": definition})

    def star_strategy(self, strategy_id: str) -> r.StrategyStar:
        """PUT /strategies/{id}/star."""
        return self._call("PUT", _strategy(strategy_id, "/star"))

    def unstar_strategy(self, strategy_id: str) -> r.StrategyStar:
        """DELETE /strategies/{id}/star."""
        return self._call("DELETE", _strategy(strategy_id, "/star"))

    # -- Backtests --

    def create_backtest(
        self, strategy_id: str, *, idempotency_key: str, revision: int, window: BacktestWindow,
        initial_cash_cents: Optional[int] = None, seed: Optional[int] = None,
    ) -> r.BacktestResult:
        """POST /strategies/{id}/backtests: queue one. Poll ``get_backtest`` for the result."""
        body = _sent(
            revision=revision, window=window, initialCashCents=initial_cash_cents, seed=seed
        )
        path = _strategy(strategy_id, "/backtests")
        return self._call("POST", path, body=body, headers=_key(idempotency_key))

    def list_backtests(
        self, strategy_id: str, *, revision: Optional[int] = None, limit: Optional[int] = None,
        cursor: Optional[str] = None,
    ) -> r.BacktestList:
        """GET /strategies/{id}/backtests: newest first."""
        query = _sent(revision=revision, limit=limit, cursor=cursor)
        return self._call("GET", _strategy(strategy_id, "/backtests"), query=query)

    def get_backtest(self, backtest_id: str) -> r.BacktestResult:
        """GET /backtests/{id}: status, assumptions, gaps and summary."""
        return self._call("GET", _backtest(backtest_id))

    def get_backtest_trades(
        self, backtest_id: str, *, limit: Optional[int] = None, cursor: Optional[str] = None
    ) -> r.BacktestTrades:
        """GET /backtests/{id}/trades. ``409 BACKTEST_NOT_COMPLETE`` until it completes."""
        query = _sent(limit=limit, cursor=cursor)
        return self._call("GET", _backtest(backtest_id, "/trades"), query=query)

    def get_backtest_series(
        self, backtest_id: str, *, range: Optional[BacktestRange] = None,
        max_points: Optional[int] = None,
    ) -> r.BacktestSeries:
        """GET /backtests/{id}/series. ``409 BACKTEST_NOT_COMPLETE`` until it completes."""
        query = _sent(range=range, maxPoints=max_points)
        return self._call("GET", _backtest(backtest_id, "/series"), query=query)

    def cancel_backtest(self, backtest_id: str, *, idempotency_key: str) -> r.BacktestResult:
        """POST /backtests/{id}/cancel: stop a queued or running backtest."""
        path = _backtest(backtest_id, "/cancel")
        return self._call("POST", path, headers=_key(idempotency_key))

    # -- Readiness and runs --

    def check_readiness(
        self, *, idempotency_key: str, strategy_id: str, revision: int, mode: AgentMode
    ) -> r.ReadinessResult:
        """POST /readiness: the checks that ``start_run`` needs. A pass lasts 15 minutes."""
        body = {"strategyId": _id(strategy_id, "strategy_id"), "revision": revision, "mode": mode}
        return self._call(
            "POST", f"{_ROOT}/readiness", body=body, headers=_key(idempotency_key)
        )

    def start_run(
        self, strategy_id: str, *, idempotency_key: str, revision: int, mode: AgentMode,
        readiness_id: str, confirm: Literal[True], initial_cash_cents: Optional[int] = None,
    ) -> r.RunResult:
        """POST /strategies/{id}/runs: start a simulated run from a passed readiness check."""
        body = _sent(
            revision=revision, mode=mode, readinessId=_id(readiness_id, "readiness_id"),
            initialCashCents=initial_cash_cents, confirm=_confirm(confirm, True),
        )
        path = _strategy(strategy_id, "/runs")
        return self._call("POST", path, body=body, headers=_key(idempotency_key))

    def list_runs(
        self, *, strategy_id: Optional[str] = None, status: Optional[RunStatus] = None,
        mode: Optional[AgentMode] = None, limit: Optional[int] = None,
        cursor: Optional[str] = None,
    ) -> r.RunList:
        """GET /runs: your runs, for one strategy or all of them."""
        query = _sent(
            strategyId=_optional_id(strategy_id, "strategy_id"), status=status, mode=mode,
            limit=limit, cursor=cursor,
        )
        return self._call("GET", f"{_ROOT}/runs", query=query)

    def get_run(self, run_id: str) -> r.RunResult:
        """GET /runs/{id}: status and summary."""
        return self._call("GET", _run(run_id))

    def get_run_events(
        self, run_id: str, *, after_seq: Optional[int] = None,
        kind: Optional[RunEventKind] = None, limit: Optional[int] = None,
    ) -> r.RunEvents:
        """GET /runs/{id}/events: oldest first. Pass ``lastSeq`` back as ``after_seq``."""
        query = _sent(afterSeq=after_seq, kind=kind, limit=limit)
        return self._call("GET", _run(run_id, "/events"), query=query)

    def get_run_orders(
        self, run_id: str, *, status: Optional[AgentOrderStatus] = None,
        limit: Optional[int] = None, cursor: Optional[str] = None,
    ) -> r.RunOrders:
        """GET /runs/{id}/orders: the simulated orders."""
        query = _sent(status=status, limit=limit, cursor=cursor)
        return self._call("GET", _run(run_id, "/orders"), query=query)

    def get_run_fills(
        self, run_id: str, *, limit: Optional[int] = None, cursor: Optional[str] = None
    ) -> r.RunFills:
        """GET /runs/{id}/fills: the simulated fills."""
        return self._call("GET", _run(run_id, "/fills"), query=_sent(limit=limit, cursor=cursor))

    def get_run_positions(self, run_id: str) -> r.RunPositions:
        """GET /runs/{id}/positions: open positions as of ``asOfSeq``."""
        return self._call("GET", _run(run_id, "/positions"))

    def get_run_series(
        self, run_id: str, *, range: Optional[RunRange] = None, max_points: Optional[int] = None
    ) -> r.RunSeries:
        """GET /runs/{id}/series: equity over time."""
        query = _sent(range=range, maxPoints=max_points)
        return self._call("GET", _run(run_id, "/series"), query=query)

    # -- Stopping. ``503 CONTROL_TIMEOUT`` means unconfirmed: retry with the SAME key. --

    def halt_run(
        self, run_id: str, *, idempotency_key: str, confirm: Literal[True],
        reason: Optional[str] = None,
    ) -> r.RunHalted:
        """POST /runs/{id}/halt: end one run and cancel its orders. Positions stay open."""
        body = _sent(confirm=_confirm(confirm, True), reason=reason)
        path = _run(run_id, "/halt")
        return self._call("POST", path, body=body, headers=_key(idempotency_key))

    def kill_run(
        self, run_id: str, *, idempotency_key: str, confirm: Literal[True],
        reason: Optional[str] = None,
    ) -> r.RunKilled:
        """POST /runs/{id}/kill: end one run through its kill switch. Other runs continue."""
        body = _sent(confirm=_confirm(confirm, True), reason=reason)
        path = _run(run_id, "/kill")
        return self._call("POST", path, body=body, headers=_key(idempotency_key))

    def get_kill_switch(self) -> r.KillSwitchResult:
        """GET /kill-switch: the state for your account."""
        return self._call("GET", f"{_ROOT}/kill-switch")

    def engage_kill_switch(
        self, *, idempotency_key: str, scope: KillSwitchScope, confirm: Literal[True],
        run_id: Optional[str] = None, reason: Optional[str] = None,
    ) -> r.KillSwitchEngaged:
        """POST /kill-switch: stop every run (``scope="account"``) or one (``"run"``)."""
        body = _kill_body(scope, run_id, confirm, reason)
        path = f"{_ROOT}/kill-switch"
        return self._call("POST", path, body=body, headers=_key(idempotency_key))

    def reset_kill_switch(
        self, *, idempotency_key: str, confirm: Literal["RESET"]
    ) -> r.KillSwitchResult:
        """POST /kill-switch/reset: allow new runs again. It never restarts a stopped run."""
        body = {"confirm": _confirm(confirm, "RESET")}
        path = f"{_ROOT}/kill-switch/reset"
        return self._call("POST", path, body=body, headers=_key(idempotency_key))

class AsyncAgentsClient:
    """The async form of :class:`AgentsClient`: same methods, arguments, checks and results."""

    def __init__(self, http: AsyncHttpClient) -> None:
        self._http = http

    async def _call(
        self,
        method: str,
        path: str,
        *,
        query: Optional[Mapping[str, Any]] = None,
        body: Optional[Mapping[str, Any]] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> Any:
        env = await self._http.request(method, path, query=query, body=body, headers=headers)
        return _unwrap_data(env)

    # -- Catalog and revisions --

    async def list_public_templates(
        self, *, q: Optional[str] = None, venue: Optional[str] = None,
        type: Optional[AgentStrategyType] = None, sort: Optional[AgentTemplateSort] = None,
        limit: Optional[int] = None, cursor: Optional[str] = None,
    ) -> r.PublicTemplateList:
        query = _sent(q=q, venue=venue, type=type, sort=sort, limit=limit, cursor=cursor)
        return await self._call("GET", f"{_ROOT}/public/templates", query=query)

    async def get_public_template(self, slug: str) -> r.PublicTemplateResult:
        return await self._call("GET", _path("public/templates", slug, "slug"))

    async def list_templates(
        self, *, q: Optional[str] = None, venue: Optional[str] = None,
        type: Optional[AgentStrategyType] = None, sort: Optional[AgentTemplateSort] = None,
        limit: Optional[int] = None, cursor: Optional[str] = None,
    ) -> r.TemplateList:
        query = _sent(q=q, venue=venue, type=type, sort=sort, limit=limit, cursor=cursor)
        return await self._call("GET", f"{_ROOT}/templates", query=query)

    async def get_template(self, slug: str) -> r.TemplateResult:
        return await self._call("GET", _path("templates", slug, "slug"))

    async def get_schema(self) -> r.AgentSchemaResult:
        return await self._call("GET", f"{_ROOT}/schema")

    async def list_strategies(
        self, *, scope: Optional[AgentStrategyScope] = None, limit: Optional[int] = None,
        cursor: Optional[str] = None,
    ) -> r.StrategyList:
        query = _sent(scope=scope, limit=limit, cursor=cursor)
        return await self._call("GET", f"{_ROOT}/strategies", query=query)

    async def fork_strategy(
        self, strategy_id: str, *, idempotency_key: str, revision: Optional[int] = None,
        name: Optional[str] = None, org_id: Optional[str] = None,
    ) -> r.StrategyResult:
        body = _sent(revision=revision, name=name, orgId=_optional_id(org_id, "org_id"))
        path = _strategy(strategy_id, "/fork")
        return await self._call("POST", path, body=body, headers=_key(idempotency_key))

    async def get_strategy(self, strategy_id: str) -> r.StrategyResult:
        return await self._call("GET", _strategy(strategy_id))

    async def update_strategy(
        self, strategy_id: str, *, name: Optional[str] = None, description: Optional[str] = None
    ) -> r.StrategyResult:
        body = _sent(name=name, description=description)
        return await self._call("PATCH", _strategy(strategy_id), body=body)

    async def archive_strategy(self, strategy_id: str) -> r.StrategyArchived:
        return await self._call("DELETE", _strategy(strategy_id))

    async def list_revisions(
        self, strategy_id: str, *, limit: Optional[int] = None, cursor: Optional[str] = None
    ) -> r.RevisionList:
        query = _sent(limit=limit, cursor=cursor)
        return await self._call("GET", _strategy(strategy_id, "/revisions"), query=query)

    async def get_revision(self, strategy_id: str, revision: int) -> r.RevisionResult:
        return await self._call("GET", _revision(strategy_id, revision))

    async def create_revision(
        self, strategy_id: str, *, idempotency_key: str, parent_revision: int,
        definition: Optional[StrategyDefinition] = None,
        restored_from_revision: Optional[int] = None, message: Optional[str] = None,
    ) -> r.RevisionResult:
        body = _sent(
            parentRevision=parent_revision, definition=definition,
            restoredFromRevision=restored_from_revision, message=message,
        )
        path = _strategy(strategy_id, "/revisions")
        return await self._call("POST", path, body=body, headers=_key(idempotency_key))

    async def validate_definition(self, definition: Any) -> r.DefinitionValidation:
        return await self._call("POST", f"{_ROOT}/validate", body={"definition": definition})

    async def star_strategy(self, strategy_id: str) -> r.StrategyStar:
        return await self._call("PUT", _strategy(strategy_id, "/star"))

    async def unstar_strategy(self, strategy_id: str) -> r.StrategyStar:
        return await self._call("DELETE", _strategy(strategy_id, "/star"))

    # -- Backtests --

    async def create_backtest(
        self, strategy_id: str, *, idempotency_key: str, revision: int, window: BacktestWindow,
        initial_cash_cents: Optional[int] = None, seed: Optional[int] = None,
    ) -> r.BacktestResult:
        body = _sent(
            revision=revision, window=window, initialCashCents=initial_cash_cents, seed=seed
        )
        path = _strategy(strategy_id, "/backtests")
        return await self._call("POST", path, body=body, headers=_key(idempotency_key))

    async def list_backtests(
        self, strategy_id: str, *, revision: Optional[int] = None, limit: Optional[int] = None,
        cursor: Optional[str] = None,
    ) -> r.BacktestList:
        query = _sent(revision=revision, limit=limit, cursor=cursor)
        return await self._call("GET", _strategy(strategy_id, "/backtests"), query=query)

    async def get_backtest(self, backtest_id: str) -> r.BacktestResult:
        return await self._call("GET", _backtest(backtest_id))

    async def get_backtest_trades(
        self, backtest_id: str, *, limit: Optional[int] = None, cursor: Optional[str] = None
    ) -> r.BacktestTrades:
        query = _sent(limit=limit, cursor=cursor)
        return await self._call("GET", _backtest(backtest_id, "/trades"), query=query)

    async def get_backtest_series(
        self, backtest_id: str, *, range: Optional[BacktestRange] = None,
        max_points: Optional[int] = None,
    ) -> r.BacktestSeries:
        query = _sent(range=range, maxPoints=max_points)
        return await self._call("GET", _backtest(backtest_id, "/series"), query=query)

    async def cancel_backtest(self, backtest_id: str, *, idempotency_key: str) -> r.BacktestResult:
        path = _backtest(backtest_id, "/cancel")
        return await self._call("POST", path, headers=_key(idempotency_key))

    # -- Readiness and runs --

    async def check_readiness(
        self, *, idempotency_key: str, strategy_id: str, revision: int, mode: AgentMode
    ) -> r.ReadinessResult:
        body = {"strategyId": _id(strategy_id, "strategy_id"), "revision": revision, "mode": mode}
        return await self._call(
            "POST", f"{_ROOT}/readiness", body=body, headers=_key(idempotency_key)
        )

    async def start_run(
        self, strategy_id: str, *, idempotency_key: str, revision: int, mode: AgentMode,
        readiness_id: str, confirm: Literal[True], initial_cash_cents: Optional[int] = None,
    ) -> r.RunResult:
        body = _sent(
            revision=revision, mode=mode, readinessId=_id(readiness_id, "readiness_id"),
            initialCashCents=initial_cash_cents, confirm=_confirm(confirm, True),
        )
        path = _strategy(strategy_id, "/runs")
        return await self._call("POST", path, body=body, headers=_key(idempotency_key))

    async def list_runs(
        self, *, strategy_id: Optional[str] = None, status: Optional[RunStatus] = None,
        mode: Optional[AgentMode] = None, limit: Optional[int] = None,
        cursor: Optional[str] = None,
    ) -> r.RunList:
        query = _sent(
            strategyId=_optional_id(strategy_id, "strategy_id"), status=status, mode=mode,
            limit=limit, cursor=cursor,
        )
        return await self._call("GET", f"{_ROOT}/runs", query=query)

    async def get_run(self, run_id: str) -> r.RunResult:
        return await self._call("GET", _run(run_id))

    async def get_run_events(
        self, run_id: str, *, after_seq: Optional[int] = None,
        kind: Optional[RunEventKind] = None, limit: Optional[int] = None,
    ) -> r.RunEvents:
        query = _sent(afterSeq=after_seq, kind=kind, limit=limit)
        return await self._call("GET", _run(run_id, "/events"), query=query)

    async def get_run_orders(
        self, run_id: str, *, status: Optional[AgentOrderStatus] = None,
        limit: Optional[int] = None, cursor: Optional[str] = None,
    ) -> r.RunOrders:
        query = _sent(status=status, limit=limit, cursor=cursor)
        return await self._call("GET", _run(run_id, "/orders"), query=query)

    async def get_run_fills(
        self, run_id: str, *, limit: Optional[int] = None, cursor: Optional[str] = None
    ) -> r.RunFills:
        query = _sent(limit=limit, cursor=cursor)
        return await self._call("GET", _run(run_id, "/fills"), query=query)

    async def get_run_positions(self, run_id: str) -> r.RunPositions:
        return await self._call("GET", _run(run_id, "/positions"))

    async def get_run_series(
        self, run_id: str, *, range: Optional[RunRange] = None, max_points: Optional[int] = None
    ) -> r.RunSeries:
        query = _sent(range=range, maxPoints=max_points)
        return await self._call("GET", _run(run_id, "/series"), query=query)

    # -- Stopping. ``503 CONTROL_TIMEOUT`` means unconfirmed: retry with the SAME key. --

    async def halt_run(
        self, run_id: str, *, idempotency_key: str, confirm: Literal[True],
        reason: Optional[str] = None,
    ) -> r.RunHalted:
        body = _sent(confirm=_confirm(confirm, True), reason=reason)
        path = _run(run_id, "/halt")
        return await self._call("POST", path, body=body, headers=_key(idempotency_key))

    async def kill_run(
        self, run_id: str, *, idempotency_key: str, confirm: Literal[True],
        reason: Optional[str] = None,
    ) -> r.RunKilled:
        body = _sent(confirm=_confirm(confirm, True), reason=reason)
        path = _run(run_id, "/kill")
        return await self._call("POST", path, body=body, headers=_key(idempotency_key))

    async def get_kill_switch(self) -> r.KillSwitchResult:
        return await self._call("GET", f"{_ROOT}/kill-switch")

    async def engage_kill_switch(
        self, *, idempotency_key: str, scope: KillSwitchScope, confirm: Literal[True],
        run_id: Optional[str] = None, reason: Optional[str] = None,
    ) -> r.KillSwitchEngaged:
        body = _kill_body(scope, run_id, confirm, reason)
        path = f"{_ROOT}/kill-switch"
        return await self._call("POST", path, body=body, headers=_key(idempotency_key))

    async def reset_kill_switch(
        self, *, idempotency_key: str, confirm: Literal["RESET"]
    ) -> r.KillSwitchResult:
        body = {"confirm": _confirm(confirm, "RESET")}
        path = f"{_ROOT}/kill-switch/reset"
        return await self._call("POST", path, body=body, headers=_key(idempotency_key))
