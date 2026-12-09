// venue-redirect-error.test.ts: credential-bearing venue requests must refuse redirects so
// custom auth headers and signed bodies never reach another origin.
import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, jest } from '@jest/globals';
import { createVenueAccountsClient } from '../src/index.js';

const GEMINI = { apiKey: 'gemini-test-key', apiSecret: 'test-secret' };

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

/** A fetch fake that answers every call with the given JSON and records each RequestInit. */
function recordingFetch(body: unknown) {
  const inits: Array<RequestInit | undefined> = [];
  const fn = jest.fn<typeof fetch>(async (_input, init) => {
    inits.push(init);
    return json(body);
  });
  return { fn, inits };
}

describe('venue requests refuse redirects', () => {
  it('Gemini signed POST', async () => {
    const { fn, inits } = recordingFetch({ orders: [] });
    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      geminiClock: () => 1_700_000_000_000,
      venueCredentials: { gemini: GEMINI },
    });

    await accounts.gemini.cancelOrder('4242').catch(() => undefined);

    expect(inits).toHaveLength(1);
    expect(inits[0]).toMatchObject({ method: 'POST', redirect: 'error' });
  });

  describe('Kalshi', () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const credentials = {
      apiKeyId: 'kalshi-key-id',
      privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    };

    it('signed write', async () => {
      const { fn, inits } = recordingFetch({});
      const accounts = createVenueAccountsClient({
        fetchImpl: fn,
        clock: () => 1_700_000_000_000,
        venueCredentials: { kalshi: credentials },
      });

      await accounts.kalshi.cancelOrder('order-123').catch(() => undefined);

      expect(inits).toHaveLength(1);
      expect(inits[0]).toMatchObject({ method: 'DELETE', redirect: 'error' });
    });

    it('signed read', async () => {
      const { fn, inits } = recordingFetch({ fills: [] });
      const accounts = createVenueAccountsClient({
        fetchImpl: fn,
        clock: () => 1_700_000_000_000,
        venueCredentials: { kalshi: credentials },
      });

      await accounts.kalshi.fetchFills();

      expect(inits).toHaveLength(1);
      expect(inits[0]).toMatchObject({ method: 'GET', redirect: 'error' });
    });
  });
});
