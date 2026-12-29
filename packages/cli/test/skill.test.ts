import { afterEach, describe, expect, it } from '@jest/globals';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runCli } from '../src/index.js';
import { harness, mockSdk } from './helpers.js';

const homes: string[] = [];

afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

async function home(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'predictefy-cli-skill-'));
  homes.push(path);
  return path;
}

describe('skill install', () => {
  it('includes sports screen in the dry-run manifest', async () => {
    const root = await home();
    const { client } = mockSdk();
    const { deps, stdout } = harness(client, { homedir: () => root });
    expect(await runCli(['skill', 'install', '--agents', '--read-only', '--dry-run'], deps)).toBe(
      0,
    );
    expect(stdout.join('')).toContain('sports screen');
  });

  it('lists the pm-scanner feeds in the dry-run manifest', async () => {
    const root = await home();
    const { client } = mockSdk();
    const { deps, stdout } = harness(client, { homedir: () => root });
    expect(await runCli(['skill', 'install', '--agents', '--read-only', '--dry-run'], deps)).toBe(
      0,
    );
    expect(stdout.join('')).toContain('pm-scanner arbitrage|middles|plus-ev');
    expect(stdout.join('')).toMatch(/best-odds.*line-movements.*not discrepancy claims/);
  });

  it('lists the agents commands, and forbids the ones that change something in read-only mode', async () => {
    const root = await home();
    const { client } = mockSdk();
    const { deps, stdout } = harness(client, { homedir: () => root });
    expect(await runCli(['skill', 'install', '--agents', '--read-only', '--dry-run'], deps)).toBe(
      0,
    );
    const [commands = '', readOnly = ''] = stdout.join('').split('## Read-only mode');
    for (const entry of [
      '`agents templates|template <slug>|schema|strategies|strategy <id>|revisions <strategy-id>',
      '|backtests <strategy-id>|backtest <id>|runs|run <id>|run-events <id>`',
      '`agents fork <id>`',
      '`agents halt <run-id>`',
      '`agents kill <run-id>`',
      '`agents kill-switch status|engage|reset`',
    ]) {
      expect(commands).toContain(entry);
    }
    for (const name of ['fork', 'halt', 'kill', 'kill-switch engage', 'kill-switch reset']) {
      expect(readOnly).toContain(`\`agents ${name}\``);
    }
  });

  it('prints targets and the complete manifest on dry-run without writing', async () => {
    const root = await home();
    const { client } = mockSdk();
    const { deps, stdout } = harness(client, { homedir: () => root });
    expect(await runCli(['skill', 'install', '--agents', '--read-only', '--dry-run'], deps)).toBe(
      0,
    );
    const output = stdout.join('');
    expect(output).toContain(join(root, '.agents/skills/predictefy-cli/SKILL.md'));
    expect(output).toContain('predictefy doctor');
    expect(output).toContain('predictefy markets search');
    expect(output).toContain('webhooks listen');
    expect(output).toContain('trade buy');
    expect(output).toContain('ALWAYS run');
    expect(output).toContain('--artifact-digest <digest>');
    expect(output).toContain('--json');
    expect(output).toContain('Do not run `webhooks create`');
    await expect(readFile(join(root, '.agents/skills/predictefy-cli/SKILL.md'))).rejects.toThrow();
  });

  it('writes the manifest into a temporary HOME', async () => {
    const root = await home();
    const { client } = mockSdk();
    const { deps } = harness(client, { homedir: () => root });
    expect(await runCli(['skill', 'install', '--agents'], deps)).toBe(0);
    const manifest = await readFile(join(root, '.agents/skills/predictefy-cli/SKILL.md'), 'utf8');
    expect(manifest).toContain('name: predictefy-cli');
    expect(manifest).toContain('predictefy doctor');
  });
});
