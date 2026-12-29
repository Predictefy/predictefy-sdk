// agents-live-v2-e2e-contract.test.ts: end-to-end CLI contract checks for the TA1L (agents-live,
// agents-v1.3) and TA2 (agents-v2) commands. It proves Idempotency-Key forwarding in text and JSON
// modes, non-zero exits on live refusals and kill-switch errors, zero secret echo on stdout and
// stderr, and that the TA1 Part 1 `agents` commands keep their own contract. Zero network.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from '@jest/globals';
import { runCli } from '../src/index.js';

const dir = mkdtempSync(join(tmpdir(), 'agent-e2e-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
function file(value: unknown): string {
  const path = join(dir, randomUUID());
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
  return path;
}

const RUN = '6b1f0c52-8d0e-4c57-9a2b-1f0e6c3d2a11';
const OTHER = '0b7e4c1a-3f52-4d8e-9c60-5a1b2c3d4e5f';
const HASH = 'ac'.repeat(32);
const live = 'agents-live';
const v2 = 'agents-v2';
const limits = [
  '--max-order-usd',
  '10',
  '--max-open-exposure-usd',
  '50',
  '--max-daily-spend-usd',
  '60',
  '--max-daily-loss-usd',
  '20',
  '--max-orders-per-minute',
  '5',
  '--max-open-orders',
  '10',
];
const settings = [RUN, '--revision', '3', '--bindings', OTHER, '--leg-policy', 'single_venue'];
const start = [live, 'run', 'start', ...settings, ...limits, '--readiness-id', OTHER];
const startLive = [...start, '--confirm-live'];
const approve = [
  v2,
  'proposal',
  'approve',
  RUN,
  '--expected-parent-revision',
  '3',
  '--base-definition-hash',
  HASH,
  '--confirm',
];
const preview = { proposal: { id: RUN, baseRevision: 3, baseDefinitionHash: HASH } };
const sweep = {
  revision: 3,
  window: { since: '2026-01-01T00:00:00Z', until: '2026-01-01T01:00:00Z' },
  axes: [{ path: '/params/edgeCents', values: [1, 2] }],
};
const proposal = {
  baseRevision: 3,
  changes: [{ op: 'set_param', path: '/params/edgeCents', after: 2 }],
};
const share = ['--org-id', OTHER, '--access', 'viewer', '--confirm'];
const consent = [
  live,
  'consent',
  '--terms-version',
  '1',
  '--terms-hash',
  HASH,
  '--acknowledge',
  'I_ACCEPT_LIVE_TRADING_RISK',
];
const coreBinding = [
  live,
  'binding',
  'create',
  '--lane',
  'core_execution',
  '--credential-id',
  OTHER,
];
const kill = [live, 'run', 'kill', RUN, '--confirm'];

// A signal is a strategy condition that a proposal adds.
const signal = {
  baseRevision: 3,
  changes: [
    {
      op: 'put_condition',
      after: { id: 'wide', feed: 'spread@1', field: 'spreadMicros', op: 'gte', value: 20000 },
    },
  ],
};
/** Replace the value of one flag and leave every other argument valid. */
const withFlag = (args: string[], flag: string, value: string) =>
  args.map((arg, index) => (args[index - 1] === flag ? value : arg));

type Example = [args: string[], method: string, path: string];
const WRITES: Example[] = [
  [consent, 'POST', 'live/consents'],
  [coreBinding, 'POST', 'live/bindings'],
  [
    [live, 'binding', 'create', '--lane', 'delegated_wallet_relay', '--relay-id', OTHER],
    'POST',
    'live/bindings',
  ],
  [[live, 'binding', 'revoke', RUN], 'DELETE', `live/bindings/${RUN}`],
  [[live, 'readiness', ...settings, ...limits], 'POST', 'readiness'],
  [startLive, 'POST', `strategies/${RUN}/runs`],
  [[live, 'run', 'halt', RUN, '--confirm'], 'POST', `runs/${RUN}/halt`],
  [kill, 'POST', `runs/${RUN}/kill`],
  [[v2, 'sweep', 'create', RUN, '--file', file(sweep)], 'POST', `strategies/${RUN}/sweeps`],
  [[v2, 'sweep', 'cancel', RUN, '--confirm'], 'POST', `sweeps/${RUN}/cancel`],
  [
    [v2, 'proposal', 'create', RUN, '--file', file(proposal)],
    'POST',
    `strategies/${RUN}/proposals`,
  ],
  [[v2, 'proposal', 'create', RUN, '--file', file(signal)], 'POST', `strategies/${RUN}/proposals`],
  [approve, 'POST', `proposals/${RUN}/apply`],
  [[v2, 'proposal', 'reject', RUN], 'POST', `proposals/${RUN}/reject`],
  [[v2, 'share', 'create', RUN, ...share], 'PUT', `strategies/${RUN}/share`],
  [[v2, 'share', 'update', RUN, ...share], 'PUT', `strategies/${RUN}/share`],
  [[v2, 'share', 'revoke', RUN, '--confirm'], 'DELETE', `strategies/${RUN}/share`],
  [[v2, 'strategy', 'fork', RUN, '--name', 'Copy'], 'POST', `strategies/${RUN}/fork`],
];
const READS: Example[] = [
  [[live, 'orders', RUN], 'GET', `runs/${RUN}/orders`],
  [[live, 'reconciliation', RUN], 'GET', `runs/${RUN}/live`],
  [[v2, 'capabilities'], 'GET', 'schema'],
  [[v2, 'sweep', 'get', RUN], 'GET', `sweeps/${RUN}`],
  [[v2, 'sweep', 'list', RUN], 'GET', `strategies/${RUN}/sweeps`],
  [[v2, 'sweep', 'results', RUN], 'GET', `sweeps/${RUN}/results`],
  [[v2, 'proposal', 'get', RUN], 'GET', `proposals/${RUN}`],
  [[v2, 'proposal', 'list', RUN], 'GET', `strategies/${RUN}/proposals`],
  [[v2, 'share', 'list', '--org-id', OTHER], 'GET', 'strategies'],
];

interface Call {
  path: string;
  method?: string;
  headers: Headers;
}
type Answer = { status: number; body: unknown } | Error;

async function invoke(args: string[], answer: (call: Call) => Answer) {
  const apiKey = randomUUID();
  const calls: Call[] = [];
  let out = '';
  let err = '';
  const code = await runCli(args, {
    env: { PREDICTEFY_API_KEY: apiKey },
    homedir: () => '/nonexistent-predictefy-home',
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
    fetch: async (input, init) => {
      const url = new URL(String(input));
      const call = {
        path: url.pathname,
        method: init?.method,
        headers: new Headers(init?.headers),
      };
      calls.push(call);
      const next = answer(call);
      if (next instanceof Error) throw next;
      return Response.json(next.body, { status: next.status });
    },
  });
  return { code, out, err, calls, apiKey };
}

const isPreview = (call: Call) =>
  call.method === 'GET' && call.path.startsWith('/v1/agents/proposals/');

/** Answer the approval preflight with the reviewed proposal and every other call with `data`. */
const success =
  (data: Record<string, unknown> = { ok: true }) =>
  (call: Call): Answer => ({
    status: 200,
    body: { success: true, data: isPreview(call) ? { ...preview, ...data } : data },
  });
const failure =
  (status: number, error: Record<string, unknown>) =>
  (call: Call): Answer =>
    isPreview(call)
      ? { status: 200, body: { success: true, data: preview } }
      : { status, body: { success: false, error } };
const title = (args: string[]) =>
  args
    .slice(0, args[1] === 'consent' ? 2 : 3)
    .filter((arg) => arg !== RUN && !arg.startsWith('--'))
    .join(' ');
const titled = (examples: Example[]) =>
  examples.map(([args, method, path]) => ({ title: title(args), args, method, path }));
const freshKey = () => 'e2e-' + randomUUID();
const contract = (args: string[]) => (args[0] === live ? 'agents-v1.3' : 'agents-v2');

describe('Idempotency-Key forwarding', () => {
  it.each(titled(WRITES))(
    '$title forwards the same caller key in text and JSON modes',
    async ({ args, method, path }) => {
      const key = freshKey();
      for (const mode of [[], ['--json']]) {
        const result = await invoke([...args, '--idempotency-key', key, ...mode], success());
        expect([mode, result.code, result.err]).toEqual([mode, 0, '']);
        if (mode.length)
          expect(JSON.parse(result.out)).toEqual({ success: true, data: { ok: true } });
        else expect(result.out).toContain('ok');
        const sent = result.calls.at(-1);
        expect(sent).toMatchObject({ method, path: '/v1/agents/' + path });
        expect(sent?.headers.get('idempotency-key')).toBe(key);
        expect(sent?.headers.get('x-predictefy-agents-contract')).toBe(contract(args));
        for (const preflight of result.calls.slice(0, -1)) {
          expect(preflight.method).toBe('GET');
          expect(preflight.headers.has('idempotency-key')).toBe(false);
        }
        expect(result.out + result.err).not.toContain(result.apiKey);
      }
    },
  );

  it.each(titled(READS))(
    '$title never sends a key and refuses one locally',
    async ({ args, method, path }) => {
      const result = await invoke(args, success({ rows: [] }));
      expect(result.code).toBe(0);
      expect(result.calls).toHaveLength(1);
      expect(result.calls[0]).toMatchObject({ method, path: '/v1/agents/' + path });
      expect(result.calls[0]?.headers.has('idempotency-key')).toBe(false);
      const keyed = await invoke([...args, '--idempotency-key', freshKey()], success());
      expect([keyed.code, keyed.calls]).toEqual([2, []]);
    },
  );

  it('refuses missing or malformed keys with exit 2, no request and no echo of the value', async () => {
    for (const [args] of WRITES) {
      const bare = await invoke(args, success());
      expect([args, bare.code, bare.calls]).toEqual([args, 2, []]);
      const rejected = 'bad,' + randomUUID();
      const bad = await invoke([...args, '--idempotency-key', rejected], success());
      expect([args, bad.code, bad.calls]).toEqual([args, 2, []]);
      expect(bad.out + bad.err).not.toContain(rejected);
    }
  });
});

describe('live refusals and kill-switch errors exit non-zero', () => {
  const refusals: [args: string[], status: number, code: string][] = [
    [startLive, 422, 'FEE_UNVERIFIED'],
    [startLive, 422, 'LIVE_CAPS_EXCEEDED'],
    [startLive, 409, 'KILL_SWITCH_ACTIVE'],
    [kill, 409, 'KILL_SWITCH_ACTIVE'],
    [coreBinding, 409, 'LIVE_BINDING_NOT_VERIFIED'],
    [[v2, 'share', 'create', RUN, ...share], 403, 'ORG_ACCESS_DENIED'],
    [approve, 403, 'ORG_ROLE_INSUFFICIENT'],
  ];

  it.each(refusals.map(([args, status, code]) => ({ title: title(args), args, status, code })))(
    '$title surfaces HTTP $status $code',
    async ({ args, status, code }) => {
      const key = freshKey();
      const error = { code, message: 'Refused.', retryable: false };
      const human = await invoke([...args, '--idempotency-key', key], failure(status, error));
      expect([human.code, human.out]).toEqual([1, '']);
      expect(human.err).toContain(`Agent request failed (HTTP ${status})`);
      expect(human.err).toContain(code);
      expect(human.calls.at(-1)?.headers.get('idempotency-key')).toBe(key);
      const json = await invoke(
        [...args, '--idempotency-key', key, '--json'],
        failure(status, error),
      );
      expect([json.code, json.err]).toEqual([1, '']);
      expect(JSON.parse(json.out)).toMatchObject({ success: false, error: { code } });
    },
  );

  it('exits 1 on a cross-tenant 403 read without a retry hint', async () => {
    const result = await invoke(
      [v2, 'share', 'list', '--org-id', OTHER],
      failure(403, { code: 'ORG_ACCESS_DENIED', message: 'Not your organization.' }),
    );
    expect([result.code, result.out]).toEqual([1, '']);
    expect(result.err).toContain('ORG_ACCESS_DENIED');
    expect(result.err).not.toContain('idempotency');
  });

  it('reports an unconfirmed outcome with exit 1 when the transport fails mid-write', async () => {
    for (const mode of [[], ['--json']]) {
      const result = await invoke(
        [...kill, '--idempotency-key', freshKey(), ...mode],
        () => new TypeError('socket hang up'),
      );
      expect(result.code).toBe(1);
      const text = result.out + result.err;
      expect(text).toContain('Outcome unconfirmed');
      expect(text).toContain('same idempotency key');
      expect(text).not.toContain('socket hang up');
    }
  });

  it('refuses over-cap, unconfirmed or two-key live actions locally with exit 2', async () => {
    const key = ['--idempotency-key', freshKey()];
    for (const args of [
      start,
      withFlag(startLive, '--max-order-usd', '70'),
      withFlag(startLive, '--max-open-orders', '1001'),
      kill.slice(0, -1),
      [...kill, '--idempotency-key', 'second'],
    ]) {
      const result = await invoke([...args, ...key], success());
      expect([args, result.code, result.calls]).toEqual([args, 2, []]);
    }
  });
});

describe('zero secret echo', () => {
  it('never prints credentials, tokens, keys or link codes on stdout or stderr', async () => {
    const linkCode = randomUUID();
    const key = freshKey();
    const card = ['pk', 'live', randomUUID().replace(/-/g, '')].join('_');
    // The CLI may keep the public PEM label, so the leak check is on the key body.
    const pemBody = randomUUID();
    const pem = ['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' ') + pemBody;
    const bearerToken = randomUUID();
    const bearer = 'Bearer ' + bearerToken;
    const leaky = {
      id: RUN,
      privateKey: card,
      apiSecret: card,
      token: card,
      idempotencyKey: key,
      linkCode,
      credentials: { nested: card },
      signature: card,
      details: [{ message: bearer, blob: pem }],
    };
    const relay = [
      live,
      'binding',
      'create',
      '--lane',
      'delegated_wallet_relay',
      '--relay-id',
      OTHER,
      '--link-code-file',
      file(linkCode + '\n'),
    ];
    const cases: [string[], number][] = [
      [[...relay, '--idempotency-key', key], 200],
      [[...consent, '--idempotency-key', key], 200],
      [[...kill, '--idempotency-key', key], 200],
      [[live, 'reconciliation', RUN], 200],
      [[v2, 'proposal', 'get', RUN], 200],
      [[...startLive, '--idempotency-key', key], 422],
      [[live, 'orders', RUN], 403],
    ];
    for (const [args, status] of cases)
      for (const mode of [[], ['--json']]) {
        const answer =
          status === 200
            ? success({ live: leaky })
            : failure(status, { code: 'FEE_UNVERIFIED', ...leaky });
        const result = await invoke([...args, ...mode], answer);
        expect([args, mode, result.code]).toEqual([args, mode, status === 200 ? 0 : 1]);
        const text = result.out + result.err;
        expect(text).toContain('[redacted]');
        for (const leak of [result.apiKey, linkCode, key, card, bearerToken, pemBody])
          expect([args, mode, text.includes(leak)]).toEqual([args, mode, false]);
      }
  });
});

describe('TA1 Part 1 commands stay unaffected', () => {
  const killSwitch = {
    active: false,
    epoch: 1,
    reason: 'test',
    engagedAt: '2026-12-26T00:00:00.000Z',
    clearedAt: null,
    activeRuns: 0,
  };

  it('keep their own contract header and output for the kill switch', async () => {
    for (const mode of [[], ['--json']]) {
      const result = await invoke(['agents', 'kill-switch', 'status', ...mode], () => ({
        status: 200,
        body: { success: true, data: { killSwitch } },
      }));
      expect([mode, result.code, result.err]).toEqual([mode, 0, '']);
      expect(result.calls).toHaveLength(1);
      expect(result.calls[0]?.path).toBe('/v1/agents/kill-switch');
      const header = result.calls[0]?.headers.get('x-predictefy-agents-contract');
      expect(['agents-v1.3', 'agents-v2']).not.toContain(header);
      if (mode.length) expect(JSON.parse(result.out)).toMatchObject({ data: { killSwitch } });
      else expect(result.out).toContain('kill switch: not active');
    }
  });

  it('still exit 1 on a Part 1 kill-switch refusal', async () => {
    const result = await invoke(['agents', 'runs'], () => ({
      status: 409,
      body: {
        success: false,
        error: { code: 'KILL_SWITCH_ACTIVE', message: 'Kill switch is on.', retryable: false },
      },
    }));
    expect([result.code, result.out]).toEqual([1, '']);
    expect(result.err).toContain('Kill switch is on.');
    expect(result.calls[0]?.headers.get('x-predictefy-agents-contract')).not.toBe('agents-v1.3');
  });
});
