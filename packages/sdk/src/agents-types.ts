// agents-types.ts: wire types of Trading Agent Studio (`client.agents`, contract agents-v1.2).
// Every name starts with `Agent`, because types.ts already exports a different Trade, Page and
// PaperOrder. Money is integer cents in strategy params and integer micro-USD in ledgers. Sizes are
// contracts in params and micro-shares in ledgers. Times are ISO-8601 UTC strings.

/** The `page` object of every list response. */
export interface AgentPage {
  nextCursor: string | null;
  limit: number;
}

// Strategy definition.

/** 'live' is not a member: every route refuses it with LIVE_EXECUTION_DISABLED. */
export type AgentMode = 'alerts' | 'paper';

export type AgentPortType =
  | 'BookPair'
  | 'BookSet'
  | 'Book'
  | 'TradeWindow'
  | 'CostedEdge'
  | 'QuotePlan'
  | 'Digest'
  | 'Signal';

export type AgentParamCategory =
  | 'strategy'
  | 'capital'
  | 'risk'
  | 'signals'
  | 'exits'
  | 'exec'
  | 'safety';

export interface AgentStrategyDefinition {
  schemaVersion: 1;
  /** Template key with its version, for example 'cluster-scanner@1'. */
  template: string;
  nodes: Array<
    | { id: string; type: 'Data'; adapter: string; out: AgentPortType }
    | { id: string; type: 'Model'; adapter: string; in: AgentPortType; out: AgentPortType }
    | { id: string; type: 'Strategy'; adapter: string; in: AgentPortType; out: 'Signal' }
    | { id: string; type: 'Order'; in: 'Signal'; mode: AgentMode }
  >;
  edges: Array<[from: string, to: string]>;
  params: Record<string, number | string>;
  /** 1 to 4 venue slugs. */
  venues: string[];
  /** 1 to 8 targets. */
  targets: AgentTarget[];
  /** Always empty: no strategy holds a permission. */
  permissionRefs: [];
}

export interface AgentSeriesTarget {
  kind: 'series';
  venue: string;
  seriesId: string;
  intervalSeconds: number;
  outcomeRole: 'yes' | 'no' | 'up' | 'down';
}

export type AgentTarget =
  | { kind: 'cluster'; clusterId: string }
  | { kind: 'outcome'; venue: string; marketId: string; outcomeId: string }
  | AgentSeriesTarget
  /** At most 25 markets. */
  | { kind: 'watchlist'; markets: Array<{ venue: string; marketId: string }> };

export interface AgentValidationIssue {
  code: string;
  path: string;
  message: string;
  severity: 'error' | 'warning';
}

// Catalog, versions and forks.

export type AgentStrategyType = 'scanner' | 'alert' | 'maker' | 'research' | 'directional';
export type AgentParamUnit = 'cents' | 'contracts' | 'ms' | 'minutes' | 'count' | 'seconds';

export interface AgentStrategySummary {
  id: string;
  slug: string | null;
  kind: 'template' | 'user';
  visibility: 'public' | 'private';
  name: string;
  description: string;
  templateKey: string;
  type: AgentStrategyType;
  venues: string[];
  mode: AgentMode;
  headRevision: number;
  starCount: number;
  forkCount: number;
  starred: boolean;
  owner: { kind: 'predictefy' } | { kind: 'me' };
  orgId: string | null;
  /** `name` is null when the caller cannot read the source strategy. */
  forkedFrom: { strategyId: string; revision: number; name: string | null } | null;
  createdAt: string;
  updatedAt: string;
}

/** The public page content of a template. */
export interface AgentTemplateDocs {
  /** Eight sections, in display order. */
  sections: Array<{ id: string; title: string; body: string }>;
  faqs: Array<{ question: string; answer: string }>;
  relatedSlugs: string[];
  author: { name: string };
  changelog: Array<{ revision: number; date: string; summary: string }>;
}

export interface AgentStrategyDetail extends AgentStrategySummary {
  head: AgentRevision;
  requirements: string[];
  allowedModes: AgentMode[];
  /** Set for templates, null for a customer's own strategy. */
  docs: AgentTemplateDocs | null;
}

/** A template as a signed-out visitor sees it: every caller-specific or tenant field is absent. */
export interface AgentPublicTemplateSummary extends Omit<
  AgentStrategySummary,
  'slug' | 'kind' | 'visibility' | 'owner' | 'starred' | 'orgId' | 'forkedFrom'
> {
  slug: string;
  kind: 'template';
  visibility: 'public';
  owner: { kind: 'predictefy' };
  /** How many params the template takes; the `sort=inputs` key. */
  inputCount: number;
}

export interface AgentPublicTemplateDetail extends AgentPublicTemplateSummary {
  head: AgentRevision;
  requirements: string[];
  allowedModes: AgentMode[];
  docs: AgentTemplateDocs;
}

export interface AgentRevisionSummary {
  strategyId: string;
  revision: number;
  parentRevision: number | null;
  definitionHash: string;
  source: 'template_seed' | 'fork' | 'manual' | 'assistant' | 'restore' | 'migration';
  proposalId: string | null;
  message: string | null;
  createdAt: string;
}

export interface AgentRevision extends AgentRevisionSummary {
  schemaVersion: 1;
  definition: AgentStrategyDefinition;
  validation: {
    status: 'valid';
    validatorVersion: string;
    registryVersion: string;
    warnings: AgentValidationIssue[];
  };
}

/** The quotas of one plan. The server owns the values, so read them from `getSchema()`. */
export interface AgentPlanLimits {
  maxStrategies: number;
  maxActiveRuns: number;
  maxRunningBacktests: number;
  maxQueuedBacktests: number;
  maxHistoryDays: number;
}

export interface AgentSchemaRegistry {
  schemaVersion: 1;
  registryVersion: string;
  nodes: Array<{
    type: string;
    adapter: string;
    in: AgentPortType | null;
    out: AgentPortType | null;
  }>;
  templates: Array<{
    key: string;
    slug: string;
    allowedModes: AgentMode[];
    topology: { nodes: string[]; edges: [string, string][] };
    params: Array<{
      key: string;
      label: string;
      unit: AgentParamUnit;
      category: AgentParamCategory;
      tier: 'basic' | 'advanced';
      min?: number;
      max?: number;
      enum?: number[];
      default: number;
    }>;
  }>;
  venues: Array<{
    slug: string;
    capabilities: string[];
    feeEvidence: 'verified' | 'estimated' | 'unverified';
  }>;
  limits: {
    maxTargets: 8;
    maxRevisionsPerStrategy: 500;
    byPlan: Record<'free' | 'advanced' | 'pro' | 'enterprise', AgentPlanLimits>;
  };
}

// Backtests.

export interface AgentBacktest {
  id: string;
  strategyId: string;
  revision: number;
  definitionHash: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'canceled';
  window: { since: string; until: string };
  config: { initialCashCents: number; participationCap: number; stalenessMs: number; latencyMs: 0 };
  seed: number;
  configHash: string;
  dataHash: string | null;
  /** The same hash appears on the summary, series and trades of one backtest. */
  resultHash: string | null;
  engineVersion: string;
  fillModelVersion: string;
  feeScheduleHash: string;
  /** For example 'no_queue_position' or 'tob_single_level:<venue>'. */
  assumptions: string[];
  summary: AgentBacktestSummary | null;
  gapCount: number | null;
  gapWindows: AgentGapWindow[] | null;
  gapWindowsTruncated: boolean;
  error: { code: string; message: string } | null;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  /** From 0 to 100. Null until a worker reports progress. Older API answers do not have it. */
  progressPct?: number | null;
  /** The recorded market time that the replay has reached. Null or absent like `progressPct`. */
  processedThroughTs?: string | null;
}

export interface AgentBacktestSummary {
  realizedPnlMicros: number;
  unrealizedPnlMicros: number;
  feesMicros: number;
  returnBps: number | null;
  maxDrawdownMicros: number;
  maxDrawdownBps: number | null;
  fillCount: number;
  orderCount: number;
  alertCount: number;
  riskDenialCount: number;
  exposurePeakMicros: number;
  settledContracts: number;
  unsettledContracts: number;
  coveragePct: number;
  depthSource: Record<string, 'l2_events' | 'tob_single_level'>;
}

export interface AgentGapWindow {
  venue: string;
  /** Names the instrument together with `outcomeId`. Older backtests do not have it. */
  marketId?: string;
  outcomeId: string;
  start: string;
  end: string;
  source: 'book_gap_event' | 'capture_gap' | 'no_coverage' | 'page_error';
}

export interface AgentSeriesPoint {
  t: string;
  equityMicros: number;
  cashMicros: number;
  realizedPnlMicros: number;
  unrealizedPnlMicros: number;
  exposureMicros: number;
}

export interface AgentRangeSummary {
  startEquityMicros: number;
  endEquityMicros: number;
  changeMicros: number;
  changeBps: number | null;
}

/** One simulated fill, in a backtest or a hosted paper run. */
export interface AgentTrade {
  seq: number;
  orderId: string | null;
  eventTs: string;
  venue: string;
  marketId: string;
  outcomeId: string;
  nodeId: string;
  leg: string;
  side: 'buy' | 'sell';
  priceMicros: number;
  sizeMicros: number;
  feeMicros: number;
  feeModel: 'verified' | 'per_market';
  feeEvidence: 'verified' | 'estimated';
  liquidity: 'maker' | 'taker';
  rule: 'marketable_walk' | 'resting_cross' | 'settlement';
  bookTs: string;
  realizedPnlMicros: number | null;
}

// AgentReadiness, hosted runs and the kill switch.

/** `failed` is `requested - acknowledged`. */
export interface AgentCancelSummary {
  /** Open and partially filled paper orders that the stop targeted. */
  requested: number;
  /** Orders that the server confirmed as canceled. */
  acknowledged: number;
  failed: number;
}

export type AgentDecisionPayload = {
  action: 'enter' | 'skip' | 'exit' | 'halt';
  reasonCode: string;
  metrics: Record<string, number>;
};

export interface AgentReadiness {
  id: string;
  passed: boolean;
  expiresAt: string;
  killEpoch: number;
  definitionHash: string;
  checks: Array<{
    code:
      | 'REVISION_VALID'
      | 'KILL_SWITCH_CLEAR'
      | 'TARGETS_OPEN'
      | 'BOOKS_FRESH'
      | 'FEES_VERIFIED'
      | 'VENUE_CAPABLE'
      | 'PLAN_ENTITLED'
      | 'LIMITS_SET'
      | 'PAYOUT_COMPATIBLE';
    passed: boolean;
    detail: string;
  }>;
}

/**
 * Status of a live run. `flattening` means that a Stop-and-Flatten request is selling its positions.
 * It is separate from `AgentRun` because the `/v1/agents` specification does not have this status.
 */
export type LiveRunStatus = AgentRun['status'] | 'flattening';

export interface AgentRun {
  id: string;
  strategyId: string;
  revision: number;
  definitionHash: string;
  mode: AgentMode;
  status: 'starting' | 'running' | 'quarantined' | 'halted' | 'killed' | 'completed' | 'failed';
  statusReason: string | null;
  readinessId: string;
  killEpoch: number;
  lastSeq: number;
  assumptions: string[];
  summary: AgentRunSummary;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
}

export interface AgentRunSummary {
  /** The event sequence number this summary reflects; series and positions carry the same one. */
  asOfSeq: number;
  cashMicros: number;
  realizedPnlMicros: number;
  unrealizedPnlMicros: number | null;
  feesMicros: number;
  exposureMicros: number;
  openOrders: number;
  fillCount: number;
  alertCount: number;
  riskDenialCount: number;
  gapCount: number;
  unpairedExposureMicros: number;
  lastInputAt: string | null;
}

export interface AgentRunEvent {
  seq: number;
  ts: string;
  eventTs: string | null;
  kind:
    | 'run_started'
    | 'input_gap'
    | 'decision'
    | 'signal'
    | 'alert'
    | 'risk_denial'
    | 'order_placed'
    | 'order_canceled'
    | 'fill'
    | 'pair_frozen'
    | 'quarantined'
    | 'settlement'
    | 'halted'
    | 'killed'
    | 'completed'
    | 'failed';
  nodeId: string | null;
  leg: string | null;
  payload: AgentDecisionPayload | Record<string, unknown>;
}

export interface AgentPaperOrder {
  id: string;
  intentKey: string;
  venue: string;
  marketId: string;
  outcomeId: string;
  side: 'buy' | 'sell';
  priceMicros: number;
  sizeMicros: number;
  filledMicros: number;
  status: 'open' | 'partially_filled' | 'filled' | 'canceled' | 'rejected';
  reason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AgentPosition {
  venue: string;
  marketId: string;
  outcomeId: string;
  sizeMicros: number;
  avgCostMicros: number;
}

export interface AgentKillSwitch {
  active: boolean;
  epoch: number;
  reason: string | null;
  engagedAt: string | null;
  clearedAt: string | null;
  activeRuns: number;
}
