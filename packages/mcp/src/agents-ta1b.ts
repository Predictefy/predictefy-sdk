// TA1B schemas, pure target/proposal boundary validators, and opt-in assistant MCP tools.
// Supports open-prompt creation (newAgent: {} without templateSlug), kind: 'series' rolling
// market targets, directional strategy types, and seconds parameter units.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { idempotencyKeyArg, nameArg } from './agents-inputs.js';
import {
  agentContract,
  agentId,
  hash,
  revision,
  segment,
  type AgentToolDeps,
} from './agents-contract.js';
import { capPayload } from './guardrails.js';
import { DESTRUCTIVE, MUTATING, READ_ONLY } from './tool-shared.js';

export const AGENT_STRATEGY_TYPES: readonly [
  'scanner',
  'alert',
  'maker',
  'research',
  'directional',
] = ['scanner', 'alert', 'maker', 'research', 'directional'];

export const AGENT_PARAM_UNITS: readonly [
  'cents',
  'contracts',
  'ms',
  'seconds',
  'minutes',
  'count',
] = ['cents', 'contracts', 'ms', 'seconds', 'minutes', 'count'];

export const SERIES_OUTCOME_ROLES: readonly ['up', 'down', 'yes', 'no'] = [
  'up',
  'down',
  'yes',
  'no',
];

// The same limits as the live /v1/agents/validate route and the published OpenAPI contract (1 minute to 31 days).
export const MIN_SERIES_INTERVAL_SECONDS = 60;
export const MAX_SERIES_INTERVAL_SECONDS = 2_678_400;
export const MAX_SERIES_ID_LENGTH = 120;
export const MAX_TARGETS = 8;
export const MAX_WATCHLIST_MARKETS = 25;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const VENUE_SLUG = /^[a-z0-9_]{1,40}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDenseArray(value: unknown): value is unknown[] {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i += 1) {
    if (!Object.hasOwn(value, i)) return false;
  }
  return true;
}

function hasForbiddenOwnKey(value: Record<string, unknown>): boolean {
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
  }
  return false;
}

const safeIdString = z
  .string()
  .min(1)
  .max(MAX_SERIES_ID_LENGTH)
  .refine(
    (value) => value === value.trim() && !/\p{Cc}/u.test(value),
    'Expected a non-blank identifier without padding or control characters.',
  );

const INTERVAL_MESSAGE = `intervalSeconds must be a whole number from ${MIN_SERIES_INTERVAL_SECONDS} to ${MAX_SERIES_INTERVAL_SECONDS}.`;

const venueSlug = z.string().regex(VENUE_SLUG, 'Expected a lowercase venue slug.');

export const seriesTargetSchema = z.strictObject({
  kind: z.literal('series'),
  venue: venueSlug,
  seriesId: safeIdString,
  intervalSeconds: z
    .int(INTERVAL_MESSAGE)
    .min(MIN_SERIES_INTERVAL_SECONDS, INTERVAL_MESSAGE)
    .max(MAX_SERIES_INTERVAL_SECONDS, INTERVAL_MESSAGE),
  outcomeRole: z.enum(SERIES_OUTCOME_ROLES),
});

export const clusterTargetSchema = z.strictObject({
  kind: z.literal('cluster'),
  clusterId: safeIdString,
});

export const outcomeTargetSchema = z.strictObject({
  kind: z.literal('outcome'),
  venue: venueSlug,
  marketId: safeIdString,
  outcomeId: safeIdString,
});

export const watchlistTargetSchema = z.strictObject({
  kind: z.literal('watchlist'),
  markets: z
    .array(z.strictObject({ venue: venueSlug, marketId: safeIdString }))
    .min(1)
    .max(MAX_WATCHLIST_MARKETS),
});

export const agentTargetSchema = z.discriminatedUnion('kind', [
  clusterTargetSchema,
  outcomeTargetSchema,
  watchlistTargetSchema,
  seriesTargetSchema,
]);

export type SeriesTarget = z.infer<typeof seriesTargetSchema>;
export type AgentTarget = z.infer<typeof agentTargetSchema>;

export type TargetValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };

/** Pure boundary validator for rolling series market targets (rejects intervalSeconds outside 60 to 2678400, invalid outcomeRole, and unsafe keys). */
export function validateSeriesTarget(value: unknown): TargetValidationResult<SeriesTarget> {
  if (!isRecord(value) || hasForbiddenOwnKey(value)) {
    return { ok: false, error: 'series target must be a safe object' };
  }
  const parsed = seriesTargetSchema.safeParse(value);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid series target.' };
  }
  return { ok: true, value: parsed.data };
}

/** Pure boundary validator for any Trading Agent target (cluster, outcome, watchlist, series). */
export function validateAgentTarget(value: unknown): TargetValidationResult<AgentTarget> {
  if (!isRecord(value) || hasForbiddenOwnKey(value)) {
    return { ok: false, error: 'target must be a safe object' };
  }
  if (value.kind === 'watchlist') {
    if (!isDenseArray(value.markets)) {
      return { ok: false, error: 'watchlist markets must be a dense array' };
    }
    for (const item of value.markets) {
      if (!isRecord(item) || hasForbiddenOwnKey(item)) {
        return { ok: false, error: 'watchlist market entry must be a safe object' };
      }
    }
  }
  const parsed = agentTargetSchema.safeParse(value);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid target.' };
  }
  return { ok: true, value: parsed.data };
}

/** Validate the targets array on a strategy definition before applying a proposal. */
export function validateDefinitionTargets(
  definition: unknown,
): TargetValidationResult<AgentTarget[]> {
  if (!isRecord(definition) || hasForbiddenOwnKey(definition)) {
    return { ok: false, error: 'strategy definition must be a safe object' };
  }
  if (definition.targets === undefined) {
    return { ok: true, value: [] };
  }
  if (!isDenseArray(definition.targets) || definition.targets.length > MAX_TARGETS) {
    return {
      ok: false,
      error: `targets must be a dense array of at most ${MAX_TARGETS} targets`,
    };
  }
  const validated: AgentTarget[] = [];
  for (let i = 0; i < definition.targets.length; i += 1) {
    const item = validateAgentTarget(definition.targets[i]);
    if (!item.ok) {
      return { ok: false, error: `targets[${i}]: ${item.error}` };
    }
    validated.push(item.value);
  }
  return { ok: true, value: validated };
}

const hasDisallowedControlChars = (value: string): boolean =>
  /\p{Cc}/u.test(value.replace(/[\r\n\t]/g, ''));

const assistantMessageText = z
  .string()
  .trim()
  .min(1)
  .max(2000)
  .refine(
    (value) => !hasDisallowedControlChars(value),
    'Message must not contain control characters.',
  );

const assistantHistoryTurn = z.strictObject({
  role: z.enum(['user', 'assistant']),
  text: z
    .string()
    .refine(
      (value) => !hasDisallowedControlChars(value),
      'History text must not contain control characters.',
    ),
});

const assistantHistory = z
  .array(assistantHistoryTurn)
  .max(10)
  .refine(
    (turns) => turns.reduce((total, { text }) => total + Array.from(text).length, 0) <= 4000,
    'History can hold at most 4000 characters in total.',
  );

const newAgentInput = z.strictObject({
  templateSlug: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,99}$/, 'Expected a lowercase template slug.')
    .optional(),
});

export const assistantMessageBodySchema = z
  .strictObject({
    newAgent: newAgentInput.optional(),
    strategyId: agentId.optional(),
    baseRevision: revision.optional(),
    message: assistantMessageText,
    history: assistantHistory.optional(),
  })
  .refine(({ newAgent, strategyId, baseRevision }) => {
    const isNew = newAgent !== undefined;
    const hasStrategy = strategyId !== undefined || baseRevision !== undefined;
    if (isNew && hasStrategy) return false;
    if (isNew) return true;
    return strategyId !== undefined && baseRevision !== undefined;
  }, 'Provide either newAgent (templateSlug optional) or both strategyId and baseRevision.');

export const assistantProposeToolSchema = z
  .strictObject({
    idempotencyKey: idempotencyKeyArg,
    newAgent: newAgentInput.optional(),
    strategyId: agentId.optional(),
    baseRevision: revision.optional(),
    message: assistantMessageText,
    history: assistantHistory.optional(),
  })
  .refine(({ newAgent, strategyId, baseRevision }) => {
    const isNew = newAgent !== undefined;
    const hasStrategy = strategyId !== undefined || baseRevision !== undefined;
    if (isNew && hasStrategy) return false;
    if (isNew) return true;
    return strategyId !== undefined && baseRevision !== undefined;
  }, 'Provide either newAgent (templateSlug optional) or both strategyId and baseRevision.');

export const assistantProposeSchema = assistantProposeToolSchema;

export const assistantProposalGetSchema = z.strictObject({
  proposalId: agentId,
});

export const assistantProposalApplySchema = z
  .strictObject({
    proposalId: agentId,
    idempotencyKey: idempotencyKeyArg,
    confirm: z.literal(true),
    expectedParentRevision: z.union([revision, z.null()]),
    baseDefinitionHash: z.union([hash, z.null()]),
    name: nameArg,
  })
  .refine(
    ({ expectedParentRevision, baseDefinitionHash, name }) =>
      (expectedParentRevision === null && baseDefinitionHash === null) ||
      (expectedParentRevision !== null && baseDefinitionHash !== null && name === undefined),
    'Pass expectedParentRevision: null and baseDefinitionHash: null for a new-agent proposal, or both the base revision and baseDefinitionHash without name for an existing strategy.',
  );

export const assistantProposalRejectSchema = z.strictObject({
  proposalId: agentId,
  idempotencyKey: idempotencyKeyArg,
});

const storedProposalEnvelope = z.object({
  proposal: z.object({
    id: agentId,
    strategyId: z.union([agentId, z.null()]).optional(),
    baseRevision: z.union([revision, z.null()]),
    baseDefinitionHash: z.union([hash, z.null()]),
    newAgent: z
      .union([z.object({ templateSlug: z.string().min(1).optional() }), z.null()])
      .optional(),
    after: z.record(z.string(), z.unknown()).optional(),
  }),
});

/** Verify a fetched proposal matches the caller's reviewed base (new-agent or existing strategy)
 *  and that any targets in `proposal.after` pass TA1B boundary validation. */
export function verifyReviewedProposalForApply(
  fetched: unknown,
  input: {
    proposalId: string;
    expectedParentRevision: number | null;
    baseDefinitionHash: string | null;
  },
): { ok: true } | { ok: false; error: string } {
  const parsed = storedProposalEnvelope.safeParse(fetched);
  if (!parsed.success) {
    return {
      ok: false,
      error: 'Proposal base mismatch. Review the proposal again before applying.',
    };
  }
  const stored = parsed.data.proposal;
  if (stored.id.toLowerCase() !== input.proposalId.toLowerCase()) {
    return {
      ok: false,
      error: 'Proposal base mismatch. Review the proposal again before applying.',
    };
  }
  if (input.expectedParentRevision === null) {
    if (
      stored.strategyId !== null ||
      stored.baseRevision !== null ||
      stored.baseDefinitionHash !== null ||
      stored.newAgent === null ||
      stored.newAgent === undefined
    ) {
      return {
        ok: false,
        error:
          'Proposal base mismatch: proposal is not a new-agent proposal. Review the proposal again before applying.',
      };
    }
  } else if (
    stored.baseRevision !== input.expectedParentRevision ||
    stored.baseDefinitionHash !== input.baseDefinitionHash
  ) {
    return {
      ok: false,
      error: 'Proposal base mismatch. Review the proposal again before applying.',
    };
  }
  if (stored.after !== undefined) {
    const targetCheck = validateDefinitionTargets(stored.after);
    if (!targetCheck.ok) {
      return { ok: false, error: `Invalid proposal target: ${targetCheck.error}` };
    }
  }
  return { ok: true };
}

const proposalPath = (id: string) => '/proposals/' + segment(id);

/** Register opt-in TA1B assistant tools (read-only proposal inspection plus explicit proposal-only
 *  propose/apply/reject mutations). Mutating tools are excluded in read-only mode; never starts a
 *  live run or touches signing keys. */
export function registerAgentsAssistantTools(server: McpServer, deps: AgentToolDeps): void {
  const api = agentContract(deps, 'agents-assistant');

  server.registerTool(
    'agent_assistant_proposal_get',
    {
      title: 'Read an assistant strategy proposal',
      description:
        'Read one assistant proposal, including its rolling series targets, directional parameters, and risk impact.',
      inputSchema: assistantProposalGetSchema,
      annotations: READ_ONLY,
    },
    async ({ proposalId }) => api.read(proposalPath(proposalId)),
  );

  if (deps.readOnly !== false) return;

  server.registerTool(
    'agent_assistant_propose',
    {
      title: 'Draft a strategy proposal from a prompt',
      description:
        'Send an open prompt ({ newAgent: {}, message } without requiring a templateSlug) or customize an existing strategy. Strictly proposal-only: never applies the proposal or starts a run.',
      inputSchema: assistantProposeToolSchema,
      annotations: MUTATING,
    },
    async ({ idempotencyKey, newAgent, strategyId, baseRevision, message, history }) => {
      const body =
        newAgent !== undefined
          ? { newAgent, message, ...(history !== undefined ? { history } : {}) }
          : { strategyId, baseRevision, message, ...(history !== undefined ? { history } : {}) };
      return api.mutate('POST', '/assistant/messages', idempotencyKey, body);
    },
  );

  server.registerTool(
    'agent_assistant_proposal_apply',
    {
      title: 'Apply a reviewed assistant proposal',
      description:
        'Explicitly apply a reviewed proposal with confirm: true and an idempotencyKey. For open-prompt new-agent proposals pass expectedParentRevision: null and baseDefinitionHash: null.',
      inputSchema: assistantProposalApplySchema,
      annotations: DESTRUCTIVE,
    },
    async ({
      proposalId,
      idempotencyKey,
      confirm,
      expectedParentRevision,
      baseDefinitionHash,
      name,
    }) =>
      deps.run(async () => {
        if (confirm !== true) {
          throw new Error('Explicit confirm: true is required to apply a proposal.');
        }
        const path = proposalPath(proposalId);
        const fetched = await api.get(path);
        const checked = verifyReviewedProposalForApply(fetched, {
          proposalId,
          expectedParentRevision,
          baseDefinitionHash,
        });
        if (!checked.ok) throw new Error(checked.error);
        const body =
          name === undefined ? { expectedParentRevision } : { expectedParentRevision, name };
        return capPayload(await api.write('POST', path + '/apply', idempotencyKey, body));
      }),
  );

  server.registerTool(
    'agent_assistant_proposal_reject',
    {
      title: 'Reject an assistant proposal',
      description: 'Reject an assistant proposal without changing any strategy.',
      inputSchema: assistantProposalRejectSchema,
      annotations: DESTRUCTIVE,
    },
    async ({ proposalId, idempotencyKey }) =>
      api.mutate('POST', proposalPath(proposalId) + '/reject', idempotencyKey, {}),
  );
}
