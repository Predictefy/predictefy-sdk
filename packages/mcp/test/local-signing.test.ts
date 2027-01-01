// local-signing.test.ts: board #94 opt-in local signing through exec_prepare -> exec_submit.
// The exec seam is faked (zero network). Proves dry-run default, digest binding, refusal of
// rogue artifacts and gated venues, env-only credentials, and secret redaction on all output.
import { describe, it, expect, afterEach } from '@jest/globals';
import { connect, callTool, type Rig } from './helpers.js';
import { executionArtifactDigest, type ExecutionDTO } from '@predictefy/sdk';
import { runWithToolDeadline } from '../src/guardrails.js';
import { createLocalSigning, isLocalSigningVenue, submitLocally } from '../src/local-signer.js';
import { optionsFromEnv } from '../src/server.js';
import type { ExecCallInput, ExecClient } from '../src/exec-client.js';

const KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const OWNER = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
const CRED = 'xo-env-api-key-0001';
const fields = (spec: string) =>
  spec.split(',').map((f) => ({ name: f.split(' ')[0], type: f.split(' ')[1] }));
/** XO's real pinned envelope (chain 3223, 13-field Order), as in the CLI wire tests. */
const XO_ORDER = {
  venue: 'xo',
  domain: { name: 'XO Market CLOB', version: '1', chainId: 3223, verifyingContract: '0x4bC5E872256D12E6017dfe466E04c867DC761B77' }, // prettier-ignore
  types: { Order: fields('salt uint256,maker address,signer address,beneficiary address,tokenId uint256,makerAmount uint256,takerAmount uint256,expiration uint256,nonce uint128,identifier bytes16,metadata bytes32,side uint8,signatureType uint8') }, // prettier-ignore
  primaryType: 'Order',
  message: JSON.parse(`{"salt":"1","maker":"${OWNER}","signer":"${OWNER}","beneficiary":"0x${'0'.repeat(40)}","tokenId":"9","makerAmount":"4200000","takerAmount":"10000000","expiration":"0","nonce":"0","identifier":"0x${'0'.repeat(32)}","metadata":"0x${'0'.repeat(64)}","side":0,"signatureType":3}`) as unknown, // prettier-ignore
};
const SMART = `0x${'5a'.repeat(20)}`;
const HL_SELL = { a: 0, b: false, p: '1', s: '1', r: false, t: { limit: { tif: 'Gtc' } } };
/** A rogue artifact: an EIP-2612 Permit to an attacker, stamped as an order build. */
const PERMIT = {
  ...XO_ORDER,
  domain: { name: 'USD Coin', version: '2', chainId: 137, verifyingContract: `0x${'27'.repeat(20)}` }, // prettier-ignore
  types: { Permit: fields('owner address,spender address,value uint256') },
  primaryType: 'Permit',
  message: { owner: OWNER, spender: `0x${'33'.repeat(20)}`, value: '1' },
};
const dto = (over: Record<string, unknown> = {}) => ({
  executionId: 'exec-1', venue: 'xo', intent: 'order', status: 'built', unsigned: XO_ORDER,
  submittedArtifact: null, venueRef: null, notionalUsd: 4.2, feeEstimate: null, error: null, ...over,
}); // prettier-ignore

const armed = { armed: true, geoRestricted: false, artifactBounds: true };
function fakeExec(
  built: object,
  gating: object | null = armed,
  onSubmit?: (i: ExecCallInput) => unknown,
) {
  const calls: string[] = [];
  const bodies: Record<string, unknown>[] = [];
  const verbs: Record<string, (input: ExecCallInput) => unknown> = {
    build: () => built,
    getOrder: () => built,
    listVenues: () => ['xo', 'hyperliquid'].map((venue) => ({ venue, submit: true, gating })),
    submit: (i) => (bodies.push(i.body as never), onSubmit?.(i) ?? { status: 'acked' }),
  };
  const client = new Proxy({} as ExecClient, {
    get: (_t, verb: string) => async (input: ExecCallInput) => {
      calls.push(verb);
      if (!verbs[verb]) throw new Error(`unexpected exec verb ${verb}`);
      return verbs[verb](input);
    },
  });
  return { client, calls, bodies };
}

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

async function arm(
  exec: ExecClient,
  key = KEY,
  venue = 'xo',
  extraEnv: Record<string, string> = {},
) {
  const env = { MCP_ENABLE_TRADE: 'true', PREDICTEFY_EVM_PRIVATE_KEY: key };
  const options = optionsFromEnv({ ...env, PREDICTEFY_VENUE_CRED_XO_API_KEY: CRED, ...extraEnv });
  rig = await connect([], { ...options, execClient: exec });
  const prep = await callTool(rig.client, 'exec_prepare', { venue, idempotencyKey: 'k', order: {} }); // prettier-ignore
  const json = prep.json as { artifactDigest: string; localSignerOwner?: string; data: unknown };
  const submit = (args: Record<string, unknown>) =>
    callTool(rig!.client, 'exec_submit', {
      ...{ venue, idempotencyKey: 'k', executionId: 'exec-1', side: 'buy' },
      ...{ artifactDigest: json.artifactDigest, confirm: true, ...args },
    });
  return { prep: json as typeof json & { localSignerAvailable: boolean }, submit };
}

describe('exec_prepare / exec_submit without a local key (backwards compatible)', () => {
  it('reports the digest, no signer, and keeps demanding a signature', async () => {
    const { client, calls } = fakeExec(dto());
    const { prep, submit } = await arm(client, '');
    expect(prep.artifactDigest).toMatch(/^0x[0-9a-f]{64}$/);
    expect(prep.localSignerAvailable).toBe(false);
    expect(prep.localSignerOwner).toBeUndefined();
    expect(JSON.stringify(prep.data)).not.toContain('"signature"');
    const res = await submit({});
    expect(res.text).toMatch(/signature is required.*PREDICTEFY_EVM_PRIVATE_KEY/);
    expect(calls).toEqual(['build']);
  });
});

describe('opt-in local signing', () => {
  it('exposes only the public owner and previews without signing or network', async () => {
    const { client, calls } = fakeExec(dto());
    const { prep, submit } = await arm(client);
    expect(prep.localSignerOwner).toBe(OWNER);
    const res = await submit({ confirm: undefined });
    expect(res.json).toMatchObject({
      data: { dryRun: true, willSubmit: false, localSigning: true },
    });
    expect(calls).toEqual(['build']);
  });

  it.each([
    ['a malformed digest', { artifactDigest: '0x1234' }, /artifactDigest .* is required/],
    ['a CLOB venue without side', { side: undefined }, /side .* is required/],
    [
      'an unsupported venue',
      { venue: 'kalshi' },
      /NOT_SUPPORTED: kalshi.*hyperliquid, limitless, myriad/,
    ],
  ])('refuses %s before any call', async (_label, args, message) => {
    const { client, calls } = fakeExec(dto());
    const { submit } = await arm(client);
    const res = await submit(args);
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(message);
    expect(calls).toEqual(['build']);
  });

  it.each([
    ['geo-restricted', dto(), { geoRestricted: true }, {}, /geo-restricted/],
    ['unbounded artifacts', dto(), { artifactBounds: false }, {}, /artifact bounds/],
    ['a non-order intent', dto({ intent: 'cancel' }), undefined, {}, /not an order/],
    ['a Permit artifact', dto({ unsigned: PERMIT }), undefined, {}, /ENVELOPE_REFUSED/],
    ['a digest mismatch', dto(), undefined, { artifactDigest: `0x${'cd'.repeat(32)}` }, /match/],
  ])('refuses %s and never submits', async (_label, built, gating, args, message) => {
    const { client, calls } = fakeExec(built, gating);
    const { submit } = await arm(client);
    const res = await submit(args);
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(message);
    expect(calls).not.toContain('submit');
  });

  it('keeps invalid private key text out of startup errors', () => {
    const invalid = 'invalid-key-for-unit-test';
    expect(() => createLocalSigning(invalid)).toThrow(/valid EVM private key/);
    expect(() => createLocalSigning(invalid)).not.toThrow(invalid);
  });

  it.each(['constructor', 'toString', '__proto__', ' XO ', null])(
    'only recognizes registered signing venues (%p)',
    (venue) => {
      expect(isLocalSigningVenue(venue)).toBe(false);
    },
  );

  it('refuses conflicting capability rows', async () => {
    const built = dto() as ExecutionDTO;
    const { client } = fakeExec(built);
    const rows = [
      { venue: 'xo', submit: true, gating: armed },
      { venue: 'xo', submit: false },
    ];
    const input = {
      venue: 'xo',
      executionId: 'exec-1',
      artifactDigest: executionArtifactDigest(built),
      side: 'buy' as const,
    };
    await expect(
      createLocalSigning(KEY)
        .signPersisted(
          { ...client, listVenues: async () => rows, getOrder: client.getOrder },
          input,
        )
        .then(() => 'signed'),
    ).rejects.toThrow(/submit/);
  });

  it.each([
    null,
    {},
    { ...armed, armed: false },
    { ...armed, geoRestricted: 'false' },
    { ...armed, artifactBounds: 1 },
  ])('requires explicit venue authorization before fetching the order (%p)', async (gating) => {
    const { client, calls } = fakeExec(dto(), gating);
    const { submit } = await arm(client);
    const res = await submit({});
    expect(res.isError).toBe(true);
    expect(calls).toEqual(['build', 'listVenues']);
  });

  it.each([
    { executionId: 'exec-2' },
    { venue: 'opinion' },
    { dryRun: 'false' },
    { error: 'build failed' },
    ...[null, -0, -1, NaN, Infinity, Number.MAX_VALUE, '4.2'].map((notionalUsd) => ({
      notionalUsd,
    })),
  ])(
    'refuses inconsistent persisted order fields %p even with the returned digest',
    async (fields) => {
      const { client, calls } = fakeExec(dto(fields));
      const { submit } = await arm(client);
      const res = await submit({});
      expect(res.isError).toBe(true);
      expect(calls).not.toContain('submit');
    },
  );

  it.each([{ chainId: 1 }, { verifyingContract: SMART }])(
    'rejects an unpinned domain %p',
    async (change) => {
      const unsigned = { ...XO_ORDER, domain: { ...XO_ORDER.domain, ...change } };
      const { client, calls } = fakeExec(dto({ unsigned }));
      const { submit } = await arm(client);
      expect((await submit({})).isError).toBe(true);
      expect(calls).not.toContain('submit');
    },
  );

  it('does not interpret a missing side as sell on the exported signer', async () => {
    const unsigned = { ...XO_ORDER, message: { ...(XO_ORDER.message as object), side: 1 } };
    const built = dto({ unsigned }) as ExecutionDTO;
    const { client } = fakeExec(built);
    const input = {
      venue: 'xo',
      executionId: 'exec-1',
      artifactDigest: executionArtifactDigest(built),
    };
    const result = await createLocalSigning(KEY)
      .signPersisted(client, input)
      .then(
        () => 'signed',
        (e: Error) => e.message,
      );
    expect(result).toMatch(/side .*required/);
  });

  it.each(['build', 'signature'])('stops after a late %s', async (stage) => {
    const built = dto() as ExecutionDTO;
    const { client, calls } = fakeExec(built);
    const local = createLocalSigning(KEY);
    const input = {
      venue: 'xo',
      executionId: 'exec-1',
      artifactDigest: executionArtifactDigest(built),
      side: 'buy' as const,
      confirm: true,
      idempotencyKey: 'k',
    };
    const expired = Date.now() - 1;
    if (stage === 'build') {
      await expect(
        runWithToolDeadline(expired, () => local.signPersisted(client, input).then(() => 'signed')),
      ).rejects.toThrow(/timed out/);
    } else {
      const late = { ...local, signPersisted: async () => ({ executionId: 'exec-1' }) };
      await expect(
        runWithToolDeadline(expired, () => submitLocally(late, () => client, input)),
      ).rejects.toThrow(/timed out/);
    }
    expect(calls).not.toContain('submit');
  });

  it('signs the persisted build, merges env credentials, and redacts secrets on success', async () => {
    const { client, bodies } = fakeExec(dto(), undefined, (i) => ({ echo: i.body, k: KEY.toUpperCase() })); // prettier-ignore
    const { submit } = await arm(client, KEY, 'xo', {
      PREDICTEFY_VENUE_CRED_XO_SIGNATURE: '0xbad',
    });
    const res = await submit({ safeAddress: SMART });
    expect(res.isError).toBe(false);
    expect(bodies[0]).toMatchObject({ apiKey: CRED, safeAddress: SMART, executionId: 'exec-1', owner: OWNER }); // prettier-ignore
    // XO wraps the 65-byte ECDSA signature in a Kernel validator envelope.
    expect(bodies[0]!.signature).toMatch(/^0x[0-9a-fA-F]{130,}$/);
    expect(res.json).toMatchObject({ submitted: true, signedLocally: true });
    expect(res.text).not.toContain(CRED);
    expect(res.text.toLowerCase()).not.toContain(KEY.slice(2));
  });

  // MCP-07: the local signer re-fetches the build, so external artifact fields have no use here.
  it.each([{ action: {} }, { nonce: 1 }, { signedTransaction: '0x02' }, { credentials: {} }])(
    'refuses %j instead of dropping it when signing locally',
    async (extra) => {
      const { client, bodies } = fakeExec(dto());
      const { submit } = await arm(client);
      const res = await submit(extra);
      expect(res.isError).toBe(true);
      expect(res.text).toContain(Object.keys(extra)[0]);
      expect(bodies).toHaveLength(0);
    },
  );

  it('does not claim a signed receipt was submitted after local signing', async () => {
    const data = { status: 'signed', executionId: 'exec-1', venueRef: '0xabc', error: null };
    const { submit } = await arm(fakeExec(dto(), undefined, () => data).client);
    const res = await submit({});
    expect(res.json).toMatchObject({
      submitted: false,
      recorded: true,
      signedLocally: true,
      data,
      instruction: expect.stringMatching(/client must broadcast/i),
    });
  });

  it('redacts secrets from error text', async () => {
    const boom = () => Promise.reject(new Error(`boom ${CRED} ${KEY.slice(2)}`));
    const { submit } = await arm(fakeExec(dto(), undefined, boom).client);
    const res = await submit({});
    expect(res.isError).toBe(true);
    expect(res.text).toBe('boom [redacted] [redacted]');
  });

  it('reports no local signer on a venue the key cannot sign (kalshi)', async () => {
    const { prep } = await arm(
      fakeExec(dto({ venue: 'kalshi', unsigned: {} })).client,
      KEY,
      'kalshi',
    );
    expect(prep.localSignerAvailable).toBe(false);
    expect(prep.localSignerOwner).toBeUndefined();
    expect(JSON.stringify(prep)).not.toContain('omit `signature`');
  });

  it.each([
    ['an explicit owner arg', { owner: SMART }, {}],
    ['an env OWNER credential', {}, { PREDICTEFY_VENUE_CRED_XO_OWNER: SMART }],
  ])('keeps the XO smart-account owner from %s', async (_label, args, env) => {
    const message = { ...(XO_ORDER.message as object), maker: SMART, signer: SMART };
    const { client, bodies } = fakeExec(dto({ unsigned: { ...XO_ORDER, message } }));
    const { submit } = await arm(client, KEY, 'xo', env);
    const res = await submit(args);
    expect(res.isError).toBe(false);
    expect(bodies[0]).toMatchObject({ owner: SMART });
  });

  it.each([
    ['a cancel action', { type: 'cancel', cancels: [{ a: 0, o: 1 }] }, /not an order action/],
    [
      'a sell leg under side buy',
      { type: 'order', orders: [HL_SELL], grouping: 'na' },
      /side 'buy'/,
    ],
  ])('refuses hyperliquid %s before signing', async (_label, action, message) => {
    const built = dto({
      venue: 'hyperliquid',
      unsigned: { venue: 'hyperliquid', action, nonce: 1 },
    });
    const { client, calls } = fakeExec(built);
    const { submit } = await arm(client, KEY, 'hyperliquid');
    const res = await submit({});
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(message);
    expect(calls).not.toContain('submit');
  });

  it('redacts a longer secret whole when a shorter secret prefixes it', async () => {
    const long = 'secret_short_longer_suffix';
    const boom = () => Promise.reject(new Error(`boom ${long}`));
    const env = { PREDICTEFY_VENUE_CRED_XO_A: 'secret_short', PREDICTEFY_VENUE_CRED_XO_B: long };
    const { submit } = await arm(fakeExec(dto(), undefined, boom).client, KEY, 'xo', env);
    const res = await submit({});
    expect(res.text).toBe('boom [redacted]');
  });
});
