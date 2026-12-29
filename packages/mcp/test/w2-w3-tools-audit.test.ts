// w2-w3-tools-audit.test.ts: targeted TDD regression suite for W2/W3 input-validation,
// secret/credential-redaction, order/money-safety, pagination, prototype-safety, and
// error-handling defects across the 9 audited MCP tool/server files.
import { afterEach, describe, expect, it } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { PageOf, UnifiedEvent } from '@predictefy/sdk';
import { MAX_RESPONSE_BYTES } from '../src/guardrails.js';
import { createMcpServer, formatStartupError, redactUrlCredentials } from '../src/server.js';
import {
  eventsPayload,
  findUnsafeToolArg,
  requireAnchor,
  requirePathSegment,
} from '../src/tool-shared.js';
import { assertOrderAmounts } from '../src/venues.js';
import { apiError, callTool, connect, jsonResponse, ok, type Rig } from './helpers.js';

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

async function expectLocalRefusal(
  name: string,
  args: Record<string, unknown>,
  options: Parameters<typeof connect>[1] = {},
): Promise<string> {
  rig = await connect([ok({})], options);
  const result = await callTool(rig.client, name, args);
  expect(rig.calls).toHaveLength(0);
  expect(result.isError).toBe(true);
  await rig.close();
  rig = undefined;
  return result.text;
}

describe('global tool argument hygiene (NUL bytes, lone UTF-16 surrogates, length bounds)', () => {
  it.each<[string, Record<string, unknown>]>([
    ['run_sql', { query: 'select 1\0; drop table x' }],
    ['search_markets', { query: 'election\0hidden' }],
    ['get_market', { venue: 'polymarket', marketId: 'mk\0-1' }],
    ['exec_prepare', { venue: 'polymarket', idempotencyKey: 'k1', order: { note: 'ok\0bad' } }],
    ['exec_prepare', { venue: 'polymarket', idempotencyKey: 'k1', order: { ['k\0v']: 1 } }],
  ])('%s rejects NUL-byte arguments before any upstream call', async (name, args) => {
    const text = await expectLocalRefusal(name, args, { enableTrade: name.startsWith('exec_') });
    expect(text).toMatch(/NUL/i);
  });

  it.each<[string, Record<string, unknown>]>([
    ['search_markets', { query: 'bad\uD800high' }],
    ['run_sql', { query: 'select \uDFFF' }],
    ['filter_catalog', { kind: 'markets', items: [{ title: 'x\uD800y' }], criteria: 'x' }],
    ['exec_prepare', { venue: 'polymarket', idempotencyKey: 'k1', order: { tag: '\uDC00' } }],
  ])('%s rejects lone UTF-16 surrogates before any upstream call', async (name, args) => {
    const text = await expectLocalRefusal(name, args, { enableTrade: name.startsWith('exec_') });
    expect(text).toMatch(/surrogate/i);
  });

  it('allows valid non-BMP UTF-16 surrogate pairs (emoji)', async () => {
    rig = await connect([ok([])]);
    const result = await callTool(rig.client, 'search_markets', {
      venue: 'polymarket',
      query: 'rocket \u{1F680}',
    });
    expect(result.isError).toBe(false);
    expect(rig.calls).toHaveLength(1);
  });

  it('rejects oversized string arguments before any upstream call', async () => {
    const text = await expectLocalRefusal('search_markets', {
      venue: 'polymarket',
      query: 'a'.repeat(70_000),
    });
    expect(text).toMatch(/length|maximum/i);
  });

  it('findUnsafeToolArg handles null, sparse arrays, cyclic refs, and deep nesting', () => {
    expect(findUnsafeToolArg(null)).toBeNull();
    expect(findUnsafeToolArg(undefined)).toBeNull();
    const sparse: unknown[] = [];
    sparse[3] = 'ok';
    expect(findUnsafeToolArg({ arr: sparse })).toBeNull();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(findUnsafeToolArg(cyclic)).toMatch(/cyclic/i);
    let deep: Record<string, unknown> = { leaf: 'ok' };
    for (let i = 0; i < 40; i += 1) deep = { next: deep };
    expect(findUnsafeToolArg(deep)).toMatch(/depth/i);
    expect(() => requirePathSegment('wh/1', 'id')).not.toThrow();
    expect(() => requirePathSegment('..', 'id')).toThrow(/path segment/i);
  });

  it('never leaks raw caller-controlled object keys in validation error messages', async () => {
    const direct = findUnsafeToolArg({ secret123: '\u0000' });
    expect(direct).toMatch(/NUL/i);
    expect(direct).not.toContain('secret123');

    const nested = findUnsafeToolArg({ order: { secret123: '\u0000' } });
    expect(nested).toMatch(/NUL/i);
    expect(nested).not.toContain('secret123');

    const badKey = findUnsafeToolArg({ order: { ['secretKey\u0000']: 'ok' } });
    expect(badKey).toMatch(/NUL/i);
    expect(badKey).not.toContain('secretKey');

    const toolText = await expectLocalRefusal(
      'exec_prepare',
      { venue: 'polymarket', idempotencyKey: 'k1', order: { secret123: '\u0000' } },
      { enableTrade: true },
    );
    expect(toolText).toMatch(/NUL/i);
    expect(toolText).not.toContain('secret123');
    expect(toolText).not.toContain('order.secret123');
  });

  it('rejects oversized arrays and wide objects before queuing children or building paths', () => {
    const millionZeros = new Array<number>(1_000_000).fill(0);
    const arrayErr = findUnsafeToolArg({ arr: millionZeros });
    expect(arrayErr).toMatch(/node count/i);

    const wideObject: Record<string, number> = {};
    for (let i = 0; i < 100_000; i += 1) wideObject[`k${i}`] = i;
    const objErr = findUnsafeToolArg(wideObject);
    expect(objErr).toMatch(/node count/i);

    const manyBatches = Array.from({ length: 50 }, () => new Array<number>(300).fill(0));
    expect(findUnsafeToolArg(manyBatches)).toMatch(/node count/i);

    expect(findUnsafeToolArg({ ok: new Array<number>(100).fill(0) })).toBeNull();
  });
});

describe('tool-shared: requireAnchor and eventsPayload boundary safety', () => {
  it('requireAnchor rejects blank and whitespace-only anchors', () => {
    expect(() => requireAnchor('compare_market_prices', { marketId: '', slug: undefined })).toThrow(
      /needs one of/,
    );
    expect(() => requireAnchor('compare_market_prices', { marketId: '   ', slug: '\t' })).toThrow(
      /needs one of/,
    );
  });

  it('compare_market_prices and get_matches (scope=related) refuse blank anchors locally', async () => {
    await expectLocalRefusal('compare_market_prices', { marketId: '   ' });
    await expectLocalRefusal('get_matches', { scope: 'related', slug: '   ' });
  });

  it('eventsPayload handles oversized events whose markets field is missing or non-array', () => {
    const malformed = [
      {
        id: 'ev-1',
        title: 'x'.repeat(60_000),
        sourceExchange: 'polymarket',
        markets: undefined,
      },
    ] as unknown as PageOf<UnifiedEvent>;
    expect(() => eventsPayload(malformed, 0)).toThrow(/exceed the response byte budget/);
  });
});

describe('sports-tools: prototype safety, response cap, and fixtureId traversal', () => {
  it.each(['toString', 'constructor', 'valueOf', 'hasOwnProperty'])(
    'withSportsHints ignores Object.prototype key %s',
    async (protoKey) => {
      rig = await connect([apiError(500, protoKey, 'upstream failure')]);
      const result = await callTool(rig.client, 'get_sports_screen');
      expect(result.isError).toBe(true);
      expect(result.text).toContain('upstream failure');
      expect(result.text).not.toContain('[native code]');
      expect(result.text).not.toContain('function ');
    },
  );

  it('get_sports_launches caps oversized responses within MAX_RESPONSE_BYTES', async () => {
    const hugeLaunches = {
      generatedAt: '2026-11-06T19:00:00.000Z',
      disclosureVersion: '3',
      sports: Array.from({ length: 80 }, (_, i) => ({
        sport: `sport-${i}`,
        launchStatus: 'preview',
        notes: 'x'.repeat(1500),
      })),
    };
    rig = await connect([ok(hugeLaunches)]);
    const result = await callTool(rig.client, 'get_sports_launches');
    expect(result.isError).toBe(false);
    expect(Buffer.byteLength(result.text, 'utf8')).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
    expect((result.json as { truncated?: boolean }).truncated).toBe(true);
  });

  it.each(['.', '..', ' .. ', 'fix\nid', 'fix\tid'])(
    'refuses dot-segment or control-char fixtureId %j before fetching',
    async (fixtureId) => {
      await expectLocalRefusal('get_fixture', { fixtureId });
      await expectLocalRefusal('compare_fixture_prices', { fixtureId });
      await expectLocalRefusal('get_fixture_price_history', { fixtureId });
    },
  );
});

describe('server & cli: URL credential redaction, startup redaction, timeoutMs, and traderGet bounds', () => {
  it('redacts embedded URL userinfo credentials from tool error responses', async () => {
    rig = await connect([
      new Error('connect ECONNREFUSED https://alice:top-secret-pw@proxy.internal:8443/v1/markets'),
    ]);
    const result = await callTool(rig.client, 'get_market', {
      venue: 'polymarket',
      marketId: 'mk-1',
    });
    expect(result.isError).toBe(true);
    expect(result.text).not.toContain('top-secret-pw');
    expect(result.text).not.toContain('alice:top-secret-pw');
    expect(result.text).toContain('proxy.internal');
  });

  it('redacts URL userinfo credentials from traderGet transport failures', async () => {
    rig = await connect([
      new Error('fetch failed for https://svc-user:db-pass-999@reads.internal/v1/traders'),
    ]);
    const result = await callTool(rig.client, 'get_leaderboard', {
      venue: 'polymarket',
      by: 'score',
    });
    expect(result.isError).toBe(true);
    expect(result.text).not.toContain('db-pass-999');
    expect(result.text).not.toContain('svc-user:db-pass-999');
  });

  it('redacts configured EVM private key if createMcpServer fails during local signer init', () => {
    const badKey = 'not-a-valid-key-SECRET-EVM-VALUE-12345';
    let thrown = '';
    try {
      createMcpServer({ enableTrade: true, evmPrivateKey: badKey });
    } catch (err) {
      thrown = err instanceof Error ? err.message : String(err);
    }
    expect(thrown).not.toBe('');
    expect(thrown).not.toContain(badKey);
  });

  it('cli.ts routes startup failures through redacted formatting instead of raw err', () => {
    const cliSource = readFileSync(
      fileURLToPath(new URL('../src/cli.ts', import.meta.url)),
      'utf8',
    );
    expect(cliSource).toContain('formatStartupError');
    const apiKey = ['pk', 'live', 'startup_secret_999'].join('_');
    const evmKey = '0x' + 'de'.repeat(32);
    const venueSecret = 'venue-startup-secret-777';
    const formatted = formatStartupError(
      new Error(
        `boot failed ${apiKey} ${evmKey.slice(2)} ${venueSecret} https://ops:url-pass@exec.internal/v1`,
      ),
      {
        PREDICTEFY_API_KEY: apiKey,
        PREDICTEFY_EVM_PRIVATE_KEY: evmKey,
        PREDICTEFY_VENUE_CRED_POLYMARKET_API_SECRET: venueSecret,
      },
    );
    expect(formatted).not.toContain(apiKey);
    expect(formatted).not.toContain(evmKey.slice(2));
    expect(formatted).not.toContain(venueSecret);
    expect(formatted).not.toContain('url-pass');
    expect(formatted).toContain('exec.internal');
    expect(redactUrlCredentials('postgresql://admin:pw123@db.internal:5432/core')).toBe(
      'postgresql://[redacted]@db.internal:5432/core',
    );
  });

  it.each([Number.NaN, 0, -50])(
    'createMcpServer ignores invalid timeoutMs=%p and uses default budget instead of failing immediately',
    async (timeoutMs) => {
      rig = await connect([], {
        timeoutMs,
        fetch: async () => {
          await new Promise((resolve) => setTimeout(resolve, 25));
          return ok([{ slug: 'politics' }]);
        },
      });
      const result = await callTool(rig.client, 'get_catalog_metadata', { kind: 'tags' });
      expect(result.isError).toBe(false);
    },
  );

  it('traderGet rejects non-array list payloads instead of returning malformed data', async () => {
    rig = await connect([ok({ unexpected: true })]);
    const result = await callTool(rig.client, 'get_leaderboard', {
      venue: 'polymarket',
      by: 'score',
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('INVALID_RESPONSE');
  });

  it('traderGet caps oversized upstream JSON bodies instead of buffering unbounded payloads', async () => {
    const huge = jsonResponse({ success: true, data: [{ pad: 'x'.repeat(2 * 1024 * 1024) }] });
    rig = await connect([huge]);
    const result = await callTool(rig.client, 'get_leaderboard', {
      venue: 'polymarket',
      by: 'score',
    });
    expect(result.isError).toBe(true);
  });

  it.each(['', '   ', '.', '..', ' .. ', 'bad\nid'])(
    'trader path tools refuse invalid segment %j before fetching',
    async (bad) => {
      await expectLocalRefusal('get_market_traders', { venue: 'polymarket', marketId: bad });
      await expectLocalRefusal('get_market_holders', { venue: 'polymarket', marketId: bad });
      await expectLocalRefusal('get_wallet_profile', { venue: 'polymarket', address: bad });
    },
  );
});

describe('trade-tools & venues: signed redaction, idempotencyKey hygiene, money bounds, and order safety', () => {
  it('runWithSigned redacts signature even without 0x prefix or in different case', async () => {
    const rawHex = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    rig = await connect(
      [apiError(400, 'INVALID_SIGNATURE', `rejected ${rawHex.toUpperCase()} and 0x${rawHex}`)],
      { enableTrade: true },
    );
    const result = await callTool(rig.client, 'exec_submit', {
      venue: 'polymarket',
      idempotencyKey: 'idem-sig-1',
      executionId: 'ex-1',
      signature: `0x${rawHex}`,
      confirm: true,
    });
    expect(rig.calls).toHaveLength(1);
    expect(result.isError).toBe(true);
    expect(result.text).toContain('INVALID_SIGNATURE');
    expect(result.text).not.toContain(rawHex);
    expect(result.text).not.toContain(rawHex.toUpperCase());
  });

  it.each(['bad\rkey', 'bad\nkey', 'bad\x1fkey', 'bad\x7fkey'])(
    'exec tools refuse control characters in idempotencyKey %j locally',
    async (idempotencyKey) => {
      await expectLocalRefusal(
        'exec_prepare',
        { venue: 'polymarket', idempotencyKey, order: {} },
        { enableTrade: true },
      );
      await expectLocalRefusal(
        'exec_submit',
        { venue: 'polymarket', idempotencyKey, executionId: 'ex-1', signature: '0xsig' },
        { enableTrade: true },
      );
      await expectLocalRefusal(
        'exec_cancel',
        { venue: 'polymarket', idempotencyKey, executionId: 'ex-1' },
        { enableTrade: true },
      );
      await expectLocalRefusal(
        'exec_modify',
        { venue: 'polymarket', idempotencyKey, executionId: 'ex-1', order: {} },
        { enableTrade: true },
      );
      await expectLocalRefusal(
        'exec_refresh',
        { venue: 'polymarket', idempotencyKey, executionId: 'ex-1' },
        { enableTrade: true },
      );
    },
  );

  it('exec_orders refuses blank owner before making a credentialed POST', async () => {
    const venueCredentialEnv = { PREDICTEFY_VENUE_CRED_POLYMARKET_API_KEY: 'secret-k' };
    await expectLocalRefusal(
      'exec_orders',
      { venue: 'polymarket', kind: 'balance', owner: '   ' },
      { enableTrade: true, venueCredentialEnv },
    );
    await expectLocalRefusal(
      'exec_orders',
      { venue: 'polymarket', kind: 'positions', owner: '' },
      { enableTrade: true, venueCredentialEnv },
    );
  });

  it.each(['', '  ', '0', '-10', 'NaN', 'Infinity', 'abc'])(
    'get_funding_artifacts transfer-plan refuses invalid amount %j',
    async (amount) => {
      await expectLocalRefusal(
        'get_funding_artifacts',
        {
          kind: 'transfer-plan',
          fromVenue: 'hyperliquid',
          toVenue: 'polymarket',
          amount,
          owner: '0xowner',
        },
        { enableTrade: true },
      );
    },
  );

  it.each(['', '0', '-5', '1.5', 'NaN', 'abc'])(
    'get_funding_artifacts bridge-quote and prepare_funding bridge-session refuse invalid fromAmount %j',
    async (fromAmount) => {
      await expectLocalRefusal(
        'get_funding_artifacts',
        {
          kind: 'bridge-quote',
          fromChain: '1',
          fromToken: '0xusdc',
          fromAmount,
          fromAddress: '0xowner',
        },
        { enableTrade: true },
      );
      await expectLocalRefusal(
        'prepare_funding',
        {
          kind: 'bridge-session',
          fromChain: '1',
          fromToken: '0xusdc',
          fromAmount,
          fromAddress: '0xowner',
          toVenue: 'hyperliquid',
          paymentCurrency: 'eip155:1/erc20:0xusdc',
        },
        { enableTrade: true },
      );
    },
  );

  it.each(['-0.5', 'NaN', 'Infinity', 'abc', ''])(
    'get_funding_artifacts refuses invalid slippage %j',
    async (slippage) => {
      await expectLocalRefusal(
        'get_funding_artifacts',
        {
          kind: 'transfer-plan',
          fromVenue: 'hyperliquid',
          toVenue: 'polymarket',
          amount: '10',
          owner: '0xowner',
          slippage,
        },
        { enableTrade: true },
      );
    },
  );

  it.each(['', '  ', '0', '-5', 'NaN', 'Infinity', 'abc'])(
    'prepare_funding kind=steps refuses invalid amount or targetAmount %j',
    async (bad) => {
      await expectLocalRefusal(
        'prepare_funding',
        { kind: 'steps', venue: 'polymarket', amount: bad },
        { enableTrade: true },
      );
      await expectLocalRefusal(
        'prepare_funding',
        { kind: 'steps', venue: 'hyperliquid', targetAmount: bad },
        { enableTrade: true },
      );
    },
  );

  it.each(['', '  ', '.', '..', ' .. ', 's\n1'])(
    'funding session tools refuse traversal/blank sessionId %j',
    async (sessionId) => {
      await expectLocalRefusal(
        'get_funding_artifacts',
        { kind: 'bridge-session', sessionId },
        { enableTrade: true },
      );
      await expectLocalRefusal(
        'prepare_funding',
        { kind: 'bridge-payment', sessionId, paymentTransactionHash: '0xhash' },
        { enableTrade: true },
      );
    },
  );

  it('assertOrderAmounts refuses whitespace-padded rain price and ignores inherited properties', () => {
    expect(() => assertOrderAmounts('rain', { price: ' 500000000000000000 ' })).toThrow(/price/);
    expect(() => assertOrderAmounts('rain', { price: '500000000000000000\n' })).toThrow(/price/);
    const proto = { price: -999 };
    const order = Object.create(proto) as Record<string, unknown>;
    expect(() => assertOrderAmounts('polymarket', order)).not.toThrow();
  });
});

describe('platform-tools: webhook URL credential/scheme guard and path-segment checks', () => {
  it.each([
    '',
    '   ',
    'not-a-url',
    'http://example.com/hook',
    'javascript:alert(1)',
    'https://user:supersecret@example.com/hook',
    'https://token-only@example.com/hook',
  ])(
    'manage_webhook action=create refuses invalid or credentialed url %j without echoing secrets',
    async (url) => {
      const text = await expectLocalRefusal('manage_webhook', {
        action: 'create',
        url,
        events: 'ingest.run.completed',
      });
      expect(text).not.toContain('supersecret');
      expect(text).not.toContain('token-only');
    },
  );

  it('manage_webhook action=create dry-run preview strips query parameters and fragments', async () => {
    const rawUrl = 'https://example.com/hook?token=secret123#frag-secret';
    rig = await connect([ok({ id: 'wh-1', url: rawUrl, secret: 'whsec_test' })]);
    const preview = await callTool(rig.client, 'manage_webhook', {
      action: 'create',
      url: rawUrl,
      events: 'ingest.run.completed',
    });
    expect(preview.isError).toBe(false);
    expect(rig.calls).toHaveLength(0);
    const data = (preview.json as { data: { dryRun: boolean; willCreate: boolean; url: string } })
      .data;
    expect(data.dryRun).toBe(true);
    expect(data.willCreate).toBe(false);
    expect(data.url).toBe('https://example.com/hook');
    expect(preview.text).not.toContain('token=secret123');
    expect(preview.text).not.toContain('secret123');
    expect(preview.text).not.toContain('frag-secret');

    const confirmed = await callTool(rig.client, 'manage_webhook', {
      action: 'create',
      url: rawUrl,
      events: 'ingest.run.completed',
      confirm: true,
    });
    expect(confirmed.isError).toBe(false);
    expect(rig.calls).toHaveLength(1);
    expect(JSON.parse(rig.calls[0]!.body!)).toEqual({
      url: rawUrl,
      events: ['ingest.run.completed'],
    });
  });

  it.each(['', '   ', '.', '..', ' .. ', 'wh\n1'])(
    'webhook id tools refuse blank/traversal id %j',
    async (id) => {
      await expectLocalRefusal('get_webhooks', { kind: 'deliveries', id });
      await expectLocalRefusal('manage_webhook', { action: 'delete', id, confirm: true });
      await expectLocalRefusal('manage_webhook', { action: 'rotate', id, confirm: true });
    },
  );

  it('create_billing_session refuses blank packId and planId', async () => {
    await expectLocalRefusal('create_billing_session', { kind: 'checkout', packId: '   ' });
    await expectLocalRefusal('create_billing_session', { kind: 'subscribe', planId: '' });
  });
});

describe('data-tools: path-segment, blank-argument, and timestamp-bound validation', () => {
  it.each(['', '   ', '.', '..', ' .. ', 'id\n1'])(
    'refuses blank or dot-segment path identifiers %j before fetching',
    async (bad) => {
      await expectLocalRefusal('get_wallet_trades', { venue: 'polymarket', address: bad });
      await expectLocalRefusal('get_account', { venue: 'sxbet', kind: 'snapshot', accountId: bad });
      await expectLocalRefusal('get_feed_data', { kind: 'markets', feed: bad });
      await expectLocalRefusal('get_catalog_metadata', {
        kind: 'event-metadata',
        venue: 'kalshi',
        eventId: bad,
      });
    },
  );

  it('refuses slashes in get_feed_data feed id', async () => {
    await expectLocalRefusal('get_feed_data', { kind: 'markets', feed: 'binance/evil' });
  });

  it('refuses blank symbol, pair, txHash, portfolio address, and SQL query', async () => {
    await expectLocalRefusal('get_feed_data', { kind: 'ticker', feed: 'binance', symbol: '   ' });
    await expectLocalRefusal('get_feed_data', {
      kind: 'oracle-round',
      feed: 'chainlink',
      pair: '  ',
    });
    await expectLocalRefusal('get_funding', { kind: 'bridge-status', txHash: '   ' });
    await expectLocalRefusal('get_platform_metadata', { kind: 'portfolio', address: '   ' });
    await expectLocalRefusal('run_sql', { query: '   ' });
  });

  it('get_feed_data refuses negative timestamps and inverted historical-prices ranges', async () => {
    await expectLocalRefusal('get_feed_data', {
      kind: 'ohlcv',
      feed: 'binance',
      symbol: 'BTC/USDT',
      since: -1,
    });
    await expectLocalRefusal('get_feed_data', {
      kind: 'historical-prices',
      feed: 'chainlink',
      symbol: 'BTC/USD',
      fromTimestamp: -10,
    });
    await expectLocalRefusal('get_feed_data', {
      kind: 'historical-prices',
      feed: 'chainlink',
      symbol: 'BTC/USD',
      fromTimestamp: 1_700_100_000,
      untilTimestamp: 1_700_000_000,
    });
  });
});

describe('intel-tools: arbitrage contracts/cursor/asOf and clusterId path-segment validation', () => {
  it.each([0, -10])(
    'get_arbitrage refuses non-positive contracts=%p locally',
    async (contracts) => {
      await expectLocalRefusal('get_arbitrage', { contracts });
    },
  );

  it('get_arbitrage aborts on page 1 if server echoes the caller initial cursor', async () => {
    rig = await connect([ok([], { nextCursor: 'cur-stuck' }), ok([], { nextCursor: 'cur-stuck' })]);
    const result = await callTool(rig.client, 'get_arbitrage', {
      cursor: 'cur-stuck',
      limit: 10,
    });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/cursor repeated/i);
    expect(rig.calls).toHaveLength(1);
  });

  it('get_arbitrage drops rows with blank row.asOf so every emitted discrepancy has a valid timestamp', async () => {
    rig = await connect([
      ok(
        [
          { clusterId: 'c1', asOf: '' },
          { clusterId: 'c2', asOf: '   ' },
          { clusterId: 'c3', asOf: '2026-10-01T12:00:00.000Z' },
          { clusterId: 'c4', asOf: '2026-10-02T12:00:00.000Z' },
        ],
        { page: { hasMore: false } },
      ),
    ]);
    const result = await callTool(rig.client, 'get_arbitrage', { limit: 10 });
    expect(result.isError).toBe(false);
    const payload = result.json as {
      notes?: { asOf?: string | null };
      data?: Array<{ clusterId: string; asOf?: string | null }>;
    };
    expect(payload.notes?.asOf).toBe('2026-10-01T12:00:00.000Z');
    expect(payload.data).toBeDefined();
    expect(payload.data?.map((row) => row.clusterId)).toEqual(['c3', 'c4']);
    for (const row of payload.data ?? []) {
      expect(typeof row.asOf).toBe('string');
      expect(row.asOf!.trim().length).toBeGreaterThan(0);
      expect(Number.isFinite(Date.parse(row.asOf!))).toBe(true);
    }
  });

  it.each(['', '   ', '.', '..', ' .. ', 'c\n1'])(
    'get_clusters and get_discrepancies refuse blank/traversal clusterId %j',
    async (clusterId) => {
      await expectLocalRefusal('get_clusters', { clusterId });
      await expectLocalRefusal('get_discrepancies', { clusterId, size: 50 });
    },
  );
});
