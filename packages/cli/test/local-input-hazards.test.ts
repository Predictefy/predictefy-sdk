// Local mistakes that must stop before a request or a file write: a blank bridge flag (usually an
// unset shell variable), and a skill manifest path that is a symlink to another file.
import { afterEach, describe, expect, it } from '@jest/globals';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from '../src/index.js';
import { harness, mockSdk } from './helpers.js';

const KEY = { PREDICTEFY_API_KEY: 'pk_test' };

const QUOTE = ['bridge', 'quote', '--from-chain', '137', '--from-token', 'USDC'];
QUOTE.push('--from-amount', '1000000', '--from-address', '0xabc');
const PLAN = ['funding', 'transfer-plan', '--from-venue', 'hyperliquid', '--to-venue'];
PLAN.push('polymarket', '--amount', '100', '--owner', '0xabc');
const STATUS = ['bridge', 'status', '--tx-hash', '0xfeed'];

describe('blank optional funding flags', () => {
  // The API reads a blank value as "not supplied", so it would quote without the price limit or
  // pay the source address instead of the recipient the caller meant.
  it.each([
    [QUOTE, '--slippage'],
    [QUOTE, '--to-address'],
    [QUOTE, '--to-chain'],
    [QUOTE, '--to-token'],
    [QUOTE, '--to-venue'],
    [PLAN, '--slippage'],
    [PLAN, '--exchange'],
    [STATUS, '--from-chain'],
    [STATUS, '--to-chain'],
    [STATUS, '--bridge'],
  ])('%j refuses a blank %s before any request', async (args, flag) => {
    for (const blank of ['', '  ']) {
      const { client, funding } = mockSdk();
      const { deps, stderr } = harness(client, { env: KEY });
      expect(await runCli([...args, flag, blank], deps)).toBe(2);
      expect(stderr.join('')).toContain(flag);
      expect(funding.getBridgeQuote).not.toHaveBeenCalled();
      expect(funding.getTransferPlan).not.toHaveBeenCalled();
      expect(funding.getBridgeStatus).not.toHaveBeenCalled();
    }
  });

  it('still sends supplied values exactly as typed', async () => {
    const { client, funding } = mockSdk();
    const { deps } = harness(client, { env: KEY });
    const flags = ['--slippage', '0.0050', '--to-address', '0xdef'];
    expect(await runCli([...QUOTE, ...flags], deps)).toBe(0);
    expect(funding.getBridgeQuote).toHaveBeenCalledWith(
      expect.objectContaining({ slippage: '0.0050', toAddress: '0xdef' }),
    );
  });
});

describe('skill install file safety', () => {
  const homes: string[] = [];
  afterEach(async () => {
    await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
  });

  async function skillHome() {
    const home = await mkdtemp(join(tmpdir(), 'predictefy-cli-skill-link-'));
    homes.push(home);
    const directory = join(home, '.agents', 'skills', 'predictefy-cli');
    await mkdir(directory, { recursive: true });
    return { home, manifest: join(directory, 'SKILL.md') };
  }

  it('does not overwrite the file behind a symlinked SKILL.md', async () => {
    const { home, manifest } = await skillHome();
    const other = join(home, 'notes.txt');
    await writeFile(other, 'keep me');
    await symlink(other, manifest);
    const { deps, stdout, stderr } = harness(mockSdk().client, { homedir: () => home });
    expect(await runCli(['skill', 'install', '--agents'], deps)).toBe(1);
    expect(await readFile(other, 'utf8')).toBe('keep me');
    expect((await lstat(manifest)).isSymbolicLink()).toBe(true);
    expect(stdout).toEqual([]);
    expect(stderr.join('')).toContain('is a symbolic link; it was not changed');
  });

  it('does not create a file through a dangling symlink', async () => {
    const { home, manifest } = await skillHome();
    const missing = join(home, 'missing.txt');
    await symlink(missing, manifest);
    const { deps } = harness(mockSdk().client, { homedir: () => home });
    expect(await runCli(['skill', 'install', '--agents'], deps)).toBe(1);
    await expect(lstat(missing)).rejects.toThrow('ENOENT');
  });

  it('still replaces the whole of an older, longer manifest', async () => {
    const { home, manifest } = await skillHome();
    await writeFile(manifest, 'old '.repeat(20_000));
    const { deps } = harness(mockSdk().client, { homedir: () => home });
    expect(await runCli(['skill', 'install', '--agents'], deps)).toBe(0);
    const text = await readFile(manifest, 'utf8');
    expect(text).toContain('name: predictefy-cli');
    expect(text).not.toContain('old old');
  });
});
