// `--idempotency-key`: a repeated preview must address the SAME stored order, and a bad key must
// be refused locally before anything reaches the execution service.
import { describe, expect, it } from '@jest/globals';
import {
  executionArtifactDigest,
  type ExecBuildOrderParams,
  type ExecDryRunBuild,
  type ExecutionDTO,
} from '@predictefy/sdk';
import { assertReplayMatches } from '../src/commands/trade-replay.js';
import { runCli } from '../src/index.js';
import { execVenue, harness, mockSdk, tradingHomes } from './helpers.js';

const tradingHome = tradingHomes();

/** The stored Hyperliquid order for market 1: asset = 100_000_000 + 10 * market + (YES ? 0 : 1). */
const GTC = { r: false, t: { limit: { tif: 'Gtc' } } };
const hyperliquidOrder = (isBuy: boolean, asset = 100_000_010, terms: object = GTC) => ({
  venue: 'hyperliquid',
  action: {
    type: 'order',
    orders: [{ a: asset, b: isBuy, p: '0.4', s: '10', ...terms }],
    grouping: 'na',
  },
});

async function setup(side = 'buy') {
  const sdk = mockSdk();
  const stored = {
    ...((await sdk.exec.fetchOrder()) as ExecutionDTO),
    unsigned: hyperliquidOrder(side === 'buy'),
  };
  sdk.exec.fetchOrder.mockClear();
  sdk.exec.buildOrder.mockImplementation(async () => stored);
  sdk.exec.fetchOrder.mockImplementation(async () => stored);
  return {
    exec: sdk.exec,
    ...harness(sdk.client, {
      env: {
        PREDICTEFY_HOME: tradingHome(),
        PREDICTEFY_API_KEY: 'pk_test',
        PREDICTEFY_EXEC_BASE_URL: 'https://exec.example.com',
        PREDICTEFY_EVM_PRIVATE_KEY:
          '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
      },
      makeHyperliquidSigner: () =>
        Object.assign(async () => ({ signature: '0xsig' }), {
          owner: '0xabc',
          signTypedData: async () => '0xsig',
        }),
    }),
  };
}

const preview = (side: string, ...extra: string[]): string[] => [
  ...['trade', side, '1', 'yes', '10', '--venue', 'hyperliquid', '--price', '0.4'],
  ...extra,
];

describe.each(['buy', 'sell'])('trade %s --idempotency-key', (side) => {
  it('sends the same trimmed key when retrying with --idem', async () => {
    const { exec, deps } = await setup(side);
    for (const flag of ['--idempotency-key', '--idem']) {
      expect(await runCli(preview(side, flag, ' bet-1 '), deps)).toBe(0);
    }
    expect(exec.buildOrder).toHaveBeenCalledTimes(2);
    for (const [params] of exec.buildOrder.mock.calls) {
      expect(params).toMatchObject({ idempotencyKey: 'bet-1' });
    }
  });

  it.each([
    { flags: ['--idem', ' '] },
    { flags: ['--idem', 'bet-1', '--idempotency-key', 'bet-2'] },
  ])('rejects invalid keys before any request with $flags', async ({ flags }) => {
    const { exec, deps } = await setup(side);
    expect(await runCli(preview(side, ...flags), deps)).toBe(2);
    expect(exec.execListVenues).not.toHaveBeenCalled();
    expect(exec.buildOrder).not.toHaveBeenCalled();
  });

  it('checks the stored side before offering a submit with --idem', async () => {
    const { exec, deps, stderr } = await setup(side === 'buy' ? 'sell' : 'buy');
    expect(await runCli(preview(side, '--idem=bet-1'), deps)).toBe(1);
    expect(stderr.join('')).toContain('REFUSED: this --idempotency-key belongs to');
    expect(exec.submitOrder).not.toHaveBeenCalled();
  });

  it.each(['', '   ', 'undefined', 'null'])('refuses the key %j as a usage error', async (key) => {
    const { exec, deps, stderr } = await setup(side);
    expect(await runCli(preview(side, '--idempotency-key', key), deps)).toBe(2);
    expect(stderr.join('')).toContain('--idempotency-key');
    expect(exec.execListVenues).not.toHaveBeenCalled();
    expect(exec.buildOrder).not.toHaveBeenCalled();
  });

  it('sends no key when the flag is absent', async () => {
    const { exec, deps } = await setup(side);
    expect(await runCli(preview(side), deps)).toBe(0);
    expect(exec.buildOrder.mock.calls[0]![0]).not.toHaveProperty('idempotencyKey');
  });

  it('reports an order that this key already submitted instead of offering a submit', async () => {
    const { exec, deps, stdout } = await setup(side);
    const stored = (await exec.fetchOrder()) as ExecutionDTO;
    exec.buildOrder.mockImplementation(async () => ({ ...stored, status: 'acked' }));
    expect(await runCli(preview(side, '--idempotency-key', 'bet-1'), deps)).toBe(0);
    const output = stdout.join('');
    expect(output).toContain('already belongs to execution exec-1 (status: acked)');
    expect(output).toContain('trade status exec-1');
    expect(output).not.toContain('trade submit');
  });

  it.each([
    '$(id)',
    '`id`',
    'exec-1; rm -rf /',
    'exec-1\nrm -rf /',
    'exec-1\u001b[2K',
    '--refresh',
  ])(
    'omits copyable shell commands when the server returns unsafe executionId %j',
    async (unsafeId) => {
      for (const status of ['acked', 'built']) {
        const { exec, deps, stdout } = await setup(side);
        const stored = (await exec.fetchOrder()) as ExecutionDTO;
        exec.buildOrder.mockImplementation(async () => ({
          ...stored,
          executionId: unsafeId,
          status,
        }));
        expect(await runCli(preview(side, '--idempotency-key', 'bet-1'), deps)).toBe(0);
        const output = stdout.join('');
        expect(output).not.toContain('predictefy trade status');
        expect(output).not.toContain('predictefy trade submit');
        expect(output).toContain(
          status === 'built'
            ? 'Copyable submit command omitted'
            : 'Copyable status command omitted',
        );
      }
    },
  );
});

it.each(['idempotencyKey=x', 'clientOrderId=bet-1', ' clientOrderId =bet-1', 'clientOrderId=7'])(
  '--field %s cannot set the key',
  async (field) => {
    const { exec, deps, stderr } = await setup();
    expect(await runCli(preview('buy', '--field', field), deps)).toBe(2);
    expect(stderr.join('')).toContain('use --idempotency-key');
    expect(exec.buildOrder).not.toHaveBeenCalled();
  },
);

describe('hyperliquid replay validation boundaries', () => {
  it('rejects fractional marketId 1.1 YES instead of colliding with 1 NO (100000011)', async () => {
    const { exec, deps, stdout, stderr } = await setup('buy');
    const stored = (await exec.fetchOrder()) as ExecutionDTO;
    exec.buildOrder.mockImplementation(async () => ({
      ...stored,
      unsigned: hyperliquidOrder(true, 100_000_011),
    }));
    const args = [
      'trade',
      'buy',
      '1.1',
      'yes',
      '10',
      '--venue',
      'hyperliquid',
      '--price',
      '0.4',
      '--idempotency-key',
      'bet-1',
    ];
    expect(await runCli(args, deps)).toBe(2);
    expect(stderr.join('')).toContain('non-negative base-10 integer');
    expect(stdout.join('')).toBe('');
    expect(exec.buildOrder).not.toHaveBeenCalled();
  });

  it.each([
    '1.1',
    '1.0',
    ' 1',
    '1 ',
    '-1',
    '+1',
    '0x1',
    '1e1',
    '',
    '9007199254740992',
    '900719925474099',
  ])('rejects non-safe-integer hyperliquid marketId %j with --idempotency-key', async (badId) => {
    const { exec, deps, stdout, stderr } = await setup('buy');
    const args = [
      'trade',
      'buy',
      badId,
      'yes',
      '10',
      '--venue',
      'hyperliquid',
      '--price',
      '0.4',
      '--idempotency-key',
      'bet-1',
    ];
    expect(await runCli(args, deps)).toBe(2);
    expect(stderr.join('')).toContain('hyperliquid marketId');
    expect(stdout.join('')).toBe('');
    expect(exec.buildOrder).not.toHaveBeenCalled();
  });

  it('accepts marketId 0 YES (asset 100000000) with --idempotency-key', async () => {
    const { exec, deps } = await setup('buy');
    const stored = (await exec.fetchOrder()) as ExecutionDTO;
    exec.buildOrder.mockImplementation(async () => ({
      ...stored,
      unsigned: hyperliquidOrder(true, 100_000_000),
    }));
    const args = [
      'trade',
      'buy',
      '0',
      'yes',
      '10',
      '--venue',
      'hyperliquid',
      '--price',
      '0.4',
      '--idempotency-key',
      'bet-0',
    ];
    expect(await runCli(args, deps)).toBe(0);
    expect(exec.buildOrder).toHaveBeenCalledWith(expect.objectContaining({ outcome: 0 }));
  });

  it('rejects --tif Alo --field tif=Ioc before replay validation or build', async () => {
    const { exec, deps, stdout, stderr } = await setup('buy');
    const stored = (await exec.fetchOrder()) as ExecutionDTO;
    exec.buildOrder.mockImplementation(async () => ({
      ...stored,
      unsigned: hyperliquidOrder(true, 100_000_010, { r: false, t: { limit: { tif: 'Ioc' } } }),
    }));
    expect(
      await runCli(
        preview('buy', '--tif', 'Alo', '--field', 'tif=Ioc', '--idempotency-key', 'bet-1'),
        deps,
      ),
    ).toBe(2);
    expect(stderr.join('')).toContain('--field cannot set tif');
    expect(stdout.join('')).toBe('');
    expect(exec.buildOrder).not.toHaveBeenCalled();
  });

  it.each([
    ['--field', 'tif=Ioc'],
    ['--tif', 'Alo', '--field', ' tif =Ioc'],
  ])('rejects %s on hyperliquid in favor of --tif', async (...extra) => {
    const { exec, deps, stderr } = await setup('buy');
    expect(await runCli(preview('buy', ...extra), deps)).toBe(2);
    expect(stderr.join('')).toContain('--field cannot set tif');
    expect(exec.buildOrder).not.toHaveBeenCalled();
  });
});

it.each(['--idempotency-key', '--idem'])(
  'trade submit forwards %s to submitOrder',
  async (flag) => {
    const { exec, deps } = await setup();
    const digest = executionArtifactDigest((await exec.fetchOrder()) as ExecutionDTO);
    const submit = ['trade', 'submit', 'exec-1', '--venue', 'hyperliquid', '--side', 'buy'];
    const confirm = ['--artifact-digest', digest, '--yes'];
    expect(await runCli([...submit, ...confirm, flag, 'bet-1:submit'], deps)).toBe(0);
    expect(exec.submitOrder).toHaveBeenCalledWith(
      expect.objectContaining({ executionId: 'exec-1', idempotencyKey: 'bet-1:submit' }),
    );
  },
);

describe('a key that belongs to a different order', () => {
  const keyed = (side: string, ...extra: string[]) =>
    preview(side, '--idempotency-key', 'bet-1', ...extra);

  it.each([
    ['buy', 'sell'],
    ['sell', 'buy'],
  ])('refuses the key of a %s on trade %s', async (storedSide, side) => {
    for (const status of ['built', 'acked']) {
      const { exec, deps, stdout, stderr } = await setup(storedSide);
      const stored = (await exec.fetchOrder()) as ExecutionDTO;
      exec.buildOrder.mockImplementation(async () => ({ ...stored, status }));
      expect(await runCli(keyed(side), deps)).toBe(1);
      expect(stderr.join('')).toContain('REFUSED: this --idempotency-key belongs to');
      expect(stdout.join('')).not.toContain('trade submit');
      expect(exec.submitOrder).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['another venue', { venue: 'polymarket' }],
    ['a cancel', { intent: 'cancel' }],
    ['another recorded side', { side: 'sell' }],
    ['another market', { unsigned: hyperliquidOrder(true, 100_000_020) }],
    ['the other outcome', { unsigned: hyperliquidOrder(true, 100_000_011) }],
    ['a null artifact', { unsigned: null }],
    ['a sparse order list', { unsigned: { action: { orders: new Array(1) } } }],
    ['an unreadable side', { unsigned: { action: { orders: [{ a: 100_000_010, b: 'true' }] } } }],
    ['an extreme asset', { unsigned: hyperliquidOrder(true, 1e308) }],
  ])('refuses a stored execution with %s', async (_label, change) => {
    const { exec, deps, stdout, stderr } = await setup();
    const stored = (await exec.fetchOrder()) as ExecutionDTO;
    exec.buildOrder.mockImplementation(async () => ({ ...stored, ...change }));
    expect(await runCli(keyed('buy'), deps)).toBe(1);
    expect(stderr.join('')).toContain('REFUSED');
    expect(stdout.join('')).not.toContain('trade submit');
  });

  const TRIGGER = { isMarket: true, triggerPx: '0.35', tpsl: 'sl' };
  const triggerField = (change: object = {}): string[] => [
    '--field',
    `trigger=${JSON.stringify({ triggerPx: 0.35, tpsl: 'sl', ...change })}`,
  ];
  const replayTerms = async (terms: object, typed: string[], status: string) => {
    const run = await setup();
    const stored = (await run.exec.fetchOrder()) as ExecutionDTO;
    const unsigned = hyperliquidOrder(true, undefined, terms);
    run.exec.buildOrder.mockImplementation(async () => ({ ...stored, unsigned, status }));
    return { ...run, code: await runCli(keyed('buy', ...typed), run.deps) };
  };

  it.each([
    ['an unrestricted order for a reduce-only request', GTC, ['--field', 'reduceOnly=true']],
    ['a reduce-only order for an unrestricted request', { ...GTC, r: true }, []],
    ['a Gtc order for a post-only request', GTC, ['--tif', 'Alo']],
    ['a post-only order for a default request', { r: false, t: { limit: { tif: 'Alo' } } }, []],
    ['a limit order for a trigger request', GTC, triggerField()],
    ['a trigger order for a limit request', { r: false, t: { trigger: TRIGGER } }, []],
    [
      'another trigger price',
      { r: false, t: { trigger: TRIGGER } },
      triggerField({ triggerPx: 0.3 }),
    ],
    ['another trigger kind', { r: false, t: { trigger: TRIGGER } }, triggerField({ tpsl: 'tp' })],
    ['a limit trigger', { r: false, t: { trigger: TRIGGER } }, triggerField({ isMarket: false })],
    ['a non-boolean reduceOnly request', GTC, ['--field', 'reduceOnly=yes']],
    ['an unreadable trigger request', GTC, ['--field', 'trigger=soon']],
    ['no recorded restrictions', {}, []],
    ['an unreadable reduce-only flag', { ...GTC, r: 'false' }, []],
    ['a null order type', { r: false, t: null }, []],
    ['a sparse order type', { r: false, t: new Array(1) }, []],
    ['an order type that is both', { r: false, t: { ...GTC.t, trigger: TRIGGER } }, []],
    [
      'an unreadable trigger price on both sides',
      { r: false, t: { trigger: { ...TRIGGER, triggerPx: 'NaN' } } },
      triggerField({ triggerPx: 'NaN' }),
    ],
  ])('refuses %s', async (_label, terms, typed) => {
    for (const status of ['built', 'acked']) {
      const { code, stdout, stderr } = await replayTerms(terms, typed, status);
      expect(code).toBe(1);
      expect(stderr.join('')).toContain('different reduceOnly, tif or trigger');
      expect(stdout.join('')).toBe('');
    }
  });

  it.each([
    ['reduce-only', { ...GTC, r: true }, ['--field', 'reduceOnly=true']],
    ['post-only', { r: false, t: { limit: { tif: 'Alo' } } }, ['--tif', 'Alo']],
    ['stop-loss', { r: false, t: { trigger: TRIGGER } }, triggerField()],
  ])('accepts a matching %s order', async (_label, terms, typed) => {
    expect((await replayTerms(terms, typed, 'built')).code).toBe(0);
  });

  // Two customers of one platform account share its keys, so the reference is part of the order.
  it.each([
    ['another customer', { endUserRef: 'bob' }, ['--field', 'endUserRef=alice']],
    ['no customer', { endUserRef: null }, ['--field', 'endUserRef=alice']],
    ['no recorded reference', {}, ['--field', 'endUserRef=alice']],
    ['a blank customer', { endUserRef: '' }, ['--field', 'endUserRef=alice']],
    ['a customer the request does not name', { endUserRef: 'bob' }, []],
  ])('refuses the execution of %s', async (_label, change, typed) => {
    for (const status of ['built', 'acked']) {
      const { exec, deps, stdout, stderr } = await setup();
      const stored = (await exec.fetchOrder()) as ExecutionDTO;
      exec.buildOrder.mockImplementation(async () => ({ ...stored, ...change, status }));
      expect(await runCli(keyed('buy', ...typed), deps)).toBe(1);
      expect(stderr.join('')).toContain('endUserRef');
      expect(stdout.join('')).toBe('');
    }
  });

  it.each([
    [{ endUserRef: 'alice' }, ['--field', 'endUserRef=alice']],
    [{ endUserRef: null }, []],
  ])('accepts a stored execution with the same customer %j', async (change, typed) => {
    const { exec, deps } = await setup();
    const stored = (await exec.fetchOrder()) as ExecutionDTO;
    exec.buildOrder.mockImplementation(async () => ({ ...stored, ...change }));
    expect(await runCli(keyed('buy', ...typed), deps)).toBe(0);
  });

  // Elsewhere the service resolves the market, so its free preview is what gets compared.
  const polymarket = async (stored: object, previewed: object | Error, status = 'built') => {
    const run = await setup();
    const base = { ...((await run.exec.fetchOrder()) as ExecutionDTO), venue: 'polymarket' };
    run.exec.execListVenues.mockImplementation(async () => [execVenue('polymarket')]);
    run.exec.buildOrder.mockImplementation(async (params) => {
      const { dryRun, idempotencyKey } = params as { dryRun?: true; idempotencyKey?: string };
      if (!dryRun) return { ...base, status, unsigned: { message: stored } };
      expect(idempotencyKey).toBeUndefined();
      if (previewed instanceof Error) throw previewed;
      return { dryRun, venue: 'polymarket', unsigned: { message: previewed } };
    });
    const args = keyed('buy').map((arg) => (arg === 'hyperliquid' ? 'polymarket' : arg));
    return { ...run, code: await runCli(args, run.deps) };
  };
  const YES = { tokenId: '111', side: 0, salt: '1' };

  it('accepts the same contract and side with a different salt', async () => {
    const { code, stdout } = await polymarket(YES, { ...YES, side: '0', salt: '2' });
    expect(code).toBe(0);
    expect(stdout.join('')).toContain('trade submit exec-1');
  });

  it('reads the order inside a deposit wallet message', async () => {
    expect((await polymarket({ contents: YES }, { contents: YES })).code).toBe(0);
    expect((await polymarket({ contents: YES }, { contents: { ...YES, side: 1 } })).code).toBe(1);
  });

  it.each([
    ['the other outcome token', { ...YES, tokenId: '222' }],
    ['the other side', { ...YES, side: 1 }],
  ])('refuses %s', async (_label, previewed) => {
    const { code, stdout } = await polymarket(YES, previewed);
    expect(code).toBe(1);
    expect(stdout.join('')).not.toContain('trade submit');
  });

  // Storing an order holds daily spend, so nothing may be stored that cannot be checked afterwards.
  it.each([
    ['fails', new Error('preview unavailable')],
    ['names no contract', { side: 0 }],
    ['names a blank contract', { tokenId: ' ', side: 0 }],
    ['names a market but no outcome', { marketId: '7', side: 0 }],
    ['names no side', { tokenId: '111' }],
    ['names an unreadable side', { tokenId: '111', side: Number.NaN }],
  ])('stores no order when the dry run %s', async (_label, previewed) => {
    for (const status of ['built', 'acked']) {
      const { code, exec, stdout, stderr } = await polymarket(YES, previewed, status);
      expect(code).toBe(1);
      expect(exec.buildOrder).toHaveBeenCalledTimes(1);
      expect(exec.buildOrder.mock.calls[0]![0]).toMatchObject({ dryRun: true });
      expect(exec.submitOrder).not.toHaveBeenCalled();
      expect(stdout.join('')).toBe('');
      expect(stderr.join('')).toContain('exec orders --status all --venue polymarket');
      if (previewed instanceof Error) expect(stderr.join('')).toContain('preview unavailable');
    }
  });

  it.each(['built', 'acked'])(
    'refuses a stored %s order that names no contract, even on the same side',
    async (status) => {
      const { code, stdout, stderr } = await polymarket({ side: 0 }, YES, status);
      expect(code).toBe(1);
      expect(stderr.join('')).toContain('could not be compared');
      expect(stdout.join('')).toBe('');
    },
  );
});

it('trade submit refuses a Hyperliquid order on the other side before signing', async () => {
  const { exec, deps, stderr } = await setup('buy');
  const digest = executionArtifactDigest((await exec.fetchOrder()) as ExecutionDTO);
  const submit = ['trade', 'submit', 'exec-1', '--venue', 'hyperliquid', '--side', 'sell'];
  expect(await runCli([...submit, '--artifact-digest', digest, '--yes'], deps)).toBe(1);
  expect(stderr.join('')).toContain('does not match --side');
  expect(exec.submitOrder).not.toHaveBeenCalled();
});

describe('replay identity', () => {
  const order = { venue: 'polymarket', isBuy: true } as ExecBuildOrderParams;
  const stored = (unsigned: unknown): ExecutionDTO =>
    ({
      executionId: 'exec-1',
      venue: 'polymarket',
      intent: 'order',
      status: 'built',
      unsigned,
    }) as ExecutionDTO;
  const compare = (storedUnsigned: unknown, previewed: unknown) => () =>
    assertReplayMatches(
      stored(storedUnsigned),
      order,
      { dryRun: true, venue: 'polymarket', unsigned: previewed } as ExecDryRunBuild,
      undefined,
    );

  it.each([
    ['the same side without a contract', { side: 0 }],
    ['a blank contract', { tokenId: '', side: 0 }],
    ['a contract without a side', { tokenId: '111' }],
    ['an order intent instead of a side', { marketId: 'm', outcomeId: 'o', intent: 'order' }],
    ['null', null],
    ['a sparse array', new Array(2)],
    ['an extreme side', { tokenId: '111', side: Number.POSITIVE_INFINITY }],
  ])('refuses two identical artifacts with %s', (_label, unsigned) => {
    expect(compare(unsigned, unsigned)).toThrow('could not be compared');
  });

  it.each([
    ['message', { message: { tokenId: '1', side: 0 } }, { message: { tokenId: '2', side: 0 } }],
    [
      'question',
      { message: { questionId: 'q', intent: '0' } },
      { message: { questionId: 'q', intent: '1' } },
    ],
    ['ticker', { ticker: 'A', side: 'bid' }, { ticker: 'A', side: 'ask' }],
    [
      'request body',
      { request: '/order', body: { symbol: 'S', side: 'buy', outcome: 'yes' } },
      { request: '/order', body: { symbol: 'S', side: 'buy', outcome: 'no' } },
    ],
    [
      'root, when the signed message names no side',
      { message: { marketHash: 'h' }, marketId: 'h', outcomeId: 'h#0', side: 'buy' },
      { message: { marketHash: 'h' }, marketId: 'h', outcomeId: 'h#1', side: 'buy' },
    ],
  ])('compares contract and side in the %s', (_label, first, second) => {
    expect(compare(first, first)).not.toThrow();
    expect(compare(first, second)).toThrow('different side, market or outcome');
  });
});

describe('Predict.fun dual-protocol (LEGACY + PREDICT) replay identity', () => {
  const POSITION_ID = '9876543210987654321098765432109876543210987654321098765432109876543210';
  const PREDICT_EXCHANGE = '0x00000000009b45227835cf7dFfe6385d4EE937CC';
  const predictUnsigned = (
    overrides: Record<string, unknown> = {},
    salt = '101',
    rootOverrides: Record<string, unknown> = {},
  ) => ({
    venue: 'predictfun',
    protocol: 'PREDICT',
    buildVersion: 2,
    marketId: 12345,
    exchangeAddress: PREDICT_EXCHANGE,
    timeInForce: 'GTD',
    isPostOnly: false,
    selfTradePrevention: 'CANCEL_MAKER',
    ...rootOverrides,
    message: {
      salt,
      maker: '0xabc',
      positionId: POSITION_ID,
      makerAmount: '4000000000000000000',
      takerAmount: '10000000000000000000',
      side: 0,
      expiration: 1_800_000_000,
      builder: `0x${'00'.repeat(32)}`,
      ...overrides,
    },
  });
  const legacyUnsigned = (tokenId = POSITION_ID, side: number | string = '0') => ({
    venue: 'predictfun',
    message: {
      salt: '202',
      maker: '0xabc',
      signer: '0xabc',
      tokenId,
      makerAmount: '4000000000000000000',
      takerAmount: '10000000000000000000',
      side,
      feeRateBps: '200',
      signatureType: '0',
    },
  });

  const runPredictfun = async (
    storedUnsigned: unknown,
    previewUnsigned: unknown,
    extra: string[] = [],
  ) => {
    const run = await setup();
    const base = { ...((await run.exec.fetchOrder()) as ExecutionDTO), venue: 'predictfun' };
    run.exec.execListVenues.mockImplementation(async () => [execVenue('predictfun')]);
    run.exec.buildOrder.mockImplementation(async (params) => {
      const { dryRun } = params as { dryRun?: true };
      if (!dryRun) return { ...base, unsigned: storedUnsigned };
      return { dryRun: true, venue: 'predictfun', unsigned: previewUnsigned };
    });
    const args = [
      'trade',
      'buy',
      '12345',
      'yes',
      '10',
      '--venue',
      'predictfun',
      '--price',
      '0.4',
      '--idempotency-key',
      'pf-1',
      ...extra,
    ];
    return { ...run, code: await runCli(args, run.deps) };
  };

  it('accepts a matching PREDICT order replay with positionId, matching controls, and a different salt', async () => {
    const { code, stdout, exec } = await runPredictfun(
      predictUnsigned({}, '101', { isPostOnly: true, selfTradePrevention: 'CANCEL_MAKER' }),
      predictUnsigned({}, '999', { isPostOnly: true, selfTradePrevention: 'CANCEL_MAKER' }),
      ['--field', 'isPostOnly=true', '--field', 'selfTradePrevention=CANCEL_MAKER'],
    );
    expect(code).toBe(0);
    expect(stdout.join('')).toContain('trade submit exec-1');
    expect(exec.buildOrder).toHaveBeenCalledTimes(2);
    expect(exec.buildOrder.mock.calls[1]![0]).toMatchObject({
      venue: 'predictfun',
      isPostOnly: true,
      selfTradePrevention: 'CANCEL_MAKER',
      idempotencyKey: 'pf-1',
    });

    const ioc = await runPredictfun(
      predictUnsigned({}, '101', {
        timeInForce: 'IOC',
        isPostOnly: undefined,
        selfTradePrevention: 'CANCEL_TAKER',
      }),
      predictUnsigned({}, '999', {
        timeInForce: 'IOC',
        isPostOnly: undefined,
        selfTradePrevention: 'CANCEL_TAKER',
      }),
      ['--field', 'selfTradePrevention=CANCEL_TAKER'],
    );
    expect(ioc.code).toBe(0);
    expect(ioc.stdout.join('')).toContain('trade submit exec-1');
  });

  it('refuses a PREDICT replay when isPostOnly, timeInForce, or selfTradePrevention differs', async () => {
    const postOnlyMismatch = await runPredictfun(
      predictUnsigned({}, '101', { isPostOnly: false, selfTradePrevention: 'CANCEL_MAKER' }),
      predictUnsigned({}, '999', { isPostOnly: true, selfTradePrevention: 'CANCEL_MAKER' }),
      ['--field', 'isPostOnly=true'],
    );
    expect(postOnlyMismatch.code).toBe(1);
    expect(postOnlyMismatch.stderr.join('')).toContain('isPostOnly');
    expect(postOnlyMismatch.stdout.join('')).toBe('');

    const postOnlyParamMismatch = await runPredictfun(
      predictUnsigned({}, '101', { isPostOnly: false, selfTradePrevention: 'CANCEL_MAKER' }),
      predictUnsigned({}, '999', { isPostOnly: false, selfTradePrevention: 'CANCEL_MAKER' }),
      ['--field', 'isPostOnly=true'],
    );
    expect(postOnlyParamMismatch.code).toBe(1);
    expect(postOnlyParamMismatch.stderr.join('')).toContain('isPostOnly');
    expect(postOnlyParamMismatch.stdout.join('')).toBe('');

    const postOnlyReverse = await runPredictfun(
      predictUnsigned({}, '101', { isPostOnly: true, selfTradePrevention: 'CANCEL_MAKER' }),
      predictUnsigned({}, '999', { isPostOnly: false, selfTradePrevention: 'CANCEL_MAKER' }),
    );
    expect(postOnlyReverse.code).toBe(1);
    expect(postOnlyReverse.stderr.join('')).toContain('isPostOnly');
    expect(postOnlyReverse.stdout.join('')).toBe('');

    const storedOmittedPostOnly = await runPredictfun(
      predictUnsigned({}, '101', { isPostOnly: undefined, selfTradePrevention: 'CANCEL_MAKER' }),
      predictUnsigned({}, '999', { isPostOnly: true, selfTradePrevention: 'CANCEL_MAKER' }),
      ['--field', 'isPostOnly=true'],
    );
    expect(storedOmittedPostOnly.code).toBe(1);
    expect(storedOmittedPostOnly.stderr.join('')).toContain('could not be compared');
    expect(storedOmittedPostOnly.stdout.join('')).toBe('');

    const stpMismatch = await runPredictfun(
      predictUnsigned({}, '101', { isPostOnly: false, selfTradePrevention: 'CANCEL_MAKER' }),
      predictUnsigned({}, '999', { isPostOnly: false, selfTradePrevention: 'CANCEL_TAKER' }),
      ['--field', 'selfTradePrevention=CANCEL_TAKER'],
    );
    expect(stpMismatch.code).toBe(1);
    expect(stpMismatch.stderr.join('')).toContain('selfTradePrevention');
    expect(stpMismatch.stdout.join('')).toBe('');

    const stpParamMismatch = await runPredictfun(
      predictUnsigned({}, '101', { isPostOnly: false, selfTradePrevention: 'CANCEL_MAKER' }),
      predictUnsigned({}, '999', { isPostOnly: false, selfTradePrevention: 'CANCEL_MAKER' }),
      ['--field', 'selfTradePrevention=CANCEL_BOTH'],
    );
    expect(stpParamMismatch.code).toBe(1);
    expect(stpParamMismatch.stderr.join('')).toContain('selfTradePrevention');
    expect(stpParamMismatch.stdout.join('')).toBe('');

    const tifMismatch = await runPredictfun(
      predictUnsigned({}, '101', {
        timeInForce: 'IOC',
        isPostOnly: undefined,
        selfTradePrevention: 'CANCEL_MAKER',
      }),
      predictUnsigned({}, '999', {
        timeInForce: 'GTD',
        isPostOnly: true,
        selfTradePrevention: 'CANCEL_MAKER',
      }),
      ['--field', 'isPostOnly=true'],
    );
    expect(tifMismatch.code).toBe(1);
    expect(tifMismatch.stderr.join('')).toContain('timeInForce');
    expect(tifMismatch.stdout.join('')).toBe('');
  });

  it('refuses a PREDICT replay when positionId or side differs', async () => {
    const otherPos = await runPredictfun(
      predictUnsigned({ positionId: POSITION_ID }),
      predictUnsigned({ positionId: `${POSITION_ID}9` }),
    );
    expect(otherPos.code).toBe(1);
    expect(otherPos.stderr.join('')).toContain('different side, market or outcome');

    const otherSide = await runPredictfun(
      predictUnsigned({ side: 0 }),
      predictUnsigned({ side: 1 }),
    );
    expect(otherSide.code).toBe(1);
    expect(otherSide.stderr.join('')).toContain('different side, market or outcome');
  });

  it.each([
    ['isPostOnly', {}, { isPostOnly: true }],
    ['isPostOnly', { isPostOnly: true }, {}],
    ['isFillOrKill', { isFillOrKill: true }, {}],
    ['strategy', { strategy: 'MARKET' }, {}],
  ])('refuses a LEGACY replay when %s differs', async (field, stored, preview) => {
    const base = { ...legacyUnsigned(), strategy: 'LIMIT' };
    const run = await runPredictfun({ ...base, ...stored }, { ...base, ...preview });
    expect(run.code).toBe(1);
    expect(run.stderr.join('')).toContain(field);
    expect(run.stdout.join('')).toBe('');
  });

  it('accepts a LEGACY replay with the same controls, reading an omitted one as false', async () => {
    const base = { ...legacyUnsigned(), strategy: 'LIMIT' };
    const run = await runPredictfun({ ...base, isPostOnly: false }, base);
    expect(run.code).toBe(0);
    expect(run.stdout.join('')).toContain('trade submit exec-1');
  });

  it.each([
    ['a null isPostOnly', { isPostOnly: null }],
    ['a text isFillOrKill', { isFillOrKill: 'true' }],
    ['a blank strategy', { strategy: ' ' }],
  ])('fails closed when the LEGACY dry run has %s', async (_label, bad) => {
    const run = await runPredictfun(legacyUnsigned(), { ...legacyUnsigned(), ...bad });
    expect(run.code).toBe(1);
    expect(run.exec.buildOrder).toHaveBeenCalledTimes(1);
    expect(run.stdout.join('')).toBe('');
  });

  it('refuses a cross-protocol LEGACY vs PREDICT replay even if raw numeric ids match', async () => {
    const migrated = await runPredictfun(legacyUnsigned(POSITION_ID, '0'), predictUnsigned());
    expect(migrated.code).toBe(1);
    expect(migrated.stderr.join('')).toContain('different side, market or outcome');
    expect(migrated.stdout.join('')).toBe('');
  });

  it.each([
    ['blank positionId', predictUnsigned({ positionId: '   ' })],
    ['null positionId', predictUnsigned({ positionId: null })],
    ['NaN positionId', predictUnsigned({ positionId: Number.NaN })],
    ['blank protocol', { ...predictUnsigned(), protocol: ' ' }],
    ['null protocol', { ...predictUnsigned(), protocol: null }],
    ['numeric protocol', { ...predictUnsigned(), protocol: 2 }],
    ['missing isPostOnly on GTD', predictUnsigned({}, '101', { isPostOnly: undefined })],
    ['non-boolean isPostOnly on GTD', predictUnsigned({}, '101', { isPostOnly: 'true' })],
    [
      'isPostOnly set on IOC',
      predictUnsigned({}, '101', { timeInForce: 'IOC', isPostOnly: false }),
    ],
    ['missing selfTradePrevention', predictUnsigned({}, '101', { selfTradePrevention: undefined })],
    ['unknown selfTradePrevention', predictUnsigned({}, '101', { selfTradePrevention: 'UNKNOWN' })],
    ['unknown timeInForce', predictUnsigned({}, '101', { timeInForce: 'GTC' })],
    ['sparse array message', { protocol: 'PREDICT', message: new Array(2) }],
  ])('fails closed when the PREDICT dry run has %s', async (_label, badPreview) => {
    const { code, exec, stdout, stderr } = await runPredictfun(predictUnsigned(), badPreview);
    expect(code).toBe(1);
    expect(exec.buildOrder).toHaveBeenCalledTimes(1);
    expect(stdout.join('')).toBe('');
    expect(stderr.join('')).toContain('REFUSED');
  });

  it('handles concurrent interleaved LEGACY and PREDICT previews without state bleed', async () => {
    const [legacyRun, predictRun] = await Promise.all([
      (async () => {
        const run = await setup();
        const base = {
          ...((await run.exec.fetchOrder()) as ExecutionDTO),
          executionId: 'exec-legacy',
          venue: 'predictfun',
        };
        run.exec.execListVenues.mockImplementation(async () => [execVenue('predictfun')]);
        run.exec.buildOrder.mockImplementation(async (params) => {
          await new Promise((resolve) => setTimeout(resolve, 15));
          const { dryRun } = params as { dryRun?: true };
          return dryRun
            ? { dryRun: true, venue: 'predictfun', unsigned: legacyUnsigned('555', '0') }
            : { ...base, unsigned: legacyUnsigned('555', '0') };
        });
        const code = await runCli(
          [
            'trade',
            'buy',
            '555',
            'yes',
            '10',
            '--venue',
            'predictfun',
            '--price',
            '0.4',
            '--idempotency-key',
            'pf-legacy',
          ],
          run.deps,
        );
        return { code, stdout: run.stdout.join('') };
      })(),
      (async () => {
        const run = await setup();
        const base = {
          ...((await run.exec.fetchOrder()) as ExecutionDTO),
          executionId: 'exec-predict',
          venue: 'predictfun',
        };
        run.exec.execListVenues.mockImplementation(async () => [execVenue('predictfun')]);
        run.exec.buildOrder.mockImplementation(async (params) => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          const { dryRun } = params as { dryRun?: true };
          return dryRun
            ? { dryRun: true, venue: 'predictfun', unsigned: predictUnsigned({}, '1') }
            : { ...base, unsigned: predictUnsigned({}, '2') };
        });
        const code = await runCli(
          [
            'trade',
            'buy',
            '12345',
            'yes',
            '10',
            '--venue',
            'predictfun',
            '--price',
            '0.4',
            '--idempotency-key',
            'pf-predict',
          ],
          run.deps,
        );
        return { code, stdout: run.stdout.join('') };
      })(),
    ]);

    expect(legacyRun.code).toBe(0);
    expect(legacyRun.stdout).toContain('trade submit exec-legacy');
    expect(predictRun.code).toBe(0);
    expect(predictRun.stdout).toContain('trade submit exec-predict');
    expect(predictRun.stdout).toContain(PREDICT_EXCHANGE);
  });
});
