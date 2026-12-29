import { describe, expect, it, jest } from '@jest/globals';
import { Predictefy } from '@predictefy/sdk';
import { runCli } from '../src/index.js';
import { harness } from './helpers.js';

function wireHarness() {
  const urls: URL[] = [];
  const fetch: typeof globalThis.fetch = async (input) => {
    urls.push(new URL(String(input)));
    return new Response(JSON.stringify({ success: true, data: [] }), {
      headers: { 'content-type': 'application/json' },
    });
  };
  const sdk = new Predictefy({ fetch, baseUrl: 'https://api.test' });
  return { ...harness(sdk, { createClient: jest.fn(() => sdk) }), urls };
}

// The API ignores an empty list, so a blank one would print unfiltered markets.
describe.each([[['screen']], [['markets', 'screen']]])('%j list filters', (command) => {
  it.each(['--categories', '--tags'])('refuses a blank %s before any request', async (flag) => {
    for (const blank of ['', ' ', ',', ' , ']) {
      const h = wireHarness();
      expect(await runCli([...command, flag, blank], h.deps)).toBe(2);
      expect(h.stderr.join('')).toContain('expected a comma-separated list');
      expect(h.urls).toEqual([]);
    }
  });

  it('sends trimmed lists', async () => {
    const h = wireHarness();
    const args = [...command, '--categories', 'politics, sports', '--tags', 'nba,nfl'];
    expect(await runCli(args, h.deps)).toBe(0);
    expect(h.urls).toHaveLength(1);
    expect(h.urls[0]!.searchParams.get('categories')).toBe('politics,sports');
    expect(h.urls[0]!.searchParams.get('tags')).toBe('nba,nfl');
  });
});
