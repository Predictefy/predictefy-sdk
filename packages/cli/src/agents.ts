// `predictefy agents *`: Trading Agent Studio from the terminal, over the SDK's `client.agents`.
// Every run here is alerts or paper, with one exception: `halt --flatten` stops a live run and sells
// its real positions. The text output is in agents-format.ts. A stop command says so when it stopped
// nothing or its outcome is unknown.
import { Option, type Command } from 'commander';
import {
  NetworkError,
  PredictefyError,
  type AgentBacktestListParams,
  type AgentForkStrategyParams,
  type AgentListParams,
  type AgentRunEventsParams,
  type AgentRunListParams,
  type AgentStrategyListParams,
  type AgentTemplateListParams,
  type Predictefy,
} from '@predictefy/sdk';
import { nonNegativeInteger, UsageError } from './args.js';
import {
  EVENT_KINDS,
  MAX_EVENTS,
  MAX_NAME_LENGTH,
  MAX_QUERY_REVISION,
  MAX_REVISION,
  MAX_SEARCH_LENGTH,
  RUN_STATUSES,
  addKeyOption,
  addListOptions,
  addReasonOption,
  atMost,
  line,
  nonBlank,
  refuseFlagValues,
  refuseGlobalFlagValues,
  requireConfirm,
  uuid,
} from './agents-args.js';
import { defined, type CommandContext } from './commands/context.js';
import { AGENT_STRATEGY_TYPES } from './agents-ta1b.js';
import { flattenRun, registerAgentsTa3, type PreviewContext } from './agents-ta3.js';
import {
  formatBacktest,
  formatBacktests,
  formatEngaged,
  formatEvents,
  formatKillSwitch,
  formatRun,
  formatSchema,
  formatStoppedRun,
  formatStrategies,
  formatStrategy,
  formatTemplates,
  listed,
} from './agents-format.js';

// Commands.

/** `extend` registers more `agents` subcommands before the flag checks below wrap every option. */
export function registerAgents(
  context: PreviewContext,
  extend?: (agents: Command) => void,
): Command {
  const agents = context.program
    .command('agents')
    .description(
      'browse, fork, monitor and stop Trading Agent Studio strategies ' +
        '(halt --flatten can cancel orders and sell real live positions)',
    );

  /** Run one typed call. The text is built only for human output, so --json never depends on it. */
  const show = <T>(
    command: Command,
    call: (sdk: Predictefy['agents']) => Promise<T>,
    format: (value: T) => string,
  ): Promise<void> => {
    let render = () => '';
    return context.remote(
      command,
      async () => {
        const value = await call((await context.client()).agents);
        render = () => format(value);
        return value;
      },
      () => render(),
    );
  };

  /** Only `agents templates` can filter by venue. A stop must not look limited to one venue. */
  const noVenue = (command: Command, name: string) =>
    context.noVenueFilter(command, `agents ${name}`);

  /** Run one write. A failure must not leave the caller guessing whether the action happened. */
  const write = async <T>(call: () => Promise<T>, refused = ''): Promise<T> => {
    try {
      return await call();
    } catch (error) {
      const rejected =
        error instanceof PredictefyError &&
        !(error instanceof NetworkError) &&
        error.status >= 400 &&
        error.status < 500 &&
        error.code !== 'IDEMPOTENCY_IN_FLIGHT';
      const note = rejected
        ? refused
        : 'The outcome is NOT confirmed. Repeat the same command with the SAME --idempotency-key.\n';
      if (note) context.stderr(note);
      throw error;
    }
  };
  const NOT_STOPPED = 'The request was refused, so this command stopped nothing.\n';

  registerCatalog(agents, show, noVenue, write, context);
  registerActivity(agents, show, noVenue);

  const halt = agents
    .command('halt')
    .argument('<run-id>', 'run id', uuid)
    .description(
      'stop one run and cancel its simulated orders; positions stay open. For a live run, add ' +
        '--flatten to also sell its real positions (needs a signed-in Portal session)',
    )
    .option('--confirm', 'required: confirm the permanent stop')
    // The locked /v1/agents contract has no flatten field, because this flag uses the live route.
    // agents-openapi-parity.test.ts compares the listed flags, so the description names this one.
    .addOption(new Option('--flatten', 'live run only: sell its real positions').hideHelp());
  addKeyOption(halt);
  addReasonOption(halt);
  halt.action((runId: string) => {
    noVenue(halt, 'halt');
    const { idempotencyKey, reason, confirm, flatten } = halt.opts<StopOptions>();
    if (flatten) {
      requireConfirm(
        confirm,
        `This cancels the open orders of live run ${runId} and sells its positions with REAL money. ` +
          'It cannot be undone.',
      );
      return flattenRun(context, halt, runId, { idempotencyKey, reason });
    }
    requireConfirm(
      confirm,
      `This stops run ${runId} and cancels its open simulated orders. It cannot be restarted.`,
    );
    const params = { idempotencyKey, confirm: true as const, ...defined({ reason }) };
    return show(
      halt,
      (sdk) => write(() => sdk.haltRun(runId, params), NOT_STOPPED),
      (value) => formatStoppedRun(value),
    );
  });

  const kill = agents
    .command('kill')
    .argument('<run-id>', 'run id', uuid)
    .description('emergency stop of one run; positions stay open')
    .option('--confirm', 'required: confirm the emergency stop');
  addKeyOption(kill);
  addReasonOption(kill);
  kill.action((runId: string) => {
    noVenue(kill, 'kill');
    const { idempotencyKey, reason, confirm } = kill.opts<StopOptions>();
    requireConfirm(confirm, `This kills run ${runId}. It cannot be restarted.`);
    const params = { idempotencyKey, confirm: true as const, ...defined({ reason }) };
    return show(
      kill,
      (sdk) => write(() => sdk.killRun(runId, params), NOT_STOPPED),
      (value) => formatStoppedRun(value, value.fence) + formatKillSwitch(value.killSwitch),
    );
  });

  const killSwitch = agents
    .command('kill-switch')
    .description('read, engage or reset the emergency stop of your account');

  const status = killSwitch.command('status').description('show the kill switch state');
  status.action(() => {
    noVenue(status, 'kill-switch status');
    return show(
      status,
      (sdk) => sdk.getKillSwitch(),
      (value) => formatKillSwitch(value.killSwitch),
    );
  });

  const engage = killSwitch
    .command('engage')
    .description('stop EVERY run of your account, or one run with --run-id')
    .option('--confirm', 'required: confirm the emergency stop')
    .option('--run-id <id>', 'stop only this run', uuid);
  addKeyOption(engage);
  addReasonOption(engage);
  engage.action(() => {
    noVenue(engage, 'kill-switch engage');
    const { idempotencyKey, reason, confirm, runId } = engage.opts<StopOptions>();
    requireConfirm(
      confirm,
      runId === undefined
        ? 'This stops EVERY run of your account and blocks new runs.'
        : `This stops run ${runId}. It cannot be restarted.`,
    );
    const stop = { idempotencyKey, confirm: true as const, ...defined({ reason }) };
    return show(
      engage,
      (sdk) =>
        write(
          () =>
            sdk.engageKillSwitch(
              runId === undefined
                ? { ...stop, scope: 'account' }
                : { ...stop, scope: 'run', runId },
            ),
          NOT_STOPPED,
        ),
      (value) => formatEngaged(value, runId === undefined),
    );
  });

  const reset = killSwitch
    .command('reset')
    .description('allow new runs again; it never restarts a stopped run')
    .option('--confirm', 'required: confirm the reset')
    .option('--run-id <id>', 'refused: a reset always covers the whole account', nonBlank);
  addKeyOption(reset);
  reset.action(() => {
    noVenue(reset, 'kill-switch reset');
    const { idempotencyKey, confirm, runId } = reset.opts<StopOptions>();
    // The API has no one-run reset. Dropping the flag would reset more than the caller asked for.
    if (runId !== undefined) {
      throw new UsageError(
        'kill-switch reset covers the whole account and cannot target one run; omit --run-id. ' +
          'A stopped run never restarts.',
      );
    }
    requireConfirm(confirm, 'This allows new runs on your whole account again.');
    return show(
      reset,
      (sdk) => write(() => sdk.resetKillSwitch({ idempotencyKey, confirm: 'RESET' })),
      (value) => formatKillSwitch(value.killSwitch),
    );
  });

  registerAgentsTa3(agents, context);
  extend?.(agents);

  // Last, so that it covers every option registered above.
  refuseFlagValues(agents);
  refuseGlobalFlagValues(context.program, agents);
  return agents;
}

interface StopOptions {
  idempotencyKey: string;
  reason?: string;
  confirm?: boolean;
  runId?: string;
  flatten?: boolean;
}

type Show = <T>(
  command: Command,
  call: (sdk: Predictefy['agents']) => Promise<T>,
  format: (value: T) => string,
) => Promise<void>;
type NoVenue = (command: Command, name: string) => void;
type Write = <T>(call: () => Promise<T>) => Promise<T>;

/** Templates, the parameter schema, strategies, forks and revisions. */
function registerCatalog(
  agents: Command,
  show: Show,
  noVenue: NoVenue,
  write: Write,
  context: CommandContext,
): void {
  const templates = agents
    .command('templates')
    .description('list strategy templates; --venue <slug> filters by venue')
    .option('--public', 'read the public catalog, which needs no API key')
    .option('--q <text>', 'search text', line(MAX_SEARCH_LENGTH))
    .addOption(
      new Option('--type <type>', 'strategy type (alias: --strategy-type)').choices(
        AGENT_STRATEGY_TYPES,
      ),
    )
    // The locked /v1/agents contract lists --type, so the alias stays out of the help text.
    .addOption(
      new Option('--strategy-type <type>', 'alias of --type')
        .choices(AGENT_STRATEGY_TYPES)
        .hideHelp(),
    )
    .addOption(
      new Option('--sort <order>', 'by name, or by number of inputs').choices(['name', 'inputs']),
    );
  addListOptions(templates);
  templates.action(() => {
    const {
      public: isPublic,
      strategyType,
      ...filters
    } = templates.opts<
      AgentTemplateListParams & { public?: boolean; strategyType?: AgentTemplateListParams['type'] }
    >();
    if (strategyType !== undefined && filters.type !== undefined && strategyType !== filters.type) {
      throw new UsageError('--type and --strategy-type name different strategy types.');
    }
    if (strategyType !== undefined) filters.type = strategyType;
    // --venue is a global option, and its default `router` means no venue filter.
    const venue = context.venue(templates);
    if (!/^[a-z0-9_]{1,40}$/.test(venue)) {
      throw new UsageError(
        '--venue must be a venue slug: 1 to 40 lowercase letters, digits, or underscores',
      );
    }
    const params = { ...filters, ...(venue === 'router' ? {} : { venue }) };
    return isPublic
      ? show(
          templates,
          (sdk) => sdk.listPublicTemplates(params),
          (value) => formatTemplates(value.templates, value.page),
        )
      : show(
          templates,
          (sdk) => sdk.listTemplates(params),
          (value) => formatTemplates(value.templates, value.page),
        );
  });

  const template = agents
    .command('template <slug>')
    .description('show one template')
    .option('--public', 'read the public catalog, which needs no API key');
  template.action((slug: string) => {
    noVenue(template, 'template');
    return template.opts<{ public?: boolean }>().public
      ? show(
          template,
          (sdk) => sdk.getPublicTemplate(slug),
          (v) => formatStrategy(v.template),
        )
      : show(
          template,
          (sdk) => sdk.getTemplate(slug),
          (v) => formatStrategy(v.template),
        );
  });

  const schema = agents
    .command('schema')
    .description('show template parameters with their bounds, venues and plan limits');
  schema.action(() => {
    noVenue(schema, 'schema');
    return show(
      schema,
      (sdk) => sdk.getSchema(),
      (value) => formatSchema(value.schema),
    );
  });

  const strategies = agents
    .command('strategies')
    .description('list your strategies')
    .addOption(
      new Option('--scope <scope>', 'your own or your starred ones').choices(['mine', 'starred']),
    );
  addListOptions(strategies);
  strategies.action(() => {
    noVenue(strategies, 'strategies');
    const params = strategies.opts<AgentStrategyListParams>();
    return show(
      strategies,
      (sdk) => sdk.listStrategies(params),
      (value) => formatStrategies(value.strategies, value.page),
    );
  });

  const strategy = agents
    .command('strategy')
    .argument('<id>', 'strategy id', uuid)
    .description('show one strategy');
  strategy.action((id: string) => {
    noVenue(strategy, 'strategy');
    return show(
      strategy,
      (sdk) => sdk.getStrategy(id),
      (value) => formatStrategy(value.strategy),
    );
  });

  const fork = agents
    .command('fork')
    .argument('<id>', 'template or strategy id, not a slug', uuid)
    .description('copy a template or your own strategy into a new private strategy')
    .option('--name <name>', 'name of the copy', line(MAX_NAME_LENGTH))
    .option('--org-id <id>', 'organization that owns the copy', uuid)
    .option('--revision <n>', 'source revision (default: the newest)', atMost(MAX_REVISION));
  addKeyOption(fork);
  fork.action((id: string) => {
    noVenue(fork, 'fork');
    const params = fork.opts<AgentForkStrategyParams>();
    return show(
      fork,
      (sdk) => write(() => sdk.forkStrategy(id, params)),
      (value) => formatStrategy(value.strategy),
    );
  });

  const revisions = agents
    .command('revisions')
    .argument('<strategy-id>', 'strategy id', uuid)
    .description('list the revisions of one strategy, newest first');
  addListOptions(revisions);
  revisions.action((id: string) => {
    noVenue(revisions, 'revisions');
    const params = revisions.opts<AgentListParams>();
    return show(
      revisions,
      (sdk) => sdk.listRevisions(id, params),
      (value) =>
        listed(
          ['revision', 'parent', 'source', 'message', 'createdAt'],
          value.revisions,
          (r) => [r.revision, r.parentRevision, r.source, r.message, r.createdAt],
          value.page,
        ),
    );
  });
}

/** Backtests and hosted runs, read-only. */
function registerActivity(agents: Command, show: Show, noVenue: NoVenue): void {
  const backtests = agents
    .command('backtests')
    .argument('<strategy-id>', 'strategy id', uuid)
    .description('list the backtests of one strategy, newest first')
    .option('--revision <n>', 'only backtests of this revision', atMost(MAX_QUERY_REVISION));
  addListOptions(backtests);
  backtests.action((id: string) => {
    noVenue(backtests, 'backtests');
    const params = backtests.opts<AgentBacktestListParams>();
    return show(
      backtests,
      (sdk) => sdk.listBacktests(id, params),
      (value) => formatBacktests(value.backtests, value.page),
    );
  });

  const backtest = agents
    .command('backtest')
    .argument('<id>', 'backtest id', uuid)
    .description('show one backtest');
  backtest.action((id: string) => {
    noVenue(backtest, 'backtest');
    return show(
      backtest,
      (sdk) => sdk.getBacktest(id),
      (value) => formatBacktest(value.backtest),
    );
  });

  const runs = agents
    .command('runs')
    .description('list your alerts and paper runs')
    .option('--strategy-id <id>', 'only runs of this strategy', uuid)
    .addOption(new Option('--status <status>', 'only runs in this state').choices(RUN_STATUSES))
    .addOption(new Option('--mode <mode>', 'only runs of this mode').choices(['alerts', 'paper']));
  addListOptions(runs);
  runs.action(() => {
    noVenue(runs, 'runs');
    const params = runs.opts<AgentRunListParams>();
    return show(
      runs,
      (sdk) => sdk.listRuns(params),
      (value) =>
        listed(
          ['id', 'strategyId', 'revision', 'mode', 'status', 'startedAt'],
          value.runs,
          (r) => [r.id, r.strategyId, r.revision, r.mode, r.status, r.startedAt],
          value.page,
        ),
    );
  });

  const run = agents.command('run').argument('<id>', 'run id', uuid).description('show one run');
  run.action((id: string) => {
    noVenue(run, 'run');
    return show(
      run,
      (sdk) => sdk.getRun(id),
      (value) => formatRun(value.run),
    );
  });

  const events = agents
    .command('run-events')
    .argument('<id>', 'run id', uuid)
    .description('list the events of one run, oldest first')
    .option('--after-seq <n>', 'only events after this sequence number', nonNegativeInteger)
    .addOption(new Option('--kind <kind>', 'only events of this kind').choices(EVENT_KINDS))
    .option('--limit <n>', `maximum events, 1 to ${MAX_EVENTS}`, atMost(MAX_EVENTS));
  events.action((id: string) => {
    noVenue(events, 'run-events');
    const params = events.opts<AgentRunEventsParams>();
    return show(events, (sdk) => sdk.getRunEvents(id, params), formatEvents);
  });
}
