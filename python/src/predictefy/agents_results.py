"""Response data of each ``client.agents`` route: the ``data`` object as the API sends it."""

from __future__ import annotations

from typing import Literal, Optional, TypedDict

from .agents_types import (
    AgentBacktest,
    AgentCancelSummary,
    AgentKillSwitch,
    AgentPage,
    AgentPaperOrder,
    AgentPosition,
    AgentRangeSummary,
    AgentReadiness,
    AgentRevision,
    AgentRevisionSummary,
    AgentRun,
    AgentRunEvent,
    AgentSchemaRegistry,
    AgentSeriesPoint,
    AgentTrade,
    AgentValidationIssue,
    BacktestRange,
    BacktestWindow,
    KillFence,
    PublicTemplateDetail,
    PublicTemplateSummary,
    RunRange,
    StrategyDetail,
    StrategySummary,
)


class PublicTemplateList(TypedDict):
    templates: list[PublicTemplateSummary]
    page: AgentPage


class PublicTemplateResult(TypedDict):
    template: PublicTemplateDetail


class TemplateList(TypedDict):
    templates: list[StrategySummary]
    page: AgentPage


class TemplateResult(TypedDict):
    template: StrategyDetail


class AgentSchemaResult(TypedDict):
    schema: AgentSchemaRegistry


class StrategyList(TypedDict):
    strategies: list[StrategySummary]
    page: AgentPage


class StrategyResult(TypedDict):
    strategy: StrategyDetail


class StrategyArchived(TypedDict):
    archived: Literal[True]


class RevisionList(TypedDict):
    revisions: list[AgentRevisionSummary]
    page: AgentPage


class RevisionResult(TypedDict):
    revision: AgentRevision


class DefinitionValidation(TypedDict):
    valid: bool
    issues: list[AgentValidationIssue]
    definitionHash: Optional[str]


class StrategyStar(TypedDict):
    starred: bool
    starCount: int


class BacktestResult(TypedDict):
    backtest: AgentBacktest


class BacktestList(TypedDict):
    backtests: list[AgentBacktest]
    page: AgentPage


class BacktestTrades(TypedDict):
    backtestId: str
    resultHash: str
    trades: list[AgentTrade]
    page: AgentPage


class BacktestSeries(TypedDict):
    backtestId: str
    resultHash: str
    range: BacktestRange
    windowBounds: BacktestWindow
    points: list[AgentSeriesPoint]
    rangeSummary: AgentRangeSummary


class ReadinessResult(TypedDict):
    readiness: AgentReadiness


class RunResult(TypedDict):
    run: AgentRun


class RunList(TypedDict):
    runs: list[AgentRun]
    page: AgentPage


class RunEvents(TypedDict):
    """``lastSeq`` is the last sequence scanned: pass it as ``after_seq`` on the next call."""

    events: list[AgentRunEvent]
    lastSeq: int
    hasMore: bool


class RunOrders(TypedDict):
    orders: list[AgentPaperOrder]
    page: AgentPage


class RunFills(TypedDict):
    fills: list[AgentTrade]
    page: AgentPage


class RunPositions(TypedDict):
    runId: str
    asOfSeq: int
    positions: list[AgentPosition]


class RunSeries(TypedDict):
    runId: str
    asOfSeq: int
    range: RunRange
    windowBounds: BacktestWindow
    points: list[AgentSeriesPoint]
    rangeSummary: AgentRangeSummary


class RunHalted(TypedDict):
    run: AgentRun
    cancelSummary: AgentCancelSummary
    positionsLeftOpen: list[AgentPosition]


class RunKilled(RunHalted):
    killSwitch: AgentKillSwitch
    fence: KillFence


class KillSwitchResult(TypedDict):
    killSwitch: AgentKillSwitch


class KillSwitchEngaged(KillSwitchResult):
    haltedRuns: list[str]
    cancelSummary: AgentCancelSummary
    positionsLeftOpen: list[AgentPosition]
    fence: KillFence
