// Human-readable output of `predictefy agents`. Runs are alerts or paper, so every order, position and
// P&L is labeled as simulated. A stop prints only what the server confirmed.
import type {
  AgentBacktest,
  AgentEngageKillSwitchResult,
  AgentHaltResult,
  AgentKillFence,
  AgentKillSwitch,
  AgentPage,
  AgentPosition,
  AgentPublicTemplateDetail,
  AgentPublicTemplateSummary,
  AgentRun,
  AgentRunEvents,
  AgentSchemaRegistry,
  AgentStrategyDetail,
  AgentStrategySummary,
} from '@predictefy/sdk';
import { formatHuman, formatTable } from './output.js';
import { formatTargetList } from './agents-ta1b.js';

/** A stopped run must not be in one of these states. */
const ACTIVE_STATUSES: ReadonlyArray<AgentRun['status']> = ['starting', 'running', 'quarantined'];

/** Ledger amounts are integer micros: millionths of a USD or of a contract. */
function micros(value: number | null | undefined): string {
  return typeof value === 'number' ? String(value / 1_000_000) : 'unknown';
}

export function listed<T>(
  headers: string[],
  items: T[],
  row: (item: T) => unknown[],
  page: AgentPage,
) {
  const next = page.nextCursor ? `Next page: --cursor ${page.nextCursor}\n` : '';
  return formatTable(headers, items.map(row)) + next;
}

export function formatTemplates(
  items: Array<AgentPublicTemplateSummary | AgentStrategySummary>,
  page: AgentPage,
): string {
  return listed(
    // `template` shows the engine key, so a directional-rule@1 rolling-series template is visible.
    ['slug', 'name', 'type', 'template', 'venues', 'mode', 'revision', 'id'],
    items,
    (t) => [
      t.slug,
      t.name,
      t.type,
      t.templateKey,
      t.venues.join(', '),
      t.mode,
      t.headRevision,
      t.id,
    ],
    page,
  );
}

export function formatStrategies(items: AgentStrategySummary[], page: AgentPage): string {
  return listed(
    ['id', 'name', 'type', 'venues', 'mode', 'revision', 'updatedAt'],
    items,
    (s) => [s.id, s.name, s.type, s.venues.join(', '), s.mode, s.headRevision, s.updatedAt],
    page,
  );
}

export function formatStrategy(strategy: AgentStrategyDetail | AgentPublicTemplateDetail): string {
  const { head, requirements, allowedModes } = strategy;
  const params = Object.entries(head.definition.params);
  const targets = formatTargetList(head.definition.targets);
  return (
    formatHuman({
      id: strategy.id,
      slug: strategy.slug,
      name: strategy.name,
      description: strategy.description,
      type: strategy.type,
      venues: strategy.venues.join(', '),
      mode: strategy.mode,
      allowedModes: allowedModes.join(', '),
      revision: head.revision,
      definitionHash: head.definitionHash,
      requirements: requirements.join('; ') || 'none',
      updatedAt: strategy.updatedAt,
    }) +
    `\nParameters:\n${formatTable(['parameter', 'value'], params)}` +
    (targets ? `\nTargets:\n${targets}` : '')
  );
}

export function formatSchema(schema: AgentSchemaRegistry): string {
  const params = schema.templates.flatMap((template) =>
    template.params.map((p) => [
      template.slug,
      p.key,
      p.unit,
      p.enum ? p.enum.join(', ') : `${p.min ?? 'any'} to ${p.max ?? 'any'}`,
      p.default,
    ]),
  );
  const plans = Object.entries(schema.limits.byPlan).map(([plan, limits]) => [
    plan,
    limits.maxStrategies,
    limits.maxActiveRuns,
    limits.maxHistoryDays,
  ]);
  return [
    `Registry version: ${schema.registryVersion}\n`,
    `Template parameters:\n${formatTable(['template', 'parameter', 'unit', 'allowed', 'default'], params)}`,
    `Venues:\n${formatTable(
      ['venue', 'fee evidence', 'capabilities'],
      schema.venues.map((v) => [v.slug, v.feeEvidence, v.capabilities.join(', ')]),
    )}`,
    `Plan limits:\n${formatTable(['plan', 'strategies', 'active runs', 'history days'], plans)}`,
  ].join('\n');
}

/** Mid-job progress. The API leaves it out or sends null until a worker reports it. */
interface BacktestProgress {
  progressPct?: number | null;
  processedThroughTs?: string | null;
}
type BacktestRow = AgentBacktest & BacktestProgress;

/** Progress as text. A missing or malformed value is undefined, so it is never printed. */
function progressText({ progressPct: pct, processedThroughTs: through }: BacktestProgress) {
  let progress: string | undefined;
  if (typeof pct === 'number' && pct >= 0 && pct <= 100) {
    // Rounded down to one decimal, so an unfinished backtest never reads 100%. Math.floor alone
    // would turn 64.1 into 64, because 64.1 * 10 is 640.9999999999999.
    const tenths = Math.round(pct * 10);
    progress = `${(tenths / 10 > pct ? tenths - 1 : tenths) / 10}%`;
  }
  return {
    progress,
    through: typeof through === 'string' && through.trim() !== '' ? through : undefined,
  };
}

/** The progress columns appear only when a listed backtest has progress. */
export function formatBacktests(items: BacktestRow[], page: AgentPage): string {
  const rows = items.map((backtest) => ({ backtest, ...progressText(backtest) }));
  const hasProgress = rows.some((r) => r.progress !== undefined || r.through !== undefined);
  return listed(
    [
      ...['id', 'revision', 'status', 'since', 'until', 'createdAt'],
      ...(hasProgress ? ['progress', 'processed through'] : []),
    ],
    rows,
    ({ backtest: b, progress, through }) => [
      ...[b.id, b.revision, b.status, b.window.since, b.window.until, b.createdAt],
      ...(hasProgress ? [progress, through] : []),
    ],
    page,
  );
}

export function formatBacktest(backtest: BacktestRow): string {
  const { summary, error } = backtest;
  const { progress, through } = progressText(backtest);
  return formatHuman({
    id: backtest.id,
    strategyId: backtest.strategyId,
    revision: backtest.revision,
    status: backtest.status,
    window: `${backtest.window.since} to ${backtest.window.until}`,
    ...(progress === undefined ? {} : { progress }),
    ...(through === undefined ? {} : { 'processed through': through }),
    ...(error ? { error: `${error.code}: ${error.message}` } : {}),
    ...(summary
      ? {
          'simulated realized P&L (USD)': micros(summary.realizedPnlMicros),
          'simulated unrealized P&L (USD)': micros(summary.unrealizedPnlMicros),
          'simulated fees (USD)': micros(summary.feesMicros),
          'max drawdown (USD)': micros(summary.maxDrawdownMicros),
          fills: summary.fillCount,
          'data coverage (%)': summary.coveragePct,
        }
      : {}),
    dataGaps: backtest.gapCount,
    assumptions: backtest.assumptions.join(', ') || 'none',
    resultHash: backtest.resultHash,
  });
}

export function formatRun(run: AgentRun): string {
  const { summary } = run;
  return formatHuman({
    id: run.id,
    strategyId: run.strategyId,
    revision: run.revision,
    mode: run.mode,
    status: run.status,
    statusReason: run.statusReason,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    'simulated cash (USD)': micros(summary.cashMicros),
    'simulated realized P&L (USD)': micros(summary.realizedPnlMicros),
    'simulated unrealized P&L (USD)': micros(summary.unrealizedPnlMicros),
    'simulated fees (USD)': micros(summary.feesMicros),
    openOrders: summary.openOrders,
    fills: summary.fillCount,
    alerts: summary.alertCount,
    dataGaps: summary.gapCount,
    lastSeq: run.lastSeq,
  });
}

export function formatEvents({ events, lastSeq, hasMore }: AgentRunEvents): string {
  const rows = events.map((e) => [e.seq, e.ts, e.kind, e.nodeId, e.leg, e.payload]);
  const next = hasMore ? `More events: --after-seq ${lastSeq}\n` : `Last sequence: ${lastSeq}\n`;
  return formatTable(['seq', 'time', 'kind', 'node', 'leg', 'details'], rows) + next;
}

export function formatKillSwitch(state: AgentKillSwitch): string {
  return formatHuman({
    'kill switch': state.active ? 'ACTIVE (new runs are blocked)' : 'not active',
    reason: state.reason,
    engagedAt: state.engagedAt,
    clearedAt: state.clearedAt,
    activeRuns: state.activeRuns,
  });
}

/** What a stop did not finish: orders without a confirmed cancel, and positions still open. */
function formatLeftovers(
  {
    cancelSummary: cancels,
    positionsLeftOpen,
  }: Pick<AgentHaltResult, 'cancelSummary'> & {
    positionsLeftOpen: AgentPosition[];
  },
  fence?: AgentKillFence,
  runId?: string,
): string {
  let text = `Simulated orders canceled: ${cancels.acknowledged} of ${cancels.requested}\n`;
  if (cancels.failed > 0) {
    text += `WARNING: ${cancels.failed} cancel(s) were not confirmed; those orders can still be open.\n`;
  }
  if (fence === 'postgres_only') {
    const verify = runId
      ? `predictefy agents run ${runId}`
      : 'predictefy agents runs and predictefy agents kill-switch status';
    text += `WARNING: this stop is only partially confirmed. Verify run status and open orders: ${verify}\n`;
  }
  if (positionsLeftOpen.length === 0) return `${text}Simulated positions left open: none\n`;
  const rows = positionsLeftOpen.map((p) => [
    p.venue,
    p.marketId,
    p.outcomeId,
    micros(p.sizeMicros),
    micros(p.avgCostMicros),
  ]);
  return (
    `${text}Simulated positions left open: ${rows.length} (a stop does not close them)\n` +
    formatTable(['venue', 'market', 'outcome', 'contracts', 'average cost (USD)'], rows)
  );
}

export function formatStoppedRun(result: AgentHaltResult, fence?: AgentKillFence): string {
  const { id, status, statusReason } = result.run;
  const warning = ACTIVE_STATUSES.includes(status)
    ? `WARNING: the server still reports this run as ${status}. Check: predictefy agents run ${id}\n`
    : '';
  return (
    formatHuman({ run: id, status, reason: statusReason }) +
    warning +
    formatLeftovers(result, fence, id)
  );
}

export function formatEngaged(result: AgentEngageKillSwitchResult, account: boolean): string {
  const { killSwitch, haltedRuns } = result;
  const warning =
    account && !killSwitch.active
      ? 'WARNING: the server does not report the kill switch as active.\n'
      : '';
  const runId = !account && haltedRuns.length === 1 ? haltedRuns[0] : undefined;
  return (
    formatKillSwitch(killSwitch) +
    warning +
    `Runs stopped: ${haltedRuns.join(', ') || 'none'}\n` +
    formatLeftovers(result, result.fence, runId)
  );
}
