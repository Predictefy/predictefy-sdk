// The reads origin and the reads paths both carry the caller's Bearer key. These tests cover the
// stdio server: a bad origin refuses to start, and an id can never move a request to another route.
import { describe, expect, it } from '@jest/globals';
import { optionsFromEnv, createMcpServer } from '../src/server.js';
import { remoteConfigFromEnv } from '../src/remote-env.js';
import { apiError, callTool, connect, ok, parseUrl } from './helpers.js';

const BAD_ORIGINS = [
  'http://reads.example.test',
  'http://169.254.169.254',
  'ftp://reads.example.test',
  'file:///etc/passwd',
  'not a url',
  '/relative',
  'https://user:hunter2@reads.example.test',
  'https://reads.example.test?token=hunter2',
  'https://reads.example.test#hunter2',
  'https://reads.example.test/?',
  'https://reads.exa\nmple.test',
  'https://reads.example.test/\u0000hunter2',
];

describe('reads origin', () => {
  it.each(BAD_ORIGINS)('refuses to start on %j and never echoes it', (baseUrl) => {
    for (const boot of [
      () => createMcpServer({ apiKey: 'pk_test_mcp', baseUrl }),
      () => createMcpServer(optionsFromEnv({ PREDICTEFY_API_URL: baseUrl })),
      () => remoteConfigFromEnv({ PREDICTEFY_API_URL: baseUrl }),
    ]) {
      let message = '';
      try {
        boot();
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toMatch(/^PREDICTEFY_API_URL /);
      expect(message).not.toContain('hunter2');
      expect(message).not.toContain('example.test');
    }
  });

  it.each([
    ['http://localhost:3000', 'http://localhost:3000'],
    ['http://[::1]:3000/', 'http://[::1]:3000'],
    [' https://reads.example.test/base/ ', 'https://reads.example.test/base'],
    // A blank variable means unset, as in the CLI.
    ['', 'https://data.predictefy.com'],
    ['  ', 'https://data.predictefy.com'],
  ])('uses %j as %s for both reads transports', async (baseUrl, origin) => {
    const rig = await connect([ok([]), ok([])], { baseUrl });
    try {
      await callTool(rig.client, 'get_events', { venue: 'kalshi' });
      await callTool(rig.client, 'get_leaderboard', { by: 'score' });
      expect(rig.calls).toHaveLength(2);
      for (const call of rig.calls) expect(call.url.startsWith(`${origin}/`)).toBe(true);
    } finally {
      await rig.close();
    }
  });
});

describe('API key whitespace', () => {
  it('redacts the key an upstream echoes when the configured key ends in a newline', async () => {
    const rig = await connect([apiError(401, 'UNAUTHORIZED', 'unknown key pk_live_echo')], {
      apiKey: 'pk_live_echo\n',
    });
    try {
      const { text, isError } = await callTool(rig.client, 'get_leaderboard', { by: 'score' });
      expect(isError).toBe(true);
      expect(rig.calls[0]?.headers.authorization).toBe('Bearer pk_live_echo');
      expect(text).toContain('[redacted]');
      expect(text).not.toContain('pk_live_echo');
    } finally {
      await rig.close();
    }
  });
});

describe('trader path ids', () => {
  const TOOLS: [tool: string, field: string][] = [
    ['get_market_traders', 'marketId'],
    ['get_market_holders', 'marketId'],
    ['get_wallet_profile', 'address'],
  ];

  it.each(
    TOOLS.flatMap(([tool, field]) =>
      ['..', '.', '', '  ', ' ..', '0xabc ', 'a\u0000b', 'a\u001bb'].map(
        (id) => [tool, field, id] as const,
      ),
    ),
  )('%s refuses %s=%j before any request', async (tool, field, id) => {
    const rig = await connect([ok([])]);
    try {
      const result = await callTool(rig.client, tool, { venue: 'kalshi', [field]: id });
      expect(result.isError).toBe(true);
      // Global argument hygiene rejects NUL bytes before the tool handler reaches traderPathId.
      if (id.includes('\u0000')) {
        expect(result.text).toMatch(/NUL/i);
      } else {
        expect(result.text).toContain('INVALID_PATH_SEGMENT');
      }
      expect(result.text).toContain(field);
      expect(rig.calls).toHaveLength(0);
    } finally {
      await rig.close();
    }
  });

  it.each(TOOLS)('%s still encodes a slash inside %s', async (tool, field) => {
    const rig = await connect([ok([])]);
    try {
      await callTool(rig.client, tool, { venue: 'kalshi', [field]: 'a/../b' });
      expect(parseUrl(rig.calls[0]!.url).path).toContain('/a%2F..%2Fb');
    } finally {
      await rig.close();
    }
  });
});

describe('timeoutMs option', () => {
  // setTimeout turns NaN, 0 and negatives into a 1 ms timer, which failed every tool call.
  it.each([NaN, 0, -1, -Infinity])('uses the default budget for %p', async (timeoutMs) => {
    const slow: typeof fetch = async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return ok([]);
    };
    const rig = await connect([], { timeoutMs, fetch: slow });
    try {
      const result = await callTool(rig.client, 'get_leaderboard', { by: 'score' });
      expect(result.text).not.toContain('timed out');
      expect(result.isError).toBe(false);
    } finally {
      await rig.close();
    }
  });
});
