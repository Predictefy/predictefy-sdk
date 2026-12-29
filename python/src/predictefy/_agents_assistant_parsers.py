"""Fail-closed response parsers for ``AgentsAssistantClient`` and ``AsyncAgentsAssistantClient``.

Validates the Portal assistant proposal envelope shape defined in
``apps/web/src/lib/platform-api/agents-contract/assistant.mjs`` and raises
:class:`NetworkError` with ``code="INVALID_RESPONSE"`` on missing fields, wrong types,
non-finite numbers, or violated proposal invariants.
"""

from __future__ import annotations

import math
from typing import Any, Mapping

from .errors import NetworkError

_PROPOSAL_STATUSES = frozenset({"proposed", "applied", "rejected", "expired", "superseded"})
_RISK_LEVELS = frozenset({"lower", "neutral", "higher"})
_AGENT_MODES = frozenset({"alerts", "paper"})
_PORT_TYPES = frozenset(
    {"BookPair", "BookSet", "Book", "TradeWindow", "CostedEdge", "QuotePlan", "Digest", "Signal"}
)
_OUTCOME_ROLES = frozenset({"yes", "no", "up", "down"})
_CHANGE_OPS = frozenset(
    {"set_param", "set_mode", "set_venues", "add_target", "remove_target", "replace_target"}
)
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
