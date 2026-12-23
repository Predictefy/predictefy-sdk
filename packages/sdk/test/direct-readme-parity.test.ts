import { describe, expect, it } from '@jest/globals';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as sdkExports from '../src/index.js';

const SDK_ROOT = fileURLToPath(new URL('..', import.meta.url));
const VENUE_ACCOUNTS_DIR = join(SDK_ROOT, 'src', 'venue-accounts');
const README_PATH = join(SDK_ROOT, 'README.md');
const DIRECT_HEADING = '## Direct execution adapters';
const AGENT_SKILL_HEADING = '## Using an LLM or building an agent?';
const AGENT_SKILL_INSTALL = 'npx skills add docs.predictefy.com';
const RUNTIME_EXPORTS = sdkExports as Record<string, unknown>;

function discoverDirectAdapters(): string[] {
  const names = new Set<string>();
  for (const file of readdirSync(VENUE_ACCOUNTS_DIR).sort()) {
    if (!file.endsWith('.ts') || file === 'index.ts') continue;
    const source = readFileSync(join(VENUE_ACCOUNTS_DIR, file), 'utf8');
    for (const match of source.matchAll(/\bexport\s+class\s+([A-Za-z0-9]+DirectAdapter)\b/g)) {
      if (match[1]) names.add(match[1]);
    }
  }
  return [...names].sort();
}

function isRuntimeExportedAdapter(name: string): boolean {
  return Object.hasOwn(RUNTIME_EXPORTS, name) && typeof RUNTIME_EXPORTS[name] === 'function';
}

function extractSection(markdown: string, heading: string): string {
  const start = markdown.indexOf(heading);
  if (start === -1) return '';
  const next = markdown.indexOf('\n## ', start + heading.length);
  return next === -1 ? markdown.slice(start) : markdown.slice(start, next);
}

describe('SDK README Direct adapter parity', () => {
  const readme = readFileSync(README_PATH, 'utf8');
  const directSection = extractSection(readme, DIRECT_HEADING);
  const adapters = discoverDirectAdapters();

  it('discovers all direct adapters and keeps them documented in README.md', () => {
    expect(adapters.length).toBeGreaterThanOrEqual(9);
    expect(directSection).not.toBe('');
    const missing = adapters.filter((name) => !directSection.includes(name));
    expect(missing).toEqual([]);
  });

  it('documents the native signing backend and @predictefy/sdk import path', () => {
    expect(directSection).toContain('predictefy-exec-core');
    expect(directSection).toContain('@predictefy/exec-core-node');
    expect(directSection).toContain('@predictefy/sdk');
    expect(directSection).toContain('local');
  });

  it('uses plain public wording without internal jargon or monorepo source paths', () => {
    expect(directSection).not.toMatch(/\bzero-hop\b/i);
    expect(directSection).not.toMatch(/\bwire requests?\b/i);
    expect(directSection).not.toContain('src/venue-accounts');
    expect(directSection).toContain('Predict.fun cancellations happen on-chain');
    expect(directSection).toContain('NotSupportedError');
    expect(directSection).toContain('CTFExchange.cancelOrders');
  });

  it('verifies runtime root exports for every adapter marked Re-exported', () => {
    for (const adapter of adapters) {
      const rowPattern = new RegExp(`^\\|\\s*\`${adapter}\`\\s*\\|`);
      const row = directSection.split('\n').find((line) => rowPattern.test(line));
      expect(row).toBeDefined();
      const markedExported = /\|\s*Re-exported\s*\|/.test(row ?? '');
      const markedPending = /\|\s*Not yet re-exported\s*\|/.test(row ?? '');
      expect(markedExported || markedPending).toBe(true);
      if (markedExported) {
        expect(isRuntimeExportedAdapter(adapter)).toBe(true);
      }
    }

    const exportedAdapters = Object.keys(RUNTIME_EXPORTS).filter((name) =>
      name.endsWith('DirectAdapter'),
    );
    expect(exportedAdapters.length).toBeGreaterThanOrEqual(5);
    for (const name of exportedAdapters) {
      expect(typeof RUNTIME_EXPORTS[name]).toBe('function');
      expect(directSection).toContain(name);
    }
  });

  it('preserves the agent skill section exactly once', () => {
    expect(extractSection(readme, AGENT_SKILL_HEADING)).toContain(AGENT_SKILL_INSTALL);
    expect(readme.split(AGENT_SKILL_INSTALL)).toHaveLength(2);
  });
});
