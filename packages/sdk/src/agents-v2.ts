import type {
  AgentForkStrategyParams,
  AgentIdempotencyParams,
  AgentListParams,
} from './agents-api-types.js';
import type { AgentPage } from './agents-types.js';
import type { HttpClient } from './http.js';
import {
  type Guard,
  type Parsed,
  bool,
  either,
  hash,
  invalidResponse,
  list,
  oneOf,
  page,
  pagination,
  record,
  refine,
  refuse,
  revision,
  safeJson,
  shape,
  text,
  timestamp,
  uuid,
} from './agents-v2-validation.js';
import {
  type AgentV2Schema,
  type AgentV2Strategy,
  access,
  savedRevision,
  schema,
  strategies,
  strategy,
} from './agents-v2-strategies.js';
import {
  type AgentSweep,
  type AgentSweepRequest,
  type AgentSweepResults,
  index,
  results,
  sweep,
  sweepRequest,
} from './agents-v2-sweeps.js';
import {
  type AgentProposal,
  type AgentProposalRequest,
  kind,
  note,
  proposal,
  proposalRequest,
  status,
} from './agents-v2-proposals.js';
import { backtestSignals, parity, runSignals } from './agents-v2-signals.js';

export type {
  AgentProposal,
  AgentProposalRequest,
  AgentSweep,
  AgentSweepRequest,
  AgentSweepResults,
  AgentV2Schema,
  AgentV2Strategy,
};

type Mutation = 'POST' | 'PUT' | 'DELETE';
export interface AgentsV2Requester {
  request(
    method: 'GET' | Mutation,
    path: string,
    options: Parameters<HttpClient['request']>[2],
  ): Promise<{ data: unknown; success?: true }>;
}
type Empty = Record<string, never>;
const contract = { 'x-predictefy-agents-contract': 'agents-v2' };
const empty = shape({});
const paged = shape({}, pagination);
const resultQuery = shape({}, { ...pagination, sort: oneOf('rank', 'index') });
const proposalQuery = shape({}, { ...pagination, kind, status });
const strategyQuery = either(
  shape({ scope: oneOf('org'), orgId: uuid }, pagination),
  shape({}, { ...pagination, scope: oneOf('mine', 'starred') }),
);
const name = refine(text, (v) => Array.from(v).length <= 80 && !/\p{Cc}/u.test(v));
const fork = shape({}, { revision, name, orgId: uuid });
const confirm = oneOf(true);
const share = shape({ orgId: uuid, access, confirm });
const approve = shape({ expectedParentRevision: revision, baseDefinitionHash: hash }, { name });
const applied = shape({ strategy, revision: savedRevision });
const changed = shape({ changed: bool });
export type AgentApproveProposalParams = AgentIdempotencyParams & Parsed<typeof approve>;
export type AgentShareStrategyParams = AgentIdempotencyParams & Parsed<typeof share>;

function segment(id: string) {
  if (!uuid(id)) refuse('Expected an agent resource UUID');
  return encodeURIComponent(id);
}
function keyed<T>(params: AgentIdempotencyParams, guard: Guard<T>) {
  if (!record(params) || !safeJson(params)) refuse('Invalid mutation parameters');
  const { idempotencyKey: key, ...body } = params;
  if (
    !Object.hasOwn(params, 'idempotencyKey') ||
    typeof key !== 'string' ||
    !/^[!-+.-~-]{1,200}$/.test(key) ||
    /^(null|undefined)$/i.test(key)
  ) {
    refuse('A valid idempotencyKey is required for agents-v2 writes', 'INVALID_IDEMPOTENCY_KEY');
  }
  if (!guard(body)) refuse('Invalid agents-v2 request body');
  return { headers: { ...contract, 'idempotency-key': key }, body };
}

/** Standalone agents-v2 resource. Pass the SDK HTTP transport or an equivalent requester. */
export class AgentsV2Client {
  constructor(private readonly http: AgentsV2Requester) {}

  private async send<T>(
    method: 'GET' | Mutation,
    path: string,
    options: Parameters<HttpClient['request']>[2],
    guard: Guard<T>,
  ): Promise<T> {
    const response = await this.http.request(method, '/v1/agents' + path, options);
    if (!record(response) || ('success' in response && response.success !== true))
      invalidResponse();
    const data: unknown = Object.getOwnPropertyDescriptor(response, 'data')?.value;
    if (!safeJson(data) || !guard(data)) invalidResponse();
    return data;
  }

  private read<T>(path: string, query: object, allowed: Guard<unknown>, guard: Guard<T>) {
    if (!safeJson(query) || !allowed(query)) refuse('Invalid agents-v2 query');
    return this.send(
      'GET',
      path,
      { headers: { ...contract }, ...(Object.keys(query).length ? { query } : {}) },
      guard,
    );
  }

  private write<T>(
    method: Mutation,
    path: string,
    params: AgentIdempotencyParams,
    body: Guard<unknown> | null,
    guard: Guard<T>,
  ) {
    const options = keyed(params, body ?? empty);
    return this.send(method, path, body ? options : { headers: options.headers }, guard);
  }

  /** Discovery is the contract-specific schema. The server omits schema.v2 when advanced strategies are disabled. */
  async getCapabilities(params: Empty = {}): Promise<{ schema: AgentV2Schema }> {
    return this.read('/schema', params, empty, shape({ schema }));
  }

  async createSweep(
    id: string,
    params: AgentIdempotencyParams & AgentSweepRequest,
  ): Promise<{ sweep: AgentSweep }> {
    return this.write(
      'POST',
      '/strategies/' + segment(id) + '/sweeps',
      params,
      sweepRequest,
      refine(shape({ sweep }), (v) => v.sweep.strategyId === id),
    );
  }

  async listSweeps(
    id: string,
    params: AgentListParams = {},
  ): Promise<{ sweeps: AgentSweep[]; page: AgentPage }> {
    return this.read(
      '/strategies/' + segment(id) + '/sweeps',
      params,
      paged,
      shape({ sweeps: list(sweep, 0, 100), page }),
    );
  }

  async getSweep(id: string, params: Empty = {}): Promise<{ sweep: AgentSweep }> {
    return this.read(
      '/sweeps/' + segment(id),
      params,
      empty,
      refine(shape({ sweep }), (v) => v.sweep.id === id),
    );
  }

  async cancelSweep(id: string, params: AgentIdempotencyParams): Promise<{ sweep: AgentSweep }> {
    return this.write(
      'POST',
      '/sweeps/' + segment(id) + '/cancel',
      params,
      null,
      refine(shape({ sweep }), (v) => v.sweep.id === id),
    );
  }

  /** Ranks describe past performance on the selected sample. They do not forecast future returns. */
  async getSweepResults(
    id: string,
    params: Parsed<typeof resultQuery> = {},
  ): Promise<AgentSweepResults> {
    return this.read(
      '/sweeps/' + segment(id) + '/results',
      params,
      resultQuery,
      refine(results, (v) => v.sweepId === id),
    );
  }

  async proposeSweepResult(
    id: string,
    resultIndex: number,
    params: AgentIdempotencyParams & { note?: string },
  ): Promise<{ proposal: AgentProposal }> {
    if (!index(resultIndex)) refuse('Expected a sweep result index from 0 to 499');
    return this.write(
      'POST',
      '/sweeps/' + segment(id) + '/results/' + resultIndex + '/proposal',
      params,
      shape({}, { note }),
      refine(
        shape({ proposal }),
        (v) =>
          v.proposal.status === 'proposed' &&
          v.proposal.sweep?.id === id &&
          v.proposal.sweep.index === resultIndex,
      ),
    );
  }

  /** Propose a change for review. This never saves a revision. */
  async createProposal(
    id: string,
    params: AgentIdempotencyParams & AgentProposalRequest,
  ): Promise<{ proposal: AgentProposal }> {
    return this.write(
      'POST',
      '/strategies/' + segment(id) + '/proposals',
      params,
      proposalRequest,
      refine(
        shape({ proposal }),
        (v) =>
          v.proposal.status === 'proposed' &&
          v.proposal.origin === 'user' &&
          v.proposal.strategyId === id,
      ),
    );
  }

  async listProposals(
    id: string,
    params: Parsed<typeof proposalQuery> = {},
  ): Promise<{ proposals: AgentProposal[]; page: AgentPage }> {
    return this.read(
      '/strategies/' + segment(id) + '/proposals',
      params,
      proposalQuery,
      shape({ proposals: list(proposal, 0, 100), page }),
    );
  }

  async getProposal(id: string, params: Empty = {}): Promise<{ proposal: AgentProposal }> {
    return this.read(
      '/proposals/' + segment(id),
      params,
      empty,
      refine(shape({ proposal }), (v) => v.proposal.id === id),
    );
  }

  /** Human approval only. Supply the revision and hash from the proposal you reviewed. */
  async approveProposal(
    id: string,
    params: AgentApproveProposalParams,
  ): Promise<Parsed<typeof applied>> {
    const path = '/proposals/' + segment(id) + '/apply';
    const {
      headers,
      body: { baseDefinitionHash, ...body },
    } = keyed(params, approve);
    // The closed apply body accepts only the revision and optional name. Verify the immutable
    // proposal base here. The server compares the head revision again inside the transaction.
    const { proposal: stored } = await this.getProposal(id);
    if (
      stored.baseRevision !== body.expectedParentRevision ||
      stored.baseDefinitionHash !== baseDefinitionHash
    ) {
      refuse('The reviewed proposal base does not match', 'PROPOSAL_STALE');
    }
    if (stored.status !== 'proposed' && stored.status !== 'applied')
      refuse('Proposal is no longer open', 'PROPOSAL_ALREADY_DECIDED');
    // An applied proposal may be a retry after a lost reply. Only the caller's original key can replay it.
    return this.send(
      'POST',
      path,
      { headers, body },
      refine(
        applied,
        (v) =>
          v.strategy.id === stored.strategyId &&
          v.revision.strategyId === stored.strategyId &&
          v.revision.proposalId === id &&
          v.revision.parentRevision === body.expectedParentRevision,
      ),
    );
  }

  async applyProposal(id: string, params: AgentApproveProposalParams) {
    return this.approveProposal(id, params);
  }

  async rejectProposal(
    id: string,
    params: AgentIdempotencyParams,
  ): Promise<{ proposal: AgentProposal }> {
    return this.write(
      'POST',
      '/proposals/' + segment(id) + '/reject',
      params,
      null,
      refine(shape({ proposal }), (v) => v.proposal.id === id && v.proposal.status === 'rejected'),
    );
  }

  async getBacktestSignals(
    id: string,
    params: AgentListParams = {},
  ): Promise<Parsed<typeof backtestSignals>> {
    return this.read(
      '/backtests/' + segment(id) + '/signals',
      params,
      paged,
      refine(backtestSignals, (v) => v.backtestId === id),
    );
  }

  async getRunSignals(
    id: string,
    params: AgentListParams = {},
  ): Promise<Parsed<typeof runSignals>> {
    return this.read(
      '/runs/' + segment(id) + '/signals',
      params,
      paged,
      refine(runSignals, (v) => v.runId === id),
    );
  }

  async getRunParity(id: string, params: AgentListParams = {}): Promise<Parsed<typeof parity>> {
    return this.read(
      '/runs/' + segment(id) + '/parity',
      params,
      paged,
      refine(parity, (v) => v.runId === id),
    );
  }

  async listOrgViewers(orgId: string, params: Empty = {}) {
    return this.read(
      '/orgs/' + segment(orgId) + '/strategy-viewers',
      params,
      empty,
      shape({ viewers: list(shape({ accountId: uuid, grantedAt: timestamp })) }),
    );
  }

  async allowOrgViewer(
    orgId: string,
    accountId: string,
    params: AgentIdempotencyParams & { confirm: true },
  ) {
    return this.write(
      'PUT',
      '/orgs/' + segment(orgId) + '/strategy-viewers/' + segment(accountId),
      params,
      shape({ confirm }),
      changed,
    );
  }

  async removeOrgViewer(orgId: string, accountId: string, params: AgentIdempotencyParams) {
    return this.write(
      'DELETE',
      '/orgs/' + segment(orgId) + '/strategy-viewers/' + segment(accountId),
      params,
      null,
      changed,
    );
  }

  /** Both creating a share and changing access use this PUT. */
  async shareStrategy(
    id: string,
    params: AgentShareStrategyParams,
  ): Promise<{ strategy: AgentV2Strategy }> {
    return this.write(
      'PUT',
      '/strategies/' + segment(id) + '/share',
      params,
      share,
      refine(
        shape({ strategy }),
        (v) =>
          v.strategy.id === id &&
          v.strategy.share?.orgId === params.orgId &&
          v.strategy.share.access === params.access,
      ),
    );
  }

  async unshareStrategy(id: string, params: AgentIdempotencyParams) {
    return this.write(
      'DELETE',
      '/strategies/' + segment(id) + '/share',
      params,
      null,
      shape({ unshared: bool }),
    );
  }

  async listStrategies(
    params: Parsed<typeof strategyQuery> = {},
  ): Promise<Parsed<typeof strategies>> {
    return this.read('/strategies', params, strategyQuery, strategies);
  }

  async listOrgShares(orgId: string, params: AgentListParams = {}) {
    segment(orgId);
    if (!safeJson(params) || !paged(params)) refuse('Invalid share list parameters');
    return this.listStrategies({ scope: 'org', orgId, ...params });
  }

  async forkStrategy(
    id: string,
    params: AgentForkStrategyParams,
  ): Promise<{ strategy: AgentV2Strategy }> {
    return this.write(
      'POST',
      '/strategies/' + segment(id) + '/fork',
      params,
      fork,
      shape({ strategy }),
    );
  }

  /** Install a private copy through the contract's fork operation. */
  async installStrategy(id: string, params: AgentForkStrategyParams) {
    return this.forkStrategy(id, params);
  }
}
