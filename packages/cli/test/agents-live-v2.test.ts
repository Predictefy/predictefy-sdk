import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from '@jest/globals';
import { runCli } from '../src/index.js';

const dir = mkdtempSync(join(tmpdir(), 'agent-cli-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
function file(value: unknown) {
  const path = join(dir, randomUUID());
  writeFileSync(path, JSON.stringify(value));
  return path;
}

const target = '6b1f0c52-8d0e-4c57-9a2b-1f0e6c3d2a11';
const other = '0b7e4c1a-3f52-4d8e-9c60-5a1b2c3d4e5f';
const hash = 'ac'.repeat(32);
const key = ['--idempotency-key', 'action-1'];
const live = 'agents-live';
const v2 = 'agents-v2';
const caps = {
  maxOrderUsd: '10',
  maxOpenExposureUsd: '50',
  maxDailySpendUsd: '60',
  maxDailyLossUsd: '20',
  maxOrdersPerMinute: 5,
  maxOpenOrders: 10,
};
const limits = [
  '--max-order-usd',
  '10',
  '--max-open-exposure-usd',
  '50',
  '--max-daily-spend-usd',
  '60',
  '--max-daily-loss-usd',
  '20',
  '--max-orders-per-minute',
  '5',
  '--max-open-orders',
  '10',
];
const settings = ['--revision', '3', '--bindings', other, '--leg-policy', 'single_venue'];
const ready = [live, 'readiness', target, ...settings];
const start = [
  live,
  'run',
  'start',
  target,
  ...settings,
  ...limits,
  '--readiness-id',
  other,
  '--confirm-live',
];
const expectedLive = { caps, legPolicy: { mode: 'single_venue' }, bindings: [other] };
const sweep = {
  revision: 3,
  window: { since: '2026-01-01T00:00:00Z', until: '2026-01-01T01:00:00Z' },
  axes: [{ path: '/params/edgeCents', values: [1, 2] }],
};
const proposal = {
  baseRevision: 3,
  changes: [{ op: 'set_param', path: '/params/edgeCents', after: 2 }],
};
const approve = [
  v2,
  'proposal',
  'approve',
  target,
  '--expected-parent-revision',
  '3',
  '--base-definition-hash',
  hash,
  '--confirm',
];
const share = ['--org-id', other, '--access', 'viewer', '--confirm'];
const preview = {
  proposal: { id: target, baseRevision: 3, baseDefinitionHash: hash, status: 'proposed' },
};

async function invoke(
  args: string[],
  data: unknown = { ok: true },
  status = 200,
  current: unknown = preview,
) {
  const calls: { path: string; method?: string; headers: Headers; body: unknown }[] = [];
  const secret = randomUUID();
  let out = '',
    err = '';
  const code = await runCli(args, {
    env: { PREDICTEFY_API_KEY: secret },
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
    fetch: async (input, init) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ path: url.pathname + url.search, method: init?.method, headers, body });
      if (args.includes('approve') && init?.method === 'GET')
        return Response.json({ success: true, data: current });
      return Response.json(
        status >= 400 ? { success: false, error: data } : { success: true, data },
        { status },
      );
    },
  });
  return { code, out, err, calls, secret };
}

async function refused(args: string[]) {
  const { code, out, calls } = await invoke(args);
  expect({ args, code, out, calls }).toEqual({ args, code: 2, out: '', calls: [] });
}

interface Example {
  args: string[];
  path: string;
  method: string;
  body?: unknown;
}
const examples: Example[] = [
  {
    args: [
      live,
      'consent',
      '--terms-version',
      '1',
      '--terms-hash',
      hash,
      '--acknowledge',
      'I_ACCEPT_LIVE_TRADING_RISK',
    ],
    method: 'POST',
    path: 'live/consents',
    body: { termsVersion: '1', termsHash: hash, acknowledge: 'I_ACCEPT_LIVE_TRADING_RISK' },
  },
  {
    args: [live, 'binding', 'create', '--lane', 'core_execution', '--credential-id', other],
    method: 'POST',
    path: 'live/bindings',
    body: { lane: 'core_execution', venue: expect.stringMatching(/^[a-z]+$/), credentialId: other },
  },
  {
    args: [live, 'binding', 'create', '--lane', 'delegated_wallet_relay', '--relay-id', other],
    method: 'POST',
    path: 'live/bindings',
    body: {
      lane: 'delegated_wallet_relay',
      venue: expect.stringMatching(/^[a-z]+$/),
      relayId: other,
    },
  },
  { args: [live, 'binding', 'revoke', target], method: 'DELETE', path: 'live/bindings/' + target },
  {
    args: [...ready, ...limits],
    method: 'POST',
    path: 'readiness',
    body: { strategyId: target, revision: 3, mode: 'live', live: expectedLive },
  },
  {
    args: start,
    method: 'POST',
    path: `strategies/${target}/runs`,
    body: {
      revision: 3,
      readinessId: other,
      mode: 'live',
      confirm: true,
      live: { ...expectedLive, confirmLive: 'START_LIVE_TRADING' },
    },
  },
  {
    args: [live, 'run', 'halt', target, '--reason', 'done', '--confirm'],
    method: 'POST',
    path: `runs/${target}/halt`,
    body: { reason: 'done', confirm: true },
  },
  {
    args: [live, 'run', 'kill', target, '--confirm'],
    method: 'POST',
    path: `runs/${target}/kill`,
    body: { confirm: true },
  },
  {
    args: [live, 'orders', target, '--limit', '100', '--status', 'open'],
    method: 'GET',
    path: `runs/${target}/orders?limit=100&status=open`,
  },
  { args: [live, 'reconciliation', target], method: 'GET', path: `runs/${target}/live` },
  { args: [v2, 'capabilities'], method: 'GET', path: 'schema' },
  {
    args: [v2, 'sweep', 'create', target, '--file', file(sweep)],
    method: 'POST',
    path: `strategies/${target}/sweeps`,
    body: sweep,
  },
  { args: [v2, 'sweep', 'get', target], method: 'GET', path: 'sweeps/' + target },
  {
    args: [v2, 'sweep', 'list', target, '--cursor', 'a+/='],
    method: 'GET',
    path: `strategies/${target}/sweeps?cursor=a%2B%2F%3D`,
  },
  {
    args: [v2, 'sweep', 'cancel', target, '--confirm'],
    method: 'POST',
    path: `sweeps/${target}/cancel`,
  },
  {
    args: [v2, 'sweep', 'results', target, '--sort', 'index'],
    method: 'GET',
    path: `sweeps/${target}/results?sort=index`,
  },
  {
    args: [v2, 'proposal', 'create', target, '--file', file(proposal)],
    method: 'POST',
    path: `strategies/${target}/proposals`,
    body: proposal,
  },
  { args: [v2, 'proposal', 'get', target], method: 'GET', path: 'proposals/' + target },
  {
    args: [v2, 'proposal', 'list', target, '--status', 'proposed', '--kind', 'code'],
    method: 'GET',
    path: `strategies/${target}/proposals?status=proposed&kind=code`,
  },
  {
    args: approve,
    method: 'POST',
    path: `proposals/${target}/apply`,
    body: { expectedParentRevision: 3 },
  },
  { args: [v2, 'proposal', 'reject', target], method: 'POST', path: `proposals/${target}/reject` },
  ...['create', 'update'].map((action) => ({
    args: [v2, 'share', action, target, ...share],
    method: 'PUT',
    path: `strategies/${target}/share`,
    body: { orgId: other, access: 'viewer', confirm: true },
  })),
  {
    args: [v2, 'share', 'list', '--org-id', other],
    method: 'GET',
    path: `strategies?scope=org&orgId=${other}`,
  },
  {
    args: [v2, 'share', 'revoke', target, '--confirm'],
    method: 'DELETE',
    path: `strategies/${target}/share`,
  },
  {
    args: [v2, 'strategy', 'fork', target, '--revision', '3', '--name', 'Copy'],
    method: 'POST',
    path: `strategies/${target}/fork`,
    body: { revision: 3, name: 'Copy' },
  },
];

describe('agent contracts', () => {
  it.each(examples)('$method $path', async ({ args, path, method, body }) => {
    const read = method === 'GET';
    const result = await invoke([...args, ...(read ? [] : key), '--json']);
    expect([result.code, result.err, result.out]).toEqual([
      0,
      '',
      JSON.stringify({ success: true, data: { ok: true } }) + '\n',
    ]);
    expect(result.calls).toHaveLength(args === approve ? 2 : 1);
    const sent = result.calls.at(-1);
    expect(sent).toMatchObject({ method, path: '/v1/agents/' + path, body });
    expect(sent?.headers.get('authorization')).toBe('Bearer ' + result.secret);
    expect(sent?.headers.get('x-predictefy-agents-contract')).toBe(
      args[0] === live ? 'agents-v1.3' : 'agents-v2',
    );
    expect(sent?.headers.get('idempotency-key')).toBe(read ? null : key[1]);
    if (read) await refused([...args, ...key]);
    else {
      await refused(args);
      await refused([...args, '--idempotency-key', ' ']);
      if (args.includes('--confirm'))
        await refused([...args.filter((arg) => arg !== '--confirm'), ...key]);
    }
  });

  it.each(examples.filter((e) => e.args.includes(target)))(
    'rejects traversal for $path',
    async ({ args, method }) => {
      await refused([
        ...args.map((value) => (value === target ? '../' + target : value)),
        ...(method === 'GET' ? [] : key),
      ]);
    },
  );

  it.each([
    '',
    ' ',
    '..',
    '%2e%2e',
    '%2f',
    'a/b',
    target + '?x',
    target + '#x',
    target + '\\x',
    target + '\n',
  ])('rejects invalid ID %j', async (value) => {
    await refused([live, 'orders', value]);
    await refused([v2, 'share', 'list', '--org-id', value]);
  });

  it.each(['0', '-1', '101', '1.1', 'NaN', '1e2', '9007199254740992'])(
    'rejects limit %s',
    async (value) => {
      await refused([v2, 'sweep', 'results', target, '--limit', value]);
    },
  );

  it('rejects missing, repeated and misplaced flags', async () => {
    for (const args of [
      start.slice(0, -1),
      [...start, '--confirm'],
      [...start, '--confirm-live=false'],
      [...start, '--revision', '4'],
      [...start, '--max-order-usd', '1'],
      [...start, '--idempotency-key', 'two'],
      [live, 'binding', 'create', '--lane', 'core_execution', '--relay-id', other],
      [
        live,
        'binding',
        'create',
        '--lane',
        'delegated_wallet_relay',
        '--relay-id',
        target,
        '--credential-id',
        other,
      ],
      [live, 'consent', '--terms-version', '1', '--terms-hash', hash],
      [live, 'run', 'kill', target, '--reason', '--confirm'],
      [v2, 'share', 'create', target, '--org-id', other, '--access', 'owner', '--confirm'],
    ])
      await refused([...args, ...key]);
    for (const invalid of ['null', 'undefined', ' space', 'a,b', '--json', 'a'.repeat(201)])
      await refused([...start, '--idempotency-key', invalid]);
    await refused([v2, 'sweep', 'list', target, '--cursor', 'a'.repeat(1001)]);
  });

  it.each(limits.filter((flag) => flag.startsWith('--')))(
    'rejects missing and invalid %s',
    async (flag) => {
      const index = limits.indexOf(flag);
      const before = limits.slice(0, index),
        after = limits.slice(index + 2);
      await refused([...ready, ...before, ...after, ...key]);
      for (const value of [
        '0',
        '-1',
        '1.5',
        'NaN',
        'Infinity',
        '1e99',
        '9007199254740992',
        ' ',
        '0x1',
      ]) {
        await refused([...ready, ...before, flag, value, ...after, ...key]);
      }
    },
  );

  it('rejects cap inconsistencies, mixed sources, invalid counts and bad leg policies', async () => {
    for (const bad of [
      { maxOpenExposureUsd: '9' },
      { maxDailySpendUsd: '1' },
      { maxOpenOrders: 1001 },
      { maxOrdersPerMinute: 601 },
      { maxOrderUsd: 3 },
      { maxDailyLossUsd: null },
      { extra: 1 },
    ]) {
      await refused([...ready, '--caps', file({ ...caps, ...bad }), ...key]);
    }
    await refused([...ready, ...limits, '--caps', file(caps), ...key]);
    await refused([...ready, ...limits, '--hedge-timeout-ms', '500', ...key]);
    await refused([
      ...ready.map((arg) => (arg === other ? other + ',' + other : arg)),
      ...limits,
      ...key,
    ]);
  });

  it('preserves the two-leg policy and wire cap types from a file', async () => {
    const policy = {
      mode: 'bounded_multi_leg',
      maxUnhedgedUsd: '5',
      maxUnwindLossUsd: '2',
      hedgeTimeoutMs: 500,
    };
    const args = [
      'agents-v1.3',
      'readiness',
      target,
      '--revision',
      '3',
      '--bindings',
      other + ',' + target,
      '--leg-policy',
      policy.mode,
      '--caps',
      file(caps),
      '--max-unhedged-usd',
      '5',
      '--max-unwind-loss-usd',
      '2',
      '--hedge-timeout-ms',
    ];
    await refused([...args, '499', ...key]);
    const result = await invoke([...args, '500', ...key]);
    expect(result.calls[0]?.body).toMatchObject({
      live: { caps, bindings: [other, target], legPolicy: policy },
    });
  });

  it('requires both approval guards and a matching immutable proposal', async () => {
    for (const flag of ['--expected-parent-revision', '--base-definition-hash']) {
      const index = approve.indexOf(flag);
      await refused([...approve.slice(0, index), ...approve.slice(index + 2), ...key]);
      await refused([...approve.slice(0, index + 1), '0', ...approve.slice(index + 2), ...key]);
    }
    for (const changed of [
      { id: other },
      { baseDefinitionHash: 'b'.repeat(64) },
      { baseRevision: 4 },
    ]) {
      const result = await invoke([...approve, ...key], {}, 200, {
        proposal: { ...preview.proposal, ...changed },
      });
      expect(result.code).toBe(2);
      expect(result.calls).toHaveLength(1);
      expect(result.calls[0]?.method).toBe('GET');
      expect(result.calls[0]?.headers.has('idempotency-key')).toBe(false);
    }
  });

  it('rejects malformed, sparse, oversized or unsafe request files', async () => {
    for (const bad of [
      null,
      [],
      false,
      { ...sweep, axes: new Array(2) },
      { ...sweep, proposalId: other },
      { ...sweep, axes: undefined, proposalId: '../x' },
      { ...sweep, seed: Number.MAX_VALUE },
      { ...sweep, axes: [{ path: '/params/a', from: 0, to: 99, step: 1 }] },
      {
        ...sweep,
        axes: ['a', 'b', 'c'].map((field) => ({
          path: '/params/' + field,
          from: 0,
          to: 19,
          step: 1,
        })),
      },
      { ...sweep, axes: [{ path: '/params/a', values: [1, 1] }] },
      { ...sweep, window: { since: 'today', until: 'tomorrow' } },
    ]) {
      await refused([v2, 'sweep', 'create', target, '--file', file(bad), ...key]);
    }
    for (const bad of [
      null,
      { baseRevision: 1 },
      { ...proposal, changes: [null] },
      { ...proposal, code: { source: 'x', remove: true } },
      { ...proposal, changes: [{ op: 'set_mode', after: 'live' }] },
      { ...proposal, changes: [{ op: 'set_param', path: '../x', after: 1 }] },
    ]) {
      await refused([v2, 'proposal', 'create', target, '--file', file(bad), ...key]);
    }
  });
});

const stop = {
  liveCancelSummary: {
    total: 15,
    neverPlaced: 1,
    cancelRequested: 2,
    venueConfirmed: 3,
    filled: 4,
    unresolved: 5,
  },
  positionsLeftOpen: [
    {
      venue: 'test',
      marketId: 'open-market',
      outcomeId: 'yes',
      sizeMicros: 2000000,
      avgCostMicros: 500000,
    },
  ],
  positionsFinal: false,
};

describe('safe output', () => {
  it.each(['halt', 'kill', 'reconciliation'])(
    'keeps live outcomes distinct in %s',
    async (action) => {
      const check = action === 'reconciliation';
      const args = check
        ? [live, action, target]
        : [live, 'run', action, target, '--confirm', ...key];
      const data = check ? { live: stop } : stop;
      const { out } = await invoke(args, data);
      for (const label of [
        ...Object.keys(stop.liveCancelSummary),
        'open-market',
        '2000000',
        'may still be open',
        'not final',
      ])
        expect(out).toContain(label);
      expect(out).toMatch(/15\s+1\s+2\s+3\s+4\s+5/);
      const json = await invoke([...args, '--json'], data);
      expect(JSON.parse(json.out)).toEqual({ success: true, data });
    },
  );

  it('reports absent and pending summaries without inferring a cancellation', async () => {
    const args = [live, 'reconciliation', target];
    const result = await invoke(args, {
      live: { liveCancelSummary: null, positionsLeftOpen: [], positionsFinal: true },
    });
    expect(result.out).toContain('No live cancellation summary yet');
    expect(result.out).toContain('Positions are final');
    expect((await invoke(args, {})).out).toContain('outcome unknown');
  });

  it.each([
    [live, 'orders', target],
    [v2, 'proposal', 'get', target],
  ])('masks nested fields on %s success and failure', async (...args) => {
    const privateValue = randomUUID();
    const data = {
      baseDefinitionHash: hash,
      details: [
        {
          privateKey: privateValue,
          token: privateValue,
          credentials: { nested: privateValue },
          linkCode: privateValue,
          signature: privateValue,
          idempotencyKey: privateValue,
          message: 'Bearer ' + privateValue,
        },
      ],
    };
    for (const status of [200, 403])
      for (const flags of [[], ['--json']]) {
        const result = await invoke([...args, ...flags], data, status);
        expect(result.code).toBe(status === 200 ? 0 : 1);
        const text = result.out + result.err;
        expect(text).not.toContain(privateValue);
        expect(text).toContain('[redacted]');
        expect(text).toContain(hash);
        if (flags.length) expect(JSON.parse(result.out)).toHaveProperty('success', status === 200);
      }
  });

  it('prints a deterministic v2 results table and cursor', async () => {
    const data = {
      results: [
        { index: 1, rank: 2 },
        { index: 0, rank: 1 },
      ],
      page: { nextCursor: 'more' },
    };
    const { out } = await invoke([v2, 'sweep', 'results', target], data);
    expect(out).toContain('index  rank\n-----  ----\n1      2\n0      1\n');
    expect(out).toContain('more');
  });
});
