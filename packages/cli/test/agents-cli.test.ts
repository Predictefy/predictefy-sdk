import { describe, expect, it } from '@jest/globals';
import {
  DEFAULT_BASE_URL,
  type AgentKillSwitch,
  type AgentPublicTemplateSummary,
  type AgentRevision,
  type AgentRun,
  type AgentStrategyDetail,
} from '@predictefy/sdk';
import { runCli } from '../src/index.js';

const BASE = `${DEFAULT_BASE_URL}/v1/agents`;
const T = '2026-12-26T00:00:00.000Z';
const RUN = '6b1f0c52-8d0e-4c57-9a2b-3f7d5e1c9a01';
const STRATEGY = '6b1f0c52-8d0e-4c57-9a2b-3f7d5e1c9a02';
const BACKTEST = '6b1f0c52-8d0e-4c57-9a2b-3f7d5e1c9a03';
const KEY = ['--idempotency-key', 'key-1'];
const page = { nextCursor: null, limit: 25 };

const publicTemplate: AgentPublicTemplateSummary = {
  id: 'tpl-1',
  slug: 'cluster-scanner',
  kind: 'template',
  visibility: 'public',
  name: 'Cluster scanner',
  description: 'Watches matched markets.',
  templateKey: 'cluster-scanner@1',
  type: 'scanner',
  venues: ['kalshi', 'polymarket'],
  mode: 'alerts',
  headRevision: 3,
  starCount: 0,
  forkCount: 0,
  owner: { kind: 'predictefy' },
  inputCount: 1,
  createdAt: T,
  updatedAt: T,
};

const head: AgentRevision = {
  strategyId: STRATEGY,
  revision: 2,
  parentRevision: 1,
  definitionHash: 'hash-1',
  source: 'fork',
  proposalId: null,
  message: null,
  createdAt: T,
  schemaVersion: 1,
  definition: {
    schemaVersion: 1,
    template: 'cluster-scanner@1',
    nodes: [],
    edges: [],
    params: { minEdgeCents: 2 },
    venues: ['kalshi'],
    targets: [],
    permissionRefs: [],
  },
  validation: { status: 'valid', validatorVersion: '1', registryVersion: '1', warnings: [] },
};

const strategy: AgentStrategyDetail = {
  ...publicTemplate,
  id: STRATEGY,
  slug: null,
  kind: 'user',
  visibility: 'private',
  name: 'My copy',
  owner: { kind: 'me' },
  starred: false,
  orgId: null,
  forkedFrom: null,
  head,
  requirements: [],
  allowedModes: ['alerts', 'paper'],
  docs: null,
};

const run: AgentRun = {
  id: RUN,
  strategyId: STRATEGY,
  revision: 2,
  definitionHash: 'hash-1',
  mode: 'paper',
  status: 'running',
  statusReason: null,
  readinessId: 'ready-1',
  killEpoch: 0,
  lastSeq: 9,
  assumptions: [],
  summary: {
    asOfSeq: 9,
    cashMicros: 1_234_567,
    realizedPnlMicros: -500_000,
    unrealizedPnlMicros: null,
    feesMicros: 1,
    exposureMicros: 0,
    openOrders: 1,
    fillCount: 4,
    alertCount: 0,
    riskDenialCount: 0,
    gapCount: 0,
    unpairedExposureMicros: 0,
    lastInputAt: null,
  },
  createdAt: T,
  startedAt: T,
  endedAt: null,
};

const killSwitch: AgentKillSwitch = {
  active: true,
  epoch: 1,
  reason: 'test',
  engagedAt: T,
  clearedAt: null,
  activeRuns: 0,
};

const position = {
  venue: 'kalshi',
  marketId: 'm-1',
  outcomeId: 'o-1',
  sizeMicros: 5_000_000,
  avgCostMicros: 420_000,
};
const stopped = {
  run: { ...run, status: 'killed' },
  cancelSummary: { requested: 2, acknowledged: 2, failed: 0 },
  positionsLeftOpen: [position],
};
const killed = { ...stopped, killSwitch, fence: 'redis_and_postgres' };
const engaged = {
  killSwitch,
  haltedRuns: [RUN],
  cancelSummary: stopped.cancelSummary,
  positionsLeftOpen: [],
  fence: 'redis_and_postgres',
};

/** Run the CLI over the real SDK with a scripted HTTP answer, so paths, headers, and bodies are real. */
async function agents(args: string[], answer: unknown = {}, status = 200, apiKey = 'pfy_test_abc') {
  const body = JSON.stringify(
    status < 400
      ? { success: true, data: answer }
      : { success: false, error: { retryable: false, ...Object(answer) } },
  );
  const fetchMock: typeof fetch = async () =>
    new Response(body, { status, headers: { 'content-type': 'application/json' } });
  return { body, ...(await invoke(args, fetchMock, apiKey)) };
}

async function invoke(args: string[], fetchMock: typeof fetch, apiKey = 'pfy_test_abc') {
  const out: string[] = [];
  const err: string[] = [];
  const calls: Parameters<typeof fetch>[] = [];
  const code = await runCli(['agents', ...args], {
    env: apiKey ? { PREDICTEFY_API_KEY: apiKey } : {},
    homedir: () => '/nonexistent-predictefy-home',
    fetch: (...args) => {
      calls.push(args);
      return fetchMock(...args);
    },
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
  });
  const requests = calls.map(([url, init]) => ({
    url: String(url),
    method: init?.method,
    headers: new Headers(init?.headers),
    body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
  }));
  return { code, out: out.join(''), err: err.join(''), requests };
}

describe('agents help and usage', () => {
  it('lists every subcommand', async () => {
    const { code, out } = await agents(['--help']);
    expect(code).toBe(0);
    for (const name of [
      'templates',
      'template',
      'schema',
      'strategies',
      'strategy',
      'fork',
      'revisions',
      'backtests',
      'backtest',
      'runs',
      'run',
      'run-events',
      'halt',
      'kill',
      'kill-switch',
    ]) {
      expect(out).toMatch(new RegExp(`^  ${name}\\b`, 'm'));
    }
  });

  it.each([
    ['a limit above 100', ['templates', '--limit', '101']],
    ['a limit of zero', ['runs', '--limit', '0']],
    ['an event limit above 500', ['run-events', RUN, '--limit', '501']],
    ['a negative sequence', ['run-events', RUN, '--after-seq', '-1']],
    ['an unknown type', ['templates', '--type', 'live']],
    ['an unknown scope', ['strategies', '--scope', 'all']],
    ['a blank strategy filter', ['runs', '--strategy-id', ' ']],
    ['a venue the command cannot apply', ['runs', '--venue', 'kalshi']],
    ['a missing id', ['run']],
  ])('refuses %s with exit 2 and no request', async (_name, args) => {
    const { code, requests } = await agents(args);
    expect(code).toBe(2);
    expect(requests).toEqual([]);
  });
});

describe('agents reads', () => {
  it('lists public templates without an API key', async () => {
    const result = await agents(
      ['templates', '--public', '--q', 'cluster', '--venue', 'kalshi', '--type', 'scanner'],
      { templates: [publicTemplate], page: { nextCursor: 'next-1', limit: 25 } },
      200,
      '',
    );
    expect(result.code).toBe(0);
    const [request] = result.requests;
    expect(request?.url).toBe(`${BASE}/public/templates?q=cluster&type=scanner&venue=kalshi`);
    expect(request?.headers.has('authorization')).toBe(false);
    expect(result.out).toContain('cluster-scanner');
    expect(result.out).toContain('kalshi, polymarket');
    expect(result.out).toContain('Next page: --cursor next-1');
  });

  it('lists templates with the API key and no venue filter by default', async () => {
    const { code, requests } = await agents(['templates', '--limit', '5'], {
      templates: [strategy],
      page,
    });
    expect(code).toBe(0);
    expect(requests[0]?.url).toBe(`${BASE}/templates?limit=5`);
    expect(requests[0]?.headers.get('authorization')).toBe('Bearer pfy_test_abc');
  });

  it.each<[string[], string, unknown, string]>([
    [['template', 'a b'], '/templates/a%20b', { template: strategy }, 'minEdgeCents'],
    [['template', 'x', '--public'], '/public/templates/x', { template: strategy }, 'My copy'],
    [
      ['strategies', '--scope', 'starred'],
      '/strategies?scope=starred',
      { strategies: [strategy], page },
      'My copy',
    ],
    [['strategy', STRATEGY], `/strategies/${STRATEGY}`, { strategy }, 'alerts, paper'],
    [
      ['revisions', STRATEGY],
      `/strategies/${STRATEGY}/revisions`,
      { revisions: [head], page },
      'fork',
    ],
    [
      ['backtests', STRATEGY],
      `/strategies/${STRATEGY}/backtests`,
      { backtests: [], page },
      '(no results)',
    ],
    [
      ['runs', '--strategy-id', STRATEGY],
      `/runs?strategyId=${STRATEGY}`,
      { runs: [run], page },
      'running',
    ],
    [['run', RUN], `/runs/${RUN}`, { run }, 'simulated cash (USD): 1.234567'],
    [
      ['run-events', RUN, '--after-seq', '0'],
      `/runs/${RUN}/events?afterSeq=0`,
      { events: [], lastSeq: 7, hasMore: true },
      'More events: --after-seq 7',
    ],
    [
      ['kill-switch', 'status'],
      '/kill-switch',
      { killSwitch: { ...killSwitch, active: false } },
      'kill switch: not active',
    ],
  ])('%j reads %s, as text and as the unchanged response', async (args, path, answer, text) => {
    const human = await agents(args, answer);
    expect(human.err).toBe('');
    expect(human.code).toBe(0);
    expect(human.requests).toHaveLength(1);
    expect(human.requests[0]).toMatchObject({ url: `${BASE}${path}`, method: 'GET' });
    expect(human.out).toContain(text);

    const json = await agents([...args, '--json'], answer);
    expect(json.code).toBe(0);
    expect(json.out).toBe(json.body);
  });

  it('shows a value the server does not know as unknown, never as zero', async () => {
    const { out } = await agents(['run', RUN], { run });
    expect(out).toContain('simulated unrealized P&L (USD): unknown');
    expect(out).toContain('simulated fees (USD): 0.000001');
  });

  it('shows a backtest with its assumptions, and a queued one without results', async () => {
    const queued = {
      id: BACKTEST,
      strategyId: STRATEGY,
      revision: 2,
      status: 'queued',
      window: { since: T, until: T },
      summary: null,
      error: null,
      gapCount: null,
      assumptions: ['no_queue_position'],
      resultHash: null,
    };
    const waiting = await agents(['backtest', BACKTEST], { backtest: queued });
    expect(waiting.out).toContain('status: queued');
    expect(waiting.out).not.toContain('P&L');

    const summary = { realizedPnlMicros: 2_500_000, coveragePct: 80 };
    const done = await agents(['backtest', BACKTEST], { backtest: { ...queued, summary } });
    expect(done.out).toContain('simulated realized P&L (USD): 2.5');
    expect(done.out).toContain('data coverage (%): 80');
    expect(done.out).toContain('no_queue_position');
  });

  it('shows the schema with parameter bounds and plan limits', async () => {
    const limits = { maxStrategies: 3, maxActiveRuns: 1, maxHistoryDays: 7 };
    const schema = {
      registryVersion: '7',
      templates: [
        {
          slug: 'cluster-scanner',
          params: [{ key: 'minEdgeCents', unit: 'cents', min: 0, max: 50, default: 2 }],
        },
      ],
      venues: [{ slug: 'kalshi', feeEvidence: 'verified', capabilities: ['book'] }],
      limits: { byPlan: { free: limits } },
    };
    const { code, out, requests } = await agents(['schema'], { schema });
    expect(code).toBe(0);
    expect(requests[0]?.url).toBe(`${BASE}/schema`);
    expect(out).toContain('0 to 50');
    expect(out).toContain('free');
  });
});

describe('agents writes', () => {
  const writes: string[][] = [
    ['fork', STRATEGY],
    ['halt', RUN, '--confirm'],
    ['kill', RUN, '--confirm'],
    ['kill-switch', 'engage', '--confirm'],
    ['kill-switch', 'reset', '--confirm'],
  ];

  it.each(writes.map((args) => [args]))('%j requires a usable key', async (args) => {
    const missing = await agents(args);
    expect(missing.code).toBe(2);
    expect(missing.err).toContain('--idempotency-key');
    expect(missing.requests).toEqual([]);
    for (const bad of [
      '',
      ' ',
      ' key-1',
      'key-1 ',
      'key-1\n',
      'key 1',
      'key-1,key-2',
      'key\t1',
      'undefined',
      'NULL',
      'k\u00e9y',
      'k'.repeat(201),
    ]) {
      const refused = await agents([...args, '--idempotency-key', bad]);
      expect(refused.code).toBe(2);
      expect(refused.requests).toEqual([]);
    }
  });

  it.each(writes.map((args) => [args]))('%j refuses a second idempotency key', async (args) => {
    for (const key of ['key-1', 'other-key']) {
      const result = await agents([...args, ...KEY, `--idempotency-key=${key}`, '--json']);
      expect(result.requests).toEqual([]);
      expect(result.code).toBe(2);
      expect(result.err).toContain('--idempotency-key');
    }
  });

  it('rejects a comma-separated key alongside a valid concurrent stop', async () => {
    const halt = (key: string) =>
      agents(['halt', RUN, '--confirm', '--idempotency-key', key], stopped);
    const [valid, invalid] = await Promise.all([halt('key-1'), halt('key-1,key-2')]);
    expect([valid.code, invalid.code]).toEqual([0, 2]);
    expect(valid.requests.map((request) => request.headers.get('idempotency-key'))).toEqual([
      'key-1',
    ]);
    expect(invalid.requests).toEqual([]);
  });

  it.each(['!', '~', 'k'.repeat(200)])('sends the boundary key %s unchanged', async (key) => {
    const { code, requests } = await agents(
      ['halt', RUN, '--confirm', '--idempotency-key', key],
      stopped,
    );
    expect(code).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.headers.get('idempotency-key')).toBe(key);
  });

  it.each([
    [['halt', RUN], `stops run ${RUN} and cancels its open simulated orders`],
    [['kill', RUN], `kills run ${RUN}`],
    [['kill-switch', 'engage'], 'EVERY run of your account'],
    [['kill-switch', 'engage', '--run-id', RUN], `stops run ${RUN}`],
    [['kill-switch', 'reset'], 'whole account'],
  ])('%j without --confirm sends nothing', async (args, effect) => {
    const { code, err, requests } = await agents([...args, ...KEY]);
    expect(code).toBe(2);
    expect(err).toContain(effect);
    expect(err).toContain('--confirm');
    expect(requests).toEqual([]);
  });

  it.each<[string[], string, unknown, unknown]>([
    [
      ['fork', STRATEGY, '--name', 'My copy', '--revision', '2'],
      `/strategies/${STRATEGY}/fork`,
      { name: 'My copy', revision: 2 },
      { strategy },
    ],
    [
      ['halt', RUN, '--confirm', '--reason', 'done'],
      `/runs/${RUN}/halt`,
      { confirm: true, reason: 'done' },
      stopped,
    ],
    [['kill', RUN, '--confirm'], `/runs/${RUN}/kill`, { confirm: true }, killed],
    [
      ['kill-switch', 'engage', '--confirm'],
      '/kill-switch',
      { confirm: true, scope: 'account' },
      engaged,
    ],
    [
      ['kill-switch', 'engage', '--confirm', '--run-id', RUN, '--reason', 'x'],
      '/kill-switch',
      { confirm: true, scope: 'run', runId: RUN, reason: 'x' },
      engaged,
    ],
    [
      ['kill-switch', 'reset', '--confirm'],
      '/kill-switch/reset',
      { confirm: 'RESET' },
      { killSwitch: { ...killSwitch, active: false } },
    ],
  ])('%j posts once to %s with the key', async (args, path, body, answer) => {
    const human = await agents([...args, ...KEY], answer);
    expect(human.err).toBe('');
    expect(human.code).toBe(0);
    expect(human.requests).toHaveLength(1);
    expect(human.requests[0]).toMatchObject({ url: `${BASE}${path}`, method: 'POST', body });
    expect(human.requests[0]?.headers.get('idempotency-key')).toBe('key-1');

    const json = await agents([...args, ...KEY, '--json'], answer);
    expect(json.code).toBe(0);
    expect(json.out).toBe(json.body);
  });
});

describe('agents stop safety', () => {
  it('rejects a second run target without interfering with a concurrent stop', async () => {
    const stop = ['kill-switch', 'engage', '--confirm', ...KEY, '--run-id', RUN];
    const [valid, ambiguous] = await Promise.all([
      agents(stop, engaged),
      agents([...stop, `--run-id=${STRATEGY}`], engaged),
    ]);
    expect(valid.requests.map(({ body }) => body)).toEqual([
      { scope: 'run', runId: RUN, confirm: true },
    ]);
    expect(ambiguous.requests).toEqual([]);
    expect(ambiguous.code).toBe(2);
    expect(ambiguous.err).toContain('--run-id');
  });

  it('never widens a one-run stop when the run id is blank', async () => {
    const args = ['kill-switch', 'engage', '--confirm', '--run-id', '', ...KEY];
    const { code, requests } = await agents(args);
    expect(code).toBe(2);
    expect(requests).toEqual([]);
  });

  // An unset, unquoted shell variable leaves the next flag in the place of the missing value.
  it.each<[string, string[]]>([
    [
      '--idempotency-key',
      ['kill-switch', 'engage', '--confirm', '--idempotency-key', `--run-id=${RUN}`],
    ],
    ['--reason', ['kill-switch', 'engage', '--confirm', ...KEY, '--reason', `--run-id=${RUN}`]],
    ['--run-id', ['kill-switch', 'engage', '--confirm', ...KEY, '--run-id', '--reason=x']],
    ['--base-url', ['kill-switch', 'engage', '--confirm', ...KEY, '--base-url', `--run-id=${RUN}`]],
    ['--idempotency-key', ['kill-switch', 'reset', '--idempotency-key', '--confirm']],
    ['--idempotency-key', ['halt', RUN, '--idempotency-key', '--confirm']],
    ['--idempotency-key', ['halt', RUN, '--idempotency-key', '--']],
    ['--reason', ['kill', RUN, '--confirm', ...KEY, '--reason', '-x']],
    ['--name', ['fork', STRATEGY, ...KEY, '--name', '--revision=2']],
    ['--strategy-id', ['runs', '--strategy-id', '--limit=5']],
    ['--cursor', ['strategies', '--cursor', '--scope=mine']],
    ['--q', ['templates', '--q', '--public']],
    ['--venue', ['templates', '--venue', '--public']],
  ])('refuses a flag in the place of the %s value: %j', async (option, args) => {
    const { code, err, requests } = await agents(args);
    expect(code).toBe(2);
    expect(err).toContain(`${option} needs a value`);
    expect(requests).toEqual([]);
  });

  // Commander keeps only the last value of a repeated option, so each value is checked when parsed.
  it.each<[string, string[]]>([
    ['--reason', [...KEY, '--reason', `--run-id=${RUN}`, '--reason', 'maintenance']],
    ['--idempotency-key', ['--idempotency-key', `--run-id=${RUN}`, ...KEY]],
    ['--base-url', [...KEY, '--base-url', `--run-id=${RUN}`, '--base-url', DEFAULT_BASE_URL]],
    ['--venue', [...KEY, '--venue', `--run-id=${RUN}`, '--venue', 'router']],
  ])('refuses a flag as the first value of a repeated %s: %j', async (option, args) => {
    const stop = ['kill-switch', 'engage', '--confirm', ...args];
    const { code, err, requests } = await agents(stop, engaged);
    expect(code).toBe(2);
    expect(err).toContain(`${option} needs a value`);
    expect(requests).toEqual([]);
  });

  it('refuses a one-run reset, because a reset covers the whole account', async () => {
    const args = ['kill-switch', 'reset', '--confirm', '--run-id', RUN, ...KEY];
    const { code, err, requests } = await agents(args);
    expect(code).toBe(2);
    expect(err).toContain('cannot target one run');
    expect(requests).toEqual([]);
  });

  it('refuses a venue on a stop and a reason above 200 characters', async () => {
    const stop = ['kill', RUN, '--confirm', ...KEY];
    for (const extra of [
      ['--venue', 'kalshi'],
      ['--reason', 'x'.repeat(201)],
    ]) {
      const { code, requests } = await agents([...stop, ...extra]);
      expect(code).toBe(2);
      expect(requests).toEqual([]);
    }
  });

  it('says that positions stay open after a complete kill', async () => {
    const { out } = await agents(['kill', RUN, '--confirm', ...KEY], killed);
    expect(out).toContain('status: killed');
    expect(out).toContain('Simulated orders canceled: 2 of 2');
    expect(out).toContain('Simulated positions left open: 1 (a stop does not close them)');
    expect(out).toMatch(/m-1\s+o-1\s+5\s+0\.42/);
    expect(out).not.toContain('WARNING');
  });

  it('warns about everything an incomplete kill did not confirm', async () => {
    const { out } = await agents(['kill', RUN, '--confirm', ...KEY], {
      ...killed,
      run,
      cancelSummary: { requested: 3, acknowledged: 1, failed: 2 },
      fence: 'postgres_only',
    });
    expect(out).toContain('WARNING: the server still reports this run as running');
    expect(out).toContain('WARNING: 2 cancel(s) were not confirmed');
    expect(out).toContain(
      `WARNING: this stop is only partially confirmed. Verify run status and open orders: predictefy agents run ${RUN}`,
    );
    expect(out).not.toMatch(/postgres|redis|two stores/i);

    const accountPartial = await agents(['kill-switch', 'engage', '--confirm', ...KEY], {
      ...engaged,
      fence: 'postgres_only',
    });
    expect(accountPartial.out).toContain(
      'WARNING: this stop is only partially confirmed. Verify run status and open orders: predictefy agents runs and predictefy agents kill-switch status',
    );
    expect(accountPartial.out).not.toMatch(/postgres|redis|two stores/i);
  });

  it('warns when an account stop does not leave the kill switch active', async () => {
    const answer = { ...engaged, killSwitch: { ...killSwitch, active: false } };
    const engage = ['kill-switch', 'engage', '--confirm', ...KEY];
    expect((await agents(engage, answer)).out).toContain(
      'does not report the kill switch as active',
    );
    const oneRun = await agents([...engage, '--run-id', RUN], answer);
    expect(oneRun.out).not.toContain('WARNING');
  });

  it.each([
    ['a control timeout', 503, 'CONTROL_TIMEOUT'],
    ['a request still in flight', 409, 'IDEMPOTENCY_IN_FLIGHT'],
  ])('says the outcome is unknown after %s and does not retry', async (_name, status, code) => {
    const answer = { code, message: 'not confirmed yet', retryable: true };
    const result = await agents(['kill', RUN, '--confirm', ...KEY], answer, status);
    expect(result.code).toBe(1);
    expect(result.err).toContain('outcome is NOT confirmed');
    expect(result.err).toContain('SAME --idempotency-key');
    expect(result.err).not.toContain('stopped nothing');
    expect(result.requests).toHaveLength(1);
  });

  it('says the outcome is unknown after a lost connection', async () => {
    const lost: typeof fetch = async () => {
      throw new TypeError('fetch failed');
    };
    const result = await invoke(['halt', RUN, '--confirm', ...KEY], lost);
    expect(result.code).toBe(1);
    expect(result.err).toContain('outcome is NOT confirmed');
    expect(result.requests).toHaveLength(1);
  });
});

describe('agents API errors', () => {
  const errors: Array<[number, string, string]> = [
    [404, 'NOT_ENABLED', 'This API is not enabled on this host.'],
    [403, 'LIVE_EXECUTION_DISABLED', 'Live execution is disabled.'],
  ];

  it.each(errors)('exits 1 on %i %s and prints no result', async (status, code, message) => {
    const human = await agents(['runs'], { code, message }, status);
    expect(human).toMatchObject({ code: 1, out: '', err: `error: ${message}\n` });
    expect(human.requests).toHaveLength(1);

    const json = await agents(['runs', '--json'], { code, message }, status);
    expect(json).toMatchObject({ code: 1, out: json.body, err: '' });
  });

  it.each(errors)(
    'a stop refused with %i %s says it stopped nothing',
    async (status, code, message) => {
      const stop = ['kill-switch', 'engage', '--confirm', ...KEY];
      const human = await agents(stop, { code, message }, status);
      expect(human).toMatchObject({ code: 1, out: '' });
      expect(human.requests).toHaveLength(1);
      expect(human.err).toContain('this command stopped nothing');
      expect(human.err).toContain(message);

      const json = await agents([...stop, '--json'], { code, message }, status);
      expect(json).toMatchObject({ code: 1, out: json.body });
    },
  );
});
