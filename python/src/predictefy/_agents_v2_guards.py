"""Fail-closed primitive input guards and header builders for ``AgentsV2Client``.

Pure functions with zero network I/O, shared by the sync and async v2 clients.
"""

from __future__ import annotations

import math
import re
from datetime import datetime
from decimal import Decimal
from typing import Any, Mapping, Optional

from .errors import ValidationError

AGENTS_V2_ROOT = "/v1/agents"
AGENTS_V2_CONTRACT_HEADER = "X-Predictefy-Agents-Contract"
AGENTS_V2_CONTRACT_VERSION = "agents-v2"
IDEMPOTENCY_KEY_HEADER = "Idempotency-Key"

MAX_ID_LENGTH = 128
MAX_KEY_LENGTH = 200
MAX_PAGE_LIMIT = 100
MAX_CURSOR_LENGTH = 512
MAX_SAFE_INT = 9_007_199_254_740_991
MAX_JSON_DEPTH = 32
MUTATING_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})

_IDEMPOTENCY_KEY_RE = re.compile(rf"[!-+.-~-]{{1,{MAX_KEY_LENGTH}}}")
_SHA256_HEX_RE = re.compile(r"[0-9a-f]{64}")
_RFC3339_RE = re.compile(
    r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)",
    re.ASCII,
)
_FORBIDDEN_PATH_CHARS = frozenset({"/", "\\", "?", "#", "%"})


def _fail(code: str, message: str) -> ValidationError:
    return ValidationError(status=400, code=code, message=message, retryable=False)


def _has_control_chars(value: str) -> bool:
    return any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value)


def _is_non_finite_number(value: object) -> bool:
    if isinstance(value, Decimal):
        return not value.is_finite()
    return isinstance(value, float) and not math.isfinite(value)


def validate_finite_json(value: Any, name: str = "body") -> None:
    """Recursively reject NaN, Infinity, non-finite keys, cycles, and excessive nesting."""
    stack: list[tuple[Any, Any, int]] = [(name, value, 0)]
    active_ids: set[int] = set()
    exit_marker = object()
    while stack:
        label, current, depth = stack.pop()
        if label is exit_marker:
            active_ids.discard(current)
            continue
        if _is_non_finite_number(current):
            raise _fail("INVALID_NUMBER", f"{label} must be a finite number")
        if isinstance(current, Mapping):
            if depth >= MAX_JSON_DEPTH:
                raise _fail("INVALID_BODY_PARAM", f"{label} exceeds maximum nesting depth")
            obj_id = id(current)
            if obj_id in active_ids:
                raise _fail("INVALID_BODY_PARAM", f"{label} contains a circular reference")
            active_ids.add(obj_id)
            stack.append((exit_marker, obj_id, depth))
            for key, item in current.items():
                if _is_non_finite_number(key):
                    raise _fail("INVALID_NUMBER", f"{label} has a non-finite key")
                if not isinstance(key, str):
                    raise _fail("INVALID_BODY_PARAM", f"{label} keys must be strings")
                stack.append((f"{label}.{key}", item, depth + 1))
        elif isinstance(current, (list, tuple)):
            if depth >= MAX_JSON_DEPTH:
                raise _fail("INVALID_BODY_PARAM", f"{label} exceeds maximum nesting depth")
            obj_id = id(current)
            if obj_id in active_ids:
                raise _fail("INVALID_BODY_PARAM", f"{label} contains a circular reference")
            active_ids.add(obj_id)
            stack.append((exit_marker, obj_id, depth))
            for idx, item in enumerate(current):
                stack.append((f"{label}[{idx}]", item, depth + 1))


def validate_int(
    value: object,
    name: str,
    *,
    min_value: Optional[int] = None,
    max_value: Optional[int] = None,
) -> int:
    """Require a strict integer (rejecting bool, float, NaN, Infinity, str, and None)."""
    if isinstance(value, bool) or type(value) is not int:
        raise _fail("INVALID_INTEGER", f"{name} must be an integer (bool and float are rejected)")
    if min_value is not None and value < min_value:
        raise _fail("INVALID_INTEGER", f"{name} must be >= {min_value}")
    if max_value is not None and value > max_value:
        raise _fail("INVALID_INTEGER", f"{name} must be <= {max_value}")
    return value


def validate_path_id(value: object, name: str) -> str:
    """Fail-closed validation for URL path segment IDs.

    Rejects non-strings, empty/blank strings, leading/trailing whitespace, slashes, backslashes,
    dot segments, query/fragment/percent delimiters, and control characters.
    """
    if type(value) is not str:
        raise _fail("INVALID_ID", f"{name} must be a non-empty string")
    if not value or value.strip() != value or len(value) > MAX_ID_LENGTH:
        raise _fail(
            "INVALID_ID",
            f"{name} must be 1 to {MAX_ID_LENGTH} characters with no leading or trailing whitespace",
        )
    if value in (".", "..") or ".." in value:
        raise _fail("INVALID_PATH_SEGMENT", f"{name} must not contain dot traversal segments")
    if any(ch in _FORBIDDEN_PATH_CHARS for ch in value):
        raise _fail("INVALID_PATH_SEGMENT", f"{name} must not contain slashes or URL delimiters")
    if _has_control_chars(value) or any(ch.isspace() for ch in value):
        raise _fail("INVALID_PATH_SEGMENT", f"{name} must not contain control or whitespace chars")
    return value


def validate_sha256_hash(value: object, name: str) -> str:
    """Require a 64-character lowercase hexadecimal SHA-256 digest."""
    if type(value) is not str or not _SHA256_HEX_RE.fullmatch(value):
        raise _fail("INVALID_HASH", f"{name} must be a 64-character lowercase hex sha256 digest")
    return value


def validate_rfc3339(value: object, name: str) -> datetime:
    """Require strict RFC 3339 timestamp with 0 to 3 fractional digits and explicit offset."""
    if type(value) is not str or not _RFC3339_RE.fullmatch(value):
        raise _fail(
            "INVALID_TIMESTAMP",
            f"{name} must be an RFC 3339 timestamp with timezone and at most 3 fractional digits",
        )
    normalized = f"{value[:-1]}+00:00" if value.endswith("Z") else value
    # Python 3.10 datetime.fromisoformat requires 3 or 6 fractional digits when a dot is present.
    dot_idx = normalized.find(".")
    if dot_idx != -1:
        tz_idx = max(normalized.find("+", dot_idx), normalized.find("-", dot_idx))
        frac = normalized[dot_idx + 1 : tz_idx]
        normalized = f"{normalized[: dot_idx + 1]}{frac.ljust(3, '0')}{normalized[tz_idx:]}"
    try:
        return datetime.fromisoformat(normalized)
    except ValueError:
        raise _fail("INVALID_TIMESTAMP", f"{name} is not a valid calendar timestamp") from None


def validate_idempotency_key(key: object) -> str:
    """Require a visible printable ASCII idempotency key (1..200 chars, no commas/whitespace)."""
    if (
        type(key) is not str
        or not _IDEMPOTENCY_KEY_RE.fullmatch(key)
        or key.lower() in ("none", "null", "undefined")
    ):
        raise _fail(
            "INVALID_IDEMPOTENCY_KEY",
            f"idempotency_key is required and must be 1 to {MAX_KEY_LENGTH} visible printable "
            "ASCII characters with no whitespace or commas",
        )
    return key


def validate_confirm_true(confirm: object) -> bool:
    """Require strict boolean True for explicit approval/sharing mutations."""
    if type(confirm) is not bool or confirm is not True:
        raise _fail("CONFIRMATION_REQUIRED", "confirm must be True")
    return True


def validate_optional_str(
    value: object,
    name: str,
    *,
    min_length: int = 0,
    max_length: int,
    allow_newlines: bool = False,
) -> Optional[str]:
    if value is None:
        return None
    if type(value) is not str:
        raise _fail("INVALID_BODY_PARAM", f"{name} must be a string")
    if len(value) < min_length or len(value) > max_length:
        raise _fail("INVALID_BODY_PARAM", f"{name} length must be between {min_length} and {max_length}")
    if allow_newlines:
        if any((ord(ch) < 0x20 and ch not in ("\n", "\r", "\t")) or ord(ch) == 0x7F for ch in value):
            raise _fail("INVALID_BODY_PARAM", f"{name} contains forbidden control characters")
    elif _has_control_chars(value):
        raise _fail("INVALID_BODY_PARAM", f"{name} must not contain control characters")
    return value


def build_v2_headers(
    method: str,
    *,
    idempotency_key: Optional[str] = None,
    extra_headers: Optional[Mapping[str, str]] = None,
) -> dict[str, str]:
    """Build contract headers and enforce Idempotency-Key presence on writes and absence on GET."""
    upper_method = method.upper()
    headers: dict[str, str] = {}
    if extra_headers is not None:
        if not isinstance(extra_headers, Mapping):
            raise _fail("INVALID_HEADER", "headers must be a mapping of strings")
        for raw_name, raw_val in extra_headers.items():
            if type(raw_name) is not str or type(raw_val) is not str:
                raise _fail("INVALID_HEADER", "header names and values must be strings")
            if _has_control_chars(raw_name) or _has_control_chars(raw_val):
                raise _fail("INVALID_HEADER", "headers must not contain control characters")
            lower_name = raw_name.lower()
            if lower_name == "idempotency-key":
                if upper_method == "GET":
                    raise _fail(
                        "IDEMPOTENCY_KEY_FORBIDDEN_ON_GET",
                        "Idempotency-Key header is strictly forbidden on GET requests",
                    )
                if idempotency_key is None:
                    idempotency_key = raw_val
                elif idempotency_key != raw_val:
                    raise _fail("INVALID_IDEMPOTENCY_KEY", "conflicting idempotency keys provided")
                continue
            if lower_name == AGENTS_V2_CONTRACT_HEADER.lower():
                if raw_val != AGENTS_V2_CONTRACT_VERSION:
                    raise _fail(
                        "INVALID_CONTRACT_HEADER",
                        f"{AGENTS_V2_CONTRACT_HEADER} must be {AGENTS_V2_CONTRACT_VERSION!r}",
                    )
                continue
            headers[raw_name] = raw_val

    headers[AGENTS_V2_CONTRACT_HEADER] = AGENTS_V2_CONTRACT_VERSION
    if upper_method == "GET":
        if idempotency_key is not None:
            raise _fail(
                "IDEMPOTENCY_KEY_FORBIDDEN_ON_GET",
                "Idempotency-Key header is strictly forbidden on GET requests",
            )
    elif upper_method in MUTATING_METHODS:
        headers[IDEMPOTENCY_KEY_HEADER] = validate_idempotency_key(idempotency_key)
    return headers


def build_page_query(
    *,
    limit: Optional[int] = None,
    cursor: Optional[str] = None,
    extra: Optional[Mapping[str, Any]] = None,
) -> Optional[dict[str, Any]]:
    """Validate bounded pagination arguments and merge with validated extra query fields."""
    query: dict[str, Any] = {k: v for k, v in (extra or {}).items() if v is not None}
    if limit is not None:
        query["limit"] = validate_int(limit, "limit", min_value=1, max_value=MAX_PAGE_LIMIT)
    if cursor is not None:
        if (
            type(cursor) is not str
            or not cursor
            or len(cursor) > MAX_CURSOR_LENGTH
            or _has_control_chars(cursor)
            or any(ch.isspace() for ch in cursor)
        ):
            raise _fail(
                "INVALID_CURSOR",
                f"cursor must be 1 to {MAX_CURSOR_LENGTH} non-whitespace printable characters",
            )
        query["cursor"] = cursor
    return query or None
