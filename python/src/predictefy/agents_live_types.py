"""Typed contracts and closed value sets for ``agents-v1.3`` live trading."""

from __future__ import annotations

from typing import Any, Literal, Optional, TypeAlias, TypedDict, Union

from .agents_types import (
    AgentCancelSummary,
    AgentKillSwitch,
    AgentPage,
    AgentPaperOrder,
    AgentPosition,
    AgentReadiness,
    AgentRun,
    KillFence,
)

AGENTS_LIVE_CONTRACT_VERSION = "agents-v1.3"
AGENTS_CONTRACT_HEADER = "x-predictefy-agents-contract"
CONFIRM_LIVE_TOKEN = "START_LIVE_TRADING"
CONSENT_ACKNOWLEDGE_TOKEN = "I_ACCEPT_LIVE_TRADING_RISK"

LIVE_LANES = frozenset({"core_execution", "delegated_wallet_relay"})
LIVE_TRADING_STATES = frozenset({"active", "paused", "stopping", "settled", "reopened"})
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
        "PLATFORM_HALT", "RUNNER_LOST", "OWNER_HALT", "KILL_SWITCH",
    }
)

LiveLane: TypeAlias = Literal["core_execution", "delegated_wallet_relay"]
LiveTradingState: TypeAlias = Literal["active", "paused", "stopping", "settled", "reopened"]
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
    "PLATFORM_HALT", "RUNNER_LOST", "OWNER_HALT", "KILL_SWITCH",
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


class LiveRunHalted(TypedDict):
    run: AgentRun
    cancelSummary: AgentCancelSummary
    positionsLeftOpen: list[AgentPosition]
    liveCancelSummary: LiveCancelSummary
    positionsFinal: bool


class LiveRunKilled(LiveRunHalted):
    killSwitch: AgentKillSwitch
    fence: KillFence


class LiveOrdersResult(TypedDict):
    orders: list[LiveOrder]
    page: AgentPage


class LiveReconciliationResult(TypedDict):
    live: LiveRunReconciliation
