// agents-backtest-progress.test.ts: a backtest tells how far its worker is. Both fields are optional and
// nullable, because older API answers omit them and a queued job has not reported yet.
import { describe, expect, it } from '@jest/globals';
import { Predictefy, type AgentBacktest } from '../src/index.js';
import { fakeFetch, ok } from './helpers.js';

const HASH = 'a'.repeat(64);
/** An answer from before the API had progress. It must stay a valid `AgentBacktest`. */
const older: AgentBacktest = {
  id: 'b1',
  strategyId: 's1',
  revision: 1,
  definitionHash: HASH,
  status: 'running',
  window: { since: '2026-12-01T00:00:00.000Z', until: '2026-12-02T00:00:00.000Z' },
  config: { initialCashCents: 100_000, participationCap: 0.1, stalenessMs: 5_000, latencyMs: 0 },
  seed: 1,
  configHash: HASH,
  dataHash: null,
  resultHash: null,
  engineVersion: '1',
  fillModelVersion: '1',
  feeScheduleHash: HASH,
  assumptions: [],
  summary: null,
  gapCount: null,
  gapWindows: null,
  gapWindowsTruncated: false,
  error: null,
  createdAt: '2026-12-30T00:00:00.000Z',
  startedAt: '2026-12-30T00:00:01.000Z',
  endedAt: null,
};
const through = '2026-12-01T12:00:00.000Z';

type Progress = Pick<AgentBacktest, 'progressPct' | 'processedThroughTs'>;
const answers: Array<[string, Progress]> = [
  ['omitted fields', {}],
  ['null fields', { progressPct: null, processedThroughTs: null }],
  ['the start', { progressPct: 0, processedThroughTs: null }],
  ['mid-job progress', { progressPct: 42.5, processedThroughTs: through }],
  ['a finished replay', { progressPct: 100, processedThroughTs: through }],
];

describe('backtest progress', () => {
  it.each(answers)('returns %s unchanged from every backtest method', async (_name, progress) => {
    const backtest: AgentBacktest = { ...older, ...progress };
    const page = { nextCursor: null, limit: 25 };
    const { fn } = fakeFetch(
      ok({ backtest }),
      ok({ backtest }),
      ok({ backtest }),
      ok({ backtests: [backtest], page }),
    );
    const { agents } = new Predictefy({ apiKey: 'pk_test', fetch: fn });
    const key = { idempotencyKey: 'key-1' };
    const results = [
      (await agents.createBacktest('s1', { ...key, revision: 1, window: older.window })).backtest,
      (await agents.getBacktest('b1')).backtest,
      (await agents.cancelBacktest('b1', key)).backtest,
      ...(await agents.listBacktests('s1')).backtests,
    ];
    expect(results).toEqual([backtest, backtest, backtest, backtest]);
    for (const result of results) {
      // toEqual ignores a key whose value is undefined, so the presence of each key is checked too.
      expect('progressPct' in result).toBe('progressPct' in progress);
      expect('processedThroughTs' in result).toBe('processedThroughTs' in progress);
      expect(result.progressPct ?? null).toBe(progress.progressPct ?? null);
      expect(result.processedThroughTs ?? null).toBe(progress.processedThroughTs ?? null);
    }
  });
});
