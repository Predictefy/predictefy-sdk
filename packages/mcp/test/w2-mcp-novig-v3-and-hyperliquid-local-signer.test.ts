import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import { afterEach, describe, expect, it } from '@jest/globals';
import {
  CLOB_SIGNING_ENVELOPES,
  buildApproveAgent,
  buildNovigCanonicalString,
  executionArtifactDigest,
  makeHyperliquidSigner,
  type ExecutionDTO,
} from '@predictefy/sdk';
import {
  importCallerSigningKey,
  isCallerSignedV3Artifact,
  parseCallerAuthRequest,
} from '../src/caller-signed.js';
import { createLocalSigning, isStoredRelay } from '../src/local-signer.js';
import { callerSignedCredentials } from '../src/venue-credentials.js';
import { apiError, callTool, connect, ok, type Rig } from './helpers.js';

const EVM_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const EVM_OWNER = makeHyperliquidSigner({ privateKey: EVM_KEY }).owner;
const AGENT_ADDRESS = '0x1234567890123456789012345678901234567890';
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const EXEC_BASE = 'https://exec.example.test';
const GATING = { armed: true, geoRestricted: false, artifactBounds: true };

const HL_L1_DOMAIN = {
  name: 'Exchange',
  version: '1',
  chainId: 1337,
  verifyingContract: ZERO_ADDRESS,
};
const HL_L1_TYPES = {
  Agent: [
    { name: 'source', type: 'string' },
    { name: 'connectionId', type: 'bytes32' },
  ],
  EIP712Domain: [
    { name: 'name', type: 'string' },
    { name: 'version', type: 'string' },
    { name: 'chainId', type: 'uint256' },
    { name: 'verifyingContract', type: 'address' },
  ],
};

const HL_NONCE_CANCEL = 1_700_000_000_007;
const HL_NONCE_CLOID = 1_700_000_000_008;
const HL_NONCE_MODIFY = 1_700_000_000_009;
const HL_CANCEL_ACTION = { type: 'cancel', cancels: [{ a: 100_000_000, o: 987_654_321 }] };
const HL_CLOID_ACTION = {
  type: 'cancelByCloid',
  cancels: [{ asset: 100_000_000, cloid: '0x11111111111111111111111111111111' }],
};
const HL_MODIFY_ACTION = {
  type: 'modify',
  oid: 987_654_321,
  order: { a: 100_000_000, b: true, p: '0.55', s: '10', r: false, t: { limit: { tif: 'Gtc' } } },
};
const HL_CANCEL_CID = '0x24a55b8b1aa02224d9443c14f9d21cac72d41adf63c6163252980eec96d74ade';
const HL_CLOID_CID = '0xd096db8cdf652f8af75436c4f145bfd2d0b0b3cb56adc0cb5219df28b2efa998';
const HL_MODIFY_CID = '0x939602657df33be2fb0d4ac5b358f36d81b9183ac898598e3efcba7de3937293';

const NOVIG_KEY_ID = '8f14e45f-ceea-467a-9b1c-3f2a51c8d7e0';
const NOVIG_EXEC_ID = '44444444-4444-4444-4444-444444444444';
const NOVIG_CANCEL_ID = '55555555-5555-4555-8555-555555555555';
const NOVIG_ORDER_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const NOVIG_ORDER_ID_2 = '1b4e28ba-2fa1-11d2-883f-0016d3cca427';
const NOVIG_MARKET_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const NOVIG_OUTCOME_ID = '3f2504e0-4f89-11d3-9a0c-0305e82c3301';
const NOVIG_ORDER_BODY = { outcomeId: NOVIG_OUTCOME_ID, price: '0.665', qty: 110, tif: 'GTC' };
const NOVIG_ORDER_BODY_STRING = JSON.stringify(NOVIG_ORDER_BODY);
const NOVIG_ORDER_BODY_SHA256 = createHash('sha256').update(NOVIG_ORDER_BODY_STRING).digest('hex');
const EMPTY_SHA256 = createHash('sha256').update('').digest('hex');

const ED25519 = generateKeyPairSync('ed25519', {
  privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
  publicKeyEncoding: { format: 'pem', type: 'spki' },
});
const P256 = generateKeyPairSync('ec', {
  namedCurve: 'prime256v1',
  privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
  publicKeyEncoding: { format: 'pem', type: 'spki' },
});
const P384 = generateKeyPairSync('ec', {
  namedCurve: 'secp384r1',
  privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
  publicKeyEncoding: { format: 'pem', type: 'spki' },
});
const RSA = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
  publicKeyEncoding: { format: 'pem', type: 'spki' },
});

function parseJsonObject(raw: string | undefined): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw ?? '{}');
  return expectObject(parsed);
}

function expectObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Expected JSON object');
  }
  return Object.fromEntries(Object.entries(value));
}

function makeHlUnsigned(action: unknown, nonce: number, connectionId: string) {
  return {
    venue: 'hyperliquid',
    chain: 'Mainnet',
    owner: EVM_OWNER,
    action,
    nonce,
    typedData: {
      domain: HL_L1_DOMAIN,
      types: HL_L1_TYPES,
      primaryType: 'Agent',
      message: { source: 'a', connectionId },
    },
  };
}

function makeDto(overrides: Partial<ExecutionDTO> & { intent: string }): ExecutionDTO {
  return {
    executionId: 'hl-exec-1',
    venue: 'hyperliquid',
    status: 'built',
    unsigned: {},
    submittedArtifact: null,
    venueRef: null,
    notionalUsd: 0,
    feeEstimate: null,
    error: null,
    ...overrides,
  };
}

function makeNovigV3OrderDto(): ExecutionDTO {
  return makeDto({
    executionId: NOVIG_EXEC_ID,
    venue: 'novig',
    intent: 'order',
    notionalUsd: 0.7315,
    unsigned: {
      venue: 'novig',
      intent: 'order',
      buildVersion: 2,
      marketId: NOVIG_MARKET_ID,
      expectedNotionalUsd: 0.7315,
      request: {
        method: 'POST',
        path: '/v3/orders',
        body: NOVIG_ORDER_BODY,
        bodyString: NOVIG_ORDER_BODY_STRING,
        bodySha256: NOVIG_ORDER_BODY_SHA256,
      },
    },
  });
}

function makeNovigV3CancelDto(): ExecutionDTO {
  return makeDto({
    executionId: NOVIG_CANCEL_ID,
    venue: 'novig',
    intent: 'cancel',
    notionalUsd: 0,
    unsigned: {
      venue: 'novig',
      intent: 'cancel',
      buildVersion: 2,
      marketId: NOVIG_MARKET_ID,
      expectedNotionalUsd: 0,
      request: {
        method: 'DELETE',
        path: `/v3/orders/${NOVIG_ORDER_ID}`,
      },
    },
  });
}

function makeNovigV3BatchCancelDto(): {
  dto: ExecutionDTO;
  bodyString: string;
  bodySha256: string;
} {
  const body = { orderIds: [NOVIG_ORDER_ID, NOVIG_ORDER_ID_2] };
  const bodyString = JSON.stringify(body);
  const bodySha256 = createHash('sha256').update(bodyString).digest('hex');
  return {
    bodyString,
    bodySha256,
    dto: makeDto({
      executionId: NOVIG_CANCEL_ID,
      venue: 'novig',
      intent: 'cancel',
      notionalUsd: 0,
      unsigned: {
        venue: 'novig',
        intent: 'cancel',
        buildVersion: 2,
        marketId: null,
        expectedNotionalUsd: 0,
        request: {
          method: 'DELETE',
          path: '/v3/orders/batch',
          body,
          bodyString,
          bodySha256,
        },
      },
    }),
  };
}

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

describe('Hyperliquid local signing for cancel, modify, and approveAgent', () => {
  const venuesRow = [{ venue: 'hyperliquid', submit: true, gating: GATING }];
  const receipt = (executionId = 'hl-exec-1', status = 'acked') =>
    ok({ venue: 'hyperliquid', executionId, status, error: null });

  it('signs a persisted Hyperliquid cancel through exec_cancel -> exec_submit with exact SDK signature', async () => {
    const unsigned = makeHlUnsigned(HL_CANCEL_ACTION, HL_NONCE_CANCEL, HL_CANCEL_CID);
    const built = makeDto({ intent: 'cancel', unsigned, notionalUsd: 0 });
    const expected = expectObject(await makeHyperliquidSigner({ privateKey: EVM_KEY })(unsigned));

    rig = await connect([ok(built), ok(venuesRow), ok(built), receipt()], {
      enableTrade: true,
      execBaseUrl: EXEC_BASE,
      evmPrivateKey: EVM_KEY,
    });

    const canceled = await callTool(rig.client, 'exec_cancel', {
      venue: 'hyperliquid',
      executionId: 'target-order-1',
      idempotencyKey: 'hl-cancel-1',
    });
    expect(canceled.isError).toBe(false);
    const cancelJson = parseJsonObject(canceled.text);
    expect(cancelJson.localSignerAvailable).toBe(true);
    expect(cancelJson.localSignerOwner).toBe(EVM_OWNER);
    expect(cancelJson.artifactDigest).toBe(executionArtifactDigest(built));

    const submitted = await callTool(rig.client, 'exec_submit', {
      venue: 'hyperliquid',
      idempotencyKey: 'hl-cancel-submit-1',
      executionId: built.executionId,
      artifactDigest: cancelJson.artifactDigest,
      confirm: true,
    });
    expect(submitted.isError).toBe(false);
    expect(submitted.json).toMatchObject({ signedLocally: true, submitted: true });
    expect(parseJsonObject(rig.calls.at(-1)?.body)).toEqual({
      ...expected,
      executionId: built.executionId,
    });
  });

  it('signs a persisted Hyperliquid cancelByCloid intent cleanly', async () => {
    const unsigned = makeHlUnsigned(HL_CLOID_ACTION, HL_NONCE_CLOID, HL_CLOID_CID);
    const built = makeDto({ intent: 'cancel', unsigned, notionalUsd: 0 });
    const expected = expectObject(await makeHyperliquidSigner({ privateKey: EVM_KEY })(unsigned));

    rig = await connect([ok(venuesRow), ok(built), receipt()], {
      enableTrade: true,
      execBaseUrl: EXEC_BASE,
      evmPrivateKey: EVM_KEY,
    });

    const res = await callTool(rig.client, 'exec_submit', {
      venue: 'hyperliquid',
      idempotencyKey: 'hl-cloid-1',
      executionId: built.executionId,
      artifactDigest: executionArtifactDigest(built),
      confirm: true,
    });
    expect(res.isError).toBe(false);
    expect(parseJsonObject(rig.calls.at(-1)?.body)).toEqual({
      ...expected,
      executionId: built.executionId,
    });
  });

  it('never relays a Hyperliquid cancel unsigned via isStoredRelay', async () => {
    const unsigned = makeHlUnsigned(HL_CANCEL_ACTION, HL_NONCE_CANCEL, HL_CANCEL_CID);
    const built = makeDto({ intent: 'cancel', unsigned, notionalUsd: 0 });

    rig = await connect([ok(built)], {
      enableTrade: true,
      execBaseUrl: EXEC_BASE,
    });

    const res = await callTool(rig.client, 'exec_submit', {
      venue: 'hyperliquid',
      idempotencyKey: 'hl-cancel-unsigned',
      executionId: built.executionId,
      confirm: true,
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('signature is required');
    expect(rig.calls).toHaveLength(1);
    const local = createLocalSigning(EVM_KEY);
    expect(local.owner).toBe(EVM_OWNER);
    await expect(
      isStoredRelay(
        {
          build: async () => built,
          submit: async () => built,
          cancel: async () => built,
          modify: async () => built,
          refresh: async () => built,
          listVenues: async () => venuesRow,
          getOrder: async () => built,
          listOrders: async () => ({ data: [] }),
          listTrades: async () => ({ data: [] }),
          listPositions: async () => ({ data: [] }),
          getBalance: async () => ({}),
        },
        { venue: 'hyperliquid', executionId: built.executionId },
      ),
    ).resolves.toBe(false);
  });

  it('signs a persisted Hyperliquid modify through exec_modify -> exec_submit and checks side', async () => {
    const unsigned = makeHlUnsigned(HL_MODIFY_ACTION, HL_NONCE_MODIFY, HL_MODIFY_CID);
    const built = makeDto({ intent: 'modify', unsigned, notionalUsd: 5.5 });
    const expected = expectObject(await makeHyperliquidSigner({ privateKey: EVM_KEY })(unsigned));

    rig = await connect(
      [ok(built), ok(venuesRow), ok(built), receipt(), ok(venuesRow), ok(built)],
      {
        enableTrade: true,
        execBaseUrl: EXEC_BASE,
        evmPrivateKey: EVM_KEY,
      },
    );

    const modified = await callTool(rig.client, 'exec_modify', {
      venue: 'hyperliquid',
      executionId: 'target-order-1',
      idempotencyKey: 'hl-mod-1',
      order: { price: 0.55, size: 10 },
    });
    expect(modified.isError).toBe(false);
    const modJson = parseJsonObject(modified.text);
    expect(modJson.artifactDigest).toBe(executionArtifactDigest(built));

    const submitted = await callTool(rig.client, 'exec_submit', {
      venue: 'hyperliquid',
      idempotencyKey: 'hl-mod-submit-1',
      executionId: built.executionId,
      artifactDigest: modJson.artifactDigest,
      side: 'buy',
      confirm: true,
    });
    expect(submitted.isError).toBe(false);
    expect(parseJsonObject(rig.calls[3]?.body)).toEqual({
      ...expected,
      executionId: built.executionId,
    });

    const wrongSide = await callTool(rig.client, 'exec_submit', {
      venue: 'hyperliquid',
      idempotencyKey: 'hl-mod-submit-bad-side',
      executionId: built.executionId,
      artifactDigest: modJson.artifactDigest,
      side: 'sell',
      confirm: true,
    });
    expect(wrongSide.isError).toBe(true);
    expect(wrongSide.text).toMatch(/does not match side 'sell'/);
    expect(rig.calls).toHaveLength(6);
  });

  it('signs a persisted Hyperliquid approveAgent intent and matches SDK signTypedData', async () => {
    const builtApprove = buildApproveAgent({
      hyperliquidChain: 'Mainnet',
      signatureChainId: '0xa4b1',
      agentAddress: AGENT_ADDRESS,
      agentName: 'PredictefyBot',
      nonce: 1_700_000_000_123,
    });
    const unsigned = { venue: 'hyperliquid', owner: EVM_OWNER, ...builtApprove };
    const built = makeDto({ intent: 'approveAgent', unsigned, notionalUsd: 0 });

    const sdkSigner = makeHyperliquidSigner({ privateKey: EVM_KEY });
    const expectedHex = await sdkSigner.signTypedData(builtApprove.typedData);
    const expectedR = `0x${expectedHex.slice(2, 66).toLowerCase()}`;
    const expectedS = `0x${expectedHex.slice(66, 130).toLowerCase()}`;
    const expectedV = Number.parseInt(expectedHex.slice(130, 132), 16);

    rig = await connect([ok(venuesRow), ok(built), receipt()], {
      enableTrade: true,
      execBaseUrl: EXEC_BASE,
      evmPrivateKey: EVM_KEY,
    });

    const submitted = await callTool(rig.client, 'exec_submit', {
      venue: 'hyperliquid',
      idempotencyKey: 'hl-approve-1',
      executionId: built.executionId,
      artifactDigest: executionArtifactDigest(built),
      confirm: true,
    });
    expect(submitted.isError).toBe(false);
    expect(submitted.json).toMatchObject({ signedLocally: true, submitted: true });
    expect(parseJsonObject(rig.calls.at(-1)?.body)).toEqual({
      action: builtApprove.action,
      nonce: builtApprove.nonce,
      signature: { r: expectedR, s: expectedS, v: expectedV },
      owner: EVM_OWNER,
      executionId: built.executionId,
    });
  });

  it('refuses tampered Hyperliquid approveAgent and disallowed fund-moving intents before signing', async () => {
    const builtApprove = buildApproveAgent({
      hyperliquidChain: 'Mainnet',
      signatureChainId: '0xa4b1',
      agentAddress: AGENT_ADDRESS,
      agentName: 'Bot',
      nonce: 1_700_000_000_200,
    });
    const tamperedCases: Array<{ label: string; dto: ExecutionDTO; match: RegExp }> = [
      {
        label: 'mismatched agentAddress in typedData',
        dto: makeDto({
          intent: 'approveAgent',
          notionalUsd: 0,
          unsigned: {
            venue: 'hyperliquid',
            owner: EVM_OWNER,
            ...builtApprove,
            typedData: {
              ...builtApprove.typedData,
              message: {
                ...builtApprove.typedData.message,
                agentAddress: `0x${'99'.repeat(20)}`,
              },
            },
          },
        }),
        match: /does not match the visible action/,
      },
      {
        label: 'mismatched owner',
        dto: makeDto({
          intent: 'approveAgent',
          notionalUsd: 0,
          unsigned: { venue: 'hyperliquid', owner: `0x${'88'.repeat(20)}`, ...builtApprove },
        }),
        match: /owner does not match/,
      },
      {
        label: 'non-zero notional on cancel',
        dto: makeDto({
          intent: 'cancel',
          notionalUsd: 5,
          unsigned: makeHlUnsigned(HL_CANCEL_ACTION, HL_NONCE_CANCEL, HL_CANCEL_CID),
        }),
        match: /invalid USD notional/,
      },
      {
        label: 'withdraw3 intent',
        dto: makeDto({
          intent: 'withdraw3',
          notionalUsd: 10,
          unsigned: { venue: 'hyperliquid', action: { type: 'withdraw3' }, nonce: 1 },
        }),
        match: /not an order/,
      },
    ];

    for (const tc of tamperedCases) {
      rig = await connect([ok(venuesRow), ok(tc.dto)], {
        enableTrade: true,
        execBaseUrl: EXEC_BASE,
        evmPrivateKey: EVM_KEY,
      });
      const res = await callTool(rig.client, 'exec_submit', {
        venue: 'hyperliquid',
        idempotencyKey: `hl-bad-${tc.label}`,
        executionId: tc.dto.executionId,
        artifactDigest: executionArtifactDigest(tc.dto),
        confirm: true,
      });
      expect(res.isError).toBe(true);
      expect(res.text).toMatch(tc.match);
      expect(rig.calls.map((c) => c.method)).toEqual(['GET', 'GET']);
      await rig.close();
      rig = undefined;
    }
  });

  it.each(['polymarket', 'xo', 'opinion', 'myriad', 'pred', 'predictstreet'])(
    'still refuses cancel, modify, and approveAgent intents on non-Hyperliquid venue %s',
    async (venue) => {
      const envelope = CLOB_SIGNING_ENVELOPES[venue];
      expect(envelope).toBeDefined();
      const rows = [{ venue, submit: true, gating: GATING }];
      for (const intent of ['cancel', 'modify', 'approveAgent']) {
        const built = makeDto({
          venue,
          intent,
          notionalUsd: intent === 'modify' ? 4.2 : 0,
          unsigned: { venue },
        });
        rig = await connect([ok(rows), ok(built)], {
          enableTrade: true,
          execBaseUrl: EXEC_BASE,
          evmPrivateKey: EVM_KEY,
        });
        const res = await callTool(rig.client, 'exec_submit', {
          venue,
          idempotencyKey: `refuse-${venue}-${intent}`,
          executionId: built.executionId,
          artifactDigest: executionArtifactDigest(built),
          side: 'buy',
          confirm: true,
        });
        expect(res.isError).toBe(true);
        expect(res.text).toMatch(/not an order/);
        expect(rig.calls.map((c) => c.method)).toEqual(['GET', 'GET']);
        await rig.close();
        rig = undefined;
      }
    },
  );
});

describe('Novig V3 caller-signed headers in MCP exec_submit and exec_refresh', () => {
  const ed25519Env = {
    PREDICTEFY_VENUE_CRED_NOVIG_KEY_ID: NOVIG_KEY_ID,
    PREDICTEFY_VENUE_CRED_NOVIG_PRIVATE_KEY_PEM: ED25519.privateKey,
  };
  const p256Env = {
    PREDICTEFY_VENUE_CRED_NOVIG_KEY_ID: NOVIG_KEY_ID,
    PREDICTEFY_VENUE_CRED_NOVIG_PRIVATE_KEY_PEM: P256.privateKey.replace(/\n/g, '\\n'),
  };

  it('previews dry-run and signs Ed25519 Novig-* V3 headers on exec_submit order with zero creds in body', async () => {
    const built = makeNovigV3OrderDto();
    const callerAuth = {
      venue: 'novig',
      purpose: 'submit',
      intent: 'order',
      method: 'POST',
      path: '/v3/orders',
      canonicalQuery: '',
      body: NOVIG_ORDER_BODY,
      bodyString: NOVIG_ORDER_BODY_STRING,
      bodySha256: NOVIG_ORDER_BODY_SHA256,
    };
    const acked = {
      venue: 'novig',
      executionId: NOVIG_EXEC_ID,
      status: 'acked',
      venueRef: NOVIG_ORDER_ID,
      error: null,
    };

    rig = await connect([ok(built), ok(built), ok(callerAuth), ok(acked)], {
      enableTrade: true,
      execBaseUrl: EXEC_BASE,
      venueCredentialEnv: ed25519Env,
    });

    const preview = await callTool(rig.client, 'exec_submit', {
      venue: 'novig',
      idempotencyKey: 'novig-order-1',
      executionId: NOVIG_EXEC_ID,
      confirm: false,
    });
    expect(preview.isError).toBe(false);
    expect(preview.json).toMatchObject({ data: { dryRun: true, willSubmit: false } });
    expect(rig.calls).toHaveLength(1);

    const submitted = await callTool(rig.client, 'exec_submit', {
      venue: 'novig',
      idempotencyKey: 'novig-order-1',
      executionId: NOVIG_EXEC_ID,
      confirm: true,
    });
    expect(submitted.isError).toBe(false);
    expect(submitted.json).toMatchObject({ submitted: true });
    expect(rig.calls).toHaveLength(4);
    expect(rig.calls[2]?.url).toContain(
      `/v1/exec/novig/orders/${NOVIG_EXEC_ID}/caller-auth-request?purpose=submit`,
    );

    const submitCall = rig.calls[3]!;
    expect(submitCall.method).toBe('POST');
    expect(submitCall.url).toBe(`${EXEC_BASE}/v1/exec/novig/orders/submit`);
    expect(parseJsonObject(submitCall.body)).toEqual({
      executionId: NOVIG_EXEC_ID,
      bodyString: NOVIG_ORDER_BODY_STRING,
    });
    expect(submitCall.headers['Novig-Key-Id']).toBe(NOVIG_KEY_ID);
    const ts = submitCall.headers['Novig-Timestamp']!;
    const sig = submitCall.headers['Novig-Signature']!;
    const canonical = buildNovigCanonicalString({
      timestamp: ts,
      method: 'POST',
      path: '/v3/orders',
      canonicalQuery: '',
      bodySha256: NOVIG_ORDER_BODY_SHA256,
    });
    expect(
      verify(null, Buffer.from(canonical), ED25519.publicKey, Buffer.from(sig, 'base64')),
    ).toBe(true);
    expect(submitted.text).not.toContain(NOVIG_KEY_ID);
    expect(submitted.text).not.toContain('BEGIN PRIVATE KEY');
  });

  it('signs P-256 DER Novig-* headers on exec_submit for a Novig V3 single cancel (bodyless DELETE)', async () => {
    const cancelBuilt = makeNovigV3CancelDto();
    const callerAuth = {
      venue: 'novig',
      purpose: 'submit',
      intent: 'cancel',
      method: 'DELETE',
      path: `/v3/orders/${NOVIG_ORDER_ID}`,
      canonicalQuery: '',
      bodySha256: EMPTY_SHA256,
    };
    const canceled = {
      venue: 'novig',
      executionId: NOVIG_CANCEL_ID,
      status: 'acked',
      venueRef: NOVIG_ORDER_ID,
      error: null,
    };

    rig = await connect([ok(cancelBuilt), ok(cancelBuilt), ok(callerAuth), ok(canceled)], {
      enableTrade: true,
      execBaseUrl: EXEC_BASE,
      venueCredentialEnv: p256Env,
    });

    const cancelPrep = await callTool(rig.client, 'exec_cancel', {
      venue: 'novig',
      executionId: NOVIG_EXEC_ID,
      idempotencyKey: 'novig-cancel-build-1',
    });
    expect(cancelPrep.isError).toBe(false);

    const submitted = await callTool(rig.client, 'exec_submit', {
      venue: 'novig',
      idempotencyKey: 'novig-cancel-submit-1',
      executionId: NOVIG_CANCEL_ID,
      confirm: true,
    });
    expect(submitted.isError).toBe(false);

    const submitCall = rig.calls.at(-1)!;
    expect(parseJsonObject(submitCall.body)).toEqual({ executionId: NOVIG_CANCEL_ID });
    expect(submitCall.headers['Novig-Key-Id']).toBe(NOVIG_KEY_ID);
    const canonical = buildNovigCanonicalString({
      timestamp: submitCall.headers['Novig-Timestamp']!,
      method: 'DELETE',
      path: `/v3/orders/${NOVIG_ORDER_ID}`,
      canonicalQuery: '',
      bodySha256: EMPTY_SHA256,
    });
    const derSig = Buffer.from(submitCall.headers['Novig-Signature']!, 'base64');
    expect(derSig[0]).toBe(0x30);
    expect(verify('sha256', Buffer.from(canonical), P256.publicKey, derSig)).toBe(true);
  });

  it('signs Novig-* headers on exec_submit for a Novig V3 batch cancel with exact bodyString', async () => {
    const batch = makeNovigV3BatchCancelDto();
    const callerAuth = {
      venue: 'novig',
      purpose: 'submit',
      intent: 'cancel',
      method: 'DELETE',
      path: '/v3/orders/batch',
      canonicalQuery: '',
      bodyString: batch.bodyString,
      bodySha256: batch.bodySha256,
    };
    const acked = {
      venue: 'novig',
      executionId: NOVIG_CANCEL_ID,
      status: 'acked',
      error: null,
    };

    rig = await connect([ok(batch.dto), ok(callerAuth), ok(acked)], {
      enableTrade: true,
      execBaseUrl: EXEC_BASE,
      venueCredentialEnv: ed25519Env,
    });

    const submitted = await callTool(rig.client, 'exec_submit', {
      venue: 'novig',
      idempotencyKey: 'novig-batch-cancel-1',
      executionId: NOVIG_CANCEL_ID,
      confirm: true,
    });
    expect(submitted.isError).toBe(false);
    const submitCall = rig.calls.at(-1)!;
    expect(parseJsonObject(submitCall.body)).toEqual({
      executionId: NOVIG_CANCEL_ID,
      bodyString: batch.bodyString,
    });
    const canonical = buildNovigCanonicalString({
      timestamp: submitCall.headers['Novig-Timestamp']!,
      method: 'DELETE',
      path: '/v3/orders/batch',
      canonicalQuery: '',
      bodySha256: batch.bodySha256,
    });
    expect(
      verify(
        null,
        Buffer.from(canonical),
        ED25519.publicKey,
        Buffer.from(submitCall.headers['Novig-Signature']!, 'base64'),
      ),
    ).toBe(true);
  });

  it('attaches signed Novig-* V3 headers on exec_refresh with empty body and redacts echoed errors', async () => {
    const storedAcked = {
      ...makeNovigV3OrderDto(),
      status: 'acked',
      venueRef: NOVIG_ORDER_ID,
    };
    const callerAuth = {
      venue: 'novig',
      purpose: 'refresh',
      intent: 'order',
      method: 'GET',
      path: `/v3/orders/${NOVIG_ORDER_ID}`,
      canonicalQuery: '',
      bodySha256: EMPTY_SHA256,
    };
    const refreshed = {
      venue: 'novig',
      executionId: NOVIG_EXEC_ID,
      status: 'filled',
      venueRef: NOVIG_ORDER_ID,
      fills: [],
    };

    rig = await connect([ok(callerAuth), ok(storedAcked), ok(refreshed)], {
      enableTrade: true,
      execBaseUrl: EXEC_BASE,
      venueCredentialEnv: ed25519Env,
    });

    const res = await callTool(rig.client, 'exec_refresh', {
      venue: 'novig',
      executionId: NOVIG_EXEC_ID,
    });
    expect(res.isError).toBe(false);
    expect(res.json).toMatchObject({ data: { status: 'filled', venueRef: NOVIG_ORDER_ID } });
    expect(rig.calls).toHaveLength(3);
    expect(rig.calls[0]?.url).toContain(
      `/v1/exec/novig/orders/${NOVIG_EXEC_ID}/caller-auth-request?purpose=refresh`,
    );
    expect(rig.calls[1]?.url).toBe(`${EXEC_BASE}/v1/exec/novig/orders/${NOVIG_EXEC_ID}`);

    const refreshCall = rig.calls[2]!;
    expect(refreshCall.method).toBe('POST');
    expect(refreshCall.url).toBe(`${EXEC_BASE}/v1/exec/novig/orders/${NOVIG_EXEC_ID}/refresh`);
    expect(parseJsonObject(refreshCall.body)).toEqual({});
    expect(refreshCall.headers['Novig-Key-Id']).toBe(NOVIG_KEY_ID);
    const canonical = buildNovigCanonicalString({
      timestamp: refreshCall.headers['Novig-Timestamp']!,
      method: 'GET',
      path: `/v3/orders/${NOVIG_ORDER_ID}`,
      canonicalQuery: '',
      bodySha256: EMPTY_SHA256,
    });
    expect(
      verify(
        null,
        Buffer.from(canonical),
        ED25519.publicKey,
        Buffer.from(refreshCall.headers['Novig-Signature']!, 'base64'),
      ),
    ).toBe(true);
    await rig.close();
    rig = undefined;

    // Verify an error response echoing all three signed Novig-* headers is fully redacted.
    let capturedKeyId = '';
    let capturedTs = '';
    let capturedSig = '';
    let step = 0;
    const echoErrorFetch: typeof fetch = async (_input, init) => {
      step += 1;
      if (step === 1) return ok(callerAuth);
      if (step === 2) return ok(storedAcked);
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      capturedKeyId = hdrs['Novig-Key-Id'] ?? '';
      capturedTs = hdrs['Novig-Timestamp'] ?? '';
      capturedSig = hdrs['Novig-Signature'] ?? '';
      return apiError(
        401,
        'VENUE_CREDENTIAL_REJECTED',
        `upstream rejected headers key=${capturedKeyId} ts=${capturedTs} sig=${capturedSig}`,
        { requestId: `req-${capturedSig}`, exchange: `novig-${capturedTs}` },
      );
    };
    rig = await connect([], {
      enableTrade: true,
      execBaseUrl: EXEC_BASE,
      venueCredentialEnv: ed25519Env,
      fetch: echoErrorFetch,
    });
    const errRes = await callTool(rig.client, 'exec_refresh', {
      venue: 'novig',
      executionId: NOVIG_EXEC_ID,
    });
    expect(errRes.isError).toBe(true);
    expect(capturedKeyId).toBe(NOVIG_KEY_ID);
    expect(capturedTs.length).toBeGreaterThan(0);
    expect(capturedSig.length).toBeGreaterThan(0);
    expect(errRes.text).toContain('VENUE_CREDENTIAL_REJECTED');
    expect(errRes.text).toContain('[redacted]');
    expect(errRes.text).not.toContain(capturedKeyId);
    expect(errRes.text).not.toContain(capturedTs);
    expect(errRes.text).not.toContain(capturedSig);
    expect(errRes.text).not.toContain('BEGIN PRIVATE KEY');
  });

  it('fails closed on missing, malformed, unsupported-curve, or conflicting Novig V3 credentials', async () => {
    const badEnvs: Array<{ label: string; env: Record<string, string>; match: RegExp }> = [
      { label: 'missing credentials', env: {}, match: /PREDICTEFY_VENUE_CRED_NOVIG_KEY_ID/ },
      {
        label: 'missing private key',
        env: { PREDICTEFY_VENUE_CRED_NOVIG_KEY_ID: NOVIG_KEY_ID },
        match: /PREDICTEFY_VENUE_CRED_NOVIG_PRIVATE_KEY_PEM/,
      },
      {
        label: 'non-UUID keyId',
        env: {
          PREDICTEFY_VENUE_CRED_NOVIG_KEY_ID: 'not-a-uuid',
          PREDICTEFY_VENUE_CRED_NOVIG_PRIVATE_KEY_PEM: ED25519.privateKey,
        },
        match: /valid key UUID/,
      },
      {
        label: 'garbage PEM',
        env: {
          PREDICTEFY_VENUE_CRED_NOVIG_KEY_ID: NOVIG_KEY_ID,
          PREDICTEFY_VENUE_CRED_NOVIG_PRIVATE_KEY_PEM: 'SUPER-SECRET-NOT-A-PEM',
        },
        match: /valid PEM private key/,
      },
      {
        label: 'corrupted PEM body',
        env: {
          PREDICTEFY_VENUE_CRED_NOVIG_KEY_ID: NOVIG_KEY_ID,
          PREDICTEFY_VENUE_CRED_NOVIG_PRIVATE_KEY_PEM: [
            '-----BEGIN',
            'PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----',
          ].join(' '),
        },
        match: /could not be parsed/,
      },
      {
        label: 'RSA key (not Ed25519/P-256)',
        env: {
          PREDICTEFY_VENUE_CRED_NOVIG_KEY_ID: NOVIG_KEY_ID,
          PREDICTEFY_VENUE_CRED_NOVIG_PRIVATE_KEY_PEM: RSA.privateKey,
        },
        match: /Ed25519 or P-256/,
      },
      {
        label: 'P-384 key (not P-256)',
        env: {
          PREDICTEFY_VENUE_CRED_NOVIG_KEY_ID: NOVIG_KEY_ID,
          PREDICTEFY_VENUE_CRED_NOVIG_PRIVATE_KEY_PEM: P384.privateKey,
        },
        match: /Ed25519 or P-256/,
      },
      {
        label: 'conflicting keyId aliases',
        env: {
          PREDICTEFY_VENUE_CRED_NOVIG_KEY_ID: NOVIG_KEY_ID,
          PREDICTEFY_VENUE_CRED_NOVIG_V3_KEY_ID: '11111111-1111-4111-8111-111111111111',
          PREDICTEFY_VENUE_CRED_NOVIG_PRIVATE_KEY_PEM: ED25519.privateKey,
        },
        match: /conflicting/,
      },
    ];

    const built = makeNovigV3OrderDto();
    for (const tc of badEnvs) {
      // exec_submit must refuse before calling caller-auth-request or submit.
      rig = await connect([ok(built)], {
        enableTrade: true,
        execBaseUrl: EXEC_BASE,
        venueCredentialEnv: tc.env,
      });
      const subRes = await callTool(rig.client, 'exec_submit', {
        venue: 'novig',
        idempotencyKey: `bad-sub-${tc.label}`,
        executionId: NOVIG_EXEC_ID,
        confirm: true,
      });
      expect(subRes.isError).toBe(true);
      expect(subRes.text).toMatch(tc.match);
      expect(subRes.text).not.toContain('SUPER-SECRET-NOT-A-PEM');
      expect(subRes.text).not.toContain('BEGIN PRIVATE KEY');
      expect(rig.calls.map((c) => c.method)).toEqual(['GET']);
      await rig.close();
      rig = undefined;

      // exec_refresh must refuse with zero network calls when no legacy token exists.
      rig = await connect([], {
        enableTrade: true,
        execBaseUrl: EXEC_BASE,
        venueCredentialEnv: tc.env,
      });
      const refRes = await callTool(rig.client, 'exec_refresh', {
        venue: 'novig',
        executionId: NOVIG_EXEC_ID,
      });
      expect(refRes.isError).toBe(true);
      expect(refRes.text).toMatch(tc.match);
      expect(refRes.text).not.toContain('SUPER-SECRET-NOT-A-PEM');
      expect(rig.calls).toHaveLength(0);
      await rig.close();
      rig = undefined;
    }
  });

  it('refuses a bait-and-switch mismatch between stored V3 artifact and caller-auth-request', async () => {
    const built = makeNovigV3OrderDto();
    const tamperedAuth = {
      venue: 'novig',
      purpose: 'submit',
      intent: 'order',
      method: 'POST',
      path: '/v3/orders',
      canonicalQuery: '',
      bodyString: JSON.stringify({ ...NOVIG_ORDER_BODY, qty: 9999 }),
      bodySha256: createHash('sha256')
        .update(JSON.stringify({ ...NOVIG_ORDER_BODY, qty: 9999 }))
        .digest('hex'),
    };

    rig = await connect([ok(built), ok(tamperedAuth)], {
      enableTrade: true,
      execBaseUrl: EXEC_BASE,
      venueCredentialEnv: ed25519Env,
    });

    const res = await callTool(rig.client, 'exec_submit', {
      venue: 'novig',
      idempotencyKey: 'novig-tamper-1',
      executionId: NOVIG_EXEC_ID,
      confirm: true,
    });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/does not match the stored V3 build/);
    expect(rig.calls.map((c) => c.method)).toEqual(['GET', 'GET']);
  });

  it('never signs V3 exec_submit when stored artifact is missing or unrecognized even if listVenues reports caller-signed', async () => {
    const callerSignedRows = [
      { venue: 'novig', submit: true, submissionAuth: 'caller-signed', gating: GATING },
    ];
    const missingOrUnrecognized = [
      makeDto({ executionId: NOVIG_EXEC_ID, venue: 'novig', intent: 'order', unsigned: {} }),
      makeDto({
        executionId: NOVIG_EXEC_ID,
        venue: 'novig',
        intent: 'order',
        unsigned: {
          venue: 'novig',
          intent: 'order',
          buildVersion: 1,
          request: { method: 'POST', path: '/nbx/v2/orders', body: { qty: 1 } },
        },
      }),
    ];

    for (const stored of missingOrUnrecognized) {
      rig = await connect([ok(stored), ok(callerSignedRows)], {
        enableTrade: true,
        execBaseUrl: EXEC_BASE,
        venueCredentialEnv: ed25519Env,
      });
      const res = await callTool(rig.client, 'exec_submit', {
        venue: 'novig',
        idempotencyKey: 'novig-missing-artifact-1',
        executionId: NOVIG_EXEC_ID,
        confirm: true,
      });
      expect(res.isError).toBe(true);
      expect(res.text).toContain('signature is required');
      expect(rig.calls.map((c) => c.method)).toEqual(['GET', 'GET']);
      expect(rig.calls.some((c) => c.url.includes('caller-auth-request'))).toBe(false);
      expect(rig.calls.some((c) => c.url.includes('/orders/submit'))).toBe(false);
      await rig.close();
      rig = undefined;
    }
  });

  it('refuses V3 exec_submit when caller-auth-request alters canonicalQuery or adds a body to a bodyless cancel', async () => {
    const cancelBuilt = makeNovigV3CancelDto();
    const orderBuilt = makeNovigV3OrderDto();
    const extraBody = JSON.stringify({ orderIds: [NOVIG_ORDER_ID_2] });
    const extraBodySha = createHash('sha256').update(extraBody).digest('hex');

    const cases: Array<{ label: string; stored: ExecutionDTO; auth: Record<string, unknown> }> = [
      {
        label: 'bodyless cancel with unexpected canonicalQuery',
        stored: cancelBuilt,
        auth: {
          venue: 'novig',
          purpose: 'submit',
          intent: 'cancel',
          method: 'DELETE',
          path: `/v3/orders/${NOVIG_ORDER_ID}`,
          canonicalQuery: 'force=true',
          bodySha256: EMPTY_SHA256,
        },
      },
      {
        label: 'bodyless cancel with supplied bodyString',
        stored: cancelBuilt,
        auth: {
          venue: 'novig',
          purpose: 'submit',
          intent: 'cancel',
          method: 'DELETE',
          path: `/v3/orders/${NOVIG_ORDER_ID}`,
          canonicalQuery: '',
          bodyString: extraBody,
          bodySha256: extraBodySha,
        },
      },
      {
        label: 'bodyless cancel with supplied body object only',
        stored: cancelBuilt,
        auth: {
          venue: 'novig',
          purpose: 'submit',
          intent: 'cancel',
          method: 'DELETE',
          path: `/v3/orders/${NOVIG_ORDER_ID}`,
          canonicalQuery: '',
          body: { orderIds: [NOVIG_ORDER_ID_2] },
          bodySha256: EMPTY_SHA256,
        },
      },
      {
        label: 'bodyless cancel with non-empty bodySha256',
        stored: cancelBuilt,
        auth: {
          venue: 'novig',
          purpose: 'submit',
          intent: 'cancel',
          method: 'DELETE',
          path: `/v3/orders/${NOVIG_ORDER_ID}`,
          canonicalQuery: '',
          bodySha256: extraBodySha,
        },
      },
      {
        label: 'order with unexpected canonicalQuery',
        stored: orderBuilt,
        auth: {
          venue: 'novig',
          purpose: 'submit',
          intent: 'order',
          method: 'POST',
          path: '/v3/orders',
          canonicalQuery: 'mode=override',
          bodyString: NOVIG_ORDER_BODY_STRING,
          bodySha256: NOVIG_ORDER_BODY_SHA256,
        },
      },
      {
        label: 'order missing bodyString',
        stored: orderBuilt,
        auth: {
          venue: 'novig',
          purpose: 'submit',
          intent: 'order',
          method: 'POST',
          path: '/v3/orders',
          canonicalQuery: '',
          bodySha256: EMPTY_SHA256,
        },
      },
    ];

    for (const tc of cases) {
      rig = await connect([ok(tc.stored), ok(tc.auth)], {
        enableTrade: true,
        execBaseUrl: EXEC_BASE,
        venueCredentialEnv: ed25519Env,
      });
      const res = await callTool(rig.client, 'exec_submit', {
        venue: 'novig',
        idempotencyKey: `novig-mismatch-${tc.label}`,
        executionId: tc.stored.executionId,
        confirm: true,
      });
      expect(res.isError).toBe(true);
      expect(res.text).toMatch(/REFUSED/);
      expect(rig.calls.map((c) => c.method)).toEqual(['GET', 'GET']);
      await rig.close();
      rig = undefined;
    }
  });

  it('refuses V3 exec_refresh when caller-auth-request targets a different order path or unexpected query', async () => {
    const storedAcked = {
      ...makeNovigV3OrderDto(),
      status: 'acked',
      venueRef: NOVIG_ORDER_ID,
    };
    const cases: Array<{
      label: string;
      stored: Record<string, unknown>;
      auth: Record<string, unknown>;
    }> = [
      {
        label: 'different venue order id path',
        stored: storedAcked,
        auth: {
          venue: 'novig',
          purpose: 'refresh',
          intent: 'order',
          method: 'GET',
          path: `/v3/orders/${NOVIG_ORDER_ID_2}`,
          canonicalQuery: '',
          bodySha256: EMPTY_SHA256,
        },
      },
      {
        label: 'unexpected canonicalQuery',
        stored: storedAcked,
        auth: {
          venue: 'novig',
          purpose: 'refresh',
          intent: 'order',
          method: 'GET',
          path: `/v3/orders/${NOVIG_ORDER_ID}`,
          canonicalQuery: 'includeFills=true',
          bodySha256: EMPTY_SHA256,
        },
      },
      {
        label: 'stored execution missing venueRef',
        stored: { ...makeNovigV3OrderDto(), status: 'built', venueRef: null },
        auth: {
          venue: 'novig',
          purpose: 'refresh',
          intent: 'order',
          method: 'GET',
          path: `/v3/orders/${NOVIG_ORDER_ID}`,
          canonicalQuery: '',
          bodySha256: EMPTY_SHA256,
        },
      },
      {
        label: 'stored execution is not a V3 artifact',
        stored: {
          ...makeDto({
            executionId: NOVIG_EXEC_ID,
            venue: 'novig',
            intent: 'order',
            unsigned: { venue: 'novig', buildVersion: 1 },
          }),
          status: 'acked',
          venueRef: NOVIG_ORDER_ID,
        },
        auth: {
          venue: 'novig',
          purpose: 'refresh',
          intent: 'order',
          method: 'GET',
          path: `/v3/orders/${NOVIG_ORDER_ID}`,
          canonicalQuery: '',
          bodySha256: EMPTY_SHA256,
        },
      },
    ];

    for (const tc of cases) {
      rig = await connect([ok(tc.auth), ok(tc.stored)], {
        enableTrade: true,
        execBaseUrl: EXEC_BASE,
        venueCredentialEnv: ed25519Env,
      });
      const res = await callTool(rig.client, 'exec_refresh', {
        venue: 'novig',
        executionId: NOVIG_EXEC_ID,
      });
      expect(res.isError).toBe(true);
      expect(res.text).toMatch(/REFUSED/);
      expect(rig.calls.map((c) => c.method)).toEqual(['GET', 'GET']);
      await rig.close();
      rig = undefined;
    }
  });

  it('falls back to legacy EMM v2 refresh when caller-auth-request returns 501 and callerAccessToken is set', async () => {
    rig = await connect(
      [
        apiError(501, 'NOT_IMPLEMENTED', 'legacy v2 artifact'),
        ok({ venue: 'novig', executionId: NOVIG_EXEC_ID, status: 'acked' }),
      ],
      {
        enableTrade: true,
        execBaseUrl: EXEC_BASE,
        venueCredentialEnv: { PREDICTEFY_VENUE_CRED_NOVIG_CALLER_ACCESS_TOKEN: 'legacy-bearer' },
      },
    );

    const res = await callTool(rig.client, 'exec_refresh', {
      venue: 'novig',
      executionId: NOVIG_EXEC_ID,
    });
    expect(res.isError).toBe(false);
    expect(parseJsonObject(rig.calls[1]?.body)).toEqual({ callerAccessToken: 'legacy-bearer' });
    expect(rig.calls[1]?.headers['Novig-Signature']).toBeUndefined();
  });

  it('preserves legacy EMM v2 refresh fallback on 501 when BOTH legacy and V3 credentials are configured', async () => {
    rig = await connect(
      [
        apiError(501, 'NOT_IMPLEMENTED', 'legacy v2 artifact'),
        ok({ venue: 'novig', executionId: NOVIG_EXEC_ID, status: 'acked' }),
      ],
      {
        enableTrade: true,
        execBaseUrl: EXEC_BASE,
        venueCredentialEnv: {
          ...ed25519Env,
          PREDICTEFY_VENUE_CRED_NOVIG_CALLER_ACCESS_TOKEN: 'legacy-migration-bearer',
        },
      },
    );

    const res = await callTool(rig.client, 'exec_refresh', {
      venue: 'novig',
      executionId: NOVIG_EXEC_ID,
    });
    expect(res.isError).toBe(false);
    expect(parseJsonObject(rig.calls[1]?.body)).toEqual({
      callerAccessToken: 'legacy-migration-bearer',
    });
    expect(rig.calls[1]?.body).not.toContain(NOVIG_KEY_ID);
    expect(rig.calls[1]?.body).not.toContain('BEGIN PRIVATE KEY');
    expect(rig.calls[1]?.headers['Novig-Signature']).toBeUndefined();
  });
});

describe('Adversarial boundary checks for caller-signed V3 parsers', () => {
  it('handles null, sparse arrays, bad types, extreme floats, blank IDs, and newline injection fail-closed', async () => {
    const sparse: unknown[] = [];
    sparse[3] = { venue: 'novig', buildVersion: 2 };

    for (const bad of [
      null,
      undefined,
      0,
      Number.MAX_VALUE,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '',
      '   ',
      sparse,
      { venue: 'novig', buildVersion: 1, intent: 'order', request: { path: '/v3/orders' } },
      { venue: 'novig', buildVersion: 2, intent: 'order', request: { path: '/nbx/v2/orders' } },
    ]) {
      expect(isCallerSignedV3Artifact(bad, 'novig')).toBe(false);
    }

    const badAuthCases: Array<{ purpose: 'submit' | 'refresh'; raw: unknown }> = [
      { purpose: 'submit', raw: null },
      { purpose: 'refresh', raw: null },
      { purpose: 'submit', raw: sparse },
      {
        purpose: 'submit',
        raw: { venue: 'other', purpose: 'submit', method: 'POST', path: '/v3/orders' },
      },
      {
        purpose: 'submit',
        raw: { venue: 'novig', purpose: 'refresh', method: 'POST', path: '/v3/orders' },
      },
      {
        purpose: 'submit',
        raw: { venue: 'novig', purpose: 'submit', method: 'GET', path: '/v3/orders' },
      },
      {
        purpose: 'refresh',
        raw: { venue: 'novig', purpose: 'refresh', method: 'POST', path: '/v3/orders/1' },
      },
      {
        purpose: 'submit',
        raw: {
          venue: 'novig',
          purpose: 'submit',
          method: 'POST',
          path: '/v3/orders\nDELETE /v3/all',
        },
      },
      {
        purpose: 'submit',
        raw: {
          venue: 'novig',
          purpose: 'submit',
          method: 'POST',
          path: '/v3/orders',
          canonicalQuery: 'a=1\nb=2',
        },
      },
      {
        purpose: 'refresh',
        raw: {
          venue: 'novig',
          purpose: 'refresh',
          method: 'GET',
          path: `/v3/orders/${NOVIG_ORDER_ID}`,
          canonicalQuery: 'a=1\nb=2',
        },
      },
      {
        purpose: 'submit',
        raw: {
          venue: 'novig',
          purpose: 'submit',
          method: 'POST',
          path: '/v3/orders',
          bodyString: '',
        },
      },
      {
        purpose: 'submit',
        raw: {
          venue: 'novig',
          purpose: 'submit',
          method: 'POST',
          path: '/v3/orders',
          body: { x: 1 },
        },
      },
      {
        purpose: 'submit',
        raw: {
          venue: 'novig',
          purpose: 'submit',
          method: 'POST',
          path: '/v3/orders',
          bodySha256: 'not-hex',
        },
      },
      {
        purpose: 'submit',
        raw: {
          venue: 'novig',
          purpose: 'submit',
          method: 'DELETE',
          path: `/v3/orders/${NOVIG_ORDER_ID}`,
          bodySha256: NOVIG_ORDER_BODY_SHA256,
        },
      },
      {
        purpose: 'submit',
        raw: {
          venue: 'novig',
          purpose: 'submit',
          method: 'POST',
          path: '/v3/orders',
          bodyString: NOVIG_ORDER_BODY_STRING,
          bodySha256: EMPTY_SHA256,
        },
      },
      {
        purpose: 'refresh',
        raw: {
          venue: 'novig',
          purpose: 'refresh',
          method: 'GET',
          path: `/v3/orders/${NOVIG_ORDER_ID}`,
          bodyString: '{"x":1}',
        },
      },
      {
        purpose: 'refresh',
        raw: {
          venue: 'novig',
          purpose: 'refresh',
          method: 'GET',
          path: `/v3/orders/${NOVIG_ORDER_ID}`,
          body: { x: 1 },
        },
      },
      {
        purpose: 'refresh',
        raw: {
          venue: 'novig',
          purpose: 'refresh',
          method: 'GET',
          path: '/v3/keys',
        },
      },
    ];
    for (const tc of badAuthCases) {
      expect(() => parseCallerAuthRequest(tc.raw, 'novig', tc.purpose)).toThrow(/REFUSED/);
    }

    expect(() => callerSignedCredentials({}, 'novig')).toThrow(/REFUSED/);
    expect(() =>
      callerSignedCredentials({ PREDICTEFY_VENUE_CRED_NOVIG_KEY_ID: '   ' }, 'novig'),
    ).toThrow(/REFUSED/);
    await expect(importCallerSigningKey(ED25519.publicKey, 'novig')).rejects.toThrow(/REFUSED/);
  });
});
