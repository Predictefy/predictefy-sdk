// agents.ts: `client.agents`, the Trading Agent Studio resource (contract agents-v1.2 and
// 1c-v5) over `/v1/agents/*`. Each method is one HTTP call and returns the contract's `data` object
// as sent. The server refuses `mode: 'live'` with 403 LIVE_EXECUTION_DISABLED.
import { ValidationError } from './errors.js';
import type { HttpClient } from './http.js';
import type {
  AgentBacktest,
  AgentKillSwitch,
  AgentPage,
  AgentPaperOrder,
  AgentPublicTemplateDetail,
  AgentPublicTemplateSummary,
  AgentReadiness,
  AgentRevision,
  AgentRevisionSummary,
  AgentRun,
  AgentSchemaRegistry,
  AgentStrategyDetail,
  AgentStrategySummary,
  AgentTrade,
} from './agents-types.js';
import type {
  AgentBacktestListParams,
  AgentBacktestSeries,
  AgentBacktestSeriesParams,
  AgentBacktestTrades,
  AgentCreateBacktestParams,
  AgentCreateRevisionParams,
  AgentEngageKillSwitchParams,
  AgentEngageKillSwitchResult,
  AgentForkStrategyParams,
  AgentHaltResult,
  AgentIdempotencyParams,
  AgentKillResult,
  AgentListParams,
  AgentReadinessParams,
  AgentResetKillSwitchParams,
  AgentRunEvents,
  AgentRunEventsParams,
  AgentRunListParams,
  AgentRunOrdersParams,
  AgentRunPositions,
  AgentRunSeries,
  AgentRunSeriesParams,
  AgentStarResult,
  AgentStartRunParams,
  AgentStopRunParams,
  AgentStrategyListParams,
  AgentTemplateListParams,
  AgentUpdateStrategyParams,
  AgentValidationResult,
} from './agents-api-types.js';

const BASE = '/v1/agents';
const MAX_PAGE_LIMIT = 100;
const MAX_EVENT_LIMIT = 500;
const MAX_KEY_LENGTH = 200;

function refuse(code: string, message: string): never {
  throw new ValidationError({ status: 400, code, message, retryable: false });
}

/** One encoded path segment. Untyped callers can pass a missing id, which would otherwise be sent as
 *  the text "undefined". The transport itself refuses dot and padded segments. */
export function segment(id: unknown, method: string): string {
  if (typeof id !== 'string' || id.trim() === '') {
    refuse('VALIDATION_ERROR', `${method}: the id or slug must be a non-empty string`);
  }
  return encodeURIComponent(id);
}

function checkInteger(value: unknown, name: string, min: number, max: number, method: string) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    refuse('VALIDATION_ERROR', `${method}: ${name} must be an integer from ${min} to ${max}`);
  }
}

/** Check a list's `limit` before the call, so a bad value never costs a request. */
function paged<P extends { limit?: number }>(params: P, method: string, max = MAX_PAGE_LIMIT): P {
  if (params.limit !== undefined) checkInteger(params.limit, 'limit', 1, max, method);
  return params;
}

function charted<P extends { maxPoints?: number }>(params: P, method: string): P {
  if (params.maxPoints !== undefined) {
    checkInteger(params.maxPoints, 'maxPoints', 50, 2000, method);
  }
  return params;
}

/** Move the required key from the parameters to its header. A key is never generated here, because a
 *  retry with a new key would repeat the action. A key with whitespace is refused, not trimmed:
 *  " stop-1" would become "stop-1" and replay that earlier stop. The pattern is the API's own rule,
 *  visible ASCII from "!" to "~" without the comma, so a key the API would refuse never costs a
 *  request. A comma is refused because HTTP joins repeated headers with one. */
export function keyed(params: AgentIdempotencyParams | undefined, method: string) {
  const { idempotencyKey, ...body }: Partial<AgentIdempotencyParams> = params ?? {};
  const key = typeof idempotencyKey === 'string' ? idempotencyKey : '';
  // "undefined" and "null" come from a caller that turned a missing value into text.
  if (!/^[!-+.-~-]+$/.test(key) || key.length > MAX_KEY_LENGTH || /^(undefined|null)$/i.test(key)) {
    refuse(
      'INVALID_IDEMPOTENCY_KEY',
      `${method}: idempotencyKey is required and must have 1 to ${MAX_KEY_LENGTH} visible printable ASCII characters with no whitespace or commas, and not be exactly "null" or "undefined"; reuse the SAME key when you retry`,
    );
  }
  return { headers: { 'idempotency-key': key }, body };
}

/** `client.agents`: build strategies, backtest them, and run them as alerts or paper trades. */
export class AgentsClient {
  constructor(private readonly http: HttpClient) {}

  // Templates and strategies.

  /** GET /public/templates: the public templates, without your stars. */
  async listPublicTemplates(
    params: AgentTemplateListParams = {},
  ): Promise<{ templates: AgentPublicTemplateSummary[]; page: AgentPage }> {
    const query = paged(params, 'listPublicTemplates');
    return (
      await this.http.request<{ templates: AgentPublicTemplateSummary[]; page: AgentPage }>(
        'GET',
        `${BASE}/public/templates`,
        { query },
      )
    ).data;
  }

  /** GET /public/templates/{slug}: one public template with its documentation. */
  async getPublicTemplate(slug: string): Promise<{ template: AgentPublicTemplateDetail }> {
    const path = `${BASE}/public/templates/${segment(slug, 'getPublicTemplate')}`;
    return (await this.http.request<{ template: AgentPublicTemplateDetail }>('GET', path)).data;
  }

  /** GET /templates: the templates, with your stars. */
  async listTemplates(
    params: AgentTemplateListParams = {},
  ): Promise<{ templates: AgentStrategySummary[]; page: AgentPage }> {
    const query = paged(params, 'listTemplates');
    return (
      await this.http.request<{ templates: AgentStrategySummary[]; page: AgentPage }>(
        'GET',
        `${BASE}/templates`,
        { query },
      )
    ).data;
  }

  /** GET /templates/{slug}: one template, with your star. */
  async getTemplate(slug: string): Promise<{ template: AgentStrategyDetail }> {
    const path = `${BASE}/templates/${segment(slug, 'getTemplate')}`;
    return (await this.http.request<{ template: AgentStrategyDetail }>('GET', path)).data;
  }

  /** GET /schema: nodes, template parameters with their bounds, venues and plan limits. */
  async getSchema(): Promise<{ schema: AgentSchemaRegistry }> {
    return (await this.http.request<{ schema: AgentSchemaRegistry }>('GET', `${BASE}/schema`)).data;
  }

  /** GET /strategies: your own strategies, or the ones you starred. */
  async listStrategies(
    params: AgentStrategyListParams = {},
  ): Promise<{ strategies: AgentStrategySummary[]; page: AgentPage }> {
    const query = paged(params, 'listStrategies');
    return (
      await this.http.request<{ strategies: AgentStrategySummary[]; page: AgentPage }>(
        'GET',
        `${BASE}/strategies`,
        { query },
      )
    ).data;
  }

  /** POST /strategies/{id}/fork: a private copy of a template or of your own strategy. */
  async forkStrategy(
    id: string,
    params: AgentForkStrategyParams,
  ): Promise<{ strategy: AgentStrategyDetail }> {
    const path = `${BASE}/strategies/${segment(id, 'forkStrategy')}/fork`;
    const write = keyed(params, 'forkStrategy');
    return (await this.http.request<{ strategy: AgentStrategyDetail }>('POST', path, write)).data;
  }

  /** GET /strategies/{id}. */
  async getStrategy(id: string): Promise<{ strategy: AgentStrategyDetail }> {
    const path = `${BASE}/strategies/${segment(id, 'getStrategy')}`;
    return (await this.http.request<{ strategy: AgentStrategyDetail }>('GET', path)).data;
  }

  /** PATCH /strategies/{id}: change the name or description. */
  async updateStrategy(
    id: string,
    params: AgentUpdateStrategyParams,
  ): Promise<{ strategy: AgentStrategyDetail }> {
    const path = `${BASE}/strategies/${segment(id, 'updateStrategy')}`;
    return (
      await this.http.request<{ strategy: AgentStrategyDetail }>('PATCH', path, { body: params })
    ).data;
  }

  /** DELETE /strategies/{id}: archive it. 409 STRATEGY_HAS_ACTIVE_RUN while a run is active. */
  async archiveStrategy(id: string): Promise<{ archived: true }> {
    const path = `${BASE}/strategies/${segment(id, 'archiveStrategy')}`;
    return (await this.http.request<{ archived: true }>('DELETE', path)).data;
  }

  /** GET /strategies/{id}/revisions: newest first. */
  async listRevisions(
    id: string,
    params: AgentListParams = {},
  ): Promise<{ revisions: AgentRevisionSummary[]; page: AgentPage }> {
    const path = `${BASE}/strategies/${segment(id, 'listRevisions')}/revisions`;
    const query = paged(params, 'listRevisions');
    return (
      await this.http.request<{ revisions: AgentRevisionSummary[]; page: AgentPage }>('GET', path, {
        query,
      })
    ).data;
  }

  /** GET /strategies/{id}/revisions/{revision}. */
  async getRevision(id: string, revision: number): Promise<{ revision: AgentRevision }> {
    const strategy = segment(id, 'getRevision');
    checkInteger(revision, 'revision', 1, Number.MAX_SAFE_INTEGER, 'getRevision');
    const path = `${BASE}/strategies/${strategy}/revisions/${revision}`;
    return (await this.http.request<{ revision: AgentRevision }>('GET', path)).data;
  }

  /** POST /strategies/{id}/revisions: save a definition, or restore an earlier revision. */
  async createRevision(
    id: string,
    params: AgentCreateRevisionParams,
  ): Promise<{ revision: AgentRevision }> {
    const path = `${BASE}/strategies/${segment(id, 'createRevision')}/revisions`;
    const write = keyed(params, 'createRevision');
    return (await this.http.request<{ revision: AgentRevision }>('POST', path, write)).data;
  }

  /** POST /validate: check a definition and save nothing. */
  async validateDefinition(definition: unknown): Promise<AgentValidationResult> {
    return (
      await this.http.request<AgentValidationResult>('POST', `${BASE}/validate`, {
        body: { definition },
      })
    ).data;
  }

  /** PUT /strategies/{id}/star. */
  async starStrategy(id: string): Promise<AgentStarResult> {
    const path = `${BASE}/strategies/${segment(id, 'starStrategy')}/star`;
    return (await this.http.request<AgentStarResult>('PUT', path)).data;
  }

  /** DELETE /strategies/{id}/star. */
  async unstarStrategy(id: string): Promise<AgentStarResult> {
    const path = `${BASE}/strategies/${segment(id, 'unstarStrategy')}/star`;
    return (await this.http.request<AgentStarResult>('DELETE', path)).data;
  }

  // Backtests.

  /** POST /strategies/{id}/backtests: queue a backtest. Poll `getBacktest` for its status. */
  async createBacktest(
    strategyId: string,
    params: AgentCreateBacktestParams,
  ): Promise<{ backtest: AgentBacktest }> {
    const path = `${BASE}/strategies/${segment(strategyId, 'createBacktest')}/backtests`;
    const write = keyed(params, 'createBacktest');
    return (await this.http.request<{ backtest: AgentBacktest }>('POST', path, write)).data;
  }

  /** GET /strategies/{id}/backtests: newest first. */
  async listBacktests(
    strategyId: string,
    params: AgentBacktestListParams = {},
  ): Promise<{ backtests: AgentBacktest[]; page: AgentPage }> {
    const path = `${BASE}/strategies/${segment(strategyId, 'listBacktests')}/backtests`;
    const query = paged(params, 'listBacktests');
    if (query.revision !== undefined) {
      checkInteger(query.revision, 'revision', 1, Number.MAX_SAFE_INTEGER, 'listBacktests');
    }
    return (
      await this.http.request<{ backtests: AgentBacktest[]; page: AgentPage }>('GET', path, {
        query,
      })
    ).data;
  }

  /** GET /backtests/{id}. */
  async getBacktest(id: string): Promise<{ backtest: AgentBacktest }> {
    const path = `${BASE}/backtests/${segment(id, 'getBacktest')}`;
    return (await this.http.request<{ backtest: AgentBacktest }>('GET', path)).data;
  }

  /** GET /backtests/{id}/trades. 409 BACKTEST_NOT_COMPLETE until the backtest completes. */
  async getBacktestTrades(id: string, params: AgentListParams = {}): Promise<AgentBacktestTrades> {
    const path = `${BASE}/backtests/${segment(id, 'getBacktestTrades')}/trades`;
    const query = paged(params, 'getBacktestTrades');
    return (await this.http.request<AgentBacktestTrades>('GET', path, { query })).data;
  }

  /** GET /backtests/{id}/series. 409 BACKTEST_NOT_COMPLETE until the backtest completes. */
  async getBacktestSeries(
    id: string,
    params: AgentBacktestSeriesParams = {},
  ): Promise<AgentBacktestSeries> {
    const path = `${BASE}/backtests/${segment(id, 'getBacktestSeries')}/series`;
    const query = charted(params, 'getBacktestSeries');
    return (await this.http.request<AgentBacktestSeries>('GET', path, { query })).data;
  }

  /** POST /backtests/{id}/cancel: stop a queued or running backtest. */
  async cancelBacktest(
    id: string,
    params: AgentIdempotencyParams,
  ): Promise<{ backtest: AgentBacktest }> {
    const path = `${BASE}/backtests/${segment(id, 'cancelBacktest')}/cancel`;
    // The route takes no body, so only the header is sent.
    const { headers } = keyed(params, 'cancelBacktest');
    return (await this.http.request<{ backtest: AgentBacktest }>('POST', path, { headers })).data;
  }

  // Readiness and runs.

  /** POST /readiness: check that a revision can start now. `startRun` needs the returned id. */
  async checkReadiness(params: AgentReadinessParams): Promise<{ readiness: AgentReadiness }> {
    const write = keyed(params, 'checkReadiness');
    return (
      await this.http.request<{ readiness: AgentReadiness }>('POST', `${BASE}/readiness`, write)
    ).data;
  }

  /** POST /strategies/{id}/runs: start an alerts or paper run. No real order is ever placed. */
  async startRun(strategyId: string, params: AgentStartRunParams): Promise<{ run: AgentRun }> {
    const path = `${BASE}/strategies/${segment(strategyId, 'startRun')}/runs`;
    const write = keyed(params, 'startRun');
    return (await this.http.request<{ run: AgentRun }>('POST', path, write)).data;
  }

  /** GET /runs. */
  async listRuns(params: AgentRunListParams = {}): Promise<{ runs: AgentRun[]; page: AgentPage }> {
    const query = paged(params, 'listRuns');
    return (
      await this.http.request<{ runs: AgentRun[]; page: AgentPage }>('GET', `${BASE}/runs`, {
        query,
      })
    ).data;
  }

  /** GET /runs/{id}. */
  async getRun(id: string): Promise<{ run: AgentRun }> {
    const path = `${BASE}/runs/${segment(id, 'getRun')}`;
    return (await this.http.request<{ run: AgentRun }>('GET', path)).data;
  }

  /** GET /runs/{id}/events: pass the returned `lastSeq` as the next `afterSeq`. */
  async getRunEvents(id: string, params: AgentRunEventsParams = {}): Promise<AgentRunEvents> {
    const path = `${BASE}/runs/${segment(id, 'getRunEvents')}/events`;
    const query = paged(params, 'getRunEvents', MAX_EVENT_LIMIT);
    if (query.afterSeq !== undefined) {
      checkInteger(query.afterSeq, 'afterSeq', 0, Number.MAX_SAFE_INTEGER, 'getRunEvents');
    }
    return (await this.http.request<AgentRunEvents>('GET', path, { query })).data;
  }

  /** GET /runs/{id}/orders: the simulated orders of a run. */
  async getRunOrders(
    id: string,
    params: AgentRunOrdersParams = {},
  ): Promise<{ orders: AgentPaperOrder[]; page: AgentPage }> {
    const path = `${BASE}/runs/${segment(id, 'getRunOrders')}/orders`;
    const query = paged(params, 'getRunOrders');
    return (
      await this.http.request<{ orders: AgentPaperOrder[]; page: AgentPage }>('GET', path, {
        query,
      })
    ).data;
  }

  /** GET /runs/{id}/fills: the simulated fills of a run. */
  async getRunFills(
    id: string,
    params: AgentListParams = {},
  ): Promise<{ fills: AgentTrade[]; page: AgentPage }> {
    const path = `${BASE}/runs/${segment(id, 'getRunFills')}/fills`;
    const query = paged(params, 'getRunFills');
    return (
      await this.http.request<{ fills: AgentTrade[]; page: AgentPage }>('GET', path, { query })
    ).data;
  }

  /** GET /runs/{id}/positions: the simulated positions at `asOfSeq`. */
  async getRunPositions(id: string): Promise<AgentRunPositions> {
    const path = `${BASE}/runs/${segment(id, 'getRunPositions')}/positions`;
    return (await this.http.request<AgentRunPositions>('GET', path)).data;
  }

  /** GET /runs/{id}/series: the equity curve at `asOfSeq`. */
  async getRunSeries(id: string, params: AgentRunSeriesParams = {}): Promise<AgentRunSeries> {
    const path = `${BASE}/runs/${segment(id, 'getRunSeries')}/series`;
    const query = charted(params, 'getRunSeries');
    return (await this.http.request<AgentRunSeries>('GET', path, { query })).data;
  }

  // Stop controls. A 503 CONTROL_TIMEOUT can mean that the outcome is not confirmed. Repeat the call
  // with the same key: the server then returns the stored result or runs the action once.

  /** POST /runs/{id}/halt: stop one active run and cancel its open orders. Positions stay open. */
  async haltRun(id: string, params: AgentStopRunParams): Promise<AgentHaltResult> {
    const path = `${BASE}/runs/${segment(id, 'haltRun')}/halt`;
    return (await this.http.request<AgentHaltResult>('POST', path, keyed(params, 'haltRun'))).data;
  }

  /** POST /runs/{id}/kill: stop one run with the kill switch. */
  async killRun(id: string, params: AgentStopRunParams): Promise<AgentKillResult> {
    const path = `${BASE}/runs/${segment(id, 'killRun')}/kill`;
    return (await this.http.request<AgentKillResult>('POST', path, keyed(params, 'killRun'))).data;
  }

  /** GET /kill-switch: the state of your account's kill switch. */
  async getKillSwitch(): Promise<{ killSwitch: AgentKillSwitch }> {
    return (await this.http.request<{ killSwitch: AgentKillSwitch }>('GET', `${BASE}/kill-switch`))
      .data;
  }

  /** POST /kill-switch: stop every run of the account, or one run. */
  async engageKillSwitch(
    params: AgentEngageKillSwitchParams,
  ): Promise<AgentEngageKillSwitchResult> {
    const write = keyed(params, 'engageKillSwitch');
    return (
      await this.http.request<AgentEngageKillSwitchResult>('POST', `${BASE}/kill-switch`, write)
    ).data;
  }

  /** POST /kill-switch/reset: allow new runs again. It never restarts a stopped run. */
  async resetKillSwitch(
    params: AgentResetKillSwitchParams,
  ): Promise<{ killSwitch: AgentKillSwitch }> {
    const write = keyed(params, 'resetKillSwitch');
    return (
      await this.http.request<{ killSwitch: AgentKillSwitch }>(
        'POST',
        `${BASE}/kill-switch/reset`,
        write,
      )
    ).data;
  }
}
