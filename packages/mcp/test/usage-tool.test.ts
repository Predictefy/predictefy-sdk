// 2026-10-08: API usage and venue accounts must stay distinct at the MCP boundary.
import { describe, it, expect, afterEach } from '@jest/globals';
import type { UsageSnapshot } from '@predictefy/sdk';
import { connect, callTool, ok, parseUrl, type Rig } from './helpers.js';

const usage: Omit<UsageSnapshot, 'hasMore' | 'nextCursor'> = {
  balance: 1234,
  period: {
    startsAt: '2026-10-01T00:00:00.000Z',
    endsAt: '2026-11-01T00:00:00.000Z',
    requests: 27,
    credits: 54,
    breakdown: [{ weightKey: 'catalog_metadata', requests: 27, credits: 54 }],
  },
  ledger: [
    {
      id: '9007199254740993',
      delta: -54,
      reason: 'usage',
      createdAt: '2026-10-08T00:00:00.000Z',
      effect: -54,
      billingKind: null,
    },
  ],
};

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

describe('get_usage', () => {
  it('maps to GET /v1/usage with limit and cursor forwarded', async () => {
    rig = await connect([ok(usage)]);
    const { isError } = await callTool(rig.client, 'get_usage', {
      limit: 7,
      cursor: 'ledger-prev+/=',
    });
    expect(isError).toBe(false);
    expect(rig.calls).toHaveLength(1);
    expect(rig.calls[0]!.method).toBe('GET');
    const { path, params } = parseUrl(rig.calls[0]!.url);
    expect(path).toBe('/v1/usage');
    expect(params.get('limit')).toBe('7');
    expect(params.get('cursor')).toBe('ledger-prev+/=');
  });

  it('returns balance, period, ledger, hasMore and nextCursor from the SDK snapshot', async () => {
    rig = await connect([
      ok(usage, { page: { limit: 1, hasMore: true, nextCursor: 'ledger-next' } }),
    ]);
    const { json, isError } = await callTool(rig.client, 'get_usage', { limit: 1 });
    expect(isError).toBe(false);
    expect(json).toEqual({ data: { ...usage, hasMore: true, nextCursor: 'ledger-next' } });
  });

  it('clamps the ledger limit above the server cap', async () => {
    rig = await connect([ok(usage)]);
    const { isError } = await callTool(rig.client, 'get_usage', { limit: 10_000 });
    expect(isError).toBe(false);
    expect(parseUrl(rig.calls[0]!.url).params.get('limit')).toBe('100');
  });

  it('defaults the ledger limit to 25 and omits an undefined cursor', async () => {
    rig = await connect([ok(usage, { page: { limit: 25, hasMore: false } })]);
    const { json, isError } = await callTool(rig.client, 'get_usage');
    expect(isError).toBe(false);
    const { params } = parseUrl(rig.calls[0]!.url);
    expect(params.get('limit')).toBe('25');
    expect(params.has('cursor')).toBe(false);
    expect(json).toEqual({ data: { ...usage, hasMore: false } });
  });
});

describe('get_account description', () => {
  it('names ACCOUNTS_UNSUPPORTED and get_usage without the NOT_SUPPORTED or literal owner hint', async () => {
    rig = await connect();
    const { tools } = await rig.client.listTools();
    const account = tools.find((tool) => tool.name === 'get_account');
    expect(account).toBeDefined();
    expect(account!.description).toContain('400 ACCOUNTS_UNSUPPORTED');
    expect(account!.description).toContain('get_usage');
    expect(account!.description).not.toContain('NOT_SUPPORTED');
    expect(account!.description).not.toMatch(/["'`]owner["'`]/);
    expect(account!.inputSchema.properties?.accountId).toMatchObject({
      description: expect.stringContaining('public address'),
    });
  });
});
