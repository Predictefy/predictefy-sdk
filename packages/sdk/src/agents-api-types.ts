// agents-api-types.ts: the request parameters and response bodies of the `client.agents` methods.
// The objects they carry are in agents-types.ts.
import type {
  AgentCancelSummary,
  AgentKillSwitch,
  AgentMode,
  AgentPage,
  AgentPaperOrder,
  AgentPosition,
  AgentRangeSummary,
  AgentRun,
  AgentRunEvent,
  AgentSeriesPoint,
  AgentStrategyDefinition,
  AgentStrategySummary,
  AgentTrade,
  AgentValidationIssue,
} from './agents-types.js';

// Request parameters.

/** The key is never generated for you: reuse the SAME key when you retry the same request. */
export interface AgentIdempotencyParams {
  /**
   * Sent unchanged as the `Idempotency-Key` header. The key must have 1 to 200 visible printable
   * ASCII characters with no whitespace or commas. A key that is exactly `null` or `undefined`, in
   * any letter case, is refused. A key that breaks a rule throws `ValidationError` before the request.
   * The API keeps a key for 24 hours. After that, the same key runs the action again.
   */
  idempotencyKey: string;
}

export interface AgentListParams {
  /** 1 to 100. The server default is 25. */
  limit?: number;
  /** `page.nextCursor` of the previous page. */
  cursor?: string;
}

export interface AgentTemplateListParams extends AgentListParams {
  q?: string;
  venue?: string;
  type?: AgentStrategySummary['type'];
  sort?: 'name' | 'inputs';
}

export interface AgentStrategyListParams extends AgentListParams {
  scope?: 'mine' | 'starred';
}

export interface AgentForkStrategyParams extends AgentIdempotencyParams {
  /** The source revision to copy. The default is its newest one. */
  revision?: number;
  name?: string;
  orgId?: string;
}

export interface AgentUpdateStrategyParams {
  name?: string;
  description?: string;
}

/** Save a new definition, or restore an earlier revision of the same strategy. */
export type AgentCreateRevisionParams = AgentIdempotencyParams & {
  /** Must equal the current `headRevision`, else 409 REVISION_CONFLICT. */
  parentRevision: number;
  message?: string;
} & (
    | { definition: AgentStrategyDefinition; restoredFromRevision?: never }
    | { restoredFromRevision: number; definition?: never }
  );

export interface AgentCreateBacktestParams extends AgentIdempotencyParams {
  revision: number;
  window: { since: string; until: string };
  initialCashCents?: number;
  seed?: number;
}

export interface AgentBacktestListParams extends AgentListParams {
  revision?: number;
}

export interface AgentBacktestSeriesParams {
  range?: '24h' | '7d' | '30d' | '90d' | '180d' | 'all';
  /** 50 to 2000. The server default is 500. */
  maxPoints?: number;
}

export interface AgentReadinessParams extends AgentIdempotencyParams {
  strategyId: string;
  revision: number;
  mode: AgentMode;
}

export interface AgentStartRunParams extends AgentIdempotencyParams {
  revision: number;
  mode: AgentMode;
  /** `readiness.id` of a passed check. It works once and for 15 minutes. */
  readinessId: string;
  initialCashCents?: number;
  confirm: true;
}

export interface AgentRunListParams extends AgentListParams {
  strategyId?: string;
  status?: AgentRun['status'];
  mode?: AgentMode;
}

export interface AgentRunEventsParams {
  /** Return events after this sequence number. The server default is 0. */
  afterSeq?: number;
  kind?: AgentRunEvent['kind'];
  /** 1 to 500. The server default is 100. */
  limit?: number;
}

export interface AgentRunOrdersParams extends AgentListParams {
  status?: AgentPaperOrder['status'];
}

export interface AgentRunSeriesParams {
  range?: '1m' | '1h' | '24h' | '7d' | 'all';
  /** 50 to 2000. */
  maxPoints?: number;
}

/** Halt or kill one run. */
export interface AgentStopRunParams extends AgentIdempotencyParams {
  confirm: true;
  /** At most 200 characters. */
  reason?: string;
}

/** Stop every run of the account, or one run. */
export type AgentEngageKillSwitchParams = AgentStopRunParams &
  ({ scope: 'account'; runId?: never } | { scope: 'run'; runId: string });

export interface AgentResetKillSwitchParams extends AgentIdempotencyParams {
  confirm: 'RESET';
}

// Response data.

export interface AgentValidationResult {
  valid: boolean;
  issues: AgentValidationIssue[];
  definitionHash: string | null;
}

export interface AgentStarResult {
  starred: boolean;
  starCount: number;
}

interface AgentSeries<Range> {
  range: Range;
  /** The first and last time that the range covers. */
  windowBounds: { since: string; until: string };
  points: AgentSeriesPoint[];
  rangeSummary: AgentRangeSummary;
}

export interface AgentBacktestSeries extends AgentSeries<
  NonNullable<AgentBacktestSeriesParams['range']>
> {
  backtestId: string;
  resultHash: string;
}

export interface AgentRunSeries extends AgentSeries<NonNullable<AgentRunSeriesParams['range']>> {
  runId: string;
  asOfSeq: number;
}

export interface AgentBacktestTrades {
  backtestId: string;
  resultHash: string;
  trades: AgentTrade[];
  page: AgentPage;
}

export interface AgentRunEvents {
  events: AgentRunEvent[];
  /** The last sequence number scanned: pass it as the next `afterSeq`. */
  lastSeq: number;
  hasMore: boolean;
}

export interface AgentRunPositions {
  runId: string;
  asOfSeq: number;
  positions: AgentPosition[];
}

export interface AgentHaltResult {
  run: AgentRun;
  cancelSummary: AgentCancelSummary;
  positionsLeftOpen: AgentPosition[];
}

/** Where the stop is recorded when the call returns. */
export type AgentKillFence = 'postgres_only';

export interface AgentKillResult extends AgentHaltResult {
  killSwitch: AgentKillSwitch;
  fence: AgentKillFence;
}

export interface AgentEngageKillSwitchResult {
  killSwitch: AgentKillSwitch;
  haltedRuns: string[];
  cancelSummary: AgentCancelSummary;
  positionsLeftOpen: AgentPosition[];
  fence: AgentKillFence;
}
