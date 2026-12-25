// 2026-10-08 review R4-1: Public addresses use hosted errors; explicit owner reads stay local.
import { afterEach, describe, expect, it } from '@jest/globals';
import { apiError, callTool, connect, parseUrl, type Rig } from './helpers.js';

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

describe('get_account owner-authenticated resources', () => {
  it.each([
    { venue: 'polymarket', kind: 'open-orders', resource: 'openOrders' },
    { venue: 'limitless', kind: 'fills', resource: 'fills' },
  ])('returns the hosted $venue $kind refusal with its credential hint', async (testCase) => {
    const { venue, kind, resource } = testCase;
    const accountId = '0x0000000000000000000000000000000000000001';
    const message = `accounts ${resource} capability is owner_auth_required for ${venue}: owner credentials required`;
    rig = await connect([apiError(400, 'ACCOUNTS_UNSUPPORTED', message)], {
      baseUrl: 'https://reads.example.test',
      enableTrade: false,
    });

    const { text, isError } = await callTool(rig.client, 'get_account', {
      venue,
      kind,
      accountId,
    });

    expect(isError).toBe(true);
    expect(rig.calls).toHaveLength(1);
    expect(rig.calls[0]!.method).toBe('GET');
    expect(parseUrl(rig.calls[0]!.url)).toMatchObject({
      origin: 'https://reads.example.test',
      path: `/v1/accounts/${venue}/${accountId}/${kind}`,
    });
    expect(text).toBe(
      `ACCOUNTS_UNSUPPORTED: ${message}; configure venueCredentials.${venue} ` +
        'to enable local owner-authenticated account reads ' +
        // The SDK keeps the hosted requestId when it adds the credential hint.
        '(status: 400, retryable: false, requestId: mcp-test-request-id)',
    );
  });

  it('returns the local Polymarket owner account id error without an upstream request', async () => {
    rig = await connect(
      [apiError(400, 'ACCOUNTS_UNSUPPORTED', 'accounts openOrders requires owner credentials')],
      { baseUrl: 'https://reads.example.test', enableTrade: false },
    );

    const { text, isError } = await callTool(rig.client, 'get_account', {
      venue: 'polymarket',
      kind: 'open-orders',
      accountId: 'owner',
    });

    expect(isError).toBe(true);
    expect(rig.calls).toHaveLength(0);
    expect(text).toBe(
      'VENUE_ADDRESS_REQUIRED: polymarket address is required for this account read (status: 0, retryable: false)',
    );
    expect(text).not.toContain('pass accountId "owner"');
  });
});
