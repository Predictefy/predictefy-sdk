// Pure TA1B boundary validators and human formatters for Trading Agent Studio CLI commands.
// Supports open-prompt assistant requests (newAgent: {} without requiring templateSlug),
// kind: 'series' rolling market targets, directional strategy types, and seconds parameter units.
import { MAX_REVISION, uuid } from './agents-args.js';
import { formatAutoPreview } from './agents-auto-preview.js';
import { record, table, type Fields } from './agents-contract.js';
import { formatHuman, formatTable } from './output.js';

export type AgentStrategyType = 'scanner' | 'alert' | 'maker' | 'research' | 'directional';
export type AgentParamUnit = 'cents' | 'contracts' | 'ms' | 'seconds' | 'minutes' | 'count';
export type SeriesOutcomeRole = 'up' | 'down' | 'yes' | 'no';

export const AGENT_STRATEGY_TYPES: readonly AgentStrategyType[] = [
  'scanner',
  'alert',
  'maker',
  'research',
  'directional',
];

export const AGENT_PARAM_UNITS: readonly AgentParamUnit[] = [
  'cents',
  'contracts',
  'ms',
  'seconds',
  'minutes',
  'count',
];

export const SERIES_OUTCOME_ROLES: readonly SeriesOutcomeRole[] = ['up', 'down', 'yes', 'no'];

export const MIN_SERIES_INTERVAL_SECONDS = 60;
export const MAX_SERIES_INTERVAL_SECONDS = 2_678_400;
export const MAX_SERIES_ID_LENGTH = 120;
export const MAX_TARGETS = 8;
export const MAX_WATCHLIST_MARKETS = 25;
export const MAX_ASSISTANT_MESSAGE_LENGTH = 2_000;
export const MAX_ASSISTANT_HISTORY_TURNS = 10;
export const MAX_ASSISTANT_HISTORY_CHARS = 4_000;
export const MAX_TEMPLATE_SLUG_LENGTH = 100;

export interface AgentClusterTarget {
  kind: 'cluster';
  clusterId: string;
}

export interface AgentOutcomeTarget {
  kind: 'outcome';
  venue: string;
  marketId: string;
  outcomeId: string;
}

export interface AgentWatchlistTarget {
  kind: 'watchlist';
  markets: Array<{ venue: string; marketId: string }>;
}

export interface AgentSeriesTarget {
  kind: 'series';
  venue: string;
  seriesId: string;
  intervalSeconds: number;
  outcomeRole: SeriesOutcomeRole;
}

export type AgentTargetInput =
  | AgentClusterTarget
  | AgentOutcomeTarget
  | AgentWatchlistTarget
  | AgentSeriesTarget;

export interface AssistantHistoryTurn {
  role: 'user' | 'assistant';
  text: string;
}

export type AssistantMessageRequest =
  | {
      newAgent: { templateSlug?: string };
      message: string;
      history?: AssistantHistoryTurn[];
    }
  | {
      strategyId: string;
      baseRevision: number;
      message: string;
      history?: AssistantHistoryTurn[];
    };

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };

const VENUE_SLUG = /^[a-z0-9_]{1,40}$/;
const TEMPLATE_SLUG = /^[^\s\p{Cc}]{1,100}$/u;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function hasOnlyKeys(obj: Fields, allowed: readonly string[]): boolean {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(key) || !allowedSet.has(key)) return false;
  }
  return true;
}

function isSafeNonBlankId(value: unknown, maxLength: number): value is string {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value !== value.trim()) return false;
  if (Array.from(value).length > maxLength) return false;
  return !/\p{Cc}/u.test(value);
}

function isVenueSlug(value: unknown): value is string {
  return typeof value === 'string' && VENUE_SLUG.test(value);
}

function isSeriesOutcomeRole(value: unknown): value is SeriesOutcomeRole {
  return value === 'up' || value === 'down' || value === 'yes' || value === 'no';
}

function isDenseArray(value: unknown): value is unknown[] {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i += 1) {
    if (!Object.hasOwn(value, i)) return false;
  }
  return true;
}

/** Strict boundary parser for TA1B rolling series market targets. */
export function validateSeriesTarget(value: unknown): ValidationResult<AgentSeriesTarget> {
  if (!record(value)) {
    return { ok: false, error: 'series target must be an object' };
  }
  if (!hasOnlyKeys(value, ['kind', 'venue', 'seriesId', 'intervalSeconds', 'outcomeRole'])) {
    return { ok: false, error: 'series target contains unrecognized or unsafe fields' };
  }
  if (value.kind !== 'series') {
    return { ok: false, error: 'series target kind must be "series"' };
  }
  if (!isVenueSlug(value.venue)) {
    return { ok: false, error: 'series target venue must be a valid lowercase venue slug' };
  }
  if (!isSafeNonBlankId(value.seriesId, MAX_SERIES_ID_LENGTH)) {
    return {
      ok: false,
      error: `series target seriesId must be 1 to ${MAX_SERIES_ID_LENGTH} non-control characters without padding`,
    };
  }
  const interval = value.intervalSeconds;
  if (
    typeof interval !== 'number' ||
    !Number.isSafeInteger(interval) ||
    interval < MIN_SERIES_INTERVAL_SECONDS ||
    interval > MAX_SERIES_INTERVAL_SECONDS
  ) {
    return {
      ok: false,
      error: `series target intervalSeconds must be an integer from ${MIN_SERIES_INTERVAL_SECONDS} to ${MAX_SERIES_INTERVAL_SECONDS}`,
    };
  }
  if (!isSeriesOutcomeRole(value.outcomeRole)) {
    return {
      ok: false,
      error: `series target outcomeRole must be one of ${SERIES_OUTCOME_ROLES.join(', ')}`,
    };
  }
  return {
    ok: true,
    value: {
      kind: 'series',
      venue: value.venue,
      seriesId: value.seriesId,
      intervalSeconds: interval,
      outcomeRole: value.outcomeRole,
    },
  };
}

/** Strict boundary parser for all supported Trading Agent target kinds (cluster, outcome, watchlist, series). */
export function validateAgentTarget(value: unknown): ValidationResult<AgentTargetInput> {
  if (!record(value) || typeof value.kind !== 'string') {
    return { ok: false, error: 'target must be an object with a valid kind' };
  }
  if (value.kind === 'series') {
    return validateSeriesTarget(value);
  }
  if (value.kind === 'cluster') {
    if (!hasOnlyKeys(value, ['kind', 'clusterId'])) {
      return { ok: false, error: 'cluster target contains unrecognized fields' };
    }
    if (!isSafeNonBlankId(value.clusterId, MAX_SERIES_ID_LENGTH)) {
      return { ok: false, error: 'cluster target clusterId must be a non-blank string' };
    }
    return { ok: true, value: { kind: 'cluster', clusterId: value.clusterId } };
  }
  if (value.kind === 'outcome') {
    if (!hasOnlyKeys(value, ['kind', 'venue', 'marketId', 'outcomeId'])) {
      return { ok: false, error: 'outcome target contains unrecognized fields' };
    }
    if (
      !isVenueSlug(value.venue) ||
      !isSafeNonBlankId(value.marketId, MAX_SERIES_ID_LENGTH) ||
      !isSafeNonBlankId(value.outcomeId, MAX_SERIES_ID_LENGTH)
    ) {
      return { ok: false, error: 'outcome target requires valid venue, marketId, and outcomeId' };
    }
    return {
      ok: true,
      value: {
        kind: 'outcome',
        venue: value.venue,
        marketId: value.marketId,
        outcomeId: value.outcomeId,
      },
    };
  }
  if (value.kind === 'watchlist') {
    if (!hasOnlyKeys(value, ['kind', 'markets'])) {
      return { ok: false, error: 'watchlist target contains unrecognized fields' };
    }
    if (
      !isDenseArray(value.markets) ||
      value.markets.length < 1 ||
      value.markets.length > MAX_WATCHLIST_MARKETS
    ) {
      return {
        ok: false,
        error: `watchlist target requires 1 to ${MAX_WATCHLIST_MARKETS} market entries`,
      };
    }
    const markets: Array<{ venue: string; marketId: string }> = [];
    for (const entry of value.markets) {
      if (
        !record(entry) ||
        !hasOnlyKeys(entry, ['venue', 'marketId']) ||
        !isVenueSlug(entry.venue) ||
        !isSafeNonBlankId(entry.marketId, MAX_SERIES_ID_LENGTH)
      ) {
        return { ok: false, error: 'watchlist market entry requires valid venue and marketId' };
      }
      markets.push({ venue: entry.venue, marketId: entry.marketId });
    }
    return { ok: true, value: { kind: 'watchlist', markets } };
  }
  return { ok: false, error: `unsupported target kind "${value.kind}"` };
}

/** Validate the targets array on a strategy definition (such as a proposal's after definition). */
export function validateStrategyDefinitionTargets(
  definition: unknown,
): ValidationResult<AgentTargetInput[]> {
  if (!record(definition)) {
    return { ok: false, error: 'strategy definition must be an object' };
  }
  if (definition.targets === undefined) {
    return { ok: true, value: [] };
  }
  if (!isDenseArray(definition.targets) || definition.targets.length > MAX_TARGETS) {
    return {
      ok: false,
      error: `strategy definition targets must be an array of at most ${MAX_TARGETS} targets`,
    };
  }
  const validated: AgentTargetInput[] = [];
  for (let i = 0; i < definition.targets.length; i += 1) {
    const item = validateAgentTarget(definition.targets[i]);
    if (!item.ok) {
      return { ok: false, error: `targets[${i}]: ${item.error}` };
    }
    validated.push(item.value);
  }
  return { ok: true, value: validated };
}

function validateHistory(value: unknown): ValidationResult<AssistantHistoryTurn[] | undefined> {
  if (value === undefined) return { ok: true, value: undefined };
  if (!isDenseArray(value) || value.length > MAX_ASSISTANT_HISTORY_TURNS) {
    return {
      ok: false,
      error: `history must be an array of at most ${MAX_ASSISTANT_HISTORY_TURNS} turns`,
    };
  }
  const turns: AssistantHistoryTurn[] = [];
  let totalChars = 0;
  for (let i = 0; i < value.length; i += 1) {
    const turn = value[i];
    if (!record(turn) || !hasOnlyKeys(turn, ['role', 'text'])) {
      return { ok: false, error: `history[${i}] must have only role and text` };
    }
    if (turn.role !== 'user' && turn.role !== 'assistant') {
      return { ok: false, error: `history[${i}].role must be "user" or "assistant"` };
    }
    if (typeof turn.text !== 'string' || /\p{Cc}/u.test(turn.text.replace(/[\r\n\t]/g, ''))) {
      return { ok: false, error: `history[${i}].text must be a valid string` };
    }
    totalChars += Array.from(turn.text).length;
    if (totalChars > MAX_ASSISTANT_HISTORY_CHARS) {
      return {
        ok: false,
        error: `history can hold at most ${MAX_ASSISTANT_HISTORY_CHARS} characters in total`,
      };
    }
    turns.push({ role: turn.role, text: turn.text });
  }
  return { ok: true, value: turns };
}

function validateMessageText(value: unknown): ValidationResult<string> {
  if (typeof value !== 'string') {
    return { ok: false, error: 'message must be a non-empty string' };
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: 'message must be a non-empty string' };
  }
  if (Array.from(trimmed).length > MAX_ASSISTANT_MESSAGE_LENGTH) {
    return {
      ok: false,
      error: `message must be at most ${MAX_ASSISTANT_MESSAGE_LENGTH} characters`,
    };
  }
  if (/\p{Cc}/u.test(trimmed.replace(/[\r\n\t]/g, ''))) {
    return { ok: false, error: 'message must not contain control characters' };
  }
  return { ok: true, value: trimmed };
}

/** Strict boundary parser for POST /v1/agents/assistant/messages bodies.
 *  Open-prompt creation ({ newAgent: {}, message }) works without requiring templateSlug. */
export function validateAssistantMessageRequest(
  value: unknown,
): ValidationResult<AssistantMessageRequest> {
  if (!record(value)) {
    return { ok: false, error: 'assistant request must be an object' };
  }
  const msg = validateMessageText(value.message);
  if (!msg.ok) return msg;
  const hist = validateHistory(value.history);
  if (!hist.ok) return hist;

  const hasNewAgent = Object.hasOwn(value, 'newAgent');
  const hasStrategy = Object.hasOwn(value, 'strategyId') || Object.hasOwn(value, 'baseRevision');
  if (hasNewAgent === hasStrategy) {
    return {
      ok: false,
      error: 'provide either newAgent or both strategyId and baseRevision, not both',
    };
  }

  if (hasNewAgent) {
    if (!hasOnlyKeys(value, ['newAgent', 'message', 'history'])) {
      return { ok: false, error: 'assistant newAgent request contains unrecognized fields' };
    }
    const newAgent = value.newAgent;
    if (!record(newAgent) || !hasOnlyKeys(newAgent, ['templateSlug'])) {
      return { ok: false, error: 'newAgent must be an object with optional templateSlug only' };
    }
    if (newAgent.templateSlug !== undefined) {
      if (
        typeof newAgent.templateSlug !== 'string' ||
        !TEMPLATE_SLUG.test(newAgent.templateSlug) ||
        Array.from(newAgent.templateSlug).length > MAX_TEMPLATE_SLUG_LENGTH
      ) {
        return {
          ok: false,
          error: `templateSlug must be 1 to ${MAX_TEMPLATE_SLUG_LENGTH} non-whitespace characters`,
        };
      }
      return {
        ok: true,
        value: {
          newAgent: { templateSlug: newAgent.templateSlug },
          message: msg.value,
          ...(hist.value === undefined ? {} : { history: hist.value }),
        },
      };
    }
    return {
      ok: true,
      value: {
        newAgent: {},
        message: msg.value,
        ...(hist.value === undefined ? {} : { history: hist.value }),
      },
    };
  }

  if (!hasOnlyKeys(value, ['strategyId', 'baseRevision', 'message', 'history'])) {
    return { ok: false, error: 'assistant customize request contains unrecognized fields' };
  }
  if (typeof value.strategyId !== 'string' || value.strategyId !== value.strategyId.trim()) {
    return { ok: false, error: 'strategyId must be a UUID without whitespace' };
  }
  let normalizedId: string;
  try {
    normalizedId = uuid(value.strategyId).toLowerCase();
  } catch {
    return { ok: false, error: 'strategyId must be a valid UUID' };
  }
  const rev = value.baseRevision;
  if (typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 1 || rev > MAX_REVISION) {
    return { ok: false, error: `baseRevision must be an integer from 1 to ${MAX_REVISION}` };
  }
  return {
    ok: true,
    value: {
      strategyId: normalizedId,
      baseRevision: rev,
      message: msg.value,
      ...(hist.value === undefined ? {} : { history: hist.value }),
    },
  };
}

/** Human-readable formatting for one target, including kind: 'series' rolling market targets. */
export function formatAgentTarget(target: unknown): string {
  if (!record(target) || typeof target.kind !== 'string') return 'invalid target';
  if (target.kind === 'series') {
    const venue = typeof target.venue === 'string' ? target.venue : 'missing-venue';
    const seriesId = typeof target.seriesId === 'string' ? target.seriesId : 'missing-series';
    const interval =
      typeof target.intervalSeconds === 'number' && Number.isFinite(target.intervalSeconds)
        ? `${target.intervalSeconds}s`
        : 'missing-interval';
    const role = typeof target.outcomeRole === 'string' ? target.outcomeRole : 'missing-role';
    return `series: ${venue} ${seriesId} (${interval}, ${role})`;
  }
  if (target.kind === 'cluster') {
    const clusterId = typeof target.clusterId === 'string' ? target.clusterId : 'missing-cluster';
    return `cluster: ${clusterId}`;
  }
  if (target.kind === 'outcome') {
    const venue = typeof target.venue === 'string' ? target.venue : 'missing-venue';
    const marketId = typeof target.marketId === 'string' ? target.marketId : 'missing-market';
    const outcomeId = typeof target.outcomeId === 'string' ? target.outcomeId : 'missing-outcome';
    return `outcome: ${venue} ${marketId}/${outcomeId}`;
  }
  if (target.kind === 'watchlist') {
    const markets = Array.isArray(target.markets) ? target.markets : [];
    const items = markets
      .filter(record)
      .map((m) => `${String(m.venue ?? '')}:${String(m.marketId ?? '')}`);
    return `watchlist: ${items.join(', ')}`;
  }
  return `${target.kind}: ${JSON.stringify(target)}`;
}

/** Format a list of strategy targets without truncating rolling series parameters. */
export function formatTargetList(targets: unknown): string {
  if (!Array.isArray(targets) || targets.length === 0) return '';
  return targets.map((item) => `- ${formatAgentTarget(item)}\n`).join('');
}

function formatChangeValue(value: unknown): string {
  if (value === null || value === undefined) return 'none';
  if (record(value) && typeof value.kind === 'string') return formatAgentTarget(value);
  if (Array.isArray(value)) return value.map((item) => String(item)).join(', ');
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function formatRiskBound(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (value === null || value === undefined) return 'none';
  return String(value);
}

function formatRiskTransition(value: unknown): string | undefined {
  if (!record(value)) return undefined;
  return `${formatRiskBound(value.before)} -> ${formatRiskBound(value.after)}`;
}

function formatModeChange(value: unknown): string | undefined {
  if (value === null) return 'none';
  if (!record(value)) return undefined;
  const before = typeof value.before === 'string' ? value.before : 'none';
  const after = typeof value.after === 'string' ? value.after : 'none';
  return `${before} -> ${after}`;
}

/** Human-readable formatter for a Trading Agent proposal, including TA1B series targets, financial risk impact, and seconds units. */
export function formatProposalDetail(proposal: Fields): string {
  const after = record(proposal.after) ? proposal.after : undefined;
  const newAgent = record(proposal.newAgent) ? proposal.newAgent : undefined;
  const riskImpact = record(proposal.riskImpact) ? proposal.riskImpact : undefined;
  const exposureCents = riskImpact ? formatRiskTransition(riskImpact.exposureCents) : undefined;
  const lossCents = riskImpact ? formatRiskTransition(riskImpact.lossCents) : undefined;
  const modeChange =
    riskImpact && Object.hasOwn(riskImpact, 'modeChange')
      ? formatModeChange(riskImpact.modeChange)
      : undefined;
  const riskNotes =
    riskImpact && Array.isArray(riskImpact.notes)
      ? riskImpact.notes.filter(
          (note): note is string => typeof note === 'string' && note.length > 0,
        )
      : [];
  const summary: Record<string, unknown> = {
    proposalId: proposal.id,
    status: proposal.status,
    ...(proposal.strategyId === null
      ? { scope: 'new-agent' }
      : { strategyId: proposal.strategyId }),
    ...(typeof proposal.baseRevision === 'number' ? { baseRevision: proposal.baseRevision } : {}),
    ...(typeof proposal.baseDefinitionHash === 'string'
      ? { baseDefinitionHash: proposal.baseDefinitionHash }
      : {}),
    ...(newAgent !== undefined
      ? {
          templateSlug:
            typeof newAgent.templateSlug === 'string' ? newAgent.templateSlug : 'open-prompt',
        }
      : {}),
    ...(after && typeof after.template === 'string' ? { template: after.template } : {}),
    ...(riskImpact && typeof riskImpact.level === 'string' ? { risk: riskImpact.level } : {}),
    ...(exposureCents !== undefined ? { exposureCents } : {}),
    ...(lossCents !== undefined ? { lossCents } : {}),
    ...(modeChange !== undefined ? { modeChange } : {}),
    ...(typeof proposal.explanation === 'string' ? { explanation: proposal.explanation } : {}),
  };

  let output = formatHuman(summary);

  if (riskNotes.length > 0) {
    output += `\nRisk notes:\n${riskNotes.map((note) => `- ${note}\n`).join('')}`;
  }

  if (after && record(after.params)) {
    const paramRows = Object.entries(after.params);
    if (paramRows.length > 0) {
      output += `\nParameters:\n${formatTable(['parameter', 'value'], paramRows)}`;
    }
  }

  if (after && Array.isArray(after.targets) && after.targets.length > 0) {
    output += `\nTargets:\n${formatTargetList(after.targets)}`;
  }

  if (Array.isArray(proposal.changes) && proposal.changes.length > 0) {
    const changeRows = proposal.changes
      .filter(record)
      .map((change) => [
        change.op,
        change.path,
        formatChangeValue(change.before),
        formatChangeValue(change.after),
        typeof change.unit === 'string' ? change.unit : '',
      ]);
    if (changeRows.length > 0) {
      output += `\nChanges:\n${formatTable(['op', 'path', 'before', 'after', 'unit'], changeRows)}`;
    }
  }

  if (proposal.status === 'proposed') {
    output +=
      '\nProposal only (not applied). Review and apply explicitly with --confirm and --idempotency-key.\n';
  }
  return output;
}

/** Human-readable formatter for POST /v1/agents/assistant/messages responses. */
export function formatAssistantResponse(data: Fields): string {
  const reply = record(data.reply) ? data.reply : undefined;
  if (!reply) return table(data);
  const replySummary: Record<string, unknown> = {
    replyKind: reply.kind,
    reply: reply.text,
    ...(Array.isArray(reply.missingInputs) && reply.missingInputs.length > 0
      ? { missingInputs: reply.missingInputs.join(', ') }
      : {}),
  };
  let output = formatHuman(replySummary);
  if (record(data.proposal)) {
    output += `\n${formatProposalDetail(data.proposal)}`;
  }
  // Without this, only --json callers would learn that a preview ran or why it did not.
  return output + formatAutoPreview(data);
}
