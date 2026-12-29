// agents.test.ts: `client.agents`, the Trading Agent Studio Part 1 methods (contract agents-v1.2 and
// 1c-v5). Every route is one table row: method, path, query, body and Idempotency-Key. The rest
// covers local refusals and server error mapping. Zero network (injected fetch).
import { describe, it, expect } from '@jest/globals';
import {
  AgentsClient,
  InsufficientCreditsError,
  NotFoundError,
  PlanRequiredError,
  PlatformUnavailableError,
  Predictefy,
  PredictefyError,
  UnauthorizedError,
  ValidationError,
  type AgentStrategyDefinition,
} from '../src/index.js';
import { apiError, fakeFetch, ok, parseUrl } from './helpers.js';

const API_KEY = 'pk_test_12345';
const IK = 'retry-key-1';
// An id with reserved characters proves the encoding on every route that takes one.
const ID = 'a/b?c#d e';
const ENC = 'a%2Fb%3Fc%23d%20e';

const definition: AgentStrategyDefinition = {
  schemaVersion: 1,
  template: 'cluster-scanner@1',
  nodes: [{ id: 'o', type: 'Order', in: 'Signal', mode: 'paper' }],
  edges: [],
  params: { edgeCents: 2 },
  venues: ['polymarket', 'kalshi'],
  targets: [{ kind: 'cluster', clusterId: 'c1' }],
  permissionRefs: [],
};
const window = { since: '2026-12-01T00:00:00.000Z', until: '2026-12-02T00:00:00.000Z' };

function agentsWith(fn: typeof fetch): AgentsClient {
  return new Predictefy({ apiKey: API_KEY, fetch: fn, sleep: async () => {} }).agents;
}

interface Route {
  name: keyof AgentsClient;
  run: (agents: AgentsClient) => Promise<unknown>;
  method: string;
  path: string;
  query?: Record<string, string>;
  body?: unknown;
  keyed?: true;
}

const get = (
  name: Route['name'],
  path: string,
  run: Route['run'],
  query?: Route['query'],
): Route => ({ name, run, method: 'GET', path, query });
const keyed = (name: Route['name'], path: string, run: Route['run'], body?: unknown): Route => ({
  name,
  run,
  method: 'POST',
  path,
  body,
  keyed: true,
});

const page = { limit: 100, cursor: 'c+/=' };
const pageQuery = { limit: '100', cursor: 'c+/=' };
const search = { q: 'edge & more', venue: 'kalshi', type: 'alert', sort: 'inputs' } as const;
const stop = { confirm: true, reason: 'manual' } as const;

const ROUTES: Route[] = [
  get(
    'listPublicTemplates',
    '/public/templates',
    (a) => a.listPublicTemplates({ ...search, ...page }),
    { ...search, ...pageQuery },
  ),
  get('getPublicTemplate', `/public/templates/${ENC}`, (a) => a.getPublicTemplate(ID)),
  get('listTemplates', '/templates', (a) => a.listTemplates({ ...search, ...page }), {
    ...search,
    ...pageQuery,
  }),
  get('getTemplate', `/templates/${ENC}`, (a) => a.getTemplate(ID)),
  get('getSchema', '/schema', (a) => a.getSchema()),
  get('listStrategies', '/strategies', (a) => a.listStrategies({ scope: 'starred', ...page }), {
    scope: 'starred',
    ...pageQuery,
  }),
  keyed(
    'forkStrategy',
    `/strategies/${ENC}/fork`,
    (a) => a.forkStrategy(ID, { idempotencyKey: IK, revision: 2, name: 'Mine', orgId: 'org-1' }),
    { revision: 2, name: 'Mine', orgId: 'org-1' },
  ),
  get('getStrategy', `/strategies/${ENC}`, (a) => a.getStrategy(ID)),
  {
    name: 'updateStrategy',
    run: (a) => a.updateStrategy(ID, { name: 'New', description: '' }),
    method: 'PATCH',
    path: `/strategies/${ENC}`,
    body: { name: 'New', description: '' },
  },
  {
    name: 'archiveStrategy',
    run: (a) => a.archiveStrategy(ID),
    method: 'DELETE',
    path: `/strategies/${ENC}`,
  },
  get('listRevisions', `/strategies/${ENC}/revisions`, (a) => a.listRevisions(ID, page), pageQuery),
  get('getRevision', `/strategies/${ENC}/revisions/3`, (a) => a.getRevision(ID, 3)),
  keyed(
    'createRevision',
    `/strategies/${ENC}/revisions`,
    (a) => a.createRevision(ID, { idempotencyKey: IK, parentRevision: 3, definition }),
    { parentRevision: 3, definition },
  ),
  keyed(
    'createRevision',
    `/strategies/${ENC}/revisions`,
    (a) =>
      a.createRevision(ID, {
        idempotencyKey: IK,
        parentRevision: 3,
        restoredFromRevision: 1,
        message: 'undo',
      }),
    { parentRevision: 3, restoredFromRevision: 1, message: 'undo' },
  ),
  {
    name: 'validateDefinition',
    run: (a) => a.validateDefinition(definition),
    method: 'POST',
    path: '/validate',
    body: { definition },
  },
  {
    name: 'starStrategy',
    run: (a) => a.starStrategy(ID),
    method: 'PUT',
    path: `/strategies/${ENC}/star`,
  },
  {
    name: 'unstarStrategy',
    run: (a) => a.unstarStrategy(ID),
    method: 'DELETE',
    path: `/strategies/${ENC}/star`,
  },
  keyed(
    'createBacktest',
    `/strategies/${ENC}/backtests`,
    (a) =>
      a.createBacktest(ID, {
        idempotencyKey: IK,
        revision: 2,
        window,
        initialCashCents: 0,
        seed: 0,
      }),
    { revision: 2, window, initialCashCents: 0, seed: 0 },
  ),
  get(
    'listBacktests',
    `/strategies/${ENC}/backtests`,
    (a) => a.listBacktests(ID, { revision: 2, ...page }),
    { revision: '2', ...pageQuery },
  ),
  get('getBacktest', `/backtests/${ENC}`, (a) => a.getBacktest(ID)),
  get(
    'getBacktestTrades',
    `/backtests/${ENC}/trades`,
    (a) => a.getBacktestTrades(ID, page),
    pageQuery,
  ),
  get(
    'getBacktestSeries',
    `/backtests/${ENC}/series`,
    (a) => a.getBacktestSeries(ID, { range: '30d', maxPoints: 2000 }),
    { range: '30d', maxPoints: '2000' },
  ),
  keyed('cancelBacktest', `/backtests/${ENC}/cancel`, (a) =>
    a.cancelBacktest(ID, { idempotencyKey: IK }),
  ),
  keyed(
    'checkReadiness',
    '/readiness',
    (a) => a.checkReadiness({ idempotencyKey: IK, strategyId: 's1', revision: 2, mode: 'alerts' }),
    { strategyId: 's1', revision: 2, mode: 'alerts' },
  ),
  keyed(
    'startRun',
    `/strategies/${ENC}/runs`,
    (a) =>
      a.startRun(ID, {
        idempotencyKey: IK,
        revision: 2,
        mode: 'paper',
        readinessId: 'r1',
        initialCashCents: 5000,
        confirm: true,
      }),
    { revision: 2, mode: 'paper', readinessId: 'r1', initialCashCents: 5000, confirm: true },
  ),
  get(
    'listRuns',
    '/runs',
    (a) => a.listRuns({ strategyId: 's1', status: 'running', mode: 'paper', ...page }),
    { strategyId: 's1', status: 'running', mode: 'paper', ...pageQuery },
  ),
  get('getRun', `/runs/${ENC}`, (a) => a.getRun(ID)),
  get(
    'getRunEvents',
    `/runs/${ENC}/events`,
    (a) => a.getRunEvents(ID, { afterSeq: 0, kind: 'fill', limit: 500 }),
    { afterSeq: '0', kind: 'fill', limit: '500' },
  ),
  get(
    'getRunOrders',
    `/runs/${ENC}/orders`,
    (a) => a.getRunOrders(ID, { status: 'open', ...page }),
    { status: 'open', ...pageQuery },
  ),
  get('getRunFills', `/runs/${ENC}/fills`, (a) => a.getRunFills(ID, page), pageQuery),
  get('getRunPositions', `/runs/${ENC}/positions`, (a) => a.getRunPositions(ID)),
  get(
    'getRunSeries',
    `/runs/${ENC}/series`,
    (a) => a.getRunSeries(ID, { range: '1h', maxPoints: 50 }),
    { range: '1h', maxPoints: '50' },
  ),
  keyed(
    'haltRun',
    `/runs/${ENC}/halt`,
    (a) => a.haltRun(ID, { idempotencyKey: IK, ...stop }),
    stop,
  ),
  keyed(
    'killRun',
    `/runs/${ENC}/kill`,
    (a) => a.killRun(ID, { idempotencyKey: IK, ...stop }),
    stop,
  ),
  get('getKillSwitch', '/kill-switch', (a) => a.getKillSwitch()),
  keyed(
    'engageKillSwitch',
    '/kill-switch',
    (a) => a.engageKillSwitch({ idempotencyKey: IK, scope: 'run', runId: 'run-1', ...stop }),
    { scope: 'run', runId: 'run-1', ...stop },
  ),
  keyed(
    'resetKillSwitch',
    '/kill-switch/reset',
    (a) => a.resetKillSwitch({ idempotencyKey: IK, confirm: 'RESET' }),
    { confirm: 'RESET' },
  ),
];

/** Call a method as untyped JavaScript would, with arguments the types forbid. */
function callUntyped(agents: AgentsClient, name: keyof AgentsClient, args: unknown[]) {
  const method: (...input: never[]) => Promise<unknown> = agents[name];
  return Reflect.apply(method, agents, args);
}

/** The call must fail as a ValidationError with `code`, before any request is sent. */
async function expectRefused(name: keyof AgentsClient, args: unknown[], code: string) {
  const { fn, calls } = fakeFetch(ok({}));
  const error: unknown = await callUntyped(agentsWith(fn), name, args).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ValidationError);
  expect(error).toMatchObject({ code, retryable: false });
  expect(calls).toHaveLength(0);
}

describe('client.agents routes', () => {
  it.each(ROUTES)('$name sends $method $path', async (route) => {
    const data = { marker: route.name };
    const { fn, calls } = fakeFetch(ok(data));
    await expect(route.run(agentsWith(fn))).resolves.toEqual(data);

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.method).toBe(route.method);
    expect(parseUrl(call.url).path).toBe(`/v1/agents${route.path}`);
    expect(Object.fromEntries(parseUrl(call.url).params)).toEqual(route.query ?? {});
    expect(call.body === undefined ? undefined : JSON.parse(call.body)).toEqual(route.body);
    expect(call.headers['idempotency-key']).toBe(route.keyed ? IK : undefined);
    expect(call.headers.authorization).toBe(`Bearer ${API_KEY}`);
  });

  it('covers every public method', () => {
    const methods = Object.getOwnPropertyNames(AgentsClient.prototype).filter(
      (name) => name !== 'constructor',
    );
    expect([...new Set(ROUTES.map((route) => String(route.name)))].sort()).toEqual(methods.sort());
    expect(methods).toHaveLength(36);
  });

  it('sends no query string when a list takes no parameters', async () => {
    const { fn, calls } = fakeFetch(ok({}), ok({}));
    await agentsWith(fn).listStrategies();
    await agentsWith(fn).getRunEvents('run-1');
    expect(calls.map((call) => parseUrl(call.url).params.size)).toEqual([0, 0]);
  });

  it('leaves live mode for the server to refuse', async () => {
    const { fn, calls } = fakeFetch(apiError(403, 'LIVE_EXECUTION_DISABLED', 'disabled'));
    const params = { idempotencyKey: IK, strategyId: 's1', revision: 1, mode: 'live' };
    await expect(callUntyped(agentsWith(fn), 'checkReadiness', [params])).rejects.toMatchObject({
      status: 403,
      code: 'LIVE_EXECUTION_DISABLED',
      retryable: false,
    });
    expect(JSON.parse(calls[0]!.body!)).toMatchObject({ mode: 'live' });
  });
});

describe('client.agents idempotency keys', () => {
  // Methods whose first argument is the parameter object, not an id.
  const WITHOUT_ID = new Set(['checkReadiness', 'engageKillSwitch', 'resetKillSwitch']);
  const names = [...new Set(ROUTES.filter((route) => route.keyed).map((route) => route.name))];
  const argsFor = (name: string, params: unknown) =>
    WITHOUT_ID.has(name) ? [params] : ['id-1', params];

  it('covers the ten keyed methods', () => expect(names).toHaveLength(10));

  it.each(names)('%s refuses a missing or unusable key', async (name) => {
    await expectRefused(name, argsFor(name, undefined), 'INVALID_IDEMPOTENCY_KEY');
    const bad = [undefined, null, '', '   ', 7, 'undefined', 'null', 'k'.repeat(201), 'a\nb', 'é'];
    for (const idempotencyKey of bad) {
      await expectRefused(name, argsFor(name, { idempotencyKey }), 'INVALID_IDEMPOTENCY_KEY');
    }
  });

  // Trimming " stop-1" would replay the action already stored under "stop-1".
  const PADDED = [' stop-1', 'stop-1 ', '\tstop-1', 'stop-1\n', '\u00a0stop-1', 'stop-1\u3000'];
  const NOT_PRINTABLE_ASCII = [
    'stop\t1',
    'stop\u00001',
    'stop\u007f1',
    'stop-\u00e9',
    'stop-\u{1f6d1}',
  ];
  // The API accepts visible ASCII only (0x21 to 0x7E), so a space is refused inside a key too.
  const INNER_SPACE = ['stop 1', 'stop  1', 'a b c'];

  it.each(names)('%s refuses whitespace anywhere and unprintable characters', async (name) => {
    const bad = [...PADDED, ...INNER_SPACE, ...NOT_PRINTABLE_ASCII, ` ${'k'.repeat(200)}`];
    for (const idempotencyKey of bad) {
      await expectRefused(name, argsFor(name, { idempotencyKey }), 'INVALID_IDEMPOTENCY_KEY');
    }
  });

  // HTTP joins repeated headers with a comma, so the API refuses a comma anywhere in a key.
  const WITH_COMMA = [',', ',stop-1', 'stop-1,', 'stop-1,stop-2', 'stop-1, stop-2', 'a,,b'];

  it.each(names)('%s refuses a comma anywhere in the key', async (name) => {
    for (const idempotencyKey of [...WITH_COMMA, `${'k'.repeat(199)},`]) {
      await expectRefused(name, argsFor(name, { idempotencyKey }), 'INVALID_IDEMPOTENCY_KEY');
    }
  });

  it('says that commas are not allowed', async () => {
    const { fn, calls } = fakeFetch(ok({}));
    const params = { idempotencyKey: 'stop-1,stop-2' };
    await expect(agentsWith(fn).cancelBacktest('b1', params)).rejects.toThrow(
      'visible printable ASCII characters with no whitespace or commas',
    );
    expect(calls).toHaveLength(0);
  });

  it('sends only the keys without a comma when calls overlap', async () => {
    const { fn, calls } = fakeFetch(ok({}), ok({}), ok({}), ok({}));
    const agents = agentsWith(fn);
    const results = await Promise.allSettled(
      ['stop-1', 'stop-1,stop-2', 'stop-2', 'stop-2,'].map((idempotencyKey) =>
        agents.killRun('run-1', { idempotencyKey, confirm: true }),
      ),
    );
    expect(results.map((r) => r.status)).toEqual([
      'fulfilled',
      'rejected',
      'fulfilled',
      'rejected',
    ]);
    expect(calls.map((call) => call.headers['idempotency-key'])).toEqual(['stop-1', 'stop-2']);
  });

  it.each([' stop-1', 'stop 1'])('says that whitespace is the problem in %j', async (key) => {
    const { fn, calls } = fakeFetch(ok({}));
    await expect(agentsWith(fn).cancelBacktest('b1', { idempotencyKey: key })).rejects.toThrow(
      'visible printable ASCII characters with no whitespace',
    );
    expect(calls).toHaveLength(0);
  });

  it.each(['null', 'NULL', 'undefined', 'Undefined'])('refuses the reserved key %s', (key) =>
    expectRefused('cancelBacktest', ['b1', { idempotencyKey: key }], 'INVALID_IDEMPOTENCY_KEY'),
  );

  it('sends a usable key exactly as given', async () => {
    // Only an exact reserved word is refused, so a key that contains one is usable. "none" is
    // reserved in the Python SDK only.
    const words = ['null-order-1', 'my-undefined', 'none'];
    // "+", "-" and "." are the neighbours of the refused comma in ASCII.
    const keys = ['k', 'k'.repeat(200), '!stop-1~', '+-.', ...words];
    const { fn, calls } = fakeFetch(...keys.map(() => ok({})));
    for (const idempotencyKey of keys) {
      await agentsWith(fn).cancelBacktest('b1', { idempotencyKey });
    }
    expect(calls.map((call) => call.headers['idempotency-key'])).toEqual(keys);
  });

  it('sends only the exact key when copies with a space overlap', async () => {
    const { fn, calls } = fakeFetch(ok({}), ok({}), ok({}), ok({}));
    const agents = agentsWith(fn);
    const results = await Promise.allSettled(
      [' stop-1', 'stop-1', 'stop 1', 'stop-1 '].map((idempotencyKey) =>
        agents.killRun('run-1', { idempotencyKey, confirm: true }),
      ),
    );
    expect(results.map((r) => r.status)).toEqual(['rejected', 'fulfilled', 'rejected', 'rejected']);
    expect(calls.map((call) => call.headers['idempotency-key'])).toEqual(['stop-1']);
  });
});

describe('client.agents local refusals', () => {
  const BY_ID = [...new Set(ROUTES.filter((r) => r.path.includes(ENC)).map((r) => r.name))];

  it.each(BY_ID)('%s refuses an id that names nothing', async (name) => {
    const rest = name === 'getRevision' ? 1 : { idempotencyKey: IK };
    for (const id of ['', '   ', undefined, null, 42, {}]) {
      await expectRefused(name, [id, rest], 'VALIDATION_ERROR');
    }
    // The transport refuses these, because a URL parser would send them to another route.
    for (const id of ['.', '..', ' padded ']) {
      await expectRefused(name, [id, rest], 'INVALID_PATH_SEGMENT');
    }
  });

  const BAD_INTEGERS = [NaN, Infinity, -Infinity, 1.5, -1, '10', null, Number.MAX_VALUE];

  it('refuses a page limit outside 1 to 100', async () => {
    for (const limit of [0, 101, ...BAD_INTEGERS]) {
      for (const name of [
        'listPublicTemplates',
        'listTemplates',
        'listStrategies',
        'listRuns',
      ] as const) {
        await expectRefused(name, [{ limit }], 'VALIDATION_ERROR');
      }
      for (const name of [
        'listRevisions',
        'listBacktests',
        'getBacktestTrades',
        'getRunOrders',
        'getRunFills',
      ] as const) {
        await expectRefused(name, ['id-1', { limit }], 'VALIDATION_ERROR');
      }
    }
  });

  it('refuses an event limit, sequence or point count out of range', async () => {
    for (const bad of BAD_INTEGERS) {
      await expectRefused('getRunEvents', ['run-1', { limit: bad }], 'VALIDATION_ERROR');
      await expectRefused('getRunEvents', ['run-1', { afterSeq: bad }], 'VALIDATION_ERROR');
    }
    await expectRefused('getRunEvents', ['run-1', { limit: 501 }], 'VALIDATION_ERROR');
    for (const maxPoints of [49, 2001, ...BAD_INTEGERS]) {
      await expectRefused('getRunSeries', ['run-1', { maxPoints }], 'VALIDATION_ERROR');
      await expectRefused('getBacktestSeries', ['b1', { maxPoints }], 'VALIDATION_ERROR');
    }
  });

  it('refuses a revision that is not a positive integer', async () => {
    for (const revision of [0, undefined, ...BAD_INTEGERS]) {
      await expectRefused('getRevision', ['s1', revision], 'VALIDATION_ERROR');
    }
    await expectRefused('listBacktests', ['s1', { revision: 0 }], 'VALIDATION_ERROR');
  });

  it('refuses a number that JSON cannot carry', async () => {
    const params = { idempotencyKey: IK, revision: 1, window, initialCashCents: NaN };
    await expectRefused('createBacktest', ['s1', params], 'INVALID_BODY_PARAM');
  });
});

describe('client.agents server errors', () => {
  // The same table is in sdks/python/tests/test_agents.py.
  it.each([
    [400, 'STRATEGY_INVALID', false, ValidationError],
    [401, 'UNAUTHORIZED', false, UnauthorizedError],
    [402, 'PLAN_REQUIRED', false, PlanRequiredError],
    [402, 'INSUFFICIENT_CREDITS', false, InsufficientCreditsError],
    [403, 'LIVE_EXECUTION_DISABLED', false, PredictefyError],
    [404, 'RUN_NOT_FOUND', false, NotFoundError],
    [409, 'IDEMPOTENCY_IN_FLIGHT', true, PredictefyError],
    [409, 'KILL_SWITCH_ACTIVE', false, PredictefyError],
    [422, 'IDEMPOTENCY_KEY_REUSED', false, PredictefyError],
    [503, 'CONTROL_TIMEOUT', true, PlatformUnavailableError],
  ])('maps %i %s to its own class', async (status, code, retryable, type) => {
    // One answer is enough: a read is repeated only after a 429 or a lost connection.
    const { fn } = fakeFetch(apiError(status, code, 'refused', { retryable }));
    const error: unknown = await agentsWith(fn)
      .getRun('run-1')
      .catch((e: unknown) => e);
    expect((error as Error).constructor).toBe(type);
    expect(error).toMatchObject({ status, code, retryable });
  });

  it('keeps the key and the answer of each stop when calls overlap', async () => {
    const release = new Map<string, () => void>();
    const observed: string[] = [];
    const fn: typeof fetch = async (_url, init) => {
      const key = new Headers(init?.headers).get('idempotency-key')!;
      observed.push(key);
      await new Promise<void>((resolve) => release.set(key, resolve));
      return ok({ key });
    };
    const agents = agentsWith(fn);
    const calls = ['k1', 'k2', 'k3'].map((idempotencyKey) =>
      agents.killRun('run-1', { idempotencyKey, confirm: true }),
    );
    // Bounded: calls that share a key never fill `release`, so the test must report the keys, not hang.
    for (let turn = 0; release.size < 3 && turn < 100; turn += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect([...observed].sort()).toEqual(['k1', 'k2', 'k3']);
    for (const key of ['k3', 'k1', 'k2']) release.get(key)!();
    expect(await Promise.all(calls)).toEqual([{ key: 'k1' }, { key: 'k2' }, { key: 'k3' }]);
  });

  it('keeps the code of a revision conflict', async () => {
    const { fn } = fakeFetch(apiError(409, 'REVISION_CONFLICT', 'newer revision'));
    const params = { idempotencyKey: IK, parentRevision: 1, definition };
    const error: unknown = await agentsWith(fn)
      .createRevision('s1', params)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PredictefyError);
    expect(error).toMatchObject({ status: 409, code: 'REVISION_CONFLICT', retryable: false });
  });

  it('reports CONTROL_TIMEOUT as retryable, and the caller can repeat the same key', async () => {
    const { fn, calls } = fakeFetch(
      apiError(503, 'CONTROL_TIMEOUT', 'Outcome unconfirmed.', { retryable: true }),
      ok({ run: { id: 'run-1' } }),
    );
    const agents = agentsWith(fn);
    const params = { idempotencyKey: IK, confirm: true } as const;
    const error: unknown = await agents.killRun('run-1', params).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PlatformUnavailableError);
    expect(error).toMatchObject({ code: 'CONTROL_TIMEOUT', retryable: true });
    expect(calls).toHaveLength(1); // a write is never repeated for the caller
    await agents.killRun('run-1', params);
    expect(calls.map((call) => call.headers['idempotency-key'])).toEqual([IK, IK]);
  });

  it('maps a missing run to NotFoundError', async () => {
    const { fn } = fakeFetch(apiError(404, 'RUN_NOT_FOUND', 'not found'));
    await expect(agentsWith(fn).getRun('run-x')).rejects.toBeInstanceOf(NotFoundError);
  });

  it.each([
    ['PATCH', (a: AgentsClient) => a.updateStrategy('s1', { name: 'n' })],
    ['PUT', (a: AgentsClient) => a.starStrategy('s1')],
  ])('never repeats a %s after a rate limit or a lost connection', async (_method, run) => {
    const limited = fakeFetch(apiError(429, 'RATE_LIMITED', 'slow down', { retryable: true }));
    await expect(run(agentsWith(limited.fn))).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    const lost = fakeFetch(new TypeError('fetch failed'));
    await expect(run(agentsWith(lost.fn))).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    expect([limited.calls.length, lost.calls.length]).toEqual([1, 1]);
  });
});
