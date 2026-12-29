// TA1B Check 7 CLI parity suite: open-prompt strategy creation (newAgent: {} without requiring
// templateSlug), kind: 'series' rolling market targets, directional-rule@1, directional strategy
// type, seconds parameter units, proposal-only apply with idempotency key, and adversarial
// rejection of invalid series target fields. Zero network.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from '@jest/globals';
import { runCli } from '../src/index.js';
import {
  AGENT_PARAM_UNITS,
  AGENT_STRATEGY_TYPES,
  MAX_SERIES_INTERVAL_SECONDS,
  SERIES_OUTCOME_ROLES,
  formatAgentTarget,
  formatProposalDetail,
  validateAgentTarget,
  validateAssistantMessageRequest,
  validateSeriesTarget,
  validateStrategyDefinitionTargets,
} from '../src/agents-ta1b.js';

const dir = mkdtempSync(join(tmpdir(), 'ta1b-cli-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function writeJsonFile(value: unknown): string {
  const filePath = join(dir, randomUUID() + '.json');
  writeFileSync(filePath, JSON.stringify(value));
  return filePath;
}

const PROPOSAL_ID = '6b1f0c52-8d0e-4c57-9a2b-3f7d5e1c9a11';
const STRATEGY_ID = '7d3f8a52-1b0c-4e65-8a91-3c5d7e9f1b22';
const T = '2026-12-28T18:00:00.000Z';
const HASH = 'ab'.repeat(32);

const SERIES_TARGET = {
  kind: 'series',
  venue: 'example_venue',
  seriesId: 'btc-5m-up-down',
  intervalSeconds: 300,
  outcomeRole: 'up',
};

const DIRECTIONAL_DEFINITION = {
  schemaVersion: 1,
  template: 'directional-rule@1',
  nodes: [
    { id: 'data', type: 'Data', adapter: 'series_book@1', out: 'Book' },
    { id: 'strat', type: 'Strategy', adapter: 'directional-rule@1', in: 'Book', out: 'Signal' },
    { id: 'order', type: 'Order', in: 'Signal', mode: 'paper' },
  ],
  edges: [
    ['data', 'strat'],
    ['strat', 'order'],
  ],
  params: {
    windowSeconds: 30,
    entryPriceCents: 90,
  },
  venues: ['example_venue'],
  targets: [SERIES_TARGET],
  permissionRefs: [],
};

const DIRECTIONAL_PROPOSAL = {
  id: PROPOSAL_ID,
  status: 'proposed',
  strategyId: null,
  baseRevision: null,
  baseDefinitionHash: null,
  newAgent: { templateSlug: 'directional-rule' },
  before: null,
  after: DIRECTIONAL_DEFINITION,
  changes: [
    {
      op: 'set_param',
      path: '/params/windowSeconds',
      before: null,
      after: 30,
      label: 'Entry window',
      unit: 'seconds',
    },
    {
      op: 'set_param',
      path: '/params/entryPriceCents',
      before: null,
      after: 90,
      label: 'Entry price threshold',
      unit: 'cents',
    },
    {
      op: 'add_target',
      path: '/targets',
      before: null,
      after: SERIES_TARGET,
      label: 'Rolling 5m series',
      unit: null,
    },
  ],
  explanation:
    'Buy Up at or above 90c within the final 30 seconds of each 5-minute rolling window.',
  riskImpact: {
    level: 'neutral',
    exposureCents: { before: null, after: 1000 },
    lossCents: { before: null, after: 1000 },
    modeChange: { before: 'alerts', after: 'paper' },
    notes: ['Sets initial paper exposure cap to 1000 cents'],
  },
  expiresAt: T,
  createdAt: T,
  appliedStrategyId: null,
  appliedRevision: null,
};

interface RecordedCall {
  path: string;
  search: string;
  method?: string;
  headers: Headers;
  body: unknown;
}

async function invoke(
  args: string[],
  handler: (call: RecordedCall) => { status: number; body: unknown },
) {
  const apiKey = 'pfy_test_' + randomUUID().replace(/-/g, '');
  const calls: RecordedCall[] = [];
  let out = '';
  let err = '';
  const code = await runCli(args, {
    env: { PREDICTEFY_API_KEY: apiKey },
    homedir: () => '/nonexistent-predictefy-home',
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
    fetch: async (input, init) => {
      const url = new URL(String(input));
      const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      const call: RecordedCall = {
        path: url.pathname,
        search: url.search,
        method: init?.method,
        headers: new Headers(init?.headers),
        body,
      };
      calls.push(call);
      const reply = handler(call);
      return Response.json(reply.body, { status: reply.status });
    },
  });
  return { code, out, err, calls, apiKey };
}

describe('TA1B CLI open-prompt builder, rolling series target, directional type, and seconds unit', () => {
  it('supports open-prompt assistant creation without templateSlug via inline flags and --file, strictly proposal-only', async () => {
    const promptText =
      'Buy Up on the 5-minute BTC rolling series when price reaches 90c in the final 30 seconds';
    const key1 = 'ta1b-open-' + randomUUID();

    const inlineResult = await invoke(
      [
        'agents-v2',
        'assistant',
        'propose',
        '--new-agent',
        '--message',
        promptText,
        '--idempotency-key',
        key1,
      ],
      () => ({
        status: 200,
        body: {
          success: true,
          data: {
            reply: {
              kind: 'proposal',
              text: 'Drafted a directional-rule@1 paper strategy for the rolling 5-minute series.',
            },
            proposal: DIRECTIONAL_PROPOSAL,
          },
        },
      }),
    );

    expect([inlineResult.code, inlineResult.err]).toEqual([0, '']);
    expect(inlineResult.calls).toHaveLength(1);
    expect(inlineResult.calls[0]).toMatchObject({
      method: 'POST',
      path: '/v1/agents/assistant/messages',
      body: { newAgent: {}, message: promptText },
    });
    expect(inlineResult.calls[0]?.headers.get('idempotency-key')).toBe(key1);
    expect(inlineResult.calls[0]?.headers.get('x-predictefy-agents-contract')).toBe('agents-v2');
    // Strictly proposal-only: never auto-applies, and prints full TA1B proposal details.
    expect(inlineResult.out).toContain('directional-rule@1');
    expect(inlineResult.out).toContain('series: example_venue btc-5m-up-down (300s, up)');
    expect(inlineResult.out).toContain('windowSeconds');
    expect(inlineResult.out).toContain('30');
    expect(inlineResult.out).toContain('seconds');
    expect(inlineResult.out).toContain('entryPriceCents');
    expect(inlineResult.out).toContain('90');
    expect(inlineResult.out).toContain('exposureCents: none -> 1000');
    expect(inlineResult.out).toContain('lossCents: none -> 1000');
    expect(inlineResult.out).toContain('modeChange: alerts -> paper');
    expect(inlineResult.out).toContain('Risk notes:');
    expect(inlineResult.out).toContain('Sets initial paper exposure cap to 1000 cents');
    expect(inlineResult.out).toContain('Proposal only (not applied)');
    expect(inlineResult.out + inlineResult.err).not.toContain(inlineResult.apiKey);

    const key2 = 'ta1b-file-' + randomUUID();
    const requestFile = writeJsonFile({ newAgent: {}, message: promptText });
    const fileResult = await invoke(
      [
        'agents-v2',
        'assistant',
        'message',
        '--file',
        requestFile,
        '--idempotency-key',
        key2,
        '--json',
      ],
      () => ({
        status: 200,
        body: {
          success: true,
          data: {
            reply: { kind: 'proposal', text: 'Drafted directional strategy.' },
            proposal: DIRECTIONAL_PROPOSAL,
          },
        },
      }),
    );

    expect([fileResult.code, fileResult.err]).toEqual([0, '']);
    expect(fileResult.calls).toHaveLength(1);
    expect(fileResult.calls[0]?.body).toEqual({ newAgent: {}, message: promptText });
    expect(fileResult.calls[0]?.headers.get('idempotency-key')).toBe(key2);
    const parsed = JSON.parse(fileResult.out);
    expect(parsed).toMatchObject({
      success: true,
      data: {
        proposal: {
          id: PROPOSAL_ID,
          after: {
            template: 'directional-rule@1',
            params: { windowSeconds: 30, entryPriceCents: 90 },
            targets: [SERIES_TARGET],
          },
        },
      },
    });
  });

  it('roundtrips proposal inspection and explicit proposal-only apply with idempotency key', async () => {
    const inspected = await invoke(['agents-v2', 'proposal', 'get', PROPOSAL_ID], () => ({
      status: 200,
      body: { success: true, data: { proposal: DIRECTIONAL_PROPOSAL } },
    }));
    expect([inspected.code, inspected.err]).toEqual([0, '']);
    expect(inspected.out).toContain('directional-rule@1');
    expect(inspected.out).toContain('series: example_venue btc-5m-up-down (300s, up)');
    expect(inspected.out).toContain('seconds');
    expect(inspected.out).toContain('exposureCents: none -> 1000');
    expect(inspected.out).toContain('lossCents: none -> 1000');
    expect(inspected.out).toContain('modeChange: alerts -> paper');
    expect(inspected.out).toContain('Sets initial paper exposure cap to 1000 cents');

    const applyKey = 'ta1b-apply-' + randomUUID();
    const applied = await invoke(
      [
        'agents-v2',
        'proposal',
        'approve',
        PROPOSAL_ID,
        '--new-agent',
        '--name',
        'BTC 5m Up Late Entry',
        '--confirm',
        '--idempotency-key',
        applyKey,
        '--json',
      ],
      (call) => {
        if (call.method === 'GET') {
          return { status: 200, body: { success: true, data: { proposal: DIRECTIONAL_PROPOSAL } } };
        }
        return {
          status: 201,
          body: {
            success: true,
            data: {
              strategy: { id: STRATEGY_ID, name: 'BTC 5m Up Late Entry', type: 'directional' },
              revision: { strategyId: STRATEGY_ID, revision: 1, proposalId: PROPOSAL_ID },
            },
          },
        };
      },
    );

    expect([applied.code, applied.err]).toEqual([0, '']);
    expect(applied.calls).toHaveLength(2);
    expect(applied.calls[0]).toMatchObject({
      method: 'GET',
      path: `/v1/agents/proposals/${PROPOSAL_ID}`,
    });
    expect(applied.calls[0]?.headers.has('idempotency-key')).toBe(false);
    expect(applied.calls[1]).toMatchObject({
      method: 'POST',
      path: `/v1/agents/proposals/${PROPOSAL_ID}/apply`,
      body: { expectedParentRevision: null, name: 'BTC 5m Up Late Entry' },
    });
    expect(applied.calls[1]?.headers.get('idempotency-key')).toBe(applyKey);
    expect(applied.out + applied.err).not.toContain(applied.apiKey);
  });

  it('refuses unconfirmed or mixed apply flags and rejects invalid series targets before applying', async () => {
    const key = 'ta1b-guard-' + randomUUID();
    for (const args of [
      ['agents-v2', 'proposal', 'approve', PROPOSAL_ID, '--new-agent', '--idempotency-key', key],
      ['agents-v2', 'proposal', 'approve', PROPOSAL_ID, '--new-agent', '--confirm'],
      [
        'agents-v2',
        'proposal',
        'approve',
        PROPOSAL_ID,
        '--new-agent',
        '--expected-parent-revision',
        '1',
        '--confirm',
        '--idempotency-key',
        key,
      ],
      [
        'agents-v2',
        'proposal',
        'approve',
        PROPOSAL_ID,
        '--new-agent',
        '--base-definition-hash',
        HASH,
        '--confirm',
        '--idempotency-key',
        key,
      ],
      [
        'agents-v2',
        'proposal',
        'approve',
        PROPOSAL_ID,
        '--expected-parent-revision',
        '1',
        '--base-definition-hash',
        HASH,
        '--name',
        'Not Allowed',
        '--confirm',
        '--idempotency-key',
        key,
      ],
    ]) {
      const result = await invoke(args, () => ({ status: 200, body: { success: true, data: {} } }));
      expect([args, result.code, result.calls.length]).toEqual([args, 2, 0]);
    }

    for (const badTarget of [
      { ...SERIES_TARGET, intervalSeconds: 0 },
      { ...SERIES_TARGET, intervalSeconds: -300 },
      { ...SERIES_TARGET, outcomeRole: 'long' },
    ]) {
      const badProposal = {
        ...DIRECTIONAL_PROPOSAL,
        after: { ...DIRECTIONAL_DEFINITION, targets: [badTarget] },
      };
      const result = await invoke(
        [
          'agents-v2',
          'proposal',
          'approve',
          PROPOSAL_ID,
          '--new-agent',
          '--confirm',
          '--idempotency-key',
          key,
        ],
        () => ({ status: 200, body: { success: true, data: { proposal: badProposal } } }),
      );
      expect(result.code).toBe(2);
      expect(result.calls).toHaveLength(1);
      expect(result.calls[0]?.method).toBe('GET');
      expect(result.err).toContain('Invalid proposal target');
    }
  });

  it('accepts --type directional on agents templates and formats series targets and seconds units', async () => {
    const directionalTemplate = {
      id: STRATEGY_ID,
      slug: 'directional-rule',
      kind: 'template',
      visibility: 'public',
      name: 'Directional rule',
      description: 'Trades rolling series markets.',
      templateKey: 'directional-rule@1',
      type: 'directional',
      venues: ['example_venue'],
      mode: 'paper',
      headRevision: 1,
      starCount: 0,
      forkCount: 0,
      starred: false,
      owner: { kind: 'predictefy' },
      orgId: null,
      forkedFrom: null,
      inputCount: 2,
      createdAt: T,
      updatedAt: T,
    };

    const listRes = await invoke(['agents', 'templates', '--type', 'directional'], () => ({
      status: 200,
      body: {
        success: true,
        data: { templates: [directionalTemplate], page: { nextCursor: null, limit: 25 } },
      },
    }));
    expect([listRes.code, listRes.err]).toEqual([0, '']);
    expect(listRes.calls[0]?.path).toBe('/v1/agents/templates');
    expect(listRes.calls[0]?.search).toBe('?type=directional');
    expect(listRes.out).toContain('directional-rule');
    expect(listRes.out).toContain('directional');

    const strategyRes = await invoke(['agents', 'strategy', STRATEGY_ID], () => ({
      status: 200,
      body: {
        success: true,
        data: {
          strategy: {
            ...directionalTemplate,
            kind: 'user',
            visibility: 'private',
            slug: null,
            owner: { kind: 'me' },
            head: {
              strategyId: STRATEGY_ID,
              revision: 1,
              parentRevision: null,
              definitionHash: HASH,
              source: 'assistant',
              proposalId: PROPOSAL_ID,
              message: null,
              createdAt: T,
              schemaVersion: 1,
              definition: DIRECTIONAL_DEFINITION,
              validation: {
                status: 'valid',
                validatorVersion: '1',
                registryVersion: '2',
                warnings: [],
              },
            },
            requirements: ['series_book@1'],
            allowedModes: ['alerts', 'paper'],
            docs: null,
          },
        },
      },
    }));
    expect([strategyRes.code, strategyRes.err]).toEqual([0, '']);
    expect(strategyRes.out).toContain('type: directional');
    expect(strategyRes.out).toContain('windowSeconds');
    expect(strategyRes.out).toContain('series: example_venue btc-5m-up-down (300s, up)');

    const schemaRes = await invoke(['agents', 'schema'], () => ({
      status: 200,
      body: {
        success: true,
        data: {
          schema: {
            schemaVersion: 1,
            registryVersion: '2',
            nodes: [],
            templates: [
              {
                key: 'directional-rule@1',
                slug: 'directional-rule',
                allowedModes: ['alerts', 'paper'],
                topology: { nodes: ['data', 'strat', 'order'], edges: [] },
                params: [
                  {
                    key: 'windowSeconds',
                    label: 'Entry window',
                    unit: 'seconds',
                    category: 'strategy',
                    tier: 'basic',
                    min: 5,
                    max: 300,
                    default: 30,
                  },
                  {
                    key: 'entryPriceCents',
                    label: 'Entry price',
                    unit: 'cents',
                    category: 'strategy',
                    tier: 'basic',
                    min: 50,
                    max: 99,
                    default: 90,
                  },
                ],
              },
            ],
            venues: [{ slug: 'example_venue', feeEvidence: 'verified', capabilities: ['book'] }],
            limits: {
              maxTargets: 8,
              maxRevisionsPerStrategy: 500,
              byPlan: {
                free: { maxStrategies: 3, maxActiveRuns: 1, maxHistoryDays: 7 },
              },
            },
          },
        },
      },
    }));
    expect([schemaRes.code, schemaRes.err]).toEqual([0, '']);
    expect(schemaRes.out).toContain('directional-rule');
    expect(schemaRes.out).toContain('windowSeconds');
    expect(schemaRes.out).toContain('seconds');
  });
});

describe('TA1B CLI pure boundary validators and formatters', () => {
  it('accepts all valid TA1B strategy types, parameter units, outcome roles, and series targets', () => {
    expect(AGENT_STRATEGY_TYPES).toContain('directional');
    expect(AGENT_PARAM_UNITS).toContain('seconds');
    for (const outcomeRole of SERIES_OUTCOME_ROLES) {
      const checked = validateSeriesTarget({ ...SERIES_TARGET, outcomeRole });
      expect(checked).toEqual({ ok: true, value: { ...SERIES_TARGET, outcomeRole } });
      expect(validateAgentTarget({ ...SERIES_TARGET, outcomeRole }).ok).toBe(true);
    }
    expect(formatAgentTarget(SERIES_TARGET)).toBe(
      'series: example_venue btc-5m-up-down (300s, up)',
    );
    const formattedProposal = formatProposalDetail(DIRECTIONAL_PROPOSAL);
    expect(formattedProposal).toContain('directional-rule@1');
    expect(formattedProposal).toContain('exposureCents: none -> 1000');
    expect(formattedProposal).toContain('lossCents: none -> 1000');
    expect(formattedProposal).toContain('modeChange: alerts -> paper');
    expect(formattedProposal).toContain('Risk notes:');
    expect(formattedProposal).toContain('Sets initial paper exposure cap to 1000 cents');
    const nullModeProposal = formatProposalDetail({
      ...DIRECTIONAL_PROPOSAL,
      riskImpact: {
        level: 'higher',
        exposureCents: { before: 500, after: 2500 },
        lossCents: { before: 250, after: 1500 },
        modeChange: null,
        notes: [],
      },
    });
    expect(nullModeProposal).toContain('exposureCents: 500 -> 2500');
    expect(nullModeProposal).toContain('lossCents: 250 -> 1500');
    expect(nullModeProposal).toContain('modeChange: none');
    expect(nullModeProposal).not.toContain('Risk notes:');
  });

  it('rejects invalid series fields, extreme floats, sparse arrays, blank IDs, and unsafe keys', () => {
    for (const bad of [
      null,
      undefined,
      [],
      'series',
      { ...SERIES_TARGET, intervalSeconds: 0 },
      { ...SERIES_TARGET, intervalSeconds: -1 },
      { ...SERIES_TARGET, intervalSeconds: -300 },
      { ...SERIES_TARGET, intervalSeconds: 1.5 },
      { ...SERIES_TARGET, intervalSeconds: NaN },
      { ...SERIES_TARGET, intervalSeconds: Infinity },
      { ...SERIES_TARGET, intervalSeconds: -Infinity },
      { ...SERIES_TARGET, intervalSeconds: Number.MAX_VALUE },
      { ...SERIES_TARGET, intervalSeconds: MAX_SERIES_INTERVAL_SECONDS + 1 },
      { ...SERIES_TARGET, intervalSeconds: '300' },
      { ...SERIES_TARGET, outcomeRole: 'long' },
      { ...SERIES_TARGET, outcomeRole: 'short' },
      { ...SERIES_TARGET, outcomeRole: 'UP' },
      { ...SERIES_TARGET, outcomeRole: '' },
      { ...SERIES_TARGET, outcomeRole: null },
      { ...SERIES_TARGET, venue: '' },
      { ...SERIES_TARGET, venue: 'BAD-VENUE' },
      { ...SERIES_TARGET, seriesId: '' },
      { ...SERIES_TARGET, seriesId: '  ' },
      { ...SERIES_TARGET, seriesId: ' btc-5m' },
      { ...SERIES_TARGET, seriesId: 'btc\n5m' },
      { ...SERIES_TARGET, extra: true },
      Object.defineProperty({ ...SERIES_TARGET }, '__proto__', { value: {}, enumerable: true }),
    ]) {
      expect(validateSeriesTarget(bad).ok).toBe(false);
    }

    const sparseTargets = new Array<unknown>(2);
    sparseTargets[1] = SERIES_TARGET;
    expect(validateStrategyDefinitionTargets({ targets: sparseTargets }).ok).toBe(false);
    expect(validateStrategyDefinitionTargets({ targets: [null] }).ok).toBe(false);
    expect(validateStrategyDefinitionTargets(null).ok).toBe(false);

    const sparseWatchlist = new Array<unknown>(2);
    sparseWatchlist[1] = { venue: 'example_venue', marketId: 'm-1' };
    expect(validateAgentTarget({ kind: 'watchlist', markets: sparseWatchlist }).ok).toBe(false);

    const sparseHistory = new Array<unknown>(2);
    sparseHistory[1] = { role: 'user', text: 'hi' };
    expect(
      validateAssistantMessageRequest({
        newAgent: {},
        message: 'create directional strategy',
        history: sparseHistory,
      }).ok,
    ).toBe(false);
    expect(validateAssistantMessageRequest({ newAgent: {}, message: '   ' }).ok).toBe(false);
    expect(
      validateAssistantMessageRequest({
        newAgent: {},
        strategyId: STRATEGY_ID,
        baseRevision: 1,
        message: 'ambiguous',
      }).ok,
    ).toBe(false);
  });
});
