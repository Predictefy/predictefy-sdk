"""Internal response validators for PM Scanner Phase 3.

Row checks for ``GET /v1/pm-scanner/neg-risk``, ``/logical`` and ``/opposing-bids`` and the
result check for ``POST /v1/pm-scanner/futures-hedge``. Each validator checks the OpenAPI
required keys, types, enums, finite numbers and timestamps, then the honest-label rule, so
a malformed or contradictory claim fails closed and a row from one feed never passes on
another endpoint. Unknown extra keys are tolerated so an additive server field is not a break.
"""

from __future__ import annotations

from typing import Any, TypeGuard, get_args

from .pm_scanner import PmScannerLabel, is_iso_datetime
from .pm_scanner_phase3 import (
    _STRATEGIES,
    PmScannerFuturesHedgeCost,
    PmScannerFuturesHedgeQuoteSource,
    PmScannerFuturesHedgeResult,
    PmScannerFuturesHedgeResultMode,
    PmScannerFuturesHedgeScenarios,
    PmScannerPairScore,
    PmScannerPhase3Leg,
    PmScannerRelationKind,
    _is_bool,
    _is_int,
    _is_list_of,
    _is_num,
    _is_one_of,
    _is_positive,
    _is_score,
    _is_str,
    _is_unit_open,
    _Phase3RowBase,
)

# ---- Row validation --------------------------------------------------------------------------

_LABELS = frozenset(get_args(PmScannerLabel))
_RELATIONS = frozenset(get_args(PmScannerRelationKind))
_LEG_KEYS = frozenset(PmScannerPhase3Leg.__required_keys__)
_BASE_KEYS = frozenset(_Phase3RowBase.__required_keys__)
_PAIR_KEYS = frozenset(PmScannerPairScore.__required_keys__)


def _is_opt_num(v: object) -> bool:
    return v is None or _is_num(v)


def _is_leg(v: object) -> bool:
    if not isinstance(v, dict) or not _LEG_KEYS <= v.keys():
        return False
    return (
        _is_str(v["venue"]) and _is_str(v["marketId"]) and _is_str(v["marketPk"])
        and _is_str(v["tokenId"]) and _is_int(v["outcomeIndex"])
        and v["side"] in ("yes", "no") and v["action"] in ("buy", "sell")
        and _is_unit_open(v["price"]) and _is_positive(v["depth"]) and is_iso_datetime(v["asOf"])
    )


def _has_honest_label(row: dict[str, Any]) -> bool:
    """Mirror the server's store rule so a contradictory claim never reaches a caller.

    ``arbitrage`` holds exactly when the row is executable with a worst case that rounds
    above zero at 6 decimal places. A row is never executable and indicative at once.
    """
    worst, best, executable = row["worstCaseNetProfit"], row["bestCaseNetProfit"], row["executable"]
    proven = executable and worst is not None and worst * 1e6 >= 0.5
    return (
        (row["label"] == "arbitrage") == proven
        and not (executable and row["indicative"])
        and (worst is None or best is None or best >= worst)
    )


def _is_row(item: object, extra_keys: frozenset[str]) -> TypeGuard[dict[str, Any]]:
    if not isinstance(item, dict) or not (_BASE_KEYS | extra_keys) <= item.keys():
        return False
    return (
        _is_str(item["rowKey"]) and _is_one_of(item["label"], _LABELS)
        and isinstance(item["executable"], bool) and isinstance(item["indicative"], bool)
        and _is_list_of(item["reasons"], _is_str) and _is_positive(item["contracts"])
        and _is_num(item["totalCost"]) and _is_opt_num(item["worstCaseNetProfit"])
        and _is_opt_num(item["bestCaseNetProfit"]) and _is_list_of(item["legs"], _is_leg, min_len=1)
        and is_iso_datetime(item["asOf"]) and _is_int(item["expiresAtMs"], 1)
        and _has_honest_label(item)
    )


def is_pm_scanner_neg_risk_item(item: object) -> bool:
    """Validate one PmScannerNegRiskRow; fail closed on a malformed or contradictory row."""
    return (
        _is_row(item, frozenset({"negRiskMarketId", "strategy", "siblingCount"}))
        and _is_str(item["negRiskMarketId"]) and _is_one_of(item["strategy"], _STRATEGIES)
        and _is_int(item["siblingCount"], 2)
    )


def _is_pair_score(v: object) -> bool:
    if not isinstance(v, dict) or not _PAIR_KEYS <= v.keys():
        return False
    return (
        _is_int(v["propA"]) and _is_int(v["propB"]) and _is_score(v["score"])
        and _is_one_of(v["relationKind"], _RELATIONS) and _is_str(v["evidenceSource"])
    )


def is_pm_scanner_logical_item(item: object) -> bool:
    """Validate one PmScannerLogicalRow; fail closed on a malformed or contradictory row."""
    return (
        _is_row(item, frozenset({"relationId", "pairScores"})) and _is_str(item["relationId"])
        and _is_list_of(item["pairScores"], _is_pair_score, min_len=1)
    )


def is_pm_scanner_opposing_bids_item(item: object) -> bool:
    """Validate one PmScannerOpposingBidRow; fail closed on a malformed or contradictory row."""
    return (
        _is_row(item, frozenset({"pairKey", "pairScore", "spread"})) and _is_str(item["pairKey"])
        and _is_score(item["pairScore"]) and _is_num(item["spread"])
    )


# ---- Futures hedge result --------------------------------------------------------------------

_RESULT_KEYS = frozenset(PmScannerFuturesHedgeResult.__required_keys__)
_RESULT_MODES = frozenset(get_args(PmScannerFuturesHedgeResultMode))
_QUOTE_SOURCES = frozenset(get_args(PmScannerFuturesHedgeQuoteSource))
_COST_KEYS = frozenset(PmScannerFuturesHedgeCost.__required_keys__)
_SCENARIO_KEYS = frozenset(PmScannerFuturesHedgeScenarios.__required_keys__)


def _is_num_object(v: object, keys: frozenset[str]) -> bool:
    return isinstance(v, dict) and keys <= v.keys() and all(_is_num(v[k]) for k in keys)


def is_pm_scanner_futures_hedge_result(result: object) -> bool:
    """Validate one PmScannerFuturesHedgeResult; fail closed on a contradictory lock.

    A non-null ``lockedProfitUsd`` must be positive and needs a verified complementary
    identity, a complete cost basis and a positive worst-case scenario.
    """
    if not isinstance(result, dict) or not _RESULT_KEYS <= result.keys():
        return False
    cost, scenarios, locked = result["hedgeCost"], result["scenarios"], result["lockedProfitUsd"]
    verified, complete = result["complementaryIdentityVerified"], result["costBasisComplete"]
    if not (
        _is_one_of(result["mode"], _RESULT_MODES) and _is_one_of(result["quoteSource"], _QUOTE_SOURCES)
        and _is_bool(result["liveFillable"]) and _is_bool(complete) and _is_bool(verified)
        and (result["hedgeContracts"] is None or _is_int(result["hedgeContracts"]))
        and _is_int(result["maxSearchContracts"])
        and (cost is None or _is_num_object(cost, _COST_KEYS))
        and (scenarios is None or _is_num_object(scenarios, _SCENARIO_KEYS))
        and _is_opt_num(locked) and _is_list_of(result["reasons"], _is_str)
        and is_iso_datetime(result["assessedAt"])
    ):
        return False
    return locked is None or (
        locked > 0 and verified and complete
        and scenarios is not None and scenarios["worstCasePnlUsd"] > 0
    )
