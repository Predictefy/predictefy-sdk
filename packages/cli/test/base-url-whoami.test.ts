// The custom API address (--base-url, PREDICTEFY_API_URL) and the scopes `whoami` reports. Requests
// run through the REAL SDK client over a fake fetch, so each URL proves where the key was sent.
import { describe, expect, it, jest } from '@jest/globals';
import { DEFAULT_BASE_URL } from '@predictefy/sdk';
import { UsageError } from '../src/args.js';
import { apiBaseUrl } from '../src/config.js';
import { runCli } from '../src/index.js';

const KEY = 'pk_test_base_url';
const STAGING = 'https://staging.example.com';

async function run(argv: string[], env: NodeJS.ProcessEnv = {}, data: unknown = { scopes: [] }) {
  const urls: string[] = [];
  const webSocket = jest.fn();
  let stdout = '';
  let stderr = '';
  const code = await runCli(argv, {
    env: { PREDICTEFY_API_KEY: KEY, ...env },
    homedir: () => '/nonexistent-predictefy-home',
    fetch: async (input) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ success: true, data }), {
        headers: { 'content-type': 'application/json' },
      });
    },
    webSocket: webSocket as never,
    stdout: (text) => (stdout += text),
    stderr: (text) => (stderr += text),
  });
  return { code, urls, stdout, stderr, webSocket };
}

describe('custom API address', () => {
  it('defaults to the hosted API and ignores a blank variable', () => {
    expect(apiBaseUrl({})).toBe(DEFAULT_BASE_URL);
    expect(apiBaseUrl({ PREDICTEFY_API_URL: '  ' })).toBe(DEFAULT_BASE_URL);
    expect(apiBaseUrl({ PREDICTEFY_API_URL: 'https://DATA.predictefy.com:443/' })).toBe(
      DEFAULT_BASE_URL,
    );
  });

  it('accepts plain http only on loopback', () => {
    for (const url of ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://[::1]:3000']) {
      expect(apiBaseUrl({}, url)).toBe(url);
    }
  });

  it.each([
    'http://staging.example.com',
    'http://localhost.evil.test',
    'staging.example.com',
    'ftp://staging.example.com',
    'https://user:hunter2@staging.example.com',
    'https://staging.example.com?key=hunter2',
    'https://staging.example.com#',
    'https://staging.example.com/a b',
  ])('refuses %s before any request, without echoing it', async (url) => {
    expect(() => apiBaseUrl({}, url)).toThrow(UsageError);
    for (const command of ['whoami', 'status', 'doctor']) {
      const result = await run([command], { PREDICTEFY_API_URL: url });
      expect(result.code).toBe(2);
      expect(result.urls).toEqual([]);
      expect(result.stderr).toContain('PREDICTEFY_API_URL');
      expect(result.stdout + result.stderr).not.toContain('hunter2');
    }
  });

  it('refuses a blank --base-url instead of falling back to production', async () => {
    const result = await run(['whoami', '--base-url', '']);
    expect(result).toMatchObject({ code: 2, urls: [] });
    expect(result.stderr).toContain('--base-url');
  });

  it('sends status and authenticated calls to PREDICTEFY_API_URL', async () => {
    const env = { PREDICTEFY_API_URL: `${STAGING}/` };
    expect((await run(['status'], env)).urls).toEqual([`${STAGING}/status`]);
    expect((await run(['whoami'], env)).urls).toEqual([`${STAGING}/v1/auth/scopes`]);
  });

  it('lets --base-url win over the variable, before or after the command', async () => {
    const env = { PREDICTEFY_API_URL: 'https://other.example.com' };
    for (const argv of [
      ['--base-url', STAGING, 'whoami'],
      ['whoami', '--base-url', STAGING],
    ]) {
      expect((await run(argv, env)).urls).toEqual([`${STAGING}/v1/auth/scopes`]);
    }
  });

  it('never sends a custom deployment key to hosted execution', async () => {
    const result = await run(['trade', 'doctor', '--base-url', STAGING]);
    expect(result.urls).toEqual([`${STAGING}/v1/auth/scopes`]);
    expect(result.stdout).toContain('EXEC_BASE_URL_REQUIRED');
  });

  it('refuses watch, because the stream is always the hosted one', async () => {
    const argv = ['watch', 'arbitrage'];
    const result = await run(argv, { PREDICTEFY_API_URL: STAGING });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('watch streams only from the hosted API');
    expect(result.webSocket).not.toHaveBeenCalled();
  });

  it('leaves local commands working when the address is bad', async () => {
    const result = await run(['skill', 'install', '--dry-run'], { PREDICTEFY_API_URL: 'bad' });
    expect(result.code).toBe(0);
  });
});

describe('whoami', () => {
  it('prints the scopes on the key', async () => {
    const result = await run(['whoami'], {}, { scopes: ['read', 'trade'] });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('API key: valid\nScopes: read, trade\n');
    expect(result.stdout).toContain(`Credits and usage: GET ${DEFAULT_BASE_URL}/v1/usage\n`);
    expect(result.urls).toEqual([`${DEFAULT_BASE_URL}/v1/auth/scopes`]);
  });

  it('prints the staging usage URL when --base-url is set', async () => {
    const result = await run(['whoami', '--base-url', STAGING], {}, { scopes: ['read'] });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`Credits and usage: GET ${STAGING}/v1/usage\n`);
    expect(result.urls).toEqual([`${STAGING}/v1/auth/scopes`]);
  });

  it('writes the API envelope unchanged with --json', async () => {
    const data = { scopes: ['read'] };
    const result = await run(['whoami', '--json'], {}, data);
    expect(result.stdout).toBe(JSON.stringify({ success: true, data }));
  });
});
