// remote-env.test.ts - the hosted remote server's fail-closed boot checks
// and its config parsing. Forbidden variables refuse boot by name only; values never leak.
import { describe, it, expect } from '@jest/globals';
import {
  REMOTE_MAX_BODY_BYTES,
  REMOTE_MAX_CONCURRENT,
  assertRemoteBootEnv,
  forbiddenRemoteEnvNames,
  isForbiddenRemoteEnvName,
  remoteConfigFromEnv,
} from '../src/remote-env.js';

/** Variables a Cloud Run container and its base image carry, plus our own settings. */
const BENIGN_ENV = {
  PATH: '/usr/local/bin:/usr/bin',
  HOME: '/home/node',
  HOSTNAME: 'localhost',
  NODE_ENV: 'production',
  NODE_VERSION: '22.23.4',
  YARN_VERSION: '1.22.22',
  GIT_SHA: 'abc123',
  PORT: '8080',
  K_SERVICE: 'predictefy-mcp-remote',
  K_REVISION: 'predictefy-mcp-remote-00001-abc',
  K_CONFIGURATION: 'predictefy-mcp-remote',
  PREDICTEFY_API_URL: 'https://data.predictefy.com',
  PREDICTEFY_MCP_TIMEOUT_MS: '15000',
  PREDICTEFY_API_MAX_OFFSET: '10000',
  MCP_REMOTE_ALLOWED_ORIGINS: 'https://claude.ai,https://claude.com',
  MCP_READ_ONLY: 'true',
};

const FORBIDDEN = [
  'MCP_ENABLE_TRADE',
  'MCP_EXEC_BASE_URL',
  'MCP_EXEC_ALLOWED_HOSTS',
  'PREDICTEFY_API_KEY',
  'PREDICTEFY_EVM_PRIVATE_KEY',
  'PREDICTEFY_VENUE_CRED_KALSHI_KEY_ID',
  'PRIVATE_KEY',
  'POLYMARKET_PRIVATE_KEY',
  'KALSHI_PRIVATE_KEY',
  'KALSHI_API_KEY',
  'POLYMARKET_API_SECRET',
  'WALLET_ADDRESS',
  'HOT_WALLET',
  'EVM_MNEMONIC',
  'SEED_PHRASE',
  'STRIPE_SECRET_KEY',
  'BILLING_URL',
  'WEBHOOK_SECRET',
  'PAPER_ENGINE_URL',
  'TRADE_SERVICE_URL',
  'ENABLE_TRADING',
  'mcp_enable_trade',
  'polymarket_private_key',
];

describe('isForbiddenRemoteEnvName', () => {
  it.each(FORBIDDEN)('forbids %s', (name) => {
    expect(isForbiddenRemoteEnvName(name)).toBe(true);
  });

  it.each(Object.keys(BENIGN_ENV))('allows %s', (name) => {
    expect(isForbiddenRemoteEnvName(name)).toBe(false);
  });

  it.each(['', 'TRADER', 'PAPERS', 'STRIPED', 'TRADEMARK_OWNER'])(
    'does not over-match whole-word rules on %j',
    (name) => {
      expect(isForbiddenRemoteEnvName(name)).toBe(false);
    },
  );

  it.each([undefined, null, 42, {}])('treats the non-string %j as not forbidden', (name) => {
    expect(isForbiddenRemoteEnvName(name as unknown as string)).toBe(false);
  });
});

describe('assertRemoteBootEnv', () => {
  it('accepts a clean Cloud Run environment', () => {
    expect(() => assertRemoteBootEnv(BENIGN_ENV)).not.toThrow();
    expect(() => assertRemoteBootEnv({})).not.toThrow();
  });

  it.each(FORBIDDEN)('refuses to start with %s set, naming it but never its value', (name) => {
    const secret = 'value_that_must_never_be_echoed_123';
    let message = '';
    try {
      assertRemoteBootEnv({ ...BENIGN_ENV, [name]: secret });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/refuses to start/);
    expect(message).toContain(name);
    expect(message).not.toContain(secret);
  });

  it('refuses even an empty or "false" value: presence alone fails closed', () => {
    for (const value of ['', 'false', '0']) {
      expect(() => assertRemoteBootEnv({ MCP_ENABLE_TRADE: value })).toThrow(/MCP_ENABLE_TRADE/);
    }
  });

  it('lists every forbidden name present, sorted', () => {
    const env = { ...BENIGN_ENV, PRIVATE_KEY: 'x', MCP_ENABLE_TRADE: '1', MCP_EXEC_BASE_URL: 'y' };
    expect(forbiddenRemoteEnvNames(env)).toEqual([
      'MCP_ENABLE_TRADE',
      'MCP_EXEC_BASE_URL',
      'PRIVATE_KEY',
    ]);
  });

  it.each(['false', '0'])('refuses MCP_READ_ONLY=%s: hosted mode is always read-only', (value) => {
    expect(() => assertRemoteBootEnv({ MCP_READ_ONLY: value })).toThrow(/always read-only/);
  });

  it.each(['yes', '', ' '])('refuses the unparseable MCP_READ_ONLY %j', (value) => {
    expect(() => assertRemoteBootEnv({ MCP_READ_ONLY: value })).toThrow(/MCP_READ_ONLY/);
  });
});

describe('remoteConfigFromEnv', () => {
  it('applies the defaults', () => {
    const config = remoteConfigFromEnv({});
    expect(config).toEqual({
      port: 8080,
      host: '0.0.0.0',
      baseUrl: 'https://data.predictefy.com',
      timeoutMs: 15_000,
      allowedOrigins: new Set(),
      maxBodyBytes: REMOTE_MAX_BODY_BYTES,
      maxConcurrent: REMOTE_MAX_CONCURRENT,
    });
    expect(REMOTE_MAX_BODY_BYTES).toBe(64 * 1024);
  });

  it('reads every setting and trims a trailing slash from the API URL', () => {
    const config = remoteConfigFromEnv({
      PORT: '9090',
      MCP_REMOTE_HOST: '127.0.0.1',
      PREDICTEFY_API_URL: 'https://data.predictefy.com/',
      PREDICTEFY_MCP_TIMEOUT_MS: '5000',
      MCP_REMOTE_ALLOWED_ORIGINS: ' https://claude.ai , https://claude.com/ ,',
    });
    expect(config.port).toBe(9090);
    expect(config.host).toBe('127.0.0.1');
    expect(config.baseUrl).toBe('https://data.predictefy.com');
    expect(config.timeoutMs).toBe(5000);
    expect([...config.allowedOrigins]).toEqual(['https://claude.ai', 'https://claude.com']);
  });

  it('allows plain http only on loopback', () => {
    expect(remoteConfigFromEnv({ PREDICTEFY_API_URL: 'http://127.0.0.1:3000' }).baseUrl).toBe(
      'http://127.0.0.1:3000',
    );
    for (const url of ['http://data.predictefy.com', 'ftp://x.test', 'file:///etc/passwd']) {
      expect(() => remoteConfigFromEnv({ PREDICTEFY_API_URL: url })).toThrow(/must be https/);
    }
  });

  it('refuses a malformed or credentialed API URL without echoing it', () => {
    expect(() => remoteConfigFromEnv({ PREDICTEFY_API_URL: 'not a url' })).toThrow(
      'PREDICTEFY_API_URL is not a valid URL',
    );
    let message = '';
    try {
      remoteConfigFromEnv({ PREDICTEFY_API_URL: 'https://user:hunter2@data.predictefy.com' });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/must not embed credentials/);
    expect(message).not.toContain('hunter2');
  });

  it.each(['-1', '65536', '80.5', 'abc', '', ' ', '1e3x', 'Infinity', 'NaN'])(
    'refuses PORT=%j',
    (value) => {
      expect(() => remoteConfigFromEnv({ PORT: value })).toThrow(/PORT must be an integer/);
    },
  );

  it.each(['0', '15001', '-5', '1.5', 'abc', '', String(Number.MAX_SAFE_INTEGER * 2)])(
    'refuses PREDICTEFY_MCP_TIMEOUT_MS=%j (at most 15 s)',
    (value) => {
      expect(() => remoteConfigFromEnv({ PREDICTEFY_MCP_TIMEOUT_MS: value })).toThrow(
        /PREDICTEFY_MCP_TIMEOUT_MS must be an integer/,
      );
    },
  );

  it.each(['*', 'claude.ai', 'https://claude.ai/path', 'null', 'https://claude.ai?x=1'])(
    'refuses the allowed-origin entry %j',
    (value) => {
      expect(() => remoteConfigFromEnv({ MCP_REMOTE_ALLOWED_ORIGINS: value })).toThrow(
        /MCP_REMOTE_ALLOWED_ORIGINS/,
      );
    },
  );
});
