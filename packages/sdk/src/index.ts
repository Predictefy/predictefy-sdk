// @predictefy/sdk — thin typed client for the Predictefy unified prediction-market API.
export {
  Predictefy,
  ExchangeClient,
  AuthClient,
  BetClient,
  BillingClient,
  ExecClient,
  FeedsClient,
  PaperClient,
  WebhooksClient,
  DEFAULT_BASE_URL,
  DEFAULT_STREAM_URL,
  PREDICTEFY_EXEC_BASE_URL,
  type PredictefyOptions,
  type RouterClient,
} from './client.js';
export {
  PredictefyError,
  ValidationError,
  UnauthorizedError,
  InsufficientCreditsError,
  NotFoundError,
  NotSupportedError,
  RateLimitedError,
  PlatformUnavailableError,
  NetworkError,
  DirectExecutionOutcomeUnknownError,
  FundingUnavailableError,
  HyperliquidFundingReconciliationError,
  HyperliquidFundingTimeoutError,
  WalletApprovalRequiredError,
  type WalletApprovalRequiredErrorInit,
  type WalletApprovalTarget,
} from './errors.js';
export type { SuccessEnvelope } from './http.js';
// History replay (GET /v1/history/replay) — the NDJSON tape, page by page.
export {
  historyReplay,
  historyReplayPages,
  REPLAY_MAX_PAGE_ROWS,
  type HistoryReplayPage,
  type HistoryReplayParams,
  type HistoryReplayTransport,
  type ReplayCandleRow,
  type ReplayCursorLine,
  type ReplayKind,
  type ReplayResolution,
  type ReplayRow,
  type ReplayRowFor,
  type ReplayTimestamp,
  type ReplayTobRow,
  type ReplayTradeRow,
} from './history-replay.js';
// The pure A6 filter predicate: filter rows you already hold, with no network call.
export * from './market-filter.js';
export * from './types.js';
// WHY (2026-09-23, L12): Sports wire types are part of the public SDK contract.
export * from './sports.js';
// Board #79/#80: PM scanner wire types for the six /v1/pm-scanner/* feeds.
export * from './pm-scanner.js';
// Board #81: Phase 3 neg-risk, logical, opposing-bids feeds and the futures-hedge calculator.
export * from './pm-scanner-phase3.js';
export * from './volume-observations.js';
export * from './volume-reporter.js';
export * from './account/index.js';
export * from './funding/index.js';
export * from './venue-accounts/index.js';
export * from './direct/index.js';
export * from './signers.js';
export { Predictefy as default } from './client.js';
