// trade-tools.test.ts — the guardrailed trade-tool surface proven at the MCP boundary. The
// execution HTTP client is FAKED (no real network); every guardrail is asserted: the tools
// register only with an explicit trading opt-in, dry-run
// is the default, a read-scoped key can't submit (server 403 surfaced), spend-cap errors surface,
// the idempotency key is passed through, prepare returns an UNSIGNED artifact (never a
// signature), and submit demands the client-signed artifact. Zero network for the exec seam;
// reads use the injected fetch fake.
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { DEFAULT_BASE_URL } from '@predictefy/sdk';
import { connect, callTool, ok, parseUrl, type Rig } from './helpers.js';
import { DEFAULT_EXEC_BASE_URL } from '../src/server.js';
import { ExecHttpError, type ExecCallInput, type ExecClient } from '../src/exec-client.js';

interface ExecCall {
  method: ExecVerb;
  input: unknown;
}

/** Every verb the MCP's exec seam exposes (an ALLOWLIST, never a generic relay). */
type ExecVerb =
  | 'build'
  | 'submit'
  | 'cancel'
  | 'modify'
  | 'refresh'
  | 'listVenues'
  | 'getOrder'
  | 'listOrders'
  | 'listTrades'
  | 'listPositions'
  | 'getBalance';

/** A built ExecutionDTO the fake build returns (unsigned + executionId — NO signature). */
const BUILT_DTO = {
  executionId: '11111111-1111-1111-1111-111111111111',
  venue: 'polymarket',
  intent: 'order',
  status: 'built',
  unsigned: { kind: 'unsigned-order', order: { maker: '0xabc' }, structHash: '0xdeadbeef' },
  submittedArtifact: null,
  venueRef: null,
  notionalUsd: 40,
  feeEstimate: { bps: 200 },
  error: null,
};

/** A fake execution-service client that records calls + lets a test override each verb. */
function fakeExec(
  overrides: {
    build?: (input: ExecCallInput) => Promise<unknown>;
    submit?: (input: ExecCallInput) => Promise<unknown>;
    getOrder?: () => Promise<unknown>;
  } = {},
): { client: ExecClient; calls: ExecCall[] } {
  const calls: ExecCall[] = [];
  /** Record the verb + input, then answer with a shaped stub (never a real network call). */
  const record = <T>(method: ExecVerb, input: unknown, result: T): T => {
    calls.push({ method, input });
    return result;
  };
  const client: ExecClient = {
    build: async (input) => {
      calls.push({ method: 'build', input });
      if (overrides.build) return overrides.build(input);
      return { ...BUILT_DTO, venue: input.venue };
    },
    submit: async (input) => {
      calls.push({ method: 'submit', input });
      if (overrides.submit) return overrides.submit(input);
      const body = input.body as Record<string, unknown>;
      return {
        ...BUILT_DTO,
        venue: input.venue,
        status: 'submitted',
        submittedArtifact: { order: BUILT_DTO.unsigned.order, signature: body.signature },
        venueRef: 'poly-order-1',
        fills: [],
      };
    },
    // cancel/modify return a BUILT (unsigned) intent — never a completed action.
    cancel: async (input) =>
      record('cancel', input, { ...BUILT_DTO, venue: input.venue, intent: 'cancel' }),
    modify: async (input) =>
      record('modify', input, { ...BUILT_DTO, venue: input.venue, intent: 'modify' }),
    refresh: async (input) =>
      record('refresh', input, { ...BUILT_DTO, venue: input.venue, status: 'submitted' }),
    listVenues: async () =>
      record('listVenues', undefined, [
        { venue: 'polymarket', build: true, submit: true, cancel: true, modify: false },
      ]),
    getOrder: async (input) =>
      record(
        'getOrder',
        input,
        overrides.getOrder ? await overrides.getOrder() : { ...BUILT_DTO, venue: input.venue },
      ),
    listOrders: async (query) =>
      record('listOrders', query, { data: [{ ...BUILT_DTO }], nextCursor: 'next:order' }),
    listTrades: async (query) => record('listTrades', query, { data: [{ tradeId: 'fill-1' }] }),
    listPositions: async (query) =>
      record('listPositions', query, { data: [{ outcomeId: 'oc-yes', size: 10 }] }),
    getBalance: async (query) => record('getBalance', query, { usdc: '100.00' }),
  };
  return { client, calls };
}

// The complete GATED surface: the original split (quote/prepare/submit), the exec lifecycle
// verbs, the trade-adjacent funding builder, and the funding reads that hand back signable
// artifacts. MCP_ENABLE_TRADE=false hides all of them.
//
// Pinned as an EXACT SET (not an `exec_` prefix filter) so a future gated tool that does not
// carry the prefix — prepare_funding and get_funding_artifacts already do not — cannot silently
// land on the ungated surface. server.test.ts pins the ungated set from the other direction.
const TRADE_TOOLS = [
  'exec_cancel',
  'exec_modify',
  'exec_orders',
  'exec_prepare',
  'exec_quote',
  'exec_refresh',
  'exec_submit',
  'exec_venues',
  'get_funding_artifacts',
  'prepare_funding',
];

/** The armed set minus the ungated set — i.e. exactly what MCP_ENABLE_TRADE adds. */
async function gatedToolNames(rig: Rig, ungated: Set<string>): Promise<string[]> {
  const { tools } = await rig.client.listTools();
  return tools
    .map((t) => t.name)
    .filter((n) => !ungated.has(n))
    .sort();
}

let rig: Rig | undefined;
const originalTradeEnv = process.env.MCP_ENABLE_TRADE;
beforeEach(() => {
  delete process.env.MCP_ENABLE_TRADE;
});
afterEach(async () => {
  await rig?.close();
  rig = undefined;
  if (originalTradeEnv === undefined) delete process.env.MCP_ENABLE_TRADE;
  else process.env.MCP_ENABLE_TRADE = originalTradeEnv;
});

describe('trade tools are OFF by default and require an explicit opt-in', () => {
  it('keeps only the read surface with no options and no trade environment variable', async () => {
    // Capture the ungated surface first, then diff — an exact set, never a name-prefix filter.
    const off = await connect([], { enableTrade: false });
    const ungated = new Set((await off.client.listTools()).tools.map((t) => t.name));
    await off.close();

    rig = await connect(); // no enableTrade, no execBaseUrl — the shipped default surface
    expect(await gatedToolNames(rig, ungated)).toEqual([]);
    expect((await rig.client.listTools()).tools.map((tool) => tool.name).sort()).toEqual(
      [...ungated].sort(),
    );
  });

  it.each([
    { value: 'true', enabled: true },
    { value: '1', enabled: true },
    { value: 'false', enabled: false },
    { value: '0', enabled: false },
    { value: 'TRUE', enabled: false },
    { value: '', enabled: false },
  ])(
    'registers trade tools only for an explicit true/1 env value ($value)',
    async ({ value, enabled }) => {
      const off = await connect([], { enableTrade: false });
      const readNames = (await off.client.listTools()).tools.map((tool) => tool.name).sort();
      await off.close();
      process.env.MCP_ENABLE_TRADE = value;
      rig = await connect();
      const names = (await rig.client.listTools()).tools.map((tool) => tool.name).sort();
      expect(names).toEqual(enabled ? [...readNames, ...TRADE_TOOLS].sort() : readNames);
    },
  );

  it('does not register any trade tool when explicitly disabled', async () => {
    rig = await connect([], { enableTrade: false });
    const { tools } = await rig.client.listTools();
    const names = tools.map((t) => t.name);
    for (const t of TRADE_TOOLS) expect(names).not.toContain(t);
  });

  it('arms and disarms the non-prefixed collateral tools with the rest of the surface', async () => {
    // Neither name starts with exec_, which is precisely why the pin above is an exact set.
    const collateral = ['prepare_funding', 'get_funding_artifacts'];
    rig = await connect([], { enableTrade: false });
    const offNames = (await rig.client.listTools()).tools.map((t) => t.name);
    for (const name of collateral) expect(offNames).not.toContain(name);
    await rig.close();

    const { client } = fakeExec();
    rig = await connect([], { enableTrade: true, execClient: client });
    const onNames = (await rig.client.listTools()).tools.map((t) => t.name);
    for (const name of collateral) expect(onNames).toContain(name);
  });

  it('calling a trade tool while disabled is refused (tool not registered)', async () => {
    rig = await connect([], { enableTrade: false });
    const { text, isError } = await callTool(rig.client, 'exec_submit', { venue: 'polymarket' });
    expect(isError).toBe(true);
    expect(text).toContain('not found');
  });

  it('registers exactly the gated trade surface when armed', async () => {
    const off = await connect([], { enableTrade: false });
    const ungated = new Set((await off.client.listTools()).tools.map((t) => t.name));
    await off.close();

    const { client } = fakeExec();
    rig = await connect([], { enableTrade: true, execClient: client });
    expect(await gatedToolNames(rig, ungated)).toEqual(TRADE_TOOLS);
  });
});

describe('exec base URL validation — fail-closed at server construction', () => {
  it('refuses to boot when armed with a malformed MCP_EXEC_BASE_URL', async () => {
    await expect(connect([], { enableTrade: true, execBaseUrl: 'not a url' })).rejects.toThrow(
      /not a valid URL/,
    );
  });

  it('refuses to boot when armed with the cloud-metadata / link-local endpoint', async () => {
    await expect(
      connect([], { enableTrade: true, execBaseUrl: 'http://169.254.169.254' }),
    ).rejects.toThrow(/link-local \/ cloud-metadata/);
  });

  it('refuses to boot when armed with an IPv6-mapped metadata address', async () => {
    await expect(
      connect([], { enableTrade: true, execBaseUrl: 'http://[::ffff:169.254.169.254]/' }),
    ).rejects.toThrow(/link-local \/ cloud-metadata/);
    await expect(
      connect([], { enableTrade: true, execBaseUrl: 'http://[::ffff:a9fe:a9fe]/' }),
    ).rejects.toThrow(/link-local \/ cloud-metadata/);
  });

  it('boots + registers the trade tools for a normal internal http URL', async () => {
    const off = await connect([], { enableTrade: false });
    const ungated = new Set((await off.client.listTools()).tools.map((t) => t.name));
    await off.close();

    rig = await connect([], { enableTrade: true, execBaseUrl: 'http://exec.internal:8080' });
    expect(await gatedToolNames(rig, ungated)).toEqual(TRADE_TOOLS);
  });
});

describe('tool annotations reflect the split (read / prepare / destructive submit)', () => {
  it('quote is read-only, prepare is not read-only, submit is destructive', async () => {
    const { client } = fakeExec();
    rig = await connect([], { enableTrade: true, execClient: client });
    const { tools } = await rig.client.listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(byName.exec_quote!.annotations?.readOnlyHint).toBe(true);
    expect(byName.exec_prepare!.annotations?.readOnlyHint).toBe(false);
    expect(byName.exec_prepare!.annotations?.destructiveHint).toBe(false);
    expect(byName.exec_submit!.annotations?.destructiveHint).toBe(true);
  });
});

describe('exec_quote — pure read preview (no exec-service call, no state)', () => {
  it('previews VWAP price + notional from the live book, never touching the exec service', async () => {
    const { client, calls } = fakeExec();
    // reads fetch fake: fetchOrderBook, then getExecutionPriceDetailed.
    rig = await connect(
      [
        ok({ bids: [{ price: 0.4, size: 100 }], asks: [{ price: 0.6, size: 100 }] }),
        ok({ price: 0.6, filledAmount: 50, fullyFilled: true }),
      ],
      { enableTrade: true, execClient: client },
    );
    const { json, isError } = await callTool(rig.client, 'exec_quote', {
      venue: 'polymarket',
      outcomeId: 'oc-yes',
      side: 'buy',
      size: 50,
    });
    expect(isError).toBe(false);
    const payload = json as {
      data: {
        executionPrice: number;
        notionalUsd: number;
        indicative: boolean;
        bookAsOf: string | null;
        bookCached: boolean;
        bookSynthetic: boolean;
      };
    };
    expect(payload.data.executionPrice).toBe(0.6);
    expect(payload.data.notionalUsd).toBeCloseTo(30); // 0.6 * 50
    expect(payload.data.indicative).toBe(true);
    expect(payload.data.bookAsOf).toBeNull();
    expect(payload.data.bookCached).toBe(false);
    expect(payload.data.bookSynthetic).toBe(false);
    // The exec service is NEVER called for a quote (pure read).
    expect(calls).toHaveLength(0);
    // Two reads calls (book + execution price), no more.
    expect(rig.calls).toHaveLength(2);
  });

  it('preserves live bookAsOf, bookCached:false, and bookProvenance on a fresh book', async () => {
    const { client } = fakeExec();
    const liveAsOf = '2026-12-21T03:10:00.000Z';
    rig = await connect(
      [
        ok({
          bids: [{ price: 0.4, size: 100 }],
          asks: [{ price: 0.6, size: 100 }],
          asOf: liveAsOf,
          provenance: { source: 'venue-rest' },
          sourceMetadata: { synthetic: false, cached: false },
        }),
        ok({ price: 0.6, filledAmount: 50, fullyFilled: true }),
      ],
      { enableTrade: true, execClient: client },
    );
    const { json, isError } = await callTool(rig.client, 'exec_quote', {
      venue: 'polymarket',
      outcomeId: 'oc-yes',
      side: 'buy',
      size: 50,
    });
    expect(isError).toBe(false);
    const payload = json as {
      note: string;
      data: {
        bookAsOf: string | null;
        bookCached: boolean;
        bookSynthetic: boolean;
        bookProvenance?: { source?: string };
      };
    };
    expect(payload.data.bookAsOf).toBe(liveAsOf);
    expect(payload.data.bookCached).toBe(false);
    expect(payload.data.bookSynthetic).toBe(false);
    expect(payload.data.bookProvenance).toEqual({ source: 'venue-rest' });
    expect(payload.note).toContain('live book depth');
  });

  it('surfaces bookAsOf and bookCached:true for cached and rate-limit fallback books', async () => {
    const { client } = fakeExec();
    const staleAsOf = '2026-12-21T03:09:05.000Z';
    for (const book of [
      {
        bids: [{ price: 0.4, size: 100 }],
        asks: [{ price: 0.6, size: 100 }],
        asOf: staleAsOf,
        provenance: { source: 'venue-rest' },
        sourceMetadata: { synthetic: false, cached: true },
      },
      {
        bids: [{ price: 0.4, size: 100 }],
        asks: [{ price: 0.6, size: 100 }],
        asOf: staleAsOf,
        cached: true,
        provenance: { source: 'venue-rest' },
      },
    ]) {
      rig = await connect([ok(book), ok({ price: 0.6, filledAmount: 50, fullyFilled: true })], {
        enableTrade: true,
        execClient: client,
      });
      const { json, isError } = await callTool(rig.client, 'exec_quote', {
        venue: 'polymarket',
        outcomeId: 'oc-yes',
        side: 'buy',
        size: 50,
      });
      expect(isError).toBe(false);
      const payload = json as {
        note: string;
        data: {
          bookAsOf: string | null;
          bookCached: boolean;
          bookSynthetic: boolean;
          bookProvenance?: { source?: string };
        };
      };
      expect(payload.data.bookAsOf).toBe(staleAsOf);
      expect(payload.data.bookCached).toBe(true);
      expect(payload.data.bookSynthetic).toBe(false);
      expect(payload.data.bookProvenance).toEqual({ source: 'venue-rest' });
      expect(payload.note).toContain('cached order book snapshot');
      await rig.close();
      rig = undefined;
    }
  });

  it('surfaces bookSynthetic:true and qualifies note for synthetic and cached+synthetic books', async () => {
    const { client } = fakeExec();
    const synthAsOf = '2026-12-21T03:11:00.000Z';
    for (const { book, expectCached, expectedSnippet } of [
      {
        book: {
          bids: [{ price: 0.4, size: 100 }],
          asks: [{ price: 0.6, size: 100 }],
          asOf: synthAsOf,
          provenance: { source: 'emulated' },
          sourceMetadata: { synthetic: true, cached: false },
        },
        expectCached: false,
        expectedSnippet: 'synthetic/indicative order book',
      },
      {
        book: {
          bids: [{ price: 0.4, size: 100 }],
          asks: [{ price: 0.6, size: 100 }],
          asOf: synthAsOf,
          provenance: { source: 'emulated' },
          sourceMetadata: { synthetic: true, cached: true },
        },
        expectCached: true,
        expectedSnippet: 'cached synthetic/indicative order book snapshot',
      },
      {
        book: {
          bids: [{ price: 0.4, size: 100 }],
          asks: [{ price: 0.6, size: 100 }],
          asOf: synthAsOf,
          synthetic: true,
        },
        expectCached: false,
        expectedSnippet: 'synthetic/indicative order book',
      },
    ]) {
      rig = await connect([ok(book), ok({ price: 0.6, filledAmount: 50, fullyFilled: true })], {
        enableTrade: true,
        execClient: client,
      });
      const { json, isError } = await callTool(rig.client, 'exec_quote', {
        venue: 'polymarket',
        outcomeId: 'oc-yes',
        side: 'buy',
        size: 50,
      });
      expect(isError).toBe(false);
      const payload = json as {
        note: string;
        data: {
          bookAsOf: string | null;
          bookCached: boolean;
          bookSynthetic: boolean;
        };
      };
      expect(payload.data.bookAsOf).toBe(synthAsOf);
      expect(payload.data.bookCached).toBe(expectCached);
      expect(payload.data.bookSynthetic).toBe(true);
      expect(payload.note).toContain(expectedSnippet);
      expect(payload.note).not.toContain('from live book depth');
      await rig.close();
      rig = undefined;
    }
  });

  it.each([
    { label: 'price > 1', quote: { price: 1.5, filledAmount: 25, fullyFilled: true } },
    { label: 'filledAmount > size', quote: { price: 0.6, filledAmount: 50, fullyFilled: true } },
    {
      label: 'fullyFilled:true with partial fill',
      quote: { price: 0.6, filledAmount: 10, fullyFilled: true },
    },
    {
      label: 'fullyFilled:false with full fill',
      quote: { price: 0.6, filledAmount: 25, fullyFilled: false },
    },
  ])('rejects inconsistent upstream quote ($label) fail-closed', async ({ quote }) => {
    const { client, calls } = fakeExec();
    rig = await connect(
      [ok({ bids: [{ price: 0.4, size: 100 }], asks: [{ price: 0.6, size: 100 }] }), ok(quote)],
      { enableTrade: true, execClient: client },
    );
    const { isError, text } = await callTool(rig.client, 'exec_quote', {
      venue: 'polymarket',
      outcomeId: 'oc-yes',
      side: 'buy',
      size: 25,
    });
    expect(isError).toBe(true);
    expect(text).toMatch(/exec_quote/);
    expect(calls).toHaveLength(0);
  });

  it('rejects a non-positive size before any upstream call', async () => {
    const { client, calls } = fakeExec();
    rig = await connect([], { enableTrade: true, execClient: client });
    const { isError } = await callTool(rig.client, 'exec_quote', {
      venue: 'polymarket',
      outcomeId: 'oc-yes',
      side: 'buy',
      size: 0,
    });
    expect(isError).toBe(true);
    expect(rig.calls).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });
});

describe('exec_prepare — builds an UNSIGNED order (server holds no key)', () => {
  it('returns the unsigned artifact + executionId and NEVER a signature', async () => {
    const { client, calls } = fakeExec();
    rig = await connect([], { enableTrade: true, execClient: client });
    const { json, isError } = await callTool(rig.client, 'exec_prepare', {
      venue: 'polymarket',
      idempotencyKey: 'idem-prep-1',
      order: { buildResult: { order: { maker: '0xabc' } } },
    });
    expect(isError).toBe(false);
    const payload = json as { instruction: string; data: Record<string, unknown> };
    expect(payload.data.unsigned).toBeDefined();
    expect(payload.data.executionId).toBe(BUILT_DTO.executionId);
    // A prepared order is UNSIGNED — the built artifact carries NO signature.
    expect(JSON.stringify(payload.data)).not.toContain('signature');
    expect(payload.data.submittedArtifact).toBeNull();
    expect(payload.instruction).toContain('Sign');
    // Idempotency key + venue-shaped body were forwarded to the BUILD endpoint.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe('build');
    expect((calls[0]!.input as ExecCallInput).idempotencyKey).toBe('idem-prep-1');
  });

  it('surfaces a SPEND_CAP_EXCEEDED error from the exec service (never swallowed)', async () => {
    const { client } = fakeExec({
      build: async () => {
        throw new ExecHttpError({
          code: 'SPEND_CAP_EXCEEDED',
          message: 'order exceeds a configured spend cap',
          status: 402,
          retryable: false,
          requestId: 'exec-tool-request-id',
        });
      },
    });
    rig = await connect([], { enableTrade: true, execClient: client });
    const { text, isError } = await callTool(rig.client, 'exec_prepare', {
      venue: 'polymarket',
      idempotencyKey: 'idem-cap',
      order: {},
    });
    expect(isError).toBe(true);
    expect(text).toContain('SPEND_CAP_EXCEEDED');
    expect(text).toContain('requestId: exec-tool-request-id');
  });

  it('with no exec base URL configured, prepare targets the canonical ISOLATED exec origin', async () => {
    // The tools are on by default, so an unset MCP_EXEC_BASE_URL must resolve to the canonical
    // execution origin rather than registering three tools that can only answer "not configured".
    // Hard rule 7: that origin is SEPARATE from the reads API — asserted, not assumed.
    rig = await connect([ok(BUILT_DTO)], { enableTrade: true });
    await callTool(rig.client, 'exec_prepare', {
      venue: 'polymarket',
      idempotencyKey: 'idem-x',
      order: {},
    });
    const call = rig.calls.at(-1)!;
    expect(parseUrl(call.url).origin).toBe(DEFAULT_EXEC_BASE_URL);
    expect(DEFAULT_EXEC_BASE_URL).not.toBe(DEFAULT_BASE_URL);
  });

  it.each([
    'https://staging.example.com',
    'http://localhost:3000',
    `${DEFAULT_BASE_URL}.evil.test`,
    'https://data.predictefy.com/staging',
    'https://data.predictefy.com:8443',
  ])('never sends the key to hosted execution from the custom reads origin %s', async (baseUrl) => {
    rig = await connect([], { enableTrade: true, baseUrl });
    const order = { venue: 'polymarket', executionId: 'ex-1', idempotencyKey: 'k' };
    for (const [name, args] of [
      ['exec_venues', {}],
      ['exec_orders', { venue: 'polymarket', kind: 'list' }],
      ['exec_prepare', { venue: 'polymarket', idempotencyKey: 'k', order: {} }],
      ['exec_submit', { ...order, signature: '0xsig', confirm: true }],
      ['exec_refresh', order],
      ['exec_cancel', order],
      ['exec_modify', { ...order, order: {} }],
    ] as const) {
      const { text, isError } = await callTool(rig.client, name, args);
      expect(isError).toBe(true);
      expect(text).toContain('MCP_EXEC_BASE_URL');
    }
    expect(rig.calls).toHaveLength(0);
  });

  // These origins are unsafe for the key itself, so the server never starts and nothing is sent.
  it.each([
    'http://data.predictefy.com',
    'https://user:pass@data.predictefy.com',
    'https://data.predictefy.com/?env=staging',
    'https://data.predictefy.com/#staging',
    'not a url',
  ])('refuses to start with trading on for the unsafe reads origin %s', async (baseUrl) => {
    await expect(connect([], { enableTrade: true, baseUrl })).rejects.toThrow(
      /^PREDICTEFY_API_URL /,
    );
  });

  it('uses an explicit execution origin beside a custom reads origin', async () => {
    rig = await connect([ok(BUILT_DTO)], {
      enableTrade: true,
      baseUrl: 'https://staging.example.com',
      execBaseUrl: 'https://exec.staging.example.com',
    });
    await callTool(rig.client, 'exec_prepare', {
      venue: 'polymarket',
      idempotencyKey: 'k',
      order: {},
    });
    expect(rig.calls.map((call) => parseUrl(call.url).origin)).toEqual([
      'https://exec.staging.example.com',
    ]);
  });

  it.each([`${DEFAULT_BASE_URL}/`, 'https://DATA.predictefy.com:443/'])(
    'keeps the hosted default for the equivalent hosted reads address %s',
    async (baseUrl) => {
      rig = await connect([ok([])], { enableTrade: true, baseUrl });
      await callTool(rig.client, 'exec_venues');
      expect(parseUrl(rig.calls[0]!.url).origin).toBe(DEFAULT_EXEC_BASE_URL);
    },
  );
});

describe('exec_submit — DRY-RUN default, trade scope, no one-shot spend', () => {
  it('DRY RUN by default: submits NOTHING without confirm:true', async () => {
    const { client, calls } = fakeExec();
    rig = await connect([], { enableTrade: true, execClient: client });
    const { json, isError } = await callTool(rig.client, 'exec_submit', {
      venue: 'polymarket',
      idempotencyKey: 'idem-sub-1',
      executionId: BUILT_DTO.executionId,
      signature: '0xsig',
      owner: '0xabc',
    });
    expect(isError).toBe(false);
    const payload = json as { data: { dryRun: boolean; willSubmit: boolean } };
    expect(payload.data.dryRun).toBe(true);
    expect(payload.data.willSubmit).toBe(false);
    // The exec SUBMIT endpoint was NEVER called.
    expect(calls).toHaveLength(0);
  });

  it('submits only on confirm:true — forwarding the signed artifact + idempotency key', async () => {
    const { client, calls } = fakeExec();
    const venueCredentialEnv = { PREDICTEFY_VENUE_CRED_POLYMARKET_API_KEY: 'clob-key' };
    rig = await connect([], { enableTrade: true, execClient: client, venueCredentialEnv });
    const { json, isError } = await callTool(rig.client, 'exec_submit', {
      venue: 'polymarket',
      idempotencyKey: 'idem-sub-2',
      executionId: BUILT_DTO.executionId,
      signature: '0xsig',
      owner: '0xabc',
      confirm: true,
    });
    expect(isError).toBe(false);
    const payload = json as { submitted: boolean; data: { status: string; venueRef: string } };
    expect(payload.submitted).toBe(true);
    expect(payload.data.status).toBe('submitted');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe('submit');
    const submitInput = calls[0]!.input as ExecCallInput;
    const body = submitInput.body as Record<string, unknown>;
    expect(submitInput.idempotencyKey).toBe('idem-sub-2');
    expect(body.executionId).toBe(BUILT_DTO.executionId);
    expect(body.signature).toBe('0xsig');
    expect(body.owner).toBe('0xabc');
    expect(body.apiKey).toBe('clob-key'); // configured venue creds forwarded to the relay
  });

  it('records a signed Predict.fun cancel and tells the client to broadcast it', async () => {
    const data = {
      venue: 'predictfun',
      executionId: 'cancel-1',
      venueRef: '0xabc',
      status: 'signed',
      error:
        'signed + verified; on-chain broadcast is client-side (BSC receipt observation is a D8 follow-up)',
    };
    rig = await connect([ok(data)], { enableTrade: true });
    const { json, isError } = await callTool(rig.client, 'exec_submit', {
      venue: data.venue,
      executionId: data.executionId,
      idempotencyKey: 'cancel-key',
      signature: '0xsig',
      confirm: true,
    });
    expect(isError).toBe(false);
    expect(json).toMatchObject({
      submitted: false,
      recorded: true,
      instruction: expect.stringMatching(/client must broadcast/i),
      data,
    });
    expect(rig.calls).toHaveLength(1);
  });

  it('shows reconciliation references in the MCP error for uncertain submissions', async () => {
    const data = {
      venue: 'polymarket',
      executionId: 'exec-31',
      venueRef: 'order-42',
      status: 'submitted',
      error: 'confirmation was not observed',
    };
    rig = await connect([ok(data)], { enableTrade: true });
    const { text, isError } = await callTool(rig.client, 'exec_submit', {
      venue: data.venue,
      executionId: data.executionId,
      idempotencyKey: 'order-key',
      signature: '0xsig',
      confirm: true,
    });
    expect(isError).toBe(true);
    expect(text).toContain(data.executionId);
    expect(text).toContain(data.venueRef);
    expect(text).toContain(data.error);
  });

  it('requires the client-signed artifact — a missing signature is rejected before any call', async () => {
    const { client, calls } = fakeExec();
    rig = await connect([], { enableTrade: true, execClient: client });
    const { text, isError } = await callTool(rig.client, 'exec_submit', {
      venue: 'polymarket',
      idempotencyKey: 'idem-nosig',
      executionId: BUILT_DTO.executionId,
      signature: '   ',
      confirm: true,
    });
    expect(isError).toBe(true);
    expect(text).toContain('signature is required');
    expect(calls).toHaveLength(0); // nothing relayed
  });

  it('a read-scoped key cannot submit — the server 403 SCOPE_MISSING is surfaced', async () => {
    const { client } = fakeExec({
      submit: async () => {
        throw new ExecHttpError({
          code: 'SCOPE_MISSING',
          message: 'API key is missing the required scope for this route',
          status: 403,
          retryable: false,
        });
      },
    });
    rig = await connect([], { enableTrade: true, execClient: client });
    const { text, isError } = await callTool(rig.client, 'exec_submit', {
      venue: 'polymarket',
      idempotencyKey: 'idem-scope',
      executionId: BUILT_DTO.executionId,
      signature: '0xsig',
      confirm: true,
    });
    expect(isError).toBe(true);
    expect(text).toContain('SCOPE_MISSING');
  });

  it('rejects an unknown venue before any exec call', async () => {
    const { client, calls } = fakeExec();
    rig = await connect([], { enableTrade: true, execClient: client });
    const { text, isError } = await callTool(rig.client, 'exec_submit', {
      venue: 'kalshi-demo',
      idempotencyKey: 'idem-badvenue',
      executionId: BUILT_DTO.executionId,
      signature: '0xsig',
      confirm: true,
    });
    expect(isError).toBe(true);
    expect(text).toContain('Valid venues');
    expect(calls).toHaveLength(0);
  });
});

// ── EXEC LIFECYCLE ── the rest of the execution surface. cancel/modify BUILD unsigned intents
// and stop there; account reads use GET or credentialed POST on the isolated exec origin.

describe('exec lifecycle reads', () => {
  it('exec_venues lists the armed venues', async () => {
    const { client, calls } = fakeExec();
    rig = await connect([], { enableTrade: true, execClient: client });
    const { json, isError } = await callTool(rig.client, 'exec_venues');
    expect(isError).toBe(false);
    expect(calls.map((c) => c.method)).toEqual(['listVenues']);
    expect((json as { data: Array<{ venue: string }> }).data[0]!.venue).toBe('polymarket');
  });

  it('exec_venues description does not claim the trade scope is required', async () => {
    const { client } = fakeExec();
    rig = await connect([], { enableTrade: true, execClient: client });
    const tool = (await rig.client.listTools()).tools.find((t) => t.name === 'exec_venues');
    expect(tool?.description).toContain('works with a `read` or `trade` API key');
    expect(tool?.description).not.toMatch(/requires an API key with the `trade` scope/i);
  });

  it('exec_orders kind=order fetches one execution by id', async () => {
    const { client, calls } = fakeExec();
    rig = await connect([], { enableTrade: true, execClient: client });
    const { json, isError } = await callTool(rig.client, 'exec_orders', {
      venue: 'polymarket',
      kind: 'order',
      executionId: BUILT_DTO.executionId,
    });
    expect(isError).toBe(false);
    expect(calls[0]!.method).toBe('getOrder');
    expect(calls[0]!.input).toEqual({
      venue: 'polymarket',
      executionId: BUILT_DTO.executionId,
    });
    expect((json as { data: { executionId: string } }).data.executionId).toBe(
      BUILT_DTO.executionId,
    );
  });

  it('exec_orders kind=list defaults to open and clamps the limit AT THE SEAM', async () => {
    const { client, calls } = fakeExec();
    rig = await connect([], { enableTrade: true, execClient: client });
    const { json } = await callTool(rig.client, 'exec_orders', {
      venue: 'polymarket',
      kind: 'list',
      limit: 9_999,
      cursor: 'cursor:o',
    });
    expect(calls[0]!.method).toBe('listOrders');
    expect(calls[0]!.input).toEqual({
      venue: 'polymarket',
      status: 'open',
      cursor: 'cursor:o',
      limit: 100,
    });
    expect((json as { nextCursor: string }).nextCursor).toBe('next:order');
  });

  it.each([
    ['trades', 'listTrades'],
    ['positions', 'listPositions'],
    ['balance', 'getBalance'],
  ])('exec_orders kind=%s maps to the %s verb', async (kind, verb) => {
    const { client, calls } = fakeExec();
    rig = await connect([], { enableTrade: true, execClient: client });
    const { isError } = await callTool(rig.client, 'exec_orders', { venue: 'polymarket', kind });
    expect(isError).toBe(false);
    expect(calls[0]!.method).toBe(verb);
  });

  it('exec_orders kind=order without an executionId never reaches the exec service', async () => {
    const { client, calls } = fakeExec();
    rig = await connect([], { enableTrade: true, execClient: client });
    const { text, isError } = await callTool(rig.client, 'exec_orders', {
      venue: 'polymarket',
      kind: 'order',
    });
    expect(isError).toBe(true);
    expect(text).toContain('executionId');
    expect(calls).toHaveLength(0);
  });

  it('exec_orders is annotated read-only; the build/refresh verbs are not', async () => {
    const { client } = fakeExec();
    rig = await connect([], { enableTrade: true, execClient: client });
    const byName = new Map((await rig.client.listTools()).tools.map((t) => [t.name, t]));
    expect(byName.get('exec_orders')?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get('exec_venues')?.annotations?.readOnlyHint).toBe(true);
    for (const name of ['exec_cancel', 'exec_modify', 'exec_refresh', 'prepare_funding']) {
      expect(byName.get(name)?.annotations?.readOnlyHint).toBe(false);
      // Building an unsigned intent destroys nothing — only a confirmed submit can.
      expect(byName.get(name)?.annotations?.destructiveHint).toBe(false);
    }
  });
});

describe('exec_cancel / exec_modify build UNSIGNED intents (hard rule 7)', () => {
  it('exec_cancel returns the unsigned artifact and tells the caller to sign it', async () => {
    const { client, calls } = fakeExec();
    rig = await connect([], { enableTrade: true, execClient: client });
    const { json, text, isError } = await callTool(rig.client, 'exec_cancel', {
      venue: 'polymarket',
      executionId: BUILT_DTO.executionId,
      idempotencyKey: 'idem-cancel',
    });
    expect(isError).toBe(false);
    expect(calls[0]!.method).toBe('cancel');
    expect(calls[0]!.input).toMatchObject({
      venue: 'polymarket',
      executionId: BUILT_DTO.executionId,
      idempotencyKey: 'idem-cancel',
    });
    const payload = json as { data: { unsigned: unknown; intent: string }; instruction: string };
    expect(payload.data.intent).toBe('cancel');
    expect(payload.data.unsigned).toBeDefined();
    expect(JSON.stringify(payload.data)).not.toContain('signature');
    expect(text).toContain('NOTHING has been cancelled yet');
  });

  it('exec_modify returns an unsigned modify artifact and forwards the venue body', async () => {
    const { client, calls } = fakeExec();
    rig = await connect([], { enableTrade: true, execClient: client });
    const { json, text } = await callTool(rig.client, 'exec_modify', {
      venue: 'hyperliquid',
      executionId: BUILT_DTO.executionId,
      idempotencyKey: 'idem-modify',
      order: { price: '0.55', size: '10' },
    });
    expect(calls[0]!.method).toBe('modify');
    expect((calls[0]!.input as { body: unknown }).body).toEqual({ price: '0.55', size: '10' });
    expect((json as { data: { intent: string } }).data.intent).toBe('modify');
    expect(text).toContain('NOTHING has changed yet');
  });

  it.each(['exec_cancel', 'exec_modify', 'exec_refresh'])(
    '%s refuses a blank idempotency key before any exec call',
    async (name) => {
      const { client, calls } = fakeExec();
      rig = await connect([], { enableTrade: true, execClient: client });
      const { text, isError } = await callTool(rig.client, name, {
        venue: 'polymarket',
        executionId: BUILT_DTO.executionId,
        idempotencyKey: '   ',
        order: {},
      });
      expect(isError).toBe(true);
      expect(text).toContain('idempotencyKey');
      expect(calls).toHaveLength(0);
    },
  );
});

describe('exec_refresh', () => {
  it('preserves the venue observation in the tool result', async () => {
    const observation = { status: 'unknown', reason: 'absent from open orders' };
    rig = await connect([ok({ ...BUILT_DTO, observation })], { enableTrade: true });
    const { json, isError } = await callTool(rig.client, 'exec_refresh', {
      venue: 'pred',
      executionId: BUILT_DTO.executionId,
      idempotencyKey: 'refresh-observation',
      owner: '0xowner',
    });
    expect(isError).toBe(false);
    expect(json).toMatchObject({ data: { observation } });
  });

  it('needs no idempotency key, and forwards one when supplied', async () => {
    rig = await connect([ok(BUILT_DTO), ok(BUILT_DTO)], { enableTrade: true });
    const args = { venue: 'polymarket', executionId: BUILT_DTO.executionId };
    expect((await callTool(rig.client, 'exec_refresh', args)).isError).toBe(false);
    await callTool(rig.client, 'exec_refresh', { ...args, idempotencyKey: 'idem-refresh' });
    expect(rig.calls[0]!.headers).not.toHaveProperty('idempotency-key');
    expect(rig.calls[1]!.headers['idempotency-key']).toBe('idem-refresh');
    const tool = (await rig.client.listTools()).tools.find(({ name }) => name === 'exec_refresh');
    expect(tool?.inputSchema.required).toEqual(['venue', 'executionId']);
  });
});

describe('prepare_funding builds UNSIGNED collateral steps', () => {
  it('kind=steps POSTs to the venue funding-steps route and never signs', async () => {
    const { client } = fakeExec();
    rig = await connect([ok({ steps: [{ to: '0xusdc', data: '0x095ea7b3' }] })], {
      enableTrade: true,
      execClient: client,
    });
    const { json, text, isError } = await callTool(rig.client, 'prepare_funding', {
      kind: 'steps',
      venue: 'polymarket',
      amount: '250',
      exchange: 'ctf',
      sourceAsset: 'pusd',
    });
    expect(isError).toBe(false);
    const call = rig.calls[0]!;
    expect(parseUrl(call.url).path).toBe('/v1/funding/polymarket/steps');
    expect(call.method).toBe('POST');
    expect(JSON.parse(call.body!)).toMatchObject({ amount: '250', exchange: 'ctf' });
    expect((json as { data: { steps: unknown[] } }).data.steps).toHaveLength(1);
    expect(text).toContain('UNSIGNED');
  });

  it('kind=bridge-session opens a session and explains the payment branch', async () => {
    const { client } = fakeExec();
    rig = await connect([ok({ sessionId: 's-1', paymentAction: 'signAndSendTransaction' })], {
      enableTrade: true,
      execClient: client,
    });
    const { text } = await callTool(rig.client, 'prepare_funding', {
      kind: 'bridge-session',
      fromChain: '1',
      fromToken: '0xusdc',
      fromAmount: '250000000',
      fromAddress: '0xowner',
      toVenue: 'hyperliquid',
      paymentCurrency: 'eip155:1/erc20:0xusdc',
    });
    const call = rig.calls[0]!;
    expect(parseUrl(call.url).path).toBe('/v1/bridge/session');
    expect(call.method).toBe('POST');
    expect(text).toContain('paymentAction');
  });

  it('kind=bridge-payment reports the caller-broadcast hash', async () => {
    const { client } = fakeExec();
    rig = await connect([ok({ tracked: true })], { enableTrade: true, execClient: client });
    await callTool(rig.client, 'prepare_funding', {
      kind: 'bridge-payment',
      sessionId: 's/1',
      paymentTransactionHash: '0xhash',
    });
    const call = rig.calls[0]!;
    expect(parseUrl(call.url).path).toBe('/v1/bridge/session/s%2F1/payment');
    expect(JSON.parse(call.body!)).toEqual({ paymentTransactionHash: '0xhash' });
  });

  it('rejects an unknown funding venue before any upstream call', async () => {
    const { client } = fakeExec();
    rig = await connect([], { enableTrade: true, execClient: client });
    const { text, isError } = await callTool(rig.client, 'prepare_funding', {
      kind: 'steps',
      venue: 'metaculus',
      amount: '1',
    });
    expect(isError).toBe(true);
    expect(text).toContain('Valid venues');
    expect(rig.calls).toHaveLength(0);
  });
});

describe('get_funding_artifacts is GATED because it returns signable objects', () => {
  it('kind=transfer-plan returns the caller-signed legs with a sign-it-yourself instruction', async () => {
    const { client } = fakeExec();
    rig = await connect([ok({ legs: [{ kind: 'withdraw' }], bridgeAmount: '249' })], {
      enableTrade: true,
      execClient: client,
    });
    const { json, text, isError } = await callTool(rig.client, 'get_funding_artifacts', {
      kind: 'transfer-plan',
      fromVenue: 'hyperliquid',
      toVenue: 'polymarket',
      amount: '250',
      owner: '0xowner',
    });
    expect(isError).toBe(false);
    const { path, params } = parseUrl(rig.calls[0]!.url);
    expect(path).toBe('/v1/funding/transfer-plan');
    expect(params.get('fromVenue')).toBe('hyperliquid');
    expect(params.get('owner')).toBe('0xowner');
    expect((json as { data: { legs: unknown[] } }).data.legs).toHaveLength(1);
    expect(text).toContain('UNSIGNED');
  });

  it('kind=bridge-quote and kind=bridge-session read their routes', async () => {
    const { client } = fakeExec();
    rig = await connect([ok({ paymentOptions: [] }), ok({ sessionId: 's-1' })], {
      enableTrade: true,
      execClient: client,
    });
    await callTool(rig.client, 'get_funding_artifacts', {
      kind: 'bridge-quote',
      fromChain: '1',
      fromToken: '0xusdc',
      fromAmount: '250000000',
      fromAddress: '0xowner',
    });
    expect(parseUrl(rig.calls[0]!.url).path).toBe('/v1/bridge/quote');

    await callTool(rig.client, 'get_funding_artifacts', {
      kind: 'bridge-session',
      sessionId: 's/1',
    });
    expect(parseUrl(rig.calls[1]!.url).path).toBe('/v1/bridge/session/s%2F1');
  });

  it('is annotated read-only — the GATE, not the annotation, keeps it off a disarmed server', async () => {
    const { client } = fakeExec();
    rig = await connect([], { enableTrade: true, execClient: client });
    const tool = (await rig.client.listTools()).tools.find(
      (t) => t.name === 'get_funding_artifacts',
    )!;
    expect(tool.annotations?.readOnlyHint).toBe(true);
  });

  it('a disarmed server cannot reach any signable funding artifact at all', async () => {
    rig = await connect([], { enableTrade: false });
    const { text, isError } = await callTool(rig.client, 'get_funding_artifacts', {
      kind: 'transfer-plan',
    });
    expect(isError).toBe(true);
    expect(text).toContain('not found');
    expect(rig.calls).toHaveLength(0);
  });

  it('rejects a missing required field before any upstream call', async () => {
    const { client } = fakeExec();
    rig = await connect([], { enableTrade: true, execClient: client });
    const { text, isError } = await callTool(rig.client, 'get_funding_artifacts', {
      kind: 'transfer-plan',
      fromVenue: 'hyperliquid',
    });
    expect(isError).toBe(true);
    expect(text).toContain('toVenue');
    expect(rig.calls).toHaveLength(0);
  });
});

describe('exec_orders refuses paging on the kinds that cannot page', () => {
  it.each(['positions', 'balance', 'order'])(
    'kind=%s THROWS on limit/cursor instead of dropping them',
    async (kind) => {
      const { client, calls } = fakeExec();
      rig = await connect([], { enableTrade: true, execClient: client });
      const { text, isError } = await callTool(rig.client, 'exec_orders', {
        venue: 'polymarket',
        kind,
        executionId: BUILT_DTO.executionId,
        limit: 10,
        cursor: 'c1',
      });
      expect(isError).toBe(true);
      expect(text).toMatch(/limit|cursor/);
      expect(text).toContain('list');
      expect(calls).toHaveLength(0);
    },
  );

  it('kind=positions still works without paging args, and sends none', async () => {
    const { client, calls } = fakeExec();
    rig = await connect([], { enableTrade: true, execClient: client });
    const { isError } = await callTool(rig.client, 'exec_orders', {
      venue: 'polymarket',
      kind: 'positions',
    });
    expect(isError).toBe(false);
    expect(calls[0]!.method).toBe('listPositions');
    expect(calls[0]!.input).toEqual({ venue: 'polymarket' });
  });
});

describe('Predict.fun dual-protocol (LEGACY + PREDICT) execution parity', () => {
  const PREDICT_EXCHANGE = '0x00000000009b45227835cf7dFfe6385d4EE937CC';
  const PREDICT_JWT = 'eyJhbGciOiJIUzI1NiJ9.predict-session.sig12345';
  const PREDICT_DTO = {
    executionId: '22222222-2222-2222-2222-222222222222',
    venue: 'predictfun',
    intent: 'order',
    status: 'built',
    unsigned: {
      venue: 'predictfun',
      protocol: 'PREDICT',
      buildVersion: 2,
      marketId: 12345,
      exchangeAddress: PREDICT_EXCHANGE,
      timeInForce: 'GTD',
      isPostOnly: true,
      selfTradePrevention: 'CANCEL_MAKER',
      price: '400000000000000000',
      order: {
        salt: '123456',
        maker: '0x70997970c51812dc3a010c7d01b50e0d17dc79c8',
        positionId: '987654321098765432109876543210',
        makerAmount: '4000000000000000000',
        takerAmount: '10000000000000000000',
        side: 0,
        expiration: 1_800_000_000,
        builder: `0x${'00'.repeat(32)}`,
      },
      structHash: `0x${'ab'.repeat(32)}`,
    },
    submittedArtifact: null,
    venueRef: null,
    notionalUsd: 4.08,
    feeEstimate: {
      fee: 0.04,
      verified: true,
      basis: 'predict-curve',
      requiredCollateral: '4080000000000000000',
      maxFee: '80000000000000000',
      makerFeeBps: 0,
      takerFeeBps: 200,
    },
    error: null,
  };

  it('preserves PREDICT protocol fields, positionId, and feeEstimate while keeping localSignerAvailable false', async () => {
    const { client, calls } = fakeExec({
      build: async () => PREDICT_DTO,
    });
    rig = await connect([], {
      enableTrade: true,
      execClient: client,
      evmPrivateKey: '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
      venueCredentialEnv: { PREDICTEFY_VENUE_CRED_PREDICTFUN_AUTH_TOKEN: PREDICT_JWT },
    });
    const order = {
      outcome: 12345,
      outcomeSide: 'YES',
      isBuy: true,
      price: 0.4,
      size: 10,
      owner: '0x70997970c51812dc3a010c7d01b50e0d17dc79c8',
      isPostOnly: true,
      selfTradePrevention: 'CANCEL_MAKER',
    };
    const { json, isError } = await callTool(rig.client, 'exec_prepare', {
      venue: 'predictfun',
      idempotencyKey: 'pf-predict-1',
      order,
    });
    expect(isError).toBe(false);
    expect(calls[0]!.input).toMatchObject({ venue: 'predictfun', body: order });
    expect(json).toMatchObject({
      localSignerAvailable: false,
      data: {
        unsigned: {
          protocol: 'PREDICT',
          exchangeAddress: PREDICT_EXCHANGE,
          order: { positionId: '987654321098765432109876543210' },
        },
        feeEstimate: { basis: 'predict-curve', takerFeeBps: 200 },
      },
    });
  });

  it('forwards PREDICTEFY_VENUE_CRED_PREDICTFUN_AUTH_TOKEN on submit and redacts it from output', async () => {
    const { client, calls } = fakeExec({
      submit: async (input) => ({
        ...PREDICT_DTO,
        status: 'acked',
        venueRef: '99999999999999999999',
        echo: (input.body as Record<string, unknown>).authToken,
      }),
    });
    rig = await connect([], {
      enableTrade: true,
      execClient: client,
      venueCredentialEnv: { PREDICTEFY_VENUE_CRED_PREDICTFUN_AUTH_TOKEN: PREDICT_JWT },
    });
    const { json, text, isError } = await callTool(rig.client, 'exec_submit', {
      venue: 'predictfun',
      idempotencyKey: 'pf-submit-1',
      executionId: PREDICT_DTO.executionId,
      signature: `0x${'11'.repeat(65)}`,
      owner: '0x70997970c51812dc3a010c7d01b50e0d17dc79c8',
      confirm: true,
    });
    expect(isError).toBe(false);
    expect((calls[0]!.input as ExecCallInput).body).toMatchObject({
      authToken: PREDICT_JWT,
      executionId: PREDICT_DTO.executionId,
    });
    expect(json).toMatchObject({ submitted: true, data: { venueRef: '99999999999999999999' } });
    expect(text).not.toContain(PREDICT_JWT);
  });

  it('refuses authToken or raw wei prices in exec_prepare order arguments fail-closed', async () => {
    const { client, calls } = fakeExec();
    rig = await connect([], { enableTrade: true, execClient: client });
    const withToken = await callTool(rig.client, 'exec_prepare', {
      venue: 'predictfun',
      idempotencyKey: 'pf-bad-cred',
      order: {
        outcome: 12345,
        outcomeSide: 'YES',
        isBuy: true,
        price: 0.4,
        size: 10,
        authToken: PREDICT_JWT,
      },
    });
    expect(withToken.isError).toBe(true);
    expect(withToken.text).toContain('PREDICTEFY_VENUE_CRED_<VENUE>_<FIELD>');
    expect(withToken.text).not.toContain(PREDICT_JWT);

    for (const badPrice of ['400000000000000000', '1.000000000000000001', 0, -0.5]) {
      const badOrder = await callTool(rig.client, 'exec_prepare', {
        venue: 'predictfun',
        idempotencyKey: 'pf-bad-price',
        order: { outcome: 12345, outcomeSide: 'YES', isBuy: true, price: badPrice, size: 10 },
      });
      expect(badOrder.isError).toBe(true);
    }
    expect(calls).toHaveLength(0);
  });

  it('handles concurrent interleaved LEGACY and PREDICT exec_prepare calls cleanly', async () => {
    const { client } = fakeExec({
      build: async (input) => {
        const body = input.body as { outcome?: number };
        const isPredict = body.outcome === 12345;
        await new Promise((resolve) => setTimeout(resolve, isPredict ? 5 : 15));
        return isPredict
          ? PREDICT_DTO
          : {
              ...PREDICT_DTO,
              executionId: '33333333-3333-3333-3333-333333333333',
              unsigned: {
                venue: 'predictfun',
                order: { tokenId: '111', side: '0', feeRateBps: '200' },
              },
            };
      },
    });
    rig = await connect([], { enableTrade: true, execClient: client });
    const [legacyRes, predictRes] = await Promise.all([
      callTool(rig.client, 'exec_prepare', {
        venue: 'predictfun',
        idempotencyKey: 'pf-legacy-concurrent',
        order: { outcome: 999, outcomeSide: 'YES', isBuy: true, price: 0.4, size: 10 },
      }),
      callTool(rig.client, 'exec_prepare', {
        venue: 'predictfun',
        idempotencyKey: 'pf-predict-concurrent',
        order: { outcome: 12345, outcomeSide: 'YES', isBuy: true, price: 0.4, size: 10 },
      }),
    ]);
    expect(legacyRes.isError).toBe(false);
    expect(predictRes.isError).toBe(false);
    expect(legacyRes.json).toMatchObject({
      data: {
        executionId: '33333333-3333-3333-3333-333333333333',
        unsigned: { order: { tokenId: '111' } },
      },
    });
    expect(predictRes.json).toMatchObject({
      data: {
        executionId: PREDICT_DTO.executionId,
        unsigned: { protocol: 'PREDICT', exchangeAddress: PREDICT_EXCHANGE },
      },
    });
  });
});

describe('exec_submit relays what carries no separate signature', () => {
  const KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
  const executionId = '33333333-3333-3333-3333-333333333333';
  const cancel = {
    executionId,
    venue: 'predictfun',
    intent: 'cancel',
    status: 'built',
    unsigned: { venue: 'predictfun', intent: 'cancel', protocol: 'PREDICT', orderId: '99' },
  };
  const args = { venue: 'predictfun', idempotencyKey: 'pf-cancel', executionId, owner: '0xabc' };

  it.each([undefined, KEY])(
    'relays a stored cancel that has nothing to sign (local key: %s)',
    async (evmPrivateKey) => {
      const { client, calls } = fakeExec({ getOrder: async () => cancel });
      rig = await connect([], {
        enableTrade: true,
        execClient: client,
        ...(evmPrivateKey ? { evmPrivateKey } : {}),
        venueCredentialEnv: { PREDICTEFY_VENUE_CRED_PREDICTFUN_AUTH_TOKEN: 'jwt-for-cancel' },
      });
      const preview = await callTool(rig.client, 'exec_submit', args);
      expect(preview.json).toMatchObject({ data: { dryRun: true, signaturePresent: false } });
      expect(calls.map((call) => call.method)).toEqual(['getOrder']);

      const sent = await callTool(rig.client, 'exec_submit', { ...args, confirm: true });
      expect(sent.isError).toBe(false);
      expect(calls.at(-1)).toEqual({
        method: 'submit',
        input: {
          venue: 'predictfun',
          idempotencyKey: 'pf-cancel',
          body: { authToken: 'jwt-for-cancel', owner: '0xabc', executionId },
        },
      });
    },
  );

  it('relays a signed raw transaction without asking for a second signature', async () => {
    const { client, calls } = fakeExec();
    rig = await connect([], { enableTrade: true, execClient: client });
    const signed = { ...args, signedTransaction: '0x02f8', confirm: true };
    expect((await callTool(rig.client, 'exec_submit', signed)).isError).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.input).toMatchObject({
      body: { owner: '0xabc', executionId, signedTransaction: '0x02f8' },
    });
    expect((calls[0]!.input as { body: object }).body).not.toHaveProperty('signature');
  });

  it.each([
    ['an order', { ...cancel, intent: 'order' }],
    ['another execution', { ...cancel, executionId: 'other' }],
    ['another venue', { ...cancel, venue: 'xo' }],
    ['null', null],
    ['a malformed list', [cancel]],
  ])('never relays without a signature when the stored row is %s', async (_label, stored) => {
    const { client, calls } = fakeExec({ getOrder: async () => stored });
    rig = await connect([], { enableTrade: true, execClient: client });
    const res = await callTool(rig.client, 'exec_submit', { ...args, confirm: true });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('signature is required');
    expect(calls.map((call) => call.method)).toEqual(['getOrder']);
  });

  it('refuses a blank signedTransaction', async () => {
    const { client, calls } = fakeExec();
    rig = await connect([], { enableTrade: true, execClient: client });
    const blank = { ...args, signedTransaction: ' ', confirm: true };
    expect((await callTool(rig.client, 'exec_submit', blank)).text).toContain(
      'signature is required',
    );
    expect(calls.map((call) => call.method)).not.toContain('submit');
  });

  it('keeps concurrent cancel and order submits apart', async () => {
    const { client, calls } = fakeExec({ getOrder: async () => cancel });
    rig = await connect([], { enableTrade: true, execClient: client });
    const [first, second] = await Promise.all([
      callTool(rig.client, 'exec_submit', { ...args, confirm: true }),
      callTool(rig.client, 'exec_submit', {
        ...{ ...args, executionId: 'other', idempotencyKey: 'k-2', confirm: true },
      }),
    ]);
    expect(first.isError).toBe(false);
    expect(second.isError).toBe(true);
    expect(calls.filter((call) => call.method === 'submit')).toHaveLength(1);
  });
});
