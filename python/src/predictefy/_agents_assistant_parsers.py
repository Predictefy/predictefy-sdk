"""Fail-closed response parsers for ``AgentsAssistantClient`` and ``AsyncAgentsAssistantClient``.

Validates the Portal assistant proposal envelope shape defined in
``apps/web/src/lib/platform-api/agents-contract/assistant.mjs`` and raises
:class:`NetworkError` with ``code="INVALID_RESPONSE"`` on missing fields, wrong types,
non-finite numbers, or violated proposal invariants.
"""

from __future__ import annotations

import math
from typing import Any, Literal, Mapping, Optional, TypedDict

from .errors import NetworkError

_PROPOSAL_STATUSES = frozenset({"proposed", "applied", "rejected", "expired", "superseded"})
_REPLY_KINDS = frozenset({"proposal", "explanation", "clarification", "refusal"})
_FORBIDDEN_JSON_KEYS = frozenset({"__proto__", "constructor", "prototype"})
_MAX_JSON_DEPTH = 32
_RISK_LEVELS = frozenset({"lower", "neutral", "higher"})
_AGENT_MODES = frozenset({"alerts", "paper"})
_PORT_TYPES = frozenset(
    {"BookPair", "BookSet", "Book", "TradeWindow", "CostedEdge", "QuotePlan", "Digest", "Signal"}
)
_OUTCOME_ROLES = frozenset({"yes", "no", "up", "down"})
_CHANGE_OPS = frozenset(
    {"set_param", "set_mode", "set_venues", "add_target", "remove_target", "replace_target"}
)
_AUTO_PREVIEW_STATUSES = frozenset(
    {"attached", "skipped", "invalid_draft", "budget_exhausted", "failed"}
)
_SETTLEMENT_STATUSES = frozenset({"settled", "void", "open", "pending"})
_MAX_PREVIEW_WINDOW_HOURS = 168
_MAX_SAFE_INT = 2**53 - 1
_MAX_REVISION = 2_147_483_647

_PROPOSAL_REQUIRED_KEYS = (
    "id",
    "status",
    "strategyId",
    "baseRevision",
    "baseDefinitionHash",
    "newAgent",
    "before",
    "after",
    "changes",
    "explanation",
    "riskImpact",
    "expiresAt",
    "createdAt",
    "appliedStrategyId",
    "appliedRevision",
)
_DEFINITION_REQUIRED_KEYS = (
    "schemaVersion",
    "template",
    "nodes",
    "edges",
    "params",
    "venues",
    "targets",
    "permissionRefs",
)
_CHANGE_REQUIRED_KEYS = ("op", "path", "label", "unit", "before", "after")
_RISK_REQUIRED_KEYS = ("level", "exposureCents", "lossCents", "modeChange", "notes")


class AgentPreviewBacktestMetrics(TypedDict):
    netPnlMicros: int
    returnBps: Optional[int]
    winRateBps: Optional[int]
    maxDrawdownBps: Optional[int]
    totalFeesMicros: int
    tradeCount: int


class _PreviewFill(TypedDict):
    seq: int
    eventTs: str
    venue: str
    marketId: str
    outcomeId: str
    side: Literal["buy", "sell"]
    priceMicros: int
    sizeMicros: int
    feeMicros: int
    realizedPnlMicros: Optional[int]


class AgentPreviewBacktestFill(_PreviewFill, total=False):
    """One fill of an assistant preview, with its settlement and later prices when known."""

    marketTitle: Optional[str]
    reason: Optional[str]
    settlementStatus: Optional[Literal["settled", "void", "open", "pending"]]
    settlementPriceMicros: Optional[int]
    markout5mPriceMicros: Optional[int]
    markout1hPriceMicros: Optional[int]
    markout5mBps: Optional[int]
    markout1hBps: Optional[int]
    closePriceMicros: Optional[int]


class AgentPreviewBacktestResponse(TypedDict):
    """The preview the assistant attaches. It is smaller than ``PreviewBacktestResult``."""

    previewId: str
    oosMode: Literal["continuous"]
    windowHours: int
    splitTsMs: Optional[int]
    inSample: AgentPreviewBacktestMetrics
    outOfSample: AgentPreviewBacktestMetrics
    totalFeesMicros: int
    coveragePctBps: int
    truncated: bool
    sampleFills: list[AgentPreviewBacktestFill]


class _AutoPreviewReason(TypedDict, total=False):
    reason: Optional[str]


class AgentAutoPreviewOutcome(_AutoPreviewReason):
    """Outcome of the automatic preview. ``preview`` is None unless ``status`` is ``attached``."""

    status: Literal["attached", "skipped", "invalid_draft", "budget_exhausted", "failed"]
    preview: Optional[AgentPreviewBacktestResponse]


def _bad(status: int, message: str) -> NetworkError:
    return NetworkError(status=status, code="INVALID_RESPONSE", message=message, retryable=False)


def _map(val: object, name: str, status: int) -> Mapping[str, Any]:
    if not isinstance(val, Mapping):
        raise _bad(status, f"Invalid assistant response: expected object for {name}")
    return val


def _list(val: object, name: str, status: int) -> list[Any]:
    if not isinstance(val, list):
        raise _bad(status, f"Invalid assistant response: expected list for {name}")
    return val


def _keys(obj: Mapping[str, Any], required: tuple[str, ...], name: str, status: int) -> None:
    missing = [key for key in required if key not in obj]
    if missing:
        raise _bad(
            status,
            f"Invalid assistant response: {name} missing required field(s): {', '.join(missing)}",
        )


def _str(val: object, name: str, status: int, *, allow_empty: bool = False) -> str:
    if type(val) is not str:
        raise _bad(status, f"Invalid assistant response: expected string for {name}")
    if not allow_empty and not val.strip():
        raise _bad(status, f"Invalid assistant response: expected non-empty string for {name}")
    return val


def _opt_str(val: object, name: str, status: int, *, allow_empty: bool = False) -> str | None:
    return None if val is None else _str(val, name, status, allow_empty=allow_empty)


def _enum(val: object, allowed: frozenset[str], name: str, status: int) -> str:
    text = _str(val, name, status)
    if text not in allowed:
        raise _bad(status, f"Invalid assistant response: unexpected enum value for {name}")
    return text


def _int(
    val: object,
    name: str,
    status: int,
    *,
    lo: int | None = None,
    hi: int | None = None,
) -> int:
    if isinstance(val, bool) or type(val) is not int:
        raise _bad(status, f"Invalid assistant response: expected integer for {name}")
    if lo is not None and val < lo:
        raise _bad(status, f"Invalid assistant response: {name} out of bounds")
    if hi is not None and val > hi:
        raise _bad(status, f"Invalid assistant response: {name} out of bounds")
    return val


def _opt_rev(val: object, name: str, status: int) -> int | None:
    return None if val is None else _int(val, name, status, lo=1, hi=_MAX_REVISION)


def _finite_number(val: object, name: str, status: int) -> int | float:
    if (
        isinstance(val, bool)
        or type(val) not in (int, float)
        or (isinstance(val, float) and not math.isfinite(val))
    ):
        raise _bad(status, f"Invalid assistant response: expected finite number for {name}")
    return val


def _opt_finite_number(val: object, name: str, status: int) -> int | float | None:
    return None if val is None else _finite_number(val, name, status)


def _str_list(val: object, name: str, status: int, *, allow_empty_item: bool = False) -> None:
    for idx, item in enumerate(_list(val, name, status)):
        _str(item, f"{name}[{idx}]", status, allow_empty=allow_empty_item)


def _parse_target(val: object, name: str, status: int) -> None:
    target = _map(val, name, status)
    kind = target.get("kind")
    if kind == "cluster":
        _keys(target, ("kind", "clusterId"), name, status)
        _str(target["clusterId"], f"{name}.clusterId", status)
        return
    if kind == "outcome":
        _keys(target, ("kind", "venue", "marketId", "outcomeId"), name, status)
        _str(target["venue"], f"{name}.venue", status)
        _str(target["marketId"], f"{name}.marketId", status)
        _str(target["outcomeId"], f"{name}.outcomeId", status)
        return
    if kind == "watchlist":
        _keys(target, ("kind", "markets"), name, status)
        for idx, market in enumerate(_list(target["markets"], f"{name}.markets", status)):
            ref = _map(market, f"{name}.markets[{idx}]", status)
            _keys(ref, ("venue", "marketId"), f"{name}.markets[{idx}]", status)
            _str(ref["venue"], f"{name}.markets[{idx}].venue", status)
            _str(ref["marketId"], f"{name}.markets[{idx}].marketId", status)
        return
    if kind == "series":
        if set(target) != {"kind", "venue", "seriesId", "intervalSeconds", "outcomeRole"}:
            raise _bad(status, f"Invalid assistant response: invalid series fields for {name}")
        _str(target["venue"], f"{name}.venue", status)
        _str(target["seriesId"], f"{name}.seriesId", status)
        _int(target["intervalSeconds"], f"{name}.intervalSeconds", status, lo=1, hi=_MAX_SAFE_INT)
        _enum(target["outcomeRole"], _OUTCOME_ROLES, f"{name}.outcomeRole", status)
        return
    raise _bad(status, f"Invalid assistant response: unknown target kind for {name}")


def _parse_node(val: object, name: str, status: int) -> None:
    node = _map(val, name, status)
    _keys(node, ("id", "type"), name, status)
    _str(node["id"], f"{name}.id", status)
    node_type = node["type"]
    if node_type == "Data":
        _keys(node, ("adapter", "out"), name, status)
        _str(node["adapter"], f"{name}.adapter", status)
        _enum(node["out"], _PORT_TYPES, f"{name}.out", status)
        return
    if node_type == "Model":
        _keys(node, ("adapter", "in", "out"), name, status)
        _str(node["adapter"], f"{name}.adapter", status)
        _enum(node["in"], _PORT_TYPES, f"{name}.in", status)
        _enum(node["out"], _PORT_TYPES, f"{name}.out", status)
        return
    if node_type == "Strategy":
        _keys(node, ("adapter", "in", "out"), name, status)
        _str(node["adapter"], f"{name}.adapter", status)
        _enum(node["in"], _PORT_TYPES, f"{name}.in", status)
        if node["out"] != "Signal":
            raise _bad(status, f"Invalid assistant response: invalid {name}.out")
        return
    if node_type == "Order":
        _keys(node, ("in", "mode"), name, status)
        if node["in"] != "Signal":
            raise _bad(status, f"Invalid assistant response: invalid {name}.in")
        _enum(node["mode"], _AGENT_MODES, f"{name}.mode", status)
        return
    raise _bad(status, f"Invalid assistant response: unknown node type for {name}")


def _parse_strategy_definition(val: object, name: str, status: int) -> None:
    definition = _map(val, name, status)
    _keys(definition, _DEFINITION_REQUIRED_KEYS, name, status)
    if _int(definition["schemaVersion"], f"{name}.schemaVersion", status) != 1:
        raise _bad(status, f"Invalid assistant response: {name}.schemaVersion must be 1")
    _str(definition["template"], f"{name}.template", status)
    for idx, node in enumerate(_list(definition["nodes"], f"{name}.nodes", status)):
        _parse_node(node, f"{name}.nodes[{idx}]", status)
    for idx, edge in enumerate(_list(definition["edges"], f"{name}.edges", status)):
        pair = _list(edge, f"{name}.edges[{idx}]", status)
        if len(pair) != 2:
            raise _bad(status, f"Invalid assistant response: {name}.edges[{idx}] must have 2 ids")
        _str(pair[0], f"{name}.edges[{idx}][0]", status)
        _str(pair[1], f"{name}.edges[{idx}][1]", status)
    params = _map(definition["params"], f"{name}.params", status)
    for key, param_val in params.items():
        _str(key, f"{name}.params key", status)
        if type(param_val) is not str:
            _finite_number(param_val, f"{name}.params.{key}", status)
    _str_list(definition["venues"], f"{name}.venues", status)
    for idx, target in enumerate(_list(definition["targets"], f"{name}.targets", status)):
        _parse_target(target, f"{name}.targets[{idx}]", status)
    if len(_list(definition["permissionRefs"], f"{name}.permissionRefs", status)) != 0:
        raise _bad(status, f"Invalid assistant response: {name}.permissionRefs must be empty")


def _parse_change(val: object, name: str, status: int) -> None:
    change = _map(val, name, status)
    _keys(change, _CHANGE_REQUIRED_KEYS, name, status)
    op = _enum(change["op"], _CHANGE_OPS, f"{name}.op", status)
    path = _str(change["path"], f"{name}.path", status)
    _str(change["label"], f"{name}.label", status, allow_empty=True)
    if op == "set_param":
        _opt_str(change["unit"], f"{name}.unit", status, allow_empty=True)
        _opt_finite_number(change["before"], f"{name}.before", status)
        _finite_number(change["after"], f"{name}.after", status)
        return
    if change["unit"] is not None:
        raise _bad(status, f"Invalid assistant response: {name}.unit must be null")
    if op == "set_mode":
        _enum(change["before"], _AGENT_MODES, f"{name}.before", status)
        _enum(change["after"], _AGENT_MODES, f"{name}.after", status)
        return
    if op == "set_venues":
        if path != "/venues":
            raise _bad(status, f"Invalid assistant response: {name}.path must be '/venues'")
        _str_list(change["before"], f"{name}.before", status)
        _str_list(change["after"], f"{name}.after", status)
        return
    if path != "/targets":
        raise _bad(status, f"Invalid assistant response: {name}.path must be '/targets'")
    if change["before"] is not None:
        _parse_target(change["before"], f"{name}.before", status)
    if change["after"] is not None:
        _parse_target(change["after"], f"{name}.after", status)


def _parse_risk_impact(val: object, name: str, status: int) -> None:
    risk = _map(val, name, status)
    _keys(risk, _RISK_REQUIRED_KEYS, name, status)
    _enum(risk["level"], _RISK_LEVELS, f"{name}.level", status)
    for field in ("exposureCents", "lossCents"):
        bounds = _map(risk[field], f"{name}.{field}", status)
        _keys(bounds, ("before", "after"), f"{name}.{field}", status)
        _opt_finite_number(bounds["before"], f"{name}.{field}.before", status)
        _opt_finite_number(bounds["after"], f"{name}.{field}.after", status)
    if risk["modeChange"] is not None:
        mc = _map(risk["modeChange"], f"{name}.modeChange", status)
        _keys(mc, ("before", "after"), f"{name}.modeChange", status)
        _enum(mc["before"], _AGENT_MODES, f"{name}.modeChange.before", status)
        _enum(mc["after"], _AGENT_MODES, f"{name}.modeChange.after", status)
    _str_list(risk["notes"], f"{name}.notes", status, allow_empty_item=True)


def parse_assistant_proposal_response(data: object, status: int) -> dict[str, Any]:
    """Validate ``{ proposal: AgentsProposal }`` from GET /proposals/{id} and POST .../reject."""
    root = _map(data, "data", status)
    _keys(root, ("proposal",), "data", status)
    proposal = _map(root["proposal"], "data.proposal", status)
    _keys(proposal, _PROPOSAL_REQUIRED_KEYS, "data.proposal", status)

    _str(proposal["id"], "data.proposal.id", status)
    _enum(proposal["status"], _PROPOSAL_STATUSES, "data.proposal.status", status)
    strategy_id = _opt_str(proposal["strategyId"], "data.proposal.strategyId", status)
    base_revision = _opt_rev(proposal["baseRevision"], "data.proposal.baseRevision", status)
    base_hash = _opt_str(
        proposal["baseDefinitionHash"], "data.proposal.baseDefinitionHash", status
    )
    new_agent = proposal["newAgent"]
    before = proposal["before"]

    if new_agent is not None:
        selected = _map(new_agent, "data.proposal.newAgent", status)
        _keys(selected, ("templateSlug",), "data.proposal.newAgent", status)
        _str(selected["templateSlug"], "data.proposal.newAgent.templateSlug", status)
        if any(item is not None for item in (strategy_id, base_revision, base_hash, before)):
            raise _bad(
                status,
                "Invalid assistant response: template proposal must not carry strategy base fields",
            )
    else:
        if any(item is None for item in (strategy_id, base_revision, base_hash, before)):
            raise _bad(
                status,
                "Invalid assistant response: strategy proposal must carry strategy base fields",
            )

    if before is not None:
        _parse_strategy_definition(before, "data.proposal.before", status)
    _parse_strategy_definition(proposal["after"], "data.proposal.after", status)

    for idx, change in enumerate(_list(proposal["changes"], "data.proposal.changes", status)):
        _parse_change(change, f"data.proposal.changes[{idx}]", status)

    _str(proposal["explanation"], "data.proposal.explanation", status, allow_empty=True)
    _parse_risk_impact(proposal["riskImpact"], "data.proposal.riskImpact", status)
    _str(proposal["expiresAt"], "data.proposal.expiresAt", status)
    _str(proposal["createdAt"], "data.proposal.createdAt", status)
    _opt_str(proposal["appliedStrategyId"], "data.proposal.appliedStrategyId", status)
    _opt_rev(proposal["appliedRevision"], "data.proposal.appliedRevision", status)

    return dict(root)


def validate_safe_json_object(value: object, name: str) -> dict[str, Any]:
    """Ensure ``value`` is a plain JSON-safe mapping with finite numbers and bounded depth."""
    if not isinstance(value, Mapping):
        raise ValueError(f"{name} must be a plain JSON object")

    def _check(node: object, depth: int) -> Any:
        if depth > _MAX_JSON_DEPTH:
            raise ValueError(f"{name} is nested too deeply")
        if node is None or type(node) in (bool, int, str):
            return node
        if type(node) is float:
            if not math.isfinite(node):
                raise ValueError(f"{name} must not contain non-finite numbers")
            return node
        if isinstance(node, Mapping):
            out: dict[str, Any] = {}
            for key, item in node.items():
                if type(key) is not str:
                    raise ValueError(f"{name} keys must be strings")
                if key in _FORBIDDEN_JSON_KEYS:
                    raise ValueError(f"{name} contains forbidden key: {key}")
                out[key] = _check(item, depth + 1)
            return out
        if isinstance(node, (list, tuple)):
            return [_check(item, depth + 1) for item in node]
        raise ValueError(f"{name} contains non-JSON value of type {type(node).__name__}")

    return _check(value, 0)


def parse_suggested_prompts(reply: Mapping[str, Any], status: int = 200) -> tuple[str, ...] | None:
    """Parse optional ``suggestedPrompts`` from an assistant reply into a tuple of strings."""
    if "suggestedPrompts" not in reply or reply["suggestedPrompts"] is None:
        return None
    raw = _list(reply["suggestedPrompts"], "data.reply.suggestedPrompts", status)
    prompts = tuple(
        _str(item, f"data.reply.suggestedPrompts[{idx}]", status) for idx, item in enumerate(raw)
    )
    return prompts


def _parse_preview_fill(val: object, name: str, status: int) -> None:
    fill = _map(val, name, status)
    _keys(fill, tuple(_PreviewFill.__annotations__), name, status)
    # The server cleans these texts and can leave them blank.
    for key in ("eventTs", "venue", "marketId", "outcomeId"):
        _str(fill[key], f"{name}.{key}", status, allow_empty=True)
    _enum(fill["side"], frozenset({"buy", "sell"}), f"{name}.side", status)
    _int(fill["priceMicros"], f"{name}.priceMicros", status)
    for key in ("seq", "sizeMicros", "feeMicros"):
        _int(fill[key], f"{name}.{key}", status, lo=0)
    for key in ("marketTitle", "reason"):
        _opt_str(fill.get(key), f"{name}.{key}", status, allow_empty=True)
    if fill.get("settlementStatus") is not None:
        _enum(fill["settlementStatus"], _SETTLEMENT_STATUSES, f"{name}.settlementStatus", status)
    for key in (
        "realizedPnlMicros", "settlementPriceMicros", "markout5mPriceMicros",
        "markout1hPriceMicros", "markout5mBps", "markout1hBps", "closePriceMicros",
    ):
        if fill.get(key) is not None:
            _int(fill[key], f"{name}.{key}", status)


def _parse_auto_preview(val: object, status: int) -> None:
    """Validate the ``autoPreview`` that ``attachAutoPreviewToDraft`` adds to the reply."""
    name = "data.reply.autoPreview"
    outcome = _map(val, name, status)
    _keys(outcome, ("status", "preview"), name, status)
    attached = _enum(outcome["status"], _AUTO_PREVIEW_STATUSES, f"{name}.status", status) == "attached"
    _opt_str(outcome.get("reason"), f"{name}.reason", status, allow_empty=True)
    if attached != (outcome["preview"] is not None):
        raise _bad(status, f"Invalid assistant response: {name}.preview must be set only when attached")
    if not attached:
        return
    name = f"{name}.preview"
    preview = _map(outcome["preview"], name, status)
    _keys(preview, tuple(AgentPreviewBacktestResponse.__annotations__), name, status)
    _str(preview["previewId"], f"{name}.previewId", status, allow_empty=True)
    _enum(preview["oosMode"], frozenset({"continuous"}), f"{name}.oosMode", status)
    _int(preview["windowHours"], f"{name}.windowHours", status, lo=1, hi=_MAX_PREVIEW_WINDOW_HOURS)
    if preview["splitTsMs"] is not None:
        _int(preview["splitTsMs"], f"{name}.splitTsMs", status)
    for split in ("inSample", "outOfSample"):
        metrics = _map(preview[split], f"{name}.{split}", status)
        _keys(metrics, tuple(AgentPreviewBacktestMetrics.__annotations__), f"{name}.{split}", status)
        _int(metrics["netPnlMicros"], f"{name}.{split}.netPnlMicros", status)
        for key in ("totalFeesMicros", "tradeCount"):
            _int(metrics[key], f"{name}.{split}.{key}", status, lo=0)
        for key in ("returnBps", "winRateBps", "maxDrawdownBps"):
            if metrics[key] is not None:
                _int(metrics[key], f"{name}.{split}.{key}", status)
    _int(preview["totalFeesMicros"], f"{name}.totalFeesMicros", status, lo=0)
    _int(preview["coveragePctBps"], f"{name}.coveragePctBps", status, lo=0, hi=10_000)
    if type(preview["truncated"]) is not bool:
        raise _bad(status, f"Invalid assistant response: expected boolean for {name}.truncated")
    for idx, fill in enumerate(_list(preview["sampleFills"], f"{name}.sampleFills", status)):
        _parse_preview_fill(fill, f"{name}.sampleFills[{idx}]", status)


def parse_assistant_message_response(data: object, status: int) -> dict[str, Any]:
    """Validate ``{ reply, proposal }`` from POST /assistant/messages, including TA3 fields."""
    root = _map(data, "data", status)
    _keys(root, ("reply", "proposal"), "data", status)
    reply_in = _map(root["reply"], "data.reply", status)
    _keys(reply_in, ("kind", "text"), "data.reply", status)
    _enum(reply_in["kind"], _REPLY_KINDS, "data.reply.kind", status)
    _str(reply_in["text"], "data.reply.text", status, allow_empty=True)
    if "missingInputs" in reply_in and reply_in["missingInputs"] is not None:
        _str_list(reply_in["missingInputs"], "data.reply.missingInputs", status)
    if "issues" in reply_in and reply_in["issues"] is not None:
        for idx, issue in enumerate(_list(reply_in["issues"], "data.reply.issues", status)):
            _map(issue, f"data.reply.issues[{idx}]", status)
    if "autoPreview" in reply_in and reply_in["autoPreview"] is not None:
        _parse_auto_preview(reply_in["autoPreview"], status)

    reply_out = dict(reply_in)
    if "suggestedPrompts" in reply_in:
        parsed_prompts = parse_suggested_prompts(reply_in, status)
        reply_out["suggested_prompts"] = parsed_prompts
        if parsed_prompts is not None:
            reply_out["suggestedPrompts"] = list(parsed_prompts)

    proposal = root["proposal"]
    if proposal is not None:
        _map(proposal, "data.proposal", status)

    out = dict(root)
    out["reply"] = reply_out
    return out
