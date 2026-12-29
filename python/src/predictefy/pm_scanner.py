"""PM Scanner wire types and bare-page helpers for the six GET /v1/pm-scanner/* feeds.

Mirrors ``packages/sdk/src/pm-scanner.ts`` and the OpenAPI ``PmScanner*`` schemas.
Each feed answers a bare page object rather than the standard ``success`` envelope.
"""

from __future__ import annotations

import math
import re
from collections.abc import Callable, Mapping
from datetime import datetime
from decimal import Context, Decimal, localcontext
from typing import Any, Literal, TypeAlias, TypedDict, TypeGuard, get_args

from .errors import NetworkError, map_api_error

PmScannerFeed: TypeAlias = Literal["arbitrage", "middles", "plus-ev", "low-hold", "best-odds", "line-movements"]
PmScannerPageStatus: TypeAlias = Literal["ok", "unavailable"]
PmScannerBodyKind: TypeAlias = Literal["ok", "unavailable", "invalid"]
PmScannerLabel: TypeAlias = Literal["arbitrage", "indicative price discrepancy"]
PmScannerArbitrageKind: TypeAlias = Literal[
    "two_way", "three_way_1x2", "same_line_spread", "same_line_total",
    "same_line_team_total", "same_line_player_prop", "same_market_yes_no", "multi_way_outright",
]
PmScannerDiscreteLineKind: TypeAlias = Literal["over", "under", "spread_home", "spread_away", "exact"]
PmScannerPushPolicy: TypeAlias = Literal["refund", "loss", "win"]
PmScannerMiddleClass: TypeAlias = Literal["guaranteed_middle", "middle"]
PmScannerLowHoldClass: TypeAlias = Literal["zero_hold", "low_hold"]
PmScannerLineMovementKind: TypeAlias = Literal["mainLine", "venuePrice"]
PmScannerPriceBasis: TypeAlias = Literal["gross", "net"]

# ---- Bare page envelopes (Python 3.10 compatible; no Generic TypedDict) --------------------
_ReqPmScannerPageBase = TypedDict("_ReqPmScannerPageBase", {
    "status": PmScannerPageStatus, "snapshotGeneratedAtMs": int | None,
    "snapshotExpiresAtMs": int | None, "total": int, "limit": int, "offset": int, "hasMore": bool,
})
class PmScannerPageBase(_ReqPmScannerPageBase, total=False):
    refreshing: bool
PmScannerUnavailablePage = TypedDict("PmScannerUnavailablePage", {
    "status": Literal["unavailable"], "snapshotGeneratedAtMs": None, "snapshotExpiresAtMs": None,
    "total": Literal[0], "limit": int, "offset": int, "hasMore": Literal[False], "items": list[Any],
})
class PmScannerPage(PmScannerPageBase):
    items: list[Any]

# ---- Query parameter TypedDicts (clean plus-ev: no includeLfmpVoidModel) -------------------
PmScannerPagingParams = TypedDict("PmScannerPagingParams", {"limit": int, "offset": int}, total=False)
PmScannerArbitrageParams = TypedDict("PmScannerArbitrageParams", {
    "limit": int, "offset": int, "kind": PmScannerArbitrageKind, "venue": str,
    "fixtureId": str, "executableOnly": bool, "minNetEdge": float, "minRoi": float,
}, total=False)
class PmScannerFeedFilterParams(PmScannerPagingParams, total=False):
    fixtureId: str
    marketType: str
    period: str
    venue: str
class PmScannerLadderFilterParams(PmScannerFeedFilterParams, total=False):
    stat: str
    participantId: str
class PmScannerMiddlesParams(PmScannerLadderFilterParams, total=False):
    guaranteedOnly: bool
    classification: PmScannerMiddleClass
    minDoubleWinProfit: float
class PmScannerLowHoldParams(PmScannerLadderFilterParams, total=False):
    maxEffectiveHold: float
    classification: PmScannerLowHoldClass
class PmScannerPlusEvParams(PmScannerLadderFilterParams, total=False):
    minEvRoi: float
    minConfidence: float
class PmScannerBestOddsParams(PmScannerLadderFilterParams, total=False):
    selectionKey: str
    maxRank: int
class PmScannerLineMovementsParams(PmScannerFeedFilterParams, total=False):
    kind: PmScannerLineMovementKind

# ---- Feed row & page TypedDicts (clean plus-ev: no voidAssumption) -------------------------
_ReqArbLeg = TypedDict("_ReqArbLeg", {
    "venue": str, "canonicalMarketId": str, "side": Literal["yes", "no"], "asOf": str | None,
    "bookSource": str | None, "live": bool | None, "executable": bool, "reasons": list[str],
    "vwap": float | None, "cost": float | None, "fee": float | None, "filled": float, "fullyFilled": bool,
})
class PmScannerArbitrageLeg(_ReqArbLeg, total=False):
    note: str
    feeBasis: str
PmScannerArbitrageAssessment = TypedDict("PmScannerArbitrageAssessment", {
    "contracts": float, "legs": list[PmScannerArbitrageLeg], "payouts": list[float] | None,
    "payout": float | None, "settlementFee": float | None, "networkFee": float | None,
    "totalCost": float | None, "netEdge": float | None, "roi": float | None,
    "executable": bool, "reasons": list[str], "label": PmScannerLabel,
})
PmScannerArbitrageOpportunity = TypedDict("PmScannerArbitrageOpportunity", {
    "opportunityId": str, "kind": PmScannerArbitrageKind, "shape": str | None,
    "outcomes": list[str], "line": float | None, "period": str | None,
    "matchScore": float | None, "fixtureId": str | None, "lineTeamId": str | None,
    "participantId": str | None, "stat": str | None, "venues": list[str],
    "executable": bool, "label": PmScannerLabel, "contracts": float | None,
    "netEdge": float | None, "roi": float | None, "asOf": str,
    "reasons": list[str], "assessment": PmScannerArbitrageAssessment | None,
})
_ReqLineRule = TypedDict("_ReqLineRule", {"kind": PmScannerDiscreteLineKind, "line": float})
class PmScannerLineRule(_ReqLineRule, total=False):
    pushPolicy: PmScannerPushPolicy
PmScannerLadderRef = TypedDict("PmScannerLadderRef", {
    "ladderKey": str, "fixtureId": str, "marketType": str, "period": str,
    "lineTeamId": str | None, "participantId": str | None, "stat": str | None,
})
PmScannerLeg = TypedDict("PmScannerLeg", {
    "venue": str, "marketId": str, "marketPk": str, "outcomeIndex": int,
    "purchasedSide": Literal["yes", "no"], "tokenId": str, "rule": PmScannerLineRule,
    "price": float, "depth": float, "asOf": str,
})
PmScannerMiddleRange = TypedDict("PmScannerMiddleRange", {"from": float | None, "to": float | None})
_CurveFields = TypedDict("_CurveFields", {
    "ladderKey": str, "fixtureId": str, "marketType": str, "period": str,
    "lineTeamId": str | None, "participantId": str | None, "stat": str | None,
    "rowKey": str, "isGuaranteed": bool, "label": PmScannerLabel, "contracts": float,
    "worstCasePayoff": float, "bestCasePayoff": float, "totalCapitalAtRisk": float,
    "effectiveHold": float, "doubleWinProfit": float | None,
    "middleRange": PmScannerMiddleRange | None, "legs": list[PmScannerLeg], "asOf": str, "expiresAtMs": int,
})
class _CurveRow(_CurveFields, total=False):
    # Why the row is not a guarantee, e.g. "guarantee_prohibited_cancellation_unmodeled". Older servers omit it.
    reasons: list[str]
class PmScannerCurveRow(_CurveRow):
    classification: PmScannerMiddleClass | PmScannerLowHoldClass
class PmScannerMiddleRow(_CurveRow):
    classification: PmScannerMiddleClass
class PmScannerLowHoldRow(_CurveRow):
    classification: PmScannerLowHoldClass
PmScannerPlusEvRow = TypedDict("PmScannerPlusEvRow", {
    "ladderKey": str, "fixtureId": str, "marketType": str, "period": str,
    "lineTeamId": str | None, "participantId": str | None, "stat": str | None,
    "rowKey": str, "selectionKey": str, "target": PmScannerLeg, "contracts": float,
    "fairProbability": float, "winProbability": float, "evPerContract": float, "evTotal": float,
    "evRoi": float | None, "confidence": float | None, "sourceVenues": list[str],
    "label": Literal["indicative price discrepancy"], "asOf": str, "expiresAtMs": int,
})
PmScannerBestOddsRow = TypedDict("PmScannerBestOddsRow", {
    "ladderKey": str, "fixtureId": str, "marketType": str, "period": str,
    "lineTeamId": str | None, "participantId": str | None, "stat": str | None,
    "rowKey": str, "selectionKey": str, "rank": int, "quote": PmScannerLeg, "expiresAtMs": int,
})
PmScannerLineMovementRow = TypedDict("PmScannerLineMovementRow", {
    "rowKey": str, "kind": PmScannerLineMovementKind, "fixtureId": str, "marketType": str,
    "period": str, "lineTeamId": str | None, "line": float | None, "selection": str | None,
    "venue": str | None, "marketId": str | None, "outcomeId": str | None,
    "priceBasis": PmScannerPriceBasis | None, "from": float, "to": float, "fromTs": str, "toTs": str, "expiresAtMs": int,
})
class PmScannerArbitragePage(PmScannerPageBase):
    items: list[PmScannerArbitrageOpportunity]
class PmScannerMiddlesPage(PmScannerPageBase):
    items: list[PmScannerMiddleRow]
class PmScannerPlusEvPage(PmScannerPageBase):
    items: list[PmScannerPlusEvRow]
class PmScannerLowHoldPage(PmScannerPageBase):
    items: list[PmScannerLowHoldRow]
class PmScannerBestOddsPage(PmScannerPageBase):
    items: list[PmScannerBestOddsRow]
class PmScannerLineMovementsPage(PmScannerPageBase):
    items: list[PmScannerLineMovementRow]

# ---- Boundary validation & query serialization ---------------------------------------------
_MAX_SAFE_INT, _PHASE2_MAX_OFFSET = 9_007_199_254_740_991, 10_000
_LEG_EPS, _ECON_EPS, _EDGE_EPS, _DEC_CTX = Decimal("1e-9"), Decimal("1e-5"), Decimal("1e-6"), Context(prec=3000)
_ISO_WITH_ZONE = re.compile(r"^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.[0-9]+)?(?:Z|[+-]([0-9]{2}):([0-9]{2}))\Z")
_LABELS, _SIDES = frozenset(get_args(PmScannerLabel)), frozenset({"yes", "no"})
_ARB_KINDS, _MOVE_KINDS = frozenset(get_args(PmScannerArbitrageKind)), frozenset(get_args(PmScannerLineMovementKind))
_MID_CLASSES, _LOW_CLASSES = frozenset(get_args(PmScannerMiddleClass)), frozenset(get_args(PmScannerLowHoldClass))
_ENUMS: dict[tuple[str, str | None], frozenset[str]] = {
    ("kind", "arbitrage"): _ARB_KINDS, ("kind", "line-movements"): _MOVE_KINDS, ("kind", None): _ARB_KINDS | _MOVE_KINDS,
    ("classification", "middles"): _MID_CLASSES, ("classification", "low-hold"): _LOW_CLASSES, ("classification", None): _MID_CLASSES | _LOW_CLASSES,
}
_SNAKE_TO_WIRE = {
    "fixture_id": "fixtureId", "market_type": "marketType", "participant_id": "participantId",
    "executable_only": "executableOnly", "guaranteed_only": "guaranteedOnly",
    "selection_key": "selectionKey", "min_net_edge": "minNetEdge", "min_roi": "minRoi",
    "min_double_win_profit": "minDoubleWinProfit", "min_ev_roi": "minEvRoi",
    "min_confidence": "minConfidence", "max_effective_hold": "maxEffectiveHold", "max_rank": "maxRank",
}
_SHARED = frozenset({"fixtureId", "marketType", "period", "venue", "limit", "offset"})
_LADDER = _SHARED | frozenset({"stat", "participantId"})
_FEED_KEYS: dict[str, frozenset[str]] = {
    "arbitrage": frozenset({"kind", "venue", "fixtureId", "executableOnly", "minNetEdge", "minRoi", "limit", "offset"}),
    "middles": _LADDER | frozenset({"guaranteedOnly", "classification", "minDoubleWinProfit"}),
    "plus-ev": _LADDER | frozenset({"minEvRoi", "minConfidence"}),
    "low-hold": _LADDER | frozenset({"maxEffectiveHold", "classification"}),
    "best-odds": _LADDER | frozenset({"selectionKey", "maxRank"}),
    "line-movements": _SHARED | frozenset({"kind"}),
}
_ALL_WIRE_KEYS, _BOOL_KEYS = frozenset().union(*_FEED_KEYS.values()), frozenset({"executableOnly", "guaranteedOnly"})
_DECIMAL_BOUNDS: dict[str, tuple[int | None, int | None]] = {
    "minNetEdge": (None, None), "minRoi": (None, None), "minDoubleWinProfit": (0, None),
    "minEvRoi": (0, None), "maxEffectiveHold": (0, None), "minConfidence": (0, 1),
}
_TEXT_MAX_LEN = {"venue": 256, "fixtureId": 256, "marketType": 256, "period": 256, "stat": 256, "participantId": 256, "selectionKey": 4096}

def _is_int(v: object) -> TypeGuard[int]:
    return isinstance(v, int) and not isinstance(v, bool)
def _to_exact_decimal(v: object) -> Decimal | None:
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return None
    try:
        return (Decimal(v) if isinstance(v, int) else Decimal.from_float(v)) if math.isfinite(float(v)) else None
    except OverflowError:
        return None
def _is_finite(v: object) -> TypeGuard[int | float]:
    return _to_exact_decimal(v) is not None
def _is_nonblank_str(v: object) -> TypeGuard[str]:
    return isinstance(v, str) and bool(v.strip())
def _is_str_list(v: object, *, min_len: int = 0) -> bool:
    return isinstance(v, list) and len(v) >= min_len and all(_is_nonblank_str(x) for x in v)
def _close_to(a: Decimal, b: Decimal, scale: Decimal) -> bool:
    with localcontext(_DEC_CTX):
        return abs(a - b) <= _LEG_EPS * max(Decimal(1), abs(scale))

def format_plain_decimal(value: float) -> str:
    """Format a finite int/float as a plain decimal string (no exponents, -0.0 -> '0')."""
    if not _is_finite(value):
        raise ValueError(f"expected finite number, got {value!r}")
    if value == 0 or isinstance(value, int):
        return "0" if value == 0 else str(value)
    text = format(Decimal(str(value)), "f")
    text = text.rstrip("0").rstrip(".") if "." in text else text
    return "0" if text in ("", "-0") else text

def _serialize_query_value(wire: str, value: object, feed: PmScannerFeed | None) -> str:
    if wire in _BOOL_KEYS:
        if not isinstance(value, bool):
            raise ValueError(f"{wire} must be a bool")
        return "true" if value else "false"
    if wire in _DECIMAL_BOUNDS:
        if not _is_finite(value):
            raise ValueError(f"{wire} must be a finite number")
        lo, hi = _DECIMAL_BOUNDS[wire]
        if (lo is not None and value < lo) or (hi is not None and value > hi):
            raise ValueError(f"{wire} out of range")
        return format_plain_decimal(value)
    if wire in ("limit", "offset", "maxRank"):
        if not _is_int(value):
            raise ValueError(f"{wire} must be an integer")
        max_off = _PHASE2_MAX_OFFSET if feed not in (None, "arbitrage") else _MAX_SAFE_INT
        lo_i, hi_i = (1, 200) if wire == "limit" else (1, 10_000) if wire == "maxRank" else (0, max_off)
        if value < lo_i or value > hi_i:
            raise ValueError(f"{wire} must be between {lo_i} and {hi_i}")
        return str(value)
    if wire in ("kind", "classification"):
        allowed = _ENUMS.get((wire, feed), _ENUMS[(wire, None)])
        if not isinstance(value, str) or value not in allowed:
            raise ValueError(f"invalid {wire}: {value!r}")
        return value
    max_len = _TEXT_MAX_LEN[wire]
    if not isinstance(value, str) or not value or len(value) > max_len or value.strip() != value:
        raise ValueError(f"{wire} must be a non-empty unpadded string (max {max_len} chars)")
    return value

def build_pm_scanner_query(params: Mapping[str, Any] | None = None, *, feed: PmScannerFeed | None = None, **kwargs: Any) -> dict[str, str]:
    """Validate and serialize PM scanner query parameters to exact OpenAPI wire keys."""
    if feed is not None and (not isinstance(feed, str) or feed not in _FEED_KEYS):
        raise ValueError(f"unknown pm-scanner feed: {feed!r}")
    if params is not None and not isinstance(params, Mapping):
        raise ValueError("params must be a mapping")
    allowed = _FEED_KEYS[feed] if feed is not None else _ALL_WIRE_KEYS
    out: dict[str, str] = {}
    seen: set[str] = set()
    for raw_key, value in (list(params.items()) if params is not None else []) + list(kwargs.items()):
        if not isinstance(raw_key, str) or (wire := _SNAKE_TO_WIRE.get(raw_key, raw_key)) not in allowed or wire in seen:
            raise ValueError(f"invalid or duplicate pm-scanner query parameter: {raw_key!r}")
        seen.add(wire)
        if value is not None:
            out[wire] = _serialize_query_value(wire, value, feed)
    return out

def is_iso_datetime(value: object) -> bool:
    """Return True for a zoned ISO-8601 date-time string naming a real calendar instant."""
    m = _ISO_WITH_ZONE.match(value) if isinstance(value, str) else None
    if m is None or (m.group(7) is not None and (int(m.group(7)) > 23 or int(m.group(8)) > 59)):
        return False
    try:
        datetime(int(m[1]), int(m[2]), int(m[3]), int(m[4]), int(m[5]), int(m[6]))
        return True
    except ValueError:
        return False

def _is_executable_arb_leg(leg: object, contracts: Decimal) -> bool:
    if not isinstance(leg, dict):
        return False
    side = leg.get("side")
    filled, cost, fee, vwap = (_to_exact_decimal(leg.get(k)) for k in ("filled", "cost", "fee", "vwap"))
    if filled is None or cost is None or fee is None or vwap is None or not (filled > 0 and cost > 0 and fee >= 0 and 0 < vwap < 1):
        return False
    with localcontext(_DEC_CTX):
        return (
            _is_nonblank_str(leg.get("venue")) and _is_nonblank_str(leg.get("canonicalMarketId")) and isinstance(side, str) and side in _SIDES
            and leg.get("executable") is True and leg.get("live") is True and leg.get("fullyFilled") is True and leg.get("synthetic") is not True
            and is_iso_datetime(leg.get("asOf")) and isinstance(leg.get("reasons"), list) and not leg["reasons"]
            and _close_to(filled, contracts, contracts) and _close_to(cost, vwap * filled, contracts)
        )

def _legs_form_valid_basket(item: dict[str, Any], legs: list[dict[str, Any]]) -> bool:
    n, kind, shape, outcomes = len(legs), item["kind"], item.get("shape"), item["outcomes"]
    unique_outcomes = {o.strip().lower() for o in outcomes if o.strip()}
    if n < 2 or not _is_nonblank_str(shape) or len(unique_outcomes) != len(outcomes) or len({(leg["canonicalMarketId"].strip(), leg["side"]) for leg in legs}) != n:
        return False
    sides, markets = [leg["side"] for leg in legs], {leg["canonicalMarketId"].strip() for leg in legs}
    if kind == "same_market_yes_no":
        return shape == "yes_no" and unique_outcomes == _SIDES and n == 2 and legs[0]["venue"].strip() == legs[1]["venue"].strip() and len(markets) == 1 and set(sides) == _SIDES
    if kind == "three_way_1x2":
        if len(unique_outcomes) != 3:
            return False
        if shape == "all_yes":
            return n == 3 and len(markets) == 3 and all(s == "yes" for s in sides)
        # Two of the three NO legs win in every outcome, so a set pays $2.
        if shape == "all_no":
            return n == 3 and len(markets) == 3 and all(s == "no" for s in sides)
        if shape.startswith("yes_no_"):
            return shape[7:].lower() in unique_outcomes and n == 2 and set(sides) == _SIDES
        return shape.startswith("two_no_except_") and shape[14:].lower() in unique_outcomes and n == 2 and len(markets) == 2 and all(s == "no" for s in sides)
    if kind == "multi_way_outright":
        return len(unique_outcomes) >= 3 and shape == "all_yes" and n == len(unique_outcomes) and len(markets) == n and all(s == "yes" for s in sides)
    if len(unique_outcomes) != 2:
        return False
    if shape == "yes_no" or (shape.startswith("yes_no_") and shape[7:].lower() in unique_outcomes):
        return n == 2 and set(sides) == _SIDES
    return n == 2 and len(markets) == 2 and ((shape == "all_yes" and all(s == "yes" for s in sides)) or (shape == "all_no" and all(s == "no" for s in sides)))

def _has_valid_executable_economics(item: dict[str, Any], a: dict[str, Any], legs: list[dict[str, Any]]) -> bool:
    payout, sfee, nfee, total_cost, a_edge = (_to_exact_decimal(a.get(k)) for k in ("payout", "settlementFee", "networkFee", "totalCost", "netEdge"))
    item_edge, raw_payouts = _to_exact_decimal(item.get("netEdge")), a.get("payouts")
    if (payout is None or sfee is None or nfee is None or total_cost is None or a_edge is None or item_edge is None
        or payout <= 0 or sfee < 0 or nfee < 0 or total_cost <= 0 or a_edge <= 0 or item_edge <= 0
        or not isinstance(raw_payouts, list) or len(raw_payouts) != len(item["outcomes"])):
        return False
    payouts = [p for raw in raw_payouts if (p := _to_exact_decimal(raw)) is not None and p > 0]
    with localcontext(_DEC_CTX):
        leg_totals = [lc + lf for leg in legs if (lc := _to_exact_decimal(leg.get("cost"))) is not None and (lf := _to_exact_decimal(leg.get("fee"))) is not None and lc > 0 and lf >= 0]
        if len(payouts) != len(raw_payouts) or len(leg_totals) != len(legs):
            return False
        min_payout, recomputed = min(payouts), sum(leg_totals, Decimal(0)) + sfee + nfee
        if abs(payout - min_payout) > _ECON_EPS or recomputed <= 0 or abs(total_cost - recomputed) > _ECON_EPS:
            return False
        imp, rec = min_payout - total_cost, min_payout - recomputed
        return (
            min_payout > total_cost and min_payout > recomputed and payout > total_cost and payout > recomputed
            and a_edge <= imp + _EDGE_EPS and a_edge <= rec + _EDGE_EPS and item_edge <= imp + _EDGE_EPS and item_edge <= rec + _EDGE_EPS
            and abs(a_edge - imp) <= _ECON_EPS and abs(a_edge - rec) <= _ECON_EPS and abs(item_edge - a_edge) <= _EDGE_EPS
        )

def is_pm_scanner_arbitrage_item(item: object) -> bool:
    """Validate one arbitrage row; fail closed on malformed or contradictory executable claims."""
    if not isinstance(item, dict) or not is_iso_datetime(item.get("asOf")) or not _is_nonblank_str(item.get("opportunityId")):
        return False
    kind, executable, label, a = item.get("kind"), item.get("executable"), item.get("label"), item.get("assessment")
    if (
        not isinstance(kind, str) or kind not in _ARB_KINDS or not isinstance(executable, bool) or not isinstance(label, str)
        or label not in _LABELS or (label == "arbitrage") != executable or not _is_str_list(item.get("outcomes"))
        or not _is_str_list(item.get("venues")) or (a is not None and not isinstance(a, dict))
    ):
        return False
    if not executable:
        if not _is_str_list(item.get("reasons"), min_len=1):
            return False
        if a is None:
            return True
        a_exec, a_label, a_reasons, legs = a.get("executable"), a.get("label"), a.get("reasons"), a.get("legs")
        return (
            a_exec is False and isinstance(a_label, str) and a_label in _LABELS and a_label != "arbitrage"
            and (a_reasons is None or _is_str_list(a_reasons)) and (legs is None or (isinstance(legs, list) and all(isinstance(x, dict) for x in legs)))
        )
    contracts, item_contracts = (_to_exact_decimal(a.get("contracts")), _to_exact_decimal(item.get("contracts"))) if a is not None else (None, None)
    legs = a.get("legs") if a is not None else None
    return (
        a is not None and isinstance(item.get("reasons"), list) and not item["reasons"] and len(item["outcomes"]) >= 2 and bool(item["venues"])
        and contracts is not None and contracts > 0 and item_contracts is not None and _close_to(item_contracts, contracts, contracts)
        and a.get("executable") is True and a.get("label") == "arbitrage" and isinstance(a.get("reasons"), list) and not a["reasons"]
        and isinstance(legs, list) and len(legs) >= 2 and all(_is_executable_arb_leg(leg, contracts) for leg in legs)
        and _legs_form_valid_basket(item, legs) and _has_valid_executable_economics(item, a, legs)
    )

def _paging_ok(total: int, limit: int, offset: int, has_more: bool, count: int) -> bool:
    return count <= limit and (offset + count <= total if count > 0 else offset >= total) and has_more is (offset + count < total)

def classify_pm_scanner_body(body: object, status: int = 200, *, check_item: Callable[[object], bool] | None = None, max_limit: int = 200) -> PmScannerBodyKind:
    """Classify a bare PM scanner page body (mirrors classifyPmScannerBody in TS SDK).

    ``max_limit`` is the largest page size the feed serves: 200 by default, 500 for Phase 3.
    """
    if not _is_int(status) or not isinstance(body, dict) or "snapshotGeneratedAtMs" not in body or "snapshotExpiresAtMs" not in body:
        return "invalid"
    gen, exp = body["snapshotGeneratedAtMs"], body["snapshotExpiresAtMs"]
    refreshing = body.get("refreshing")
    total, limit, offset, has_more, items = body.get("total"), body.get("limit"), body.get("offset"), body.get("hasMore"), body.get("items")
    if not (
        (gen is None or _is_int(gen)) and (exp is None or _is_int(exp))
        and ("refreshing" not in body or isinstance(refreshing, bool))
        and _is_int(total) and total >= 0
        and _is_int(limit) and 1 <= limit <= max_limit and _is_int(offset) and offset >= 0 and isinstance(has_more, bool) and isinstance(items, list)
    ):
        return "invalid"
    if status == 200 and body.get("status") == "ok":
        return "ok" if (
            (not refreshing or (not items and total == 0 and has_more is False))
            and _paging_ok(total, limit, offset, has_more, len(items))
            and (check_item is None or all(check_item(i) for i in items))
        ) else "invalid"
    if status == 503 and body.get("status") == "unavailable" and "refreshing" not in body and not items and total == 0 and has_more is False and gen is None and exp is None:
        return "unavailable"
    return "invalid"

def validate_pm_scanner_page(body: object, *, status: int = 200, check_item: Callable[[object], bool] | None = None, max_limit: int = 200) -> dict[str, Any]:
    """Validate a bare PM scanner page; raise NetworkError (INVALID_RESPONSE) or ServerError (503)."""
    kind = classify_pm_scanner_body(body, status, check_item=check_item, max_limit=max_limit)
    if kind == "ok":
        return body  # type: ignore[return-value]
    if kind == "unavailable":
        raise map_api_error(503, None)
    raise NetworkError(status=status if _is_int(status) else 0, code="INVALID_RESPONSE", message="unexpected PM scanner page body from API", retryable=False)
