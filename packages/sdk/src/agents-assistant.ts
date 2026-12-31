import { keyed, segment } from './agents.js';
import type {
  AgentAssistantDraftParams,
  AgentAssistantReplyExtras,
  AgentIdempotencyParams,
} from './agents-api-types.js';
import type {
  AgentMode,
  AgentRevision,
  AgentStrategyDefinition,
  AgentStrategyDetail,
  AgentTarget,
  AgentValidationIssue,
} from './agents-types.js';
import { record, refuse, safeJson, uuid } from './agents-v2-validation.js';
import { HttpClient, type BareBodyClassifier } from './http.js';

export interface AgentsAssistantClientOptions {
  baseUrl: string;
  fetch: typeof fetch;
}

export interface AgentAssistantHistoryTurn {
  role: 'user' | 'assistant';
  text: string;
}

export type AgentAssistantMessageParams = AgentIdempotencyParams & {
  message: string;
  history?: AgentAssistantHistoryTurn[];
} & (
    | ({
        newAgent: { templateSlug?: string };
        strategyId?: never;
        baseRevision?: never;
      } & AgentAssistantDraftParams)
    | {
        strategyId: string;
        baseRevision: number;
        newAgent?: never;
        currentDraft?: never;
        proposalId?: never;
      }
  );

export interface AgentApplyProposalParams extends AgentIdempotencyParams {
  /** Send null for a new strategy or the reviewed base revision for an edit. */
  expectedParentRevision: number | null;
  name?: string;
}

export interface AgentApplyProposalResult {
  strategy: AgentStrategyDetail;
  revision: AgentRevision;
}

type Change<T> = { before: T; after: T };
export type AgentAssistantProposalChange = { path: string; label: string } & (
  | { op: 'set_param'; before: number | null; after: number; unit: string | null }
  | ({ op: 'set_mode'; unit: null } & Change<AgentMode>)
  | ({ op: 'set_venues'; unit: null } & Change<string[]>)
  | ({
      op: 'add_target' | 'remove_target' | 'replace_target';
      unit: null;
    } & Change<AgentTarget | null>)
);

export interface AgentAssistantRiskImpact {
  level: 'lower' | 'neutral' | 'higher';
  exposureCents: Change<number | null>;
  lossCents: Change<number | null>;
  modeChange: Change<AgentMode> | null;
  notes: string[];
}

export interface AgentAssistantProposal {
  id: string;
  status: 'proposed' | 'applied' | 'rejected' | 'expired' | 'superseded';
  strategyId: string | null;
  baseRevision: number | null;
  baseDefinitionHash: string | null;
  newAgent: { templateSlug: string } | null;
  before: AgentStrategyDefinition | null;
  after: AgentStrategyDefinition;
  changes: AgentAssistantProposalChange[];
  explanation: string;
  riskImpact: AgentAssistantRiskImpact;
  expiresAt: string;
  createdAt: string;
  appliedStrategyId: string | null;
  appliedRevision: number | null;
}

export interface AgentAssistantResult {
  reply: {
    kind: 'proposal' | 'explanation' | 'clarification' | 'refusal';
    text: string;
    missingInputs?: string[];
    issues?: AgentValidationIssue[];
  } & AgentAssistantReplyExtras;
  proposal: AgentAssistantProposal | null;
}

const PORTAL_AGENTS_BASE = '/api/platform/v1/agents';
const DISALLOWED_ID_ESCAPE = /[/\\]|%(?:25|2e|2f|5c)/i;

// The portal wraps responses in { ok: true, data }.
const portalEnvelope: BareBodyClassifier = (body, status) => {
  if (status === 503) return 'unavailable';
  return record(body) && body.ok === true && record(body.data) ? 'ok' : 'invalid';
};

const proposalEnvelope: BareBodyClassifier = (body, status) => {
  if (status === 503) return 'unavailable';
  return record(body) && body.ok === true && record(body.data) && record(body.data.proposal)
    ? 'ok'
    : 'invalid';
};

function proposalPath(id: string, method: string, suffix = ''): string {
  const encoded = segment(id, method);
  if (id === '.' || id === '..' || id.trim() !== id || DISALLOWED_ID_ESCAPE.test(id)) {
    refuse(
      `${method}: proposal id must not be a dot segment, padded with whitespace, or contain path separators`,
      'INVALID_PATH_SEGMENT',
    );
  }
  return `/proposals/${encoded}${suffix}`;
}

function sanitizeHistory(history: unknown): AgentAssistantHistoryTurn[] | undefined {
  if (history === undefined) return undefined;
  if (!Array.isArray(history)) {
    refuse('sendAssistantMessage: history must be an array of { role, text } turns');
  }
  const clean: AgentAssistantHistoryTurn[] = [];
  for (let i = 0; i < history.length; i++) {
    if (!Object.hasOwn(history, i)) {
      refuse(`sendAssistantMessage: history[${i}] must be a { role, text } object`);
    }
    const turn: unknown = history[i];
    if (!record(turn) || !Object.hasOwn(turn, 'role') || !Object.hasOwn(turn, 'text')) {
      refuse(`sendAssistantMessage: history[${i}] must be an object with role and text`);
    }
    const role: unknown = turn.role;
    const text: unknown = turn.text;
    if ((role !== 'user' && role !== 'assistant') || typeof text !== 'string') {
      refuse(
        `sendAssistantMessage: history[${i}] requires role "user" or "assistant" and string text`,
      );
    }
    clean.push({ role, text });
  }
  return clean;
}

/** The API takes these fields only with newAgent, and only one of them. */
function draftFields(
  params: AgentAssistantDraftParams,
  hasNewAgent: boolean,
): AgentAssistantDraftParams {
  const { currentDraft, proposalId } = params;
  if (currentDraft === undefined && proposalId === undefined) return {};
  if (!hasNewAgent) {
    refuse('sendAssistantMessage: currentDraft and proposalId require newAgent');
  }
  if (currentDraft !== undefined && proposalId !== undefined) {
    refuse('sendAssistantMessage: send either currentDraft or proposalId, not both');
  }
  if (proposalId !== undefined) {
    if (!uuid(proposalId)) refuse('sendAssistantMessage: proposalId must be a UUID');
    return { proposalId };
  }
  if (!record(currentDraft) || !safeJson(currentDraft)) {
    refuse('sendAssistantMessage: currentDraft must be a plain JSON object');
  }
  return { currentDraft };
}

function buildMessageBody(params: AgentAssistantMessageParams): Record<string, unknown> {
  if (!record(params)) {
    refuse('sendAssistantMessage: params must be an object');
  }
  const message: unknown = params.message;
  if (typeof message !== 'string') {
    refuse('sendAssistantMessage: message must be a string');
  }
  const history = sanitizeHistory(params.history);
  const hasNewAgent = Object.hasOwn(params, 'newAgent') && params.newAgent !== undefined;
  const hasStrategyId = Object.hasOwn(params, 'strategyId') && params.strategyId !== undefined;
  const hasBaseRevision =
    Object.hasOwn(params, 'baseRevision') && params.baseRevision !== undefined;
  const draft = draftFields(params, hasNewAgent);

  if (hasNewAgent) {
    if (hasStrategyId || hasBaseRevision) {
      refuse('sendAssistantMessage: newAgent cannot be combined with strategyId or baseRevision');
    }
    const rawNewAgent: unknown = params.newAgent;
    if (!record(rawNewAgent)) {
      refuse('sendAssistantMessage: newAgent must be an object');
    }
    const newAgent: Record<string, string> = {};
    if (Object.hasOwn(rawNewAgent, 'templateSlug') && rawNewAgent.templateSlug !== undefined) {
      const slug: unknown = rawNewAgent.templateSlug;
      if (typeof slug !== 'string') {
        refuse('sendAssistantMessage: newAgent.templateSlug must be a string');
      }
      newAgent.templateSlug = slug;
    }
    return history === undefined
      ? { newAgent, message, ...draft }
      : { newAgent, message, history, ...draft };
  }

  const strategyId: unknown = params.strategyId;
  const baseRevision: unknown = params.baseRevision;
  if (typeof strategyId !== 'string' || strategyId.trim() === '') {
    refuse('sendAssistantMessage: provide newAgent or a non-empty strategyId and baseRevision');
  }
  if (typeof baseRevision !== 'number' || !Number.isSafeInteger(baseRevision) || baseRevision < 1) {
    refuse('sendAssistantMessage: baseRevision must be a positive integer');
  }
  return history === undefined
    ? { strategyId, baseRevision, message }
    : { strategyId, baseRevision, message, history };
}

function buildApplyBody(params: AgentApplyProposalParams): Record<string, unknown> {
  if (!record(params)) {
    refuse('applyProposal: params must be an object');
  }
  const expectedParentRevision: unknown = params.expectedParentRevision;
  if (
    expectedParentRevision !== null &&
    (typeof expectedParentRevision !== 'number' ||
      !Number.isSafeInteger(expectedParentRevision) ||
      expectedParentRevision < 1)
  ) {
    refuse('applyProposal: expectedParentRevision must be null or a positive integer');
  }
  if (Object.hasOwn(params, 'name') && params.name !== undefined) {
    const name: unknown = params.name;
    if (typeof name !== 'string') {
      refuse('applyProposal: name must be a string');
    }
    return { expectedParentRevision, name };
  }
  return { expectedParentRevision };
}

/** The assistant uses a signed-in portal session. Supply the portal origin and its authenticated fetch. */
export class AgentsAssistantClient {
  private readonly http: HttpClient;

  constructor(options: AgentsAssistantClientOptions) {
    this.http = new HttpClient({ baseUrl: options.baseUrl, fetchFn: options.fetch });
  }

  private async request<T>(
    method: 'GET' | 'POST',
    path: string,
    opts: { headers?: Record<string, string>; body?: Record<string, unknown> },
    bareBody: BareBodyClassifier,
  ): Promise<T> {
    const response = await this.http.request<{ ok: true; data: T }>(
      method,
      PORTAL_AGENTS_BASE + path,
      { ...opts, bareBody },
    );
    return response.data.data;
  }

  /** Pass newAgent: {} to let the server choose the template. This only drafts a proposal. */
  async sendAssistantMessage(params: AgentAssistantMessageParams): Promise<AgentAssistantResult> {
    const { headers } = keyed(params, 'sendAssistantMessage');
    const body = buildMessageBody(params);
    return this.request('POST', '/assistant/messages', { headers, body }, portalEnvelope);
  }

  /** Fetch one proposal owned by the signed-in portal caller. */
  async getProposal(id: string): Promise<AgentAssistantProposal> {
    const path = proposalPath(id, 'getProposal');
    const data = await this.request<{ proposal: AgentAssistantProposal }>(
      'GET',
      path,
      {},
      proposalEnvelope,
    );
    return data.proposal;
  }

  /** Save a proposal only after the user reviews and approves it. */
  async applyProposal(
    id: string,
    params: AgentApplyProposalParams,
  ): Promise<AgentApplyProposalResult> {
    const path = proposalPath(id, 'applyProposal', '/apply');
    const { headers } = keyed(params, 'applyProposal');
    const body = buildApplyBody(params);
    return this.request('POST', path, { headers, body }, portalEnvelope);
  }

  /** Reject a pending proposal without modifying any strategy. */
  async rejectProposal(
    id: string,
    params?: AgentIdempotencyParams,
  ): Promise<AgentAssistantProposal> {
    const path = proposalPath(id, 'rejectProposal', '/reject');
    const { headers } = keyed(params, 'rejectProposal');
    const data = await this.request<{ proposal: AgentAssistantProposal }>(
      'POST',
      path,
      { headers, body: {} },
      proposalEnvelope,
    );
    return data.proposal;
  }
}
