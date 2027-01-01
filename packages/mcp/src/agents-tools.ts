// agents-tools.ts: the Trading Agent Studio family (/v1/agents/*) over `client.agents`. An agent can
// browse templates, fork one, check a definition, read backtests and runs, and stop runs.
//
// Always on beside the paper tools, never behind MCP_ENABLE_TRADE: every run is an alert or a paper
// simulation, so no tool here can reach a wallet or a venue. Read-only mode drops the whole family,
// as it drops the paper family.
//
// Guards:
//   - Every write needs an idempotencyKey that the CALLER chooses. No tool creates one, because a
//     retry with a new key would repeat the action. A malformed key is refused, never trimmed.
//   - The halt, kill and kill-switch tools also need `confirm: true`. Without it they return a
//     preview and send nothing.
//   - agents_engage_kill_switch needs an explicit scope, so a missing runId can never widen a stop
//     from one run to the whole account.
//   - Strict write schemas reject extra fields. Dropping a runId on reset would clear the whole
//     account's kill switch.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  PredictefyError,
  type AgentPage,
  type AgentRunEvents,
  type AgentTemplateListParams,
  type Predictefy,
} from '@predictefy/sdk';
import type { AgentToolDeps } from './agents-contract.js';
import { AGENT_STRATEGY_TYPES } from './agents-ta1b.js';
import { registerAgentsTa3Tools } from './agents-ta3-tools.js';
import {
  EVENT_KINDS,
  RUN_STATUSES,
  agentsCursorArg,
  backtestRevisionArg,
  confirmArg,
  forkRevisionArg,
  idArg,
  idempotencyKeyArg,
  nameArg,
  reasonArg,
  runIdArg,
  searchArg,
  slugArg,
  strategyIdArg,
  templateVenueArg,
} from './agents-inputs.js';
import {
  MAX_LIST_LIMIT,
  MAX_RESPONSE_BYTES,
  capPayload,
  clampLimit,
  fetchPageWithinBudget,
} from './guardrails.js';
import {
  DESTRUCTIVE,
  MUTATING,
  PAGE_CURSOR_SENTENCE,
  READ_ONLY,
  type ToolRunner,
  listLimit,
} from './tool-shared.js';

/** The API's own page defaults and its cap for run events. */
const DEFAULT_LIST_LIMIT = 25;
const DEFAULT_EVENT_LIMIT = 100;
const MAX_EVENT_LIMIT = 500;

const UNCONFIRMED_HINT =
  'the outcome is NOT confirmed. Repeat the same call with the SAME idempotencyKey. A new key could ' +
  'repeat the action.';

/** Portal-only details. The default descriptions are pinned by mcp-server-guardrails-and-shared-perf.test.ts. */
const FLATTENING_NOTE =
  ' During Stop-and-Flatten, `status` stays `running`, `live.tradingState` is `stopping` and ' +
  '`live.positionsFinal` is false. `live.haltReason` is `OWNER_FLATTEN` when the owner asks ' +
  'to sell the positions. Only the live halt response to `flatten: true` includes the boolean ' +
  '`flattening`. It reports `flattening: true` while selling and `flattening: false` after a stop. ' +
  'No MCP tool can start Stop-and-Flatten.';

const BACKTEST_PROGRESS_NOTE =
  ' `progressPct` ranges from 0 to 100. `processedThroughTs` is the recorded market time ' +
  'the replay has reached. Either field can be null or absent.';

/** What a caller can do about each refusal. The shared runner already prints the code and message. */
export const AGENTS_ERROR_HINTS = new Map<string, string>([
  [
    'PLAN_REQUIRED',
    "this account's plan does not include this Trading Agent Studio feature. Upgrade the plan, " +
      'then try again. Adding credits does not help.',
  ],
  [
    'ORG_KEY_NOT_ALLOWED',
    'switch PREDICTEFY_API_KEY to a personal API key. Organization keys are refused here.',
  ],
  [
    'REVISION_CONFLICT',
    'the strategy has a newer revision. Read it again with agents_get_strategy and continue from ' +
      'its headRevision.',
  ],
  [
    'KILL_SWITCH_ACTIVE',
    'the kill switch blocks new runs. Read it with agents_get_kill_switch. Ask the user before ' +
      'clearing it with agents_reset_kill_switch.',
  ],
  [
    'LIVE_EXECUTION_DISABLED',
    "only the modes 'alerts' and 'paper' exist. Remove mode 'live' from the request. No plan or " +
      'setting turns it on.',
  ],
  [
    'NOT_ENABLED',
    'Trading Agent Studio is turned off on this API right now. This is not a problem with your key ' +
      'or request, so do not retry now.',
  ],
  [
    'SCOPE_MISSING',
    'this API key lacks a permission. The halt, kill and kill-switch tools that act need a ' +
      "personal key with 'trade' permission. The other agents tools accept 'read' or 'trade'.",
  ],
  [
    'LIMIT_REACHED',
    'the account is at a limit, so a retry fails too. Ask the user to free a place or to change ' +
      'the plan.',
  ],
  ['CONTROL_TIMEOUT', UNCONFIRMED_HINT],
  ['IDEMPOTENCY_IN_FLIGHT', UNCONFIRMED_HINT],
  [
    'IDEMPOTENCY_KEY_REUSED',
    'an earlier, different request used this idempotencyKey, and this request did nothing. Choose ' +
      'a new key for a new action.',
  ],
]);

/** Re-throw a known refusal with its hint. Any other error passes through unchanged. */
async function withAgentsHints<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (!(err instanceof PredictefyError)) throw err;
    const hint = AGENTS_ERROR_HINTS.get(err.code);
    if (hint === undefined) throw err;
    throw new PredictefyError({
      status: err.status,
      code: err.code,
      message: `${err.message} Hint: ${hint}`,
      retryable: err.retryable,
      requestId: err.requestId,
      exchange: err.exchange,
    });
  }
}

/** Serialize a cursor page. An oversized page is fetched again at a smaller limit, so its cursor
 *  continues right after the last row shown. */
function agentsPagePayload(
  tool: string,
  limit: number | undefined,
  fetchPage: (limit: number) => Promise<{ page: AgentPage; rows: unknown[] }>,
): Promise<string> {
  return fetchPageWithinBudget(
    async (fitting) => {
      const { page, rows } = await fetchPage(fitting);
      return { page: { ...page }, data: rows };
    },
    clampLimit(limit, MAX_LIST_LIMIT, DEFAULT_LIST_LIMIT),
    (result) => JSON.stringify(result),
    MAX_RESPONSE_BYTES,
    tool,
  );
}

/** Serialize run events. When the byte budget drops events, `lastSeq` moves back to the last event
 *  shown, so passing it as the next `afterSeq` never skips one. */
function runEventsPayload({ events, lastSeq, hasMore }: AgentRunEvents): string {
  const full = JSON.stringify({ lastSeq, hasMore, data: events });
  if (Buffer.byteLength(full, 'utf8') <= MAX_RESPONSE_BYTES) return full;
  const reduced = (count: number): string =>
    JSON.stringify({
      lastSeq: events[count - 1]?.seq,
      hasMore: true,
      truncated: true,
      truncatedNote:
        `showing ${count} of ${events.length} events (${MAX_RESPONSE_BYTES}-byte response ` +
        'budget); pass lastSeq as afterSeq to continue',
      data: events.slice(0, count),
    });
  let shown = 0;
  let high = events.length - 1;
  while (shown < high) {
    const middle = Math.ceil((shown + high) / 2);
    if (Buffer.byteLength(reduced(middle), 'utf8') <= MAX_RESPONSE_BYTES) shown = middle;
    else high = middle - 1;
  }
  if (shown > 0) return reduced(shown);
  // The first event alone is too large: show a marked preview of it and let the caller step past it.
  return capPayload(events[0], {
    lastSeq: events[0]?.seq ?? lastSeq,
    hasMore: hasMore || events.length > 1,
  });
}

/** The answer of a confirm-gated tool that was called without `confirm: true`. */
function previewPayload(tool: string, target: Record<string, unknown>, effect: string): string {
  return capPayload(
    { dryRun: true, willExecute: false, action: tool, ...target },
    { note: `PREVIEW: nothing was sent. Call ${tool} again with confirm:true to ${effect}.` },
  );
}

/** Refuse a runId that contradicts the scope. Neither case is ever guessed. */
function killTarget(
  scope: 'account' | 'run',
  runId: string | undefined,
): { scope: 'account' } | { scope: 'run'; runId: string } {
  if (scope === 'account') {
    if (runId !== undefined) {
      throw new Error(
        "scope 'account' stops EVERY run, so runId is not allowed. Remove runId, or use scope 'run'.",
      );
    }
    return { scope };
  }
  if (runId === undefined) throw new Error("scope 'run' needs a runId (from agents_list_runs).");
  return { scope, runId };
}

/** Register the 16 Trading Agent Studio tools. The preview and clone tools need a signed-in Portal
 *  session, which an API key cannot replace, so they join only when the host passes `portal`. */
export function registerAgentsTools(
  server: McpServer,
  client: Predictefy,
  runner: ToolRunner,
  portal?: AgentToolDeps,
): void {
  if (portal !== undefined) registerAgentsTa3Tools(server, portal);
  const progressNote = portal === undefined ? '' : BACKTEST_PROGRESS_NOTE;
  const { agents } = client;
  /** The shared runner with the hints added. Every tool below uses it. */
  const run: ToolRunner = (work) => runner(() => withAgentsHints(work));

  // Templates and strategies.

  server.registerTool(
    'agents_list_templates',
    {
      title: 'List trading agent templates',
      description:
        'List the ready-made trading agent templates. Copy one with agents_fork_template, using ' +
        'its `id`.' +
        PAGE_CURSOR_SENTENCE,
      inputSchema: {
        q: searchArg,
        venue: templateVenueArg,
        type: z.enum(AGENT_STRATEGY_TYPES).optional(),
        sort: z.enum(['name', 'inputs']).optional().describe('inputs = by number of parameters.'),
        cursor: agentsCursorArg,
        limit: listLimit,
      },
      annotations: READ_ONLY,
    },
    async ({ limit, type, ...filters }) =>
      run(() =>
        agentsPagePayload('agents_list_templates', limit, async (fitting) => {
          const query: AgentTemplateListParams = { ...filters, limit: fitting };
          if (type !== undefined) Reflect.set(query, 'type', type);
          const { templates, page } = await agents.listTemplates(query);
          return { page, rows: templates };
        }),
      ),
  );

  server.registerTool(
    'agents_get_template',
    {
      title: 'Read one trading agent template',
      description:
        'Read one template: its definition, requirements, allowed modes and documentation.',
      inputSchema: { slug: slugArg },
      annotations: READ_ONLY,
    },
    async ({ slug }) => run(async () => capPayload((await agents.getTemplate(slug)).template)),
  );

  server.registerTool(
    'agents_list_strategies',
    {
      title: 'List your trading agent strategies',
      description: 'List your own strategies, or the ones you starred.' + PAGE_CURSOR_SENTENCE,
      inputSchema: {
        scope: z.enum(['mine', 'starred']).optional(),
        cursor: agentsCursorArg,
        limit: listLimit,
      },
      annotations: READ_ONLY,
    },
    async ({ limit, ...filters }) =>
      run(() =>
        agentsPagePayload('agents_list_strategies', limit, async (fitting) => {
          const { strategies, page } = await agents.listStrategies({ ...filters, limit: fitting });
          return { page, rows: strategies };
        }),
      ),
  );

  server.registerTool(
    'agents_get_strategy',
    {
      title: 'Read one trading agent strategy',
      description: 'Read one strategy with its newest revision (`head`) and full definition.',
      inputSchema: { strategyId: strategyIdArg },
      annotations: READ_ONLY,
    },
    async ({ strategyId }) =>
      run(async () => capPayload((await agents.getStrategy(strategyId)).strategy)),
  );

  server.registerTool(
    'agents_validate_strategy',
    {
      title: 'Check a strategy definition',
      description:
        'Check a strategy definition and save nothing. Returns `valid` and the `issues` found. An ' +
        'invalid definition is a normal answer, not a tool error.',
      inputSchema: {
        definition: z
          .record(z.string(), z.unknown())
          .describe('The full definition object, in the shape of `head.definition` of a strategy.'),
      },
      annotations: READ_ONLY,
    },
    async ({ definition }) =>
      run(async () => capPayload(await agents.validateDefinition(definition))),
  );

  // Backtests.

  server.registerTool(
    'agents_list_backtests',
    {
      title: 'List the backtests of a strategy',
      description:
        'List the backtests of one strategy, newest first.' + progressNote + PAGE_CURSOR_SENTENCE,
      inputSchema: {
        strategyId: strategyIdArg,
        revision: backtestRevisionArg,
        cursor: agentsCursorArg,
        limit: listLimit,
      },
      annotations: READ_ONLY,
    },
    async ({ strategyId, limit, ...filters }) =>
      run(() =>
        agentsPagePayload('agents_list_backtests', limit, async (fitting) => {
          const params = { ...filters, limit: fitting };
          const { backtests, page } = await agents.listBacktests(strategyId, params);
          return { page, rows: backtests };
        }),
      ),
  );

  server.registerTool(
    'agents_get_backtest',
    {
      title: 'Read one backtest',
      description:
        'Read the status and results of one backtest. `summary` is null until it completes. Report ' +
        'its `assumptions` and data gaps with the results: they are simulated, not real returns.' +
        progressNote,
      inputSchema: { backtestId: idArg('Backtest id (from agents_list_backtests).') },
      annotations: READ_ONLY,
    },
    async ({ backtestId }) =>
      run(async () => capPayload((await agents.getBacktest(backtestId)).backtest)),
  );

  // Runs.

  server.registerTool(
    'agents_list_runs',
    {
      title: 'List trading agent runs',
      description:
        'List your alert and paper runs. No run places real orders.' + PAGE_CURSOR_SENTENCE,
      inputSchema: {
        strategyId: strategyIdArg.optional(),
        status: z.enum(RUN_STATUSES).optional(),
        mode: z.enum(['alerts', 'paper']).optional(),
        cursor: agentsCursorArg,
        limit: listLimit,
      },
      annotations: READ_ONLY,
    },
    async ({ limit, ...filters }) =>
      run(() =>
        agentsPagePayload('agents_list_runs', limit, async (fitting) => {
          const { runs, page } = await agents.listRuns({ ...filters, limit: fitting });
          return { page, rows: runs };
        }),
      ),
  );

  server.registerTool(
    'agents_get_run',
    {
      title: 'Read one trading agent run',
      description:
        'Read the status and simulated results of one run.' +
        (portal === undefined ? '' : FLATTENING_NOTE),
      inputSchema: { runId: runIdArg },
      annotations: READ_ONLY,
    },
    async ({ runId }) => run(async () => capPayload((await agents.getRun(runId)).run)),
  );

  server.registerTool(
    'agents_list_run_events',
    {
      title: 'List the events of a run',
      description:
        'List what a run did, in order: decisions, alerts, simulated orders and fills, and stops. ' +
        'Pass the returned `lastSeq` as the next `afterSeq` while `hasMore` is true.',
      inputSchema: {
        runId: runIdArg,
        afterSeq: z.number().int().min(0).optional().describe('Return events after this number.'),
        kind: z.enum(EVENT_KINDS).optional(),
        limit: z
          .number()
          .optional()
          .describe(
            `Max events to return (default ${DEFAULT_EVENT_LIMIT}, cap ${MAX_EVENT_LIMIT}).`,
          ),
      },
      annotations: READ_ONLY,
    },
    async ({ runId, limit, ...filters }) =>
      run(async () =>
        runEventsPayload(
          await agents.getRunEvents(runId, {
            ...filters,
            limit: clampLimit(limit, MAX_EVENT_LIMIT, DEFAULT_EVENT_LIMIT),
          }),
        ),
      ),
  );

  server.registerTool(
    'agents_get_kill_switch',
    {
      title: 'Read the kill switch',
      description: "Read whether your account's kill switch is active, why, and since when.",
      annotations: READ_ONLY,
    },
    async () => run(async () => capPayload((await agents.getKillSwitch()).killSwitch)),
  );

  // Everything below changes a strategy, a run or the account kill switch.
  if (portal !== undefined && portal.readOnly !== false) return;

  server.registerTool(
    'agents_fork_template',
    {
      title: 'Copy a template into your strategies',
      description:
        'Create a private copy of a template that you can edit. It starts no run. A repeat with the ' +
        'SAME idempotencyKey returns the first copy, and a new key creates another copy.',
      inputSchema: z.strictObject({
        templateId: idArg('Template `id` (from agents_list_templates), not its slug.'),
        revision: forkRevisionArg,
        name: nameArg,
        orgId: idArg('Organization that owns the copy.').optional(),
        idempotencyKey: idempotencyKeyArg,
      }),
      annotations: MUTATING,
    },
    async ({ templateId, ...params }) =>
      run(async () => capPayload((await agents.forkStrategy(templateId, params)).strategy)),
  );

  // Stop controls.

  server.registerTool(
    'agents_halt_run',
    {
      title: 'Halt one run',
      description:
        'Stop one active run and cancel its open simulated orders. Its simulated positions stay ' +
        'open, and a halted run cannot be resumed. Returns a PREVIEW unless `confirm` is true.' +
        (portal === undefined
          ? ''
          : ' This tool cannot request Stop-and-Flatten. A plain live halt returns ' +
            '`liveCancelSummary`, `positionsLeftOpen` and `positionsFinal` and omits `flattening`.'),
      inputSchema: z.strictObject({
        runId: runIdArg,
        reason: reasonArg,
        idempotencyKey: idempotencyKeyArg,
        confirm: confirmArg,
      }),
      annotations: DESTRUCTIVE,
    },
    async ({ runId, confirm, ...params }) =>
      run(async () => {
        if (confirm !== true) {
          return previewPayload('agents_halt_run', { runId }, 'halt this run');
        }
        return capPayload(await agents.haltRun(runId, { ...params, confirm }));
      }),
  );

  server.registerTool(
    'agents_kill_run',
    {
      title: 'Kill one run',
      description:
        'Emergency stop of ONE run with the kill switch. It cancels the open simulated orders of ' +
        'the run, and the run cannot be resumed. Returns a PREVIEW unless `confirm` is true. For a ' +
        'normal stop use agents_halt_run.',
      inputSchema: z.strictObject({
        runId: runIdArg,
        reason: reasonArg,
        idempotencyKey: idempotencyKeyArg,
        confirm: confirmArg,
      }),
      annotations: DESTRUCTIVE,
    },
    async ({ runId, confirm, ...params }) =>
      run(async () => {
        if (confirm !== true) {
          return previewPayload('agents_kill_run', { runId }, 'kill this run');
        }
        return capPayload(await agents.killRun(runId, { ...params, confirm }));
      }),
  );

  server.registerTool(
    'agents_engage_kill_switch',
    {
      title: 'Engage the kill switch',
      description:
        "Emergency stop. scope 'account' stops EVERY run of the account and must not have a runId. " +
        "scope 'run' stops one run and needs its runId. Stopped runs cannot be resumed. Returns a " +
        'PREVIEW unless `confirm` is true.',
      inputSchema: z.strictObject({
        scope: z.enum(['account', 'run']).describe('REQUIRED. What to stop. There is no default.'),
        runId: idArg("Run id. Only for scope 'run', where it is required.").optional(),
        reason: reasonArg,
        idempotencyKey: idempotencyKeyArg,
        confirm: confirmArg,
      }),
      annotations: DESTRUCTIVE,
    },
    async ({ scope, runId, confirm, ...params }) =>
      run(async () => {
        const target = killTarget(scope, runId);
        if (confirm !== true) {
          const effect = scope === 'account' ? 'stop EVERY run of the account' : 'stop this run';
          return previewPayload('agents_engage_kill_switch', target, effect);
        }
        return capPayload(await agents.engageKillSwitch({ ...params, ...target, confirm }));
      }),
  );

  server.registerTool(
    'agents_reset_kill_switch',
    {
      title: 'Reset the kill switch',
      description:
        'Clear the kill switch so that new runs can start again. It never restarts a stopped run. ' +
        'It removes a safety stop, so ask the user first. Returns a PREVIEW unless `confirm` is true.',
      inputSchema: z.strictObject({ idempotencyKey: idempotencyKeyArg, confirm: confirmArg }),
      annotations: DESTRUCTIVE,
    },
    async ({ idempotencyKey, confirm }) =>
      run(async () => {
        if (confirm !== true) {
          return previewPayload('agents_reset_kill_switch', {}, 'allow new runs again');
        }
        const result = await agents.resetKillSwitch({ idempotencyKey, confirm: 'RESET' });
        return capPayload(result.killSwitch);
      }),
  );
}
