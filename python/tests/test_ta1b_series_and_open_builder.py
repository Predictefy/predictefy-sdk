"""Strategy Builder contract tests with signed-in portal transports replaced by HTTP fakes."""

import asyncio
import json

import httpx
import pytest
from helpers import ok
from test_agents_v2 import HASH_A, PROPOSAL_ID, STRATEGY_ID, sample_schema, sample_strategy_summary

from predictefy import (
    AgentsAssistantClient, AsyncAgentsAssistantClient, NetworkError, Predictefy, ValidationError,
)
from predictefy._agents_v2_parsers import (
    parse_proposal_response, parse_schema_v2_response, parse_strategy_list_response,
)
from predictefy.agents_types import AgentParamSpec, AgentSeriesTarget, AgentTarget, StrategyDefinition

ROOT = "/api/platform/v1/agents"
SERIES: AgentSeriesTarget = {
    "kind": "series", "venue": "venue", "seriesId": "five-minute",
    "intervalSeconds": 300, "outcomeRole": "up",
}
DEFINITION: StrategyDefinition = {
    "schemaVersion": 1, "template": "directional-rule@1",
    "nodes": [{"id": "order", "type": "Order", "in": "Signal", "mode": "paper"}],
    "edges": [], "params": {"windowSeconds": 30, "entryPriceCents": 90},
    "venues": ["venue"], "targets": [SERIES], "permissionRefs": [],
}
PROPOSAL = {
    "id": PROPOSAL_ID, "status": "proposed", "strategyId": None, "baseRevision": None,
    "baseDefinitionHash": None, "newAgent": {"templateSlug": "directional-rule"},
    "before": None, "after": DEFINITION,
    "changes": [
        {"op": "add_target", "path": "/targets", "before": None, "after": SERIES,
         "label": "Series", "unit": None},
        {"op": "set_param", "path": "/params/windowSeconds", "before": None, "after": 30,
         "label": "Window", "unit": "seconds"},
    ],
    "explanation": "Watch the last 30 seconds of each interval.",
    "riskImpact": {
        "level": "neutral", "exposureCents": {"before": None, "after": None},
        "lossCents": {"before": None, "after": None}, "modeChange": None, "notes": [],
    },
    "expiresAt": "2026-12-28T09:30:00.000Z", "createdAt": "2026-12-28T09:00:00.000Z",
    "appliedStrategyId": None, "appliedRevision": None,
}
MESSAGE = "Buy Up at 90 cents in the last 30 seconds of each five-minute market."


@pytest.fixture(params=["sync", "async"])
def call(request):
    def invoke(handler, method, *args, **kwargs):
        options = {"base_url": "https://portal.invalid", "transport": httpx.MockTransport(handler)}
        if request.param == "sync":
            with httpx.Client(**options) as session:
                return getattr(AgentsAssistantClient(session), method)(*args, **kwargs)

        async def run():
            async with httpx.AsyncClient(**options) as session:
                return await getattr(AsyncAgentsAssistantClient(session), method)(*args, **kwargs)

        return asyncio.run(run())

    return invoke


def test_open_prompt_then_explicit_approval(call):
    revision = {
        "strategyId": STRATEGY_ID, "revision": 1, "parentRevision": None, "definitionHash": HASH_A,
        "proposalId": PROPOSAL_ID, "source": "assistant", "schemaVersion": 1,
        "definition": DEFINITION, "message": None, "createdAt": PROPOSAL["createdAt"],
        "validation": {"status": "valid", "validatorVersion": "v1", "registryVersion": "v1",
                       "warnings": []},
    }
    strategy = {"id": STRATEGY_ID, "type": "directional", "head": revision}
    calls = []

    def handler(request):
        calls.append(request)
        assert request.method == "POST"
        if len(calls) == 1:
            assert request.url.path == ROOT + "/assistant/messages"
            assert request.headers["idempotency-key"] == "draft-1"
            assert json.loads(request.content) == {"newAgent": {}, "message": MESSAGE}
            data = {"reply": {"kind": "proposal", "text": PROPOSAL["explanation"]},
                    "proposal": PROPOSAL}
            return httpx.Response(200, json={"ok": True, "data": data})
        assert request.url.path == f"{ROOT}/proposals/{PROPOSAL_ID}/apply"
        assert request.headers["idempotency-key"] == "apply-1"
        assert json.loads(request.content) == {"expectedParentRevision": None}
        return httpx.Response(201, json={"ok": True, "data": {"strategy": strategy, "revision": revision}})

    result = call(handler, "send_assistant_message", new_agent={}, message=MESSAGE, idempotency_key="draft-1")
    assert len(calls) == 1
    assert result["reply"]["kind"] == "proposal"
    assert result["proposal"] == PROPOSAL
    saved = call(handler, "apply_proposal", result["proposal"]["id"], idempotency_key="apply-1",
                 expected_parent_revision=result["proposal"]["baseRevision"])
    assert len(calls) == 2
    assert saved["strategy"]["type"] == "directional"
    assert saved["revision"]["validation"]["status"] == "valid"
    assert saved["revision"]["definition"] == DEFINITION


def test_explicit_template_history_and_clarification(call):
    data = {"reply": {"kind": "clarification", "text": "Which series?"}, "proposal": None}
    new_agent = {"templateSlug": "directional-rule"}
    history = [{"role": "user", "text": "Use paper trading."}]

    def handler(request):
        assert json.loads(request.content) == {"newAgent": new_agent, "message": MESSAGE, "history": history}
        return httpx.Response(200, json={"ok": True, "data": data})

    assert call(handler, "send_assistant_message", new_agent=new_agent, history=history,
                message=MESSAGE, idempotency_key="draft-2") == data


def test_blank_proposal_id_and_key_cost_no_request(call):
    for proposal_id, key in [(" ", "apply-1"), (PROPOSAL_ID, " ")]:
        with pytest.raises(ValidationError):
            call(lambda request: pytest.fail("unexpected request"), "apply_proposal",
                 proposal_id, idempotency_key=key, expected_parent_revision=None)


def test_original_targets_round_trip():
    targets: list[AgentTarget] = [
        {"kind": "cluster", "clusterId": "c"},
        {"kind": "outcome", "venue": "venue", "marketId": "m", "outcomeId": "o"},
        {"kind": "watchlist", "markets": [{"venue": "venue", "marketId": "m"}]},
    ]
    legacy = {**DEFINITION, "template": "cluster-scanner@1", "params": {"edgeCents": 2}, "targets": targets}

    def handler(request):
        assert json.loads(request.content) == {"definition": legacy, "parentRevision": 1}
        return ok({"revision": {"definition": legacy}})

    with Predictefy(api_key="pk_test", transport=httpx.MockTransport(handler)) as client:
        saved = client.agents.create_revision(STRATEGY_ID, definition=legacy,
                                              parent_revision=1, idempotency_key="revision-1")
    assert saved["revision"]["definition"]["targets"] == targets


STORED = {
    **PROPOSAL, "kind": "definition", "origin": "assistant", "proposalHash": None,
    "codeChange": None, "codeDiff": None, "codeCheck": None, "sweep": None,
}


def test_v2_directional_proposal_summary_and_seconds():
    param: AgentParamSpec = {
        "key": "windowSeconds", "label": "Window", "unit": "seconds", "category": "strategy",
        "tier": "basic", "default": 30,
    }
    schema = sample_schema()
    schema["schema"]["templates"] = [{
        "key": DEFINITION["template"], "slug": "directional-rule", "params": [param],
        "allowedModes": ["paper"], "topology": {"nodes": [], "edges": []},
    }]
    summary = {**sample_strategy_summary(), "type": "directional", "templateKey": DEFINITION["template"]}
    catalog = {"strategies": [summary], "page": {"limit": 50, "nextCursor": None}}
    assert parse_proposal_response({"proposal": STORED})["proposal"]["after"] == DEFINITION
    assert parse_strategy_list_response(catalog)["strategies"][0]["type"] == "directional"
    assert parse_schema_v2_response(schema)["schema"]["templates"][0]["params"] == [param]


@pytest.mark.parametrize("target", [
    None, {**SERIES, "seriesId": " "}, {**SERIES, "intervalSeconds": 0},
    {**SERIES, "intervalSeconds": 1e100}, {**SERIES, "outcomeRole": "other"},
])
def test_v2_rejects_malformed_series(target):
    proposal = {**STORED, "after": {**DEFINITION, "targets": [target]}}
    with pytest.raises(NetworkError) as caught:
        parse_proposal_response({"proposal": proposal})
    assert caught.value.code == "INVALID_RESPONSE"


@pytest.mark.parametrize("interval_seconds", [60, 300, 2_678_400])
def test_v2_accepts_series_interval_seconds_bounds(interval_seconds):
    series = {**SERIES, "intervalSeconds": interval_seconds}
    definition = {**DEFINITION, "targets": [series]}
    changes = [{**PROPOSAL["changes"][0], "after": series}, PROPOSAL["changes"][1]]
    proposal = {**STORED, "after": definition, "changes": changes}
    parsed = parse_proposal_response({"proposal": proposal})
    assert parsed["proposal"]["after"]["targets"][0]["intervalSeconds"] == interval_seconds


@pytest.mark.parametrize("interval_seconds", [0, 1, 59, 2_678_401, True, 60.5])
def test_v2_rejects_invalid_series_interval_seconds(interval_seconds):
    bad_series = {**SERIES, "intervalSeconds": interval_seconds}
    proposal_in_after = {**STORED, "after": {**DEFINITION, "targets": [bad_series]}}
    with pytest.raises(NetworkError) as caught_after:
        parse_proposal_response({"proposal": proposal_in_after})
    assert caught_after.value.code == "INVALID_RESPONSE"

    changes = [{**PROPOSAL["changes"][0], "after": bad_series}, PROPOSAL["changes"][1]]
    proposal_in_change = {**STORED, "changes": changes}
    with pytest.raises(NetworkError) as caught_change:
        parse_proposal_response({"proposal": proposal_in_change})
    assert caught_change.value.code == "INVALID_RESPONSE"
