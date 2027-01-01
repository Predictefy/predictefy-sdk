import { describe, expect, it } from '@jest/globals';
import { connect } from './helpers.js';

async function descriptions(withPortal: boolean) {
  const portal = { request: async () => ({ data: null }) };
  const rig = await connect([], { readOnly: false, ...(withPortal ? { portal } : {}) });
  try {
    const { tools } = await rig.client.listTools();
    return new Map(tools.map(({ name, description }) => [name, description]));
  } finally {
    await rig.close();
  }
}

describe('Trading Agent Studio tool descriptions', () => {
  it('distinguishes the public run state from the live halt response flag', async () => {
    const tools = await descriptions(true);
    const run = tools.get('agents_get_run');
    expect(run).toContain('`status` stays `running`');
    expect(run).toContain('`live.tradingState` is `stopping`');
    expect(run).toContain('`live.positionsFinal` is false');
    expect(run).toContain('`live.haltReason` is `OWNER_FLATTEN`');
    expect(run).not.toMatch(/`(?:status|live\.tradingState)` is `flattening`/);
    expect(run).toContain(
      'live halt response to `flatten: true` includes the boolean `flattening`',
    );
    expect(run).toContain('`flattening: true` while selling');
    expect(run).toContain('`flattening: false` after a stop');
    expect(run).toContain('No MCP tool can start Stop-and-Flatten');

    const halt = tools.get('agents_halt_run');
    expect(halt).toContain('cannot request Stop-and-Flatten');
    expect(halt).toContain('`liveCancelSummary`, `positionsLeftOpen` and `positionsFinal`');
    expect(halt).toContain('omits `flattening`');
  });

  it('describes optional replay progress on both Portal backtest reads', async () => {
    const tools = await descriptions(true);
    for (const name of ['agents_get_backtest', 'agents_list_backtests']) {
      const description = tools.get(name);
      expect(description).toContain('`progressPct` ranges from 0 to 100');
      expect(description).toContain('`processedThroughTs` is the recorded market time');
      expect(description).toContain('Either field can be null or absent');
    }
  });

  it('keeps live status guidance out of the default run description', async () => {
    const tools = await descriptions(false);
    expect(tools.get('agents_get_run')).toBe('Read the status and simulated results of one run.');
  });
});
