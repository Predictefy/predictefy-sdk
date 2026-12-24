// Adversarial boundary tests for CLI argument, config, and runtime-origin parsing (board #12).
// Each block pins one fail-open path that used to accept a value silently.
import { afterEach, describe, expect, it } from '@jest/globals';
import { InvalidArgumentError } from 'commander';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { PredictefyOptions } from '@predictefy/sdk';
import { jsonArgument, keyValue, UsageError } from '../src/args.js';
import { configPath, execBaseUrl, loadApiKey, loadTradingEnabled } from '../src/config.js';
import { installSkill } from '../src/skill.js';
import { runCli } from '../src/index.js';
import { harness, mockSdk } from './helpers.js';

const homes: string[] = [];

afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

async function home(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'predictefy-cli-bounds-'));
  homes.push(path);
  return path;
}

describe('keyValue keeps numbers lossless', () => {
  // JSON.parse('1e999') is Infinity, which JSON.stringify sends as null.
  it('keeps an overflowing number as its literal string', () => {
    expect(keyValue('amount=1e999')).toEqual({ amount: '1e999' });
    expect(keyValue('amount=-1e999')).toEqual({ amount: '-1e999' });
  });

  // A 77-digit Polymarket token ID would otherwise collapse to a rounded float.
  it('keeps an integer beyond 2^53 as its literal string', () => {
    const tokenId = '71321045679252212594626385532706912750332728571942532289631379312455583992563';
    expect(keyValue(`tokenId=${tokenId}`)).toEqual({ tokenId });
    expect(keyValue('nonce=9007199254740993')).toEqual({ nonce: '9007199254740993' });
  });

  it('still parses safe numbers, booleans, null, and plain strings', () => {
    expect(keyValue('n=9007199254740991')).toEqual({ n: 9007199254740991 });
    expect(keyValue('f=0.25')).toEqual({ f: 0.25 });
    expect(keyValue('b=false')).toEqual({ b: false });
    expect(keyValue('z=null')).toEqual({ z: null });
    expect(keyValue('s=NaN')).toEqual({ s: 'NaN' });
  });

  it('rejects a nested non-finite or unsafe number instead of corrupting it', () => {
    expect(() => keyValue('meta={"x":1e999}')).toThrow(InvalidArgumentError);
    expect(() => keyValue('meta=[1,[2,-1e400]]')).toThrow(InvalidArgumentError);
    expect(() => keyValue('meta={"id":12345678901234567890}')).toThrow(InvalidArgumentError);
  });

  it('accepts nested safe values, sparse-free arrays, and quoted big IDs', () => {
    expect(keyValue('meta={"id":"12345678901234567890","n":[1,null,"x"]}')).toEqual({
      meta: { id: '12345678901234567890', n: [1, null, 'x'] },
    });
  });
});

describe('jsonArgument rejects lossy numbers', () => {
  it('rejects Infinity bounds that would serialize as null filters', () => {
    expect(() => jsonArgument('{"minVolume":1e999}', 'criteria')).toThrow(UsageError);
    expect(() => jsonArgument('[{"price":-1e309}]', '--markets')).toThrow(UsageError);
  });

  it('rejects integers beyond 2^53 and names the argument', () => {
    expect(() => jsonArgument('{"id":9007199254740993}', 'criteria')).toThrow(/^criteria: .*2\^53/);
  });

  it('keeps invalid JSON and bad types on the existing message', () => {
    expect(() => jsonArgument('', 'criteria')).toThrow('criteria must be valid JSON');
    expect(() => jsonArgument('{bad}', 'criteria')).toThrow('criteria must be valid JSON');
    expect(jsonArgument('null', 'criteria')).toBeNull();
    expect(jsonArgument('{"a":[true,"x",0.5,-0]}', 'criteria')).toEqual({
      a: [true, 'x', 0.5, -0],
    });
  });
});

describe('configPath requires an absolute config directory', () => {
  it('rejects a relative or unexpanded PREDICTEFY_HOME', () => {
    expect(() => configPath({ PREDICTEFY_HOME: 'relative/dir' }, '/home/user')).toThrow(/absolute/);
    expect(() => configPath({ PREDICTEFY_HOME: '~/predictefy' }, '/home/user')).toThrow(/absolute/);
  });

  it('rejects a blank home directory instead of reading ./.predictefy', () => {
    expect(() => configPath({}, '')).toThrow(/absolute/);
    expect(() => configPath({ PREDICTEFY_HOME: '   ' }, '')).toThrow(/absolute/);
  });

  it('still resolves absolute roots and ignores a blank PREDICTEFY_HOME', () => {
    expect(configPath({ PREDICTEFY_HOME: '/opt/pfy' }, '/home/user')).toBe('/opt/pfy/config.toml');
    expect(configPath({ PREDICTEFY_HOME: ' ' }, '/home/user')).toBe(
      '/home/user/.predictefy/config.toml',
    );
  });

  it('does not touch the config path when the env API key is set', async () => {
    expect(await loadApiKey({ PREDICTEFY_API_KEY: 'pfy_env' }, '')).toBe('pfy_env');
  });
});

describe('loadTradingEnabled fails closed on ambiguous TOML', () => {
  async function enabled(source: string): Promise<boolean> {
    const root = await home();
    await writeFile(join(root, 'config.toml'), source);
    return loadTradingEnabled({ PREDICTEFY_HOME: root }, root);
  }

  it('returns false for a duplicate enabled key (invalid TOML)', async () => {
    expect(await enabled('[trading]\nenabled = true\nenabled = false\n')).toBe(false);
  });

  it('returns false when a malformed enabled precedes a valid one', async () => {
    expect(await enabled('[trading]\nenabled = "yes"\nenabled = true\n')).toBe(false);
  });

  it('returns false for a duplicate [trading] table', async () => {
    expect(await enabled('[trading]\nenabled = true\n[other]\n[trading]\nenabled = true\n')).toBe(
      false,
    );
  });

  it('still returns true for one valid opt-in', async () => {
    expect(await enabled('[trading]\nenabled = true # opt in\n')).toBe(true);
  });

  it('does not count a commented-out enabled line', async () => {
    expect(await enabled('[trading]\n# enabled = false\nenabled = true\n')).toBe(true);
  });

  // TOML treats quoted and bare keys as the same key, so each of these repeats an assignment.
  it.each([
    ['a double-quoted duplicate key', '[trading]\nenabled = true\n"enabled" = false\n'],
    ['a single-quoted duplicate key', "[trading]\nenabled = true\n'enabled' = false\n"],
    ['an escaped duplicate key', '[trading]\nenabled = true\n"en\\u0061bled" = false\n'],
    ['a root dotted duplicate', 'trading.enabled = false\n[trading]\nenabled = true\n'],
    ['a quoted dotted duplicate', '"trading"."enabled" = false\n[trading]\nenabled = true\n'],
    ['a double-quoted duplicate table', '[trading]\nenabled = true\n["trading"]\n'],
    ['a single-quoted duplicate table', "[trading]\nenabled = true\n[ 'trading' ]\n"],
    ['an array-of-tables conflict', '[trading]\nenabled = true\n[[trading]]\n'],
    ['an inline-table conflict', 'trading = { enabled = false }\n[trading]\nenabled = true\n'],
    ['a nested enabled table', '[trading]\nenabled = true\n[trading.enabled]\n'],
    ['a dotted enabled subkey', '[trading]\nenabled = true\nenabled.x = 1\n'],
    ['an unparseable header', '[trading]\nenabled = true\n["tr]\nenabled = false\n'],
    ['an unparseable key line', '[trading]\nenabled = true\n"enab = false\n'],
    ['a fake table inside a multi-line string', 'note = """\n[trading]\nenabled = true\n"""\n'],
    ['a lone carriage return', '[trading]\n# note\renabled = true\n'],
  ])('returns false for %s', async (_label, source) => {
    expect(await enabled(source)).toBe(false);
  });

  it('returns false when the only opt-in is a root dotted key', async () => {
    expect(await enabled('trading.enabled = true\n')).toBe(false);
  });

  it('accepts one quoted-equivalent opt-in and ignores sub-table keys', async () => {
    expect(await enabled('[ "trading" ] # t\n\'enabled\' = true\n')).toBe(true);
    expect(await enabled('[trading]\nenabled = true\n[trading.limits]\nenabled = false\n')).toBe(
      true,
    );
  });
});

describe('config show redacts every api_key form', () => {
  async function show(source: string): Promise<string> {
    const root = await home();
    await writeFile(join(root, 'config.toml'), source);
    const { client } = mockSdk();
    const { deps, stdout } = harness(client, { env: { PREDICTEFY_HOME: root } });
    expect(await runCli(['config', 'show'], deps)).toBe(0);
    return stdout.join('');
  }

  it('redacts a value with trailing garbage the precise pattern misses', async () => {
    const shown = await show('api_key = "pfy_secret_one" trailing\n');
    expect(shown).not.toContain('pfy_secret_one');
    expect(shown).toBe('api_key = "REDACTED"\n');
  });

  it('redacts quoted key names', async () => {
    const shown = await show('"api_key" = "pfy_secret_two"\n\'api_key\' = pfy secret three\n');
    expect(shown).not.toContain('pfy_secret_two');
    expect(shown).not.toContain('secret three');
  });

  it('redacts multi-line basic and literal strings', async () => {
    const shown = await show(
      'api_key = """\npfy_secret_four\n"""\nx = 1\napi_key = \'\'\'\npfy_secret_five\n\'\'\'\n',
    );
    expect(shown).not.toContain('pfy_secret_four');
    expect(shown).not.toContain('pfy_secret_five');
    expect(shown).toBe('api_key = "REDACTED"\nx = 1\napi_key = "REDACTED"\n');
  });

  // Gemini R1 P1 (a): `\"""` is an escaped quote, not the closing delimiter.
  it('does not close a multi-line basic string on an escaped quote', async () => {
    const shown = await show('api_key = """a\\"""\npfy_secret_six\n"""\nx = 1\n');
    expect(shown).not.toContain('pfy_secret_six');
    expect(shown).toBe('api_key = "REDACTED"\nx = 1\n');
  });

  // Gemini R1 P1 (b): an unterminated multi-line string hides every line after it.
  it.each([
    ['basic', 'api_key = """\npfy_secret_seven\npfy_secret_eight\n'],
    ['literal', "api_key = '''pfy_secret_seven\npfy_secret_eight"],
    ['escaped-only close', 'api_key = """\\"""\npfy_secret_seven\npfy_secret_eight\\"""\n'],
  ])('fails closed on an unterminated multi-line %s string', async (_label, source) => {
    const shown = await show(source);
    expect(shown).not.toContain('pfy_secret_seven');
    expect(shown).not.toContain('pfy_secret_eight');
    expect(shown).toBe('api_key = "REDACTED"\n');
  });

  // Gemini R1 P1 (c): `#` inside an unclosed quote is part of the value, not a comment.
  it.each([
    ['double', 'api_key = "pfy_a#pfy_secret_nine\n'],
    ['single', "api_key = 'pfy_a#pfy_secret_nine\n"],
    ['escaped close', 'api_key = "pfy_a\\"#pfy_secret_nine\n'],
    ['bare with quote', 'api_key = pfy_a"#pfy_secret_nine\n'],
    ['bare with apostrophe', "api_key = pfy_a'#pfy_secret_nine\n"],
  ])('fails closed on an unclosed %s quote holding #', async (_label, source) => {
    const shown = await show(source);
    expect(shown).not.toContain('pfy_secret_nine');
    expect(shown).toBe('api_key = "REDACTED"\n');
  });

  it('redacts a key that follows a lone carriage return', async () => {
    const shown = await show('x = 1\rapi_key = "pfy_secret_ten"\n');
    expect(shown).not.toContain('pfy_secret_ten');
  });

  it('keeps a real comment after a closed value', async () => {
    expect(await show('api_key = "pfy_a#b" # mine\napi_key = pfy_c # bare\n')).toBe(
      'api_key = "REDACTED" # mine\napi_key = "REDACTED" # bare\n',
    );
  });

  it('leaves comments and other keys alone', async () => {
    const source = '# api_key = "example"\nother_api_key_hint = "keep"\n';
    expect(await show(source)).toBe(source);
  });
});

describe('execBaseUrl validates the execution origin', () => {
  it('returns undefined when unset or blank', () => {
    expect(execBaseUrl({})).toBeUndefined();
    expect(execBaseUrl({ PREDICTEFY_EXEC_BASE_URL: '  ' })).toBeUndefined();
  });

  it('accepts https origins and loopback http for local development', () => {
    expect(execBaseUrl({ PREDICTEFY_EXEC_BASE_URL: ' https://exec.example.com ' })).toBe(
      'https://exec.example.com',
    );
    expect(execBaseUrl({ PREDICTEFY_EXEC_BASE_URL: 'https://exec.example.com/v2/' })).toBe(
      'https://exec.example.com/v2/',
    );
    expect(execBaseUrl({ PREDICTEFY_EXEC_BASE_URL: 'http://localhost:8787' })).toBe(
      'http://localhost:8787',
    );
    expect(execBaseUrl({ PREDICTEFY_EXEC_BASE_URL: 'http://127.0.0.1:8787' })).toBe(
      'http://127.0.0.1:8787',
    );
    expect(execBaseUrl({ PREDICTEFY_EXEC_BASE_URL: 'http://[::1]:8787' })).toBe(
      'http://[::1]:8787',
    );
  });

  it.each([
    ['plain http to a remote host', 'http://exec.example.com'],
    ['a missing scheme', 'exec.example.com'],
    ['a non-http scheme', 'ftp://exec.example.com'],
    ['a javascript URL', 'javascript:alert(1)'],
    ['embedded credentials', 'https://user:pass@exec.example.com'],
    ['a query string', 'https://exec.example.com?token=x'],
    ['a fragment', 'https://exec.example.com#frag'],
    ['a bare trailing ?', 'https://exec.example.com?'],
    ['a bare trailing #', 'https://exec.example.com#'],
    ['a bare ? after a path', 'https://exec.example.com/v2/?'],
    ['embedded whitespace', 'https://exec.example.com/v 2'],
    ['an embedded tab', 'https://exec.exa\tmple.com'],
    ['an embedded newline', 'https://exec.example.com/\nx'],
    ['a control char', 'https://exec.example.com/\u0000'],
    ['garbage', 'not a url'],
  ])('rejects %s', (_label, value) => {
    expect(() => execBaseUrl({ PREDICTEFY_EXEC_BASE_URL: value })).toThrow(UsageError);
  });

  it('never echoes embedded credentials in the error', () => {
    expect(() =>
      execBaseUrl({ PREDICTEFY_EXEC_BASE_URL: 'https://user:hunter2@exec.example.com' }),
    ).toThrow(expect.objectContaining({ message: expect.not.stringContaining('hunter2') }));
  });

  it('exits 2 before any request when the CLI sees an insecure origin', async () => {
    const { client } = mockSdk();
    let created: PredictefyOptions | undefined;
    const { deps, stderr } = harness(client, {
      env: { PREDICTEFY_API_KEY: 'pfy_test_key', PREDICTEFY_EXEC_BASE_URL: 'http://evil.test' },
      createClient: (options) => {
        created = options;
        return client;
      },
    });
    expect(await runCli(['exec', 'venues'], deps)).toBe(2);
    expect(created).toBeUndefined();
    expect(stderr.join('')).toContain('PREDICTEFY_EXEC_BASE_URL');
  });

  it('passes a valid origin through to the SDK', async () => {
    const { client } = mockSdk();
    let created: PredictefyOptions | undefined;
    const { deps } = harness(client, {
      env: { PREDICTEFY_API_KEY: 'pfy_test_key', PREDICTEFY_EXEC_BASE_URL: 'https://exec.test' },
      createClient: (options) => {
        created = options;
        return client;
      },
    });
    await runCli(['exec', 'venues'], deps);
    expect(created?.execBaseUrl).toBe('https://exec.test');
  });

  it('opts out of the hosted default when no origin is configured', async () => {
    const { client } = mockSdk();
    let created: PredictefyOptions | undefined;
    const { deps } = harness(client, {
      env: { PREDICTEFY_API_KEY: 'pfy_test_key' },
      createClient: (options) => {
        created = options;
        return client;
      },
    });
    await runCli(['feeds', 'list'], deps);
    expect(created).toBeDefined();
    expect(created?.execBaseUrl).toBeNull();
  });
});

describe('installSkill requires an absolute home', () => {
  it('refuses a blank or relative home instead of writing into the cwd', async () => {
    await expect(installSkill('', { agents: true, dryRun: true })).rejects.toThrow(/absolute/);
    await expect(installSkill('rel/home', { agents: true, dryRun: true })).rejects.toThrow(
      /absolute/,
    );
  });

  it('throws a UsageError so the CLI exits 2, matching configPath', async () => {
    await expect(installSkill('', { agents: true, dryRun: true })).rejects.toThrow(UsageError);
    await expect(installSkill('rel/home', { dryRun: true })).rejects.toThrow(UsageError);
    const { client } = mockSdk();
    const { deps, stderr } = harness(client, { homedir: () => 'rel/home' });
    expect(await runCli(['skill', 'install', '--agents', '--dry-run'], deps)).toBe(2);
    expect(stderr.join('')).toContain('absolute');
  });

  it('still plans targets under an absolute home', async () => {
    const root = await home();
    const result = await installSkill(root, { agents: true, dryRun: true });
    expect(result.targets).toEqual([join(root, '.agents', 'skills', 'predictefy-cli', 'SKILL.md')]);
  });
});

describe('CLI boundary failures', () => {
  it.each(['/tmp/\0invalid', '/tmp/bad\npath'])(
    'rejects control characters in config paths as usage errors %#',
    async (root) => {
      const { deps, stdout, stderr } = harness(mockSdk().client, {
        env: { PREDICTEFY_HOME: root },
      });
      expect(await runCli(['config', 'show'], deps)).toBe(2);
      expect(stdout).toEqual([]);
      expect(stderr.join('')).not.toContain(root);
    },
  );

  it.each([
    'https:exec.test',
    'https:///exec.test',
    'https://exec.test\\other',
    'https://@exec.test',
  ])('rejects ambiguous execution URLs %#', (raw) => {
    expect(() => execBaseUrl({ PREDICTEFY_EXEC_BASE_URL: raw })).toThrow(UsageError);
  });

  it('rejects a malformed bearer value before SDK construction without echoing it', async () => {
    const { deps, stdout, stderr } = harness(mockSdk().client, {
      env: { PREDICTEFY_API_KEY: 'pfy_test\ninvalid' },
      createClient: () => {
        throw new Error('unexpected request');
      },
    });
    expect(await runCli(['venues', 'metrics', '--json'], deps)).toBe(2);
    expect(stdout).toEqual([]);
    expect(stderr.join('')).not.toContain('pfy_test');
  });

  it('does not enable trading on an unparseable line inside the opt-in table', async () => {
    const root = await home();
    await writeFile(join(root, 'config.toml'), '[trading]\nenabled false\nenabled = true\n');
    expect(await loadTradingEnabled({ PREDICTEFY_HOME: root }, root)).toBe(false);
  });

  it.each([
    '"api\\u005fkey" = "pfy_sensitive"',
    '"api\\U0000005fkey" = "pfy_sensitive"',
    'note = 1\u2028api_key = "pfy_sensitive"',
    'account.api_key = "pfy_sensitive"',
    'api_key = "first\u2028pfy_sensitive"',
    'api_key\u2029= "pfy_sensitive"',
  ])('never prints an escaped, dotted or split key value %#', async (source) => {
    const root = await home();
    await writeFile(join(root, 'config.toml'), source);
    const { deps, stdout } = harness(mockSdk().client, { env: { PREDICTEFY_HOME: root } });
    expect(await runCli(['config', 'show'], deps)).toBe(0);
    expect(stdout.join('')).not.toContain('pfy_sensitive');
  });

  it('bounds config bytes before printing, authenticating or enabling trading', async () => {
    const root = await home();
    const env = { PREDICTEFY_HOME: root };
    const source = 'api_key = "pfy_test"\n[trading]\nenabled = true\n#' + 'é'.repeat(512 * 1024);
    await writeFile(join(root, 'config.toml'), source);
    const { deps, stdout } = harness(mockSdk().client, { env });
    expect(await runCli(['config', 'show'], deps)).toBe(2);
    expect(stdout).toEqual([]);
    await expect(loadApiKey(env, root)).rejects.toThrow(UsageError);
    await expect(loadTradingEnabled(env, root)).rejects.toThrow(UsageError);
  });
});

it('exits 1 and withholds partial JSON when an API stream fails mid-body', async () => {
  let sent = false;
  const { deps, stdout } = harness(mockSdk().client, {
    fetch: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent) controller.error(new Error('connection interrupted'));
            else controller.enqueue(new TextEncoder().encode('{"partial":true}'));
            sent = true;
          },
        }),
        { status: 503 },
      ),
  });
  expect(await runCli(['status', '--json'], deps)).toBe(1);
  const error = JSON.parse(stdout.join(''));
  expect(error).toMatchObject({ success: false, error: { code: 'CLI_ERROR' } });
  expect(error).not.toHaveProperty('partial');
});
