"""Internal row-shape validators for the five Phase 2 /v1/pm-scanner/* feeds.

Each validator checks exact OpenAPI required keys, types, enums, finite numbers,
and ISO-8601 timestamps so rows from one feed never pass on another endpoint.
"""

from __future__ import annotations

import math
from typing import Any, TypeGuard, get_args

from .pm_scanner import (
    PmScannerDiscreteLineKind,
    PmScannerLabel,
    PmScannerLineMovementKind,
    PmScannerLowHoldClass,
    PmScannerMiddleClass,
    PmScannerPriceBasis,
    PmScannerPushPolicy,
    is_iso_datetime,
)

_MAX_SAFE_INT = 9_007_199_254_740_991
_LABELS, _SIDES = frozenset(get_args(PmScannerLabel)), frozenset({"yes", "no"})
_LINE_KINDS, _PUSH_POLICIES = frozenset(get_args(PmScannerDiscreteLineKind)), frozenset(get_args(PmScannerPushPolicy))
_MID_CLASSES, _LOW_CLASSES = frozenset(get_args(PmScannerMiddleClass)), frozenset(get_args(PmScannerLowHoldClass))
_MOVE_KINDS, _PRICE_BASES = frozenset(get_args(PmScannerLineMovementKind)), frozenset(get_args(PmScannerPriceBasis))

_LADDER_KEYS = frozenset({"ladderKey", "fixtureId", "marketType", "period", "lineTeamId", "participantId", "stat"})
_LEG_KEYS = frozenset({"venue", "marketId", "marketPk", "outcomeIndex", "purchasedSide", "tokenId", "rule", "price", "depth", "asOf"})
_CURVE_KEYS = _LADDER_KEYS | frozenset({
    "rowKey", "classification", "isGuaranteed", "label", "contracts", "worstCasePayoff",
    "bestCasePayoff", "totalCapitalAtRisk", "effectiveHold", "doubleWinProfit", "middleRange", "legs", "asOf", "expiresAtMs",
})
_PLUS_EV_KEYS = _LADDER_KEYS | frozenset({
    "rowKey", "selectionKey", "target", "contracts", "fairProbability", "winProbability",
    "evPerContract", "evTotal", "evRoi", "confidence", "sourceVenues", "label", "asOf", "expiresAtMs",
})
_BEST_ODDS_KEYS = _LADDER_KEYS | frozenset({"rowKey", "selectionKey", "rank", "quote", "expiresAtMs"})
_LINE_MOVE_KEYS = frozenset({
    "rowKey", "kind", "fixtureId", "marketType", "period", "lineTeamId", "line",
    "selection", "venue", "marketId", "outcomeId", "priceBasis", "from", "to", "fromTs", "toTs", "expiresAtMs",
})
_PLUS_EV_FORBIDDEN = frozenset({"voidAssumption", "includeLfmpVoidModel"})

def _is_int(v: object, *, lo: int = 0) -> TypeGuard[int]:
    return isinstance(v, int) and not isinstance(v, bool) and lo <= v <= _MAX_SAFE_INT
def _is_finite(v: object) -> TypeGuard[int | float]:
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return False
    try:
        return math.isfinite(float(v))
    except OverflowError:
        return False
def _is_str(v: object) -> TypeGuard[str]:
    return isinstance(v, str) and bool(v.strip())
def _is_opt_str(v: object) -> bool:
    return v is None or _is_str(v)
def _is_opt_finite(v: object) -> bool:
    return v is None or _is_finite(v)
def _is_prob(v: object) -> bool:
    return _is_finite(v) and 0 <= v <= 1
def _is_line_rule(v: object) -> bool:
    if not isinstance(v, dict) or not {"kind", "line"} <= v.keys():
        return False
    if not (isinstance(v["kind"], str) and v["kind"] in _LINE_KINDS and _is_finite(v["line"])):
        return False
    return "pushPolicy" not in v or (isinstance(v["pushPolicy"], str) and v["pushPolicy"] in _PUSH_POLICIES)
def _is_leg(v: object) -> bool:
    if not isinstance(v, dict) or not _LEG_KEYS <= v.keys():
        return False
    return (
        _is_str(v["venue"]) and _is_str(v["marketId"]) and _is_str(v["marketPk"])
        and _is_int(v["outcomeIndex"]) and isinstance(v["purchasedSide"], str) and v["purchasedSide"] in _SIDES
        and _is_str(v["tokenId"]) and _is_line_rule(v["rule"])
        and _is_finite(v["price"]) and _is_finite(v["depth"]) and is_iso_datetime(v["asOf"])
    )
def _has_ladder_ref(d: dict[str, Any]) -> bool:
    return (
        _is_str(d["ladderKey"]) and _is_str(d["fixtureId"]) and _is_str(d["marketType"]) and _is_str(d["period"])
        and _is_opt_str(d["lineTeamId"]) and _is_opt_str(d["participantId"]) and _is_opt_str(d["stat"])
    )
def _is_middle_range(v: object) -> bool:
    return v is None or (isinstance(v, dict) and {"from", "to"} <= v.keys() and _is_opt_finite(v["from"]) and _is_opt_finite(v["to"]))

def _is_curve_item(item: object, classes: frozenset[str]) -> bool:
    if not isinstance(item, dict) or not _CURVE_KEYS <= item.keys():
        return False
    cls, guaranteed, label, legs, worst = item["classification"], item["isGuaranteed"], item["label"], item["legs"], item["worstCasePayoff"]
    return (
        _has_ladder_ref(item) and _is_str(item["rowKey"]) and isinstance(cls, str) and cls in classes
        and isinstance(guaranteed, bool) and isinstance(label, str) and label in _LABELS
        and _is_finite(item["contracts"]) and _is_finite(worst) and _is_finite(item["bestCasePayoff"])
        and _is_finite(item["totalCapitalAtRisk"]) and _is_finite(item["effectiveHold"])
        and (label != "arbitrage" or (guaranteed and worst > 0))
        and _is_opt_finite(item["doubleWinProfit"]) and _is_middle_range(item["middleRange"])
        and isinstance(legs, list) and bool(legs) and all(_is_leg(leg) for leg in legs)
        and is_iso_datetime(item["asOf"]) and _is_int(item["expiresAtMs"])
    )

def is_pm_scanner_middles_item(item: object) -> bool:
    """Validate one PmScannerMiddleRow against the OpenAPI wire contract."""
    return _is_curve_item(item, _MID_CLASSES)

def is_pm_scanner_low_hold_item(item: object) -> bool:
    """Validate one PmScannerLowHoldRow against the OpenAPI wire contract."""
    return _is_curve_item(item, _LOW_CLASSES)

def is_pm_scanner_plus_ev_item(item: object) -> bool:
    """Validate one PmScannerPlusEvRow against the OpenAPI wire contract."""
    if not isinstance(item, dict) or not _PLUS_EV_KEYS <= item.keys() or not _PLUS_EV_FORBIDDEN.isdisjoint(item.keys()):
        return False
    venues, conf = item["sourceVenues"], item["confidence"]
    return (
        _has_ladder_ref(item) and _is_str(item["rowKey"]) and _is_str(item["selectionKey"])
        and _is_leg(item["target"]) and _is_finite(item["contracts"]) and _is_prob(item["fairProbability"])
        and _is_finite(item["winProbability"]) and _is_finite(item["evPerContract"]) and _is_finite(item["evTotal"])
        and _is_opt_finite(item["evRoi"]) and (conf is None or _is_prob(conf))
        and isinstance(venues, list) and all(_is_str(v) for v in venues)
        and item["label"] == "indicative price discrepancy" and is_iso_datetime(item["asOf"]) and _is_int(item["expiresAtMs"])
    )

def is_pm_scanner_best_odds_item(item: object) -> bool:
    """Validate one PmScannerBestOddsRow against the OpenAPI wire contract."""
    if not isinstance(item, dict) or not _BEST_ODDS_KEYS <= item.keys():
        return False
    return (
        _has_ladder_ref(item) and _is_str(item["rowKey"]) and _is_str(item["selectionKey"])
        and _is_int(item["rank"], lo=1) and _is_leg(item["quote"]) and _is_int(item["expiresAtMs"])
    )

def is_pm_scanner_line_movements_item(item: object) -> bool:
    """Validate one PmScannerLineMovementRow against the OpenAPI wire contract."""
    if not isinstance(item, dict) or not _LINE_MOVE_KEYS <= item.keys():
        return False
    kind, basis = item["kind"], item["priceBasis"]
    return (
        _is_str(item["rowKey"]) and isinstance(kind, str) and kind in _MOVE_KINDS
        and _is_str(item["fixtureId"]) and _is_str(item["marketType"]) and _is_str(item["period"])
        and _is_opt_str(item["lineTeamId"]) and _is_opt_finite(item["line"]) and _is_opt_str(item["selection"])
        and _is_opt_str(item["venue"]) and _is_opt_str(item["marketId"]) and _is_opt_str(item["outcomeId"])
        and (basis is None or (isinstance(basis, str) and basis in _PRICE_BASES))
        and _is_finite(item["from"]) and _is_finite(item["to"])
        and is_iso_datetime(item["fromTs"]) and is_iso_datetime(item["toTs"]) and _is_int(item["expiresAtMs"])
    )
