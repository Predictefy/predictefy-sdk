// agents-api-types.ts: the request parameters and response bodies of the `client.agents` methods.
// The objects they carry are in agents-types.ts.
import type { LiveCaps } from './agents-live.js';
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
  AgentStrategyDetail,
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

// Live eligibility. The interface is in agents-live-portal.ts, and this declaration adds a field to it.
declare module './agents-live-portal.js' {
  interface LiveEligibility {
    /**
     * Conservative caps to offer the owner as a starting point. A live start must still send all six
     * caps. Absent when the server does not send it.
     */
    defaultCaps?: LiveCaps;
  }
}

// Preview backtest of an unsaved draft. Money is integer micro-USD and rates are basis points.

export interface PreviewBacktestRequest {
  /** The unsaved strategy definition, for example `editableDraft.currentDraft.definition` of a clone. */
  definition: object;
  /** Integer from 1 to 168. The server default is 72. */
  windowHours?: number;
  /** Percent of the window that is held out, an integer from 10 to 50. The server default is 30. */
  oosPct?: number;
  oosMode?: 'continuous';
}

export interface PreviewBacktestFill {
  fillId: string;
  tsMs: number;
  venue: string;
  marketId: string;
  outcomeId: string;
  side: 'buy' | 'sell';
  priceMicros: number;
  sizeMicros: number;
  feeMicros: number;
  realizedPnlMicros: number | null;
  feeEvidence?: 'verified' | 'estimated';
  liquidity?: 'maker' | 'taker';
}

export interface PreviewBacktestMetrics {
  netPnlMicros: number;
  /** Null when the replay never reached this part of the window. */
  returnBps: number | null;
  /** Null when no position closed. */
  winRateBps: number | null;
  maxDrawdownBps: number | null;
  totalFeesMicros: number;
  tradeCount: number;
}

export interface PreviewBacktestSplitMetrics extends PreviewBacktestMetrics {
  sampleFills?: PreviewBacktestFill[];
}

/** Metrics of the whole window, with the settings that produced them. */
export interface PreviewBacktestSummary extends PreviewBacktestMetrics {
  schemaVersion?: number;
  definitionHash?: string;
  engineVersion?: string;
  window?: { startMs: number; endMs: number };
  oosPct?: number;
  initialCashMicros?: number;
  /** Null when the replay reached the end of the window. */
  truncationReason?: string | null;
  /** True when a stale price affected equity, so returns and drawdowns are less certain. */
  marksCarried?: boolean;
}

export interface PreviewBacktestResponse {
  previewId: string;
  oosMode: 'continuous';
  /** The held-out part starts at this time. */
  splitTsMs: number;
  /** Null when the replay stopped before its first step. */
  processedThroughTsMs: number | null;
  /** True when the replay stopped early, so the metrics cover only a part of the window. */
  truncated: boolean;
  warmupTruncated: boolean;
  coveragePctBps: number;
  gapCount: number;
  /** Orders that a risk rule refused, by reason. */
  denialCounts: Record<string, number>;
  resultHash: string;
  summary: PreviewBacktestSummary;
  inSample: PreviewBacktestSplitMetrics;
  outOfSample: PreviewBacktestSplitMetrics;
  equityCurve: Array<{ tsMs: number; equityMicros: number }>;
  sampleFills: PreviewBacktestFill[];
}

// Clone of a public template.

export interface ClonePublicTemplateOptions extends Partial<AgentIdempotencyParams> {
  /** Name of the copy. The default is the name of the template. */
  name?: string;
}

export interface ClonePublicTemplateResponse {
  /** The saved private copy, owned by the caller. */
  strategy: AgentStrategyDetail;
  editableDraft: {
    callerAccountId: string;
    name: string;
    description: string;
    definitionHash: string;
    /** Send this as `currentDraft` of an assistant message. */
    currentDraft: { templateSlug?: string; definition: Record<string, unknown> };
    provenance: {
      clonedFromSlug: string | null;
      clonedFromRevision: number;
      sourceKind: 'public_template' | 'shared_snapshot';
    };
  };
}

// Multi-turn assistant chat.

/** Continue an unsaved draft of a new agent. Send one of the two fields, not both. */
export interface AgentAssistantDraftParams {
  /** The unsaved draft as a JSON object: `{ templateSlug?, definition?, ... }`. */
  currentDraft?: unknown;
  /** UUID of an earlier proposal of the same caller. */
  proposalId?: string;
}

/** One fill of an assistant preview, with its settlement and later prices when they are known. */
export interface AgentPreviewBacktestFill {
  seq: number;
  eventTs: string;
  venue: string;
  marketId: string;
  outcomeId: string;
  side: 'buy' | 'sell';
  priceMicros: number;
  sizeMicros: number;
  feeMicros: number;
  realizedPnlMicros: number | null;
  marketTitle?: string | null;
  reason?: string | null;
  settlementStatus?: 'settled' | 'void' | 'open' | 'pending' | null;
  settlementPriceMicros?: number | null;
  markout5mPriceMicros?: number | null;
  markout1hPriceMicros?: number | null;
  markout5mBps?: number | null;
  markout1hBps?: number | null;
  closePriceMicros?: number | null;
}

/** The preview that the assistant attaches. It is smaller than `PreviewBacktestResponse`. */
export interface AgentPreviewBacktestResponse {
  previewId: string;
  oosMode: 'continuous';
  windowHours: number;
  /** The held-out part starts at this time. Null when the server does not know it. */
  splitTsMs: number | null;
  inSample: PreviewBacktestMetrics;
  outOfSample: PreviewBacktestMetrics;
  totalFeesMicros: number;
  coveragePctBps: number;
  /** True when the replay stopped early or the server shortened `sampleFills`. */
  truncated: boolean;
  sampleFills: AgentPreviewBacktestFill[];
}

/** Outcome of the automatic preview. `preview` is null unless `status` is `attached`. */
export interface AgentAutoPreviewOutcome {
  status: 'attached' | 'skipped' | 'invalid_draft' | 'budget_exhausted' | 'failed';
  /** Why no preview is attached. */
  reason?: string | null;
  preview: AgentPreviewBacktestResponse | null;
}

export interface AgentAssistantReplyExtras {
  /** Short follow-up messages that the user can send next. */
  suggestedPrompts?: string[];
  /** What happened to the preview backtest that the server runs for this draft. */
  autoPreview?: AgentAutoPreviewOutcome;
}
