// agents-live-v2-e2e-contract.test.ts: end-to-end contract checks for the TA1L (agents-v1.3) and
// TA2 (agents-v2) MCP tools, registered on the real server next to the TA1 Part 1 agents tools.
// It proves Idempotency-Key forwarding, structured refusal codes, zero secret echo in tool output,
// and that the Part 1 family keeps its own transport. Zero network (injected transports).
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from '@jest/globals';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  registerAgentsLiveTools,
  registerAgentsV2Tools,
  type AgentToolDeps,
} from '../src/index.js';
import { createMcpServer } from '../src/server.js';
import { LIVE_BINDING_VENUES } from '../src/venues.js';
import { apiError, callTool, fakeFetch, ok } from './helpers.js';

const RUN = '6b1f0c52-8d0e-4c57-9a2b-1f0e6c3d2a11';
const STRAT = '7d3f8a52-1b0c-4e65-8a91-3c5d7e9f1b22';
const ORG = '0b7e4c1a-3f52-4d8e-9c60-5a1b2c3d4e5f';
const HASH = 'c'.repeat(64);
const caps = {
  maxOrderUsd: '10',
  maxOpenExposureUsd: '50',
  maxDailySpendUsd: '50',
  maxDailyLossUsd: '20',
  maxOrdersPerMinute: 5,
  maxOpenOrders: 5,
};
const start = {
  strategyId: STRAT,
  revision: 3,
  readinessId: ORG,
  confirm: true,
  caps,
  legPolicy: { mode: 'single_venue' },
  bindings: [RUN],
};
const consent = {
  termsVersion: 'v1',
  termsHash: HASH,
  acknowledge: 'I_ACCEPT_LIVE_TRADING_RISK',
  confirm: true,
};
const coreBinding = {
  lane: 'core_execution',
  venue: LIVE_BINDING_VENUES.core_execution,
  credentialId: ORG,
  confirm: true,
};
const share = { strategyId: STRAT, orgId: ORG, access: 'viewer', confirm: true };
const stop = { runId: RUN, confirm: true, reason: 'stop' };
const base = { proposal: { id: RUN, baseRevision: 3, baseDefinitionHash: HASH } };

const param = { op: 'set_param', path: '/params/edgeCents', after: 2 };
const wide = { id: 'wide', feed: 'spread@1', field: 'spreadMicros', op: 'gte', value: 20000 };
const signal = { op: 'put_condition', after: wide };
const propose = (change: Args) => ({ strategyId: STRAT, baseRevision: 3, changes: [change] });

type Args = Record<string, unknown>;
type Write = [name: string, args: Args, method: string, path: string];
const WRITES: Write[] = [
  ['agent_live_consent', consent, 'POST', '/live/consents'],
  ['agent_live_consent_revoke', { confirm: true }, 'DELETE', '/live/consents/current'],
  ['agent_live_limits_update', { ...caps, confirm: true }, 'PATCH', '/live/limits'],
  [
    'agent_live_relay_register',
    {
      name: 'Relay',
      baseUrl: 'https://relay.example.org',
      keyId: 'r1',
      publicKey: 'a'.repeat(43),
      confirm: true,
    },
    'POST',
    '/live/relays',
  ],
  [
    'agent_live_readiness_check',
    {
      strategyId: STRAT,
      revision: 3,
      caps,
      legPolicy: start.legPolicy,
      bindings: start.bindings,
    },
    'POST',
    '/live/readiness',
  ],
  [
    'agent_live_run_caps_update',
    { runId: RUN, maxOpenOrders: 2, confirm: true },
    'PATCH',
    `/runs/${RUN}/live`,
  ],
  ['agent_live_binding_create', coreBinding, 'POST', '/live/bindings'],
  [
    'agent_live_binding_revoke',
    { bindingId: RUN, confirm: true },
    'DELETE',
    `/live/bindings/${RUN}`,
  ],
  ['agent_live_run_start', start, 'POST', `/strategies/${STRAT}/live/runs`],
  ['agent_live_run_halt', stop, 'POST', `/runs/${RUN}/live/halt`],
  ['agent_live_run_kill', stop, 'POST', `/runs/${RUN}/live/kill`],
  [
    'agent_v2_sweep_create',
    {
      strategyId: STRAT,
      revision: 3,
      window: { since: '2026-12-26T00:00:00Z', until: '2026-12-26T01:00:00Z' },
      axes: [{ path: '/params/edgeCents', values: [1, 2] }],
    },
    'POST',
    `/strategies/${STRAT}/sweeps`,
  ],
  ['agent_v2_sweep_cancel', { sweepId: RUN }, 'POST', `/sweeps/${RUN}/cancel`],
  ['agent_v2_proposal_create', propose(param), 'POST', `/strategies/${STRAT}/proposals`],
  // Signals have no tool of their own: a proposal adds the condition.
  ['agent_v2_proposal_create', propose(signal), 'POST', `/strategies/${STRAT}/proposals`],
  [
    'agent_v2_proposal_approve',
    { proposalId: RUN, confirm: true, expectedParentRevision: 3, baseDefinitionHash: HASH },
    'POST',
    `/proposals/${RUN}/apply`,
  ],
  ['agent_v2_proposal_reject', { proposalId: RUN }, 'POST', `/proposals/${RUN}/reject`],
  ['agent_v2_share_create', share, 'PUT', `/strategies/${STRAT}/share`],
  ['agent_v2_share_update', share, 'PUT', `/strategies/${STRAT}/share`],
  ['agent_v2_share_revoke', { strategyId: STRAT }, 'DELETE', `/strategies/${STRAT}/share`],
  ['agent_v2_strategy_fork', { strategyId: STRAT }, 'POST', `/strategies/${STRAT}/fork`],
];

type Read = [name: string, args: Args, path: string, field?: string];
const READS: Read[] = [
  ['agent_live_readiness', {}, '/live/eligibility'],
  ['agent_live_limits_get', {}, '/live/limits'],
  ['agent_live_binding_get', { bindingId: RUN }, `/live/bindings/${RUN}`],
  ['agent_live_binding_list', {}, '/live/bindings', 'bindings'],
  ['agent_live_relay_list', {}, '/live/relays'],
  ['agent_live_run_get', { runId: RUN }, `/runs/${RUN}/live`],
  ['agent_live_orders', { runId: RUN }, `/runs/${RUN}/live/orders`, 'orders'],
  ['agent_live_reconciliation', { runId: RUN }, `/runs/${RUN}/live/reconciliation`],
  ['agent_v2_capabilities', {}, '/schema'],
  ['agent_v2_sweep_get', { sweepId: RUN }, `/sweeps/${RUN}`],
  ['agent_v2_sweep_list', { strategyId: STRAT }, `/strategies/${STRAT}/sweeps`, 'sweeps'],
  ['agent_v2_sweep_results', { sweepId: RUN }, `/sweeps/${RUN}/results`, 'results'],
  ['agent_v2_proposal_get', { proposalId: RUN }, `/proposals/${RUN}`],
  ['agent_v2_proposal_list', { strategyId: STRAT }, `/strategies/${STRAT}/proposals`, 'proposals'],
  ['agent_v2_shares_list', { orgId: ORG }, '/strategies', 'strategies'],
];

const PART1 = [
  'agents_engage_kill_switch',
  'agents_fork_template',
  'agents_get_backtest',
  'agents_get_kill_switch',
  'agents_get_run',
  'agents_get_strategy',
  'agents_get_template',
  'agents_halt_run',
  'agents_kill_run',
  'agents_list_backtests',
  'agents_list_run_events',
  'agents_list_runs',
  'agents_list_strategies',
  'agents_list_templates',
  'agents_reset_kill_switch',
  'agents_validate_strategy',
];

interface Sent {
  method: string;
  path: string;
  headers: Record<string, string>;
  query?: unknown;
  body?: unknown;
}

const contract = (name: string) => (name.startsWith('agent_live_') ? 'agents-v1.3' : 'agents-v2');
const page = (field?: string) =>
  field ? { [field]: [{ id: RUN }], page: { nextCursor: null, limit: 25 } } : { id: RUN };
const freshKey = () => 'e2e-' + randomUUID();

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

async function connect(http: Response[] = []) {
  const secret = randomUUID();
  const apiKey = randomUUID();
  const sent: Sent[] = [];
  const replies: unknown[] = [];
  const transport = fakeFetch(...http);
  const server = createMcpServer({ apiKey, fetch: transport.fn, enableTrade: false });
  const deps: AgentToolDeps = {
    readOnly: false,
    enableTrade: true,
    secrets: [secret, apiKey],
    async request(method, path, options) {
      sent.push({ method, path, ...options });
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
  registerAgentsLiveTools(server, deps);
  registerAgentsV2Tools(server, deps);
  const client = new Client({ name: 'e2e-contract', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
  close = async () => {
    await client.close();
    await server.close();
  };
  const call = (name: string, args: Args) => callTool(client, name, args);
  return { client, sent, replies, call, http: transport.calls, secret, apiKey };
}

describe('TA1L and TA2 tool surface on the real server', () => {
  it('registers every live and v2 tool beside the unchanged TA1 Part 1 family', async () => {
    const { client } = await connect();
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    const expected = [...WRITES, ...READS].map(([name]) => name);
    expect(names.filter((n) => /^agent_(?:live|v2)_/.test(n)).sort()).toEqual(
      [...new Set(expected)].sort(),
    );
    expect(names.filter((n) => n.startsWith('agents_')).sort()).toEqual(PART1);
  });
});

describe('Idempotency-Key forwarding', () => {
  it('forwards the exact caller key on every write, replays it unchanged, and selects the contract', async () => {
    const { call, sent, replies } = await connect();
    for (const [name, args, method, path] of WRITES) {
      const key = freshKey();
      for (const attempt of [1, 2]) {
        if (name === 'agent_v2_proposal_approve') replies.push(base);
        replies.push({ id: RUN });
        const result = await call(name, { ...args, idempotencyKey: key });
        expect([name, attempt, result.isError, result.json]).toEqual([
          name,
          attempt,
          false,
          { data: { id: RUN } },
        ]);
        const write = sent.pop();
        expect(write).toMatchObject({ method, path: '/v1/agents' + path });
        expect(write?.headers).toEqual({
          'X-Predictefy-Agents-Contract': contract(name),
          'Idempotency-Key': key,
        });
      }
      for (const preflight of sent.splice(0)) {
        expect(preflight.method).toBe('GET');
        expect(preflight.headers).not.toHaveProperty('Idempotency-Key');
      }
    }
  });

  it('never sends a key on reads and refuses a key argument on a read tool', async () => {
    const { call, sent, replies } = await connect();
    for (const [name, args, path, field] of READS) {
      replies.push(page(field));
      expect((await call(name, args)).isError).toBe(false);
      const read = sent.pop();
      expect(read).toMatchObject({ method: 'GET', path: '/v1/agents' + path });
      expect(read?.headers).toEqual({ 'X-Predictefy-Agents-Contract': contract(name) });
      expect((await call(name, { ...args, idempotencyKey: freshKey() })).isError).toBe(true);
      expect(sent).toHaveLength(0);
    }
  });

  it('refuses missing v2 keys and malformed keys on both contracts before dispatch', async () => {
    const { call, sent } = await connect();
    for (const [name, args] of WRITES) {
      const missing = name.startsWith('agent_v2_') ? [undefined] : [];
      for (const idempotencyKey of [...missing, '', ' ', 'a,b', 'x'.repeat(201)]) {
        expect([name, (await call(name, { ...args, idempotencyKey })).isError]).toEqual([
          name,
          true,
        ]);
      }
    }
    expect(sent).toHaveLength(0);
  });
});

describe('structured refusal codes', () => {
  const refusals: [string, string, Args][] = [
    ['agent_live_run_start', 'FEE_UNVERIFIED', start],
    ['agent_live_run_start', 'LIVE_CAPS_EXCEEDED', start],
    ['agent_live_run_start', 'KILL_SWITCH_ACTIVE', start],
    ['agent_live_binding_create', 'LIVE_BINDING_NOT_VERIFIED', coreBinding],
    ['agent_v2_share_create', 'ORG_ROLE_INSUFFICIENT', share],
    ['agent_v2_strategy_fork', 'ORG_ACCESS_DENIED', { strategyId: STRAT, orgId: ORG }],
  ];

  it.each(refusals)(
    '%s surfaces %s with a same-key retry hint and no upstream text',
    async (name, code, args) => {
      const { call, replies, secret, sent } = await connect();
      const key = freshKey();
      replies.push(
        Object.assign(new Error(`upstream detail ${secret}`), {
          code,
          status: code.startsWith('ORG_') ? 403 : 409,
          requestId: secret,
          details: { apiSecret: secret },
        }),
      );
      const result = await call(name, { ...args, idempotencyKey: key });
      expect(result.isError).toBe(true);
      expect(result.text).toContain(code + '. If retrying, use the same idempotencyKey.');
      for (const leak of [secret, 'upstream detail', key]) expect(result.text).not.toContain(leak);
      expect(sent[0]?.headers['Idempotency-Key']).toBe(key);
    },
  );

  it('returns a cross-tenant 403 on a read as the bare code without a retry hint', async () => {
    const { call, replies, secret } = await connect();
    replies.push(Object.assign(new Error(secret), { code: 'ORG_ACCESS_DENIED', status: 403 }));
    const result = await call('agent_v2_shares_list', { orgId: ORG });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('ORG_ACCESS_DENIED');
    expect(result.text).not.toContain('idempotencyKey');
    expect(result.text).not.toContain(secret);
  });

  it('masks unknown, lowercase or secret-shaped codes as AGENT_REQUEST_FAILED', async () => {
    const { call, replies } = await connect();
    for (const code of ['forbidden', 'ACCESS_TOKEN_LEAKED', 42, '', 'X'.repeat(80)]) {
      replies.push(Object.assign(new Error('raw'), { code }));
      const result = await call('agent_live_run_kill', { ...stop, idempotencyKey: freshKey() });
      expect([code, result.isError]).toEqual([code, true]);
      expect(result.text).toContain('AGENT_REQUEST_FAILED');
      expect(result.text).not.toContain('raw');
    }
  });

  it('refuses over-cap or unconfirmed live starts locally and sends nothing', async () => {
    const { call, sent } = await connect();
    for (const bad of [
      { caps: { ...caps, maxOrderUsd: '60' } },
      { caps: { ...caps, maxOpenOrders: 1001 } },
      { caps: { ...caps, maxDailyLossUsd: '0' } },
      { confirm: false },
      { bindings: [RUN, RUN] },
    ]) {
      const result = await call('agent_live_run_start', {
        ...start,
        ...bad,
        idempotencyKey: freshKey(),
      });
      expect([bad, result.isError]).toEqual([bad, true]);
    }
    expect(sent).toHaveLength(0);
  });
});

describe('zero secret echo', () => {
  it('never returns configured secrets, credential fields, link codes or keys in tool output', async () => {
    const { call, replies, secret, apiKey } = await connect();
    const linkCode = randomUUID();
    const key = freshKey();
    const card = ['pk', 'live', randomUUID().replace(/-/g, '')].join('_');
    const pemBody = randomUUID();
    const pem = ['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' ') + pemBody;
    const bearerToken = randomUUID();
    const bearer = 'Bearer ' + bearerToken;
    const leaky = {
      id: RUN,
      note: `see ${secret}`,
      echoed: apiKey,
      privateKey: secret,
      apiSecret: secret,
      access_token: secret,
      idempotencyKey: key,
      linkCode,
      description: linkCode,
      nested: [{ authorization: bearer, blob: pem, card, info: bearer }],
    };
    const cases: [string, Args, string?][] = [
      [
        'agent_live_binding_create',
        {
          lane: 'delegated_wallet_relay',
          venue: LIVE_BINDING_VENUES.delegated_wallet_relay,
          relayId: RUN,
          linkCode,
          confirm: true,
          idempotencyKey: key,
        },
      ],
      ['agent_live_consent', { ...consent, idempotencyKey: key }],
      ['agent_live_run_kill', { ...stop, idempotencyKey: key }],
      ['agent_live_reconciliation', { runId: RUN }],
      ['agent_v2_sweep_results', { sweepId: RUN }, 'results'],
      ['agent_v2_proposal_get', { proposalId: RUN }],
    ];
    for (const [name, args, field] of cases) {
      replies.push(field ? { [field]: [leaky], page: { nextCursor: null } } : { run: leaky });
      const result = await call(name, args);
      expect([name, result.isError]).toEqual([name, false]);
      expect(result.text).toContain(RUN);
      // Only the binding call knows the one-time link code, so only it can scrub free-text echoes.
      const known = name === 'agent_live_binding_create' ? [linkCode] : [];
      for (const leak of [secret, apiKey, key, card, pemBody, bearerToken, '"linkCode"'])
        expect([name, result.text.includes(leak)]).toEqual([name, false]);
      for (const leak of known) expect(result.text).not.toContain(leak);
    }
  });
});

describe('TA1 Part 1 tools stay unaffected', () => {
  it('keep their own HTTP transport, header set and refusal hints', async () => {
    const { call, sent, http, apiKey } = await connect([
      ok({ killSwitch: { active: false } }),
      apiError(409, 'KILL_SWITCH_ACTIVE', 'Server says no.', { requestId: 'req-e2e' }),
    ]);
    const status = await call('agents_get_kill_switch', {});
    expect(status.isError).toBe(false);
    expect(status.json).toMatchObject({ data: { active: false } });
    const blocked = await call('agents_fork_template', {
      templateId: STRAT,
      idempotencyKey: freshKey(),
    });
    expect(blocked.isError).toBe(true);
    expect(blocked.text).toContain('KILL_SWITCH_ACTIVE: Server says no. Hint: ');
    expect(blocked.text).toContain('agents_get_kill_switch');
    expect(sent).toHaveLength(0);
    expect(http.map((c) => new URL(c.url).pathname)).toEqual([
      '/v1/agents/kill-switch',
      `/v1/agents/strategies/${STRAT}/fork`,
    ]);
    for (const c of http)
      expect(new Headers(c.headers).has('x-predictefy-agents-contract')).toBe(false);
    for (const text of [status.text, blocked.text]) expect(text).not.toContain(apiKey);
  });
});
