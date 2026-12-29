"""Exercise TA1, TA1L and TA2 on one SDK transport, including retries across contract changes."""

from __future__ import annotations

import asyncio
import json
from copy import deepcopy
from typing import Any, Callable

import httpx
import pytest
import test_agents as ta1
import test_agents_live as live
import test_agents_v2 as v2
from helpers import err, ok

from predictefy import (
    AsyncPredictefyClient,
    NetworkError,
    NotFoundError,
    Predictefy,
    PredictefyError,
    RateLimitError,
    ScopeError,
    ServerError,
    ValidationError,
)
from predictefy.agents_live import AgentsLiveClient, AsyncAgentsLiveClient
from predictefy.agents_v2 import AgentsV2Client, AsyncAgentsV2Client


class Session:
    """Every call must reach the mock exactly once, including caller-initiated replays."""

    def __init__(self, asynchronous: bool, identity: str = "owner"):
        self.reply: Callable[[httpx.Request], httpx.Response] | None = None
        transport = httpx.MockTransport(self.respond)
        options = dict(api_key=identity, base_url="https://api.test", transport=transport)
        self.identity = identity
        self.loop = asyncio.new_event_loop() if asynchronous else None
        if asynchronous:
            self.client = AsyncPredictefyClient(**options)
            self.live = AsyncAgentsLiveClient(self.client._http)
            self.v2 = AsyncAgentsV2Client(self.client._http)
        else:
            self.client = Predictefy(**options)
            self.live = AgentsLiveClient(self.client._http)
            self.v2 = AgentsV2Client(self.client._http)
        self.legacy = self.client.agents
        self.contracts = {self.legacy: [], self.live: ["agents-v1.3"], self.v2: ["agents-v2"]}

    def respond(self, request: httpx.Request) -> httpx.Response:
        assert self.reply is not None, f"Unexpected request: {request.method} {request.url.path}"
        reply, self.reply = self.reply, None
        return reply(request)

    def invoke(self, method: Callable, *args: Any, **kwargs: Any) -> Any:
        result = method(*args, **kwargs)
        return self.loop.run_until_complete(result) if self.loop else result

    def check(self, method, verb, path, data, *args, key=None, body=None, query=None, **kwargs):
        expected = deepcopy(body)

        def reply(request):
            assert (request.method, request.url.path) == (verb, "/v1/agents" + path)
            assert sorted(request.url.params.multi_items()) == sorted((query or {}).items())
            assert request.headers.get_list("Authorization") == [f"Bearer {self.identity}"]
            assert request.headers.get_list("X-Predictefy-Agents-Contract") == self.contracts[method.__self__]
            assert request.headers.get_list("Idempotency-Key") == ([] if key is None else [key])
            if expected is None:
                assert request.content == b""
            else:
                assert live.same_json(json.loads(request.content), expected)
            return data if isinstance(data, httpx.Response) else ok(data)

        self.reply = reply
        if key is not None:
            kwargs["idempotency_key"] = key
        try:
            result = self.invoke(method, *args, **kwargs)
        finally:
            assert self.reply is None, f"{method.__name__} skipped the request"
        assert live.same_json(result, data)
        return result

    def close(self):
        try:
            self.invoke(self.client.close)
        finally:
            if self.loop:
                self.loop.close()


@pytest.fixture(params=["sync", "async"])
def api(request):
    session = Session(request.param == "async")
    request.addfinalizer(session.close)
    return session


@pytest.fixture
def viewer(request, api):
    session = Session(api.loop is not None, "viewer")
    request.addfinalizer(session.close)
    return session


def assert_error(error, status, code, cls, retryable=False):
    assert type(error) is cls
    assert (error.status, error.code) == (status, code)
    assert error.retryable is retryable


STRATEGY = f"/strategies/{live.STRATEGY_ID}"
RUN = f"/runs/{live.RUN_ID}"
SETTINGS = {"caps": live.VALID_CAPS, "legPolicy": live.SINGLE_POLICY, "bindings": [live.BINDING_ID]}
CONFIRM = "START_LIVE_TRADING"


def start(api, data):
    body = {
        "revision": 3, "mode": "live", "readinessId": live.READINESS_ID, "confirm": True,
        "live": {**SETTINGS, "confirmLive": CONFIRM},
    }
    return api.check(
        api.live.start_live_run, "POST", STRATEGY + "/runs", data, live.STRATEGY_ID,
        key="Start:3+live", body=body, revision=3, readiness_id=live.READINESS_ID,
        confirm_live=CONFIRM, caps=live.VALID_CAPS, leg_policy=live.SINGLE_POLICY, bindings=[live.BINDING_ID],
    )


def test_live_consent_binding_readiness_and_start_replay(api):
    acceptance = "I_ACCEPT_LIVE_TRADING_RISK"
    consent = {"termsVersion": "v1", "termsHash": live.TERMS_HASH, "acknowledge": acceptance}
    api.check(
        api.live.record_live_consent, "POST", "/live/consents",
        {"consent": {"termsVersion": "v1", "acceptedAt": v2.WINDOW["since"]}},
        key="consent-1", body=consent, terms_version="v1", terms_hash=live.TERMS_HASH, acknowledge=acceptance,
    )
    binding = {"lane": "core_execution", "venue": "venue-alpha"}
    api.check(
        api.live.create_live_binding, "POST", "/live/bindings", {"binding": {**binding, "id": live.BINDING_ID}},
        key="bind-1", body={**binding, "credentialId": live.CRED_ID}, credential_id=live.CRED_ID, **binding,
    )
    api.check(
        api.live.check_live_readiness, "POST", "/readiness",
        {"readiness": {"id": live.READINESS_ID, "passed": True, "checks": []}},
        key="ready-1", body={"strategyId": live.STRATEGY_ID, "revision": 3, "mode": "live", "live": SETTINGS},
        strategy_id=live.STRATEGY_ID, revision=3, caps=live.VALID_CAPS,
        leg_policy=live.SINGLE_POLICY, bindings=[live.BINDING_ID],
    )
    started = {"run": {"id": live.RUN_ID, "mode": "live", "status": "starting"}}
    start(api, started)
    start(api, started)
    api.check(
        api.live.revoke_live_binding, "DELETE", f"/live/bindings/{live.BINDING_ID}",
        {"revoked": True}, live.BINDING_ID, key="revoke-1",
    )


@pytest.mark.parametrize(
    "status,code,cls,retryable",
    [
        (400, "LIVE_CAPS_REQUIRED", ValidationError, False),
        (403, "ORG_ACCESS_DENIED", ScopeError, False),
        (403, "ORG_KEY_NOT_ALLOWED", ScopeError, False),
        (403, "LIVE_EXECUTION_DISABLED", ScopeError, False),
        (409, "KILL_SWITCH_ACTIVE", PredictefyError, False),
        (409, "IDEMPOTENCY_IN_FLIGHT", PredictefyError, True),
        (422, "IDEMPOTENCY_KEY_REUSED", PredictefyError, False),
        (422, "FEE_UNVERIFIED", PredictefyError, False),
        (422, "LIVE_CAPS_EXCEEDED", PredictefyError, False),
        (429, "RATE_LIMITED", RateLimitError, True),
        (503, "LIVE_EXECUTOR_UNAVAILABLE", ServerError, True),
    ],
)
def test_live_start_classifies_refusals_without_automatic_retry(api, status, code, cls, retryable):
    with pytest.raises(PredictefyError) as caught:
        start(api, err(status, code, retryable=retryable))
    assert_error(caught.value, status, code, cls, retryable)


def test_live_kill_replay_reconciliation_and_blocked_restart(api):
    killed = live._kill_payload()
    for _ in range(2):
        api.check(
            api.live.kill_live_run, "POST", RUN + "/kill", killed, live.RUN_ID,
            key="Kill:1!", body={"confirm": True, "reason": "stop"}, confirm=True, reason="stop",
        )
    state = {**live.SAMPLE_RECONCILIATION["live"], "haltReason": "KILL_SWITCH"}
    result = api.check(api.live.get_live_reconciliation, "GET", RUN + "/live", {"live": state}, live.RUN_ID)
    assert result["live"]["liveCancelSummary"] == killed["liveCancelSummary"]
    assert result["live"]["positionsFinal"] is False
    with pytest.raises(PredictefyError) as caught:
        start(api, err(409, "KILL_SWITCH_ACTIVE"))
    assert_error(caught.value, 409, "KILL_SWITCH_ACTIVE", PredictefyError)


def test_live_kill_rejects_inconsistent_receipt_and_conceals_foreign_run(api):
    broken = live._kill_payload(summary={**live.VALID_CANCEL_SUMMARY, "total": 0})
    with pytest.raises(NetworkError) as caught:
        api.check(
            api.live.kill_live_run, "POST", RUN + "/kill", broken, live.RUN_ID,
            key="kill-2", body={"confirm": True}, confirm=True,
        )
    assert caught.value.code == "INVALID_RESPONSE"
    with pytest.raises(NotFoundError) as hidden:
        api.check(api.live.get_live_reconciliation, "GET", RUN + "/live", err(404, "RUN_NOT_FOUND"), live.RUN_ID)
    assert_error(hidden.value, 404, "RUN_NOT_FOUND", NotFoundError)


@pytest.mark.parametrize("key", [None, "", " stop", "stop,stop", "x" * 201])
def test_invalid_keys_never_reach_transport(api, key):
    for method, args, options in [
        (api.live.kill_live_run, (live.RUN_ID,), {"confirm": True}),
        (api.v2.cancel_sweep, (v2.SWEEP_ID,), {}),
        (api.legacy.engage_kill_switch, (), {"scope": "account", "confirm": True}),
    ]:
        with pytest.raises(ValidationError) as caught:
            api.invoke(method, *args, idempotency_key=key, **options)
        assert caught.value.code == "INVALID_IDEMPOTENCY_KEY"
        assert caught.value.retryable is False


@pytest.mark.parametrize("bad", [None, False, 1, "true"])
def test_kill_requires_explicit_confirmation(api, bad):
    for method in (api.live.kill_live_run, api.legacy.kill_run):
        with pytest.raises(ValidationError) as caught:
            api.invoke(method, live.RUN_ID, idempotency_key="kill", confirm=bad)
        assert caught.value.code == "CONFIRMATION_REQUIRED"


@pytest.mark.parametrize("amount", [None, True, float("inf"), "100.000001"])
def test_live_readiness_rejects_invalid_or_over_exposure_order_cap(api, amount):
    with pytest.raises(ValidationError) as caught:
        api.invoke(
            api.live.check_live_readiness, idempotency_key="ready", strategy_id=live.STRATEGY_ID,
            revision=3, caps={**live.VALID_CAPS, "maxOrderUsd": amount},
            leg_policy=live.SINGLE_POLICY, bindings=[live.BINDING_ID],
        )
    assert_error(caught.value, 400, "LIVE_CAPS_REQUIRED", ValidationError)


V2_STRATEGY = f"/strategies/{v2.STRATEGY_ID}"
SWEEP = f"/sweeps/{v2.SWEEP_ID}"
PROPOSAL = f"/proposals/{v2.PROPOSAL_ID}"
AXES = [
    {"path": "/params/halfSpreadCents", "values": [1, 2, 3, 4, 5]},
    {"path": "/advanced/safety/maxSpreadCents", "from": 1, "to": 10, "step": 1},
    {"path": "/advanced/risk/maxOrdersPerMinute", "from": 1, "to": 10, "step": 1},
]


def test_sweep_at_combination_limit_create_read_cancel(api):
    sweep = v2.sample_sweep()
    sweep.update(status="queued", combinationCount=500, completedCount=0, startedAt=None,
                 endedAt=None, deadlineAt=None, dataHash=None, sweepResultHash=None)
    sweep["config"]["axes"] = [
        AXES[0], *[{"path": axis["path"], "values": list(range(1, 11))} for axis in AXES[1:]]
    ]
    constraints = {"minFills": 1, "minCoveragePct": 50}
    body = {
        "revision": 3, "axes": AXES, "window": v2.WINDOW, "seed": 0,
        "initialCashCents": 100000, "rankBy": "returnBps", "constraints": constraints,
    }
    api.check(
        api.v2.create_sweep, "POST", V2_STRATEGY + "/sweeps", {"sweep": sweep}, v2.STRATEGY_ID,
        key="grid-1", body=body, revision=3, axes=AXES, window=v2.WINDOW, seed=0,
        initial_cash_cents=100000, rank_by="returnBps", constraints=constraints,
    )
    api.check(api.v2.get_sweep, "GET", SWEEP, {"sweep": sweep}, v2.SWEEP_ID)
    canceled = {**sweep, "status": "canceled", "endedAt": sweep["createdAt"]}
    api.check(api.v2.cancel_sweep, "POST", SWEEP + "/cancel", {"sweep": canceled}, v2.SWEEP_ID, key="cancel-1")


@pytest.mark.parametrize(
    "axis,code",
    [
        ({**AXES[0], "values": [1, 2, 3, 4, 5, 6]}, "SWEEP_TOO_LARGE"),
        ({**AXES[0], "values": [1, None, 3]}, "INVALID_INTEGER"),
        ({**AXES[0], "values": [float("inf")]}, "INVALID_INTEGER"),
        ({**AXES[0], "values": [True]}, "INVALID_INTEGER"),
    ],
)
def test_sweep_rejected_before_transport(api, axis, code):
    with pytest.raises(ValidationError) as caught:
        api.invoke(
            api.v2.create_sweep, v2.STRATEGY_ID, idempotency_key="grid-2",
            revision=3, window=v2.WINDOW, axes=[axis, *AXES[1:]],
        )
    assert caught.value.code == code


def test_v2_reusing_a_sweep_key_with_a_different_body_is_not_retryable(api):
    def create(seed, reply):
        return api.check(
            api.v2.create_sweep, "POST", V2_STRATEGY + "/sweeps", reply, v2.STRATEGY_ID,
            key="seed-1", revision=3, window=v2.WINDOW, axes=AXES[:1], seed=seed,
            body={"revision": 3, "window": v2.WINDOW, "axes": AXES[:1], "seed": seed},
        )

    sweep = v2.sample_sweep()
    sweep["config"]["axes"] = AXES[:1]
    sweep.update(combinationCount=5, completedCount=5)
    create(0, {"sweep": sweep})
    with pytest.raises(PredictefyError) as caught:
        create(1, err(422, "IDEMPOTENCY_KEY_REUSED"))
    assert_error(caught.value, 422, "IDEMPOTENCY_KEY_REUSED", PredictefyError)


CONDITION = {
    "id": "calm", "feed": "mover@1", "field": "absChangeMicros", "windowMinutes": 15, "op": "lte", "value": 30000,
}
ADVANCED = {
    "strategy": {"cooldownMs": 5000},
    "capital": {"reserveCashCents": 5000},
    "risk": {"maxOrdersPerMinute": 10},
    "signals": {"match": "all", "conditions": [CONDITION]},
    "exits": {"takeProfitCents": 4},
    "exec": {"quoteRefreshMs": 2000},
    "safety": {"maxSpreadCents": 8},
}


@pytest.mark.parametrize("kind", ["rules", "code"])
def test_proposal_is_preview_only_until_explicit_pinned_apply(api, kind):
    proposal = v2.sample_proposal(kind)
    proposal["after"]["advanced"] = ADVANCED
    if kind == "rules":
        changes = [
            {"op": "set_advanced", "path": f"/advanced/{category}/{field}", "after": value}
            for category, settings in ADVANCED.items() if category != "signals"
            for field, value in settings.items()
        ]
        changes.append({"op": "put_condition", "after": CONDITION})
        payload = {"changes": changes}
        proposal["changes"] = [
            {**change, "before": None, "label": "Setting", "unit": None,
             "path": change.get("path", "/advanced/signals/conditions/calm")}
            for change in changes
        ]
    else:
        source = "rule allowEntry(): bool { return book.spreadMicros <= 20000; }"
        payload = {"code": {"source": source}}
        proposal["before"]["advanced"] = ADVANCED
        proposal["after"]["code"] = {"language": "pfy-rule@1", "source": source}
        proposal["codeDiff"] += f"@@ -0,0 +1 @@\n+{source}\n"

    api.check(
        api.v2.create_proposal, "POST", V2_STRATEGY + "/proposals", {"proposal": proposal}, v2.STRATEGY_ID,
        key="preview-1", body={"baseRevision": 3, **payload}, base_revision=3, **payload,
    )
    review = api.check(api.v2.get_proposal, "GET", PROPOSAL, {"proposal": proposal}, v2.PROPOSAL_ID)["proposal"]
    assert review["status"] == "proposed" and review["appliedRevision"] is None
    assert review["after"]["schemaVersion"] == 2
    assert review["after"]["advanced"] == ADVANCED
    assert (review["codeDiff"] is not None) == (kind == "code")

    with pytest.raises(ValidationError) as missing_pin:
        api.invoke(
            api.v2.approve_proposal, review["id"], idempotency_key="apply-1",
            expected_parent_revision=3, base_definition_hash="",
        )
    assert missing_pin.value.code == "INVALID_HASH"

    detail = v2.sample_strategy_detail()
    detail["head"].update(definition=review["after"], definitionHash=v2.HASH_D)
    applied = api.check(
        api.v2.apply_proposal, "POST", PROPOSAL + "/apply",
        {"strategy": detail, "revision": detail["head"]}, review["id"], key="apply-1",
        body={"expectedParentRevision": 3, "baseDefinitionHash": v2.HASH_A},
        expected_parent_revision=review["baseRevision"], base_definition_hash=review["baseDefinitionHash"],
    )
    assert applied["revision"]["parentRevision"] == 3
    assert applied["revision"]["revision"] == 4


@pytest.mark.parametrize(
    "feed,field,source",
    [
        ("spread@1", "spreadMicros", "book_tape"),
        ("mover@1", "absChangeMicros", "book_tape"),
        ("volume_spike@1", "windowVolumeMicros", "trade_tape"),
        ("event_meta@1", "minutesToClose", "evidence_version"),
        ("core_movers@1", "rank", "signal_observation"),
    ],
)
def test_core_signal_evidence_round_trips_in_backtest_and_run(api, feed, field, source):
    sample = {**v2.sample_signal(), "feed": feed, "field": field, "source": source}
    if feed == "core_movers@1":
        sample.update(state="unknown", reading={"type": "unknown", "reason": "PUBLICATION_STALE"},
                      asOf=None, observedAt=None)
    page = {"signals": [sample], "page": {"limit": 1, "nextCursor": "next"}}
    history = {
        "backtestId": v2.BACKTEST_ID, "evidenceMode": "historical_research", "resultHash": v2.HASH_A,
        "signalsHash": v2.HASH_F, "truncated": False, **page,
    }
    run = {"runId": v2.RUN_ID, "asOfSeq": 412, **page}
    for method, path, data, identifier in [
        (api.v2.get_backtest_signals, "backtests", history, v2.BACKTEST_ID),
        (api.v2.get_run_signals, "runs", run, v2.RUN_ID),
    ]:
        api.check(
            method, "GET", f"/{path}/{identifier}/signals", data, identifier,
            query={"limit": "1", "cursor": "c+/="}, limit=1, cursor="c+/=",
        )


def test_org_share_revocation_denies_even_an_identical_fork_retry(api, viewer):
    path = V2_STRATEGY + "/share"
    api.check(
        api.v2.share_strategy, "PUT", path, {"strategy": v2.sample_strategy_detail("viewer")}, v2.STRATEGY_ID,
        key="share-1", body={"orgId": v2.ORG_ID, "access": "viewer", "confirm": True},
        org_id=v2.ORG_ID, access="viewer", confirm=True,
    )
    shared = {"strategies": [v2.sample_strategy_summary("viewer")], "page": {"limit": 1, "nextCursor": None}}
    viewer.check(
        viewer.v2.list_shares, "GET", "/strategies", shared, v2.ORG_ID, limit=1,
        query={"scope": "org", "orgId": v2.ORG_ID, "limit": "1"},
    )

    def fork(reply):
        return viewer.check(
            viewer.v2.fork_strategy, "POST", V2_STRATEGY + "/fork", reply, v2.STRATEGY_ID,
            key="fork-1", body={"revision": 4}, revision=4,
        )

    private = v2.sample_strategy_detail()
    private.update(id=live.STRATEGY_ID, owner={"kind": "me"}, orgId=None, share=None)
    private["access"].update(relation="owner", orgRole=None, canShare=True, canOperate=True)
    private["head"]["strategyId"] = private["id"]
    fork({"strategy": private})
    api.check(api.v2.revoke_share, "DELETE", path, {"unshared": True}, v2.STRATEGY_ID, key="unshare-1")
    with pytest.raises(ScopeError) as caught:
        fork(err(403, "ORG_ACCESS_DENIED"))
    assert_error(caught.value, 403, "ORG_ACCESS_DENIED", ScopeError)


@pytest.mark.parametrize("case", ta1.CASES, ids=[case[0] for case in ta1.CASES])
def test_ta1_routes_keep_their_original_headers_and_bodies_after_opt_in(api, case):
    api.check(api.live.get_live_reconciliation, "GET", RUN + "/live", live.SAMPLE_RECONCILIATION, live.RUN_ID)
    api.check(api.v2.get_schema, "GET", "/schema", v2.sample_schema())
    name, args, options, verb, path, query, body = case
    if "venue" in options:
        options = {**options, "venue": "venue-alpha"}
        query = {**query, "venue": "venue-alpha"}
    kwargs = dict(options)
    key = kwargs.pop("idempotency_key", None)
    method = getattr(api.legacy, name)
    api.check(method, verb, path, {"marker": name}, *args, key=key, body=body, query=query, **kwargs)


def test_ta1_strategy_revision_and_backtest_keep_default_contract_after_v2(api):
    # Identical paths select different contracts on the same HTTP client.
    schema = v2.sample_schema()
    api.check(api.v2.get_schema, "GET", "/schema", schema)
    legacy_schema = {k: v for k, v in schema["schema"].items() if k != "v2"}
    api.check(api.legacy.get_schema, "GET", "/schema", {"schema": legacy_schema})

    definition = {"schemaVersion": 1, "template": "maker@1", "params": {"halfSpreadCents": 2}}
    strategy = {"id": live.STRATEGY_ID, "headRevision": 2, "templateKey": "maker@1"}
    api.check(api.legacy.get_strategy, "GET", STRATEGY, {"strategy": strategy}, live.STRATEGY_ID)
    api.check(
        api.legacy.validate_definition, "POST", "/validate",
        {"valid": True, "issues": [], "definitionHash": v2.HASH_A}, definition, body={"definition": definition},
    )
    revision = {"revision": {"revision": 3, "parentRevision": 2, "schemaVersion": 1, "definition": definition}}
    api.check(
        api.legacy.create_revision, "POST", STRATEGY + "/revisions", revision, live.STRATEGY_ID,
        key="save-v1", body={"parentRevision": 2, "definition": definition}, parent_revision=2, definition=definition,
    )
    api.check(api.legacy.get_revision, "GET", STRATEGY + "/revisions/3", revision, live.STRATEGY_ID, 3)
    backtest = {"backtest": {"id": v2.BACKTEST_ID, "status": "queued", "revision": 3}}
    api.check(
        api.legacy.create_backtest, "POST", STRATEGY + "/backtests", backtest, live.STRATEGY_ID,
        key="backtest-v1", body={"revision": 3, "window": v2.WINDOW, "seed": 0, "initialCashCents": 10000},
        revision=3, window=v2.WINDOW, seed=0, initial_cash_cents=10000,
    )
    api.check(api.legacy.get_backtest, "GET", f"/backtests/{v2.BACKTEST_ID}", backtest, v2.BACKTEST_ID)


def test_ta1_paper_run_and_account_kill_switch_after_live_call(api):
    api.check(api.live.get_live_reconciliation, "GET", RUN + "/live", live.SAMPLE_RECONCILIATION, live.RUN_ID)
    api.check(
        api.legacy.check_readiness, "POST", "/readiness",
        {"readiness": {"id": live.READINESS_ID, "passed": True, "checks": []}},
        key="ready-paper", body={"strategyId": live.STRATEGY_ID, "revision": 3, "mode": "paper"},
        strategy_id=live.STRATEGY_ID, revision=3, mode="paper",
    )
    run = {"id": v2.RUN_ID, "mode": "paper", "status": "running"}
    api.check(
        api.legacy.start_run, "POST", STRATEGY + "/runs", {"run": run}, live.STRATEGY_ID,
        key="paper-1", revision=3, mode="paper", readiness_id=live.READINESS_ID, confirm=True,
        body={"revision": 3, "mode": "paper", "readinessId": live.READINESS_ID, "confirm": True},
    )
    api.check(api.legacy.get_run, "GET", f"/runs/{v2.RUN_ID}", {"run": run}, v2.RUN_ID)
    switch = {
        "active": True, "epoch": 2, "reason": None, "activeRuns": 0,
        "engagedAt": v2.WINDOW["since"], "clearedAt": None,
    }
    stopped = {
        "killSwitch": switch, "haltedRuns": [v2.RUN_ID], "fence": "postgres_only",
        "positionsLeftOpen": [], "cancelSummary": {"requested": 1, "acknowledged": 1, "failed": 0},
    }
    api.check(
        api.legacy.engage_kill_switch, "POST", "/kill-switch", stopped, key="stop-all",
        body={"scope": "account", "confirm": True}, scope="account", confirm=True,
    )
    api.check(api.legacy.get_kill_switch, "GET", "/kill-switch", {"killSwitch": switch})
    with pytest.raises(ValidationError) as caught:
        api.invoke(api.legacy.reset_kill_switch, idempotency_key="reset", confirm=True)
    assert caught.value.code == "CONFIRMATION_REQUIRED"
    cleared = {"killSwitch": {**switch, "active": False, "clearedAt": v2.WINDOW["until"]}}
    api.check(
        api.legacy.reset_kill_switch, "POST", "/kill-switch/reset", cleared,
        key="reset", body={"confirm": "RESET"}, confirm="RESET",
    )
