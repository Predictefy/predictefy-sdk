"""Typed TA3 Portal helpers: preview backtests (70/30 OOS), template cloning, and Stop-and-Flatten."""

from __future__ import annotations

from dataclasses import dataclass
import inspect
import re
from typing import Any, Literal, Mapping, Optional, TypeAlias
from urllib.parse import quote, unquote
from uuid import uuid4

import httpx

from ._agents_assistant_parsers import validate_safe_json_object
from ._agents_live_guards import (
    parse_live_cancel_summary, parse_live_reconciliation_response, validate_stop_body,
)
from ._agents_requests import _invalid, _key
from ._http import HttpClient
from .agents_assistant import _data as _decode_portal_httpx, _sanitize_transport_error
from .agents_live_portal import (
    AsyncLiveHttpClient, HaltLiveRunResult, LiveHttpClient, LiveRunEnvelope,
    _headers as _live_headers, _run as _live_run_path,
)
from .agents_live_types import LIVE_RUN_STATUSES
from .agents_types import AgentRunSummary
from .async_client import AsyncHttpClient
from .errors import NetworkError

_ROOT = "/api/platform/v1/agents"
_FILL_SIDES = frozenset({"buy", "sell"})
_SOURCE_KINDS = frozenset({"public_template", "shared_snapshot"})
_HEX64_RE = re.compile(r"\A[0-9a-f]{64}\Z")
_ENCODED_FORBIDDEN_RE = re.compile(r"%(?:25|2e|2f|5c|[01][0-9a-f]|7f)", re.IGNORECASE)


def _bad(message: str, status: int = 0) -> NetworkError:
    return NetworkError(status=status, code="INVALID_RESPONSE", message=message, retryable=False)


def _as_map(val: object, name: str) -> Mapping[str, Any]:
    if not isinstance(val, Mapping):
        raise _bad(f"{name} must be an object")
    return val

def _as_int(val: object, name: str, *, lo: Optional[int] = None, hi: Optional[int] = None) -> int:
    if type(val) is not int or (lo is not None and val < lo) or (hi is not None and val > hi):
        raise _bad(f"{name} must be an integer within bounds")
    return val

def _as_opt_int(val: object, name: str, *, lo: Optional[int] = None, hi: Optional[int] = None) -> Optional[int]:
    return None if val is None else _as_int(val, name, lo=lo, hi=hi)

def _as_bool(val: object, name: str) -> bool:
    if type(val) is not bool:
        raise _bad(f"{name} must be a boolean")
    return val

def _as_str(val: object, name: str, *, allow_empty: bool = False) -> str:
    if type(val) is not str or (not allow_empty and not val.strip()):
        raise _bad(f"{name} must be a non-empty string")
    return val


def _parse_fills(raw: object, name: str) -> tuple[dict[str, Any], ...]:
    if not isinstance(raw, list):
        raise _bad(f"{name} must be a list")
    out: list[dict[str, Any]] = []
    for idx, entry in enumerate(raw):
        item = _as_map(entry, f"{name}[{idx}]")
        if _as_str(item.get("side"), f"{name}[{idx}].side") not in _FILL_SIDES:
            raise _bad(f"{name}[{idx}].side must be 'buy' or 'sell'")
        for field in ("fillId", "venue", "marketId", "outcomeId"):
            _as_str(item.get(field), f"{name}[{idx}].{field}")
        for field in ("tsMs", "priceMicros", "sizeMicros", "feeMicros"):
            _as_int(item.get(field), f"{name}[{idx}].{field}", lo=0)
        if "realizedPnlMicros" not in item:
            raise _bad(f"{name}[{idx}].realizedPnlMicros is required")
        _as_opt_int(item["realizedPnlMicros"], f"{name}[{idx}].realizedPnlMicros")
        out.append(dict(item))
    return tuple(out)


@dataclass(frozen=True)
class PreviewBacktestSplitMetrics:
    """In-sample, out-of-sample, or aggregate metrics from a preview backtest."""
    net_pnl_micros: int
    return_bps: int | None
    win_rate_bps: int | None
    max_drawdown_bps: int | None
    total_fees_micros: int
    trade_count: int
    sample_fills: tuple[dict[str, Any], ...] = ()

    @classmethod
    def from_dict(cls, raw: Mapping[str, Any], *, label: str = "metrics") -> PreviewBacktestSplitMetrics:
        obj = _as_map(raw, label)
        for key in ("netPnlMicros", "returnBps", "winRateBps", "maxDrawdownBps", "totalFeesMicros", "tradeCount"):
            if key not in obj:
                raise _bad(f"{label}.{key} is required")
        fills = () if obj.get("sampleFills") is None else _parse_fills(obj["sampleFills"], f"{label}.sampleFills")
        return cls(
            net_pnl_micros=_as_int(obj["netPnlMicros"], f"{label}.netPnlMicros"),
            return_bps=_as_opt_int(obj["returnBps"], f"{label}.returnBps"),
            win_rate_bps=_as_opt_int(obj["winRateBps"], f"{label}.winRateBps", lo=0, hi=10_000),
            max_drawdown_bps=_as_opt_int(obj["maxDrawdownBps"], f"{label}.maxDrawdownBps", lo=0),
            total_fees_micros=_as_int(obj["totalFeesMicros"], f"{label}.totalFeesMicros", lo=0),
            trade_count=_as_int(obj["tradeCount"], f"{label}.tradeCount", lo=0),
            sample_fills=fills,
        )


@dataclass(frozen=True)
class PreviewBacktestResult:
    """Parsed response from ``POST /api/platform/v1/agents/preview-backtest``."""
    preview_id: str
    oos_mode: Literal["continuous"]
    split_ts_ms: int
    processed_through_ts_ms: int | None
    truncated: bool
    warmup_truncated: bool
    coverage_pct_bps: int
    gap_count: int
    denial_counts: dict[str, int]
    result_hash: str
    summary: PreviewBacktestSplitMetrics
    in_sample: PreviewBacktestSplitMetrics
    out_of_sample: PreviewBacktestSplitMetrics
    equity_curve: tuple[dict[str, int], ...] = ()
    sample_fills: tuple[dict[str, Any], ...] = ()
    engine_version: str | None = None
    definition_hash: str | None = None
    truncation_reason: str | None = None

    @classmethod
    def from_dict(cls, raw: Mapping[str, Any]) -> PreviewBacktestResult:
        obj = _as_map(raw, "previewBacktest")
        if _as_str(obj.get("oosMode"), "oosMode") != "continuous":
            raise _bad("oosMode must be 'continuous'")
        result_hash = _as_str(obj.get("resultHash"), "resultHash")
        if not _HEX64_RE.fullmatch(result_hash):
            raise _bad("resultHash must be 64 lowercase hex characters")
        denial_counts = {
            _as_str(k, "denialCounts key"): _as_int(v, f"denialCounts.{k}", lo=0)
            for k, v in _as_map(obj.get("denialCounts"), "denialCounts").items()
        }
        curve_raw = obj.get("equityCurve")
        if not isinstance(curve_raw, list):
            raise _bad("equityCurve must be a list")
        equity_curve = tuple(
            {"tsMs": _as_int(_as_map(pt, f"equityCurve[{i}]").get("tsMs"), f"equityCurve[{i}].tsMs", lo=0),
             "equityMicros": _as_int(_as_map(pt, f"equityCurve[{i}]").get("equityMicros"), f"equityCurve[{i}].equityMicros")}
            for i, pt in enumerate(curve_raw)
        )
        if "processedThroughTsMs" not in obj:
            raise _bad("processedThroughTsMs is required")
        summary_raw = _as_map(obj.get("summary"), "summary")
        def _opt(key: str) -> Optional[str]:
            return None if summary_raw.get(key) is None else _as_str(summary_raw[key], f"summary.{key}")
        return cls(
            preview_id=_as_str(obj.get("previewId"), "previewId"), oos_mode="continuous",
            split_ts_ms=_as_int(obj.get("splitTsMs"), "splitTsMs", lo=0),
            processed_through_ts_ms=_as_opt_int(obj["processedThroughTsMs"], "processedThroughTsMs", lo=0),
            truncated=_as_bool(obj.get("truncated"), "truncated"),
            warmup_truncated=_as_bool(obj.get("warmupTruncated"), "warmupTruncated"),
            coverage_pct_bps=_as_int(obj.get("coveragePctBps"), "coveragePctBps", lo=0, hi=10_000),
            gap_count=_as_int(obj.get("gapCount"), "gapCount", lo=0), denial_counts=denial_counts,
            result_hash=result_hash, summary=PreviewBacktestSplitMetrics.from_dict(summary_raw, label="summary"),
            in_sample=PreviewBacktestSplitMetrics.from_dict(obj.get("inSample"), label="inSample"),  # type: ignore[arg-type]
            out_of_sample=PreviewBacktestSplitMetrics.from_dict(obj.get("outOfSample"), label="outOfSample"),  # type: ignore[arg-type]
            equity_curve=equity_curve, sample_fills=_parse_fills(obj.get("sampleFills"), "sampleFills"),
            engine_version=_opt("engineVersion"), definition_hash=_opt("definitionHash"),
            truncation_reason=_opt("truncationReason"),
        )


@dataclass(frozen=True)
class ClonePublicTemplateResult:
    """Parsed response from ``POST /api/platform/v1/agents/public/templates/{slug}/clone``."""
    strategy: dict[str, Any]
    editable_draft: dict[str, Any]
    strategy_id: str
    definition_hash: str
    current_draft: dict[str, Any]
    cloned_from_slug: str | None = None
    cloned_from_revision: int | None = None
    source_kind: str | None = None

    @classmethod
    def from_dict(cls, raw: Mapping[str, Any]) -> ClonePublicTemplateResult:
        obj = _as_map(raw, "clonePublicTemplate")
        strategy = _as_map(obj.get("strategy"), "strategy")
        strategy_id = _as_str(strategy.get("id"), "strategy.id")
        _as_map(_as_map(strategy.get("head"), "strategy.head").get("definition"), "strategy.head.definition")
        draft = _as_map(obj.get("editableDraft"), "editableDraft")
        _as_str(draft.get("callerAccountId"), "editableDraft.callerAccountId")
        _as_str(draft.get("name"), "editableDraft.name", allow_empty=True)
        _as_str(draft.get("description"), "editableDraft.description", allow_empty=True)
        definition_hash = _as_str(draft.get("definitionHash"), "editableDraft.definitionHash")
        current_draft = _as_map(draft.get("currentDraft"), "editableDraft.currentDraft")
        _as_map(current_draft.get("definition"), "editableDraft.currentDraft.definition")
        if current_draft.get("templateSlug") is not None:
            _as_str(current_draft["templateSlug"], "editableDraft.currentDraft.templateSlug")
        prov = _as_map(draft.get("provenance"), "editableDraft.provenance")
        cloned_slug = None if prov.get("clonedFromSlug") is None else _as_str(prov["clonedFromSlug"], "provenance.clonedFromSlug")
        cloned_rev = _as_int(prov.get("clonedFromRevision"), "provenance.clonedFromRevision", lo=1)
        source_kind = _as_str(prov.get("sourceKind"), "provenance.sourceKind")
        if source_kind not in _SOURCE_KINDS:
            raise _bad("provenance.sourceKind is invalid")
        return cls(
            strategy=dict(strategy), editable_draft=dict(draft), strategy_id=strategy_id,
            definition_hash=definition_hash, current_draft=dict(current_draft),
            cloned_from_slug=cloned_slug, cloned_from_revision=cloned_rev, source_kind=source_kind,
        )


def _parse_clone(raw: Mapping[str, Any], slug: str) -> ClonePublicTemplateResult:
    """Parse a clone and refuse one that was not copied from the requested public template."""
    result = ClonePublicTemplateResult.from_dict(raw)
    if result.source_kind != "public_template" or result.cloned_from_slug != slug:
        raise _bad("clone provenance does not match the requested slug")
    return result


def _validate_preview_body(definition: Mapping[str, Any], window_hours: int, oos_pct: int, oos_mode: str) -> dict[str, Any]:
    try:
        clean_def = validate_safe_json_object(definition, "definition")
    except ValueError as exc:
        raise _invalid("VALIDATION_ERROR", str(exc)) from None
    if type(window_hours) is not int or not 1 <= window_hours <= 168:
        raise _invalid("VALIDATION_ERROR", "window_hours must be an integer between 1 and 168")
    if type(oos_pct) is not int or not 10 <= oos_pct <= 50:
        raise _invalid("VALIDATION_ERROR", "oos_pct must be an integer between 10 and 50")
    if type(oos_mode) is not str or oos_mode != "continuous":
        raise _invalid("VALIDATION_ERROR", "oos_mode must be 'continuous'")
    return {"definition": clean_def, "windowHours": window_hours, "oosPct": oos_pct, "oosMode": oos_mode}


def _validate_clone_args(slug: object, name: Optional[str], idempotency_key: Optional[str]) -> tuple[str, dict[str, Any], dict[str, str]]:
    if type(slug) is not str or not slug or slug.strip() != slug or _ENCODED_FORBIDDEN_RE.search(slug):
        raise _invalid("INVALID_PATH_SEGMENT", "slug must be a single non-empty, unpadded path segment")
    candidate = slug
    for _ in range(4):
        if (
            not candidate or candidate in (".", "..") or ".." in candidate or "/" in candidate or "\\" in candidate
            or any(ord(c) < 0x20 or 0x7F <= ord(c) <= 0x9F or 0xD800 <= ord(c) <= 0xDFFF for c in candidate)
        ):
            raise _invalid("INVALID_PATH_SEGMENT", "slug contains forbidden path traversal or control chars")
        decoded = unquote(candidate)
        if decoded == candidate:
            break
        candidate = decoded
    if name is not None and (type(name) is not str or not name.strip()):
        raise _invalid("VALIDATION_ERROR", "name must be a non-empty string")
    body: dict[str, Any] = {} if name is None else {"name": name}
    headers = _key(str(uuid4()) if idempotency_key is None else idempotency_key)
    return f"{_ROOT}/public/templates/{quote(slug, safe='')}/clone", body, headers


def _unwrap_envelope(envelope: object, status: int = 200) -> Mapping[str, Any]:
    if (
        not isinstance(envelope, Mapping)
        or (envelope.get("ok") is not True and envelope.get("success") is not True)
        or not isinstance(envelope.get("data"), Mapping)
    ):
        raise _bad("Invalid TA3 portal response envelope", status=status)
    return envelope["data"]


def _resolve_transport(client: Any, *, is_async: bool) -> tuple[str, Any]:
    httpx_cls = httpx.AsyncClient if is_async else httpx.Client
    http_cls = AsyncHttpClient if is_async else HttpClient
    live_cls = AsyncLiveHttpClient if is_async else LiveHttpClient
    session = client if isinstance(client, httpx_cls) else getattr(client, "_session", None)
    if isinstance(session, httpx_cls):
        return ("httpx", session)
    http = getattr(client, "_http", client)
    if isinstance(http, http_cls) and not isinstance(http, live_cls):
        return ("httpx", http._client)
    if callable(getattr(http, "request", None)):
        # A sync request would reach the server before `await` fails, so refuse it here.
        if is_async and not inspect.iscoroutinefunction(http.request):
            raise TypeError("async operations require an async client, got a synchronous client")
        return ("request", http)
    raise _invalid("VALIDATION_ERROR", f"client must be a {'async' if is_async else 'sync'} Portal or SDK client")


def _finish_httpx(resp: Optional[httpx.Response], err: Optional[tuple[str, str, bool]], session: Any, headers: Any) -> Mapping[str, Any]:
    if err is not None:
        raise NetworkError(status=0, code=err[0], message=err[1], retryable=err[2])
    assert resp is not None
    return _decode_portal_httpx(resp, session=session, headers=headers)


def _post_sync(client: Any, path: str, body: Mapping[str, Any], headers: Optional[Mapping[str, str]] = None) -> Mapping[str, Any]:
    kind, target = _resolve_transport(client, is_async=False)
    if kind == "request":
        return _unwrap_envelope(target.request("POST", path, body=body, headers=headers))
    err: Optional[tuple[str, str, bool]] = None
    resp: Optional[httpx.Response] = None
    try:
        resp = target.post(path, json=body, headers=headers, follow_redirects=False)
    except httpx.HTTPError as exc:
        err = _sanitize_transport_error(exc, method="POST", session=target, headers=headers)
    return _finish_httpx(resp, err, target, headers)


async def _post_async(client: Any, path: str, body: Mapping[str, Any], headers: Optional[Mapping[str, str]] = None) -> Mapping[str, Any]:
    kind, target = _resolve_transport(client, is_async=True)
    if kind == "request":
        return _unwrap_envelope(await target.request("POST", path, body=body, headers=headers))
    err: Optional[tuple[str, str, bool]] = None
    resp: Optional[httpx.Response] = None
    try:
        resp = await target.post(path, json=body, headers=headers, follow_redirects=False)
    except httpx.HTTPError as exc:
        err = _sanitize_transport_error(exc, method="POST", session=target, headers=headers)
    return _finish_httpx(resp, err, target, headers)


def preview_backtest(
    client: Any, definition: Mapping[str, Any], *, window_hours: int = 72,
    oos_pct: int = 30, oos_mode: Literal["continuous"] = "continuous",
) -> PreviewBacktestResult:
    """POST /api/platform/v1/agents/preview-backtest on an unsaved strategy draft."""
    body = _validate_preview_body(definition, window_hours, oos_pct, oos_mode)
    return PreviewBacktestResult.from_dict(_post_sync(client, f"{_ROOT}/preview-backtest", body))


async def async_preview_backtest(
    client: Any, definition: Mapping[str, Any], *, window_hours: int = 72,
    oos_pct: int = 30, oos_mode: Literal["continuous"] = "continuous",
) -> PreviewBacktestResult:
    """Async counterpart of :func:`preview_backtest`."""
    body = _validate_preview_body(definition, window_hours, oos_pct, oos_mode)
    return PreviewBacktestResult.from_dict(await _post_async(client, f"{_ROOT}/preview-backtest", body))


def clone_public_template(
    client: Any, slug: str, *, name: Optional[str] = None, idempotency_key: Optional[str] = None,
) -> ClonePublicTemplateResult:
    """POST /api/platform/v1/agents/public/templates/{slug}/clone into a private editable draft."""
    path, body, headers = _validate_clone_args(slug, name, idempotency_key)
    return _parse_clone(_post_sync(client, path, body, headers), slug)


async def async_clone_public_template(
    client: Any, slug: str, *, name: Optional[str] = None, idempotency_key: Optional[str] = None,
) -> ClonePublicTemplateResult:
    """Async counterpart of :func:`clone_public_template`."""
    path, body, headers = _validate_clone_args(slug, name, idempotency_key)
    return _parse_clone(await _post_async(client, path, body, headers), slug)


# HaltLiveRunResult already has the optional flattening field, so both names are one type.
HaltOrFlattenResult: TypeAlias = HaltLiveRunResult


def _halt_request(
    run_id: str, confirm: object, reason: Optional[str], flatten: Optional[bool], key: Optional[str],
) -> tuple[str, dict[str, Any], dict[str, str]]:
    body = validate_stop_body(confirm, reason)
    if flatten is not None:
        if type(flatten) is not bool:
            raise _invalid("VALIDATION_ERROR", "flatten must be a boolean")
        body["flatten"] = flatten  # The server refuses null, so None is not sent.
    return f"{_ROOT}{_live_run_path(run_id)}/halt", body, _live_headers("POST", key)


def _require_keys(raw: Mapping[str, Any], keys: frozenset[str], name: str) -> None:
    missing = sorted(keys - raw.keys())
    if missing:
        raise _bad(f"{name} is missing field(s): {', '.join(missing)}")


def _check_positions(raw: object, name: str) -> None:
    if not isinstance(raw, list):
        raise _bad(f"{name} must be a list")
    for i, item in enumerate(raw):
        position = _as_map(item, f"{name}[{i}]")
        for key in ("venue", "marketId", "outcomeId"):
            _as_str(position.get(key), f"{name}[{i}].{key}")
        for key in ("sizeMicros", "avgCostMicros"):
            _as_int(position.get(key), f"{name}[{i}].{key}", lo=0)


def _check_run_summary(raw: object) -> None:
    summary = _as_map(raw, "run.summary")
    _require_keys(summary, AgentRunSummary.__required_keys__, "run.summary")
    for key in ("cashMicros", "realizedPnlMicros", "feesMicros", "exposureMicros", "unpairedExposureMicros"):
        _as_int(summary[key], f"run.summary.{key}")  # The server contract allows signed amounts.
    _as_opt_int(summary["unrealizedPnlMicros"], "run.summary.unrealizedPnlMicros")
    for key in ("asOfSeq", "openOrders", "fillCount", "alertCount", "riskDenialCount", "gapCount"):
        _as_int(summary[key], f"run.summary.{key}", lo=0)
    if summary["lastInputAt"] is not None:
        _as_str(summary["lastInputAt"], "run.summary.lastInputAt")


def _check_live_run_envelope(raw: object) -> None:
    """Check every ``LiveRunEnvelope`` field. The shared reconciliation parser checks ``run.live``."""
    run = _as_map(raw, "run")
    _require_keys(run, LiveRunEnvelope.__required_keys__, "run")
    for key in ("id", "strategyId", "definitionHash", "readinessId", "createdAt"):
        _as_str(run[key], f"run.{key}")
    _as_int(run["revision"], "run.revision", lo=1)
    for key in ("killEpoch", "lastSeq"):
        _as_int(run[key], f"run.{key}", lo=0)
    if run["mode"] != "live":
        raise _bad("run.mode must be 'live'")
    if _as_str(run["status"], "run.status") not in LIVE_RUN_STATUSES:
        raise _bad("run.status is invalid")
    if run["statusReason"] is not None:
        _as_str(run["statusReason"], "run.statusReason", allow_empty=True)
    for key in ("startedAt", "endedAt"):
        if run[key] is not None:
            _as_str(run[key], f"run.{key}")
    if not isinstance(run["assumptions"], list):
        raise _bad("run.assumptions must be a list")
    for i, item in enumerate(run["assumptions"]):
        _as_str(item, f"run.assumptions[{i}]", allow_empty=True)
    _check_run_summary(run["summary"])
    live = parse_live_reconciliation_response({"live": run["live"]})["live"]
    _check_positions(live["positionsLeftOpen"], "run.live.positionsLeftOpen")


def _parse_halt(raw: Mapping[str, Any]) -> HaltOrFlattenResult:
    _check_live_run_envelope(raw.get("run"))
    parse_live_cancel_summary(raw.get("liveCancelSummary"))
    _check_positions(raw.get("positionsLeftOpen"), "positionsLeftOpen")
    _as_bool(raw.get("positionsFinal"), "positionsFinal")
    if raw.get("flattening") is not None:
        _as_bool(raw["flattening"], "flattening")
    return dict(raw)  # type: ignore[return-value]


def halt_live_run(
    client: Any, run_id: str, *, confirm: Literal[True], reason: Optional[str] = None,
    flatten: Optional[bool] = None, idempotency_key: Optional[str] = None,
) -> HaltOrFlattenResult:
    """POST /api/platform/v1/agents/runs/{id}/live/halt. ``flatten=True`` also sells open positions."""
    path, body, headers = _halt_request(run_id, confirm, reason, flatten, idempotency_key)
    return _parse_halt(_post_sync(client, path, body, headers))


async def async_halt_live_run(
    client: Any, run_id: str, *, confirm: Literal[True], reason: Optional[str] = None,
    flatten: Optional[bool] = None, idempotency_key: Optional[str] = None,
) -> HaltOrFlattenResult:
    """Async counterpart of :func:`halt_live_run`."""
    path, body, headers = _halt_request(run_id, confirm, reason, flatten, idempotency_key)
    return _parse_halt(await _post_async(client, path, body, headers))


__all__ = [
    "ClonePublicTemplateResult", "HaltOrFlattenResult", "PreviewBacktestResult", "PreviewBacktestSplitMetrics",
    "async_clone_public_template", "async_halt_live_run", "async_preview_backtest", "clone_public_template",
    "halt_live_run", "preview_backtest",
]
