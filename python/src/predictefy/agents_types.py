"""Types of the Trading Agent Studio contract (``agents-v1.2``), used by ``client.agents``.

Money is integer cents in strategy params and integer micro-USD (``...Micros``) in results, except
``BacktestConfig.initialCashCents``, which is in cents. Sizes are contracts in params and
micro-shares (``...Micros``) in results, except ``BacktestSummary.settledContracts`` and
``unsettledContracts``, which are in contracts. Times are ISO-8601 UTC strings.
"""

from __future__ import annotations

from typing import Any, Literal, Optional, TypeAlias, TypedDict, Union

#: ``live`` is not a member: every route refuses it with ``403 LIVE_EXECUTION_DISABLED``.
AgentMode: TypeAlias = Literal["alerts", "paper"]
AgentPortType: TypeAlias = Literal[
    "BookPair", "BookSet", "Book", "TradeWindow", "CostedEdge", "QuotePlan", "Digest", "Signal"
]
AgentParamCategory: TypeAlias = Literal[
    "strategy", "capital", "risk", "signals", "exits", "exec", "safety"
]
AgentStrategyType: TypeAlias = Literal["scanner", "alert", "maker", "research", "directional"]
AgentParamUnit: TypeAlias = Literal["cents", "contracts", "ms", "minutes", "count", "seconds"]
AgentTemplateSort: TypeAlias = Literal["name", "inputs"]
AgentStrategyScope: TypeAlias = Literal["mine", "starred"]
AgentRevisionSource: TypeAlias = Literal[
    "template_seed", "fork", "manual", "assistant", "restore", "migration"
]
BacktestStatus: TypeAlias = Literal["queued", "running", "completed", "failed", "canceled"]
BacktestRange: TypeAlias = Literal["24h", "7d", "30d", "90d", "180d", "all"]
RunStatus: TypeAlias = Literal[
    "starting", "running", "quarantined", "halted", "killed", "completed", "failed"
]
RunRange: TypeAlias = Literal["1m", "1h", "24h", "7d", "all"]
RunEventKind: TypeAlias = Literal[
    "run_started", "input_gap", "decision", "signal", "alert", "risk_denial", "order_placed",
    "order_canceled", "fill", "pair_frozen", "quarantined", "settlement", "halted", "killed",
    "completed", "failed",
]
AgentOrderStatus: TypeAlias = Literal["open", "partially_filled", "filled", "canceled", "rejected"]
AgentOrderSide: TypeAlias = Literal["buy", "sell"]
KillSwitchScope: TypeAlias = Literal["account", "run"]
KillFence: TypeAlias = Literal["postgres_only"]
ReadinessCheckCode: TypeAlias = Literal[
    "REVISION_VALID", "KILL_SWITCH_CLEAR", "TARGETS_OPEN", "BOOKS_FRESH", "FEES_VERIFIED",
    "VENUE_CAPABLE", "PLAN_ENTITLED", "LIMITS_SET", "PAYOUT_COMPATIBLE",
]


class AgentPage(TypedDict):
    """The ``page`` of a list. Pass ``nextCursor`` back as ``cursor`` until it is ``None``."""

    nextCursor: Optional[str]
    limit: int


# -- Strategy definition -------------------------------------------------------


class AgentDataNode(TypedDict):
    id: str
    type: Literal["Data"]
    adapter: str
    out: AgentPortType


# ``in`` is a Python keyword, so the nodes that carry it use the functional form.
AgentModelNode = TypedDict(
    "AgentModelNode",
    {
        "id": str,
        "type": Literal["Model"],
        "adapter": str,
        "in": AgentPortType,
        "out": AgentPortType,
    },
)
AgentStrategyNode = TypedDict(
    "AgentStrategyNode",
    {
        "id": str,
        "type": Literal["Strategy"],
        "adapter": str,
        "in": AgentPortType,
        "out": Literal["Signal"],
    },
)
AgentOrderNode = TypedDict(
    "AgentOrderNode",
    {"id": str, "type": Literal["Order"], "in": Literal["Signal"], "mode": AgentMode},
)
AgentNode: TypeAlias = Union[AgentDataNode, AgentModelNode, AgentStrategyNode, AgentOrderNode]


class AgentMarketRef(TypedDict):
    venue: str
    marketId: str


class AgentClusterTarget(TypedDict):
    kind: Literal["cluster"]
    clusterId: str


class AgentOutcomeTarget(TypedDict):
    kind: Literal["outcome"]
    venue: str
    marketId: str
    outcomeId: str


class AgentWatchlistTarget(TypedDict):
    """At most 25 markets."""

    kind: Literal["watchlist"]
    markets: list[AgentMarketRef]


class AgentSeriesTarget(TypedDict):
    kind: Literal["series"]
    venue: str
    seriesId: str
    intervalSeconds: int
    outcomeRole: Literal["yes", "no", "up", "down"]


AgentTarget: TypeAlias = Union[
    AgentClusterTarget, AgentOutcomeTarget, AgentWatchlistTarget, AgentSeriesTarget
]


class StrategyDefinition(TypedDict):
    schemaVersion: Literal[1]
    #: Template key with its version, for example ``cluster-scanner@1``.
    template: str
    nodes: list[AgentNode]
    #: ``[from, to]`` node id pairs.
    edges: list[list[str]]
    params: dict[str, Union[int, float, str]]
    #: 1 to 4 venue slugs.
    venues: list[str]
    #: 1 to 8 targets.
    targets: list[AgentTarget]
    #: Always empty: no strategy holds a permission.
    permissionRefs: list[Any]


class AgentValidationIssue(TypedDict):
    code: str
    path: str
    message: str
    severity: Literal["error", "warning"]


# -- Catalog and revisions -----------------------------------------------------


class AgentOwner(TypedDict):
    kind: Literal["predictefy", "me"]


class AgentTemplateOwner(TypedDict):
    kind: Literal["predictefy"]


class AgentForkedFrom(TypedDict):
    strategyId: str
    revision: int
    #: ``None`` when you cannot read the source strategy.
    name: Optional[str]


class AgentRevisionSummary(TypedDict):
    strategyId: str
    revision: int
    parentRevision: Optional[int]
    definitionHash: str
    source: AgentRevisionSource
    proposalId: Optional[str]
    message: Optional[str]
    createdAt: str


class AgentRevisionValidation(TypedDict):
    status: Literal["valid"]
    validatorVersion: str
    registryVersion: str
    warnings: list[AgentValidationIssue]


class AgentRevision(AgentRevisionSummary):
    schemaVersion: Literal[1]
    definition: StrategyDefinition
    validation: AgentRevisionValidation


class _StrategyFacts(TypedDict):
    id: str
    name: str
    description: str
    templateKey: str
    type: AgentStrategyType
    venues: list[str]
    mode: AgentMode
    headRevision: int
    starCount: int
    forkCount: int
    createdAt: str
    updatedAt: str


class StrategySummary(_StrategyFacts):
    slug: Optional[str]
    kind: Literal["template", "user"]
    visibility: Literal["public", "private"]
    owner: AgentOwner
    starred: bool
    orgId: Optional[str]
    forkedFrom: Optional[AgentForkedFrom]


class TemplateDocsSection(TypedDict):
    id: str
    title: str
    body: str


class TemplateFaq(TypedDict):
    question: str
    answer: str


class TemplateAuthor(TypedDict):
    name: str


class TemplateChange(TypedDict):
    revision: int
    date: str
    summary: str


class TemplateDocs(TypedDict):
    sections: list[TemplateDocsSection]
    faqs: list[TemplateFaq]
    relatedSlugs: list[str]
    author: TemplateAuthor
    changelog: list[TemplateChange]


class StrategyDetail(StrategySummary):
    head: AgentRevision
    requirements: list[str]
    allowedModes: list[AgentMode]
    #: Set for templates, ``None`` for your own strategy.
    docs: Optional[TemplateDocs]


class PublicTemplateSummary(_StrategyFacts):
    """A template as a signed-out visitor sees it, with no caller-specific field."""

    slug: str
    kind: Literal["template"]
    visibility: Literal["public"]
    owner: AgentTemplateOwner
    inputCount: int


class PublicTemplateDetail(PublicTemplateSummary):
    head: AgentRevision
    requirements: list[str]
    allowedModes: list[AgentMode]
    docs: TemplateDocs


AgentNodeSpec = TypedDict(
    "AgentNodeSpec",
    {
        "type": str,
        "adapter": str,
        "in": Optional[AgentPortType],
        "out": Optional[AgentPortType],
    },
)


class _RequiredAgentParamSpec(TypedDict):
    key: str
    label: str
    unit: AgentParamUnit
    category: AgentParamCategory
    tier: Literal["basic", "advanced"]
    default: Union[int, float]


class AgentParamSpec(_RequiredAgentParamSpec, total=False):
    min: Union[int, float]
    max: Union[int, float]
    enum: list[Union[int, float]]


class AgentTopology(TypedDict):
    nodes: list[str]
    edges: list[list[str]]


class AgentTemplateSpec(TypedDict):
    key: str
    slug: str
    allowedModes: list[AgentMode]
    topology: AgentTopology
    params: list[AgentParamSpec]


class AgentVenueSpec(TypedDict):
    slug: str
    capabilities: list[str]
    feeEvidence: Literal["verified", "estimated", "unverified"]


class AgentPlanLimits(TypedDict):
    maxStrategies: int
    maxActiveRuns: int
    maxRunningBacktests: int
    maxQueuedBacktests: int
    maxHistoryDays: int


class AgentPlans(TypedDict):
    free: AgentPlanLimits
    advanced: AgentPlanLimits
    pro: AgentPlanLimits
    enterprise: AgentPlanLimits


class AgentLimits(TypedDict):
    maxTargets: int
    maxRevisionsPerStrategy: int
    byPlan: AgentPlans


class AgentSchemaRegistry(TypedDict):
    schemaVersion: Literal[1]
    registryVersion: str
    nodes: list[AgentNodeSpec]
    templates: list[AgentTemplateSpec]
    venues: list[AgentVenueSpec]
    limits: AgentLimits


# -- Backtests -----------------------------------------------------------------


class BacktestWindow(TypedDict):
    since: str
    until: str


class BacktestConfig(TypedDict):
    initialCashCents: int
    participationCap: float
    stalenessMs: int
    latencyMs: Literal[0]


class BacktestSummary(TypedDict):
    realizedPnlMicros: int
    unrealizedPnlMicros: int
    feesMicros: int
    returnBps: Optional[int]
    maxDrawdownMicros: int
    maxDrawdownBps: Optional[int]
    fillCount: int
    orderCount: int
    alertCount: int
    riskDenialCount: int
    exposurePeakMicros: int
    settledContracts: float
    unsettledContracts: float
    coveragePct: float
    depthSource: dict[str, Literal["l2_events", "tob_single_level"]]


class _RequiredBacktestGapWindow(TypedDict):
    venue: str
    outcomeId: str
    start: str
    end: str
    source: Literal["book_gap_event", "capture_gap", "no_coverage", "page_error"]


class BacktestGapWindow(_RequiredBacktestGapWindow, total=False):
    #: Names the instrument together with ``outcomeId``. Older backtests do not have it.
    marketId: str


class BacktestError(TypedDict):
    code: str
    message: str


class _RequiredAgentBacktest(TypedDict):
    id: str
    strategyId: str
    revision: int
    definitionHash: str
    status: BacktestStatus
    window: BacktestWindow
    config: BacktestConfig
    seed: int
    configHash: str
    dataHash: Optional[str]
    #: The summary, series and trades of one backtest carry the same hash.
    resultHash: Optional[str]
    engineVersion: str
    fillModelVersion: str
    feeScheduleHash: str
    assumptions: list[str]
    summary: Optional[BacktestSummary]
    gapCount: Optional[int]
    gapWindows: Optional[list[BacktestGapWindow]]
    gapWindowsTruncated: bool
    error: Optional[BacktestError]
    createdAt: str
    startedAt: Optional[str]
    endedAt: Optional[str]


class AgentBacktest(_RequiredAgentBacktest, total=False):
    #: From 0 to 100. ``None`` until a worker reports progress. Older API answers do not have it.
    progressPct: Optional[float]
    #: The recorded market time that the replay has reached. ``None`` or absent like ``progressPct``.
    processedThroughTs: Optional[str]


class AgentSeriesPoint(TypedDict):
    t: str
    equityMicros: int
    cashMicros: int
    realizedPnlMicros: int
    unrealizedPnlMicros: int
    exposureMicros: int


class AgentRangeSummary(TypedDict):
    startEquityMicros: int
    endEquityMicros: int
    changeMicros: int
    changeBps: Optional[int]


class AgentTrade(TypedDict):
    """One simulated fill, in a backtest or a hosted paper run."""

    seq: int
    orderId: Optional[str]
    eventTs: str
    venue: str
    marketId: str
    outcomeId: str
    nodeId: str
    leg: str
    side: AgentOrderSide
    priceMicros: int
    sizeMicros: int
    feeMicros: int
    feeModel: Literal["verified", "per_market"]
    feeEvidence: Literal["verified", "estimated"]
    liquidity: Literal["maker", "taker"]
    rule: Literal["marketable_walk", "resting_cross", "settlement"]
    bookTs: str
    realizedPnlMicros: Optional[int]


# -- Readiness, runs and the kill switch ---------------------------------------


class ReadinessCheck(TypedDict):
    code: ReadinessCheckCode
    passed: bool
    detail: str


class AgentReadiness(TypedDict):
    """Lasts 15 minutes and starts one run."""

    id: str
    passed: bool
    expiresAt: str
    killEpoch: int
    definitionHash: str
    checks: list[ReadinessCheck]


class AgentRunSummary(TypedDict):
    asOfSeq: int
    cashMicros: int
    realizedPnlMicros: int
    #: ``None`` while the price of any open position is unknown.
    unrealizedPnlMicros: Optional[int]
    feesMicros: int
    exposureMicros: int
    openOrders: int
    fillCount: int
    alertCount: int
    riskDenialCount: int
    gapCount: int
    unpairedExposureMicros: int
    lastInputAt: Optional[str]


class AgentRun(TypedDict):
    id: str
    strategyId: str
    revision: int
    definitionHash: str
    mode: AgentMode
    status: RunStatus
    statusReason: Optional[str]
    readinessId: str
    killEpoch: int
    lastSeq: int
    assumptions: list[str]
    summary: AgentRunSummary
    createdAt: str
    startedAt: Optional[str]
    endedAt: Optional[str]


class AgentDecisionPayload(TypedDict):
    action: Literal["enter", "skip", "exit", "halt"]
    reasonCode: str
    metrics: dict[str, float]


class AgentRunEvent(TypedDict):
    seq: int
    ts: str
    eventTs: Optional[str]
    kind: RunEventKind
    nodeId: Optional[str]
    leg: Optional[str]
    payload: Union[AgentDecisionPayload, dict[str, Any]]


class AgentPaperOrder(TypedDict):
    id: str
    intentKey: str
    venue: str
    marketId: str
    outcomeId: str
    side: AgentOrderSide
    priceMicros: int
    sizeMicros: int
    filledMicros: int
    status: AgentOrderStatus
    reason: Optional[str]
    createdAt: str
    updatedAt: str


class AgentPosition(TypedDict):
    venue: str
    marketId: str
    outcomeId: str
    sizeMicros: int
    avgCostMicros: int


class AgentCancelSummary(TypedDict):
    """``failed`` is ``requested - acknowledged``."""

    requested: int
    acknowledged: int
    failed: int


class AgentKillSwitch(TypedDict):
    active: bool
    epoch: int
    reason: Optional[str]
    engagedAt: Optional[str]
    clearedAt: Optional[str]
    activeRuns: int
