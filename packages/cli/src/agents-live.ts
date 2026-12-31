import { readFile } from 'node:fs/promises';
import { Option, type Command } from 'commander';
import {
  MAX_REVISION,
  addKeyOption,
  addListOptions,
  addReasonOption,
  atMost,
  line,
  nonBlank,
  requireConfirm,
} from './agents-args.js';
import {
  agentDispatcher,
  hash,
  id,
  record,
  strictOptions,
  table,
  type AgentContext,
  type Fields,
} from './agents-contract.js';
import { jsonArgument, UsageError } from './args.js';
import { formatTable } from './output.js';

interface Write {
  idempotencyKey: string;
}
interface LiveSettings extends Write {
  revision: number;
  bindings: string[];
  legPolicy: string;
  maxUnhedgedUsd?: string;
  maxUnwindLossUsd?: string;
  hedgeTimeoutMs?: number;
  caps?: string;
  maxOrderUsd?: string;
  maxOpenExposureUsd?: string;
  maxDailySpendUsd?: string;
  maxDailyLossUsd?: string;
  maxOrdersPerMinute?: number;
  maxOpenOrders?: number;
}

const TERMS_HINT =
  'Run `predictefy agents-live eligibility` to get currentTermsVersion and currentTermsHash.';

// The shared parsers do not say where a valid value comes from, so replace their message.
function termsFlag(rule: string, parse: (value: string) => string): (value: string) => string {
  return (value) => {
    try {
      return parse(value);
    } catch {
      throw new UsageError(`${rule} ${TERMS_HINT}`);
    }
  };
}

function usd(value: string): string {
  if (!/^[1-9][0-9]{0,8}$/.test(value))
    throw new UsageError('Supply a positive whole USD amount of at most nine digits.');
  return value;
}

function bindingIds(value: string): string[] {
  const bindings = value.split(',').map(id);
  if (bindings.length > 2 || new Set(bindings).size !== bindings.length)
    throw new UsageError('Supply one or two distinct binding IDs.');
  return bindings;
}

function settings(command: Command) {
  addKeyOption(command);
  command
    .argument('<strategy-id>', 'strategy UUID', id)
    .requiredOption('--revision <n>', 'approved strategy revision', atMost(MAX_REVISION))
    .requiredOption('--bindings <ids>', 'one or two comma-separated binding UUIDs', bindingIds)
    .addOption(
      new Option('--leg-policy <mode>')
        .choices(['single_venue', 'bounded_multi_leg'])
        .makeOptionMandatory(),
    )
    .option('--max-unhedged-usd <n>', 'maximum unhedged amount in whole USD', usd)
    .option('--max-unwind-loss-usd <n>', 'maximum unwind loss in whole USD', usd)
    .option('--hedge-timeout-ms <n>', 'hedge timeout from 500 to 10000 ms', atMost(10_000))
    .option('--caps <file>', 'JSON file with all six caps in place of individual flags', nonBlank)
    .option('--max-order-usd <n>', 'whole USD per order', usd)
    .option('--max-open-exposure-usd <n>', 'whole USD of open exposure', usd)
    .option('--max-daily-spend-usd <n>', 'whole USD of rolling daily spend', usd)
    .option('--max-daily-loss-usd <n>', 'whole USD of rolling daily loss', usd)
    .option('--max-orders-per-minute <n>', 'order rate from 1 to 600', atMost(600))
    .option('--max-open-orders <n>', 'open order count from 1 to 1000', atMost(1000));
}

function policy(options: LiveSettings) {
  const { legPolicy: mode, maxUnhedgedUsd, maxUnwindLossUsd, hedgeTimeoutMs, bindings } = options;
  if (mode === 'single_venue') {
    if (bindings.length !== 1 || maxUnhedgedUsd || maxUnwindLossUsd || hedgeTimeoutMs)
      throw new UsageError('Single venue needs one binding and no hedge options.');
    return { mode };
  }
  if (
    bindings.length !== 2 ||
    !maxUnhedgedUsd ||
    !maxUnwindLossUsd ||
    !hedgeTimeoutMs ||
    hedgeTimeoutMs < 500
  ) {
    throw new UsageError(
      'Multi-leg trading needs two bindings, both hedge amounts and a timeout from 500 to 10000 ms.',
    );
  }
  return { mode, maxUnhedgedUsd, maxUnwindLossUsd, hedgeTimeoutMs };
}

async function caps(options: LiveSettings) {
  const flags = {
    maxOrderUsd: options.maxOrderUsd,
    maxOpenExposureUsd: options.maxOpenExposureUsd,
    maxDailySpendUsd: options.maxDailySpendUsd,
    maxDailyLossUsd: options.maxDailyLossUsd,
    maxOrdersPerMinute: options.maxOrdersPerMinute,
    maxOpenOrders: options.maxOpenOrders,
  };
  let source: Fields = flags;
  if (options.caps) {
    if (Object.values(flags).some((value) => value !== undefined))
      throw new UsageError('Do not mix --caps with individual caps.');
    const text = await readFile(options.caps, 'utf8').catch(() => {
      throw new UsageError('Cannot read --caps file.');
    });
    const value = jsonArgument(text, '--caps');
    if (!record(value) || Object.keys(value).some((key) => !Object.hasOwn(flags, key)))
      throw new UsageError('Expected a LiveCaps object with only the six named caps.');
    source = value;
  }
  const {
    maxOrderUsd,
    maxOpenExposureUsd,
    maxDailySpendUsd,
    maxDailyLossUsd,
    maxOrdersPerMinute,
    maxOpenOrders,
  } = source;
  if (
    typeof maxOrderUsd !== 'string' ||
    typeof maxOpenExposureUsd !== 'string' ||
    typeof maxDailySpendUsd !== 'string' ||
    typeof maxDailyLossUsd !== 'string' ||
    typeof maxOrdersPerMinute !== 'number' ||
    !Number.isInteger(maxOrdersPerMinute) ||
    maxOrdersPerMinute < 1 ||
    maxOrdersPerMinute > 600 ||
    typeof maxOpenOrders !== 'number' ||
    !Number.isInteger(maxOpenOrders) ||
    maxOpenOrders < 1 ||
    maxOpenOrders > 1000
  ) {
    throw new UsageError(
      'Supply all six caps with four USD strings and two positive bounded counts.',
    );
  }
  const result = {
    maxOrderUsd: usd(maxOrderUsd),
    maxOpenExposureUsd: usd(maxOpenExposureUsd),
    maxDailySpendUsd: usd(maxDailySpendUsd),
    maxDailyLossUsd: usd(maxDailyLossUsd),
    maxOrdersPerMinute,
    maxOpenOrders,
  };
  if (
    BigInt(maxOrderUsd) > BigInt(maxOpenExposureUsd) ||
    BigInt(maxOrderUsd) > BigInt(maxDailySpendUsd)
  )
    throw new UsageError('Exposure and daily spend must each cover one maximum order.');
  return result;
}

// Paper cancel counts do not tell us whether a venue confirmed a live cancellation.
function liveStatus(data: Fields): string {
  const { liveCancelSummary, positionsLeftOpen, positionsFinal, ...rest } = record(data.live)
    ? data.live
    : data;
  let output = table(rest);
  if (record(liveCancelSummary)) {
    output += 'Live cancellations (liveCancelSummary)\n';
    const columns = [
      'total',
      'neverPlaced',
      'cancelRequested',
      'venueConfirmed',
      'filled',
      'unresolved',
    ];
    output += formatTable(columns, [columns.map((key) => liveCancelSummary[key])]);
    if (liveCancelSummary.cancelRequested !== 0 || liveCancelSummary.unresolved !== 0)
      output += 'Some orders may still be open. Check reconciliation.\n';
  } else if (liveCancelSummary === null) output += 'No live cancellation summary yet.\n';
  else output += 'Live cancellation outcome unknown. Check reconciliation.\n';
  output += 'Positions left open (positionsLeftOpen)\n';
  if (Array.isArray(positionsLeftOpen) && positionsLeftOpen.every(record)) {
    const columns = ['venue', 'marketId', 'outcomeId', 'sizeMicros', 'avgCostMicros'];
    output += positionsLeftOpen.length
      ? formatTable(
          columns,
          positionsLeftOpen.map((row) => columns.map((key) => row[key])),
        )
      : 'None reported.\n';
  } else output += 'Unknown.\n';
  return (
    output +
    (positionsFinal === true
      ? 'Positions are final.\n'
      : 'Positions are not final and may change.\n')
  );
}

export function registerAgentsLive(
  context: AgentContext,
  venues: { core_execution: string; delegated_wallet_relay: string },
): void {
  const root = context.program
    .command('agents-live')
    .alias('agents-v1.3')
    .description('manage live trading with real money');
  const send = agentDispatcher(context, 'agents-v1.3');
  const eligibility = root
    .command('eligibility')
    .description('check live eligibility and the current terms');
  eligibility.action(() => send(eligibility, { method: 'GET', path: 'live/eligibility' }));
  const consent = root
    .command('consent')
    .description('accept the current live trading terms')
    .requiredOption(
      '--terms-version <version>',
      'currentTermsVersion from eligibility',
      termsFlag('--terms-version must be 1 to 64 characters on one line.', line(64)),
    )
    .requiredOption(
      '--terms-hash <hash>',
      'currentTermsHash from eligibility',
      termsFlag('--terms-hash must be 64 lowercase hex characters.', hash),
    )
    .addOption(
      new Option('--acknowledge <text>')
        .choices(['I_ACCEPT_LIVE_TRADING_RISK'])
        .makeOptionMandatory(),
    )
    .addHelpText('after', `\n${TERMS_HINT}`)
    // Commander reports a missing flag itself, before any parser runs.
    .showHelpAfterError(TERMS_HINT);
  addKeyOption(consent);
  consent.action(() => {
    const { idempotencyKey, ...body } = consent.opts<
      Write & { termsVersion: string; termsHash: string; acknowledge: string }
    >();
    return send(consent, { method: 'POST', path: 'live/consents', idempotencyKey, body });
  });

  const binding = root.command('binding').description('manage verified live bindings');
  const create = binding
    .command('create')
    .description('bind a verified credential or relay')
    .addOption(new Option('--lane <name>').choices(Object.keys(venues)).makeOptionMandatory())
    .option('--credential-id <id>', 'verified credential UUID', id)
    .option('--relay-id <id>', 'delegated relay UUID', id)
    .option('--link-code-file <path>', 'read an optional relay link code from a file', nonBlank);
  addKeyOption(create);
  create.action(async () => {
    const { idempotencyKey, lane, credentialId, relayId, linkCodeFile } = create.opts<
      Write & {
        lane: keyof typeof venues;
        credentialId?: string;
        relayId?: string;
        linkCodeFile?: string;
      }
    >();
    const venue = venues[lane];
    if (lane === 'core_execution') {
      if (!credentialId || relayId || linkCodeFile)
        throw new UsageError('Core execution requires only --credential-id.');
      return send(create, {
        method: 'POST',
        path: 'live/bindings',
        idempotencyKey,
        body: { lane, venue, credentialId },
      });
    }
    if (!relayId || credentialId)
      throw new UsageError('Delegated trading requires --relay-id and forbids --credential-id.');
    const body: Fields = { lane, venue, relayId };
    if (linkCodeFile) {
      const code = await readFile(linkCodeFile, 'utf8').catch(() => {
        throw new UsageError('Cannot read link code.');
      });
      if (!code.trim() || /\s/.test(code.trim()))
        throw new UsageError('Expected a nonempty link code without spaces.');
      body.linkCode = code.trim();
    }
    return send(create, { method: 'POST', path: 'live/bindings', idempotencyKey, body });
  });
  const revoke = binding
    .command('revoke')
    .argument('<binding-id>', 'binding UUID', id)
    .description('revoke a binding and halt its runs');
  addKeyOption(revoke);
  revoke.action((bindingId: string) =>
    send(revoke, { method: 'DELETE', path: 'live/bindings/' + bindingId, ...revoke.opts<Write>() }),
  );

  const readiness = root
    .command('readiness')
    .description('check the exact settings for a live start');
  const run = root.command('run').description('start and stop live runs');
  const start = run
    .command('start')
    .description('start trading real money')
    .requiredOption('--readiness-id <id>', 'matching readiness check UUID', id)
    .requiredOption('--confirm-live', 'confirm real money trading');
  for (const command of [readiness, start]) {
    settings(command);
    command.action(async (strategyId: string) => {
      const options = command.opts<
        LiveSettings & { confirmLive?: boolean; readinessId?: string }
      >();
      const { revision, bindings, idempotencyKey, readinessId } = options;
      const live = { bindings, legPolicy: policy(options), caps: await caps(options) };
      if (command === readiness)
        return send(command, {
          method: 'POST',
          path: 'readiness',
          idempotencyKey,
          body: { strategyId, revision, mode: 'live', live },
        });
      if (options.confirmLive !== true)
        throw new UsageError('Real money trading requires --confirm-live.');
      return send(command, {
        method: 'POST',
        path: `strategies/${strategyId}/runs`,
        idempotencyKey,
        body: {
          revision,
          mode: 'live',
          readinessId,
          confirm: true,
          live: { ...live, confirmLive: 'START_LIVE_TRADING' },
        },
      });
    });
  }
  for (const action of ['halt', 'kill']) {
    const command = run
      .command(action)
      .argument('<run-id>', 'run UUID', id)
      .description(`${action} a run and request cancellations, leaving positions open`)
      .option('--confirm', 'confirm the permanent stop');
    addKeyOption(command);
    addReasonOption(command);
    command.action((runId: string) => {
      const { idempotencyKey, confirm, reason } = command.opts<
        Write & { confirm?: boolean; reason?: string }
      >();
      requireConfirm(confirm, 'This permanently stops the run.');
      return send(
        command,
        {
          method: 'POST',
          path: `runs/${runId}/${action}`,
          idempotencyKey,
          body: { confirm: true, reason },
        },
        liveStatus,
      );
    });
  }

  const orders = root
    .command('orders')
    .argument('<run-id>', 'run UUID', id)
    .description('list orders and venue states')
    .addOption(
      new Option('--status <status>').choices([
        'open',
        'partially_filled',
        'filled',
        'canceled',
        'rejected',
      ]),
    );
  addListOptions(orders);
  orders.action((runId: string) =>
    send(orders, { method: 'GET', path: `runs/${runId}/orders`, query: orders.opts() }),
  );
  const reconciliation = root
    .command('reconciliation')
    .argument('<run-id>', 'run UUID', id)
    .description('check current cancellations and positions');
  reconciliation.action((runId: string) =>
    send(reconciliation, { method: 'GET', path: `runs/${runId}/live` }, liveStatus),
  );
  strictOptions(context, root);
}
