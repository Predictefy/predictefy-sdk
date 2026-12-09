import { expect, it } from '@jest/globals';
import { callTool, connect, withRedirectServers } from './helpers.js';

it('rejects a trader 302 without contacting the target or exposing the bearer key', async () => {
  const apiKey = 'pk_test_trader_redirect';
  await withRedirectServers(async (baseUrl, requests) => {
    const rig = await connect([], {
      apiKey,
      baseUrl,
      enableTrade: false,
      fetch: globalThis.fetch,
    });
    try {
      const { isError, text } = await callTool(rig.client, 'get_wallet_profile', {
        venue: 'polymarket',
        address: 'test-wallet',
      });

      expect(isError).toBe(true);
      // The tool adds the code prefix when it catches a PredictefyError.
      expect(text).toMatch(/^NETWORK_ERROR: request failed:/);
      expect(text).not.toContain(apiKey);
      expect(requests).toEqual({
        originHits: 1,
        originAuthorization: `Bearer ${apiKey}`,
        targetHits: 0,
        targetAuthorizationHits: 0,
      });
    } finally {
      await rig.close();
    }
  });
});
