import { describe, expect, it } from '@jest/globals';
import { AgentsV2Client } from '../src/agents-v2.js';
import { ValidationError } from '../src/errors.js';
import { HttpClient } from '../src/http.js';
import { apiError, fakeFetch, ok } from './helpers.js';
import {
  applied,
  axes,
  hash,
  id,
  now,
  orgId,
  page,
  path,
  proposal,
  result,
  results,
  rules,
  schema,
  signal,
  source,
  strategy,
  strategyId,
  summary,
  sweep,
  window,
} from './agents-v2-fixtures.js';

const key = { idempotencyKey: 'retry-1' };
const query = { limit: 100, cursor: 'c+/=&' };
const base = { revision: 3, window };
const grid = {
  ...base,
  axes: [{ path, from: 2, to: 3, step: 1 }],
  constraints: { minFills: 1, minCoveragePct: 50 },
};
const request = { baseRevision: 3, code: { source } };
const approve = { expectedParentRevision: 3, baseDefinitionHash: hash };
const viewers = '/orgs/' + orgId + '/strategy-viewers';
const strategies = '/strategies/' + strategyId;
const sweeps = '/sweeps/' + id;
const proposals = '/proposals/' + id;
const queued = {
  ...sweep,
  status: 'queued',
  completedCount: 0,
  dataHash: null,
  sweepResultHash: null,
  startedAt: null,
  deadlineAt: null,
  endedAt: null,
};
const canceled = { ...sweep, status: 'canceled', completedCount: 1, sweepResultHash: null };
const shared = { orgId, access: 'editor', confirm: true };
const change = { op: 'set_param', path, after: 3 };
const strategyList = { strategies: [summary], page };
const runSignals = { runId: id, asOfSeq: 1, signals: [signal], page };
const backtestSignals = {
  backtestId: id,
  evidenceMode: 'historical_research',
  resultHash: hash,
  signalsHash: hash,
  truncated: false,
  signals: [],
  page,
};
const parity = {
  runId: id,
  status: 'equal',
  segments: [
    {
      segmentNo: 0,
      engineVersion: 'sim/2',
      firstStep: now,
      lastStep: now,
      stepCount: 1,
      recorded: { inputs: hash, decisions: hash, signals: hash },
      replayed: { decisions: hash, signals: hash },
      verdict: 'equal',
      verifiedAt: now,
    },
  ],
  page,
};
const sweepProposal = { ...rules, origin: 'sweep', sweep: { id, index: 1 } };

function setup(...responses: Response[]) {
  const { fn, calls } = fakeFetch(...responses);
  const client = new AgentsV2Client(
    new HttpClient({ baseUrl: 'https://example.test', fetchFn: fn }),
  );
  return { client, calls };
}

type Method = keyof AgentsV2Client;
// Exercise the public boundary with the same untyped inputs a JavaScript caller can supply.
function invoke(client: AgentsV2Client, method: Method, ...args: unknown[]): Promise<unknown> {
  return Reflect.apply(client[method], client, args);
}

type Route = [Method, string, string, unknown[], object, object?];
const routes: Route[] = [
  ['getCapabilities', 'GET', '/schema', [], { schema }],
  ['createSweep', 'POST', strategies + '/sweeps', [strategyId], { sweep: queued }, grid],
  [
    'createSweep',
    'POST',
    strategies + '/sweeps',
    [strategyId],
    { sweep: queued },
    { ...base, proposalId: id },
  ],
  ['getSweep', 'GET', sweeps, [id], { sweep }],
  ['listSweeps', 'GET', strategies + '/sweeps', [strategyId], { sweeps: [sweep], page }, query],
  ['cancelSweep', 'POST', sweeps + '/cancel', [id], { sweep: canceled }],
  ['getSweepResults', 'GET', sweeps + '/results', [id], results, { ...query, sort: 'index' }],
  [
    'proposeSweepResult',
    'POST',
    sweeps + '/results/1/proposal',
    [id, 1],
    { proposal: sweepProposal },
    { note: 'Review' },
  ],
  ['createProposal', 'POST', strategies + '/proposals', [strategyId], { proposal }, request],
  [
    'createProposal',
    'POST',
    strategies + '/proposals',
    [strategyId],
    { proposal: rules },
    { baseRevision: 3, changes: [change] },
  ],
  ['getProposal', 'GET', proposals, [id], { proposal }],
  [
    'listProposals',
    'GET',
    strategies + '/proposals',
    [strategyId],
    { proposals: [proposal, rules, sweepProposal], page },
    { ...query, status: 'proposed', kind: 'code' },
  ],
  [
    'rejectProposal',
    'POST',
    proposals + '/reject',
    [id],
    { proposal: { ...proposal, status: 'rejected' } },
  ],
  ['getRunSignals', 'GET', '/runs/' + id + '/signals', [id], runSignals, query],
  ['getBacktestSignals', 'GET', '/backtests/' + id + '/signals', [id], backtestSignals, query],
  ['getRunParity', 'GET', '/runs/' + id + '/parity', [id], parity, query],
  ['listOrgViewers', 'GET', viewers, [orgId], { viewers: [{ accountId: id, grantedAt: now }] }],
  ['allowOrgViewer', 'PUT', viewers + '/' + id, [orgId, id], { changed: true }, { confirm: true }],
  ['removeOrgViewer', 'DELETE', viewers + '/' + id, [orgId, id], { changed: false }],
  ['shareStrategy', 'PUT', strategies + '/share', [strategyId], { strategy }, shared],
  [
    'shareStrategy',
    'PUT',
    strategies + '/share',
    [strategyId],
    { strategy: { ...strategy, share: { ...strategy.share, access: 'viewer' } } },
    { ...shared, access: 'viewer' },
  ],
  ['unshareStrategy', 'DELETE', strategies + '/share', [strategyId], { unshared: true }],
  ['listStrategies', 'GET', '/strategies', [], strategyList, { scope: 'org', orgId, ...query }],
  [
    'forkStrategy',
    'POST',
    strategies + '/fork',
    [strategyId],
    { strategy },
    { revision: 3, name: 'Copy', orgId },
  ],
  ['installStrategy', 'POST', strategies + '/fork', [strategyId], { strategy }, {}],
];

describe('agents-v2 transport', () => {
  for (const [method, verb, route, args, data, params] of routes) {
    it(method + ' sends ' + verb + ' ' + route, async () => {
      const { client, calls } = setup(ok(data));
      const read = verb === 'GET';
      const options = read ? params : { ...params, ...key };
      await expect(invoke(client, method, ...args, options)).resolves.toEqual(data);
      expect(calls).toHaveLength(1);
      const [call] = calls;
      if (!call) throw new Error('Missing request');
      const url = new URL(call.url);
      expect(call.method).toBe(verb);
      expect(url.pathname).toBe('/v1/agents' + route);
      expect(Object.fromEntries(url.searchParams)).toEqual(
        read && params
          ? Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)]))
          : {},
      );
      expect(call.headers['x-predictefy-agents-contract']).toBe('agents-v2');
      expect(new Headers(call.headers).get('Idempotency-Key')).toBe(
        read ? null : key.idempotencyKey,
      );
      expect(call.body === undefined ? undefined : JSON.parse(call.body)).toEqual(
        read ? undefined : params,
      );
    });
  }
  it('lists shares only for the chosen organization', async () => {
    const { client, calls } = setup(ok(strategyList));
    await expect(client.listOrgShares(orgId, query)).resolves.toEqual(strategyList);
    expect(Object.fromEntries(new URL(calls[0]?.url ?? '').searchParams)).toEqual({
      scope: 'org',
      orgId,
      limit: '100',
      cursor: query.cursor,
    });
  });

  it.each(['approveProposal', 'applyProposal'])(
    '%s verifies the reviewed base before the explicit apply',
    async (method) => {
      const { client, calls } = setup(ok({ proposal }), ok(applied));
      await expect(
        method === 'approveProposal'
          ? client.approveProposal(id, { ...key, ...approve })
          : client.applyProposal(id, { ...key, ...approve }),
      ).resolves.toEqual(applied);
      expect(
        calls.map((c) => [c.method, new URL(c.url).pathname, c.headers['idempotency-key'], c.body]),
      ).toEqual([
        ['GET', '/v1/agents' + proposals, undefined, undefined],
        [
          'POST',
          '/v1/agents' + proposals + '/apply',
          key.idempotencyKey,
          JSON.stringify({ expectedParentRevision: 3 }),
        ],
      ]);
      expect(calls.every((c) => c.headers['x-predictefy-agents-contract'] === 'agents-v2')).toBe(
        true,
      );
    },
  );
  it('propagates server refusal without replaying a mutation', async () => {
    const { client, calls } = setup(apiError(409, 'SHARE_CONFLICT', 'Already shared'));
    await expect(
      client.shareStrategy(strategyId, { ...key, orgId, access: 'viewer', confirm: true }),
    ).rejects.toMatchObject({ code: 'SHARE_CONFLICT' });
    expect(calls).toHaveLength(1);
  });
  it('accepts a 500-point grid without changing its ordering or filling defaults', async () => {
    const { client, calls } = setup(ok({ sweep: queued }));
    const axes = [
      { path, from: 1, to: 20, step: 1 },
      { path: '/params/sizeContracts', values: [5, 4, 3, 2, 1] },
      { path: '/advanced/exits/stopLossCents', from: 1, to: 5, step: 1 },
    ];
    await client.createSweep(strategyId, { ...key, ...base, axes });
    expect(JSON.parse(calls[0]?.body ?? '')).toEqual({ ...base, axes });
  });
});

describe('rejects untrusted inputs before transport', () => {
  async function invalid(method: Method, ...args: unknown[]) {
    const { client, calls } = setup();
    await expect(invoke(client, method, ...args)).rejects.toBeInstanceOf(ValidationError);
    expect(calls).toHaveLength(0);
  }
  it('refuses keys on every GET and missing keys on every write', async () => {
    for (const [method, verb, , args, , params] of routes) {
      await invalid(method, ...args, verb === 'GET' ? { ...params, ...key } : params);
    }
    await invalid('approveProposal', id, approve);
    await invalid('listOrgShares', orgId, key);
  });
  it('rejects malformed and inherited keys', async () => {
    for (const idempotencyKey of [
      null,
      undefined,
      1,
      '',
      ' ',
      'a b',
      'a,b',
      'a\n',
      'x'.repeat(201),
      'NULL',
      'undefined',
      'é',
    ]) {
      await invalid('cancelSweep', id, { idempotencyKey });
    }
    await invalid('cancelSweep', id, Object.create(key));
  });
  it('refuses unsafe segments at every path position', async () => {
    for (const bad of [
      null,
      NaN,
      Infinity,
      {},
      '',
      ' ',
      '.',
      '..',
      '../x',
      '%2e%2e',
      '%252F',
      'a/b',
      'a\\b',
      id + '?x',
      id + '#',
      id + ' ',
      id + '\n',
      '\ud800',
    ]) {
      await invalid('getSweep', bad);
      await invalid('shareStrategy', bad, { ...shared, ...key });
      await invalid('allowOrgViewer', orgId, bad, { ...key, confirm: true });
      await invalid('removeOrgViewer', bad, id, key);
    }
    for (const bad of [null, NaN, Infinity, 0.1, -1, 500, '1'])
      await invalid('proposeSweepResult', id, bad, key);
  });
  it('bounds queries and rejects unsupported filters and injected headers', async () => {
    for (const bad of [
      null,
      [],
      { limit: 0 },
      { limit: 101 },
      { limit: 0.1 },
      { limit: Infinity },
      { limit: NaN },
      { cursor: null },
      { cursor: ' ' },
      { cursor: 'a\n' },
      { cursor: 'x'.repeat(1001) },
      { headers: key },
      { 'Idempotency-Key': 'x' },
    ])
      await invalid('listSweeps', id, bad);
    await invalid('getSweepResults', id, { sort: 'profit' });
    await invalid('listProposals', strategyId, { status: 'approved' });
    await invalid('listProposals', strategyId, { kind: 'script' });
    await invalid('listStrategies', { scope: 'org' });
    await invalid('listOrgShares', orgId, { orgId: id });
  });
  it('refuses invalid dates and ambiguous or out-of-range sweep parameters', async () => {
    for (const since of [
      '2026-02-30T00:00:00Z',
      '2026-12-26',
      '2026-12-26 00:00:00Z',
      '2026-12-26T00:00:00.0000Z',
      window.until,
    ]) {
      await invalid('createSweep', strategyId, { ...key, ...grid, window: { ...window, since } });
    }
    for (const bad of [
      { revision: 0 },
      { axes: null },
      { proposalId: id },
      { seed: null },
      { seed: 2 ** 53 },
      { initialCashCents: 99 },
      { rankBy: 'unknown' },
      { constraints: { minFills: null } },
      { constraints: { minCoveragePct: 101 } },
      { constraints: { maxDrawdownCents: 0 } },
    ]) {
      await invalid('createSweep', strategyId, { ...key, ...grid, ...bad });
    }
    await invalid('createSweep', strategyId, { ...key, ...base });
    await invalid('createSweep', strategyId, null);
  });
  it('refuses malformed, duplicate, sparse, unsafe or excessive grids', async () => {
    const range = { path, from: 1, to: 20, step: 1 };
    const large = [
      range,
      { ...range, path: '/params/sizeContracts' },
      { ...range, path: '/params/edgeCents' },
    ];
    for (const bad of [
      [],
      [null],
      Array(1),
      [...axes, ...axes],
      Array(5).fill(range),
      large,
      ...[[], [1, 1], [null], [2.5], [NaN], [Infinity], [Number.MAX_VALUE], Array(3)].map(
        (values) => [{ path, values }],
      ),
      ...[
        '',
        '/params/maxAgeMs',
        '/params/__proto__',
        '/code',
        '/advanced/../value',
        '/venues/0',
        '/params/initialCashCents',
      ].map((path) => [{ path, values: [1] }]),
      ...[
        { step: 0 },
        { from: 21 },
        { step: 2 },
        { to: 21 },
        { to: 10 ** 12 },
        { values: [1] },
        { to: Infinity },
        { from: -Number.MAX_VALUE },
      ].map((p) => [{ ...range, ...p }]),
    ])
      await invalid('createSweep', strategyId, { ...key, ...base, axes: bad });
  });
  it('limits rule and code changes and keeps proposals separate from approvals', async () => {
    for (const bad of [
      {},
      { changes: [] },
      { changes: Array(1) },
      { changes: Array(21).fill(change) },
      { changes: [null] },
      ...[
        { ...change, after: Infinity },
        { ...change, path: '../x' },
        { op: 'set_mode', after: 'live' },
        { op: 'set_code' },
        { op: 'put_condition', after: {} },
        { op: 'remove_condition', id: ' ' },
      ].map((c) => ({ changes: [c] })),
      ...[
        null,
        {},
        { source, remove: true },
        { remove: false },
        { source: ' ' },
        { source: 'x'.repeat(8193) },
        { patch: 'x'.repeat(16385) },
      ].map((code) => ({ code })),
      { ...request, note: 'x'.repeat(501) },
      { ...request, baseRevision: 0 },
      { ...request, approve: true },
    ])
      await invalid('createProposal', strategyId, { ...key, baseRevision: 3, ...bad });
    for (const bad of [
      {},
      { expectedParentRevision: 3 },
      { baseDefinitionHash: hash },
      { ...approve, expectedParentRevision: null },
      { ...approve, expectedParentRevision: NaN },
      { ...approve, baseDefinitionHash: '0' },
      { ...approve, baseDefinitionHash: hash.toUpperCase() },
    ]) {
      await invalid('approveProposal', id, { ...bad, ...key });
    }
  });
  it('requires confirmed sharing, bounded names and exact write shapes', async () => {
    for (const bad of [
      { orgId: null },
      { access: 'owner' },
      { confirm: false },
      { confirm: 1 },
      { admin: true },
    ])
      await invalid('shareStrategy', strategyId, { ...shared, ...key, ...bad });
    await invalid('allowOrgViewer', orgId, id, key);
    await invalid('unshareStrategy', strategyId, { ...key, orgId });
    for (const bad of [{ revision: 0 }, { name: ' ' }, { name: 'a'.repeat(81) }, { orgId: '..' }])
      await invalid('forkStrategy', id, { ...key, ...bad });
  });
  it('rejects hostile prototypes, accessors and serialization hooks without invoking them', async () => {
    const getter = Object.defineProperty({ ...key }, 'revision', {
      get() {
        throw new Error('getter ran');
      },
      enumerable: true,
    });
    await invalid('forkStrategy', id, getter);
    for (const unsafe of [
      Object.create({ admin: true }),
      JSON.parse('{"__proto__":{}}'),
      { constructor: {} },
      { prototype: {} },
      { toJSON: () => ({}) },
    ]) {
      await invalid('createSweep', strategyId, { ...key, ...grid, constraints: unsafe });
    }
  });
});

describe('strict response validation', () => {
  it('never applies stale, substituted or closed proposals', async () => {
    for (const override of [
      { baseRevision: 4 },
      { baseDefinitionHash: '0'.repeat(64) },
      { status: 'rejected' },
      { id: strategyId },
    ]) {
      const { client, calls } = setup(ok({ proposal: { ...proposal, ...override } }));
      await expect(client.approveProposal(id, { ...approve, ...key })).rejects.toThrow();
      expect(calls.map((c) => c.method)).toEqual(['GET']);
    }
  });
  it('fails closed on a malformed success for every endpoint', async () => {
    for (const [method, verb, , args, , params] of routes) {
      const { client } = setup(ok({}));
      await expect(
        invoke(client, method, ...args, verb === 'GET' ? params : { ...key, ...params }),
      ).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    }
    const { client } = setup(ok({ proposal }), ok({ revision: applied.revision }));
    await expect(client.approveProposal(id, { ...key, ...approve })).rejects.toMatchObject({
      code: 'INVALID_RESPONSE',
    });
  });
  it('checks nested shapes, hashes, numbers, ranks and code provenance', async () => {
    const cases: [Method, unknown[], unknown][] = [
      ['getCapabilities', [], { schema: { ...schema, v2: null } }],
      ['getSweep', [id], null],
      ['getSweep', [id], { sweep: { ...sweep, completedCount: 3 } }],
      ['getSweep', [id], { sweep: { ...sweep, work: { ...sweep.work, codeNodes: NaN } } }],
      ['getSweep', [id], { sweep: { ...sweep, dataHash: 'bad' } }],
      ['getSweepResults', [id], { ...results, results: [{ ...result, eligible: false }] }],
      [
        'getSweepResults',
        [id],
        { ...results, results: [{ ...result, fees: { ...result.fees, totalMicros: Infinity } }] },
      ],
      ['listProposals', [strategyId], { page, proposals: Array(1) }],
      ['listProposals', [strategyId], { page: { ...page, limit: 101 }, proposals: [] }],
      ['getProposal', [id], { proposal: { ...proposal, changes: [] } }],
      [
        'getProposal',
        [id],
        { proposal: { ...proposal, changes: [...proposal.changes, ...rules.changes] } },
      ],
      ['getProposal', [id], { proposal: { ...proposal, codeCheck: null } }],
      ['getProposal', [id], { proposal: { ...rules, after: proposal.after } }],
      ['getProposal', [id], { proposal: { ...proposal, origin: 'sweep' } }],
      ['getRunSignals', [id], { ...runSignals, signals: [{ ...signal, state: 'met' }] }],
      ['listOrgViewers', [orgId], { viewers: [Object.create({ accountId: id, grantedAt: now })] }],
      [
        'forkStrategy',
        [id, key],
        { strategy: { ...strategy, access: { ...summary.access, canEdit: 1 } } },
      ],
      ['unshareStrategy', [id, key], JSON.parse('{"unshared":true,"__proto__":{}}')],
    ];
    for (const [method, args, data] of cases) {
      const client = new AgentsV2Client({ request: async () => ({ data }) });
      await expect(invoke(client, method, ...args)).rejects.toMatchObject({
        code: 'INVALID_RESPONSE',
      });
    }
  });
});
