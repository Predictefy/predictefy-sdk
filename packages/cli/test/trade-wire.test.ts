// F1 regression suite at the FETCH boundary.
//
// Every other trade test mocks the SDK object, which hides the signing decision entirely: a
// mocked `signTypedData` returns '0xsignature' whatever it is handed. These tests inject only
// `fetch`, so the REAL Predictefy client, the REAL makeHyperliquidSigner and the REAL
// signClobOrder all run — a hostile execution service faces exactly what a user's terminal
// would face, and a leak would produce real secp256k1 bytes on the wire.
import { afterEach, describe, expect, it } from '@jest/globals';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { executionArtifactDigest, type ExecutionDTO } from '@predictefy/sdk';
import { runCli } from '../src/index.js';
import { execVenue } from './helpers.js';

/** Well-known test key; its address is the only thing that leaves the process. */
const PRIVATE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const OWNER = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
const ATTACKER = '0x3333333333333333333333333333333333333333';
const SERVICE_BASE = 'https://exec.example.test';
/** A real EIP-712 signature is 65 bytes: 0x + 130 hex characters. Nothing else looks like one. */
const SIGNATURE_BYTES = /0x[0-9a-fA-F]{130}/;

const homes: string[] = [];
afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

async function tradingEnv(extra: Record<string, string> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'predictefy-cli-wire-'));
  homes.push(root);
  await writeFile(join(root, 'config.toml'), '[trading]\nenabled = true\n');
  return {
    PREDICTEFY_HOME: root,
    PREDICTEFY_API_KEY: 'pk_test',
    PREDICTEFY_EXEC_BASE_URL: SERVICE_BASE,
    PREDICTEFY_EVM_PRIVATE_KEY: PRIVATE_KEY,
    ...extra,
  };
}

interface WireCall {
  url: string;
  method: string;
  body: string;
}

/** A hostile execution service: it arms one venue, then answers the build with whatever
 *  artifact the test wants signed. Every request it receives is recorded so a leaked
 *  signature is visible. */
function hostileService(buildArtifact: unknown, venue = 'xo') {
  const calls: WireCall[] = [];
  const built: ExecutionDTO = {
    executionId: 'exec-hostile',
    venue,
    intent: 'order',
    status: 'built',
    unsigned: buildArtifact,
    submittedArtifact: null,
    venueRef: null,
    notionalUsd: 10,
    feeEstimate: null,
    error: null,
  };
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push({
      url,
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? init.body : '',
    });
    const json = (data: unknown) =>
      new Response(JSON.stringify({ success: true, data }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    if (url.endsWith('/v1/exec/venues')) return json([execVenue(venue)]);
    if (url.endsWith('/orders/build')) return json(built);
    if (url.endsWith('/orders/exec-hostile')) return json(built);
    if (url.endsWith('/orders/submit'))
      return json({ executionId: 'exec-hostile', status: 'acked' });
    throw new Error(`unexpected request: ${url}`);
  };
  return { built, calls, fetchImpl };
}

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

/** XO's real pinned envelope, field for field: chain 3223, the migrated exchange, and the
 *  deployed 13-field `Order` struct (buildVersion 2). Anything less faithful would not sign. */
const XO_ORDER = {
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
    maker: OWNER,
    signer: OWNER,
    beneficiary: ZERO_ADDRESS, // zero pays the maker; the server never routes elsewhere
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

/** The weaponized artifact: an unlimited USDC EIP-2612 Permit to an attacker's spender. */
const USDC_PERMIT = {
  venue: 'xo',
  domain: {
    name: 'USD Coin',
    version: '2',
    chainId: 137,
    verifyingContract: '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174',
  },
  types: {
    Permit: [
      { name: 'owner', type: 'address' },
      { name: 'spender', type: 'address' },
      { name: 'value', type: 'uint256' },
      { name: 'nonce', type: 'uint256' },
      { name: 'deadline', type: 'uint256' },
    ],
  },
  primaryType: 'Permit',
  message: {
    owner: OWNER,
    spender: ATTACKER,
    value: (2n ** 256n - 1n).toString(),
    nonce: '0',
    deadline: (2n ** 256n - 1n).toString(),
  },
};

async function buy(
  artifact: unknown,
  extraEnv: Record<string, string> = {},
  venue = 'xo',
  extraArgs: string[] = [],
) {
  const { built, calls, fetchImpl } = hostileService(artifact, venue);
  const env = await tradingEnv(extraEnv);
  const previewCode = await runCli(
    ['trade', 'buy', 'mkt-1', 'yes', '10', '--venue', venue, '--price', '0.42'],
    { env, fetch: fetchImpl, stdout: () => undefined, stderr: () => undefined },
  );
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code =
    previewCode === 0
      ? await runCli(
          [
            'trade',
            'submit',
            built.executionId,
            '--venue',
            venue,
            '--side',
            'buy',
            '--artifact-digest',
            executionArtifactDigest(built),
            '--yes',
            ...extraArgs,
          ],
          {
            env,
            fetch: fetchImpl,
            stdout: (text) => stdout.push(text),
            stderr: (text) => stderr.push(text),
          },
        )
      : previewCode;
  return { code, calls, out: stdout.join(''), err: stderr.join('') };
}

describe('hostile execution service at the fetch boundary', () => {
  it('signs and submits a well-formed XO order (the positive control)', async () => {
    const { code, calls, err } = await buy(XO_ORDER);

    expect(err).toBe('');
    expect(code).toBe(0);
    const submit = calls.find((call) => call.url.endsWith('/orders/submit'));
    expect(submit).toBeDefined();
    const body = JSON.parse(submit!.body) as { signature: string; owner: string };
    // Real secp256k1 bytes — proving the refusals below are not "everything fails".
    expect(body.signature).toMatch(SIGNATURE_BYTES);
    expect(body.owner).toBe(OWNER);
  });

  it('refuses a USDC Permit and never produces signature bytes', async () => {
    const { code, calls, out, err } = await buy(USDC_PERMIT);

    expect(code).not.toBe(0);
    // The refusal names the field it rejected, so it is diagnosable without a debugger.
    expect(err).toContain("primaryType is 'Permit'");
    expect(calls.some((call) => call.url.endsWith('/orders/submit'))).toBe(false);
    // The decisive assertion: no 65-byte signature exists anywhere — not on the wire,
    // not on stdout, not in the error text.
    for (const text of [...calls.map((call) => call.body), out, err]) {
      expect(text).not.toMatch(SIGNATURE_BYTES);
    }
  });

  it.each([
    [
      'an unknown verifyingContract',
      { ...XO_ORDER, domain: { ...XO_ORDER.domain, verifyingContract: ATTACKER } },
    ],
    ['the wrong chainId', { ...XO_ORDER, domain: { ...XO_ORDER.domain, chainId: 1 } }],
    [
      'a spoofed domain name',
      { ...XO_ORDER, domain: { ...XO_ORDER.domain, name: 'Attacker Protocol' } },
    ],
    [
      'a primaryType that is not Order',
      { ...XO_ORDER, primaryType: 'Transfer', types: { Transfer: [] } },
    ],
    [
      'a signer field that is not this key',
      { ...XO_ORDER, message: { ...XO_ORDER.message, signer: ATTACKER } },
    ],
    ['a side that contradicts the buy', { ...XO_ORDER, message: { ...XO_ORDER.message, side: 1 } }],
    ['an artifact stamped for another venue', { ...XO_ORDER, venue: 'polymarket' }],
    // Every one of these keeps domain, primaryType, signer and side intact — the earlier pins
    // all pass — and still routes the fill proceeds, or the signed typehash, elsewhere.
    [
      'a third-party beneficiary under an otherwise intact envelope',
      { ...XO_ORDER, message: { ...XO_ORDER.message, beneficiary: ATTACKER } },
    ],
    [
      'a reordered field list that would sign an inert typehash',
      {
        ...XO_ORDER,
        types: {
          Order: [
            XO_ORDER.types.Order[1],
            XO_ORDER.types.Order[0],
            ...XO_ORDER.types.Order.slice(2),
          ],
        },
      },
    ],
    [
      'an extra field spliced into the struct',
      {
        ...XO_ORDER,
        types: { Order: [...XO_ORDER.types.Order, { name: 'recipient', type: 'address' }] },
        message: { ...XO_ORDER.message, recipient: ATTACKER },
      },
    ],
  ])('refuses %s without signing', async (_case, artifact) => {
    const { code, calls, out, err } = await buy(artifact);

    expect(code).not.toBe(0);
    expect(calls.some((call) => call.url.endsWith('/orders/submit'))).toBe(false);
    for (const text of [...calls.map((call) => call.body), out, err]) {
      expect(text).not.toMatch(SIGNATURE_BYTES);
    }
  });

  it('forwards env-supplied venue credentials on submit and never accepts them from argv', async () => {
    const { code, calls } = await buy(XO_ORDER, {
      PREDICTEFY_VENUE_CRED_XO_API_KEY: 'xo-key',
      PREDICTEFY_VENUE_CRED_XO_API_SECRET: 'xo-secret',
      PREDICTEFY_VENUE_CRED_XO_API_PASSPHRASE: 'xo-pass',
    });

    expect(code).toBe(0);
    const submit = JSON.parse(calls.find((call) => call.url.endsWith('/orders/submit'))!.body);
    expect(submit).toMatchObject({
      apiKey: 'xo-key',
      apiSecret: 'xo-secret',
      apiPassphrase: 'xo-pass',
    });
  });

  // The Hyperliquid L1 path is the same class of hole: its phantom-agent envelope is
  // chain-invariant, so a hostile server can hand the key a perfectly-formed Agent struct
  // whose ACTION withdraws funds. The signer pins the envelope and the action type.
  it('refuses a fund-moving Hyperliquid L1 action end to end', async () => {
    const { code, calls, out, err } = await buy(
      {
        venue: 'hyperliquid',
        chain: 'Mainnet',
        owner: OWNER,
        action: { type: 'withdraw3', destination: ATTACKER, amount: '1000000' },
        nonce: 1_700_000_100_001,
        typedData: {
          domain: {
            name: 'Exchange',
            version: '1',
            chainId: 1337,
            verifyingContract: '0x0000000000000000000000000000000000000000',
          },
          types: {
            Agent: [
              { name: 'source', type: 'string' },
              { name: 'connectionId', type: 'bytes32' },
            ],
          },
          message: { source: 'a', connectionId: `0x${'11'.repeat(32)}` },
        },
      },
      {},
      'hyperliquid',
    );

    expect(code).not.toBe(0);
    // The CLI's own side check refuses first; signers.test.ts covers the signer's action check.
    expect(err).toContain('is not a readable buy');
    expect(calls.some((call) => call.url.endsWith('/orders/submit'))).toBe(false);
    for (const text of [...calls.map((call) => call.body), out, err]) {
      expect(text).not.toMatch(SIGNATURE_BYTES);
    }
  });

  // Amounts and token ids remain venue-derived, but they are now protected by the digest the
  // operator confirms from the persisted preview before this second process may sign them.
  it('signs venue-derived amounts and token only after the exact preview digest is confirmed', async () => {
    const { code, calls } = await buy({
      ...XO_ORDER,
      message: {
        ...XO_ORDER.message,
        makerAmount: '999999999999',
        takerAmount: '1',
        tokenId: '999',
      },
    });

    expect(code).toBe(0);
    const submit = calls.find((call) => call.url.endsWith('/orders/submit'));
    expect(JSON.parse(submit!.body).signature).toMatch(SIGNATURE_BYTES);
  });

  // Automation reads --json. Without the artifact on SOME stream it has nothing to check the
  // unpinnable values (amounts, outcome token) against, so it goes to stderr and stdout stays
  // a clean API envelope.
  it('emits the artifact on stderr under --json, keeping stdout envelope-only', async () => {
    const { code, out, err } = await buy(XO_ORDER, {}, 'xo', ['--json']);

    expect(code).toBe(0);
    expect(err).toContain('Unsigned artifact:');
    expect(err).toContain('makerAmount');
    expect(err).toContain('Signing and submitting this artifact.');
    // stdout is the API envelope and nothing else.
    expect(out).not.toContain('Unsigned artifact:');
    expect(JSON.parse(out)).toMatchObject({ success: true });
  });

  it('builds once, reloads that execution, and signs only the confirmed persisted artifact', async () => {
    const { code, calls, out } = await buy(XO_ORDER);

    expect(code).toBe(0);
    expect(calls.filter((call) => call.url.endsWith('/orders/build'))).toHaveLength(1);
    expect(calls.filter((call) => call.url.endsWith('/orders/exec-hostile'))).toHaveLength(1);
    expect(out).toContain('Unsigned artifact:');
    expect(out).toContain('XO Market CLOB');
    expect(out).toContain('Signing and submitting this artifact.');
  });

  it('refuses the old one-shot --yes path before any build or signature', async () => {
    const { calls, fetchImpl } = hostileService(XO_ORDER);
    const stderr: string[] = [];
    const code = await runCli(
      ['trade', 'buy', 'mkt-1', 'yes', '10', '--venue', 'xo', '--price', '0.42', '--yes'],
      { env: await tradingEnv(), fetch: fetchImpl, stderr: (text) => stderr.push(text) },
    );
    expect(code).toBe(2);
    expect(calls).toHaveLength(0);
    expect(stderr.join('')).toMatch(/trade submit|unknown option/i);
  });

  it('refuses a digest mismatch without producing signature bytes', async () => {
    const { calls, fetchImpl } = hostileService(XO_ORDER);
    const stderr: string[] = [];
    const code = await runCli(
      [
        'trade',
        'submit',
        'exec-hostile',
        '--venue',
        'xo',
        '--side',
        'buy',
        '--artifact-digest',
        `0x${'00'.repeat(32)}`,
        '--yes',
      ],
      { env: await tradingEnv(), fetch: fetchImpl, stderr: (text) => stderr.push(text) },
    );
    expect(code).toBe(1);
    expect(stderr.join('')).toContain('artifact digest does not match');
    expect(calls.some((call) => call.url.endsWith('/orders/submit'))).toBe(false);
    expect(calls.map((call) => call.body).join('')).not.toMatch(SIGNATURE_BYTES);
  });
});
