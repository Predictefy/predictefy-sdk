// cli.test.ts — the `predictefy-mcp` bin: env-derived options and the
// publish-critical bin wiring (shebang + package.json bin entry). The stdio
// main itself is a two-line composition exercised by the packaged binary.
import { describe, it, expect } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { optionsFromEnv } from '../src/server.js';
import * as pkg from '../src/index.js';

describe('optionsFromEnv', () => {
  it('reads the documented env vars', () => {
    const options = optionsFromEnv({
      PREDICTEFY_API_KEY: 'pk_env',
      PREDICTEFY_API_URL: 'http://localhost:3000',
      PREDICTEFY_MCP_TIMEOUT_MS: '5000',
    });
    expect(options.apiKey).toBe('pk_env');
    expect(options.baseUrl).toBe('http://localhost:3000');
    expect(options.timeoutMs).toBe(5000);
  });

  it('uses read-only defaults on an empty env', () => {
    const options = optionsFromEnv({});
    expect(options.apiKey).toBeUndefined();
    expect(options.baseUrl).toBeUndefined();
    expect(options.timeoutMs).toBeUndefined();
    expect(options.enableTrade).not.toBe(true);
  });

  it.each(['true', '1'])('enables trade tools for MCP_ENABLE_TRADE=%s', (value) => {
    expect(optionsFromEnv({ MCP_ENABLE_TRADE: value }).enableTrade).toBe(true);
  });

  it.each(['false', 'FALSE', 'TRUE', 'no', '0', ''])(
    'keeps trade tools off for MCP_ENABLE_TRADE=%j',
    (value) => {
      expect(optionsFromEnv({ MCP_ENABLE_TRADE: value }).enableTrade).not.toBe(true);
    },
  );

  // Board #94: local signing needs BOTH the trade opt-in and a non-empty key.
  // prettier-ignore
  it.each([[undefined, '0xabc'], ['false', '0xabc'], ['true', '   '], ['true', undefined]])('keeps local signing off for MCP_ENABLE_TRADE=%j key=%j', (trade, key) => {
    const options = optionsFromEnv({ MCP_ENABLE_TRADE: trade, PREDICTEFY_EVM_PRIVATE_KEY: key });
    expect([options.evmPrivateKey, options.venueCredentialEnv]).toEqual([undefined, undefined]);
  });

  it('arms local signing with env-only venue credentials when both are set', () => {
    const env = { MCP_ENABLE_TRADE: '1', PREDICTEFY_EVM_PRIVATE_KEY: ' 0xabc ', OTHER: 'x' };
    const creds = { PREDICTEFY_VENUE_CRED_POLYMARKET_API_KEY: 'k' };
    const options = optionsFromEnv({ ...env, ...creds, PREDICTEFY_VENUE_CRED_XO_API_SECRET: ' ' });
    expect(options.evmPrivateKey).toBe('0xabc');
    expect(options.venueCredentialEnv).toEqual(creds);
  });

  it('ignores a malformed timeout instead of booting a broken server', () => {
    expect(optionsFromEnv({ PREDICTEFY_MCP_TIMEOUT_MS: 'soon' }).timeoutMs).toBeUndefined();
    expect(optionsFromEnv({ PREDICTEFY_MCP_TIMEOUT_MS: '-1' }).timeoutMs).toBeUndefined();
  });
});

describe('bin wiring', () => {
  it('cli.ts keeps the node shebang (npx @predictefy/mcp depends on it)', () => {
    const cli = readFileSync(fileURLToPath(new URL('../src/cli.ts', import.meta.url)), 'utf8');
    expect(cli.startsWith('#!/usr/bin/env node')).toBe(true);
  });

  it('package.json exposes the predictefy-mcp bin pointing at the built cli', () => {
    const manifest = JSON.parse(
      readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'),
    ) as { bin?: Record<string, string>; version: string };
    expect(manifest.bin?.['predictefy-mcp']).toBe('./dist/cli.js');
    // The server handshake version must track the published version.
    expect(pkg.VERSION).toBe(manifest.version);
  });

  // beta.5 shipped with no homepage, repository, or bugs, so npm rendered no links home and
  // no way to report a defect. The source repo is private, so `bugs` names the support desk.
  it('package.json carries the publish metadata npm renders', () => {
    const manifest = JSON.parse(
      readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'),
    ) as {
      description?: string;
      mcpName?: string;
      keywords?: string[];
      homepage?: string;
      repository?: { type?: string; url?: string; directory?: string };
      bugs?: { url?: string; email?: string };
    };
    expect(manifest.description).toBe(
      "Predictefy's MCP server for prediction market data: markets, order books and prices from 15+ venues, including Polymarket and Kalshi. Live trading is off by default.",
    );
    expect(manifest.mcpName).toBe('com.predictefy/prediction-markets');
    expect(manifest.keywords).toEqual([
      'mcp',
      'mcp-server',
      'model-context-protocol',
      'prediction-markets',
      'polymarket',
      'kalshi',
    ]);
    expect(manifest.homepage).toBe('https://predictefy.com');
    expect(manifest.repository).toEqual({
      type: 'git',
      url: 'git+https://github.com/Predictefy/predictefy-sdk.git',
      directory: 'packages/mcp',
    });
    expect(manifest.bugs?.email).toBe('support@predictefy.com');
    expect(manifest.bugs?.url).toBe('https://docs.predictefy.com/guides/support/');
  });
});

describe('public exports', () => {
  it('exposes the server factory and the venue registry', () => {
    expect(typeof pkg.createMcpServer).toBe('function');
    expect(typeof pkg.optionsFromEnv).toBe('function');
    // The 16 SERVED venues: the dark smarkets row stays in VENUES but never in this list.
    expect(pkg.PRODUCT_VENUES).toHaveLength(16);
    expect(pkg.PRODUCT_VENUES).not.toContain('smarkets');
  });
});
