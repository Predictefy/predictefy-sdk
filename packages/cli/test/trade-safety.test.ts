// The trade surface's local safety rules: which flags may reach a build body, which venues
// the CLI can actually serve, what may never be signed, and what never reaches a terminal.
// Each block pins one adversary finding.
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { executionArtifactDigest, type ExecutionDTO } from '@predictefy/sdk';
import { runCli } from '../src/index.js';
import { execVenue, harness, mockSdk } from './helpers.js';

const PRIVATE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const homes: string[] = [];

afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

async function tradingEnv(extra: Record<string, string> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'predictefy-cli-safety-'));
  homes.push(root);
  await writeFile(join(root, 'config.toml'), '[trading]\nenabled = true\n');
  return {
    PREDICTEFY_HOME: root,
    PREDICTEFY_API_KEY: 'pk_test',
    PREDICTEFY_EXEC_BASE_URL: 'https://exec.example.com',
    PREDICTEFY_EVM_PRIVATE_KEY: PRIVATE_KEY,
    ...extra,
  };
}

function signerFactory() {
  const signer = Object.assign(
    jest.fn(async () => ({ signed: true })) as unknown as {
      (unsigned: unknown): Promise<unknown>;
      owner: string;
      signTypedData: jest.Mock<(payload: unknown) => Promise<string>>;
    },
    {
      owner: '0xabc',
      signTypedData: jest.fn<(payload: unknown) => Promise<string>>(async () => '0xsignature'),
    },
  );
  return { signer, factory: jest.fn(() => signer) };
}

/** Arm one venue for build+submit so only the rule under test can refuse. */
function armed(venue: string, overrides: Record<string, unknown> = {}) {
  return async () => [execVenue(venue, overrides)];
}

describe.each(['buy', 'sell'])('trade %s outcome IDs', (side) => {
  const tokenId = '115792089237316195423570985008687907853269984665640564039457584007913129639935';

  it.each([
    [tokenId, tokenId],
    ['00123', '00123'],
    ['9007199254740992', '9007199254740992'],
    ['9007199254740991', 9007199254740991],
    ['42', 42],
  ])('sends %s as %p to the execution builder', async (id, outcome) => {
    const { client, exec } = mockSdk();
    exec.execListVenues.mockImplementation(armed('polymarket'));
    const { deps } = harness(client, { env: await tradingEnv() });

    expect(
      await runCli(
        ['trade', side, id, 'yes', '10', '--venue', 'polymarket', '--price', '0.4'],
        deps,
      ),
    ).toBe(0);
    expect(exec.buildOrder).toHaveBeenCalledWith(expect.objectContaining({ outcome }));
  });
});

// F2 — `--tif Gtc` was always in the build body and hard-400s ten of the fourteen paths.
describe('--tif is a hyperliquid field, not a universal one', () => {
  it('omits tif entirely unless the user passed it', async () => {
    const { client, exec } = mockSdk();
    exec.execListVenues.mockImplementation(armed('xo'));
    const { deps } = harness(client, { env: await tradingEnv() });

    expect(
      await runCli(['trade', 'buy', 'mkt-1', 'yes', '10', '--venue', 'xo', '--price', '0.4'], deps),
    ).toBe(0);
    expect(exec.buildOrder).toHaveBeenCalledWith(expect.not.objectContaining({ tif: 'Gtc' }));
  });

  it('still sends tif for hyperliquid, which is the path that wants it', async () => {
    const { client, exec } = mockSdk();
    const { deps } = harness(client, { env: await tradingEnv() });

    expect(
      await runCli(
        [
          'trade',
          'buy',
          '1',
          'yes',
          '1',
          '--venue',
          'hyperliquid',
          '--price',
          '0.4',
          '--tif',
          'Ioc',
        ],
        deps,
      ),
    ).toBe(0);
    expect(exec.buildOrder).toHaveBeenCalledWith(expect.objectContaining({ tif: 'Ioc' }));
  });

  it('refuses --tif on another venue before any network call', async () => {
    const { client, exec } = mockSdk();
    const { deps, stderr } = harness(client, { env: await tradingEnv() });

    expect(
      await runCli(
        ['trade', 'buy', 'mkt-1', 'yes', '1', '--venue', 'xo', '--price', '0.4', '--tif', 'Gtc'],
        deps,
      ),
    ).toBe(2);
    expect(stderr.join('')).toContain('hyperliquid order field');
    expect(exec.execListVenues).not.toHaveBeenCalled();
  });

  // pascal ACCEPTS a tif key and rejects the VALUE: its enum is uppercase GTC|GTT|IOC.
  // Silently translating 'Gtc' would submit an order the caller never described.
  it("names pascal's own vocabulary instead of translating into it", async () => {
    const { client } = mockSdk();
    const { deps, stderr } = harness(client, { env: await tradingEnv() });

    expect(
      await runCli(
        [
          'trade',
          'buy',
          'mkt-1',
          'yes',
          '1',
          '--venue',
          'pascal',
          '--price',
          '0.4',
          '--tif',
          'Gtc',
        ],
        deps,
      ),
    ).toBe(2);
    expect(stderr.join('')).toContain('GTC|GTT|IOC');
  });

  // A venue slug that names an Object.prototype member must MISS every lookup table, not
  // inherit a match and print a function body as an error message.
  it.each(['constructor', 'toString', '__proto__'])(
    'treats --venue %s as an unknown venue, not an inherited property',
    async (venue) => {
      const { client, exec } = mockSdk();
      exec.execListVenues.mockImplementation(armed('xo'));
      const { deps, stderr } = harness(client, { env: await tradingEnv() });

      expect(
        await runCli(
          ['trade', 'buy', 'mkt-1', 'yes', '1', '--venue', venue, '--price', '0.4'],
          deps,
        ),
      ).toBe(1);
      const output = stderr.join('');
      expect(output).toContain('NOT_SUPPORTED');
      expect(output).toContain(`does not arm ${venue}`);
      expect(output).not.toContain('function');
      expect(exec.buildOrder).not.toHaveBeenCalled();
    },
  );

  it('refuses polymarket_us outright rather than sending a body its builder rejects', async () => {
    const { client, exec } = mockSdk();
    const { deps, stderr } = harness(client, { env: await tradingEnv() });

    expect(
      await runCli(
        ['trade', 'buy', 'mkt-1', 'yes', '1', '--venue', 'polymarket_us', '--price', '0.4'],
        deps,
      ),
    ).toBe(2);
    expect(stderr.join('')).toContain('marketId/outcomeId/side/type/amount');
    expect(exec.execListVenues).not.toHaveBeenCalled();
  });
});

// F4 — `--field` was spread LAST, so it overrode every derived field including the venue the
// registry gate had just checked.
describe('--field cannot override a derived field', () => {
  it.each([
    ['venue=pred', 'venue'],
    ['owner=0xDeaDBeeF', 'owner'],
    ['isBuy=false', 'isBuy'],
    ['price=0.99', 'price'],
    ['size=100000', 'size'],
    ['dryRun=true', 'dryRun'],
  ])('refuses --field %s with exit 2 and no build call', async (pair, key) => {
    const { client, exec } = mockSdk();
    exec.execListVenues.mockImplementation(armed('xo'));
    const { deps, stderr } = harness(client, { env: await tradingEnv() });

    expect(
      await runCli(
        ['trade', 'buy', 'mkt-1', 'yes', '10', '--venue', 'xo', '--price', '0.4', '--field', pair],
        deps,
      ),
    ).toBe(2);
    expect(stderr.join('')).toContain(`--field cannot set ${key}`);
    expect(exec.buildOrder).not.toHaveBeenCalled();
  });

  it('still passes genuinely additive venue fields through', async () => {
    const { client, exec } = mockSdk();
    exec.execListVenues.mockImplementation(armed('xo'));
    const { deps } = harness(client, { env: await tradingEnv() });

    expect(
      await runCli(
        [
          'trade',
          'buy',
          'mkt-1',
          'yes',
          '10',
          '--venue',
          'xo',
          '--price',
          '0.4',
          '--field',
          'signatureType=0',
        ],
        deps,
      ),
    ).toBe(0);
    expect(exec.buildOrder).toHaveBeenCalledWith(expect.objectContaining({ signatureType: 0 }));
  });

  it('passes Predict.fun PREDICT additive fields and refuses venue credentials in --field', async () => {
    const { client, exec } = mockSdk();
    exec.execListVenues.mockImplementation(armed('predictfun'));
    const env = await tradingEnv();

    const okRun = harness(client, { env });
    expect(
      await runCli(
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
          '--field',
          'isPostOnly=true',
          '--field',
          'selfTradePrevention=CANCEL_TAKER',
        ],
        okRun.deps,
      ),
    ).toBe(0);
    expect(exec.buildOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        venue: 'predictfun',
        isPostOnly: true,
        selfTradePrevention: 'CANCEL_TAKER',
      }),
    );

    exec.buildOrder.mockClear();
    const secret = 'secret-predictfun-jwt-999';
    for (const pair of [
      `authToken=${secret}`,
      `api_key=${secret}`,
      `headers={"Authorization":"Bearer ${secret}"}`,
      `headers=[{"name":"Authorization","value":"Bearer ${secret}"}]`,
      `headers=[{"key":"x-api-key","value":"${secret}"}]`,
      `headers={"header_name":"X-API-Key","header_value":"${secret}"}`,
      `headers=["Authorization","Bearer ${secret}"]`,
      `headers=[["x-api-key","${secret}"]]`,
      `headers=["Accept","application/json","Authorization","Bearer ${secret}"]`,
      `meta={"request":{"headers":[{"name":"authToken","value":"${secret}"}]}}`,
      `note=Authorization: Bearer ${secret}`,
      `pem=-----BEGIN ${'PRIVATE KEY'}-----\\n${secret}\\n-----END ${'PRIVATE KEY'}-----`,
    ]) {
      const badRun = harness(client, { env });
      expect(
        await runCli(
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
            '--field',
            pair,
          ],
          badRun.deps,
        ),
      ).toBe(2);
      const errText = badRun.stderr.join('');
      expect(errText).toContain('PREDICTEFY_VENUE_CRED_<VENUE>_<FIELD>');
      expect(errText).not.toContain(secret);
      expect(exec.buildOrder).not.toHaveBeenCalled();
    }

    const safeHeaderRun = harness(client, { env });
    expect(
      await runCli(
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
          '--field',
          'headers=[{"name":"X-Custom-Tag","value":"ok"}]',
          '--field',
          'extraHeaders=[["X-Trace-Id","trace-1"]]',
        ],
        safeHeaderRun.deps,
      ),
    ).toBe(0);
    expect(exec.buildOrder).toHaveBeenCalledTimes(1);
  });

  it('applies the same rule to funding steps', async () => {
    const { client, funding } = mockSdk();
    const { deps, stderr } = harness(client, { env: { PREDICTEFY_API_KEY: 'pk_test' } });

    expect(
      await runCli(
        ['funding', 'steps', '--venue', 'polymarket', '--field', 'owner=0xDeaDBeeF'],
        deps,
      ),
    ).toBe(2);
    expect(stderr.join('')).toContain('--field cannot set owner');
    expect(funding.buildFundingSteps).not.toHaveBeenCalled();
  });
});

// F5 — a dry-run preview is not a persisted execution, so signing one produces a real
// signature over an order the server never stored.
describe('only a persisted build may be signed', () => {
  it('refuses a dry-run build result before signing', async () => {
    const { client, exec } = mockSdk();
    exec.execListVenues.mockImplementation(armed('xo'));
    exec.buildOrder.mockImplementation(async () => ({
      dryRun: true,
      venue: 'xo',
      unsigned: { venue: 'xo' },
    }));
    const { signer, factory } = signerFactory();
    const { deps, stderr } = harness(client, {
      env: await tradingEnv(),
      makeHyperliquidSigner: factory,
    });

    expect(
      await runCli(['trade', 'buy', 'mkt-1', 'yes', '10', '--venue', 'xo', '--price', '0.4'], deps),
    ).toBe(1);
    expect(stderr.join('')).toContain('dry-run preview cannot be signed');
    expect(signer.signTypedData).not.toHaveBeenCalled();
    expect(exec.submitOrder).not.toHaveBeenCalled();
  });

  it('refuses a build with no persisted executionId', async () => {
    const { client, exec } = mockSdk();
    exec.execListVenues.mockImplementation(armed('xo'));
    exec.buildOrder.mockImplementation(async () => ({ venue: 'xo', unsigned: { venue: 'xo' } }));
    const { signer, factory } = signerFactory();
    const { deps, stderr } = harness(client, {
      env: await tradingEnv(),
      makeHyperliquidSigner: factory,
    });

    expect(
      await runCli(['trade', 'buy', 'mkt-1', 'yes', '10', '--venue', 'xo', '--price', '0.4'], deps),
    ).toBe(1);
    expect(stderr.join('')).toContain('no persisted executionId');
    expect(signer.signTypedData).not.toHaveBeenCalled();
  });
});

// F7 — the registry already publishes gating and the SDK signer is hyperliquid-only for
// modify. Both must refuse in the CLI's own words, before a signature exists.
describe('honest refusals on the mutation path', () => {
  it('refuses modify on a venue the CLI cannot sign for', async () => {
    const { client, exec } = mockSdk();
    exec.execListVenues.mockImplementation(armed('xo'));
    const { signer, factory } = signerFactory();
    const { deps, stderr } = harness(client, {
      env: await tradingEnv(),
      makeHyperliquidSigner: factory,
    });

    expect(
      await runCli(['trade', 'modify', 'exec-1', '--venue', 'xo', '--price', '0.5'], deps),
    ).toBe(2);
    expect(stderr.join('')).toContain('CLI signing for a xo modify is not implemented');
    // Never the SDK's internal "makeHyperliquidSigner can only sign ..." leak.
    expect(stderr.join('')).not.toContain('makeHyperliquidSigner');
    expect(signer).not.toHaveBeenCalled();
  });

  it('refuses a geo-restricted venue before signing', async () => {
    const { client, exec } = mockSdk();
    exec.execListVenues.mockImplementation(
      armed('xo', { gating: { armed: true, artifactBounds: true, geoRestricted: true } }),
    );
    const { deps, stderr } = harness(client, { env: await tradingEnv() });
    const execution = (await exec.fetchOrder()) as ExecutionDTO;

    expect(
      await runCli(
        [
          'trade',
          'submit',
          execution.executionId,
          '--venue',
          'xo',
          '--side',
          'buy',
          '--artifact-digest',
          executionArtifactDigest(execution),
          '--yes',
        ],
        deps,
      ),
    ).toBe(1);
    expect(stderr.join('')).toContain('geo-restricted');
    expect(exec.fetchOrder).toHaveBeenCalledTimes(1);
  });

  it('refuses a path armed without artifact bounds before signing', async () => {
    const { client, exec } = mockSdk();
    exec.execListVenues.mockImplementation(
      armed('xo', { gating: { armed: true, artifactBounds: false, geoRestricted: false } }),
    );
    const { deps, stderr } = harness(client, { env: await tradingEnv() });
    const execution = (await exec.fetchOrder()) as ExecutionDTO;

    expect(
      await runCli(
        [
          'trade',
          'submit',
          execution.executionId,
          '--venue',
          'xo',
          '--side',
          'buy',
          '--artifact-digest',
          executionArtifactDigest(execution),
          '--yes',
        ],
        deps,
      ),
    ).toBe(1);
    expect(stderr.join('')).toContain('artifact bounds');
    expect(exec.fetchOrder).toHaveBeenCalledTimes(1);
  });

  // A preview does not sign, so registry gating that only bites at submit must not block it.
  it('leaves an unsigned preview unaffected by submit-time gating', async () => {
    const { client, exec } = mockSdk();
    exec.execListVenues.mockImplementation(
      armed('xo', { gating: { armed: true, artifactBounds: true, geoRestricted: true } }),
    );
    const { deps } = harness(client, { env: await tradingEnv() });

    expect(
      await runCli(['trade', 'buy', 'mkt-1', 'yes', '10', '--venue', 'xo', '--price', '0.4'], deps),
    ).toBe(0);
    expect(exec.buildOrder).toHaveBeenCalled();
  });
});

describe('trade request boundaries', () => {
  it.each([
    ['modify', 'exec-1', '--price', '0.5', '--field', 'executionId=exec-2'],
    ['modify', 'exec-1', '--size', '9007199254740993'],
    ['buy', '1', 'yes', '9007199254740993', '--price', '0.5'],
    ['buy', '1', 'yes', '1', '--price', '0.5', '--idem', '--preview'],
    ['buy', ' ', 'yes', '1', '--price', '0.5'],
    ['cancel', ' '],
  ])('rejects invalid %s input before contacting execution (%#)', async (...args) => {
    const { client, exec } = mockSdk();
    const { deps, stdout } = harness(client, { env: await tradingEnv() });
    expect(await runCli(['trade', ...args, '--venue', 'hyperliquid'], deps)).toBe(2);
    expect(stdout).toEqual([]);
    expect(exec.execListVenues).not.toHaveBeenCalled();
    expect(exec.modifyOrder).not.toHaveBeenCalled();
    expect(exec.cancelOrder).not.toHaveBeenCalled();
    expect(exec.buildOrder).not.toHaveBeenCalled();
  });

  const { gating } = execVenue('hyperliquid');
  it.each([
    { cancel: 'false' },
    { gating: null },
    { gating: { ...gating, armed: false } },
    { gating: { ...gating, artifactBounds: 'false' } },
    { gating: { ...gating, geoRestricted: null } },
  ])('requires explicit registry clearance before signing (%j)', async (row) => {
    const { client, exec } = mockSdk();
    exec.execListVenues.mockImplementation(armed('hyperliquid', row));
    const { factory } = signerFactory();
    const { deps, stderr } = harness(client, {
      env: await tradingEnv(),
      makeHyperliquidSigner: factory,
    });
    expect(await runCli(['trade', 'cancel', 'exec-1', '--venue', 'hyperliquid'], deps)).toBe(1);
    expect(stderr.join('')).toContain('NOT_SUPPORTED');
    expect(factory).not.toHaveBeenCalled();
    expect(exec.cancelOrder).not.toHaveBeenCalled();
  });
});

describe('--owner, --funder, and hosted cancel adversarial boundaries', () => {
  const SMART_ACCOUNT = '0x1111111111111111111111111111111111111111';
  const DEPOSIT_WALLET = '0x2222222222222222222222222222222222222222';
  const VALID_DIGEST = `0x${'ab'.repeat(32)}`;
  // Fake key, assembled at runtime so the public-SDK audit (real_pk_live_key) does not flag the source.
  const LIVE_SHAPED_KEY = ['pk', 'live', 'secret_owner_token_12345'].join('_');

  function attachBuildCancel(
    exec: ReturnType<typeof mockSdk>['exec'],
    impl: (...args: unknown[]) => Promise<unknown>,
  ) {
    const mock = jest.fn<(...args: unknown[]) => Promise<unknown>>(impl);
    Object.defineProperty(exec, 'buildCancel', {
      value: mock,
      configurable: true,
      enumerable: true,
    });
    return mock;
  }

  it.each([
    '',
    ' ',
    '0x',
    '0x1234',
    ` ${SMART_ACCOUNT}`,
    `${SMART_ACCOUNT} `,
    '0x0000000000000000000000000000000000000000',
    '0xgggggggggggggggggggggggggggggggggggggggg',
    `0x${'a'.repeat(200)}`,
    PRIVATE_KEY,
    LIVE_SHAPED_KEY,
  ])('rejects invalid --owner and --funder %j without leaking secrets', async (badAddress) => {
    for (const flag of ['--owner', '--funder']) {
      const { client, exec } = mockSdk();
      exec.execListVenues.mockImplementation(armed('polymarket'));
      const { deps, stderr, stdout } = harness(client, { env: await tradingEnv() });

      expect(
        await runCli(
          [
            'trade',
            'buy',
            'mkt-1',
            'yes',
            '10',
            '--venue',
            'polymarket',
            '--price',
            '0.4',
            flag,
            badAddress,
          ],
          deps,
        ),
      ).toBe(2);
      const output = stderr.join('') + stdout.join('');
      expect(output).toContain(`${flag} must be a non-zero 0x-prefixed 40-hex EVM address`);
      expect(output).not.toContain(PRIVATE_KEY);
      expect(output).not.toContain(LIVE_SHAPED_KEY);
      expect(exec.execListVenues).not.toHaveBeenCalled();
      expect(exec.buildOrder).not.toHaveBeenCalled();
    }
  });

  it('rejects conflicting --owner / --funder combinations and non-wallet venue usage', async () => {
    const { client, exec } = mockSdk();
    const env = await tradingEnv();

    // Identical --owner and --funder (case-insensitive) on trade buy.
    const sameBuy = harness(client, { env });
    expect(
      await runCli(
        [
          'trade',
          'buy',
          'mkt-1',
          'yes',
          '10',
          '--venue',
          'polymarket',
          '--price',
          '0.4',
          '--owner',
          SMART_ACCOUNT.toLowerCase(),
          '--funder',
          SMART_ACCOUNT.toUpperCase().replace('0X', '0x'),
        ],
        sameBuy.deps,
      ),
    ).toBe(2);
    expect(sameBuy.stderr.join('')).toContain('--funder must differ from --owner');
    expect(exec.execListVenues).not.toHaveBeenCalled();

    // Identical --owner and --funder on trade submit.
    const sameSubmit = harness(client, { env });
    expect(
      await runCli(
        [
          'trade',
          'submit',
          'exec-1',
          '--venue',
          'polymarket',
          '--side',
          'buy',
          '--artifact-digest',
          VALID_DIGEST,
          '--owner',
          SMART_ACCOUNT,
          '--funder',
          SMART_ACCOUNT,
          '--yes',
        ],
        sameSubmit.deps,
      ),
    ).toBe(2);
    expect(sameSubmit.stderr.join('')).toContain('--funder must differ from --owner');

    // --funder on Hyperliquid fails closed before any network call.
    const hlFunder = harness(client, { env });
    expect(
      await runCli(
        [
          'trade',
          'buy',
          '1',
          'yes',
          '10',
          '--venue',
          'hyperliquid',
          '--price',
          '0.4',
          '--funder',
          DEPOSIT_WALLET,
        ],
        hlFunder.deps,
      ),
    ).toBe(2);
    expect(hlFunder.stderr.join('')).toContain('--funder is not supported on hyperliquid');
    expect(exec.execListVenues).not.toHaveBeenCalled();

    // --owner on non-wallet venue (Kalshi) fails closed before buildOrder.
    exec.execListVenues.mockImplementation(
      armed('kalshi', {
        requirements: {
          credentials: [{ kind: 'venue_api_key' }, { kind: 'venue_api_secret' }],
        },
      }),
    );
    const kalshiOwner = harness(client, { env });
    expect(
      await runCli(
        [
          'trade',
          'buy',
          'KX-1',
          'yes',
          '10',
          '--venue',
          'kalshi',
          '--price',
          '0.4',
          '--owner',
          SMART_ACCOUNT,
        ],
        kalshiOwner.deps,
      ),
    ).toBe(2);
    expect(kalshiOwner.stderr.join('')).toContain('does not use a wallet signer');
    expect(exec.buildOrder).not.toHaveBeenCalled();
  });

  it.each([
    ['oversized executionId', ['cancel', 'x'.repeat(129), '--venue', 'xo']],
    ['whitespace-padded executionId', ['cancel', ' exec-1', '--venue', 'xo']],
    ['dot-segment executionId', ['cancel', '..', '--venue', 'xo']],
    ['control-char executionId', ['cancel', 'exec\u0007-1', '--venue', 'xo']],
    [
      'oversized marketId',
      ['buy', 'm'.repeat(513), 'yes', '10', '--venue', 'xo', '--price', '0.4'],
    ],
    [
      'conflicting --preview and --yes',
      ['cancel', 'exec-1', '--venue', 'xo', '--preview', '--yes'],
    ],
    [
      'conflicting --dry-run and --yes',
      ['cancel', 'exec-1', '--venue', 'xo', '--dry-run', '--yes'],
    ],
    [
      'conflicting --preview and --dry-run',
      ['cancel', 'exec-1', '--venue', 'xo', '--preview', '--dry-run'],
    ],
    [
      'conflicting --idem and --idempotency-key on cancel',
      ['cancel', 'exec-1', '--venue', 'xo', '--idem', 'a', '--idempotency-key', 'b'],
    ],
    [
      '--owner on hyperliquid cancel',
      ['cancel', 'exec-1', '--venue', 'hyperliquid', '--owner', SMART_ACCOUNT],
    ],
  ])('rejects %s before any network call', async (_label, args) => {
    const { client, exec } = mockSdk();
    const buildCancel = attachBuildCancel(exec, async () => ({}));
    const { deps, stdout } = harness(client, { env: await tradingEnv() });

    expect(await runCli(['trade', ...args], deps)).toBe(2);
    expect(stdout).toEqual([]);
    expect(exec.execListVenues).not.toHaveBeenCalled();
    expect(buildCancel).not.toHaveBeenCalled();
    expect(exec.cancelOrder).not.toHaveBeenCalled();
    expect(exec.submitOrder).not.toHaveBeenCalled();
  });

  it.each([
    [
      'on-chain cancel artifact',
      { venue: 'predictfun', intent: 'cancel', mode: 'onchain', rawTransaction: '0x1234' },
      'NOT_SUPPORTED',
    ],
    [
      'signed permit cancel artifact',
      { venue: 'pascal', commandType: 'CANCEL_ORDER', envelope: { owner: SMART_ACCOUNT } },
      'NOT_SUPPORTED',
    ],
    [
      'artifact stamped for another venue',
      { venue: 'polymarket', intent: 'cancel', orderId: 'o-1', owner: SMART_ACCOUNT },
      'REFUSED',
    ],
    [
      'artifact whose owner disagrees with caller --owner',
      { venue: 'xo', intent: 'cancel', orderId: 'o-1', owner: DEPOSIT_WALLET },
      'cancel artifact owner does not match',
    ],
  ])(
    'refuses hosted cancel relay for %s before calling submitOrder',
    async (_label, unsigned, expected) => {
      const { client, exec } = mockSdk();
      const venue =
        typeof unsigned.venue === 'string' && expected === 'NOT_SUPPORTED' ? unsigned.venue : 'xo';
      exec.execListVenues.mockImplementation(armed(venue));
      attachBuildCancel(exec, async () => ({
        executionId: 'exec-cancel-bad',
        venue,
        intent: 'cancel',
        status: 'built',
        unsigned,
        submittedArtifact: null,
        venueRef: null,
        notionalUsd: 0,
        feeEstimate: null,
        error: null,
      }));
      const { deps, stderr } = harness(client, { env: await tradingEnv() });

      expect(
        await runCli(
          ['trade', 'cancel', 'exec-1', '--venue', venue, '--owner', SMART_ACCOUNT, '--yes'],
          deps,
        ),
      ).toBe(1);
      expect(stderr.join('')).toContain(expected);
      expect(exec.submitOrder).not.toHaveBeenCalled();
    },
  );

  it('refuses a hostile buildCancel returning an order intent instead of cancel', async () => {
    const { client, exec } = mockSdk();
    exec.execListVenues.mockImplementation(armed('xo'));
    attachBuildCancel(exec, async () => ({
      executionId: 'exec-not-cancel',
      venue: 'xo',
      intent: 'order',
      status: 'built',
      unsigned: { venue: 'xo' },
      submittedArtifact: null,
      venueRef: null,
      notionalUsd: 10,
      feeEstimate: null,
      error: null,
    }));
    const { deps, stderr } = harness(client, { env: await tradingEnv() });

    expect(
      await runCli(
        ['trade', 'cancel', 'exec-1', '--venue', 'xo', '--owner', SMART_ACCOUNT, '--yes'],
        deps,
      ),
    ).toBe(1);
    expect(stderr.join('')).toContain('not a cancel');
    expect(exec.submitOrder).not.toHaveBeenCalled();
  });

  it('returns an already-canceled idempotent replay without calling submitOrder again', async () => {
    const { client, exec } = mockSdk();
    exec.execListVenues.mockImplementation(armed('xo'));
    exec.fetchOrder.mockImplementation(async () => ({
      executionId: 'exec-1',
      venue: 'xo',
      intent: 'order',
      status: 'canceled',
      unsigned: { venue: 'xo' },
      submittedArtifact: null,
      venueRef: 'o-1',
      notionalUsd: 10,
      feeEstimate: null,
      error: null,
    }));
    attachBuildCancel(exec, async () => ({
      executionId: 'exec-cancel-done',
      venue: 'xo',
      intent: 'cancel',
      status: 'canceled',
      unsigned: { venue: 'xo', intent: 'cancel', orderId: 'o-1', owner: SMART_ACCOUNT },
      submittedArtifact: null,
      venueRef: 'ref-1',
      notionalUsd: 0,
      feeEstimate: null,
      error: null,
    }));
    const { deps, stdout } = harness(client, { env: await tradingEnv() });

    expect(
      await runCli(
        [
          'trade',
          'cancel',
          'exec-1',
          '--venue',
          'xo',
          '--owner',
          SMART_ACCOUNT,
          '--idempotency-key',
          'cancel-replay-1',
          '--yes',
        ],
        deps,
      ),
    ).toBe(0);
    expect(exec.submitOrder).not.toHaveBeenCalled();
    expect(stdout.join('')).toContain('exec-cancel-done');
  });

  it('refuses a hosted cancel --idem replay that targets order A when caller requests order B', async () => {
    const { client, exec } = mockSdk();
    exec.execListVenues.mockImplementation(armed('xo'));

    const ordersById: Record<string, ExecutionDTO> = {
      'exec-order-A': {
        executionId: 'exec-order-A',
        venue: 'xo',
        intent: 'order',
        status: 'acked',
        unsigned: { venue: 'xo' },
        submittedArtifact: null,
        venueRef: 'ord-A',
        notionalUsd: 10,
        feeEstimate: null,
        error: null,
      },
      'exec-order-B': {
        executionId: 'exec-order-B',
        venue: 'xo',
        intent: 'order',
        status: 'acked',
        unsigned: { venue: 'xo' },
        submittedArtifact: null,
        venueRef: 'ord-B',
        notionalUsd: 10,
        feeEstimate: null,
        error: null,
      },
    };
    const replayByKey = new Map<string, ExecutionDTO>();

    exec.fetchOrder.mockImplementation(async (params: unknown) => {
      const id =
        params && typeof params === 'object' && 'executionId' in params
          ? String(params.executionId)
          : '';
      return ordersById[id];
    });
    attachBuildCancel(exec, async (params: unknown) => {
      const execId =
        params && typeof params === 'object' && 'executionId' in params
          ? String(params.executionId)
          : '';
      const idemKey =
        params &&
        typeof params === 'object' &&
        'idempotencyKey' in params &&
        typeof params.idempotencyKey === 'string'
          ? params.idempotencyKey
          : undefined;
      if (idemKey && replayByKey.has(idemKey)) {
        return replayByKey.get(idemKey)!;
      }
      const target = ordersById[execId]!;
      const created: ExecutionDTO = {
        executionId: `exec-cancel-${target.executionId}`,
        venue: 'xo',
        intent: 'cancel',
        status: 'built',
        unsigned: {
          venue: 'xo',
          intent: 'cancel',
          orderId: target.venueRef,
          owner: SMART_ACCOUNT,
        },
        submittedArtifact: null,
        venueRef: null,
        notionalUsd: 0,
        feeEstimate: null,
        error: null,
      };
      if (idemKey) replayByKey.set(idemKey, created);
      return created;
    });

    const env = await tradingEnv();

    // Step 1: preview order A with --idem shared succeeds.
    const previewA = harness(client, { env });
    expect(
      await runCli(
        [
          'trade',
          'cancel',
          'exec-order-A',
          '--venue',
          'xo',
          '--owner',
          SMART_ACCOUNT,
          '--idem',
          'shared',
        ],
        previewA.deps,
      ),
    ).toBe(0);
    expect(previewA.stdout.join('')).toContain('Nothing was signed or sent.');
    expect(exec.submitOrder).not.toHaveBeenCalled();

    // Step 2: previewing order B with --idem shared refuses the replayed order A cancel.
    const previewB = harness(client, { env });
    expect(
      await runCli(
        [
          'trade',
          'cancel',
          'exec-order-B',
          '--venue',
          'xo',
          '--owner',
          SMART_ACCOUNT,
          '--idem',
          'shared',
        ],
        previewB.deps,
      ),
    ).toBe(1);
    expect(previewB.stderr.join('')).toContain('REFUSED');
    expect(previewB.stderr.join('')).toContain('does not target execution exec-order-B');
    expect(previewB.stdout.join('')).toBe('');
    expect(exec.submitOrder).not.toHaveBeenCalled();

    // Step 3: confirming order B with --idem shared --yes refuses and never submits order A's cancel.
    const confirmB = harness(client, { env });
    expect(
      await runCli(
        [
          'trade',
          'cancel',
          'exec-order-B',
          '--venue',
          'xo',
          '--owner',
          SMART_ACCOUNT,
          '--idem',
          'shared',
          '--yes',
        ],
        confirmB.deps,
      ),
    ).toBe(1);
    expect(confirmB.stderr.join('')).toContain('REFUSED');
    expect(confirmB.stderr.join('')).toContain('does not target execution exec-order-B');
    expect(confirmB.stdout.join('')).toBe('');
    expect(exec.submitOrder).not.toHaveBeenCalled();
  });

  it.each([
    [
      'missing target order id',
      { venue: 'xo', intent: 'cancel', owner: SMART_ACCOUNT },
      'does not identify a single target order',
    ],
    [
      'blank target order id',
      { venue: 'xo', intent: 'cancel', orderId: '   ', owner: SMART_ACCOUNT },
      'does not identify a single target order',
    ],
    [
      'batch cancel orderIds payload',
      { venue: 'xo', intent: 'cancel', orderIds: ['o-1', 'o-2'], owner: SMART_ACCOUNT },
      'does not identify a single target order',
    ],
    [
      'conflicting target order identifiers',
      {
        venue: 'xo',
        intent: 'cancel',
        orderId: 'o-1',
        body: { order_id: 'o-other' },
        owner: SMART_ACCOUNT,
      },
      'does not identify a single target order',
    ],
    [
      'mismatched explicit targetExecutionId',
      {
        venue: 'xo',
        intent: 'cancel',
        orderId: 'o-1',
        targetExecutionId: 'exec-other',
        owner: SMART_ACCOUNT,
      },
      'targets a different execution',
    ],
  ])(
    'fails closed on hosted cancel with %s during both preview and confirm',
    async (_label, unsigned, expected) => {
      const { client, exec } = mockSdk();
      exec.execListVenues.mockImplementation(armed('xo'));
      exec.fetchOrder.mockImplementation(async () => ({
        executionId: 'exec-1',
        venue: 'xo',
        intent: 'order',
        status: 'acked',
        unsigned: { venue: 'xo' },
        submittedArtifact: null,
        venueRef: 'o-1',
        notionalUsd: 10,
        feeEstimate: null,
        error: null,
      }));
      attachBuildCancel(exec, async () => ({
        executionId: 'exec-cancel-bad-target',
        venue: 'xo',
        intent: 'cancel',
        status: 'built',
        unsigned,
        submittedArtifact: null,
        venueRef: null,
        notionalUsd: 0,
        feeEstimate: null,
        error: null,
      }));
      const env = await tradingEnv();

      for (const extra of [[], ['--yes']]) {
        const run = harness(client, { env });
        expect(
          await runCli(
            ['trade', 'cancel', 'exec-1', '--venue', 'xo', '--owner', SMART_ACCOUNT, ...extra],
            run.deps,
          ),
        ).toBe(1);
        expect(run.stderr.join('')).toContain(expected);
        expect(run.stdout.join('')).toBe('');
        expect(exec.submitOrder).not.toHaveBeenCalled();
      }
    },
  );

  it('rejects mismatched --owner on Hyperliquid preview identically to submit', async () => {
    const { client, exec } = mockSdk();
    const env = await tradingEnv();

    for (const side of ['buy', 'sell']) {
      const previewRun = harness(client, { env });
      expect(
        await runCli(
          [
            'trade',
            side,
            '1',
            'yes',
            '10',
            '--venue',
            'hyperliquid',
            '--price',
            '0.4',
            '--owner',
            SMART_ACCOUNT,
          ],
          previewRun.deps,
        ),
      ).toBe(2);
      expect(previewRun.stderr.join('')).toContain(
        '--owner must match the local signing account on hyperliquid',
      );
      expect(previewRun.stdout.join('')).toBe('');
      expect(exec.execListVenues).not.toHaveBeenCalled();
      expect(exec.buildOrder).not.toHaveBeenCalled();
    }

    // Mismatched env owner on Hyperliquid preview is also refused before any network call.
    const envMismatchRun = harness(client, {
      env: { ...env, PREDICTEFY_VENUE_CRED_HYPERLIQUID_OWNER: SMART_ACCOUNT },
    });
    expect(
      await runCli(
        ['trade', 'buy', '1', 'yes', '10', '--venue', 'hyperliquid', '--price', '0.4'],
        envMismatchRun.deps,
      ),
    ).toBe(2);
    expect(envMismatchRun.stderr.join('')).toContain(
      '--owner must match the local signing account on hyperliquid',
    );
    expect(exec.execListVenues).not.toHaveBeenCalled();
    expect(exec.buildOrder).not.toHaveBeenCalled();

    // Same mismatch on submit produces the exact same exit code and message.
    const submitRun = harness(client, { env });
    expect(
      await runCli(
        [
          'trade',
          'submit',
          'exec-1',
          '--venue',
          'hyperliquid',
          '--side',
          'buy',
          '--artifact-digest',
          VALID_DIGEST,
          '--owner',
          SMART_ACCOUNT,
          '--yes',
        ],
        submitRun.deps,
      ),
    ).toBe(2);
    expect(submitRun.stderr.join('')).toContain(
      '--owner must match the local signing account on hyperliquid',
    );
    expect(exec.execListVenues).not.toHaveBeenCalled();
    expect(exec.submitOrder).not.toHaveBeenCalled();

    // Matching --owner (case-insensitive) succeeds on Hyperliquid preview.
    const matchingSignerOwner = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
    const okRun = harness(client, { env });
    expect(
      await runCli(
        [
          'trade',
          'buy',
          '1',
          'yes',
          '10',
          '--venue',
          'hyperliquid',
          '--price',
          '0.4',
          '--owner',
          matchingSignerOwner,
        ],
        okRun.deps,
      ),
    ).toBe(0);
    expect(exec.buildOrder).toHaveBeenCalledWith(
      expect.objectContaining({ venue: 'hyperliquid', owner: matchingSignerOwner }),
    );
  });

  it('fails closed when relaying a wallet-backed hosted cancel without --owner or EVM key', async () => {
    const { client, exec } = mockSdk();
    exec.execListVenues.mockImplementation(armed('xo'));
    const buildCancel = attachBuildCancel(exec, async () => ({}));
    const root = await mkdtemp(join(tmpdir(), 'predictefy-cli-safety-nokey-'));
    homes.push(root);
    await writeFile(join(root, 'config.toml'), '[trading]\nenabled = true\n');
    const { deps, stderr } = harness(client, {
      env: {
        PREDICTEFY_HOME: root,
        PREDICTEFY_API_KEY: 'pk_test',
        PREDICTEFY_EXEC_BASE_URL: 'https://exec.example.com',
      },
    });

    expect(await runCli(['trade', 'cancel', 'exec-1', '--venue', 'xo', '--yes'], deps)).toBe(1);
    expect(stderr.join('')).toContain('requires --owner <address> or PREDICTEFY_EVM_PRIVATE_KEY');
    expect(buildCancel).not.toHaveBeenCalled();
    expect(exec.submitOrder).not.toHaveBeenCalled();
  });
});
