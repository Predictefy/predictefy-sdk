// Opt-in agents-v1.3 tools. Keep the legacy agent registrations independent.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { idempotencyKeyArg, reasonArg } from './agents-inputs.js';
import {
  agentContract,
  agentId,
  hash,
  pagination,
  revision,
  segment,
  type AgentToolDeps,
} from './agents-contract.js';
import { DESTRUCTIVE, MUTATING, READ_ONLY, PAGE_CURSOR_SENTENCE } from './tool-shared.js';
import { LIVE_BINDING_VENUES } from './venues.js';

const usd = z.string().regex(/^(0|[1-9][0-9]{0,8})(\.\d{1,6})?$/);
const money = usd.refine((s) => /[1-9]/.test(s), 'Expected a positive decimal USD amount.');

function micros(value: string): bigint {
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole + fraction.padEnd(6, '0'));
}

// Refinements can run after a malformed decimal. Never pass one to BigInt.
function covers(limit: string, amount: string): boolean {
  return (
    money.safeParse(limit).success &&
    money.safeParse(amount).success &&
    micros(limit) >= micros(amount)
  );
}

const caps = z.strictObject({
  maxOrderUsd: money,
  maxOpenExposureUsd: money,
  maxDailySpendUsd: money,
  maxDailyLossUsd: money,
  maxOrdersPerMinute: z.int().min(1).max(600),
  maxOpenOrders: z.int().min(1).max(1000),
});

function coversOrder({
  maxOrderUsd,
  maxOpenExposureUsd,
  maxDailySpendUsd,
}: Partial<z.infer<typeof caps>>) {
  if (maxOrderUsd === undefined) return true;
  return [maxOpenExposureUsd, maxDailySpendUsd].every(
    (limit) => limit === undefined || covers(limit, maxOrderUsd),
  );
}

const headroom = 'Exposure and daily spend must each cover one order.';
export const liveCapsSchema = caps.refine(coversOrder, headroom);

const liveSettings = {
  caps: liveCapsSchema,
  legPolicy: z.discriminatedUnion('mode', [
    z.strictObject({ mode: z.literal('single_venue') }),
    z.strictObject({
      mode: z.literal('bounded_multi_leg'),
      maxUnhedgedUsd: money,
      hedgeTimeoutMs: z.int().min(500).max(10000),
      maxUnwindLossUsd: usd,
    }),
  ]),
  bindings: z
    .array(agentId)
    .min(1)
    .max(2)
    .refine((ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length),
};
function withinExposure({ legPolicy, caps }: z.infer<typeof settingsSchema>) {
  return (
    legPolicy.mode === 'single_venue' || covers(caps.maxOpenExposureUsd, legPolicy.maxUnhedgedUsd)
  );
}

const write = {
  idempotencyKey: idempotencyKeyArg
    .optional()
    .describe(
      'Omit for a fresh random UUID. For retryable actions, supply a unique key on the first call and reuse it only for identical retries.',
    ),
};
const liveAction = { ...write, confirm: z.literal(true) };
const settingsSchema = z.strictObject({ strategyId: agentId, revision, ...liveSettings });
const exposureMessage = 'Unhedged exposure must fit within maxOpenExposureUsd.';

const bindingSchema = z
  .strictObject({
    ...liveAction,
    lane: z.enum(['core_execution', 'delegated_wallet_relay']),
    venue: z.enum([LIVE_BINDING_VENUES.core_execution, LIVE_BINDING_VENUES.delegated_wallet_relay]),
    credentialId: agentId.optional(),
    relayId: agentId.optional(),
    linkCode: z
      .string()
      .regex(/^[!-~]{1,128}$/)
      .optional(),
  })
  .refine(
    ({ lane, venue, credentialId, relayId, linkCode }) =>
      LIVE_BINDING_VENUES[lane] === venue &&
      (lane === 'core_execution'
        ? credentialId !== undefined && relayId === undefined && linkCode === undefined
        : relayId !== undefined && credentialId === undefined),
    'Use the matching venue and only the credential or relay reference for this lane.',
  );

export function registerAgentsLiveTools(server: McpServer, deps: AgentToolDeps): void {
  const api = agentContract(deps, 'agents-v1.3');

  server.registerTool(
    'agent_live_readiness',
    {
      title: 'Check live trading eligibility',
      description:
        'Read account eligibility for live trading, including currentTermsVersion and currentTermsHash for agent_live_consent. Does not issue a readiness ID or start a run.',
      inputSchema: z.strictObject({}),
      annotations: READ_ONLY,
    },
    async () => api.read('/live/eligibility'),
  );

  server.registerTool(
    'agent_live_limits_get',
    {
      title: 'Read live trading limits',
      description: 'Read the current account limits and ceilings for live trading.',
      inputSchema: z.strictObject({}),
      annotations: READ_ONLY,
    },
    async () => api.read('/live/limits'),
  );

  server.registerTool(
    'agent_live_binding_list',
    {
      title: 'List live trading bindings',
      description: 'Read the account’s live trading bindings.' + PAGE_CURSOR_SENTENCE,
      inputSchema: z.strictObject(pagination),
      annotations: READ_ONLY,
    },
    async (query) => api.list('agent_live_binding_list', '/live/bindings', 'bindings', query),
  );

  server.registerTool(
    'agent_live_binding_get',
    {
      title: 'Read a live trading binding',
      description: 'Check one binding and its verification status.',
      inputSchema: z.strictObject({ bindingId: agentId }),
      annotations: READ_ONLY,
    },
    async ({ bindingId }) => api.read(`/live/bindings/${segment(bindingId)}`),
  );

  server.registerTool(
    'agent_live_relay_list',
    {
      title: 'List live trading relays',
      description: 'Read registered wallet relays and their verification status.',
      inputSchema: z.strictObject({}),
      annotations: READ_ONLY,
    },
    async () => api.read('/live/relays'),
  );

  server.registerTool(
    'agent_live_run_get',
    {
      title: 'Read a live trading run',
      description: 'Read current caps, bindings, usage and positions for one live run.',
      inputSchema: z.strictObject({ runId: agentId }),
      annotations: READ_ONLY,
    },
    async ({ runId }) => api.read(`/runs/${segment(runId)}/live`),
  );

  server.registerTool(
    'agent_live_orders',
    {
      title: 'List live run orders',
      description:
        'Read orders, execution states and pending receipts for one run.' + PAGE_CURSOR_SENTENCE,
      inputSchema: z.strictObject({
        runId: agentId,
        state: z
          .enum([
            'reserved',
            'dispatching',
            'working',
            'partially_filled',
            'unknown',
            'filled',
            'canceled',
            'expired',
            'rejected',
            'not_placed',
          ])
          .optional(),
        receiptsState: z.enum(['open', 'pending', 'complete']).optional(),
        ...pagination,
      }),
      annotations: READ_ONLY,
    },
    async ({ runId, ...query }) =>
      api.list('agent_live_orders', `/runs/${segment(runId)}/live/orders`, 'orders', query),
  );

  server.registerTool(
    'agent_live_reconciliation',
    {
      title: 'Read live run reconciliation',
      description:
        'Read order states, cancellation counts and positions. Positions may change until positionsFinal is true.',
      inputSchema: z.strictObject({ runId: agentId }),
      annotations: READ_ONLY,
    },
    async ({ runId }) => api.read(`/runs/${segment(runId)}/live/reconciliation`),
  );

  if (deps.readOnly !== false) return;

  server.registerTool(
    'agent_live_consent',
    {
      title: 'Record live risk acknowledgement',
      description:
        'Record the user’s explicit acceptance of the live trading terms using currentTermsVersion and currentTermsHash from agent_live_readiness. Never infer consent.',
      inputSchema: z.strictObject({
        ...liveAction,
        termsVersion: z
          .string()
          .min(1)
          .max(64)
          .regex(/^[^\s\p{Cc}]+$/u),
        termsHash: hash,
        acknowledge: z.literal('I_ACCEPT_LIVE_TRADING_RISK'),
      }),
      annotations: MUTATING,
    },
    async ({ idempotencyKey, confirm: _confirm, ...body }) =>
      api.mutate('POST', '/live/consents', idempotencyKey, body),
  );

  server.registerTool(
    'agent_live_consent_revoke',
    {
      title: 'Revoke live trading consent',
      description: 'Revoke current consent and halt live trading for the account.',
      inputSchema: z.strictObject(liveAction),
      annotations: DESTRUCTIVE,
    },
    async ({ idempotencyKey }) => api.mutate('DELETE', '/live/consents/current', idempotencyKey),
  );

  server.registerTool(
    'agent_live_limits_update',
    {
      title: 'Set live trading limits',
      description:
        'Set all six live trading limits for the account. Review each limit with the user first.',
      inputSchema: caps.extend(liveAction).refine(coversOrder, headroom),
      annotations: DESTRUCTIVE,
    },
    async ({ idempotencyKey, confirm: _confirm, ...body }) =>
      api.mutate('PATCH', '/live/limits', idempotencyKey, body),
  );

  server.registerTool(
    'agent_live_binding_create',
    {
      title: 'Create a live trading binding',
      description:
        'Bind an existing credential ID or relay ID. Never supply a signing key or venue credentials.',
      inputSchema: bindingSchema,
      annotations: MUTATING,
    },
    async ({ idempotencyKey, confirm: _confirm, ...body }) =>
      api.mutate('POST', '/live/bindings', idempotencyKey, body),
  );

  server.registerTool(
    'agent_live_binding_revoke',
    {
      title: 'Revoke a live trading binding',
      description: 'Revoke one binding and halt the live runs that use it.',
      inputSchema: z.strictObject({ ...liveAction, bindingId: agentId }),
      annotations: DESTRUCTIVE,
    },
    async ({ bindingId, idempotencyKey }) =>
      api.mutate('DELETE', `/live/bindings/${segment(bindingId)}`, idempotencyKey),
  );

  server.registerTool(
    'agent_live_relay_register',
    {
      title: 'Register a live trading relay',
      description:
        'Register an HTTPS wallet relay with its public verification key. Never supply a private key.',
      inputSchema: z.strictObject({
        ...liveAction,
        name: z.string().trim().min(1).max(80),
        baseUrl: z.string().regex(/^https:\/\/[a-z0-9.-]+(:[0-9]+)?(\/[A-Za-z0-9._~/-]*)?$/),
        keyId: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
        publicKey: z.string().regex(/^[A-Za-z0-9_-]{43}=?$/),
      }),
      annotations: MUTATING,
    },
    async ({ idempotencyKey, confirm: _confirm, ...body }) =>
      api.mutate('POST', '/live/relays', idempotencyKey, body),
  );

  server.registerTool(
    'agent_live_readiness_check',
    {
      title: 'Check live strategy readiness',
      description:
        'Check the exact revision, caps, policy and bindings before starting. Returns a readiness ID without starting a run.',
      inputSchema: settingsSchema.extend(write).refine(withinExposure, exposureMessage),
      annotations: MUTATING,
    },
    async ({ strategyId, revision, idempotencyKey, ...live }) =>
      api.mutate('POST', '/live/readiness', idempotencyKey, {
        strategyId,
        revision,
        mode: 'live',
        live,
      }),
  );

  server.registerTool(
    'agent_live_run_caps_update',
    {
      title: 'Lower live run caps',
      description: 'Lower one or more caps on an active run. The server refuses increases.',
      inputSchema: caps
        .partial()
        .extend({ ...liveAction, runId: agentId })
        .refine(
          ({ runId: _id, confirm: _confirm, idempotencyKey: _key, ...patch }) =>
            Object.values(patch).some((value) => value !== undefined),
          'Provide at least one cap.',
        )
        .refine(coversOrder, headroom),
      annotations: DESTRUCTIVE,
    },
    async ({ runId, idempotencyKey, confirm: _confirm, ...body }) =>
      api.mutate('PATCH', `/runs/${segment(runId)}/live`, idempotencyKey, body),
  );

  for (const action of ['halt', 'kill']) {
    server.registerTool(
      `agent_live_run_${action}`,
      {
        title: action === 'halt' ? 'Halt a live run' : 'Kill a live run',
        description:
          (action === 'halt' ? 'Halt one run.' : 'Emergency stop one run with the kill switch.') +
          ' Requests cancellation of real orders. Positions stay open. Check agent_live_reconciliation for final receipts.',
        inputSchema: z.strictObject({
          ...write,
          runId: agentId,
          reason: reasonArg,
          confirm: z.literal(true).optional(),
        }),
        annotations: DESTRUCTIVE,
      },
      // A stop needs no second prompt, but the HTTP contract still requires confirmation.
      async ({ runId, idempotencyKey, reason }) =>
        api.mutate('POST', `/runs/${segment(runId)}/live/${action}`, idempotencyKey, {
          confirm: true,
          reason,
        }),
    );
  }

  if (deps.enableTrade !== true) return;
  server.registerTool(
    'agent_live_run_start',
    {
      title: 'Start a live trading run',
      description:
        'Start trading real money. Review all six caps, policy and bindings with the user first. They must match the passed readiness check.',
      inputSchema: settingsSchema
        .extend({ ...liveAction, readinessId: agentId })
        .refine(withinExposure, exposureMessage),
      annotations: DESTRUCTIVE,
    },
    async ({ strategyId, revision, readinessId, idempotencyKey, confirm, ...settings }) =>
      api.mutate('POST', `/strategies/${segment(strategyId)}/live/runs`, idempotencyKey, {
        revision,
        readinessId,
        mode: 'live',
        confirm,
        live: { ...settings, confirmLive: 'START_LIVE_TRADING' },
      }),
  );
}
