"""PM Scanner Phase 3 wire types and strict boundary checks.

Covers the bare-page feeds ``GET /v1/pm-scanner/neg-risk``, ``/logical`` and
``/opposing-bids`` and the calculator ``POST /v1/pm-scanner/futures-hedge``. The types
mirror the OpenAPI ``PmScannerPhase3*`` and ``PmScannerFuturesHedge*`` schemas.

This module holds the types and the request-side checks (query and hedge body). The
response checks live in ``_pm_scanner_phase3_validators``. Both only parse boundaries: the
server computes every price, fee and hedge size, so nothing here evaluates an opportunity.
"""

from __future__ import annotations

import math
from collections.abc import Mapping
from typing import Any, Literal, TypeAlias, TypedDict, TypeGuard, get_args

from .pm_scanner import PmScannerLabel, PmScannerPageBase, format_plain_decimal

PmScannerPhase3Feed: TypeAlias = Literal["neg-risk", "logical", "opposing-bids"]
PmScannerNegRiskStrategy: TypeAlias = Literal[
    "all_yes_complete_set", "all_no_complete_set", "convert_no_to_yes"
]
PmScannerRelationKind: TypeAlias = Literal["implies", "mutually_exclusive", "exhaustive_partition"]
PmScannerFuturesHedgeMode: TypeAlias = Literal["equal_profit", "breakeven_hedge", "custom"]
#: The server answers ``infeasible`` when no hedge size satisfies the requested mode.
PmScannerFuturesHedgeResultMode: TypeAlias = Literal[
    "equal_profit", "breakeven_hedge", "custom", "infeasible"
]
PmScannerFuturesHedgeQuoteSource: TypeAlias = Literal["live_orderbook", "caller_hypothetical"]


# ---- Query parameters ------------------------------------------------------------------------


class PmScannerPhase3Params(TypedDict, total=False):
    """Filters shared by the three Phase 3 feeds."""

    #: Keep a row when any leg is on this venue id.
    venue: str
    executableOnly: bool
    #: USD floor on ``worstCaseNetProfit``; rows with a null worst case are dropped.
    minWorstCaseNetProfit: float
    #: Rows per page, 1 to 500 (default 50).
    limit: int
    #: Rows to skip, 0 to 10000.
    offset: int


class PmScannerNegRiskParams(PmScannerPhase3Params, total=False):
    strategy: PmScannerNegRiskStrategy


class PmScannerLogicalParams(PmScannerPhase3Params, total=False):
    #: Every pair score on the row must reach this value, in [80, 100].
    minPairScore: float


class PmScannerOpposingBidsParams(PmScannerPhase3Params, total=False):
    #: The row's pair score must reach this value, in [80, 100].
    minPairScore: float


# ---- Feed rows and pages ---------------------------------------------------------------------


class PmScannerPhase3Leg(TypedDict):
    venue: str
    marketId: str
    marketPk: str
    outcomeIndex: int
    side: Literal["yes", "no"]
    action: Literal["buy", "sell"]
    tokenId: str
    #: Walked price in dollars per contract, strictly inside (0, 1).
    price: float
    #: Contracts available at that price; always positive.
    depth: float
    asOf: str


class _Phase3RowBase(TypedDict):
    rowKey: str
    #: ``arbitrage`` only when the row is executable, not indicative and its worst case
    #: is positive at 6 decimal places. Every other row is an indicative price discrepancy.
    label: PmScannerLabel
    executable: bool
    indicative: bool
    #: Machine-readable reason codes for a row that failed a live gate.
    reasons: list[str]
    contracts: float
    totalCost: float
    worstCaseNetProfit: float | None
    bestCaseNetProfit: float | None
    legs: list[PmScannerPhase3Leg]
    asOf: str
    #: Epoch milliseconds; the server never serves a row past this instant.
    expiresAtMs: int


class PmScannerNegRiskRow(_Phase3RowBase):
    negRiskMarketId: str
    strategy: PmScannerNegRiskStrategy
    siblingCount: int


class PmScannerPairScore(TypedDict):
    propA: int
    propB: int
    #: Verified pair score in [80, 100].
    score: float
    relationKind: PmScannerRelationKind
    evidenceSource: str


class PmScannerLogicalRow(_Phase3RowBase):
    relationId: str
    pairScores: list[PmScannerPairScore]


class PmScannerOpposingBidRow(_Phase3RowBase):
    pairKey: str
    pairScore: float
    #: Bid on venue B minus ask on venue A, per contract.
    spread: float


class PmScannerNegRiskPage(PmScannerPageBase):
    items: list[PmScannerNegRiskRow]


class PmScannerLogicalPage(PmScannerPageBase):
    items: list[PmScannerLogicalRow]


class PmScannerOpposingBidsPage(PmScannerPageBase):
    items: list[PmScannerOpposingBidRow]


# ---- Futures hedge request and result --------------------------------------------------------


class PmScannerFuturesHedgeAskLevel(TypedDict):
    price: float
    size: float


class PmScannerFuturesHedgeFeeMeta(TypedDict, total=False):
    category: str
    #: ``None`` is a documented value: it is sent as JSON null, not dropped.
    perMarketRate: float | None
    bookKind: Literal["clob", "amm"]


class _RequiredFuturesHedgePosition(TypedDict):
    venue: str
    contracts: float
    entryPrice: float


class PmScannerFuturesHedgePosition(_RequiredFuturesHedgePosition, total=False):
    feesPaidUsd: float
    costBasisIncludesFees: bool


class _RequiredFuturesHedgeQuote(TypedDict):
    venue: str


class PmScannerFuturesHedgeQuote(_RequiredFuturesHedgeQuote, total=False):
    """The hedge side. Send ``quotePrice`` or ``askLevels`` unless ``customContracts`` is 0."""

    quotePrice: float
    askLevels: list[PmScannerFuturesHedgeAskLevel]
    liveBook: bool
    synthetic: bool
    bookAgeMs: float
    maxBookAgeMs: float
    maxContracts: float
    feeMeta: PmScannerFuturesHedgeFeeMeta


class _RequiredFuturesHedgeRequest(TypedDict):
    position: PmScannerFuturesHedgePosition
    hedge: PmScannerFuturesHedgeQuote
    complementaryIdentityVerified: bool
    mode: PmScannerFuturesHedgeMode


class PmScannerFuturesHedgeRequest(_RequiredFuturesHedgeRequest, total=False):
    #: Required when ``mode`` is ``custom``; refused for the other modes.
    customContracts: int


class PmScannerFuturesHedgeCost(TypedDict):
    askUsd: float
    takerFeeUsd: float
    upfrontGasUsd: float


class PmScannerFuturesHedgeScenarios(TypedDict):
    positionWinsUsd: float
    hedgeWinsUsd: float
    worstCasePnlUsd: float
    bestCasePnlUsd: float


class PmScannerFuturesHedgeResult(TypedDict):
    mode: PmScannerFuturesHedgeResultMode
    quoteSource: PmScannerFuturesHedgeQuoteSource
    liveFillable: bool
    costBasisComplete: bool
    complementaryIdentityVerified: bool
    hedgeContracts: int | None
    maxSearchContracts: int
    hedgeCost: PmScannerFuturesHedgeCost | None
    scenarios: PmScannerFuturesHedgeScenarios | None
    #: Non-null only with a verified identity, a complete cost basis and a positive worst
    #: case. Against a ``caller_hypothetical`` quote it is relative to that quote and is
    #: not a live fillable lock.
    lockedProfitUsd: float | None
    reasons: list[str]
    assessedAt: str


# ---- Shared boundary predicates --------------------------------------------------------------

_MAX_SAFE_INT = 9_007_199_254_740_991
_STRATEGIES = frozenset(get_args(PmScannerNegRiskStrategy))


def _is_str(v: object) -> TypeGuard[str]:
    return isinstance(v, str) and bool(v.strip())


def _is_int(v: object, lo: int = 0) -> TypeGuard[int]:
    return isinstance(v, int) and not isinstance(v, bool) and lo <= v <= _MAX_SAFE_INT


def _is_num(v: object) -> TypeGuard[int | float]:
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return False
    try:
        return math.isfinite(float(v))
    except OverflowError:  # an int too large for a float is not a wire number
        return False


def _is_positive(v: object) -> bool:
    return _is_num(v) and v > 0


def _is_unit_open(v: object) -> bool:
    return _is_num(v) and 0 < v < 1


def _is_score(v: object) -> bool:
    return _is_num(v) and 80 <= v <= 100


def _is_bool(v: object) -> bool:
    return isinstance(v, bool)


def _is_one_of(v: object, allowed: frozenset[str]) -> bool:
    return isinstance(v, str) and v in allowed


def _is_list_of(v: object, check: Any, *, min_len: int = 0) -> bool:
    return isinstance(v, list) and len(v) >= min_len and all(check(x) for x in v)


# ---- Query serialization ---------------------------------------------------------------------

_MAX_LIMIT, _MAX_OFFSET, _MAX_PROFIT, _MAX_VENUE_LEN = 500, 10_000, 1_000_000_000, 64
#: The server reads minPairScore with at most this many decimal places.
_PAIR_SCORE_DECIMALS = 6
_SNAKE_TO_WIRE = {
    "executable_only": "executableOnly",
    "min_worst_case_net_profit": "minWorstCaseNetProfit",
    "min_pair_score": "minPairScore",
}
_SHARED_KEYS = frozenset({"venue", "executableOnly", "minWorstCaseNetProfit", "limit", "offset"})
_FEED_KEYS: dict[str, frozenset[str]] = {
    "neg-risk": _SHARED_KEYS | {"strategy"},
    "logical": _SHARED_KEYS | {"minPairScore"},
    "opposing-bids": _SHARED_KEYS | {"minPairScore"},
}


def _serialize_query_value(wire: str, value: object) -> str:
    if wire == "executableOnly":
        if not isinstance(value, bool):
            raise ValueError("executableOnly must be a bool")
        return "true" if value else "false"
    if wire == "minWorstCaseNetProfit":
        if not _is_num(value) or abs(value) > _MAX_PROFIT:
            raise ValueError("minWorstCaseNetProfit must be a finite number of magnitude at most 1e9")
        return format_plain_decimal(value)
    if wire == "minPairScore":
        if not _is_num(value) or not 80 <= value <= 100:
            raise ValueError("minPairScore must be a number in [80, 100]")
        text = format_plain_decimal(value)
        if len(text.partition(".")[2]) > _PAIR_SCORE_DECIMALS:
            raise ValueError(f"minPairScore supports at most {_PAIR_SCORE_DECIMALS} decimal places")
        return text
    if wire in ("limit", "offset"):
        lo, hi = (1, _MAX_LIMIT) if wire == "limit" else (0, _MAX_OFFSET)
        if not _is_int(value, lo) or value > hi:
            raise ValueError(f"{wire} must be an integer between {lo} and {hi}")
        return str(value)
    if wire == "strategy":
        if not isinstance(value, str) or value not in _STRATEGIES:
            raise ValueError("strategy is not a negative-risk strategy")
        return value
    if not isinstance(value, str) or not value or value.strip() != value or len(value) > _MAX_VENUE_LEN:
        raise ValueError(f"venue must be a non-empty unpadded string (max {_MAX_VENUE_LEN} chars)")
    return value


def build_pm_scanner_phase3_query(
    params: Mapping[str, Any] | None = None, *, feed: PmScannerPhase3Feed, **kwargs: Any
) -> dict[str, str]:
    """Validate and serialize one Phase 3 feed's query to its exact OpenAPI wire keys.

    Keyword arguments accept the snake_case names. A key the feed does not take, a key
    given twice or a value outside its bounds raises ``ValueError``; ``None`` is omitted.
    """
    if not isinstance(feed, str) or feed not in _FEED_KEYS:
        raise ValueError(f"unknown pm-scanner phase 3 feed: {feed!r}")
    if params is not None and not isinstance(params, Mapping):
        raise ValueError("params must be a mapping")
    allowed = _FEED_KEYS[feed]
    out: dict[str, str] = {}
    seen: set[str] = set()
    for raw_key, value in [*(params or {}).items(), *kwargs.items()]:
        wire = _SNAKE_TO_WIRE.get(raw_key, raw_key) if isinstance(raw_key, str) else None
        if wire is None or wire not in allowed or wire in seen:
            raise ValueError(f"invalid or duplicate pm-scanner query parameter: {raw_key!r}")
        seen.add(wire)
        if value is not None:
            out[wire] = _serialize_query_value(wire, value)
    return out


# ---- Futures hedge request -------------------------------------------------------------------

_MAX_ASK_LEVELS, _MAX_CATEGORY_LEN = 500, 64


def _all_keys(typed_dict: Any) -> frozenset[str]:
    return frozenset(typed_dict.__required_keys__ | typed_dict.__optional_keys__)


_TOP_KEYS = _all_keys(PmScannerFuturesHedgeRequest)
_POSITION_KEYS = _all_keys(PmScannerFuturesHedgePosition)
_HEDGE_KEYS = _all_keys(PmScannerFuturesHedgeQuote)
_ASK_KEYS = _all_keys(PmScannerFuturesHedgeAskLevel)
_FEE_META_KEYS = _all_keys(PmScannerFuturesHedgeFeeMeta)
_MODES = frozenset(get_args(PmScannerFuturesHedgeMode))
#: Optional fields where JSON null is a documented value. Elsewhere ``None`` means unset.
_NULLABLE = frozenset({"perMarketRate"})


def _require(ok: bool, message: str) -> None:
    # Messages name the field only. The request holds a caller's position, so a value is
    # never repeated in an error (the server makes the same promise for this route).
    if not ok:
        raise ValueError(message)


def _plain_object(raw: object, allowed: frozenset[str], label: str) -> dict[str, Any]:
    if not isinstance(raw, Mapping):
        raise ValueError(f"{label} must be a mapping")
    out: dict[str, Any] = {}
    for key, value in raw.items():
        _require(isinstance(key, str) and key in allowed, f"{label} contains an unknown field")
        if value is not None or key in _NULLABLE:
            out[key] = value
    return out


def _check_optional(obj: dict[str, Any], label: str, rules: Mapping[str, tuple[Any, str]]) -> None:
    for key, (check, description) in rules.items():
        if key in obj:
            _require(check(obj[key]), f"{label}.{key} must be {description}")


def _is_non_negative(v: object) -> bool:
    return _is_num(v) and v >= 0


def _position(raw: object) -> dict[str, Any]:
    position = _plain_object(raw, _POSITION_KEYS, "position")
    _require(_is_str(position.get("venue")), "position.venue must be a non-empty string")
    _require(_is_positive(position.get("contracts")), "position.contracts must be a positive finite number")
    _require(_is_unit_open(position.get("entryPrice")), "position.entryPrice must be a finite number in (0, 1)")
    _check_optional(position, "position", {
        "feesPaidUsd": (_is_non_negative, "a non-negative finite number"),
        "costBasisIncludesFees": (_is_bool, "a bool"),
    })
    return position


def _ask_levels(raw: object) -> list[dict[str, Any]]:
    if not isinstance(raw, (list, tuple)):
        raise ValueError("hedge.askLevels must be a list")
    _require(len(raw) <= _MAX_ASK_LEVELS, "hedge.askLevels exceeds the maximum length")
    levels = []
    for entry in raw:
        level = _plain_object(entry, _ASK_KEYS, "hedge.askLevels[]")
        _require(_is_unit_open(level.get("price")), "hedge.askLevels[].price must be a finite number in (0, 1)")
        _require(_is_positive(level.get("size")), "hedge.askLevels[].size must be a positive finite number")
        levels.append(level)
    return levels


def _fee_meta(raw: object) -> dict[str, Any]:
    meta = _plain_object(raw, _FEE_META_KEYS, "hedge.feeMeta")
    _check_optional(meta, "hedge.feeMeta", {
        "category": (lambda v: _is_str(v) and len(v) <= _MAX_CATEGORY_LEN, "a non-empty string of at most 64 characters"),
        "perMarketRate": (lambda v: v is None or (_is_non_negative(v) and v <= 1), "null or a number in [0, 1]"),
        "bookKind": (lambda v: v in ("clob", "amm"), "clob or amm"),
    })
    return meta


def _hedge(raw: object, *, allow_no_quote: bool) -> dict[str, Any]:
    hedge = _plain_object(raw, _HEDGE_KEYS, "hedge")
    _require(_is_str(hedge.get("venue")), "hedge.venue must be a non-empty string")
    _check_optional(hedge, "hedge", {
        "quotePrice": (_is_unit_open, "a finite number in (0, 1)"),
        "liveBook": (_is_bool, "a bool"),
        "synthetic": (_is_bool, "a bool"),
        "bookAgeMs": (_is_non_negative, "a non-negative finite number"),
        "maxBookAgeMs": (_is_positive, "a positive finite number"),
        "maxContracts": (_is_non_negative, "a non-negative finite number"),
    })
    if "askLevels" in hedge:
        hedge["askLevels"] = _ask_levels(hedge["askLevels"])
    if "feeMeta" in hedge:
        hedge["feeMeta"] = _fee_meta(hedge["feeMeta"])
    _require(
        allow_no_quote or "quotePrice" in hedge or "askLevels" in hedge,
        "hedge requires quotePrice or askLevels",
    )
    return hedge


def build_pm_scanner_futures_hedge_body(request: Mapping[str, Any]) -> dict[str, Any]:
    """Validate a futures hedge request and return a fresh JSON body for the wire.

    Mirrors the server's strict parser so a malformed request fails before any network
    call: unknown fields, non-finite numbers and out-of-range values raise ``ValueError``.
    Error messages name the field and never repeat a caller value. ``None`` on an optional
    field means unset, except ``feeMeta.perMarketRate`` where null is a documented value.
    The venue allowlist stays with the server.
    """
    top = _plain_object(request, _TOP_KEYS, "request")
    _require(
        _is_bool(top.get("complementaryIdentityVerified")),
        "complementaryIdentityVerified must be a bool",
    )
    mode = top.get("mode")
    _require(_is_one_of(mode, _MODES), "mode must be equal_profit, breakeven_hedge or custom")
    custom = top.get("customContracts")
    if mode == "custom":
        _require(_is_int(custom), "customContracts must be a non-negative safe integer when mode is custom")
    else:
        _require(custom is None, "customContracts is only allowed when mode is custom")
    body: dict[str, Any] = {
        "position": _position(top.get("position")),
        "hedge": _hedge(top.get("hedge"), allow_no_quote=mode == "custom" and custom == 0),
        "complementaryIdentityVerified": top["complementaryIdentityVerified"],
        "mode": mode,
    }
    if custom is not None:
        body["customContracts"] = custom
    return body
