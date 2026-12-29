import { readFile } from 'node:fs/promises';
import { Option, type Command } from 'commander';
import {
  MAX_NAME_LENGTH,
  MAX_REVISION,
  addKeyOption,
  addListOptions,
  atMost,
  line,
  nonBlank,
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
import { portalResolver, usesPortal } from './agents-portal.js';
import { planProposalApply } from './agents-proposal-apply.js';
import {
  formatAssistantResponse,
  formatProposalDetail,
  validateAssistantMessageRequest,
} from './agents-ta1b.js';

function integer(
  value: unknown,
  min = Number.MIN_SAFE_INTEGER,
  max = Number.MAX_SAFE_INTEGER,
): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function only(value: unknown, keys: string[]): value is Fields {
  return record(value) && Object.keys(value).every((key) => keys.includes(key));
}

function valid(condition: unknown, field: string): asserts condition {
  if (!condition) throw new UsageError(`Invalid ${field} in --file.`);
}

function timestamp(value: unknown): number {
  valid(
    typeof value === 'string' &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value),
    'window timestamp',
  );
  const day = value.slice(0, 10);
  valid(
    Number.isFinite(Date.parse(day)) && new Date(day).toISOString().startsWith(day),
    'window date',
  );
  return Date.parse(value);
}

function axisSize(axis: Fields): number {
  if ('values' in axis) {
    const values: unknown = axis.values;
    valid(
      only(axis, ['path', 'values']) &&
        Array.isArray(values) &&
        values.length >= 1 &&
        values.length <= 20 &&
        new Set(values).size === values.length &&
        values.every((v: unknown) => integer(v)),
      'axis values',
    );
    return values.length;
  }
  const { from, to, step } = axis;
  valid(
    only(axis, ['path', 'from', 'to', 'step']) &&
      integer(from) &&
      integer(to) &&
      integer(step, 1) &&
      from <= to,
    'axis range',
  );
  const span = BigInt(to) - BigInt(from);
  valid(span % BigInt(step) === 0n && span / BigInt(step) < 20n, 'axis step or length');
  return Number(span / BigInt(step)) + 1;
}

function validateSweep(input: Fields) {
  const { revision, window, initialCashCents, seed, axes, proposalId, rankBy, constraints } = input;
  valid(
    only(input, [
      'revision',
      'window',
      'initialCashCents',
      'seed',
      'axes',
      'proposalId',
      'rankBy',
      'constraints',
    ]) && integer(revision, 1, MAX_REVISION),
    'sweep or revision',
  );
  valid(
    only(window, ['since', 'until']) && timestamp(window.since) < timestamp(window.until),
    'window',
  );
  if (initialCashCents !== undefined)
    valid(integer(initialCashCents, 100, 100_000_000), 'initialCashCents');
  if (seed !== undefined) valid(integer(seed, 0), 'seed');
  if (rankBy !== undefined)
    valid(
      typeof rankBy === 'string' &&
        ['returnBps', 'realizedPnlMicros', 'maxDrawdownMicros', 'feesMicros'].includes(rankBy),
      'rankBy',
    );
  if (constraints !== undefined) {
    valid(only(constraints, ['minFills', 'minCoveragePct', 'maxDrawdownCents']), 'constraints');
    const { minFills, minCoveragePct, maxDrawdownCents } = constraints;
    if (minFills !== undefined) valid(integer(minFills, 0, 20000), 'minFills');
    if (minCoveragePct !== undefined) valid(integer(minCoveragePct, 0, 100), 'minCoveragePct');
    if (maxDrawdownCents !== undefined)
      valid(integer(maxDrawdownCents, 1, 100_000_000), 'maxDrawdownCents');
  }
  if (proposalId !== undefined) {
    valid(axes === undefined && typeof proposalId === 'string', 'proposalId or axes');
    id(proposalId);
    return;
  }
  valid(Array.isArray(axes) && axes.length >= 1 && axes.length <= 4, 'axes');
  const paths = new Set<string>();
  let count = 1;
  for (const axis of axes) {
    valid(
      record(axis) &&
        typeof axis.path === 'string' &&
        axis.path.length <= 120 &&
        /^\/(?:params|advanced)(?:\/[A-Za-z][A-Za-z0-9]*)+$/.test(axis.path) &&
        !paths.has(axis.path),
      'axis path',
    );
    paths.add(axis.path);
    count *= axisSize(axis);
  }
  valid(count <= 500, 'sweep combination count');
}

function conditionId(value: unknown) {
  return typeof value === 'string' && /^[a-z][a-zA-Z0-9]{0,23}$/.test(value);
}

function validateCondition(condition: unknown) {
  valid(record(condition) && conditionId(condition.id), 'condition');
  const { feed, field, op, value, values, windowMinutes, baselineWindows, direction, window } =
    condition;
  const common = ['id', 'feed', 'field', 'op'];
  if (feed === 'event_meta@1' && field === 'category') {
    valid(
      only(condition, [...common, 'values']) &&
        op === 'in' &&
        Array.isArray(values) &&
        values.length >= 1 &&
        values.length <= 10 &&
        new Set(values).size === values.length &&
        values.every(
          (v: unknown) => typeof v === 'string' && v.length > 0 && Array.from(v).length <= 64,
        ),
      'category condition',
    );
    return;
  }
  valid(
    typeof field === 'string' &&
      typeof op === 'string' &&
      ['gt', 'gte', 'lt', 'lte'].includes(op) &&
      integer(value, -1e12, 1e12),
    'condition comparison',
  );
  common.push('value');
  switch (feed) {
    case 'spread@1':
      valid(
        ['spreadMicros', 'midMicros', 'crossVenueMidGapMicros'].includes(field),
        'spread field',
      );
      break;
    case 'event_meta@1':
      valid(['minutesToClose', 'minutesSinceRulesChange'].includes(field), 'event field');
      break;
    case 'mover@1':
      common.push('windowMinutes');
      valid(
        ['changeMicros', 'absChangeMicros'].includes(field) &&
          (windowMinutes === 5 || windowMinutes === 15 || windowMinutes === 60),
        'mover condition',
      );
      break;
    case 'volume_spike@1':
      common.push('windowMinutes', 'baselineWindows');
      valid(
        ['ratioBps', 'windowVolumeMicros'].includes(field) &&
          (windowMinutes === 5 || windowMinutes === 15) &&
          (baselineWindows === 12 || baselineWindows === 24),
        'volume condition',
      );
      break;
    case 'core_movers@1':
      common.push('direction', 'window');
      valid(
        ['rank', 'changeMicros', 'absChangeMicros'].includes(field) &&
          (direction === 'gainers' || direction === 'losers') &&
          (window === '1h' || window === '24h'),
        'core mover condition',
      );
      break;
    default:
      throw new UsageError('Unknown condition feed in --file.');
  }
  valid(only(condition, common), 'condition fields');
}

function validateChange(change: unknown) {
  valid(record(change), 'proposal change');
  const { op, path, after } = change;
  if (op === 'set_param' || op === 'set_advanced') {
    valid(
      only(change, ['op', 'path', 'after']) &&
        typeof path === 'string' &&
        (op === 'set_param'
          ? /^\/params\/[a-zA-Z][a-zA-Z0-9]*$/.test(path)
          : /^\/advanced(?:\/[a-zA-Z][a-zA-Z0-9]*)+$/.test(path)) &&
        (integer(after) || (op === 'set_advanced' && after === null)),
      'parameter change',
    );
  } else if (op === 'remove_condition') {
    valid(only(change, ['op', 'id']) && conditionId(change.id), 'condition ID');
  } else {
    valid(only(change, ['op', 'after']), 'change fields');
    if (op === 'put_condition') validateCondition(after);
    else
      valid(
        (op === 'set_mode' && (after === 'alerts' || after === 'paper')) ||
          (op === 'set_match' && (after === 'all' || after === 'any')) ||
          (op === 'upgrade_schema' && after === 2),
        'change operation or value',
      );
  }
}

function validateProposal(input: Fields) {
  const { baseRevision, note, changes, code } = input;
  valid(
    only(input, ['baseRevision', 'note', 'changes', 'code']) &&
      integer(baseRevision, 1, MAX_REVISION) &&
      (changes !== undefined || code !== undefined),
    'proposal or base revision',
  );
  if (note !== undefined) valid(typeof note === 'string' && Array.from(note).length <= 500, 'note');
  if (changes !== undefined) {
    valid(Array.isArray(changes) && changes.length >= 1 && changes.length <= 20, 'changes');
    changes.forEach(validateChange);
  }
  if (code !== undefined) {
    valid(only(code, ['source', 'patch', 'remove']) && Object.keys(code).length === 1, 'code');
    const { source, patch, remove } = code;
    valid(
      remove === true ||
        (typeof source === 'string' && source.trim() && Array.from(source).length <= 8192) ||
        (typeof patch === 'string' && patch.trim() && Array.from(patch).length <= 16384),
      'code change',
    );
  }
}

interface Write {
  idempotencyKey: string;
}

export function registerAgentsV2(context: AgentContext): void {
  const root = context.program
    .command('agents-v2')
    .description('inspect capabilities and manage sweeps, proposals and sharing');
  const send = agentDispatcher(context, 'agents-v2');
  // Assistant and proposal decisions also run over a signed-in Portal session. Its precedence is
  // environment, then config; with neither, the API key is used as before.
  const sessionResolver = portalResolver(context, false);
  const sendSession = agentDispatcher(context, 'agents-v2', sessionResolver);
  const capabilities = root
    .command('capabilities')
    .description('show the strategy schema and available features');
  capabilities.action(() => send(capabilities, { method: 'GET', path: 'schema' }));

  function identified(parent: Command, name: string, kind: string, description: string) {
    return parent
      .command(name)
      .description(description)
      .argument(`<${kind}-id>`, kind + ' UUID', id);
  }

  const sweep = root.command('sweep').description('run bounded parameter sweeps');
  const proposal = root.command('proposal').description('review and apply proposed changes');
  for (const group of [sweep, proposal]) {
    const kind = group.name();
    const resource = kind + 's';
    const create = identified(group, 'create', 'strategy', 'create a ' + kind).requiredOption(
      '--file <path>',
      'JSON request file',
      nonBlank,
    );
    addKeyOption(create);
    create.action(async (strategyId: string) => {
      const { file, idempotencyKey } = create.opts<Write & { file: string }>();
      const source = await readFile(file, 'utf8').catch(() => {
        throw new UsageError('Cannot read --file.');
      });
      const body = jsonArgument(source, '--file');
      valid(record(body), 'request object');
      if (group === sweep) validateSweep(body);
      else validateProposal(body);
      return send(create, {
        method: 'POST',
        path: `strategies/${strategyId}/${resource}`,
        idempotencyKey,
        body,
      });
    });
    const get = identified(group, 'get', kind, 'inspect one ' + kind);
    const dispatch = group === proposal ? sendSession : send;
    get.action((target: string) =>
      dispatch(
        get,
        { method: 'GET', path: resource + '/' + target },
        group === proposal
          ? (data) => {
              if (!record(data.proposal)) return table(data);
              const { proposal: item, ...rest } = data;
              return formatProposalDetail(item) + (Object.keys(rest).length ? table(rest) : '');
            }
          : table,
      ),
    );
    const list = identified(group, 'list', 'strategy', 'list ' + resource + ' for a strategy');
    addListOptions(list);
    if (group === proposal) {
      list
        .addOption(
          new Option('--status <state>').choices([
            'proposed',
            'applied',
            'rejected',
            'expired',
            'superseded',
          ]),
        )
        .addOption(new Option('--kind <kind>').choices(['definition', 'rules', 'code']));
    }
    list.action(async (strategyId: string) => {
      const query = list.opts<Record<string, string | number>>();
      if (
        group === proposal &&
        query.kind !== undefined &&
        (await usesPortal(sessionResolver, list))
      ) {
        throw new UsageError('The Portal proposal list has no --kind filter; omit --kind.');
      }
      return dispatch(list, {
        method: 'GET',
        path: `strategies/${strategyId}/${resource}`,
        query,
      });
    });
  }

  const results = identified(sweep, 'results', 'sweep', 'show sweep results').addOption(
    new Option('--sort <order>').choices(['rank', 'index']),
  );
  addListOptions(results);
  results.action((target: string) =>
    send(results, { method: 'GET', path: `sweeps/${target}/results`, query: results.opts() }),
  );

  const cancel = identified(sweep, 'cancel', 'sweep', 'cancel a pending sweep').requiredOption(
    '--confirm',
    'confirm cancellation',
  );
  addKeyOption(cancel);
  cancel.action((target: string) =>
    send(cancel, {
      method: 'POST',
      path: `sweeps/${target}/cancel`,
      idempotencyKey: cancel.opts<Write>().idempotencyKey,
    }),
  );

  const reject = identified(proposal, 'reject', 'proposal', 'reject a proposal');
  addKeyOption(reject);
  reject.action((target: string) =>
    sendSession(reject, {
      method: 'POST',
      path: `proposals/${target}/reject`,
      idempotencyKey: reject.opts<Write>().idempotencyKey,
    }),
  );

  const approve = identified(
    proposal,
    'approve',
    'proposal',
    'verify the reviewed base and apply a proposal',
  )
    .option(
      '--expected-parent-revision <n>',
      'reviewed base revision for an existing strategy',
      atMost(MAX_REVISION),
    )
    .option('--base-definition-hash <hash>', 'reviewed base SHA-256 for an existing strategy', hash)
    .option('--new-agent', 'apply a reviewed new-agent proposal (sets expectedParentRevision null)')
    .option(
      '--name <name>',
      'optional strategy name for a new-agent proposal',
      line(MAX_NAME_LENGTH),
    )
    .requiredOption('--confirm', 'confirm applying the reviewed proposal');
  addKeyOption(approve);
  approve.action((target: string) => {
    const { idempotencyKey, expectedParentRevision, baseDefinitionHash, newAgent, name } =
      approve.opts<
        Write & {
          expectedParentRevision?: number;
          baseDefinitionHash?: string;
          newAgent?: boolean;
          name?: string;
        }
      >();
    const plan = planProposalApply(target, {
      expectedParentRevision,
      baseDefinitionHash,
      newAgent,
      name,
    });
    const path = 'proposals/' + target;
    return sendSession(
      approve,
      { method: 'POST', path: path + '/apply', idempotencyKey, body: plan.body },
      table,
      { path, validate: plan.validate },
    );
  });

  const assistant = root
    .command('assistant')
    .description('draft strategy proposals with the open-prompt assistant (proposal only)');
  const propose = assistant
    .command('propose')
    .alias('message')
    .description('send a prompt to the assistant and receive a proposal without applying it')
    .option('--file <path>', 'JSON request file for /assistant/messages', nonBlank)
    .option('--message <text>', 'prompt text describing the strategy or change', nonBlank)
    .option('--new-agent', 'create a new strategy proposal without requiring a template slug')
    .option('--template-slug <slug>', 'optional template slug when --new-agent is set', nonBlank)
    .option('--strategy-id <id>', 'existing strategy UUID to customize', id)
    .option(
      '--base-revision <n>',
      'reviewed base revision for --strategy-id',
      atMost(MAX_REVISION),
    );
  addKeyOption(propose);
  propose.action(async () => {
    const { file, message, newAgent, templateSlug, strategyId, baseRevision, idempotencyKey } =
      propose.opts<
        Write & {
          file?: string;
          message?: string;
          newAgent?: boolean;
          templateSlug?: string;
          strategyId?: string;
          baseRevision?: number;
        }
      >();
    let rawBody: unknown;
    if (file !== undefined) {
      if (
        message !== undefined ||
        newAgent !== undefined ||
        templateSlug !== undefined ||
        strategyId !== undefined ||
        baseRevision !== undefined
      ) {
        throw new UsageError('Do not mix --file with inline assistant options.');
      }
      const source = await readFile(file, 'utf8').catch(() => {
        throw new UsageError('Cannot read --file.');
      });
      rawBody = jsonArgument(source, '--file');
    } else if (strategyId !== undefined || baseRevision !== undefined) {
      if (newAgent === true || templateSlug !== undefined) {
        throw new UsageError('Do not mix --strategy-id with --new-agent or --template-slug.');
      }
      rawBody = { strategyId, baseRevision, message };
    } else if (newAgent === true || templateSlug !== undefined) {
      rawBody = {
        newAgent: templateSlug === undefined ? {} : { templateSlug },
        message,
      };
    } else {
      throw new UsageError(
        'Supply --file, --new-agent with --message, or --strategy-id and --base-revision with --message.',
      );
    }
    const checked = validateAssistantMessageRequest(rawBody);
    if (!checked.ok) {
      throw new UsageError(`Invalid assistant request: ${checked.error}`);
    }
    const body: Fields = { ...checked.value };
    return sendSession(
      propose,
      { method: 'POST', path: 'assistant/messages', idempotencyKey, body },
      formatAssistantResponse,
    );
  });

  const share = root.command('share').description('manage organization access');
  const list = share
    .command('list')
    .description('list strategies shared with an organization')
    .requiredOption('--org-id <id>', 'organization UUID', id);
  addListOptions(list);
  list.action(() =>
    send(list, { method: 'GET', path: 'strategies', query: { scope: 'org', ...list.opts() } }),
  );
  // A strategy has one share. The same PUT sets or replaces its organization access.
  for (const action of ['create', 'update']) {
    const command = identified(share, action, 'strategy', 'set organization access')
      .requiredOption('--org-id <id>', 'organization UUID', id)
      .addOption(new Option('--access <role>').choices(['viewer', 'editor']).makeOptionMandatory())
      .requiredOption('--confirm', 'confirm sharing with the organization');
    addKeyOption(command);
    command.action((target: string) => {
      const { idempotencyKey, orgId, access } = command.opts<
        Write & { orgId: string; access: string }
      >();
      return send(command, {
        method: 'PUT',
        path: `strategies/${target}/share`,
        idempotencyKey,
        body: { orgId, access, confirm: true },
      });
    });
  }
  const revoke = identified(
    share,
    'revoke',
    'strategy',
    'remove organization access',
  ).requiredOption('--confirm', 'confirm removing access');
  addKeyOption(revoke);
  revoke.action((target: string) =>
    send(revoke, {
      method: 'DELETE',
      path: `strategies/${target}/share`,
      idempotencyKey: revoke.opts<Write>().idempotencyKey,
    }),
  );

  const strategy = root.command('strategy').description('copy a strategy');
  const fork = identified(strategy, 'fork', 'strategy', 'fork a strategy or revision')
    .option('--revision <n>', 'source revision', atMost(MAX_REVISION))
    .option('--org-id <id>', 'organization UUID', id)
    .option('--name <name>', 'name of the copy', line(MAX_NAME_LENGTH));
  addKeyOption(fork);
  fork.action((target: string) => {
    const { idempotencyKey, ...body } = fork.opts<
      Write & { name?: string; orgId?: string; revision?: number }
    >();
    return send(fork, { method: 'POST', path: `strategies/${target}/fork`, idempotencyKey, body });
  });
  strictOptions(context, root);
}
