"""Unit and adversarial boundary tests for TA3 Python SDK support (ZERO network).

Covers:
- preview_backtest / async_preview_backtest (70/30 OOS metrics + strict bounds)
- clone_public_template / async_clone_public_template (safe URL encoding + traversal refusal)
- LiveEligibility default_caps / defaultCaps parsing
- Multi-turn assistant messages (currentDraft / proposalId / suggestedPrompts)
- Assistant autoPreview outcomes and Stop-and-Flatten (flatten / flattening / OWNER_FLATTEN)
- Backwards-compatible exports, LOC budget, venue neutrality, and zero U+2014 em dashes
"""

from __future__ import annotations

import asyncio
from contextlib import closing
from dataclasses import FrozenInstanceError
import inspect
import json
from pathlib import Path
from typing import Any, get_type_hints
from uuid import UUID

import httpx
import pytest

import predictefy
from predictefy import (
    AgentsAssistantClient,
    AgentsLiveClient,
    AsyncAgentsAssistantClient,
    AsyncAgentsLiveClient,
    AsyncLiveHttpClient,
    AsyncPredictefyClient,
    ClonePublicTemplateResult,
    LiveHttpClient,
    NetworkError,
    Predictefy,
    PreviewBacktestResult,
    PreviewBacktestSplitMetrics,
    ServerError,
    ValidationError,
    async_clone_public_template,
    async_halt_live_run,
    async_preview_backtest,
    clone_public_template,
    halt_live_run,
    parse_live_eligibility,
    preview_backtest,
)
from predictefy._agents_assistant_parsers import parse_assistant_message_response, parse_suggested_prompts
from predictefy._agents_live_guards import parse_live_reconciliation_response
from predictefy.agents_live_types import LiveEligibility as ParsedLiveEligibility

ROOT = "/api/platform/v1/agents"
PROPOSAL_ID = "00000000-0000-4000-8000-000000000002"
STRATEGY_ID = "00000000-0000-4000-8000-000000000001"
START_MS = 1_767_000_000_000
HOUR_MS = 3_600_000

DEFINITION: dict[str, Any] = {
    "schemaVersion": 3,
    "targets": [{"kind": "selector", "maxActiveMarkets": 5}],
    "sizing": {"mode": "fixed_usd", "usdCents": 1000},
    "exits": {"takeProfitBps": 800, "stopLossBps": 400},
    "risk": {"maxConcurrentPositions": 2},
    "rules": {"language": "pfy-rule@3", "source": "fn allowEntry() -> bool { return true; }"},
}

SAMPLE_FILL: dict[str, Any] = {
    "fillId": "1",
    "tsMs": START_MS + HOUR_MS,
    "venue": "venue-alpha",
    "marketId": "mkt-1",
    "outcomeId": "yes",
    "side": "buy",
    "priceMicros": 420_000,
    "sizeMicros": 10_000_000,
    "feeMicros": 70_000,
    "realizedPnlMicros": None,
}

IN_SAMPLE_JSON: dict[str, Any] = {
    "netPnlMicros": 2_000_000,
    "returnBps": 20,
    "winRateBps": 5_500,
    "maxDrawdownBps": 40,
    "totalFeesMicros": 70_000,
    "tradeCount": 1,
    "sampleFills": [SAMPLE_FILL],
}

OUT_OF_SAMPLE_JSON: dict[str, Any] = {
    "netPnlMicros": -500_000,
    "returnBps": -5,
    "winRateBps": None,
    "maxDrawdownBps": 12,
    "totalFeesMicros": 0,
    "tradeCount": 0,
    "sampleFills": [],
}

PREVIEW_JSON: dict[str, Any] = {
    "previewId": PROPOSAL_ID,
    "oosMode": "continuous",
    "splitTsMs": START_MS + 70 * HOUR_MS,
    "processedThroughTsMs": START_MS + 100 * HOUR_MS,
    "truncated": False,
    "warmupTruncated": False,
    "coveragePctBps": 9_950,
    "gapCount": 1,
    "denialCounts": {"MAX_EXPOSURE": 2},
    "resultHash": "a" * 64,
    "summary": {
        "netPnlMicros": 1_500_000,
        "returnBps": 15,
        "winRateBps": 5_500,
        "maxDrawdownBps": 40,
        "totalFeesMicros": 70_000,
        "tradeCount": 1,
        "schemaVersion": 3,
        "definitionHash": "c" * 64,
        "engineVersion": "sim/3",
        "truncationReason": None,
    },
    "inSample": IN_SAMPLE_JSON,
    "outOfSample": OUT_OF_SAMPLE_JSON,
    "equityCurve": [{"tsMs": START_MS, "equityMicros": 1_000_000_000}],
    "sampleFills": [SAMPLE_FILL],
}

# The preview the assistant attaches is smaller than PREVIEW_JSON and has its own fill rows.
ASSISTANT_PREVIEW: dict[str, Any] = {
    "previewId": PROPOSAL_ID,
    "oosMode": "continuous",
    "windowHours": 168,
    "splitTsMs": None,
    "inSample": {k: v for k, v in IN_SAMPLE_JSON.items() if k != "sampleFills"},
    "outOfSample": {k: v for k, v in OUT_OF_SAMPLE_JSON.items() if k != "sampleFills"},
    "totalFeesMicros": 70_000,
    "coveragePctBps": 9_950,
    "truncated": False,
    "sampleFills": [
        {
            "seq": 1,
            "eventTs": "2026-12-30T00:00:00.000Z",
            "venue": "venue-alpha",
            "marketId": "mkt-1",
            "outcomeId": "yes",
            "marketTitle": None,
            "side": "buy",
            "priceMicros": 420_000,
            "sizeMicros": 10_000_000,
            "feeMicros": 70_000,
            "realizedPnlMicros": None,
            "reason": None,
            "settlementStatus": "open",
            "settlementPriceMicros": None,
            "markout5mBps": -12,
            "markout1hBps": None,
            "closePriceMicros": None,
        }
    ],
}
ATTACHED: dict[str, Any] = {"status": "attached", "preview": ASSISTANT_PREVIEW}

CLONE_JSON: dict[str, Any] = {
    "strategy": {"id": STRATEGY_ID, "name": "Copy", "head": {"revision": 1, "definition": DEFINITION}},
    "editableDraft": {
        "callerAccountId": STRATEGY_ID,
        "name": "Copy",
        "description": "",
        "definitionHash": "b" * 64,
        "currentDraft": {"templateSlug": "directional-rule", "definition": DEFINITION},
        "provenance": {
            "clonedFromSlug": "directional-rule",
            "clonedFromRevision": 4,
            "sourceKind": "public_template",
        },
    },
}



def _clone_json(**provenance: Any) -> dict[str, Any]:
    """Return the clone response with some provenance fields replaced."""
    draft = CLONE_JSON["editableDraft"]
    return {**CLONE_JSON, "editableDraft": {**draft, "provenance": {**draft["provenance"], **provenance}}}


DEFAULT_CAPS: dict[str, Any] = {
    "maxOrderUsd": "10",
    "maxOpenExposureUsd": "50",
    "maxDailySpendUsd": "100",
    "maxDailyLossUsd": "25",
    "maxOrdersPerMinute": 4,
    "maxOpenOrders": 5,
}

ELIGIBILITY_BASE: dict[str, Any] = {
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


@pytest.fixture(params=["sync", "async"])
def mode(request: pytest.FixtureRequest) -> str:
    return str(request.param)


def _call_ta3(mode: str, handler: Any, fn_name: str, *args: Any, **kwargs: Any) -> Any:
    transport = httpx.MockTransport(handler)
    if mode == "sync":
        fn = preview_backtest if fn_name == "preview" else clone_public_template
        with httpx.Client(base_url="https://portal.invalid", transport=transport) as session:
            return fn(session, *args, **kwargs)

    async def _run() -> Any:
        fn = async_preview_backtest if fn_name == "preview" else async_clone_public_template
        async with httpx.AsyncClient(
            base_url="https://portal.invalid", transport=transport
        ) as session:
            return await fn(session, *args, **kwargs)

    return asyncio.run(_run())


# -- preview_backtest / async_preview_backtest ---------------------------------


def test_preview_backtest_sends_exact_json_and_parses_70_30_oos_metrics(mode: str) -> None:
    seen: list[httpx.Request] = []

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append(req)
        return httpx.Response(200, json={"ok": True, "data": PREVIEW_JSON})

    result = _call_ta3(mode, handler, "preview", DEFINITION)
    assert isinstance(result, PreviewBacktestResult)
    assert isinstance(result.in_sample, PreviewBacktestSplitMetrics)
    assert isinstance(result.out_of_sample, PreviewBacktestSplitMetrics)
    assert result.preview_id == PROPOSAL_ID
    assert result.oos_mode == "continuous"
    assert result.in_sample.net_pnl_micros == 2_000_000
    assert result.in_sample.return_bps == 20
    assert result.in_sample.win_rate_bps == 5_500
    assert result.in_sample.trade_count == 1
    assert len(result.in_sample.sample_fills) == 1
    assert result.out_of_sample.net_pnl_micros == -500_000
    assert result.out_of_sample.return_bps == -5
    assert result.out_of_sample.win_rate_bps is None
    assert result.out_of_sample.max_drawdown_bps == 12
    assert result.summary.return_bps == 15
    assert result.engine_version == "sim/3"
    assert result.definition_hash == "c" * 64
    assert result.denial_counts == {"MAX_EXPOSURE": 2}
    assert result.equity_curve == ({"tsMs": START_MS, "equityMicros": 1_000_000_000},)

    with pytest.raises(FrozenInstanceError):
        result.truncated = True  # type: ignore[misc]
    with pytest.raises(FrozenInstanceError):
        result.in_sample.trade_count = 99  # type: ignore[misc]

    assert len(seen) == 1
    assert seen[0].method == "POST"
    assert seen[0].url.path == f"{ROOT}/preview-backtest"
    assert json.loads(seen[0].content) == {
        "definition": DEFINITION,
        "windowHours": 72,
        "oosPct": 30,
        "oosMode": "continuous",
    }


def test_preview_backtest_accepts_bounds_and_multiple_client_types() -> None:
    seen: list[dict[str, Any]] = []

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append(json.loads(req.content))
        return httpx.Response(200, json={"ok": True, "data": PREVIEW_JSON})

    # AgentsAssistantClient wrapper
    with httpx.Client(base_url="https://portal.invalid", transport=httpx.MockTransport(handler)) as sess:
        res1 = preview_backtest(AgentsAssistantClient(sess), DEFINITION, window_hours=1, oos_pct=10)
    assert res1.preview_id == PROPOSAL_ID

    # LiveHttpClient + AgentsLiveClient wrapper
    live_http = LiveHttpClient(
        base_url="https://portal.invalid", api_key="tok", transport=httpx.MockTransport(handler)
    )
    try:
        res2 = preview_backtest(AgentsLiveClient(live_http), DEFINITION, window_hours=168, oos_pct=50)
    finally:
        live_http.close()
    assert res2.preview_id == PROPOSAL_ID

    # Predictefy SDK client wrapper
    with Predictefy(
        base_url="https://portal.invalid", api_key="tok", transport=httpx.MockTransport(handler)
    ) as sdk:
        res3 = preview_backtest(sdk, DEFINITION)
    assert res3.preview_id == PROPOSAL_ID

    # AsyncPredictefyClient + AsyncLiveHttpClient
    async def _run_async() -> None:
        async with AsyncPredictefyClient(
            base_url="https://portal.invalid", api_key="tok", transport=httpx.MockTransport(handler)
        ) as async_sdk:
            res4 = await async_preview_backtest(async_sdk, DEFINITION)
            assert res4.preview_id == PROPOSAL_ID
        async_live = AsyncLiveHttpClient(
            base_url="https://portal.invalid", api_key="tok", transport=httpx.MockTransport(handler)
        )
        try:
            res5 = await async_preview_backtest(async_live, DEFINITION)
            assert res5.preview_id == PROPOSAL_ID
        finally:
            await async_live.close()

    asyncio.run(_run_async())

    assert seen[0]["windowHours"] == 1 and seen[0]["oosPct"] == 10
    assert seen[1]["windowHours"] == 168 and seen[1]["oosPct"] == 50
    assert len(seen) == 5


@pytest.mark.parametrize(
    "bad_hours",
    [True, False, 0, -1, 169, 24.5, 72.0, float("nan"), float("inf"), float("-inf"), "72", None],
)
def test_preview_backtest_rejects_invalid_window_hours_before_network(mode: str, bad_hours: Any) -> None:
    with pytest.raises(ValidationError):
        _call_ta3(
            mode,
            lambda _req: pytest.fail("unexpected request"),
            "preview",
            DEFINITION,
            window_hours=bad_hours,
        )


@pytest.mark.parametrize(
    "bad_oos",
    [True, False, 0, -5, 9, 51, 30.0, 29.5, float("nan"), float("inf"), float("-inf"), "30", None],
)
def test_preview_backtest_rejects_invalid_oos_pct_before_network(mode: str, bad_oos: Any) -> None:
    with pytest.raises(ValidationError):
        _call_ta3(
            mode,
            lambda _req: pytest.fail("unexpected request"),
            "preview",
            DEFINITION,
            oos_pct=bad_oos,
        )


@pytest.mark.parametrize(
    ("bad_def", "bad_mode"),
    [
        (None, "continuous"),
        ([], "continuous"),
        ("draft", "continuous"),
        ({"size": float("nan")}, "continuous"),
        ({"size": float("inf")}, "continuous"),
        ({"__proto__": {}}, "continuous"),
        ({"nested": {"constructor": 1}}, "continuous"),
        (DEFINITION, "reset"),
        (DEFINITION, None),
        (DEFINITION, 1),
    ],
)
def test_preview_backtest_rejects_invalid_definition_and_oos_mode(
    mode: str, bad_def: Any, bad_mode: Any
) -> None:
    with pytest.raises(ValidationError):
        _call_ta3(
            mode,
            lambda _req: pytest.fail("unexpected request"),
            "preview",
            bad_def,
            oos_mode=bad_mode,
        )


def test_preview_backtest_rejects_malformed_responses_and_maps_server_errors(mode: str) -> None:
    broken_payloads: list[Any] = [
        {},
        {k: v for k, v in PREVIEW_JSON.items() if k != "outOfSample"},
        {**PREVIEW_JSON, "oosMode": "reset"},
        {**PREVIEW_JSON, "resultHash": "short"},
        {**PREVIEW_JSON, "splitTsMs": True},
        {**PREVIEW_JSON, "denialCounts": {"LIMIT": -1}},
        {**PREVIEW_JSON, "inSample": {**IN_SAMPLE_JSON, "netPnlMicros": 1.5}},
        {**PREVIEW_JSON, "sampleFills": [{**SAMPLE_FILL, "side": "hold"}]},
        {**PREVIEW_JSON, "equityCurve": [{"tsMs": START_MS}]},
    ]
    for bad in broken_payloads:
        with pytest.raises(NetworkError) as caught:
            _call_ta3(
                mode,
                lambda _req, p=bad: httpx.Response(200, json={"ok": True, "data": p}),
                "preview",
                DEFINITION,
            )
        assert caught.value.code == "INVALID_RESPONSE"

    with pytest.raises(ServerError) as srv:
        _call_ta3(
            mode,
            lambda _req: httpx.Response(
                503,
                json={"ok": False, "error": {"code": "HISTORY_UNAVAILABLE", "message": "down"}},
            ),
            "preview",
            DEFINITION,
        )
    assert srv.value.status == 503
    assert srv.value.code == "HISTORY_UNAVAILABLE"


# -- clone_public_template / async_clone_public_template -----------------------


def test_clone_public_template_encodes_slug_and_parses_result(mode: str) -> None:
    seen: list[httpx.Request] = []

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append(req)
        slug = req.url.path.split("/")[-2]
        return httpx.Response(200, json={"ok": True, "data": _clone_json(clonedFromSlug=slug)})

    result = _call_ta3(mode, handler, "clone", "momentum v2?é")
    assert isinstance(result, ClonePublicTemplateResult)
    assert result.strategy_id == STRATEGY_ID
    assert result.definition_hash == "b" * 64
    assert result.current_draft == {"templateSlug": "directional-rule", "definition": DEFINITION}
    # The page slug is the provenance. The registry templateSlug in the draft can differ from it.
    assert result.cloned_from_slug == "momentum v2?é"
    assert result.cloned_from_revision == 4
    assert result.source_kind == "public_template"
    with pytest.raises(FrozenInstanceError):
        result.strategy_id = "other"  # type: ignore[misc]

    assert seen[0].method == "POST"
    assert seen[0].url.raw_path.decode() == f"{ROOT}/public/templates/momentum%20v2%3F%C3%A9/clone"
    assert UUID(seen[0].headers["idempotency-key"]).version == 4
    assert json.loads(seen[0].content) == {}

    _call_ta3(mode, handler, "clone", "directional-rule", name="My Copy", idempotency_key="clone-1")
    assert seen[1].url.raw_path.decode() == f"{ROOT}/public/templates/directional-rule/clone"
    assert seen[1].headers["idempotency-key"] == "clone-1"
    assert json.loads(seen[1].content) == {"name": "My Copy"}


@pytest.mark.parametrize(
    "provenance",
    [
        {"clonedFromSlug": "unrelated-strategy"},
        {"clonedFromSlug": "Directional-Rule"},
        {"clonedFromSlug": "directional-rule "},
        {"clonedFromSlug": None},
        {"sourceKind": "shared_snapshot"},
    ],
)
def test_clone_public_template_rejects_mismatched_provenance(
    mode: str, provenance: dict[str, Any]
) -> None:
    data = _clone_json(**provenance)
    with pytest.raises(NetworkError, match="does not match the requested slug") as caught:
        _call_ta3(
            mode,
            lambda _req: httpx.Response(200, json={"ok": True, "data": data}),
            "clone",
            "directional-rule",
        )
    assert caught.value.code == "INVALID_RESPONSE"
    assert caught.value.retryable is False


@pytest.mark.parametrize("client_kind", ["live_http", "live_client", "sdk", "httpx"])
@pytest.mark.parametrize("operation", ["preview", "clone"])
def test_async_operations_reject_sync_clients_before_dispatch(client_kind: str, operation: str) -> None:
    seen: list[httpx.Request] = []

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append(req)
        data = PREVIEW_JSON if operation == "preview" else CLONE_JSON
        return httpx.Response(200, json={"ok": True, "data": data})

    kwargs: dict[str, Any] = {
        "base_url": "https://portal.invalid", "transport": httpx.MockTransport(handler)
    }
    owner: Any
    if client_kind == "httpx":
        owner = httpx.Client(**kwargs)
    elif client_kind == "sdk":
        owner = Predictefy(api_key="tok", **kwargs)
    else:
        owner = LiveHttpClient(api_key="tok", **kwargs)
    client = AgentsLiveClient(owner) if client_kind == "live_client" else owner
    try:
        with pytest.raises(TypeError, match="async client"):
            if operation == "preview":
                asyncio.run(async_preview_backtest(client, DEFINITION))
            else:
                asyncio.run(async_clone_public_template(client, "directional-rule"))
    finally:
        owner.close()
    assert seen == []


@pytest.mark.parametrize(
    "bad_slug",
    [
        "",
        " ",
        " leading",
        "trailing ",
        ".",
        "..",
        "../other",
        "a..b",
        "a/b",
        "a\\b",
        "%2e%2e",
        "%2E%2E",
        "a%2fb",
        "a%5cb",
        "%252e%252e",
        "slug\x00null",
        "slug\nline",
        "slug\x7fdel",
        "\ud800",
        None,
        123,
        True,
    ],
)
def test_clone_public_template_rejects_traversal_and_empty_slugs(mode: str, bad_slug: Any) -> None:
    with pytest.raises(ValidationError) as caught:
        _call_ta3(mode, lambda _req: pytest.fail("unexpected request"), "clone", bad_slug)
    assert caught.value.code == "INVALID_PATH_SEGMENT"


def test_clone_public_template_rejects_bad_options_and_malformed_response(mode: str) -> None:
    with pytest.raises(ValidationError):
        _call_ta3(mode, lambda _req: pytest.fail("unexpected request"), "clone", "ok", name=" ")
    with pytest.raises(ValidationError) as bad_key:
        _call_ta3(
            mode, lambda _req: pytest.fail("unexpected request"), "clone", "ok", idempotency_key="a,b"
        )
    assert bad_key.value.code == "INVALID_IDEMPOTENCY_KEY"

    for bad_data in (
        {"strategy": CLONE_JSON["strategy"]},
        {**CLONE_JSON, "editableDraft": {**CLONE_JSON["editableDraft"], "currentDraft": {}}},
    ):
        with pytest.raises(NetworkError) as caught:
            _call_ta3(
                mode,
                lambda _req, p=bad_data: httpx.Response(200, json={"ok": True, "data": p}),
                "clone",
                "ok",
            )
        assert caught.value.code == "INVALID_RESPONSE"


# -- LiveEligibility.default_caps / current_terms_hash -------------------------


def test_live_eligibility_parses_optional_default_caps() -> None:
    with_caps = ParsedLiveEligibility.from_dict({**ELIGIBILITY_BASE, "defaultCaps": DEFAULT_CAPS})
    assert with_caps.eligible is True
    assert with_caps.enabled_lanes == ("core_execution",)
    assert with_caps.default_caps == DEFAULT_CAPS
    assert with_caps.current_terms_hash is None
    with pytest.raises(FrozenInstanceError):
        with_caps.default_caps = None  # type: ignore[misc]

    without_caps = parse_live_eligibility(ELIGIBILITY_BASE)
    assert without_caps.default_caps is None
    assert without_caps.current_terms_hash is None

    null_caps = parse_live_eligibility({**ELIGIBILITY_BASE, "defaultCaps": None})
    assert null_caps.default_caps is None
    assert null_caps.current_terms_hash is None


def test_live_eligibility_parses_optional_current_terms_hash() -> None:
    terms_hash = "a" * 64
    with_hash = ParsedLiveEligibility.from_dict(
        {**ELIGIBILITY_BASE, "currentTermsHash": terms_hash, "defaultCaps": DEFAULT_CAPS}
    )
    assert with_hash.current_terms_version == "v1"
    assert with_hash.current_terms_hash == terms_hash
    assert with_hash.default_caps == DEFAULT_CAPS
    with pytest.raises(FrozenInstanceError):
        with_hash.current_terms_hash = None  # type: ignore[misc]

    omitted = parse_live_eligibility(ELIGIBILITY_BASE)
    assert omitted.current_terms_hash is None

    explicit_null = parse_live_eligibility({**ELIGIBILITY_BASE, "currentTermsHash": None})
    assert explicit_null.current_terms_hash is None


@pytest.mark.parametrize(
    "bad_eligibility",
    [
        None,
        {**ELIGIBILITY_BASE, "eligible": 1},
        {**ELIGIBILITY_BASE, "enabledLanes": ["unknown_lane"]},
        {**ELIGIBILITY_BASE, "currentTermsVersion": ""},
        {**ELIGIBILITY_BASE, "currentTermsHash": ""},
        {**ELIGIBILITY_BASE, "currentTermsHash": "   "},
        {**ELIGIBILITY_BASE, "currentTermsHash": 123},
        {**ELIGIBILITY_BASE, "currentTermsHash": True},
        {**ELIGIBILITY_BASE, "currentTermsHash": False},
        {**ELIGIBILITY_BASE, "currentTermsHash": []},
        {**ELIGIBILITY_BASE, "currentTermsHash": {}},
        {**ELIGIBILITY_BASE, "defaultCaps": {}},
        {**ELIGIBILITY_BASE, "defaultCaps": {**DEFAULT_CAPS, "maxOrdersPerMinute": True}},
        {**ELIGIBILITY_BASE, "defaultCaps": {**DEFAULT_CAPS, "maxOrderUsd": "100"}},
        {**ELIGIBILITY_BASE, "defaultCaps": {**DEFAULT_CAPS, "maxDailyLossUsd": "0"}},
    ],
)
def test_live_eligibility_rejects_malformed_payloads(bad_eligibility: Any) -> None:
    with pytest.raises(NetworkError) as caught:
        parse_live_eligibility(bad_eligibility)
    assert caught.value.code == "INVALID_RESPONSE"
    assert caught.value.retryable is False


# -- Multi-turn assistant messages (currentDraft / proposalId / suggestedPrompts)


def test_assistant_message_sends_current_draft_or_proposal_id_and_parses_suggested_prompts(
    mode: str,
) -> None:
    seen: list[dict[str, Any]] = []
    prompts = ["Run a 72h preview backtest", "Tighten stop loss to 3%"]

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append(json.loads(req.content))
        return httpx.Response(
            200,
            json={
                "ok": True,
                "data": {
                    "reply": {
                        "kind": "explanation",
                        "text": "Updated draft.",
                        "suggestedPrompts": prompts,
                        "autoPreview": ATTACHED,
                    },
                    "proposal": None,
                },
            },
        )

    def _send(**kwargs: Any) -> Any:
        transport = httpx.MockTransport(handler)
        if mode == "sync":
            with httpx.Client(base_url="https://portal.invalid", transport=transport) as session:
                return AgentsAssistantClient(session).send_assistant_message(**kwargs)

        async def _run() -> Any:
            async with httpx.AsyncClient(
                base_url="https://portal.invalid", transport=transport
            ) as session:
                return await AsyncAgentsAssistantClient(session).send_assistant_message(**kwargs)

        return asyncio.run(_run())

    current_draft = CLONE_JSON["editableDraft"]["currentDraft"]
    res1 = _send(
        new_agent={},
        message="Tighten stop loss",
        idempotency_key="turn-1",
        current_draft=current_draft,
    )
    assert res1["reply"]["suggestedPrompts"] == prompts
    assert res1["reply"]["suggested_prompts"] == tuple(prompts)
    assert parse_suggested_prompts(res1["reply"]) == tuple(prompts)
    assert res1["reply"]["autoPreview"] == ATTACHED

    res2 = _send(
        new_agent={},
        message="Lower size by half",
        idempotency_key="turn-2",
        proposal_id=PROPOSAL_ID,
    )
    assert res2["reply"]["suggested_prompts"] == tuple(prompts)

    assert seen == [
        {"newAgent": {}, "message": "Tighten stop loss", "currentDraft": current_draft},
        {"newAgent": {}, "message": "Lower size by half", "proposalId": PROPOSAL_ID},
    ]


@pytest.mark.parametrize(
    "bad_kwargs",
    [
        {"new_agent": {}, "current_draft": {"definition": DEFINITION}, "proposal_id": PROPOSAL_ID},
        {"strategy_id": STRATEGY_ID, "base_revision": 1, "current_draft": {"definition": DEFINITION}},
        {"strategy_id": STRATEGY_ID, "base_revision": 1, "proposal_id": PROPOSAL_ID},
        {"new_agent": {}, "current_draft": ["not-a-dict"]},
        {"new_agent": {}, "current_draft": {"bad": float("nan")}},
        {"new_agent": {}, "current_draft": {"__proto__": {}}},
        {"new_agent": {}, "proposal_id": ""},
        {"new_agent": {}, "proposal_id": "../escape"},
    ],
)
def test_assistant_message_rejects_invalid_draft_args_before_network(
    mode: str, bad_kwargs: dict[str, Any]
) -> None:
    transport = httpx.MockTransport(lambda _req: pytest.fail("unexpected request"))
    if mode == "sync":
        with httpx.Client(base_url="https://portal.invalid", transport=transport) as session:
            with pytest.raises(ValidationError):
                AgentsAssistantClient(session).send_assistant_message(
                    message="Refine draft", idempotency_key="bad-draft", **bad_kwargs
                )
    else:
        async def _run() -> None:
            async with httpx.AsyncClient(
                base_url="https://portal.invalid", transport=transport
            ) as session:
                with pytest.raises(ValidationError):
                    await AsyncAgentsAssistantClient(session).send_assistant_message(
                        message="Refine draft", idempotency_key="bad-draft", **bad_kwargs
                    )

        asyncio.run(_run())


@pytest.mark.parametrize("bad_prompts", ["not-a-list", [123], [""], [True]])
def test_assistant_message_rejects_malformed_suggested_prompts(mode: str, bad_prompts: Any) -> None:
    def handler(_req: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "ok": True,
                "data": {
                    "reply": {"kind": "explanation", "text": "Hi", "suggestedPrompts": bad_prompts},
                    "proposal": None,
                },
            },
        )

    transport = httpx.MockTransport(handler)
    if mode == "sync":
        with httpx.Client(base_url="https://portal.invalid", transport=transport) as session:
            with pytest.raises(NetworkError) as caught:
                AgentsAssistantClient(session).send_assistant_message(
                    new_agent={}, message="Hi", idempotency_key="bad-prompts"
                )
            assert caught.value.code == "INVALID_RESPONSE"
    else:
        async def _run() -> None:
            async with httpx.AsyncClient(
                base_url="https://portal.invalid", transport=transport
            ) as session:
                with pytest.raises(NetworkError) as caught:
                    await AsyncAgentsAssistantClient(session).send_assistant_message(
                        new_agent={}, message="Hi", idempotency_key="bad-prompts"
                    )
                assert caught.value.code == "INVALID_RESPONSE"

        asyncio.run(_run())


# -- Assistant autoPreview outcomes --------------------------------------------


def _reply_with(auto_preview: Any) -> dict[str, Any]:
    reply = {"kind": "proposal", "text": "Draft.", "autoPreview": auto_preview}
    return parse_assistant_message_response({"reply": reply, "proposal": None}, 200)["reply"]


@pytest.mark.parametrize(
    "outcome",
    [
        ATTACHED,
        {"status": "attached", "preview": {**ASSISTANT_PREVIEW, "sampleFills": [], "truncated": True}},
        {"status": "skipped", "reason": "caller_opted_out", "preview": None},
        {"status": "invalid_draft", "reason": "draft_not_valid", "preview": None},
        {"status": "budget_exhausted", "reason": "budget_exhausted", "preview": None},
        {"status": "failed", "reason": "Preview failed.", "preview": None},
        {"status": "failed", "reason": None, "preview": None},
        {"status": "failed", "preview": None},
    ],
)
def test_auto_preview_keeps_every_backend_outcome_unchanged(outcome: dict[str, Any]) -> None:
    assert _reply_with(outcome)["autoPreview"] == outcome


def test_auto_preview_accepts_blank_text_that_the_backend_sanitizer_can_emit() -> None:
    fill = {**ASSISTANT_PREVIEW["sampleFills"][0], "eventTs": "", "venue": "", "marketId": "", "outcomeId": ""}
    preview = {**ASSISTANT_PREVIEW, "previewId": "", "sampleFills": [fill]}
    outcome = {"status": "attached", "preview": preview}
    assert _reply_with(outcome)["autoPreview"] == outcome


@pytest.mark.parametrize(
    "bad",
    [
        PREVIEW_JSON,  # The old shape without the status wrapper.
        [],
        {},
        {"status": "attached"},
        {"status": "attached", "preview": None},
        {"status": "skipped", "preview": ASSISTANT_PREVIEW},
        {"status": "ATTACHED", "preview": ASSISTANT_PREVIEW},
        {"status": None, "preview": None},
        {"status": "failed", "reason": 7, "preview": None},
        *(
            {"status": "attached", "preview": {**ASSISTANT_PREVIEW, **patch}}
            for patch in (
                {"previewId": None},
                {"oosMode": "split"},
                {"windowHours": 0},
                {"windowHours": 169},
                {"splitTsMs": 1.5},
                {"inSample": None},
                {"outOfSample": {}},
                {"outOfSample": {**ASSISTANT_PREVIEW["outOfSample"], "netPnlMicros": 1e308}},
                {"totalFeesMicros": -1},
                {"coveragePctBps": 10_001},
                {"coveragePctBps": True},
                {"truncated": 0},
                {"sampleFills": None},
                {"sampleFills": [None]},
                {"sampleFills": [{**ASSISTANT_PREVIEW["sampleFills"][0], "side": "hold"}]},
                {"sampleFills": [{**ASSISTANT_PREVIEW["sampleFills"][0], "settlementStatus": "won"}]},
                {"sampleFills": [{**ASSISTANT_PREVIEW["sampleFills"][0], "markout5mBps": float("nan")}]},
            )
        ),
    ],
)
def test_auto_preview_rejects_malformed_outcomes(bad: Any) -> None:
    with pytest.raises(NetworkError) as caught:
        _reply_with(bad)
    assert caught.value.code == "INVALID_RESPONSE"


# -- Stop-and-Flatten ----------------------------------------------------------

CANCEL_SUMMARY = {
    "total": 1, "neverPlaced": 0, "cancelRequested": 1, "venueConfirmed": 0, "filled": 0, "unresolved": 0,
}
LIVE_STATE: dict[str, Any] = {
    "runId": STRATEGY_ID,
    "tradingState": "flattening",
    "haltReason": "OWNER_FLATTEN",
    "caps": DEFAULT_CAPS,
    "legPolicy": {"mode": "single_venue"},
    "bindings": [{"id": "b1", "venue": "venue-alpha", "lane": "core_execution"}],
    "usage": {
        "exposureUsd": "5", "spend24hUsd": "5", "loss24hUsd": "0",
        "unvaluedPositions": 0, "openOrders": 0, "ordersLastMinute": 0,
    },
    "orders": {
        "reserved": 0, "dispatching": 0, "working": 0, "unknown": 0, "cancelPending": 1, "receiptsPending": 0,
    },
    "liveCancelSummary": None,
    "positionsLeftOpen": [],
    "positionsFinal": False,
    "finalityVersion": 0,
    "positionCheck": "exact",
    "lastReconciledAt": None,
    "stoppedAt": None,
    "settledAt": None,
}
POSITION: dict[str, Any] = {
    "venue": "venue-alpha", "marketId": "m1", "outcomeId": "o1", "sizeMicros": 5_000_000, "avgCostMicros": 450_000,
}
RUN_SUMMARY: dict[str, Any] = {
    "asOfSeq": 4, "cashMicros": -5, "realizedPnlMicros": -1, "unrealizedPnlMicros": None, "feesMicros": 0,
    "exposureMicros": 5, "openOrders": 0, "fillCount": 1, "alertCount": 0, "riskDenialCount": 0, "gapCount": 0,
    "unpairedExposureMicros": 0, "lastInputAt": None,
}
LIVE_RUN: dict[str, Any] = {
    "id": STRATEGY_ID,
    "strategyId": STRATEGY_ID,
    "revision": 1,
    "definitionHash": "c" * 64,
    "mode": "live",
    "status": "flattening",
    "statusReason": None,
    "readinessId": STRATEGY_ID,
    "killEpoch": 0,
    "lastSeq": 4,
    "assumptions": [],
    "summary": RUN_SUMMARY,
    "createdAt": "2026-12-30T00:00:00.000Z",
    "startedAt": "2026-12-30T00:00:01.000Z",
    "endedAt": None,
    "live": LIVE_STATE,
}
HALT_JSON: dict[str, Any] = {
    "run": LIVE_RUN,
    "liveCancelSummary": CANCEL_SUMMARY,
    "positionsLeftOpen": [POSITION],
    "positionsFinal": False,
}


def _halt(mode: str, data: Any, seen: list[httpx.Request], run_id: Any = STRATEGY_ID, **kwargs: Any) -> Any:
    def handler(req: httpx.Request) -> httpx.Response:
        seen.append(req)
        return httpx.Response(200, json={"ok": True, "data": data})

    transport = httpx.MockTransport(handler)
    args = {"confirm": True, "idempotency_key": "halt-1", **kwargs}
    if mode == "sync":
        with closing(
            LiveHttpClient(base_url="https://portal.invalid", api_key="k", transport=transport)
        ) as http:
            return halt_live_run(http, run_id, **args)

    async def _run() -> Any:
        http = AsyncLiveHttpClient(base_url="https://portal.invalid", api_key="k", transport=transport)
        try:
            return await async_halt_live_run(http, run_id, **args)
        finally:
            await http.close()

    return asyncio.run(_run())


@pytest.mark.parametrize(
    ("kwargs", "body"),
    [
        ({"flatten": True, "reason": "take profit"}, {"confirm": True, "reason": "take profit", "flatten": True}),
        ({"flatten": False}, {"confirm": True, "flatten": False}),
        ({"flatten": None}, {"confirm": True}),
        ({}, {"confirm": True}),
    ],
)
def test_halt_sends_flatten_only_when_the_caller_sets_it(mode: str, kwargs: Any, body: Any) -> None:
    seen: list[httpx.Request] = []
    data = {**HALT_JSON, "flattening": True} if kwargs.get("flatten") else HALT_JSON
    assert _halt(mode, data, seen, **kwargs) == data
    assert [json.loads(req.content) for req in seen] == [body]
    assert seen[0].url.path == f"{ROOT}/runs/{STRATEGY_ID}/live/halt"
    assert seen[0].headers["idempotency-key"] == "halt-1"
    assert seen[0].headers["x-predictefy-agents-contract"] == "agents-v1.3"


@pytest.mark.parametrize("status", ["starting", "running", "flattening", "halted", "killed"])
def test_halt_accepts_flattening_alongside_the_other_run_statuses(mode: str, status: str) -> None:
    data = {**HALT_JSON, "run": {**HALT_JSON["run"], "status": status}, "flattening": status == "flattening"}
    assert _halt(mode, data, [], flatten=True) == data


@pytest.mark.parametrize(
    "bad",
    [
        {**HALT_JSON, "flattening": "true"},
        {**HALT_JSON, "flattening": 1},
        {**HALT_JSON, "run": {**HALT_JSON["run"], "status": "flattened"}},
        {**HALT_JSON, "run": {**HALT_JSON["run"], "live": {**LIVE_STATE, "tradingState": "FLATTENING"}}},
        {**HALT_JSON, "run": {**HALT_JSON["run"], "live": {**LIVE_STATE, "haltReason": "flatten"}}},
        {**HALT_JSON, "liveCancelSummary": {**CANCEL_SUMMARY, "total": 2}},
        {**HALT_JSON, "positionsLeftOpen": None},
        {**HALT_JSON, "positionsFinal": None},
    ],
)
def test_halt_rejects_malformed_responses(mode: str, bad: Any) -> None:
    with pytest.raises(NetworkError) as caught:
        _halt(mode, bad, [], flatten=True)
    assert caught.value.code == "INVALID_RESPONSE"


def _without(data: dict[str, Any], key: str) -> dict[str, Any]:
    return {k: v for k, v in data.items() if k != key}


def _assert_halt_rejected(mode: str, bad: Any) -> None:
    with pytest.raises(NetworkError) as caught:
        _halt(mode, bad, [], flatten=True)
    assert caught.value.code == "INVALID_RESPONSE"


@pytest.mark.parametrize("parent", ["result", "run", "summary", "live"])
def test_halt_rejects_a_response_missing_any_required_field(mode: str, parent: str) -> None:
    source = {"result": HALT_JSON, "run": LIVE_RUN, "summary": RUN_SUMMARY, "live": LIVE_STATE}[parent]
    for key in source:
        part = _without(source, key)
        run = part if parent == "run" else {**LIVE_RUN, parent: part}
        _assert_halt_rejected(mode, part if parent == "result" else {**HALT_JSON, "run": run})


@pytest.mark.parametrize(
    "bad",
    [
        {"strategyId": " "}, {"revision": 0}, {"revision": True}, {"revision": 1.0}, {"definitionHash": ""},
        {"mode": "paper"}, {"statusReason": 1}, {"readinessId": None}, {"killEpoch": -1}, {"lastSeq": 1e308},
        {"assumptions": None}, {"assumptions": [None]}, {"createdAt": None}, {"startedAt": 1}, {"endedAt": ""},
        {"summary": None}, {"summary": {**RUN_SUMMARY, "cashMicros": 0.5}},
        {"summary": {**RUN_SUMMARY, "fillCount": -1}}, {"live": None},
    ],
)
def test_halt_rejects_a_malformed_run_envelope(mode: str, bad: dict[str, Any]) -> None:
    _assert_halt_rejected(mode, {**HALT_JSON, "run": {**LIVE_RUN, **bad}})


@pytest.mark.parametrize(
    "bad",
    [
        None, {}, [], "position", *(_without(POSITION, key) for key in POSITION),
        {**POSITION, "venue": " "}, {**POSITION, "marketId": 1}, {**POSITION, "outcomeId": None},
        {**POSITION, "sizeMicros": -1}, {**POSITION, "sizeMicros": "5"}, {**POSITION, "sizeMicros": True},
        {**POSITION, "avgCostMicros": 1e308}, {**POSITION, "avgCostMicros": None},
    ],
)
def test_halt_rejects_malformed_positions_left_open(mode: str, bad: Any) -> None:
    positions = [POSITION, bad]  # A bad entry after a good one must still be found.
    _assert_halt_rejected(mode, {**HALT_JSON, "positionsLeftOpen": positions})
    live = {**LIVE_STATE, "positionsLeftOpen": positions}
    _assert_halt_rejected(mode, {**HALT_JSON, "run": {**LIVE_RUN, "live": live}})


@pytest.mark.parametrize(
    "bad_kwargs",
    [{"flatten": "true"}, {"flatten": 1}, {"confirm": False}, {"confirm": 1}, {"reason": " "}, {"run_id": "../x"}],
)
def test_halt_rejects_bad_arguments_before_network(mode: str, bad_kwargs: dict[str, Any]) -> None:
    seen: list[httpx.Request] = []
    with pytest.raises(ValidationError):
        _halt(mode, HALT_JSON, seen, **bad_kwargs)
    assert seen == []


def _portal_call(mode: str, method: str, data: Any, seen: list[Any], *args: Any, **kwargs: Any) -> Any:
    def handler(req: httpx.Request) -> httpx.Response:
        seen.append(json.loads(req.content))
        return httpx.Response(200, json={"ok": True, "data": data})

    options: dict[str, Any] = {
        "base_url": "https://portal.invalid", "api_key": "k", "transport": httpx.MockTransport(handler),
    }
    if mode == "sync":
        with closing(LiveHttpClient(**options)) as http:
            return getattr(AgentsLiveClient(http), method)(STRATEGY_ID, *args, **kwargs)

    async def _run() -> Any:
        http = AsyncLiveHttpClient(**options)
        try:
            return await getattr(AsyncAgentsLiveClient(http), method)(STRATEGY_ID, *args, **kwargs)
        finally:
            await http.close()

    return asyncio.run(_run())


@pytest.mark.parametrize(
    ("args", "kwargs", "sent"),
    [
        ((), {"flatten": True}, {"confirm": True, "flatten": True}),
        ((), {"flatten": False}, {"confirm": True, "flatten": False}),
        ((), {"flatten": None}, {"confirm": True}),
        (({"confirm": True, "flatten": True},), {}, {"confirm": True, "flatten": True}),
        (({"confirm": True, "flatten": None},), {}, {"confirm": True}),
        (({"confirm": True, "reason": "exit"},), {"flatten": True}, {"confirm": True, "reason": "exit", "flatten": True}),
        (({"confirm": True, "flatten": True},), {"flatten": False}, {"confirm": True, "flatten": False}),
    ],
)
def test_portal_client_round_trips_flatten_and_flattening(mode: str, args: Any, kwargs: Any, sent: Any) -> None:
    seen: list[Any] = []
    original = json.dumps(args)
    data = {**HALT_JSON, "flattening": True} if sent.get("flatten") else HALT_JSON
    assert _portal_call(mode, "halt_live_run", data, seen, *args, **kwargs) == data
    assert seen == [sent]
    assert json.dumps(args) == original  # The caller's body is not changed.


@pytest.mark.parametrize("bad", ["true", 1, 0, [], {}, float("nan"), 1e308])
def test_portal_client_rejects_a_bad_flatten_before_network(mode: str, bad: Any) -> None:
    seen: list[Any] = []
    for args, kwargs in (((), {"flatten": bad}), (({"confirm": True, "flatten": bad},), {})):
        with pytest.raises(ValidationError):
            _portal_call(mode, "halt_live_run", HALT_JSON, seen, *args, **kwargs)
    assert seen == []


def test_flatten_types_apply_to_halt_and_not_to_kill() -> None:
    assert "flatten" in predictefy.LiveHaltBody.__optional_keys__
    assert "flatten" not in predictefy.LiveStopBody.__annotations__
    assert "flattening" in predictefy.HaltLiveRunResult.__optional_keys__
    assert "flattening" not in predictefy.KillLiveRunResult.__annotations__
    assert "flatten" not in inspect.signature(AgentsLiveClient.kill_live_run).parameters
    assert get_type_hints(predictefy.LiveRunEnvelope)["status"] == predictefy.LiveRunStatus


def test_strict_reconciliation_accepts_flattening_and_owner_flatten() -> None:
    parsed = parse_live_reconciliation_response({"live": LIVE_STATE})["live"]
    assert (parsed["tradingState"], parsed["haltReason"]) == ("flattening", "OWNER_FLATTEN")
    for bad in ({"tradingState": "flatten"}, {"tradingState": None}, {"haltReason": "FLATTENING"}):
        with pytest.raises(NetworkError):
            parse_live_reconciliation_response({"live": {**LIVE_STATE, **bad}})


# -- Exports, sync/async parity, LOC, and hygiene guards -----------------------


def test_ta3_exports_parity_and_file_hygiene() -> None:
    expected = {
        "AgentAutoPreviewOutcome",
        "AgentPreviewBacktestFill",
        "AgentPreviewBacktestMetrics",
        "AgentPreviewBacktestResponse",
        "ClonePublicTemplateResult",
        "HaltOrFlattenResult",
        "LiveHaltBody",
        "LiveRunStatus",
        "PreviewBacktestResult",
        "PreviewBacktestSplitMetrics",
        "async_clone_public_template",
        "async_halt_live_run",
        "async_preview_backtest",
        "clone_public_template",
        "halt_live_run",
        "parse_live_eligibility",
        "preview_backtest",
    }
    assert expected <= set(predictefy.__all__)
    for name in expected:
        assert hasattr(predictefy, name)

    assert inspect.signature(preview_backtest) == inspect.signature(async_preview_backtest)
    assert inspect.signature(clone_public_template) == inspect.signature(async_clone_public_template)
    assert inspect.signature(halt_live_run) == inspect.signature(async_halt_live_run)
    assert inspect.iscoroutinefunction(async_preview_backtest)
    assert inspect.iscoroutinefunction(async_clone_public_template)

    root = Path(__file__).resolve().parents[1]
    ta3_mod = root / "src/predictefy/agents_ta3.py"
    assert len(ta3_mod.read_text(encoding="utf-8").splitlines()) <= 600

    forbidden_venue_a, forbidden_venue_b = "kal" + "shi", "poly" + "market"
    for path in (
        ta3_mod,
        root / "src/predictefy/agents_live_types.py",
        Path(__file__).resolve(),
    ):
        text = path.read_text(encoding="utf-8")
        assert "\u2014" not in text, path.name
        assert forbidden_venue_a not in text.lower(), path.name
        assert forbidden_venue_b not in text.lower(), path.name
