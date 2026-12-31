// agents-tools.test.ts: the Trading Agent Studio tools at the MCP boundary. It checks the exact
// request each tool sends, the page and byte limits, the idempotency and confirm guards (a refused
// call must send NOTHING), and the hints on known refusals. Zero network (injected fetch).
import { describe, it, expect, afterEach } from '@jest/globals';
import { connect as connectServer, callTool, apiError, ok, parseUrl, type Rig } from './helpers.js';
import { MAX_RESPONSE_BYTES } from '../src/guardrails.js';

const READ_TOOLS = [
  'agents_get_backtest',
  'agents_get_kill_switch',
  'agents_get_run',
  'agents_get_strategy',
  'agents_get_template',
  'agents_list_backtests',
  'agents_list_run_events',
  'agents_list_runs',
  'agents_list_strategies',
  'agents_list_templates',
  'agents_validate_strategy',
];
const MUTATING_TOOLS = ['agents_fork_template'];
const DESTRUCTIVE_TOOLS = [
  'agents_engage_kill_switch',
  'agents_halt_run',
  'agents_kill_run',
  'agents_reset_kill_switch',
];
const PAGE = { nextCursor: 'c-2', limit: 25 };
const KEY = 'my-key-1';
const RUN = '6b1f0c52-8d0e-4c57-9a2b-3f7d5e1c9a01';
const STRATEGY = '6b1f0c52-8d0e-4c57-9a2b-3f7d5e1c9a02';
const BACKTEST = '6b1f0c52-8d0e-4c57-9a2b-3f7d5e1c9a03';
const TEMPLATE = '6b1f0c52-8d0e-4c57-9a2b-3f7d5e1c9a04';
const ORG = '6b1f0c52-8d0e-4c57-9a2b-3f7d5e1c9a05';

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

/** Trade tools stay off, which also proves the family does not depend on them. */
async function connect(...queue: Response[]): Promise<Rig> {
  rig = await connectServer(queue, { enableTrade: false });
  return rig;
}

/** Call a tool that must fail, and prove that it sent nothing. */
async function expectRefused(name: string, args: Record<string, unknown>): Promise<string> {
  const r = await connect();
  const { text, isError } = await callTool(r.client, name, args);
  expect(isError).toBe(true);
  expect(r.calls).toHaveLength(0);
  return text;
}

describe('agents tool surface', () => {
  it('registers exactly the 16 tools with trading off, with honest annotations', async () => {
    const r = await connect();
    const tools = (await r.client.listTools()).tools.filter((t) => t.name.startsWith('agents_'));
    expect(tools.map((tool) => tool.name).sort()).toEqual(
      [...READ_TOOLS, ...MUTATING_TOOLS, ...DESTRUCTIVE_TOOLS].sort(),
    );
    for (const tool of tools) {
      expect([tool.name, tool.annotations?.readOnlyHint]).toEqual([
        tool.name,
        READ_TOOLS.includes(tool.name),
      ]);
      expect([tool.name, tool.annotations?.destructiveHint]).toEqual([
        tool.name,
        DESTRUCTIVE_TOOLS.includes(tool.name),
      ]);
    }
  });

  it.each([
    { readOnly: false, portalReadOnly: true },
    { readOnly: true, portalReadOnly: false },
  ])('registers only agent reads and preview with %j', async ({ readOnly, portalReadOnly }) => {
    rig = await connectServer([], {
      enableTrade: false,
      readOnly,
      portal: {
        readOnly: portalReadOnly,
        async request() {
          throw new Error('Listing tools must not contact the Portal.');
        },
      },
    });
    const { tools } = await rig.client.listTools();
    const agents = tools.filter((tool) => tool.name.startsWith('agents_'));
    expect(agents.map((tool) => tool.name).sort()).toEqual(
      [...READ_TOOLS, 'agents_preview_backtest'].sort(),
    );
    for (const tool of agents) expect(tool.annotations?.readOnlyHint).toBe(true);
  });

  it('requires idempotencyKey on every write, and scope on the kill switch', async () => {
    const r = await connect();
    const { tools } = await r.client.listTools();
    for (const name of [...MUTATING_TOOLS, ...DESTRUCTIVE_TOOLS]) {
      expect(tools.find((tool) => tool.name === name)?.inputSchema.required).toContain(
        'idempotencyKey',
      );
    }
    const engage = tools.find((tool) => tool.name === 'agents_engage_kill_switch');
    expect(engage?.inputSchema.required).toContain('scope');
  });
});

describe('agents read tools', () => {
  const LISTS = [
    {
      tool: 'agents_list_templates',
      args: { q: 'edge', venue: 'kalshi', type: 'scanner', sort: 'inputs' },
      path: '/v1/agents/templates',
      rows: 'templates',
    },
    {
      tool: 'agents_list_strategies',
      args: { scope: 'starred' },
      path: '/v1/agents/strategies',
      rows: 'strategies',
    },
    {
      tool: 'agents_list_backtests',
      args: { strategyId: STRATEGY, revision: 2 },
      path: `/v1/agents/strategies/${STRATEGY}/backtests`,
      rows: 'backtests',
    },
    {
      tool: 'agents_list_runs',
      args: { strategyId: STRATEGY, status: 'running', mode: 'paper' },
      path: '/v1/agents/runs',
      rows: 'runs',
    },
  ];

  it.each(LISTS)('$tool forwards its filters and returns the page', async (list) => {
    const r = await connect(ok({ [list.rows]: [{ id: 'x-1' }], page: PAGE }));
    const args = { ...list.args, cursor: 'c-1', limit: 10 };
    const { json, isError } = await callTool(r.client, list.tool, args);
    expect(isError).toBe(false);
    expect(json).toEqual({ page: PAGE, data: [{ id: 'x-1' }] });
    const { path, params } = parseUrl(r.calls[0]!.url);
    expect([r.calls[0]!.method, path]).toEqual(['GET', list.path]);
    // An id that is part of the path is not repeated in the query.
    const query = Object.entries(args).filter(
      ([name]) => !(name === 'strategyId' && list.path.includes(STRATEGY)),
    );
    expect(Object.fromEntries(params)).toEqual(
      Object.fromEntries(query.map(([name, value]) => [name, String(value)])),
    );
  });

  it.each(LISTS)('$tool clamps limit and defaults it to 25', async ({ tool, args, rows }) => {
    const empty = () => ok({ [rows]: [], page: { nextCursor: null, limit: 1 } });
    const r = await connect(empty(), empty(), empty());
    for (const limit of [9_999, -5, undefined]) {
      await callTool(r.client, tool, { ...args, limit });
    }
    const sent = r.calls.map((call) => parseUrl(call.url).params.get('limit'));
    expect(sent).toEqual(['100', '1', '25']);
  });

  it('fetches an oversized page again at a smaller limit, so the cursor skips no row', async () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({ id: `r-${i}`, pad: 'x'.repeat(1_000) }));
    const urls: string[] = [];
    const serve: typeof fetch = async (input) => {
      urls.push(String(input));
      const limit = Number(parseUrl(String(input)).params.get('limit'));
      return ok({ runs: rows.slice(0, limit), page: { nextCursor: `after-${limit}`, limit } });
    };
    rig = await connectServer([], { enableTrade: false, fetch: serve });
    const { text, json } = await callTool(rig.client, 'agents_list_runs', { limit: 100 });
    const page = json as { data: unknown[]; page: { nextCursor: string }; truncated: boolean };
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
    expect(urls).toHaveLength(2);
    expect(page.truncated).toBe(true);
    expect(page.data.length).toBeGreaterThan(0);
    expect(page.page.nextCursor).toBe(`after-${page.data.length}`);
  });

  it.each([
    ['agents_get_template', { slug: 'a/b' }, '/v1/agents/templates/a%2Fb', 'template'],
    [
      'agents_get_strategy',
      { strategyId: STRATEGY },
      `/v1/agents/strategies/${STRATEGY}`,
      'strategy',
    ],
    [
      'agents_get_backtest',
      { backtestId: BACKTEST },
      `/v1/agents/backtests/${BACKTEST}`,
      'backtest',
    ],
    ['agents_get_run', { runId: RUN }, `/v1/agents/runs/${RUN}`, 'run'],
    ['agents_get_kill_switch', {}, '/v1/agents/kill-switch', 'killSwitch'],
  ])('%s reads one object', async (tool, args, path, field) => {
    const r = await connect(ok({ [field]: { id: 'x-1' } }));
    const { json, isError } = await callTool(r.client, tool, args);
    expect(isError).toBe(false);
    expect(json).toEqual({ data: { id: 'x-1' } });
    expect([r.calls[0]!.method, parseUrl(r.calls[0]!.url).path]).toEqual(['GET', path]);
  });

  it('caps an oversized single object with a marked preview', async () => {
    const r = await connect(ok({ strategy: { id: STRATEGY, description: 'x'.repeat(80_000) } }));
    const { text, json } = await callTool(r.client, 'agents_get_strategy', {
      strategyId: STRATEGY,
    });
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
    expect(json).toMatchObject({ truncated: true });
  });

  it('validates a definition as given and returns the issues as data', async () => {
    const definition = { schemaVersion: 1, params: { edgeCents: 2 }, targets: [null] };
    const result = { valid: false, issues: [{ code: 'X' }], definitionHash: null };
    const r = await connect(ok(result));
    const { json, isError } = await callTool(r.client, 'agents_validate_strategy', { definition });
    expect(isError).toBe(false);
    expect(json).toEqual({ data: result });
    expect(parseUrl(r.calls[0]!.url).path).toBe('/v1/agents/validate');
    expect(JSON.parse(r.calls[0]!.body!)).toEqual({ definition });
  });

  it.each([
    ['agents_get_run', { runId: '  ' }],
    ['agents_get_template', { slug: '' }],
    ['agents_list_backtests', { strategyId: '' }],
    ['agents_list_runs', { mode: 'live' }],
    ['agents_validate_strategy', { definition: null }],
    ['agents_list_run_events', { runId: RUN, afterSeq: -1 }],
  ])('%s refuses bad input %j before any request', async (tool, args) => {
    await expectRefused(tool, args);
  });
});

describe('agents_list_run_events', () => {
  const event = (seq: number, size: number) => ({ seq, kind: 'alert', payload: 'x'.repeat(size) });
  interface EventPage {
    lastSeq: number;
    hasMore: boolean;
    truncated?: boolean;
    data?: Array<{ seq: number }>;
  }

  it('forwards the filters, clamps limit to 500 and keeps the scanned lastSeq', async () => {
    const r = await connect(ok({ events: [event(8, 1)], lastSeq: 20, hasMore: false }));
    const { json } = await callTool(r.client, 'agents_list_run_events', {
      runId: RUN,
      afterSeq: 7,
      kind: 'alert',
      limit: 9_999,
    });
    expect(json).toEqual({ lastSeq: 20, hasMore: false, data: [event(8, 1)] });
    const { path, params } = parseUrl(r.calls[0]!.url);
    expect(path).toBe(`/v1/agents/runs/${RUN}/events`);
    expect(Object.fromEntries(params)).toEqual({ afterSeq: '7', kind: 'alert', limit: '500' });
  });

  it('moves lastSeq back to the last event shown when the byte budget drops events', async () => {
    const events = Array.from({ length: 100 }, (_, i) => event(i + 1, 1_000));
    const r = await connect(ok({ events, lastSeq: 100, hasMore: false }));
    const { text, json } = await callTool(r.client, 'agents_list_run_events', { runId: RUN });
    const page = json as EventPage;
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
    expect(page.truncated).toBe(true);
    expect(page.hasMore).toBe(true);
    expect(page.data!.length).toBeGreaterThan(0);
    expect(page.lastSeq).toBe(page.data!.at(-1)!.seq);
    expect(page.lastSeq).toBeLessThan(100);
  });

  it('previews a first event that is too large and lets the caller step past it', async () => {
    const events = [event(5, 80_000), event(6, 1)];
    const r = await connect(ok({ events, lastSeq: 6, hasMore: false }));
    const { text, json } = await callTool(r.client, 'agents_list_run_events', { runId: RUN });
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
    expect(json).toMatchObject({ truncated: true, lastSeq: 5, hasMore: true });
  });
});

/** Every write with valid input, and the one request it must send. */
const WRITES = [
  {
    tool: 'agents_fork_template',
    args: { templateId: TEMPLATE, revision: 3, name: 'Mine', orgId: ORG },
    path: `/v1/agents/strategies/${TEMPLATE}/fork`,
    body: { revision: 3, name: 'Mine', orgId: ORG },
    response: { strategy: { id: 's-9' } },
    data: { id: 's-9' },
  },
];
/** Writes that act only with `confirm: true`. Their args leave it out, so each test sets it. */
const CONFIRMED_WRITES = [
  {
    tool: 'agents_halt_run',
    args: { runId: RUN, reason: 'done' },
    path: `/v1/agents/runs/${RUN}/halt`,
    body: { reason: 'done', confirm: true },
    response: { run: { id: RUN } },
    data: { run: { id: RUN } },
  },
  {
    tool: 'agents_kill_run',
    args: { runId: RUN, reason: 'bad data' },
    path: `/v1/agents/runs/${RUN}/kill`,
    body: { reason: 'bad data', confirm: true },
    response: { fence: 'postgres_only' },
    data: { fence: 'postgres_only' },
  },
  {
    tool: 'agents_engage_kill_switch',
    args: { scope: 'account' },
    path: '/v1/agents/kill-switch',
    body: { scope: 'account', confirm: true },
    response: { haltedRuns: [RUN] },
    data: { haltedRuns: [RUN] },
  },
  {
    tool: 'agents_engage_kill_switch',
    args: { scope: 'run', runId: ` ${RUN} ` },
    path: '/v1/agents/kill-switch',
    body: { scope: 'run', runId: RUN, confirm: true },
    response: { haltedRuns: [RUN] },
    data: { haltedRuns: [RUN] },
  },
  {
    tool: 'agents_reset_kill_switch',
    args: {},
    path: '/v1/agents/kill-switch/reset',
    body: { confirm: 'RESET' },
    response: { killSwitch: { active: false } },
    data: { active: false },
  },
];
/** Every write in a form that would act, so a refusal can only come from the field under test. */
const READY_WRITES = [
  ...WRITES,
  ...CONFIRMED_WRITES.map((write) => ({ ...write, args: { ...write.args, confirm: true } })),
];

describe('agents write tools', () => {
  it.each(READY_WRITES)('$tool refuses an unsupported live mode before writing', async (write) => {
    const r = await connect(ok(write.response));
    const args = { ...write.args, idempotencyKey: KEY, mode: 'live' };
    const result = await callTool(r.client, write.tool, args);
    expect(r.calls).toHaveLength(0);
    expect(result.isError).toBe(true);
    expect(result.text).toContain('mode');
  });

  it('never widens a run reset to the account alongside a valid reset', async () => {
    const r = await connect(ok({ killSwitch: { active: false } }));
    const reset = (args: Record<string, unknown>) =>
      callTool(r.client, 'agents_reset_kill_switch', { confirm: true, ...args });
    const [valid, scoped, malformed] = await Promise.all([
      reset({ idempotencyKey: KEY }),
      reset({ idempotencyKey: 'scoped', scope: 'run', runId: RUN }),
      reset({ idempotencyKey: 'malformed', runId: null }),
    ]);
    expect(r.calls.map((call) => call.headers['idempotency-key'])).toEqual([KEY]);
    expect(valid.isError).toBe(false);
    expect(scoped.isError).toBe(true);
    expect(malformed.isError).toBe(true);
  });

  it.each(READY_WRITES)(
    '$tool $args sends one request with the key of the caller',
    async (write) => {
      const r = await connect(ok(write.response));
      const args = { ...write.args, idempotencyKey: KEY };
      const { json, isError } = await callTool(r.client, write.tool, args);
      expect(isError).toBe(false);
      expect(json).toEqual({ data: write.data });
      expect(r.calls).toHaveLength(1);
      const call = r.calls[0]!;
      expect([call.method, parseUrl(call.url).path]).toEqual(['POST', write.path]);
      expect(call.headers['idempotency-key']).toBe(KEY);
      expect(JSON.parse(call.body!)).toEqual(write.body);
    },
  );

  it.each(READY_WRITES)('$tool $args refuses a missing idempotencyKey', async ({ tool, args }) => {
    expect(await expectRefused(tool, args)).toContain('idempotencyKey');
  });

  // A trimmed key would replay the action of another key, so a malformed key is never repaired.
  it.each(READY_WRITES)(
    '$tool $args refuses a malformed idempotencyKey',
    async ({ tool, args }) => {
      const r = await connect();
      const malformed = [
        ...['', '  ', ' copy-1', 'copy-1 ', 'copy-1\n', '\tcopy-1', 'copy\u0000-1'],
        ...['copy 1', 'copy\t1', 'copy-1,copy-2'],
        ...['copy-1\u007f', 'copy-\u00e9', 'copy-1\u00a0', '\u{1f511}', 'k'.repeat(201)],
        ...['undefined', 'NULL'],
      ];
      for (const idempotencyKey of malformed) {
        const { text, isError } = await callTool(r.client, tool, { ...args, idempotencyKey });
        expect([idempotencyKey, isError]).toEqual([idempotencyKey, true]);
        expect(text).toContain('idempotencyKey');
      }
      expect(r.calls).toHaveLength(0);
    },
  );

  it.each(['!', '~', 'k'.repeat(200)])('sends the boundary key %s unchanged', async (key) => {
    const r = await connect(ok({ strategy: { id: 's-9' } }));
    const args = { templateId: TEMPLATE, idempotencyKey: key };
    expect((await callTool(r.client, 'agents_fork_template', args)).isError).toBe(false);
    expect(r.calls[0]!.headers['idempotency-key']).toBe(key);
  });

  it.each(CONFIRMED_WRITES)(
    '$tool $args only previews without confirm:true',
    async ({ tool, args }) => {
      const r = await connect();
      for (const confirm of [undefined, false]) {
        const { json, text, isError } = await callTool(r.client, tool, {
          ...args,
          idempotencyKey: KEY,
          confirm,
        });
        expect(isError).toBe(false);
        expect(json).toMatchObject({ data: { dryRun: true, willExecute: false, action: tool } });
        expect(text).toContain('nothing was sent');
      }
      expect(r.calls).toHaveLength(0);
    },
  );

  it.each(['true', 1, 'RESET'])('refuses the lookalike confirm value %j', async (confirm) => {
    await expectRefused('agents_reset_kill_switch', { idempotencyKey: KEY, confirm });
    await rig?.close();
    await expectRefused('agents_halt_run', { runId: RUN, idempotencyKey: KEY, confirm });
  });
});

describe('agents_engage_kill_switch scope', () => {
  // Refused with and without confirm, so a preview never describes an impossible call.
  it.each([true, undefined])('refuses a contradictory runId with confirm=%s', async (confirm) => {
    const base = { idempotencyKey: KEY, confirm };
    const tool = 'agents_engage_kill_switch';
    const refusals = [
      { scope: 'run', runId: undefined, reason: 'needs a runId' },
      { scope: 'run', runId: '', reason: 'must be a UUID' },
      { scope: 'run', runId: 'r-1', reason: 'must be a UUID' },
      { scope: 'account', runId: RUN, reason: 'runId is not allowed' },
      { scope: 'account', runId: '', reason: 'must be a UUID' },
    ];
    for (const { reason, ...target } of refusals) {
      expect(await expectRefused(tool, { ...base, ...target })).toContain(reason);
      await rig?.close();
    }
  });

  it('never defaults a missing scope to the account', async () => {
    const args = { idempotencyKey: KEY, confirm: true };
    expect(await expectRefused('agents_engage_kill_switch', args)).toContain('scope');
  });
});

describe('agents error hints', () => {
  it.each([
    [402, 'PLAN_REQUIRED', 'Upgrade the plan'],
    [403, 'ORG_KEY_NOT_ALLOWED', 'personal API key'],
    [403, 'LIVE_EXECUTION_DISABLED', "'alerts' and 'paper'"],
    [409, 'REVISION_CONFLICT', 'agents_get_strategy'],
    [409, 'KILL_SWITCH_ACTIVE', 'agents_get_kill_switch'],
    [404, 'NOT_ENABLED', 'turned off on this API'],
    [403, 'SCOPE_MISSING', "'trade' permission"],
    [409, 'LIMIT_REACHED', 'free a place'],
    [409, 'IDEMPOTENCY_IN_FLIGHT', 'SAME idempotencyKey'],
    [422, 'IDEMPOTENCY_KEY_REUSED', 'a new key'],
    [503, 'CONTROL_TIMEOUT', 'NOT confirmed'],
  ])('%i %s keeps the server message and adds a hint', async (status, code, hint) => {
    const r = await connect(apiError(status, code, 'Server says no.', { requestId: 'req-7' }));
    const { text, isError } = await callTool(r.client, 'agents_fork_template', {
      templateId: TEMPLATE,
      idempotencyKey: KEY,
    });
    expect(isError).toBe(true);
    expect(text).toContain(`${code}: Server says no. Hint: `);
    expect(r.calls).toHaveLength(1);
    expect(text).toContain(hint);
    expect(text).toContain(`status: ${status}`);
    expect(text).toContain('req-7');
  });

  it('leaves an unknown error unchanged', async () => {
    const r = await connect(apiError(404, 'RUN_NOT_FOUND', 'The run was not found.'));
    const { text, isError } = await callTool(r.client, 'agents_get_run', { runId: RUN });
    expect(isError).toBe(true);
    expect(text).toContain('RUN_NOT_FOUND: The run was not found.');
    expect(text).not.toContain('Hint:');
  });
});
