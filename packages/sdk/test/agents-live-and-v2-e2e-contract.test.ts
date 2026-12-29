import { describe, expect, it } from '@jest/globals';
import { AgentsClient } from '../src/agents.js';
import {
  AgentsLiveClient,
  type LiveReadinessParams,
  type LiveStartRunParams,
} from '../src/agents-live.js';
import { AgentsV2Client } from '../src/agents-v2.js';
import {
  NetworkError,
  NotFoundError,
  PlanRequiredError,
  PlatformUnavailableError,
  Predictefy,
  PredictefyError,
  RateLimitedError,
  ValidationError,
  type AgentStrategyDefinition,
} from '../src/index.js';
import { HttpClient } from '../src/http.js';
import {
  applied,
  hash,
  id,
  now,
  orgId,
  page,
  path,
  proposal,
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
import { fakeFetch, jsonResponse, ok, parseUrl, type FetchCall } from './helpers.js';

const [KEY, BASE, VA, VB] = ['pk_test_contract_key', 'https://sdk.invalid', 'venue-a', 'venue-b'];
const [LID, LENC] = ['run-a?x# y', 'run-a%3Fx%23%20y'];
const VID = '9d2e4a1b-6c7f-4e8a-9b10-2c3d4e5f6a70';
const [CH, IKH] = ['x-predictefy-agents-contract', 'idempotency-key'];
const [YES, PAPER, ACCT]: [true, 'paper', 'account'] = [true, 'paper', 'account'];
const ACK = 'I_ACCEPT_LIVE_TRADING_RISK' as const;
type Match = Record<string, unknown>;
const SUM_KS =
  'asOfSeq cashMicros realizedPnlMicros feesMicros exposureMicros openOrders ' +
  'fillCount alertCount riskDenialCount gapCount unpairedExposureMicros';

const fill = <V>(ks: string, v: V) => Object.fromEntries(ks.split(' ').map((k) => [k, v]));
const ik = (idempotencyKey: string) => ({ idempotencyKey });
const oks = (...xs: unknown[]) => xs.map((x) => ok(x));
const hdr = (c: FetchCall | undefined, n: string) => new Headers(c?.headers).get(n);
const errRes = (st: number, code: string, retryable = false, details?: Record<string, unknown>) =>
  jsonResponse(
    { success: false, error: { code, message: code, retryable, requestId: 'r1', details } },
    { status: st },
  );
function makeHttp(...queue: Array<Response | Error>) {
  const { fn, calls } = fakeFetch(...queue);
  const cfg = { baseUrl: BASE, apiKey: KEY, fetchFn: fn, sleep: async () => {} };
  return { http: new HttpClient(cfg), calls, fn };
}
function invoke(target: object, method: string, ...args: unknown[]): Promise<unknown> {
  const fn: unknown = Reflect.get(target, method);
  if (typeof fn !== 'function') throw new Error(`Missing ${method}`);
  return Reflect.apply(fn, target, args);
}
async function fail(p: Promise<unknown>, match: Match, Cls?: typeof PredictefyError) {
  const err: unknown = await p.catch((e: unknown) => e);
  if (Cls) expect(err).toBeInstanceOf(Cls);
  expect(err).toMatchObject(match);
}
function assertWire(
  calls: FetchCall[],
  contract: string | null,
  rows: ReadonlyArray<readonly [string, string, string | null]>,
) {
  expect(calls).toHaveLength(rows.length);
  for (const [i, [m, route, ik]] of rows.entries()) {
    const c = calls[i];
    expect([c?.method, parseUrl(c?.url ?? '').path]).toEqual([m, `/v1/agents${route}`]);
    const got = [hdr(c, CH), hdr(c, 'authorization'), hdr(c, IKH)];
    expect(got).toEqual([contract, `Bearer ${KEY}`, ik]);
    if (c?.body) expect(Object.hasOwn(JSON.parse(c.body), 'idempotencyKey')).toBe(false);
  }
}

const TERMS = { termsVersion: '2026-12-v1', termsHash: 'a'.repeat(64), acknowledge: ACK };
const CAPS = {
  maxOrderUsd: '25',
  maxOpenExposureUsd: '25',
  maxDailySpendUsd: '25',
  maxDailyLossUsd: '25',
  maxOrdersPerMinute: 30,
  maxOpenOrders: 20,
};
const SINGLE: LiveStartRunParams['live']['legPolicy'] = { mode: 'single_venue' };
const LCFG = { caps: CAPS, legPolicy: SINGLE, bindings: ['b1'] };
const LBASE: { revision: number; mode: 'live' } = { revision: 4, mode: 'live' };
const LREADY: LiveReadinessParams = { ...LBASE, ...ik('ik-rd'), strategyId: LID, live: LCFG };
const LSTART: LiveStartRunParams = {
  ...LBASE,
  ...ik('ik-st'),
  confirm: YES,
  readinessId: 'rd-1',
  live: { ...LCFG, confirmLive: 'START_LIVE_TRADING' },
};
const mkRun = (status: string, endedAt: string | null = null) =>
  Object.assign(
    fill('createdAt startedAt', now),
    fill('id strategyId', LID),
    { statusReason: null, endedAt, ...LBASE, definitionHash: hash, status, readinessId: 'rd-1' },
    { killEpoch: 3, lastSeq: 12, assumptions: [] },
    { summary: { ...fill(SUM_KS, 0), unrealizedPnlMicros: null, lastInputAt: now } },
  );
const LRUN = mkRun('running');
const LPOS = [{ venue: VA, marketId: 'm1', outcomeId: 'o1', sizeMicros: 5, avgCostMicros: 4 }];
const CSTOP = Object.assign(
  fill('venueConfirmed filled', 0),
  fill('neverPlaced cancelRequested unresolved', 1),
  { total: 3 },
);
const LHALT = Object.assign(
  { run: mkRun('halted', now), positionsLeftOpen: LPOS },
  { cancelSummary: { requested: 1, acknowledged: 1, failed: 0 } },
);
const KS_ON = Object.assign(
  { active: YES, epoch: 4, reason: 'manual', engagedAt: now },
  { clearedAt: null, activeRuns: 0 },
);
const LKILL = Object.assign({}, LHALT, {
  run: mkRun('killed', now),
  liveCancelSummary: CSTOP,
  positionsFinal: false,
  fence: 'postgres_only',
  killSwitch: KS_ON,
});
const B1 = { id: 'b1', venue: VA, lane: 'core_execution' };
const B2 = { id: 'b2', venue: VB, lane: 'delegated_wallet_relay' };
const LREC = {
  live: Object.assign(
    fill('lastReconciledAt stoppedAt settledAt', now),
    { runId: LID, tradingState: 'stopping', haltReason: 'KILL_SWITCH', caps: CAPS },
    { legPolicy: SINGLE, bindings: [B1], liveCancelSummary: null, positionsLeftOpen: LPOS },
    { positionsFinal: YES, finalityVersion: 2, positionCheck: 'exact' },
    {
      usage: {
        ...fill('unvaluedPositions openOrders ordersLastMinute', 0),
        ...fill('exposureUsd spend24hUsd loss24hUsd', '10'),
      },
    },
    { orders: fill('reserved dispatching working unknown cancelPending receiptsPending', 0) },
  ),
};

describe('TA1L (agents-v1.3) live lifecycle, idempotency & error classification', () => {
  it('emits exact paths, methods, contract headers, and Idempotency-Key across live ops', async () => {
    const rd = Object.assign(
      { id: 'rd-1', passed: YES, expiresAt: now, killEpoch: 3, definitionHash: hash },
      { checks: [{ code: 'FEES_VERIFIED', passed: YES, detail: 'ok' }] },
    );
    const r1 = [{ consent: { id: 'c1', acceptedAt: now } }, { binding: B1 }, { binding: B2 }];
    const r2 = [{ readiness: rd }, { run: LRUN }, { orders: [], page }, LREC, LHALT, LKILL];
    const { http, calls } = makeHttp(...oks(...r1, ...r2, { revoked: YES }));
    const live = new AgentsLiveClient(http);
    await live.recordLiveConsent({ ...ik('ik-c'), ...TERMS });
    await live.createLiveBinding({
      ...ik('ik-b1'),
      lane: 'core_execution',
      venue: VA,
      credentialId: 'c1',
    });
    await live.createLiveBinding({
      ...ik('ik-b2'),
      lane: 'delegated_wallet_relay',
      venue: VB,
      relayId: 'r1',
    });
    await live.checkLiveReadiness(LREADY);
    await live.startLiveRun(LID, LSTART);
    await live.listLiveOrders(LID, { status: 'open', limit: 10 });
    await live.getLiveReconciliation(LID);
    await live.haltLiveRun(LID, { ...ik('ik-h'), confirm: YES, reason: 'stop' });
    await live.killLiveRun(LID, { ...ik('ik-k'), confirm: YES, reason: 'manual' });
    await live.revokeLiveBinding('b1', ik('ik-r'));
    assertWire(calls, 'agents-v1.3', [
      ['POST', '/live/consents', 'ik-c'],
      ['POST', '/live/bindings', 'ik-b1'],
      ['POST', '/live/bindings', 'ik-b2'],
      ['POST', '/readiness', 'ik-rd'],
      ['POST', `/strategies/${LENC}/runs`, 'ik-st'],
      ['GET', `/runs/${LENC}/orders`, null],
      ['GET', `/runs/${LENC}/live`, null],
      ['POST', `/runs/${LENC}/halt`, 'ik-h'],
      ['POST', `/runs/${LENC}/kill`, 'ik-k'],
      ['DELETE', '/live/bindings/b1', 'ik-r'],
    ]);
    const q = Object.fromEntries(parseUrl(calls[5]?.url ?? '').params);
    expect([q, calls[9]?.body]).toEqual([{ status: 'open', limit: '10' }, undefined]);
  });

  it('preserves Idempotency-Key across 503 CONTROL_TIMEOUT, network loss, and local refusals', async () => {
    const to = errRes(503, 'CONTROL_TIMEOUT', YES);
    const { http, calls } = makeHttp(to, ok(LKILL), new TypeError('eof'), ok({ run: LRUN }));
    const live = new AgentsLiveClient(http);
    const kReq = { idempotencyKey: 'ik-rep', confirm: YES };
    const toMatch = { status: 503, code: 'CONTROL_TIMEOUT', retryable: YES };
    await fail(live.killLiveRun(LID, kReq), toMatch, PlatformUnavailableError);
    await expect(live.killLiveRun(LID, kReq)).resolves.toEqual(LKILL);
    await fail(live.startLiveRun(LID, LSTART), { code: 'NETWORK_ERROR' }, NetworkError);
    await expect(live.startLiveRun(LID, LSTART)).resolves.toEqual({ run: LRUN });
    expect([calls.length, calls[1], calls[3]]).toEqual([4, calls[0], calls[2]]);
    for (const k of ['', ' padded', 'a,b', 'null', 'undefined']) {
      const p = invoke(live, 'recordLiveConsent', { ...TERMS, idempotencyKey: k });
      await fail(p, { code: 'INVALID_IDEMPOTENCY_KEY' }, ValidationError);
    }
    const cBad = { ...LREADY, live: { ...LCFG, caps: { ...CAPS, maxOrderUsd: '101' } } };
    const badLeg: LiveStartRunParams['live']['legPolicy'] = {
      mode: 'bounded_multi_leg',
      maxUnhedgedUsd: '101',
      hedgeTimeoutMs: 2500,
      maxUnwindLossUsd: '5',
    };
    const lBad = { ...LSTART, live: { ...LSTART.live, legPolicy: badLeg } };
    const cfBad = { ...LSTART, live: { ...LSTART.live, confirmLive: 'YES' } };
    await fail(live.checkLiveReadiness(cBad), { code: 'LIVE_CAPS_REQUIRED' }, ValidationError);
    await fail(live.startLiveRun(LID, lBad), { code: 'LEG_POLICY_REQUIRED' }, ValidationError);
    await fail(invoke(live, 'startLiveRun', LID, cfBad), { code: 'LIVE_CONFIRMATION_REQUIRED' });
    expect(calls).toHaveLength(4);
  });

  const refusals: ReadonlyArray<
    readonly [number, string, typeof PredictefyError, boolean, Record<string, unknown>]
  > = [
    [422, 'FEE_UNVERIFIED', PredictefyError, false, { venue: VA }],
    [422, 'LIVE_CAPS_EXCEEDED', PredictefyError, false, { cap: 'maxDailySpendUsd' }],
    [403, 'FORBIDDEN', PredictefyError, false, { tenantScope: 'cross_tenant' }],
    [403, 'LIVE_CONSENT_REQUIRED', PredictefyError, false, { termsVersion: '2026-12-v1' }],
    [409, 'KILL_SWITCH_ACTIVE', PredictefyError, false, { killEpoch: 7 }],
    [402, 'PLAN_REQUIRED', PlanRequiredError, false, { requiredPlan: 'pro' }],
    [404, 'LIVE_BINDING_NOT_FOUND', NotFoundError, false, { bindingId: 'missing' }],
    [429, 'RATE_LIMITED', RateLimitedError, YES, { scope: 'live_writes' }],
    [503, 'LIVE_EXECUTOR_UNAVAILABLE', PlatformUnavailableError, YES, { lane: 'core_execution' }],
  ];
  it.each(refusals)('surfaces %i %s cleanly', async (status, code, Cls, retryable, details) => {
    const { http, calls } = makeHttp(errRes(status, code, retryable, details));
    const p = new AgentsLiveClient(http).startLiveRun(LID, LSTART);
    await fail(p, { status, code, retryable, details, requestId: 'r1' }, Cls);
    expect(calls).toHaveLength(1);
  });
});

describe('TA2 (agents-v2) 7-category params, sweeps, proposals, signals & org revocation', () => {
  it('supports schemaVersion 2 capabilities and all 7 advanced parameter categories', async () => {
    const cats = 'strategy capital risk exits exec safety signals';
    const fds = 'spread@1 mover@1 volume_spike@1 event_meta@1 core_movers@1'.split(' ');
    const tpl = { key: 'maker@2', family: 'maker', categories: fill(cats, []), feeds: fds };
    const cond = { id: 'cat', feed: 'event_meta@1', field: 'category', op: 'in', values: ['econ'] };
    const adv7 = Object.assign(
      { strategy: { minEdgeMicros: 15000 }, capital: { depthFractionBps: 500 } },
      { risk: { maxDailyLossCents: 5000 }, exits: { takeProfitCents: 8 } },
      { exec: { participationCapBps: 1000 }, safety: { maxSpreadCents: 6 } },
      { signals: { match: 'all', conditions: [cond] } },
    );
    const upg = Object.assign(
      { ...rules.changes[0], path: '/schemaVersion', unit: null },
      {
        op: 'upgrade_schema',
        before: 1,
        after: 2,
      },
    );
    const s2 = { ...schema, v2: { ...schema.v2, templates: [tpl] } };
    const p7 = { ...rules, after: { ...rules.after, advanced: adv7 }, changes: [upg] };
    const { http, calls } = makeHttp(...oks({ schema: s2 }, { proposal: p7 }));
    const v2 = new AgentsV2Client(http);
    const caps = await v2.getCapabilities();
    const tplCats = Object.keys(caps.schema.v2?.templates[0]?.categories ?? {});
    expect([caps.schema.v2?.schemaVersion, tplCats]).toEqual([2, cats.split(' ')]);
    const res = await v2.createProposal(strategyId, {
      ...ik('ik-7cat'),
      baseRevision: 3,
      changes: [
        { op: 'upgrade_schema', after: 2 },
        { op: 'set_advanced', path: '/advanced/strategy/minEdgeMicros', after: 15000 },
        { op: 'set_advanced', path: '/advanced/capital/depthFractionBps', after: 500 },
        { op: 'set_advanced', path: '/advanced/risk/maxDailyLossCents', after: 5000 },
        { op: 'set_advanced', path: '/advanced/exits/takeProfitCents', after: 8 },
        { op: 'set_advanced', path: '/advanced/exec/participationCapBps', after: 1000 },
        { op: 'set_advanced', path: '/advanced/safety/maxSpreadCents', after: 6 },
        { op: 'set_match', after: 'all' },
        {
          op: 'put_condition',
          after: { id: 'cat', feed: 'event_meta@1', field: 'category', op: 'in', values: ['econ'] },
        },
      ],
    });
    expect(res.proposal.after.schemaVersion).toBe(2);
    assertWire(calls, 'agents-v2', [
      ['GET', '/schema', null],
      ['POST', `/strategies/${strategyId}/proposals`, 'ik-7cat'],
    ]);
  });

  it('verifies bounded sweeps create/get/results/propose/cancel and client grid limits', async () => {
    const nulls = fill('dataHash sweepResultHash startedAt deadlineAt endedAt', null);
    const q = { ...sweep, status: 'queued', completedCount: 0, ...nulls };
    const can = { ...sweep, status: 'canceled', completedCount: 1, sweepResultHash: null };
    const sp = { ...rules, origin: 'sweep', sweep: { id, index: 0 } };
    const res = oks({ sweep: q }, { sweep }, results, { proposal: sp }, { sweep: can });
    const { http, calls } = makeHttp(...res);
    const v2 = new AgentsV2Client(http);
    const axes = [
      { path, from: 2, to: 4, step: 1 },
      { path: '/advanced/signals/conditions/calm/value', values: [20000, 30000] },
    ];
    await v2.createSweep(strategyId, { idempotencyKey: 'ik-sw', revision: 3, window, axes });
    await v2.getSweep(id);
    expect((await v2.getSweepResults(id, { sort: 'rank', limit: 25 })).sweepId).toBe(id);
    await v2.proposeSweepResult(id, 0, { idempotencyKey: 'ik-sp', note: 'Top' });
    await v2.cancelSweep(id, { idempotencyKey: 'ik-sc' });
    assertWire(calls, 'agents-v2', [
      ['POST', `/strategies/${strategyId}/sweeps`, 'ik-sw'],
      ['GET', `/sweeps/${id}`, null],
      ['GET', `/sweeps/${id}/results`, null],
      ['POST', `/sweeps/${id}/results/0/proposal`, 'ik-sp'],
      ['POST', `/sweeps/${id}/cancel`, 'ik-sc'],
    ]);
    expect(calls[4]?.body).toBeUndefined();
    const over = [
      { path, from: 1, to: 20, step: 1 },
      { path: '/params/sizeContracts', from: 1, to: 20, step: 1 },
      { path: '/params/edgeCents', values: [1, 2] },
    ];
    for (const ax of [over, [{ path: '/params/maxAgeMs', values: [5000] }]]) {
      const body = { idempotencyKey: 'k1', revision: 3, window, axes: ax };
      await fail(invoke(v2, 'createSweep', strategyId, body), {}, ValidationError);
    }
    expect(calls).toHaveLength(5);
  });

  it('enforces propose-only code diffs, TOCTOU stale rejection, explicit apply, and replay', async () => {
    const done = Object.assign(
      { ...proposal, status: 'applied' },
      { appliedStrategyId: strategyId, appliedRevision: 4 },
    );
    const p = { proposal };
    const rej = { proposal: { ...proposal, status: 'rejected' } };
    const { http, calls } = makeHttp(...oks(p, p, p, applied, { proposal: done }, applied, rej));
    const v2 = new AgentsV2Client(http);
    const c = await v2.createProposal(strategyId, {
      ...ik('ik-cd'),
      baseRevision: 3,
      code: { source },
    });
    expect([c.proposal.status, c.proposal.kind, c.proposal.codeChange]).toEqual([
      'proposed',
      'code',
      'added',
    ]);
    const st = { ...ik('ik-st'), expectedParentRevision: 3, baseDefinitionHash: '0'.repeat(64) };
    await fail(v2.approveProposal(id, st), { code: 'PROPOSAL_STALE' }, ValidationError);
    const ap = { ...ik('ik-ap'), expectedParentRevision: 3, baseDefinitionHash: hash };
    expect((await v2.approveProposal(id, { ...ap, name: 'Rev' })).revision.revision).toBe(4);
    await expect(v2.applyProposal(id, ap)).resolves.toEqual(applied);
    await v2.rejectProposal(id, ik('ik-rj'));
    assertWire(calls, 'agents-v2', [
      ['POST', `/strategies/${strategyId}/proposals`, 'ik-cd'],
      ['GET', `/proposals/${id}`, null],
      ['GET', `/proposals/${id}`, null],
      ['POST', `/proposals/${id}/apply`, 'ik-ap'],
      ['GET', `/proposals/${id}`, null],
      ['POST', `/proposals/${id}/apply`, 'ik-ap'],
      ['POST', `/proposals/${id}/reject`, 'ik-rj'],
    ]);
    expect(JSON.parse(calls[3]?.body ?? '{}')).toEqual({ expectedParentRevision: 3, name: 'Rev' });
  });

  it('verifies all 5 Core signal feeds, run parity, org sharing, and immediate 403 revocation', async () => {
    const mk = (seq: number, feed: string, field: string, val: number, extra: object = {}) => ({
      ...signal,
      ...fill('asOf observedAt', now),
      seq,
      conditionId: `c${seq}`,
      feed,
      field,
      test: { op: 'lte', value: 20000 },
      state: 'met',
      reading: { type: 'number', value: val },
      ...extra,
    });
    const catO = {
      test: { op: 'in', values: ['econ'] },
      reading: { type: 'category', value: 'econ' },
      source: 'evidence_version',
    };
    const feeds = [
      mk(1, 'spread@1', 'spreadMicros', 12000),
      signal,
      mk(3, 'volume_spike@1', 'ratioBps', 9000, { state: 'not_met', source: 'trade_tape' }),
      mk(4, 'event_meta@1', 'category', 0, catO),
      mk(5, 'core_movers@1', 'rank', 3, { source: 'signal_observation' }),
    ];
    const bt = {
      ...fill('resultHash signalsHash', hash),
      backtestId: id,
      evidenceMode: 'historical_research',
      truncated: false,
      signals: [feeds[4]],
      page,
    };
    const o1 = [
      { runId: id, asOfSeq: 5, signals: feeds, page },
      bt,
      { runId: id, status: 'equal', segments: [], page },
    ];
    const o2 = [
      { changed: YES },
      { strategy },
      { strategies: [summary], page },
      { changed: YES },
      { unshared: YES },
    ];
    const revErr = () => errRes(403, 'ORG_ACCESS_REVOKED');
    const { http, calls } = makeHttp(...oks(...o1, ...o2), revErr(), revErr());
    const v2 = new AgentsV2Client(http);
    const exp = 'spread@1 mover@1 volume_spike@1 event_meta@1 core_movers@1'.split(' ');
    expect((await v2.getRunSignals(id)).signals.map((s) => s.feed)).toEqual(exp);
    await v2.getBacktestSignals(id);
    await v2.getRunParity(id);
    await v2.allowOrgViewer(orgId, VID, { ...ik('ik-al'), confirm: YES });
    await v2.shareStrategy(strategyId, { ...ik('ik-sh'), orgId, access: 'editor', confirm: YES });
    await v2.listOrgShares(orgId);
    await v2.removeOrgViewer(orgId, VID, ik('ik-rm'));
    await v2.unshareStrategy(strategyId, ik('ik-un'));
    const rev = { status: 403, code: 'ORG_ACCESS_REVOKED', retryable: false };
    await fail(v2.listOrgShares(orgId), rev, PredictefyError);
    await fail(v2.getRunSignals(id), rev, PredictefyError);
    expect([calls.length, calls.every((c) => hdr(c, CH) === 'agents-v2')]).toEqual([10, YES]);
  });
});

describe('TA1 (agents-v1.2) Part 1 SDK backwards-compatibility & header isolation', () => {
  it('keeps schemaVersion 1 flow intact and isolates headers across TA1, TA1L, and TA2', async () => {
    const v1Def: AgentStrategyDefinition = {
      schemaVersion: 1,
      template: 'cluster-scanner@1',
      nodes: [{ id: 'o', type: 'Order', in: 'Signal', mode: 'paper' }],
      edges: [],
      params: { edgeCents: 3 },
      venues: [VA, VB],
      targets: [{ kind: 'cluster', clusterId: 'clu-1' }],
      permissionRefs: [],
    };
    const { fn, calls } = fakeFetch(...Array.from({ length: 11 }, () => ok({ ok: YES })));
    const sdk = new Predictefy({ apiKey: KEY, baseUrl: BASE, fetch: fn, sleep: async () => {} });
    const a = sdk.agents;
    const w = { since: '2026-12-01T00:00:00.000Z', until: '2026-12-02T00:00:00.000Z' };
    const rReq = { ...ik('ik-rn'), revision: 2, mode: PAPER, readinessId: 'rd-1', confirm: YES };
    await a.forkStrategy('tpl-1', { ...ik('ik-fk'), name: 'V1' });
    await a.validateDefinition(v1Def);
    await a.createRevision('s1', { ...ik('ik-rv'), parentRevision: 1, definition: v1Def });
    await a.createBacktest('s1', { ...ik('ik-bt'), revision: 2, window: w });
    await a.cancelBacktest('bt-1', ik('ik-bc'));
    await a.checkReadiness({ ...ik('ik-rd'), strategyId: 's1', revision: 2, mode: 'paper' });
    await a.startRun('s1', rReq);
    await a.haltRun('run-1', { ...ik('ik-hl'), confirm: YES });
    await a.getKillSwitch();
    await a.engageKillSwitch({ ...ik('ik-ko'), scope: 'account', confirm: YES });
    await a.resetKillSwitch({ ...ik('ik-kf'), confirm: 'RESET' });
    assertWire(calls, null, [
      ['POST', '/strategies/tpl-1/fork', 'ik-fk'],
      ['POST', '/validate', null],
      ['POST', '/strategies/s1/revisions', 'ik-rv'],
      ['POST', '/strategies/s1/backtests', 'ik-bt'],
      ['POST', '/backtests/bt-1/cancel', 'ik-bc'],
      ['POST', '/readiness', 'ik-rd'],
      ['POST', '/strategies/s1/runs', 'ik-rn'],
      ['POST', '/runs/run-1/halt', 'ik-hl'],
      ['GET', '/kill-switch', null],
      ['POST', '/kill-switch', 'ik-ko'],
      ['POST', '/kill-switch/reset', 'ik-kf'],
    ]);
    expect(JSON.parse(calls[2]?.body ?? '{}')).toEqual({ parentRevision: 1, definition: v1Def });

    const sh = makeHttp(
      ...oks({ killSwitch: { active: false, epoch: 1 } }, LREC, { schema }),
      errRes(409, 'KILL_SWITCH_ACTIVE'),
      errRes(503, 'CONTROL_TIMEOUT', YES),
      ok({ killSwitch: { active: YES, epoch: 2 } }),
    );
    const ta1 = new AgentsClient(sh.http);
    await ta1.getKillSwitch();
    await new AgentsLiveClient(sh.http).getLiveReconciliation(LID);
    await new AgentsV2Client(sh.http).getCapabilities();
    expect(sh.calls.slice(0, 3).map((c) => hdr(c, CH))).toEqual([null, 'agents-v1.3', 'agents-v2']);
    await fail(ta1.startRun('s1', rReq), {
      status: 409,
      code: 'KILL_SWITCH_ACTIVE',
      retryable: false,
    });
    const eng = { ...ik('ik-e'), scope: ACCT, confirm: YES };
    const to = { code: 'CONTROL_TIMEOUT', retryable: YES };
    await fail(ta1.engageKillSwitch(eng), to, PlatformUnavailableError);
    await ta1.engageKillSwitch(eng);
    expect([sh.calls[5], hdr(sh.calls[5], CH)]).toEqual([sh.calls[4], null]);
  });
});
