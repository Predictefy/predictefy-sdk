import { describe, expect, it } from '@jest/globals';
import {
  AgentsAssistantClient,
  AgentsLiveClient,
  NetworkError,
  PlatformUnavailableError,
  ValidationError,
  clonePublicTemplate,
  previewBacktest,
  type AgentAssistantResult,
  type AgentAutoPreviewOutcome,
  type AgentPreviewBacktestResponse,
  type HaltLiveRunResult,
  type LiveHaltBody,
  type LiveRunStatus,
  type LiveCaps,
  type LiveEligibility,
  type PreviewBacktestFill,
  type PreviewBacktestRequest,
  type PreviewBacktestResponse,
  type PreviewBacktestSplitMetrics,
} from '../src/index.js';
import { AgentsLiveClient as StrictLiveClient } from '../src/agents-live.js';
import { HttpClient } from '../src/http.js';
import { fakeFetch, jsonResponse, parseUrl } from './helpers.js';

const BASE_URL = 'https://portal.predictefy.invalid';
const AGENTS = '/api/platform/v1/agents';
const PROPOSAL_ID = '00000000-0000-4000-8000-000000000002';
const STRATEGY_ID = '00000000-0000-4000-8000-000000000001';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HOUR_MS = 3_600_000;
const START_MS = 1_767_000_000_000;

const definition = { schemaVersion: 3, targets: [], rules: { source: 'x' } };
const fill: PreviewBacktestFill = {
  fillId: '1',
  tsMs: START_MS + HOUR_MS,
  venue: 'kalshi',
  marketId: 'm1',
  outcomeId: 'yes',
  side: 'buy',
  priceMicros: 420_000,
  sizeMicros: 10_000_000,
  feeMicros: 70_000,
  realizedPnlMicros: null,
};
const inSample: PreviewBacktestSplitMetrics = {
  netPnlMicros: 2_000_000,
  returnBps: 20,
  winRateBps: 5_500,
  maxDrawdownBps: 40,
  totalFeesMicros: 70_000,
  tradeCount: 1,
  sampleFills: [fill],
};
const outOfSample: PreviewBacktestSplitMetrics = {
  netPnlMicros: -500_000,
  returnBps: -5,
  winRateBps: null,
  maxDrawdownBps: 12,
  totalFeesMicros: 0,
  tradeCount: 0,
  sampleFills: [],
};
const preview: PreviewBacktestResponse = {
  previewId: PROPOSAL_ID,
  oosMode: 'continuous',
  splitTsMs: START_MS + 70 * HOUR_MS,
  processedThroughTsMs: START_MS + 100 * HOUR_MS,
  truncated: false,
  warmupTruncated: false,
  coveragePctBps: 9_950,
  gapCount: 1,
  denialCounts: { MAX_EXPOSURE: 2 },
  resultHash: 'a'.repeat(64),
  summary: {
    netPnlMicros: 1_500_000,
    returnBps: 15,
    winRateBps: 5_500,
    maxDrawdownBps: 40,
    totalFeesMicros: 70_000,
    tradeCount: 1,
    oosPct: 30,
    window: { startMs: START_MS, endMs: START_MS + 100 * HOUR_MS },
    truncationReason: null,
  },
  inSample,
  outOfSample,
  equityCurve: [{ tsMs: START_MS, equityMicros: 1_000_000_000 }],
  sampleFills: [fill],
};
const cloned = {
  strategy: { id: STRATEGY_ID, name: 'Copy', head: { revision: 1, definition } },
  editableDraft: {
    callerAccountId: STRATEGY_ID,
    name: 'Copy',
    description: '',
    definitionHash: 'b'.repeat(64),
    currentDraft: { templateSlug: 'directional-rule', definition },
    provenance: {
      clonedFromSlug: 'directional-rule',
      clonedFromRevision: 4,
      sourceKind: 'public_template',
    },
  },
};

function portal(...bodies: unknown[]) {
  const { fn, calls } = fakeFetch(...bodies.map((data) => jsonResponse({ ok: true, data })));
  return { client: { baseUrl: BASE_URL, fetch: fn }, calls };
}

/** Call with values that TypeScript refuses, as a JavaScript caller can. */
async function untyped(
  fn: typeof previewBacktest | typeof clonePublicTemplate,
  ...args: unknown[]
): Promise<unknown> {
  return Reflect.apply(fn, undefined, args);
}

describe('previewBacktest', () => {
  it('posts the exact body and returns the 70/30 out-of-sample result', async () => {
    const { client, calls } = portal(preview);
    const request: PreviewBacktestRequest = {
      definition,
      windowHours: 100,
      oosPct: 30,
      oosMode: 'continuous',
    };
    const result = await previewBacktest(client, request);
    expect(result).toEqual(preview);
    expect(result.inSample.returnBps).toBe(20);
    expect(result.outOfSample.returnBps).toBe(-5);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.url).toBe(`${BASE_URL}${AGENTS}/preview-backtest`);
    expect(JSON.parse(calls[0]?.body ?? '')).toEqual(request);
  });

  it('accepts the range limits and leaves omitted fields to the server', async () => {
    const { client, calls } = portal(preview, preview, preview);
    await previewBacktest(client, { definition, windowHours: 1, oosPct: 10 });
    await previewBacktest(client, { definition, windowHours: 168, oosPct: 50 });
    await previewBacktest(client, { definition, windowHours: undefined });
    expect(calls.map(({ body }) => JSON.parse(body ?? ''))).toEqual([
      { definition, windowHours: 1, oosPct: 10 },
      { definition, windowHours: 168, oosPct: 50 },
      { definition },
    ]);
  });

  it('refuses bad input before a request', async () => {
    const { client, calls } = portal();
    const numbers = [null, '24', Number.NaN, Infinity, 24.5, -1, 0];
    const requests: unknown[] = [
      undefined,
      null,
      [],
      {},
      ...[...numbers, 169, 1e308].map((windowHours) => ({ definition, windowHours })),
      ...[...numbers, 9, 51].map((oosPct) => ({ definition, oosPct })),
      { definition, oosMode: 'reset' },
      { definition: null },
      { definition: [] },
      { definition: 'draft' },
      { definition: { size: Number.NaN } },
      { definition: { targets: new Array(2) } },
    ];
    for (const request of requests) {
      await expect(untyped(previewBacktest, client, request)).rejects.toBeInstanceOf(
        ValidationError,
      );
    }
    expect(calls).toHaveLength(0);
  });

  it('accepts null rates, an unreached held-out part and new server fields', async () => {
    const partial = {
      ...preview,
      processedThroughTsMs: null,
      truncated: true,
      outOfSample: { ...outOfSample, returnBps: null, maxDrawdownBps: null, addedLater: 1 },
      addedLater: true,
    };
    const { client } = portal(partial);
    await expect(previewBacktest(client, { definition })).resolves.toEqual(partial);
  });

  it('refuses a malformed response instead of returning it', async () => {
    const { outOfSample: _omitted, ...withoutHeldOut } = preview;
    const broken: unknown[] = [
      {},
      withoutHeldOut,
      { ...preview, oosMode: 'reset' },
      { ...preview, resultHash: 'short' },
      { ...preview, splitTsMs: '1' },
      { ...preview, denialCounts: { LIMIT: -1 } },
      { ...preview, inSample: { ...inSample, netPnlMicros: 1.5 } },
      { ...preview, sampleFills: [{ ...fill, side: 'hold' }] },
      { ...preview, equityCurve: [{ tsMs: START_MS }] },
    ];
    const { client } = portal(...broken);
    for (let i = 0; i < broken.length; i++) {
      const error: unknown = await previewBacktest(client, { definition }).catch(
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(NetworkError);
      expect(error).toMatchObject({ code: 'INVALID_RESPONSE' });
    }
  });

  it('maps a bare 503 to PlatformUnavailableError without a second attempt', async () => {
    const { fn, calls } = fakeFetch(jsonResponse({ ok: false }, { status: 503 }));
    await expect(
      previewBacktest({ baseUrl: BASE_URL, fetch: fn }, { definition }),
    ).rejects.toBeInstanceOf(PlatformUnavailableError);
    expect(calls).toHaveLength(1);
  });
});

describe('clonePublicTemplate', () => {
  it('encodes the slug, sends an idempotency key and returns the editable draft', async () => {
    const { client, calls } = portal(cloned, cloned);
    const result = await clonePublicTemplate(client, 'momentum v2?é');
    expect(result).toEqual(cloned);
    expect(calls[0]?.method).toBe('POST');
    expect(parseUrl(calls[0]?.url ?? '').path).toBe(
      `${AGENTS}/public/templates/momentum%20v2%3F%C3%A9/clone`,
    );
    expect(calls[0]?.headers['idempotency-key']).toMatch(UUID);
    expect(calls[0]?.body).toBe('{}');

    await clonePublicTemplate(client, 'directional-rule', { idempotencyKey: 'k-1', name: 'Mine' });
    expect(calls[1]?.url).toBe(`${BASE_URL}${AGENTS}/public/templates/directional-rule/clone`);
    expect(calls[1]?.headers['idempotency-key']).toBe('k-1');
    expect(calls[1]?.body).toBe('{"name":"Mine"}');
  });

  it('refuses blank, padded and traversal slugs and bad options before a request', async () => {
    const { client, calls } = portal();
    const slugs: unknown[] = [
      ...[undefined, null, 7, '', ' ', ' a', 'a ', '.', '..', '../x', 'a/b', 'a\\b'],
      ...['%2e%2e', 'a%2Fb', 'a%5cb', '%252e', 'a\0b', 'a\nb', '\ud800'],
    ];
    for (const slug of slugs) {
      await expect(untyped(clonePublicTemplate, client, slug)).rejects.toMatchObject({
        code: 'INVALID_PATH_SEGMENT',
      });
    }
    for (const options of [
      null,
      { idempotencyKey: 'a,b' },
      { idempotencyKey: null },
      { name: 7 },
    ]) {
      await expect(untyped(clonePublicTemplate, client, 'ok', options)).rejects.toBeInstanceOf(
        ValidationError,
      );
    }
    expect(calls).toHaveLength(0);
  });

  it('refuses a response without a usable draft', async () => {
    const { client } = portal(
      { strategy: cloned.strategy },
      { ...cloned, editableDraft: { ...cloned.editableDraft, currentDraft: {} } },
    );
    for (let i = 0; i < 2; i++) {
      await expect(clonePublicTemplate(client, 'ok')).rejects.toMatchObject({
        code: 'INVALID_RESPONSE',
      });
    }
  });
});

describe('live eligibility optional fields', () => {
  const base: LiveEligibility = {
    eligible: true,
    planEntitled: true,
    consentActive: true,
    currentTermsVersion: 'v1',
    limitsConfigured: true,
    activeLiveRuns: 0,
    maxLiveRuns: 1,
    verifiedBindings: 1,
    enabledLanes: ['core_execution'],
    reasons: [],
  };

  it('keeps defaultCaps when the server sends it and stays optional when it does not', async () => {
    const caps: LiveCaps = {
      maxOrderUsd: '10',
      maxOpenExposureUsd: '50',
      maxDailySpendUsd: '100',
      maxDailyLossUsd: '25',
      maxOrdersPerMinute: 4,
      maxOpenOrders: 5,
    };
    const { client, calls } = portal(
      { eligibility: { ...base, defaultCaps: caps } },
      { eligibility: base },
    );
    const live = new AgentsLiveClient({ baseUrl: BASE_URL, fetchFn: client.fetch });
    const current: LiveCaps | undefined = (await live.getEligibility()).eligibility.defaultCaps;
    expect(current).toEqual(caps);
    expect((await live.getEligibility()).eligibility).toEqual(base);
    expect(parseUrl(calls[0]?.url ?? '').path).toBe(`${AGENTS}/live/eligibility`);
  });

  it.each<[string, Pick<LiveEligibility, 'currentTermsHash'>]>([
    ['a string', { currentTermsHash: 'ab'.repeat(32) }],
    ['null', { currentTermsHash: null }],
    ['omitted', {}],
  ])('keeps currentTermsHash unchanged when it is %s', async (_label, terms) => {
    const { client } = portal({ eligibility: { ...base, ...terms } });
    const live = new AgentsLiveClient({ baseUrl: BASE_URL, fetchFn: client.fetch });
    const { eligibility } = await live.getEligibility();
    const hash: string | null | undefined = eligibility.currentTermsHash;
    expect(hash).toBe(terms.currentTermsHash);
    // toStrictEqual tells an omitted field apart from an explicit undefined.
    expect(eligibility).toStrictEqual({ ...base, ...terms });
  });
});

describe('multi-turn assistant messages', () => {
  const turn = { idempotencyKey: 'turn-1', message: 'Tighten my stop', newAgent: {} };
  // The assistant preview is smaller than the previewBacktest response and has its own fill rows.
  const { sampleFills: _in, ...inSplit } = inSample;
  const { sampleFills: _out, ...outSplit } = outOfSample;
  const assistantPreview: AgentPreviewBacktestResponse = {
    previewId: PROPOSAL_ID,
    oosMode: 'continuous',
    windowHours: 168,
    splitTsMs: null,
    inSample: inSplit,
    outOfSample: outSplit,
    totalFeesMicros: 70_000,
    coveragePctBps: 9_950,
    truncated: false,
    sampleFills: [
      {
        seq: 1,
        eventTs: '2026-12-30T00:00:00.000Z',
        venue: 'kalshi',
        marketId: 'm1',
        outcomeId: 'yes',
        marketTitle: null,
        side: 'buy',
        priceMicros: 420_000,
        sizeMicros: 10_000_000,
        feeMicros: 70_000,
        realizedPnlMicros: null,
        reason: null,
        settlementStatus: 'open',
        settlementPriceMicros: null,
        markout5mBps: -12,
        markout1hBps: null,
        closePriceMicros: null,
      },
    ],
  };
  const answer: AgentAssistantResult = {
    reply: {
      kind: 'explanation',
      text: 'Done.',
      suggestedPrompts: ['Run a backtest', 'Lower the size'],
      autoPreview: { status: 'attached', preview: assistantPreview },
    },
    proposal: null,
  };

  it('forwards currentDraft or proposalId and returns suggestedPrompts and autoPreview', async () => {
    const { client, calls } = portal(answer, answer, answer);
    const assistant = new AgentsAssistantClient(client);
    const currentDraft = cloned.editableDraft.currentDraft;
    const result = await assistant.sendAssistantMessage({ ...turn, currentDraft });
    expect(result.reply.suggestedPrompts).toEqual(['Run a backtest', 'Lower the size']);
    expect(result.reply.autoPreview).toEqual({ status: 'attached', preview: assistantPreview });
    expect(result.reply.autoPreview?.preview?.outOfSample.returnBps).toBe(-5);
    await assistant.sendAssistantMessage({ ...turn, proposalId: PROPOSAL_ID });
    await assistant.sendAssistantMessage(turn);
    const { message, newAgent } = turn;
    expect(calls.map(({ body }) => JSON.parse(body ?? ''))).toEqual([
      { newAgent, message, currentDraft },
      { newAgent, message, proposalId: PROPOSAL_ID },
      { newAgent, message },
    ]);
  });

  it('returns the status and reason when the server attached no preview', async () => {
    const outcomes: AgentAutoPreviewOutcome[] = [
      { status: 'budget_exhausted', reason: 'budget_exhausted', preview: null },
      { status: 'skipped', reason: 'caller_opted_out', preview: null },
      { status: 'invalid_draft', reason: 'draft_not_valid', preview: null },
      { status: 'failed', reason: null, preview: null },
    ];
    const { client } = portal(
      ...outcomes.map((autoPreview) => ({ ...answer, reply: { ...answer.reply, autoPreview } })),
    );
    const assistant = new AgentsAssistantClient(client);
    for (const outcome of outcomes) {
      const { reply } = await assistant.sendAssistantMessage(turn);
      expect(reply.autoPreview).toEqual(outcome);
    }
  });

  it('refuses draft fields that the server would refuse', async () => {
    const { client, calls } = portal();
    const assistant = new AgentsAssistantClient(client);
    const currentDraft = { definition };
    const saved = { idempotencyKey: 'k', message: 'x', strategyId: STRATEGY_ID, baseRevision: 1 };
    const bad: unknown[] = [
      { ...turn, currentDraft, proposalId: PROPOSAL_ID },
      { ...turn, currentDraft: null },
      { ...turn, currentDraft: [] },
      { ...turn, currentDraft: { definition: { size: Infinity } } },
      { ...turn, proposalId: '' },
      { ...turn, proposalId: 'not-a-uuid' },
      { ...saved, currentDraft },
      { ...saved, proposalId: PROPOSAL_ID },
    ];
    for (const params of bad) {
      const call: Promise<unknown> = Reflect.apply(assistant.sendAssistantMessage, assistant, [
        params,
      ]);
      await expect(call).rejects.toBeInstanceOf(ValidationError);
    }
    expect(calls).toHaveLength(0);
  });
});

describe('Stop-and-Flatten', () => {
  const NOW = '2026-12-30T00:00:00.000Z';
  const status: LiveRunStatus = 'flattening';
  const run = {
    id: 'run-1',
    strategyId: STRATEGY_ID,
    revision: 1,
    definitionHash: 'c'.repeat(64),
    mode: 'live',
    status,
    statusReason: null,
    readinessId: 'ready-1',
    killEpoch: 0,
    lastSeq: 3,
    assumptions: [],
    summary: {
      asOfSeq: 3,
      cashMicros: 0,
      realizedPnlMicros: 0,
      unrealizedPnlMicros: null,
      feesMicros: 0,
      exposureMicros: 5,
      openOrders: 0,
      fillCount: 1,
      alertCount: 0,
      riskDenialCount: 0,
      gapCount: 0,
      unpairedExposureMicros: 0,
      lastInputAt: null,
    },
    createdAt: NOW,
    startedAt: NOW,
    endedAt: null,
  };
  const positionsLeftOpen = [
    { venue: 'kalshi', marketId: 'm1', outcomeId: 'yes', sizeMicros: 1, avgCostMicros: 5 },
  ];
  const live = {
    runId: 'run-1',
    tradingState: 'flattening',
    haltReason: 'OWNER_FLATTEN',
    caps: {
      maxOrderUsd: '10',
      maxOpenExposureUsd: '50',
      maxDailySpendUsd: '100',
      maxDailyLossUsd: '25',
      maxOrdersPerMinute: 4,
      maxOpenOrders: 5,
    },
    legPolicy: { mode: 'single_venue' },
    bindings: [{ id: 'b1', venue: 'kalshi', lane: 'core_execution' }],
    usage: {
      exposureUsd: '5',
      spend24hUsd: '5',
      loss24hUsd: '0',
      unvaluedPositions: 0,
      openOrders: 0,
      ordersLastMinute: 0,
    },
    orders: {
      reserved: 0,
      dispatching: 0,
      working: 0,
      unknown: 0,
      cancelPending: 0,
      receiptsPending: 0,
    },
    liveCancelSummary: null,
    positionsLeftOpen,
    positionsFinal: false,
    finalityVersion: 0,
    positionCheck: 'exact',
    lastReconciledAt: NOW,
    stoppedAt: null,
    settledAt: null,
  };
  const strict = (...bodies: unknown[]) => {
    const { fn } = fakeFetch(...bodies.map((data) => jsonResponse({ success: true, data })));
    return new StrictLiveClient(new HttpClient({ baseUrl: BASE_URL, fetchFn: fn }));
  };

  it('sends flatten only when the caller asks and returns flattening', async () => {
    const stopped = { run: { ...run, live }, positionsLeftOpen, positionsFinal: false };
    const { client, calls } = portal({ ...stopped, flattening: true }, stopped);
    const portalLive = new AgentsLiveClient({ baseUrl: BASE_URL, fetchFn: client.fetch });
    const body: LiveHaltBody = { confirm: true, flatten: true };
    const result: HaltLiveRunResult = await portalLive.haltLiveRun('run-1', body);
    expect(result.flattening).toBe(true);
    expect(result.run.status).toBe('flattening');
    expect(result.run.live.tradingState).toBe('flattening');
    expect((await portalLive.haltLiveRun('run-1')).flattening).toBeUndefined();
    expect(parseUrl(calls[0]?.url ?? '').path).toBe(`${AGENTS}/runs/run-1/live/halt`);
    expect(calls.map((call) => JSON.parse(call.body ?? ''))).toEqual([
      { confirm: true, flatten: true },
      { confirm: true },
    ]);
  });

  it('lets the strict live client read a flattening run', async () => {
    const halted = {
      run,
      cancelSummary: { requested: 0, acknowledged: 0, failed: 0 },
      positionsLeftOpen,
    };
    const client = strict({ live }, halted);
    expect((await client.getLiveReconciliation('run-1')).live).toEqual(live);
    const stopped = await client.haltLiveRun('run-1', { idempotencyKey: 'k', confirm: true });
    expect(stopped.run.status).toBe('flattening');
  });

  it('still refuses unknown states in the strict live client', async () => {
    for (const bad of [
      { ...live, tradingState: 'flatten' },
      { ...live, tradingState: null },
      { ...live, haltReason: 'FLATTENING' },
    ]) {
      await expect(strict({ live: bad }).getLiveReconciliation('run-1')).rejects.toMatchObject({
        code: 'INVALID_RESPONSE',
      });
    }
  });
});
