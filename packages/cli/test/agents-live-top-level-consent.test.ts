// Top-level `predictefy agents-live` consent flags and eligibility output. The nested
// `predictefy agents live` commands have the same rules in agents-live.test.ts.
import { describe, expect, it } from '@jest/globals';
import { runCli } from '../src/index.js';

const TERMS_HASH = 'ab'.repeat(32);
const TERMS_VERSION = '2026-12';
const HINT = 'predictefy agents-live eligibility';
const ACKNOWLEDGE = ['--acknowledge', 'I_ACCEPT_LIVE_TRADING_RISK'];
const VALID_CONSENT = ['--terms-version', TERMS_VERSION, '--terms-hash', TERMS_HASH];

interface RecordedCall {
  method: string;
  url: string;
  headers: Headers;
  body: unknown;
}

async function invoke(args: string[], data: Record<string, unknown> = {}, root = 'agents-live') {
  const calls: RecordedCall[] = [];
  let stdout = '';
  let stderr = '';
  const exitCode = await runCli([root, ...args], {
    env: {
      PREDICTEFY_API_URL: 'https://api.example.test',
      PREDICTEFY_API_KEY: 'pfy_test_top_level_consent_key',
    },
    homedir: () => '/nonexistent-predictefy-home',
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    fetch: async (input, init) => {
      const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({
        method: init?.method ?? 'GET',
        url: String(input),
        headers: new Headers(init?.headers),
        body,
      });
      return Response.json({ success: true, data });
    },
  });
  return { exitCode, stdout, stderr, calls };
}

const consent = (terms: string[]) =>
  invoke(['consent', ...terms, ...ACKNOWLEDGE, '--idempotency-key', 'consent-1']);

describe('predictefy agents-live eligibility', () => {
  const base = { eligible: false, currentTermsVersion: TERMS_VERSION };

  async function read(eligibility: Record<string, unknown>) {
    const json = await invoke(['eligibility', '--json'], { eligibility });
    expect(json.exitCode).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual({ success: true, data: { eligibility } });
    const human = await invoke(['eligibility'], { eligibility });
    expect(human.exitCode).toBe(0);
    expect(human.stderr).toBe('');
    expect(human.stdout).toMatch(/^currentTermsVersion +2026-12$/m);
    return human.stdout;
  }

  it.each(['agents-live', 'agents-v1.3'])(
    '%s sends one GET without an idempotency key',
    async (root) => {
      const res = await invoke(['eligibility'], { eligibility: base }, root);
      expect(res.exitCode).toBe(0);
      expect(res.calls).toHaveLength(1);
      expect(res.calls[0]?.method).toBe('GET');
      expect(res.calls[0]?.url).toBe('https://api.example.test/v1/agents/live/eligibility');
      expect(res.calls[0]?.headers.get('x-predictefy-agents-contract')).toBe('agents-v1.3');
      expect(res.calls[0]?.headers.has('idempotency-key')).toBe(false);
      expect(res.calls[0]?.body).toBeUndefined();
    },
  );

  it('prints the whole currentTermsHash, because users copy it into --terms-hash', async () => {
    const stdout = await read({ ...base, currentTermsHash: TERMS_HASH });
    expect(stdout).toContain(`currentTermsHash: ${TERMS_HASH}\n`);
  });

  it('prints the empty-value placeholder for a null currentTermsHash', async () => {
    const stdout = await read({ ...base, currentTermsHash: null });
    expect(stdout).toMatch(/^currentTermsHash +\u2014$/m);
  });

  it('does not invent currentTermsHash when the server omits it', async () => {
    expect(await read(base)).not.toContain('currentTermsHash');
  });
});

describe('predictefy agents-live consent', () => {
  it('sends valid terms unchanged', async () => {
    const res = await consent(VALID_CONSENT);
    expect(res.exitCode).toBe(0);
    expect(res.stderr).toBe('');
    expect(res.calls).toHaveLength(1);
    expect(res.calls[0]?.method).toBe('POST');
    expect(res.calls[0]?.url).toBe('https://api.example.test/v1/agents/live/consents');
    expect(res.calls[0]?.headers.get('idempotency-key')).toBe('consent-1');
    expect(res.calls[0]?.body).toEqual({
      termsVersion: TERMS_VERSION,
      termsHash: TERMS_HASH,
      acknowledge: 'I_ACCEPT_LIVE_TRADING_RISK',
    });
  });

  it.each([
    ['empty', ''],
    ['blank', ' '],
    ['null text', 'null'],
    ['62 characters', 'ab'.repeat(31)],
    ['65 characters', `${TERMS_HASH}a`],
    ['uppercase', TERMS_HASH.toUpperCase()],
    ['0x prefix', `0x${TERMS_HASH}`],
    ['sha256 prefix', `sha256:${TERMS_HASH}`],
    ['trailing newline', `${TERMS_HASH}\n`],
    ['leading space', ` ${TERMS_HASH}`],
    ['non-hex', 'g'.repeat(64)],
  ])('refuses a bad --terms-hash before any request: %s', async (_label, value) => {
    const res = await consent(['--terms-version', TERMS_VERSION, '--terms-hash', value]);
    expect(res.exitCode).toBe(2);
    expect(res.calls).toHaveLength(0);
    expect(res.stdout).toBe('');
    expect(res.stderr).toContain('--terms-hash must be 64 lowercase hex characters');
    expect(res.stderr).toContain(HINT);
    expect(res.stderr).toContain('currentTermsVersion and currentTermsHash');
  });

  it.each([
    ['blank', ' '],
    ['65 characters', 'v'.repeat(65)],
    ['control character', 'v1\u0007'],
  ])('refuses a bad --terms-version before any request: %s', async (_label, value) => {
    const res = await consent(['--terms-version', value, '--terms-hash', TERMS_HASH]);
    expect(res.exitCode).toBe(2);
    expect(res.calls).toHaveLength(0);
    expect(res.stderr).toContain('--terms-version must be 1 to 64 characters');
    expect(res.stderr).toContain(HINT);
    expect(res.stderr).toContain('currentTermsVersion and currentTermsHash');
  });

  it.each([
    ['--terms-hash', VALID_CONSENT.slice(0, 2)],
    ['--terms-version', VALID_CONSENT.slice(2)],
  ])('points to eligibility when %s is missing', async (flag, terms) => {
    const res = await consent(terms);
    expect(res.exitCode).toBe(2);
    expect(res.calls).toHaveLength(0);
    expect(res.stderr).toContain(flag);
    expect(res.stderr).toContain(HINT);
  });

  it('still refuses a repeated --terms-hash', async () => {
    const res = await consent([...VALID_CONSENT, '--terms-hash', 'cd'.repeat(32)]);
    expect(res.exitCode).toBe(2);
    expect(res.calls).toHaveLength(0);
    expect(res.stderr).toContain('Pass --terms-hash only once.');
  });

  it('--help says where to get the terms version and hash', async () => {
    const res = await invoke(['consent', '--help']);
    expect(res.exitCode).toBe(0);
    expect(res.calls).toHaveLength(0);
    expect(res.stdout).toContain(HINT);
    expect(res.stdout).toContain('currentTermsVersion and currentTermsHash');
  });
});
