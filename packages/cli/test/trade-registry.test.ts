// The multi-venue trade path. Venue support comes from the SERVER venue registry
// (GET /v1/exec/venues), and the local signing path is chosen by the venue the USER asked
// for — never by the shape of the artifact the server returned.
import { describe, expect, it, jest } from '@jest/globals';
import {
  executionArtifactDigest,
  makeHyperliquidSigner,
  Predictefy,
  type ClobTypedDataSigner,
  type ExecutionDTO,
} from '@predictefy/sdk';
import { runCli } from '../src/index.js';
import { execVenue, harness, mockSdk, tradingHomes } from './helpers.js';

const PRIVATE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const SMART_ACCOUNT = '0x1111111111111111111111111111111111111111';
const tradingHome = tradingHomes();

/** A local EVM signer: callable for Hyperliquid L1, signTypedData for EIP-712 CLOB. */
function signerFactory() {
  const signer = Object.assign(
    jest.fn(async () => ({ signed: true })),
    {
      owner: SMART_ACCOUNT,
      // XO requires a recoverable signature from the smart account's signing key.
      signTypedData: jest.fn<ClobTypedDataSigner['signTypedData']>((data) =>
        makeHyperliquidSigner({ privateKey: PRIVATE_KEY }).signTypedData(data),
      ),
    },
  );
  return { signer, factory: jest.fn(() => signer) };
}

function tradingEnv() {
  return {
    PREDICTEFY_HOME: tradingHome(),
    PREDICTEFY_API_KEY: 'pk_test',
    PREDICTEFY_EXEC_BASE_URL: 'https://exec.example.com',
    PREDICTEFY_EVM_PRIVATE_KEY: PRIVATE_KEY,
  };
}

/** A server-built XO order envelope, matching XO's pinned exchange domain and its deployed
 *  13-field struct exactly. The chain, exchange, field list, signer address, side and value
 *  routing must ALL line up or the SDK refuses before a signature exists — these tests run
 *  the REAL signClobOrder and signTypedData. */
const XO_ARTIFACT = {
  venue: 'xo',
  domain: {
    name: 'XO Market CLOB',
    version: '1',
    chainId: 3223,
    verifyingContract: '0x4bC5E872256D12E6017dfe466E04c867DC761B77',
  },
  types: {
    Order: [
      { name: 'salt', type: 'uint256' },
      { name: 'maker', type: 'address' },
      { name: 'signer', type: 'address' },
      { name: 'beneficiary', type: 'address' },
      { name: 'tokenId', type: 'uint256' },
      { name: 'makerAmount', type: 'uint256' },
      { name: 'takerAmount', type: 'uint256' },
      { name: 'expiration', type: 'uint256' },
      { name: 'nonce', type: 'uint128' },
      { name: 'identifier', type: 'bytes16' },
      { name: 'metadata', type: 'bytes32' },
      { name: 'side', type: 'uint8' },
      { name: 'signatureType', type: 'uint8' },
    ],
  },
  primaryType: 'Order',
  message: {
    salt: '123456789',
    maker: SMART_ACCOUNT,
    signer: SMART_ACCOUNT,
    beneficiary: '0x0000000000000000000000000000000000000000',
    tokenId: '987654321',
    makerAmount: '4200000',
    takerAmount: '10000000',
    expiration: '0',
    nonce: '0',
    identifier: `0x${'00'.repeat(16)}`,
    metadata: `0x${'00'.repeat(32)}`,
    side: 0,
    signatureType: 3,
  },
};

/** Build one exec.buildOrder reply carrying `unsigned`. */
function built(unsigned: unknown, venue = 'xo', overrides: Record<string, unknown> = {}) {
  return {
    executionId: 'exec-9',
    venue,
    intent: 'order',
    status: 'built',
    unsigned,
    submittedArtifact: null,
    venueRef: null,
    notionalUsd: 10,
    feeEstimate: null,
    error: null,
    ...overrides,
  } as ExecutionDTO;
}

function submitArgs(execution: ExecutionDTO, venue = execution.venue): string[] {
  return [
    'trade',
    'submit',
    execution.executionId,
    '--venue',
    venue,
    '--side',
    'buy',
    '--artifact-digest',
    executionArtifactDigest(execution),
    '--yes',
  ];
}

describe('registry-driven venue acceptance', () => {
  it('allows any venue the registry arms, not a hardcoded list', async () => {
    const { client, exec } = mockSdk();
    // XO is armed here and is NOT hyperliquid — the old CLI refused it outright.
    exec.execListVenues.mockImplementation(async () => [execVenue('xo')]);
    exec.buildOrder.mockImplementation(async () => built(XO_ARTIFACT));
    const { factory } = signerFactory();
    const { deps, stdout } = harness(client, {
      env: tradingEnv(),
      makeHyperliquidSigner: factory,
    });

    expect(
      await runCli(
        ['trade', 'buy', 'tok-1', 'yes', '10', '--venue', 'xo', '--price', '0.42'],
        deps,
      ),
    ).toBe(0);
    expect(exec.execListVenues).toHaveBeenCalled();
    expect(exec.buildOrder).toHaveBeenCalledWith(
      expect.objectContaining({ venue: 'xo', outcomeSide: 'YES', isBuy: true, price: 0.42 }),
    );
    expect(stdout.join('')).toContain('Nothing was signed or sent.');
  });

  it('refuses a venue the registry does not arm and names the ones it does', async () => {
    const { client, exec } = mockSdk();
    exec.execListVenues.mockImplementation(async () => [execVenue('hyperliquid'), execVenue('xo')]);
    const { deps, stderr } = harness(client, { env: tradingEnv() });

    expect(
      await runCli(
        ['trade', 'buy', '1', 'yes', '1', '--venue', 'smarkets', '--price', '0.5'],
        deps,
      ),
    ).toBe(1);
    expect(stderr.join('')).toContain('NOT_SUPPORTED');
    expect(stderr.join('')).toContain('does not arm smarkets');
    expect(stderr.join('')).toContain('hyperliquid, xo');
    expect(exec.buildOrder).not.toHaveBeenCalled();
  });

  it('refuses a verb the venue does not arm, even when the venue is armed', async () => {
    const { client, exec } = mockSdk();
    exec.execListVenues.mockImplementation(async () => [
      execVenue('hyperliquid', { cancel: false }),
    ]);
    const { deps, stderr } = harness(client, { env: tradingEnv() });

    expect(await runCli(['trade', 'cancel', 'exec-1', '--venue', 'hyperliquid'], deps)).toBe(1);
    expect(stderr.join('')).toContain('does not arm cancel for hyperliquid');
    expect(exec.cancelOrder).not.toHaveBeenCalled();
  });

  it('allows preview with build alone but requires submit arming for confirmation', async () => {
    const { client, exec } = mockSdk();
    exec.execListVenues.mockImplementation(async () => [execVenue('xo', { submit: false })]);
    const execution = built(XO_ARTIFACT);
    exec.buildOrder.mockImplementation(async () => execution);
    exec.fetchOrder.mockImplementation(async () => execution);
    const { deps, stderr } = harness(client, { env: tradingEnv() });

    expect(
      await runCli(['trade', 'buy', 'tok-1', 'yes', '1', '--venue', 'xo', '--price', '0.5'], deps),
    ).toBe(0);
    expect(await runCli(submitArgs(execution), deps)).toBe(1);
    expect(stderr.join('')).toContain('does not arm submit for xo');
    expect(exec.buildOrder).toHaveBeenCalledTimes(1);
    expect(exec.fetchOrder).not.toHaveBeenCalled();
  });
});

// Each venue's builder allowlists its own body keys and rejects the whole order on an extra one.
describe('venue order body', () => {
  /** Credential kinds as GET /v1/exec/venues publishes them (execution venue-requirements.ts). */
  const requirements = (...kinds: string[]) => ({ credentials: kinds.map((kind) => ({ kind })) });
  const WALLET = requirements('wallet_signer', 'venue_api_key');

  async function buildFor(
    venue: string,
    id: string,
    side: string,
    needs: unknown = WALLET,
    ...extra: string[]
  ) {
    const { client, exec } = mockSdk();
    exec.execListVenues.mockImplementation(async () => [execVenue(venue, { requirements: needs })]);
    exec.buildOrder.mockImplementation(async () => built({ tokenId: '1', side: 0 }, venue));
    const { deps, stderr } = harness(client, {
      env: tradingEnv(),
      makeHyperliquidSigner: signerFactory().factory,
    });
    const code = await runCli(
      ['trade', 'buy', id, side, '10', '--venue', venue, '--price', '0.4', ...extra],
      deps,
    );
    return { code, exec, stderr: stderr.join('') };
  }

  const common = { isBuy: true, price: 0.4, size: 10 };

  it.each([
    ['kalshi', requirements('venue_api_key', 'venue_api_secret')],
    ['kalshi', requirements()], // caller-signed deployments advertise no body credential
    ['gemini', requirements('venue_api_key', 'venue_api_secret')],
  ])('omits owner for %s, whose builder rejects it (%j)', async (venue, needs) => {
    const { code, exec } = await buildFor(venue, 'mkt-1', 'no', needs);
    expect(code).toBe(0);
    // toStrictEqual also fails on a key sent as undefined.
    expect(exec.buildOrder.mock.calls[0]?.[0]).toStrictEqual({
      venue,
      outcome: 'mkt-1',
      outcomeSide: 'NO',
      ...common,
    });
  });

  // The dry run that checks a reused key must carry the same venue body as the stored build.
  it.each([
    ['kalshi', 'mkt-1', requirements('venue_api_key'), { outcomeSide: 'YES' }],
    ['myriad', 'myriad:ob:56:2382:0', WALLET, { owner: SMART_ACCOUNT }],
  ])('keeps the %s body with --idempotency-key', async (venue, id, needs, extra) => {
    const { code, exec } = await buildFor(venue, id, 'yes', needs, '--idempotency-key', 'bet-1');
    expect(code).toBe(0);
    const body = { venue, outcome: id, ...common, ...extra };
    expect(exec.buildOrder.mock.calls.map(([params]) => params)).toEqual([
      { ...body, dryRun: true },
      { ...body, idempotencyKey: 'bet-1' },
    ]);
  });

  it.each([
    ['myriad:ob:56:2382:0', 'yes'],
    ['myriad:ob:56:2382:1', 'no'],
  ])('omits outcomeSide for myriad, whose id %s already means %s', async (id, side) => {
    const { code, exec } = await buildFor('myriad', id, side);
    expect(code).toBe(0);
    expect(exec.buildOrder.mock.calls[0]?.[0]).toStrictEqual({
      venue: 'myriad',
      outcome: id,
      owner: SMART_ACCOUNT,
      ...common,
    });
  });

  // Without outcomeSide on the wire the server cannot see the contradiction, so it would build
  // the opposite side from the one the user typed.
  it.each([
    ['myriad:ob:56:2382:0', 'no'],
    ['myriad:ob:56:2382:1', 'yes'],
    ['myriad:ob:56:2382', 'yes'],
    ['myriad:ob:56:0', 'yes'],
    ['myriad:ob:56:2382:2', 'no'],
  ])('refuses myriad id %s with side %s before any network call', async (id, side) => {
    const { code, exec, stderr } = await buildFor('myriad', id, side);
    expect(code).toBe(2);
    expect(stderr).toContain('0 is YES and 1 is NO');
    expect(exec.execListVenues).not.toHaveBeenCalled();
    expect(exec.buildOrder).not.toHaveBeenCalled();
  });

  // The registry is an external response: a malformed row proves nothing, so `owner` stays.
  it.each([
    [{}],
    ['bad'],
    [{ credentials: null }],
    [{ credentials: 'venue_api_key' }],
    [{ credentials: {} }],
    [{ credentials: [null] }],
    [{ credentials: ['venue_api_key'] }],
    [{ credentials: [{}] }],
    [{ credentials: [{ kind: 1 }] }],
    [requirements('')],
    [requirements('   ')],
    [requirements('bogus')],
    [requirements('WALLET_SIGNER')],
    [requirements('venue_api_key', 'bogus')],
    [{ credentials: new Array(1) }],
    [{ credentials: [null, { kind: 'venue_api_key' }] }],
    [{ credentials: [null, { kind: 'wallet_signer' }] }],
  ])('keeps owner and does not throw on malformed requirements %j', async (needs) => {
    const { code, exec, stderr } = await buildFor('xo', 'mkt-1', 'yes', needs);
    expect({ code, stderr }).toMatchObject({ code: 0 });
    expect(exec.buildOrder.mock.calls[0]?.[0]).toMatchObject({ owner: SMART_ACCOUNT });
  });

  it('keeps owner when the registry records no requirements', async () => {
    const { exec } = await buildFor('xo', 'mkt-1', 'yes', null);
    expect(exec.buildOrder.mock.calls[0]?.[0]).toMatchObject({ owner: SMART_ACCOUNT });
  });

  it('sends the PRED Safe as owner and the local EOA as signer', async () => {
    const safe = `0x${'22'.repeat(20)}`;
    const { code, exec } = await buildFor('pred', '42', 'yes', WALLET, '--owner', safe);
    expect(code).toBe(0);
    expect(exec.buildOrder.mock.calls[0]?.[0]).toStrictEqual({
      venue: 'pred',
      outcome: 42,
      outcomeSide: 'YES',
      owner: safe,
      signer: SMART_ACCOUNT,
      ...common,
    });
  });

  it.each([
    'polymarket',
    'limitless',
    'hyperliquid',
    'xo',
    'opinion',
    'predictfun',
    'predictstreet',
  ])('keeps owner and outcomeSide for %s', async (venue) => {
    const { code, exec } = await buildFor(venue, '42', 'yes');
    expect(code).toBe(0);
    expect(exec.buildOrder.mock.calls[0]?.[0]).toStrictEqual({
      venue,
      outcome: 42,
      outcomeSide: 'YES',
      owner: SMART_ACCOUNT,
      ...common,
    });
  });
});

describe('build warnings', () => {
  const shortfall = 'Spot USDC leaves a 4.2 USDC shortfall against this order.';
  const previewArgs = ['trade', 'buy', 'tok-1', 'yes', '10', '--venue', 'xo', '--price', '0.42'];

  async function run(args: string[], warnings: unknown) {
    const { client, exec } = mockSdk();
    exec.execListVenues.mockImplementation(async () => [execVenue('xo')]);
    const execution = built(XO_ARTIFACT, 'xo', { warnings });
    exec.buildOrder.mockImplementation(async () => execution);
    exec.fetchOrder.mockImplementation(async () => execution);
    const raw = JSON.stringify({ success: true, data: built(XO_ARTIFACT), warnings });
    const { deps, stdout, stderr } = harness(client, {
      env: tradingEnv(),
      makeHyperliquidSigner: signerFactory().factory,
      takeEnvelope: () => raw,
    });
    expect(await runCli(args, deps)).toBe(0);
    return { out: stdout.join(''), err: stderr.join(''), raw };
  }

  it('lists every warning before the --yes confirmation line', async () => {
    const { out } = await run(previewArgs, [
      shortfall,
      { code: 'GEO', message: 'Hosted relay blocked' },
      { detail: 'unrecognized shape' },
      null,
    ]);
    expect(out).toContain(
      `Warnings:\n  - ${shortfall}\n  - GEO: Hosted relay blocked\n` +
        '  - {"detail":"unrecognized shape"}\n  - null\n',
    );
    expect(out.indexOf('Warnings:')).toBeLessThan(out.indexOf('Confirm this exact artifact with:'));
  });

  it('lists warnings before signing when the reloaded execution carries them', async () => {
    const { out } = await run(submitArgs(built(XO_ARTIFACT)), [shortfall]);
    expect(out).toContain(`Warnings:\n  - ${shortfall}\n`);
    expect(out.indexOf('Warnings:')).toBeLessThan(out.indexOf('Signing and submitting'));
  });

  it('shows warnings on stderr under --json and leaves stdout as the raw envelope', async () => {
    const { out, err, raw } = await run([...previewArgs, '--json'], [shortfall]);
    expect(out.trimEnd()).toBe(raw);
    expect(err).toContain(`Warnings:\n  - ${shortfall}\n`);
  });

  it('strips terminal control characters so a warning cannot rewrite the confirmation', async () => {
    const { out } = await run(previewArgs, ['low\u001b[2K\r\nfunds\u202e']);
    expect(out).toContain('  - low [2K funds\n');
  });

  it.each([
    [{ message: '', detail: 'Insufficient funds' }, '{"message":"","detail":"Insufficient funds"}'],
    [{ code: 'GEO', message: ' \u202e\n' }, '{"code":"GEO","message":"  \\n"}'],
    [{ message: '', detail: 'a\u009b2Kb' }, '{"message":"","detail":"a 2Kb"}'],
    [{ code: ' ', message: 'Low funds' }, 'Low funds'],
  ])('prints readable text for the malformed warning %j', async (warning, line) => {
    const { out } = await run(previewArgs, [warning]);
    expect(out).toContain(`Warnings:\n  - ${line}\n`);
  });

  it('skips entries with no content without leaving an empty bullet', async () => {
    const { out } = await run(previewArgs, ['', ' \u200b', {}, [], shortfall]);
    expect(out).toContain(`Warnings:\n  - ${shortfall}\nNothing was signed`);
  });

  it('prints the envelope warnings the real SDK client returns from a build', async () => {
    const fetch: typeof globalThis.fetch = async (input) =>
      new Response(
        JSON.stringify(
          new URL(String(input)).pathname === '/v1/exec/venues'
            ? { success: true, data: [execVenue('xo')] }
            : { success: true, data: built(XO_ARTIFACT), warnings: [shortfall] },
        ),
        { headers: { 'content-type': 'application/json' } },
      );
    const sdk = new Predictefy({ fetch, execBaseUrl: 'https://exec.example.com' });
    const { deps, stdout } = harness(sdk, {
      env: tradingEnv(),
      makeHyperliquidSigner: signerFactory().factory,
    });
    expect(await runCli(previewArgs, deps)).toBe(0);
    expect(stdout.join('')).toContain(`Warnings:\n  - ${shortfall}\n`);
  });

  it.each([[undefined], [[]], [['', {}]]])(
    'prints no Warnings section for %p',
    async (warnings) => {
      expect((await run(previewArgs, warnings)).out).not.toContain('Warnings:');
    },
  );
});

describe('build -> sign -> submit', () => {
  it('signs a Hyperliquid L1 artifact with the native signer and submits it', async () => {
    const { client, exec } = mockSdk();
    const execution = (await exec.fetchOrder()) as ExecutionDTO;
    const { signer, factory } = signerFactory();
    const { deps } = harness(client, {
      env: tradingEnv(),
      makeHyperliquidSigner: factory,
    });

    expect(await runCli(submitArgs(execution, 'hyperliquid'), deps)).toBe(0);

    expect(factory).toHaveBeenCalledWith({ privateKey: PRIVATE_KEY });
    // The native path signs the whole artifact; the CLOB path is untouched.
    expect(signer).toHaveBeenCalledWith(
      expect.objectContaining({ venue: 'hyperliquid', nonce: 1 }),
    );
    expect(signer.signTypedData).not.toHaveBeenCalled();
    expect(exec.submitOrder).toHaveBeenCalledWith({
      venue: 'hyperliquid',
      executionId: 'exec-1',
      signed: true,
    });
  });

  it('signs a CLOB artifact through signTypedData and submits signature + owner', async () => {
    const { client, exec } = mockSdk();
    exec.execListVenues.mockImplementation(async () => [execVenue('xo')]);
    const execution = built(XO_ARTIFACT);
    exec.fetchOrder.mockImplementation(async () => execution);
    const { signer, factory } = signerFactory();
    const { deps } = harness(client, {
      env: tradingEnv(),
      makeHyperliquidSigner: factory,
    });

    expect(await runCli(submitArgs(execution), deps)).toBe(0);

    expect(signer.signTypedData).toHaveBeenCalledTimes(1);
    expect(signer.signTypedData).toHaveBeenCalledWith(
      expect.objectContaining({
        primaryType: 'Kernel',
        domain: expect.objectContaining({
          name: 'Kernel',
          version: '0.3.1',
          chainId: 3223,
          verifyingContract: SMART_ACCOUNT,
        }),
        message: { hash: expect.stringMatching(/^0x[0-9a-f]{64}$/) },
      }),
    );
    const result = signer.signTypedData.mock.results[0];
    if (result?.type !== 'return') throw new Error('Expected signTypedData to return a signature');
    const rawSignature = await result.value;
    expect(exec.submitOrder).toHaveBeenCalledWith({
      venue: 'xo',
      executionId: 'exec-9',
      signature: `0x01845adb2c711129d4f3966735ed98a9f09fc4ce57${rawSignature.slice(2)}`,
      owner: SMART_ACCOUNT,
    });
  });

  // The local key is an EVM key. A path whose artifact is venue-credential-shaped has nothing
  // for it to sign, and the CLI must say so instead of signing the wrong thing.
  it('refuses an artifact the local EVM key cannot serve, naming what IS supported', async () => {
    const { client, exec } = mockSdk();
    exec.execListVenues.mockImplementation(async () => [execVenue('kalshi')]);
    const execution = built({ venue: 'kalshi', restOrder: { ticker: 'X', count: 1 } }, 'kalshi');
    exec.fetchOrder.mockImplementation(async () => execution);
    const { signer, factory } = signerFactory();
    const { deps, stderr } = harness(client, {
      env: tradingEnv(),
      makeHyperliquidSigner: factory,
    });

    expect(await runCli(submitArgs(execution), deps)).toBe(1);
    expect(stderr.join('')).toContain('no local signing path');
    expect(stderr.join('')).toContain('Hyperliquid L1');
    expect(stderr.join('')).toContain('EIP-712 CLOB');
    expect(stderr.join('')).toContain('Nothing was signed or sent.');
    expect(signer).not.toHaveBeenCalled();
    expect(signer.signTypedData).not.toHaveBeenCalled();
    expect(exec.submitOrder).not.toHaveBeenCalled();
  });
});

describe('gates and modify', () => {
  it('keeps the config, exec-origin, and env-key gates', async () => {
    const { client, exec } = mockSdk();
    const disabled = harness(client, {
      env: {
        PREDICTEFY_HOME: tradingHome(false),
        PREDICTEFY_EXEC_BASE_URL: 'https://exec.example.com',
        PREDICTEFY_EVM_PRIVATE_KEY: PRIVATE_KEY,
      },
    });
    expect(
      await runCli(
        ['trade', 'buy', '1', 'yes', '1', '--venue', 'hyperliquid', '--price', '0.5'],
        disabled.deps,
      ),
    ).toBe(1);
    expect(disabled.stderr.join('')).toContain('[trading] enabled = true');
    // The local gates run FIRST: a disabled config must not cost a registry round trip.
    expect(exec.execListVenues).not.toHaveBeenCalled();

    const noKey = harness(client, {
      env: {
        PREDICTEFY_HOME: tradingHome(true),
        PREDICTEFY_EXEC_BASE_URL: 'https://exec.example.com',
      },
    });
    expect(
      await runCli(
        ['trade', 'buy', '1', 'yes', '1', '--venue', 'hyperliquid', '--price', '0.5'],
        noKey.deps,
      ),
    ).toBe(1);
    expect(noKey.stderr.join('')).toContain('PREDICTEFY_EVM_PRIVATE_KEY');
    expect(exec.buildOrder).not.toHaveBeenCalled();
  });

  it('never echoes the signing key into an error message', async () => {
    const { client, exec } = mockSdk();
    exec.execListVenues.mockImplementation(async () => {
      throw new Error(`registry unreachable for key ${PRIVATE_KEY}`);
    });
    const { deps, stderr, stdout } = harness(client, { env: tradingEnv() });

    expect(
      await runCli(
        ['trade', 'buy', '1', 'yes', '1', '--venue', 'hyperliquid', '--price', '0.5'],
        deps,
      ),
    ).toBe(1);
    expect(stderr.join('') + stdout.join('')).not.toContain(PRIVATE_KEY);
  });

  it('modifies a resting execution and requires a requested change', async () => {
    const { client, exec } = mockSdk();
    const { signer, factory } = signerFactory();
    const env = tradingEnv();
    const ok = harness(client, { env, makeHyperliquidSigner: factory });
    expect(
      await runCli(
        ['trade', 'modify', 'exec-1', '--venue', 'hyperliquid', '--price', '0.55'],
        ok.deps,
      ),
    ).toBe(0);
    expect(exec.modifyOrder).toHaveBeenCalledWith(
      { venue: 'hyperliquid', executionId: 'exec-1', price: 0.55 },
      signer,
    );

    const empty = harness(client, { env, makeHyperliquidSigner: factory });
    expect(await runCli(['trade', 'modify', 'exec-1', '--venue', 'hyperliquid'], empty.deps)).toBe(
      2,
    );
    expect(empty.stderr.join('')).toContain('--price, --size, or --field');
  });

  // Status signs nothing, so it takes the same single gate as `exec *`: the execution
  // origin. Venue credentials come from the ENVIRONMENT, never argv.
  it('reads status without a signing key and refreshes with env-supplied venue credentials', async () => {
    const { client, exec } = mockSdk();
    const env = {
      PREDICTEFY_EXEC_BASE_URL: 'https://exec.example.com',
      PREDICTEFY_VENUE_CRED_POLYMARKET_API_KEY: 'poly-key',
      PREDICTEFY_VENUE_CRED_POLYMARKET_API_PASSPHRASE: 'poly-pass',
    };
    const { deps } = harness(client, { env });

    expect(await runCli(['trade', 'status', 'exec-1', '--venue', 'hyperliquid'], deps)).toBe(0);
    expect(exec.fetchOrder).toHaveBeenCalledWith({
      venue: 'hyperliquid',
      executionId: 'exec-1',
    });

    expect(
      await runCli(['trade', 'status', 'exec-1', '--venue', 'polymarket', '--refresh'], deps),
    ).toBe(0);
    expect(exec.refreshOrderStatus).toHaveBeenCalledWith({
      venue: 'polymarket',
      executionId: 'exec-1',
      apiKey: 'poly-key',
      apiPassphrase: 'poly-pass',
    });
  });

  it('rejects --field on trade status: credentials never travel through argv', async () => {
    const { client } = mockSdk();
    const { deps, stderr } = harness(client, {
      env: { PREDICTEFY_EXEC_BASE_URL: 'https://exec.example.com' },
    });
    expect(
      await runCli(
        ['trade', 'status', 'exec-1', '--venue', 'polymarket', '--refresh', '--field', 'apiKey=k'],
        deps,
      ),
    ).toBe(2);
    expect(stderr.join('')).toContain('unknown option');
  });
});
