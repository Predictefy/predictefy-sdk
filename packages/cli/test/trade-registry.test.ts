// The multi-venue trade path. Venue support comes from the SERVER venue registry
// (GET /v1/exec/venues), and the local signing path is chosen by the venue the USER asked
// for — never by the shape of the artifact the server returned.
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { executionArtifactDigest, makeHyperliquidSigner, type ExecutionDTO } from '@predictefy/sdk';
import { runCli } from '../src/index.js';
import { execVenue, harness, mockSdk } from './helpers.js';

const PRIVATE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const SMART_ACCOUNT = '0x1111111111111111111111111111111111111111';
const homes: string[] = [];

afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

async function tradingHome(enabled = true): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'predictefy-cli-registry-'));
  homes.push(root);
  await writeFile(join(root, 'config.toml'), `[trading]\nenabled = ${enabled}\n`);
  return root;
}

/** A local EVM signer: callable for Hyperliquid L1, signTypedData for EIP-712 CLOB. */
function signerFactory() {
  const signer = Object.assign(
    jest.fn(async () => ({ signed: true })),
    {
      owner: SMART_ACCOUNT,
      // XO requires a recoverable signature from the smart account's signing key.
      signTypedData: jest.fn(makeHyperliquidSigner({ privateKey: PRIVATE_KEY }).signTypedData),
    },
  );
  return { signer, factory: jest.fn(() => signer) };
}

async function tradingEnv() {
  return {
    PREDICTEFY_HOME: await tradingHome(),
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
      env: await tradingEnv(),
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
    const { deps, stderr } = harness(client, { env: await tradingEnv() });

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
    const { deps, stderr } = harness(client, { env: await tradingEnv() });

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
    const { deps, stderr } = harness(client, { env: await tradingEnv() });

    expect(
      await runCli(['trade', 'buy', 'tok-1', 'yes', '1', '--venue', 'xo', '--price', '0.5'], deps),
    ).toBe(0);
    expect(await runCli(submitArgs(execution), deps)).toBe(1);
    expect(stderr.join('')).toContain('does not arm submit for xo');
    expect(exec.buildOrder).toHaveBeenCalledTimes(1);
    expect(exec.fetchOrder).not.toHaveBeenCalled();
  });
});

describe('build -> sign -> submit', () => {
  it('signs a Hyperliquid L1 artifact with the native signer and submits it', async () => {
    const { client, exec } = mockSdk();
    const execution = (await exec.fetchOrder()) as ExecutionDTO;
    const { signer, factory } = signerFactory();
    const { deps } = harness(client, {
      env: await tradingEnv(),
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
      env: await tradingEnv(),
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
      env: await tradingEnv(),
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
        PREDICTEFY_HOME: await tradingHome(false),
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
        PREDICTEFY_HOME: await tradingHome(true),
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
    const { deps, stderr, stdout } = harness(client, { env: await tradingEnv() });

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
    const env = await tradingEnv();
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
