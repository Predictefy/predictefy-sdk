import { describe, expect, it } from '@jest/globals';
import {
  AgentsAssistantClient,
  NetworkError,
  NotFoundError,
  PlatformUnavailableError,
  ValidationError,
  type AgentApplyProposalParams,
  type AgentApplyProposalResult,
  type AgentAssistantHistoryTurn,
  type AgentAssistantMessageParams,
  type AgentAssistantProposal,
  type AgentAssistantProposalChange,
  type AgentAssistantResult,
  type AgentAssistantRiskImpact,
  type AgentsAssistantClientOptions,
  type AgentSeriesTarget,
  type AgentStrategyDefinition,
} from '../src/index.js';
import { fakeFetch, jsonResponse } from './helpers.js';

const BASE_URL = 'https://portal.predictefy.invalid';
const PROPOSAL_ID = '00000000-0000-4000-8000-000000000002';
const STRATEGY_ID = '00000000-0000-4000-8000-000000000001';
const NOW = '2026-12-29T00:00:00.000Z';
const EXPIRES_AT = '2026-12-29T01:00:00.000Z';
const DEFINITION_HASH = 'a'.repeat(64);
const TAFCIR_PROMPT =
  'Build a Polymarket BTC 5-minute bot that buys Up in the last 30 seconds when the ask price is 90 cents or higher.';

const seriesTarget: AgentSeriesTarget = {
  kind: 'series',
  venue: 'polymarket',
  seriesId: 'btc-up-or-down-5m',
  intervalSeconds: 300,
  outcomeRole: 'up',
};

const strategyDefinition: AgentStrategyDefinition = {
  schemaVersion: 1,
  template: 'directional-rule@1',
  nodes: [{ id: 'order', type: 'Order', in: 'Signal', mode: 'paper' }],
  edges: [],
  params: { windowSeconds: 30, entryPriceCents: 90, sizeContracts: 10 },
  venues: ['polymarket'],
  targets: [seriesTarget],
  permissionRefs: [],
};

const proposalChanges: AgentAssistantProposalChange[] = [
  {
    op: 'add_target',
    path: '/targets',
    before: null,
    after: seriesTarget,
    label: 'BTC 5m rolling series',
    unit: null,
  },
  {
    op: 'set_param',
    path: '/params/windowSeconds',
    before: null,
    after: 30,
    label: 'Countdown window',
    unit: 'seconds',
  },
];

const riskImpact: AgentAssistantRiskImpact = {
  level: 'neutral',
  exposureCents: { before: null, after: 900 },
  lossCents: { before: null, after: 900 },
  modeChange: null,
  notes: ['Paper mode only.'],
};

const sampleProposal: AgentAssistantProposal = {
  id: PROPOSAL_ID,
  status: 'proposed',
  strategyId: null,
  baseRevision: null,
  baseDefinitionHash: null,
  newAgent: { templateSlug: 'directional-rule' },
  before: null,
  after: strategyDefinition,
  changes: proposalChanges,
  explanation: 'Drafted a Polymarket BTC 5m final-30s Up paper strategy.',
  riskImpact,
  expiresAt: EXPIRES_AT,
  createdAt: NOW,
  appliedStrategyId: null,
  appliedRevision: null,
};

function portalOk(data: object, status = 200): Response {
  return jsonResponse({ ok: true, data }, { status });
}

function createClient(fn: typeof fetch): AgentsAssistantClient {
  const options: AgentsAssistantClientOptions = { baseUrl: BASE_URL, fetch: fn };
  return new AgentsAssistantClient(options);
}

function callUntyped(
  client: AgentsAssistantClient,
  method: keyof AgentsAssistantClient,
  args: unknown[],
): Promise<unknown> {
  const fn: unknown = Reflect.get(client, method);
  if (typeof fn !== 'function') {
    throw new Error(`Expected ${method} to be a function`);
  }
  return Promise.resolve(Reflect.apply(fn, client, args));
}

describe('AgentsAssistantClient', () => {
  describe('sendAssistantMessage', () => {
    it('drafts a newAgent proposal for the Tafcir BTC 5m prompt and round-trips kind: series targets', async () => {
      const wireResult: AgentAssistantResult = {
        reply: { kind: 'proposal', text: sampleProposal.explanation },
        proposal: sampleProposal,
      };
      const { fn, calls } = fakeFetch(portalOk(wireResult));
      const assistant = createClient(fn);
      const params: AgentAssistantMessageParams = {
        newAgent: {},
        message: TAFCIR_PROMPT,
        idempotencyKey: 'tafcir-draft-1',
      };

      const result = await assistant.sendAssistantMessage(params);

      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        method: 'POST',
        url: `${BASE_URL}/api/platform/v1/agents/assistant/messages`,
        headers: { 'idempotency-key': 'tafcir-draft-1' },
      });
      expect(JSON.parse(calls[0]?.body ?? '')).toEqual({
        newAgent: {},
        message: TAFCIR_PROMPT,
      });
      expect(result).toEqual(wireResult);
      expect(result.proposal?.after.targets).toEqual([seriesTarget]);
      expect(result.proposal?.after.targets[0]?.kind).toBe('series');
    });

    it('sends strategyId and baseRevision edits and strips extra caller properties from history turns', async () => {
      const editProposal: AgentAssistantProposal = {
        ...sampleProposal,
        strategyId: STRATEGY_ID,
        baseRevision: 4,
        baseDefinitionHash: DEFINITION_HASH,
        newAgent: null,
        before: strategyDefinition,
      };
      const wireResult: AgentAssistantResult = {
        reply: { kind: 'proposal', text: 'Lowered entry price to 88 cents.' },
        proposal: editProposal,
      };
      const { fn, calls } = fakeFetch(portalOk(wireResult));
      const assistant = createClient(fn);

      const userTurnWithSecrets: AgentAssistantHistoryTurn & {
        apiKey: string;
        authorization: string;
        cookie: string;
        toJSON: () => Record<string, string>;
      } = {
        role: 'user',
        text: 'Use paper mode only.',
        apiKey: 'pk_live_secret_value',
        authorization: 'Bearer secret-portal-token',
        cookie: 'privy-token=secret-cookie',
        toJSON: () => ({ role: 'user', text: 'hijacked', apiKey: 'leaked' }),
      };
      const assistantTurnWithSecrets: AgentAssistantHistoryTurn & {
        authorization: string;
        sessionSecret: string;
      } = {
        role: 'assistant',
        text: 'Ready to adjust your BTC 5m bot.',
        authorization: 'Bearer second-secret',
        sessionSecret: 'internal-secret',
      };

      const history: AgentAssistantHistoryTurn[] = [userTurnWithSecrets, assistantTurnWithSecrets];
      const result = await assistant.sendAssistantMessage({
        strategyId: STRATEGY_ID,
        baseRevision: 4,
        message: 'Change the ask threshold to 88 cents.',
        history,
        idempotencyKey: 'edit-draft-1',
      });

      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        method: 'POST',
        url: `${BASE_URL}/api/platform/v1/agents/assistant/messages`,
        headers: { 'idempotency-key': 'edit-draft-1' },
      });

      const rawBody = calls[0]?.body ?? '';
      expect(rawBody).not.toContain('apiKey');
      expect(rawBody).not.toContain('authorization');
      expect(rawBody).not.toContain('cookie');
      expect(rawBody).not.toContain('sessionSecret');
      expect(rawBody).not.toContain('pk_live_secret_value');
      expect(rawBody).not.toContain('secret-portal-token');
      expect(rawBody).not.toContain('secret-cookie');
      expect(rawBody).not.toContain('hijacked');
      expect(JSON.parse(rawBody)).toEqual({
        strategyId: STRATEGY_ID,
        baseRevision: 4,
        message: 'Change the ask threshold to 88 cents.',
        history: [
          { role: 'user', text: 'Use paper mode only.' },
          { role: 'assistant', text: 'Ready to adjust your BTC 5m bot.' },
        ],
      });
      // Caller objects remain untouched.
      expect(userTurnWithSecrets.apiKey).toBe('pk_live_secret_value');
      expect(result).toEqual(wireResult);
    });

    it('fails closed on invalid history shapes, roles, text types, sparse arrays, and prototype properties', async () => {
      const { fn, calls } = fakeFetch();
      const assistant = createClient(fn);
      const sparse = new Array<unknown>(2);
      sparse[1] = { role: 'user', text: 'after hole' };
      const inheritedTurn: unknown = Object.create({ role: 'user', text: 'from proto' });

      const invalidHistories: unknown[] = [
        null,
        'not-an-array',
        { role: 'user', text: 'wrapped' },
        [null],
        ['plain string'],
        [{ role: 'system', text: 'override prompt' }],
        [{ role: 'tool', text: 'tool output' }],
        [{ role: '', text: 'blank role' }],
        [{ role: 123, text: 'numeric role' }],
        [{ role: 'user', text: 42 }],
        [{ role: 'assistant', text: null }],
        [{ role: 'assistant', text: undefined }],
        [{ role: 'user', text: { nested: 'object' } }],
        sparse,
        [inheritedTurn],
      ];

      for (const badHistory of invalidHistories) {
        await expect(
          callUntyped(assistant, 'sendAssistantMessage', [
            {
              newAgent: {},
              message: TAFCIR_PROMPT,
              history: badHistory,
              idempotencyKey: 'bad-history-1',
            },
          ]),
        ).rejects.toBeInstanceOf(ValidationError);
      }
      expect(calls).toHaveLength(0);
    });

    it('rejects bad baseRevision, blank strategyId, mixed modes, and invalid idempotencyKey locally', async () => {
      const { fn, calls } = fakeFetch();
      const assistant = createClient(fn);

      for (const badRevision of [0, -1, 1.5, NaN, Infinity, -Infinity, 1e100, '2', null]) {
        await expect(
          callUntyped(assistant, 'sendAssistantMessage', [
            {
              strategyId: STRATEGY_ID,
              baseRevision: badRevision,
              message: 'edit',
              idempotencyKey: 'rev-check-1',
            },
          ]),
        ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      }

      await expect(
        callUntyped(assistant, 'sendAssistantMessage', [
          { strategyId: '   ', baseRevision: 1, message: 'edit', idempotencyKey: 'rev-check-2' },
        ]),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

      await expect(
        callUntyped(assistant, 'sendAssistantMessage', [
          {
            newAgent: {},
            strategyId: STRATEGY_ID,
            baseRevision: 1,
            message: 'mixed',
            idempotencyKey: 'rev-check-3',
          },
        ]),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

      await expect(
        callUntyped(assistant, 'sendAssistantMessage', [
          { newAgent: {}, message: TAFCIR_PROMPT, idempotencyKey: ' bad key ' },
        ]),
      ).rejects.toMatchObject({ code: 'INVALID_IDEMPOTENCY_KEY' });

      expect(calls).toHaveLength(0);
    });
  });

  describe('getProposal', () => {
    it('fetches a proposal by id and preserves kind: series rolling targets', async () => {
      const { fn, calls } = fakeFetch(portalOk({ proposal: sampleProposal }));
      const assistant = createClient(fn);

      const proposal = await assistant.getProposal(PROPOSAL_ID);

      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        method: 'GET',
        url: `${BASE_URL}/api/platform/v1/agents/proposals/${PROPOSAL_ID}`,
      });
      expect(proposal).toEqual(sampleProposal);
      expect(proposal.after.targets).toEqual([seriesTarget]);
    });

    it('rejects blank and path-traversal proposal IDs locally without sending a request', async () => {
      const { fn, calls } = fakeFetch();
      const assistant = createClient(fn);

      for (const blank of ['', '   ', undefined, null, 42]) {
        await expect(callUntyped(assistant, 'getProposal', [blank])).rejects.toMatchObject({
          code: 'VALIDATION_ERROR',
        });
      }
      for (const badId of [
        '.',
        '..',
        '../other',
        'a/b',
        'a\\b',
        '%2e%2e',
        '%2f',
        ' padded',
        'padded ',
      ]) {
        await expect(assistant.getProposal(badId)).rejects.toMatchObject({
          code: 'INVALID_PATH_SEGMENT',
        });
      }
      expect(calls).toHaveLength(0);
    });

    it('maps 503 unavailable, 404 not found, and malformed envelopes', async () => {
      const { fn } = fakeFetch(
        jsonResponse(
          { ok: false, error: { code: 'ASSISTANT_UNAVAILABLE', message: 'down', retryable: true } },
          { status: 503 },
        ),
        jsonResponse(
          {
            ok: false,
            error: { code: 'PROPOSAL_NOT_FOUND', message: 'not found', retryable: false },
          },
          { status: 404 },
        ),
        jsonResponse({ ok: true, data: {} }),
        jsonResponse({ ok: true, data: { proposal: null } }),
        jsonResponse({ ok: false, data: { proposal: sampleProposal } }),
        jsonResponse({ success: true, data: { proposal: sampleProposal } }),
        new Response('not json', { status: 200 }),
      );
      const assistant = createClient(fn);

      await expect(assistant.getProposal(PROPOSAL_ID)).rejects.toBeInstanceOf(
        PlatformUnavailableError,
      );
      await expect(assistant.getProposal(PROPOSAL_ID)).rejects.toBeInstanceOf(NotFoundError);
      for (let i = 0; i < 5; i++) {
        await expect(assistant.getProposal(PROPOSAL_ID)).rejects.toMatchObject({
          name: NetworkError.name,
          code: 'INVALID_RESPONSE',
        });
      }
    });
  });

  describe('applyProposal', () => {
    it('sends idempotency-key header and returns saved strategy and revision', async () => {
      const revision = {
        strategyId: STRATEGY_ID,
        revision: 1,
        parentRevision: null,
        definitionHash: DEFINITION_HASH,
        proposalId: PROPOSAL_ID,
        source: 'assistant',
        schemaVersion: 1,
        definition: strategyDefinition,
        message: null,
        createdAt: NOW,
        validation: {
          status: 'valid',
          validatorVersion: 'v1',
          registryVersion: 'v1',
          warnings: [],
        },
      };
      const strategy = { id: STRATEGY_ID, type: 'directional', head: revision };
      const { fn, calls } = fakeFetch(portalOk({ strategy, revision }, 201));
      const assistant = createClient(fn);
      const params: AgentApplyProposalParams = {
        expectedParentRevision: null,
        name: 'BTC 5m final-30s Up bot',
        idempotencyKey: 'apply-key-1',
      };

      const saved: AgentApplyProposalResult = await assistant.applyProposal(PROPOSAL_ID, params);

      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        method: 'POST',
        url: `${BASE_URL}/api/platform/v1/agents/proposals/${PROPOSAL_ID}/apply`,
        headers: { 'idempotency-key': 'apply-key-1' },
      });
      expect(JSON.parse(calls[0]?.body ?? '')).toEqual({
        expectedParentRevision: null,
        name: 'BTC 5m final-30s Up bot',
      });
      expect(saved.revision.definition.targets).toEqual([seriesTarget]);
    });

    it('rejects invalid path-traversal IDs, bad idempotency keys, and bad parent revisions locally', async () => {
      const { fn, calls } = fakeFetch();
      const assistant = createClient(fn);

      for (const badId of ['.', '..', '../other', 'a/b', '%2e%2e', ' prop ']) {
        await expect(
          assistant.applyProposal(badId, {
            expectedParentRevision: null,
            idempotencyKey: 'apply-key-2',
          }),
        ).rejects.toMatchObject({ code: 'INVALID_PATH_SEGMENT' });
      }
      await expect(
        assistant.applyProposal(PROPOSAL_ID, {
          expectedParentRevision: null,
          idempotencyKey: 'bad,key',
        }),
      ).rejects.toMatchObject({ code: 'INVALID_IDEMPOTENCY_KEY' });
      for (const badParent of [0, -1, 1.5, NaN, Infinity]) {
        await expect(
          assistant.applyProposal(PROPOSAL_ID, {
            expectedParentRevision: badParent,
            idempotencyKey: 'apply-key-3',
          }),
        ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      }
      expect(calls).toHaveLength(0);
    });

    it('maps 503 unavailable and malformed envelopes on applyProposal', async () => {
      const { fn } = fakeFetch(
        jsonResponse({ ok: false, error: { code: 'ASSISTANT_UNAVAILABLE' } }, { status: 503 }),
        jsonResponse({ ok: false, data: {} }),
        jsonResponse({ ok: true, data: null }),
      );
      const assistant = createClient(fn);
      const params: AgentApplyProposalParams = {
        expectedParentRevision: null,
        idempotencyKey: 'apply-err-1',
      };

      await expect(assistant.applyProposal(PROPOSAL_ID, params)).rejects.toBeInstanceOf(
        PlatformUnavailableError,
      );
      await expect(assistant.applyProposal(PROPOSAL_ID, params)).rejects.toMatchObject({
        code: 'INVALID_RESPONSE',
      });
      await expect(assistant.applyProposal(PROPOSAL_ID, params)).rejects.toMatchObject({
        code: 'INVALID_RESPONSE',
      });
    });
  });

  describe('rejectProposal', () => {
    it('posts to /proposals/{id}/reject with idempotency-key header and returns the rejected proposal', async () => {
      const rejectedProposal: AgentAssistantProposal = {
        ...sampleProposal,
        status: 'rejected',
      };
      const { fn, calls } = fakeFetch(portalOk({ proposal: rejectedProposal }));
      const assistant = createClient(fn);

      const result = await assistant.rejectProposal(PROPOSAL_ID, {
        idempotencyKey: 'reject-key-1',
      });

      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        method: 'POST',
        url: `${BASE_URL}/api/platform/v1/agents/proposals/${PROPOSAL_ID}/reject`,
        headers: { 'idempotency-key': 'reject-key-1' },
      });
      expect(JSON.parse(calls[0]?.body ?? '')).toEqual({});
      expect(result).toEqual(rejectedProposal);
      expect(result.status).toBe('rejected');
      expect(result.after.targets).toEqual([seriesTarget]);
    });

    it('rejects missing or invalid idempotency keys and invalid path-traversal IDs locally', async () => {
      const { fn, calls } = fakeFetch();
      const assistant = createClient(fn);

      await expect(assistant.rejectProposal(PROPOSAL_ID)).rejects.toMatchObject({
        code: 'INVALID_IDEMPOTENCY_KEY',
      });
      await expect(
        assistant.rejectProposal(PROPOSAL_ID, { idempotencyKey: ' ' }),
      ).rejects.toMatchObject({
        code: 'INVALID_IDEMPOTENCY_KEY',
      });
      for (const blank of ['', '   ', undefined, null]) {
        await expect(
          callUntyped(assistant, 'rejectProposal', [blank, { idempotencyKey: 'reject-key-2' }]),
        ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      }
      for (const badId of ['.', '..', '../other', 'a/b', 'a\\b', '%2e%2e', '%2f', ' prop ']) {
        await expect(
          assistant.rejectProposal(badId, { idempotencyKey: 'reject-key-2' }),
        ).rejects.toMatchObject({ code: 'INVALID_PATH_SEGMENT' });
      }
      expect(calls).toHaveLength(0);
    });

    it('maps 503 unavailable and malformed envelopes on rejectProposal', async () => {
      const { fn } = fakeFetch(
        jsonResponse({ ok: false, error: { code: 'ASSISTANT_UNAVAILABLE' } }, { status: 503 }),
        jsonResponse({ ok: true, data: {} }),
        jsonResponse({ ok: true, data: { proposal: 'not-an-object' } }),
        jsonResponse({ ok: false, data: { proposal: sampleProposal } }),
        jsonResponse({ success: true, data: { proposal: sampleProposal } }),
      );
      const assistant = createClient(fn);

      await expect(
        assistant.rejectProposal(PROPOSAL_ID, { idempotencyKey: 'reject-err-1' }),
      ).rejects.toBeInstanceOf(PlatformUnavailableError);

      for (let i = 0; i < 4; i++) {
        await expect(
          assistant.rejectProposal(PROPOSAL_ID, { idempotencyKey: 'reject-err-2' }),
        ).rejects.toMatchObject({
          name: NetworkError.name,
          code: 'INVALID_RESPONSE',
        });
      }
    });
  });
});
