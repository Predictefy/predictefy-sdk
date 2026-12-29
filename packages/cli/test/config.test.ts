import { afterEach, describe, expect, it } from '@jest/globals';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runCli } from '../src/index.js';
import { loadTradingEnabled } from '../src/config.js';
import { harness, mockSdk } from './helpers.js';

const homes: string[] = [];

afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

async function home(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'predictefy-cli-config-'));
  homes.push(path);
  return path;
}

describe('config', () => {
  it('initializes a commented template under PREDICTEFY_HOME', async () => {
    const root = await home();
    const { client } = mockSdk();
    const { deps } = harness(client, { env: { PREDICTEFY_HOME: root } });
    expect(await runCli(['config', 'init'], deps)).toBe(0);
    const file = await readFile(join(root, 'config.toml'), 'utf8');
    expect(file).toContain('# Predictefy CLI config');
    expect(file).toContain('api_key = ""');
    expect(file).toContain('[trading]');
    expect(file).toContain('enabled = false');
  });

  it('creates a private config directory and file', async () => {
    const root = join(await home(), 'config-dir');
    const { client } = mockSdk();
    const { deps } = harness(client, { env: { PREDICTEFY_HOME: root } });

    expect(await runCli(['config', 'init'], deps)).toBe(0);
    expect((await stat(root)).mode & 0o777).toBe(0o700);
    expect((await stat(join(root, 'config.toml'))).mode & 0o777).toBe(0o600);
  });

  it('redacts every api_key assignment and preserves trailing comments', async () => {
    const root = await home();
    const source = [
      'api_key = "pfy_test_\\"#private_suffix" # double-quoted',
      "  api_key = 'pfy_test_single' # single-quoted",
      '\tapi_key=pfy_test_unquoted# unquoted',
      '# api_key = "example"',
      '',
    ].join('\r\n');
    await writeFile(join(root, 'config.toml'), source);
    const { client } = mockSdk();
    const { deps, stdout } = harness(client, { env: { PREDICTEFY_HOME: root } });
    expect(await runCli(['config', 'show'], deps)).toBe(0);
    expect(stdout.join('')).toBe(
      [
        'api_key = "REDACTED" # double-quoted',
        '  api_key = "REDACTED" # single-quoted',
        '\tapi_key="REDACTED"# unquoted',
        '# api_key = "example"',
        '',
      ].join('\r\n'),
    );
  });

  it('redacts an api_key that follows a UTF-8 BOM', async () => {
    const root = await home();
    await writeFile(join(root, 'config.toml'), '\uFEFFapi_key = "pfy_test_bom_secret" # bom\n');
    const { client } = mockSdk();
    const { deps, stdout } = harness(client, { env: { PREDICTEFY_HOME: root } });
    expect(await runCli(['config', 'show'], deps)).toBe(0);
    const shown = stdout.join('');
    expect(shown).not.toContain('pfy_test_bom_secret');
    expect(shown).toBe('\uFEFFapi_key = "REDACTED" # bom\n');
  });

  it('redacts an api_key preceded or padded by Unicode horizontal whitespace such as NBSP', async () => {
    const root = await home();
    await writeFile(
      join(root, 'config.toml'),
      '\u00A0api_key\u00A0=\u00A0"pfy_test_nbsp_secret" # nbsp\n',
    );
    const { client } = mockSdk();
    const { deps, stdout } = harness(client, { env: { PREDICTEFY_HOME: root } });
    expect(await runCli(['config', 'show'], deps)).toBe(0);
    const shown = stdout.join('');
    expect(shown).not.toContain('pfy_test_nbsp_secret');
    expect(shown).toBe('\u00A0api_key\u00A0=\u00A0"REDACTED" # nbsp\n');
  });
});

describe('loadTradingEnabled TOML section comments', () => {
  it('reads trading.enabled when section header has an inline comment', async () => {
    const root = await home();
    await writeFile(
      join(root, 'config.toml'),
      'api_key = ""\n\n[trading] # comment\nenabled = true\n',
    );
    expect(await loadTradingEnabled({ PREDICTEFY_HOME: root }, root)).toBe(true);
  });

  it('reads trading.enabled when section header has trailing whitespace before comment', async () => {
    const root = await home();
    await writeFile(
      join(root, 'config.toml'),
      'api_key = ""\n\n[trading]   # whitespace then comment\nenabled = true\n',
    );
    expect(await loadTradingEnabled({ PREDICTEFY_HOME: root }, root)).toBe(true);
  });

  it('reads trading.enabled when section header has no comment (baseline)', async () => {
    const root = await home();
    await writeFile(join(root, 'config.toml'), 'api_key = ""\n\n[trading]\nenabled = true\n');
    expect(await loadTradingEnabled({ PREDICTEFY_HOME: root }, root)).toBe(true);
  });

  it('returns false when trading.enabled is false under a commented section header', async () => {
    const root = await home();
    await writeFile(join(root, 'config.toml'), '[trading] # disabled section\nenabled = false\n');
    expect(await loadTradingEnabled({ PREDICTEFY_HOME: root }, root)).toBe(false);
  });

  it('returns false when config file is absent', async () => {
    const root = await home();
    expect(await loadTradingEnabled({ PREDICTEFY_HOME: root }, root)).toBe(false);
  });

  it('returns false when [[profiles]] follows [trading] (array-of-tables resets section)', async () => {
    const root = await home();
    await writeFile(
      join(root, 'config.toml'),
      '[trading] # no trading opt-in\n[[profiles]]\nenabled = true\n',
    );
    expect(await loadTradingEnabled({ PREDICTEFY_HOME: root }, root)).toBe(false);
  });

  it('returns false when [[profiles]] with inline comment follows [trading]', async () => {
    const root = await home();
    await writeFile(
      join(root, 'config.toml'),
      '[trading]\n[[profiles]] # comment\nenabled = true\n',
    );
    expect(await loadTradingEnabled({ PREDICTEFY_HOME: root }, root)).toBe(false);
  });

  it('returns false when [[profiles."desk[1]"]] (quoted key with ]) follows [trading]', async () => {
    const root = await home();
    await writeFile(
      join(root, 'config.toml'),
      '[trading]\n[[profiles."desk[1]"]]\nenabled = true\n',
    );
    expect(await loadTradingEnabled({ PREDICTEFY_HOME: root }, root)).toBe(false);
  });

  it('returns false when [profiles."desk[1]"] (quoted key with ]) follows [trading]', async () => {
    const root = await home();
    await writeFile(join(root, 'config.toml'), '[trading]\n[profiles."desk[1]"]\nenabled = true\n');
    expect(await loadTradingEnabled({ PREDICTEFY_HOME: root }, root)).toBe(false);
  });
});

describe('local credential boundaries', () => {
  it.each([
    'api_key = "first-key"\napi_key = "second-key"',
    'api_key = "first-key"\n"api_key" = "second-key"',
    'api_key = unquoted',
    '[other]\napi_key = "other-key"',
  ])('never authenticates with an ambiguous or malformed key (%#)', async (source) => {
    const root = await home();
    await writeFile(join(root, 'config.toml'), source);
    const { client, top } = mockSdk();
    const { deps, stdout, stderr } = harness(client, { env: { PREDICTEFY_HOME: root } });
    expect(await runCli(['venues', 'metrics'], deps)).toBe(2);
    expect(top.fetchVenueMetrics).not.toHaveBeenCalled();
    expect(stdout).toEqual([]);
    expect(stderr.join('')).not.toMatch(/first-key|other-key|second-key|unquoted/);
  });

  it('hides venue credentials mistakenly saved in the config', async () => {
    const root = await home();
    await writeFile(
      join(root, 'config.toml'),
      '[venue]\napi_secret = "hidden"\napi_passphrase = "hidden"\nprivate_key = "hidden"\n',
    );
    const { deps, stdout } = harness(mockSdk().client, { env: { PREDICTEFY_HOME: root } });
    expect(await runCli(['config', 'show'], deps)).toBe(0);
    expect(stdout.join('')).not.toContain('hidden');
    expect(stdout.join('')).toContain('[venue]');
  });
});
