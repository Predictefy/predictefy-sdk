// TA1B Check 7 MCP parity suite: open-prompt strategy creation (newAgent: {} without requiring
// templateSlug), kind: 'series' rolling market targets, directional-rule@1, directional strategy
// type, seconds parameter units, proposal-only apply with idempotency key, secret-free output,
// and adversarial rejection of invalid series target fields. Zero network.
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from '@jest/globals';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  AGENT_PARAM_UNITS,
  AGENT_STRATEGY_TYPES,
  SERIES_OUTCOME_ROLES,
  assistantMessageBodySchema,
  createMcpServer,
  registerAgentsAssistantTools,
  registerAgentsV2Tools,
  seriesTargetSchema,
  validateAgentTarget,
  validateDefinitionTargets,
  validateSeriesTarget,
  type AgentToolDeps,
} from '../src/index.js';
import { callTool, fakeFetch, ok, parseUrl } from './helpers.js';

const PROPOSAL_ID = '6b1f0c52-8d0e-4c57-9a2b-3f7d5e1c9a11';
const STRATEGY_ID = '7d3f8a52-1b0c-4e65-8a91-3c5d7e9f1b22';
const T = '2026-12-28T18:00:00.000Z';
const HASH = 'ab'.repeat(32);

const SERIES_TARGET = {
  kind: 'series',
  venue: 'example_venue',
  seriesId: 'btc-5m-up-down',
  intervalSeconds: 300,
  outcomeRole: 'up',
};

const DIRECTIONAL_DEFINITION = {
  schemaVersion: 1,
  template: 'directional-rule@1',
  nodes: [
    { id: 'data', type: 'Data', adapter: 'series_book@1', out: 'Book' },
    { id: 'strat', type: 'Strategy', adapter: 'directional-rule@1', in: 'Book', out: 'Signal' },
    { id: 'order', type: 'Order', in: 'Signal', mode: 'paper' },
  ],
  edges: [
    ['data', 'strat'],
    ['strat', 'order'],
  ],
  params: {
    windowSeconds: 30,
    entryPriceCents: 90,
  },
  venues: ['example_venue'],
  targets: [SERIES_TARGET],
  permissionRefs: [],
};

const DIRECTIONAL_PROPOSAL = {
  id: PROPOSAL_ID,
  status: 'proposed',
  strategyId: null,
  baseRevision: null,
  baseDefinitionHash: null,
  newAgent: { templateSlug: 'directional-rule' },
  before: null,
  after: DIRECTIONAL_DEFINITION,
  changes: [
    {
      op: 'set_param',
      path: '/params/windowSeconds',
      before: null,
      after: 30,
      label: 'Entry window',
      unit: 'seconds',
    },
    {
      op: 'set_param',
      path: '/params/entryPriceCents',
      before: null,
      after: 90,
      label: 'Entry price threshold',
      unit: 'cents',
    },
    {
      op: 'add_target',
      path: '/targets',
      before: null,
      after: SERIES_TARGET,
      label: 'Rolling 5m series',
      unit: null,
    },
  ],
  explanation:
    'Buy Up at or above 90c within the final 30 seconds of each 5-minute rolling window.',
  riskImpact: {
    level: 'neutral',
    exposureCents: { before: null, after: 1000 },
    lossCents: { before: null, after: 1000 },
    modeChange: null,
    notes: [],
  },
  expiresAt: T,
  createdAt: T,
  appliedStrategyId: null,
  appliedRevision: null,
};

interface SentRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  query?: unknown;
  body?: unknown;
}

let closeServer: (() => Promise<void>) | undefined;
afterEach(async () => {
  await closeServer?.();
  closeServer = undefined;
});

async function connectRig(options: { readOnly?: boolean; http?: Response[] } = {}) {
  const secret = 'sec_' + randomUUID().replace(/-/g, '');
  const apiKey = 'pfy_test_' + randomUUID().replace(/-/g, '');
  const sent: SentRequest[] = [];
  const replies: unknown[] = [];
  const transport = fakeFetch(...(options.http ?? []));
  const server = createMcpServer({
    apiKey,
    fetch: transport.fn,
    enableTrade: false,
    readOnly: options.readOnly ?? false,
  });
  const deps: AgentToolDeps = {
    readOnly: options.readOnly ?? false,
    enableTrade: false,
    secrets: [secret, apiKey],
    async request(method, path, requestOptions) {
      sent.push({ method, path, ...requestOptions });
      const next = replies.shift();
      if (next instanceof Error) throw next;
      if (next === undefined) throw new Error('Unexpected request');
      return { data: next };
    },
    async run(work) {
      try {
        return { content: [{ type: 'text', text: await work() }] };
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: String(error) }] };
      }
    },
  };
  registerAgentsV2Tools(server, deps);
  registerAgentsAssistantTools(server, deps);
  const client = new Client({ name: 'ta1b-mcp-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
  closeServer = async () => {
    await client.close();
    await server.close();
  };
  const call = (name: string, args: Record<string, unknown>) => callTool(client, name, args);
  return { client, sent, replies, call, http: transport.calls, secret, apiKey };
}

describe('TA1B MCP open-prompt builder, rolling series target, directional type, and seconds unit', () => {
  it('supports open-prompt assistant creation without templateSlug, strictly proposal-only and secret-free', async () => {
    const { call, sent, replies, secret, apiKey } = await connectRig();
    const promptText =
      'Buy Up on the 5-minute BTC rolling series when price reaches 90c in the final 30 seconds';
    const key = 'ta1b-mcp-open-' + randomUUID();
    replies.push({
      reply: {
        kind: 'proposal',
        text: 'Drafted directional-rule@1 for the rolling 5-minute series.',
      },
      proposal: {
        ...DIRECTIONAL_PROPOSAL,
        note: `leaked ${secret}`,
        apiSecret: apiKey,
      },
    });

    const result = await call('agent_assistant_propose', {
      idempotencyKey: key,
      newAgent: {},
      message: promptText,
    });

    expect(result.isError).toBe(false);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({
      method: 'POST',
      path: '/api/platform/v1/agents/assistant/messages',
      headers: {
        'Idempotency-Key': key,
      },
      body: {
        newAgent: {},
        message: promptText,
      },
    });
    expect(result.json).toMatchObject({
      data: {
        reply: { kind: 'proposal' },
        proposal: {
          id: PROPOSAL_ID,
          status: 'proposed',
          after: {
            template: 'directional-rule@1',
            params: { windowSeconds: 30, entryPriceCents: 90 },
            targets: [SERIES_TARGET],
          },
          changes: expect.arrayContaining([
            expect.objectContaining({ path: '/params/windowSeconds', after: 30, unit: 'seconds' }),
            expect.objectContaining({ path: '/params/entryPriceCents', after: 90, unit: 'cents' }),
          ]),
        },
      },
    });
    for (const leaked of [secret, apiKey, key]) {
      expect(result.text).not.toContain(leaked);
    }
  });

  it('supports explicit proposal-only apply with idempotency key in both assistant and v2 approval tools', async () => {
    const { call, sent, replies, apiKey } = await connectRig();
    const applyKey1 = 'ta1b-apply-1-' + randomUUID();
    replies.push({ proposal: DIRECTIONAL_PROPOSAL });
    replies.push({
      strategy: { id: STRATEGY_ID, name: 'BTC 5m Up Late Entry', type: 'directional' },
      revision: { strategyId: STRATEGY_ID, revision: 1, proposalId: PROPOSAL_ID },
    });

    const applied = await call('agent_assistant_proposal_apply', {
      proposalId: PROPOSAL_ID,
      idempotencyKey: applyKey1,
      confirm: true,
      expectedParentRevision: null,
      baseDefinitionHash: null,
      name: 'BTC 5m Up Late Entry',
    });

    expect(applied.isError).toBe(false);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toEqual({
      method: 'GET',
      path: `/api/platform/v1/agents/proposals/${PROPOSAL_ID}`,
      headers: {},
    });
    expect(sent[1]).toEqual({
      method: 'POST',
      path: `/api/platform/v1/agents/proposals/${PROPOSAL_ID}/apply`,
      headers: {
        'Idempotency-Key': applyKey1,
      },
      body: { expectedParentRevision: null, name: 'BTC 5m Up Late Entry' },
    });
    expect(applied.text).not.toContain(apiKey);

    sent.length = 0;
    const applyKey2 = 'ta1b-apply-2-' + randomUUID();
    for (const unconfirmedArgs of [
      {
        proposalId: PROPOSAL_ID,
        idempotencyKey: applyKey2,
        expectedParentRevision: null,
        baseDefinitionHash: null,
        name: 'BTC 5m Up V2',
      },
      {
        proposalId: PROPOSAL_ID,
        idempotencyKey: applyKey2,
        confirm: false,
        expectedParentRevision: null,
        baseDefinitionHash: null,
        name: 'BTC 5m Up V2',
      },
    ]) {
      const rejected = await call('agent_v2_proposal_approve', unconfirmedArgs);
      expect(rejected.isError).toBe(true);
    }
    expect(sent).toHaveLength(0);

    replies.push({ proposal: DIRECTIONAL_PROPOSAL });
    replies.push({
      strategy: { id: STRATEGY_ID, name: 'BTC 5m Up V2', type: 'directional' },
      revision: { strategyId: STRATEGY_ID, revision: 1, proposalId: PROPOSAL_ID },
    });

    const v2Applied = await call('agent_v2_proposal_approve', {
      proposalId: PROPOSAL_ID,
      idempotencyKey: applyKey2,
      confirm: true,
      expectedParentRevision: null,
      baseDefinitionHash: null,
      name: 'BTC 5m Up V2',
    });
    expect(v2Applied.isError).toBe(false);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual({
      method: 'POST',
      path: `/v1/agents/proposals/${PROPOSAL_ID}/apply`,
      headers: {
        'X-Predictefy-Agents-Contract': 'agents-v2',
        'Idempotency-Key': applyKey2,
      },
      body: { expectedParentRevision: null, name: 'BTC 5m Up V2' },
    });
  });

  it('rejects control characters in assistant history fail-closed before calling /assistant/messages', async () => {
    const { call, sent } = await connectRig();
    const key = 'ta1b-history-ctrl-' + randomUUID();

    for (const badText of ['buy\u0000now', 'hello\u0007world', 'escape\u001bseq']) {
      const result = await call('agent_assistant_propose', {
        idempotencyKey: key,
        newAgent: {},
        message: 'Create a directional strategy',
        history: [{ role: 'user', text: badText }],
      });
      expect(result.isError).toBe(true);
      expect(
        assistantMessageBodySchema.safeParse({
          newAgent: {},
          message: 'Create a directional strategy',
          history: [{ role: 'user', text: badText }],
        }).success,
      ).toBe(false);
    }
    expect(sent).toHaveLength(0);

    expect(
      assistantMessageBodySchema.safeParse({
        newAgent: {},
        message: 'Create a directional strategy',
        history: [{ role: 'user', text: 'line 1\nline 2\tindented\r\n' }],
      }).success,
    ).toBe(true);
  });

  it('refuses unconfirmed, unkeyed, or mixed apply inputs and rejects proposals with invalid series targets before applying', async () => {
    const { call, sent, replies } = await connectRig();
    const key = 'ta1b-guard-' + randomUUID();

    for (const badArgs of [
      {
        proposalId: PROPOSAL_ID,
        idempotencyKey: key,
        expectedParentRevision: null,
        baseDefinitionHash: null,
      },
      {
        proposalId: PROPOSAL_ID,
        idempotencyKey: key,
        confirm: false,
        expectedParentRevision: null,
        baseDefinitionHash: null,
      },
      {
        proposalId: PROPOSAL_ID,
        confirm: true,
        expectedParentRevision: null,
        baseDefinitionHash: null,
      },
      {
        proposalId: PROPOSAL_ID,
        idempotencyKey: key,
        confirm: true,
        expectedParentRevision: null,
        baseDefinitionHash: HASH,
      },
      {
        proposalId: PROPOSAL_ID,
        idempotencyKey: key,
        confirm: true,
        expectedParentRevision: 1,
        baseDefinitionHash: null,
      },
    ]) {
      const res = await call('agent_assistant_proposal_apply', badArgs);
      expect([badArgs, res.isError]).toEqual([badArgs, true]);
    }
    expect(sent).toHaveLength(0);

    for (const badTarget of [
      { ...SERIES_TARGET, intervalSeconds: 0 },
      { ...SERIES_TARGET, intervalSeconds: -60 },
      { ...SERIES_TARGET, outcomeRole: 'short' },
    ]) {
      replies.push({
        proposal: {
          ...DIRECTIONAL_PROPOSAL,
          after: { ...DIRECTIONAL_DEFINITION, targets: [badTarget] },
        },
      });
      const res = await call('agent_assistant_proposal_apply', {
        proposalId: PROPOSAL_ID,
        idempotencyKey: key,
        confirm: true,
        expectedParentRevision: null,
        baseDefinitionHash: null,
      });
      expect(res.isError).toBe(true);
      expect(res.text).toContain('Invalid proposal target');
    }
    expect(sent.map((entry) => entry.method)).toEqual(['GET', 'GET', 'GET']);
  });

  it('forwards type: directional on agents_list_templates and omits assistant writes in read-only mode', async () => {
    const { call, http } = await connectRig({
      http: [
        ok({
          templates: [
            {
              id: STRATEGY_ID,
              slug: 'directional-rule',
              name: 'Directional rule',
              type: 'directional',
              venues: ['example_venue'],
              mode: 'paper',
              headRevision: 1,
            },
          ],
          page: { nextCursor: null, limit: 25 },
        }),
      ],
    });
    const list = await call('agents_list_templates', { type: 'directional' });
    expect(list.isError).toBe(false);
    expect(http).toHaveLength(1);
    const { path, params } = parseUrl(http[0]!.url);
    expect(path).toBe('/v1/agents/templates');
    expect(params.get('type')).toBe('directional');
    expect(list.json).toMatchObject({
      data: [{ slug: 'directional-rule', type: 'directional' }],
    });

    await closeServer?.();
    closeServer = undefined;

    const ro = await connectRig({ readOnly: true });
    const names = (await ro.client.listTools()).tools.map((tool) => tool.name);
    expect(names).toContain('agent_assistant_proposal_get');
    expect(names).not.toContain('agent_assistant_propose');
    expect(names).not.toContain('agent_assistant_proposal_apply');
    expect(names).not.toContain('agent_assistant_proposal_reject');
  });
});

describe('TA1B MCP pure boundary schemas and validators', () => {
  it('accepts all valid strategy types, parameter units, outcome roles, and series targets', () => {
    expect(AGENT_STRATEGY_TYPES).toContain('directional');
    expect(AGENT_PARAM_UNITS).toContain('seconds');
    for (const outcomeRole of SERIES_OUTCOME_ROLES) {
      expect(seriesTargetSchema.safeParse({ ...SERIES_TARGET, outcomeRole }).success).toBe(true);
      expect(validateSeriesTarget({ ...SERIES_TARGET, outcomeRole }).ok).toBe(true);
      expect(validateAgentTarget({ ...SERIES_TARGET, outcomeRole }).ok).toBe(true);
    }
    expect(validateDefinitionTargets(DIRECTIONAL_DEFINITION).ok).toBe(true);
  });

  it('rejects invalid series fields, extreme floats, sparse arrays, blank IDs, and unsafe keys', () => {
    for (const bad of [
      null,
      undefined,
      [],
      'series',
      { ...SERIES_TARGET, intervalSeconds: 0 },
      { ...SERIES_TARGET, intervalSeconds: -1 },
      { ...SERIES_TARGET, intervalSeconds: -300 },
      { ...SERIES_TARGET, intervalSeconds: 1.5 },
      { ...SERIES_TARGET, intervalSeconds: NaN },
      { ...SERIES_TARGET, intervalSeconds: Infinity },
      { ...SERIES_TARGET, intervalSeconds: -Infinity },
      { ...SERIES_TARGET, intervalSeconds: Number.MAX_VALUE },
      { ...SERIES_TARGET, intervalSeconds: 31_536_001 },
      { ...SERIES_TARGET, intervalSeconds: '300' },
      { ...SERIES_TARGET, outcomeRole: 'long' },
      { ...SERIES_TARGET, outcomeRole: 'short' },
      { ...SERIES_TARGET, outcomeRole: 'UP' },
      { ...SERIES_TARGET, outcomeRole: '' },
      { ...SERIES_TARGET, outcomeRole: null },
      { ...SERIES_TARGET, venue: '' },
      { ...SERIES_TARGET, venue: 'BAD-VENUE' },
      { ...SERIES_TARGET, seriesId: '' },
      { ...SERIES_TARGET, seriesId: '  ' },
      { ...SERIES_TARGET, seriesId: ' btc-5m' },
      { ...SERIES_TARGET, seriesId: 'btc\n5m' },
      { ...SERIES_TARGET, extra: true },
      Object.defineProperty({ ...SERIES_TARGET }, '__proto__', { value: {}, enumerable: true }),
    ]) {
      expect(validateSeriesTarget(bad).ok).toBe(false);
    }

    const sparseTargets = new Array<unknown>(2);
    sparseTargets[1] = SERIES_TARGET;
    expect(validateDefinitionTargets({ targets: sparseTargets }).ok).toBe(false);
    expect(validateDefinitionTargets({ targets: [null] }).ok).toBe(false);
    expect(validateDefinitionTargets(null).ok).toBe(false);

    const sparseWatchlist = new Array<unknown>(2);
    sparseWatchlist[1] = { venue: 'example_venue', marketId: 'm-1' };
    expect(validateAgentTarget({ kind: 'watchlist', markets: sparseWatchlist }).ok).toBe(false);
  });
});
