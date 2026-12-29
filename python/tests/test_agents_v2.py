"""Unit and adversarial boundary tests for ``AgentsV2Client`` and ``AsyncAgentsV2Client``."""

from __future__ import annotations

import asyncio
import copy
import inspect
import json
from decimal import Decimal
from typing import Any, Callable

import httpx
import pytest
from helpers import err, ok

from predictefy._agents_v2_guards import (
    AGENTS_V2_CONTRACT_HEADER,
    AGENTS_V2_CONTRACT_VERSION,
    IDEMPOTENCY_KEY_HEADER,
    MAX_SAFE_INT,
    build_v2_headers,
    validate_finite_json,
    validate_rfc3339,
)
from predictefy._agents_v2_parsers import (
    parse_proposal_response,
    parse_sweep_response,
    parse_sweep_results_response,
)
from predictefy._http import HttpClient
from predictefy.agents_v2 import AgentsV2Client, AsyncAgentsV2Client
from predictefy.async_client import AsyncHttpClient
from predictefy.errors import (
    NetworkError,
    NotFoundError,
    PlanRequiredError,
    PredictefyError,
    ScopeError,
    ServerError,
    ValidationError,
)

STRATEGY_ID = "6b1f0c52-8d0e-4c57-9a2b-1f0e6c3d2a11"
SWEEP_ID = "0b7e4c1a-3f52-4d8e-9c60-5a1b2c3d4e5f"
PROPOSAL_ID = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d"
ORG_ID = "c4a1f0de-52b7-4c39-8e1d-9f0a1b2c3d4e"
ACCOUNT_ID = "9f8e7d6c-5b4a-4321-8765-43210fedcba9"
RUN_ID = "7d3f8a52-1b0c-4e65-8a91-3c5d7e9f1b22"
BACKTEST_ID = "52a55b67-eb3f-4030-8cac-497eaa9ab312"

HASH_A = "53d78c50361db396d1e86929670924162956e27482af6af01590b4e53ce93da3"
HASH_B = "fab5883cc5734eedced939c4bca604f47ae3419f886e41f07fb996bdbc6a6368"
HASH_C = "2dc648d7f3bc6ae2eca3bfe194b211a1035fa04b2567aeeb3df3c3b6c4d185ae"
HASH_D = "7327cbaf0a0e4e827f881bc71f8a5f1745b6d9b5784277a7bceac0af6e7ebc4e"
HASH_E = "ebe401a28d3ec86fdb7c3b98d0c54bfe0160f092933ce14c1f5ee8a9fb4ddd73"
HASH_F = "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945"

WINDOW = {"since": "2026-12-26T00:00:00.000Z", "until": "2026-12-26T00:10:00.000Z"}
WINDOW_OFFSET = {"since": "2026-12-26T01:00:00+01:00", "until": "2026-12-26T00:10:00Z"}
IK = {"idempotency_key": "v2-key-1"}

Handler = Callable[[httpx.Request], httpx.Response]
Call = Callable[..., Any]


def sample_schema() -> dict[str, Any]:
    return {
        "schema": {
            "schemaVersion": 1, "registryVersion": "v2-0f1e2d3c", "nodes": [], "templates": [],
            "venues": [], "limits": {"maxTargets": 8, "maxRevisionsPerStrategy": 500, "byPlan": {}},
            "v2": {
                "schemaVersion": 2,
                "templates": [{"key": "maker@2", "family": "maker", "categories": {}, "feeds": ["spread@1"]}],
                "code": {"language": "pfy-rule@1", "maxSourceBytes": 8192, "inputs": {"book": ["bidMicros"]}, "functions": ["min", "max"]},
                "marketCategories": ["politics"],
                "limits": {"maxConditions": 8, "maxSignalInstruments": 50, "sweep": {"maxAxes": 4, "maxValuesPerAxis": 20, "maxCombinations": 500, "maxWorkUnits": 10000}, "sweepByPlan": {}},
            },
        }
    }


def sample_definition() -> dict[str, Any]:
    return {
        "schemaVersion": 2, "template": "maker@2", "nodes": [], "edges": [], "params": {"halfSpreadCents": 2},
        "venues": ["venue-alpha"], "targets": [{"kind": "outcome", "venue": "venue-alpha", "marketId": "m-1", "outcomeId": "o-1"}],
        "permissionRefs": [], "advanced": {},
    }


def sample_revision() -> dict[str, Any]:
    return {
        "strategyId": STRATEGY_ID, "revision": 4, "parentRevision": 3, "definitionHash": HASH_A,
        "source": "manual", "proposalId": PROPOSAL_ID, "message": None, "createdAt": "2026-12-28T09:00:00.000Z",
        "schemaVersion": 2, "definition": sample_definition(),
        "validation": {"status": "valid", "validatorVersion": "v2", "registryVersion": "v2-0f1e2d3c", "warnings": []},
        "createdBy": "me",
    }


def sample_strategy_summary(share_access: str = "editor") -> dict[str, Any]:
    return {
        "id": STRATEGY_ID, "slug": None, "kind": "user", "visibility": "private", "name": "Quote maker",
        "description": "", "templateKey": "maker@2", "type": "maker", "venues": ["venue-alpha"], "mode": "paper",
        "headRevision": 4, "starCount": 0, "forkCount": 1, "starred": False,
        "owner": {"kind": "org", "orgId": ORG_ID}, "orgId": ORG_ID, "forkedFrom": None,
        "createdAt": "2026-12-28T09:00:00.000Z", "updatedAt": "2026-12-28T09:00:00.000Z",
        "share": {"orgId": ORG_ID, "access": share_access, "sharedAt": "2026-12-28T09:00:00.000Z", "updatedAt": "2026-12-28T09:00:00.000Z"},
        "access": {
            "relation": "shared", "orgRole": share_access, "canEdit": share_access == "editor",
            "canFork": True, "canShare": False, "canOperate": False,
        },
    }


def sample_strategy_detail(share_access: str = "editor") -> dict[str, Any]:
    return {**sample_strategy_summary(share_access), "head": sample_revision(), "requirements": [], "allowedModes": ["alerts", "paper"], "docs": None}


def sample_sweep() -> dict[str, Any]:
    return {
        "id": SWEEP_ID, "strategyId": STRATEGY_ID, "revision": 3, "definitionHash": HASH_B, "proposal": None,
        "status": "completed", "window": WINDOW,
        "config": {"initialCashCents": 100000, "seed": 0, "rankBy": "returnBps", "constraints": {"minFills": 1, "minCoverageCentiPct": 5000, "maxDrawdownCents": None}, "axes": [{"path": "/params/halfSpreadCents", "values": [2, 3]}]},
        "combinationCount": 2, "completedCount": 2, "sweepConfigHash": HASH_A,
        "inputRequirements": {"kind": "sweep-inputs/1", "window": WINDOW, "outcomes": [["venue-alpha", "m-1", "o-1"]], "kinds": ["book"], "feeds": [], "evidence": ["market"], "reader": "reader/2"},
        "inputRequirementsHash": HASH_B, "dataHash": HASH_C, "sweepResultHash": HASH_D,
        "versions": {"fillModel": "fill-model/1", "depthPolicy": "native-depth/2", "feeCode": [{"version": "native-cash/1", "from": "2026-12-24T00:00:00.000Z"}], "sides": []},
        "work": {"foldedRows": 40, "signalEvaluations": 0, "codeNodes": 0}, "feeScheduleHash": HASH_E,
        "assumptions": ["in_sample_selection"], "error": None, "createdAt": "2026-12-28T09:00:00.000Z",
        "startedAt": "2026-12-28T09:00:02.000Z", "deadlineAt": "2026-12-28T10:00:02.000Z", "endedAt": "2026-12-28T09:00:09.000Z",
    }


def sample_sweep_result(eligible: bool = True) -> dict[str, Any]:
    return {
        "index": 0 if eligible else 1, "rank": 1 if eligible else None, "eligible": eligible,
        "ineligibleReason": None if eligible else "MIN_FILLS",
        "overrides": [{"path": "/params/halfSpreadCents", "value": 2 if eligible else 3}],
        "definitionHash": HASH_B, "configHash": HASH_A, "consumedDataHash": HASH_C,
        "scheduleHash": HASH_D, "resultHash": HASH_E, "economicsHash": HASH_F,
        "summary": {"realizedPnlMicros": 0, "unrealizedPnlMicros": 200000, "feesMicros": 0, "maxDrawdownMicros": 200000, "coveragePct": 51.66},
        "fees": {"totalMicros": 0, "scheduleHash": HASH_E, "verifiedFills": 1 if eligible else 0, "estimatedFills": 0, "feeKnownFrom": "2026-12-26T00:00:00.000Z"},
        "gaps": {"count": 4, "coveragePct": 51.66, "eligibleMs": 600000, "coveredMs": 310000, "confirmedGapMs": 120000, "unknownMs": 170000, "windowsHash": HASH_A},
        "feedCoverage": [{"feed": "mover@1", "scopeKey": "m-1", "windowMs": 600000, "coveredMs": 600000, "coveragePct": 100.0, "gapCount": 0}],
        "work": {"foldedRows": 20, "signalEvaluations": 0, "codeNodes": 0},
    }


def sample_proposal(kind: str = "rules") -> dict[str, Any]:
    base: dict[str, Any] = {
        "id": PROPOSAL_ID, "status": "proposed", "strategyId": STRATEGY_ID, "baseRevision": 3,
        "baseDefinitionHash": HASH_A, "newAgent": None, "before": sample_definition(), "after": sample_definition(),
        "changes": [{"op": "set_param", "path": "/params/halfSpreadCents", "before": 2, "after": 3, "label": "Half spread", "unit": "cents"}],
        "explanation": "Adjusted halfSpreadCents.",
        "riskImpact": {"level": "neutral", "exposureCents": {"before": 2500, "after": 2500}, "lossCents": {"before": 1000, "after": 1000}, "modeChange": None, "notes": []},
        "expiresAt": "2026-12-28T09:30:00.000Z", "createdAt": "2026-12-28T09:00:00.000Z",
        "appliedStrategyId": None, "appliedRevision": None, "kind": "rules", "origin": "user",
        "proposalHash": HASH_E, "codeChange": None, "codeDiff": None, "codeCheck": None, "sweep": None,
    }
    if kind == "code":
        base.update({
            "kind": "code", "codeChange": "added", "codeDiff": "--- a/code\n+++ b/code\n",
            "codeCheck": {"language": "pfy-rule@1", "status": "valid", "sourceHash": HASH_B, "irHash": HASH_C, "rules": ["allowEntry"], "inputs": ["book.spreadMicros"], "nodeCount": 5},
            "changes": [{"op": "set_code", "path": "/code", "before": None, "after": {"sourceHash": HASH_B}, "label": "Code", "unit": None}],
        })
    elif kind == "sweep":
        base.update({"origin": "sweep", "sweep": {"id": SWEEP_ID, "index": 1}})
    return base


def sample_signal() -> dict[str, Any]:
    return {
        "seq": 0, "t": "2026-12-26T00:16:02.000Z", "conditionId": "calm",
        "subject": {"venue": "venue-alpha", "marketId": "m-1", "outcomeId": "o-1"},
        "feed": "mover@1", "field": "absChangeMicros", "test": {"op": "lte", "value": 30000},
        "state": "met", "reading": {"type": "number", "value": 10000},
        "asOf": "2026-12-26T00:15:58.120Z", "observedAt": "2026-12-26T00:15:58.120Z", "source": "book_tape",
    }


def sample_parity() -> dict[str, Any]:
    return {
        "runId": RUN_ID, "status": "equal",
        "segments": [{
            "segmentNo": 0, "engineVersion": "sim/2+adv/1", "firstStep": "2026-12-28T08:00:00.000Z",
            "lastStep": "2026-12-28T08:59:59.750Z", "stepCount": 14211,
            "recorded": {"inputs": HASH_A, "decisions": HASH_B, "signals": HASH_C},
            "replayed": {"decisions": HASH_B, "signals": HASH_C}, "verdict": "equal", "verifiedAt": "2026-12-28T09:00:00.000Z",
        }],
        "page": {"nextCursor": None, "limit": 50},
    }


@pytest.fixture(params=["sync", "async"])
def call(request: pytest.FixtureRequest) -> Call:
    def run_sync(handler: Handler, method: str, *args: Any, **kwargs: Any) -> Any:
        http = HttpClient(base_url="https://api.test", api_key="testkey", transport=httpx.MockTransport(handler), sleep=lambda ms: None)
        try:
            return getattr(AgentsV2Client(http), method)(*args, **kwargs)
        finally:
            http.close()

    def run_async(handler: Handler, method: str, *args: Any, **kwargs: Any) -> Any:
        async def main() -> Any:
            async def no_sleep(ms: int) -> None:
                return None

            http = AsyncHttpClient(base_url="https://api.test", api_key="testkey", transport=httpx.MockTransport(handler), sleep=no_sleep)
            try:
                return await getattr(AsyncAgentsV2Client(http), method)(*args, **kwargs)
            finally:
                await http.close()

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


def test_sync_and_async_clients_have_identical_public_surface() -> None:
    sync_m = {n: f for n, f in inspect.getmembers(AgentsV2Client, inspect.isfunction) if not n.startswith("_")}
    async_m = {n: f for n, f in inspect.getmembers(AsyncAgentsV2Client, inspect.isfunction) if not n.startswith("_")}
    assert set(sync_m) == set(async_m)
    for name, fn in sync_m.items():
        assert inspect.signature(fn) == inspect.signature(async_m[name]), name
        assert not inspect.iscoroutinefunction(fn) and inspect.iscoroutinefunction(async_m[name])


ENDPOINT_CASES: list[tuple[str, tuple[Any, ...], dict[str, Any], str, str, dict[str, str], Any, Callable[[], dict[str, Any]]]] = [
    ("get_capabilities", (), {}, "GET", "/schema", {}, None, sample_schema),
    ("get_schema", (), {}, "GET", "/schema", {}, None, sample_schema),
    (
        "create_sweep", (STRATEGY_ID,),
        {**IK, "revision": 3, "window": WINDOW_OFFSET, "axes": [{"path": "/params/halfSpreadCents", "from": 2, "to": 3, "step": 1}], "initial_cash_cents": 100000, "seed": 0, "rank_by": "returnBps", "constraints": {"minFills": 1, "minCoveragePct": 50}},
        "POST", f"/strategies/{STRATEGY_ID}/sweeps", {},
        {"revision": 3, "window": WINDOW_OFFSET, "axes": [{"path": "/params/halfSpreadCents", "from": 2, "to": 3, "step": 1}], "initialCashCents": 100000, "seed": 0, "rankBy": "returnBps", "constraints": {"minFills": 1, "minCoveragePct": 50}},
        lambda: {"sweep": sample_sweep()},
    ),
    (
        "create_sweep", (STRATEGY_ID,), {**IK, "revision": 3, "window": WINDOW, "proposal_id": PROPOSAL_ID},
        "POST", f"/strategies/{STRATEGY_ID}/sweeps", {}, {"revision": 3, "window": WINDOW, "proposalId": PROPOSAL_ID},
        lambda: {"sweep": sample_sweep()},
    ),
    ("get_sweep", (SWEEP_ID,), {}, "GET", f"/sweeps/{SWEEP_ID}", {}, None, lambda: {"sweep": sample_sweep()}),
    ("list_sweeps", (STRATEGY_ID,), {"limit": 25, "cursor": "cur_1"}, "GET", f"/strategies/{STRATEGY_ID}/sweeps", {"limit": "25", "cursor": "cur_1"}, None, lambda: {"sweeps": [sample_sweep()], "page": {"nextCursor": None, "limit": 25}}),
    ("cancel_sweep", (SWEEP_ID,), IK, "POST", f"/sweeps/{SWEEP_ID}/cancel", {}, None, lambda: {"sweep": sample_sweep()}),
    ("get_sweep_results", (SWEEP_ID,), {"sort": "rank", "limit": 10, "cursor": "c2"}, "GET", f"/sweeps/{SWEEP_ID}/results", {"sort": "rank", "limit": "10", "cursor": "c2"}, None, lambda: {"sweepId": SWEEP_ID, "sweepResultHash": HASH_D, "results": [sample_sweep_result(True), sample_sweep_result(False)], "page": {"nextCursor": None, "limit": 10}}),
    ("propose_sweep_result", (SWEEP_ID, 1), {**IK, "note": "winner"}, "POST", f"/sweeps/{SWEEP_ID}/results/1/proposal", {}, {"note": "winner"}, lambda: {"proposal": sample_proposal("sweep")}),
    ("create_proposal", (STRATEGY_ID,), {**IK, "base_revision": 3, "changes": [{"op": "set_param", "path": "/params/halfSpreadCents", "after": 3}], "note": "tighter"}, "POST", f"/strategies/{STRATEGY_ID}/proposals", {}, {"baseRevision": 3, "changes": [{"op": "set_param", "path": "/params/halfSpreadCents", "after": 3}], "note": "tighter"}, lambda: {"proposal": sample_proposal("rules")}),
    ("create_proposal", (STRATEGY_ID,), {**IK, "base_revision": 3, "code": {"source": "rule allowEntry(): bool { return true; }"}}, "POST", f"/strategies/{STRATEGY_ID}/proposals", {}, {"baseRevision": 3, "code": {"source": "rule allowEntry(): bool { return true; }"}}, lambda: {"proposal": sample_proposal("code")}),
    ("get_proposal", (PROPOSAL_ID,), {}, "GET", f"/proposals/{PROPOSAL_ID}", {}, None, lambda: {"proposal": sample_proposal()}),
    ("list_proposals", (STRATEGY_ID,), {"status": "proposed", "kind": "rules", "limit": 20, "cursor": "p1"}, "GET", f"/strategies/{STRATEGY_ID}/proposals", {"status": "proposed", "kind": "rules", "limit": "20", "cursor": "p1"}, None, lambda: {"proposals": [sample_proposal()], "page": {"nextCursor": None, "limit": 20}}),
    ("approve_proposal", (PROPOSAL_ID,), {**IK, "expected_parent_revision": 3, "base_definition_hash": HASH_A, "name": "Rev 4"}, "POST", f"/proposals/{PROPOSAL_ID}/apply", {}, {"expectedParentRevision": 3, "baseDefinitionHash": HASH_A, "name": "Rev 4"}, lambda: {"strategy": sample_strategy_detail(), "revision": sample_revision()}),
    ("apply_proposal", (PROPOSAL_ID,), {**IK, "expected_parent_revision": None, "name": "Template"}, "POST", f"/proposals/{PROPOSAL_ID}/apply", {}, {"expectedParentRevision": None, "name": "Template"}, lambda: {"strategy": sample_strategy_detail(), "revision": sample_revision()}),
    ("reject_proposal", (PROPOSAL_ID,), IK, "POST", f"/proposals/{PROPOSAL_ID}/reject", {}, None, lambda: {"proposal": sample_proposal()}),
    ("create_share", (STRATEGY_ID,), {**IK, "org_id": ORG_ID, "access": "viewer", "confirm": True}, "PUT", f"/strategies/{STRATEGY_ID}/share", {}, {"orgId": ORG_ID, "access": "viewer", "confirm": True}, lambda: {"strategy": sample_strategy_detail("viewer")}),
    ("update_share", (STRATEGY_ID,), {**IK, "org_id": ORG_ID, "access": "editor", "confirm": True}, "PUT", f"/strategies/{STRATEGY_ID}/share", {}, {"orgId": ORG_ID, "access": "editor", "confirm": True}, lambda: {"strategy": sample_strategy_detail("editor")}),
    ("share_strategy", (STRATEGY_ID,), {**IK, "org_id": ORG_ID, "access": "editor", "confirm": True}, "PUT", f"/strategies/{STRATEGY_ID}/share", {}, {"orgId": ORG_ID, "access": "editor", "confirm": True}, lambda: {"strategy": sample_strategy_detail("editor")}),
    ("list_shares", (ORG_ID,), {"limit": 15, "cursor": "s1"}, "GET", "/strategies", {"scope": "org", "orgId": ORG_ID, "limit": "15", "cursor": "s1"}, None, lambda: {"strategies": [sample_strategy_summary()], "page": {"nextCursor": None, "limit": 15}}),
    ("revoke_share", (STRATEGY_ID,), IK, "DELETE", f"/strategies/{STRATEGY_ID}/share", {}, None, lambda: {"unshared": True}),
    ("unshare_strategy", (STRATEGY_ID,), IK, "DELETE", f"/strategies/{STRATEGY_ID}/share", {}, None, lambda: {"unshared": True}),
    ("list_org_viewers", (ORG_ID,), {}, "GET", f"/orgs/{ORG_ID}/strategy-viewers", {}, None, lambda: {"viewers": [{"accountId": ACCOUNT_ID, "grantedAt": "2026-12-28T09:00:00.000Z"}]}),
    ("allow_org_viewer", (ORG_ID, ACCOUNT_ID), {**IK, "confirm": True}, "PUT", f"/orgs/{ORG_ID}/strategy-viewers/{ACCOUNT_ID}", {}, {"confirm": True}, lambda: {"changed": True}),
    ("remove_org_viewer", (ORG_ID, ACCOUNT_ID), IK, "DELETE", f"/orgs/{ORG_ID}/strategy-viewers/{ACCOUNT_ID}", {}, None, lambda: {"changed": True}),
    ("fork_strategy", (STRATEGY_ID,), {**IK, "revision": 3, "name": "Fork", "org_id": ORG_ID}, "POST", f"/strategies/{STRATEGY_ID}/fork", {}, {"revision": 3, "name": "Fork", "orgId": ORG_ID}, lambda: {"strategy": sample_strategy_detail()}),
    ("get_backtest_signals", (BACKTEST_ID,), {"limit": 5}, "GET", f"/backtests/{BACKTEST_ID}/signals", {"limit": "5"}, None, lambda: {"backtestId": BACKTEST_ID, "evidenceMode": "historical_research", "resultHash": HASH_A, "signalsHash": HASH_F, "truncated": False, "signals": [], "page": {"nextCursor": None, "limit": 5}}),
    ("get_run_signals", (RUN_ID,), {"limit": 10}, "GET", f"/runs/{RUN_ID}/signals", {"limit": "10"}, None, lambda: {"runId": RUN_ID, "asOfSeq": 412, "signals": [sample_signal()], "page": {"nextCursor": None, "limit": 10}}),
    ("get_run_parity", (RUN_ID,), {"limit": 10}, "GET", f"/runs/{RUN_ID}/parity", {"limit": "10"}, None, sample_parity),
]


@pytest.mark.parametrize("case", ENDPOINT_CASES, ids=[f"{i}-{c[0]}" for i, c in enumerate(ENDPOINT_CASES)])
def test_every_endpoint_serializes_headers_url_query_and_body(call: Call, case: Any) -> None:
    method, args, kwargs, verb, path, query, expected_body, factory = case
    seen: list[httpx.Request] = []
    expected_data = factory()
    assert call(recorder(seen, expected_data), method, *args, **kwargs) == expected_data
    (req,) = seen
    assert (req.method, req.url.path, dict(req.url.params)) == (verb, f"/v1/agents{path}", query)
    assert req.headers[AGENTS_V2_CONTRACT_HEADER] == AGENTS_V2_CONTRACT_VERSION
    if verb == "GET":
        assert IDEMPOTENCY_KEY_HEADER.lower() not in {k.lower() for k in req.headers.keys()}
    else:
        assert req.headers[IDEMPOTENCY_KEY_HEADER] == kwargs["idempotency_key"]
    assert (json.loads(req.content) if req.content else None) == expected_body


@pytest.mark.parametrize(
    "bad_id",
    ["", "   ", " lead", "trail ", "a/b", "a\\b", ".", "..", "a..b", "../x", "id?x=1", "id#f", "id%2f1", "id\x00", "id\n", "id\x7f", "id\t1", "x" * 129, None, 123, True],
)
def test_path_traversal_and_bad_ids_are_refused(call: Call, bad_id: Any) -> None:
    for err_obj in (
        refused(call, "get_sweep", bad_id),
        refused(call, "get_proposal", bad_id),
        refused(call, "list_shares", bad_id),
        refused(call, "allow_org_viewer", ORG_ID, bad_id, **IK, confirm=True),
    ):
        assert err_obj.code in ("INVALID_ID", "INVALID_PATH_SEGMENT")


def test_idempotency_key_strictly_forbidden_on_get_and_contract_locked() -> None:
    with pytest.raises(ValidationError) as c1:
        build_v2_headers("GET", idempotency_key="k-1")
    assert c1.value.code == "IDEMPOTENCY_KEY_FORBIDDEN_ON_GET"
    for hdr in ("Idempotency-Key", "idempotency-key", "IDEMPOTENCY-KEY"):
        with pytest.raises(ValidationError) as c2:
            build_v2_headers("GET", extra_headers={hdr: "k-1"})
        assert c2.value.code == "IDEMPOTENCY_KEY_FORBIDDEN_ON_GET"
    with pytest.raises(ValidationError) as c3:
        build_v2_headers("GET", extra_headers={AGENTS_V2_CONTRACT_HEADER: "agents-v1.2"})
    assert c3.value.code == "INVALID_CONTRACT_HEADER"

    seen: list[httpx.Request] = []
    http = HttpClient(base_url="https://api.test", api_key="testkey", transport=httpx.MockTransport(recorder(seen, {})))
    try:
        with pytest.raises(ValidationError) as c4:
            AgentsV2Client(http)._call("GET", "/v1/agents/schema", lambda d: {}, headers={"Idempotency-Key": "k-1"})
        assert c4.value.code == "IDEMPOTENCY_KEY_FORBIDDEN_ON_GET" and seen == []
    finally:
        http.close()


@pytest.mark.parametrize("bad_key", ["", "   ", " a", "a ", "a b", "a,b", "a\nb", "a\x00b", "x" * 201, "none", "NULL", "undefined", None, 42, True])
@pytest.mark.parametrize(
    ("method", "args", "kwargs"),
    [
        ("cancel_sweep", (SWEEP_ID,), {}), ("reject_proposal", (PROPOSAL_ID,), {}),
        ("revoke_share", (STRATEGY_ID,), {}), ("remove_org_viewer", (ORG_ID, ACCOUNT_ID), {}),
        ("fork_strategy", (STRATEGY_ID,), {}),
        ("create_share", (STRATEGY_ID,), {"org_id": ORG_ID, "access": "viewer", "confirm": True}),
        ("approve_proposal", (PROPOSAL_ID,), {"expected_parent_revision": 3, "base_definition_hash": HASH_A}),
    ],
)
def test_mutating_endpoints_require_valid_idempotency_key(call: Call, method: str, args: tuple[Any, ...], kwargs: dict[str, Any], bad_key: Any) -> None:
    assert refused(call, method, *args, idempotency_key=bad_key, **kwargs).code == "INVALID_IDEMPOTENCY_KEY"


@pytest.mark.parametrize("bad_limit", [True, False, 0, -1, 101, 1.0, float("nan"), float("inf"), "10"])
def test_bounded_pagination_limit_refuses_bad_values(call: Call, bad_limit: Any) -> None:
    assert refused(call, "list_sweeps", STRATEGY_ID, limit=bad_limit).code == "INVALID_INTEGER"


@pytest.mark.parametrize("bad_cursor", ["", "   ", "has space", "bad\ncursor", "x" * 513, 123, True])
def test_bounded_pagination_cursor_refuses_bad_values(call: Call, bad_cursor: Any) -> None:
    assert refused(call, "list_proposals", STRATEGY_ID, cursor=bad_cursor).code == "INVALID_CURSOR"


@pytest.mark.parametrize(
    ("bad_kwargs", "expected_code"),
    [
        ({"revision": True, "window": WINDOW, "proposal_id": PROPOSAL_ID}, "INVALID_INTEGER"),
        ({"revision": 0, "window": WINDOW, "proposal_id": PROPOSAL_ID}, "INVALID_INTEGER"),
        ({"revision": 1.0, "window": WINDOW, "proposal_id": PROPOSAL_ID}, "INVALID_INTEGER"),
        ({"revision": 1, "window": {"since": "2026-12-26", "until": "2026-12-27T00:00:00Z"}, "proposal_id": PROPOSAL_ID}, "INVALID_TIMESTAMP"),
        ({"revision": 1, "window": {"since": "2026-12-26 00:00:00Z", "until": "2026-12-27T00:00:00Z"}, "proposal_id": PROPOSAL_ID}, "INVALID_TIMESTAMP"),
        ({"revision": 1, "window": {"since": "2026-12-26T00:00:00.1234Z", "until": "2026-12-27T00:00:00Z"}, "proposal_id": PROPOSAL_ID}, "INVALID_TIMESTAMP"),
        ({"revision": 1, "window": {"since": "2026-12-26T00:10:00Z", "until": "2026-12-26T00:10:00Z"}, "proposal_id": PROPOSAL_ID}, "BACKTEST_WINDOW_INVALID"),
        ({"revision": 1, "window": WINDOW}, "SWEEP_GRID_INVALID"),
        ({"revision": 1, "window": WINDOW, "axes": [{"path": "/params/a", "values": [1]}], "proposal_id": PROPOSAL_ID}, "SWEEP_GRID_INVALID"),
        ({"revision": 1, "window": WINDOW, "axes": []}, "SWEEP_GRID_INVALID"),
        ({"revision": 1, "window": WINDOW, "axes": [{"path": f"/params/p{i}", "values": [1]} for i in range(5)]}, "SWEEP_GRID_INVALID"),
        ({"revision": 1, "window": WINDOW, "axes": [{"path": "/params/a", "values": [1]}, {"path": "/params/a", "values": [2]}]}, "SWEEP_GRID_INVALID"),
        ({"revision": 1, "window": WINDOW, "axes": [{"path": "/params/a", "values": [True]}]}, "INVALID_INTEGER"),
        ({"revision": 1, "window": WINDOW, "axes": [{"path": "/params/a", "values": [2.5]}]}, "INVALID_INTEGER"),
        ({"revision": 1, "window": WINDOW, "axes": [{"path": "/params/a", "values": [float("nan")]}]}, "INVALID_INTEGER"),
        ({"revision": 1, "window": WINDOW, "axes": [{"path": "/params/a", "values": [float("inf")]}]}, "INVALID_INTEGER"),
        ({"revision": 1, "window": WINDOW, "axes": [{"path": "/params/a", "values": [1, 1]}]}, "SWEEP_GRID_INVALID"),
        ({"revision": 1, "window": WINDOW, "axes": [{"path": "/params/a", "values": list(range(21))}]}, "SWEEP_GRID_INVALID"),
        ({"revision": 1, "window": WINDOW, "axes": [{"path": "/params/a", "from": 0, "to": 10**12, "step": 1}]}, "SWEEP_GRID_INVALID"),
        ({"revision": 1, "window": WINDOW, "axes": [{"path": "/params/a", "from": 1, "to": 4, "step": 2}]}, "SWEEP_GRID_INVALID"),
        ({"revision": 1, "window": WINDOW, "axes": [{"path": "/params/a", "from": 5, "to": 1, "step": 1}]}, "SWEEP_GRID_INVALID"),
        ({"revision": 1, "window": WINDOW, "axes": [{"path": "/params/a", "from": 1, "to": 5, "step": True}]}, "INVALID_INTEGER"),
        ({"revision": 1, "window": WINDOW, "axes": [{"path": "/params/a", "values": list(range(20))}, {"path": "/params/b", "values": list(range(20))}, {"path": "/params/c", "values": [1, 2]}]}, "SWEEP_TOO_LARGE"),
        ({"revision": 1, "window": WINDOW, "proposal_id": PROPOSAL_ID, "seed": True}, "INVALID_INTEGER"),
        ({"revision": 1, "window": WINDOW, "proposal_id": PROPOSAL_ID, "seed": MAX_SAFE_INT + 1}, "INVALID_INTEGER"),
        ({"revision": 1, "window": WINDOW, "proposal_id": PROPOSAL_ID, "initial_cash_cents": 99}, "INVALID_INTEGER"),
        ({"revision": 1, "window": WINDOW, "proposal_id": PROPOSAL_ID, "constraints": {"minFills": None}}, "INVALID_INTEGER"),
        ({"revision": 1, "window": WINDOW, "proposal_id": PROPOSAL_ID, "constraints": {"minFills": False}}, "INVALID_INTEGER"),
    ],
)
def test_create_sweep_adversarial_inputs_rejected(call: Call, bad_kwargs: dict[str, Any], expected_code: str) -> None:
    assert refused(call, "create_sweep", STRATEGY_ID, **IK, **bad_kwargs).code == expected_code


def test_finite_json_guard_rejects_nan_infinity_decimal_and_cycles() -> None:
    for bad in (float("nan"), float("inf"), float("-inf"), Decimal("NaN"), Decimal("Infinity")):
        with pytest.raises(ValidationError) as caught:
            validate_finite_json({"nested": [bad]})
        assert caught.value.code == "INVALID_NUMBER"
    cyclic: dict[str, Any] = {}
    cyclic["self"] = cyclic
    with pytest.raises(ValidationError) as c_cyc:
        validate_finite_json(cyclic)
    assert c_cyc.value.code == "INVALID_BODY_PARAM"


def test_proposal_approval_and_sharing_guards(call: Call) -> None:
    assert refused(call, "create_proposal", STRATEGY_ID, **IK, base_revision=1).code == "INVALID_BODY_PARAM"
    assert refused(call, "create_proposal", STRATEGY_ID, **IK, base_revision=1, changes=[{"op": "set_param", "path": "/params/x", "after": True}]).code == "INVALID_INTEGER"
    assert refused(call, "create_proposal", STRATEGY_ID, **IK, base_revision=1, changes=[{"op": "put_condition", "after": {"value": float("nan")}}]).code == "INVALID_NUMBER"
    assert refused(call, "create_proposal", STRATEGY_ID, **IK, base_revision=1, code={"remove": 1}).code == "INVALID_BODY_PARAM"
    assert refused(call, "propose_sweep_result", SWEEP_ID, True, **IK).code == "INVALID_INTEGER"
    assert refused(call, "propose_sweep_result", SWEEP_ID, 500, **IK).code == "INVALID_INTEGER"
    for bad_rev in (None, 0, -1, True, False, 1.0, "3"):
        assert refused(call, "approve_proposal", PROPOSAL_ID, **IK, expected_parent_revision=bad_rev, base_definition_hash=HASH_A).code == "INVALID_INTEGER"
    for bad_hash in (None, "", "abc", HASH_A.upper(), "g" * 64, HASH_A + "0", 123):
        assert refused(call, "approve_proposal", PROPOSAL_ID, **IK, expected_parent_revision=3, base_definition_hash=bad_hash).code == "INVALID_HASH"
    for bad_confirm in (False, None, 1, "true"):
        assert refused(call, "create_share", STRATEGY_ID, **IK, org_id=ORG_ID, access="viewer", confirm=bad_confirm).code == "CONFIRMATION_REQUIRED"
    assert refused(call, "create_share", STRATEGY_ID, **IK, org_id=ORG_ID, access="admin", confirm=True).code == "INVALID_BODY_PARAM"


@pytest.mark.parametrize("field", ["source", "patch"])
@pytest.mark.parametrize("bad_val", [None, 123, True, False, [], {}, "", "x\x00y"])
def test_proposal_code_source_and_patch_reject_none_and_non_strings(call: Call, field: str, bad_val: Any) -> None:
    assert refused(call, "create_proposal", STRATEGY_ID, **IK, base_revision=1, code={field: bad_val}).code == "INVALID_BODY_PARAM"


@pytest.mark.parametrize("op", ["set_mode", "set_match"])
@pytest.mark.parametrize("bad_after", [["alerts"], {"mode": "alerts"}, None, 1, True, "", "invalid"])
def test_rule_change_set_mode_and_set_match_reject_unhashable_and_non_str(call: Call, op: str, bad_after: Any) -> None:
    assert refused(call, "create_proposal", STRATEGY_ID, **IK, base_revision=1, changes=[{"op": op, "after": bad_after}]).code == "INVALID_BODY_PARAM"


@pytest.mark.parametrize(
    "bad_ts",
    [
        "2026-12-26T00:00:00+00:60",
        "2026-12-26T00:00:00-00:60",
        "2026-12-26T00:00:00+00:99",
        "2026-12-26T00:00:00+24:00",
        "2026-12-26T00:00:00-24:00",
        "2026-12-26T00:00:00+25:00",
        "2026-12-26T00:00:00.123+01:60",
    ],
)
def test_rfc3339_rejects_overflowing_timezone_offsets(call: Call, bad_ts: str) -> None:
    with pytest.raises(ValidationError) as caught:
        validate_rfc3339(bad_ts, "window.since")
    assert caught.value.code == "INVALID_TIMESTAMP"
    assert refused(
        call, "create_sweep", STRATEGY_ID, **IK, revision=1,
        window={"since": bad_ts, "until": "2026-12-27T00:00:00Z"}, proposal_id=PROPOSAL_ID,
    ).code == "INVALID_TIMESTAMP"


@pytest.mark.parametrize(
    "valid_ts",
    [
        "2026-12-26T00:00:00Z",
        "2026-12-26T00:00:00+00:00",
        "2026-12-26T00:00:00-00:00",
        "2026-12-26T00:00:00+23:59",
        "2026-12-26T00:00:00-23:59",
        "2026-12-26T00:00:00.5+05:30",
    ],
)
def test_rfc3339_accepts_strict_iso8601_offsets(valid_ts: str) -> None:
    assert validate_rfc3339(valid_ts, "ts").tzinfo is not None


def test_create_share_fixture_alignment_and_unexpected_escalation(call: Call) -> None:
    detail = sample_strategy_detail("viewer")
    assert detail["headRevision"] == detail["head"]["revision"]
    assert detail["share"]["access"] == "viewer" and detail["access"]["canEdit"] is False

    seen: list[httpx.Request] = []
    escalated = sample_strategy_detail("editor")
    result = call(recorder(seen, {"strategy": escalated}), "create_share", STRATEGY_ID, **IK, org_id=ORG_ID, access="viewer", confirm=True)
    assert json.loads(seen[0].content)["access"] == "viewer"
    assert result["strategy"]["share"]["access"] == "editor"

    invalid_role = copy.deepcopy(escalated)
    invalid_role["share"]["access"] = "admin"
    with pytest.raises(NetworkError) as caught:
        call(lambda _r: ok({"strategy": invalid_role}), "create_share", STRATEGY_ID, **IK, org_id=ORG_ID, access="viewer", confirm=True)
    assert caught.value.code == "INVALID_RESPONSE"


@pytest.mark.parametrize("field", ["exposureCents", "lossCents"])
@pytest.mark.parametrize("bad_top", [None, True, False, "2500", 2500, -1, float("nan"), float("inf"), [], {}])
def test_proposal_risk_top_level_cents_rejects_invalid_values(field: str, bad_top: Any) -> None:
    prop = copy.deepcopy(sample_proposal())
    prop["riskImpact"][field] = bad_top
    with pytest.raises(NetworkError) as caught:
        parse_proposal_response({"proposal": prop})
    assert caught.value.code == "INVALID_RESPONSE"


@pytest.mark.parametrize("field", ["exposureCents", "lossCents"])
@pytest.mark.parametrize("side", ["before", "after"])
@pytest.mark.parametrize("bad_num", [True, False, "2500", float("nan"), float("inf"), float("-inf"), -1, -0.01, [], {}])
def test_proposal_risk_cents_endpoints_reject_invalid_numbers(field: str, side: str, bad_num: Any) -> None:
    prop = copy.deepcopy(sample_proposal())
    prop["riskImpact"][field][side] = bad_num
    with pytest.raises(NetworkError) as caught:
        parse_proposal_response({"proposal": prop})
    assert caught.value.code == "INVALID_RESPONSE"


def test_proposal_risk_accepts_zero_float_and_nullable_template_bounds() -> None:
    prop = copy.deepcopy(sample_proposal())
    prop["riskImpact"]["exposureCents"] = {"before": None, "after": 0}
    prop["riskImpact"]["lossCents"] = {"before": 0.0, "after": None}
    prop["riskImpact"]["modeChange"] = {"before": "alerts", "after": "paper"}
    prop["riskImpact"]["notes"] = ["Paper mode uses simulated money."]
    assert parse_proposal_response({"proposal": prop})["proposal"]["riskImpact"]["exposureCents"]["after"] == 0


def test_malformed_http_and_parser_responses_are_rejected(call: Call) -> None:
    for bad_data in ({}, {"sweep": None}, {"sweep": "not-an-object"}, []):
        with pytest.raises(NetworkError) as caught:
            call(lambda _r: ok(bad_data), "get_sweep", SWEEP_ID)
        assert caught.value.code == "INVALID_RESPONSE"

    bad_sweep = {**sample_sweep(), "revision": True}
    with pytest.raises(NetworkError) as c_bool:
        call(lambda _r: ok({"sweep": bad_sweep}), "get_sweep", SWEEP_ID)
    assert c_bool.value.code == "INVALID_RESPONSE"

    with pytest.raises(NetworkError):
        parse_sweep_response({"sweep": {**sample_sweep(), "completedCount": 99}})
    with pytest.raises(NetworkError):
        parse_sweep_results_response({"sweepId": SWEEP_ID, "sweepResultHash": HASH_D, "results": [{**sample_sweep_result(True), "rank": None}], "page": {"nextCursor": None, "limit": 10}})
    nan_res = copy.deepcopy(sample_sweep_result(True))
    nan_res["gaps"]["coveragePct"] = float("nan")
    with pytest.raises(NetworkError):
        parse_sweep_results_response({"sweepId": SWEEP_ID, "sweepResultHash": HASH_D, "results": [nan_res], "page": {"nextCursor": None, "limit": 10}})
    inf_res = copy.deepcopy(sample_sweep_result(True))
    inf_res["feedCoverage"][0]["coveragePct"] = float("inf")
    with pytest.raises(NetworkError):
        parse_sweep_results_response({"sweepId": SWEEP_ID, "sweepResultHash": HASH_D, "results": [inf_res], "page": {"nextCursor": None, "limit": 10}})

    bad_code_prop = copy.deepcopy(sample_proposal("code"))
    bad_code_prop["changes"].append({"op": "set_param", "path": "/params/x", "before": 1, "after": 2, "label": "x", "unit": None})
    with pytest.raises(NetworkError):
        parse_proposal_response({"proposal": bad_code_prop})
    with pytest.raises(NetworkError):
        parse_proposal_response({"proposal": {**sample_proposal("code"), "origin": "sweep"}})
    with pytest.raises(NetworkError):
        call(lambda _r: ok({"unshared": 1}), "revoke_share", STRATEGY_ID, **IK)


@pytest.mark.parametrize(
    ("status", "code", "retryable", "cls"),
    [
        (400, "SWEEP_GRID_INVALID", False, ValidationError), (400, "SWEEP_TOO_LARGE", False, ValidationError),
        (400, "CODE_REJECTED", False, ValidationError), (402, "PLAN_REQUIRED", False, PlanRequiredError),
        (403, "ORG_ACCESS_DENIED", False, ScopeError), (404, "SWEEP_NOT_FOUND", False, NotFoundError),
        (406, "SCHEMA_VERSION_NOT_ACCEPTED", False, PredictefyError), (409, "SWEEP_COMPARES_PROPOSAL", False, PredictefyError),
        (410, "PROPOSAL_EXPIRED", False, PredictefyError), (422, "IDEMPOTENCY_KEY_REUSED", False, PredictefyError),
        (503, "RUNNER_UNAVAILABLE", True, ServerError),
    ],
)
def test_v2_error_codes_preserve_class_and_metadata(call: Call, status: int, code: str, retryable: bool, cls: type[PredictefyError]) -> None:
    with pytest.raises(PredictefyError) as caught:
        call(lambda _r: err(status, code, retryable=retryable), "get_sweep", SWEEP_ID)
    assert type(caught.value) is cls
    assert (caught.value.status, caught.value.code, caught.value.retryable) == (status, code, retryable)
