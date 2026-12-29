// @predictefy/mcp — guardrailed MCP server over the hosted Predictefy Unified Data API
// (launch plan D2). Read/data tools plus a guardrailed trade-tool surface (D7 — ten exec_*
// tools) that is ON by default since; MCP_ENABLE_TRADE=false is the explicit opt-out
// (CLAUDE.md hard rules 7/8/9).
export {
  cliOptions,
  createMcpServer,
  optionsFromEnv,
  VERSION,
  type PredictefyMcpOptions,
} from './server.js';
export {
  READ_ONLY_FLAG,
  READ_ONLY_EXCLUDED_ACCOUNT_TOOLS,
  assertModesCompatible,
  parseCliArgs,
  parseReadOnlyEnv,
  type CliArgs,
} from './read-only-mode.js';
export {
  PRODUCT_VENUES,
  VENUES,
  UnknownVenueError,
  assertVenue,
  type VenueInfo,
} from './venues.js';
export {
  MAX_LIST_LIMIT,
  MAX_OHLCV_LIMIT,
  MAX_OFFSET,
  MAX_RESPONSE_BYTES,
  DEFAULT_TIMEOUT_MS,
} from './guardrails.js';
export { registerTradeTools, type TradeToolDeps } from './trade-tools.js';
export { createLocalSigning, type LocalSigning, type LocalSubmitInput } from './local-signer.js';
export {
  createHttpExecClient,
  validateExecBaseUrl,
  ExecHttpError,
  type ExecClient,
  type ExecCallInput,
  type HttpExecClientOptions,
} from './exec-client.js';
export { registerAgentsLiveTools } from './agents-live-tools.js';
export { registerAgentsV2Tools } from './agents-v2-tools.js';
export {
  registerAgentsAssistantTools,
  AGENT_PARAM_UNITS,
  AGENT_STRATEGY_TYPES,
  SERIES_OUTCOME_ROLES,
  seriesTargetSchema,
  agentTargetSchema,
  assistantMessageBodySchema,
  assistantProposeToolSchema,
  assistantProposalApplySchema,
  validateSeriesTarget,
  validateAgentTarget,
  validateDefinitionTargets,
  verifyReviewedProposalForApply,
} from './agents-ta1b.js';
export type { AgentToolDeps } from './agents-contract.js';
