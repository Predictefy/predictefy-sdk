// Opt-in agents-v2 tools. The contract header also selects v2 on existing routes.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { forkRevisionArg, idempotencyKeyArg, nameArg } from './agents-inputs.js';
import {
  agentContract,
  agentId,
  hash,
  pagination,
  revision,
  segment,
  type AgentToolDeps,
} from './agents-contract.js';
import { capPayload } from './guardrails.js';
import { verifyReviewedProposalForApply } from './agents-ta1b.js';
import { DESTRUCTIVE, MUTATING, READ_ONLY, PAGE_CURSOR_SENTENCE } from './tool-shared.js';

const key = { idempotencyKey: idempotencyKeyArg };
const strategy = { strategyId: agentId };
const sweep = { sweepId: agentId };
const proposal = { proposalId: agentId };
const dateTime = z.iso.datetime({ offset: true });
const windowArg = z
  .strictObject({ since: dateTime, until: dateTime })
  .refine(
    ({ since, until }) => Date.parse(since) < Date.parse(until),
    'The window must end after it starts.',
  );

const safePart = (part: string) => !['constructor', 'prototype', '__proto__'].includes(part);
const conditionId = z
  .string()
  .regex(/^[a-z][A-Za-z0-9]{0,23}$/)
  .refine(safePart);
const parameter = z
  .string()
  .max(120)
  .regex(/^\/params\/[a-z][A-Za-z0-9]*$/);
const advanced = z
  .string()
  .max(120)
  .regex(/^\/advanced\/(?:strategy|capital|risk|exits|exec|safety)\/[a-z][A-Za-z0-9]*$/);
const signalValue = z
  .string()
  .regex(/^\/advanced\/signals\/conditions\/[a-z][A-Za-z0-9]{0,23}\/value$/);
const axisPath = z
  .union([parameter, advanced, signalValue])
  .refine(
    (path) =>
      path.split('/').every(safePart) &&
      !/\/(?:maxAgeMs|initialCashCents|mode|code|venues|targets|feeds|windows)$/.test(path),
  );

const axis = z.union([
  z.strictObject({
    path: axisPath,
    values: z
      .array(z.int())
      .min(1)
      .max(20)
      .refine((values) => new Set(values).size === values.length),
  }),
  z.strictObject({ path: axisPath, from: z.int(), to: z.int(), step: z.int().positive() }),
]);

// Never expand the ranges. Check each length before multiplying, even for safe integer endpoints.
function boundedGrid(axes: z.infer<typeof axis>[]): boolean {
  const paths = new Set<string>();
  let count = 1;
  for (const item of axes) {
    if (paths.has(item.path)) return false;
    paths.add(item.path);
    if ('values' in item) count *= item.values.length;
    else {
      const span = item.to - item.from;
      if (!Number.isSafeInteger(span) || span < 0 || span % item.step !== 0) return false;
      const length = span / item.step + 1;
      if (length > 20) return false;
      count *= length;
    }
  }
  return count <= 500;
}

export const sweepCreateSchema = z
  .strictObject({
    ...key,
    ...strategy,
    revision,
    window: windowArg,
    initialCashCents: z.int().min(100).max(100_000_000).optional(),
    seed: z.int().nonnegative().optional(),
    axes: z
      .array(axis)
      .min(1)
      .max(4)
      .refine(boundedGrid, 'Use distinct paths, up to 20 values per axis and 500 combinations.')
      .optional(),
    proposalId: agentId.optional(),
    rankBy: z
      .enum(['returnBps', 'realizedPnlMicros', 'maxDrawdownMicros', 'feesMicros'])
      .optional(),
    constraints: z
      .strictObject({
        minFills: z.int().min(0).max(20_000).optional(),
        minCoveragePct: z.int().min(0).max(100).optional(),
        maxDrawdownCents: z.int().min(1).max(100_000_000).optional(),
      })
      .optional(),
  })
  .refine(
    ({ axes, proposalId }) => (axes === undefined) !== (proposalId === undefined),
    'Supply exactly one of axes and proposalId.',
  );

const comparison = {
  id: conditionId,
  op: z.enum(['gt', 'gte', 'lt', 'lte']),
  value: z.int().min(-1e12).max(1e12),
};
const condition = z.union([
  z.strictObject({
    ...comparison,
    feed: z.literal('spread@1'),
    field: z.enum(['spreadMicros', 'midMicros', 'crossVenueMidGapMicros']),
  }),
  z.strictObject({
    ...comparison,
    feed: z.literal('mover@1'),
    field: z.enum(['changeMicros', 'absChangeMicros']),
    windowMinutes: z.literal([5, 15, 60]),
  }),
  z.strictObject({
    ...comparison,
    feed: z.literal('volume_spike@1'),
    field: z.enum(['ratioBps', 'windowVolumeMicros']),
    windowMinutes: z.literal([5, 15]),
    baselineWindows: z.literal([12, 24]),
  }),
  z.strictObject({
    ...comparison,
    feed: z.literal('event_meta@1'),
    field: z.enum(['minutesToClose', 'minutesSinceRulesChange']),
  }),
  z.strictObject({
    id: conditionId,
    feed: z.literal('event_meta@1'),
    field: z.literal('category'),
    op: z.literal('in'),
    values: z
      .array(z.string().min(1).max(64))
      .min(1)
      .max(10)
      .refine((values) => new Set(values).size === values.length),
  }),
  z.strictObject({
    ...comparison,
    feed: z.literal('core_movers@1'),
    field: z.enum(['rank', 'changeMicros', 'absChangeMicros']),
    window: z.enum(['1h', '24h']),
    direction: z.enum(['gainers', 'losers']),
  }),
]);

const ruleChange = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('set_param'),
    path: parameter.refine((path) => path.split('/').every(safePart)),
    after: z.int(),
  }),
  z.strictObject({ op: z.literal('set_mode'), after: z.enum(['alerts', 'paper']) }),
  z.strictObject({
    op: z.literal('set_advanced'),
    path: advanced.refine((path) => path.split('/').every(safePart)),
    after: z.int().nullable(),
  }),
  z.strictObject({ op: z.literal('set_match'), after: z.enum(['all', 'any']) }),
  z.strictObject({ op: z.literal('put_condition'), after: condition }),
  z.strictObject({ op: z.literal('remove_condition'), id: conditionId }),
  z.strictObject({ op: z.literal('upgrade_schema'), after: z.literal(2) }),
]);

const proposalCreateSchema = z
  .strictObject({
    ...key,
    ...strategy,
    baseRevision: revision,
    changes: z.array(ruleChange).min(1).max(20).optional(),
    code: z
      .union([
        z.strictObject({ source: z.string().max(8192).regex(/\S/) }),
        z.strictObject({ patch: z.string().max(16384).regex(/\S/) }),
        z.strictObject({ remove: z.literal(true) }),
      ])
      .optional(),
    note: z.string().max(500).optional(),
  })
  .refine(
    ({ changes, code }) => changes !== undefined || code !== undefined,
    'Provide changes or code.',
  );

const shareSchema = z.strictObject({
  ...key,
  ...strategy,
  orgId: agentId,
  access: z.enum(['viewer', 'editor']),
  confirm: z.literal(true),
});
const proposalApproveSchema = z
  .strictObject({
    ...proposal,
    ...key,
    confirm: z.literal(true),
    expectedParentRevision: z.union([revision, z.null()]),
    baseDefinitionHash: z.union([hash, z.null()]),
    name: nameArg,
  })
  .refine(
    ({ expectedParentRevision, baseDefinitionHash }) =>
      (expectedParentRevision === null) === (baseDefinitionHash === null),
    'Pass expectedParentRevision: null and baseDefinitionHash: null for a new-agent proposal, or both the base revision and hash for an existing strategy.',
  );
const strategyPath = (id: string) => '/strategies/' + segment(id);
const sweepPath = (id: string) => '/sweeps/' + segment(id);
const proposalPath = (id: string) => '/proposals/' + segment(id);

export function registerAgentsV2Tools(server: McpServer, deps: AgentToolDeps): void {
  const api = agentContract(deps, 'agents-v2');

  server.registerTool(
    'agent_v2_capabilities',
    {
      title: 'Read strategy capabilities',
      description: 'Read the strategy schema registry, limits and available v2 features.',
      inputSchema: z.strictObject({}),
      annotations: READ_ONLY,
    },
    async () => api.read('/schema'),
  );

  server.registerTool(
    'agent_v2_sweep_get',
    {
      title: 'Read a sweep',
      description: 'Read the status and configuration of one parameter sweep.',
      inputSchema: z.strictObject(sweep),
      annotations: READ_ONLY,
    },
    async ({ sweepId }) => api.read(sweepPath(sweepId)),
  );

  server.registerTool(
    'agent_v2_sweep_list',
    {
      title: 'List sweeps',
      description: 'List parameter sweeps of one strategy.' + PAGE_CURSOR_SENTENCE,
      inputSchema: z.strictObject({ ...strategy, ...pagination }),
      annotations: READ_ONLY,
    },
    async ({ strategyId, ...query }) =>
      api.list('agent_v2_sweep_list', strategyPath(strategyId) + '/sweeps', 'sweeps', query),
  );

  server.registerTool(
    'agent_v2_sweep_results',
    {
      title: 'Read sweep results',
      description:
        'List simulated results by rank or combination index. Report assumptions and data gaps.' +
        PAGE_CURSOR_SENTENCE,
      inputSchema: z.strictObject({
        ...sweep,
        ...pagination,
        sort: z.enum(['rank', 'index']).optional(),
      }),
      annotations: READ_ONLY,
    },
    async ({ sweepId, ...query }) =>
      api.list('agent_v2_sweep_results', sweepPath(sweepId) + '/results', 'results', query),
  );

  server.registerTool(
    'agent_v2_proposal_get',
    {
      title: 'Read a strategy proposal',
      description: 'Review the base revision, hash, changes and risk impact of one proposal.',
      inputSchema: z.strictObject(proposal),
      annotations: READ_ONLY,
    },
    async ({ proposalId }) => api.read(proposalPath(proposalId)),
  );

  server.registerTool(
    'agent_v2_proposal_list',
    {
      title: 'List strategy proposals',
      description: 'Find proposals by status and kind.' + PAGE_CURSOR_SENTENCE,
      inputSchema: z.strictObject({
        ...strategy,
        ...pagination,
        status: z.enum(['proposed', 'applied', 'rejected', 'expired', 'superseded']).optional(),
        kind: z.enum(['definition', 'rules', 'code']).optional(),
      }),
      annotations: READ_ONLY,
    },
    async ({ strategyId, ...query }) =>
      api.list(
        'agent_v2_proposal_list',
        strategyPath(strategyId) + '/proposals',
        'proposals',
        query,
      ),
  );

  server.registerTool(
    'agent_v2_shares_list',
    {
      title: 'List shared strategies',
      description: 'List strategies shared with an organization.' + PAGE_CURSOR_SENTENCE,
      inputSchema: z.strictObject({ orgId: agentId, ...pagination }),
      annotations: READ_ONLY,
    },
    async (query) =>
      api.list('agent_v2_shares_list', '/strategies', 'strategies', { ...query, scope: 'org' }),
  );

  if (deps.readOnly !== false) return;

  server.registerTool(
    'agent_v2_sweep_create',
    {
      title: 'Create a parameter sweep',
      description:
        'Queue simulations with one to four axes or compare a proposal to its base. No live orders are placed.',
      inputSchema: sweepCreateSchema,
      annotations: MUTATING,
    },
    async ({ strategyId, idempotencyKey, ...body }) =>
      api.mutate('POST', strategyPath(strategyId) + '/sweeps', idempotencyKey, body),
  );

  server.registerTool(
    'agent_v2_sweep_cancel',
    {
      title: 'Cancel a sweep',
      description: 'Cancel a queued or running parameter sweep.',
      inputSchema: z.strictObject({ ...sweep, ...key }),
      annotations: DESTRUCTIVE,
    },
    async ({ sweepId, idempotencyKey }) =>
      api.mutate('POST', sweepPath(sweepId) + '/cancel', idempotencyKey),
  );

  server.registerTool(
    'agent_v2_proposal_create',
    {
      title: 'Propose a strategy change',
      description: 'Propose rule or code changes for review. This leaves the strategy unchanged.',
      inputSchema: proposalCreateSchema,
      annotations: MUTATING,
    },
    async ({ strategyId, idempotencyKey, ...body }) =>
      api.mutate('POST', strategyPath(strategyId) + '/proposals', idempotencyKey, body),
  );

  server.registerTool(
    'agent_v2_proposal_approve',
    {
      title: 'Apply a reviewed proposal',
      description:
        'Create a new strategy or revision from the proposal only after the user reviews the changes, sets confirm: true, and confirms the base revision and hash (both null for a new-agent proposal).',
      inputSchema: proposalApproveSchema,
      annotations: DESTRUCTIVE,
    },
    async ({ proposalId, idempotencyKey, confirm: _confirm, baseDefinitionHash, ...body }) =>
      deps.run(async () => {
        // The strict apply body accepts the revision (or null for new-agent) and optional name.
        const path = proposalPath(proposalId);
        const checked = verifyReviewedProposalForApply(await api.get(path), {
          proposalId,
          expectedParentRevision: body.expectedParentRevision,
          baseDefinitionHash,
        });
        if (!checked.ok) {
          throw new Error(checked.error);
        }
        return capPayload(await api.write('POST', path + '/apply', idempotencyKey, body));
      }),
  );

  server.registerTool(
    'agent_v2_proposal_reject',
    {
      title: 'Reject a proposal',
      description: 'Reject a proposal without changing the strategy.',
      inputSchema: z.strictObject({ ...proposal, ...key }),
      annotations: DESTRUCTIVE,
    },
    async ({ proposalId, idempotencyKey }) =>
      api.mutate('POST', proposalPath(proposalId) + '/reject', idempotencyKey),
  );

  for (const action of ['create', 'update']) {
    server.registerTool(
      `agent_v2_share_${action}`,
      {
        title: action === 'create' ? 'Share a strategy' : 'Change strategy access',
        description:
          'Set organization access for the strategy. This creates or replaces the share.',
        inputSchema: shareSchema,
        annotations: DESTRUCTIVE,
      },
      async ({ strategyId, idempotencyKey, ...body }) =>
        api.mutate('PUT', strategyPath(strategyId) + '/share', idempotencyKey, body),
    );
  }

  server.registerTool(
    'agent_v2_share_revoke',
    {
      title: 'Revoke a strategy share',
      description: 'Remove organization access to one shared strategy.',
      inputSchema: z.strictObject({ ...strategy, ...key }),
      annotations: DESTRUCTIVE,
    },
    async ({ strategyId, idempotencyKey }) =>
      api.mutate('DELETE', strategyPath(strategyId) + '/share', idempotencyKey),
  );

  server.registerTool(
    'agent_v2_strategy_fork',
    {
      title: 'Copy a strategy',
      description: 'Make a private copy of an accessible strategy revision. No run starts.',
      inputSchema: z.strictObject({
        ...strategy,
        ...key,
        revision: forkRevisionArg,
        name: nameArg,
        orgId: agentId.optional(),
      }),
      annotations: MUTATING,
    },
    async ({ strategyId, idempotencyKey, ...body }) =>
      api.mutate('POST', strategyPath(strategyId) + '/fork', idempotencyKey, body),
  );
}
