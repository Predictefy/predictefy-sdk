"""Domain request and query builders for ``AgentsV2Client`` (sweeps, proposals, sharing)."""

from __future__ import annotations

from typing import Any, Mapping, Optional, Sequence

from ._agents_v2_guards import (
    MAX_SAFE_INT,
    _fail,
    _has_control_chars,
    build_page_query,
    validate_confirm_true,
    validate_finite_json,
    validate_int,
    validate_optional_str,
    validate_path_id,
    validate_rfc3339,
    validate_sha256_hash,
)

MAX_SWEEP_AXES = 4
MAX_AXIS_VALUES = 20
MAX_AXIS_PATH_LENGTH = 120
MAX_SWEEP_COMBINATIONS = 500
MAX_SWEEP_INDEX = 499
MIN_INITIAL_CASH_CENTS = 100
MAX_INITIAL_CASH_CENTS = 100_000_000
MAX_MIN_FILLS = 20_000
MAX_MIN_COVERAGE_PCT = 100
MAX_DRAWDOWN_CENTS = 100_000_000
MAX_PROPOSAL_CHANGES = 20
MAX_NOTE_LENGTH = 500
MAX_NAME_LENGTH = 80
MAX_CODE_SOURCE_BYTES = 8_192
MAX_CODE_PATCH_BYTES = 16_384

SWEEP_METRICS = frozenset({"returnBps", "realizedPnlMicros", "maxDrawdownMicros", "feesMicros"})
SWEEP_SORTS = frozenset({"rank", "index"})
PROPOSAL_STATUSES = frozenset({"proposed", "applied", "rejected", "expired", "superseded"})
PROPOSAL_KINDS = frozenset({"definition", "rules", "code"})
SHARE_ACCESS_LEVELS = frozenset({"viewer", "editor"})
RULE_CHANGE_MODES = frozenset({"alerts", "paper"})
RULE_MATCH_MODES = frozenset({"all", "any"})


def _validate_sweep_axis(axis: object, index: int, seen_paths: set[str]) -> tuple[dict[str, Any], int]:
    if not isinstance(axis, Mapping):
        raise _fail("SWEEP_GRID_INVALID", f"axes[{index}] must be an object")
    keys = set(axis.keys())
    raw_path = axis.get("path")
    if (
        type(raw_path) is not str
        or not raw_path
        or len(raw_path) > MAX_AXIS_PATH_LENGTH
        or _has_control_chars(raw_path)
        or raw_path.strip() != raw_path
    ):
        raise _fail("SWEEP_GRID_INVALID", f"axes[{index}].path must be a non-empty string <= 120 chars")
    if raw_path in seen_paths:
        raise _fail("SWEEP_GRID_INVALID", f"duplicate axis path {raw_path!r}")
    seen_paths.add(raw_path)

    if keys == {"path", "values"}:
        raw_values = axis["values"]
        if not isinstance(raw_values, (list, tuple)) or not (1 <= len(raw_values) <= MAX_AXIS_VALUES):
            raise _fail("SWEEP_GRID_INVALID", f"axes[{index}].values must hold 1..{MAX_AXIS_VALUES} unique ints")
        parsed: list[int] = []
        seen_vals: set[int] = set()
        for val_idx, item in enumerate(raw_values):
            iv = validate_int(
                item, f"axes[{index}].values[{val_idx}]", min_value=-MAX_SAFE_INT, max_value=MAX_SAFE_INT
            )
            if iv in seen_vals:
                raise _fail("SWEEP_GRID_INVALID", f"axes[{index}].values must be unique")
            seen_vals.add(iv)
            parsed.append(iv)
        return {"path": raw_path, "values": parsed}, len(parsed)

    if keys == {"path", "from", "to", "step"}:
        start = validate_int(axis["from"], f"axes[{index}].from", min_value=-MAX_SAFE_INT, max_value=MAX_SAFE_INT)
        stop = validate_int(axis["to"], f"axes[{index}].to", min_value=-MAX_SAFE_INT, max_value=MAX_SAFE_INT)
        step = validate_int(axis["step"], f"axes[{index}].step", min_value=1, max_value=MAX_SAFE_INT)
        if start > stop:
            raise _fail("SWEEP_GRID_INVALID", f"axes[{index}].from must be <= to")
        span = stop - start
        if span % step != 0:
            raise _fail("SWEEP_GRID_INVALID", f"axes[{index}] range span must be divisible by step")
        length = (span // step) + 1
        if length > MAX_AXIS_VALUES:
            raise _fail("SWEEP_GRID_INVALID", f"axes[{index}] expands to {length} values; max is {MAX_AXIS_VALUES}")
        return {"path": raw_path, "from": start, "to": stop, "step": step}, length

    raise _fail("SWEEP_GRID_INVALID", f"axes[{index}] must use (path, values) or (path, from, to, step)")


def build_sweep_request(
    *,
    revision: object,
    window: object,
    axes: Optional[Sequence[Mapping[str, Any]]] = None,
    proposal_id: Optional[str] = None,
    initial_cash_cents: Optional[int] = None,
    seed: Optional[int] = None,
    rank_by: Optional[str] = None,
    constraints: Optional[Mapping[str, Any]] = None,
) -> dict[str, Any]:
    """Validate and serialize ``AgentsSweepRequest`` per Section 2.1, 2.2, 6.5.1, and A.4."""
    rev = validate_int(revision, "revision", min_value=1)
    if not isinstance(window, Mapping) or set(window.keys()) != {"since", "until"}:
        raise _fail("BACKTEST_WINDOW_INVALID", "window must be an object with 'since' and 'until'")
    if validate_rfc3339(window["since"], "window.since") >= validate_rfc3339(window["until"], "window.until"):
        raise _fail("BACKTEST_WINDOW_INVALID", "window.since must be strictly before window.until")

    if (axes is not None) == (proposal_id is not None):
        raise _fail("SWEEP_GRID_INVALID", "provide exactly one of axes or proposal_id")

    body: dict[str, Any] = {"revision": rev, "window": {"since": window["since"], "until": window["until"]}}
    if axes is not None:
        if not isinstance(axes, (list, tuple)) or not (1 <= len(axes) <= MAX_SWEEP_AXES):
            raise _fail("SWEEP_GRID_INVALID", f"axes must contain 1 to {MAX_SWEEP_AXES} items")
        seen_paths: set[str] = set()
        normalized_axes: list[dict[str, Any]] = []
        combinations = 1
        for idx, axis in enumerate(axes):
            norm_axis, axis_len = _validate_sweep_axis(axis, idx, seen_paths)
            normalized_axes.append(norm_axis)
            combinations *= axis_len
        if combinations > MAX_SWEEP_COMBINATIONS:
            raise _fail("SWEEP_TOO_LARGE", f"sweep has {combinations} combinations; max is {MAX_SWEEP_COMBINATIONS}")
        body["axes"] = normalized_axes
    else:
        body["proposalId"] = validate_path_id(proposal_id, "proposal_id")

    if initial_cash_cents is not None:
        body["initialCashCents"] = validate_int(
            initial_cash_cents, "initial_cash_cents", min_value=MIN_INITIAL_CASH_CENTS, max_value=MAX_INITIAL_CASH_CENTS
        )
    if seed is not None:
        body["seed"] = validate_int(seed, "seed", min_value=0, max_value=MAX_SAFE_INT)
    if rank_by is not None:
        if type(rank_by) is not str or rank_by not in SWEEP_METRICS:
            raise _fail("INVALID_BODY_PARAM", f"rank_by must be one of {sorted(SWEEP_METRICS)}")
        body["rankBy"] = rank_by
    if constraints is not None:
        if not isinstance(constraints, Mapping):
            raise _fail("INVALID_BODY_PARAM", "constraints must be an object")
        unknown = set(constraints.keys()) - {"minFills", "minCoveragePct", "maxDrawdownCents"}
        if unknown:
            raise _fail("INVALID_BODY_PARAM", f"unknown constraint keys: {sorted(unknown)}")
        parsed_c: dict[str, int] = {}
        if "minFills" in constraints:
            parsed_c["minFills"] = validate_int(constraints["minFills"], "constraints.minFills", min_value=0, max_value=MAX_MIN_FILLS)
        if "minCoveragePct" in constraints:
            parsed_c["minCoveragePct"] = validate_int(
                constraints["minCoveragePct"], "constraints.minCoveragePct", min_value=0, max_value=MAX_MIN_COVERAGE_PCT
            )
        if "maxDrawdownCents" in constraints:
            parsed_c["maxDrawdownCents"] = validate_int(
                constraints["maxDrawdownCents"], "constraints.maxDrawdownCents", min_value=1, max_value=MAX_DRAWDOWN_CENTS
            )
        body["constraints"] = parsed_c

    validate_finite_json(body)
    return body


def _validate_rule_change(change: object, index: int) -> dict[str, Any]:
    if not isinstance(change, Mapping):
        raise _fail("INVALID_BODY_PARAM", f"changes[{index}] must be an object")
    op, keys = change.get("op"), set(change.keys())
    if op == "set_param":
        if keys != {"op", "path", "after"} or type(change["path"]) is not str or not change["path"]:
            raise _fail("INVALID_BODY_PARAM", f"changes[{index}] set_param requires path and int after")
        return {"op": "set_param", "path": change["path"], "after": validate_int(change["after"], f"changes[{index}].after")}
    if op == "set_mode":
        after = change.get("after")
        if keys != {"op", "after"} or type(after) is not str or after not in RULE_CHANGE_MODES:
            raise _fail("INVALID_BODY_PARAM", f"changes[{index}] set_mode requires alerts or paper")
        return {"op": "set_mode", "after": after}
    if op == "set_advanced":
        if keys != {"op", "path", "after"} or type(change["path"]) is not str or not change["path"]:
            raise _fail("INVALID_BODY_PARAM", f"changes[{index}] set_advanced requires path and after")
        after = None if change["after"] is None else validate_int(change["after"], f"changes[{index}].after")
        return {"op": "set_advanced", "path": change["path"], "after": after}
    if op == "set_match":
        after = change.get("after")
        if keys != {"op", "after"} or type(after) is not str or after not in RULE_MATCH_MODES:
            raise _fail("INVALID_BODY_PARAM", f"changes[{index}] set_match requires all or any")
        return {"op": "set_match", "after": after}
    if op == "put_condition":
        if keys != {"op", "after"} or not isinstance(change["after"], Mapping):
            raise _fail("INVALID_BODY_PARAM", f"changes[{index}] put_condition requires condition object")
        validate_finite_json(change["after"], f"changes[{index}].after")
        return {"op": "put_condition", "after": dict(change["after"])}
    if op == "remove_condition":
        if keys != {"op", "id"} or type(change["id"]) is not str or not change["id"]:
            raise _fail("INVALID_BODY_PARAM", f"changes[{index}] remove_condition requires non-empty id")
        return {"op": "remove_condition", "id": change["id"]}
    if op == "upgrade_schema":
        if keys != {"op", "after"} or validate_int(change["after"], f"changes[{index}].after") != 2:
            raise _fail("INVALID_BODY_PARAM", f"changes[{index}] upgrade_schema requires after=2")
        return {"op": "upgrade_schema", "after": 2}
    raise _fail("INVALID_BODY_PARAM", f"changes[{index}] has unsupported op {op!r}")


def _validate_required_code_str(value: object, name: str, max_bytes: int) -> str:
    if type(value) is not str:
        raise _fail("INVALID_BODY_PARAM", f"{name} must be a non-empty string")
    validated = validate_optional_str(value, name, min_length=1, max_length=max_bytes, allow_newlines=True)
    if validated is None:
        raise _fail("INVALID_BODY_PARAM", f"{name} must be a non-empty string")
    if len(validated.encode("utf-8")) > max_bytes:
        raise _fail("INVALID_BODY_PARAM", f"{name} exceeds {max_bytes} UTF-8 bytes")
    return validated


def _validate_proposal_code(code: object) -> dict[str, Any]:
    if not isinstance(code, Mapping):
        raise _fail("INVALID_BODY_PARAM", "code must be an object")
    keys = set(code.keys())
    if keys == {"source"}:
        return {"source": _validate_required_code_str(code["source"], "code.source", MAX_CODE_SOURCE_BYTES)}
    if keys == {"patch"}:
        return {"patch": _validate_required_code_str(code["patch"], "code.patch", MAX_CODE_PATCH_BYTES)}
    if keys == {"remove"}:
        if type(code["remove"]) is not bool or code["remove"] is not True:
            raise _fail("INVALID_BODY_PARAM", "code.remove must be True")
        return {"remove": True}
    raise _fail("INVALID_BODY_PARAM", "code must contain exactly one of source, patch, or remove=True")


def build_create_proposal_request(
    *,
    base_revision: object,
    changes: Optional[Sequence[Mapping[str, Any]]] = None,
    code: Optional[Mapping[str, Any]] = None,
    note: Optional[str] = None,
) -> dict[str, Any]:
    rev = validate_int(base_revision, "base_revision", min_value=1)
    if changes is None and code is None:
        raise _fail("INVALID_BODY_PARAM", "create_proposal requires changes, code, or both")
    body: dict[str, Any] = {"baseRevision": rev}
    if changes is not None:
        if not isinstance(changes, (list, tuple)) or not (1 <= len(changes) <= MAX_PROPOSAL_CHANGES):
            raise _fail("INVALID_BODY_PARAM", f"changes must contain 1 to {MAX_PROPOSAL_CHANGES} rule changes")
        body["changes"] = [_validate_rule_change(item, idx) for idx, item in enumerate(changes)]
    if code is not None:
        body["code"] = _validate_proposal_code(code)
    validated_note = validate_optional_str(note, "note", max_length=MAX_NOTE_LENGTH, allow_newlines=True)
    if validated_note is not None:
        body["note"] = validated_note
    validate_finite_json(body)
    return body


def build_approve_proposal_request(
    *, expected_parent_revision: object, base_definition_hash: object, name: Optional[str] = None
) -> dict[str, Any]:
    body: dict[str, Any] = {
        "expectedParentRevision": validate_int(expected_parent_revision, "expected_parent_revision", min_value=1),
        "baseDefinitionHash": validate_sha256_hash(base_definition_hash, "base_definition_hash"),
    }
    validated_name = validate_optional_str(name, "name", min_length=1, max_length=MAX_NAME_LENGTH)
    if validated_name is not None:
        body["name"] = validated_name
    return body


def build_apply_proposal_request(
    *, expected_parent_revision: Optional[int], base_definition_hash: Optional[str] = None, name: Optional[str] = None
) -> dict[str, Any]:
    rev = None if expected_parent_revision is None else validate_int(expected_parent_revision, "expected_parent_revision", min_value=1)
    body: dict[str, Any] = {"expectedParentRevision": rev}
    if base_definition_hash is not None:
        body["baseDefinitionHash"] = validate_sha256_hash(base_definition_hash, "base_definition_hash")
    validated_name = validate_optional_str(name, "name", min_length=1, max_length=MAX_NAME_LENGTH)
    if validated_name is not None:
        body["name"] = validated_name
    return body


def build_sweep_proposal_request(*, note: Optional[str] = None) -> dict[str, Any]:
    validated_note = validate_optional_str(note, "note", max_length=MAX_NOTE_LENGTH, allow_newlines=True)
    return {} if validated_note is None else {"note": validated_note}


def build_share_request(*, org_id: object, access: object, confirm: object) -> dict[str, Any]:
    validated_org = validate_path_id(org_id, "org_id")
    if type(access) is not str or access not in SHARE_ACCESS_LEVELS:
        raise _fail("INVALID_BODY_PARAM", "access must be 'viewer' or 'editor'")
    return {"orgId": validated_org, "access": access, "confirm": validate_confirm_true(confirm)}


def build_fork_request(
    *, revision: Optional[int] = None, name: Optional[str] = None, org_id: Optional[str] = None
) -> dict[str, Any]:
    body: dict[str, Any] = {}
    if revision is not None:
        body["revision"] = validate_int(revision, "revision", min_value=1)
    validated_name = validate_optional_str(name, "name", min_length=1, max_length=MAX_NAME_LENGTH)
    if validated_name is not None:
        body["name"] = validated_name
    if org_id is not None:
        body["orgId"] = validate_path_id(org_id, "org_id")
    return body


def build_sweep_results_query(
    *, sort: Optional[str] = None, limit: Optional[int] = None, cursor: Optional[str] = None
) -> Optional[dict[str, Any]]:
    extra: dict[str, Any] = {}
    if sort is not None:
        if type(sort) is not str or sort not in SWEEP_SORTS:
            raise _fail("INVALID_QUERY_PARAM", "sort must be 'rank' or 'index'")
        extra["sort"] = sort
    return build_page_query(limit=limit, cursor=cursor, extra=extra)


def build_list_proposals_query(
    *, status: Optional[str] = None, kind: Optional[str] = None, limit: Optional[int] = None, cursor: Optional[str] = None
) -> Optional[dict[str, Any]]:
    extra: dict[str, Any] = {}
    if status is not None:
        if type(status) is not str or status not in PROPOSAL_STATUSES:
            raise _fail("INVALID_QUERY_PARAM", f"status must be one of {sorted(PROPOSAL_STATUSES)}")
        extra["status"] = status
    if kind is not None:
        if type(kind) is not str or kind not in PROPOSAL_KINDS:
            raise _fail("INVALID_QUERY_PARAM", f"kind must be one of {sorted(PROPOSAL_KINDS)}")
        extra["kind"] = kind
    return build_page_query(limit=limit, cursor=cursor, extra=extra)


def build_list_shares_query(
    *, org_id: object, limit: Optional[int] = None, cursor: Optional[str] = None
) -> dict[str, Any]:
    query = build_page_query(limit=limit, cursor=cursor, extra={"scope": "org", "orgId": validate_path_id(org_id, "org_id")})
    assert query is not None
    return query
