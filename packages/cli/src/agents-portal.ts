// `predictefy agents propose` and `predictefy agents proposals list|get|apply|reject`: the AI
// Strategy Builder over a signed-in Portal session (/api/platform/v1/agents/...). A proposal is
// only a draft. Nothing changes a strategy until `proposals apply --confirm` succeeds.
// The session precedence and redaction rules live in agents-portal-session.ts and are shared with
// the agents-v2 assistant and proposal commands.
import { Option, type Command } from 'commander';
import {
  MAX_NAME_LENGTH,
  MAX_REVISION,
  addKeyOption,
  addListOptions,
  atMost,
  line,
  nonBlank,
  uuid,
} from './agents-args.js';
import {
  agentDispatcher,
  hash,
  record,
  type AgentContext,
  type Fields,
  type PortalResolver,
} from './agents-contract.js';
import { portalAuthHeaders, resolvePortalSession } from './agents-portal-session.js';
import { planProposalApply, type ProposalApplyOptions } from './agents-proposal-apply.js';
import {
  formatTargetList,
  formatAssistantResponse,
  formatProposalDetail,
  validateAssistantMessageRequest,
} from './agents-ta1b.js';
import { jsonArgument, UsageError } from './args.js';
import { loadPortalSessionInputs, portalBaseUrl } from './config.js';
import { formatTable } from './output.js';

export const PROPOSAL_STATUSES = ['proposed', 'applied', 'rejected', 'expired', 'superseded'];

const MISSING_SESSION =
  'A signed-in Portal session is required. Set PREDICTEFY_PORTAL_TOKEN or ' +
  'PREDICTEFY_PORTAL_COOKIE, or add portal_session_token to the config.';

interface Keyed {
  idempotencyKey: string;
}

/**
 * Resolve the Portal session of one command: environment, then config. Sessions never come from
 * command arguments. With `required`, a missing session is a usage error. Without it, the caller
 * falls back to the API key.
 */
export function portalResolver(context: AgentContext, required: boolean): PortalResolver {
  return async () => {
    const inputs = await loadPortalSessionInputs(context.env, context.home);
    context.addSecret(inputs.configToken);
    const resolved = resolvePortalSession(inputs);
    if (!resolved.ok) throw new UsageError(resolved.error);
    const session = resolved.value;
    if (session === undefined) {
      if (required) throw new UsageError(MISSING_SESSION);
      return undefined;
    }
    for (const secret of session.secrets) context.addSecret(secret);
    return {
      origin: portalBaseUrl(context.env),
      headers: portalAuthHeaders(session),
      secrets: session.secrets,
    };
  };
}

/** True when this command would use a Portal session. Reads the same precedence as the request. */
export async function usesPortal(resolve: PortalResolver, command: Command): Promise<boolean> {
  return (await resolve(command)) !== undefined;
}

/** Human formatter for GET strategies/{id}/proposals. Table cells are truncated, so targets
 *  (including every rolling series parameter) print in full below the table. */
export function formatProposalList(data: Fields): string {
  const rows = Array.isArray(data.proposals) ? data.proposals.filter(record) : [];
  let output = formatTable(
    ['id', 'status', 'baseRevision', 'template', 'risk', 'createdAt', 'expiresAt'],
    rows.map((proposal) => {
      const after = record(proposal.after) ? proposal.after : undefined;
      const risk = record(proposal.riskImpact) ? proposal.riskImpact.level : undefined;
      return [
        proposal.id,
        proposal.status,
        proposal.baseRevision ?? 'new-agent',
        after?.template,
        risk,
        proposal.createdAt,
        proposal.expiresAt,
      ];
    }),
  );
  for (const proposal of rows) {
    const after = record(proposal.after) ? proposal.after : undefined;
    const targets = after ? formatTargetList(after.targets) : '';
    if (targets) output += `\nTargets of ${String(proposal.id)}:\n${targets}`;
  }
  const page = record(data.page) ? data.page : undefined;
  if (page && typeof page.nextCursor === 'string' && page.nextCursor.length > 0) {
    output += `Next page: --cursor ${page.nextCursor}\n`;
  }
  return output;
}

function formatProposalEnvelope(data: Fields): string {
  return record(data.proposal) ? formatProposalDetail(data.proposal) : formatProposalList(data);
}

function history(value: string): unknown {
  return jsonArgument(value, '--history');
}

/** Register `agents propose` and `agents proposals` on the `agents` command. */
export function registerAgentsPortal(agents: Command, context: AgentContext): void {
  const send = agentDispatcher(context, 'agents-v2', portalResolver(context, true));
  const noVenue = (command: Command, name: string) =>
    context.noVenueFilter(command, `agents ${name}`);

  const propose = agents
    .command('propose')
    .description(
      'ask the AI Strategy Builder for a proposal over a signed-in Portal session (never applied)',
    )
    .requiredOption('--message <text>', 'what the strategy or change should do', nonBlank)
    .option('--history <json>', 'earlier turns as a JSON array of {"role","text"}', history)
    .option(
      '--strategy-id <id>',
      'existing strategy to edit (default: a new open-prompt agent)',
      uuid,
    )
    .option('--base-revision <n>', 'reviewed base revision of --strategy-id', atMost(MAX_REVISION))
    .option('--template-slug <slug>', 'optional template for a new agent', nonBlank);
  addKeyOption(propose);
  propose.action(() => {
    noVenue(propose, 'propose');
    const opts = propose.opts<
      Keyed & {
        message: string;
        history?: unknown;
        strategyId?: string;
        baseRevision?: number;
        templateSlug?: string;
      }
    >();
    const edit = opts.strategyId !== undefined || opts.baseRevision !== undefined;
    if (edit && opts.templateSlug !== undefined) {
      throw new UsageError('Do not mix --strategy-id with --template-slug.');
    }
    if (edit && (opts.strategyId === undefined || opts.baseRevision === undefined)) {
      throw new UsageError('Pass --strategy-id and --base-revision together to edit a strategy.');
    }
    const turns = opts.history === undefined ? {} : { history: opts.history };
    const raw = edit
      ? {
          strategyId: opts.strategyId,
          baseRevision: opts.baseRevision,
          message: opts.message,
          ...turns,
        }
      : {
          newAgent: opts.templateSlug === undefined ? {} : { templateSlug: opts.templateSlug },
          message: opts.message,
          ...turns,
        };
    const checked = validateAssistantMessageRequest(raw);
    if (!checked.ok) throw new UsageError(`Invalid assistant request: ${checked.error}`);
    return send(
      propose,
      {
        method: 'POST',
        path: 'assistant/messages',
        idempotencyKey: opts.idempotencyKey,
        body: { ...checked.value },
      },
      formatAssistantResponse,
    );
  });

  const proposals = agents
    .command('proposals')
    .description('list, inspect, apply or reject AI Strategy Builder proposals (Portal session)');

  const list = proposals
    .command('list')
    .argument('<strategy-id>', 'strategy id', uuid)
    .description('list the proposals of one strategy, newest first')
    .addOption(
      new Option('--status <state>', 'only proposals in this state').choices(PROPOSAL_STATUSES),
    );
  addListOptions(list);
  list.action((strategyId: string) => {
    noVenue(list, 'proposals list');
    const { status, limit, cursor } = list.opts<{
      status?: string;
      limit?: number;
      cursor?: string;
    }>();
    const query: Record<string, string | number> = {};
    if (status !== undefined) query.status = status;
    if (limit !== undefined) query.limit = limit;
    if (cursor !== undefined) query.cursor = cursor;
    return send(
      list,
      { method: 'GET', path: `strategies/${strategyId}/proposals`, query },
      formatProposalList,
    );
  });

  const get = proposals
    .command('get')
    .argument('<proposal-id>', 'proposal id', uuid)
    .description('show one proposal with its changes, targets and risk impact');
  get.action((proposalId: string) => {
    noVenue(get, 'proposals get');
    return send(get, { method: 'GET', path: `proposals/${proposalId}` }, formatProposalEnvelope);
  });

  const apply = proposals
    .command('apply')
    .argument('<proposal-id>', 'proposal id', uuid)
    .description('verify the reviewed base and apply a proposal')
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
  addKeyOption(apply);
  apply.action((proposalId: string) => {
    noVenue(apply, 'proposals apply');
    const { idempotencyKey, ...rest } = apply.opts<Keyed & ProposalApplyOptions>();
    const plan = planProposalApply(proposalId, {
      expectedParentRevision: rest.expectedParentRevision,
      baseDefinitionHash: rest.baseDefinitionHash,
      newAgent: rest.newAgent,
      name: rest.name,
    });
    const path = `proposals/${proposalId}`;
    return send(
      apply,
      { method: 'POST', path: `${path}/apply`, idempotencyKey, body: plan.body },
      undefined,
      { path, validate: plan.validate },
    );
  });

  const reject = proposals
    .command('reject')
    .argument('<proposal-id>', 'proposal id', uuid)
    .description('turn a proposal down; the strategy does not change');
  addKeyOption(reject);
  reject.action((proposalId: string) => {
    noVenue(reject, 'proposals reject');
    return send(
      reject,
      {
        method: 'POST',
        path: `proposals/${proposalId}/reject`,
        idempotencyKey: reject.opts<Keyed>().idempotencyKey,
        body: {},
      },
      formatProposalEnvelope,
    );
  });
}
