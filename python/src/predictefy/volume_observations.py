"""SDK-owned wire shapes for volume observations.

Ported from the merged TypeScript core (``packages/sdk/src/volume-observations.ts``).
The contract source is ``docs/sdk-volume-contract.md`` and the frozen
``packages/fixtures/sdk-volume-contract.json``.

An observation is an untrusted allegation. It cannot establish execution, native
attribution, completeness, or billing authority.

Only the closed allowlist reaches the wire. Every object is closed recursively:
unknown fields, spelling aliases, raw addresses, credentials, headers, signed
orders, raw requests/responses, and exceptions are refused before serialization.
The server derives tenant identity from authentication, so ``tenantId`` never
belongs to an SDK payload.
"""

from __future__ import annotations

import json
import re
from types import MappingProxyType
from typing import Any, Dict, List, Literal, Optional, Tuple, TypedDict

# 2026-11-08: Closed alias statuses. An unavailable reason pairs with a null alias.
SDK_VOLUME_ACCOUNT_STATUSES: Tuple[str, ...] = (
    "verifiable",
    "self_reported",
    "unavailable:alias_refused_malformed",
    "unavailable:alias_refused_unknown_venue",
    "unavailable:alias_refused_tenant_mismatch",
    "unavailable:alias_rate_limited",
    "unavailable:alias_service_unreachable",
)
SdkVolumeAccountStatus = Literal[
    "verifiable",
    "self_reported",
    "unavailable:alias_refused_malformed",
    "unavailable:alias_refused_unknown_venue",
    "unavailable:alias_refused_tenant_mismatch",
    "unavailable:alias_rate_limited",
    "unavailable:alias_service_unreachable",
]


# ---------------------------------------------------------------------------
# Wire types (camelCase keys mirror the frozen JSON contract exactly)
# ---------------------------------------------------------------------------


class SdkVolumeAmount(TypedDict):
    """One exact amount: decimal string plus unit, asset, network, and scale."""

    value: str
    unit: str
    asset: Optional[str]
    network: Optional[str]
    scale: Optional[int]


class SdkVolumeFee(TypedDict):
    """One separately identified fee component."""

    componentId: str
    category: Literal["venue_fee", "builder_fee", "rebate", "network_cost"]
    amount: SdkVolumeAmount
    includedIn: Optional[str]


class SdkVolumeReportedAmounts(TypedDict):
    """Executed amounts for an ``observed_fill``. Every value remains an allegation."""

    quantity: Optional[SdkVolumeAmount]
    price: Optional[SdkVolumeAmount]
    consideration: Optional[SdkVolumeAmount]
    fees: List[SdkVolumeFee]
    metricFamily: Literal["cash", "perpetual", "fixed_odds"]
    stake: Optional[SdkVolumeAmount]
    liability: Optional[SdkVolumeAmount]
    side: Literal["buy", "sell", "back", "lay", "unknown"]
    role: Literal["maker", "taker", "unknown"]


class _SdkVolumePlacedRequired(TypedDict):
    """Submitted intent fields for an ``order_reference``."""

    orderId: str
    quantity: Optional[SdkVolumeAmount]
    limitPrice: Optional[SdkVolumeAmount]
    side: Literal["buy", "sell", "back", "lay", "unknown"]
    orderType: Literal["limit", "market", "unknown"]


class SdkVolumePlacedAmounts(_SdkVolumePlacedRequired, total=False):
    """Submitted intent. ``timeInForce`` may be omitted or null when unknown."""

    timeInForce: Optional[str]


class SdkVolumeIdentity(TypedDict):
    """Reporting SDK identity."""

    name: str
    language: Literal["typescript", "python"]
    version: str


class SdkVolumeNamespace(TypedDict):
    """Venue, environment, product, protocol, and deployment identity."""

    venueId: str
    environment: str
    productId: str
    protocolVersion: str
    deploymentId: Optional[str]


class SdkVolumeReferences(TypedDict):
    """Nullable venue references. An order ID never identifies a partial fill."""

    orderId: Optional[str]
    fillId: Optional[str]
    transactionId: Optional[str]


class _SdkVolumeObservationRequired(TypedDict):
    """Required observation fields shared by both event kinds."""

    kind: Literal["sdk_observation"]
    eventId: str
    sdk: SdkVolumeIdentity
    eventKind: Literal["order_reference", "observed_fill"]
    namespace: SdkVolumeNamespace
    # 2026-11-08: Null only with an unavailable status; a refusal never drops the report.
    accountAlias: Optional[str]
    accountStatus: SdkVolumeAccountStatus
    instrumentId: Optional[str]
    outcomeId: Optional[str]
    references: SdkVolumeReferences
    reportedAt: str
    orderState: Literal[
        "accepted",
        "open",
        "partially_filled",
        "filled",
        "cancelled",
        "rejected",
        "unknown",
    ]


class SdkVolumeObservation(_SdkVolumeObservationRequired, total=False):
    """One normalized SDK observation.

    ``observed_fill`` requires ``reportedAmounts``. ``order_reference`` forbids it
    and may instead carry ``placedAmounts``; the builder enforces both rules.
    """

    reportedAmounts: SdkVolumeReportedAmounts
    placedAmounts: SdkVolumePlacedAmounts


# ---------------------------------------------------------------------------
# Bounds mirrored from the frozen contract and the reads intake
# ---------------------------------------------------------------------------

#: Intake caps. The batch byte limit includes the JSON envelope.
SDK_VOLUME_LIMITS = MappingProxyType(
    {
        "observation_bytes": 4096,
        "fees": 16,
        "batch_items": 100,
        "batch_bytes": 256 * 1024,
    }
)

_SAFE_INTEGER = 2**53 - 1


# ---------------------------------------------------------------------------
# Closed shape notation (the same rules as the frozen JSON fixture)
# ---------------------------------------------------------------------------


class _Invalid(Exception):
    """Internal refusal marker. Never escapes the public builders."""


def _pattern(expression: str, maximum: int) -> Dict[str, Any]:
    return {"kind": "pattern", "regex": re.compile(expression), "max": maximum}


def _choices(*values: str) -> Dict[str, Any]:
    return {"kind": "choices", "values": frozenset(values)}


def _object(fields: Dict[str, Dict[str, Any]], optional: Tuple[str, ...] = ()) -> Dict[str, Any]:
    return {"kind": "object", "fields": fields, "optional": frozenset(optional)}


def _items(item: Dict[str, Any], maximum: int) -> Dict[str, Any]:
    return {"kind": "items", "item": item, "max": maximum}


def _integer() -> Dict[str, Any]:
    return {"kind": "integer"}


def _nullable(inner: Dict[str, Any]) -> Dict[str, Any]:
    return {"kind": "nullable", "inner": inner}


# Anchored, length-bounded wire strings. Non-ASCII is refused everywhere because
# every allowlisted pattern is ASCII only.
_ID = _pattern(r"^[A-Za-z0-9][A-Za-z0-9._:/-]*$", 128)
_DECIMAL = _pattern(r"^(?!-0(?:\.0+)?$)-?(0|[1-9][0-9]*)(\.[0-9]+)?$", 256)
_TRANSACTION_ID = _pattern(r"^0x[a-fA-F0-9]{64}$", 66)
_TIMESTAMP = _pattern(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$", 128)
_ACCOUNT_ALIAS = _pattern(r"^acct_[a-f0-9]{32}$", 37)

_AMOUNT = _object(
    {
        "value": _DECIMAL,
        "unit": _ID,
        "asset": _nullable(_ID),
        "network": _nullable(_ID),
        "scale": _nullable(_integer()),
    }
)

_FEE = _object(
    {
        "componentId": _ID,
        "category": _choices("venue_fee", "builder_fee", "rebate", "network_cost"),
        "amount": _AMOUNT,
        "includedIn": _nullable(_ID),
    }
)

_REPORTED_AMOUNTS = _object(
    {
        "quantity": _nullable(_AMOUNT),
        "price": _nullable(_AMOUNT),
        "consideration": _nullable(_AMOUNT),
        "fees": _items(_FEE, SDK_VOLUME_LIMITS["fees"]),
        "metricFamily": _choices("cash", "perpetual", "fixed_odds"),
        "stake": _nullable(_AMOUNT),
        "liability": _nullable(_AMOUNT),
        "side": _choices("buy", "sell", "back", "lay", "unknown"),
        "role": _choices("maker", "taker", "unknown"),
    }
)

# 2026-11-08: Submitted intent stays separate from executed amounts.
_PLACED_AMOUNTS = _object(
    {
        "orderId": _ID,
        "quantity": _nullable(_AMOUNT),
        "limitPrice": _nullable(_AMOUNT),
        "side": _choices("buy", "sell", "back", "lay", "unknown"),
        "orderType": _choices("limit", "market", "unknown"),
        # Unknown time in force may be omitted or explicitly null.
        "timeInForce": _nullable(_ID),
    },
    optional=("timeInForce",),
)

_NAMESPACE = _object(
    {
        "venueId": _ID,
        "environment": _ID,
        "productId": _ID,
        "protocolVersion": _ID,
        "deploymentId": _nullable(_ID),
    }
)

_REFERENCES = _object(
    {
        "orderId": _nullable(_ID),
        "fillId": _nullable(_ID),
        "transactionId": _nullable(_TRANSACTION_ID),
    }
)

_OBSERVATION_SHAPE = _object(
    {
        "kind": _choices("sdk_observation"),
        "eventId": _ID,
        "sdk": _object(
            {"name": _ID, "language": _choices("typescript", "python"), "version": _ID}
        ),
        "eventKind": _choices("order_reference", "observed_fill"),
        "namespace": _NAMESPACE,
        "accountAlias": _nullable(_ACCOUNT_ALIAS),
        "accountStatus": _choices(*SDK_VOLUME_ACCOUNT_STATUSES),
        "instrumentId": _nullable(_ID),
        "outcomeId": _nullable(_ID),
        "references": _REFERENCES,
        "reportedAt": _TIMESTAMP,
        "reportedAmounts": _REPORTED_AMOUNTS,
        "orderState": _choices(
            "accepted",
            "open",
            "partially_filled",
            "filled",
            "cancelled",
            "rejected",
            "unknown",
        ),
        "placedAmounts": _PLACED_AMOUNTS,
    },
    optional=("reportedAmounts", "placedAmounts"),
)


# ---------------------------------------------------------------------------
# Snapshotting
# ---------------------------------------------------------------------------


def _snapshot(value: Any, shape: Dict[str, Any]) -> Any:
    """Return a detached allowlisted copy, or raise :class:`_Invalid`.

    Only exact builtin types are read. Dict and list subclasses are refused, so a
    hostile ``items``/``__getitem__`` override can never run during validation.
    """
    kind = shape["kind"]
    if kind == "nullable":
        return None if value is None else _snapshot(value, shape["inner"])
    if kind == "pattern":
        if type(value) is not str or len(value) > shape["max"]:
            raise _Invalid
        if shape["regex"].fullmatch(value) is None:
            raise _Invalid
        return value
    if kind == "choices":
        if type(value) is not str or value not in shape["values"]:
            raise _Invalid
        return value
    if kind == "integer":
        # bool is an int subclass; only a real non-negative safe integer is allowed.
        if type(value) is not int or not 0 <= value <= _SAFE_INTEGER:
            raise _Invalid
        return value
    if kind == "items":
        if type(value) is not list or len(value) > shape["max"]:
            raise _Invalid
        return [_snapshot(item, shape["item"]) for item in value]
    if kind == "object":
        if type(value) is not dict:
            raise _Invalid
        fields = shape["fields"]
        for key in value:
            # Check the key type before hashing it: a hostile key must never run code.
            if type(key) is not str or key not in fields:
                raise _Invalid
        out: Dict[str, Any] = {}
        for key, child in fields.items():
            if key not in value:
                if key in shape["optional"]:
                    continue
                raise _Invalid
            out[key] = _snapshot(value[key], child)
        return out
    raise _Invalid


def _wire_json(value: Any) -> str:
    """Compact UTF-8 JSON, matching ``JSON.stringify`` byte for byte on ASCII data."""
    return json.dumps(
        value, separators=(",", ":"), ensure_ascii=False, allow_nan=False, sort_keys=False
    )


def _wire_bytes(value: Any) -> int:
    return len(_wire_json(value).encode("utf-8"))


# 2026-11-08: A placed block only binds submitted intent to its venue order ID.
def _valid_placed_amounts(snapshot: Dict[str, Any]) -> bool:
    if "placedAmounts" not in snapshot:
        return True
    if snapshot["eventKind"] != "order_reference":
        return False
    references = snapshot["references"]
    placed = snapshot["placedAmounts"]
    if references["orderId"] is None or placed["orderId"] != references["orderId"]:
        return False
    # A market order carries no limit price (the server enforces this too).
    if placed["orderType"] == "market" and placed["limitPrice"] is not None:
        return False
    return True


def build_sdk_volume_observation(
    observation: SdkVolumeObservation,
) -> Optional[Dict[str, Any]]:
    """Return a detached, validated allowlist snapshot, or ``None``.

    Synchronous, bounded, and it never throws. Proxy-like and hostile inputs are
    refused before any value is read. The caller can mutate its input afterwards
    without changing the returned snapshot.
    """
    try:
        out = _snapshot(observation, _OBSERVATION_SHAPE)
        # 2026-11-08: The alias and status are one pair; a null alias needs an unavailable reason.
        if (out["accountAlias"] is None) != out["accountStatus"].startswith("unavailable:"):
            return None
        # observed_fill requires executed amounts; order_reference forbids them.
        if (out["eventKind"] == "observed_fill") != ("reportedAmounts" in out):
            return None
        if not _valid_placed_amounts(out):
            return None
        if _wire_bytes(out) > SDK_VOLUME_LIMITS["observation_bytes"]:
            return None
        return out
    except Exception:
        return None


def encode_sdk_volume_batch(observations: Any) -> Optional[str]:
    """Encode only complete valid batches, including the JSON envelope in the cap."""
    try:
        if type(observations) not in (list, tuple):
            return None
        if not 1 <= len(observations) <= SDK_VOLUME_LIMITS["batch_items"]:
            return None
        built = []
        for item in observations:
            snapshot = build_sdk_volume_observation(item)
            if snapshot is None:
                return None
            built.append(snapshot)
        body = _wire_json({"observations": built})
        if len(body.encode("utf-8")) > SDK_VOLUME_LIMITS["batch_bytes"]:
            return None
        return body
    except Exception:
        return None


__all__ = [
    "SDK_VOLUME_ACCOUNT_STATUSES",
    "SDK_VOLUME_LIMITS",
    "SdkVolumeAccountStatus",
    "SdkVolumeAmount",
    "SdkVolumeFee",
    "SdkVolumeIdentity",
    "SdkVolumeNamespace",
    "SdkVolumeObservation",
    "SdkVolumePlacedAmounts",
    "SdkVolumeReferences",
    "SdkVolumeReportedAmounts",
    "build_sdk_volume_observation",
    "encode_sdk_volume_batch",
]
