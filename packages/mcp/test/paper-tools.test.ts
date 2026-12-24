// paper-tools.test.ts — the PAPER-TRADING family proven at the MCP boundary. Same contract as
// parity-tools.test.ts: every tool is a THIN mapping onto the hosted /v1/paper/* routes (exact
// paths, methods, bodies and query params, clamps applied AT THE WIRE), required-arg validation
// that never lets a bad call reach the upstream, and the refusals an agent must be able to act
// on (the key scope and key type, the plan gate, the plan's open-order cap). Zero network (injected
// fetch). The guard split is pinned here too: only paper_reset_account previews — placing and
// cancelling a SIMULATED order needs no confirm step because nothing is at risk.
import { describe, it, expect, afterEach } from '@jest/globals';
import { connect as connectServer, callTool, apiError, ok, parseUrl, type Rig } from './helpers.js';
import type { PredictefyMcpOptions } from '../src/server.js';

/** The paper family is ungated, so the trade surface stays off to keep each test focused. */
const connect = (
  queue: Parameters<typeof connectServer>[0] = [],
  options: PredictefyMcpOptions = {},
): ReturnType<typeof connectServer> => connectServer(queue, { enableTrade: false, ...options });

/** The nine tools, one per SDK paper verb. */
const PAPER_TOOLS = [
  'paper_account',
  'paper_cancel_order',
  'paper_get_order',
  'paper_list_fills',
  'paper_list_orders',
  'paper_place_order',
  'paper_portfolio',
  'paper_positions',
  'paper_reset_account',
];

/** The three that write. Everything else in the family is a pure read. */
const PAPER_WRITE_TOOLS = new Set([
  'paper_cancel_order',
  'paper_place_order',
  'paper_reset_account',
]);

const ACCOUNT = {
  cash: 10_000,
  createdAt: '2026-09-11T00:00:00.000Z',
  currency: 'USD',
  equity: 10_000,
  initialCash: 10_000,
  reserved: 0,
  resetAt: null,
};

const ORDER = {
  avgFillPrice: null,
  clientOrderId: null,
  createdAt: '2026-09-18T00:00:00.000Z',
  expiresAt: null,
  feesPaid: 0,
  filledSize: 0,
  id: 'po-1',
  marketId: 'mk-1',
  outcomeId: 'oc-1',
  price: 0.42,
  reason: null,
  side: 'buy',
  size: 100,
  status: 'open',
  tif: 'GTC',
  updatedAt: '2026-09-18T00:00:00.000Z',
  venue: 'polymarket',
};

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

/** A tool call that must fail BEFORE any upstream call. */
async function expectRejected(
  r: Rig,
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  try {
    const { text, isError } = await callTool(r.client, name, args);
    expect(isError).toBe(true);
    return text;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  } finally {
    expect(r.calls).toHaveLength(0);
  }
}

/** Paper trading must never push a user to mint a real-money `trade` key. */
function expectNoTradeOnlyClaim(text: string): void {
  expect(text).not.toMatch(/read-only key can never|enable trades/i);
  // Outside the "`read` or `trade`" pair, `trade` may only be named for real-money orders.
  const rest = text
    .replaceAll('`read` or `trade` scope', '')
    .replaceAll('Only real-money orders need the `trade` scope', '');
  expect(rest).not.toContain('`trade`');
}

describe('paper tool surface', () => {
  it('describes the key as personal with read or trade, never trade only', async () => {
    rig = await connect();
    const { tools } = await rig.client.listTools();
    for (const tool of tools.filter((t) => t.name.startsWith('paper_'))) {
      expectNoTradeOnlyClaim(tool.description ?? '');
    }
    for (const name of ['paper_account', 'paper_place_order']) {
      const description = tools.find((tool) => tool.name === name)?.description;
      expect(description).toContain('personal API key with the `read` or `trade` scope');
      expect(description).toContain('organization keys are refused');
    }
  });

  it('registers all nine paper tools on the UNGATED surface', async () => {
    rig = await connect(); // trade tools OFF: paper never rides the MCP_ENABLE_TRADE gate
    const { tools } = await rig.client.listTools();
    const names = tools.map((tool) => tool.name);
    expect(names.filter((name) => name.startsWith('paper_')).sort()).toEqual(PAPER_TOOLS);
    expect(names.filter((name) => name.startsWith('exec_'))).toEqual([]);
  });

  it('annotates the three writes honestly and every read as read-only', async () => {
    rig = await connect();
    const { tools } = await rig.client.listTools();
    for (const tool of tools.filter((t) => t.name.startsWith('paper_'))) {
      const isWrite = PAPER_WRITE_TOOLS.has(tool.name);
      expect(tool.annotations?.readOnlyHint).toBe(!isWrite);
      // Both state-removing writes claim destructiveness; placing an order only creates.
      expect(tool.annotations?.destructiveHint).toBe(
        tool.name === 'paper_reset_account' || tool.name === 'paper_cancel_order',
      );
      expect((tool.description ?? '').length).toBeGreaterThan(10);
    }
  });

  it('tells an agent the paper surface is simulated, not a venue order', async () => {
    rig = await connect();
    const { tools } = await rig.client.listTools();
    const place = tools.find((tool) => tool.name === 'paper_place_order');
    expect(place?.description).toContain('SIMULATED');
    expect(place?.description).toContain('no money moves');
    // The required, never-minted key IS the guard on this tool — it must be described as such.
    expect(place?.description).toContain('REUSE the same key when you retry');
  });
});

describe('paper_account', () => {
  it('reads the virtual cash account from GET /v1/paper/account', async () => {
    rig = await connect([ok(ACCOUNT)]);
    const { json, isError } = await callTool(rig.client, 'paper_account');
    expect(isError).toBe(false);
    const call = rig.calls[0]!;
    expect(call.method).toBe('GET');
    expect(parseUrl(call.url).path).toBe('/v1/paper/account');
    expect((json as { data: { cash: number } }).data.cash).toBe(10_000);
  });
});

describe('paper_reset_account', () => {
  it.each([undefined, false])('DRY RUNS the reset with confirm=%s', async (confirm) => {
    rig = await connect(); // empty queue: any upstream call would throw
    const { json, text, isError } = await callTool(rig.client, 'paper_reset_account', {
      ...(confirm === undefined ? {} : { confirm }),
    });
    expect(isError).toBe(false);
    expect((json as { data: { willReset: boolean } }).data.willReset).toBe(false);
    expect(text).toContain('DRY RUN');
    expect(text).toContain('Fills stay as history');
    expect(rig.calls).toHaveLength(0); // nothing was reset
  });

  it('resets with confirm:true and forwards a new initialCash', async () => {
    rig = await connect([ok({ ...ACCOUNT, cash: 500, initialCash: 500, resetAt: '2026-09-18Z' })]);
    const { json, isError } = await callTool(rig.client, 'paper_reset_account', {
      initialCash: 500,
      confirm: true,
    });
    expect(isError).toBe(false);
    const call = rig.calls[0]!;
    expect(call.method).toBe('POST');
    expect(parseUrl(call.url).path).toBe('/v1/paper/account/reset');
    expect(JSON.parse(call.body!)).toEqual({ initialCash: 500 });
    expect((json as { data: { initialCash: number } }).data.initialCash).toBe(500);
  });

  it('sends an EMPTY body when initialCash is omitted (reuse the current baseline)', async () => {
    rig = await connect([ok(ACCOUNT)]);
    await callTool(rig.client, 'paper_reset_account', { confirm: true });
    expect(JSON.parse(rig.calls[0]!.body!)).toEqual({});
  });

  it('rejects a non-positive initialCash before any upstream call', async () => {
    rig = await connect();
    const text = await expectRejected(rig, 'paper_reset_account', {
      initialCash: 0,
      confirm: true,
    });
    expect(text).toContain('initialCash must be greater than 0');
  });
});

describe('paper_place_order', () => {
  it('places a simulated order with the REQUIRED idempotency key header', async () => {
    rig = await connect([ok(ORDER)]);
    const { json, isError } = await callTool(rig.client, 'paper_place_order', {
      venue: 'polymarket',
      marketId: 'mk-1',
      outcomeId: 'oc-1',
      side: 'buy',
      price: 0.42,
      size: 100,
      idempotencyKey: 'key-1',
    });
    expect(isError).toBe(false);
    const call = rig.calls[0]!;
    expect(call.method).toBe('POST');
    expect(parseUrl(call.url).path).toBe('/v1/paper/orders');
    expect(call.headers['idempotency-key']).toBe('key-1');
    // The key rides the header only — it is never smuggled into the order body.
    expect(JSON.parse(call.body!)).toEqual({
      venue: 'polymarket',
      marketId: 'mk-1',
      outcomeId: 'oc-1',
      side: 'buy',
      price: 0.42,
      size: 100,
    });
    const payload = json as { simulated: boolean; data: { id: string } };
    expect(payload.data.id).toBe('po-1');
    expect(payload.simulated).toBe(true);
  });

  it('forwards tif, expiresAt and clientOrderId only when they are given', async () => {
    rig = await connect([ok({ ...ORDER, tif: 'IOC', clientOrderId: 'mine-1' })]);
    await callTool(rig.client, 'paper_place_order', {
      venue: 'kalshi',
      marketId: 'mk-2',
      outcomeId: 'oc-2',
      side: 'sell',
      price: 0.9,
      size: 5,
      tif: 'IOC',
      expiresAt: '2026-12-31T00:00:00.000Z',
      clientOrderId: 'mine-1',
      idempotencyKey: '  key-2  ',
    });
    const call = rig.calls[0]!;
    expect(JSON.parse(call.body!)).toEqual({
      venue: 'kalshi',
      marketId: 'mk-2',
      outcomeId: 'oc-2',
      side: 'sell',
      price: 0.9,
      size: 5,
      tif: 'IOC',
      expiresAt: '2026-12-31T00:00:00.000Z',
      clientOrderId: 'mine-1',
    });
    expect(call.headers['idempotency-key']).toBe('key-2'); // trimmed, never re-minted
  });

  it('places without any confirm step — a simulated order risks nothing', async () => {
    rig = await connect([ok(ORDER)]);
    const { isError } = await callTool(rig.client, 'paper_place_order', {
      venue: 'polymarket',
      marketId: 'mk-1',
      outcomeId: 'oc-1',
      side: 'buy',
      price: 0.42,
      size: 100,
      idempotencyKey: 'key-1',
    });
    expect(isError).toBe(false);
    expect(rig.calls).toHaveLength(1); // reached the route on the FIRST call, no dry run
  });

  it.each([
    [
      'an unknown venue',
      { venue: 'polymrkt', price: 0.5, size: 1, idempotencyKey: 'k' },
      'polymrkt',
    ],
    [
      'a price above 1',
      { venue: 'polymarket', price: 1.5, size: 1, idempotencyKey: 'k' },
      'probability in (0, 1]',
    ],
    [
      'a price of 0',
      { venue: 'polymarket', price: 0, size: 1, idempotencyKey: 'k' },
      'probability in (0, 1]',
    ],
    [
      'a non-positive size',
      { venue: 'polymarket', price: 0.5, size: 0, idempotencyKey: 'k' },
      'size must be a positive number',
    ],
    [
      'a blank idempotencyKey',
      { venue: 'polymarket', price: 0.5, size: 1, idempotencyKey: '   ' },
      'idempotencyKey is required',
    ],
  ])('rejects %s before any upstream call', async (_case, args, expected) => {
    rig = await connect();
    const text = await expectRejected(rig, 'paper_place_order', {
      marketId: 'mk-1',
      outcomeId: 'oc-1',
      side: 'buy',
      ...args,
    });
    expect(text).toContain(expected);
  });
});

describe('paper_list_orders', () => {
  it('passes status, venue and cursor, and surfaces total + nextCursor', async () => {
    rig = await connect([ok([ORDER], { meta: { total: 3, nextCursor: 'cur-2' } })]);
    const { json, isError } = await callTool(rig.client, 'paper_list_orders', {
      status: 'open',
      venue: 'polymarket',
      cursor: 'cur-1',
    });
    expect(isError).toBe(false);
    const { path, params } = parseUrl(rig.calls[0]!.url);
    expect(path).toBe('/v1/paper/orders');
    expect(params.get('status')).toBe('open');
    expect(params.get('venue')).toBe('polymarket');
    expect(params.get('cursor')).toBe('cur-1');
    expect(params.get('limit')).toBe('50'); // the family default, applied at the wire
    const payload = json as { total: number; nextCursor: string; data: unknown[] };
    expect(payload.total).toBe(3);
    expect(payload.nextCursor).toBe('cur-2');
    expect(payload.data).toHaveLength(1);
  });

  it('clamps an oversized limit to the shared 100-row cap AT THE WIRE', async () => {
    rig = await connect([ok([], { meta: { total: 0, nextCursor: null } })]);
    await callTool(rig.client, 'paper_list_orders', { limit: 5000 });
    expect(parseUrl(rig.calls[0]!.url).params.get('limit')).toBe('100');
  });

  it('omits nextCursor from the envelope on the LAST page', async () => {
    rig = await connect([ok([ORDER], { meta: { total: 1, nextCursor: null } })]);
    const { json } = await callTool(rig.client, 'paper_list_orders', {});
    expect(json as object).not.toHaveProperty('nextCursor');
    expect((json as { total: number }).total).toBe(1);
  });

  it('rejects an unknown venue filter before any upstream call', async () => {
    rig = await connect();
    const text = await expectRejected(rig, 'paper_list_orders', { venue: 'kalshee' });
    expect(text).toContain('kalshee');
  });
});

describe('paper_get_order', () => {
  it('reads one order WITH its fills, url-encoding the id', async () => {
    const fill = {
      bookTs: '2026-09-18T00:00:01.000Z',
      fee: 0.01,
      feeModel: 'verified',
      id: 'pf-1',
      liquidity: 'taker',
      orderId: 'po/1',
      price: 0.42,
      rule: 'marketable_walk',
      size: 10,
      ts: '2026-09-18T00:00:01.000Z',
    };
    rig = await connect([ok({ ...ORDER, id: 'po/1', fills: [fill] })]);
    const { json, isError } = await callTool(rig.client, 'paper_get_order', { orderId: 'po/1' });
    expect(isError).toBe(false);
    const call = rig.calls[0]!;
    expect(call.method).toBe('GET');
    expect(parseUrl(call.url).path).toBe('/v1/paper/orders/po%2F1');
    expect((json as { data: { fills: unknown[] } }).data.fills).toHaveLength(1);
  });

  it('rejects a blank orderId before any upstream call', async () => {
    rig = await connect();
    const text = await expectRejected(rig, 'paper_get_order', { orderId: '  ' });
    expect(text).toContain('paper_get_order needs the orderId');
  });
});

describe('paper_cancel_order', () => {
  it('POSTs the cancel route and returns the canceled order', async () => {
    rig = await connect([ok({ ...ORDER, status: 'canceled' })]);
    const { json, isError } = await callTool(rig.client, 'paper_cancel_order', {
      orderId: 'po-1',
    });
    expect(isError).toBe(false);
    const call = rig.calls[0]!;
    expect(call.method).toBe('POST');
    expect(parseUrl(call.url).path).toBe('/v1/paper/orders/po-1/cancel');
    expect((json as { data: { status: string } }).data.status).toBe('canceled');
  });

  it('cancels WITHOUT a confirm step — the order can simply be placed again', async () => {
    rig = await connect([ok({ ...ORDER, status: 'canceled' })]);
    await callTool(rig.client, 'paper_cancel_order', { orderId: 'po-1' });
    expect(rig.calls).toHaveLength(1); // reached the route on the FIRST call, no dry run
  });

  it('rejects a blank orderId before any upstream call', async () => {
    rig = await connect();
    const text = await expectRejected(rig, 'paper_cancel_order', { orderId: '' });
    expect(text).toContain('paper_cancel_order needs the orderId');
  });
});

describe('paper_list_fills', () => {
  it('pages the fill tape with the cursor and a clamped limit', async () => {
    rig = await connect([ok([], { meta: { total: 0, nextCursor: null } })]);
    const { isError } = await callTool(rig.client, 'paper_list_fills', {
      cursor: 'cur-1',
      limit: 999,
    });
    expect(isError).toBe(false);
    const { path, params } = parseUrl(rig.calls[0]!.url);
    expect(path).toBe('/v1/paper/fills');
    expect(params.get('cursor')).toBe('cur-1');
    expect(params.get('limit')).toBe('100');
  });
});

describe('paper_positions', () => {
  it('reads per-outcome positions, keeping an unmarkable position honest', async () => {
    const position = {
      avgCost: 0.4,
      mark: null,
      markSource: null,
      marketId: 'mk-1',
      outcomeId: 'oc-1',
      realizedPnl: 0,
      settlement: null,
      size: 10,
      unrealizedPnl: null,
      venue: 'polymarket',
    };
    rig = await connect([ok([position])]);
    const { json, isError } = await callTool(rig.client, 'paper_positions');
    expect(isError).toBe(false);
    expect(parseUrl(rig.calls[0]!.url).path).toBe('/v1/paper/positions');
    const rows = (json as { data: Array<{ mark: number | null }> }).data;
    expect(rows[0]!.mark).toBeNull(); // null is published as null, never as a guessed price
  });
});

describe('paper_portfolio', () => {
  it('reads the account, positions and totals from ONE snapshot', async () => {
    rig = await connect([
      ok({
        account: ACCOUNT,
        asOf: '2026-09-18T00:00:00.000Z',
        positions: [],
        totals: { equity: 10_000, realizedPnl: 0, unrealizedPnl: 0 },
      }),
    ]);
    const { json, isError } = await callTool(rig.client, 'paper_portfolio');
    expect(isError).toBe(false);
    expect(parseUrl(rig.calls[0]!.url).path).toBe('/v1/paper/portfolio');
    const payload = json as { data: { asOf: string; totals: { equity: number } } };
    expect(payload.data.asOf).toBe('2026-09-18T00:00:00.000Z');
    expect(payload.data.totals.equity).toBe(10_000);
  });
});

describe('paper refusals surface something an agent can act on', () => {
  it('PLAN_REQUIRED keeps the code, the plan message, and the requestId', async () => {
    rig = await connect([
      apiError(
        403,
        'PLAN_REQUIRED',
        'paper trading requires the free plan or higher (current plan: "legacy")',
      ),
    ]);
    const { text, isError } = await callTool(rig.client, 'paper_account');
    expect(isError).toBe(true);
    expect(text).toContain('PLAN_REQUIRED');
    expect(text).toContain('current plan: "legacy"');
    expect(text).toContain("this account's plan does not currently grant paper trading");
    expect(text).toContain('requestId: mcp-test-request-id');
  });

  // The three refusals that are about the KEY, with the messages the API really sends.
  it.each([
    [401, 'UNAUTHORIZED', 'missing or invalid API key', 'PREDICTEFY_API_KEY'],
    [
      403,
      'SCOPE_MISSING',
      'API key is missing the "read" scope this route requires.',
      'GET /v1/auth/scopes',
    ],
    [
      403,
      'ORG_KEY_NOT_ALLOWED',
      'paper trading requires a personal API key; organization keys are not allowed',
      'organization keys are refused',
    ],
  ])('%s %s says a personal read or trade key is enough', async (status, code, message, extra) => {
    rig = await connect([apiError(status, code, message)]);
    const { text, isError } = await callTool(rig.client, 'paper_positions');
    expect(isError).toBe(true);
    expect(text).toContain(`${code}: ${message}`);
    expect(text).toContain('personal API key with the `read` or `trade` scope');
    expect(text).toContain(extra);
    expect(text).toContain(`status: ${status}`);
    expect(text).toContain('requestId: mcp-test-request-id');
    expectNoTradeOnlyClaim(text);
  });

  it('ROUTE_NOT_FOUND points at the API origin rather than looking like a bug', async () => {
    rig = await connect([apiError(404, 'ROUTE_NOT_FOUND', 'route not found')]);
    const { text, isError } = await callTool(rig.client, 'paper_portfolio');
    expect(isError).toBe(true);
    expect(text).toContain('ROUTE_NOT_FOUND');
    expect(text).toContain('PREDICTEFY_API_URL');
  });

  it('PAPER_WORKING_ORDER_CAP names the cancel-or-upgrade path', async () => {
    rig = await connect([
      apiError(
        409,
        'PAPER_WORKING_ORDER_CAP',
        'your plan ("free") allows 10 open paper orders at once; cancel one or upgrade',
      ),
    ]);
    const { text, isError } = await callTool(rig.client, 'paper_place_order', {
      venue: 'polymarket',
      marketId: 'mk-1',
      outcomeId: 'oc-1',
      side: 'buy',
      price: 0.42,
      size: 100,
      idempotencyKey: 'key-1',
    });
    expect(isError).toBe(true);
    expect(text).toContain('PAPER_WORKING_ORDER_CAP');
    expect(text).toContain('allows 10 open paper orders'); // the server's own numbers, verbatim
    expect(text).toContain('paper_cancel_order');
  });

  it('PAPER_NO_LIVE_BOOK is framed as a refusal, not a bad order', async () => {
    rig = await connect([
      apiError(
        409,
        'PAPER_NO_LIVE_BOOK',
        'no live order book is captured for polymarket outcome oc-1 (absent); paper orders need a live book to fill against',
      ),
    ]);
    const { text, isError } = await callTool(rig.client, 'paper_place_order', {
      venue: 'polymarket',
      marketId: 'mk-1',
      outcomeId: 'oc-1',
      side: 'buy',
      price: 0.42,
      size: 100,
      idempotencyKey: 'key-1',
    });
    expect(isError).toBe(true);
    expect(text).toContain('PAPER_NO_LIVE_BOOK');
    expect(text).toContain('get_orderbook');
  });

  it('leaves an UNRECOGNIZED error untouched rather than dressing it up', async () => {
    rig = await connect([apiError(500, 'INTERNAL', 'upstream exploded')]);
    const { text, isError } = await callTool(rig.client, 'paper_account');
    expect(isError).toBe(true);
    expect(text).toBe(
      'INTERNAL: upstream exploded (status: 500, retryable: false, requestId: mcp-test-request-id)',
    );
  });
});
