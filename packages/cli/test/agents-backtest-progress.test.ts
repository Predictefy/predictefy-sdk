// agents-backtest-progress.test.ts: the mid-job progress of a backtest in `agents backtest` and
// `agents backtests`. Without progress the text must stay as it was, and --json never changes a field.
import { describe, expect, it } from '@jest/globals';
import { runCli } from '../src/index.js';

const T = '2026-12-26T00:00:00.000Z';
const THROUGH = '2026-12-30T12:00:00.000Z';
const STRATEGY = '6b1f0c52-8d0e-4c57-9a2b-3f7d5e1c9a02';
const BACKTEST = '6b1f0c52-8d0e-4c57-9a2b-3f7d5e1c9a03';
const page = { nextCursor: null, limit: 25 };

const running = {
  id: BACKTEST,
  strategyId: STRATEGY,
  revision: 2,
  status: 'running',
  window: { since: T, until: T },
  summary: null,
  error: null,
  gapCount: null,
  assumptions: ['no_queue_position'],
  resultHash: null,
  createdAt: T,
};
const NO_PROGRESS = { progressPct: null, processedThroughTs: null };

/** Run the CLI over the real SDK with one scripted answer. */
async function agents(args: string[], data: unknown): Promise<string> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(['agents', ...args], {
    env: { PREDICTEFY_API_KEY: 'pfy_test_abc' },
    homedir: () => '/nonexistent-predictefy-home',
    fetch: async () =>
      new Response(JSON.stringify({ success: true, data }), {
        headers: { 'content-type': 'application/json' },
      }),
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
  });
  expect(err.join('')).toBe('');
  expect(code).toBe(0);
  return out.join('');
}

const one = (progress: object) =>
  agents(['backtest', BACKTEST], { backtest: { ...running, ...progress } });
const list = (...rows: object[]) =>
  agents(['backtests', STRATEGY], {
    backtests: rows.map((progress) => ({ ...running, ...progress })),
    page,
  });

describe('agents backtest progress', () => {
  it('shows how far a running backtest is', async () => {
    const text = await one({ progressPct: 42.5, processedThroughTs: THROUGH });
    expect(text).toContain('\nprogress: 42.5%\n');
    expect(text).toContain(`\nprocessed through: ${THROUGH}\n`);
  });

  it('keeps the exact earlier text when progress is absent or null', async () => {
    const before = [
      `id: ${BACKTEST}`,
      `strategyId: ${STRATEGY}`,
      'revision: 2',
      'status: running',
      `window: ${T} to ${T}`,
      'dataGaps: ',
    ].join('\n');
    const absent = await one({});
    expect(absent.startsWith(before)).toBe(true);
    expect(await one(NO_PROGRESS)).toBe(absent);
  });

  it('shows one field when only that field is known', async () => {
    const started = await one({ progressPct: 0, processedThroughTs: null });
    expect(started).toContain('\nprogress: 0%\n');
    expect(started).not.toContain('processed through');

    const timeOnly = await one({ processedThroughTs: THROUGH });
    expect(timeOnly).toContain(`\nprocessed through: ${THROUGH}\n`);
    expect(timeOnly).not.toContain('progress:');
  });

  it.each([
    [100, '100%'],
    [99.999, '99.9%'],
    [99.9999999999, '99.9%'],
    [64.1, '64.1%'],
    [100 / 3, '33.3%'],
    [Number.MIN_VALUE, '0%'],
  ])('shows %p as %s, never as more than was done', async (progressPct, shown) => {
    expect(await one({ progressPct })).toContain(`\nprogress: ${shown}\n`);
  });

  it.each([
    { progressPct: -1 },
    { progressPct: 100.1 },
    { progressPct: Number.MAX_VALUE },
    { progressPct: '42.5' },
    { progressPct: [] },
    { processedThroughTs: '' },
    { processedThroughTs: '  ' },
    { processedThroughTs: 1_798_588_800_000 },
  ])('ignores the malformed progress %j', async (progress) => {
    expect(await one(progress)).toBe(await one({}));
  });

  it('adds progress columns to the list only when a listed backtest has progress', async () => {
    const plain = await list({}, {});
    expect(plain).toContain('createdAt');
    expect(plain).not.toContain('progress');
    expect(await list(NO_PROGRESS, NO_PROGRESS)).toBe(plain);

    const mixed = await list(NO_PROGRESS, { progressPct: 42.5, processedThroughTs: THROUGH });
    expect(mixed).toMatch(/createdAt.*progress.*processed through/);
    expect(mixed).toContain('42.5%');
    expect(mixed).toContain(THROUGH);
    expect(mixed).not.toMatch(/undefined|null/);
  });

  it.each([{}, NO_PROGRESS, { progressPct: 42.5, processedThroughTs: THROUGH }])(
    'keeps %j unchanged in --json',
    async (progress) => {
      const backtest = { ...running, ...progress };
      const one = { backtest };
      const many = { backtests: [backtest], page };
      const answer = (data: object) => JSON.stringify({ success: true, data });
      expect(await agents(['backtest', BACKTEST, '--json'], one)).toBe(answer(one));
      expect(await agents(['backtests', STRATEGY, '--json'], many)).toBe(answer(many));
    },
  );
});
