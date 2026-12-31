"""``client.agents`` against the locked ``agents-v1.2`` / ``1c-v5`` contract (ZERO network).

Every case runs on the sync and the async client, so the two cannot drift apart.
"""

from __future__ import annotations

import asyncio
import inspect
import json
import re
import traceback
from pathlib import Path
from typing import Any, Callable, Optional, get_type_hints

import httpx
import pytest
from helpers import err, ok

import predictefy
from predictefy import (
    AgentsClient,
    AsyncAgentsClient,
    AsyncPredictefyClient,
    Predictefy,
    PredictefyError,
    agents_results,
    agents_types,
)
from predictefy.errors import (
    AuthenticationError,
    InsufficientCreditsError,
    NetworkError,
    NotFoundError,
    PlanRequiredError,
    RateLimitError,
    ScopeError,
    ServerError,
    ValidationError,
)

ID = "4f0c1b9e-0000-4000-8000-000000000001"
READY = "4f0c1b9e-0000-4000-8000-000000000002"
WINDOW = {"since": "2026-12-01T00:00:00.000Z", "until": "2026-12-02T00:00:00.000Z"}
DEFINITION = {"schemaVersion": 1, "template": "maker@1", "params": {"halfSpreadCents": 2}}
IK = {"idempotency_key": "key-1"}
FILTERS = {"q": "arb & edge", "venue": "kalshi", "type": "scanner", "sort": "inputs"}
FILTERS_SENT = {**FILTERS, "limit": "5", "cursor": "c+/="}
PAGE = {"limit": 5, "cursor": "c+/="}
PAGE_SENT = {"limit": "5", "cursor": "c+/="}

# (method, args, kwargs, HTTP method, path under /v1/agents, query sent, body sent). A call with an
# idempotency_key must send the header, and every other call must not.
Case = tuple[str, tuple[Any, ...], dict[str, Any], str, str, dict[str, str], Any]
CASES: list[Case] = [
    ("list_public_templates", (), {**FILTERS, **PAGE}, "GET", "/public/templates", FILTERS_SENT, None),
    ("get_public_template", ("maker",), {}, "GET", "/public/templates/maker", {}, None),
    ("list_templates", (), {**FILTERS, **PAGE}, "GET", "/templates", FILTERS_SENT, None),
    ("list_templates", (), {}, "GET", "/templates", {}, None),
    ("get_template", ("maker",), {}, "GET", "/templates/maker", {}, None),
    ("get_schema", (), {}, "GET", "/schema", {}, None),
    ("list_strategies", (), {"scope": "starred", **PAGE}, "GET", "/strategies",
     {"scope": "starred", **PAGE_SENT}, None),
    ("fork_strategy", (ID,), IK, "POST", f"/strategies/{ID}/fork", {}, {}),
    ("fork_strategy", (ID,), {**IK, "revision": 2, "name": "Mine", "org_id": READY}, "POST",
     f"/strategies/{ID}/fork", {}, {"revision": 2, "name": "Mine", "orgId": READY}),
    ("get_strategy", (ID,), {}, "GET", f"/strategies/{ID}", {}, None),
    # An empty description is a real change, so it must be sent.
    ("update_strategy", (ID,), {"name": "New", "description": ""}, "PATCH", f"/strategies/{ID}",
     {}, {"name": "New", "description": ""}),
    ("archive_strategy", (ID,), {}, "DELETE", f"/strategies/{ID}", {}, None),
    ("list_revisions", (ID,), PAGE, "GET", f"/strategies/{ID}/revisions", PAGE_SENT, None),
    ("get_revision", (ID, 3), {}, "GET", f"/strategies/{ID}/revisions/3", {}, None),
    ("create_revision", (ID,), {**IK, "parent_revision": 3, "definition": DEFINITION, "message": "m"},
     "POST", f"/strategies/{ID}/revisions", {},
     {"parentRevision": 3, "definition": DEFINITION, "message": "m"}),
    ("create_revision", (ID,), {**IK, "parent_revision": 3, "restored_from_revision": 1}, "POST",
     f"/strategies/{ID}/revisions", {}, {"parentRevision": 3, "restoredFromRevision": 1}),
    ("validate_definition", (DEFINITION,), {}, "POST", "/validate", {}, {"definition": DEFINITION}),
    ("validate_definition", (None,), {}, "POST", "/validate", {}, {"definition": None}),
    ("star_strategy", (ID,), {}, "PUT", f"/strategies/{ID}/star", {}, None),
    ("unstar_strategy", (ID,), {}, "DELETE", f"/strategies/{ID}/star", {}, None),
    # Zero is a real value for cash and seed, so it must be sent.
    ("create_backtest", (ID,), {**IK, "revision": 1, "window": WINDOW, "initial_cash_cents": 0, "seed": 0},
     "POST", f"/strategies/{ID}/backtests", {},
     {"revision": 1, "window": WINDOW, "initialCashCents": 0, "seed": 0}),
    ("list_backtests", (ID,), {"revision": 2, **PAGE}, "GET", f"/strategies/{ID}/backtests",
     {"revision": "2", **PAGE_SENT}, None),
    ("get_backtest", (ID,), {}, "GET", f"/backtests/{ID}", {}, None),
    ("get_backtest_trades", (ID,), PAGE, "GET", f"/backtests/{ID}/trades", PAGE_SENT, None),
    ("get_backtest_series", (ID,), {"range": "30d", "max_points": 50}, "GET",
     f"/backtests/{ID}/series", {"range": "30d", "maxPoints": "50"}, None),
    ("cancel_backtest", (ID,), IK, "POST", f"/backtests/{ID}/cancel", {}, None),
    ("check_readiness", (), {**IK, "strategy_id": ID, "revision": 1, "mode": "paper"}, "POST",
     "/readiness", {}, {"strategyId": ID, "revision": 1, "mode": "paper"}),
    ("start_run", (ID,), {**IK, "revision": 1, "mode": "alerts", "readiness_id": READY,
                          "confirm": True, "initial_cash_cents": 500}, "POST", f"/strategies/{ID}/runs", {},
     {"revision": 1, "mode": "alerts", "readinessId": READY, "confirm": True, "initialCashCents": 500}),
    ("list_runs", (), {"strategy_id": ID, "status": "running", "mode": "paper", **PAGE}, "GET",
     "/runs", {"strategyId": ID, "status": "running", "mode": "paper", **PAGE_SENT}, None),
    ("get_run", (ID,), {}, "GET", f"/runs/{ID}", {}, None),
    ("get_run_events", (ID,), {"after_seq": 0, "kind": "fill", "limit": 500}, "GET",
     f"/runs/{ID}/events", {"afterSeq": "0", "kind": "fill", "limit": "500"}, None),
    ("get_run_orders", (ID,), {"status": "open", **PAGE}, "GET", f"/runs/{ID}/orders",
     {"status": "open", **PAGE_SENT}, None),
    ("get_run_fills", (ID,), PAGE, "GET", f"/runs/{ID}/fills", PAGE_SENT, None),
    ("get_run_positions", (ID,), {}, "GET", f"/runs/{ID}/positions", {}, None),
    ("get_run_series", (ID,), {"range": "1m", "max_points": 2000}, "GET", f"/runs/{ID}/series",
     {"range": "1m", "maxPoints": "2000"}, None),
    ("halt_run", (ID,), {**IK, "confirm": True, "reason": "test"}, "POST", f"/runs/{ID}/halt", {},
     {"confirm": True, "reason": "test"}),
    ("kill_run", (ID,), {**IK, "confirm": True}, "POST", f"/runs/{ID}/kill", {}, {"confirm": True}),
    ("get_kill_switch", (), {}, "GET", "/kill-switch", {}, None),
    ("engage_kill_switch", (), {**IK, "scope": "account", "confirm": True}, "POST", "/kill-switch",
     {}, {"scope": "account", "confirm": True}),
    ("engage_kill_switch", (), {**IK, "scope": "run", "run_id": ID, "confirm": True, "reason": "r"},
     "POST", "/kill-switch", {}, {"scope": "run", "runId": ID, "confirm": True, "reason": "r"}),
    ("reset_kill_switch", (), {**IK, "confirm": "RESET"}, "POST", "/kill-switch/reset", {},
     {"confirm": "RESET"}),
]
IK_METHODS = {
    "fork_strategy", "create_revision", "create_backtest", "cancel_backtest", "check_readiness",
    "start_run", "halt_run", "kill_run", "engage_kill_switch", "reset_kill_switch",
}
BY_METHOD = {case[0]: case for case in CASES}

Handler = Callable[[httpx.Request], httpx.Response]
Call = Callable[..., Any]


@pytest.fixture(params=["sync", "async"])
def call(request: pytest.FixtureRequest) -> Call:
    """``call(handler, method, *args, **kwargs)`` on the sync or the async client."""

    def run_sync(handler: Handler, method: str, *args: Any, **kwargs: Any) -> Any:
        with Predictefy(
            api_key="testkey", base_url="https://api.test",
            transport=httpx.MockTransport(handler), sleep=lambda ms: None,
        ) as client:
            return getattr(client.agents, method)(*args, **kwargs)

    def run_async(handler: Handler, method: str, *args: Any, **kwargs: Any) -> Any:
        async def main() -> Any:
            async def no_sleep(ms: int) -> None:
                return None

            async with AsyncPredictefyClient(
                api_key="testkey", base_url="https://api.test",
                transport=httpx.MockTransport(handler), sleep=no_sleep,
            ) as client:
                return await getattr(client.agents, method)(*args, **kwargs)

        return asyncio.run(main())

    return run_sync if request.param == "sync" else run_async


def recorder(seen: list[httpx.Request], data: Any = None) -> Handler:
    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return ok({} if data is None else data)

    return handler


def refused(call: Call, method: str, *args: Any, **kwargs: Any) -> ValidationError:
    """The error of a call that must be refused before any request leaves."""
    seen: list[httpx.Request] = []
    with pytest.raises(ValidationError) as caught:
        call(recorder(seen), method, *args, **kwargs)
    assert seen == []
    assert caught.value.retryable is False
    return caught.value


def same_json(a: Any, b: Any) -> bool:
    """Equal values AND equal JSON types: plain ``==`` accepts ``1`` for ``True``."""
    if type(a) is not type(b):
        return False
    if isinstance(a, dict):
        return a.keys() == b.keys() and all(same_json(a[k], b[k]) for k in a)
    if isinstance(a, list):
        return len(a) == len(b) and all(map(same_json, a, b))
    return bool(a == b)


# -- Routes ----------------------------------------------------------------------


@pytest.mark.parametrize("a,b", [(1, True), (0, False), (1, 1.0), ({"a": [1]}, {"a": [True]})])
def test_same_json_tells_types_apart(a: Any, b: Any) -> None:
    assert a == b and not same_json(a, b)
    assert same_json(a, a)


@pytest.mark.parametrize("case", CASES, ids=[f"{i}-{case[0]}" for i, case in enumerate(CASES)])
def test_each_method_sends_the_contract_request_and_returns_data_unchanged(
    call: Call, case: Case
) -> None:
    method, args, kwargs, verb, path, query, body = case
    seen: list[httpx.Request] = []
    data = {"value": 1, "page": {"nextCursor": None, "limit": 25}}
    assert call(recorder(seen, data), method, *args, **kwargs) == data
    (request,) = seen
    assert (request.method, request.url.path) == (verb, f"/v1/agents{path}")
    assert dict(request.url.params) == query
    sent = json.loads(request.content) if request.content else None
    assert same_json(sent, body), f"sent {sent!r}, expected {body!r}"
    assert request.headers.get("idempotency-key") == kwargs.get("idempotency_key")
    assert request.headers["authorization"] == "Bearer testkey"
    assert request.headers["user-agent"].startswith("predictefy-python/")


def public_methods(cls: type) -> dict[str, Any]:
    return {n: f for n, f in inspect.getmembers(cls, inspect.isfunction) if not n.startswith("_")}


def test_the_table_covers_every_method_and_both_clients_match() -> None:
    sync, async_ = public_methods(AgentsClient), public_methods(AsyncAgentsClient)
    assert set(sync) == set(async_) == set(BY_METHOD)
    assert len(sync) == 36
    for name, method in sync.items():
        assert inspect.signature(method) == inspect.signature(async_[name]), name
        assert inspect.iscoroutinefunction(async_[name]) and not inspect.iscoroutinefunction(method)
        assert get_type_hints(method) == get_type_hints(async_[name]), name


# -- Idempotency keys ------------------------------------------------------------


def test_exactly_the_contract_ik_routes_take_a_key_and_none_has_a_default() -> None:
    keyed = {
        name: inspect.signature(method).parameters["idempotency_key"]
        for name, method in public_methods(AgentsClient).items()
        if "idempotency_key" in inspect.signature(method).parameters
    }
    assert set(keyed) == IK_METHODS
    assert all(param.default is inspect.Parameter.empty for param in keyed.values())


@pytest.mark.parametrize("method", sorted(IK_METHODS))
@pytest.mark.parametrize(
    "key", [None, "", "  \t", "x" * 201, 7, "None", "NULL", "undefined", "a\nb", "cl\u00e9"]
)
def test_an_unusable_idempotency_key_is_refused(call: Call, method: str, key: Any) -> None:
    _, args, kwargs, *_ = BY_METHOD[method]
    error = refused(call, method, *args, **{**kwargs, "idempotency_key": key})
    assert error.code == "INVALID_IDEMPOTENCY_KEY"


# Trimming " stop-1" would replay the action already stored under "stop-1".
@pytest.mark.parametrize("method", sorted(IK_METHODS))
@pytest.mark.parametrize(
    "key",
    [" stop-1", "stop-1 ", "\tstop-1", "stop-1\n", "\u00a0stop-1", "stop-1\u3000", " " + "x" * 200,
     # The API accepts visible ASCII only (0x21 to 0x7E), so a space is refused inside a key too.
     "stop 1", "stop  1", "a b c", "stop\t1", "stop\x001", "stop\x7f1", "stop-\u00e9", "stop-\U0001f6d1",
     # A comma is refused too, because it can join two repeated headers into one value.
     ",", "stop-1,stop-2", "stop-1,"],
)
def test_whitespace_commas_and_unprintable_characters_are_refused(
    call: Call, method: str, key: str
) -> None:
    _, args, kwargs, *_ = BY_METHOD[method]
    error = refused(call, method, *args, **{**kwargs, "idempotency_key": key})
    assert error.code == "INVALID_IDEMPOTENCY_KEY"
    assert "visible printable ASCII characters with no whitespace or commas" in str(error)


# Only an exact reserved word is refused, so a key that contains one is usable.
@pytest.mark.parametrize(
    "key", ["k", "x" * 200, "!stop-1~", "+-.", "null-order-1", "my-undefined", "none-1"]
)
def test_a_usable_key_is_sent_exactly_as_given(call: Call, key: str) -> None:
    seen: list[httpx.Request] = []
    call(recorder(seen), "cancel_backtest", ID, idempotency_key=key)
    assert seen[0].headers["idempotency-key"] == key


def test_only_the_exact_key_is_sent_when_malformed_copies_overlap() -> None:
    seen: list[httpx.Request] = []

    async def main() -> list[Any]:
        async with AsyncPredictefyClient(
            api_key="testkey", base_url="https://api.test",
            transport=httpx.MockTransport(recorder(seen)),
        ) as client:
            return await asyncio.gather(
                *(client.agents.kill_run(ID, idempotency_key=key, confirm=True)
                  for key in (" stop-1", "stop-1", "stop 1", "stop-1 ", "stop-1,stop-2")),
                return_exceptions=True,
            )

    leading, exact, inner, trailing, joined = asyncio.run(main())
    assert isinstance(leading, ValidationError)
    assert not isinstance(exact, BaseException)
    assert exact == {}
    assert isinstance(inner, ValidationError)
    assert isinstance(trailing, ValidationError)
    assert isinstance(joined, ValidationError)
    assert [request.headers["idempotency-key"] for request in seen] == ["stop-1"]


# -- Ids and paths ---------------------------------------------------------------

ID_METHODS = sorted({case[0] for case in CASES if case[1] and case[0] != "validate_definition"})


@pytest.mark.parametrize("method", ID_METHODS)
@pytest.mark.parametrize("bad", ["", "   ", "\n", None, 12])
def test_a_blank_or_missing_path_id_is_refused(call: Call, method: str, bad: Any) -> None:
    _, args, kwargs, *_ = BY_METHOD[method]
    assert refused(call, method, bad, *args[1:], **kwargs).code == "INVALID_ID"


@pytest.mark.parametrize("method", ID_METHODS)
def test_a_path_id_is_encoded_as_one_segment(call: Call, method: str) -> None:
    _, args, kwargs, _, path, *_ = BY_METHOD[method]
    seen: list[httpx.Request] = []
    call(recorder(seen), method, "a/b?c#d %é", *args[1:], **kwargs)
    raw = seen[0].url.raw_path.decode().split("?")[0]
    assert raw == f"/v1/agents{path}".replace(args[0], "a%2Fb%3Fc%23d%20%25%C3%A9")


@pytest.mark.parametrize("bad", ["..", ".", " padded "])
def test_a_dot_or_padded_id_cannot_reach_another_route(call: Call, bad: str) -> None:
    kwargs = {**IK, "confirm": True}
    assert refused(call, "halt_run", bad, **kwargs).code == "INVALID_PATH_SEGMENT"


@pytest.mark.parametrize("bad", [0, -1, True, 1.0, float("nan"), "1", None])
def test_a_bad_revision_number_is_refused(call: Call, bad: Any) -> None:
    assert refused(call, "get_revision", ID, bad).code == "INVALID_REVISION"


@pytest.mark.parametrize(
    ("method", "field"),
    [("check_readiness", "strategy_id"), ("start_run", "readiness_id"),
     ("list_runs", "strategy_id"), ("engage_kill_switch", "run_id")],
)
def test_a_blank_id_outside_the_path_is_refused(call: Call, method: str, field: str) -> None:
    _, args, kwargs, *_ = BY_METHOD[method]
    assert refused(call, method, *args, **{**kwargs, field: " "}).code == "INVALID_ID"


@pytest.mark.parametrize("bad", [float("nan"), float("inf")])
def test_a_non_finite_query_number_is_refused(call: Call, bad: float) -> None:
    assert refused(call, "list_templates", limit=bad).code == "INVALID_QUERY_PARAM"


# -- Confirmation and kill scope ---------------------------------------------------


@pytest.mark.parametrize("method", ["start_run", "halt_run", "kill_run", "engage_kill_switch"])
@pytest.mark.parametrize("bad", [False, None, 1, "true"])
def test_a_call_that_starts_or_stops_trading_needs_confirm_true(
    call: Call, method: str, bad: Any
) -> None:
    _, args, kwargs, *_ = BY_METHOD[method]
    assert refused(call, method, *args, **{**kwargs, "confirm": bad}).code == "CONFIRMATION_REQUIRED"


@pytest.mark.parametrize("bad", [True, "reset", "", None])
def test_a_reset_needs_the_literal_word(call: Call, bad: Any) -> None:
    assert refused(call, "reset_kill_switch", **IK, confirm=bad).code == "CONFIRMATION_REQUIRED"


@pytest.mark.parametrize(
    ("scope", "run_id"), [("account", ID), ("run", None), ("all", None), (None, ID)]
)
def test_a_kill_scope_that_contradicts_the_run_id_is_refused(
    call: Call, scope: Any, run_id: Optional[str]
) -> None:
    error = refused(call, "engage_kill_switch", **IK, scope=scope, run_id=run_id, confirm=True)
    assert error.code == "INVALID_KILL_SCOPE"


# -- Errors, retries and secrets ---------------------------------------------------


@pytest.mark.parametrize(
    ("status", "code", "retryable", "cls"),
    [
        (400, "STRATEGY_INVALID", False, ValidationError),
        (401, "UNAUTHORIZED", False, AuthenticationError),
        (402, "PLAN_REQUIRED", False, PlanRequiredError),
        (402, "INSUFFICIENT_CREDITS", False, InsufficientCreditsError),
        (403, "LIVE_EXECUTION_DISABLED", False, ScopeError),
        (404, "RUN_NOT_FOUND", False, NotFoundError),
        (409, "IDEMPOTENCY_IN_FLIGHT", True, PredictefyError),
        (409, "KILL_SWITCH_ACTIVE", False, PredictefyError),
        (422, "IDEMPOTENCY_KEY_REUSED", False, PredictefyError),
        (503, "CONTROL_TIMEOUT", True, ServerError),
    ],
)
def test_api_errors_keep_their_code_class_and_retry_flag(
    call: Call, status: int, code: str, retryable: bool, cls: type[PredictefyError]
) -> None:
    with pytest.raises(PredictefyError) as caught:
        call(lambda request: err(status, code, retryable=retryable), "get_run", ID)
    error = caught.value
    assert type(error) is cls
    assert (error.status, error.code, error.retryable) == (status, code, retryable)


@pytest.mark.parametrize(
    ("method", "retryable", "requests"),
    [("get_run", True, 2), ("get_run", False, 1), ("kill_run", True, 1), ("archive_strategy", True, 1)],
)
def test_only_a_read_is_retried_on_429(
    call: Call, method: str, retryable: bool, requests: int
) -> None:
    _, args, kwargs, *_ = BY_METHOD[method]
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return err(429, "RATE_LIMITED", retryable=retryable, headers={"retry-after": "2"})

    with pytest.raises(RateLimitError) as caught:
        call(handler, method, *args, **kwargs)
    assert len(seen) == requests
    assert caught.value.retry_after_ms == 2000


def test_a_read_succeeds_after_one_429(call: Call) -> None:
    answers = [err(429, "RATE_LIMITED", retryable=True), ok({"run": {"id": ID}})]
    assert call(lambda request: answers.pop(0), "get_run", ID) == {"run": {"id": ID}}


def test_the_async_client_waits_for_retry_after_and_honors_the_opt_out() -> None:
    async def run(**options: Any) -> list[int]:
        waits: list[int] = []

        async def sleep(ms: int) -> None:
            waits.append(ms)

        limited = httpx.MockTransport(
            lambda r: err(429, "RATE_LIMITED", retryable=True, headers={"retry-after": "3"})
        )
        async with AsyncPredictefyClient(api_key="k", transport=limited, sleep=sleep, **options) as client:
            with pytest.raises(RateLimitError):
                await client.agents.get_schema()
        return waits

    assert asyncio.run(run()) == [3000]
    assert asyncio.run(run(retry_on_429=False)) == []


def test_a_transport_failure_is_wrapped_and_never_shows_the_key(call: Call) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("no route for testkey")

    with pytest.raises(NetworkError) as caught:
        call(handler, "get_schema")
    assert caught.value.retryable is True
    assert "testkey" not in str(caught.value)
    # The formatted traceback renders any visible ``__cause__`` or ``__context__``, as a log would.
    error = caught.value
    assert "testkey" not in "".join(traceback.format_exception(type(error), error, error.__traceback__))


@pytest.mark.parametrize("content", [b"<html>", b"[]", b'{"ok":true,"data":{}}'])
def test_a_body_that_is_not_the_api_envelope_is_an_error(call: Call, content: bytes) -> None:
    with pytest.raises(NetworkError) as caught:
        call(lambda request: httpx.Response(200, content=content), "get_schema")
    assert caught.value.code == "INVALID_RESPONSE"


def test_the_async_client_defaults_match_the_sync_client(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PREDICTEFY_API_KEY", "env-key")
    seen: list[httpx.Request] = []

    async def main() -> None:
        async with AsyncPredictefyClient(transport=httpx.MockTransport(recorder(seen))) as client:
            await client.agents.get_schema()

    asyncio.run(main())
    assert seen[0].url.host == "data.predictefy.com"
    assert seen[0].headers["authorization"] == "Bearer env-key"


# -- Types -----------------------------------------------------------------------

CONTRACTS = Path(__file__).resolve().parents[3] / "packages/agent-studio/src/contracts.ts"
# TypeScript name -> Python type, where the names differ.
RENAMED = {
    "Page": "AgentPage", "ValidationIssue": "AgentValidationIssue", "Revision": "AgentRevision",
    "RevisionSummary": "AgentRevisionSummary", "SchemaRegistry": "AgentSchemaRegistry",
    "Backtest": "AgentBacktest", "GapWindow": "BacktestGapWindow", "SeriesPoint": "AgentSeriesPoint",
    "RangeSummary": "AgentRangeSummary", "Trade": "AgentTrade", "Readiness": "AgentReadiness",
    "Run": "AgentRun", "RunSummary": "AgentRunSummary", "RunEvent": "AgentRunEvent",
    "PaperOrder": "AgentPaperOrder", "Position": "AgentPosition", "KillSwitch": "AgentKillSwitch",
    "CancelSummary": "AgentCancelSummary",
}
SAME_NAME = ["StrategyDefinition", "StrategySummary", "TemplateDocs", "StrategyDetail", "BacktestSummary"]


@pytest.mark.skipif(not CONTRACTS.exists(), reason="the contract source ships only in the monorepo")
@pytest.mark.parametrize("name", [*RENAMED, *SAME_NAME])
def test_result_types_have_exactly_the_contract_fields(name: str) -> None:
    source = CONTRACTS.read_text(encoding="utf-8")
    match = re.search(rf"^export interface {name}(?: extends (\w+))? \{{\n(.*?)^\}}", source, re.M | re.S)
    assert match, name
    fields = set(re.findall(r"^  (\w+)\??:", match[2], re.M))
    if match[1]:
        fields |= set(getattr(agents_types, RENAMED.get(match[1], match[1])).__annotations__)
    if name == "Backtest":
        # The API adds these to the contract's Backtest (BacktestProgress in agent-studio runs/types.ts).
        fields |= {"progressPct", "processedThroughTs"}
    assert set(getattr(agents_types, RENAMED.get(name, name)).__annotations__) == fields


@pytest.mark.parametrize("progress", [
    {},  # an API answer from before these fields existed
    {"progressPct": None, "processedThroughTs": None},
    {"progressPct": 0, "processedThroughTs": None},
    {"progressPct": 42.5, "processedThroughTs": "2026-12-01T12:00:00.000Z"},
    {"progressPct": 100, "processedThroughTs": "2026-12-01T12:00:00.000Z"},
])
def test_backtest_progress_is_returned_unchanged(call: Call, progress: dict[str, Any]) -> None:
    backtest = {"id": ID, "status": "running", **progress}
    for method in ("create_backtest", "get_backtest", "cancel_backtest"):
        _, args, kwargs, *_ = BY_METHOD[method]
        result = call(recorder([], {"backtest": backtest}), method, *args, **kwargs)["backtest"]
        assert result == backtest
        assert result.get("progressPct") == progress.get("progressPct")
        assert result.get("processedThroughTs") == progress.get("processedThroughTs")
    listed = call(recorder([], {"backtests": [backtest], "page": {}}), "list_backtests", ID)
    assert listed["backtests"] == [backtest]


def test_backtest_progress_is_optional_and_nullable() -> None:
    hints = get_type_hints(agents_types.AgentBacktest)
    assert hints["progressPct"] == Optional[float]
    assert hints["processedThroughTs"] == Optional[str]
    assert agents_types.AgentBacktest.__optional_keys__ == {"progressPct", "processedThroughTs"}


def test_exports_and_type_hints_resolve() -> None:
    assert {"AgentsClient", "AsyncAgentsClient", "AsyncPredictefyClient"} <= set(predictefy.__all__)
    for module in (agents_types, agents_results):
        for value in vars(module).values():
            if isinstance(value, type):
                get_type_hints(value)
