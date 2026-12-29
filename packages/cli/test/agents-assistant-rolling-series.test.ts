// TA1B Check 7 CLI hardening: `agents templates --strategy-type directional`, `agents propose`
// (open-prompt newAgent: {} and strategy edits), `agents proposals list|get|apply|reject` over a
// signed-in Portal session, the shared Portal session precedence (environment, then config, with
// argv session flags refused) across the agents-v2 assistant and proposal commands, secret
// redaction, and rolling kind: 'series' target formatting and validation. Zero network.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from '@jest/globals';
import { runCli } from '../src/index.js';
import {
  findRefusedSessionFlag,
  parsePortalCookie,
  parsePortalToken,
  portalAuthHeaders,
  redactPortalSecrets,
  resolvePortalSession,
} from '../src/agents-portal-session.js';
import { formatProposalList } from '../src/agents-portal.js';
import { planProposalApply } from '../src/agents-proposal-apply.js';
import {
  MAX_SERIES_INTERVAL_SECONDS,
  formatAgentTarget,
  formatTargetList,
  validateAgentTarget,
  validateSeriesTarget,
  validateStrategyDefinitionTargets,
} from '../src/agents-ta1b.js';

const dir = mkdtempSync(join(tmpdir(), 'ta1b-portal-cli-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const PORTAL = 'https://portal.predictefy.com';
const PREFIX = '/api/platform/v1/agents/';
const PROPOSAL_ID = '6b1f0c52-8d0e-4c57-9a2b-3f7d5e1c9a77';
const STRATEGY_ID = '7d3f8a52-1b0c-4e65-8a91-3c5d7e9f1b88';
const T = '2026-12-28T18:00:00.000Z';
// The proposal fixture is fresh: created a minute ago and valid for 15 minutes after creation,
// so successful apply tests never rely on an already-expired proposal.
const PROPOSAL_CREATED_AT = new Date(Date.now() - 60_000).toISOString();
const PROPOSAL_EXPIRES_AT = new Date(Date.parse(PROPOSAL_CREATED_AT) + 15 * 60_000).toISOString();
const HASH = 'cd'.repeat(32);
const TAFCIR_PROMPT =
  'Buy Up on the BTC 5-minute up/down market when Up is at or above 90c in the final 30 seconds of each window';

const SERIES_TARGET = {
  kind: 'series',
  venue: 'polymarket',
  seriesId: 'btc-up-or-down-5m',
  intervalSeconds: 300,
  outcomeRole: 'up',
};
const SERIES_TEXT = 'series: polymarket btc-up-or-down-5m (300s, up)';

const DIRECTIONAL_DEFINITION = {
  schemaVersion: 1,
  template: 'directional-rule@1',
  params: { windowSeconds: 30, entryPriceCents: 90 },
  venues: ['polymarket'],
  targets: [SERIES_TARGET],
};

const PROPOSAL = {
  id: PROPOSAL_ID,
  status: 'proposed',
  strategyId: null,
  baseRevision: null,
  baseDefinitionHash: null,
  newAgent: { templateSlug: 'directional-rule' },
  before: null,
  after: DIRECTIONAL_DEFINITION,
  changes: [
    {
      op: 'set_param',
      path: '/params/windowSeconds',
      before: null,
      after: 30,
      label: 'Entry window',
      unit: 'seconds',
    },
    {
      op: 'add_target',
      path: '/targets',
      before: null,
      after: SERIES_TARGET,
      label: 'Rolling 5m series',
      unit: null,
    },
  ],
  explanation: 'Buy Up at or above 90c within the final 30 seconds of each 5-minute window.',
  riskImpact: {
    level: 'neutral',
    exposureCents: { before: null, after: 1000 },
    lossCents: { before: null, after: 1000 },
    modeChange: null,
    notes: [],
  },
  expiresAt: PROPOSAL_EXPIRES_AT,
  createdAt: PROPOSAL_CREATED_AT,
  appliedStrategyId: null,
  appliedRevision: null,
};

const DIRECTIONAL_TEMPLATE = {
  id: STRATEGY_ID,
  slug: 'directional-rule',
  kind: 'template',
  visibility: 'public',
  name: 'Directional rule',
  description: 'Trades rolling series markets.',
  templateKey: 'directional-rule@1',
  type: 'directional',
  venues: ['polymarket'],
  mode: 'paper',
  headRevision: 1,
  starCount: 0,
  forkCount: 0,
  starred: false,
  owner: { kind: 'predictefy' },
  orgId: null,
  forkedFrom: null,
  inputCount: 2,
  createdAt: T,
  updatedAt: T,
};

interface RecordedCall {
  origin: string;
  path: string;
  query: URLSearchParams;
  method?: string;
  headers: Headers;
  body: unknown;
}

type Reply = { status: number; body: unknown };

function secret(prefix: string): string {
  return `${prefix}.${randomUUID().replace(/-/g, '')}.${randomUUID().replace(/-/g, '')}`;
}

async function invoke(
  args: string[],
  handler: (call: RecordedCall) => Reply,
  env: Record<string, string> = {},
  withApiKey = true,
) {
  const calls: RecordedCall[] = [];
  let out = '';
  let err = '';
  const code = await runCli(args, {
    env: withApiKey ? { PREDICTEFY_API_KEY: 'pfy_test_portal_parity', ...env } : { ...env },
    homedir: () => '/nonexistent-predictefy-home',
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
    fetch: async (input, init) => {
      const url = new URL(String(input));
      const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      const call: RecordedCall = {
        origin: url.origin,
        path: url.pathname,
        query: url.searchParams,
        method: init?.method,
        headers: new Headers(init?.headers),
        body,
      };
      calls.push(call);
      const reply = handler(call);
      return Response.json(reply.body, { status: reply.status });
    },
  });
  return { code, out, err, calls };
}

const portalOk = (data: unknown): Reply => ({ status: 200, body: { ok: true, data } });
const session = (token: string) => ({ PREDICTEFY_PORTAL_TOKEN: token });

function expectHidden(result: { out: string; err: string }, ...values: string[]) {
  for (const value of values) {
    expect(result.out).not.toContain(value);
    expect(result.err).not.toContain(value);
  }
}

describe('agents templates --strategy-type directional', () => {
  it('sends type=directional and shows the directional-rule@1 template key', async () => {
    const result = await invoke(['agents', 'templates', '--strategy-type', 'directional'], () => ({
      status: 200,
      body: {
        success: true,
        data: { templates: [DIRECTIONAL_TEMPLATE], page: { nextCursor: null, limit: 25 } },
      },
    }));
    expect(result.code).toBe(0);
    expect(result.calls).toHaveLength(1);
    expect(result.calls[0]?.path).toBe('/v1/agents/templates');
    expect(result.calls[0]?.query.get('type')).toBe('directional');
    expect(result.out).toContain('directional-rule@1');
    expect(result.out).toContain('directional');
  });

  it('accepts a matching --type and refuses a conflicting one without a request', async () => {
    const reply = (): Reply => ({
      status: 200,
      body: { success: true, data: { templates: [], page: { nextCursor: null, limit: 25 } } },
    });
    const same = await invoke(
      ['agents', 'templates', '--type', 'directional', '--strategy-type', 'directional'],
      reply,
    );
    expect(same.code).toBe(0);
    expect(same.calls[0]?.query.get('type')).toBe('directional');

    const conflict = await invoke(
      ['agents', 'templates', '--type', 'scanner', '--strategy-type', 'directional'],
      reply,
    );
    expect(conflict.code).toBe(2);
    expect(conflict.calls).toHaveLength(0);

    const unknown = await invoke(['agents', 'templates', '--strategy-type', 'live'], reply);
    expect(unknown.code).toBe(2);
    expect(unknown.calls).toHaveLength(0);
  });
});

describe('agents propose', () => {
  it("drafts Tafcir's BTC 5m prompt as an open-prompt newAgent: {} proposal over the Portal", async () => {
    const token = secret('eyJportal');
    const key = 'ta1b-propose-' + randomUUID();
    const result = await invoke(
      ['agents', 'propose', '--message', TAFCIR_PROMPT, '--idempotency-key', key],
      () =>
        portalOk({
          reply: { kind: 'proposal', text: 'Here is a draft.' },
          proposal: PROPOSAL,
        }),
      session(token),
    );
    expect(result.err).toBe('');
    expect(result.code).toBe(0);
    expect(result.calls).toHaveLength(1);
    const call = result.calls[0];
    expect(call?.origin).toBe(PORTAL);
    expect(call?.path).toBe(`${PREFIX}assistant/messages`);
    expect(call?.method).toBe('POST');
    expect(call?.body).toEqual({ newAgent: {}, message: TAFCIR_PROMPT });
    expect(call?.headers.get('authorization')).toBe(`Bearer ${token}`);
    expect(call?.headers.get('idempotency-key')).toBe(key);
    expect(call?.headers.get('cookie')).toBeNull();
    expect(call?.headers.has('x-predictefy-agents-contract')).toBe(false);
    expect(result.out).toContain(SERIES_TEXT);
    expect(result.out).toContain('directional-rule@1');
    expect(result.out).toContain('Proposal only (not applied)');
    expectHidden(result, token);
  });

  it('edits an existing strategy with --strategy-id, --base-revision and --history', async () => {
    const token = secret('eyJedit');
    const turns = [
      { role: 'user', text: 'Make a BTC 5m strategy' },
      { role: 'assistant', text: 'Which side?' },
    ];
    const result = await invoke(
      [
        'agents',
        'propose',
        '--message',
        'Use the Down side instead',
        '--strategy-id',
        STRATEGY_ID,
        '--base-revision',
        '3',
        '--history',
        JSON.stringify(turns),
        '--idempotency-key',
        'ta1b-edit-1',
      ],
      () =>
        portalOk({ reply: { kind: 'clarification', text: 'Confirm the window?' }, proposal: null }),
      session(token),
    );
    expect(result.code).toBe(0);
    expect(result.calls[0]?.body).toEqual({
      strategyId: STRATEGY_ID,
      baseRevision: 3,
      message: 'Use the Down side instead',
      history: turns,
    });
    expect(result.out).toContain('Confirm the window?');
  });

  it.each([
    ['no Portal session', ['--message', 'x', '--idempotency-key', 'k-1'], {}],
    [
      'a strategy without a base revision',
      ['--message', 'x', '--strategy-id', STRATEGY_ID, '--idempotency-key', 'k-2'],
      session('tok'),
    ],
    [
      'a strategy with a template slug',
      [
        '--message',
        'x',
        '--strategy-id',
        STRATEGY_ID,
        '--base-revision',
        '1',
        '--template-slug',
        'directional-rule',
        '--idempotency-key',
        'k-3',
      ],
      session('tok'),
    ],
    [
      'bad history JSON',
      ['--message', 'x', '--history', '[{', '--idempotency-key', 'k-4'],
      session('tok'),
    ],
    [
      'history with an unknown role',
      [
        '--message',
        'x',
        '--history',
        '[{"role":"system","text":"hi"}]',
        '--idempotency-key',
        'k-5',
      ],
      session('tok'),
    ],
    ['a missing idempotency key', ['--message', 'x'], session('tok')],
  ])('refuses %s with exit 2 and no request', async (_name, extra, env) => {
    const result = await invoke(['agents', 'propose', ...extra], () => portalOk({}), env);
    expect(result.code).toBe(2);
    expect(result.calls).toHaveLength(0);
  });

  it('names the session sources when no Portal session exists', async () => {
    const result = await invoke(
      ['agents', 'propose', '--message', 'x', '--idempotency-key', 'k-6'],
      () => portalOk({}),
    );
    expect(result.code).toBe(2);
    expect(result.err).not.toContain('--portal-token');
    expect(result.err).toContain('PREDICTEFY_PORTAL_TOKEN');
    expect(result.err).toContain('PREDICTEFY_PORTAL_COOKIE');
    expect(result.err).toContain('portal_session_token');
  });
});

describe('Portal session precedence', () => {
  const propose = (extra: string[]) => [
    'agents',
    'propose',
    '--message',
    TAFCIR_PROMPT,
    '--idempotency-key',
    'precedence-' + randomUUID(),
    ...extra,
  ];
  const reply = () => portalOk({ reply: { kind: 'explanation', text: 'ok' }, proposal: null });

  it('turns PREDICTEFY_PORTAL_COOKIE into bearer and identity headers and never forwards the cookie', async () => {
    const access = secret('access');
    const identity = secret('identity');
    const cookie = `theme=dark; privy-token=${access}; privy-id-token=${identity}`;
    const result = await invoke(propose([]), reply, { PREDICTEFY_PORTAL_COOKIE: cookie });
    expect(result.code).toBe(0);
    const headers = result.calls[0]?.headers;
    expect(headers?.get('authorization')).toBe(`Bearer ${access}`);
    expect(headers?.get('x-privy-id-token')).toBe(identity);
    expect(headers?.get('cookie')).toBeNull();
    expectHidden(result, access, identity, cookie);
  });

  it('prefers PREDICTEFY_PORTAL_TOKEN over PREDICTEFY_PORTAL_COOKIE', async () => {
    const envToken = secret('env');
    const result = await invoke(propose([]), reply, {
      PREDICTEFY_PORTAL_TOKEN: envToken,
      PREDICTEFY_PORTAL_COOKIE: `privy-token=${secret('cookie')}`,
    });
    expect(result.calls[0]?.headers.get('authorization')).toBe(`Bearer ${envToken}`);
  });

  it('uses PREDICTEFY_PORTAL_COOKIE when no token is set, and a blank token counts as unset', async () => {
    const access = secret('access');
    const result = await invoke(propose([]), reply, {
      PREDICTEFY_PORTAL_TOKEN: '   ',
      PREDICTEFY_PORTAL_COOKIE: `privy-token=${access}`,
    });
    expect(result.code).toBe(0);
    expect(result.calls[0]?.headers.get('authorization')).toBe(`Bearer ${access}`);
  });

  it('falls back to portal_session_token in the config file last', async () => {
    const home = mkdtempSync(join(dir, 'home-'));
    const configToken = secret('config');
    writeFileSync(join(home, 'config.toml'), `portal_session_token = "${configToken}"\n`);
    const fromConfig = await invoke(propose([]), reply, { PREDICTEFY_HOME: home });
    expect(fromConfig.code).toBe(0);
    expect(fromConfig.calls[0]?.headers.get('authorization')).toBe(`Bearer ${configToken}`);
    expectHidden(fromConfig, configToken);

    const envToken = secret('env');
    const fromEnv = await invoke(propose([]), reply, {
      PREDICTEFY_HOME: home,
      PREDICTEFY_PORTAL_TOKEN: envToken,
    });
    expect(fromEnv.calls[0]?.headers.get('authorization')).toBe(`Bearer ${envToken}`);
  });

  it('uses PREDICTEFY_PORTAL_URL as the Portal origin', async () => {
    const result = await invoke(propose([]), reply, {
      ...session('tok-origin'),
      PREDICTEFY_PORTAL_URL: 'https://portal.staging.example/',
    });
    expect(result.calls[0]?.origin).toBe('https://portal.staging.example');
  });

  it.each([
    ['--portal-token with a separate value', ['--portal-token', 'hidden-secret-value']],
    ['--portal-token=value', ['--portal-token=hidden-secret-value']],
    ['--portal-cookie with a separate value', ['--portal-cookie', 'privy-token=hidden-cookie']],
    ['--portal-cookie=value', ['--portal-cookie=privy-token=hidden-cookie']],
  ])(
    'refuses %s on argv with exit 2, no request, and no echo, even with a valid session',
    async (_name, extra) => {
      const flag = extra[0]!.startsWith('--portal-token') ? '--portal-token' : '--portal-cookie';
      const result = await invoke(propose(extra), reply, session(secret('env')));
      expect(result.code).toBe(2);
      expect(result.calls).toHaveLength(0);
      expect(result.out).toBe('');
      expect(result.err).toContain(`${flag} is not accepted`);
      expect(result.err).toContain('PREDICTEFY_PORTAL_TOKEN');
      expect(result.err).toContain('PREDICTEFY_PORTAL_COOKIE');
      expect(result.err).toContain('portal_session_token');
      expectHidden(result, 'hidden-secret-value', 'hidden-cookie');
    },
  );

  it('refuses argv session flags on every command, including ones without a Portal route', async () => {
    for (const args of [
      ['agents', 'templates', '--portal-token', 'hidden-templates-value'],
      ['agents-v2', 'proposal', 'list', STRATEGY_ID, '--portal-cookie', 'privy-token=hidden-v2'],
    ]) {
      const result = await invoke(args, () => portalOk({}));
      expect(result.code).toBe(2);
      expect(result.calls).toHaveLength(0);
      expectHidden(result, 'hidden-templates-value', 'hidden-v2');
    }
  });

  it('refuses an invalid environment token instead of falling through to the config', async () => {
    const result = await invoke(propose([]), reply, { PREDICTEFY_PORTAL_TOKEN: 'bad env token' });
    expect(result.code).toBe(2);
    expect(result.calls).toHaveLength(0);
    expect(result.err).toContain('PREDICTEFY_PORTAL_TOKEN');
    expectHidden(result, 'bad env token');
  });

  it.each([
    ['a cookie without privy-token', 'theme=hidden-cookie-value'],
    ['a cookie with two privy-token pairs', 'privy-token=hid1; privy-token=hid2'],
  ])('refuses %s in PREDICTEFY_PORTAL_COOKIE without echoing it', async (_name, cookie) => {
    const result = await invoke(propose([]), reply, { PREDICTEFY_PORTAL_COOKIE: cookie });
    expect(result.code).toBe(2);
    expect(result.calls).toHaveLength(0);
    expectHidden(result, 'hidden-cookie-value', 'hid1', 'hid2');
  });
});

describe('agents proposals list|get|apply|reject', () => {
  it('lists proposals with status and page filters and shows rolling series targets', async () => {
    const token = secret('list');
    const result = await invoke(
      ['agents', 'proposals', 'list', STRATEGY_ID, '--status', 'proposed', '--limit', '5'],
      () => portalOk({ proposals: [PROPOSAL], page: { nextCursor: 'cur-2', limit: 5 } }),
      session(token),
    );
    expect(result.code).toBe(0);
    const call = result.calls[0];
    expect(call?.method).toBe('GET');
    expect(call?.path).toBe(`${PREFIX}strategies/${STRATEGY_ID}/proposals`);
    expect([...(call?.query.keys() ?? [])].sort()).toEqual(['limit', 'status']);
    expect(call?.query.get('status')).toBe('proposed');
    expect(result.out).toContain(PROPOSAL_ID);
    expect(result.out).toContain(SERIES_TEXT);
    expect(result.out).toContain('Next page: --cursor cur-2');
    expectHidden(result, token);
  });

  it('prints the raw envelope under --json without the session token', async () => {
    const token = secret('json');
    const result = await invoke(
      ['agents', 'proposals', 'get', PROPOSAL_ID, '--json'],
      () => portalOk({ proposal: PROPOSAL }),
      session(token),
    );
    expect(result.code).toBe(0);
    const parsed: unknown = JSON.parse(result.out);
    expect(parsed).toMatchObject({ ok: true, data: { proposal: { id: PROPOSAL_ID } } });
    expectHidden(result, token);
  });

  it('shows one proposal with changes, units, series targets and risk', async () => {
    const result = await invoke(
      ['agents', 'proposals', 'get', PROPOSAL_ID],
      () => portalOk({ proposal: PROPOSAL }),
      session('tok-get'),
    );
    expect(result.code).toBe(0);
    expect(result.calls[0]?.path).toBe(`${PREFIX}proposals/${PROPOSAL_ID}`);
    expect(result.out).toContain(SERIES_TEXT);
    expect(result.out).toContain('seconds');
    expect(result.out).toContain('neutral');
  });

  it('applies a reviewed, unexpired new-agent proposal after re-reading it', async () => {
    expect(Date.parse(PROPOSAL.expiresAt)).toBeGreaterThan(Date.now());
    expect(Date.parse(PROPOSAL.expiresAt) - Date.parse(PROPOSAL.createdAt)).toBe(15 * 60_000);
    const access = secret('apply');
    const key = 'ta1b-apply-' + randomUUID();
    const result = await invoke(
      [
        'agents',
        'proposals',
        'apply',
        PROPOSAL_ID,
        '--new-agent',
        '--name',
        'BTC 5m Up',
        '--confirm',
        '--idempotency-key',
        key,
      ],
      (call) =>
        call.method === 'GET'
          ? portalOk({ proposal: PROPOSAL })
          : {
              status: 201,
              body: {
                ok: true,
                data: { strategy: { id: STRATEGY_ID }, revision: { revision: 1 } },
              },
            },
      { PREDICTEFY_PORTAL_COOKIE: `privy-token=${access}` },
    );
    expect(result.err).toBe('');
    expect(result.code).toBe(0);
    expect(result.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `GET ${PREFIX}proposals/${PROPOSAL_ID}`,
      `POST ${PREFIX}proposals/${PROPOSAL_ID}/apply`,
    ]);
    expect(result.calls[1]?.body).toEqual({ expectedParentRevision: null, name: 'BTC 5m Up' });
    expect(result.calls[1]?.headers.get('idempotency-key')).toBe(key);
    expectHidden(result, access);
  });

  it('applies over a Portal session alone, with no API key configured', async () => {
    const token = secret('portalonly');
    const result = await invoke(
      [
        'agents',
        'proposals',
        'apply',
        PROPOSAL_ID,
        '--new-agent',
        '--confirm',
        '--idempotency-key',
        'portal-only-' + randomUUID(),
      ],
      (call) =>
        call.method === 'GET'
          ? portalOk({ proposal: PROPOSAL })
          : portalOk({ strategy: { id: STRATEGY_ID }, revision: { revision: 1 } }),
      session(token),
      false,
    );
    expect(result.err).toBe('');
    expect(result.code).toBe(0);
    expect(result.calls).toHaveLength(2);
    for (const call of result.calls) {
      expect(call.origin).toBe(PORTAL);
      expect(call.headers.get('authorization')).toBe(`Bearer ${token}`);
    }
    expect(result.err + result.out).not.toContain('API key');
    expectHidden(result, token);
  });

  it('runs agents-v2 assistant propose over a Portal session alone, with no API key configured', async () => {
    const token = secret('portalonlyv2');
    const result = await invoke(
      [
        'agents-v2',
        'assistant',
        'propose',
        '--new-agent',
        '--message',
        TAFCIR_PROMPT,
        '--idempotency-key',
        'portal-only-v2-' + randomUUID(),
      ],
      () => portalOk({ reply: { kind: 'proposal', text: 'Draft' }, proposal: PROPOSAL }),
      session(token),
      false,
    );
    expect(result.err).toBe('');
    expect(result.code).toBe(0);
    expect(result.calls[0]?.path).toBe(`${PREFIX}assistant/messages`);
    expect(result.calls[0]?.headers.get('authorization')).toBe(`Bearer ${token}`);
    expectHidden(result, token);
  });

  it('reports the Portal refusal of an expired proposal and does not claim success', async () => {
    const expiredAt = new Date(Date.now() - 60_000).toISOString();
    const expired = { ...PROPOSAL, status: 'expired', expiresAt: expiredAt };
    const result = await invoke(
      [
        'agents',
        'proposals',
        'apply',
        PROPOSAL_ID,
        '--new-agent',
        '--confirm',
        '--idempotency-key',
        'expired-' + randomUUID(),
      ],
      (call) =>
        call.method === 'GET'
          ? portalOk({ proposal: expired })
          : {
              status: 409,
              body: {
                ok: false,
                error: {
                  code: 'PROPOSAL_EXPIRED',
                  message: 'proposal expired',
                  retryable: false,
                },
              },
            },
      session(secret('expired')),
    );
    expect(result.code).toBe(1);
    expect(result.calls.map((c) => c.method)).toEqual(['GET', 'POST']);
    expect(result.err).toContain('PROPOSAL_EXPIRED');
    expect(result.out).toBe('');
  });

  it('refuses to apply a proposal with an invalid rolling series target', async () => {
    const bad = {
      ...PROPOSAL,
      after: { ...DIRECTIONAL_DEFINITION, targets: [{ ...SERIES_TARGET, intervalSeconds: 0 }] },
    };
    const result = await invoke(
      [
        'agents',
        'proposals',
        'apply',
        PROPOSAL_ID,
        '--new-agent',
        '--confirm',
        '--idempotency-key',
        'bad-series-1',
      ],
      () => portalOk({ proposal: bad }),
      session('tok-bad'),
    );
    expect(result.code).toBe(2);
    expect(result.calls).toHaveLength(1);
    expect(result.err).toContain('Invalid proposal target');
  });

  it.each([
    ['without --confirm', ['--new-agent', '--idempotency-key', 'c-1']],
    [
      'with --new-agent and a base revision',
      ['--new-agent', '--expected-parent-revision', '2', '--confirm', '--idempotency-key', 'c-2'],
    ],
    [
      'an edit without the base hash',
      ['--expected-parent-revision', '2', '--confirm', '--idempotency-key', 'c-3'],
    ],
  ])('refuses apply %s with no request', async (_name, extra) => {
    const result = await invoke(
      ['agents', 'proposals', 'apply', PROPOSAL_ID, ...extra],
      () => portalOk({ proposal: PROPOSAL }),
      session('tok-c'),
    );
    expect(result.code).toBe(2);
    expect(result.calls).toHaveLength(0);
  });

  it('rejects a proposal with an empty JSON body', async () => {
    const token = secret('reject');
    const result = await invoke(
      ['agents', 'proposals', 'reject', PROPOSAL_ID, '--idempotency-key', 'rej-1'],
      () => portalOk({ proposal: { ...PROPOSAL, status: 'rejected' } }),
      session(token),
    );
    expect(result.code).toBe(0);
    expect(result.calls[0]?.method).toBe('POST');
    expect(result.calls[0]?.path).toBe(`${PREFIX}proposals/${PROPOSAL_ID}/reject`);
    expect(result.calls[0]?.body).toEqual({});
    expect(result.calls[0]?.headers.get('content-type')).toBe('application/json');
    expect(result.out).toContain('rejected');
    expect(result.out).not.toContain('Proposal only (not applied)');
    expectHidden(result, token);
  });

  it.each([[[]], [['--json']]])(
    'masks a session secret that the Portal echoes in an error (%j)',
    async (flags) => {
      const access = secret('echoed');
      const identity = secret('echoid');
      const cookie = `privy-token=${access}; privy-id-token=${identity}`;
      const result = await invoke(
        ['agents', 'proposals', 'get', PROPOSAL_ID, ...flags],
        () => ({
          status: 401,
          body: {
            ok: false,
            error: {
              code: 'UNAUTHENTICATED',
              message: `token ${access} with id ${identity} from cookie ${cookie} is invalid`,
              retryable: false,
            },
          },
        }),
        { PREDICTEFY_PORTAL_COOKIE: cookie },
      );
      expect(result.code).toBe(1);
      expect(result.out + result.err).toContain('UNAUTHENTICATED');
      expectHidden(result, access, identity, cookie);
    },
  );

  it('refuses a concrete --venue on Portal commands', async () => {
    const result = await invoke(
      ['agents', 'proposals', 'get', PROPOSAL_ID, '--venue', 'kalshi'],
      () => portalOk({ proposal: PROPOSAL }),
      session('tok-v'),
    );
    expect(result.code).toBe(2);
    expect(result.calls).toHaveLength(0);
  });
});

describe('agents-v2 assistant and proposal commands share the Portal session precedence', () => {
  it('routes agents-v2 proposal list to the Portal with PREDICTEFY_PORTAL_TOKEN and never sends it as a query', async () => {
    const token = secret('v2list');
    const result = await invoke(
      ['agents-v2', 'proposal', 'list', STRATEGY_ID, '--status', 'proposed'],
      () => portalOk({ proposals: [PROPOSAL], page: { nextCursor: null, limit: 25 } }),
      session(token),
    );
    expect(result.code).toBe(0);
    const call = result.calls[0];
    expect(call?.origin).toBe(PORTAL);
    expect(call?.path).toBe(`${PREFIX}strategies/${STRATEGY_ID}/proposals`);
    expect([...(call?.query.keys() ?? [])]).toEqual(['status']);
    expect(call?.headers.get('authorization')).toBe(`Bearer ${token}`);
    expectHidden(result, token);
  });

  it('keeps agents-v2 proposal list on the API key without a Portal session', async () => {
    const result = await invoke(
      ['agents-v2', 'proposal', 'list', STRATEGY_ID, '--kind', 'rules'],
      () => ({
        status: 200,
        body: { success: true, data: { proposals: [], page: { nextCursor: null, limit: 25 } } },
      }),
    );
    expect(result.code).toBe(0);
    const call = result.calls[0];
    expect(call?.path).toBe(`/v1/agents/strategies/${STRATEGY_ID}/proposals`);
    expect(call?.query.get('kind')).toBe('rules');
    expect(call?.headers.get('authorization')).toBe('Bearer pfy_test_portal_parity');
    expect(call?.headers.get('x-predictefy-agents-contract')).toBe('agents-v2');
  });

  it('refuses --kind on the Portal proposal list instead of dropping it', async () => {
    const result = await invoke(
      ['agents-v2', 'proposal', 'list', STRATEGY_ID, '--kind', 'rules'],
      () => portalOk({}),
      { PREDICTEFY_PORTAL_TOKEN: secret('env') },
    );
    expect(result.code).toBe(2);
    expect(result.calls).toHaveLength(0);
  });

  it('routes agents-v2 assistant propose and proposal reject through PREDICTEFY_PORTAL_COOKIE', async () => {
    const access = secret('v2cookie');
    const env = { PREDICTEFY_PORTAL_COOKIE: `privy-token=${access}` };
    const propose = await invoke(
      [
        'agents-v2',
        'assistant',
        'propose',
        '--new-agent',
        '--message',
        TAFCIR_PROMPT,
        '--idempotency-key',
        'v2-p-1',
      ],
      () => portalOk({ reply: { kind: 'proposal', text: 'Draft' }, proposal: PROPOSAL }),
      env,
    );
    expect(propose.code).toBe(0);
    expect(propose.calls[0]?.path).toBe(`${PREFIX}assistant/messages`);
    expect(propose.calls[0]?.body).toEqual({ newAgent: {}, message: TAFCIR_PROMPT });
    expect(propose.calls[0]?.headers.get('authorization')).toBe(`Bearer ${access}`);
    expectHidden(propose, access);

    const reject = await invoke(
      ['agents-v2', 'proposal', 'reject', PROPOSAL_ID, '--idempotency-key', 'v2-r-1'],
      () => portalOk({ proposal: { ...PROPOSAL, status: 'rejected' } }),
      env,
    );
    expect(reject.code).toBe(0);
    expect(reject.calls[0]?.path).toBe(`${PREFIX}proposals/${PROPOSAL_ID}/reject`);
    expect(reject.calls[0]?.body).toEqual({});
  });

  it('applies through agents-v2 proposal approve with an edit base over the Portal', async () => {
    const edit = {
      ...PROPOSAL,
      strategyId: STRATEGY_ID,
      baseRevision: 4,
      baseDefinitionHash: HASH,
      newAgent: null,
    };
    const result = await invoke(
      [
        'agents-v2',
        'proposal',
        'approve',
        PROPOSAL_ID,
        '--expected-parent-revision',
        '4',
        '--base-definition-hash',
        HASH,
        '--confirm',
        '--idempotency-key',
        'v2-a-1',
      ],
      (call) =>
        call.method === 'GET'
          ? portalOk({ proposal: edit })
          : portalOk({ strategy: { id: STRATEGY_ID }, revision: { revision: 5 } }),
      session('tok-approve'),
    );
    expect(result.code).toBe(0);
    expect(result.calls[1]?.path).toBe(`${PREFIX}proposals/${PROPOSAL_ID}/apply`);
    expect(result.calls[1]?.body).toEqual({ expectedParentRevision: 4 });
  });
});

describe('rolling kind: series targets', () => {
  it('formats a series target and a target list without truncation', () => {
    expect(formatAgentTarget(SERIES_TARGET)).toBe(SERIES_TEXT);
    expect(formatTargetList([SERIES_TARGET])).toBe(`- ${SERIES_TEXT}\n`);
    expect(formatAgentTarget({ kind: 'series' })).toBe(
      'series: missing-venue missing-series (missing-interval, missing-role)',
    );
    expect(formatAgentTarget({ ...SERIES_TARGET, intervalSeconds: Number.NaN })).toContain(
      'missing-interval',
    );
    expect(formatAgentTarget(null)).toBe('invalid target');
  });

  it('accepts the bounds of a valid series target', () => {
    expect(validateSeriesTarget(SERIES_TARGET)).toEqual({ ok: true, value: SERIES_TARGET });
    const max = { ...SERIES_TARGET, intervalSeconds: MAX_SERIES_INTERVAL_SECONDS };
    expect(validateSeriesTarget(max).ok).toBe(true);
    expect(validateAgentTarget({ ...SERIES_TARGET, outcomeRole: 'down' }).ok).toBe(true);
  });

  it.each<[string, unknown]>([
    ['null', null],
    ['an array', [SERIES_TARGET]],
    ['a string', 'series'],
    ['a zero interval', { ...SERIES_TARGET, intervalSeconds: 0 }],
    ['a fractional interval', { ...SERIES_TARGET, intervalSeconds: 300.5 }],
    ['an infinite interval', { ...SERIES_TARGET, intervalSeconds: Number.POSITIVE_INFINITY }],
    ['a NaN interval', { ...SERIES_TARGET, intervalSeconds: Number.NaN }],
    ['an extreme interval', { ...SERIES_TARGET, intervalSeconds: 1e308 }],
    [
      'an interval above the cap',
      { ...SERIES_TARGET, intervalSeconds: MAX_SERIES_INTERVAL_SECONDS + 1 },
    ],
    ['a string interval', { ...SERIES_TARGET, intervalSeconds: '300' }],
    ['a blank seriesId', { ...SERIES_TARGET, seriesId: '' }],
    ['a padded seriesId', { ...SERIES_TARGET, seriesId: ' btc ' }],
    ['a control character seriesId', { ...SERIES_TARGET, seriesId: 'btc\u0000' }],
    ['an uppercase venue', { ...SERIES_TARGET, venue: 'Polymarket' }],
    ['an unknown outcome role', { ...SERIES_TARGET, outcomeRole: 'sideways' }],
    ['an extra field', { ...SERIES_TARGET, marketId: 'm-1' }],
  ])('rejects %s', (_name, value) => {
    expect(validateSeriesTarget(value).ok).toBe(false);
  });

  it('rejects sparse or oversized target arrays on a definition', () => {
    const sparse: unknown[] = [];
    sparse[1] = SERIES_TARGET;
    expect(validateStrategyDefinitionTargets({ targets: sparse }).ok).toBe(false);
    expect(validateStrategyDefinitionTargets({ targets: Array(9).fill(SERIES_TARGET) }).ok).toBe(
      false,
    );
    expect(validateStrategyDefinitionTargets(null).ok).toBe(false);
    expect(validateStrategyDefinitionTargets({ targets: [SERIES_TARGET] }).ok).toBe(true);
  });

  it('formats proposal lists defensively', () => {
    expect(formatProposalList({ proposals: [PROPOSAL], page: { nextCursor: null } })).toContain(
      SERIES_TEXT,
    );
    expect(
      formatProposalList({ proposals: [null, 3, { id: 'x', after: { targets: 'bad' } }] }),
    ).toContain('x');
    expect(formatProposalList({})).not.toContain('Next page');
  });
});

describe('Portal session boundary parsers (adversarial)', () => {
  it.each<[string, unknown]>([
    ['null', null],
    ['a number', 42],
    ['an object', { token: 'x' }],
    ['a blank string', '   '],
    ['an inner space', 'abc def'],
    ['a control character', 'abc\u0007'],
    ['an oversized token', 'a'.repeat(8_193)],
  ])('rejects a token that is %s without echoing it', (_name, value) => {
    const result = parsePortalToken(value, 'PREDICTEFY_PORTAL_TOKEN');
    expect(result.ok).toBe(false);
    if (!result.ok && typeof value === 'string' && value.trim()) {
      expect(result.error).not.toContain(value.trim());
    }
  });

  it('strips an optional Bearer prefix from a token', () => {
    expect(parsePortalToken('Bearer abc.def', 'x')).toEqual({ ok: true, value: 'abc.def' });
  });

  it.each<[string, unknown]>([
    ['null', null],
    ['a blank string', ''],
    ['a pair without a name', '=value'],
    ['a pair without a value separator', 'privy-token'],
    ['no privy-token', 'privy-id-token=abc'],
    ['a duplicated privy-token', 'privy-token=a; privy-token=b'],
    ['a duplicated privy-id-token', 'privy-token=a; privy-id-token=b; privy-id-token=c'],
    ['a privy-token with a comma', 'privy-token=a,b'],
    ['an invalid cookie name', 'bad name=1; privy-token=a'],
    ['a newline', 'privy-token=a\nInjected: 1'],
  ])('rejects a cookie that is %s', (_name, value) => {
    expect(parsePortalCookie(value, 'PREDICTEFY_PORTAL_COOKIE').ok).toBe(false);
  });

  it('accepts a Cookie: prefix, quoted values, and ignores unrelated cookies', () => {
    expect(parsePortalCookie('Cookie: a=1; privy-token="tok"; privy-id-token=id', 'c')).toEqual({
      ok: true,
      value: { accessToken: 'tok', identityToken: 'id' },
    });
  });

  it('resolves environment, then config, and nothing when all are blank', () => {
    expect(resolvePortalSession({})).toEqual({ ok: true, value: undefined });
    expect(resolvePortalSession({ envToken: ' ', envCookie: '', configToken: '' })).toEqual({
      ok: true,
      value: undefined,
    });
    const config = resolvePortalSession({ configToken: 'cfg' });
    expect(config.ok && config.value?.source).toBe('config');
    const env = resolvePortalSession({ envCookie: 'privy-token=ck', configToken: 'cfg' });
    expect(env.ok && env.value?.accessToken).toBe('ck');
    const token = resolvePortalSession({ envToken: 'et', envCookie: 'privy-token=ck' });
    expect(token.ok && token.value?.accessToken).toBe('et');
    expect(resolvePortalSession({ configToken: 'bad config token' }).ok).toBe(false);
    expect(resolvePortalSession({ envToken: 42, envCookie: null })).toEqual({
      ok: true,
      value: undefined,
    });
  });

  it.each<[string, unknown[], string | undefined]>([
    ['an empty argv', [], undefined],
    ['a separate --portal-token', ['agents', '--portal-token', 'v'], '--portal-token'],
    ['an inline --portal-cookie', ['agents', '--portal-cookie=privy-token=v'], '--portal-cookie'],
    ['a flag after the -- terminator', ['agents', '--', '--portal-token', 'v'], undefined],
    ['a longer flag name', ['--portal-tokens', '--portal-cookie-x'], undefined],
    ['a single-dash form', ['-portal-token'], undefined],
    ['non-string entries', [null, 7, undefined, { a: 1 }, '--portal-token'], '--portal-token'],
    ['a sparse array', Array<unknown>(3), undefined],
  ])('finds the refused session flag in %s', (_name, argv, expected) => {
    expect(findRefusedSessionFlag(argv)).toBe(expected);
  });

  it('builds headers and redacts every secret of a session', () => {
    const resolved = resolvePortalSession({
      envCookie: 'privy-token=acc123; privy-id-token=idt456',
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok || resolved.value === undefined) return;
    expect(portalAuthHeaders(resolved.value)).toEqual({
      authorization: 'Bearer acc123',
      'x-privy-id-token': 'idt456',
    });
    expect(redactPortalSecrets('a acc123 b idt456 c', resolved.value.secrets)).toBe(
      'a [redacted] b [redacted] c',
    );
    expect(redactPortalSecrets('nothing here', [''])).toBe('nothing here');
  });

  it('plans apply bodies and refuses inconsistent flag sets', () => {
    expect(planProposalApply(PROPOSAL_ID, { newAgent: true }).body).toEqual({
      expectedParentRevision: null,
    });
    expect(
      planProposalApply(PROPOSAL_ID, { expectedParentRevision: 2, baseDefinitionHash: HASH }).body,
    ).toEqual({ expectedParentRevision: 2 });
    expect(() => planProposalApply(PROPOSAL_ID, {})).toThrow('Supply both');
    expect(() =>
      planProposalApply(PROPOSAL_ID, {
        expectedParentRevision: 2,
        baseDefinitionHash: HASH,
        name: 'n',
      }),
    ).toThrow('--name');
    const { validate } = planProposalApply(PROPOSAL_ID, { newAgent: true });
    expect(() => validate({ proposal: { ...PROPOSAL, id: STRATEGY_ID } })).toThrow('did not match');
    expect(() => validate({ proposal: null })).toThrow('did not match');
    expect(() => validate({ proposal: PROPOSAL })).not.toThrow();
  });
});
