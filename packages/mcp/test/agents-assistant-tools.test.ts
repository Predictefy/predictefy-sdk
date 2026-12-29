// TA1B Check 7: opt-in MCP assistant proposal tools parity, fail-closed confirm guards,
// path validation, adversarial boundary parsing, and 4558 error/payload redaction suite.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from '@jest/globals';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { PredictefyError } from '@predictefy/sdk';
import {
  assistantProposalApplySchema,
  assistantProposalGetSchema,
  assistantProposalRejectSchema,
  assistantProposeSchema,
} from '../src/agents-ta1b.js';
import { createMcpServer, registerAgentsAssistantTools, type AgentToolDeps } from '../src/index.js';
import { guardToolSchemas } from '../src/tool-shared.js';
import { callTool } from './helpers.js';

type Args = Record<string, unknown>;

const PROPOSAL_ID = '11111111-1111-4111-8111-111111111111';
const STRATEGY_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_ID = '33333333-3333-4333-8333-333333333333';
const BASE_HASH = 'a'.repeat(64);
const ALT_HASH = 'b'.repeat(64);
const BTC_5M_PROMPT =
  'Build a Polymarket BTC 5-minute bot that buys Up in the last 30 seconds when the ask price is 90 cents or higher.';

const BTC_5M_PROPOSAL = {
  id: PROPOSAL_ID,
  status: 'proposed',
  strategyId: null,
  baseRevision: null,
  baseDefinitionHash: null,
  newAgent: { templateSlug: 'directional-custom-rule' },
  before: null,
  after: {
    schemaVersion: 1,
    template: 'directional-rule@1',
    mode: 'paper',
    action: 'buy',
    venues: ['polymarket'],
    targets: [
      {
        kind: 'series',
        venue: 'polymarket',
        seriesId: 'btc-updown-5m',
        intervalSeconds: 300,
        outcomeRole: 'up',
      },
    ],
    params: {
      windowSeconds: 30,
      entryPriceCents: 90,
      sizeContracts: 10,
      maxSlippageCents: 2,
      maxAgeMs: 3000,
      maxOrdersPerInterval: 1,
      lossCents: 1000,
      exposureCents: 2500,
    },
  },
  changes: [],
  explanation: 'Drafts a paper-mode Polymarket BTC 5-minute final-30s Up rule.',
  riskImpact: {
    level: 'neutral',
    exposureCents: { before: null, after: 2500 },
    lossCents: { before: null, after: 1000 },
    modeChange: null,
    notes: [],
  },
  expiresAt: '2026-12-29T00:30:00Z',
  createdAt: '2026-12-29T00:00:00Z',
  appliedStrategyId: null,
  appliedRevision: null,
};

const ALL_TOOL_NAMES = [
  'agent_assistant_proposal_apply',
  'agent_assistant_proposal_get',
  'agent_assistant_proposal_reject',
  'agent_assistant_propose',
];

let closeHarness: (() => Promise<void>) | undefined;
afterEach(async () => {
  await closeHarness?.();
  closeHarness = undefined;
});

async function connect(
  options: {
    readOnly?: boolean;
    enableTrade?: boolean;
    secrets?: readonly string[];
  } = {},
) {
  const calls: Parameters<AgentToolDeps['request']>[] = [];
  const queue: unknown[] = [];
  const server = new McpServer({ name: 'assistant-contract-test', version: '1' });
  guardToolSchemas(server);
  const deps: AgentToolDeps = {
    readOnly: options.readOnly ?? false,
    ...(options.enableTrade !== undefined ? { enableTrade: options.enableTrade } : {}),
    ...(options.secrets !== undefined ? { secrets: options.secrets } : {}),
    async request(...args) {
      calls.push(args);
      const next = queue.shift();
      if (next instanceof Error) throw next;
      if (next === undefined) throw new Error('Unexpected HTTP request');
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
  registerAgentsAssistantTools(server, deps);
  const client = new Client({ name: 'assistant-test-client', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
  closeHarness = async () => {
    await client.close();
    await server.close();
  };

  const call = (name: string, args: Args) => callTool(client, name, args);
  async function refuse(name: string, args: Args) {
    const before = calls.length;
    const result = await call(name, args);
    expect([name, result.isError, calls.length]).toEqual([name, true, before]);
    return result;
  }

  return { client, calls, queue, call, refuse };
}

function makeSecrets() {
  const apiKeyHex = randomUUID().replace(/-/g, '');
  const secretKeyHex = randomUUID().replace(/-/g, '');
  const bearerRaw = randomUUID().replace(/-/g, '');
  const jwtPart = randomUUID().replace(/-/g, '');
  const jwt = `eyJhbGciOiJIUzI1NiJ9.${jwtPart}.sig${bearerRaw.slice(0, 12)}`;
  const suffixedPrefix = `pfy_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const suffixedTail = `.tail${randomUUID().replace(/-/g, '').slice(0, 10)}`;
  const suffixedApiKey = `${suffixedPrefix}${suffixedTail}`;
  const unconfiguredPfy = `pfy_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const unconfiguredSk = `sk_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const unconfiguredRelay = `pfy_relay_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const opaqueSecret = `opaque_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const pemBody = randomUUID().replace(/-/g, '');
  const pemHeader = ['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' ');
  const pemFooter = ['-----END', 'PRIVATE', 'KEY-----'].join(' ');
  const pemPrivateKey = `${pemHeader}\n${pemBody}\n${pemFooter}`;
  const evmHexBody = (randomUUID() + randomUUID()).replace(/-/g, '');
  const evmPrivateKey = `0x${evmHexBody}`;
  const apiKey = ['pk', 'live', apiKeyHex].join('_');
  const secretApiKey = ['sk', 'live', secretKeyHex].join('_');

  return {
    apiKey,
    secretApiKey,
    bearerRaw,
    jwt,
    suffixedApiKey,
    unconfiguredPfy,
    unconfiguredSk,
    unconfiguredRelay,
    opaqueSecret,
    pemPrivateKey,
    evmPrivateKey,
    configured: [apiKey, secretApiKey, suffixedApiKey, bearerRaw, jwt, pemBody, evmPrivateKey],
    forbiddenSubstrings: [
      apiKey,
      apiKeyHex,
      secretApiKey,
      secretKeyHex,
      suffixedApiKey,
      suffixedPrefix,
      suffixedTail,
      bearerRaw,
      jwt,
      jwtPart,
      unconfiguredPfy,
      unconfiguredSk,
      unconfiguredRelay,
      opaqueSecret,
      pemBody,
      'BEGIN PRIVATE KEY',
      evmHexBody,
      evmPrivateKey,
    ],
  };
}

function assertNoSecretLeak(context: string, text: string, forbidden: readonly string[]) {
  for (const needle of forbidden) {
    if (text.includes(needle)) {
      throw new Error(`${context}: leaked forbidden token ${needle.slice(0, 12)}...`);
    }
  }
}

describe('TA1B assistant MCP tool registration and isolation', () => {
  it('registers all 4 tools when readOnly is false regardless of enableTrade', async () => {
    for (const enableTrade of [undefined, false, true]) {
      const { client } = await connect({ readOnly: false, enableTrade });
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(ALL_TOOL_NAMES);

      const byName = new Map(tools.map((t) => [t.name, t]));
      expect(byName.get('agent_assistant_proposal_get')?.annotations?.readOnlyHint).toBe(true);
      expect(byName.get('agent_assistant_propose')?.annotations?.readOnlyHint).toBe(false);
      expect(byName.get('agent_assistant_propose')?.annotations?.destructiveHint).toBe(false);
      expect(byName.get('agent_assistant_proposal_apply')?.annotations?.readOnlyHint).toBe(false);
      expect(byName.get('agent_assistant_proposal_apply')?.annotations?.destructiveHint).toBe(true);
      expect(byName.get('agent_assistant_proposal_reject')?.annotations?.readOnlyHint).toBe(false);
      expect(byName.get('agent_assistant_proposal_reject')?.annotations?.destructiveHint).toBe(
        true,
      );

      await closeHarness?.();
      closeHarness = undefined;
    }
  });

  it('allows agent_assistant_proposal_get in read-only mode while blocking mutating assistant tools', async () => {
    const { client, call, calls, queue, refuse } = await connect({
      readOnly: true,
      enableTrade: false,
    });
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(['agent_assistant_proposal_get']);

    queue.push({ proposal: BTC_5M_PROPOSAL });
    const inspected = await call('agent_assistant_proposal_get', {
      proposalId: PROPOSAL_ID,
    });
    expect(inspected.isError).toBe(false);
    expect(inspected.json).toEqual({ data: { proposal: BTC_5M_PROPOSAL } });
    expect(calls).toEqual([
      ['GET', `/api/platform/v1/agents/proposals/${PROPOSAL_ID}`, { headers: {} }],
    ]);

    await refuse('agent_assistant_propose', {
      idempotencyKey: 'btc-5m-draft-1',
      newAgent: {},
      message: BTC_5M_PROMPT,
    });
    await refuse('agent_assistant_proposal_apply', {
      proposalId: PROPOSAL_ID,
      idempotencyKey: 'btc-5m-apply-1',
      confirm: true,
      expectedParentRevision: null,
      baseDefinitionHash: null,
    });
    await refuse('agent_assistant_proposal_reject', {
      proposalId: PROPOSAL_ID,
      idempotencyKey: 'btc-5m-reject-1',
    });
  });

  it('stays standalone opt-in (never auto-registered by server.ts) and has zero signer/wallet code', async () => {
    const server = createMcpServer({
      apiKey: 'pk_live_test_only',
      enableTrade: true,
      readOnly: false,
    });
    const client = new Client({ name: 'default-surface-check', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(a), server.connect(b)]);
    closeHarness = async () => {
      await client.close();
      await server.close();
    };
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    for (const assistantTool of ALL_TOOL_NAMES) {
      expect(names).not.toContain(assistantTool);
    }

    const source = readFileSync(new URL('../src/agents-ta1b.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/local-signer|privateKey|signTransaction|exec-client|wallet/i);
    expect(source).not.toMatch(/\bprocess\.env\b/);
    expect(source).not.toMatch(/\/live\/runs|START_LIVE_TRADING/);
  });
});

describe('TA1B rolling-series.mdx BTC 5m parity flow', () => {
  it('executes the exact BTC 5m rolling-series propose, get, apply, and reject payloads', async () => {
    const { call, calls, queue } = await connect({ readOnly: false, enableTrade: false });

    // 1. Draft a proposal (agent_assistant_propose)
    queue.push({
      reply: { kind: 'proposal', text: 'Drafted a BTC 5m rolling-series paper strategy.' },
      proposal: BTC_5M_PROPOSAL,
    });
    const drafted = await call('agent_assistant_propose', {
      idempotencyKey: 'btc-5m-draft-1',
      newAgent: {},
      message: BTC_5M_PROMPT,
    });
    expect(drafted.isError).toBe(false);
    expect(drafted.json).toEqual({
      data: {
        reply: { kind: 'proposal', text: 'Drafted a BTC 5m rolling-series paper strategy.' },
        proposal: BTC_5M_PROPOSAL,
      },
    });
    expect(calls.shift()).toEqual([
      'POST',
      '/api/platform/v1/agents/assistant/messages',
      {
        headers: { 'Idempotency-Key': 'btc-5m-draft-1' },
        body: {
          newAgent: {},
          message: BTC_5M_PROMPT,
        },
      },
    ]);

    // 2. Inspect the stored proposal (agent_assistant_proposal_get)
    queue.push({ proposal: BTC_5M_PROPOSAL });
    const inspected = await call('agent_assistant_proposal_get', {
      proposalId: PROPOSAL_ID,
    });
    expect(inspected.isError).toBe(false);
    expect(inspected.json).toEqual({ data: { proposal: BTC_5M_PROPOSAL } });
    expect(calls.shift()).toEqual([
      'GET',
      `/api/platform/v1/agents/proposals/${PROPOSAL_ID}`,
      { headers: {} },
    ]);

    // 3. Apply explicitly after user approval (agent_assistant_proposal_apply)
    const appliedPayload = {
      strategy: { id: STRATEGY_ID, name: 'BTC 5m final-30s Up bot', headRevision: 1 },
      revision: { revision: 1, proposalId: PROPOSAL_ID },
    };
    queue.push({ proposal: BTC_5M_PROPOSAL });
    queue.push(appliedPayload);
    const applied = await call('agent_assistant_proposal_apply', {
      proposalId: PROPOSAL_ID,
      idempotencyKey: 'btc-5m-apply-1',
      confirm: true,
      expectedParentRevision: null,
      baseDefinitionHash: null,
      name: 'BTC 5m final-30s Up bot',
    });
    expect(applied.isError).toBe(false);
    expect(applied.json).toEqual({ data: appliedPayload });
    expect(calls.shift()).toEqual([
      'GET',
      `/api/platform/v1/agents/proposals/${PROPOSAL_ID}`,
      { headers: {} },
    ]);
    expect(calls.shift()).toEqual([
      'POST',
      `/api/platform/v1/agents/proposals/${PROPOSAL_ID}/apply`,
      {
        headers: { 'Idempotency-Key': 'btc-5m-apply-1' },
        body: {
          expectedParentRevision: null,
          name: 'BTC 5m final-30s Up bot',
        },
      },
    ]);

    // 4. Reject an open proposal (agent_assistant_proposal_reject)
    const rejectedPayload = { proposal: { ...BTC_5M_PROPOSAL, status: 'rejected' } };
    queue.push(rejectedPayload);
    const rejected = await call('agent_assistant_proposal_reject', {
      proposalId: PROPOSAL_ID,
      idempotencyKey: 'btc-5m-reject-1',
    });
    expect(rejected.isError).toBe(false);
    expect(rejected.json).toEqual({ data: rejectedPayload });
    expect(calls.shift()).toEqual([
      'POST',
      `/api/platform/v1/agents/proposals/${PROPOSAL_ID}/reject`,
      {
        headers: { 'Idempotency-Key': 'btc-5m-reject-1' },
        body: {},
      },
    ]);
    expect(calls).toHaveLength(0);
  });

  it('supports existing-strategy proposals, templateSlug, history, and non-null base hash pinning', async () => {
    const { call, calls, queue } = await connect();

    // Template-scoped newAgent proposal
    queue.push({ reply: { kind: 'proposal', text: 'Ok' }, proposal: BTC_5M_PROPOSAL });
    const templateDraft = await call('agent_assistant_propose', {
      idempotencyKey: 'tpl-draft-1',
      newAgent: { templateSlug: 'directional-custom-rule' },
      message: 'Use 30 seconds and 90 cents.',
    });
    expect(templateDraft.isError).toBe(false);
    expect(calls.shift()).toEqual([
      'POST',
      '/api/platform/v1/agents/assistant/messages',
      {
        headers: { 'Idempotency-Key': 'tpl-draft-1' },
        body: {
          newAgent: { templateSlug: 'directional-custom-rule' },
          message: 'Use 30 seconds and 90 cents.',
        },
      },
    ]);

    // Existing strategy modification with history
    const history = [
      { role: 'user', text: 'Lower size to 5' },
      { role: 'assistant', text: 'Confirmed, updating sizeContracts.' },
    ];
    queue.push({
      reply: { kind: 'proposal', text: 'Proposed revision update.' },
      proposal: {
        ...BTC_5M_PROPOSAL,
        strategyId: STRATEGY_ID,
        baseRevision: 3,
        baseDefinitionHash: BASE_HASH,
      },
    });
    const editDraft = await call('agent_assistant_propose', {
      idempotencyKey: 'edit-draft-1',
      strategyId: STRATEGY_ID,
      baseRevision: 3,
      message: 'Raise entryPriceCents to 92.',
      history,
    });
    expect(editDraft.isError).toBe(false);
    expect(calls.shift()).toEqual([
      'POST',
      '/api/platform/v1/agents/assistant/messages',
      {
        headers: { 'Idempotency-Key': 'edit-draft-1' },
        body: {
          strategyId: STRATEGY_ID,
          baseRevision: 3,
          message: 'Raise entryPriceCents to 92.',
          history,
        },
      },
    ]);

    // Apply existing-strategy proposal without optional name
    queue.push({
      proposal: { id: PROPOSAL_ID, baseRevision: 3, baseDefinitionHash: BASE_HASH },
    });
    queue.push({ strategy: { id: STRATEGY_ID }, revision: { revision: 4 } });
    const editApply = await call('agent_assistant_proposal_apply', {
      proposalId: PROPOSAL_ID,
      idempotencyKey: 'edit-apply-1',
      confirm: true,
      expectedParentRevision: 3,
      baseDefinitionHash: BASE_HASH,
    });
    expect(editApply.isError).toBe(false);
    expect(calls.shift()).toEqual([
      'GET',
      `/api/platform/v1/agents/proposals/${PROPOSAL_ID}`,
      { headers: {} },
    ]);
    expect(calls.shift()).toEqual([
      'POST',
      `/api/platform/v1/agents/proposals/${PROPOSAL_ID}/apply`,
      {
        headers: { 'Idempotency-Key': 'edit-apply-1' },
        body: { expectedParentRevision: 3 },
      },
    ]);
  });
});

describe('fail-closed confirm guard, preflight base pinning, and path/boundary validation', () => {
  it('refuses apply fail-closed unless confirm is literally true without sending any HTTP request', async () => {
    const { refuse } = await connect();
    const baseArgs = {
      proposalId: PROPOSAL_ID,
      idempotencyKey: 'btc-5m-apply-guard',
      expectedParentRevision: null,
      baseDefinitionHash: null,
      name: 'BTC 5m final-30s Up bot',
    };
    for (const confirm of [undefined, false, null, 'true', 1, 0, {}, []]) {
      await refuse('agent_assistant_proposal_apply', { ...baseArgs, confirm });
    }
    await refuse('agent_assistant_proposal_apply', {
      ...baseArgs,
      confirm: undefined,
      confirmApply: true,
    });
  });

  it('refuses apply when preflight proposal base revision, hash, or id mismatches', async () => {
    const { call, calls, queue } = await connect();
    const existingArgs = {
      proposalId: PROPOSAL_ID,
      idempotencyKey: 'mismatch-1',
      confirm: true,
      expectedParentRevision: 3,
      baseDefinitionHash: BASE_HASH,
    };

    for (const badProposal of [
      { id: OTHER_ID, baseRevision: 3, baseDefinitionHash: BASE_HASH },
      { id: PROPOSAL_ID, baseRevision: 4, baseDefinitionHash: BASE_HASH },
      { id: PROPOSAL_ID, baseRevision: null, baseDefinitionHash: null },
      { id: PROPOSAL_ID, baseRevision: 3, baseDefinitionHash: ALT_HASH },
      { id: PROPOSAL_ID, baseRevision: 3, baseDefinitionHash: null },
    ]) {
      queue.push({ proposal: badProposal });
      const result = await call('agent_assistant_proposal_apply', existingArgs);
      expect(result.isError).toBe(true);
      expect(result.text).toContain('Proposal base mismatch');
    }

    // New-agent apply (null/null) must also refuse if stored proposal targets an existing revision.
    queue.push({
      proposal: { id: PROPOSAL_ID, baseRevision: 1, baseDefinitionHash: BASE_HASH },
    });
    const newAgentMismatch = await call('agent_assistant_proposal_apply', {
      proposalId: PROPOSAL_ID,
      idempotencyKey: 'mismatch-new-1',
      confirm: true,
      expectedParentRevision: null,
      baseDefinitionHash: null,
    });
    expect(newAgentMismatch.isError).toBe(true);
    expect(newAgentMismatch.text).toContain('Proposal base mismatch');

    // Every mismatch did only the preflight GET and NEVER issued POST /apply.
    expect(calls.map(([method]) => method)).toEqual(['GET', 'GET', 'GET', 'GET', 'GET', 'GET']);
  });

  it('rejects unsafe path segments and malformed UUIDs locally before any HTTP call', async () => {
    const { refuse } = await connect();
    const badIds: unknown[] = [
      undefined,
      null,
      '',
      ' ',
      '.',
      '..',
      '../proposals',
      'a/b',
      'a\\b',
      '%2e%2e',
      '%2F',
      `${PROPOSAL_ID}/apply`,
      `${PROPOSAL_ID}\n`,
      `${PROPOSAL_ID}\0`,
      `${PROPOSAL_ID}\x7f`,
      ` ${PROPOSAL_ID}`,
      42,
      NaN,
      Infinity,
    ];

    for (const badId of badIds) {
      await refuse('agent_assistant_proposal_get', { proposalId: badId });
      await refuse('agent_assistant_proposal_apply', {
        proposalId: badId,
        idempotencyKey: 'k-apply',
        confirm: true,
        expectedParentRevision: null,
        baseDefinitionHash: null,
      });
      await refuse('agent_assistant_proposal_reject', {
        proposalId: badId,
        idempotencyKey: 'k-reject',
      });
      await refuse('agent_assistant_propose', {
        idempotencyKey: 'k-propose',
        strategyId: badId,
        baseRevision: 1,
        message: 'Check path validation.',
      });
    }
  });

  it('rejects malformed idempotency keys on writes and forbids idempotencyKey on GET', async () => {
    const { refuse } = await connect();
    await refuse('agent_assistant_proposal_get', {
      proposalId: PROPOSAL_ID,
      idempotencyKey: 'should-not-accept',
    });

    const badKeys: unknown[] = [
      undefined,
      null,
      '',
      '  ',
      ' leading',
      'trailing ',
      'bad,comma',
      'line\nbreak',
      'null',
      'NULL',
      'undefined',
      'x'.repeat(201),
      123,
    ];
    for (const badKey of badKeys) {
      await refuse('agent_assistant_propose', {
        idempotencyKey: badKey,
        newAgent: {},
        message: BTC_5M_PROMPT,
      });
      await refuse('agent_assistant_proposal_apply', {
        proposalId: PROPOSAL_ID,
        idempotencyKey: badKey,
        confirm: true,
        expectedParentRevision: null,
        baseDefinitionHash: null,
      });
      await refuse('agent_assistant_proposal_reject', {
        proposalId: PROPOSAL_ID,
        idempotencyKey: badKey,
      });
    }
  });

  it('enforces deterministic adversarial boundaries on all exported schemas', () => {
    const sparseHistory = Array<{ role: 'user'; text: string }>(2);
    sparseHistory[1] = { role: 'user', text: 'hi' };
    const elevenTurns = Array.from({ length: 11 }, () => ({ role: 'user', text: 'a' }));

    for (const invalidPropose of [
      null,
      undefined,
      {},
      { idempotencyKey: 'k1', message: BTC_5M_PROMPT },
      {
        idempotencyKey: 'k1',
        newAgent: {},
        strategyId: STRATEGY_ID,
        baseRevision: 1,
        message: 'x',
      },
      { idempotencyKey: 'k1', strategyId: STRATEGY_ID, message: 'missing baseRevision' },
      { idempotencyKey: 'k1', newAgent: {}, baseRevision: 1, message: 'unexpected baseRevision' },
      { idempotencyKey: 'k1', newAgent: {}, message: '' },
      { idempotencyKey: 'k1', newAgent: {}, message: '   ' },
      { idempotencyKey: 'k1', newAgent: {}, message: 'x'.repeat(2001) },
      { idempotencyKey: 'k1', newAgent: { templateSlug: '' }, message: 'x' },
      { idempotencyKey: 'k1', newAgent: { templateSlug: '../bad' }, message: 'x' },
      { idempotencyKey: 'k1', newAgent: { templateSlug: 'UPPER' }, message: 'x' },
      { idempotencyKey: 'k1', newAgent: { extra: 1 }, message: 'x' },
      { idempotencyKey: 'k1', strategyId: STRATEGY_ID, baseRevision: 0, message: 'x' },
      { idempotencyKey: 'k1', strategyId: STRATEGY_ID, baseRevision: -1, message: 'x' },
      { idempotencyKey: 'k1', strategyId: STRATEGY_ID, baseRevision: 1.5, message: 'x' },
      { idempotencyKey: 'k1', strategyId: STRATEGY_ID, baseRevision: NaN, message: 'x' },
      { idempotencyKey: 'k1', strategyId: STRATEGY_ID, baseRevision: Infinity, message: 'x' },
      { idempotencyKey: 'k1', newAgent: {}, message: 'x', history: sparseHistory },
      { idempotencyKey: 'k1', newAgent: {}, message: 'x', history: elevenTurns },
      {
        idempotencyKey: 'k1',
        newAgent: {},
        message: 'x',
        history: [{ role: 'user', text: 'a'.repeat(4001) }],
      },
      { idempotencyKey: 'k1', newAgent: {}, message: 'x', mode: 'live' },
      { idempotencyKey: 'k1', newAgent: {}, message: 'x', privateKey: '0x' + '1'.repeat(64) },
    ]) {
      expect(assistantProposeSchema.safeParse(invalidPropose).success).toBe(false);
    }

    for (const invalidApply of [
      null,
      undefined,
      {},
      {
        proposalId: PROPOSAL_ID,
        idempotencyKey: 'k2',
        confirm: true,
        expectedParentRevision: null,
        baseDefinitionHash: BASE_HASH,
      },
      {
        proposalId: PROPOSAL_ID,
        idempotencyKey: 'k2',
        confirm: true,
        expectedParentRevision: 1,
        baseDefinitionHash: null,
      },
      {
        proposalId: PROPOSAL_ID,
        idempotencyKey: 'k2',
        confirm: true,
        expectedParentRevision: 0,
        baseDefinitionHash: BASE_HASH,
      },
      {
        proposalId: PROPOSAL_ID,
        idempotencyKey: 'k2',
        confirm: true,
        expectedParentRevision: Number.POSITIVE_INFINITY,
        baseDefinitionHash: BASE_HASH,
      },
      {
        proposalId: PROPOSAL_ID,
        idempotencyKey: 'k2',
        confirm: true,
        expectedParentRevision: 1,
        baseDefinitionHash: 'a'.repeat(63),
      },
      {
        proposalId: PROPOSAL_ID,
        idempotencyKey: 'k2',
        confirm: true,
        expectedParentRevision: 1,
        baseDefinitionHash: 'A'.repeat(64),
      },
      {
        proposalId: PROPOSAL_ID,
        idempotencyKey: 'k2',
        confirm: true,
        expectedParentRevision: null,
        baseDefinitionHash: null,
        name: '   ',
      },
      {
        proposalId: PROPOSAL_ID,
        idempotencyKey: 'k2',
        confirm: true,
        expectedParentRevision: null,
        baseDefinitionHash: null,
        name: 'x'.repeat(81),
      },
      {
        proposalId: PROPOSAL_ID,
        idempotencyKey: 'k2',
        confirm: true,
        expectedParentRevision: null,
        baseDefinitionHash: null,
        name: 'bad\nname',
      },
      {
        proposalId: PROPOSAL_ID,
        idempotencyKey: 'k2',
        confirm: true,
        expectedParentRevision: null,
        baseDefinitionHash: null,
        extra: true,
      },
    ]) {
      expect(assistantProposalApplySchema.safeParse(invalidApply).success).toBe(false);
    }

    expect(
      assistantProposalGetSchema.safeParse({ proposalId: PROPOSAL_ID, extra: 1 }).success,
    ).toBe(false);
    expect(
      assistantProposalRejectSchema.safeParse({
        proposalId: PROPOSAL_ID,
        idempotencyKey: 'k3',
        extra: 1,
      }).success,
    ).toBe(false);
  });
});

describe('4558 hardened error and payload redaction across all 4 assistant tools', () => {
  it('strips raw upstream errors, secrets, tokens, private keys, and idempotency keys on failures across all 4 tools', async () => {
    const secrets = makeSecrets();
    const { call, calls, queue } = await connect({ secrets: secrets.configured });
    const explicitKey = `idem-${randomUUID()}`;

    const toolSpecs: Array<{
      name: string;
      args: Args;
      isWrite: boolean;
      needsPreflight?: boolean;
    }> = [
      {
        name: 'agent_assistant_propose',
        args: { idempotencyKey: explicitKey, newAgent: {}, message: BTC_5M_PROMPT },
        isWrite: true,
      },
      {
        name: 'agent_assistant_proposal_get',
        args: { proposalId: PROPOSAL_ID },
        isWrite: false,
      },
      {
        name: 'agent_assistant_proposal_apply',
        args: {
          proposalId: PROPOSAL_ID,
          idempotencyKey: explicitKey,
          confirm: true,
          expectedParentRevision: null,
          baseDefinitionHash: null,
        },
        isWrite: true,
        needsPreflight: true,
      },
      {
        name: 'agent_assistant_proposal_reject',
        args: { proposalId: PROPOSAL_ID, idempotencyKey: explicitKey },
        isWrite: true,
      },
    ];

    const failures = [
      {
        label: 'safe-code-with-leaky-message',
        error: new PredictefyError({
          status: 409,
          code: 'PROPOSAL_STALE',
          message: `Bearer ${secrets.bearerRaw} ${secrets.apiKey} ${secrets.suffixedApiKey} ${secrets.jwt} ${secrets.evmPrivateKey} ${secrets.pemPrivateKey} key=${explicitKey}`,
          retryable: false,
          requestId: `req-${secrets.opaqueSecret}`,
        }),
        expectedCode: 'PROPOSAL_STALE',
      },
      {
        label: 'secret-bearing-error-code',
        error: Object.assign(new Error(`leak ${secrets.secretApiKey}`), {
          code: 'AUTHORIZATION_TOKEN_EXPOSED',
        }),
        expectedCode: 'AGENT_REQUEST_FAILED',
      },
      {
        label: 'raw-transport-error',
        error: new TypeError(
          `connect ECONNREFUSED https://user:${secrets.opaqueSecret}@portal.predictefy.com ${secrets.unconfiguredPfy} ${secrets.unconfiguredSk} ${secrets.unconfiguredRelay}`,
        ),
        expectedCode: 'AGENT_REQUEST_FAILED',
      },
    ];

    for (const spec of toolSpecs) {
      for (const { label, error, expectedCode } of failures) {
        if (spec.needsPreflight) {
          queue.push({ proposal: BTC_5M_PROPOSAL });
        }
        queue.push(error);
        const result = await call(spec.name, spec.args);
        expect([spec.name, label, result.isError]).toEqual([spec.name, label, true]);
        expect(result.text).toContain(expectedCode);
        if (spec.isWrite) {
          expect(result.text).toContain('If retrying, use the same idempotencyKey.');
        } else {
          expect(result.text).not.toContain('idempotencyKey');
        }
        assertNoSecretLeak(`${spec.name}:${label}`, result.text, [
          ...secrets.forbiddenSubstrings,
          explicitKey,
        ]);
        calls.length = 0;
      }
    }

    // Preflight GET error on apply must also be redacted cleanly and skip POST /apply.
    queue.push(
      new PredictefyError({
        status: 404,
        code: 'PROPOSAL_NOT_FOUND',
        message: `Authorization: Bearer ${secrets.bearerRaw} ${secrets.suffixedApiKey}`,
        retryable: false,
        requestId: secrets.jwt,
      }),
    );
    const preflightFail = await call('agent_assistant_proposal_apply', {
      proposalId: PROPOSAL_ID,
      idempotencyKey: explicitKey,
      confirm: true,
      expectedParentRevision: null,
      baseDefinitionHash: null,
    });
    expect(preflightFail.isError).toBe(true);
    expect(preflightFail.text).toContain('PROPOSAL_NOT_FOUND');
    assertNoSecretLeak('apply:preflight-fail', preflightFail.text, [
      ...secrets.forbiddenSubstrings,
      explicitKey,
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toBe('GET');
  });

  it('scrubs secrets and preserves safe snake_case identifiers and cyclic truncation in success payloads', async () => {
    const secrets = makeSecrets();
    const { call, queue } = await connect({ secrets: secrets.configured });
    const explicitKey = `idem-${randomUUID()}`;

    const cyclic: Record<string, unknown> = {
      id: PROPOSAL_ID,
      risk_limit_exceeded: 'risk_limit_exceeded',
      task_12345678: 'task_12345678',
      ask_price_cents: 90,
      note: `Rejected ${secrets.suffixedApiKey} with Bearer ${secrets.bearerRaw}`,
      [secrets.suffixedApiKey]: 'dropped-value',
      jwtField: secrets.jwt,
      pemBlob: secrets.pemPrivateKey,
      evmKey: secrets.evmPrivateKey,
      idempotencyKey: explicitKey,
      'x-api-key': secrets.opaqueSecret,
      sessionToken: secrets.opaqueSecret,
      privateKey: secrets.evmPrivateKey,
      headerObject: { header: 'authorization', value: `Bearer ${secrets.bearerRaw}` },
      headerPair: ['x-api-key', secrets.opaqueSecret],
    };
    cyclic.self = [cyclic];

    queue.push({ reply: { kind: 'explanation', text: 'Safe explanation.' }, extra: cyclic });
    const result = await call('agent_assistant_propose', {
      idempotencyKey: explicitKey,
      newAgent: {},
      message: BTC_5M_PROMPT,
    });
    expect(result.isError).toBe(false);
    expect(result.text).toContain(PROPOSAL_ID);
    expect(result.text).toContain('risk_limit_exceeded');
    expect(result.text).toContain('task_12345678');
    expect(result.text).toContain('ask_price_cents');
    expect(result.text).toContain('[truncated]');
    assertNoSecretLeak('success:propose', result.text, [
      ...secrets.forbiddenSubstrings,
      explicitKey,
      '"idempotencyKey"',
      '"x-api-key"',
      '"sessionToken"',
      '"privateKey"',
      'dropped-value',
    ]);
  });

  it('preserves reply, proposal, strategy, and revision intact for short idempotencyKey "r" while redacting echoed credentials', async () => {
    const secrets = makeSecrets();
    const { call, calls, queue } = await connect({ secrets: secrets.configured });

    const proposeReply = {
      kind: 'proposal',
      text: 'Drafted a BTC 5m rolling-series paper strategy.',
    };
    queue.push({
      reply: proposeReply,
      proposal: BTC_5M_PROPOSAL,
      note: `Rejected ${secrets.suffixedApiKey} with Bearer ${secrets.bearerRaw}`,
      [secrets.suffixedApiKey]: 'dropped-propose-secret',
      jwtField: secrets.jwt,
      sessionToken: secrets.opaqueSecret,
      privateKey: secrets.evmPrivateKey,
      cookie: secrets.opaqueSecret,
      headerObject: { header: 'authorization', value: `Bearer ${secrets.bearerRaw}` },
      headerPair: ['x-api-key', secrets.opaqueSecret],
    });
    const proposed = await call('agent_assistant_propose', {
      idempotencyKey: 'r',
      newAgent: {},
      message: BTC_5M_PROMPT,
    });
    expect(proposed.isError).toBe(false);
    expect(calls.shift()).toEqual([
      'POST',
      '/api/platform/v1/agents/assistant/messages',
      {
        headers: { 'Idempotency-Key': 'r' },
        body: {
          newAgent: {},
          message: BTC_5M_PROMPT,
        },
      },
    ]);
    expect(proposed.json).toEqual({
      data: {
        reply: proposeReply,
        proposal: BTC_5M_PROPOSAL,
        note: '[redacted]',
        jwtField: '[redacted]',
        headerObject: '[redacted]',
        headerPair: '[redacted]',
      },
    });
    assertNoSecretLeak('short-key:propose', proposed.text, [
      ...secrets.forbiddenSubstrings,
      '"sessionToken"',
      '"privateKey"',
      '"cookie"',
      'dropped-propose-secret',
    ]);

    const appliedStrategy = {
      id: STRATEGY_ID,
      name: 'BTC 5m final-30s Up strategy',
      headRevision: 1,
    };
    const appliedRevision = {
      revision: 1,
      proposalId: PROPOSAL_ID,
    };
    queue.push({ proposal: BTC_5M_PROPOSAL });
    queue.push({
      strategy: appliedStrategy,
      revision: appliedRevision,
      note: `Authorization: Bearer ${secrets.bearerRaw} ${secrets.apiKey}`,
      [secrets.apiKey]: 'dropped-apply-secret',
      jwtField: secrets.jwt,
      evmKey: secrets.evmPrivateKey,
      'x-api-key': secrets.opaqueSecret,
      cookie: secrets.opaqueSecret,
    });
    const applied = await call('agent_assistant_proposal_apply', {
      proposalId: PROPOSAL_ID,
      idempotencyKey: 'r',
      confirm: true,
      expectedParentRevision: null,
      baseDefinitionHash: null,
      name: appliedStrategy.name,
    });
    expect(applied.isError).toBe(false);
    expect(calls.shift()).toEqual([
      'GET',
      `/api/platform/v1/agents/proposals/${PROPOSAL_ID}`,
      { headers: {} },
    ]);
    expect(calls.shift()).toEqual([
      'POST',
      `/api/platform/v1/agents/proposals/${PROPOSAL_ID}/apply`,
      {
        headers: { 'Idempotency-Key': 'r' },
        body: {
          expectedParentRevision: null,
          name: appliedStrategy.name,
        },
      },
    ]);
    expect(applied.json).toEqual({
      data: {
        strategy: appliedStrategy,
        revision: appliedRevision,
        note: '[redacted]',
        jwtField: '[redacted]',
        evmKey: '[redacted]',
      },
    });
    assertNoSecretLeak('short-key:apply', applied.text, [
      ...secrets.forbiddenSubstrings,
      '"x-api-key"',
      '"cookie"',
      'dropped-apply-secret',
    ]);
  });
});
