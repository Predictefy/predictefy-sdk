// agents-ta3-tools.test.ts: the opt-in preview and clone tools. It checks the exact request, that a
// refused input sends nothing, the bounded answers, redaction, and that the default tools stay. It
// also checks that automatic previews and a flattening run reach the caller unchanged.
import { afterEach, describe, expect, it } from '@jest/globals';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { clonedDraft, definitionProblem, previewSummary } from '../src/agents-ta3-tools.js';
import {
  createMcpServer,
  MAX_RESPONSE_BYTES,
  registerAgentsAssistantTools,
  registerAgentsLiveTools,
  type AgentToolDeps,
} from '../src/index.js';
import { callTool, connect as connectServer, fakeFetch, ok } from './helpers.js';

const PREVIEW_TOOL = 'agents_preview_backtest';
const CLONE_TOOL = 'agents_clone_public_template';
const SECRET = 'configured-session-value';
const STRATEGY = '6b1f0c52-8d0e-4c57-9a2b-3f7d5e1c9a02';
const HASH = 'a'.repeat(64);
const DEFINITION = { schemaVersion: 3, targets: [], rules: { language: 'pfy-rule@3' } };
const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/;

const FILL = { fillId: 'f-1', venue: 'kalshi', side: 'buy', priceMicros: 420_000 };
const PART = {
  netPnlMicros: 12_500_000,
  returnBps: 125,
  winRateBps: 6_000,
  maxDrawdownBps: 210,
  totalFeesMicros: 350_000,
  tradeCount: 20,
  sampleFills: Array.from({ length: 20 }, () => FILL),
};
const PREVIEW = {
  previewId: 'preview-1',
  splitTsMs: 1_798_000_000_000,
  truncated: false,
  coveragePctBps: 9_850,
  resultHash: HASH,
  summary: { oosPct: 30, truncationReason: null },
  inSample: PART,
  outOfSample: { ...PART, returnBps: -45 },
  equityCurve: Array.from({ length: 5_000 }, (_, tsMs) => ({ tsMs, equityMicros: 1 })),
  sampleFills: PART.sampleFills,
};
const CLONE = {
  strategy: { id: STRATEGY, owner: { accountId: 'creator-1' }, head: { revision: 1 } },
  editableDraft: {
    callerAccountId: 'account-1',
    name: 'Momentum copy',
    description: 'Buys strength.',
    definitionHash: HASH,
    currentDraft: { definition: DEFINITION, templateSlug: 'momentum-1' },
    provenance: { clonedFromSlug: 'momentum-1', clonedFromRevision: 4, creatorId: 'creator-1' },
  },
};

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

async function connect(
  replies: unknown[] = [],
  {
    readOnly = false,
    live = false,
    assistant = false,
    timeoutMs,
  }: { readOnly?: boolean; live?: boolean; assistant?: boolean; timeoutMs?: number } = {},
) {
  const calls: Parameters<AgentToolDeps['request']>[] = [];
  const request: AgentToolDeps['request'] = async (...args) => {
    calls.push(args);
    const next = replies.shift();
    if (next === 'hang') return new Promise<never>(() => {});
    if (next instanceof Error) throw next;
    return { data: next };
  };
  const server = createMcpServer({
    apiKey: 'pk_test_mcp',
    fetch: fakeFetch().fn,
    enableTrade: false,
    readOnly: false,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    portal: { readOnly, request, secrets: [SECRET] },
  });
  const run: AgentToolDeps['run'] = async (work) => ({
    content: [{ type: 'text', text: await work() }],
  });
  if (live) registerAgentsLiveTools(server, { readOnly: true, request, run });
  if (assistant) registerAgentsAssistantTools(server, { readOnly, request, run });
  const client = new Client({ name: 'preview-test-client', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
  close = async () => {
    await client.close();
    await server.close();
  };
  return { client, calls };
}

describe('tool surface', () => {
  it('adds the two tools only when the host passes a Portal session', async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    expect(tools.filter((tool) => tool.name.startsWith('agents_'))).toHaveLength(18);
    const preview = tools.find((tool) => tool.name === PREVIEW_TOOL);
    const clone = tools.find((tool) => tool.name === CLONE_TOOL);
    expect(preview?.annotations?.readOnlyHint).toBe(true);
    expect(clone?.annotations?.readOnlyHint).toBe(false);
    expect(clone?.annotations?.destructiveHint).toBe(false);
    expect(preview?.inputSchema.required).toEqual(['definition']);
    expect(clone?.inputSchema.required).toEqual(['slug']);

    const standard = await connectServer();
    const names = (await standard.client.listTools()).tools.map((tool) => tool.name);
    await standard.close();
    expect(names).not.toContain(PREVIEW_TOOL);
    expect(names).not.toContain(CLONE_TOOL);
  });

  it('keeps the preview and drops the clone in read-only mode', async () => {
    const { client, calls } = await connect([PREVIEW], { readOnly: true });
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).toContain(PREVIEW_TOOL);
    expect(names).not.toContain(CLONE_TOOL);
    const { isError } = await callTool(client, PREVIEW_TOOL, { definition: DEFINITION });
    expect([isError, calls.length]).toEqual([false, 1]);
  });
});

describe(PREVIEW_TOOL, () => {
  it('sends the definition and bounds, and returns both parts without the long lists', async () => {
    const { client, calls } = await connect([PREVIEW]);
    const args = { definition: DEFINITION, windowHours: 168, oosPct: 10 };
    const { json, text, isError } = await callTool(client, PREVIEW_TOOL, args);
    expect(isError).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.slice(0, 2)).toEqual(['POST', '/api/platform/v1/agents/preview-backtest']);
    expect(calls[0]?.[2].body).toEqual(args);
    const sampleFills = PART.sampleFills.slice(0, 5);
    expect(json).toMatchObject({
      data: {
        simulated: true,
        previewId: 'preview-1',
        truncated: false,
        coveragePctBps: 9_850,
        resultHash: HASH,
        summary: { oosPct: 30, truncationReason: null },
        inSample: { ...PART, sampleFills },
        outOfSample: { ...PART, returnBps: -45, sampleFills },
      },
    });
    expect(text).not.toContain('equityCurve');
    expect(Buffer.byteLength(text)).toBeLessThan(MAX_RESPONSE_BYTES);
  });

  it.each([
    [{ definition: DEFINITION, windowHours: 0 }],
    [{ definition: DEFINITION, windowHours: 169 }],
    [{ definition: DEFINITION, windowHours: 1.5 }],
    [{ definition: DEFINITION, oosPct: 9 }],
    [{ definition: DEFINITION, oosPct: 51 }],
    [{ definition: DEFINITION, oosPct: '30' }],
    [{ definition: DEFINITION, live: true }],
    [{ definition: [] }],
    [{ definition: null }],
    [{ definition: { a: 'x'.repeat(33_000) } }],
    [{}],
  ])('refuses invalid input %# and sends nothing', async (args) => {
    const { client, calls } = await connect();
    const { isError } = await callTool(client, PREVIEW_TOOL, args);
    expect([isError, calls.length]).toEqual([true, 0]);
  });

  it('reports only the error code, and that a retry is safe', async () => {
    const failure = Object.assign(new Error(`leak ${SECRET}`), { code: 'RATE_LIMITED' });
    const { client } = await connect([failure, { previewId: 'x' }]);
    const failed = await callTool(client, PREVIEW_TOOL, { definition: DEFINITION });
    expect(failed.isError).toBe(true);
    expect(failed.text).toContain('RATE_LIMITED. Nothing was saved, so a retry is safe.');
    expect(failed.text).not.toContain(SECRET);
    const malformed = await callTool(client, PREVIEW_TOOL, { definition: DEFINITION });
    expect(malformed.isError).toBe(true);
    expect(malformed.text).toContain('Invalid agent response');
  });
});

describe(CLONE_TOOL, () => {
  it('sends one keyed request and returns the editable draft without account data', async () => {
    const { client, calls } = await connect([CLONE]);
    const { json, text, isError } = await callTool(client, CLONE_TOOL, { slug: 'a?b#c' });
    expect(isError).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.slice(0, 2)).toEqual([
      'POST',
      '/api/platform/v1/agents/public/templates/a%3Fb%23c/clone',
    ]);
    expect(calls[0]?.[2].headers['Idempotency-Key']).toMatch(UUID);
    expect(json).toEqual({
      data: {
        strategyId: STRATEGY,
        revision: 1,
        name: 'Momentum copy',
        description: 'Buys strength.',
        definitionHash: HASH,
        currentDraft: { definition: DEFINITION, templateSlug: 'momentum-1' },
        provenance: { clonedFromSlug: 'momentum-1', clonedFromRevision: 4 },
      },
    });
    expect(text).not.toMatch(/creator-1|account-1/);
  });

  it.each(['', ' ', '.', '..', '../runs', 'a/b', 'a\\b', ' a', '%2e%2e', 'a%2Fb', 'a\n'])(
    'refuses the slug %j and sends nothing',
    async (slug) => {
      const { client, calls } = await connect();
      const { isError } = await callTool(client, CLONE_TOOL, { slug });
      expect([isError, calls.length]).toEqual([true, 0]);
    },
  );

  it('returns the generated key after a failure, so that a retry makes no second copy', async () => {
    const { client, calls } = await connect([new Error('lost'), CLONE]);
    const lost = await callTool(client, CLONE_TOOL, { slug: 'momentum-1' });
    const key = calls[0]?.[2].headers['Idempotency-Key'];
    expect(lost.isError).toBe(true);
    expect(lost.text).toContain(`Retry with idempotencyKey ${key}`);
    await callTool(client, CLONE_TOOL, { slug: 'momentum-1', idempotencyKey: key });
    expect(calls[1]?.[2].headers['Idempotency-Key']).toBe(key);
  });

  it('returns the generated key when the outer tool timeout aborts a slow clone', async () => {
    const { client, calls } = await connect(['hang', CLONE, 'hang'], { timeoutMs: 50 });
    const timedOut = await callTool(client, CLONE_TOOL, { slug: 'momentum-1' });
    const key = calls[0]?.[2].headers['Idempotency-Key'];
    expect(timedOut.isError).toBe(true);
    expect(timedOut.text).toContain('timed out');
    expect(key).toMatch(UUID);
    expect(timedOut.text).toContain(`Retry with idempotencyKey ${key}`);

    const retried = await callTool(client, CLONE_TOOL, {
      slug: 'momentum-1',
      idempotencyKey: key,
    });
    expect(retried.isError).toBe(false);
    expect(calls[1]?.[2].headers['Idempotency-Key']).toBe(key);

    const callerTimedOut = await callTool(client, CLONE_TOOL, {
      slug: 'momentum-1',
      idempotencyKey: 'caller-key-1',
    });
    expect(callerTimedOut.isError).toBe(true);
    expect(callerTimedOut.text).toContain('timed out');
    expect(callerTimedOut.text).not.toContain('Retry with idempotencyKey');
  });

  it('hides configured secrets and credentials anywhere in the draft', async () => {
    const definition = { ...DEFINITION, note: `x ${SECRET}`, apiKey: 'k-1', other: 'sk_live_abc' };
    const editableDraft = {
      ...CLONE.editableDraft,
      name: 'Bearer abcdefgh',
      currentDraft: { definition },
    };
    const { client } = await connect([{ ...CLONE, editableDraft }]);
    const { text, isError } = await callTool(client, CLONE_TOOL, { slug: 'momentum-1' });
    expect(isError).toBe(false);
    for (const value of [SECRET, 'k-1', 'sk_live_', 'abcdefgh']) expect(text).not.toContain(value);
    expect(text).toContain('pfy-rule@3');
  });
});

describe('automatic preview of an assistant reply', () => {
  const ASK = { newAgent: {}, message: 'buy dips', idempotencyKey: 'ask-1' };
  const results = { previewId: 'auto-1', windowHours: 72, inSample: PART, outOfSample: PART };

  it.each([
    [{ status: 'attached', preview: results }],
    [{ status: 'skipped', reason: 'caller_opted_out', preview: null }],
    [{ status: 'invalid_draft', reason: 'draft_not_valid', preview: null }],
    [{ status: 'budget_exhausted', reason: 'budget_exhausted', preview: null }],
    [{ status: 'failed', reason: 'Preview failed.', preview: null }],
  ])('reaches the caller unchanged (%#)', async (autoPreview) => {
    const answer = { reply: { kind: 'draft', text: 'Ready.', autoPreview }, proposal: null };
    const { client, calls } = await connect([answer], { assistant: true });
    const { json, isError } = await callTool(client, 'agent_assistant_propose', ASK);
    expect(isError).toBe(false);
    expect(json).toEqual({ data: answer });
    // The draft and its preview are one request: nothing applies the draft or starts a run.
    expect(calls.map(([method, path]) => `${method} ${path}`)).toEqual([
      'POST /api/platform/v1/agents/assistant/messages',
    ]);
  });

  it('is explained by the preview tool, with every status', async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    const text = tools.find((tool) => tool.name === PREVIEW_TOOL)?.description ?? '';
    for (const word of ['attached', 'skipped', 'invalid_draft', 'budget_exhausted', 'failed']) {
      expect(text).toContain(`\`${word}\``);
    }
    // The ban on results names its four statuses, so it can never hide an attached preview.
    expect(text).toContain(
      'When the status is `attached`, `preview` holds valid simulated results',
    );
    expect(text).toContain(
      'Only when the status is `skipped`, `invalid_draft`, `budget_exhausted` or `failed`, ' +
        '`preview` is null: never report simulation results',
    );
  });
});

describe('a flattening run', () => {
  const RUN = '2c9d4e7a-1b3f-4a5c-8d6e-7f8091a2b3c4';
  const flattening = {
    id: RUN,
    mode: 'live',
    status: 'flattening',
    statusReason: 'OWNER_FLATTEN',
    live: { tradingState: 'flattening', haltReason: 'OWNER_FLATTEN' },
  };

  it('is shown by both read-only run tools', async () => {
    const standard = await connectServer([ok({ run: flattening })]);
    const read = await callTool(standard.client, 'agents_get_run', { runId: RUN });
    await standard.close();
    expect(read.json).toEqual({ data: flattening });

    const { client, calls } = await connect([flattening], { live: true });
    const { tools } = await client.listTools();
    const tool = tools.find(({ name }) => name === 'agents_get_run');
    expect(tool?.annotations?.readOnlyHint).toBe(true);
    expect(tool?.description).toContain('`flattening`');
    expect(tool?.description).toContain('`OWNER_FLATTEN`');
    const live = await callTool(client, 'agent_live_run_get', { runId: RUN });
    expect(live.json).toEqual({ data: flattening });
    expect(calls[0]?.[0]).toBe('GET');
  });

  it('cannot be started by any tool', async () => {
    const { client, calls } = await connect([], { live: true, assistant: true });
    const { tools } = await client.listTools();
    for (const tool of tools) {
      expect(Object.keys(tool.inputSchema.properties ?? {})).not.toContain('flatten');
    }
    const args = { runId: RUN, idempotencyKey: 'stop-1', confirm: true, flatten: true };
    const { isError, text } = await callTool(client, 'agents_halt_run', args);
    expect([isError, calls.length]).toEqual([true, 0]);
    expect(text).toMatch(/unrecognized key.*flatten/i);
  });
});

describe('default live caps', () => {
  it('returns the default caps that live eligibility sends', async () => {
    const eligibility = { eligible: true, defaultCaps: { maxOrderUsd: '5', maxOpenOrders: 4 } };
    const { client } = await connect([eligibility], { live: true });
    const { json } = await callTool(client, 'agent_live_readiness');
    expect(json).toEqual({ data: eligibility });
  });
});

describe('boundary helpers', () => {
  it('refuses malformed values without crashing', () => {
    let deep: unknown = {};
    for (let i = 0; i < 40; i += 1) deep = { deep };
    const forbidden: unknown = JSON.parse('{"a":{"__proto__":1}}');
    for (const value of [
      null,
      undefined,
      [],
      'x',
      { a: NaN },
      { a: [Infinity] },
      deep,
      forbidden,
    ]) {
      expect(definitionProblem(value)).toBeDefined();
    }
    const sparse: unknown[] = [];
    sparse[3] = 1;
    expect(definitionProblem({ a: sparse, b: null, c: 1e300 })).toBeUndefined();
    for (const value of [null, [], {}, { inSample: {}, outOfSample: [] }]) {
      expect(() => previewSummary(value)).toThrow('Invalid agent response.');
      expect(() => clonedDraft(value)).toThrow('Invalid agent response.');
    }
  });
});
