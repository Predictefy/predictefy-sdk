// truncation-paging.test.ts: 2026-10-29.
// RED ON PURPOSE. Today a page cut to the 50,000-byte response budget keeps the cursor the
// API minted for the UNTRUNCATED page, so a client that follows it silently skips every
// dropped row. The approved design (DESIGN-01-05-lead.md, class 01 plus the rev 2 rulings)
// refetches the SAME page at the largest fitting limit k, so the API's own nextCursor and
// offset describe exactly the rows shown. These tests pin that contract through the seven
// real serializers and their real tool handlers, plus the complete-set array fields.
// Every test here fails only because the helper and the new fields do not exist yet,
// except the fitting-page and k = 0 guards, which already hold today and must keep holding.
import { describe, it, expect, afterEach, jest } from '@jest/globals';
import {
  apiError,
  callTool,
  connect as connectServer,
  jsonResponse,
  ok,
  type Rig,
} from './helpers.js';
import type { ExecClient } from '../src/exec-client.js';
import { MAX_RESPONSE_BYTES } from '../src/guardrails.js';
import {
  OFFSET_SENTENCE,
  PAGE_CURSOR_SENTENCE,
  TOP_CURSOR_SENTENCE,
  NO_CURSOR_SENTENCE,
} from '../src/tool-shared.js';

/** One synthetic row. `pad` is overwritten per call so byte sizes are deterministic. */
type Row = { id: string; pad: string; asOf?: string };

/** One outbound request as the mock client saw it. */
interface RequestLog {
  /** Method + path (fetch), or the exec verb. */
  target: string;
  params: Record<string, string>;
}

/** One page the mock API serves. */
interface ServedPage {
  rows: Row[];
  start: number;
  limit: number;
  nextStart: number | null;
  total: number;
}

/** A parsed MCP response for a list page. */
interface Payload {
  data: Row[];
  page?: {
    offset?: number;
    limit?: number;
    total?: number;
    hasMore?: boolean;
    nextCursor?: string | null;
    returned?: number;
    resumeOffset?: number;
    restartRequired?: boolean;
    limitReduced?: {
      requested: number;
      served: number;
      reason: string;
      requests: number;
      note: string;
    };
    [key: string]: unknown;
  };
  nextCursor?: string;
  truncated?: boolean;
  truncatedNote?: string;
  cursorWithheld?: string;
  narrowHint?: string;
  returned?: number;
  total?: number;
  [key: string]: unknown;
}

const DEFAULT_PAD = 10;
const LIMIT_REDUCED_NOTE = 'page.nextCursor continues after the last row shown';
const TOP_CURSOR_NOTE = 'nextCursor continues after the last row shown';
const ACCOUNT_META = { asOf: null, provenance: { source: 'venue_api' }, cached: false };
const SPORTS_META = { asOf: '2026-10-29T00:00:00.000Z' };
const ARBITRAGE_AS_OF = '2026-10-29T00:00:00.000Z';
const ARBITRAGE_NOTES = {
  seq: null,
  asOf: ARBITRAGE_AS_OF,
  detail:
    'MCP uses paged REST snapshots, so WebSocket seq is unavailable; asOf is the ' +
    'oldest non-null row.asOf in this result. ' +
    'legs.buyYes.asOf and legs.buyNo.asOf are the input book observation times; ' +
    'null or absent timestamps mean unknown observations.',
};

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

/** `count` rows with the given id prefix; the mock replaces `pad` on every call. */
function rowsWith(prefix: string, count: number): Row[] {
  return Array.from({ length: count }, (_, index) => ({ id: `${prefix}-${index}`, pad: '' }));
}

/** The rows one page serves, with the call's padding applied. */
function sliceRows(full: Row[], start: number, limit: number, pad: number): Row[] {
  return full.slice(start, start + limit).map((row) => ({ ...row, pad: 'x'.repeat(pad) }));
}

/** Test cursors encode the absolute row position: `cur:<index>`. */
function cursorStart(cursor: string): number {
  const match = /^cur:(\d+)$/.exec(cursor);
  if (match === null) throw new Error(`test mock received a foreign cursor: ${cursor}`);
  return Number(match[1]);
}

function cursorFor(page: ServedPage): string | null {
  return page.nextStart === null ? null : `cur:${page.nextStart}`;
}

/** Keep only defined params, the way the SDK and the exec client build a query. */
function withDefined(params: Record<string, string | number | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) out[key] = String(value);
  }
  return out;
}

/** Offset paging envelope: the page carries offset/limit plus the continuation cursor. */
function offsetEnvelope(page: ServedPage): Record<string, unknown> {
  const cursor = cursorFor(page);
  return {
    page: {
      offset: page.start,
      limit: page.limit,
      total: page.total,
      hasMore: cursor !== null,
      ...(cursor === null ? {} : { nextCursor: cursor }),
    },
    ...(cursor === null ? {} : { nextCursor: cursor }),
  };
}

/** Keyset paging envelope: no offset, just a continuation cursor. */
function keysetEnvelope(page: ServedPage): Record<string, unknown> {
  const cursor = cursorFor(page);
  return {
    page: {
      limit: page.limit,
      hasMore: cursor !== null,
      ...(cursor === null ? {} : { nextCursor: cursor }),
    },
    ...(cursor === null ? {} : { nextCursor: cursor }),
  };
}

/** A mock API that serves slices of a full row set by limit plus cursor or offset.
 *  `padForCall` lets a test make rows grow between calls. */
function pagedFetch(options: {
  full: Row[];
  body: (page: ServedPage) => Record<string, unknown>;
  padForCall?: (callIndex: number) => number;
}): { fn: typeof fetch; requests: RequestLog[] } {
  const requests: RequestLog[] = [];
  const fn: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    requests.push({
      target: `${init?.method ?? 'GET'} ${url.pathname}`,
      params: Object.fromEntries(url.searchParams),
    });
    const limitRaw = url.searchParams.get('limit');
    if (limitRaw === null) throw new Error(`test mock needs an explicit limit: ${url.pathname}`);
    const limit = Number(limitRaw);
    const cursor = url.searchParams.get('cursor');
    const start =
      cursor === null ? Number(url.searchParams.get('offset') ?? 0) : cursorStart(cursor);
    const pad = options.padForCall ? options.padForCall(requests.length - 1) : DEFAULT_PAD;
    const rows = sliceRows(options.full, start, limit, pad);
    const nextStart = start + rows.length < options.full.length ? start + rows.length : null;
    const page: ServedPage = { rows, start, limit, nextStart, total: options.full.length };
    return jsonResponse({ success: true, data: rows, ...options.body(page) });
  };
  return { fn, requests };
}

interface ExecListQuery {
  venue: string;
  status?: 'open' | 'closed' | 'all';
  cursor?: string;
  limit?: number;
}

/** A mock execution-service client serving the same paged row set through listOrders. */
function pagedExec(
  full: Row[],
  padForCall?: (callIndex: number) => number,
): { client: ExecClient; requests: RequestLog[] } {
  const requests: RequestLog[] = [];
  const unused = async (): Promise<never> => {
    throw new Error('test fake: exec verb not used by this test');
  };
  const client: ExecClient = {
    build: unused,
    submit: unused,
    cancel: unused,
    modify: unused,
    refresh: unused,
    listVenues: unused,
    getOrder: unused,
    listOrders: async (query: ExecListQuery) => {
      requests.push({
        target: 'listOrders',
        params: withDefined({
          venue: query.venue,
          status: query.status,
          cursor: query.cursor,
          limit: query.limit,
        }),
      });
      const start = query.cursor === undefined ? 0 : cursorStart(query.cursor);
      const limit = query.limit ?? 0;
      const pad = padForCall ? padForCall(requests.length - 1) : DEFAULT_PAD;
      const rows = sliceRows(full, start, limit, pad);
      const nextStart = start + rows.length < full.length ? start + rows.length : null;
      const page: ServedPage = { rows, start, limit, nextStart, total: full.length };
      return { data: rows, ...keysetEnvelope(page) };
    },
    listTrades: unused,
    listPositions: unused,
    getBalance: unused,
  };
  return { client, requests };
}

type Booted = { rig: Rig; requests: RequestLog[] };

interface PathCase {
  /** The serializer path under test. */
  name: string;
  tool: string;
  rows: (count: number) => Row[];
  boot: (full: Row[], padForCall?: (callIndex: number) => number) => Promise<Booted>;
  /** First-call args; always requests 20 rows. */
  args: Record<string, unknown>;
  /** Args that continue after a reduced page, following its own cursor or offset. */
  followArgs: (payload: Payload) => Record<string, unknown>;
  /** Today's exact serialized bytes for a fitting page. */
  fitting: (page: ServedPage) => string;
  /** The continuation note a successful re-fitted page carries (ruling 4). */
  expectedNote?: string;
  /** Which continuation the envelope offers, for the shared withheld test. */
  paging: 'offset' | 'cursor';
  /** get_arbitrage: an oversized walk goes straight to the withheld fallback (ruling 3d). */
  withheldOnly?: boolean;
}

/** Capture stderr; stdout must stay clean because it carries the MCP protocol. */
function captureLogs(): { finish: () => { stderr: string[]; stdout: string[] } } {
  const err = jest.spyOn(console, 'error').mockImplementation(() => {});
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  const write = jest
    .spyOn(process.stderr, 'write')
    .mockImplementation((() => true) as unknown as typeof process.stderr.write);
  return {
    finish: () => {
      const stderr = [
        ...[...err.mock.calls, ...warn.mock.calls].map((call) => call.map(String).join(' ')),
        ...write.mock.calls.map((call) => String(call[0])),
      ];
      const stdout = log.mock.calls.map((call) => call.map(String).join(' '));
      err.mockRestore();
      warn.mockRestore();
      log.mockRestore();
      write.mockRestore();
      return { stderr, stdout };
    },
  };
}

// ─────────────────────────── the seven serializer paths ───────────────────────────
// One real tool per serializer. get_arbitrage pages by cursor in this walk, and
// search_markets is the offset-paged path.
const PATHS: PathCase[] = [
  {
    name: 'pagePayload',
    paging: 'cursor',
    expectedNote: LIMIT_REDUCED_NOTE,
    tool: 'get_wallet_trades',
    rows: (count) => rowsWith('wallet', count),
    boot: async (full, padForCall) => {
      const api = pagedFetch({ full, body: keysetEnvelope, padForCall });
      return {
        rig: await connectServer([], { fetch: api.fn, enableTrade: false }),
        requests: api.requests,
      };
    },
    args: { venue: 'polymarket', address: '0xabc', limit: 20 },
    followArgs: (payload) => ({
      venue: 'polymarket',
      address: '0xabc',
      limit: 5,
      cursor: payload.page?.nextCursor ?? payload.nextCursor,
    }),
    fitting: (page) => JSON.stringify({ ...keysetEnvelope(page), data: page.rows }),
  },
  {
    name: 'listPayload',
    paging: 'offset',
    expectedNote: LIMIT_REDUCED_NOTE,
    tool: 'search_markets',
    rows: (count) => rowsWith('search', count),
    boot: async (full, padForCall) => {
      const api = pagedFetch({ full, body: offsetEnvelope, padForCall });
      return {
        rig: await connectServer([], { fetch: api.fn, enableTrade: false }),
        requests: api.requests,
      };
    },
    args: { venue: 'polymarket', query: 'fed', category: 'politics', limit: 20 },
    followArgs: (payload) => ({
      venue: 'polymarket',
      query: 'fed',
      category: 'politics',
      limit: 5,
      offset: (payload.page?.offset ?? 0) + (payload.page?.limit ?? 0),
    }),
    // listPayload copies the page envelope only; the top-level cursor is dropped today.
    fitting: (page) => JSON.stringify({ page: offsetEnvelope(page).page, data: page.rows }),
  },
  {
    name: 'traderPayload',
    paging: 'cursor',
    expectedNote: LIMIT_REDUCED_NOTE,
    tool: 'get_market_traders',
    rows: (count) => rowsWith('trader', count),
    boot: async (full, padForCall) => {
      const api = pagedFetch({ full, body: keysetEnvelope, padForCall });
      return {
        rig: await connectServer([], { fetch: api.fn, enableTrade: false }),
        requests: api.requests,
      };
    },
    args: { venue: 'polymarket', marketId: 'mk-1', limit: 20 },
    followArgs: (payload) => ({
      venue: 'polymarket',
      marketId: 'mk-1',
      limit: 5,
      cursor: payload.page?.nextCursor ?? payload.nextCursor,
    }),
    fitting: (page) => JSON.stringify({ ...keysetEnvelope(page), data: page.rows }),
  },
  {
    name: 'accountPayload',
    paging: 'cursor',
    expectedNote: TOP_CURSOR_NOTE,
    tool: 'get_account',
    rows: (count) => rowsWith('account', count),
    boot: async (full, padForCall) => {
      const api = pagedFetch({
        full,
        padForCall,
        body: (page) => ({
          nextCursor: cursorFor(page),
          meta: ACCOUNT_META,
          totalCount: page.total,
        }),
      });
      return {
        rig: await connectServer([], { fetch: api.fn, enableTrade: false }),
        requests: api.requests,
      };
    },
    args: { venue: 'sxbet', kind: 'positions', accountId: '0xabc', limit: 20 },
    followArgs: (payload) => ({
      venue: 'sxbet',
      kind: 'positions',
      accountId: '0xabc',
      limit: 5,
      cursor: payload.nextCursor,
    }),
    fitting: (page) =>
      JSON.stringify({
        nextCursor: cursorFor(page),
        meta: ACCOUNT_META,
        totalCount: page.total,
        data: page.rows,
      }),
  },
  {
    name: 'paperPagePayload',
    paging: 'cursor',
    expectedNote: TOP_CURSOR_NOTE,
    tool: 'paper_list_orders',
    rows: (count) => rowsWith('paper', count),
    boot: async (full, padForCall) => {
      const api = pagedFetch({
        full,
        padForCall,
        body: (page) => ({ meta: { nextCursor: cursorFor(page), total: page.total } }),
      });
      return {
        rig: await connectServer([], { fetch: api.fn, enableTrade: false }),
        requests: api.requests,
      };
    },
    args: { status: 'open', limit: 20 },
    followArgs: (payload) => ({ status: 'open', limit: 5, cursor: payload.nextCursor }),
    fitting: (page) =>
      JSON.stringify({ total: page.total, nextCursor: cursorFor(page), data: page.rows }),
  },
  {
    name: 'exec_orders',
    paging: 'cursor',
    expectedNote: LIMIT_REDUCED_NOTE,
    tool: 'exec_orders',
    rows: (count) => rowsWith('exec', count),
    boot: async (full, padForCall) => {
      const exec = pagedExec(full, padForCall);
      return {
        rig: await connectServer([], { enableTrade: true, execClient: exec.client }),
        requests: exec.requests,
      };
    },
    args: { venue: 'polymarket', kind: 'list', limit: 20 },
    followArgs: (payload) => ({
      venue: 'polymarket',
      kind: 'list',
      limit: 5,
      cursor: payload.page?.nextCursor ?? payload.nextCursor,
    }),
    fitting: (page) => JSON.stringify({ ...keysetEnvelope(page), data: page.rows }),
  },
  {
    name: 'get_arbitrage',
    paging: 'cursor',
    withheldOnly: true,
    tool: 'get_arbitrage',
    rows: (count) => rowsWith('arb', count).map((row) => ({ ...row, asOf: ARBITRAGE_AS_OF })),
    boot: async (full, padForCall) => {
      const api = pagedFetch({ full, body: offsetEnvelope, padForCall });
      return {
        rig: await connectServer([], { fetch: api.fn, enableTrade: false }),
        requests: api.requests,
      };
    },
    args: { contracts: 100, executableOnly: true, venue: 'kalshi', category: 'sports', limit: 20 },
    followArgs: (payload) => ({
      contracts: 100,
      executableOnly: true,
      venue: 'kalshi',
      category: 'sports',
      limit: 5,
      cursor: payload.nextCursor,
    }),
    fitting: (page) =>
      JSON.stringify({
        nextCursor: cursorFor(page),
        pagesScanned: 1,
        notes: ARBITRAGE_NOTES,
        data: page.rows,
      }),
  },
  // 2026-10-29: one entry per tool converted from the
  // page form. All six page by offset and continue with page.offset plus page.limit.
  {
    name: 'get_matches',
    paging: 'offset',
    expectedNote: LIMIT_REDUCED_NOTE,
    tool: 'get_matches',
    rows: (count) => rowsWith('matches', count),
    boot: async (full, padForCall) => {
      const api = pagedFetch({ full, body: offsetEnvelope, padForCall });
      return {
        rig: await connectServer([], { fetch: api.fn, enableTrade: false }),
        requests: api.requests,
      };
    },
    args: { marketId: 'mkt-1', limit: 20 },
    followArgs: (payload) => ({
      marketId: 'mkt-1',
      limit: 5,
      offset: (payload.page?.offset ?? 0) + (payload.page?.limit ?? 0),
    }),
    fitting: (page) => JSON.stringify({ ...offsetEnvelope(page), data: page.rows }),
  },
  {
    name: 'get_matched_markets',
    paging: 'offset',
    expectedNote: LIMIT_REDUCED_NOTE,
    tool: 'get_matched_markets',
    rows: (count) => rowsWith('pairs', count),
    boot: async (full, padForCall) => {
      const api = pagedFetch({ full, body: offsetEnvelope, padForCall });
      return {
        rig: await connectServer([], { fetch: api.fn, enableTrade: false }),
        requests: api.requests,
      };
    },
    args: { limit: 20 },
    followArgs: (payload) => ({
      limit: 5,
      offset: (payload.page?.offset ?? 0) + (payload.page?.limit ?? 0),
    }),
    fitting: (page) => JSON.stringify({ ...offsetEnvelope(page), data: page.rows }),
  },
  {
    name: 'compare_market_prices',
    paging: 'offset',
    expectedNote: LIMIT_REDUCED_NOTE,
    tool: 'compare_market_prices',
    rows: (count) => rowsWith('compare', count),
    boot: async (full, padForCall) => {
      const api = pagedFetch({ full, body: offsetEnvelope, padForCall });
      return {
        rig: await connectServer([], { fetch: api.fn, enableTrade: false }),
        requests: api.requests,
      };
    },
    args: { marketId: 'mkt-1', limit: 20 },
    followArgs: (payload) => ({
      marketId: 'mkt-1',
      limit: 5,
      offset: (payload.page?.offset ?? 0) + (payload.page?.limit ?? 0),
    }),
    fitting: (page) => JSON.stringify({ ...offsetEnvelope(page), data: page.rows }),
  },
  {
    name: 'get_clusters',
    paging: 'offset',
    expectedNote: LIMIT_REDUCED_NOTE,
    tool: 'get_clusters',
    rows: (count) => rowsWith('clusters', count),
    boot: async (full, padForCall) => {
      const api = pagedFetch({ full, body: offsetEnvelope, padForCall });
      return {
        rig: await connectServer([], { fetch: api.fn, enableTrade: false }),
        requests: api.requests,
      };
    },
    args: { kind: 'market', limit: 20 },
    followArgs: (payload) => ({
      kind: 'market',
      limit: 5,
      offset: (payload.page?.offset ?? 0) + (payload.page?.limit ?? 0),
    }),
    fitting: (page) => JSON.stringify({ ...offsetEnvelope(page), data: page.rows }),
  },
  {
    name: 'get_discrepancies',
    paging: 'offset',
    expectedNote: LIMIT_REDUCED_NOTE,
    tool: 'get_discrepancies',
    rows: (count) => rowsWith('disc', count),
    boot: async (full, padForCall) => {
      const api = pagedFetch({ full, body: offsetEnvelope, padForCall });
      return {
        rig: await connectServer([], { fetch: api.fn, enableTrade: false }),
        requests: api.requests,
      };
    },
    args: { limit: 20 },
    followArgs: (payload) => ({
      limit: 5,
      offset: (payload.page?.offset ?? 0) + (payload.page?.limit ?? 0),
    }),
    fitting: (page) => JSON.stringify({ ...offsetEnvelope(page), data: page.rows }),
  },
  {
    name: 'get_catalog_metadata',
    paging: 'offset',
    expectedNote: LIMIT_REDUCED_NOTE,
    tool: 'get_catalog_metadata',
    rows: (count) => rowsWith('catalog', count),
    boot: async (full, padForCall) => {
      const api = pagedFetch({ full, body: offsetEnvelope, padForCall });
      return {
        rig: await connectServer([], { fetch: api.fn, enableTrade: false }),
        requests: api.requests,
      };
    },
    args: { kind: 'markets', venue: 'polymarket', limit: 20 },
    followArgs: (payload) => ({
      kind: 'markets',
      venue: 'polymarket',
      limit: 5,
      offset: (payload.page?.offset ?? 0) + (payload.page?.limit ?? 0),
    }),
    fitting: (page) => JSON.stringify({ ...offsetEnvelope(page), data: page.rows }),
  },
];

describe.each(PATHS)('$name ($tool)', (pathCase) => {
  it('serves a fitting page byte-identically to today', async () => {
    const full = pathCase.rows(25);
    const served = sliceRows(full, 0, 20, DEFAULT_PAD);
    const booted = await pathCase.boot(full);
    rig = booted.rig;

    const { text, isError } = await callTool(rig.client, pathCase.tool, pathCase.args);

    expect(isError).toBe(false);
    expect(booted.requests).toHaveLength(1);
    expect(text).toBe(
      pathCase.fitting({ rows: served, start: 0, limit: 20, nextStart: 20, total: 25 }),
    );
  });

  it('reduces an oversized page safely: one refetch, or the walk fallback', async () => {
    const full = pathCase.rows(60);
    const booted = await pathCase.boot(full, () => 4000);
    rig = booted.rig;

    const capture = captureLogs();
    let result: { text: string; isError: boolean; json: unknown } | undefined;
    let logs: { stderr: string[]; stdout: string[] } | undefined;
    try {
      result = await callTool(rig.client, pathCase.tool, pathCase.args);
    } finally {
      logs = capture.finish();
    }

    expect(result!.isError).toBe(false);
    const payload = result!.json as Payload;

    if (pathCase.withheldOnly) {
      // 2026-10-29: an oversized walk never refetches.
      expect(booted.requests).toHaveLength(1);
      const returned = payload.page?.returned ?? 0;
      expect(returned).toBeGreaterThan(0);
      expect(payload.data).toHaveLength(returned);
      expect(payload.page?.limit).toBe(returned);
      expect(payload.page?.nextCursor).toBeNull();
      expect('nextCursor' in payload).toBe(false);
      expect(payload.page?.hasMore).toBe(true);
      expect(payload.page?.restartRequired).toBe(true);
      expect(payload.page?.resumeOffset).toBeUndefined();
      expect(typeof payload.cursorWithheld).toBe('string');
      // 2026-10-29: one walk, one page fetch.
      expect(payload.page?.limitReduced?.requests).toBe(1);
      expect(payload.page?.limitReduced?.note).toContain('restartRequired');
      expect(Buffer.byteLength(result!.text, 'utf8')).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
      // The walk was never repeated, so no refetch line was written.
      expect(logs!.stderr.filter((line) => /refetch/i.test(line))).toHaveLength(0);
      return;
    }

    // Exactly the first fetch plus ONE refetch.
    expect(booted.requests).toHaveLength(2);
    const served = payload.page?.limitReduced?.served;
    expect(typeof served).toBe('number');
    expect(served).toBeGreaterThan(0);

    const first = booted.requests[0]!;
    const second = booted.requests[1]!;
    // The second call is identical except `limit`: same path, same cursor/offset, same filters.
    expect(second.target).toBe(first.target);
    const firstFilters = { ...first.params };
    delete firstFilters.limit;
    const secondFilters = { ...second.params };
    delete secondFilters.limit;
    expect(secondFilters).toEqual(firstFilters);
    expect(first.params.cursor ?? first.params.offset ?? '0').toBe(
      second.params.cursor ?? second.params.offset ?? '0',
    );
    expect(first.params.limit).toBe('20');
    expect(second.params.limit).toBe(String(served));

    // The response carries the REFETCH's own continuation, plus the exact design marks.
    expect(payload.data).toHaveLength(served!);
    expect(payload.page?.nextCursor ?? payload.nextCursor).toBe(`cur:${served}`);
    expect(payload.truncated).toBe(true);
    expect(payload.truncatedNote).toBe(
      `showing ${served} of 20 items (${MAX_RESPONSE_BYTES}-byte response budget)`,
    );
    expect(payload.page?.limitReduced).toEqual({
      requested: 20,
      served,
      reason: 'response_budget',
      // 2026-10-29: one first fetch plus one refetch.
      requests: 2,
      note: pathCase.expectedNote,
    });
    expect(Buffer.byteLength(result!.text, 'utf8')).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);

    // One log line per refetch, on stderr, naming the tool and the numbers.
    const lines = logs!.stderr.filter(
      (line) => /requested/i.test(line) && /served/i.test(line) && /bytes/i.test(line),
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(pathCase.tool);
    expect(lines[0]).toMatch(/requested\D{0,16}20\b/);
    expect(lines[0]).toMatch(new RegExp(`served\\D{0,16}${served}\\b`));
    expect(logs!.stdout.filter((line) => /requested/i.test(line))).toHaveLength(0);
  });

  it('continues from the reduced page with no gap and no overlap', async () => {
    const full = pathCase.rows(60);
    const booted = await pathCase.boot(full, () => 4000);
    rig = booted.rig;

    const firstResult = await callTool(rig.client, pathCase.tool, pathCase.args);
    expect(firstResult.isError).toBe(false);
    const firstPayload = firstResult.json as Payload;

    if (pathCase.withheldOnly) {
      // A withheld walk names no continuation and asks for a restart instead.
      expect(firstPayload.page?.restartRequired).toBe(true);
      expect(firstPayload.page?.limitReduced?.note).toContain('restartRequired');
      return;
    }

    const served = firstPayload.page?.limitReduced?.served ?? 0;
    expect(served).toBeGreaterThan(0);

    const followResult = await callTool(
      rig.client,
      pathCase.tool,
      pathCase.followArgs(firstPayload),
    );
    expect(followResult.isError).toBe(false);
    const followPayload = followResult.json as Payload;

    const firstIds = firstPayload.data.map((row) => row.id);
    const followIds = followPayload.data.map((row) => row.id);
    // The prefix served is exactly the first `served` rows of the full set.
    expect(firstIds).toEqual(full.slice(0, served).map((row) => row.id));
    // Following the response's own cursor or offset continues at the very next row.
    expect(followIds).toEqual(full.slice(served, served + 5).map((row) => row.id));
    // No overlap between the two pages.
    expect(new Set([...firstIds, ...followIds]).size).toBe(firstIds.length + followIds.length);
  });

  // 2026-10-29: the note must name a key that exists on
  // every reduced payload, whatever envelope shape the tool uses.
  it('names a continuation key that exists on the reduced payload', async () => {
    const full = pathCase.rows(60);
    const booted = await pathCase.boot(full, () => 4000);
    rig = booted.rig;

    const result = await callTool(rig.client, pathCase.tool, pathCase.args);
    expect(result.isError).toBe(false);
    const payload = result.json as Payload;
    const note = payload.page?.limitReduced?.note ?? '';
    expect(note.length).toBeGreaterThan(0);
    if (note.includes('page.nextCursor')) {
      expect(typeof payload.page?.nextCursor).toBe('string');
      expect(payload.page?.nextCursor).not.toBe('');
    } else if (note.includes('nextCursor')) {
      expect(typeof payload.nextCursor).toBe('string');
      expect(payload.nextCursor).not.toBe('');
    } else if (note.includes('page.offset')) {
      expect(typeof payload.page?.offset).toBe('number');
      expect(typeof payload.page?.limit).toBe('number');
    } else if (note.includes('page.resumeOffset')) {
      expect(typeof payload.page?.resumeOffset).toBe('number');
    } else if (note.includes('restartRequired')) {
      expect(payload.page?.restartRequired).toBe(true);
    } else {
      throw new Error(`note names no known continuation key: ${note}`);
    }
  });

  // 2026-10-29: every path has a withheld fallback, and an
  // offset envelope's page.offset plus page.limit lands on the resume row.
  it('withholds the cursor when rows keep growing', async () => {
    const full = pathCase.rows(60);
    const pads = [4000, 20_000, 30_000];
    const booted = await pathCase.boot(full, (callIndex) => pads[callIndex] ?? 10);
    rig = booted.rig;

    const { text, json, isError } = await callTool(rig.client, pathCase.tool, pathCase.args);

    expect(isError).toBe(false);
    // get_arbitrage never refetches; every other path retries at most twice.
    expect(booted.requests).toHaveLength(pathCase.withheldOnly ? 1 : 3);
    const payload = json as Payload;
    const returned = payload.page?.returned ?? 0;
    expect(returned).toBeGreaterThan(0);
    expect(payload.data).toHaveLength(returned);
    expect(payload.page?.nextCursor).toBeNull();
    expect('nextCursor' in payload).toBe(false);
    expect(payload.page?.hasMore).toBe(true);
    expect(payload.page?.limit).toBe(returned);
    expect(payload.page?.limitReduced?.requests).toBe(pathCase.withheldOnly ? 1 : 3);
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
    if (pathCase.paging === 'offset') {
      expect(payload.page?.restartRequired).toBeUndefined();
      expect(payload.page?.resumeOffset).toBe((payload.page?.offset ?? -1) + returned);
    } else {
      expect(payload.page?.restartRequired).toBe(true);
      expect(payload.page?.resumeOffset).toBeUndefined();
    }
  });
});

// ─────────────────────── growth, fallback, and the k = 0 rail ───────────────────────

describe('rows that grow on the refetch', () => {
  it('retries twice, then withholds the cursor with resumeOffset for offset paging', async () => {
    const pathCase = PATHS.find((entry) => entry.name === 'listPayload')!;
    const full = pathCase.rows(60);
    // Every call serves bigger rows, so no refetched page fits until the fallback. A page
    // fetched after the fallback (the follow) serves small rows again.
    const pads = [4000, 20_000, 30_000];
    const booted = await pathCase.boot(full, (callIndex) => pads[callIndex] ?? 10);
    rig = booted.rig;

    const { text, json, isError } = await callTool(rig.client, pathCase.tool, pathCase.args);

    expect(isError).toBe(false);
    // One first fetch plus at most two retries.
    expect(booted.requests).toHaveLength(3);
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
    const payload = json as Payload;
    const returned = payload.page?.returned ?? 0;
    expect(returned).toBeGreaterThan(0);
    expect(payload.data).toHaveLength(returned);
    // Offset paging can resume honestly at the next row.
    expect(payload.page?.nextCursor).toBeNull();
    expect('nextCursor' in payload).toBe(false);
    expect(payload.page?.hasMore).toBe(true);
    expect(payload.page?.resumeOffset).toBe(0 + returned);
    expect(payload.page?.restartRequired).toBeUndefined();
    expect(typeof payload.cursorWithheld).toBe('string');
    expect(payload.cursorWithheld!.length).toBeGreaterThan(0);
    expect(payload.truncated).toBe(true);
    expect(payload.truncatedNote).toBe(
      `showing ${returned} of 20 items (${MAX_RESPONSE_BYTES}-byte response budget)`,
    );
    expect(payload.page?.limitReduced?.served).toBe(returned);
    expect(payload.page?.limitReduced?.requests).toBe(3);
    // 2026-10-29: offset plus limit lands on the first
    // dropped row, so the documented continuation cannot skip.
    expect(payload.page?.limit).toBe(returned);
    const nextOffset = (payload.page?.offset ?? 0) + (payload.page?.limit ?? 0);
    expect(nextOffset).toBe(payload.page?.resumeOffset);
    const follow = await callTool(rig.client, pathCase.tool, {
      ...pathCase.args,
      offset: nextOffset,
      limit: 5,
    });
    expect(follow.isError).toBe(false);
    expect((follow.json as Payload).data.map((row) => row.id)).toEqual(
      full.slice(returned, returned + 5).map((row) => row.id),
    );
  });

  it('retries twice, then withholds the cursor with restartRequired for cursor paging', async () => {
    const pathCase = PATHS.find((entry) => entry.name === 'paperPagePayload')!;
    const full = pathCase.rows(60);
    const pads = [4000, 20_000, 30_000];
    const booted = await pathCase.boot(full, (callIndex) => pads[callIndex] ?? pads[2]!);
    rig = booted.rig;

    const { text, json, isError } = await callTool(rig.client, pathCase.tool, pathCase.args);

    expect(isError).toBe(false);
    expect(booted.requests).toHaveLength(3);
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
    const payload = json as Payload;
    const returned = payload.page?.returned ?? 0;
    expect(returned).toBeGreaterThan(0);
    expect(payload.data).toHaveLength(returned);
    // A keyset page has no offset, so the only honest resume is a restart.
    expect(payload.page?.nextCursor).toBeNull();
    expect('nextCursor' in payload).toBe(false);
    expect(payload.page?.hasMore).toBe(true);
    expect(payload.page?.restartRequired).toBe(true);
    expect(payload.page?.resumeOffset).toBeUndefined();
    expect(typeof payload.cursorWithheld).toBe('string');
    expect(payload.cursorWithheld!.length).toBeGreaterThan(0);
    expect(payload.page?.limitReduced?.served).toBe(returned);
    expect(payload.page?.limitReduced?.requests).toBe(3);
    // 2026-10-29: a withheld page's limit is the rows served.
    expect(payload.page?.limit).toBe(returned);
  });

  it("keeps today's marked preview when even one row does not fit (k = 0)", async () => {
    const pathCase = PATHS.find((entry) => entry.name === 'pagePayload')!;
    const full = [{ id: 'wallet-huge', pad: '' }];
    const booted = await pathCase.boot(full, () => 60_000);
    rig = booted.rig;

    const { text, json, isError } = await callTool(rig.client, pathCase.tool, pathCase.args);

    expect(isError).toBe(false);
    // No refetch is possible when zero rows fit.
    expect(booted.requests).toHaveLength(1);
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
    const payload = json as Payload & { dataPreview?: string };
    expect(payload.truncated).toBe(true);
    expect(payload.truncatedNote).toBe(
      `payload exceeded the ${MAX_RESPONSE_BYTES}-byte response budget; showing a JSON prefix`,
    );
    expect(typeof payload.dataPreview).toBe('string');
    // No invented resume fields on the k = 0 rail.
    expect(payload.page?.limitReduced).toBeUndefined();
    expect(payload.page?.returned).toBeUndefined();
    expect(payload.page?.resumeOffset).toBeUndefined();
    expect(payload.page?.restartRequired).toBeUndefined();
  });
});

// 2026-10-29: the authority's condition on the pass 2a fail-safe.
// A refetch that THROWS must never leave a stale cursor: the response is the withheld-cursor
// shape built from the first page we already hold, and the failure is logged once on stderr.
it('failed_refetch_never_skips_rows', async () => {
  // 2026-10-29: the offset-paged path proves the
  // documented page.offset + page.limit continuation lands on the first dropped row even
  // when the refetch fails.
  const pathCase = PATHS.find((entry) => entry.name === 'listPayload')!;
  const full = pathCase.rows(60);
  const requests: RequestLog[] = [];
  const fn: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    requests.push({
      target: `${init?.method ?? 'GET'} ${url.pathname}`,
      params: Object.fromEntries(url.searchParams),
    });
    // The refetch fails with a non-retryable refusal, so the first page is all we hold.
    if (requests.length === 2) return apiError(400, 'CURSOR_REJECTED', 'the cursor was rejected');
    const limit = Number(url.searchParams.get('limit'));
    const start = Number(url.searchParams.get('offset') ?? 0);
    // The first page is oversized; the follow after the fallback serves small rows.
    const rows = sliceRows(full, start, limit, requests.length === 1 ? 4000 : 10);
    const page: ServedPage = {
      rows,
      start,
      limit,
      nextStart: start + rows.length,
      total: full.length,
    };
    return jsonResponse({ success: true, data: rows, ...offsetEnvelope(page) });
  };
  rig = await connectServer([], { fetch: fn, enableTrade: false });

  const capture = captureLogs();
  let result: { text: string; isError: boolean; json: unknown } | undefined;
  let logs: { stderr: string[]; stdout: string[] } | undefined;
  try {
    result = await callTool(rig.client, pathCase.tool, pathCase.args);
  } finally {
    logs = capture.finish();
  }

  expect(result!.isError).toBe(false);
  // The first page plus ONE failed refetch (a 400 is never retried by the SDK).
  expect(requests).toHaveLength(2);
  const attempted = Number(requests[1]!.params.limit);
  expect(attempted).toBeGreaterThan(0);
  // The refetch is the same call except for `limit` (Rev 2, 01 (a)).
  expect(requests[1]!.target).toBe(requests[0]!.target);
  const stripLimit = ({ limit: _limit, ...rest }: Record<string, string>): Record<string, string> =>
    rest;
  expect(stripLimit(requests[1]!.params)).toEqual(stripLimit(requests[0]!.params));

  // The withheld-cursor shape is built from the FIRST page, not from a missing response.
  const payload = result!.json as Payload;
  const returned = payload.page?.returned ?? 0;
  expect(payload.truncated).toBe(true);
  expect(payload.page?.nextCursor).toBeNull();
  expect('nextCursor' in payload).toBe(false);
  expect(payload.page?.hasMore).toBe(true);
  expect(returned).toBeGreaterThan(0);
  expect(payload.data).toHaveLength(returned);
  expect(returned).toBeLessThanOrEqual(attempted);
  expect(payload.page?.restartRequired).toBeUndefined();
  expect(payload.page?.resumeOffset).toBe(0 + returned);
  // 2026-10-29: offset plus limit lands on the resume row.
  expect(payload.page?.limit).toBe(returned);
  const nextOffset = (payload.page?.offset ?? 0) + (payload.page?.limit ?? 0);
  expect(nextOffset).toBe(payload.page?.resumeOffset);
  // 2026-10-29: the failed attempt still counts.
  expect(payload.page?.limitReduced?.requests).toBe(2);
  expect(payload.page?.limitReduced?.note).toContain('page.resumeOffset');
  expect(typeof payload.cursorWithheld).toBe('string');
  expect(payload.cursorWithheld!.length).toBeGreaterThan(0);
  expect(payload.truncatedNote).toBe(
    `showing ${returned} of 20 items (${MAX_RESPONSE_BYTES}-byte response budget)`,
  );
  expect(payload.page?.limitReduced?.served).toBe(returned);
  expect(Buffer.byteLength(result!.text, 'utf8')).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);

  // Exactly one failure line, in the refetch key=value shape, with the failure named.
  const failed = logs!.stderr.filter((line) => /refetch failed/i.test(line));
  expect(failed).toHaveLength(1);
  expect(failed[0]).toContain('tool=search_markets');
  expect(failed[0]).toMatch(/requested=20\b/);
  expect(failed[0]).toMatch(new RegExp(`served=${attempted}\\b`));
  expect(failed[0]).toMatch(/error=ValidationError\b/);
  expect(logs!.stdout.filter((line) => /refetch failed/i.test(line))).toHaveLength(0);

  // Follow the documented continuation: the first dropped row, no gap, no overlap.
  const follow = await callTool(rig.client, pathCase.tool, {
    ...pathCase.args,
    offset: nextOffset,
    limit: 5,
  });
  expect(follow.isError).toBe(false);
  expect((follow.json as Payload).data.map((row) => row.id)).toEqual(
    full.slice(returned, returned + 5).map((row) => row.id),
  );
});

// 2026-10-29: a refetch must abort inside the tool budget so
// the withheld page ships, never a timeout error.
it('a refetch that outlasts the budget yields the withheld page, never a timeout', async () => {
  const pathCase = PATHS.find((entry) => entry.name === 'listPayload')!;
  const full = pathCase.rows(60);
  let calls = 0;
  const fn: typeof fetch = (input, init) => {
    calls += 1;
    if (calls === 1) {
      const url = new URL(String(input));
      const limit = Number(url.searchParams.get('limit'));
      const rows = sliceRows(full, 0, limit, 4000);
      const page: ServedPage = {
        rows,
        start: 0,
        limit,
        nextStart: rows.length,
        total: full.length,
      };
      return Promise.resolve(jsonResponse({ success: true, data: rows, ...offsetEnvelope(page) }));
    }
    // The refetch only settles when the helper aborts it.
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (signal === undefined || signal === null) {
        reject(new Error('test mock needs the refetch signal'));
        return;
      }
      signal.addEventListener('abort', () => reject(new Error('refetch aborted')), { once: true });
    });
  };
  const timeoutMs = 2600;
  rig = await connectServer([], { fetch: fn, enableTrade: false, timeoutMs });

  const capture = captureLogs();
  let result: { text: string; isError: boolean; json: unknown } | undefined;
  let logs: { stderr: string[]; stdout: string[] } | undefined;
  const started = Date.now();
  try {
    result = await callTool(rig.client, pathCase.tool, pathCase.args);
  } finally {
    logs = capture.finish();
  }
  const elapsed = Date.now() - started;

  // The withheld page ships before the outer race fires, so this is never a timeout error.
  expect(result!.isError).toBe(false);
  expect(result!.text).not.toContain('request timed out');
  const payload = result!.json as Payload;
  expect(payload.truncated).toBe(true);
  expect(payload.page?.returned).toBeGreaterThan(0);
  expect(payload.page?.nextCursor).toBeNull();
  const offset = payload.page?.offset ?? -1;
  const limit = payload.page?.limit ?? -1;
  expect(offset + limit).toBe(payload.page?.resumeOffset);
  expect(elapsed).toBeLessThan(timeoutMs);
  // It really waited for the refetch bound (about timeoutMs minus the margin), so the abort
  // is what ended the refetch, not an instant failure.
  expect(elapsed).toBeGreaterThanOrEqual(400);
  // The aborted refetch is reported once, named, on stderr.
  const failed = logs!.stderr.filter((line) => /refetch failed/i.test(line));
  expect(failed).toHaveLength(1);
  expect(failed[0]).toContain('tool=search_markets');
  expect(failed[0]).toMatch(/error=[A-Za-z]+\b/);
});

// 2026-10-29: malformed exec data must never read as
// "no orders"; an agent could duplicate an order on that false answer.
it('exec_orders refuses a malformed list payload instead of serving an empty list', async () => {
  const unused = async (): Promise<never> => {
    throw new Error('test fake: exec verb not used by this test');
  };
  const client: ExecClient = {
    build: unused,
    submit: unused,
    cancel: unused,
    modify: unused,
    refresh: unused,
    listVenues: unused,
    getOrder: unused,
    listOrders: async () => ({ data: { not: 'an array' } }),
    listTrades: unused,
    listPositions: unused,
    getBalance: unused,
  };
  rig = await connectServer([], { enableTrade: true, execClient: client });

  const { text, isError } = await callTool(rig.client, 'exec_orders', {
    venue: 'polymarket',
    kind: 'list',
  });

  expect(isError).toBe(true);
  expect(text).toContain('EXEC_INVALID_RESPONSE');
  expect(text).not.toContain('"data":[]');
});

// ──────────────── complete-set arrays: returned + total, still sliced ────────────────
// These arrays have no cursor. The design keeps the slice and discloses both counts
// instead of inventing a resume position.

interface CompleteSetCase {
  name: string;
  tool: string;
  args: Record<string, unknown>;
  respond: () => Response;
  /** Rows in the complete set before any slice. */
  total: number;
  /** filter_catalog is local: it must never reach the network. */
  local?: boolean;
}

const COMPLETE_SET_ROWS: Row[] = Array.from({ length: 100 }, (_, index) => ({
  id: `cs-${index}`,
  pad: 'x'.repeat(1000),
}));

const COMPLETE_SETS: CompleteSetCase[] = [
  {
    name: 'get_ohlcv candles',
    tool: 'get_ohlcv',
    args: { venue: 'polymarket', outcomeId: 'oc-1', resolution: '1h', limit: 100 },
    respond: () => ok(COMPLETE_SET_ROWS),
    total: 100,
  },
  {
    name: 'filter_catalog markets',
    tool: 'filter_catalog',
    args: {
      kind: 'markets',
      items: COMPLETE_SET_ROWS.map((row) => ({ ...row, yes: { price: 0.5 } })),
      criteria: { price: { outcome: 'yes', min: 0 } },
    },
    respond: () => {
      throw new Error('filter_catalog filters locally and must not fetch');
    },
    total: 100,
    local: true,
  },
  {
    name: 'get_sports_facets competitions',
    tool: 'get_sports_facets',
    args: { kind: 'competitions' },
    respond: () => ok(COMPLETE_SET_ROWS, { meta: SPORTS_META }),
    total: 100,
  },
  {
    name: 'get_fixture markets',
    tool: 'get_fixture',
    args: { fixtureId: 'fx-1' },
    respond: () =>
      ok({ fixtureId: 'fx-1', sport: 'soccer', markets: COMPLETE_SET_ROWS }, { meta: SPORTS_META }),
    total: 100,
  },
  {
    name: 'compare_fixture_prices blocks',
    tool: 'compare_fixture_prices',
    args: { fixtureId: 'fx-1' },
    respond: () => ok(COMPLETE_SET_ROWS, { meta: SPORTS_META }),
    total: 100,
  },
  {
    name: 'get_fixture_price_history series',
    tool: 'get_fixture_price_history',
    args: { fixtureId: 'fx-1' },
    respond: () => ok({ fixtureId: 'fx-1', series: COMPLETE_SET_ROWS }, { meta: SPORTS_META }),
    total: 100,
  },
  {
    name: 'get_feed_data list',
    tool: 'get_feed_data',
    args: { kind: 'list' },
    respond: () => ok(COMPLETE_SET_ROWS),
    total: 100,
  },
  {
    name: 'get_feed_data ohlcv',
    tool: 'get_feed_data',
    args: { kind: 'ohlcv', feed: 'binance', symbol: 'BTC/USDT' },
    respond: () => ok(COMPLETE_SET_ROWS),
    total: 100,
  },
  {
    name: 'get_feed_data oracle-history',
    tool: 'get_feed_data',
    args: { kind: 'oracle-history', feed: 'chainlink', pair: 'BTC/USD' },
    respond: () => ok(COMPLETE_SET_ROWS),
    total: 100,
  },
  {
    name: 'get_feed_data historical-prices',
    tool: 'get_feed_data',
    args: { kind: 'historical-prices', feed: 'binance', symbol: 'BTC/USDT' },
    respond: () => ok(COMPLETE_SET_ROWS),
    total: 100,
  },
];

describe.each(COMPLETE_SETS)('$name', (testCase) => {
  it('carries returned and total while still slicing to the byte budget', async () => {
    const calls: number[] = [];
    const fake: typeof fetch = async () => {
      calls.push(1);
      return testCase.respond();
    };
    rig = await connectServer([], { fetch: fake, enableTrade: false });

    const { text, json, isError } = await callTool(rig.client, testCase.tool, testCase.args);

    expect(isError).toBe(false);
    expect(calls).toHaveLength(testCase.local ? 0 : 1);
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
    const payload = json as Payload;
    expect(payload.truncated).toBe(true);
    expect(payload.returned).toBe(payload.data.length);
    expect(payload.total).toBe(testCase.total);
    expect(payload.data.length).toBeGreaterThan(0);
    expect(payload.data.length).toBeLessThan(testCase.total);
  });

  // 2026-10-29: design item 9 also asks a complete-set
  // response to name the knob that narrows it. The sentence must use one of the
  // tool's OWN input arguments, so the caller can act on it without guessing.
  it('carries a narrowHint that names one of the tool own input arguments', async () => {
    const fake: typeof fetch = async () => testCase.respond();
    rig = await connectServer([], { fetch: fake, enableTrade: false });

    const { json, isError } = await callTool(rig.client, testCase.tool, testCase.args);
    expect(isError).toBe(false);
    const payload = json as Payload;
    const hint = payload.narrowHint;
    expect(typeof hint).toBe('string');
    expect(hint!.length).toBeGreaterThan(0);

    // The tool's declared arguments, read from the live schema.
    const { tools } = await rig.client.listTools();
    const tool = tools.find((entry) => entry.name === testCase.tool)!;
    const schema = tool.inputSchema as unknown as { properties?: Record<string, unknown> };
    const args = Object.keys(schema.properties ?? {});
    expect(args.length).toBeGreaterThan(0);
    expect(args.some((arg) => (hint as string).includes(arg))).toBe(true);
  });
});

// 2026-10-29: every list tool's description names the key its
// envelope really carries, checked against the route that serves it.
describe('list tool paging sentences match their routes', () => {
  const CASES: Array<{ tool: string; sentence: string; continuation: boolean }> = [
    // page.nextCursor: fetchMarkets (page + top-level cursor) and fetchSeries.
    { tool: 'search_markets', sentence: PAGE_CURSOR_SENTENCE, continuation: true },
    { tool: 'screen_markets', sentence: PAGE_CURSOR_SENTENCE, continuation: true },
    { tool: 'get_catalog_metadata', sentence: PAGE_CURSOR_SENTENCE, continuation: true },
    // page.nextCursor: the Trading Agent Studio lists.
    { tool: 'agents_list_templates', sentence: PAGE_CURSOR_SENTENCE, continuation: true },
    { tool: 'agents_list_strategies', sentence: PAGE_CURSOR_SENTENCE, continuation: true },
    { tool: 'agents_list_backtests', sentence: PAGE_CURSOR_SENTENCE, continuation: true },
    { tool: 'agents_list_runs', sentence: PAGE_CURSOR_SENTENCE, continuation: true },
    // top-level nextCursor: trader list envelopes, accounts, paper, the arbitrage walk.
    { tool: 'get_market_traders', sentence: TOP_CURSOR_SENTENCE, continuation: true },
    { tool: 'get_smart_money', sentence: TOP_CURSOR_SENTENCE, continuation: true },
    // The tool lifts the archive's meta.nextCursor to the top level.
    { tool: 'get_trades', sentence: TOP_CURSOR_SENTENCE, continuation: true },
    { tool: 'get_wallet_trades', sentence: TOP_CURSOR_SENTENCE, continuation: true },
    { tool: 'get_account', sentence: TOP_CURSOR_SENTENCE, continuation: true },
    { tool: 'get_arbitrage', sentence: TOP_CURSOR_SENTENCE, continuation: true },
    // exec_orders: the execution service returns only a top-level nextCursor
    // (packages/execution/src/routes.ts:297-298 and :602-620).
    { tool: 'exec_orders', sentence: TOP_CURSOR_SENTENCE, continuation: true },
    { tool: 'paper_list_orders', sentence: TOP_CURSOR_SENTENCE, continuation: true },
    { tool: 'paper_list_fills', sentence: TOP_CURSOR_SENTENCE, continuation: true },
    // offset pages: matches, related, compare/hedges, cluster and discrepancy routes.
    { tool: 'get_matches', sentence: OFFSET_SENTENCE, continuation: true },
    { tool: 'get_matched_markets', sentence: OFFSET_SENTENCE, continuation: true },
    { tool: 'compare_market_prices', sentence: OFFSET_SENTENCE, continuation: true },
    { tool: 'get_clusters', sentence: OFFSET_SENTENCE, continuation: true },
    { tool: 'get_discrepancies', sentence: OFFSET_SENTENCE, continuation: true },
    // no cursor at all: holders, leaderboards.
    { tool: 'get_market_holders', sentence: NO_CURSOR_SENTENCE, continuation: false },
    { tool: 'get_leaderboard', sentence: NO_CURSOR_SENTENCE, continuation: false },
  ];

  it.each(CASES)(
    '$tool states its envelope continuation',
    async ({ tool, sentence, continuation }) => {
      // exec_orders is gated, so arm the trade surface; it adds tools, never changes one.
      rig = await connectServer([], { enableTrade: true });
      const { tools } = await rig.client.listTools();
      const found = tools.find((entry) => entry.name === tool);
      expect(found).toBeDefined();
      const description = found!.description ?? '';
      expect(description).toContain(sentence);
      // The no-cursor tools must not claim a nextCursor at all.
      if (!continuation) expect(description).not.toContain('nextCursor');
    },
  );
});
