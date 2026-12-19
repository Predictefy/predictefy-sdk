import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { TypedDataEncoder } from 'ethers';
// Viem is a test-only oracle and signer; @predictefy/sdk has no viem runtime dependency.
// eslint-disable-next-line no-restricted-imports
import { createWalletClient, custom, hashTypedData, recoverTypedDataAddress } from 'viem';
// eslint-disable-next-line no-restricted-imports
import { privateKeyToAccount } from 'viem/accounts';
import {
  OPINION_CTF_EXCHANGE,
  Predictefy,
  signClobOrder,
  type ClobSigningIntent,
} from '../src/index.js';
import { ValidationError } from '../src/errors.js';
import { fakeFetch, ok } from './helpers.js';

const PRIVATE_KEY = `0x${'11'.repeat(32)}` as const;
const account = privateKeyToAccount(PRIVATE_KEY);
const FUNDER = '0x2222222222222222222222222222222222222222' as const;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000' as const;
const ZERO_BYTES32 = `0x${'00'.repeat(32)}` as const;
const EXECUTION_ID = '11111111-1111-1111-1111-111111111111';

/** The full eth_signTypedData_v4 envelope returned by the server-built CLOB family.
 *  Polymarket CLOB V2 (live 2026-04-28): exchange domain version "2", the V2 exchange as
 *  verifyingContract, and the 11-field signed Order — no taker/nonce/feeRateBps, and
 *  `expiration` is wire-only, never signed. */
const UNSIGNED = {
  venue: 'polymarket',
  order: {
    salt: '123456789',
    maker: FUNDER,
    signer: account.address,
    tokenId: '987654321',
    makerAmount: '4000000',
    takerAmount: '10000000',
    side: '0',
    signatureType: '2',
    timestamp: '1786380000000',
    metadata: ZERO_BYTES32,
    builder: ZERO_BYTES32,
    expiration: '0',
  },
  domain: {
    name: 'Polymarket CTF Exchange',
    version: '2',
    chainId: 137,
    verifyingContract: '0xE111180000d2663C0091e4f400237545B87B996B',
  },
  types: {
    EIP712Domain: [
      { name: 'name', type: 'string' },
      { name: 'version', type: 'string' },
      { name: 'chainId', type: 'uint256' },
      { name: 'verifyingContract', type: 'address' },
    ],
    Order: [
      { name: 'salt', type: 'uint256' },
      { name: 'maker', type: 'address' },
      { name: 'signer', type: 'address' },
      { name: 'tokenId', type: 'uint256' },
      { name: 'makerAmount', type: 'uint256' },
      { name: 'takerAmount', type: 'uint256' },
      { name: 'side', type: 'uint8' },
      { name: 'signatureType', type: 'uint8' },
      { name: 'timestamp', type: 'uint256' },
      { name: 'metadata', type: 'bytes32' },
      { name: 'builder', type: 'bytes32' },
    ],
  },
  primaryType: 'Order',
  message: {
    salt: '123456789',
    maker: FUNDER,
    signer: account.address,
    tokenId: '987654321',
    makerAmount: '4000000',
    takerAmount: '10000000',
    side: 0,
    signatureType: 2,
    timestamp: '1786380000000',
    metadata: ZERO_BYTES32,
    builder: ZERO_BYTES32,
  },
};

/** viem models uint256 as bigint and addresses/bytes32 as hex template literals; the wire
 *  envelope is JSON strings. Normalize here so the parity check stays strict without
 *  weakening the shipped types (same approach as the execution route's parity tests). */
const viemArgs = {
  domain: {
    name: UNSIGNED.domain.name,
    version: UNSIGNED.domain.version,
    chainId: UNSIGNED.domain.chainId,
    verifyingContract: UNSIGNED.domain.verifyingContract as `0x${string}`,
  },
  types: { Order: UNSIGNED.types.Order },
  primaryType: 'Order' as const,
  message: {
    salt: BigInt(UNSIGNED.message.salt),
    maker: UNSIGNED.message.maker as `0x${string}`,
    signer: UNSIGNED.message.signer as `0x${string}`,
    tokenId: BigInt(UNSIGNED.message.tokenId),
    makerAmount: BigInt(UNSIGNED.message.makerAmount),
    takerAmount: BigInt(UNSIGNED.message.takerAmount),
    side: UNSIGNED.message.side,
    signatureType: UNSIGNED.message.signatureType,
    timestamp: BigInt(UNSIGNED.message.timestamp),
    metadata: UNSIGNED.message.metadata as `0x${string}`,
    builder: UNSIGNED.message.builder as `0x${string}`,
  },
};

/** What the CALLER asked for. signClobOrder checks the envelope against this, never the
 *  other way round — the artifact is the untrusted side of the comparison. */
const INTENT = { venue: 'polymarket', owner: account.address, isBuy: true } as const;

const BUILT = {
  executionId: EXECUTION_ID,
  venue: 'polymarket',
  intent: 'order',
  status: 'built',
  unsigned: UNSIGNED,
  submittedArtifact: null,
  venueRef: null,
  notionalUsd: 4,
  feeEstimate: { bps: 200 },
  error: null,
};

afterEach(() => {
  jest.restoreAllMocks();
});

describe('CLOB typed-data signing', () => {
  it('signs a server-built unsigned order with a viem local account', async () => {
    const signed = await signClobOrder(UNSIGNED, account, INTENT);

    expect(signed).toEqual({ signature: expect.stringMatching(/^0x[0-9a-f]{130}$/i) });
    await expect(
      recoverTypedDataAddress({
        ...viemArgs,
        signature: signed.signature as `0x${string}`,
      }),
    ).resolves.toBe(account.address);
  });

  it('accepts a bound viem WalletClient and signs without using its transport', async () => {
    const request = jest.fn(async () => {
      throw new Error('local typed-data signing must not use the wallet transport');
    });
    const walletClient = createWalletClient({ account, transport: custom({ request }) });

    const signed = await signClobOrder(UNSIGNED, walletClient, INTENT);

    expect(signed.signature).toMatch(/^0x[0-9a-f]{130}$/i);
    expect(request).not.toHaveBeenCalled();
  });

  it('produces the same EIP-712 digest through ethers and viem', () => {
    const { EIP712Domain: _domain, ...ethersTypes } = UNSIGNED.types;
    const ethersDigest = TypedDataEncoder.hash(
      UNSIGNED.domain,
      ethersTypes as Record<string, Array<{ name: string; type: string }>>,
      UNSIGNED.message,
    );
    const viemDigest = hashTypedData(viemArgs);

    expect(viemDigest).toBe(ethersDigest);
  });

  it.each(['types', 'primaryType', 'message'] as const)(
    'rejects an unsigned payload missing %s with a typed validation error',
    async (field) => {
      const malformed = { ...UNSIGNED } as Record<string, unknown>;
      delete malformed[field];
      const signer = { signTypedData: jest.fn(account.signTypedData) };

      await expect(signClobOrder(malformed, signer, INTENT)).rejects.toMatchObject({
        constructor: ValidationError,
        code: 'INVALID_CLOB_UNSIGNED_PAYLOAD',
        retryable: false,
      });
      expect(signer.signTypedData).not.toHaveBeenCalled();
    },
  );
});

// A server-built envelope is UNTRUSTED input. Structural validity is not authorization:
// a token Permit, a Permit2 batch and a Seaport listing are all structurally valid typed
// data, so the signer must refuse anything that is not this venue's own order.
describe('CLOB signing envelope refusals', () => {
  const ATTACKER = '0x3333333333333333333333333333333333333333' as const;
  const MAX_UINT = (2n ** 256n - 1n).toString();
  /** The exact weaponized artifact an adversary got signed against the unpinned signer:
   *  an unlimited USDC EIP-2612 Permit to a spender the caller never named. */
  const USDC_PERMIT = {
    venue: 'polymarket',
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
      owner: account.address,
      spender: ATTACKER,
      value: MAX_UINT,
      nonce: '0',
      deadline: MAX_UINT,
    },
  };

  const refusingSigner = () => ({ signTypedData: jest.fn(account.signTypedData) });

  /** A real opinion envelope — its deployed struct is one of the ones carrying a `taker`. */
  const opinionOrder = ({ taker }: { taker: string }) => ({
    venue: 'opinion',
    domain: {
      name: 'OPINION CTF Exchange',
      version: '1',
      chainId: 56,
      verifyingContract: OPINION_CTF_EXCHANGE,
    },
    types: {
      Order: [
        { name: 'salt', type: 'uint256' },
        { name: 'maker', type: 'address' },
        { name: 'signer', type: 'address' },
        { name: 'taker', type: 'address' },
        { name: 'tokenId', type: 'uint256' },
        { name: 'makerAmount', type: 'uint256' },
        { name: 'takerAmount', type: 'uint256' },
        { name: 'expiration', type: 'uint256' },
        { name: 'nonce', type: 'uint256' },
        { name: 'feeRateBps', type: 'uint256' },
        { name: 'side', type: 'uint8' },
        { name: 'signatureType', type: 'uint8' },
      ],
    },
    primaryType: 'Order',
    message: {
      salt: '123456789',
      maker: account.address,
      signer: account.address,
      taker,
      tokenId: '987654321',
      makerAmount: '4000000',
      takerAmount: '10000000',
      expiration: '0',
      nonce: '0',
      feeRateBps: '0',
      side: 0,
      signatureType: 0,
    },
  });

  const expectRefusal = async (unsigned: unknown, intent: ClobSigningIntent = INTENT) => {
    const signer = refusingSigner();
    await expect(signClobOrder(unsigned, signer, intent)).rejects.toMatchObject({
      constructor: ValidationError,
      code: 'CLOB_SIGNING_ENVELOPE_REFUSED',
      retryable: false,
    });
    // The point of the pin: NO signature bytes are ever produced.
    expect(signer.signTypedData).not.toHaveBeenCalled();
  };

  it('refuses a USDC Permit dressed as a server-built order', async () => {
    await expectRefusal(USDC_PERMIT);
  });

  it('refuses a struct whose primaryType is not the venue Order', async () => {
    await expectRefusal({ ...UNSIGNED, primaryType: 'Transfer', types: { Transfer: [] } });
  });

  it('refuses an unknown verifyingContract on the right chain', async () => {
    await expectRefusal({
      ...UNSIGNED,
      domain: { ...UNSIGNED.domain, verifyingContract: ATTACKER },
    });
  });

  it('refuses the right exchange on the wrong chain', async () => {
    await expectRefusal({ ...UNSIGNED, domain: { ...UNSIGNED.domain, chainId: 1 } });
  });

  it('refuses a spoofed domain name or version', async () => {
    await expectRefusal({ ...UNSIGNED, domain: { ...UNSIGNED.domain, name: 'Attacker Protocol' } });
    await expectRefusal({ ...UNSIGNED, domain: { ...UNSIGNED.domain, version: '1' } });
  });

  it('refuses an order whose signer field is not the signing account', async () => {
    await expectRefusal({
      ...UNSIGNED,
      message: { ...UNSIGNED.message, signer: ATTACKER },
    });
  });

  it('refuses a side that contradicts the caller', async () => {
    await expectRefusal({ ...UNSIGNED, message: { ...UNSIGNED.message, side: 1 } });
  });

  it('refuses to sign when the caller omits its buy/sell intent', async () => {
    const signer = refusingSigner();
    await expect(
      signClobOrder(UNSIGNED, signer, {
        venue: 'polymarket',
        owner: account.address,
      } as ClobSigningIntent),
    ).rejects.toMatchObject({ code: 'CLOB_SIGNING_ENVELOPE_REFUSED' });
    expect(signer.signTypedData).not.toHaveBeenCalled();
  });

  it('refuses an artifact stamped for another venue than the caller chose', async () => {
    await expectRefusal({ ...UNSIGNED, venue: 'xo' });
  });

  // Pinning the struct NAME leaves its field list free. A reordered or extended list still
  // signs — it just produces a typehash the exchange never honors, and the caller has spent a
  // signature on an unknown commitment.
  it('refuses a reordered field list under the right struct name', async () => {
    const [first, second, ...rest] = UNSIGNED.types.Order;
    await expectRefusal({
      ...UNSIGNED,
      types: { ...UNSIGNED.types, Order: [second!, first!, ...rest] },
    });
  });

  it('refuses an extra field spliced into the struct', async () => {
    await expectRefusal({
      ...UNSIGNED,
      types: {
        ...UNSIGNED.types,
        Order: [...UNSIGNED.types.Order, { name: 'recipient', type: 'address' }],
      },
      message: { ...UNSIGNED.message, recipient: ATTACKER },
    });
  });

  it('refuses a retyped field that keeps the name and position', async () => {
    const retyped = UNSIGNED.types.Order.map((field) =>
      field.name === 'tokenId' ? { name: 'tokenId', type: 'uint128' } : field,
    );
    await expectRefusal({ ...UNSIGNED, types: { ...UNSIGNED.types, Order: retyped } });
  });

  // Value routing survives every earlier pin: domain, struct, signer and side stay intact.
  it('refuses a third-party taker on a struct that has one', async () => {
    const OPINION = opinionOrder({ taker: ATTACKER });
    await expectRefusal(OPINION, { venue: 'opinion', owner: account.address, isBuy: true });
  });

  it('accepts the zero address or the signing account as the taker', async () => {
    const intent: ClobSigningIntent = { venue: 'opinion', owner: account.address, isBuy: true };
    for (const taker of [ZERO_ADDRESS, account.address]) {
      const signer = refusingSigner();
      await expect(signClobOrder(opinionOrder({ taker }), signer, intent)).resolves.toEqual({
        signature: expect.stringMatching(/^0x[0-9a-f]{130}$/i),
      });
      expect(signer.signTypedData).toHaveBeenCalledTimes(1);
    }
  });

  it('refuses a venue with no pinned envelope, naming the ones that have one', async () => {
    const signer = refusingSigner();
    await expect(
      signClobOrder(UNSIGNED, signer, { ...INTENT, venue: 'kalshi' }),
    ).rejects.toMatchObject({ code: 'CLOB_SIGNING_ENVELOPE_REFUSED' });
    await expect(signClobOrder(UNSIGNED, signer, { ...INTENT, venue: 'kalshi' })).rejects.toThrow(
      /polymarket/,
    );
    expect(signer.signTypedData).not.toHaveBeenCalled();
  });

  it('keeps the predict.fun refusal ahead of every other check', async () => {
    const signer = refusingSigner();
    await expect(
      signClobOrder(UNSIGNED, signer, { ...INTENT, venue: 'predictfun' }),
    ).rejects.toMatchObject({ code: 'INVALID_CLOB_UNSIGNED_PAYLOAD', exchange: 'predictfun' });
    expect(signer.signTypedData).not.toHaveBeenCalled();
  });
});

describe('exec.buildSignSubmit', () => {
  it('builds with plain params, signs locally, and submits the exact transient credential body', async () => {
    const submitted = {
      ...BUILT,
      status: 'acked',
      submittedArtifact: { signature: 'stored-without-credentials' },
    };
    const warnings = ['Use caller-owned venue credentials for hosted submit.'];
    const { fn, calls } = fakeFetch(ok(BUILT, { warnings }), ok(submitted));
    const client = new Predictefy({
      apiKey: 'pk_test_exec',
      baseUrl: 'https://reads.example.test',
      execBaseUrl: 'https://exec.example.test',
      fetch: fn,
    });
    const credentials = {
      apiKey: 'poly-api-key',
      apiSecret: 'poly-api-secret',
      apiPassphrase: 'poly-api-passphrase',
    };
    const confirm = jest.fn(({ digest }: { digest: string }) => digest);

    const result = await client.exec.buildSignSubmit(
      {
        venue: 'polymarket',
        idempotencyKey: 'idem-clob-order',
        asset: '987654321',
        isBuy: true,
        price: 0.4,
        size: 10,
        owner: account.address,
        signatureType: 2,
        funder: FUNDER,
      },
      account,
      confirm,
      credentials,
    );
    const expectedSignature = await account.signTypedData(viemArgs);

    expect(result).toEqual({ ...submitted, warnings });
    expect(confirm).toHaveBeenCalledWith({
      digest: expect.stringMatching(/^0x[0-9a-f]{64}$/),
      execution: { ...BUILT, warnings },
    });
    expect(JSON.parse(calls[0]!.body ?? '{}')).toEqual({
      asset: '987654321',
      isBuy: true,
      price: 0.4,
      size: 10,
      owner: account.address,
      signatureType: 2,
      funder: FUNDER,
    });
    expect(JSON.parse(calls[1]!.body ?? '{}')).toEqual({
      executionId: EXECUTION_ID,
      apiKey: credentials.apiKey,
      apiSecret: credentials.apiSecret,
      apiPassphrase: credentials.apiPassphrase,
      signature: expectedSignature,
      owner: account.address,
    });
    expect(calls.map((call) => call.headers['idempotency-key'])).toEqual([
      'idem-clob-order',
      'idem-clob-order',
    ]);
  });

  it('never logs or retains the signer key and venue credentials', async () => {
    const logSpies = [
      jest.spyOn(console, 'log').mockImplementation(() => undefined),
      jest.spyOn(console, 'warn').mockImplementation(() => undefined),
      jest.spyOn(console, 'error').mockImplementation(() => undefined),
    ];
    const { fn, calls } = fakeFetch(ok(BUILT), ok({ ...BUILT, status: 'acked' }));
    const client = new Predictefy({
      apiKey: 'pk_test_exec',
      baseUrl: 'https://reads.example.test',
      execBaseUrl: 'https://exec.example.test',
      fetch: fn,
    });
    const credentials = {
      apiKey: 'credential-key-probe',
      apiSecret: 'credential-secret-probe',
      apiPassphrase: 'credential-passphrase-probe',
    };
    const confirm = ({ digest }: { digest: string }) => digest;

    const result = await client.exec.buildSignSubmit(
      {
        venue: 'polymarket',
        owner: account.address,
        asset: '987654321',
        isBuy: true,
        price: 0.4,
        size: 10,
        signatureType: 0,
      },
      account,
      confirm,
      credentials,
    );

    // Credentials necessarily transit in the submit body, but nowhere else is serialized or retained.
    expect(JSON.stringify(JSON.parse(calls[0]!.body ?? '{}'))).not.toContain('credential-');
    const retained = JSON.stringify({ exec: client.exec, result, unsigned: BUILT.unsigned });
    for (const secret of [PRIVATE_KEY, ...Object.values(credentials)]) {
      expect(retained).not.toContain(secret);
      for (const spy of logSpies) {
        expect(JSON.stringify(spy.mock.calls)).not.toContain(secret);
      }
    }
    expect(logSpies.every((spy) => spy.mock.calls.length === 0)).toBe(true);
  });

  it('does not sign or submit when the caller does not echo the artifact digest', async () => {
    const { fn, calls } = fakeFetch(ok(BUILT));
    const client = new Predictefy({
      apiKey: 'pk_test_exec',
      execBaseUrl: 'https://exec.example.test',
      fetch: fn,
    });
    const signer = { signTypedData: jest.fn(account.signTypedData) };

    await expect(
      client.exec.buildSignSubmit(
        {
          venue: 'polymarket',
          owner: account.address,
          asset: '987654321',
          isBuy: true,
          price: 0.4,
          size: 10,
        },
        signer,
        () => '0xdeadbeef',
      ),
    ).rejects.toMatchObject({ code: 'EXEC_ARTIFACT_NOT_CONFIRMED' });
    expect(signer.signTypedData).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
  });
});

describe('order signature boundaries', () => {
  it('refuses malformed bytes and a valid signature from a different key', async () => {
    const other = privateKeyToAccount(`0x${'22'.repeat(32)}`);
    for (const signature of [
      ' ',
      PRIVATE_KEY,
      '0x1234',
      `0x${'00'.repeat(64)}1b`,
      await other.signTypedData(viemArgs),
    ]) {
      await expect(
        signClobOrder(UNSIGNED, { signTypedData: () => signature }, INTENT),
      ).rejects.toMatchObject({ code: 'INVALID_CLOB_UNSIGNED_PAYLOAD' });
    }
  });
  it('refuses malformed signing intent and modified domain fields before invoking the signer', async () => {
    const signer = { signTypedData: jest.fn(account.signTypedData) };
    for (const payload of [
      { ...UNSIGNED, domain: { ...UNSIGNED.domain, salt: ZERO_BYTES32 } },
      { ...UNSIGNED, domain: { ...UNSIGNED.domain, chainId: [UNSIGNED.domain.chainId] } },
      { ...UNSIGNED, types: { ...UNSIGNED.types, EIP712Domain: [] } },
      { ...UNSIGNED, message: { ...UNSIGNED.message, signatureType: '03' } },
      { ...UNSIGNED, message: { ...UNSIGNED.message, side: [0] } },
    ])
      await expect(signClobOrder(payload, signer, INTENT)).rejects.toThrow(ValidationError);
    await expect(
      signClobOrder(UNSIGNED, signer, { ...INTENT, venue: ' ' + INTENT.venue }),
    ).rejects.toThrow(ValidationError);
    expect(signer.signTypedData).not.toHaveBeenCalled();
  });
});
