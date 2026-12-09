import { describe, expect, it, jest } from '@jest/globals';
import { Predictefy } from '@predictefy/sdk';
import { runCli } from '../src/index.js';
import { harness } from './helpers.js';

function wireHarness() {
  const calls: Array<{ url: URL; body: unknown }> = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    calls.push({
      url: new URL(String(input)),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    return new Response(JSON.stringify({ success: true, data: [] }), {
      headers: { 'content-type': 'application/json' },
    });
  };
  const sdk = new Predictefy({ fetch, baseUrl: 'https://api.test' });
  const createClient = jest.fn(() => sdk);
  return { ...harness(sdk, { createClient }), calls, createClient };
}

// 2026-10-10: Root venue selection must reach a supported filter or fail before I/O.
describe.each(['markets', 'events'])('clusters %s root venue', (kind) => {
  it.each(['before', 'after'])(
    'sends the supported venues filter with the flag %s the command',
    async (position) => {
      const h = wireHarness();
      const command = ['clusters', kind, '--limit', '3'];
      const args =
        position === 'before'
          ? ['--venue', 'kalshi', ...command]
          : [...command, '--venue', 'kalshi'];
      expect(await runCli(args, h.deps)).toBe(0);
      expect(h.stderr.join('')).toBe('');
      expect(h.calls).toHaveLength(1);
      expect(h.calls[0]!.url.pathname).toBe(
        `/api/router/fetchMatched${kind === 'markets' ? 'Market' : 'Event'}Clusters`,
      );
      expect(Object.fromEntries(h.calls[0]!.url.searchParams)).toEqual({
        limit: '3',
        venues: 'kalshi',
      });
    },
  );

  it('refuses conflicting root and command venue filters', async () => {
    const h = wireHarness();
    expect(
      await runCli(['--venue', 'kalshi', 'clusters', kind, '--venues', 'polymarket'], h.deps),
    ).toBe(2);
    expect(h.stderr.join('')).toContain('--venue');
    expect(h.stderr.join('')).toContain('--venues');
    expect(h.createClient).not.toHaveBeenCalled();
    expect(h.calls).toEqual([]);
    expect(h.stdout).toEqual([]);
  });

  it('keeps an explicit command allowlist with the router default', async () => {
    const h = wireHarness();
    expect(await runCli(['clusters', kind, '--venues', 'kalshi,polymarket'], h.deps)).toBe(0);
    expect(h.calls[0]!.url.searchParams.get('venues')).toBe('kalshi,polymarket');
  });

  it('accepts matching root and command venue selections', async () => {
    const h = wireHarness();
    expect(
      await runCli(['--venue', 'kalshi', 'clusters', kind, '--venues', 'kalshi'], h.deps),
    ).toBe(0);
    expect(h.stderr.join('')).toBe('');
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]!.url.searchParams.getAll('venues')).toEqual(['kalshi']);
  });
});

it.each<[string[]]>([
  [['clusters']],
  [['clusters', 'list']],
  [['clusters', 'get', 'cluster-1']],
  [['events', 'filter', '{}', '--events', '[]']],
])('refuses unsupported root venue on %j', async (command) => {
  const h = wireHarness();
  expect(await runCli(['--venue', 'kalshi', ...command], h.deps)).toBe(2);
  expect(h.stderr.join('')).toContain('--venue');
  expect(h.stderr.join('')).toMatch(/not support|not accept|unsupported|requires? .*router/i);
  expect(h.createClient).not.toHaveBeenCalled();
  expect(h.calls).toEqual([]);
  expect(h.stdout).toEqual([]);
});

// 2026-10-10: Qualification supports size and venues, not inherited listing options.
describe('discrepancies qualify flags', () => {
  it.each([
    ['--limit', '3'],
    ['--offset', '4'],
    ['--category', 'crypto'],
    ['--live'],
    ['--venue', 'kalshi'],
  ])('refuses unsupported %s before a request', async (...flag) => {
    const h = wireHarness();
    expect(
      await runCli(['discrepancies', 'qualify', 'cluster-1', '--size', '25', ...flag], h.deps),
    ).toBe(2);
    expect(h.stderr.join('')).toContain(flag[0]);
    expect(h.stderr.join('')).toMatch(/not support|not accept|unsupported/i);
    expect(h.createClient).not.toHaveBeenCalled();
    expect(h.calls).toEqual([]);
    expect(h.stdout).toEqual([]);
  });

  it('refuses a listing flag parsed before the qualification subcommand', async () => {
    const h = wireHarness();
    expect(
      await runCli(
        ['discrepancies', '--category', 'crypto', 'qualify', 'cluster-1', '--size', '25'],
        h.deps,
      ),
    ).toBe(2);
    expect(h.stderr.join('')).toContain('--category');
    expect(h.createClient).not.toHaveBeenCalled();
    expect(h.calls).toEqual([]);
  });

  it('sends supported size and venue allowlist flags to qualification', async () => {
    const h = wireHarness();
    expect(
      await runCli(
        ['discrepancies', 'qualify', 'cluster-1', '--size', '25', '--venues', 'kalshi,polymarket'],
        h.deps,
      ),
    ).toBe(0);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]!.url.pathname).toBe('/v1/discrepancies/cluster-1/qualification');
    expect(Object.fromEntries(h.calls[0]!.url.searchParams)).toEqual({
      size: '25',
      venues: 'kalshi,polymarket',
    });
  });
});
