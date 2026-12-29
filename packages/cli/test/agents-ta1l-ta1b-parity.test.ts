// Combined TA1L + TA1B CLI parity suite:
// 1. Verifies TA1L (`agents live *`) and TA1B (`agents propose`, `agents proposals *`) coexist
//    cleanly on the registered `agents` command tree.
// 2. Verifies `--help` across `agents`, `agents live`, `agents propose`, and `agents proposals`
//    never advertises secret-bearing CLI argv flags, and retired session flags fail closed.
// 3. Verifies mutating TA1L and TA1B commands refuse non-HTTPS remote origins with zero fetches.
// 4. Verifies shared word-boundary-safe secret redaction masks leaked Portal tokens, cookies,
//    API keys, and relay secrets while preserving domain error codes (`risk_limit_exceeded`,
//    `FEE_UNVERIFIED`).
import { describe, expect, it } from '@jest/globals';
import { findRefusedSessionFlag, redactPortalSecrets } from '../src/agents-portal-session.js';
import { redactLiveText } from '../src/commands/agents-live.js';
import { runCli } from '../src/index.js';

const STRATEGY_ID = '7d3f8a52-1b0c-4e65-8a91-3c5d7e9f1b88';
const PROPOSAL_ID = '6b1f0c52-8d0e-4c57-9a2b-3f7d5e1c9a77';
const RUN_ID = '0b7e4c1a-3f52-4d8e-9c60-5a1b2c3d4e5f';
const BINDING_ID = '4c2f9e10-9a71-4b88-8c23-6d5e4f3a2b1c';
const READINESS_ID = '8a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const CREDENTIAL_ID = '5d4c3b2a-1f0e-4d3c-9b8a-7f6e5d4c3b2a';
const RELAY_ID = '9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b';
const PUBLIC_HASH = '0123456789abcdef'.repeat(4);
const HEX_PORTAL_TOKEN = 'e'.repeat(64);
const VALID_PUBKEY = 'A'.repeat(43) + '=';

const FORBIDDEN_SECRET_FLAGS: readonly string[] = [
  '--portal-token',
  '--portal-cookie',
  '--bearer',
  '--cookie',
  '--secret',
  '--private-key',
];

const DOMAIN_ERROR_CODES: readonly string[] = [
  'risk_limit_exceeded',
  'FEE_UNVERIFIED',
  'task_12345678',
  'ask_price_cents',
];

interface CapturedCall {
  url: string;
  method: string;
  headers: Headers;
  body: string | undefined;
}

interface CliRun {
  exitCode: number;
  stdout: string;
  stderr: string;
  calls: CapturedCall[];
}

async function runWithMock(
  argv: readonly string[],
  options: {
    env?: Record<string, string | undefined>;
    respond?: (call: CapturedCall) => Response | Promise<Response>;
  } = {},
): Promise<CliRun> {
  let stdout = '';
  let stderr = '';
  const calls: CapturedCall[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? init.body : undefined;
    const call: CapturedCall = { url, method, headers, body };
    calls.push(call);
    if (options.respond) return options.respond(call);
    return Response.json({ ok: true, success: true, data: {} }, { status: 200 });
  };

  const exitCode = await runCli([...argv], {
    env: options.env ?? {},
    homedir: () => '/nonexistent-predictefy-home',
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    fetch: fetchImpl,
  });
  return { exitCode, stdout, stderr, calls };
}

describe('TA1L and TA1B command coexistence on the agents command tree', () => {
  it('registers TA1L live commands and TA1B propose/proposals commands together under agents', async () => {
    const rootHelp = await runWithMock(['agents', '--help']);
    expect(rootHelp.exitCode).toBe(0);
    expect(rootHelp.stdout).toContain('live');
    expect(rootHelp.stdout).toContain('propose');
    expect(rootHelp.stdout).toContain('proposals');
    expect(rootHelp.stdout).toContain('templates');
    expect(rootHelp.stdout).toContain('kill-switch');

    const liveHelp = await runWithMock(['agents', 'live', '--help']);
    expect(liveHelp.exitCode).toBe(0);
    for (const sub of [
      'eligibility',
      'consent',
      'revoke-consent',
      'limits',
      'bindings',
      'relays',
      'readiness',
      'start',
      'status',
      'update-caps',
      'halt',
      'kill',
      'orders',
      'reconciliation',
    ]) {
      expect(liveHelp.stdout).toContain(sub);
    }

    const proposalsHelp = await runWithMock(['agents', 'proposals', '--help']);
    expect(proposalsHelp.exitCode).toBe(0);
    for (const sub of ['list', 'get', 'apply', 'reject']) {
      expect(proposalsHelp.stdout).toContain(sub);
    }
  });

  it('dispatches TA1L live commands and TA1B Portal commands cleanly without interference', async () => {
    const apiKey = 'pfy_coexist0011223344';
    const portalToken = 'portal-coexist-token-998877';

    const liveRes = await runWithMock(['agents', 'live', 'eligibility', '--json'], {
      env: {
        PREDICTEFY_API_URL: 'https://api.example.test',
        PREDICTEFY_API_KEY: apiKey,
        PREDICTEFY_PORTAL_TOKEN: portalToken,
      },
      respond: () =>
        Response.json(
          { ok: true, success: true, data: { eligible: true, lanes: ['core_execution'] } },
          { status: 200 },
        ),
    });
    expect(liveRes.exitCode).toBe(0);
    expect(liveRes.calls).toHaveLength(1);
    expect(liveRes.calls[0]?.url).toBe(
      'https://api.example.test/api/platform/v1/agents/live/eligibility',
    );
    expect(liveRes.calls[0]?.headers.get('authorization')).toBe(`Bearer ${apiKey}`);

    // Confirm #7623 rewriteAgentsLiveRelayBaseUrl still keeps relay --base-url separate from API --base-url.
    const relayRes = await runWithMock(
      [
        '--base-url',
        'https://api.example.test',
        'agents',
        'live',
        'relays',
        'register',
        '--name',
        'primary-relay',
        '--base-url',
        'https://relay.example.test/v1',
        '--key-id',
        'rk-1',
        '--public-key',
        VALID_PUBKEY,
        '--confirm',
        '--idempotency-key',
        'relay-reg-1',
        '--json',
      ],
      {
        env: { PREDICTEFY_API_KEY: apiKey },
        respond: () =>
          Response.json(
            { ok: true, success: true, data: { relay: { id: RELAY_ID, name: 'primary-relay' } } },
            { status: 200 },
          ),
      },
    );
    expect(relayRes.exitCode).toBe(0);
    expect(relayRes.calls).toHaveLength(1);
    expect(relayRes.calls[0]?.url).toBe(
      'https://api.example.test/api/platform/v1/agents/live/relays',
    );
    expect(JSON.parse(relayRes.calls[0]?.body ?? '{}')).toEqual({
      name: 'primary-relay',
      baseUrl: 'https://relay.example.test/v1',
      keyId: 'rk-1',
      publicKey: VALID_PUBKEY,
    });

    const proposeRes = await runWithMock(
      [
        'agents',
        'propose',
        '--message',
        'Draft a BTC 5m directional alert',
        '--idempotency-key',
        'prop-coexist-1',
        '--json',
      ],
      {
        env: {
          PREDICTEFY_PORTAL_URL: 'https://portal.example.test',
          PREDICTEFY_PORTAL_TOKEN: portalToken,
        },
        respond: () =>
          Response.json(
            {
              ok: true,
              data: {
                reply: { kind: 'proposal', text: 'Draft ready.' },
                proposal: { id: PROPOSAL_ID, status: 'proposed' },
              },
            },
            { status: 200 },
          ),
      },
    );
    expect(proposeRes.exitCode).toBe(0);
    expect(proposeRes.calls).toHaveLength(1);
    expect(proposeRes.calls[0]?.url).toBe(
      'https://portal.example.test/api/platform/v1/agents/assistant/messages',
    );
    expect(proposeRes.calls[0]?.headers.get('authorization')).toBe(`Bearer ${portalToken}`);
  });
});

describe('Secret-bearing CLI argv flag exclusion across TA1L and TA1B', () => {
  const helpTargets: readonly (readonly string[])[] = [
    ['agents'],
    ['agents', 'live'],
    ['agents', 'live', 'consent'],
    ['agents', 'live', 'bindings', 'create'],
    ['agents', 'live', 'relays', 'register'],
    ['agents', 'propose'],
    ['agents', 'proposals'],
    ['agents', 'proposals', 'list'],
    ['agents', 'proposals', 'get'],
    ['agents', 'proposals', 'apply'],
    ['agents', 'proposals', 'reject'],
  ];

  const labeledHelpTargets: Array<[string, readonly string[]]> = helpTargets.map((cmdPath) => [
    cmdPath.join(' '),
    cmdPath,
  ]);

  it.each(labeledHelpTargets)(
    '%s --help never advertises secret-bearing CLI argv flags',
    async (_label, cmdPath) => {
      const res = await runWithMock([...cmdPath, '--help']);
      expect(res.exitCode).toBe(0);
      expect(res.calls).toHaveLength(0);
      const combined = `${res.stdout}\n${res.stderr}`.toLowerCase();
      for (const flag of FORBIDDEN_SECRET_FLAGS) {
        const pattern = new RegExp(
          `${flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9-])`,
          'i',
        );
        expect(combined).not.toMatch(pattern);
      }
    },
  );

  it('refuses --portal-token and --portal-cookie on both TA1L and TA1B commands without echoing values', async () => {
    const leakedToken = 'secret-argv-token-xyz987';
    const leakedCookie = 'privy-token=secret-argv-cookie-xyz654';
    const cases: readonly (readonly string[])[] = [
      ['agents', 'live', 'eligibility', '--portal-token', leakedToken],
      ['agents', 'live', 'eligibility', `--portal-cookie=${leakedCookie}`],
      [
        'agents',
        'propose',
        '--message',
        'hello',
        '--idempotency-key',
        'k-1',
        '--portal-token',
        leakedToken,
      ],
      ['agents', 'proposals', 'list', STRATEGY_ID, `--portal-cookie=${leakedCookie}`],
    ];
    for (const argv of cases) {
      const res = await runWithMock(argv);
      expect(res.exitCode).toBe(2);
      expect(res.calls).toHaveLength(0);
      expect(res.stdout).toBe('');
      expect(res.stderr).not.toContain(leakedToken);
      expect(res.stderr).not.toContain(leakedCookie);
      expect(res.stderr).toContain('PREDICTEFY_PORTAL_TOKEN');
    }
  });
});

describe('Non-HTTPS remote origin refusal on mutating TA1L and TA1B commands', () => {
  const insecureApiEnv = {
    PREDICTEFY_API_URL: 'http://remote-api.example.test',
    PREDICTEFY_API_KEY: 'pfy_testkey0011223344',
  };

  const ta1lMutations: readonly (readonly [string, readonly string[]])[] = [
    [
      'agents live consent',
      [
        'agents',
        'live',
        'consent',
        '--terms-version',
        'v1',
        '--terms-hash',
        PUBLIC_HASH,
        '--confirm',
        '--idempotency-key',
        'live-consent-1',
      ],
    ],
    [
      'agents live limits update',
      [
        'agents',
        'live',
        'limits',
        '--max-order-usd',
        '25',
        '--confirm',
        '--idempotency-key',
        'live-limits-1',
      ],
    ],
    [
      'agents live bindings create',
      [
        'agents',
        'live',
        'bindings',
        'create',
        '--lane',
        'core_execution',
        '--venue',
        'kalshi',
        '--credential-id',
        CREDENTIAL_ID,
        '--confirm',
        '--idempotency-key',
        'live-bind-1',
      ],
    ],
    [
      'agents live start',
      [
        'agents',
        'live',
        'start',
        STRATEGY_ID,
        '--revision',
        '1',
        '--readiness-id',
        READINESS_ID,
        '--bindings',
        BINDING_ID,
        '--leg-policy',
        'single_venue',
        '--max-order-usd',
        '10',
        '--max-open-exposure-usd',
        '50',
        '--max-daily-spend-usd',
        '100',
        '--max-daily-loss-usd',
        '25',
        '--max-orders-per-minute',
        '5',
        '--max-open-orders',
        '5',
        '--confirm',
        '--idempotency-key',
        'live-start-1',
      ],
    ],
    [
      'agents live halt',
      ['agents', 'live', 'halt', RUN_ID, '--confirm', '--idempotency-key', 'live-halt-1'],
    ],
  ];

  it.each(ta1lMutations)('refuses non-HTTPS remote API origin for %s', async (_label, argv) => {
    const res = await runWithMock(argv, { env: insecureApiEnv });
    expect(res.exitCode).not.toBe(0);
    expect(res.calls).toHaveLength(0);
    expect(res.stderr).toContain('https://');
  });

  it('refuses non-HTTPS relay --base-url on agents live relays register', async () => {
    const res = await runWithMock(
      [
        'agents',
        'live',
        'relays',
        'register',
        '--name',
        'insecure-relay',
        '--base-url',
        'http://remote-relay.example.test',
        '--key-id',
        'rk-2',
        '--public-key',
        VALID_PUBKEY,
        '--confirm',
        '--idempotency-key',
        'relay-reg-2',
      ],
      {
        env: {
          PREDICTEFY_API_URL: 'https://api.example.test',
          PREDICTEFY_API_KEY: 'pfy_testkey0011223344',
        },
      },
    );
    expect(res.exitCode).toBe(2);
    expect(res.calls).toHaveLength(0);
    expect(res.stderr).toContain('https://');
  });

  const insecurePortalEnv = {
    PREDICTEFY_PORTAL_URL: 'http://remote-portal.example.test',
    PREDICTEFY_PORTAL_TOKEN: 'portal-secret-token-445566',
  };

  const ta1bMutations: readonly (readonly [string, readonly string[]])[] = [
    [
      'agents propose',
      [
        'agents',
        'propose',
        '--message',
        'Create a directional strategy',
        '--idempotency-key',
        'ta1b-propose-1',
      ],
    ],
    [
      'agents proposals apply',
      [
        'agents',
        'proposals',
        'apply',
        PROPOSAL_ID,
        '--new-agent',
        '--confirm',
        '--idempotency-key',
        'ta1b-apply-1',
      ],
    ],
    [
      'agents proposals reject',
      ['agents', 'proposals', 'reject', PROPOSAL_ID, '--idempotency-key', 'ta1b-reject-1'],
    ],
  ];

  it.each(ta1bMutations)('refuses non-HTTPS remote Portal origin for %s', async (_label, argv) => {
    const res = await runWithMock(argv, { env: insecurePortalEnv });
    expect(res.exitCode).toBe(2);
    expect(res.calls).toHaveLength(0);
    expect(res.stderr).toContain('PREDICTEFY_PORTAL_URL');
    expect(res.stderr).toContain('https://');
    expect(res.stderr).not.toContain(insecurePortalEnv.PREDICTEFY_PORTAL_TOKEN);
  });
});

describe('Shared word-boundary-safe secret redaction across TA1L and TA1B', () => {
  const apiKey = 'pfy_livekey9988.tail';
  const portalToken = 'pfy_portaltok77.tail';
  const cookieAccess = 'privy-access-secret-918273';
  const cookieIdentity = 'privy-id-secret-465748';
  const cookieRaw = `theme=dark; privy-token=${cookieAccess}; privy-id-token=${cookieIdentity}`;
  const relayLinkSecret = 'relay_link_4a5b6c7d8e9f';
  const pfyRelaySecret = 'pfy_relay_9f8e7d6c5b4a';
  const skSecret = 'sk_liveleak00112233';
  const bearerLeak = 'opaque-upstream-bearer-554433';
  const pairingCodeLeak = 'pair-opaque-776655';
  const fieldSecret = 'plain-relaycode-secret-value';

  const allSecrets = [
    apiKey,
    portalToken,
    '.tail',
    cookieAccess,
    cookieIdentity,
    cookieRaw,
    relayLinkSecret,
    pfyRelaySecret,
    skSecret,
    bearerLeak,
    pairingCodeLeak,
    fieldSecret,
  ];

  function leakedErrorResponse(): Response {
    return Response.json(
      {
        ok: false,
        success: false,
        error: {
          code: 'FEE_UNVERIFIED',
          message:
            `refused due to risk_limit_exceeded and FEE_UNVERIFIED ` +
            `(${DOMAIN_ERROR_CODES.join(' ')}); ` +
            `api=${apiKey} portal=${portalToken} cookie="${cookieRaw}" ` +
            `access=${cookieAccess} id=${cookieIdentity} ` +
            `Bearer ${bearerLeak} ${relayLinkSecret} ${pfyRelaySecret} ${skSecret} ` +
            `https://relay.example.test/pair?relayCode=${pairingCodeLeak}&link_code=${pairingCodeLeak}`,
          details: {
            reason: 'risk_limit_exceeded',
            secondaryCode: 'FEE_UNVERIFIED',
            relayCode: fieldSecret,
            authorization: `Bearer ${bearerLeak}`,
            [portalToken]: 'hidden-key-value',
            [relayLinkSecret]: 'hidden-relay-key-value',
          },
        },
      },
      { status: 409 },
    );
  }

  const redactionTargets: readonly (readonly [string, readonly string[]])[] = [
    [
      'TA1L agents live consent',
      [
        'agents',
        'live',
        'consent',
        '--terms-version',
        'v1',
        '--terms-hash',
        PUBLIC_HASH,
        '--confirm',
        '--idempotency-key',
        'red-live-1',
      ],
    ],
    [
      'TA1L agents live bindings create (with link-code)',
      [
        'agents',
        'live',
        'bindings',
        'create',
        '--lane',
        'delegated_wallet_relay',
        '--venue',
        'polymarket',
        '--relay-id',
        RELAY_ID,
        '--link-code',
        pairingCodeLeak,
        '--confirm',
        '--idempotency-key',
        'red-bind-1',
      ],
    ],
    [
      'TA1B agents propose (Portal token)',
      ['agents', 'propose', '--message', 'Draft strategy', '--idempotency-key', 'red-prop-1'],
    ],
    [
      'TA1B agents proposals reject (Portal session)',
      ['agents', 'proposals', 'reject', PROPOSAL_ID, '--idempotency-key', 'red-rej-1'],
    ],
  ];

  for (const [label, baseArgs] of redactionTargets) {
    it(`${label} redacts all leaked secrets while preserving domain error codes in human and --json modes`, async () => {
      const env = {
        PREDICTEFY_API_URL: 'https://api.example.test',
        PREDICTEFY_API_KEY: apiKey,
        PREDICTEFY_PORTAL_URL: 'https://portal.example.test',
        PREDICTEFY_PORTAL_TOKEN: portalToken,
        PREDICTEFY_PORTAL_COOKIE: cookieRaw,
      };
      for (const args of [baseArgs, [...baseArgs, '--json']]) {
        const res = await runWithMock(args, { env, respond: leakedErrorResponse });
        expect(res.exitCode).toBe(1);
        const combined = `${res.stdout}\n${res.stderr}`;
        for (const secret of allSecrets) {
          expect(combined).not.toContain(secret);
        }
        expect(combined).toMatch(/\[redacted\]/i);
        for (const domainCode of DOMAIN_ERROR_CODES) {
          expect(combined).toContain(domainCode);
        }
      }
    });
  }

  it('redacts Portal cookie sub-tokens even when cookie is the active TA1B session source', async () => {
    const res = await runWithMock(['agents', 'proposals', 'get', PROPOSAL_ID, '--json'], {
      env: {
        PREDICTEFY_PORTAL_URL: 'https://portal.example.test',
        PREDICTEFY_PORTAL_COOKIE: cookieRaw,
      },
      respond: leakedErrorResponse,
    });
    expect(res.exitCode).toBe(1);
    const combined = `${res.stdout}\n${res.stderr}`;
    for (const secret of [
      cookieRaw,
      cookieAccess,
      cookieIdentity,
      relayLinkSecret,
      pfyRelaySecret,
    ]) {
      expect(combined).not.toContain(secret);
    }
    expect(combined).toContain('risk_limit_exceeded');
    expect(combined).toContain('FEE_UNVERIFIED');
  });

  it('masks a 64-hex Portal token echoed as definitionHash while keeping real public hashes visible', async () => {
    const res = await runWithMock(['agents', 'proposals', 'get', PROPOSAL_ID, '--json'], {
      env: {
        PREDICTEFY_PORTAL_URL: 'https://portal.example.test',
        PREDICTEFY_PORTAL_TOKEN: HEX_PORTAL_TOKEN,
      },
      respond: () =>
        Response.json(
          {
            ok: true,
            data: {
              proposal: {
                id: PROPOSAL_ID,
                status: 'proposed',
                baseDefinitionHash: PUBLIC_HASH,
                definitionHash: HEX_PORTAL_TOKEN,
              },
            },
          },
          { status: 200 },
        ),
    });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).not.toContain(HEX_PORTAL_TOKEN);
    expect(res.stdout).toContain('"definitionHash":"[redacted]"');
    expect(res.stdout).toContain(`"baseDefinitionHash":"${PUBLIC_HASH}"`);
  });

  it('handles adversarial boundary inputs on shared redaction and argv refusal helpers', () => {
    // Word-boundary preservation + short secret safety.
    expect(
      redactPortalSecrets(
        'codes risk_limit_exceeded FEE_UNVERIFIED task_12345678 Bearer tok123 relay_link_abc999',
        ['', '   ', 'pfy_portaltok77.tail'],
      ),
    ).toBe('codes risk_limit_exceeded FEE_UNVERIFIED task_12345678 [redacted] [REDACTED]');
    // Single-character secret must not corrupt the [redacted] marker itself.
    expect(redactLiveText('[redacted] ok', ['e'])).toBe('[redacted] ok');
    expect(
      redactPortalSecrets('secret pfy_portaltok77.tail stays hidden', ['pfy_portaltok77.tail']),
    ).toBe('secret [redacted] stays hidden');
    // Sparse arrays, nulls, extreme numbers, and blank strings in argv refusal.
    const sparse: unknown[] = [];
    sparse[3] = '--portal-token=abc';
    expect(findRefusedSessionFlag(sparse)).toBe('--portal-token');
    expect(findRefusedSessionFlag([null, undefined, Number.NaN, Number.MAX_VALUE, '', '  '])).toBe(
      undefined,
    );
    expect(findRefusedSessionFlag(['agents', '--', '--portal-cookie=privy-token=x'])).toBe(
      undefined,
    );
  });
});
