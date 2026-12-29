"""Sync and async DropCopyBatcher for Predictefy Direct (#118 Wave 2).

Posts bounded batches to ``/v1/exec/drop-copy/batch`` matching the exact server schema in
``packages/execution/src/direct/drop-copy.ts`` and ``drop-copy-routes.ts`` with
fail-closed backpressure, strict 2xx response validation, and deterministic per-batch
``batchId`` and ``Idempotency-Key`` values preserved across retries.
"""
from __future__ import annotations

import asyncio
import datetime as dt
import decimal
from email.utils import parsedate_to_datetime
import hashlib
import json
import math
import re
import threading
import time
from collections import deque
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any, Literal, Optional

from .._http import _extract_url_body_secrets
from ..errors import (
    PredictefyError,
    RateLimitError,
    ValidationError,
    _MaskedSecret,
    map_api_error,
    redact_url_userinfo,
    sanitize_error_detail,
    validate_api_key,
)

DROP_COPY_PATH = "/v1/exec/drop-copy/batch"
DROP_COPY_MIN_BATCH_SIZE = 1
DROP_COPY_MAX_BATCH_SIZE = 500
DROP_COPY_MAX_BATCH_BYTES = 1_048_576
DROP_COPY_MAX_EVENT_PAYLOAD_BYTES = 12_288
DROP_COPY_MAX_JSON_DEPTH = 4
DROP_COPY_MAX_DECIMAL = 1e12
DEFAULT_MAX_BATCH_SIZE = 50
MAX_BATCH_SIZE_LIMIT = DROP_COPY_MAX_BATCH_SIZE
DEFAULT_MAX_QUEUE_SIZE = 10_000
DEFAULT_MAX_RETRIES = 3
MAX_RETRIES_LIMIT = 10
MAX_SAFE_INTEGER = (1 << 53) - 1
MAX_INT32 = (1 << 31) - 1
MAX_DECIMAL_SCALE = 18
MAX_DECIMAL_VALUE = decimal.Decimal("1000000000000")
MAX_EPOCH_MS = 8_640_000_000_000_000
DEFAULT_TIMEOUT_S = 10.0
MIN_TIMEOUT_S = 0.001
MAX_TIMEOUT_S_LIMIT = 300.0
DROP_COPY_MAX_RESPONSE_BYTES = 64 * 1024
DEFAULT_MAX_BACKOFF_S = 5.0
MAX_BACKOFF_S_LIMIT = 300.0
_EPOCH_NAIVE = dt.datetime(1970, 1, 1)
_SECRET_MAX_DEPTH = 6
_PLACEHOLDER_DEDUPE_KEY = "0" * 64
_PLACEHOLDER_LEASE_ID = "00000000-0000-0000-0000-000000000000"
_PLACEHOLDER_BATCH_ID = "dcb_" + "0" * 32

DropReason = Literal["retry_exhausted", "closed"]
SyncTransport = Callable[[str, str, dict[str, str], dict[str, Any]], Any]
AsyncTransport = Callable[[str, str, dict[str, str], dict[str, Any]], Awaitable[Any]]

_VENUE_RE = re.compile(r"\A[a-z0-9][a-z0-9_-]{0,63}\Z")
_UUID_RE = re.compile(r"\A[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\Z", re.IGNORECASE)
_DECIMAL_RE = re.compile(r"\A[0-9]{1,13}(?:\.[0-9]{1,18})?\Z")
_ISO_RE = re.compile(
    r"\A(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))\Z"
)
_CTRL_RE = re.compile(r"[\x00-\x1f\x7f]")
_LONE_SURROGATE_RE = re.compile(r"[\ud800-\udfff]")
_SECRET_FIELD_RE = re.compile(
    r"secret|passphrase|private|mnemonic|seed|password|credential|api[-_]?key|access[-_]?key",
    re.IGNORECASE,
)
_PEM_RE = re.compile(r"-----BEGIN [A-Z ]*KEY-----")
_PROTO_KEYS = frozenset({"__proto__", "constructor", "prototype"})
_CREDENTIAL_FIELDS = frozenset({
    "privatekeypem", "apisecret", "secretkey", "accesskey", "apipassphrase", "authtoken",
    "calleraccesstoken", "apikey", "apikeyid", "keyid", "userapikey", "accesstoken",
    "refreshtoken", "sessiontoken", "privatekey", "clientid", "clientsecret", "oauthclientpair",
})
_EVENT_KEYS = frozenset({
    "venue", "accountRef", "marketId", "outcomeId", "clientOrderId", "venueOrderId", "eventId",
    "orderStatus", "settlementStatus", "filledSize", "remainingSize", "sourceTimestamp",
    "receivedAt", "sequence", "rawStatus", "eventKind", "tradeId", "price", "notional",
    "settlementGroupId", "metadata", "raw",
})
_EVENT_KINDS = frozenset({
    "in_flight", "acked", "cancel_requested", "canceled", "fill", "settlement", "lease_epoch",
})
_SETTLEMENT_STATUSES = frozenset({"matched", "mined", "confirmed", "retrying", "failed"})
_POST_MATCH_SETTLEMENT_STATUSES = frozenset({"mined", "confirmed", "retrying", "failed"})
_STATUS_DEFAULT_EVENT_KIND: dict[str, str] = {
    "in_flight": "in_flight", "submitted": "in_flight", "acked": "acked",
    "cancel_requested": "cancel_requested", "partly_filled": "fill", "filled": "fill",
    "canceled": "canceled", "expired": "canceled", "failed": "canceled",
}


class DropCopyError(PredictefyError):
    """Base error raised by DropCopyBatcher."""


class DropCopyBackpressureError(DropCopyError):
    """Raised when enqueueing into a full bounded DropCopyBatcher queue."""


class DropCopyClosedError(DropCopyError):
    """Raised when enqueueing into a closed DropCopyBatcher."""


@dataclass(frozen=True)
class DropCopyStats:
    """Batcher telemetry. ``sent`` counts accepted plus duplicate events; ``duplicates`` tracks the subset."""

    queued: int
    in_flight: int
    sent: int
    retries: int
    rejected: int
    dropped: int
    duplicates: int = 0


def _invalid_event(message: str = "Invalid drop-copy event") -> ValidationError:
    return ValidationError(status=400, code="INVALID_DROP_COPY_EVENT", message=message)


def _credential_refusal() -> ValidationError:
    return ValidationError(
        status=400,
        code="INVALID_DROP_COPY_EVENT",
        message="key, secret, and passphrase material is never accepted",
    )


def _jsonb_safe(text: str) -> bool:
    return "\x00" not in text and not _LONE_SURROGATE_RE.search(text)


def _is_secret_field(name: str) -> bool:
    return name.lower() in _CREDENTIAL_FIELDS or bool(_SECRET_FIELD_RE.search(name))


def _assert_no_secret_material(value: Any, depth: int = 0) -> None:
    if depth > _SECRET_MAX_DEPTH:
        raise _invalid_event("request body is nested too deep")
    if type(value) is str:
        if _PEM_RE.search(value):
            raise _credential_refusal()
        return
    if type(value) is dict:
        for key, child in value.items():
            if type(key) is not str:
                raise _invalid_event("event keys must be strings")
            if _is_secret_field(key):
                raise _credential_refusal()
            _assert_no_secret_material(child, depth + 1)
        return
    if type(value) is list:
        for child in value:
            _assert_no_secret_material(child, depth + 1)


def _json_bytes(value: Any) -> int:
    try:
        encoded = json.dumps(value, separators=(",", ":"), ensure_ascii=False, allow_nan=False)
    except (TypeError, ValueError) as exc:
        raise _invalid_event("request body must be valid JSON") from exc
    return len(encoded.encode("utf-8"))


def _clone_safe_json(value: Any, depth: int) -> Any:
    if depth > DROP_COPY_MAX_JSON_DEPTH:
        raise _invalid_event("invalid_nested_payload")
    if value is None or type(value) is bool:
        return value
    if type(value) is str:
        if not _jsonb_safe(value):
            raise _invalid_event("invalid_nested_payload")
        return value
    if type(value) is int:
        if abs(value) > MAX_SAFE_INTEGER:
            try:
                fval = float(value)
            except OverflowError:
                raise _invalid_event("invalid_nested_payload") from None
            if not math.isfinite(fval):
                raise _invalid_event("invalid_nested_payload")
        return value
    if type(value) is float:
        if not math.isfinite(value):
            raise _invalid_event("invalid_nested_payload")
        return value
    if type(value) is list:
        return [_clone_safe_json(item, depth + 1) for item in value]
    if type(value) is dict:
        out: dict[str, Any] = {}
        for key, child in value.items():
            if type(key) is not str or key in _PROTO_KEYS or not _jsonb_safe(key):
                raise _invalid_event("invalid_nested_payload")
            out[key] = _clone_safe_json(child, depth + 1)
        return out
    raise _invalid_event("invalid_nested_payload")


def _clone_json_value(value: Any) -> Any:
    if type(value) is dict:
        return {k: _clone_json_value(v) for k, v in value.items()}
    if type(value) is list:
        return [_clone_json_value(item) for item in value]
    return value


def _req_str(value: Any, max_len: int) -> Optional[str]:
    if type(value) is not str:
        return None
    trimmed = value.strip()
    if not trimmed or len(trimmed) > max_len or _CTRL_RE.search(trimmed) or not _jsonb_safe(trimmed):
        return None
    return trimmed


def _opt_str(value: Any, max_len: int) -> tuple[bool, Optional[str]]:
    if value is None:
        return True, None
    parsed = _req_str(value, max_len)
    return (parsed is not None), parsed


def _parse_lease_id(value: Any) -> str:
    if type(value) is not str or not _UUID_RE.match(value):
        raise ValidationError(status=400, code="INVALID_LEASE_ID", message="leaseId must be a UUID")
    return value.lower()


def _parse_decimal(value: Any) -> Optional[tuple[str, decimal.Decimal]]:
    if type(value) is str:
        if not _DECIMAL_RE.match(value):
            return None
        parsed = decimal.Decimal(value)
        if parsed > MAX_DECIMAL_VALUE:
            return None
        return value, parsed
    if type(value) in (int, float):
        if type(value) is float and (not math.isfinite(value) or value < 0.0):
            return None
        if type(value) is int and (value < 0 or value > 1_000_000_000_000):
            return None
        if value == 0:
            return "0", decimal.Decimal(0)
        try:
            parsed = decimal.Decimal(str(value))
        except decimal.InvalidOperation:
            return None
        if not parsed.is_finite() or parsed < 0 or parsed > MAX_DECIMAL_VALUE:
            return None
        text = format(parsed, "f")
        if "." in text:
            text = text.rstrip("0").rstrip(".")
        if not _DECIMAL_RE.match(text):
            return None
        return text, parsed
    return None


def _parse_timestamp(value: Any) -> Optional[int | str]:
    if type(value) is int:
        return value if 0 < value <= MAX_EPOCH_MS else None
    if type(value) is not str:
        return None
    match = _ISO_RE.match(value)
    if not match:
        return None
    y, mo, d, h, mi, s = (int(match.group(i)) for i in range(1, 7))
    frac = match.group(7) or ""
    tz_sign = match.group(9)
    tz_h = int(match.group(10)) if match.group(10) is not None else 0
    tz_m = int(match.group(11)) if match.group(11) is not None else 0
    if tz_h > 23 or tz_m > 59:
        return None
    try:
        naive = dt.datetime(y, mo, d, h, mi, s)
    except ValueError:
        return None
    offset_ms = (tz_h * 60 + tz_m) * 60_000
    if tz_sign == "+":
        offset_ms = -offset_ms
    delta = naive - _EPOCH_NAIVE
    frac_ms = int((frac + "000")[:3])
    ms = (delta.days * 86_400 + delta.seconds) * 1000 + frac_ms + offset_ms
    if not (0 < ms <= MAX_EPOCH_MS):
        return None
    return value


def _bounded_int(v: Any, lo: int, hi: int, name: str) -> int:
    if type(v) is not int or not (lo <= v <= hi):
        raise ValidationError(status=400, code="INVALID_DROP_COPY_LIMIT", message=f"Invalid {name}")
    return v


def _bounded_float(v: Any, lo: float, hi: float, name: str) -> float:
    if type(v) not in (int, float):
        raise ValidationError(status=400, code="INVALID_DROP_COPY_LIMIT", message=f"Invalid {name}")
    try:
        f = float(v)
    except OverflowError:
        raise ValidationError(status=400, code="INVALID_DROP_COPY_LIMIT", message=f"Invalid {name}") from None
    if not math.isfinite(f) or not (lo <= f <= hi):
        raise ValidationError(status=400, code="INVALID_DROP_COPY_LIMIT", message=f"Invalid {name}")
    return f


def _parse_retry_after_ms(header: Optional[str]) -> Optional[int]:
    if not header:
        return None
    try:
        secs = float(header)
    except ValueError:
        try:
            parsed = parsedate_to_datetime(header)
        except (TypeError, ValueError, OverflowError, OSError):
            return None
        if parsed is None:
            return None
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=dt.timezone.utc)
        try:
            secs = parsed.timestamp() - time.time()
        except (OverflowError, OSError, ValueError):
            return None
    if not math.isfinite(secs) or secs <= 0.0:
        return 0
    ms = secs * 1000.0
    if not math.isfinite(ms) or ms >= MAX_SAFE_INTEGER:
        return MAX_SAFE_INTEGER
    return int(ms)


def _clamp_retry_after_s(raw_ms: Any, max_backoff_s: float) -> float:
    if type(raw_ms) is int:
        if raw_ms <= 0:
            return 0.0
        try:
            secs = float(raw_ms) / 1000.0
        except OverflowError:
            return max_backoff_s
    elif type(raw_ms) is float:
        if not math.isfinite(raw_ms):
            return 0.0
        secs = raw_ms / 1000.0
    else:
        return 0.0
    if secs <= 0.0:
        return 0.0
    return min(secs, max_backoff_s)


def _parse_event(raw: Any) -> tuple[dict[str, Any], int]:
    if type(raw) is not dict:
        raise _invalid_event("invalid_event")
    for key in raw:
        if type(key) is not str or key in _PROTO_KEYS:
            raise _invalid_event("invalid_event")
    # Secret hygiene runs BEFORE closed-shape checks so no secret key name is ever echoed.
    _assert_no_secret_material(raw, 0)
    for key in raw:
        if key not in _EVENT_KEYS:
            raise _invalid_event("unknown_event_field")
    venue = raw.get("venue")
    if type(venue) is not str or not _VENUE_RE.match(venue):
        raise _invalid_event("invalid_venue")
    account_ref = _req_str(raw.get("accountRef"), 128)
    market_id = _req_str(raw.get("marketId"), 256)
    outcome_id = _req_str(raw.get("outcomeId"), 256)
    event_id = _req_str(raw.get("eventId"), 128)
    if not account_ref or not market_id or not outcome_id or not event_id:
        raise _invalid_event("invalid_st01_identifier")
    if "clientOrderId" not in raw or "venueOrderId" not in raw or "rawStatus" not in raw:
        raise _invalid_event("invalid_optional_string")
    ok_cid, client_order_id = _opt_str(raw["clientOrderId"], 128)
    ok_vid, venue_order_id = _opt_str(raw["venueOrderId"], 128)
    ok_rs, raw_status = _opt_str(raw["rawStatus"], 128)
    if not ok_cid or not ok_vid or not ok_rs:
        raise _invalid_event("invalid_optional_string")
    if client_order_id is None and venue_order_id is None:
        raise _invalid_event("missing_order_id")
    status_key = raw.get("orderStatus")
    if type(status_key) is not str or status_key not in _STATUS_DEFAULT_EVENT_KIND:
        raise _invalid_event("invalid_status")
    if "settlementStatus" not in raw:
        raise _invalid_event("invalid_status")
    sstat_raw = raw["settlementStatus"]
    if sstat_raw is None:
        settlement_status: Optional[str] = None
    elif type(sstat_raw) is str and sstat_raw in _SETTLEMENT_STATUSES:
        settlement_status = sstat_raw
    else:
        raise _invalid_event("invalid_status")
    filled = _parse_decimal(raw.get("filledSize"))
    remaining = _parse_decimal(raw.get("remainingSize"))
    source_ts = _parse_timestamp(raw.get("sourceTimestamp"))
    received_ts = _parse_timestamp(raw.get("receivedAt"))
    if filled is None or remaining is None or source_ts is None or received_ts is None:
        raise _invalid_event("invalid_numeric_or_time")
    sequence = raw.get("sequence")
    if type(sequence) is not int or not (0 <= sequence <= MAX_INT32):
        raise _invalid_event("invalid_sequence")
    ok_tid, trade_id = _opt_str(raw["tradeId"], 128) if "tradeId" in raw else (True, None)
    ok_sg, settlement_group_id = (
        _opt_str(raw["settlementGroupId"], 128) if "settlementGroupId" in raw else (True, None)
    )
    if not ok_tid or not ok_sg:
        raise _invalid_event("invalid_trade_ref")
    price: Optional[tuple[str, decimal.Decimal]] = None
    if "price" in raw and raw["price"] is not None:
        price = _parse_decimal(raw["price"])
        if price is None:
            raise _invalid_event("invalid_price_or_notional")
    notional: Optional[tuple[str, decimal.Decimal]] = None
    if "notional" in raw and raw["notional"] is not None:
        notional = _parse_decimal(raw["notional"])
        if notional is None:
            raise _invalid_event("invalid_price_or_notional")
    if "eventKind" not in raw:
        if settlement_status is not None and (
            settlement_status in _POST_MATCH_SETTLEMENT_STATUSES or trade_id is None
        ):
            event_kind = "settlement"
        elif trade_id is not None and status_key in ("partly_filled", "filled"):
            event_kind = "fill"
        else:
            event_kind = _STATUS_DEFAULT_EVENT_KIND[status_key]
    else:
        ek_raw = raw["eventKind"]
        if type(ek_raw) is not str or ek_raw not in _EVENT_KINDS:
            raise _invalid_event("invalid_event_kind")
        event_kind = ek_raw
    if event_kind == "fill":
        if trade_id is None:
            raise _invalid_event("missing_trade_id")
        if venue_order_id is None:
            raise _invalid_event("missing_venue_order_id")
        if status_key not in ("partly_filled", "filled"):
            raise _invalid_event("fill_status_mismatch")
        if filled[1] <= 0:
            raise _invalid_event("invalid_fill_size")
    snap: dict[str, Any] = {
        "venue": venue, "accountRef": account_ref, "marketId": market_id, "outcomeId": outcome_id,
        "clientOrderId": client_order_id, "venueOrderId": venue_order_id, "eventId": event_id,
        "orderStatus": status_key, "settlementStatus": settlement_status, "filledSize": filled[0],
        "remainingSize": remaining[0], "sourceTimestamp": source_ts, "receivedAt": received_ts,
        "sequence": sequence, "rawStatus": raw_status,
    }
    if "eventKind" in raw:
        snap["eventKind"] = event_kind
    if "tradeId" in raw:
        snap["tradeId"] = trade_id
    if "price" in raw:
        snap["price"] = price[0] if price is not None else None
    if "notional" in raw:
        snap["notional"] = notional[0] if notional is not None else None
    if "settlementGroupId" in raw:
        snap["settlementGroupId"] = settlement_group_id
    for nested_key in ("metadata", "raw"):
        if nested_key in raw:
            nested = raw[nested_key]
            if type(nested) is not dict:
                raise _invalid_event("invalid_nested_payload")
            snap[nested_key] = _clone_safe_json(nested, 1)
    # Match server payload byte limit including derived fields added during ingestion.
    server_payload: dict[str, Any] = {
        "venue": venue, "accountRef": account_ref, "marketId": market_id, "outcomeId": outcome_id,
        "clientOrderId": client_order_id, "venueOrderId": venue_order_id,
        "orderId": venue_order_id if venue_order_id is not None else client_order_id,
        "eventId": event_id, "eventKind": event_kind, "orderStatus": status_key,
        "settlementStatus": settlement_status, "settlementGroupId": settlement_group_id,
        "tradeId": trade_id, "filledSize": filled[0], "remainingSize": remaining[0],
        "price": price[0] if price is not None else None,
        "notional": notional[0] if notional is not None else None,
        "sourceTimestamp": source_ts, "receivedAt": received_ts, "sequence": sequence,
        "rawStatus": raw_status, "dedupeKey": _PLACEHOLDER_DEDUPE_KEY,
        "leaseId": _PLACEHOLDER_LEASE_ID, "batchId": _PLACEHOLDER_BATCH_ID,
    }
    if "metadata" in snap:
        server_payload["metadata"] = snap["metadata"]
    if "raw" in snap:
        server_payload["raw"] = snap["raw"]
    if _json_bytes(server_payload) > DROP_COPY_MAX_EVENT_PAYLOAD_BYTES:
        raise _invalid_event("event_payload_too_large")
    return snap, _json_bytes(snap)


def _batch_ids(lease_id: str, events: list[dict[str, Any]]) -> tuple[str, str]:
    canonical = json.dumps(
        {"leaseId": lease_id, "events": events},
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
    )
    digest = hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:32]
    return f"dcb_{digest}", f"dc_{digest}"


def _envelope_overhead(lease_id: str, batch_id: str) -> int:
    return _json_bytes({"leaseId": lease_id, "batchId": batch_id, "events": []})


def _copy_body(lease_id: str, batch_id: str, events: list[dict[str, Any]]) -> dict[str, Any]:
    return {"leaseId": lease_id, "batchId": batch_id, "events": [_clone_json_value(ev) for ev in events]}


def _notify(fn: Optional[Callable[..., Any]], events: list[dict[str, Any]], arg: Any) -> None:
    if fn is None:
        return
    for event in events:
        try:
            fn(event, arg)
        except Exception:  # noqa: BLE001 - observer failures must never stop draining
            pass


def _malformed_response(status: int, message: str) -> PredictefyError:
    return PredictefyError(
        status=status, code="MALFORMED_DROP_COPY_RESPONSE", message=message, retryable=False
    )


def _parse_drop_copy_response(
    body: Any,
    expected_count: int,
    api_key: Optional[str],
    *,
    status: int = 200,
    extra_secrets: tuple[str, ...] = (),
) -> dict[str, int]:
    """Validate the server ``{success: true, data: {accepted, duplicates, rejected, serverTimeMs}}`` body."""
    if type(body) is not dict:
        raise _malformed_response(status, f"HTTP {status} response body must be a JSON object")
    if body.get("success") is False or body.get("ok") is False:
        detail = sanitize_error_detail(body.get("error"), api_key, status, extra_secrets=extra_secrets)
        code = str(detail["code"]) if detail and detail.get("code") is not None else "DROP_COPY_REJECTED"
        message = (
            str(detail["message"])
            if detail and detail.get("message") is not None
            else f"HTTP {status} response reported failure"
        )
        exchange_raw = detail.get("exchange") if detail else None
        exchange = str(exchange_raw) if exchange_raw is not None else None
        details: Any = detail.get("details") if detail else None
        raise PredictefyError(
            status=status, code=code, message=message, retryable=False, exchange=exchange, details=details
        )
    if body.get("success") is not True:
        raise _malformed_response(status, f"HTTP {status} response missing success=true")
    data = body.get("data")
    if type(data) is not dict:
        raise _malformed_response(status, f"HTTP {status} response data must be an object")
    accepted = data.get("accepted")
    duplicates = data.get("duplicates")
    rejected = data.get("rejected")
    server_time_ms = data.get("serverTimeMs")
    if (
        type(accepted) is not int or accepted < 0
        or type(duplicates) is not int or duplicates < 0
        or type(rejected) is not int or rejected < 0
        or type(server_time_ms) is not int or not (0 <= server_time_ms <= MAX_EPOCH_MS)
    ):
        raise _malformed_response(status, f"HTTP {status} response data counts are invalid")
    if accepted + duplicates + rejected != expected_count:
        raise _malformed_response(
            status,
            f"HTTP {status} response count mismatch: got {accepted + duplicates + rejected}, expected {expected_count}",
        )
    return {
        "accepted": accepted,
        "duplicates": duplicates,
        "rejected": rejected,
        "serverTimeMs": server_time_ms,
    }


def _read_bounded_drop_copy_bytes(resp: Any, limit: Optional[int] = None) -> Optional[bytes]:
    cap = DROP_COPY_MAX_RESPONSE_BYTES if limit is None else limit
    body = bytearray()
    for chunk in resp.iter_bytes():
        remaining = cap + 1 - len(body)
        body.extend(chunk[:remaining])
        if len(body) > cap:
            return None
    return bytes(body)


async def _aread_bounded_drop_copy_bytes(
    resp: Any, limit: Optional[int] = None
) -> Optional[bytes]:
    cap = DROP_COPY_MAX_RESPONSE_BYTES if limit is None else limit
    body = bytearray()
    async for chunk in resp.aiter_bytes():
        remaining = cap + 1 - len(body)
        body.extend(chunk[:remaining])
        if len(body) > cap:
            return None
    return bytes(body)


def _raise_for_httpx(
    resp: Any,
    api_key: Optional[str],
    *,
    expected_count: Optional[int] = None,
    raw_content: Optional[bytes] = None,
    overflow: bool = False,
    extra_secrets: tuple[str, ...] = (),
) -> dict[str, int]:
    if 200 <= resp.status_code < 300:
        if overflow:
            raise _malformed_response(
                resp.status_code,
                f"HTTP {resp.status_code} response body exceeded maximum size of {DROP_COPY_MAX_RESPONSE_BYTES} bytes",
            )
        content = raw_content if raw_content is not None else getattr(resp, "content", None)
        if content is not None and not content.strip():
            raise _malformed_response(resp.status_code, f"HTTP {resp.status_code} response body is empty")
        try:
            body = json.loads(content) if raw_content is not None else resp.json()
        except Exception as exc:  # noqa: BLE001
            raise _malformed_response(resp.status_code, f"HTTP {resp.status_code} response is not valid JSON") from exc
        if expected_count is None:
            if type(body) is dict and (body.get("success") is False or body.get("ok") is False):
                return _parse_drop_copy_response(
                    body, 0, api_key, status=resp.status_code, extra_secrets=extra_secrets
                )
            if type(body) is not dict or body.get("success") is not True or type(body.get("data")) is not dict:
                raise _malformed_response(resp.status_code, f"HTTP {resp.status_code} response is malformed")
            data = body["data"]
            a, d, r = data.get("accepted"), data.get("duplicates"), data.get("rejected")
            if type(a) is not int or a < 0 or type(d) is not int or d < 0 or type(r) is not int or r < 0:
                raise _malformed_response(resp.status_code, f"HTTP {resp.status_code} response data counts are invalid")
            return _parse_drop_copy_response(
                body, a + d + r, api_key, status=resp.status_code, extra_secrets=extra_secrets
            )
        return _parse_drop_copy_response(
            body, expected_count, api_key, status=resp.status_code, extra_secrets=extra_secrets
        )
    detail = retry_ms = None
    if not overflow:
        try:
            body = json.loads(raw_content) if raw_content is not None else resp.json()
            if isinstance(body, dict):
                detail = sanitize_error_detail(
                    body.get("error"), api_key, resp.status_code, extra_secrets=extra_secrets
                )
        except Exception:  # noqa: BLE001
            pass
    retry_ms = _parse_retry_after_ms(resp.headers.get("retry-after"))
    raise map_api_error(resp.status_code, detail, retry_after_ms=retry_ms)


_Note = tuple[Callable[..., Any], list[dict[str, Any]], Any]
_QueuedItem = tuple[str, dict[str, Any], int]
_InterruptedBatch = tuple[str, str, list[dict[str, Any]], str]


class _BatcherCore:
    def __init__(
        self, *, base_url: Optional[str] = None, api_key: Optional[str] = None,
        lease_id: Optional[str] = None,
        max_batch_size: int = DEFAULT_MAX_BATCH_SIZE, max_queue_size: int = DEFAULT_MAX_QUEUE_SIZE,
        max_retries: int = DEFAULT_MAX_RETRIES, timeout_s: float = DEFAULT_TIMEOUT_S,
        max_backoff_s: float = DEFAULT_MAX_BACKOFF_S,
        on_drop: Optional[Callable[[dict[str, Any], DropReason], Any]] = None,
        on_reject: Optional[Callable[[dict[str, Any], int], Any]] = None, has_transport: bool = False,
    ) -> None:
        self._base_url = base_url.rstrip("/") if isinstance(base_url, str) and base_url.strip() else None
        if not has_transport and self._base_url is None:
            raise ValidationError(status=400, code="MISSING_BASE_URL", message="Missing drop-copy base_url")
        self._url_secrets: tuple[_MaskedSecret, ...] = (
            _extract_url_body_secrets(self._base_url) if self._base_url is not None else ()
        )
        self._lease_id = _parse_lease_id(lease_id) if lease_id is not None else None
        validated_key = validate_api_key(api_key)
        self._api_key: Optional[_MaskedSecret] = _MaskedSecret(validated_key) if validated_key else None
        self._timeout_s = _bounded_float(timeout_s, MIN_TIMEOUT_S, MAX_TIMEOUT_S_LIMIT, "timeout_s")
        self._batch_size = _bounded_int(max_batch_size, DROP_COPY_MIN_BATCH_SIZE, MAX_BATCH_SIZE_LIMIT, "max_batch_size")
        self._capacity = _bounded_int(max_queue_size, 1, MAX_SAFE_INTEGER, "max_queue_size")
        self._max_retries = _bounded_int(max_retries, 0, MAX_RETRIES_LIMIT, "max_retries")
        self._max_backoff_s = _bounded_float(max_backoff_s, 0.0, MAX_BACKOFF_S_LIMIT, "max_backoff_s")
        self._on_drop, self._on_reject = on_drop, on_reject
        self._queue: deque[_QueuedItem] = deque()
        self._interrupted_batch: Optional[_InterruptedBatch] = None
        self._in_flight = self._sent = self._duplicates = self._retries = self._rejected = self._dropped = 0
        self._closed, self._client = False, None

    def _pending_count(self) -> int:
        return len(self._queue) + (len(self._interrupted_batch[2]) if self._interrupted_batch is not None else 0)

    def _has_pending(self) -> bool:
        return self._interrupted_batch is not None or bool(self._queue)

    def _resolve_lease_id(self, lease_id: Optional[str]) -> str:
        if lease_id is not None:
            parsed = _parse_lease_id(lease_id)
            if self._lease_id is not None and parsed != self._lease_id:
                raise ValidationError(
                    status=400, code="LEASE_ID_MISMATCH", message="event leaseId does not match batcher leaseId"
                )
            return parsed
        if self._lease_id is not None:
            return self._lease_id
        raise ValidationError(status=400, code="INVALID_LEASE_ID", message="leaseId must be a UUID")

    def _enqueue_impl(self, raw: Any, lease_id: Optional[str] = None) -> None:
        resolved_lease = self._resolve_lease_id(lease_id)
        event, byte_len = _parse_event(raw)
        if self._closed:
            raise DropCopyClosedError(status=0, code="DROP_COPY_CLOSED", message="Drop-copy batcher closed")
        if self._pending_count() + self._in_flight >= self._capacity:
            raise DropCopyBackpressureError(
                status=429, code="DROP_COPY_BACKPRESSURE", message="Drop-copy buffer full", retryable=True
            )
        self._queue.append((resolved_lease, event, byte_len))

    def _pop_batch(self) -> _InterruptedBatch:
        if self._interrupted_batch is not None:
            batch = self._interrupted_batch
            self._interrupted_batch = None
            self._in_flight = len(batch[2])
            return batch
        lease_id, first_event, first_bytes = self._queue.popleft()
        events = [first_event]
        total_bytes = _envelope_overhead(lease_id, _PLACEHOLDER_BATCH_ID) + first_bytes
        while self._queue and len(events) < self._batch_size:
            next_lease, _next_ev, next_bytes = self._queue[0]
            if next_lease != lease_id:
                break
            if total_bytes + 1 + next_bytes > DROP_COPY_MAX_BATCH_BYTES:
                break
            _l, ev, b_len = self._queue.popleft()
            events.append(ev)
            total_bytes += 1 + b_len
        batch_id, idempotency_key = _batch_ids(lease_id, events)
        self._in_flight = len(events)
        return lease_id, batch_id, events, idempotency_key

    def _requeue_or_drop(self, batch: _InterruptedBatch) -> Optional[_Note]:
        self._in_flight = 0
        if self._closed:
            self._dropped += len(batch[2])
            return (self._on_drop, batch[2], "closed") if self._on_drop is not None else None
        self._interrupted_batch = batch
        return None

    def _stats_impl(self) -> DropCopyStats:
        return DropCopyStats(
            self._pending_count(), self._in_flight, self._sent,
            self._retries, self._rejected, self._dropped, self._duplicates,
        )

    def _raw_api_key(self) -> Optional[str]:
        return self._api_key.reveal() if self._api_key is not None else None

    def _raw_url_secrets(self) -> tuple[str, ...]:
        return tuple(secret.reveal() for secret in self._url_secrets)

    def __repr__(self) -> str:
        key_state = "'***'" if self._api_key is not None else "None"
        safe_url = redact_url_userinfo(self._base_url) if self._base_url is not None else None
        return f"{type(self).__name__}(base_url={safe_url!r}, api_key={key_state})"

    def _headers(self, idempotency_key: str) -> dict[str, str]:
        h = {"Idempotency-Key": idempotency_key}
        raw_key = self._raw_api_key()
        if raw_key:
            h["Authorization"] = f"Bearer {raw_key}"
        return h

    def _record_result(self, events: list[dict[str, Any]], result: dict[str, int], status: int) -> Optional[_Note]:
        accepted = result["accepted"]
        duplicates = result["duplicates"]
        rejected = result["rejected"]
        self._sent += accepted + duplicates
        self._duplicates += duplicates
        self._rejected += rejected
        if rejected > 0 and self._on_reject is not None:
            # Server returns aggregate counts without per-event indices, so notify every event
            # in the batch on partial or full rejection to avoid silently missing a rejected event.
            return (self._on_reject, events, status)
        return None

    def _plan_failure(
        self, events: list[dict[str, Any]], exc: BaseException, attempt: int
    ) -> tuple[Optional[float], Optional[_Note]]:
        if isinstance(exc, PredictefyError):
            ra = _clamp_retry_after_s(exc.retry_after_ms, self._max_backoff_s) if isinstance(exc, RateLimitError) else 0.0
            # Honor server-declared retryable=False on every status, including 5xx.
            transient = (exc.status >= 500 or exc.status in (0, 429)) and exc.retryable is True
            status = exc.status
        else:
            transient, status, ra = True, 0, 0.0
        if not transient:
            self._rejected += len(events)
            note = (self._on_reject, events, status) if self._on_reject is not None else None
            return None, note
        if attempt >= self._max_retries:
            self._dropped += len(events)
            note = (self._on_drop, events, "retry_exhausted") if self._on_drop is not None else None
            return None, note
        self._retries += 1
        backoff = min(self._max_backoff_s, 0.1 * (2**attempt))
        return min(self._max_backoff_s, max(backoff, ra)), None


class DropCopyBatcher(_BatcherCore):
    """Thread-safe synchronous drop-copy batcher with backpressure and idempotent retries."""

    def __init__(self, *, transport: Optional[SyncTransport] = None, sleep: Callable[[float], Any] = time.sleep, **kw: Any) -> None:
        super().__init__(has_transport=transport is not None, **kw)
        self._transport, self._sleep = transport, sleep
        self._lock, self._flush_lock = threading.Lock(), threading.Lock()

    def stats(self) -> DropCopyStats:
        with self._lock:
            return self._stats_impl()

    def enqueue(self, event: dict[str, Any], *, lease_id: Optional[str] = None) -> None:
        with self._lock:
            self._enqueue_impl(event, lease_id=lease_id)

    def flush(self) -> None:
        while True:
            note: Optional[_Note] = None
            pending_exc: Optional[BaseException] = None
            with self._flush_lock:
                with self._lock:
                    if not self._has_pending():
                        break
                    batch = self._pop_batch()
                lease_id, batch_id, events, idempotency_key = batch
                settled = False
                try:
                    headers = self._headers(idempotency_key)
                    body = _copy_body(lease_id, batch_id, events)
                    for attempt in range(self._max_retries + 1):
                        try:
                            if self._transport is not None:
                                raw_resp = self._transport(
                                    "POST", DROP_COPY_PATH, dict(headers), _copy_body(lease_id, batch_id, events)
                                )
                                result = _parse_drop_copy_response(
                                    raw_resp,
                                    len(events),
                                    self._raw_api_key(),
                                    status=200,
                                    extra_secrets=self._raw_url_secrets(),
                                )
                                status = 200
                            else:
                                if self._client is None:
                                    import httpx
                                    self._client = httpx.Client(timeout=self._timeout_s, follow_redirects=False)
                                with self._client.stream(
                                    "POST", f"{self._base_url}{DROP_COPY_PATH}", headers=headers, json=body
                                ) as resp:
                                    raw_content = _read_bounded_drop_copy_bytes(resp)
                                    result = _raise_for_httpx(
                                        resp,
                                        self._raw_api_key(),
                                        expected_count=len(events),
                                        raw_content=raw_content,
                                        overflow=raw_content is None,
                                        extra_secrets=self._raw_url_secrets(),
                                    )
                                    status = resp.status_code
                            with self._lock:
                                note = self._record_result(events, result, status)
                            settled = True
                            break
                        except Exception as exc:  # noqa: BLE001
                            with self._lock:
                                delay, note = self._plan_failure(events, exc, attempt)
                            if delay is None:
                                settled = True
                                break
                            self._sleep(delay)
                except BaseException as exc:
                    if not settled:
                        with self._lock:
                            note = self._requeue_or_drop(batch)
                    pending_exc = exc
                finally:
                    with self._lock:
                        self._in_flight = 0
            if note is not None:
                _notify(note[0], note[1], note[2])
            if pending_exc is not None:
                raise pending_exc

    def close(self) -> None:
        with self._lock:
            self._closed = True
        try:
            self.flush()
        finally:
            with self._lock:
                client, self._client = self._client, None
            if client is not None:
                client.close()


class AsyncDropCopyBatcher(_BatcherCore):
    """Asyncio drop-copy batcher with backpressure and idempotent retries."""

    def __init__(self, *, transport: Optional[AsyncTransport] = None, sleep: Callable[[float], Awaitable[Any]] = asyncio.sleep, **kw: Any) -> None:
        super().__init__(has_transport=transport is not None, **kw)
        self._transport, self._sleep, self._flush_lock = transport, sleep, asyncio.Lock()

    def stats(self) -> DropCopyStats:
        return self._stats_impl()

    def enqueue(self, event: dict[str, Any], *, lease_id: Optional[str] = None) -> None:
        self._enqueue_impl(event, lease_id=lease_id)

    async def flush(self) -> None:
        while True:
            note: Optional[_Note] = None
            pending_exc: Optional[BaseException] = None
            async with self._flush_lock:
                if not self._has_pending():
                    break
                batch = self._pop_batch()
                lease_id, batch_id, events, idempotency_key = batch
                settled = False
                try:
                    headers = self._headers(idempotency_key)
                    body = _copy_body(lease_id, batch_id, events)
                    for attempt in range(self._max_retries + 1):
                        try:
                            if self._transport is not None:
                                raw_resp = await self._transport(
                                    "POST", DROP_COPY_PATH, dict(headers), _copy_body(lease_id, batch_id, events)
                                )
                                result = _parse_drop_copy_response(
                                    raw_resp,
                                    len(events),
                                    self._raw_api_key(),
                                    status=200,
                                    extra_secrets=self._raw_url_secrets(),
                                )
                                status = 200
                            else:
                                if self._client is None:
                                    import httpx
                                    self._client = httpx.AsyncClient(timeout=self._timeout_s, follow_redirects=False)
                                async with self._client.stream(
                                    "POST", f"{self._base_url}{DROP_COPY_PATH}", headers=headers, json=body
                                ) as resp:
                                    raw_content = await _aread_bounded_drop_copy_bytes(resp)
                                    result = _raise_for_httpx(
                                        resp,
                                        self._raw_api_key(),
                                        expected_count=len(events),
                                        raw_content=raw_content,
                                        overflow=raw_content is None,
                                        extra_secrets=self._raw_url_secrets(),
                                    )
                                    status = resp.status_code
                            note = self._record_result(events, result, status)
                            settled = True
                            break
                        except Exception as exc:  # noqa: BLE001
                            delay, note = self._plan_failure(events, exc, attempt)
                            if delay is None:
                                settled = True
                                break
                            await self._sleep(delay)
                except BaseException as exc:
                    if not settled:
                        note = self._requeue_or_drop(batch)
                    pending_exc = exc
                finally:
                    self._in_flight = 0
            if note is not None:
                _notify(note[0], note[1], note[2])
            if pending_exc is not None:
                raise pending_exc

    async def close(self) -> None:
        self._closed = True
        try:
            await self.flush()
        finally:
            client, self._client = self._client, None
            if client is not None:
                await client.aclose()
