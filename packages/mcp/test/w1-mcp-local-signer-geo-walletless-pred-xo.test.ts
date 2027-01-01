import { afterEach, expect, it } from '@jest/globals';
import {
  CLOB_SIGNING_ENVELOPES,
  executionArtifactDigest,
  makeHyperliquidSigner,
  type ExecutionDTO,
} from '@predictefy/sdk';
import { assertSigningPermissions, isLocalSigningVenue } from '../src/local-signer.js';
import { apiError, callTool, connect, ok, type Rig } from './helpers.js';

const key = `0x${'11'.repeat(32)}`;
const eoa = makeHyperliquidSigner({ privateKey: key }).owner;
const smart = `0x${'22'.repeat(20)}`;
const zero = `0x${'00'.repeat(20)}`;
const bytes32 = `0x${'00'.repeat(32)}`;
const kernel = /^0x01845adb2c711129d4f3966735ed98a9f09fc4ce57[0-9a-f]{130}$/i;
const executionId = 'exec-1';

function build(venue: string, unsigned: unknown): ExecutionDTO {
  return {
    venue,
    executionId,
    unsigned,
    intent: 'order',
    status: 'built',
    notionalUsd: 4.2,
    submittedArtifact: null,
    venueRef: null,
    feeEstimate: null,
    error: null,
  };
}

function order(venue: string, maker = smart, signer = venue === 'xo' ? smart : eoa) {
  const pin = CLOB_SIGNING_ENVELOPES[venue]!;
  const domain = {
    name: pin.domainName,
    version: pin.domainVersion,
    chainId: pin.chainId,
    verifyingContract: pin.verifyingContracts[0],
  };
  const fields = pin.encodedType
    .slice(6, -1)
    .split(',')
    .map((pair) => {
      const [type, name] = pair.split(' ');
      return { type, name };
    });
  const common = { maker, signer, salt: '021234567890', expiration: '0', nonce: '0' };
  const amounts = { tokenId: '9', makerAmount: '4200000', takerAmount: '10000000', side: 0 };
  const message =
    venue === 'pred'
      ? {
          ...common,
          taker: zero,
          price: '420000',
          quantity: '10000000',
          questionId: bytes32,
          feeRateBps: '0',
          intent: 0,
          signatureType: 2,
        }
      : {
          ...common,
          ...amounts,
          beneficiary: zero,
          identifier: `0x${'00'.repeat(16)}`,
          metadata: bytes32,
          signatureType: 3,
        };
  return { venue, domain, types: { Order: fields }, primaryType: 'Order', message, order: message };
}

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

const options = { enableTrade: true, execBaseUrl: 'https://exec.example.test' };
const args = { executionId, idempotencyKey: 'order-key', confirm: true };
const gating = { armed: true, artifactBounds: true, geoRestricted: true };
const rows = (venue: string) => [{ venue, submit: true, gating }];
const receipt = (venue: string) => ok({ venue, executionId, status: 'acked', error: null });

it.each(['polymarket', 'limitless', 'opinion', 'predictfun'])(
  'accepts static geographic policy for %s independently of signer support',
  (venue) => {
    expect(() => assertSigningPermissions(rows(venue), venue)).not.toThrow();
    expect(() => assertSigningPermissions([{ venue, submit: false, gating }], venue)).toThrow(
      /submit/,
    );
  },
);

it('enables local signing for limitless now that 5732 provides its SDK CLOB envelope', () => {
  expect(isLocalSigningVenue('limitless')).toBe(true);
});

it('keeps the missing SDK envelope refusal for predictfun', () => {
  expect(isLocalSigningVenue('predictfun')).toBe(false);
});

it.each(['polymarket', 'opinion'])(
  'signs a verified %s build with geographic policy enabled',
  async (venue) => {
    const envelope = order(venue, eoa);
    const message = {
      maker: eoa,
      signer: eoa,
      salt: '1',
      tokenId: '9',
      makerAmount: '4200000',
      takerAmount: '10000000',
      side: 0,
      signatureType: 0,
      ...(venue === 'polymarket'
        ? { timestamp: '100', metadata: bytes32, builder: bytes32 }
        : { taker: zero, expiration: '0', nonce: '0', feeRateBps: '0' }),
    };
    const built = build(venue, { ...envelope, message, order: message });
    rig = await connect([ok(rows(venue)), ok(built), receipt(venue)], {
      ...options,
      evmPrivateKey: key,
    });
    const result = await callTool(rig.client, 'exec_submit', {
      ...args,
      venue,
      side: 'buy',
      artifactDigest: executionArtifactDigest(built),
    });
    expect(result.json).toMatchObject({ signedLocally: true, submitted: true });
  },
);

it('propagates a caller denial before signing', async () => {
  const venue = 'opinion';
  rig = await connect([ok(rows(venue)), apiError(403, 'GEO_BLOCKED', 'Caller denied')], {
    ...options,
    evmPrivateKey: key,
  });
  const result = await callTool(rig.client, 'exec_submit', {
    ...args,
    venue,
    side: 'buy',
    artifactDigest: bytes32,
  });
  expect(result.text).toContain('GEO_BLOCKED');
  expect(rig.calls.map((call) => call.method)).toEqual(['GET', 'GET']);
});

const hosted = [
  {
    venue: 'gemini',
    field: 'API_KEY',
    name: 'apiKey',
    kind: 'venue_api_key',
    unsigned: {
      venue: 'gemini',
      buildVersion: 1,
      request: '/v1/prediction-markets/order',
      body: { symbol: 'TEST', orderType: 'limit', side: 'buy' },
    },
  },
  {
    venue: 'polymarket_us',
    field: 'KEY_ID',
    name: 'keyId',
    kind: 'venue_api_key',
    unsigned: {
      venue: 'polymarket_us',
      intent: 'order',
      buildVersion: 1,
      request: { method: 'POST', path: '/v1/orders', body: { marketSlug: 'test' } },
    },
  },
  {
    venue: 'novig',
    field: 'CALLER_ACCESS_TOKEN',
    name: 'callerAccessToken',
    kind: 'access_token',
    unsigned: {
      venue: 'novig',
      intent: 'order',
      buildVersion: 2,
      request: { method: 'POST', path: '/nbx/v2/emm/orders/place', body: { qty: 10 } },
    },
  },
  {
    venue: 'kalshi',
    field: 'API_KEY_ID',
    name: 'apiKeyId',
    kind: 'venue_api_key',
    unsigned: {
      ticker: 'TEST',
      client_order_id: 'order-1',
      side: 'bid',
      count: '1.00',
      price: '0.4200',
      time_in_force: 'good_till_canceled',
      self_trade_prevention_type: 'taker_at_cross',
    },
  },
];

it.each(hosted)(
  'previews and relays $venue with only transit credentials',
  async ({ venue, field, name, kind, unsigned }) => {
    const built = build(venue, unsigned);
    const registry = [{ venue, submit: true, gating, requirements: { credentials: [{ kind }] } }];
    const prefix = `PREDICTEFY_VENUE_CRED_${venue.toUpperCase().replace('_', '')}_`;
    rig = await connect([ok(built), ok(registry), ok(built), ok(registry), receipt(venue)], {
      ...options,
      evmPrivateKey: key,
      venueCredentialEnv: { [prefix + field]: 'transit-value', [prefix + 'SIGNATURE']: 'ignored' },
    });
    const preview = await callTool(rig.client, 'exec_submit', { ...args, venue, confirm: false });
    expect(preview.json).toMatchObject({ data: { dryRun: true, signaturePresent: false } });
    expect(rig.calls.every((call) => call.method === 'GET')).toBe(true);
    const result = await callTool(rig.client, 'exec_submit', { ...args, venue });
    expect(result.json).toMatchObject({ submitted: true });
    expect(result.text).not.toContain('transit-value');
    expect(JSON.parse(rig.calls.at(-1)!.body!)).toEqual({ executionId, [name]: 'transit-value' });
  },
);

it.each([
  'polymarket',
  'limitless',
  'opinion',
  'predictfun',
  'myriad',
  'sxbet',
  'pred',
  'xo',
  'hyperliquid',
  'pascal',
  'rain',
])('requires a client signature on %s', async (venue) => {
  rig = await connect([ok(build(venue, { venue, unsignedRelay: true, message: {} }))], options);
  const result = await callTool(rig.client, 'exec_submit', { ...args, venue });
  expect(result.text).toContain('signature is required');
  expect(rig.calls).toHaveLength(1);
});

it.each([
  { unsigned: null },
  { unsigned: [] },
  { unsigned: { venue: 'other' } },
  { executionId: ' ' },
  { status: 'failed' },
  { dryRun: true },
  { venue: 'other' },
  { intent: 'modify' },
])('rejects malformed or mismatched stored orders %j', async (changes) => {
  const venue = 'gemini';
  rig = await connect([ok({ ...build(venue, hosted[0]!.unsigned), ...changes })], options);
  const result = await callTool(rig.client, 'exec_submit', { ...args, venue });
  expect(result.text).toContain('signature is required');
  expect(rig.calls).toHaveLength(1);
});

it.each([
  { submissionAuth: 'caller-signed' },
  { requirements: { credentials: [] } },
  { requirements: { credentials: [null] } },
  { requirements: { credentials: [{ kind: 'wallet_signer' }] } },
])('rejects unverified transit authorization %j', async (changes) => {
  const venue = 'kalshi';
  const row = {
    venue,
    submit: true,
    gating,
    requirements: { credentials: [{ kind: 'venue_api_key' }] },
    ...changes,
  };
  rig = await connect([ok(build(venue, hosted[3]!.unsigned)), ok([row])], options);
  const result = await callTool(rig.client, 'exec_submit', { ...args, venue });
  expect(result.text).toContain('signature is required');
  expect(rig.calls).toHaveLength(2);
});

it('uses the PRED Safe for build and submit, with the EOA only on build', async () => {
  const venue = 'pred';
  const built = build(venue, order(venue));
  rig = await connect([ok(built), ok(rows(venue)), ok(built), receipt(venue)], {
    ...options,
    evmPrivateKey: key,
    venueCredentialEnv: {
      PREDICTEFY_VENUE_CRED_PRED_API_KEY: 'test-api',
      PREDICTEFY_VENUE_CRED_PRED_SAFE_ADDRESS: smart,
      PREDICTEFY_VENUE_CRED_PRED_SIGNER: zero,
    },
  });
  const prep = await callTool(rig.client, 'exec_prepare', {
    venue,
    idempotencyKey: 'build-key',
    order: { owner: smart, safeAddress: smart },
  });
  expect(prep.isError).toBe(false);
  expect(JSON.parse(rig.calls[0]!.body!)).toEqual({ owner: smart, signer: eoa });
  const result = await callTool(rig.client, 'exec_submit', {
    ...args,
    venue,
    owner: smart,
    safeAddress: smart,
    side: 'buy',
    artifactDigest: executionArtifactDigest(built),
  });
  expect(result.json).toMatchObject({ signedLocally: true, submitted: true });
  expect(JSON.parse(rig.calls.at(-1)!.body!)).toEqual({
    executionId,
    owner: smart,
    apiKey: 'test-api',
    signature: expect.stringMatching(/^0x[0-9a-f]{130}$/i),
  });
});

it('refuses the signing EOA for a PRED Safe before build', async () => {
  rig = await connect([], { ...options, evmPrivateKey: key });
  const result = await callTool(rig.client, 'exec_prepare', {
    venue: 'pred',
    idempotencyKey: 'build-key',
    order: { owner: eoa },
  });
  expect(result.text).toMatch(/Safe owner/);
  expect(rig.calls).toHaveLength(0);
});

it.each([
  [zero, eoa],
  [smart, zero],
])('rejects a mismatched PRED maker or signer (%s, %s)', async (maker, signer) => {
  const venue = 'pred';
  const built = build(venue, order(venue, maker, signer));
  rig = await connect([ok(rows(venue)), ok(built)], { ...options, evmPrivateKey: key });
  const result = await callTool(rig.client, 'exec_submit', {
    ...args,
    venue,
    owner: smart,
    side: 'buy',
    artifactDigest: executionArtifactDigest(built),
  });
  expect(result.isError).toBe(true);
  expect(rig.calls).toHaveLength(2);
});

it('relays the XO Kernel validator and 65-byte owner signature together', async () => {
  const venue = 'xo';
  const built = build(venue, order(venue));
  rig = await connect([ok(rows(venue)), ok(built), receipt(venue)], {
    ...options,
    evmPrivateKey: key,
  });
  const result = await callTool(rig.client, 'exec_submit', {
    ...args,
    venue,
    owner: smart,
    side: 'buy',
    artifactDigest: executionArtifactDigest(built),
  });
  expect(result.json).toMatchObject({ signedLocally: true, submitted: true });
  expect(JSON.parse(rig.calls.at(-1)!.body!)).toMatchObject({
    owner: smart,
    signature: expect.stringMatching(kernel),
  });
});
