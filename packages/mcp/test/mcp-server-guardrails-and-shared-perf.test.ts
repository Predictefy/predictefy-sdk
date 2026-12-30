// mcp-server-guardrails-and-shared-perf.test.ts: golden bit-exact parity digests (before vs after),
// deterministic work-reduction proofs (no wall-clock thresholds), and fail-closed boundary tests
// across venues.ts, guardrails.ts, tool-shared.ts, exec-client.ts, and server.ts.
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Exchange, PageOf, UnifiedEvent } from '@predictefy/sdk';
import {
  PRODUCT_VENUES,
  UnknownVenueError,
  assertOrderAmounts,
  assertVenue,
} from '../src/venues.js';
import {
  MAX_RESPONSE_BYTES,
  capPayload,
  clampLimit,
  clampOffset,
  fetchPageWithinBudget,
  fitsByteBudget,
  isHeaderSafe,
  redactSecret,
  withAttachedArrayMeta,
  type PageResult,
} from '../src/guardrails.js';
import {
  capCompleteSet,
  capInput,
  csvList,
  eventsPayload,
  findUnsafeToolArg,
  rejectUnsupported,
  requireAnchor,
  requireNonBlank,
  requireNonNegativeDecimalString,
  requirePathSegment,
  requirePositiveBaseUnitString,
  requirePositiveDecimalString,
} from '../src/tool-shared.js';
import {
  ExecHttpError,
  createHttpExecClient,
  requireExecutionId,
  validateExecBaseUrl,
} from '../src/exec-client.js';
import {
  cliOptions,
  createMcpServer,
  formatStartupError,
  optionsFromEnv,
  redactUrlCredentials,
} from '../src/server.js';
import { apiError, callTool, connect, ok, type Rig } from './helpers.js';

// Pinned SHA-256 digests captured verbatim from unmodified dist/ across all 5 modules.
const BASELINE_GOLDEN_DIGESTS = {
  venues: '4fac23cf4748d26c53312e0900a92967df6423d1075d7266bd290e84c651e530',
  guardrails: 'c6bc64c1369495339d00636af798ec7cf18fab5f9ad913ec4b7f942f1dd8ee29',
  toolShared: '77778241e211f926881025391c6ac6df36292850cfb1ead68243210fb32d0126',
  execClient: '14b753a5779baf819949b08a0cc27daffc42ba9d3da96a8bb843ab191bb764f1',
  server: 'a15fe67e65e73270359de3a7cd47b5d70da16196e90a4e91e819b00d77eda5c6',
  toolCount: 77,
} as const;

function sha256(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function capture(fn: () => unknown): Record<string, unknown> {
  try {
    return { ok: true, value: fn() };
  } catch (err) {
    if (typeof err !== 'object' || err === null) return { ok: false };
    return {
      ok: false,
      name: Reflect.get(err, 'name'),
      code: Reflect.get(err, 'code'),
      message: Reflect.get(err, 'message'),
    };
  }
}

async function captureAsync(fn: () => Promise<unknown>): Promise<Record<string, unknown>> {
  try {
    return { ok: true, value: await fn() };
  } catch (err) {
    if (typeof err !== 'object' || err === null) return { ok: false };
    return {
      ok: false,
      name: Reflect.get(err, 'name'),
      code: Reflect.get(err, 'code'),
      status: Reflect.get(err, 'status'),
      retryable: Reflect.get(err, 'retryable'),
      reason: Reflect.get(err, 'reason'),
      details: Reflect.get(err, 'details'),
      message: Reflect.get(err, 'message'),
    };
  }
}

function rowsOf(count: number, pad: number): Array<{ id: string; pad: string }> {
  return Array.from({ length: count }, (_, i) => ({ id: `r-${i}`, pad: 'x'.repeat(pad) }));
}

function makeEvent(id: string, marketCount: number, pad: number): UnifiedEvent {
  return {
    id,
    title: `Event ${id}`,
    sourceExchange: 'polymarket',
    markets: Array.from({ length: marketCount }, (_, i) => ({
      marketId: `${id}-m-${i}`,
      title: 'm'.repeat(pad),
    })),
  } as unknown as UnifiedEvent;
}

let rig: Rig | undefined;
afterEach(async () => {
  jest.restoreAllMocks();
  if (rig) {
    await rig.close();
    rig = undefined;
  }
});

describe('exact golden parity digest (before vs after) across all 5 modules', () => {
  it('matches the unmodified baseline digest for venues.ts', () => {
    const venuesOut = {
      product: PRODUCT_VENUES,
      assertVenue: [
        ...PRODUCT_VENUES,
        'smarkets',
        '',
        ' ',
        'polymrkt',
        'kalshi-demo',
        'router',
        '__proto__',
        'constructor',
      ].map((v) => [v, capture(() => assertVenue(v))]),
      assertOrderAmounts: (
        [
          ['polymarket', { price: '0.5', size: '10' }],
          ['polymarket', { price: '1', size: '1.25' }],
          ['polymarket', { price: '1.000000000000000001' }],
          ['polymarket', { price: '0.99999999999999999' }],
          ['polymarket', { price: '0' }],
          ['polymarket', { price: '0.00' }],
          ['polymarket', { price: '1.5' }],
          ['polymarket', { price: '.5', size: '.25' }],
          ['polymarket', { price: '01.000' }],
          ['polymarket', { price: 0.75, size: 5 }],
          ['polymarket', { price: 1.01 }],
          ['polymarket', { size: '0.0001' }],
          ['polymarket', { size: -1 }],
          ['polymarket', { price: ' 0.5 ' }],
          ['rain', { price: '500000000000000000', size: '2' }],
          ['rain', { price: ' 500000000000000000 ' }],
          ['rain', { price: '1000000000000000000' }],
          ['rain', { price: '50000000000000000' }],
        ] as Array<[Exchange, Record<string, unknown>]>
      ).map(([v, o]) => capture(() => assertOrderAmounts(v, o))),
    };
    expect(sha256(venuesOut)).toBe(BASELINE_GOLDEN_DIGESTS.venues);
  });

  it('matches the unmodified baseline digest for guardrails.ts', async () => {
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const attachedArr = Object.assign([{ id: 1 }, { id: 2 }], {
        meta: { source: 'archive', count: 2 },
      });
      const oversizedAttached = Object.assign(rowsOf(120, 300), {
        meta: { source: 'archive', count: 120 },
      });
      const guardrailsOut = {
        clampLimit: [undefined, Number.NaN, -5, 0, 1, 2.9, 50, 100, 101, 1e6].map((x) =>
          clampLimit(x, 100, 20),
        ),
        clampOffset: [
          undefined,
          Number.NaN,
          Infinity,
          -Infinity,
          -5,
          -0,
          0,
          42.9,
          10000,
          10001,
        ].map((x) => clampOffset(x)),
        withMeta: [
          withAttachedArrayMeta([1, 2], { keep: true }),
          withAttachedArrayMeta(attachedArr, { tool: 't' }),
          withAttachedArrayMeta(attachedArr, {
            meta: { count: 99, extra: 'ok', source: undefined },
          }),
          withAttachedArrayMeta(Object.assign([], { meta: { a: 1 } }), {
            meta: JSON.parse('{"__proto__":{"polluted":true},"b":2}') as Record<string, unknown>,
          }),
          withAttachedArrayMeta(Object.assign([1], { meta: new Date('2026-01-01T00:00:00Z') }), {
            keep: 1,
          }),
        ],
        capPayload: [
          capPayload([{ a: 1 }], { meta: { asOf: 'now' } }),
          capPayload({ text: 'a'.repeat(25_000) }),
          capPayload({ text: '中'.repeat(15_000) }),
          capPayload(oversizedAttached, {}, 12_000),
          capPayload(rowsOf(200, 1000), {}, MAX_RESPONSE_BYTES),
          capPayload({ blob: '😀'.repeat(20_000) }),
          capPayload({ blob: 'x'.repeat(1000) }, { meta: 'x'.repeat(500) }, 200),
          capPayload({ blob: 'x'.repeat(1000) }, { meta: 'x'.repeat(500) }, 18),
          capPayload({ blob: 'x'.repeat(1000) }, { meta: 'x'.repeat(500) }, 17),
          capPayload({ blob: 'x'.repeat(1000) }, { meta: 'x'.repeat(500) }, 2),
          capPayload({ blob: 'x'.repeat(1000) }, { meta: 'x'.repeat(500) }, 0),
        ],
        fetchPage: [
          await fetchPageWithinBudget(
            async () => ({ page: { offset: 0, limit: 10, hasMore: false }, data: rowsOf(3, 10) }),
            10,
            JSON.stringify,
            8000,
          ),
          await fetchPageWithinBudget(
            async (limit) => ({
              page: {
                offset: 0,
                limit,
                total: 20,
                hasMore: limit < 20,
                nextCursor: `cur:${limit}`,
              },
              nextCursor: `cur:${limit}`,
              data: rowsOf(20, 1000).slice(0, limit),
            }),
            20,
            JSON.stringify,
            8000,
          ),
          await fetchPageWithinBudget(
            async (limit) => ({
              page: { offset: 5, limit, total: 20, hasMore: true, nextCursor: `cur:${limit}` },
              nextCursor: `cur:${limit}`,
              data: rowsOf(20, 1000).slice(0, limit),
            }),
            20,
            JSON.stringify,
            8000,
            't',
            { maxRefetches: 0 },
          ),
          await fetchPageWithinBudget(
            async (limit) => ({
              page: { limit, total: 20, hasMore: true, nextCursor: `cur:${limit}` },
              nextCursor: `cur:${limit}`,
              data: rowsOf(20, 1000).slice(0, limit),
            }),
            20,
            JSON.stringify,
            8000,
            't',
            { maxRefetches: 0 },
          ),
          await fetchPageWithinBudget(
            async () => ({ data: rowsOf(1, 20_000) }),
            20,
            JSON.stringify,
            8000,
          ),
        ],
        isHeaderSafe: [
          '',
          'abc-123',
          'a\tb',
          'latin-\u00ff',
          'bad\ncr',
          'bad\r',
          'bad\x1f',
          'bad\x7f',
          'emoji-\u{1F680}',
          'uni-\u0100',
        ].map(isHeaderSafe),
        redactSecret: [
          redactSecret('no secret here', 'pk_123'),
          redactSecret('leak pk_123 and pk_123', 'pk_123'),
          redactSecret('empty secret', ''),
          redactSecret('undef secret', undefined),
          redactSecret('dollar $& $$ secret', '$&'),
        ],
      };
      expect(sha256(guardrailsOut)).toBe(BASELINE_GOLDEN_DIGESTS.guardrails);
    } finally {
      errSpy.mockRestore();
    }
  });

  it('matches the unmodified baseline digest for tool-shared.ts', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    let deep: Record<string, unknown> = { leaf: 'ok' };
    for (let i = 0; i < 35; i += 1) deep = { next: deep };
    const sparse: unknown[] = [];
    sparse[3] = 'ok';
    const oversizedAttached = Object.assign(rowsOf(120, 300), {
      meta: { source: 'archive', count: 120 },
    });
    const evPageFit = Object.assign([makeEvent('e1', 2, 10)], {
      page: { offset: 0, limit: 10, hasMore: false },
    }) as unknown as PageOf<UnifiedEvent>;
    const evPageDrop = Object.assign(
      Array.from({ length: 12 }, (_, i) => makeEvent(`e${i}`, 4, 1500)),
      { page: { offset: 9995, limit: 12, hasMore: true, nextCursor: 'nc1' }, nextCursor: 'nc1' },
    ) as unknown as PageOf<UnifiedEvent>;
    const evPageCap = Object.assign([makeEvent('big', 60, 1200)], {
      page: { offset: 0, limit: 1, hasMore: false },
    }) as unknown as PageOf<UnifiedEvent>;

    const toolSharedOut = {
      findUnsafe: [
        findUnsafeToolArg(null),
        findUnsafeToolArg(undefined),
        findUnsafeToolArg('plain'),
        findUnsafeToolArg('ok \u{1F680}'),
        findUnsafeToolArg(
          { venue: 'polymarket', query: 'fed', limit: 20 },
          { allowedTopLevelKeys: new Set(['venue', 'query', 'limit']) },
        ),
        findUnsafeToolArg(
          { venue: 'polymarket', bad: 'x\0y' },
          { allowedTopLevelKeys: new Set(['venue']) },
        ),
        findUnsafeToolArg({ venue: 'x\uD800\0y' }, { allowedTopLevelKeys: new Set(['venue']) }),
        findUnsafeToolArg({ venue: 'x\uD800y' }, { allowedTopLevelKeys: new Set(['venue']) }),
        findUnsafeToolArg({ venue: 'x\uDC00y' }, { allowedTopLevelKeys: new Set(['venue']) }),
        findUnsafeToolArg({ arr: sparse }),
        findUnsafeToolArg(cyclic),
        findUnsafeToolArg(deep),
        findUnsafeToolArg({ big: 'a'.repeat(65_537) }),
        findUnsafeToolArg(
          { order: { ['k\0v']: 'ok' } },
          { allowedTopLevelKeys: new Set(['order']) },
        ),
      ],
      capCompleteSet: [
        capCompleteSet([{ id: 1 }], {}, 'hint'),
        capCompleteSet(oversizedAttached, {}, 'hint'),
        capCompleteSet([{ id: 'huge', pad: 'x'.repeat(60_000) }], {}, 'hint'),
      ],
      eventsPayload: [
        eventsPayload(evPageFit, 0),
        eventsPayload(makeEvent('s1', 2, 10)),
        eventsPayload(evPageDrop, 9995, true, { cursor: 'c0', maxOffset: 10000 }),
        eventsPayload(evPageDrop, 9995, false, { maxOffset: 10000 }),
        eventsPayload(evPageCap, 0),
      ],
      csvList: [undefined, '', '   ', ' , , ', 'a', ' a , b , , c ', 'a,', ',a'].map(csvList),
      validators: [
        capture(() => requireNonBlank('ok', 'f')),
        capture(() => requireNonBlank(' \u00A0 ', 'f')),
        capture(() => requirePathSegment('seg-1', 'id')),
        capture(() => requirePathSegment('a/b', 'id')),
        capture(() => requirePathSegment('a/b', 'id', { forbidSlash: true })),
        capture(() => requirePathSegment('..', 'id')),
        capture(() => requirePathSegment(' . ', 'id')),
        capture(() => requirePathSegment('bad\nid', 'id')),
        capture(() => requirePositiveDecimalString('10.5', 'amt')),
        capture(() => requirePositiveDecimalString('   ', 'amt')),
        capture(() => requirePositiveDecimalString('0', 'amt')),
        capture(() => requirePositiveDecimalString('-1', 'amt')),
        capture(() => requireNonNegativeDecimalString('0', 'slip')),
        capture(() => requireNonNegativeDecimalString('0.5', 'slip')),
        capture(() => requireNonNegativeDecimalString('-0.1', 'slip')),
        capture(() => requirePositiveBaseUnitString('00100', 'fromAmount')),
        capture(() => requirePositiveBaseUnitString('0', 'fromAmount')),
        capture(() => requirePositiveBaseUnitString('   ', 'fromAmount')),
        capture(() => requireAnchor('t', { a: undefined, b: 'ok' })),
        capture(() => requireAnchor('t', { a: '  ', b: '\u00A0' })),
        capture(() => rejectUnsupported('t', 'k', 'other', { a: undefined, b: undefined })),
        capture(() => rejectUnsupported('t', 'k', 'other', { a: 1, b: undefined })),
        capture(() => rejectUnsupported('t', 'k', 'other', { a: 1, b: 2 })),
        capInput([1, 2, 3], 'items', 5),
        capInput([1, 2, 3, 4, 5], 'items', 3),
      ],
    };
    expect(sha256(toolSharedOut)).toBe(BASELINE_GOLDEN_DIGESTS.toolShared);
  });

  it('matches the unmodified baseline digest for exec-client.ts', async () => {
    const execCalls: Array<Record<string, unknown>> = [];
    const mockExecFetch: typeof fetch = async (url, init) => {
      execCalls.push({
        url: String(url),
        method: init?.method,
        headers: init?.headers,
        body: init?.body,
      });
      if (String(url).includes('/orders/submit')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: { executionId: 'ex-1', venue: 'polymarket', status: 'acked' },
          }),
          { status: 200 },
        );
      }
      if (String(url).includes('/orders/fail')) {
        return new Response(
          JSON.stringify({
            success: false,
            error: {
              code: 'SPEND_CAP',
              message: 'hit cap pk_secret',
              retryable: false,
              requestId: 'req-pk_secret',
              hint: 'lower size',
            },
          }),
          { status: 402 },
        );
      }
      return new Response(
        JSON.stringify({ success: true, data: [{ ok: true }], nextCursor: 'cur-2' }),
        { status: 200 },
      );
    };
    const execClient = createHttpExecClient({
      baseUrl: 'http://exec.internal:8080/',
      apiKey: 'pk_secret',
      userAgent: 'test-ua/1',
      fetch: mockExecFetch,
    });
    const execOut = {
      validateUrl: [
        'http://exec.internal:8080',
        'https://exec.predictefy.com',
        'http://[::ffff:10.0.0.5]:8080',
        'http://[fec0::1]/',
        'http://[fd00:ec2::253]/',
        'not-a-url',
        'ftp://exec.internal',
        'https://u:p@exec.internal',
        'http://exec.internal?x=1',
        'http://169.254.169.254/',
        'http://169.254.1.2/',
        'http://metadata.google.internal./',
        'http://[fe80::1]/',
        'http://[fd00:ec2::254]/',
        'http://[::ffff:169.254.169.254]/',
        'http://[64:ff9b::a9fe:1]/',
        'http://[2002:a9fe:1::1]/',
      ].map((u) => [u, capture(() => validateExecBaseUrl(u))]),
      validateAllow: [
        capture(() => validateExecBaseUrl('http://exec.internal:8080', new Set(['exec.internal']))),
        capture(() => validateExecBaseUrl('http://exec.internal:8080', new Set(['Exec.Internal']))),
        capture(() => validateExecBaseUrl('http://[::1]:8080', new Set(['[::1]']))),
        capture(() => validateExecBaseUrl('http://[::2]:8080', new Set(['::1']))),
      ],
      requireExecId: [
        'ex-1',
        'ex/1',
        '',
        '  ',
        '\u00A0',
        ' ex-1 ',
        '\u00A0ex-1',
        '.',
        '..',
        'a\nb',
        'a\uD800b',
      ].map((v) => capture(() => requireExecutionId(v))),
      clientOps: [
        await captureAsync(() => execClient.listVenues()),
        await captureAsync(() =>
          execClient.build({ venue: 'polymarket', idempotencyKey: 'k-1', body: { a: 1 } }),
        ),
        await captureAsync(() =>
          execClient.submit({
            venue: 'polymarket',
            idempotencyKey: 'k-2',
            body: { executionId: 'ex-1' },
          }),
        ),
        await captureAsync(() =>
          execClient.cancel({
            venue: 'polymarket',
            executionId: 'ex/1',
            idempotencyKey: 'k-3',
            body: {},
          }),
        ),
        await captureAsync(() =>
          execClient.modify({
            venue: 'polymarket',
            executionId: 'ex-1',
            idempotencyKey: 'k-4',
            body: { price: 0.5 },
          }),
        ),
        await captureAsync(() =>
          execClient.refresh({ venue: 'polymarket', executionId: 'ex-1', body: {} }),
        ),
        await captureAsync(() =>
          execClient.refresh({
            venue: 'polymarket',
            executionId: 'ex-1',
            idempotencyKey: 'k-5',
            body: {},
          }),
        ),
        await captureAsync(() => execClient.getOrder({ venue: 'polymarket', executionId: 'fail' })),
        await captureAsync(() =>
          execClient.listOrders({
            venue: 'polymarket',
            status: 'open',
            cursor: 'c1',
            limit: 25,
          }),
        ),
        await captureAsync(() => execClient.listTrades({ venue: 'polymarket' })),
        await captureAsync(() => execClient.listPositions({ venue: 'polymarket' })),
        await captureAsync(() =>
          execClient.listPositions({ venue: 'polymarket', credentials: { owner: '0x1' } }),
        ),
        await captureAsync(() => execClient.getBalance({ venue: 'polymarket' })),
        await captureAsync(() =>
          execClient.getBalance({ venue: 'polymarket', credentials: { owner: '0x1' } }),
        ),
        await captureAsync(() =>
          execClient.build({ venue: 'bad/venue', idempotencyKey: 'k', body: {} }),
        ),
        await captureAsync(() =>
          execClient.build({ venue: 'polymarket', idempotencyKey: 'bad\nkey', body: {} }),
        ),
        await captureAsync(() => execClient.listOrders({ venue: 'polymarket', limit: 0 })),
      ],
      execCalls,
    };
    expect(sha256(execOut)).toBe(BASELINE_GOLDEN_DIGESTS.execClient);
  });

  it('matches the unmodified baseline digest for server.ts and all 77 MCP tool schemas', async () => {
    const server = createMcpServer({
      enableTrade: false,
      apiKey: 'pk_srv_secret',
      fetch: async (url) => {
        const u = String(url);
        if (u.includes('/v1/traders/polymarket/leaderboard')) {
          return new Response(JSON.stringify({ success: true, data: [{ rank: 1, addr: '0x1' }] }), {
            status: 200,
          });
        }
        return new Response(
          JSON.stringify({
            success: true,
            data: [
              {
                marketId: 'm1',
                sourceExchange: 'polymarket',
                title: 'Fed',
                outcomes: [{ label: 'Yes', price: 0.4, priceChange24h: 0.1 }],
              },
            ],
            page: { total: 1, hasMore: false },
          }),
          { status: 200 },
        );
      },
    });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'digest', version: '0.0.0' });
    await Promise.all([server.connect(sT), client.connect(cT)]);
    try {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(BASELINE_GOLDEN_DIGESTS.toolCount);
      const listVenuesRes = await client.callTool({ name: 'list_venues', arguments: {} });
      const lbRes = await client.callTool({
        name: 'get_leaderboard',
        arguments: { venue: 'polymarket', by: 'score', limit: 5 },
      });
      const walkRes = await client.callTool({
        name: 'search_markets',
        arguments: {
          venue: 'polymarket',
          categories: 'macro,rates',
          price: { outcome: 'no', min: 0.1 },
        },
      });
      const walkText = (walkRes.content as Array<{ text: string }>)[0]!.text;
      const walkParsed = JSON.parse(walkText) as {
        meta: { localFilter: { elapsedMs: number } };
      };
      walkParsed.meta.localFilter.elapsedMs = 0;

      const serverOut = {
        redactUrl: [
          redactUrlCredentials('plain error without url'),
          redactUrlCredentials('err https://alice:pw@host.internal:8443/p'),
          redactUrlCredentials('err https://host.internal/p no creds'),
        ],
        startupErr: formatStartupError(new Error('fail pk_s1 https://u:p@h/x'), {
          PREDICTEFY_API_KEY: 'pk_s1',
        }),
        optsEnv: [
          optionsFromEnv({
            PREDICTEFY_API_KEY: 'k',
            MCP_ENABLE_TRADE: 'false',
            MCP_EXEC_ALLOWED_HOSTS: ' A.COM , b.com , ',
            PREDICTEFY_VENUE_CRED_POLYMARKET_API_KEY: 'sec',
          }),
          optionsFromEnv({
            MCP_ENABLE_TRADE: 'true',
            PREDICTEFY_EVM_PRIVATE_KEY: ' 0xabc ',
            PREDICTEFY_VENUE_CRED_POLYMARKET_API_KEY: ' sec ',
          }),
          cliOptions(['--read-only'], { MCP_ENABLE_TRADE: 'false' }),
        ],
        toolCount: tools.length,
        toolsSchema: tools
          .map((t) => ({
            name: t.name,
            title: t.title,
            description: t.description,
            annotations: t.annotations,
            inputSchema: t.inputSchema,
          }))
          .sort((a, b) => a.name.localeCompare(b.name)),
        listVenues: listVenuesRes,
        lbRes,
        walkParsed,
      };
      expect(sha256(serverOut)).toBe(BASELINE_GOLDEN_DIGESTS.server);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});

describe('deterministic work-reduction proofs (no wall-clock thresholds)', () => {
  it('venues.ts: O(1) Set lookup, precomputed error list, and single regex on unit prices', () => {
    const hasOwnSpy = jest.spyOn(Object.prototype, 'hasOwnProperty');
    assertVenue('polymarket');
    assertVenue('kalshi');
    expect(hasOwnSpy).not.toHaveBeenCalled();

    const joinSpy = jest.spyOn(Array.prototype, 'join');
    const err = new UnknownVenueError('nope');
    expect(err.message).toContain('polymarket');
    expect(joinSpy).not.toHaveBeenCalled();

    const regexSpy = jest.spyOn(RegExp.prototype, 'test');
    assertOrderAmounts('polymarket', { price: '0.55', size: '10.25' });
    // 1 decimal test for price + 1 for size; unit-price regex is skipped when 0 < price < 1.
    expect(regexSpy).toHaveBeenCalledTimes(2);
  });

  it('guardrails.ts: skips Buffer.byteLength on length-bounded strings, single-pass array truncation, cached withheld serialize, and zero-split redactSecret', async () => {
    const byteLenSpy = jest.spyOn(Buffer, 'byteLength');
    expect(fitsByteBudget('small payload', MAX_RESPONSE_BYTES)).toBe(true);
    expect(fitsByteBudget('x'.repeat(MAX_RESPONSE_BYTES + 1), MAX_RESPONSE_BYTES)).toBe(false);
    expect(capPayload([{ id: 1, title: 'short' }])).toBe('{"data":[{"id":1,"title":"short"}]}');
    expect(byteLenSpy).not.toHaveBeenCalled();
    byteLenSpy.mockRestore();

    // Single-pass item serialization for oversized array: N (full) + kept + 1 (stopping row).
    let itemVisits = 0;
    const items = Array.from({ length: 200 }, (_, i) => ({
      toJSON() {
        itemVisits += 1;
        return { id: i, pad: 'x'.repeat(900) };
      },
    }));
    const capped = capPayload(items, {}, 12_000);
    const parsed = JSON.parse(capped) as { truncated: boolean; data: unknown[] };
    expect(parsed.truncated).toBe(true);
    expect(parsed.data.length).toBeGreaterThan(0);
    expect(parsed.data.length).toBeLessThan(20);
    // Binary search re-serialized O(N log N) > 400 items; linear prefix visits exactly 200 + kept + 1.
    expect(itemVisits).toBe(200 + parsed.data.length + 1);

    // fetchPageWithinBudget withheld fallback returns the cached serialized string without re-serializing.
    const serializedCounts: number[] = [];
    const countingSerialize = (result: PageResult): string => {
      serializedCounts.push(result.data.length);
      return JSON.stringify(result);
    };
    const out = await fetchPageWithinBudget(
      async () => ({
        page: { offset: 0, limit: 64, total: 64, hasMore: true, nextCursor: 'cur' },
        data: rowsOf(64, 500),
      }),
      64,
      countingSerialize,
      8_000,
      'test_tool',
      { maxRefetches: 0 },
    );
    const withheldLen = (JSON.parse(out) as { data: unknown[] }).data.length;
    // The winning withheld row count is serialized only once during binary search, never rebuilt afterward.
    const callsAtWinner = serializedCounts.filter((len) => len === withheldLen).length;
    expect(callsAtWinner).toBe(1);

    // redactSecret never allocates via String.prototype.split.
    const splitSpy = jest.spyOn(String.prototype, 'split');
    expect(redactSecret('clean message', 'pk_secret')).toBe('clean message');
    expect(redactSecret('oops pk_secret leaked', 'pk_secret')).toBe('oops [redacted] leaked');
    expect(splitSpy).not.toHaveBeenCalled();
  });

  it('tool-shared.ts: zero WeakSet on flat args, single-pass capCompleteSet, zero spread on fitting eventsPayload, and zero-split csvList', () => {
    const origWeakSet = globalThis.WeakSet;
    let weakSetAllocations = 0;
    class TrackingWeakSet<K extends WeakKey = WeakKey> extends origWeakSet<K> {
      constructor(values?: Iterable<K> | null) {
        super(values == null ? undefined : [...values]);
        weakSetAllocations += 1;
      }
    }
    globalThis.WeakSet = TrackingWeakSet;
    try {
      expect(
        findUnsafeToolArg(
          { venue: 'polymarket', query: 'fed', limit: 20, active: true },
          { allowedTopLevelKeys: new Set(['venue', 'query', 'limit', 'active']) },
        ),
      ).toBeNull();
      expect(weakSetAllocations).toBe(0);
    } finally {
      globalThis.WeakSet = origWeakSet;
    }

    // capCompleteSet single-pass item serialization count.
    let completeVisits = 0;
    const completeItems = Array.from({ length: 150 }, (_, i) => ({
      toJSON() {
        completeVisits += 1;
        return { id: i, pad: 'c'.repeat(900) };
      },
    }));
    const cappedSet = capCompleteSet(completeItems, {}, 'narrow');
    const parsedSet = JSON.parse(cappedSet) as { returned: number; truncated: boolean };
    expect(parsedSet.truncated).toBe(true);
    expect(completeVisits).toBe(150 + parsedSet.returned + 1);

    // eventsPayload does not spread-copy a fitting page.
    let iteratorCalls = 0;
    const fittingEvents = Object.assign([makeEvent('fit-1', 1, 10)], {
      page: { offset: 0, limit: 10, hasMore: false },
    });
    Object.defineProperty(fittingEvents, Symbol.iterator, {
      value() {
        iteratorCalls += 1;
        return Array.prototype[Symbol.iterator].call(this);
      },
    });
    eventsPayload(fittingEvents as unknown as PageOf<UnifiedEvent>, 0);
    expect(iteratorCalls).toBe(0);

    // csvList, requireAnchor, rejectUnsupported, and clean ASCII validators avoid extra allocations/trims.
    const splitSpy = jest.spyOn(String.prototype, 'split');
    const trimSpy = jest.spyOn(String.prototype, 'trim');
    const entriesSpy = jest.spyOn(Object, 'entries');
    const valuesSpy = jest.spyOn(Object, 'values');
    expect(csvList('alpha,beta,gamma')).toEqual(['alpha', 'beta', 'gamma']);
    expect(requirePathSegment('seg-123', 'id')).toBe('seg-123');
    expect(requirePositiveDecimalString('42.5', 'amount')).toBe('42.5');
    expect(requirePositiveBaseUnitString('1000', 'fromAmount')).toBe('1000');
    requireAnchor('t', { marketId: 'm-1', slug: undefined });
    rejectUnsupported('t', 'list', 'query', { searchProfile: undefined, topic: undefined });
    expect(splitSpy).not.toHaveBeenCalled();
    expect(trimSpy).not.toHaveBeenCalled();
    expect(entriesSpy).not.toHaveBeenCalled();
    expect(valuesSpy).not.toHaveBeenCalled();
  });

  it('exec-client.ts: zero-trim clean executionId, numeric IPv6 check, zero-entry empty query, and single-chunk decoder reuse', async () => {
    const trimSpy = jest.spyOn(String.prototype, 'trim');
    expect(requireExecutionId('ex-123')).toBe('ex-123');
    expect(trimSpy).not.toHaveBeenCalled();
    trimSpy.mockRestore();

    const toStringSpy = jest.spyOn(Number.prototype, 'toString');
    expect(validateExecBaseUrl('http://[::ffff:10.0.0.5]:8080', new Set(['::ffff:a00:5']))).toBe(
      'http://[::ffff:10.0.0.5]:8080',
    );
    expect(toStringSpy).not.toHaveBeenCalled();
    toStringSpy.mockRestore();

    const entriesSpy = jest.spyOn(Object, 'entries');
    const origDecoder = globalThis.TextDecoder;
    let decoderConstructs = 0;
    class TrackingDecoder extends origDecoder {
      constructor(label?: string, options?: { fatal?: boolean; ignoreBOM?: boolean }) {
        super(label, options);
        decoderConstructs += 1;
      }
    }
    globalThis.TextDecoder = TrackingDecoder;
    try {
      const client = createHttpExecClient({
        baseUrl: 'http://exec.internal:8080',
        apiKey: 'pk_exec',
        fetch: async () =>
          new Response(JSON.stringify({ success: true, data: [{ id: 't1' }] }), { status: 200 }),
      });
      await client.listTrades({ venue: 'polymarket' });
      expect(entriesSpy).not.toHaveBeenCalled();
      expect(decoderConstructs).toBe(0);
    } finally {
      globalThis.TextDecoder = origDecoder;
    }
  });

  it('server.ts: pre-serialized list_venues, fast-path redactUrlCredentials, single CSV split across multi-page walks', async () => {
    const replaceSpy = jest.spyOn(String.prototype, 'replace');
    expect(redactUrlCredentials('BAD_REQUEST: missing marketId')).toBe(
      'BAD_REQUEST: missing marketId',
    );
    expect(replaceSpy).not.toHaveBeenCalled();
    replaceSpy.mockRestore();

    // list_venues reuses the pre-serialized payload without re-running capPayload/JSON.stringify on venues.
    const page1 = Array.from({ length: 2 }, (_, i) => ({
      marketId: `m-1-${i}`,
      sourceExchange: 'polymarket',
      title: `M1-${i}`,
      outcomes: [{ label: 'Yes', price: 0.9 }],
    }));
    const page2 = Array.from({ length: 2 }, (_, i) => ({
      marketId: `m-2-${i}`,
      sourceExchange: 'polymarket',
      title: `M2-${i}`,
      outcomes: [{ label: 'No', price: 0.5 }],
    }));
    rig = await connect([
      ok(page1, { page: { total: 4, hasMore: true } }),
      ok(page2, { page: { total: 4, hasMore: false } }),
    ]);

    const res1 = await callTool(rig.client, 'list_venues');
    const res2 = await callTool(rig.client, 'list_venues');
    expect(res1.isError).toBe(false);
    expect(res2.text).toBe(res1.text);
    expect(rig.calls).toHaveLength(0);

    // Multi-page local filter walk splits categories/tags once before the loop, not per page.
    const splitSpy = jest.spyOn(String.prototype, 'split');
    const walk = await callTool(rig.client, 'search_markets', {
      venue: 'polymarket',
      categories: 'macro,rates',
      tags: 'fed,cpi',
      price: { outcome: 'no', min: 0.4 },
    });
    expect(walk.isError).toBe(false);
    expect(rig.calls).toHaveLength(2);
    const csvSplits = splitSpy.mock.calls.filter(([sep]) => Object.is(sep, ','));
    // Exactly 2 splits total (1 for categories + 1 for tags) across 2 upstream pages.
    expect(csvSplits).toHaveLength(2);
  });
});

describe('boundary and fail-closed safety across all 5 modules', () => {
  it('rejects Unicode whitespace and blank/padded segments fail-closed', () => {
    for (const blank of ['', '   ', '\t\n', '\u00A0', '\u2003', '\uFEFF']) {
      expect(() => requireNonBlank(blank, 'field')).toThrow(/non-blank/);
      expect(() => requirePathSegment(blank, 'id')).toThrow(/non-blank/);
      expect(() => requirePositiveDecimalString(blank, 'amount')).toThrow(/non-blank/);
      expect(() => requirePositiveBaseUnitString(blank, 'fromAmount')).toThrow(/non-blank/);
      expect(() => requireExecutionId(blank)).toThrow(ExecHttpError);
      expect(() => requireAnchor('tool', { a: blank, b: undefined })).toThrow(/needs one of/);
    }
    expect(() => requireExecutionId('\u00A0ex-1')).toThrow(/whitespace-padded/);
    expect(() => requireExecutionId('ex-1\u2003')).toThrow(/whitespace-padded/);
    expect(() => requireExecutionId('ex-\uD800')).toThrow(/valid Unicode text/);
    expect(() => requireExecutionId('ex-\uDC00')).toThrow(/valid Unicode text/);
    expect(() => requireExecutionId('ex\x7fid')).toThrow(/single path segment/);
  });

  it('preserves multi-chunk UTF-8 decoding and recovers cleanly after invalid UTF-8 bytes', async () => {
    const encoder = new TextEncoder();
    const multiChunk = new ReadableStream<Uint8Array>({
      start(controller) {
        const bytes = encoder.encode(
          JSON.stringify({ success: true, data: { msg: 'rocket \u{1F680} ok' } }),
        );
        // Split directly in the middle of the 4-byte UTF-8 emoji sequence.
        const emojiStart = bytes.indexOf(0xf0);
        controller.enqueue(bytes.subarray(0, emojiStart + 2));
        controller.enqueue(bytes.subarray(emojiStart + 2));
        controller.close();
      },
    });
    const invalidUtf8 = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([0xff, 0xfe, 0xfd]));
        controller.close();
      },
    });
    const queue = [
      new Response(invalidUtf8, { status: 200 }),
      new Response(multiChunk, { status: 200 }),
    ];
    const client = createHttpExecClient({
      baseUrl: 'http://exec.internal:8080',
      fetch: async () => queue.shift()!,
    });
    // First call hits invalid UTF-8 and fails closed.
    await expect(client.listVenues()).rejects.toMatchObject({ code: 'EXEC_INVALID_RESPONSE' });
    // Second call with split multibyte UTF-8 still decodes bit-exact without poisoned decoder state.
    await expect(client.listVenues()).resolves.toEqual({ msg: 'rocket \u{1F680} ok' });
  });

  it('preserves secret/URL redaction, C1 control char refusal, and guardrail caps end-to-end', async () => {
    const apiKey = 'pk_test_boundary_key_999';
    rig = await connect(
      [apiError(500, 'UPSTREAM', `failed ${apiKey} https://svc:secret-pass@db.internal:5432/path`)],
      { apiKey },
    );

    // C1 control character (U+0085 NEL) in traderPathId must fail closed before fetching.
    const c1Res = await callTool(rig.client, 'get_wallet_profile', {
      venue: 'polymarket',
      address: '0xabc\u0085def',
    });
    expect(c1Res.isError).toBe(true);
    expect(c1Res.text).toContain('INVALID_PATH_SEGMENT');
    expect(rig.calls).toHaveLength(0);

    // Upstream error redacts both API key and embedded URL credentials.
    const errRes = await callTool(rig.client, 'get_market', {
      venue: 'polymarket',
      marketId: 'm-1',
    });
    expect(errRes.isError).toBe(true);
    expect(errRes.text).not.toContain(apiKey);
    expect(errRes.text).not.toContain('secret-pass');
    expect(errRes.text).toContain('db.internal');

    // Guardrail argument checks still refuse lone surrogates, NUL bytes, and oversized strings.
    const badSurrogate = await callTool(rig.client, 'search_markets', {
      venue: 'polymarket',
      query: 'bad\uD800pair',
    });
    expect(badSurrogate.isError).toBe(true);
    expect(badSurrogate.text).toMatch(/surrogate/i);

    const nulAndSurrogate = findUnsafeToolArg({ a: '\uD800\0' });
    expect(nulAndSurrogate).toMatch(/NUL/i);
  });
});
