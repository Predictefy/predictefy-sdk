"""Typed contracts and closed value sets for ``agents-v1.3`` live trading."""

from __future__ import annotations

from dataclasses import dataclass
import re
from typing import Any, Literal, Mapping, Optional, TypeAlias, TypedDict, Union

from .agents_types import (
    AgentCancelSummary,
    AgentKillSwitch,
    AgentPage,
    AgentPaperOrder,
    AgentPosition,
    AgentReadiness,
    AgentRun,
    KillFence,
    RunStatus,
)
from .errors import NetworkError

AGENTS_LIVE_CONTRACT_VERSION = "agents-v1.3"
AGENTS_CONTRACT_HEADER = "x-predictefy-agents-contract"
CONFIRM_LIVE_TOKEN = "START_LIVE_TRADING"
CONSENT_ACKNOWLEDGE_TOKEN = "I_ACCEPT_LIVE_TRADING_RISK"

LIVE_LANES = frozenset({"core_execution", "delegated_wallet_relay"})
LIVE_TRADING_STATES = frozenset({"active", "paused", "flattening", "stopping", "settled", "reopened"})
LIVE_RUN_STATUSES = frozenset(
    {"starting", "running", "flattening", "quarantined", "halted", "killed", "completed", "failed"}
)
LIVE_POSITION_CHECKS = frozenset({"exact", "at_least"})
LIVE_ORDER_QUERY_STATUSES = frozenset({"open", "partially_filled", "filled", "canceled", "rejected"})
LIVE_ORDER_DETAIL_STATES = frozenset(
    {
        "reserved", "dispatching", "working", "partially_filled", "unknown",
        "filled", "canceled", "expired", "rejected", "not_placed",
    }
)
LIVE_CANCEL_STATES = frozenset({"none", "requested", "sent", "done"})
LIVE_RECEIPTS_STATES = frozenset({"open", "pending", "complete"})
LIVE_LEG_ROLES = frozenset({"single", "first", "hedge", "unwind"})
LIVE_KILL_FENCES = frozenset({"postgres_only"})
LIVE_HALT_REASONS = frozenset(
    {
        "STALE_BOOK", "RUN_CONTINUITY_LOST", "VALUATION_LOST", "VENUE_AUTH_REJECTED",
        "VENUE_REJECTED", "ORDER_OUTCOME_UNKNOWN", "TRANSPORT_FAILED", "RECONCILE_DRIFT",
        "POSITION_MISSING", "RECEIPT_MISMATCH", "LEDGER_DRIFT", "FEE_MISMATCH",
        "RELAY_SIGNATURE_INVALID", "RELAY_PROOF_MISSING", "RELAY_SUSPENDED", "DAILY_LOSS_CAP",
        "EXPOSURE_CAP_BREACHED", "PAIR_UNHEDGED", "VENUE_MINIMUM_DRIFT", "DUST_BUDGET_DRIFT",
        "SCHEDULE_UNVERIFIED", "CREDENTIAL_REVOKED", "CONSENT_REVOKED", "GEO_BLOCKED",
        "PLATFORM_HALT", "RUNNER_LOST", "OWNER_HALT", "OWNER_FLATTEN", "KILL_SWITCH",
    }
)

LiveLane: TypeAlias = Literal["core_execution", "delegated_wallet_relay"]
LiveTradingState: TypeAlias = Literal[
    "active", "paused", "flattening", "stopping", "settled", "reopened"
]
# "flattening" is separate from RunStatus because only live runs can have it.
LiveRunStatus: TypeAlias = Union[RunStatus, Literal["flattening"]]
LivePositionCheck: TypeAlias = Literal["exact", "at_least"]
LiveOrderDetailState: TypeAlias = Literal[
    "reserved", "dispatching", "working", "partially_filled", "unknown",
    "filled", "canceled", "expired", "rejected", "not_placed",
]
LiveCancelState: TypeAlias = Literal["none", "requested", "sent", "done"]
LiveReceiptsState: TypeAlias = Literal["open", "pending", "complete"]
LiveLegRole: TypeAlias = Literal["single", "first", "hedge", "unwind"]
LiveHaltReason: TypeAlias = Literal[
    "STALE_BOOK", "RUN_CONTINUITY_LOST", "VALUATION_LOST", "VENUE_AUTH_REJECTED",
    "VENUE_REJECTED", "ORDER_OUTCOME_UNKNOWN", "TRANSPORT_FAILED", "RECONCILE_DRIFT",
    "POSITION_MISSING", "RECEIPT_MISMATCH", "LEDGER_DRIFT", "FEE_MISMATCH",
    "RELAY_SIGNATURE_INVALID", "RELAY_PROOF_MISSING", "RELAY_SUSPENDED", "DAILY_LOSS_CAP",
    "EXPOSURE_CAP_BREACHED", "PAIR_UNHEDGED", "VENUE_MINIMUM_DRIFT", "DUST_BUDGET_DRIFT",
    "SCHEDULE_UNVERIFIED", "CREDENTIAL_REVOKED", "CONSENT_REVOKED", "GEO_BLOCKED",
    "PLATFORM_HALT", "RUNNER_LOST", "OWNER_HALT", "OWNER_FLATTEN", "KILL_SWITCH",
]


class LiveCaps(TypedDict):
    """The six live-trading hard caps (Section 4.2)."""

    maxOrderUsd: str
    maxOpenExposureUsd: str
    maxDailySpendUsd: str
    maxDailyLossUsd: str
    maxOrdersPerMinute: int
    maxOpenOrders: int


class SingleVenueLegPolicy(TypedDict):
    mode: Literal["single_venue"]


class BoundedMultiLegPolicy(TypedDict):
    mode: Literal["bounded_multi_leg"]
    maxUnhedgedUsd: str
    hedgeTimeoutMs: int
    maxUnwindLossUsd: str


LegPolicy: TypeAlias = Union[SingleVenueLegPolicy, BoundedMultiLegPolicy]


class LiveCancelSummary(TypedDict):
    """Five disjoint cancel-outcome buckets whose sum always equals ``total``."""

    total: int
    neverPlaced: int
    cancelRequested: int
    venueConfirmed: int
    filled: int
    unresolved: int


class LiveOrderDetail(TypedDict):
    state: LiveOrderDetailState
    heldUsd: str
    cancelState: LiveCancelState
    receiptsState: LiveReceiptsState
    sendStartedAt: Optional[str]
    idempotencyKey: str
    lane: str
    venueOrderId: Optional[str]
    executionId: Optional[str]
    legRole: LiveLegRole
    pairId: Optional[str]
    feeMicros: int
    expiresAt: Optional[str]


class LiveOrder(AgentPaperOrder):
    live: LiveOrderDetail


class LiveRunBindingRef(TypedDict):
    id: str
    venue: str
    lane: LiveLane


class LiveRunUsage(TypedDict):
    exposureUsd: str
    spend24hUsd: str
    loss24hUsd: str
    unvaluedPositions: int
    openOrders: int
    ordersLastMinute: int


class LiveRunOrderCounts(TypedDict):
    reserved: int
    dispatching: int
    working: int
    unknown: int
    cancelPending: int
    receiptsPending: int


class LiveRunReconciliation(TypedDict):
    runId: str
    tradingState: LiveTradingState
    haltReason: Optional[LiveHaltReason]
    caps: LiveCaps
    legPolicy: LegPolicy
    bindings: list[LiveRunBindingRef]
    usage: LiveRunUsage
    orders: LiveRunOrderCounts
    liveCancelSummary: Optional[LiveCancelSummary]
    positionsLeftOpen: list[AgentPosition]
    positionsFinal: bool
    finalityVersion: int
    positionCheck: LivePositionCheck
    lastReconciledAt: Optional[str]
    stoppedAt: Optional[str]
    settledAt: Optional[str]


class LiveConsentResult(TypedDict):
    consent: dict[str, Any]


class LiveBindingResult(TypedDict):
    binding: dict[str, Any]


class LiveBindingRevokedResult(TypedDict):
    revoked: Literal[True]


class LiveReadinessResult(TypedDict):
    readiness: AgentReadiness


class LiveRunResult(TypedDict):
    run: AgentRun


class _LiveHaltConfirm(TypedDict):
    confirm: Literal[True]


class LiveHaltBody(_LiveHaltConfirm, total=False):
    """Halt request. ``flatten=True`` cancels resting orders and sells confirmed positions."""

    reason: str
    flatten: bool


class _LiveRunStopped(TypedDict):
    run: AgentRun
    cancelSummary: AgentCancelSummary
    positionsLeftOpen: list[AgentPosition]
    liveCancelSummary: LiveCancelSummary
    positionsFinal: bool


class LiveRunHalted(_LiveRunStopped, total=False):
    # Present when flatten=True was sent. True while the run is still selling its positions.
    flattening: Optional[bool]


class LiveRunKilled(_LiveRunStopped):
    killSwitch: AgentKillSwitch
    fence: KillFence


class LiveOrdersResult(TypedDict):
    orders: list[LiveOrder]
    page: AgentPage


class LiveReconciliationResult(TypedDict):
    live: LiveRunReconciliation


_USD_DECIMAL_RE = re.compile(r"\A(?:0|[1-9][0-9]{0,8})(?:\.[0-9]{1,6})?\Z")
_REQUIRED_CAP_KEYS = (
    "maxOrderUsd",
    "maxOpenExposureUsd",
    "maxDailySpendUsd",
    "maxDailyLossUsd",
    "maxOrdersPerMinute",
    "maxOpenOrders",
)


def _bad_eligibility(message: str) -> NetworkError:
    return NetworkError(status=0, code="INVALID_RESPONSE", message=message, retryable=False)


def _parse_positive_usd_micros(value: object, field: str) -> int:
    if type(value) is not str or not _USD_DECIMAL_RE.fullmatch(value):
        raise _bad_eligibility(f"{field} must be a positive decimal USD string")
    whole, _, frac = value.partition(".")
    micros = int(whole) * 1_000_000 + int(frac.ljust(6, "0"))
    if micros <= 0:
        raise _bad_eligibility(f"{field} must be strictly greater than 0")
    return micros


def _parse_default_caps(raw: object) -> LiveCaps:
    if not isinstance(raw, Mapping):
        raise _bad_eligibility("defaultCaps must be an object")
    missing = [key for key in _REQUIRED_CAP_KEYS if key not in raw]
    if missing:
        raise _bad_eligibility(f"defaultCaps missing required field(s): {', '.join(missing)}")
    max_order = _parse_positive_usd_micros(raw["maxOrderUsd"], "defaultCaps.maxOrderUsd")
    max_exposure = _parse_positive_usd_micros(
        raw["maxOpenExposureUsd"], "defaultCaps.maxOpenExposureUsd"
    )
    max_spend = _parse_positive_usd_micros(raw["maxDailySpendUsd"], "defaultCaps.maxDailySpendUsd")
    _parse_positive_usd_micros(raw["maxDailyLossUsd"], "defaultCaps.maxDailyLossUsd")
    if max_exposure < max_order:
        raise _bad_eligibility("defaultCaps.maxOpenExposureUsd must be >= maxOrderUsd")
    if max_spend < max_order:
        raise _bad_eligibility("defaultCaps.maxDailySpendUsd must be >= maxOrderUsd")
    per_min = raw["maxOrdersPerMinute"]
    if type(per_min) is not int or not 1 <= per_min <= 600:
        raise _bad_eligibility("defaultCaps.maxOrdersPerMinute must be an integer in 1..600")
    open_orders = raw["maxOpenOrders"]
    if type(open_orders) is not int or not 1 <= open_orders <= 1000:
        raise _bad_eligibility("defaultCaps.maxOpenOrders must be an integer in 1..1000")
    return {
        "maxOrderUsd": raw["maxOrderUsd"],
        "maxOpenExposureUsd": raw["maxOpenExposureUsd"],
        "maxDailySpendUsd": raw["maxDailySpendUsd"],
        "maxDailyLossUsd": raw["maxDailyLossUsd"],
        "maxOrdersPerMinute": per_min,
        "maxOpenOrders": open_orders,
    }


def _require_bool(raw: Mapping[str, Any], key: str) -> bool:
    value = raw.get(key)
    if type(value) is not bool:
        raise _bad_eligibility(f"eligibility.{key} must be a boolean")
    return value


def _require_non_neg_int(raw: Mapping[str, Any], key: str) -> int:
    value = raw.get(key)
    if type(value) is not int or value < 0:
        raise _bad_eligibility(f"eligibility.{key} must be a non-negative integer")
    return value


@dataclass(frozen=True)
class LiveEligibility:
    """Typed live-trading eligibility payload, including optional ``defaultCaps`` and ``currentTermsHash``."""

    eligible: bool
    plan_entitled: bool
    consent_active: bool
    current_terms_version: Optional[str]
    limits_configured: bool
    active_live_runs: int
    max_live_runs: int
    verified_bindings: int
    enabled_lanes: tuple[LiveLane, ...]
    reasons: tuple[str, ...]
    default_caps: LiveCaps | None = None
    current_terms_hash: Optional[str] = None

    @classmethod
    def from_dict(cls, raw: Mapping[str, Any]) -> LiveEligibility:
        """Parse a camelCase ``GET /api/platform/v1/agents/live/eligibility`` payload."""
        return parse_live_eligibility(raw)


def parse_live_eligibility(raw: object) -> LiveEligibility:
    """Parse ``LiveEligibility`` from camelCase JSON, preserving optional ``defaultCaps`` and ``currentTermsHash``."""
    if not isinstance(raw, Mapping):
        raise _bad_eligibility("eligibility must be an object")
    terms = raw.get("currentTermsVersion")
    if terms is not None and (type(terms) is not str or not terms.strip()):
        raise _bad_eligibility("eligibility.currentTermsVersion must be a non-empty string or null")
    terms_hash = raw.get("currentTermsHash")
    if terms_hash is not None and (type(terms_hash) is not str or not terms_hash.strip()):
        raise _bad_eligibility("eligibility.currentTermsHash must be a non-empty string or null")

    raw_lanes = raw.get("enabledLanes")
    if not isinstance(raw_lanes, list):
        raise _bad_eligibility("eligibility.enabledLanes must be a list")
    lanes: list[LiveLane] = []
    for idx, lane in enumerate(raw_lanes):
        if type(lane) is not str or lane not in LIVE_LANES:
            raise _bad_eligibility(f"eligibility.enabledLanes[{idx}] is invalid")
        lanes.append(lane)  # type: ignore[arg-type]

    raw_reasons = raw.get("reasons")
    if not isinstance(raw_reasons, list) or not all(type(item) is str for item in raw_reasons):
        raise _bad_eligibility("eligibility.reasons must be a list of strings")

    raw_caps = raw.get("defaultCaps")
    default_caps = None if raw_caps is None else _parse_default_caps(raw_caps)

    return LiveEligibility(
        eligible=_require_bool(raw, "eligible"),
        plan_entitled=_require_bool(raw, "planEntitled"),
        consent_active=_require_bool(raw, "consentActive"),
        current_terms_version=terms,
        limits_configured=_require_bool(raw, "limitsConfigured"),
        active_live_runs=_require_non_neg_int(raw, "activeLiveRuns"),
        max_live_runs=_require_non_neg_int(raw, "maxLiveRuns"),
        verified_bindings=_require_non_neg_int(raw, "verifiedBindings"),
        enabled_lanes=tuple(lanes),
        reasons=tuple(raw_reasons),
        default_caps=default_caps,
        current_terms_hash=terms_hash,
    )
