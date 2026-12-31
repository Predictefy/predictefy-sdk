import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from '@jest/globals';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  registerAgentsLiveTools,
  registerAgentsV2Tools,
  MAX_RESPONSE_BYTES,
  type AgentToolDeps,
} from '../src/index.js';
import { liveCapsSchema } from '../src/agents-live-tools.js';
import { sweepCreateSchema } from '../src/agents-v2-tools.js';
import { guardToolSchemas } from '../src/tool-shared.js';
import { LIVE_BINDING_VENUES } from '../src/venues.js';
import { callTool } from './helpers.js';

const id = '6b1f0c52-8d0e-4c57-9a2b-1f0e6c3d2a11';
const other = '7d3f8a52-1b0c-4e65-8a91-3c5d7e9f1b22';
const hash = 'b'.repeat(64);
const key = 'request-1';
const caps = {
  maxOrderUsd: '10.000001',
  maxOpenExposureUsd: '50',
  maxDailySpendUsd: '50',
  maxDailyLossUsd: '20',
  maxOrdersPerMinute: 5,
  maxOpenOrders: 5,
};
const settings = { caps, legPolicy: { mode: 'single_venue' }, bindings: [id] };
const start = { strategyId: id, revision: 3, readinessId: other, confirm: true, ...settings };
const consent = { termsHash: hash, termsVersion: 'v1', acknowledge: 'I_ACCEPT_LIVE_TRADING_RISK' };
const binding = {
  lane: 'core_execution',
  venue: LIVE_BINDING_VENUES.core_execution,
  credentialId: other,
};
const stop = { confirm: true, reason: 'stop' };
const path = '/params/halfSpreadCents';
const sweep = {
  revision: 3,
  window: { since: '2026-12-26T01:00:00+01:00', until: '2026-12-26T00:10:00Z' },
  axes: [{ path, from: 2, to: 3, step: 1 }],
  constraints: { minFills: 1, minCoveragePct: 50 },
};
const change = { baseRevision: 3, changes: [{ op: 'set_param', path, after: 5 }] };
const approval = {
  proposalId: id,
  confirm: true,
  expectedParentRevision: 3,
  baseDefinitionHash: hash,
};
const share = { orgId: other, access: 'viewer', confirm: true };
const fork = { name: 'Copy', revision: 3, orgId: other };
const summary = {
  total: 2,
  neverPlaced: 0,
  cancelRequested: 1,
  venueConfirmed: 0,
  filled: 0,
  unresolved: 1,
};
const positions = [{ marketId: 'M1', sizeMicros: 1000 }];
const stopped = { liveCancelSummary: summary, positionsLeftOpen: positions, positionsFinal: false };
const base = { proposal: { id, baseRevision: 3, baseDefinitionHash: hash } };

type Args = Record<string, unknown>;
type Read = [string, Args, string, Args?, string?];
const reads: Read[] = [
  ['agent_live_readiness', {}, '/live/eligibility'],
  ['agent_live_limits_get', {}, '/live/limits'],
  ['agent_live_binding_get', { bindingId: id }, `/live/bindings/${id}`],
  ['agent_live_binding_list', {}, '/live/bindings', { limit: 25 }, 'bindings'],
  ['agent_live_relay_list', {}, '/live/relays'],
  ['agent_live_run_get', { runId: id }, `/runs/${id}/live`],
  [
    'agent_live_orders',
    { runId: id, state: 'working', limit: 2 },
    `/runs/${id}/live/orders`,
    { state: 'working', limit: 2 },
    'orders',
  ],
  ['agent_live_reconciliation', { runId: id }, `/runs/${id}/live/reconciliation`],
  ['agent_v2_capabilities', {}, '/schema'],
  ['agent_v2_sweep_get', { sweepId: id }, `/sweeps/${id}`],
  [
    'agent_v2_sweep_list',
    { strategyId: id, cursor: 'next' },
    `/strategies/${id}/sweeps`,
    { cursor: 'next', limit: 25 },
    'sweeps',
  ],
  [
    'agent_v2_sweep_results',
    { sweepId: id, sort: 'index' },
    `/sweeps/${id}/results`,
    { sort: 'index', limit: 25 },
    'results',
  ],
  ['agent_v2_proposal_get', { proposalId: id }, `/proposals/${id}`],
  [
    'agent_v2_proposal_list',
    { strategyId: id, kind: 'code' },
    `/strategies/${id}/proposals`,
    { kind: 'code', limit: 25 },
    'proposals',
  ],
  [
    'agent_v2_shares_list',
    { orgId: id },
    '/strategies',
    { orgId: id, scope: 'org', limit: 25 },
    'strategies',
  ],
];

type Write = [string, Args, string, string, Args?];
const writes: Write[] = [
  ['agent_live_consent', { ...consent, confirm: true }, 'POST', '/live/consents', consent],
  ['agent_live_binding_create', { ...binding, confirm: true }, 'POST', '/live/bindings', binding],
  ['agent_live_binding_revoke', { bindingId: id, confirm: true }, 'DELETE', `/live/bindings/${id}`],
  [
    'agent_live_run_start',
    start,
    'POST',
    `/strategies/${id}/live/runs`,
    {
      revision: 3,
      readinessId: other,
      mode: 'live',
      confirm: true,
      live: { ...settings, confirmLive: 'START_LIVE_TRADING' },
    },
  ],
  ['agent_live_run_halt', { runId: id, ...stop }, 'POST', `/runs/${id}/live/halt`, stop],
  ['agent_live_run_kill', { runId: id, ...stop }, 'POST', `/runs/${id}/live/kill`, stop],
  [
    'agent_v2_sweep_create',
    { strategyId: id, ...sweep },
    'POST',
    `/strategies/${id}/sweeps`,
    sweep,
  ],
  ['agent_v2_sweep_cancel', { sweepId: id }, 'POST', `/sweeps/${id}/cancel`],
  [
    'agent_v2_proposal_create',
    { strategyId: id, ...change },
    'POST',
    `/strategies/${id}/proposals`,
    change,
  ],
  [
    'agent_v2_proposal_approve',
    approval,
    'POST',
    `/proposals/${id}/apply`,
    { expectedParentRevision: 3 },
  ],
  ['agent_v2_proposal_reject', { proposalId: id }, 'POST', `/proposals/${id}/reject`],
  ['agent_v2_share_create', { strategyId: id, ...share }, 'PUT', `/strategies/${id}/share`, share],
  ['agent_v2_share_update', { strategyId: id, ...share }, 'PUT', `/strategies/${id}/share`, share],
  ['agent_v2_share_revoke', { strategyId: id }, 'DELETE', `/strategies/${id}/share`],
  ['agent_v2_strategy_fork', { strategyId: id, ...fork }, 'POST', `/strategies/${id}/fork`, fork],
];

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

async function connect(readOnly = false, enableTrade = true, secrets: string[] = []) {
  const calls: Parameters<AgentToolDeps['request']>[] = [];
  const responses: unknown[] = [];
  const server = new McpServer({ name: 'contract-test', version: '1' });
  guardToolSchemas(server);
  const deps: AgentToolDeps = {
    readOnly,
    enableTrade,
    secrets,
    async request(...args) {
      calls.push(args);
      const data = responses.shift();
      if (data instanceof Error) throw data;
      if (data === undefined) throw new Error('Unexpected request');
      return { data };
    },
    async run(work) {
      try {
        return { content: [{ type: 'text', text: await work() }] };
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: String(error) }] };
      }
    },
  };
  registerAgentsLiveTools(server, deps);
  registerAgentsV2Tools(server, deps);
  const client = new Client({ name: 'tests', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
  close = async () => {
    await client.close();
    await server.close();
  };
  const call = (name: string, args: Args) => callTool(client, name, args);
  async function refuse(name: string, args: Args) {
    const before = calls.length;
    expect([name, (await call(name, args)).isError, calls.length]).toEqual([name, true, before]);
  }
  return { client, calls, responses, call, refuse };
}

const contract = (name: string) => ({
  'X-Predictefy-Agents-Contract': name.startsWith('agent_live_') ? 'agents-v1.3' : 'agents-v2',
});

describe('opt-in agent contracts', () => {
  it('registers only reads in read-only mode and never sends a key with GET', async () => {
    const { client, calls, call, responses, refuse } = await connect(true, false);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(reads.map(([name]) => name).sort());
    for (const tool of tools) expect(tool.annotations?.readOnlyHint).toBe(true);
    for (const [name, args, url, query, field] of reads) {
      const page = { nextCursor: null, limit: 25 };
      responses.push(field ? { [field]: [{ id }], page } : { id });
      expect((await call(name, args)).json).toEqual(
        field ? { data: [{ id }], page } : { data: { id } },
      );
      expect(calls.pop()).toEqual(['GET', '/v1/agents' + url, { headers: contract(name), query }]);
      await refuse(name, { ...args, idempotencyKey: key });
    }
    for (const [name, args] of writes) await refuse(name, { ...args, idempotencyKey: key });
  });

  it('keeps emergency stops available with trading off and omits live start', async () => {
    const { client, refuse, call, calls, responses } = await connect(false, false);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain('agent_live_run_kill');
    expect(names).toContain('agent_live_run_halt');
    await refuse('agent_live_run_start', { ...start, idempotencyKey: key });
    for (const action of ['halt', 'kill']) {
      responses.push(stopped);
      const result = await call('agent_live_run_' + action, { runId: id });
      expect(result.json).toEqual({ data: stopped });
      expect(calls.shift()?.[1]).toBe(`/v1/agents/runs/${id}/live/${action}`);
    }
  });

  it('sends the correct header, path and body for all writes, including the approval preflight', async () => {
    const { client, calls, responses, call } = await connect();
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(35);
    for (const [name, args, method, url, body] of writes) {
      const tool = tools.find((t) => t.name === name);
      expect(tool?.annotations?.readOnlyHint).toBe(false);
      expect(tool?.inputSchema.required?.includes('idempotencyKey')).toBe(
        name.startsWith('agent_v2_'),
      );
      const approve = name === 'agent_v2_proposal_approve';
      if (approve) responses.push(base);
      responses.push({ id });
      const result = await call(name, { ...args, idempotencyKey: key });
      expect([name, result.text]).toEqual([name, JSON.stringify({ data: { id } })]);
      if (approve)
        expect(calls.shift()).toEqual([
          'GET',
          `/v1/agents/proposals/${id}`,
          { headers: contract(name) },
        ]);
      expect(calls.shift()).toEqual([
        method,
        '/v1/agents' + url,
        { headers: { ...contract(name), 'Idempotency-Key': key }, body },
      ]);
      expect(calls).toHaveLength(0);
    }
  });

  it('refuses missing v2 keys, padded, blank or malformed keys and unconfirmed live actions before dispatch', async () => {
    const { refuse } = await connect();
    for (const [name, args] of writes) {
      if (name.startsWith('agent_v2_')) await refuse(name, args);
      for (const value of [
        '',
        '  ',
        ' padded',
        'k,2',
        'a\nb',
        'null',
        'undefined',
        'x'.repeat(201),
      ]) {
        await refuse(name, { ...args, idempotencyKey: value });
      }
      await refuse(name, { ...args, idempotencyKey: key, extra: true });
      if ('confirm' in args) {
        const emergency = name === 'agent_live_run_halt' || name === 'agent_live_run_kill';
        if (!emergency) await refuse(name, { ...args, idempotencyKey: key, confirm: undefined });
        for (const confirm of [false, 1, 'true'])
          await refuse(name, { ...args, idempotencyKey: key, confirm });
      }
    }
  });

  it('rejects unsafe path segments on reads and writes', async () => {
    const { refuse } = await connect();
    for (const [name, args] of [...reads, ...writes]) {
      for (const field of Object.keys(args).filter((k) => k.endsWith('Id'))) {
        for (const value of [
          '',
          ' ',
          '.',
          '..',
          '../x',
          'x/y',
          'x\\y',
          '%2e%2e',
          '%2F',
          id + '\n',
          id + '\x7f',
          '\0',
          null,
          42,
        ]) {
          await refuse(name, {
            ...args,
            ...(writes.some(([n]) => n === name) ? { idempotencyKey: key } : {}),
            [field]: value,
          });
        }
      }
    }
  });

  it('rejects missing and mismatched approval inputs without applying the proposal', async () => {
    const { refuse, call, responses, calls } = await connect();
    const name = 'agent_v2_proposal_approve';
    const args = { ...approval, idempotencyKey: key };
    for (const expectedParentRevision of [undefined, 0, null, 1.5])
      await refuse(name, { ...args, expectedParentRevision });
    for (const baseDefinitionHash of [undefined, '', null, 'a'.repeat(63)])
      await refuse(name, { ...args, baseDefinitionHash });
    for (const mismatch of [
      { id: other },
      { baseRevision: 4 },
      { baseDefinitionHash: 'a'.repeat(64) },
    ]) {
      responses.push({ proposal: { ...base.proposal, ...mismatch } });
      expect((await call(name, args)).isError).toBe(true);
    }
    expect(calls.map(([method]) => method)).toEqual(['GET', 'GET', 'GET']);
  });
});

describe('bounded inputs', () => {
  it('checks positive decimal micros, order headroom, integer limits and all six fields', () => {
    expect(
      liveCapsSchema.safeParse({
        ...caps,
        maxOrderUsd: '0.000001',
        maxOrdersPerMinute: 600,
        maxOpenOrders: 1000,
      }).success,
    ).toBe(true);
    for (const field of Object.keys(caps)) {
      for (const value of [
        undefined,
        null,
        false,
        [],
        {},
        0,
        -1,
        NaN,
        Infinity,
        -Infinity,
        Number.MAX_VALUE,
        Number.MIN_VALUE,
        1.1,
        '',
        '0',
        '0.000000',
        '1e3',
        '01',
        '1.0000001',
        '1000000000',
      ]) {
        expect(liveCapsSchema.safeParse({ ...caps, [field]: value }).success).toBe(false);
      }
    }
    for (const invalid of [
      null,
      {},
      { ...caps, maxDailySpendUsd: '10' },
      { ...caps, maxOpenExposureUsd: '10' },
      { ...caps, maxOpenOrders: 1001 },
      { ...caps, maxOrdersPerMinute: 601 },
      { ...caps, extra: true },
    ]) {
      expect(liveCapsSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('rejects malformed policies, duplicate bindings, cross-lane fields and nested pollution', async () => {
    const { refuse } = await connect();
    const polluted = { ['__proto__']: { polluted: true } };
    for (const invalid of [
      { caps: { ...caps, ...polluted } },
      { caps: { ...caps, constructor: { prototype: {} } } },
      { bindings: [] },
      { bindings: [id, id.toUpperCase()] },
      { bindings: [id, other, id] },
      { bindings: [null] },
      { legPolicy: { mode: 'single_venue', extra: 1 } },
      {
        legPolicy: {
          mode: 'bounded_multi_leg',
          maxUnhedgedUsd: '1',
          maxUnwindLossUsd: '1',
          hedgeTimeoutMs: 499,
        },
      },
    ])
      await refuse('agent_live_run_start', { ...start, ...invalid, idempotencyKey: key });
    for (const invalid of [
      { relayId: id },
      { credentialId: undefined },
      { linkCode: 'x' },
      { venue: LIVE_BINDING_VENUES.delegated_wallet_relay },
    ]) {
      await refuse('agent_live_binding_create', {
        ...binding,
        ...invalid,
        confirm: true,
        idempotencyKey: key,
      });
    }
    expect(Object.hasOwn({}, 'polluted')).toBe(false);
  });

  it('bounds arrays and ranges without expanding the grid', () => {
    const args = { ...sweep, strategyId: id, idempotencyKey: key };
    const range = { path, from: 1, to: 20, step: 1 };
    const large = ['a', 'b', 'c'].map((k) => ({ ...range, path: '/params/' + k }));
    const sparse = Array<number>(2);
    sparse[1] = 5;
    for (const axes of [
      undefined,
      null,
      [],
      Array(2),
      [null],
      [{ path, values: sparse }],
      [range, range],
      large,
      [{ ...range, to: 1e12 }],
      [{ ...range, step: 0 }],
      [{ ...range, step: 2 }],
      [{ ...range, from: 25 }],
      [{ path, values: [1, 1] }],
      [{ path, values: [NaN] }],
      [{ path, values: [Infinity] }],
      [{ path, values: [Number.MAX_SAFE_INTEGER + 1] }],
      [{ ...range, values: [1] }],
      ...[
        '../x',
        '/params/__proto__',
        '/params/constructor',
        '/params/maxAgeMs',
        '/advanced/signals/conditions/prototype/value',
      ].map((p) => [{ ...range, path: p }]),
    ])
      expect(sweepCreateSchema.safeParse({ ...args, axes }).success).toBe(false);
    expect(sweepCreateSchema.safeParse({ ...args, proposalId: id }).success).toBe(false);
    expect(sweepCreateSchema.safeParse({ ...args, axes: undefined, proposalId: id }).success).toBe(
      true,
    );
    expect(
      sweepCreateSchema.safeParse({
        ...args,
        axes: large.map((item, i) => ({ ...item, to: [10, 10, 5][i] })),
      }).success,
    ).toBe(true);
  });

  it('refuses ambiguous changes, malformed code and prototype paths', async () => {
    const { refuse } = await connect();
    for (const invalid of [
      {},
      { changes: [] },
      { changes: [{ op: 'set_mode', after: 'live' }] },
      { changes: [{ op: 'set_param', path: '/params/constructor', after: 1 }] },
      { changes: [{ op: 'put_condition', after: { ['__proto__']: {} } }] },
      { code: { source: 'x', remove: true } },
      { code: { source: 'x'.repeat(8193) } },
      { code: { patch: ' ' } },
    ])
      await refuse('agent_v2_proposal_create', {
        strategyId: id,
        baseRevision: 1,
        idempotencyKey: key,
        ...invalid,
      });
  });
});

describe('agent response handling', () => {
  it.each(['halt', 'kill'])(
    'preserves live stop evidence on %s even when the run is oversized',
    async (action) => {
      const { call, responses } = await connect();
      for (const length of [5, MAX_RESPONSE_BYTES]) {
        responses.push({ run: { notes: 'x'.repeat(length) }, ...stopped });
        const result = await call('agent_live_run_' + action, {
          ...stop,
          runId: id,
          idempotencyKey: key,
        });
        expect(result.json).toMatchObject({ data: stopped });
        expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
      }
    },
  );

  it('scrubs response fields and free text before serialization and hides raw failures', async () => {
    const secret = randomUUID();
    const marker = randomUUID();
    const { call, responses } = await connect(false, true, [secret]);
    responses.push({
      reconciliation: {
        ...stopped,
        detail: secret,
        access_token: marker,
        nested: [
          {
            privateKey: marker,
            authorization: marker,
            token: marker,
            password: marker,
            secret: marker,
            info: 'Bearer ' + marker,
          },
        ],
      },
    });
    const result = await call('agent_live_reconciliation', { runId: id });
    expect(result.json).toMatchObject({ data: { reconciliation: stopped } });
    expect(result.text).not.toContain(marker);
    expect(result.text).not.toContain(secret);
    responses.push(
      Object.assign(new Error(marker + secret), { code: 'REVISION_CONFLICT', requestId: marker }),
    );
    const failed = await call('agent_v2_strategy_fork', { strategyId: id, idempotencyKey: key });
    expect(failed.isError).toBe(true);
    expect(failed.text).toContain('REVISION_CONFLICT');
    expect(failed.text).not.toContain(marker);
    expect(failed.text).not.toContain(secret);
  });

  it('redacts an echoed one-time link code even under an unrelated label', async () => {
    const linkCode = randomUUID();
    const { call, responses } = await connect();
    responses.push({ binding: { id, linkCode, description: linkCode } });
    const result = await call('agent_live_binding_create', {
      lane: 'delegated_wallet_relay',
      venue: LIVE_BINDING_VENUES.delegated_wallet_relay,
      relayId: id,
      linkCode,
      confirm: true,
      idempotencyKey: key,
    });
    expect(result.json).toMatchObject({ data: { binding: { id } } });
    expect(result.text).not.toContain(linkCode);
  });

  it('documents and preserves currentTermsHash alongside currentTermsVersion in agent_live_readiness', async () => {
    const termsHash = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
    const evmPrivateKey = '0x' + '1f'.repeat(32);
    const apiSecret = 'sk_live_' + randomUUID().replace(/-/g, '');
    const { client, call, calls, responses } = await connect(false, true, [
      evmPrivateKey,
      apiSecret,
    ]);

    const { tools } = await client.listTools();
    const readinessTool = tools.find((tool) => tool.name === 'agent_live_readiness');
    const consentTool = tools.find((tool) => tool.name === 'agent_live_consent');
    expect(readinessTool?.description).toContain('currentTermsVersion');
    expect(readinessTool?.description).toContain('currentTermsHash');
    expect(Buffer.byteLength(readinessTool?.description ?? '', 'utf8')).toBeLessThanOrEqual(1_024);
    expect(consentTool?.description).toContain('currentTermsVersion');
    expect(consentTool?.description).toContain('currentTermsHash');
    expect(Buffer.byteLength(consentTool?.description ?? '', 'utf8')).toBeLessThanOrEqual(1_024);

    // 1. Public 64-hex SHA-256 currentTermsHash passes through intact while real secrets are scrubbed.
    const eligibilityBase = {
      eligible: false,
      planEntitled: true,
      consentActive: false,
      currentTermsVersion: '2026-12-30-v1',
      currentTermsHash: termsHash,
      limitsConfigured: true,
      activeLiveRuns: 0,
      maxLiveRuns: 1,
      verifiedBindings: 1,
      enabledLanes: ['core_execution'],
      reasons: ['CONSENT_REQUIRED'],
    };
    responses.push({
      ...eligibilityBase,
      privateKey: evmPrivateKey,
      detail: `leaked ${evmPrivateKey} ${apiSecret}`,
    });
    const withHash = await call('agent_live_readiness', {});
    expect(withHash.isError).toBe(false);
    expect(withHash.json).toEqual({
      data: {
        ...eligibilityBase,
        detail: '[redacted]',
      },
    });
    expect(withHash.text).toContain(termsHash);
    expect(withHash.text).not.toContain(evmPrivateKey);
    expect(withHash.text).not.toContain(evmPrivateKey.slice(2));
    expect(withHash.text).not.toContain(apiSecret);
    expect(withHash.text).not.toContain('"privateKey"');

    // Returned version + hash can be fed directly into agent_live_consent.
    responses.push({ consentActive: true, termsVersion: '2026-12-30-v1', termsHash });
    const consentResult = await call('agent_live_consent', {
      termsVersion: '2026-12-30-v1',
      termsHash,
      acknowledge: 'I_ACCEPT_LIVE_TRADING_RISK',
      confirm: true,
      idempotencyKey: key,
    });
    expect(consentResult.isError).toBe(false);
    expect(consentResult.json).toEqual({
      data: { consentActive: true, termsVersion: '2026-12-30-v1', termsHash },
    });
    expect(calls.pop()).toEqual([
      'POST',
      '/v1/agents/live/consents',
      {
        headers: { 'X-Predictefy-Agents-Contract': 'agents-v1.3', 'Idempotency-Key': key },
        body: {
          termsVersion: '2026-12-30-v1',
          termsHash,
          acknowledge: 'I_ACCEPT_LIVE_TRADING_RISK',
        },
      },
    ]);

    // 2. Explicit null currentTermsHash passes through as null.
    const eligibilityNull = {
      ...eligibilityBase,
      currentTermsVersion: null,
      currentTermsHash: null,
    };
    responses.push(eligibilityNull);
    const withNull = await call('agent_live_readiness', {});
    expect(withNull.isError).toBe(false);
    expect(withNull.json).toEqual({ data: eligibilityNull });

    // 3. Omitted currentTermsHash stays omitted (never fabricated).
    const { currentTermsHash: _omitted, ...eligibilityOmitted } = eligibilityBase;
    responses.push(eligibilityOmitted);
    const withOmitted = await call('agent_live_readiness', {});
    expect(withOmitted.isError).toBe(false);
    expect(withOmitted.json).toEqual({ data: eligibilityOmitted });
    expect(withOmitted.text).not.toContain('currentTermsHash');
  });
});
