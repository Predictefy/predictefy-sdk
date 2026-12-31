// agents-backtest-progress.test.ts: the backtest tools pass the mid-job progress through unchanged.
// They have no output schema and copy no field list, so this test fails if one starts to drop it.
import { afterEach, describe, expect, it } from '@jest/globals';
import { callTool, connect, ok, type Rig } from './helpers.js';

const STRATEGY = '6b1f0c52-8d0e-4c57-9a2b-3f7d5e1c9a02';
const BACKTEST = '6b1f0c52-8d0e-4c57-9a2b-3f7d5e1c9a03';
const PAGE = { nextCursor: null, limit: 25 };
const THROUGH = '2026-12-30T12:00:00.000Z';

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

describe('agents backtest progress', () => {
  it.each([
    ['absent', {}],
    ['null', { progressPct: null, processedThroughTs: null }],
    ['at the start', { progressPct: 0, processedThroughTs: null }],
    ['mid-job', { progressPct: 42.5, processedThroughTs: THROUGH }],
    ['complete', { progressPct: 100, processedThroughTs: THROUGH }],
  ])('keeps progress that is %s', async (_name, progress) => {
    const backtest = { id: BACKTEST, status: 'running', summary: null, ...progress };
    rig = await connect([ok({ backtest }), ok({ backtests: [backtest], page: PAGE })]);

    const one = await callTool(rig.client, 'agents_get_backtest', { backtestId: BACKTEST });
    expect(one.isError).toBe(false);
    expect(one.json).toEqual({ data: backtest });

    const list = await callTool(rig.client, 'agents_list_backtests', { strategyId: STRATEGY });
    expect(list.isError).toBe(false);
    expect(list.json).toEqual({ page: PAGE, data: [backtest] });
  });

  it('declares no output schema that could reject the new fields', async () => {
    rig = await connect();
    const { tools } = await rig.client.listTools();
    const backtests = tools.filter(({ name }) => /^agents_(get|list)_backtests?$/.test(name));
    expect(backtests).toHaveLength(2);
    for (const tool of backtests) expect(tool.outputSchema).toBeUndefined();
  });
});
