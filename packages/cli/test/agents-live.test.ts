import { describe, expect, it } from '@jest/globals';
import { Command } from 'commander';
import {
  parseUsdToMicros,
  redactLiveText,
  registerAgentsLiveCommands,
  resolveIdempotencyKey,
  validateIdempotencyKey,
  validatePathId,
} from '../src/commands/agents-live.js';
import { runCli } from '../src/index.js';

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const STRATEGY_ID = '6b1f0c52-8d0e-4c57-9a2b-1f0e6c3d2a11';
const RUN_ID = '0b7e4c1a-3f52-4d8e-9c60-5a1b2c3d4e5f';
const BINDING_A = '11111111-2222-4333-8444-555555555555';
const BINDING_B = '66666666-7777-4888-8999-aaaaaaaaaaaa';
const READINESS_ID = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
const CRED_ID = 'cccccccc-dddd-4eee-8fff-111111111111';
const RELAY_ID = 'dddddddd-eeee-4fff-8111-222222222222';
const TERMS_HASH = 'ab'.repeat(32);
const RELAY_PUBKEY = 'A'.repeat(43) + '=';
const TEST_VENUE = 'venue_alpha';
const FULL_CAPS_FLAGS = [
  '--max-order-usd',
  '25.50',
  '--max-open-exposure-usd',
  '100',
  '--max-daily-spend-usd',
  '250',
  '--max-daily-loss-usd',
  '50',
  '--max-orders-per-minute',
  '10',
  '--max-open-orders',
  '20',
];
const EXPECTED_FULL_CAPS = {
  maxOrderUsd: '25.50',
  maxOpenExposureUsd: '100',
  maxDailySpendUsd: '250',
  maxDailyLossUsd: '50',
  maxOrdersPerMinute: 10,
  maxOpenOrders: 20,
};

interface RecordedCall {
  method: string;
  path: string;
  headers: Headers;
  body: unknown;
}

interface InvokeOptions {
  apiKey?: string | undefined;
  status?: number;
  responseBody?: unknown;
  throwError?: Error;
  withParentJson?: boolean;
  generateIdempotencyKey?: () => string;
}

async function invoke(args: string[], options: InvokeOptions = {}) {
  const calls: RecordedCall[] = [];
  let stdout = '';
  let stderr = '';
  let exitCode = 0;
  const apiKey = 'apiKey' in options ? options.apiKey : 'pfy_test_secret_token_9999';
  const status = options.status ?? 200;
  const responseBody =
    options.responseBody !== undefined
      ? options.responseBody
      : status >= 400
        ? { ok: false, error: { code: 'LIVE_REFUSED', message: 'Refused by server.' } }
        : { ok: true, data: { status: 'ok' } };

  const program = new Command().name('predictefy').exitOverride();
  if (options.withParentJson) program.option('--json', 'output raw JSON');

  registerAgentsLiveCommands(program, {
    baseUrl: () => 'https://api.example.test',
    getApiKey: async () => apiKey,
    generateIdempotencyKey: options.generateIdempotencyKey,
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    setExitCode: (code) => {
      exitCode = code;
    },
    fetch: async (input, init) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({
        method: init?.method ?? 'GET',
        path: url.pathname + url.search,
        headers,
        body,
      });
      if (options.throwError) throw options.throwError;
      return Response.json(responseBody, { status });
    },
  });

  await program.parseAsync(['live', ...args], { from: 'user' });
  return { exitCode, stdout, stderr, calls, apiKey };
}

describe('TA1L live CLI command parity (all 19 operations)', () => {
  it('eligibility calls GET /api/platform/v1/agents/live/eligibility without Idempotency-Key', async () => {
    const payload = {
      ok: true,
      data: { eligibility: { eligible: true, maxLiveRuns: 1, reasons: [] } },
    };
    const json = await invoke(['eligibility', '--json'], { responseBody: payload });
    expect(json.exitCode).toBe(0);
    expect(json.stderr).toBe('');
    expect(JSON.parse(json.stdout)).toEqual(payload);
    expect(json.calls).toHaveLength(1);
    expect(json.calls[0]?.method).toBe('GET');
    expect(json.calls[0]?.path).toBe('/api/platform/v1/agents/live/eligibility');
    expect(json.calls[0]?.headers.get('x-predictefy-agents-contract')).toBe('agents-v1.3');
    expect(json.calls[0]?.headers.has('idempotency-key')).toBe(false);

    const human = await invoke(['eligibility'], { responseBody: payload });
    expect(human.exitCode).toBe(0);
    expect(human.stdout).toContain('eligibility:');
    expect(human.stdout).toContain('eligible: yes');
  });

  it('eligibility surfaces currentTermsHash when present, null, or omitted', async () => {
    const base = { eligible: false, currentTermsVersion: '2026-12' };
    const read = async (eligibility: Record<string, unknown>) => {
      const responseBody = { ok: true, data: { eligibility } };
      const json = await invoke(['eligibility', '--json'], { responseBody });
      expect(json.exitCode).toBe(0);
      expect(JSON.parse(json.stdout)).toEqual(responseBody);
      const human = await invoke(['eligibility'], { responseBody });
      expect(human.exitCode).toBe(0);
      expect(human.stderr).toBe('');
      return human.stdout;
    };

    const present = await read({ ...base, currentTermsHash: TERMS_HASH });
    expect(present).toContain('currentTermsVersion: 2026-12\n');
    // The whole digest must print, because users copy it into --terms-hash.
    expect(present).toContain(`currentTermsHash: ${TERMS_HASH}\n`);

    // A null hash prints the CLI's normal empty-value placeholder, never the text "null".
    const empty = await read({ ...base, currentTermsHash: null });
    expect(empty).toMatch(/^currentTermsHash: \u2014$/m);

    // An older server omits the field, so the output keeps its previous shape.
    const omitted = await read(base);
    expect(omitted).toBe('eligibility:\neligible: no\ncurrentTermsVersion: 2026-12\n');
  });

  it('consent rejects bad terms flags before any request and points to live eligibility', async () => {
    const hint = 'predictefy agents live eligibility';
    const consent = (terms: string[]) => invoke(['consent', ...terms, '--confirm']);
    const badHashes = [
      '',
      ' ',
      'null',
      'ab'.repeat(31),
      `${TERMS_HASH}a`,
      TERMS_HASH.toUpperCase(),
      `0x${TERMS_HASH}`,
      `sha256:${TERMS_HASH}`,
      `${TERMS_HASH}\n`,
      ` ${TERMS_HASH}`,
      'g'.repeat(64),
    ];
    const hashCases = [[], ...badHashes.map((value) => ['--terms-hash', value])];
    for (const flags of hashCases) {
      const res = await consent(['--terms-version', '2026-12', ...flags]);
      expect(res.exitCode).toBe(2);
      expect(res.calls).toHaveLength(0);
      expect(res.stdout).toBe('');
      expect(res.stderr).toContain('--terms-hash must be 64 lowercase hex characters');
      expect(res.stderr).toContain(hint);
      expect(res.stderr).toContain('currentTermsHash');
    }

    for (const flags of [[], ['--terms-version', ' '], ['--terms-version', 'v'.repeat(65)]]) {
      const res = await consent([...flags, '--terms-hash', TERMS_HASH]);
      expect(res.exitCode).toBe(2);
      expect(res.calls).toHaveLength(0);
      expect(res.stderr).toContain('--terms-version must be 1 to 64 characters');
      expect(res.stderr).toContain(hint);
      expect(res.stderr).toContain('currentTermsVersion');
    }

    const json = await consent(['--terms-version', '2026-12', '--terms-hash', 'nope', '--json']);
    expect(json.exitCode).toBe(2);
    expect(json.calls).toHaveLength(0);
    expect(json.stderr).toBe('');
    expect(JSON.parse(json.stdout)).toEqual({
      ok: false,
      error: { code: 'VALIDATION', message: expect.stringContaining(hint) },
    });
  });

  it('consent and revoke-consent enforce --confirm and forward Idempotency-Key', async () => {
    const blockedConsent = await invoke([
      'consent',
      '--terms-version',
      '2026-12',
      '--terms-hash',
      TERMS_HASH,
    ]);
    expect(blockedConsent.exitCode).toBe(2);
    expect(blockedConsent.calls).toHaveLength(0);
    expect(blockedConsent.stderr).toContain('--confirm');

    const okConsent = await invoke([
      'consent',
      '--terms-version',
      '2026-12',
      '--terms-hash',
      TERMS_HASH,
      '--confirm',
      '--idempotency-key',
      'consent-key-1',
      '--json',
    ]);
    expect(okConsent.exitCode).toBe(0);
    expect(okConsent.calls).toHaveLength(1);
    expect(okConsent.calls[0]).toMatchObject({
      method: 'POST',
      path: '/api/platform/v1/agents/live/consents',
      body: {
        termsVersion: '2026-12',
        termsHash: TERMS_HASH,
        acknowledge: 'I_ACCEPT_LIVE_TRADING_RISK',
      },
    });
    expect(okConsent.calls[0]?.headers.get('idempotency-key')).toBe('consent-key-1');

    const blockedRevoke = await invoke(['revoke-consent']);
    expect(blockedRevoke.exitCode).toBe(2);
    expect(blockedRevoke.calls).toHaveLength(0);

    const okRevoke = await invoke([
      'revoke-consent',
      '--confirm',
      '--idempotency-key',
      'revoke-key-1',
    ]);
    expect(okRevoke.exitCode).toBe(0);
    expect(okRevoke.calls[0]).toMatchObject({
      method: 'DELETE',
      path: '/api/platform/v1/agents/live/consents/current',
    });
    expect(okRevoke.calls[0]?.headers.get('idempotency-key')).toBe('revoke-key-1');
  });

  it('limits supports GET, PATCH with --confirm, and blocks unconfirmed PATCH', async () => {
    const read = await invoke(['limits', '--json']);
    expect(read.exitCode).toBe(0);
    expect(read.calls[0]).toMatchObject({
      method: 'GET',
      path: '/api/platform/v1/agents/live/limits',
    });
    expect(read.calls[0]?.headers.has('idempotency-key')).toBe(false);

    const unconfirmed = await invoke([
      'limits',
      '--max-order-usd',
      '20',
      '--max-daily-spend-usd',
      '100',
      '--max-daily-loss-usd',
      '40',
    ]);
    expect(unconfirmed.exitCode).toBe(2);
    expect(unconfirmed.calls).toHaveLength(0);

    const emptyConfirm = await invoke(['limits', '--confirm']);
    expect(emptyConfirm.exitCode).toBe(2);
    expect(emptyConfirm.calls).toHaveLength(0);

    const patch = await invoke([
      'limits',
      '--max-order-usd',
      '20',
      '--max-daily-spend-usd',
      '100',
      '--max-daily-loss-usd',
      '40',
      '--confirm',
      '--idempotency-key',
      'limits-key-1',
      '--json',
    ]);
    expect(patch.exitCode).toBe(0);
    expect(patch.calls[0]).toMatchObject({
      method: 'PATCH',
      path: '/api/platform/v1/agents/live/limits',
      body: { maxOrderUsd: '20', maxDailySpendUsd: '100', maxDailyLossUsd: '40' },
    });
    expect(patch.calls[0]?.headers.get('idempotency-key')).toBe('limits-key-1');
  });

  it('bindings supports list, create (--confirm), get <id>, and revoke <id> (--confirm)', async () => {
    const list = await invoke(['bindings', 'list', '--limit', '25', '--cursor', 'cur_1'], {
      responseBody: {
        ok: true,
        data: {
          bindings: [
            { id: BINDING_A, lane: 'core_execution', venue: TEST_VENUE, status: 'verified' },
          ],
          page: { nextCursor: 'cur_2', limit: 25 },
        },
      },
    });
    expect(list.exitCode).toBe(0);
    expect(list.calls[0]).toMatchObject({
      method: 'GET',
      path: '/api/platform/v1/agents/live/bindings?limit=25&cursor=cur_1',
    });
    expect(list.stdout).toContain('Next page: --cursor cur_2');

    const unconfirmedCreate = await invoke([
      'bindings',
      'create',
      '--lane',
      'core_execution',
      '--venue',
      TEST_VENUE,
      '--credential-id',
      CRED_ID,
    ]);
    expect(unconfirmedCreate.exitCode).toBe(2);
    expect(unconfirmedCreate.calls).toHaveLength(0);

    const createCore = await invoke([
      'bindings',
      'create',
      '--lane',
      'core_execution',
      '--venue',
      TEST_VENUE,
      '--credential-id',
      CRED_ID,
      '--confirm',
      '--idempotency-key',
      'bind-core-1',
    ]);
    expect(createCore.exitCode).toBe(0);
    expect(createCore.calls[0]).toMatchObject({
      method: 'POST',
      path: '/api/platform/v1/agents/live/bindings',
      body: { lane: 'core_execution', venue: TEST_VENUE, credentialId: CRED_ID },
    });
    expect(createCore.calls[0]?.headers.get('idempotency-key')).toBe('bind-core-1');

    const createRelay = await invoke([
      'bindings',
      'create',
      '--lane',
      'delegated_wallet_relay',
      '--venue',
      TEST_VENUE,
      '--relay-id',
      RELAY_ID,
      '--link-code',
      'secret-link-9876',
      '--confirm',
    ]);
    expect(createRelay.exitCode).toBe(0);
    expect(createRelay.calls[0]).toMatchObject({
      method: 'POST',
      path: '/api/platform/v1/agents/live/bindings',
      body: {
        lane: 'delegated_wallet_relay',
        venue: TEST_VENUE,
        relayId: RELAY_ID,
        linkCode: 'secret-link-9876',
      },
    });

    const getOne = await invoke(['bindings', 'get', BINDING_A, '--json']);
    expect(getOne.exitCode).toBe(0);
    expect(getOne.calls[0]).toMatchObject({
      method: 'GET',
      path: `/api/platform/v1/agents/live/bindings/${BINDING_A}`,
    });

    const unconfirmedRevoke = await invoke(['bindings', 'revoke', BINDING_A]);
    expect(unconfirmedRevoke.exitCode).toBe(2);
    expect(unconfirmedRevoke.calls).toHaveLength(0);

    const revoke = await invoke([
      'bindings',
      'revoke',
      BINDING_A,
      '--confirm',
      '--idempotency-key',
      'bind-rev-1',
    ]);
    expect(revoke.exitCode).toBe(0);
    expect(revoke.calls[0]).toMatchObject({
      method: 'DELETE',
      path: `/api/platform/v1/agents/live/bindings/${BINDING_A}`,
    });
    expect(revoke.calls[0]?.headers.get('idempotency-key')).toBe('bind-rev-1');
  });

  it('relays supports list and register (--confirm)', async () => {
    const list = await invoke(['relays', 'list', '--json']);
    expect(list.exitCode).toBe(0);
    expect(list.calls[0]).toMatchObject({
      method: 'GET',
      path: '/api/platform/v1/agents/live/relays',
    });

    const unconfirmed = await invoke([
      'relays',
      'register',
      '--name',
      'Primary Relay',
      '--base-url',
      'https://relay.example.test',
      '--key-id',
      'key-1',
      '--public-key',
      RELAY_PUBKEY,
    ]);
    expect(unconfirmed.exitCode).toBe(2);
    expect(unconfirmed.calls).toHaveLength(0);

    const registered = await invoke([
      'relays',
      'register',
      '--name',
      'Primary Relay',
      '--base-url',
      'https://relay.example.test',
      '--key-id',
      'key-1',
      '--public-key',
      RELAY_PUBKEY,
      '--confirm',
      '--idempotency-key',
      'relay-reg-1',
    ]);
    expect(registered.exitCode).toBe(0);
    expect(registered.calls[0]).toMatchObject({
      method: 'POST',
      path: '/api/platform/v1/agents/live/relays',
      body: {
        name: 'Primary Relay',
        baseUrl: 'https://relay.example.test',
        keyId: 'key-1',
        publicKey: RELAY_PUBKEY,
      },
    });
    expect(registered.calls[0]?.headers.get('idempotency-key')).toBe('relay-reg-1');
  });

  it('readiness posts to /api/platform/v1/agents/live/readiness with Idempotency-Key', async () => {
    const single = await invoke([
      'readiness',
      STRATEGY_ID,
      '--revision',
      '4',
      '--bindings',
      BINDING_A,
      ...FULL_CAPS_FLAGS,
      '--idempotency-key',
      'ready-1',
      '--json',
    ]);
    expect(single.exitCode).toBe(0);
    expect(single.calls[0]).toMatchObject({
      method: 'POST',
      path: '/api/platform/v1/agents/live/readiness',
      body: {
        strategyId: STRATEGY_ID,
        revision: 4,
        mode: 'live',
        live: {
          caps: EXPECTED_FULL_CAPS,
          legPolicy: { mode: 'single_venue' },
          bindings: [BINDING_A],
        },
      },
    });
    expect(single.calls[0]?.headers.get('idempotency-key')).toBe('ready-1');

    const multiLeg = await invoke([
      'readiness',
      '--strategy-id',
      STRATEGY_ID,
      '--revision',
      '4',
      '--bindings',
      `${BINDING_A},${BINDING_B}`,
      '--leg-policy',
      'bounded_multi_leg',
      '--max-unhedged-usd',
      '20',
      '--max-unwind-loss-usd',
      '5',
      '--hedge-timeout-ms',
      '2500',
      ...FULL_CAPS_FLAGS,
    ]);
    expect(multiLeg.exitCode).toBe(0);
    expect(multiLeg.calls[0]?.body).toMatchObject({
      strategyId: STRATEGY_ID,
      live: {
        legPolicy: {
          mode: 'bounded_multi_leg',
          maxUnhedgedUsd: '20',
          maxUnwindLossUsd: '5',
          hedgeTimeoutMs: 2500,
        },
        bindings: [BINDING_A, BINDING_B],
      },
    });
    expect(multiLeg.calls[0]?.headers.get('idempotency-key')).toMatch(UUID_V4_RE);
  });

  it('start <strategyId> requires --confirm, validates positive caps, and posts live run', async () => {
    const baseArgs = [
      'start',
      STRATEGY_ID,
      '--revision',
      '4',
      '--readiness-id',
      READINESS_ID,
      '--bindings',
      BINDING_A,
      ...FULL_CAPS_FLAGS,
    ];
    const noConfirm = await invoke(baseArgs);
    expect(noConfirm.exitCode).toBe(2);
    expect(noConfirm.calls).toHaveLength(0);

    const zeroCap = await invoke([
      ...baseArgs.map((item) => (item === '25.50' ? '0' : item)),
      '--confirm',
    ]);
    expect(zeroCap.exitCode).toBe(2);
    expect(zeroCap.calls).toHaveLength(0);

    const started = await invoke([
      ...baseArgs,
      '--confirm',
      '--idempotency-key',
      'start-key-1',
      '--json',
    ]);
    expect(started.exitCode).toBe(0);
    expect(started.calls[0]).toMatchObject({
      method: 'POST',
      path: `/api/platform/v1/agents/strategies/${STRATEGY_ID}/live/runs`,
      body: {
        revision: 4,
        mode: 'live',
        readinessId: READINESS_ID,
        confirm: true,
        live: {
          caps: EXPECTED_FULL_CAPS,
          legPolicy: { mode: 'single_venue' },
          bindings: [BINDING_A],
          confirmLive: 'START_LIVE_TRADING',
        },
      },
    });
    expect(started.calls[0]?.headers.get('idempotency-key')).toBe('start-key-1');
  });

  it('status, update-caps, halt, kill (immediate), orders, and reconciliation match contract', async () => {
    const status = await invoke(['status', RUN_ID, '--json']);
    expect(status.exitCode).toBe(0);
    expect(status.calls[0]).toMatchObject({
      method: 'GET',
      path: `/api/platform/v1/agents/runs/${RUN_ID}/live`,
    });

    const unconfirmedCaps = await invoke(['update-caps', RUN_ID, '--max-order-usd', '10']);
    expect(unconfirmedCaps.exitCode).toBe(2);
    expect(unconfirmedCaps.calls).toHaveLength(0);

    const loweredCaps = await invoke([
      'update-caps',
      RUN_ID,
      '--max-order-usd',
      '10',
      '--max-open-orders',
      '5',
      '--confirm',
      '--idempotency-key',
      'caps-key-1',
    ]);
    expect(loweredCaps.exitCode).toBe(0);
    expect(loweredCaps.calls[0]).toMatchObject({
      method: 'PATCH',
      path: `/api/platform/v1/agents/runs/${RUN_ID}/live`,
      body: { maxOrderUsd: '10', maxOpenOrders: 5 },
    });
    expect(loweredCaps.calls[0]?.headers.get('idempotency-key')).toBe('caps-key-1');

    const halted = await invoke([
      'halt',
      RUN_ID,
      '--reason',
      'risk check',
      '--idempotency-key',
      'halt-key-1',
    ]);
    expect(halted.exitCode).toBe(0);
    expect(halted.calls[0]).toMatchObject({
      method: 'POST',
      path: `/api/platform/v1/agents/runs/${RUN_ID}/live/halt`,
      body: { confirm: true, reason: 'risk check' },
    });
    expect(halted.calls[0]?.headers.get('idempotency-key')).toBe('halt-key-1');

    // Immediate kill: does NOT block when invoked without --confirm or with --force.
    const immediateKill = await invoke(['kill', RUN_ID]);
    expect(immediateKill.exitCode).toBe(0);
    expect(immediateKill.calls[0]).toMatchObject({
      method: 'POST',
      path: `/api/platform/v1/agents/runs/${RUN_ID}/live/kill`,
      body: { confirm: true },
    });
    expect(immediateKill.calls[0]?.headers.get('idempotency-key')).toMatch(UUID_V4_RE);

    const forcedKill = await invoke([
      'kill',
      RUN_ID,
      '--force',
      '--reason',
      'emergency stop',
      '--idempotency-key',
      'kill-key-2',
      '--json',
    ]);
    expect(forcedKill.exitCode).toBe(0);
    expect(forcedKill.calls[0]).toMatchObject({
      method: 'POST',
      path: `/api/platform/v1/agents/runs/${RUN_ID}/live/kill`,
      body: { confirm: true, reason: 'emergency stop' },
    });
    expect(forcedKill.calls[0]?.headers.get('idempotency-key')).toBe('kill-key-2');

    const orders = await invoke([
      'orders',
      RUN_ID,
      '--limit',
      '50',
      '--cursor',
      'ord_c1',
      '--state',
      'working',
      '--receipts-state',
      'pending',
    ]);
    expect(orders.exitCode).toBe(0);
    expect(orders.calls[0]).toMatchObject({
      method: 'GET',
      path: `/api/platform/v1/agents/runs/${RUN_ID}/live/orders?limit=50&cursor=ord_c1&state=working&receiptsState=pending`,
    });

    const reconBody = {
      ok: true,
      data: {
        runId: RUN_ID,
        tradingState: 'stopping',
        liveCancelSummary: {
          total: 5,
          neverPlaced: 1,
          cancelRequested: 1,
          venueConfirmed: 2,
          filled: 0,
          unresolved: 1,
        },
        positionsLeftOpen: [
          {
            venue: TEST_VENUE,
            marketId: 'mkt-1',
            outcomeId: 'yes',
            sizeMicros: 1_000_000,
            avgCostMicros: 500_000,
          },
        ],
        positionsFinal: false,
      },
    };
    const reconHuman = await invoke(['reconciliation', RUN_ID], { responseBody: reconBody });
    expect(reconHuman.exitCode).toBe(0);
    expect(reconHuman.calls[0]).toMatchObject({
      method: 'GET',
      path: `/api/platform/v1/agents/runs/${RUN_ID}/live/reconciliation`,
    });
    expect(reconHuman.stdout).toContain('Live cancellations:');
    expect(reconHuman.stdout).toContain('some orders may still be open');
    expect(reconHuman.stdout).toContain('mkt-1');

    const reconJson = await invoke(['reconciliation', RUN_ID, '--json'], {
      responseBody: reconBody,
      withParentJson: true,
    });
    expect(reconJson.exitCode).toBe(0);
    expect(JSON.parse(reconJson.stdout)).toEqual(reconBody);
  });
});

describe('fail-closed validation, per-invocation idempotency keys, and secret redaction', () => {
  it.each(['', ' ', '..', '../run', 'a/b', 'a\\b', 'id?x=1', 'id#frag', 'id%2f1', 'id\n1', 'id\0'])(
    'rejects invalid path ID %j before HTTP on path-parameter commands',
    async (badId) => {
      for (const args of [
        ['bindings', 'get', badId],
        ['bindings', 'revoke', badId, '--confirm'],
        ['status', badId],
        ['update-caps', badId, '--max-order-usd', '10', '--confirm'],
        ['halt', badId],
        ['kill', badId],
        ['orders', badId],
        ['reconciliation', badId],
        [
          'start',
          badId,
          '--revision',
          '1',
          '--readiness-id',
          READINESS_ID,
          '--bindings',
          BINDING_A,
          ...FULL_CAPS_FLAGS,
          '--confirm',
        ],
      ]) {
        const res = await invoke(args);
        expect({ args, exitCode: res.exitCode, calls: res.calls }).toEqual({
          args,
          exitCode: 2,
          calls: [],
        });
      }
    },
  );

  it('generates distinct per-invocation UUID keys when omitted and forwards explicit --idempotency-key unchanged', async () => {
    const firstLimit = await invoke(['limits', '--max-order-usd', '10', '--confirm']);
    const secondLimit = await invoke(['limits', '--max-order-usd', '10', '--confirm']);
    const limitKey1 = firstLimit.calls[0]?.headers.get('idempotency-key');
    const limitKey2 = secondLimit.calls[0]?.headers.get('idempotency-key');
    expect(limitKey1).toMatch(UUID_V4_RE);
    expect(limitKey2).toMatch(UUID_V4_RE);
    expect(limitKey1).not.toBe(limitKey2);

    const firstKill = await invoke(['kill', RUN_ID, '--reason', 'same']);
    const secondKill = await invoke(['kill', RUN_ID, '--reason', 'same']);
    const killKey1 = firstKill.calls[0]?.headers.get('idempotency-key');
    const killKey2 = secondKill.calls[0]?.headers.get('idempotency-key');
    expect(killKey1).toMatch(UUID_V4_RE);
    expect(killKey2).toMatch(UUID_V4_RE);
    expect(killKey1).not.toBe(killKey2);

    const injected = await invoke(['kill', RUN_ID], {
      generateIdempotencyKey: () => 'injected-idem-key-42',
    });
    expect(injected.exitCode).toBe(0);
    expect(injected.calls[0]?.headers.get('idempotency-key')).toBe('injected-idem-key-42');

    const retry1 = await invoke([
      'limits',
      '--max-order-usd',
      '10',
      '--confirm',
      '--idempotency-key',
      'retry-key-9',
    ]);
    const retry2 = await invoke([
      'limits',
      '--max-order-usd',
      '10',
      '--confirm',
      '--idempotency-key',
      'retry-key-9',
    ]);
    expect(retry1.calls[0]?.headers.get('idempotency-key')).toBe('retry-key-9');
    expect(retry2.calls[0]?.headers.get('idempotency-key')).toBe('retry-key-9');

    for (const badKey of ['', ' ', 'bad,key', 'null', 'undefined', 'k'.repeat(201)]) {
      const res = await invoke(['kill', RUN_ID, '--idempotency-key', badKey]);
      expect(res.exitCode).toBe(2);
      expect(res.calls).toHaveLength(0);
    }
  });

  it('rejects missing API key, cap inversions, invalid leg policies, and bad order filters', async () => {
    const noKey = await invoke(['eligibility'], { apiKey: undefined });
    expect(noKey.exitCode).toBe(2);
    expect(noKey.calls).toHaveLength(0);

    const inverted = await invoke([
      'limits',
      '--max-order-usd',
      '150',
      '--max-daily-spend-usd',
      '100',
      '--confirm',
    ]);
    expect(inverted.exitCode).toBe(2);
    expect(inverted.calls).toHaveLength(0);

    const badOrderState = await invoke(['orders', RUN_ID, '--state', 'bogus']);
    expect(badOrderState.exitCode).toBe(2);
    expect(badOrderState.calls).toHaveLength(0);

    const badReceipts = await invoke(['orders', RUN_ID, '--receipts-state', 'bogus']);
    expect(badReceipts.exitCode).toBe(2);
    expect(badReceipts.calls).toHaveLength(0);

    const badRelayUrl = await invoke([
      'relays',
      'register',
      '--name',
      'Insecure',
      '--base-url',
      'http://relay.example.test',
      '--key-id',
      'k1',
      '--public-key',
      RELAY_PUBKEY,
      '--confirm',
    ]);
    expect(badRelayUrl.exitCode).toBe(2);
    expect(badRelayUrl.calls).toHaveLength(0);
  });

  it('redacts secrets across success, HTTP error, and transport failure in text and --json modes', async () => {
    const leakedSecret = 'pfy_live_supersecretvalue123456';
    const leakedBearer = 'Bearer secret_jwt_value_xyz';
    const leakyResponse = {
      ok: false,
      error: {
        code: 'LIVE_BINDING_NOT_VERIFIED',
        message: `Upstream failed with ${leakedSecret} and ${leakedBearer}`,
        privateKey: 'raw-private-key-material',
        termsHash: TERMS_HASH,
      },
    };
    for (const flags of [[], ['--json']]) {
      const httpErr = await invoke(['eligibility', ...flags], {
        apiKey: leakedSecret,
        status: 409,
        responseBody: leakyResponse,
      });
      expect(httpErr.exitCode).toBe(1);
      const combined = httpErr.stdout + httpErr.stderr;
      expect(combined).not.toContain(leakedSecret);
      expect(combined).not.toContain('secret_jwt_value_xyz');
      expect(combined).not.toContain('raw-private-key-material');
      expect(combined).toContain('[redacted]');
    }

    const transportErr = await invoke(['kill', RUN_ID], {
      apiKey: leakedSecret,
      throwError: new Error(`socket failed for ${leakedSecret}`),
    });
    expect(transportErr.exitCode).toBe(1);
    expect(transportErr.stderr).toContain('Outcome unconfirmed');
    expect(transportErr.stderr).toContain('--idempotency-key');
    expect(transportErr.stderr).not.toContain(leakedSecret);
  });

  it('redacts short caller-supplied --link-code values (fewer than 4 chars) in text, JSON, and transport errors', async () => {
    const shortCode = '123';
    const baseArgs = [
      'bindings',
      'create',
      '--lane',
      'delegated_wallet_relay',
      '--venue',
      TEST_VENUE,
      '--relay-id',
      RELAY_ID,
      '--link-code',
      shortCode,
      '--confirm',
    ];
    for (const flags of [[], ['--json']]) {
      const errRes = await invoke([...baseArgs, ...flags], {
        status: 400,
        responseBody: {
          ok: false,
          error: {
            code: 'INVALID_LINK_CODE',
            message: 'Invalid code 123',
            echoedNumber: 123,
          },
        },
      });
      expect(errRes.exitCode).toBe(1);
      const combined = errRes.stdout + errRes.stderr;
      expect(combined).not.toContain(shortCode);
      expect(combined).toContain('[redacted]');
    }

    const transportRes = await invoke(baseArgs, {
      throwError: new Error('Invalid code 123'),
    });
    expect(transportRes.exitCode).toBe(1);
    expect(transportRes.stdout + transportRes.stderr).not.toContain(shortCode);
    expect(transportRes.stderr).toContain('[redacted]');
  });
});

describe('production CLI entrypoint (predictefy agents live)', () => {
  async function invokeProductionCli(
    args: string[],
    options: { status?: number; responseBody?: unknown } = {},
  ) {
    const calls: Array<RecordedCall & { origin: string }> = [];
    let stdout = '';
    let stderr = '';
    const status = options.status ?? 200;
    const responseBody =
      options.responseBody !== undefined
        ? options.responseBody
        : { ok: true, data: { status: 'ok' } };
    const exitCode = await runCli(args, {
      env: {
        PREDICTEFY_API_KEY: 'pfy_test_secret_token_9999',
        PREDICTEFY_API_URL: 'https://api.example.test',
      },
      homedir: () => '/nonexistent-predictefy-home',
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
      fetch: async (input, init) => {
        const url = new URL(String(input));
        const headers = new Headers(init?.headers);
        const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        calls.push({
          origin: url.origin,
          method: init?.method ?? 'GET',
          path: url.pathname + url.search,
          headers,
          body,
        });
        return Response.json(responseBody, { status });
      },
    });
    return { exitCode, stdout, stderr, calls };
  }

  it('lists live under predictefy agents --help', async () => {
    const help = await invokeProductionCli(['agents', '--help']);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toMatch(/^  live\b/m);
  });

  it('live consent --help says where to get the terms version and hash', async () => {
    const help = await invokeProductionCli(['agents', 'live', 'consent', '--help']);
    expect(help.exitCode).toBe(0);
    expect(help.calls).toHaveLength(0);
    expect(help.stdout).toContain('predictefy agents live eligibility');
    expect(help.stdout).toContain('currentTermsVersion');
    expect(help.stdout).toContain('currentTermsHash');
  });

  it('reaches all 19 TA1L live operations through runCli(["agents", "live", ...])', async () => {
    const cases: Array<{ args: string[]; method: string; path: string }> = [
      {
        args: ['agents', 'live', 'eligibility'],
        method: 'GET',
        path: '/api/platform/v1/agents/live/eligibility',
      },
      {
        args: [
          'agents',
          'live',
          'consent',
          '--terms-version',
          '2026-12',
          '--terms-hash',
          TERMS_HASH,
          '--confirm',
        ],
        method: 'POST',
        path: '/api/platform/v1/agents/live/consents',
      },
      {
        args: ['agents', 'live', 'revoke-consent', '--confirm'],
        method: 'DELETE',
        path: '/api/platform/v1/agents/live/consents/current',
      },
      {
        args: ['agents', 'live', 'limits'],
        method: 'GET',
        path: '/api/platform/v1/agents/live/limits',
      },
      {
        args: ['agents', 'live', 'limits', '--max-order-usd', '15', '--confirm'],
        method: 'PATCH',
        path: '/api/platform/v1/agents/live/limits',
      },
      {
        args: ['agents', 'live', 'bindings', 'list', '--limit', '10'],
        method: 'GET',
        path: '/api/platform/v1/agents/live/bindings?limit=10',
      },
      {
        args: [
          'agents',
          'live',
          'bindings',
          'create',
          '--lane',
          'core_execution',
          '--venue',
          TEST_VENUE,
          '--credential-id',
          CRED_ID,
          '--confirm',
        ],
        method: 'POST',
        path: '/api/platform/v1/agents/live/bindings',
      },
      {
        args: ['agents', 'live', 'bindings', 'get', BINDING_A],
        method: 'GET',
        path: `/api/platform/v1/agents/live/bindings/${BINDING_A}`,
      },
      {
        args: ['agents', 'live', 'bindings', 'revoke', BINDING_A, '--confirm'],
        method: 'DELETE',
        path: `/api/platform/v1/agents/live/bindings/${BINDING_A}`,
      },
      {
        args: ['agents', 'live', 'relays', 'list'],
        method: 'GET',
        path: '/api/platform/v1/agents/live/relays',
      },
      {
        args: [
          'agents',
          'live',
          'relays',
          'register',
          '--name',
          'Primary Relay',
          '--base-url',
          'https://relay.example.test',
          '--key-id',
          'key-1',
          '--public-key',
          RELAY_PUBKEY,
          '--confirm',
        ],
        method: 'POST',
        path: '/api/platform/v1/agents/live/relays',
      },
      {
        args: [
          'agents',
          'live',
          'readiness',
          STRATEGY_ID,
          '--revision',
          '4',
          '--bindings',
          BINDING_A,
          ...FULL_CAPS_FLAGS,
        ],
        method: 'POST',
        path: '/api/platform/v1/agents/live/readiness',
      },
      {
        args: [
          'agents',
          'live',
          'start',
          STRATEGY_ID,
          '--revision',
          '4',
          '--readiness-id',
          READINESS_ID,
          '--bindings',
          BINDING_A,
          ...FULL_CAPS_FLAGS,
          '--confirm',
        ],
        method: 'POST',
        path: `/api/platform/v1/agents/strategies/${STRATEGY_ID}/live/runs`,
      },
      {
        args: ['agents', 'live', 'status', RUN_ID],
        method: 'GET',
        path: `/api/platform/v1/agents/runs/${RUN_ID}/live`,
      },
      {
        args: ['agents', 'live', 'update-caps', RUN_ID, '--max-order-usd', '10', '--confirm'],
        method: 'PATCH',
        path: `/api/platform/v1/agents/runs/${RUN_ID}/live`,
      },
      {
        args: ['agents', 'live', 'halt', RUN_ID, '--reason', 'maintenance'],
        method: 'POST',
        path: `/api/platform/v1/agents/runs/${RUN_ID}/live/halt`,
      },
      {
        args: ['agents', 'live', 'kill', RUN_ID],
        method: 'POST',
        path: `/api/platform/v1/agents/runs/${RUN_ID}/live/kill`,
      },
      {
        args: ['agents', 'live', 'orders', RUN_ID, '--state', 'working'],
        method: 'GET',
        path: `/api/platform/v1/agents/runs/${RUN_ID}/live/orders?state=working`,
      },
      {
        args: ['agents', 'live', 'reconciliation', RUN_ID],
        method: 'GET',
        path: `/api/platform/v1/agents/runs/${RUN_ID}/live/reconciliation`,
      },
    ];

    expect(cases).toHaveLength(19);
    for (const entry of cases) {
      const res = await invokeProductionCli([...entry.args, '--json']);
      expect({ args: entry.args, exitCode: res.exitCode, stderr: res.stderr }).toEqual({
        args: entry.args,
        exitCode: 0,
        stderr: '',
      });
      expect(res.calls).toHaveLength(1);
      expect(res.calls[0]).toMatchObject({
        origin: 'https://api.example.test',
        method: entry.method,
        path: entry.path,
      });
      if (entry.path === '/api/platform/v1/agents/live/relays' && entry.method === 'POST') {
        expect(res.calls[0]?.body).toMatchObject({ baseUrl: 'https://relay.example.test' });
      }
      if (entry.path === '/api/platform/v1/agents/live/bindings' && entry.method === 'POST') {
        expect(res.calls[0]?.body).toMatchObject({ venue: TEST_VENUE });
      }
      if (entry.method === 'GET') {
        expect(res.calls[0]?.headers.has('idempotency-key')).toBe(false);
      } else {
        expect(res.calls[0]?.headers.get('idempotency-key')).toMatch(UUID_V4_RE);
      }
    }
  });

  it('redacts short --link-code 123 through the production CLI entrypoint', async () => {
    const res = await invokeProductionCli(
      [
        'agents',
        'live',
        'bindings',
        'create',
        '--lane',
        'delegated_wallet_relay',
        '--venue',
        TEST_VENUE,
        '--relay-id',
        RELAY_ID,
        '--link-code',
        '123',
        '--confirm',
      ],
      {
        status: 400,
        responseBody: {
          ok: false,
          error: { code: 'INVALID_LINK_CODE', message: 'Invalid code 123' },
        },
      },
    );
    expect(res.exitCode).toBe(1);
    expect(res.stdout + res.stderr).not.toContain('123');
    expect(res.stderr).toContain('[redacted]');
  });
});

describe('adversarial boundary tests on exported pure evaluators', () => {
  it('parseUsdToMicros handles null, sparse arrays, bad types, and extreme values fail-closed', () => {
    const sparse = new Array(3);
    sparse[1] = '10';
    for (const bad of [
      null,
      undefined,
      10,
      Number.MAX_VALUE,
      Number.POSITIVE_INFINITY,
      Number.NaN,
      '',
      ' ',
      '-1',
      '01',
      '1e6',
      '1000000000',
      '1.1234567',
      '10.',
      '.5',
      sparse,
      { value: '10' },
    ]) {
      expect(parseUsdToMicros(bad)).toBeNull();
    }
    expect(parseUsdToMicros('0')).toBe(0n);
    expect(parseUsdToMicros('0.000001')).toBe(1n);
    expect(parseUsdToMicros('25.5')).toBe(25_500_000n);
    expect(parseUsdToMicros('999999999.999999')).toBe(999_999_999_999_999n);
  });

  it('validatePathId and validateIdempotencyKey reject adversarial inputs fail-closed', () => {
    for (const bad of [null, undefined, 123, '', ' ', 'a/b', '../x', 'x\0y', 'x'.repeat(129)]) {
      expect(() => validatePathId(bad, 'id')).toThrow();
    }
    expect(validatePathId(RUN_ID, 'run id')).toBe(RUN_ID);

    for (const bad of [
      null,
      undefined,
      123,
      '',
      'bad key',
      'a,b',
      'null',
      'UNDEFINED',
      'a'.repeat(201),
    ]) {
      expect(() => validateIdempotencyKey(bad)).toThrow();
    }
    expect(validateIdempotencyKey('valid-key_1.2')).toBe('valid-key_1.2');
  });

  it('resolveIdempotencyKey generates distinct UUIDs when omitted and rejects adversarial explicit inputs', () => {
    const k1 = resolveIdempotencyKey(undefined);
    const k2 = resolveIdempotencyKey(undefined);
    expect(k1).toMatch(UUID_V4_RE);
    expect(k2).toMatch(UUID_V4_RE);
    expect(k1).not.toBe(k2);
    expect(resolveIdempotencyKey('caller-retry-key')).toBe('caller-retry-key');
    expect(resolveIdempotencyKey(undefined, () => 'custom-gen-key')).toBe('custom-gen-key');
    for (const bad of [null, '', ' ', 'null', 'undefined', 'a,b', 42, 'k'.repeat(201)]) {
      expect(() => resolveIdempotencyKey(bad)).toThrow();
    }
    expect(() => resolveIdempotencyKey(undefined, () => 'bad key')).toThrow();
  });

  it('redactLiveText scrubs URL credentials, API keys, bearers, and short or regex-special extra secrets', () => {
    const out = redactLiveText(
      'https://user:pass@host.test/x?api_key=abc pfy_live_123456 Bearer tok_999 custom-secret-val',
      ['custom-secret-val'],
    );
    expect(out).not.toContain('pass');
    expect(out).not.toContain('pfy_live_123456');
    expect(out).not.toContain('tok_999');
    expect(out).not.toContain('custom-secret-val');
    expect(out).toContain('[redacted]');

    const shortOut = redactLiveText('Invalid code 123 with a+b and [redacted]', [
      '123',
      'a+b',
      'e',
    ]);
    expect(shortOut).not.toContain('123');
    expect(shortOut).not.toContain('a+b');
    expect(shortOut).toContain('[redacted]');
    expect(shortOut).not.toContain('[r[redacted]');
  });
});
