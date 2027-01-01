"""Pure boundary validation and serialization helpers for hosted read endpoints.

Mirrors ``packages/sdk/src/batch-resilience.ts`` and ``packages/sdk/src/client.ts`` so
batch market lookups, CSV query lists, and single-object read envelopes behave
identically across the TypeScript and Python SDKs.
"""

from __future__ import annotations

from datetime import date, datetime, timezone
from typing import Any, Mapping, Sequence

from ._http import _is_non_finite, _query_text
from .errors import NetworkError, ValidationError

#: Maximum market ids accepted in one GET /api/{exchange}/fetchMarkets?ids= request.
MAX_FETCH_MARKETS_IDS = 80


def normalize_batch_market_ids(ids: Any) -> list[str]:
    """Validate and trim ``fetchMarkets`` batch ids before sending a request."""
    if not isinstance(ids, (list, tuple)) or len(ids) == 0:
        raise ValidationError(
            status=400,
            code="INVALID_QUERY_PARAM",
            message="query parameter ids must be a non-empty array of market id strings",
            retryable=False,
        )
    if len(ids) > MAX_FETCH_MARKETS_IDS:
        raise ValidationError(
            status=400,
            code="INVALID_QUERY_PARAM",
            message=f"query parameter ids exceeds the {MAX_FETCH_MARKETS_IDS}-item limit",
            retryable=False,
        )
    normalized: list[str] = []
    for raw in ids:
        if not isinstance(raw, str):
            raise ValidationError(
                status=400,
                code="INVALID_QUERY_PARAM",
                message="query parameter ids must contain only non-empty strings",
                retryable=False,
            )
        trimmed = raw.strip()
        if not trimmed:
            raise ValidationError(
                status=400,
                code="INVALID_QUERY_PARAM",
                message="query parameter ids must not contain blank items",
                retryable=False,
            )
        if "," in trimmed:
            raise ValidationError(
                status=400,
                code="INVALID_QUERY_PARAM",
                message="query parameter ids must not contain commas",
                retryable=False,
            )
        normalized.append(trimmed)
    return normalized


def with_normalized_batch_ids(query: Mapping[str, Any]) -> dict[str, Any]:
    """Return a shallow query copy with validated batch ids when ``ids`` is present."""
    out = dict(query)
    if "ids" in out:
        out["ids"] = normalize_batch_market_ids(out["ids"])
    return out


def serialize_csv_list_items(key: str, items: Sequence[Any]) -> str:
    """Serialize one CSV query list identically to the TypeScript SDK ``buildQuery``."""
    parts: list[str] = []
    for item in items:
        if item is None:
            parts.append("")
            continue
        if _is_non_finite(item):
            raise ValidationError(
                status=400,
                code="INVALID_QUERY_PARAM",
                message=f"query parameter {key} must be a finite number",
                retryable=False,
            )
        if isinstance(item, datetime):
            if item.utcoffset() is None:
                raise ValueError(f"{key} must be a timezone-aware datetime")
            utc = item.astimezone(timezone.utc)
            parts.append(utc.isoformat(timespec="milliseconds").replace("+00:00", "Z"))
        elif isinstance(item, date):
            parts.append(item.isoformat())
        else:
            parts.append(_query_text(item))
    return ",".join(parts)


def unwrap_object_response(env: Mapping[str, Any], *, label: str) -> dict[str, Any]:
    """Validate a single-object success envelope and return ``env['data']``."""
    if not isinstance(env, Mapping):
        raise NetworkError(
            status=0,
            code="INVALID_RESPONSE",
            message=f"{label} response envelope must be an object",
            retryable=False,
        )
    if "data" not in env or not isinstance(env["data"], Mapping):
        raise NetworkError(
            status=0,
            code="INVALID_RESPONSE",
            message=f"unexpected {label} response body from API",
            retryable=False,
        )
    if "meta" in env and not isinstance(env["meta"], Mapping):
        raise NetworkError(
            status=0,
            code="INVALID_RESPONSE",
            message=f"unexpected {label} response meta from API",
            retryable=False,
        )
    return env["data"]  # type: ignore[return-value]
