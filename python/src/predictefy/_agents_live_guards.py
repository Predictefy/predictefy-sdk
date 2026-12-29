"""Fail-closed input guards and strict response parsers for ``agents-v1.3`` live trading.

Pure functions shared by sync and async clients. Strictly venue-neutral.
"""

from __future__ import annotations

import math
import re
from typing import Any, Mapping, Optional, Sequence
from urllib.parse import quote, unquote

from .agents_live_types import (
    AGENTS_CONTRACT_HEADER, AGENTS_LIVE_CONTRACT_VERSION, CONFIRM_LIVE_TOKEN,
    CONSENT_ACKNOWLEDGE_TOKEN, LIVE_CANCEL_STATES, LIVE_HALT_REASONS, LIVE_KILL_FENCES,
    LIVE_LANES, LIVE_LEG_ROLES, LIVE_ORDER_DETAIL_STATES, LIVE_ORDER_QUERY_STATUSES,
    LIVE_POSITION_CHECKS, LIVE_RECEIPTS_STATES, LIVE_TRADING_STATES,
)
from .errors import NetworkError, ValidationError

_MAX_KEY_LENGTH = 200
_KEY_RE = re.compile(rf"\A[!-+.-~-]{{1,{_MAX_KEY_LENGTH}}}\Z")
_USD_DECIMAL_RE = re.compile(r"\A(?:0|[1-9][0-9]{0,8})(?:\.[0-9]{1,6})?\Z")
_SHA256_HEX_RE = re.compile(r"\A[0-9a-f]{64}\Z")
_VENUE_SLUG_RE = re.compile(r"\A[a-z0-9][a-z0-9_-]{0,63}\Z")

_CAP_KEYS = frozenset({
    "maxOrderUsd", "maxOpenExposureUsd", "maxDailySpendUsd",
    "maxDailyLossUsd", "maxOrdersPerMinute", "maxOpenOrders",
})
_BOUNDED_LEG_KEYS = frozenset({"mode", "maxUnhedgedUsd", "hedgeTimeoutMs", "maxUnwindLossUsd"})
_CANCEL_SUMMARY_KEYS = frozenset({
    "total", "neverPlaced", "cancelRequested", "venueConfirmed", "filled", "unresolved",
})
_DISJOINT_BUCKETS = ("neverPlaced", "cancelRequested", "venueConfirmed", "filled", "unresolved")
_PAPER_CANCEL_SUMMARY_KEYS = frozenset({"requested", "acknowledged", "failed"})
_BINDING_REF_KEYS = frozenset({"id", "venue", "lane"})
_USAGE_KEYS = frozenset({
    "exposureUsd", "spend24hUsd", "loss24hUsd", "unvaluedPositions", "openOrders", "ordersLastMinute",
})
_ORDER_COUNT_KEYS = frozenset({
    "reserved", "dispatching", "working", "unknown", "cancelPending", "receiptsPending",
})


def _invalid(code: str, message: str) -> ValidationError:
    return ValidationError(status=400, code=code, message=message, retryable=False)


def _bad_response(message: str) -> NetworkError:
    return NetworkError(status=0, code="INVALID_RESPONSE", message=message, retryable=False)


def _has_control_chars(value: str) -> bool:
    return any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value)


def _strict_int(
    value: object, name: str, *, min_value: int, max_value: Optional[int], code: str
) -> int:
    """Require an exact int (rejecting bool, float, NaN, Infinity, str) within [min, max]."""
    if type(value) is not int:
        raise _invalid(code, f"{name} must be an integer, not {type(value).__name__}")
    if value < min_value or (max_value is not None and value > max_value):
        bound = f"{min_value}..{max_value}" if max_value is not None else f">= {min_value}"
        raise _invalid(code, f"{name} must be an integer in range {bound}")
    return value


def _strict_non_neg_response_int(value: object, name: str) -> int:
    if type(value) is not int or value < 0:
        raise _bad_response(f"{name} must be a non-negative integer")
    return value


def _require_non_empty_str(value: object, name: str, *, code: str = "VALIDATION_ERROR") -> str:
    if type(value) is not str or not value or value.strip() != value or _has_control_chars(value):
        raise _invalid(
            code,
            f"{name} must be a non-empty string without leading/trailing whitespace or control chars",
        )
    return value


def validate_path_segment(value: object, name: str) -> str:
    """Validate one URL path segment, refusing slashes, dot traversal, query/fragment, and control chars."""
    if type(value) is not str or not value or value.strip() != value:
        raise _invalid("INVALID_PATH_SEGMENT", f"{name} must be a non-empty string without outer whitespace")
    candidate = value
    for _ in range(4):
        if (
            not candidate or candidate in (".", "..") or ".." in candidate
            or any(ch in candidate for ch in ("/", "\\", "?", "#")) or _has_control_chars(candidate)
        ):
            raise _invalid("INVALID_PATH_SEGMENT", f"{name} contains forbidden path-traversal, slash, or control chars")
        decoded = unquote(candidate)
        if decoded == candidate:
            break
        candidate = decoded
    return value


def encode_path_segment(value: object, name: str) -> str:
    """Validate and percent-encode a single path segment."""
    return quote(validate_path_segment(value, name), safe="")


def validate_idempotency_key(key: object) -> str:
    """Validate ``Idempotency-Key``: 1..200 visible printable ASCII chars, no whitespace or comma."""
    if type(key) is not str or not _KEY_RE.fullmatch(key) or key.lower() in ("none", "null", "undefined"):
        raise _invalid(
            "INVALID_IDEMPOTENCY_KEY",
            f"idempotency_key is required (1..{_MAX_KEY_LENGTH} visible ASCII chars, no whitespace/commas)",
        )
    return key


def build_live_headers(
    method: str, *, idempotency_key: Optional[object] = None, extra_headers: Optional[Mapping[str, str]] = None,
) -> dict[str, str]:
    """Build contract headers, requiring Idempotency-Key on mutations and forbidding it on GET."""
    verb = method.upper() if type(method) is str else ""
    if verb not in ("GET", "POST", "PUT", "PATCH", "DELETE"):
        raise _invalid("VALIDATION_ERROR", f"unsupported HTTP method: {method!r}")

    headers: dict[str, str] = {AGENTS_CONTRACT_HEADER: AGENTS_LIVE_CONTRACT_VERSION}
    if extra_headers is not None:
        if not isinstance(extra_headers, Mapping):
            raise _invalid("VALIDATION_ERROR", "extra_headers must be a mapping")
        seen_names: set[str] = {AGENTS_CONTRACT_HEADER.lower()}
        for raw_name, raw_val in extra_headers.items():
            if type(raw_name) is not str or type(raw_val) is not str:
                raise _invalid("VALIDATION_ERROR", "header names and values must be strings")
            lower_name = raw_name.strip().lower()
            if lower_name == "idempotency-key":
                code = "IDEMPOTENCY_KEY_FORBIDDEN" if verb == "GET" else "VALIDATION_ERROR"
                msg = (
                    "Idempotency-Key header is strictly forbidden on GET requests" if verb == "GET"
                    else "pass idempotency_key via the dedicated parameter instead of extra_headers"
                )
                raise _invalid(code, msg)
            if lower_name == AGENTS_CONTRACT_HEADER.lower():
                raise _invalid("VALIDATION_ERROR", f"{AGENTS_CONTRACT_HEADER} header cannot be overridden")
            if not raw_name or raw_name.strip() != raw_name or _has_control_chars(raw_name) or _has_control_chars(raw_val):
                raise _invalid("VALIDATION_ERROR", "header names and values must not have padding or control chars")
            if lower_name in seen_names:
                raise _invalid("VALIDATION_ERROR", f"duplicate header name: {raw_name!r}")
            seen_names.add(lower_name)
            headers[raw_name] = raw_val

    if verb == "GET":
        if idempotency_key is not None:
            raise _invalid("IDEMPOTENCY_KEY_FORBIDDEN", "Idempotency-Key header is strictly forbidden on GET requests")
        return headers

    headers["idempotency-key"] = validate_idempotency_key(idempotency_key)
    return headers


def parse_usd_micros(
    value: object, field_name: str, *, allow_zero: bool = False, code: str = "LIVE_CAPS_REQUIRED",
) -> int:
    """Parse an exact USD decimal string into integer micro-USD without floating-point math."""
    if type(value) is not str:
        raise _invalid(code, f"{field_name} must be a decimal string, not {type(value).__name__}")
    if not _USD_DECIMAL_RE.fullmatch(value):
        raise _invalid(code, f"{field_name} must match decimal USD format (up to 6 decimals)")
    whole, _, frac = value.partition(".")
    micros = int(whole) * 1_000_000 + int(frac.ljust(6, "0"))
    if not allow_zero and micros <= 0:
        raise _invalid(code, f"{field_name} must be strictly greater than 0")
    return micros


def validate_live_caps(caps: object) -> tuple[dict[str, Any], int]:
    """Validate all six live caps fail-closed and return (normalized_caps, max_open_exposure_micros)."""
    if not isinstance(caps, Mapping):
        raise _invalid("LIVE_CAPS_REQUIRED", "caps must be a mapping containing all six cap fields")
    keys = set(caps.keys())
    unknown = sorted(str(k) for k in keys - _CAP_KEYS)
    if unknown:
        raise _invalid("LIVE_CAPS_REQUIRED", f"caps contains unknown field(s): {', '.join(unknown)}")
    missing = sorted(_CAP_KEYS - keys)
    if missing:
        raise _invalid("LIVE_CAPS_REQUIRED", f"caps is missing required field(s): {', '.join(missing)}")

    max_order = parse_usd_micros(caps["maxOrderUsd"], "maxOrderUsd")
    max_exposure = parse_usd_micros(caps["maxOpenExposureUsd"], "maxOpenExposureUsd")
    max_spend = parse_usd_micros(caps["maxDailySpendUsd"], "maxDailySpendUsd")
    parse_usd_micros(caps["maxDailyLossUsd"], "maxDailyLossUsd")

    if max_exposure < max_order:
        raise _invalid("LIVE_CAPS_REQUIRED", "maxOpenExposureUsd must be >= maxOrderUsd")
    if max_spend < max_order:
        raise _invalid("LIVE_CAPS_REQUIRED", "maxDailySpendUsd must be >= maxOrderUsd")

    max_per_min = _strict_int(
        caps["maxOrdersPerMinute"], "maxOrdersPerMinute",
        min_value=1, max_value=600, code="LIVE_CAPS_REQUIRED",
    )
    max_open = _strict_int(
        caps["maxOpenOrders"], "maxOpenOrders",
        min_value=1, max_value=1000, code="LIVE_CAPS_REQUIRED",
    )
    normalized: dict[str, Any] = {
        "maxOrderUsd": caps["maxOrderUsd"],
        "maxOpenExposureUsd": caps["maxOpenExposureUsd"],
        "maxDailySpendUsd": caps["maxDailySpendUsd"],
        "maxDailyLossUsd": caps["maxDailyLossUsd"],
        "maxOrdersPerMinute": max_per_min,
        "maxOpenOrders": max_open,
    }
    return normalized, max_exposure


def validate_leg_policy(
    leg_policy: object, *, max_open_exposure_micros: Optional[int] = None
) -> dict[str, Any]:
    """Validate ``LegPolicy`` strictly against Section 8.2 and Appendix A bounds."""
    if not isinstance(leg_policy, Mapping):
        raise _invalid("INVALID_LEG_POLICY", "leg_policy must be a mapping")
    mode = leg_policy.get("mode")
    keys = set(leg_policy.keys())
    if mode == "single_venue":
        unknown = sorted(str(k) for k in keys - {"mode"})
        if unknown:
            raise _invalid("INVALID_LEG_POLICY", f"unknown field(s): {', '.join(unknown)}")
        return {"mode": "single_venue"}
    if mode == "bounded_multi_leg":
        unknown = sorted(str(k) for k in keys - _BOUNDED_LEG_KEYS)
        if unknown:
            raise _invalid("INVALID_LEG_POLICY", f"unknown field(s): {', '.join(unknown)}")
        missing = sorted(_BOUNDED_LEG_KEYS - keys)
        if missing:
            raise _invalid("INVALID_LEG_POLICY", f"missing field(s): {', '.join(missing)}")
        unhedged = parse_usd_micros(
            leg_policy["maxUnhedgedUsd"], "maxUnhedgedUsd",
            allow_zero=False, code="INVALID_LEG_POLICY",
        )
        if max_open_exposure_micros is not None and unhedged > max_open_exposure_micros:
            raise _invalid("INVALID_LEG_POLICY", "maxUnhedgedUsd must be <= maxOpenExposureUsd")
        parse_usd_micros(
            leg_policy["maxUnwindLossUsd"], "maxUnwindLossUsd",
            allow_zero=True, code="INVALID_LEG_POLICY",
        )
        timeout_ms = _strict_int(
            leg_policy["hedgeTimeoutMs"], "hedgeTimeoutMs",
            min_value=500, max_value=10_000, code="INVALID_LEG_POLICY",
        )
        return {
            "mode": "bounded_multi_leg",
            "maxUnhedgedUsd": leg_policy["maxUnhedgedUsd"],
            "hedgeTimeoutMs": timeout_ms,
            "maxUnwindLossUsd": leg_policy["maxUnwindLossUsd"],
        }
    raise _invalid("INVALID_LEG_POLICY", "leg_policy.mode must be 'single_venue' or 'bounded_multi_leg'")


def validate_live_bindings(bindings: object) -> list[str]:
    """Require 1 or 2 unique, safe binding identifiers."""
    if not isinstance(bindings, Sequence) or isinstance(bindings, (str, bytes, bytearray)):
        raise _invalid("INVALID_BINDINGS", "bindings must be a sequence of 1 or 2 binding IDs")
    if len(bindings) not in (1, 2):
        raise _invalid("INVALID_BINDINGS", "bindings must contain 1 or 2 binding IDs")
    out: list[str] = []
    seen: set[str] = set()
    for idx, item in enumerate(bindings):
        bid = validate_path_segment(item, f"bindings[{idx}]")
        if bid in seen:
            raise _invalid("INVALID_BINDINGS", "bindings must not contain duplicate binding IDs")
        seen.add(bid)
        out.append(bid)
    return out


def validate_confirm_live(confirm_live: object) -> str:
    if type(confirm_live) is not str or confirm_live != CONFIRM_LIVE_TOKEN:
        raise _invalid(
            "LIVE_CONFIRMATION_REQUIRED",
            f"confirm_live must be the exact string {CONFIRM_LIVE_TOKEN!r}",
        )
    return CONFIRM_LIVE_TOKEN


def validate_consent_body(
    terms_version: object, terms_hash: object, acknowledge: object
) -> dict[str, str]:
    version = _require_non_empty_str(terms_version, "terms_version")
    if type(terms_hash) is not str or not _SHA256_HEX_RE.fullmatch(terms_hash):
        raise _invalid("VALIDATION_ERROR", "terms_hash must be 64 lowercase hex characters")
    if type(acknowledge) is not str or acknowledge != CONSENT_ACKNOWLEDGE_TOKEN:
        raise _invalid(
            "LIVE_CONSENT_REQUIRED",
            f"acknowledge must be the exact string {CONSENT_ACKNOWLEDGE_TOKEN!r}",
        )
    return {"termsVersion": version, "termsHash": terms_hash, "acknowledge": CONSENT_ACKNOWLEDGE_TOKEN}


def validate_binding_body(
    lane: object, venue: object, credential_id: object, relay_id: object, link_code: object
) -> dict[str, str]:
    if type(lane) is not str or lane not in LIVE_LANES:
        raise _invalid("VALIDATION_ERROR", "lane must be 'core_execution' or 'delegated_wallet_relay'")
    if type(venue) is not str or not _VENUE_SLUG_RE.fullmatch(venue):
        raise _invalid("VALIDATION_ERROR", "venue must be a lowercase slug (1..64 chars)")
    if lane == "core_execution":
        if relay_id is not None or link_code is not None:
            raise _invalid("VALIDATION_ERROR", "core_execution bindings reject relay_id and link_code")
        return {
            "lane": "core_execution",
            "venue": venue,
            "credentialId": validate_path_segment(credential_id, "credential_id"),
        }
    if credential_id is not None:
        raise _invalid("VALIDATION_ERROR", "delegated_wallet_relay bindings reject credential_id")
    body: dict[str, str] = {
        "lane": "delegated_wallet_relay",
        "venue": venue,
        "relayId": validate_path_segment(relay_id, "relay_id"),
    }
    if link_code is not None:
        body["linkCode"] = _require_non_empty_str(link_code, "link_code")
    return body


def validate_stop_body(confirm: object, reason: object) -> dict[str, Any]:
    if type(confirm) is not bool or confirm is not True:
        raise _invalid("CONFIRMATION_REQUIRED", "confirm must be True")
    body: dict[str, Any] = {"confirm": True}
    if reason is not None:
        body["reason"] = _require_non_empty_str(reason, "reason")
    return body


def validate_list_orders_query(status: object, limit: object, cursor: object) -> dict[str, Any]:
    query: dict[str, Any] = {}
    if status is not None:
        if type(status) is not str or status not in LIVE_ORDER_QUERY_STATUSES:
            raise _invalid("VALIDATION_ERROR", "status is not a valid order query status")
        query["status"] = status
    if limit is not None:
        if isinstance(limit, float) and not math.isfinite(limit):
            raise _invalid("VALIDATION_ERROR", "limit must be a finite integer in range 1..100")
        query["limit"] = _strict_int(limit, "limit", min_value=1, max_value=100, code="VALIDATION_ERROR")
    if cursor is not None:
        query["cursor"] = _require_non_empty_str(cursor, "cursor")
    return query


# -- Strict response parsers ---------------------------------------------------


def _require_mapping(raw: object, label: str) -> Mapping[str, Any]:
    if not isinstance(raw, Mapping):
        raise _bad_response(f"{label} must be an object")
    return raw


def _require_mapping_list(raw: object, label: str) -> list[Mapping[str, Any]]:
    if not isinstance(raw, list) or not all(isinstance(item, Mapping) for item in raw):
        raise _bad_response(f"{label} must be a list of objects")
    return raw


def _require_exact_keys(mapping: Mapping[str, Any], expected: frozenset[str], label: str) -> None:
    keys = set(mapping.keys())
    unknown = sorted(str(k) for k in keys - expected)
    if unknown:
        raise _bad_response(f"{label} has unknown field(s): {', '.join(unknown)}")
    missing = sorted(expected - keys)
    if missing:
        raise _bad_response(f"{label} is missing field(s): {', '.join(missing)}")


def _require_response_str(value: object, name: str) -> str:
    if type(value) is not str or not value or value.strip() != value or _has_control_chars(value):
        raise _bad_response(f"{name} must be a non-empty string")
    return value


def _require_optional_response_str(mapping: Mapping[str, Any], key: str, label: str) -> Optional[str]:
    if key not in mapping:
        raise _bad_response(f"{label} is required")
    value = mapping[key]
    return None if value is None else _require_response_str(value, label)


def _require_response_enum(value: object, allowed: frozenset[str], name: str) -> str:
    if type(value) is not str or value not in allowed:
        raise _bad_response(f"{name} is invalid")
    return value


def _require_response_usd(value: object, name: str) -> str:
    if type(value) is not str or not _USD_DECIMAL_RE.fullmatch(value):
        raise _bad_response(f"{name} must be a decimal USD string")
    return value


def parse_live_cancel_summary(raw: object) -> dict[str, int]:
    """Parse ``LiveCancelSummary`` and enforce the five-disjoint sum invariant."""
    summary = _require_mapping(raw, "liveCancelSummary")
    _require_exact_keys(summary, _CANCEL_SUMMARY_KEYS, "liveCancelSummary")
    parsed = {
        field: _strict_non_neg_response_int(summary[field], f"liveCancelSummary.{field}")
        for field in _CANCEL_SUMMARY_KEYS
    }
    bucket_sum = sum(parsed[name] for name in _DISJOINT_BUCKETS)
    if parsed["total"] != bucket_sum:
        raise _bad_response(
            f"liveCancelSummary sum invariant violated: total={parsed['total']} != {bucket_sum}"
        )
    return parsed


def _parse_paper_cancel_summary(raw: object) -> dict[str, int]:
    summary = _require_mapping(raw, "cancelSummary")
    _require_exact_keys(summary, _PAPER_CANCEL_SUMMARY_KEYS, "cancelSummary")
    parsed = {
        field: _strict_non_neg_response_int(summary[field], f"cancelSummary.{field}")
        for field in _PAPER_CANCEL_SUMMARY_KEYS
    }
    if parsed["requested"] != parsed["acknowledged"] + parsed["failed"]:
        raise _bad_response("cancelSummary invariant violated: requested != acknowledged + failed")
    return parsed


def parse_live_consent_response(raw: object) -> dict[str, Any]:
    data = _require_mapping(raw, "consent response")
    _require_mapping(data.get("consent"), "consent")
    return dict(data)


def parse_live_binding_response(raw: object) -> dict[str, Any]:
    data = _require_mapping(raw, "binding response")
    _require_mapping(data.get("binding"), "binding")
    return dict(data)


def parse_live_binding_revoked_response(raw: object) -> dict[str, Any]:
    data = _require_mapping(raw, "revoke binding response")
    if type(data.get("revoked")) is not bool or data["revoked"] is not True:
        raise _bad_response("revoke binding response must have revoked=True")
    return dict(data)


def parse_live_readiness_response(raw: object) -> dict[str, Any]:
    data = _require_mapping(raw, "readiness response")
    readiness = _require_mapping(data.get("readiness"), "readiness")
    _require_response_str(readiness.get("id"), "readiness.id")
    if type(readiness.get("passed")) is not bool:
        raise _bad_response("readiness.passed must be a boolean")
    return dict(data)


def parse_live_run_started_response(raw: object) -> dict[str, Any]:
    data = _require_mapping(raw, "start live run response")
    run = _require_mapping(data.get("run"), "run")
    _require_response_str(run.get("id"), "run.id")
    return dict(data)


def parse_live_stop_response(raw: object, *, require_kill_switch: bool) -> dict[str, Any]:
    data = _require_mapping(raw, "live stop response")
    run = _require_mapping(data.get("run"), "run")
    _require_response_str(run.get("id"), "run.id")
    _require_mapping_list(data.get("positionsLeftOpen"), "positionsLeftOpen")
    paper_summary = _parse_paper_cancel_summary(data.get("cancelSummary"))
    if require_kill_switch:
        ks = _require_mapping(data.get("killSwitch"), "killSwitch")
        if type(ks.get("active")) is not bool:
            raise _bad_response("killSwitch.active must be a boolean")
        _strict_non_neg_response_int(ks.get("epoch"), "killSwitch.epoch")
        _strict_non_neg_response_int(ks.get("activeRuns"), "killSwitch.activeRuns")
        _require_response_enum(data.get("fence"), LIVE_KILL_FENCES, "fence")
    if type(data.get("positionsFinal")) is not bool:
        raise _bad_response("positionsFinal must be a boolean")
    out = dict(data)
    out["cancelSummary"] = paper_summary
    out["liveCancelSummary"] = parse_live_cancel_summary(data.get("liveCancelSummary"))
    return out


def parse_live_orders_response(raw: object) -> dict[str, Any]:
    data = _require_mapping(raw, "live orders response")
    orders = _require_mapping_list(data.get("orders"), "orders")
    for idx, order in enumerate(orders):
        _require_response_str(order.get("id"), f"orders[{idx}].id")
        live = _require_mapping(order.get("live"), f"orders[{idx}].live")
        _require_response_enum(live.get("state"), LIVE_ORDER_DETAIL_STATES, f"orders[{idx}].live.state")
        _require_response_enum(live.get("cancelState"), LIVE_CANCEL_STATES, f"orders[{idx}].live.cancelState")
        _require_response_enum(live.get("receiptsState"), LIVE_RECEIPTS_STATES, f"orders[{idx}].live.receiptsState")
        _require_response_usd(live.get("heldUsd"), f"orders[{idx}].live.heldUsd")
        _require_response_str(live.get("idempotencyKey"), f"orders[{idx}].live.idempotencyKey")
        _require_response_enum(live.get("lane"), LIVE_LANES, f"orders[{idx}].live.lane")
        leg_role = _require_response_enum(live.get("legRole"), LIVE_LEG_ROLES, f"orders[{idx}].live.legRole")
        pair_id = _require_optional_response_str(live, "pairId", f"orders[{idx}].live.pairId")
        if (leg_role == "single") != (pair_id is None):
            raise _bad_response(f"orders[{idx}].live.pairId must be null iff legRole is 'single'")
        _strict_non_neg_response_int(live.get("feeMicros"), f"orders[{idx}].live.feeMicros")
        for opt_field in ("sendStartedAt", "venueOrderId", "executionId", "expiresAt"):
            _require_optional_response_str(live, opt_field, f"orders[{idx}].live.{opt_field}")

    page = _require_mapping(data.get("page"), "page")
    _strict_non_neg_response_int(page.get("limit"), "page.limit")
    _require_optional_response_str(page, "nextCursor", "page.nextCursor")
    return dict(data)


def _parse_live_run_bindings(raw: object) -> list[dict[str, str]]:
    items = _require_mapping_list(raw, "live.bindings")
    if len(items) not in (1, 2):
        raise _bad_response("live.bindings must contain 1 or 2 bindings")
    out: list[dict[str, str]] = []
    seen_ids: set[str] = set()
    seen_venues: set[str] = set()
    for idx, item in enumerate(items):
        _require_exact_keys(item, _BINDING_REF_KEYS, f"live.bindings[{idx}]")
        bid = _require_response_str(item["id"], f"live.bindings[{idx}].id")
        venue = item["venue"]
        if type(venue) is not str or not _VENUE_SLUG_RE.fullmatch(venue):
            raise _bad_response(f"live.bindings[{idx}].venue must be a lowercase venue slug")
        lane = _require_response_enum(item["lane"], LIVE_LANES, f"live.bindings[{idx}].lane")
        if bid in seen_ids or venue in seen_venues:
            raise _bad_response("live.bindings must not contain duplicate binding IDs or venues")
        seen_ids.add(bid)
        seen_venues.add(venue)
        out.append({"id": bid, "venue": venue, "lane": lane})
    return out


def _parse_live_run_usage(raw: object) -> dict[str, Any]:
    usage = _require_mapping(raw, "live.usage")
    _require_exact_keys(usage, _USAGE_KEYS, "live.usage")
    return {
        "exposureUsd": _require_response_usd(usage["exposureUsd"], "live.usage.exposureUsd"),
        "spend24hUsd": _require_response_usd(usage["spend24hUsd"], "live.usage.spend24hUsd"),
        "loss24hUsd": _require_response_usd(usage["loss24hUsd"], "live.usage.loss24hUsd"),
        "unvaluedPositions": _strict_non_neg_response_int(usage["unvaluedPositions"], "live.usage.unvaluedPositions"),
        "openOrders": _strict_non_neg_response_int(usage["openOrders"], "live.usage.openOrders"),
        "ordersLastMinute": _strict_non_neg_response_int(usage["ordersLastMinute"], "live.usage.ordersLastMinute"),
    }


def _parse_live_run_order_counts(raw: object) -> dict[str, int]:
    orders = _require_mapping(raw, "live.orders")
    _require_exact_keys(orders, _ORDER_COUNT_KEYS, "live.orders")
    return {field: _strict_non_neg_response_int(orders[field], f"live.orders.{field}") for field in _ORDER_COUNT_KEYS}


def parse_live_reconciliation_response(raw: object) -> dict[str, Any]:
    data = _require_mapping(raw, "live reconciliation response")
    live = _require_mapping(data.get("live"), "live")
    _require_response_str(live.get("runId"), "live.runId")
    _require_response_enum(live.get("tradingState"), LIVE_TRADING_STATES, "live.tradingState")
    if "haltReason" not in live:
        raise _bad_response("live.haltReason is required")
    if live["haltReason"] is not None:
        _require_response_enum(live["haltReason"], LIVE_HALT_REASONS, "live.haltReason")
    try:
        parsed_caps, max_exposure = validate_live_caps(live.get("caps"))
        parsed_policy = validate_leg_policy(live.get("legPolicy"), max_open_exposure_micros=max_exposure)
    except ValidationError as exc:
        raise _bad_response(f"live reconciliation caps/legPolicy invalid: {exc.message}") from exc
    parsed_bindings = _parse_live_run_bindings(live.get("bindings"))
    parsed_usage = _parse_live_run_usage(live.get("usage"))
    parsed_orders = _parse_live_run_order_counts(live.get("orders"))
    if type(live.get("positionsFinal")) is not bool:
        raise _bad_response("live.positionsFinal must be a boolean")
    _strict_non_neg_response_int(live.get("finalityVersion"), "live.finalityVersion")
    _require_response_enum(live.get("positionCheck"), LIVE_POSITION_CHECKS, "live.positionCheck")
    _require_mapping_list(live.get("positionsLeftOpen"), "live.positionsLeftOpen")
    for ts_field in ("lastReconciledAt", "stoppedAt", "settledAt"):
        _require_optional_response_str(live, ts_field, f"live.{ts_field}")
    if "liveCancelSummary" not in live:
        raise _bad_response("live.liveCancelSummary is required")
    live_copy = dict(live)
    live_copy["caps"] = parsed_caps
    live_copy["legPolicy"] = parsed_policy
    live_copy["bindings"] = parsed_bindings
    live_copy["usage"] = parsed_usage
    live_copy["orders"] = parsed_orders
    if live["liveCancelSummary"] is not None:
        live_copy["liveCancelSummary"] = parse_live_cancel_summary(live["liveCancelSummary"])
    out = dict(data)
    out["live"] = live_copy
    return out
