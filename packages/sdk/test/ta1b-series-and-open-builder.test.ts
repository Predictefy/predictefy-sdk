import { describe, expect, it } from '@jest/globals';
import {
  AgentsAssistantClient,
  Predictefy,
  type AgentAssistantMessageParams,
  type AgentAssistantProposal,
  type AgentSchemaRegistry,
  type AgentSeriesTarget,
  type AgentStrategyDefinition,
  type AgentTarget,
} from '../src/index.js';
import { AgentsV2Client } from '../src/agents-v2.js';
import { hash, id, now, page, rules, schema, strategyId, summary } from './agents-v2-fixtures.js';
import { fakeFetch, jsonResponse, ok } from './helpers.js';

const baseUrl = 'https://portal.invalid';
const series: AgentSeriesTarget = {
  kind: 'series',
  venue: 'venue',
  seriesId: 'five-minute',
  intervalSeconds: 300,
  outcomeRole: 'up',
};
const definition: AgentStrategyDefinition = {
  schemaVersion: 1,
  template: 'directional-rule@1',
  nodes: [{ id: 'order', type: 'Order', in: 'Signal', mode: 'paper' }],
  edges: [],
  params: { windowSeconds: 30, entryPriceCents: 90 },
  venues: [series.venue],
  targets: [series],
  permissionRefs: [],
};
const proposal: AgentAssistantProposal = {
  id,
  status: 'proposed',
  strategyId: null,
  baseRevision: null,
  baseDefinitionHash: null,
  newAgent: { templateSlug: 'directional-rule' },
  before: null,
  after: definition,
  changes: [
    {
      op: 'add_target',
      path: '/targets',
      before: null,
      after: series,
      label: 'Series',
      unit: null,
    },
    {
      op: 'set_param',
      path: '/params/windowSeconds',
      before: null,
      after: 30,
      label: 'Window',
      unit: 'seconds',
    },
  ],
  explanation: 'Watch the last 30 seconds of each interval.',
  riskImpact: {
    level: 'neutral',
    exposureCents: { before: null, after: null },
    lossCents: { before: null, after: null },
    modeChange: null,
    notes: [],
  },
  expiresAt: rules.expiresAt,
  createdAt: now,
  appliedStrategyId: null,
  appliedRevision: null,
};
const message = 'Buy Up at 90 cents in the last 30 seconds of each five-minute market.';
const portal = (data: object, status = 200) => jsonResponse({ ok: true, data }, { status });

describe('TA1B strategy builder', () => {
  it('asks without a template and saves only after explicit approval', async () => {
    const revision = {
      strategyId,
      revision: 1,
      parentRevision: null,
      definitionHash: hash,
      proposalId: id,
      source: 'assistant',
      schemaVersion: 1,
      definition,
      message: null,
      createdAt: now,
      validation: { status: 'valid', validatorVersion: 'v1', registryVersion: 'v1', warnings: [] },
    };
    const strategy = { id: strategyId, type: 'directional', head: revision };
    const { fn, calls } = fakeFetch(
      portal({ reply: { kind: 'proposal', text: proposal.explanation }, proposal }),
      portal({ strategy, revision }, 201),
    );
    const assistant = new AgentsAssistantClient({ baseUrl, fetch: fn });
    const result = await assistant.sendAssistantMessage({
      newAgent: {},
      message,
      idempotencyKey: 'draft-1',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: 'POST',
      url: baseUrl + '/api/platform/v1/agents/assistant/messages',
      headers: { 'idempotency-key': 'draft-1' },
    });
    expect(JSON.parse(calls[0]?.body ?? '')).toEqual({ newAgent: {}, message });
    expect(result.reply.kind).toBe('proposal');
    expect(result.proposal).toEqual(proposal);
    if (!result.proposal) throw new Error('Expected a proposal');
    const saved = await assistant.applyProposal(result.proposal.id, {
      idempotencyKey: 'apply-1',
      expectedParentRevision: result.proposal.baseRevision,
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({
      method: 'POST',
      url: baseUrl + '/api/platform/v1/agents/proposals/' + id + '/apply',
      headers: { 'idempotency-key': 'apply-1' },
    });
    expect(JSON.parse(calls[1]?.body ?? '')).toEqual({ expectedParentRevision: null });
    expect(saved.strategy.type).toBe('directional');
    expect(saved.revision.validation.status).toBe('valid');
    expect(saved.revision.definition).toEqual(definition);
  });

  it('keeps explicit templates, history and clarification replies', async () => {
    const data = { reply: { kind: 'clarification', text: 'Which series?' }, proposal: null };
    const { fn, calls } = fakeFetch(portal(data));
    const assistant = new AgentsAssistantClient({ baseUrl, fetch: fn });
    const history: AgentAssistantMessageParams['history'] = [
      { role: 'user', text: 'Use paper trading.' },
    ];
    const body = {
      newAgent: { templateSlug: 'directional-rule' },
      message,
      history,
    };
    await expect(
      assistant.sendAssistantMessage({ ...body, idempotencyKey: 'draft-2' }),
    ).resolves.toEqual(data);
    expect(JSON.parse(calls[0]?.body ?? '')).toEqual(body);
  });

  it('refuses a blank proposal id or key before sending', async () => {
    const { fn, calls } = fakeFetch();
    const assistant = new AgentsAssistantClient({ baseUrl, fetch: fn });
    await expect(
      assistant.applyProposal(' ', { expectedParentRevision: null, idempotencyKey: 'apply-1' }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(
      assistant.applyProposal(id, { expectedParentRevision: null, idempotencyKey: ' ' }),
    ).rejects.toMatchObject({ code: 'INVALID_IDEMPOTENCY_KEY' });
    expect(calls).toHaveLength(0);
  });

  it('round-trips the original target shapes in a revision', async () => {
    const targets: AgentTarget[] = [
      { kind: 'cluster', clusterId: 'c' },
      { kind: 'outcome', venue: 'venue', marketId: 'm', outcomeId: 'o' },
      { kind: 'watchlist', markets: [{ venue: 'venue', marketId: 'm' }] },
    ];
    const legacy = {
      ...definition,
      template: 'cluster-scanner@1',
      params: { edgeCents: 2 },
      targets,
    };
    const { fn, calls } = fakeFetch(ok({ revision: { definition: legacy } }));
    const { agents } = new Predictefy({ apiKey: 'pk_test', fetch: fn });
    const { revision } = await agents.createRevision(strategyId, {
      definition: legacy,
      parentRevision: 1,
      idempotencyKey: 'revision-1',
    });
    expect(JSON.parse(calls[0]?.body ?? '')).toEqual({ definition: legacy, parentRevision: 1 });
    expect(revision.definition.targets).toEqual(targets);
  });

  it('accepts series in v2 definitions and diffs, directional summaries and seconds in the registry', async () => {
    const param: AgentSchemaRegistry['templates'][number]['params'][number] = {
      key: 'windowSeconds',
      label: 'Window',
      unit: 'seconds',
      category: 'strategy',
      tier: 'basic',
      default: 30,
    };
    const template = {
      key: definition.template,
      slug: 'directional-rule',
      params: [param],
      allowedModes: ['paper'],
      topology: { nodes: [], edges: [] },
    };
    const stored = {
      ...rules,
      ...proposal,
      kind: 'definition',
      origin: 'assistant',
      proposalHash: null,
    };
    const catalog = { ...summary, type: 'directional', templateKey: definition.template };
    const responses = [
      { proposal: stored },
      { strategies: [catalog], page },
      { schema: { ...schema, templates: [template] } },
    ];
    const agents = new AgentsV2Client({ request: async () => ({ data: responses.shift() }) });
    expect((await agents.getProposal(id)).proposal.after).toEqual(definition);
    expect((await agents.listStrategies()).strategies[0]?.type).toBe('directional');
    expect((await agents.getCapabilities()).schema.templates[0]?.params).toEqual([param]);
  });

  it.each([60, 300, 2_678_400])(
    'accepts valid series intervalSeconds %p in v2 alongside sub-minute windowSeconds',
    async (intervalSeconds) => {
      const validSeries = { ...series, intervalSeconds };
      const validDef = {
        ...definition,
        params: { windowSeconds: intervalSeconds === 60 ? 1 : 30, entryPriceCents: 90 },
        targets: [validSeries],
      };
      const stored = {
        ...rules,
        ...proposal,
        kind: 'definition',
        origin: 'assistant',
        proposalHash: null,
        after: validDef,
      };
      const agents = new AgentsV2Client({ request: async () => ({ data: { proposal: stored } }) });
      expect((await agents.getProposal(id)).proposal.after).toEqual(validDef);
    },
  );

  it.each([
    null,
    { ...series, seriesId: ' ' },
    { ...series, intervalSeconds: -1 },
    { ...series, intervalSeconds: 0 },
    { ...series, intervalSeconds: 1 },
    { ...series, intervalSeconds: 15 },
    { ...series, intervalSeconds: 30 },
    { ...series, intervalSeconds: 59 },
    { ...series, intervalSeconds: 60.5 },
    { ...series, intervalSeconds: Number.NaN },
    { ...series, intervalSeconds: Number.POSITIVE_INFINITY },
    { ...series, intervalSeconds: 2_678_401 },
    { ...series, intervalSeconds: 1e100 },
    { ...series, intervalSeconds: '300' },
    { ...series, intervalSeconds: null },
    { ...series, outcomeRole: 'other' },
  ])('rejects malformed series %j in v2', async (target) => {
    const stored = {
      ...rules,
      ...proposal,
      kind: 'definition',
      origin: 'assistant',
      proposalHash: null,
      after: { ...definition, targets: [target] },
    };
    const agents = new AgentsV2Client({ request: async () => ({ data: { proposal: stored } }) });
    await expect(agents.getProposal(id)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });
});
