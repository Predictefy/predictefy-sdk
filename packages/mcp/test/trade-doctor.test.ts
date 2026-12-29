// trade-doctor.test.ts: the read-only trade_doctor tool. The row rules run against the fixture the
// CLI shares; the rest proves partial failure, origin safety, and that no secret is ever printed.
import { afterEach, describe, expect, it } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { callTool, connect, type Rig } from './helpers.js';
import { isLocalSigningVenue } from '../src/local-signer.js';
import {
  evaluateTradeDoctorRow,
  tradeDoctorReport,
  tradingEnvPresence,
} from '../src/platform-tools.js';
import { createMcpServer, optionsFromEnv } from '../src/server.js';

interface FixtureCase {
  name: string;
  scopes: string[] | 'unknown';
  names: string[];
  evmPrivateKey: boolean;
  row: unknown;
  /** null means the row is malformed and must not produce a diagnosis. */
  expected: Record<string, unknown> | null;
}
const CASES = JSON.parse(
  readFileSync(fileURLToPath(new URL('./fixtures/trade-doctor.json', import.meta.url)), 'utf8'),
) as FixtureCase[];

/** Marker secrets for all three families; `z9q!` is too short for the output redaction to catch. */
const SECRETS = {
  PREDICTEFY_API_KEY: 'pk_live_MARKERAPIKEY',
  PREDICTEFY_EVM_PRIVATE_KEY: '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  PREDICTEFY_VENUE_CRED_POLYMARKET_API_KEY: 'z9q!',
  PREDICTEFY_VENUE_CRED_POLYMARKET_API_SECRET: 'MARKERVENUESECRET',
};
/** The address of the marker signing key. */
const ADDRESS = '70997970c51812dc3a010c7d01b50e0d17dc79c8';

function expectNoSecrets(output: string): void {
  for (const value of [...Object.values(SECRETS), ADDRESS]) {
    expect(output.toLowerCase()).not.toContain(value.replace(/^0x/, '').toLowerCase());
  }
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
const failure = (status: number, message: string): Response =>
  json({ success: false, error: { code: message, message, retryable: false } }, status);
const POLYMARKET = CASES[0]!;
/** The fully configured row when the key's scopes could not be read. */
const UNVERIFIED = {
  ...POLYMARKET.expected,
  nextStep: { code: 'VERIFY_API_KEY_SCOPES', url: 'https://portal.predictefy.com/keys' },
};
const MALFORMED = [
  { venue: 'polymarket' },
  {
    ...(POLYMARKET.row as object),
    gating: { armed: true, geoRestricted: 'true', artifactBounds: true },
  },
  { ...(POLYMARKET.row as object), requirements: { credentials: [null] } },
];
/** Fully configured rows that the submit path still refuses. */
const BLOCKED: [Record<string, unknown>, string][] = [
  [{ submit: false }, 'VENUE_SUBMIT_DISABLED'],
  [
    { gating: { armed: true, geoRestricted: false, artifactBounds: false } },
    'VENUE_ARTIFACT_BOUNDS_DISABLED',
  ],
];

const READS = 'https://data.predictefy.com';
const EXEC = 'https://exec.predictefy.com';

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

type Upstream = (url: string) => Response | Promise<Response>;
const healthy: Upstream = (url) =>
  url.endsWith('/v1/auth/scopes')
    ? json({ success: true, data: { scopes: ['read', 'trade'] } })
    : json({ success: true, data: [POLYMARKET.row] });

/** Boot from env the way the bin does, call the tool, and record every upstream URL. */
async function doctor(upstream: Upstream, env: NodeJS.ProcessEnv = {}, timeoutMs?: number) {
  const urls: string[] = [];
  const fetchFn: typeof fetch = async (input) => {
    urls.push(String(input));
    return upstream(String(input));
  };
  const options = optionsFromEnv({ ...SECRETS, ...env });
  rig = await connect([], { ...options, fetch: fetchFn, ...(timeoutMs ? { timeoutMs } : {}) });
  const result = await callTool(rig.client, 'trade_doctor');
  expectNoSecrets(result.text);
  expect(result.text).not.toContain('RAW_TEXT');
  return { ...result, urls, report: (result.json as { data: unknown } | undefined)?.data };
}

describe('trade_doctor rules', () => {
  it.each(CASES)('evaluates: $name', ({ row, expected, scopes, names, evmPrivateKey }) => {
    const env = { venueCredentialNames: names, evmPrivateKey };
    expect(evaluateTradeDoctorRow(row, { scopes, env, isLocalSigningVenue })).toEqual(
      expected ?? undefined,
    );
  });

  it.each([null, undefined, [], 'xo', 7, {}, { venue: '' }, { venue: ' ' }, { venue: 'a/../b' }])(
    'rejects the malformed row %j',
    (row) => {
      const env = { venueCredentialNames: [], evmPrivateKey: false };
      expect(evaluateTradeDoctorRow(row, { scopes: [], env, isLocalSigningVenue })).toBeUndefined();
    },
  );

  it('reports sparse and malformed lists as issues instead of empty success', () => {
    const setup = {
      env: { venueCredentialNames: [], evmPrivateKey: false },
      isLocalSigningVenue,
    };
    const read = (value: unknown) => ({ status: 'fulfilled' as const, value });
    expect(tradeDoctorReport(read({ scopes: [, 'read'] }), read([, null]), setup)).toEqual({
      scopes: 'unknown',
      venues: [],
      issues: [{ code: 'SCOPES_UNAVAILABLE' }, { code: 'VENUE_ROW_INVALID' }],
    });
    expect(tradeDoctorReport(read(null), read({ rows: [] }), setup).issues).toEqual([
      { code: 'SCOPES_UNAVAILABLE' },
      { code: 'VENUES_UNAVAILABLE' },
    ]);
  });

  it('reports every submission blocker with its venue, and sparse credentials as unreadable', () => {
    const read = (value: unknown) => ({ status: 'fulfilled' as const, value });
    const row = POLYMARKET.row as { gating: object; requirements: object };
    const report = tradeDoctorReport(
      read({ scopes: ['trade'] }),
      read([
        { ...row, submit: false, gating: { ...row.gating, artifactBounds: false } },
        { ...row, requirements: { ...row.requirements, credentials: [,] } },
      ]),
      { env: tradingEnvPresence(SECRETS), isLocalSigningVenue },
    );
    expect(report.venues.map(({ nextStep }) => nextStep.code)).toEqual(['VENUE_SUBMIT_DISABLED']);
    expect(report.issues).toEqual([
      { code: 'VENUE_SUBMIT_DISABLED', venue: 'polymarket' },
      { code: 'VENUE_ARTIFACT_BOUNDS_DISABLED', venue: 'polymarket' },
      { code: 'VENUE_ROW_INVALID' },
    ]);
  });

  it.each(['', '   '])('reports the blank credential kind %j as an invalid row', (kind) => {
    const read = (value: unknown) => ({ status: 'fulfilled' as const, value });
    const row = POLYMARKET.row as { requirements: object };
    const requirements = { ...row.requirements, credentials: [{ field: 'apiKey', kind }] };
    const report = tradeDoctorReport(
      read({ scopes: ['trade'] }),
      read([{ ...row, requirements }]),
      { env: tradingEnvPresence(SECRETS), isLocalSigningVenue },
    );
    expect(report.venues).toEqual([]);
    expect(report.issues).toEqual([{ code: 'VENUE_ROW_INVALID' }]);
  });

  it('keeps names, never values, and ignores blank variables', () => {
    const presence = tradingEnvPresence({ ...SECRETS, PREDICTEFY_VENUE_CRED_XO_API_KEY: ' ' });
    expect(presence).toEqual({
      venueCredentialNames: [
        'PREDICTEFY_VENUE_CRED_POLYMARKET_API_KEY',
        'PREDICTEFY_VENUE_CRED_POLYMARKET_API_SECRET',
      ],
      evmPrivateKey: true,
    });
  });
});

describe('trade_doctor tool', () => {
  it.each([{}, { MCP_READ_ONLY: 'true' }, { MCP_ENABLE_TRADE: 'true' }])(
    'combines both reads with %j',
    async (env) => {
      const { report, urls, isError } = await doctor(healthy, env);
      expect(isError).toBe(false);
      expect(report).toEqual({
        scopes: ['read', 'trade'],
        venues: [POLYMARKET.expected],
        issues: [],
      });
      expect(urls.sort()).toEqual([`${READS}/v1/auth/scopes`, `${EXEC}/v1/exec/venues`]);
    },
  );

  it('keeps scopes when the execution service fails, without echoing its error', async () => {
    const leak = Object.values(SECRETS).join(' ') + ADDRESS;
    const { report } = await doctor((url) =>
      url.startsWith(EXEC) ? failure(500, leak) : healthy(url),
    );
    expect(report).toEqual({
      scopes: ['read', 'trade'],
      venues: [],
      issues: [{ code: 'VENUES_UNAVAILABLE' }],
    });
  });

  it('keeps venues when the scopes read is refused', async () => {
    const leak = Object.values(SECRETS).join(' ');
    const { report } = await doctor((url) =>
      url.startsWith(READS) ? failure(401, leak) : healthy(url),
    );
    expect(report).toEqual({
      scopes: 'unknown',
      venues: [UNVERIFIED],
      issues: [{ code: 'SCOPES_UNAUTHORIZED' }],
    });
  });

  it.each(MALFORMED)('reports the malformed venue row %j as an issue', async (row) => {
    const { report } = await doctor((url) =>
      url.startsWith(EXEC) ? json({ success: true, data: [row, POLYMARKET.row] }) : healthy(url),
    );
    expect(report).toEqual({
      scopes: ['read', 'trade'],
      venues: [POLYMARKET.expected],
      issues: [{ code: 'VENUE_ROW_INVALID' }],
    });
  });

  it.each(BLOCKED)('reports submission refused by %j', async (change, blocker) => {
    const { report } = await doctor((url) =>
      url.startsWith(EXEC)
        ? json({ success: true, data: [{ ...(POLYMARKET.row as object), ...change }] })
        : healthy(url),
    );
    expect(report).toMatchObject({
      venues: [{ venue: 'polymarket', nextStep: { code: blocker } }],
      issues: [{ code: blocker, venue: 'polymarket' }],
    });
  });

  const { PREDICTEFY_API_KEY, PREDICTEFY_EVM_PRIVATE_KEY, ...venueCredentialEnv } = SECRETS;
  it.each([
    ['key and credentials', { evmPrivateKey: PREDICTEFY_EVM_PRIVATE_KEY, venueCredentialEnv }, {}],
    // Execution takes both from the options, so an unsupplied one is missing for it too.
    [
      'key only',
      { evmPrivateKey: PREDICTEFY_EVM_PRIVATE_KEY },
      { credentials: 'missing', code: 'SET_VENUE_CREDENTIALS' },
    ],
    [
      'credentials only',
      { venueCredentialEnv },
      { wallet_signer: 'missing', code: 'SET_WALLET_SIGNER' },
    ],
  ])('reads presence from programmatic options: %s', async (_name, supplied, changed) => {
    // The environment view says the opposite, so only the supplied options can explain the result.
    const stale = tradingEnvPresence(
      'evmPrivateKey' in supplied && 'venueCredentialEnv' in supplied ? {} : SECRETS,
    );
    const processEnvBefore = { ...process.env };
    rig = await connect([], {
      apiKey: PREDICTEFY_API_KEY,
      enableTrade: true,
      tradingEnv: stale,
      ...supplied,
      fetch: async (input) => healthy(String(input)),
    });
    const { text, json: body } = await callTool(rig.client, 'trade_doctor');
    expectNoSecrets(text);
    const { code, ...presence } = {
      code: 'CONFIRM_APPROVALS_AND_FUNDING',
      credentials: 'present',
      wallet_signer: 'present',
      ...changed,
    };
    expect((body as { data: { venues: unknown[] } }).data.venues).toEqual([
      expect.objectContaining({ ...presence, nextStep: expect.objectContaining({ code }) }),
    ]);
    expect(process.env).toEqual(processEnvBefore);
  });

  it.each([
    [EXEC, 'VENUES_UNAVAILABLE'],
    [READS, 'SCOPES_UNAVAILABLE'],
  ])('answers with the other read when %s hangs', async (origin, code) => {
    const { report, isError } = await doctor(
      (url) => (url.startsWith(origin) ? new Promise<Response>(() => {}) : healthy(url)),
      {},
      400,
    );
    expect(isError).toBe(false);
    expect((report as { issues: unknown }).issues).toEqual([{ code }]);
  });

  it.each([{}, { MCP_ENABLE_TRADE: 'true' }])(
    'never sends the key to hosted execution from a custom reads origin (%j)',
    async (env) => {
      const { report, urls } = await doctor(healthy, {
        ...env,
        PREDICTEFY_API_URL: 'https://reads.example.com',
      });
      expect(urls).toEqual(['https://reads.example.com/v1/auth/scopes']);
      expect(report).toEqual({
        scopes: ['read', 'trade'],
        venues: [],
        issues: [{ code: 'EXEC_BASE_URL_REQUIRED' }],
      });
    },
  );

  it('uses an explicit execution origin beside a custom reads origin', async () => {
    const { urls } = await doctor(healthy, {
      PREDICTEFY_API_URL: 'https://reads.example.com',
      MCP_EXEC_BASE_URL: 'https://exec.example.com',
    });
    expect(urls).toContain('https://exec.example.com/v1/exec/venues');
  });

  it('reports a bad execution origin on the call, while trade mode still refuses to boot', async () => {
    const env = { MCP_EXEC_BASE_URL: 'http://169.254.169.254/' };
    const { report, urls } = await doctor(healthy, env);
    expect(urls).toEqual([`${READS}/v1/auth/scopes`]);
    expect((report as { issues: unknown }).issues).toEqual([{ code: 'EXEC_BASE_URL_INVALID' }]);
    expect(() => createMcpServer(optionsFromEnv({ ...env, MCP_ENABLE_TRADE: 'true' }))).toThrow(
      /MCP_EXEC_BASE_URL/,
    );
  });

  it('evaluates Predict.fun authToken presence and routes to the predict-fun trading guide', () => {
    const predictfunRow = {
      venue: 'predictfun',
      submit: true,
      gating: { armed: true, geoRestricted: false, artifactBounds: true },
      readiness: { buildable: true },
      requirements: {
        credentials: [
          { field: 'walletSigner', kind: 'wallet_signer' },
          { field: 'authToken', kind: 'session_token' },
        ],
        guideUrl: '/guides/trading/predict-fun',
      },
    };
    const missingToken = evaluateTradeDoctorRow(predictfunRow, {
      scopes: ['read', 'trade'],
      env: { venueCredentialNames: [], evmPrivateKey: true },
      isLocalSigningVenue,
    });
    expect(missingToken).toEqual({
      venue: 'predictfun',
      armed: true,
      buildable: true,
      credentials: 'missing',
      wallet_signer: 'unknown',
      approvals: 'unknown',
      funding: 'unknown',
      nextStep: {
        code: 'SET_VENUE_CREDENTIALS',
        url: 'https://docs.predictefy.com/guides/trading/predict-fun',
      },
    });
    const withToken = evaluateTradeDoctorRow(predictfunRow, {
      scopes: ['read', 'trade'],
      env: {
        venueCredentialNames: ['PREDICTEFY_VENUE_CRED_PREDICTFUN_AUTH_TOKEN'],
        evmPrivateKey: true,
      },
      isLocalSigningVenue,
    });
    expect(withToken).toEqual({
      venue: 'predictfun',
      armed: true,
      buildable: true,
      credentials: 'present',
      wallet_signer: 'unknown',
      approvals: 'unknown',
      funding: 'unknown',
      nextStep: {
        code: 'REVIEW_VENUE_SETUP',
        url: 'https://docs.predictefy.com/guides/trading/predict-fun',
      },
    });
  });
});
