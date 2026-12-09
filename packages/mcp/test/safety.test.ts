// safety.test.ts — the guardrails proven END-TO-END at the MCP boundary:
// oversized upstream payloads are truncated with an explicit marker, a hung
// upstream surfaces a clean timeout error (never a hang), and the API key can
// never leak into tool output. Zero network (injected fetch).
import { describe, it, expect, afterEach } from '@jest/globals';
import { connect, callTool, ok, apiError, type Rig } from './helpers.js';

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

describe('response byte budget', () => {
  it('truncates an oversized market page with an explicit truncated:true marker', async () => {
    const bigMarkets = Array.from({ length: 100 }, (_, i) => ({
      marketId: `mk-${i}`,
      title: `Market ${i}`,
      description: 'd'.repeat(2000), // ~200KB total, 4x the 50KB budget
      outcomes: [],
    }));
    rig = await connect([ok(bigMarkets, { meta: { asOf: '2026-07-02T00:00:00Z' } })]);
    const { text, json, isError } = await callTool(rig.client, 'search_markets', {
      venue: 'polymarket',
      limit: 100,
    });
    expect(isError).toBe(false);
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(50_000);
    const payload = json as {
      truncated: boolean;
      truncatedNote: string;
      data: unknown[];
      meta: { asOf: string };
    };
    expect(payload.truncated).toBe(true);
    expect(payload.truncatedNote).toContain('100');
    expect(payload.data.length).toBeGreaterThan(0);
    expect(payload.data.length).toBeLessThan(100);
    expect(payload.meta.asOf).toBe('2026-07-02T00:00:00Z'); // meta survives truncation
  });

  it('never truncates silently: a fitting payload has no truncated marker', async () => {
    rig = await connect([ok([{ marketId: 'mk-1' }])]);
    const { json } = await callTool(rig.client, 'search_markets', { venue: 'kalshi' });
    expect((json as { truncated?: boolean }).truncated).toBeUndefined();
  });
});

describe('per-request timeout', () => {
  it('surfaces a clean MCP error when the upstream hangs — never a hang', async () => {
    rig = await connect(['hang'], { timeoutMs: 50 });
    const { text, isError } = await callTool(rig.client, 'get_market', {
      venue: 'polymarket',
      marketId: 'mk-1',
    });
    expect(isError).toBe(true);
    expect(text).toBe('request timed out after 50ms');
  });
});

describe('no secrets in tool output', () => {
  it('redacts the API key from a server error message', async () => {
    rig = await connect([apiError(500, 'INTERNAL', 'upstream exploded holding key pk_test_mcp')]);
    const { text, isError } = await callTool(rig.client, 'get_market', {
      venue: 'polymarket',
      marketId: 'mk-1',
    });
    expect(isError).toBe(true);
    expect(text).not.toContain('pk_test_mcp');
    expect(text).toContain('INTERNAL');
  });

  it('redacts the API key from a transport-level failure message', async () => {
    rig = await connect([new Error('ECONNREFUSED while sending pk_test_mcp somewhere')]);
    const { text, isError } = await callTool(rig.client, 'get_orderbook', {
      venue: 'kalshi',
      outcomeId: 'oc',
    });
    expect(isError).toBe(true);
    expect(text).not.toContain('pk_test_mcp');
  });

  it('upstream errors keep their code and message (honest, but redacted)', async () => {
    rig = await connect([apiError(404, 'MARKET_NOT_FOUND', 'no such market: mk-404')]);
    const { text, isError } = await callTool(rig.client, 'get_market', {
      venue: 'polymarket',
      marketId: 'mk-404',
    });
    expect(isError).toBe(true);
    expect(text).toContain('MARKET_NOT_FOUND');
    expect(text).toContain('mk-404');
  });
});
