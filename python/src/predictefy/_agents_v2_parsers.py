"""Fail-closed response parsers for ``AgentsV2Client``.

Every parser inspects the unwrapped ``data`` payload and raises :class:`NetworkError`
with ``code="INVALID_RESPONSE"`` on missing required fields, wrong types (including
``bool`` where ``int`` is required), non-finite numbers, invalid hashes, or violated v2
contract invariants.
"""

from __future__ import annotations

import math
import re
from typing import Any, Mapping

from .errors import NetworkError

_SHA256_RE = re.compile(r"[0-9a-f]{64}")
_SWEEP_STATUSES = frozenset({"queued", "running", "completed", "failed", "canceled"})
_SWEEP_METRICS = frozenset({"returnBps", "realizedPnlMicros", "maxDrawdownMicros", "feesMicros"})
_INELIGIBLE_REASONS = frozenset({"NO_COVERAGE", "METRIC_UNKNOWN", "MIN_COVERAGE", "MIN_FILLS", "MAX_DRAWDOWN"})
_PROPOSAL_STATUSES = frozenset({"proposed", "applied", "rejected", "expired", "superseded"})
_PROPOSAL_KINDS = frozenset({"definition", "rules", "code"})
_PROPOSAL_ORIGINS = frozenset({"assistant", "user", "sweep"})
_CODE_CHANGES = frozenset({"added", "replaced", "removed"})
_RISK_LEVELS = frozenset({"lower", "neutral", "higher"})
_SHARE_ACCESS = frozenset({"viewer", "editor"})
_ACCESS_RELATIONS = frozenset({"owner", "shared"})
_ORG_ROLES = frozenset({"viewer", "editor", "admin", "owner"})
_CREATED_BY = frozenset({"predictefy", "me", "member"})
_PARITY_STATUSES = frozenset({"recording", "checking", "equal", "different", "incomplete"})
_PARITY_VERDICTS = frozenset({"equal", "different", "engine_changed", "not_recorded"})
_SIGNAL_STATES = frozenset({"met", "not_met", "unknown"})
_SIGNAL_FEEDS = frozenset({"spread@1", "mover@1", "volume_spike@1", "event_meta@1", "core_movers@1"})
_SIGNAL_SOURCES = frozenset({"book_tape", "trade_tape", "evidence_version", "signal_observation"})


def _bad(msg: str) -> NetworkError:
    return NetworkError(status=0, code="INVALID_RESPONSE", message=msg, retryable=False)


def _map(val: object, name: str) -> Mapping[str, Any]:
    if not isinstance(val, Mapping):
        raise _bad(f"expected object for {name}")
    return val


def _lst(val: object, name: str) -> list[Any]:
    if not isinstance(val, list):
        raise _bad(f"expected list for {name}")
    return val


def _str(val: object, name: str, *, empty: bool = False) -> str:
    if type(val) is not str or (not empty and not val):
        raise _bad(f"expected string for {name}")
    return val


def _ostr(val: object, name: str, *, empty: bool = False) -> str | None:
    return None if val is None else _str(val, name, empty=empty)


def _bool(val: object, name: str) -> bool:
    if type(val) is not bool:
        raise _bad(f"expected boolean for {name}")
    return val


def _int(val: object, name: str, *, lo: int | None = None, hi: int | None = None) -> int:
    if isinstance(val, bool) or type(val) is not int:
        raise _bad(f"expected integer for {name}")
    if lo is not None and val < lo:
        raise _bad(f"{name} must be >= {lo}")
    if hi is not None and val > hi:
        raise _bad(f"{name} must be <= {hi}")
    return val


def _oint(val: object, name: str, *, lo: int | None = None, hi: int | None = None) -> int | None:
    return None if val is None else _int(val, name, lo=lo, hi=hi)


def _num(val: object, name: str, *, lo: float | None = None, hi: float | None = None) -> int | float:
    if isinstance(val, bool) or type(val) not in (int, float) or (isinstance(val, float) and not math.isfinite(val)):
        raise _bad(f"expected finite number for {name}")
    if lo is not None and val < lo:
        raise _bad(f"{name} must be >= {lo}")
    if hi is not None and val > hi:
        raise _bad(f"{name} must be <= {hi}")
    return val


def _enum(val: object, allowed: frozenset[str], name: str) -> str:
    text = _str(val, name)
    if text not in allowed:
        raise _bad(f"unexpected enum value for {name}: {text!r}")
    return text


def _hash(val: object, name: str) -> str:
    text = _str(val, name)
    if not _SHA256_RE.fullmatch(text):
        raise _bad(f"expected 64-hex sha256 digest for {name}")
    return text


def _ohash(val: object, name: str) -> str | None:
    return None if val is None else _hash(val, name)


def _keys(obj: Mapping[str, Any], required: tuple[str, ...], name: str) -> None:
    missing = [k for k in required if k not in obj]
    if missing:
        raise _bad(f"{name} missing required field(s): {', '.join(missing)}")


def _page(val: object, name: str = "page") -> None:
    p = _map(val, name)
    _keys(p, ("nextCursor", "limit"), name)
    _ostr(p["nextCursor"], f"{name}.nextCursor")
    _int(p["limit"], f"{name}.limit", lo=1)


def _work(val: object, name: str) -> None:
    w = _map(val, name)
    _keys(w, ("foldedRows", "signalEvaluations", "codeNodes"), name)
    for field in ("foldedRows", "signalEvaluations", "codeNodes"):
        _int(w[field], f"{name}.{field}", lo=0)


def _parse_sweep(val: object, name: str = "sweep") -> None:
    sw = _map(val, name)
    _keys(
        sw,
        (
            "id", "strategyId", "revision", "definitionHash", "proposal", "status", "window", "config",
            "combinationCount", "completedCount", "sweepConfigHash", "inputRequirements",
            "inputRequirementsHash", "dataHash", "sweepResultHash", "versions", "work",
            "feeScheduleHash", "assumptions", "error", "createdAt", "startedAt", "deadlineAt", "endedAt",
        ),
        name,
    )
    _str(sw["id"], f"{name}.id")
    _str(sw["strategyId"], f"{name}.strategyId")
    _int(sw["revision"], f"{name}.revision", lo=1)
    _hash(sw["definitionHash"], f"{name}.definitionHash")
    if sw["proposal"] is not None:
        pr = _map(sw["proposal"], f"{name}.proposal")
        _keys(pr, ("id", "proposalHash"), f"{name}.proposal")
        _str(pr["id"], f"{name}.proposal.id")
        _hash(pr["proposalHash"], f"{name}.proposal.proposalHash")
    _enum(sw["status"], _SWEEP_STATUSES, f"{name}.status")
    win = _map(sw["window"], f"{name}.window")
    _keys(win, ("since", "until"), f"{name}.window")
    _str(win["since"], f"{name}.window.since")
    _str(win["until"], f"{name}.window.until")
    cfg = _map(sw["config"], f"{name}.config")
    _keys(cfg, ("initialCashCents", "seed", "rankBy", "constraints", "axes"), f"{name}.config")
    _int(cfg["initialCashCents"], f"{name}.config.initialCashCents")
    _int(cfg["seed"], f"{name}.config.seed", lo=0)
    _enum(cfg["rankBy"], _SWEEP_METRICS, f"{name}.config.rankBy")
    cons = _map(cfg["constraints"], f"{name}.config.constraints")
    _keys(cons, ("minFills", "minCoverageCentiPct", "maxDrawdownCents"), f"{name}.config.constraints")
    _oint(cons["minFills"], f"{name}.config.constraints.minFills", lo=0)
    _oint(cons["minCoverageCentiPct"], f"{name}.config.constraints.minCoverageCentiPct", lo=0)
    _oint(cons["maxDrawdownCents"], f"{name}.config.constraints.maxDrawdownCents", lo=1)
    _lst(cfg["axes"], f"{name}.config.axes")
    combo = _int(sw["combinationCount"], f"{name}.combinationCount", lo=1, hi=500)
    _int(sw["completedCount"], f"{name}.completedCount", lo=0, hi=combo)
    _hash(sw["sweepConfigHash"], f"{name}.sweepConfigHash")
    if _map(sw["inputRequirements"], f"{name}.inputRequirements").get("kind") != "sweep-inputs/1":
        raise _bad(f"{name}.inputRequirements.kind must be 'sweep-inputs/1'")
    _hash(sw["inputRequirementsHash"], f"{name}.inputRequirementsHash")
    _ohash(sw["dataHash"], f"{name}.dataHash")
    _ohash(sw["sweepResultHash"], f"{name}.sweepResultHash")
    ver = _map(sw["versions"], f"{name}.versions")
    _keys(ver, ("fillModel", "depthPolicy", "feeCode", "sides"), f"{name}.versions")
    _lst(ver["sides"], f"{name}.versions.sides")
    _work(sw["work"], f"{name}.work")
    _hash(sw["feeScheduleHash"], f"{name}.feeScheduleHash")
    _lst(sw["assumptions"], f"{name}.assumptions")
    if sw["error"] is not None:
        er = _map(sw["error"], f"{name}.error")
        _keys(er, ("code", "message"), f"{name}.error")
        _str(er["code"], f"{name}.error.code")
        _str(er["message"], f"{name}.error.message")
    _str(sw["createdAt"], f"{name}.createdAt")
    for ts_field in ("startedAt", "deadlineAt", "endedAt"):
        _ostr(sw[ts_field], f"{name}.{ts_field}")


def _parse_sweep_result(val: object, name: str) -> None:
    row = _map(val, name)
    _keys(
        row,
        (
            "index", "rank", "eligible", "ineligibleReason", "overrides", "definitionHash",
            "configHash", "consumedDataHash", "scheduleHash", "resultHash", "economicsHash",
            "summary", "fees", "gaps", "feedCoverage", "work",
        ),
        name,
    )
    _int(row["index"], f"{name}.index", lo=0, hi=499)
    rank = _oint(row["rank"], f"{name}.rank", lo=1, hi=500)
    eligible = _bool(row["eligible"], f"{name}.eligible")
    reason = row["ineligibleReason"]
    if reason is not None:
        _enum(reason, _INELIGIBLE_REASONS, f"{name}.ineligibleReason")
    if (eligible and (rank is None or reason is not None)) or (not eligible and (rank is not None or reason is None)):
        raise _bad(f"{name}: inconsistent eligible/rank/ineligibleReason")
    for idx, ov in enumerate(_lst(row["overrides"], f"{name}.overrides")):
        om = _map(ov, f"{name}.overrides[{idx}]")
        _keys(om, ("path", "value"), f"{name}.overrides[{idx}]")
        _str(om["path"], f"{name}.overrides[{idx}].path")
        _int(om["value"], f"{name}.overrides[{idx}].value")
    for field in ("definitionHash", "configHash", "consumedDataHash", "scheduleHash", "resultHash", "economicsHash"):
        _hash(row[field], f"{name}.{field}")
    summary = _map(row["summary"], f"{name}.summary")
    for field in ("realizedPnlMicros", "unrealizedPnlMicros", "feesMicros", "maxDrawdownMicros"):
        if field in summary:
            _int(summary[field], f"{name}.summary.{field}")
    if "coveragePct" in summary:
        _num(summary["coveragePct"], f"{name}.summary.coveragePct", lo=0, hi=100)
    fees = _map(row["fees"], f"{name}.fees")
    _keys(fees, ("totalMicros", "scheduleHash", "verifiedFills", "estimatedFills", "feeKnownFrom"), f"{name}.fees")
    _int(fees["totalMicros"], f"{name}.fees.totalMicros", lo=0)
    _hash(fees["scheduleHash"], f"{name}.fees.scheduleHash")
    _int(fees["verifiedFills"], f"{name}.fees.verifiedFills", lo=0)
    _int(fees["estimatedFills"], f"{name}.fees.estimatedFills", lo=0)
    _ostr(fees["feeKnownFrom"], f"{name}.fees.feeKnownFrom")
    gaps = _map(row["gaps"], f"{name}.gaps")
    _keys(gaps, ("count", "coveragePct", "eligibleMs", "coveredMs", "confirmedGapMs", "unknownMs", "windowsHash"), f"{name}.gaps")
    _int(gaps["count"], f"{name}.gaps.count", lo=0)
    _num(gaps["coveragePct"], f"{name}.gaps.coveragePct", lo=0, hi=100)
    _hash(gaps["windowsHash"], f"{name}.gaps.windowsHash")
    for idx, fc in enumerate(_lst(row["feedCoverage"], f"{name}.feedCoverage")):
        fm = _map(fc, f"{name}.feedCoverage[{idx}]")
        _keys(fm, ("feed", "scopeKey", "windowMs", "coveredMs", "coveragePct", "gapCount"), f"{name}.feedCoverage[{idx}]")
        _str(fm["feed"], f"{name}.feedCoverage[{idx}].feed")
        _str(fm["scopeKey"], f"{name}.feedCoverage[{idx}].scopeKey")
        _int(fm["windowMs"], f"{name}.feedCoverage[{idx}].windowMs", lo=0)
        _int(fm["coveredMs"], f"{name}.feedCoverage[{idx}].coveredMs", lo=0)
        _num(fm["coveragePct"], f"{name}.feedCoverage[{idx}].coveragePct", lo=0, hi=100)
        _int(fm["gapCount"], f"{name}.feedCoverage[{idx}].gapCount", lo=0)
    _work(row["work"], f"{name}.work")


def _target(val: object, name: str) -> None:
    target = _map(val, name)
    if target.get("kind") != "series":
        return
    if set(target) != {"kind", "venue", "seriesId", "intervalSeconds", "outcomeRole"}:
        raise _bad(f"invalid series fields for {name}")
    for key in ("venue", "seriesId"):
        if not _str(target[key], f"{name}.{key}").strip():
            raise _bad(f"blank {name}.{key}")
    _int(target["intervalSeconds"], f"{name}.intervalSeconds", lo=60, hi=2_678_400)
    _enum(target["outcomeRole"], frozenset({"yes", "no", "up", "down"}), f"{name}.outcomeRole")


def _definition(val: object, name: str) -> None:
    definition = _map(val, name)
    for index, target in enumerate(_lst(definition.get("targets", []), f"{name}.targets")):
        _target(target, f"{name}.targets[{index}]")


def _parse_proposal(val: object, name: str = "proposal") -> None:
    pr = _map(val, name)
    _keys(
        pr,
        (
            "id", "status", "strategyId", "baseRevision", "baseDefinitionHash", "newAgent", "before", "after",
            "changes", "explanation", "riskImpact", "expiresAt", "createdAt", "appliedStrategyId",
            "appliedRevision", "kind", "origin", "proposalHash", "codeChange", "codeDiff", "codeCheck", "sweep",
        ),
        name,
    )
    _str(pr["id"], f"{name}.id")
    _enum(pr["status"], _PROPOSAL_STATUSES, f"{name}.status")
    sid = _ostr(pr["strategyId"], f"{name}.strategyId")
    brev = _oint(pr["baseRevision"], f"{name}.baseRevision", lo=1)
    bhash = _ohash(pr["baseDefinitionHash"], f"{name}.baseDefinitionHash")
    if pr["newAgent"] is not None:
        _str(_map(pr["newAgent"], f"{name}.newAgent").get("templateSlug"), f"{name}.newAgent.templateSlug")
        if any(x is not None for x in (sid, brev, bhash, pr["before"])):
            raise _bad(f"{name}: template proposal must not carry strategy base fields")
    elif sid is None or brev is None or bhash is None or not isinstance(pr["before"], Mapping):
        raise _bad(f"{name}: strategy proposal must carry strategyId, baseRevision, baseDefinitionHash, before")
    if pr["before"] is not None:
        _definition(pr["before"], f"{name}.before")
    _definition(pr["after"], f"{name}.after")
    changes = _lst(pr["changes"], f"{name}.changes")
    _str(pr["explanation"], f"{name}.explanation", empty=True)
    risk = _map(pr["riskImpact"], f"{name}.riskImpact")
    _keys(risk, ("level", "exposureCents", "lossCents", "modeChange", "notes"), f"{name}.riskImpact")
    _enum(risk["level"], _RISK_LEVELS, f"{name}.riskImpact.level")
    for field in ("exposureCents", "lossCents"):
        bounds = _map(risk[field], f"{name}.riskImpact.{field}")
        _keys(bounds, ("before", "after"), f"{name}.riskImpact.{field}")
        for side in ("before", "after"):
            if bounds[side] is not None:
                _num(bounds[side], f"{name}.riskImpact.{field}.{side}", lo=0)
    if risk["modeChange"] is not None:
        mc = _map(risk["modeChange"], f"{name}.riskImpact.modeChange")
        _keys(mc, ("before", "after"), f"{name}.riskImpact.modeChange")
        _str(mc["before"], f"{name}.riskImpact.modeChange.before")
        _str(mc["after"], f"{name}.riskImpact.modeChange.after")
    for idx, note in enumerate(_lst(risk["notes"], f"{name}.riskImpact.notes")):
        _str(note, f"{name}.riskImpact.notes[{idx}]", empty=True)
    _str(pr["expiresAt"], f"{name}.expiresAt")
    _str(pr["createdAt"], f"{name}.createdAt")
    _ostr(pr["appliedStrategyId"], f"{name}.appliedStrategyId")
    _oint(pr["appliedRevision"], f"{name}.appliedRevision", lo=1)
    kind = _enum(pr["kind"], _PROPOSAL_KINDS, f"{name}.kind")
    origin = _enum(pr["origin"], _PROPOSAL_ORIGINS, f"{name}.origin")
    phash = _ohash(pr["proposalHash"], f"{name}.proposalHash")
    cc = pr["codeChange"]
    if cc is not None:
        _enum(cc, _CODE_CHANGES, f"{name}.codeChange")
    _ostr(pr["codeDiff"], f"{name}.codeDiff", empty=True)
    if pr["codeCheck"] is not None:
        chk = _map(pr["codeCheck"], f"{name}.codeCheck")
        if chk.get("language") != "pfy-rule@1" or chk.get("status") != "valid":
            raise _bad(f"{name}.codeCheck has invalid language or status")
        _hash(chk.get("sourceHash"), f"{name}.codeCheck.sourceHash")
        _hash(chk.get("irHash"), f"{name}.codeCheck.irHash")
        _int(chk.get("nodeCount"), f"{name}.codeCheck.nodeCount", lo=0)
    sref = pr["sweep"]
    if sref is not None:
        sm = _map(sref, f"{name}.sweep")
        _keys(sm, ("id", "index"), f"{name}.sweep")
        _str(sm["id"], f"{name}.sweep.id")
        _int(sm["index"], f"{name}.sweep.index", lo=0, hi=499)

    ops = [_str(_map(ch, f"{name}.changes[{i}]").get("op"), f"{name}.changes[{i}].op") for i, ch in enumerate(changes)]
    for index, op in enumerate(ops):
        if op in ("add_target", "remove_target", "replace_target"):
            for side in ("before", "after"):
                target = changes[index].get(side)
                if target is not None:
                    _target(target, f"{name}.changes[{index}].{side}")
    if kind == "definition":
        if origin != "assistant" or phash is not None or cc is not None or sref is not None or "set_code" in ops:
            raise _bad(f"{name}: invalid definition proposal invariant")
    elif kind == "rules":
        if origin not in ("user", "sweep") or phash is None or cc is not None or not (1 <= len(changes) <= 20) or "set_code" in ops:
            raise _bad(f"{name}: invalid rules proposal invariant")
        if (origin == "sweep") != (sref is not None):
            raise _bad(f"{name}: sweep ref must match origin=='sweep'")
    elif kind == "code":
        if (
            origin != "user" or phash is None or cc is None or sref is not None
            or not (1 <= len(changes) <= 21) or ops.count("set_code") != 1 or ops[-1] != "set_code"
        ):
            raise _bad(f"{name}: invalid code proposal invariant")
        if (cc == "removed") != (pr["codeCheck"] is None):
            raise _bad(f"{name}: codeCheck presence conflicts with codeChange={cc!r}")


def _parse_revision_v2(val: object, name: str = "revision") -> None:
    rev = _map(val, name)
    _keys(
        rev,
        (
            "strategyId", "revision", "parentRevision", "definitionHash", "source", "proposalId",
            "message", "createdAt", "schemaVersion", "definition", "validation", "createdBy",
        ),
        name,
    )
    _str(rev["strategyId"], f"{name}.strategyId")
    _int(rev["revision"], f"{name}.revision", lo=1)
    _oint(rev["parentRevision"], f"{name}.parentRevision", lo=1)
    _hash(rev["definitionHash"], f"{name}.definitionHash")
    if _int(rev["schemaVersion"], f"{name}.schemaVersion") not in (1, 2):
        raise _bad(f"{name}.schemaVersion must be 1 or 2")
    _definition(rev["definition"], f"{name}.definition")
    _map(rev["validation"], f"{name}.validation")
    _enum(rev["createdBy"], _CREATED_BY, f"{name}.createdBy")


def _parse_strategy_summary(val: object, name: str = "strategy") -> Mapping[str, Any]:
    st = _map(val, name)
    _keys(
        st,
        (
            "id", "name", "description", "templateKey", "type", "venues", "mode", "headRevision",
            "starCount", "forkCount", "createdAt", "updatedAt", "slug", "kind", "visibility",
            "starred", "owner", "orgId", "forkedFrom",
        ),
        name,
    )
    _str(st["id"], f"{name}.id")
    _str(st["name"], f"{name}.name")
    _str(st["description"], f"{name}.description", empty=True)
    _int(st["headRevision"], f"{name}.headRevision", lo=1)
    _int(st["starCount"], f"{name}.starCount", lo=0)
    _int(st["forkCount"], f"{name}.forkCount", lo=0)
    _bool(st["starred"], f"{name}.starred")
    _lst(st["venues"], f"{name}.venues")
    owner = _map(st["owner"], f"{name}.owner")
    if _enum(owner.get("kind"), frozenset({"predictefy", "me", "org"}), f"{name}.owner.kind") == "org":
        _str(owner.get("orgId"), f"{name}.owner.orgId")
    if st.get("share") is not None:
        sh = _map(st["share"], f"{name}.share")
        _keys(sh, ("orgId", "access", "sharedAt", "updatedAt"), f"{name}.share")
        _str(sh["orgId"], f"{name}.share.orgId")
        _enum(sh["access"], _SHARE_ACCESS, f"{name}.share.access")
    if st.get("access") is not None:
        ac = _map(st["access"], f"{name}.access")
        _keys(ac, ("relation", "orgRole", "canEdit", "canFork", "canShare", "canOperate"), f"{name}.access")
        _enum(ac["relation"], _ACCESS_RELATIONS, f"{name}.access.relation")
        if ac["orgRole"] is not None:
            _enum(ac["orgRole"], _ORG_ROLES, f"{name}.access.orgRole")
        for flag in ("canEdit", "canFork", "canShare", "canOperate"):
            _bool(ac[flag], f"{name}.access.{flag}")
    return st


def _parse_strategy_detail(val: object, name: str = "strategy") -> None:
    st = _parse_strategy_summary(val, name)
    _keys(st, ("head", "requirements", "allowedModes", "docs"), name)
    _parse_revision_v2(st["head"], f"{name}.head")
    _lst(st["requirements"], f"{name}.requirements")
    _lst(st["allowedModes"], f"{name}.allowedModes")


def _parse_signal(val: object, name: str) -> None:
    s = _map(val, name)
    _keys(s, ("seq", "t", "conditionId", "subject", "feed", "field", "test", "state", "reading", "asOf", "observedAt", "source"), name)
    _int(s["seq"], f"{name}.seq", lo=0)
    _str(s["t"], f"{name}.t")
    _str(s["conditionId"], f"{name}.conditionId")
    subj = _map(s["subject"], f"{name}.subject")
    _keys(subj, ("venue", "marketId", "outcomeId"), f"{name}.subject")
    _str(subj["venue"], f"{name}.subject.venue")
    _str(subj["marketId"], f"{name}.subject.marketId")
    _ostr(subj["outcomeId"], f"{name}.subject.outcomeId")
    _enum(s["feed"], _SIGNAL_FEEDS, f"{name}.feed")
    _str(s["field"], f"{name}.field")
    _map(s["test"], f"{name}.test")
    _enum(s["state"], _SIGNAL_STATES, f"{name}.state")
    _map(s["reading"], f"{name}.reading")
    _ostr(s["asOf"], f"{name}.asOf")
    _ostr(s["observedAt"], f"{name}.observedAt")
    _enum(s["source"], _SIGNAL_SOURCES, f"{name}.source")


def parse_schema_v2_response(data: object) -> dict[str, Any]:
    root = _map(data, "data")
    _keys(root, ("schema",), "data")
    sc = _map(root["schema"], "data.schema")
    _keys(sc, ("schemaVersion", "registryVersion", "nodes", "templates", "venues", "limits"), "data.schema")
    _int(sc["schemaVersion"], "data.schema.schemaVersion", lo=1)
    _str(sc["registryVersion"], "data.schema.registryVersion")
    for field in ("nodes", "templates", "venues"):
        _lst(sc[field], f"data.schema.{field}")
    _map(sc["limits"], "data.schema.limits")
    if sc.get("v2") is not None:
        v2 = _map(sc["v2"], "data.schema.v2")
        _keys(v2, ("schemaVersion", "templates", "code", "marketCategories", "limits"), "data.schema.v2")
        if _int(v2["schemaVersion"], "data.schema.v2.schemaVersion") != 2:
            raise _bad("data.schema.v2.schemaVersion must be 2")
        _lst(v2["templates"], "data.schema.v2.templates")
        code = _map(v2["code"], "data.schema.v2.code")
        if code.get("language") != "pfy-rule@1":
            raise _bad("data.schema.v2.code.language must be 'pfy-rule@1'")
        _int(code.get("maxSourceBytes"), "data.schema.v2.code.maxSourceBytes", lo=1)
        _lst(v2["marketCategories"], "data.schema.v2.marketCategories")
        _map(v2["limits"], "data.schema.v2.limits")
    return dict(root)


def parse_sweep_response(data: object) -> dict[str, Any]:
    root = _map(data, "data")
    _keys(root, ("sweep",), "data")
    _parse_sweep(root["sweep"], "data.sweep")
    return dict(root)


def parse_sweep_list_response(data: object) -> dict[str, Any]:
    root = _map(data, "data")
    _keys(root, ("sweeps", "page"), "data")
    for idx, item in enumerate(_lst(root["sweeps"], "data.sweeps")):
        _parse_sweep(item, f"data.sweeps[{idx}]")
    _page(root["page"], "data.page")
    return dict(root)


def parse_sweep_results_response(data: object) -> dict[str, Any]:
    root = _map(data, "data")
    _keys(root, ("sweepId", "sweepResultHash", "results", "page"), "data")
    _str(root["sweepId"], "data.sweepId")
    _hash(root["sweepResultHash"], "data.sweepResultHash")
    for idx, item in enumerate(_lst(root["results"], "data.results")):
        _parse_sweep_result(item, f"data.results[{idx}]")
    _page(root["page"], "data.page")
    return dict(root)


def parse_proposal_response(data: object) -> dict[str, Any]:
    root = _map(data, "data")
    _keys(root, ("proposal",), "data")
    _parse_proposal(root["proposal"], "data.proposal")
    return dict(root)


def parse_proposal_list_response(data: object) -> dict[str, Any]:
    root = _map(data, "data")
    _keys(root, ("proposals", "page"), "data")
    for idx, item in enumerate(_lst(root["proposals"], "data.proposals")):
        _parse_proposal(item, f"data.proposals[{idx}]")
    _page(root["page"], "data.page")
    return dict(root)


def parse_apply_proposal_response(data: object) -> dict[str, Any]:
    root = _map(data, "data")
    _keys(root, ("strategy", "revision"), "data")
    _parse_strategy_detail(root["strategy"], "data.strategy")
    _parse_revision_v2(root["revision"], "data.revision")
    return dict(root)


def parse_strategy_response(data: object) -> dict[str, Any]:
    root = _map(data, "data")
    _keys(root, ("strategy",), "data")
    _parse_strategy_detail(root["strategy"], "data.strategy")
    return dict(root)


def parse_strategy_list_response(data: object) -> dict[str, Any]:
    root = _map(data, "data")
    _keys(root, ("strategies", "page"), "data")
    for idx, item in enumerate(_lst(root["strategies"], "data.strategies")):
        _parse_strategy_summary(item, f"data.strategies[{idx}]")
    _page(root["page"], "data.page")
    return dict(root)


def parse_unshare_response(data: object) -> dict[str, Any]:
    root = _map(data, "data")
    _keys(root, ("unshared",), "data")
    _bool(root["unshared"], "data.unshared")
    return dict(root)


def parse_changed_response(data: object) -> dict[str, Any]:
    root = _map(data, "data")
    _keys(root, ("changed",), "data")
    _bool(root["changed"], "data.changed")
    return dict(root)


def parse_org_viewers_response(data: object) -> dict[str, Any]:
    root = _map(data, "data")
    _keys(root, ("viewers",), "data")
    for idx, item in enumerate(_lst(root["viewers"], "data.viewers")):
        v = _map(item, f"data.viewers[{idx}]")
        _keys(v, ("accountId", "grantedAt"), f"data.viewers[{idx}]")
        _str(v["accountId"], f"data.viewers[{idx}].accountId")
        _str(v["grantedAt"], f"data.viewers[{idx}].grantedAt")
    return dict(root)


def parse_backtest_signals_response(data: object) -> dict[str, Any]:
    root = _map(data, "data")
    _keys(root, ("backtestId", "evidenceMode", "resultHash", "signalsHash", "truncated", "signals", "page"), "data")
    _str(root["backtestId"], "data.backtestId")
    if root["evidenceMode"] != "historical_research":
        raise _bad("data.evidenceMode must be 'historical_research'")
    _hash(root["resultHash"], "data.resultHash")
    _hash(root["signalsHash"], "data.signalsHash")
    _bool(root["truncated"], "data.truncated")
    for idx, item in enumerate(_lst(root["signals"], "data.signals")):
        _parse_signal(item, f"data.signals[{idx}]")
    _page(root["page"], "data.page")
    return dict(root)


def parse_run_signals_response(data: object) -> dict[str, Any]:
    root = _map(data, "data")
    _keys(root, ("runId", "asOfSeq", "signals", "page"), "data")
    _str(root["runId"], "data.runId")
    _int(root["asOfSeq"], "data.asOfSeq", lo=0)
    for idx, item in enumerate(_lst(root["signals"], "data.signals")):
        _parse_signal(item, f"data.signals[{idx}]")
    _page(root["page"], "data.page")
    return dict(root)


def parse_run_parity_response(data: object) -> dict[str, Any]:
    root = _map(data, "data")
    _keys(root, ("runId", "status", "segments", "page"), "data")
    _str(root["runId"], "data.runId")
    _enum(root["status"], _PARITY_STATUSES, "data.status")
    for idx, item in enumerate(_lst(root["segments"], "data.segments")):
        seg = _map(item, f"data.segments[{idx}]")
        _keys(seg, ("segmentNo", "engineVersion", "firstStep", "lastStep", "stepCount", "recorded", "replayed", "verdict", "verifiedAt"), f"data.segments[{idx}]")
        _int(seg["segmentNo"], f"data.segments[{idx}].segmentNo", lo=0)
        _int(seg["stepCount"], f"data.segments[{idx}].stepCount", lo=1)
        rec = _map(seg["recorded"], f"data.segments[{idx}].recorded")
        for field in ("inputs", "decisions", "signals"):
            _hash(rec.get(field), f"data.segments[{idx}].recorded.{field}")
        if seg["replayed"] is not None:
            rep = _map(seg["replayed"], f"data.segments[{idx}].replayed")
            for field in ("decisions", "signals"):
                _hash(rep.get(field), f"data.segments[{idx}].replayed.{field}")
        if seg["verdict"] is not None:
            _enum(seg["verdict"], _PARITY_VERDICTS, f"data.segments[{idx}].verdict")
        _ostr(seg["verifiedAt"], f"data.segments[{idx}].verifiedAt")
    _page(root["page"], "data.page")
    return dict(root)
