// agents-v1.3 uses the Portal origin and keeps live mode separate from TA1.
import { randomUUID } from 'node:crypto';
import type { AgentListParams } from './agents-api-types.js';
import type {
  AgentKillSwitch,
  AgentPage,
  AgentPaperOrder,
  AgentPosition,
  AgentRun,
  LiveRunStatus,
} from './agents-types.js';
import type {
  BindingInput,
  LegPolicy,
  LiveCaps,
  LiveCancelSummary,
  LiveOrderDetail,
  LiveRun,
} from './agents-live.js';
import { NetworkError, ValidationError } from './errors.js';
import { HttpClient, type HttpClientOptions } from './http.js';

export interface LiveRequestOptions {
  /** Supply the same key on the first attempt and every manual retry. */
  idempotencyKey?: string;
}

export type { LiveCaps, LiveCancelSummary, LiveOrderDetail, LiveRun };
export type LiveBindingInput = BindingInput;
export type LiveLegPolicy = LegPolicy;

export type LiveCapsPatchBody = {
  [K in keyof LiveCaps]: Pick<LiveCaps, K> & Partial<LiveCaps>;
}[keyof LiveCaps];

export interface LiveSettings {
  caps: LiveCaps;
  legPolicy: LiveLegPolicy;
  bindings: [string] | [string, string];
}

export interface LiveReadinessBody {
  strategyId: string;
  revision: number;
  mode: 'live';
  live: LiveSettings;
}

export interface StartLiveRunBody {
  revision: number;
  mode: 'live';
  readinessId: string;
  confirm: true;
  live: LiveSettings & { confirmLive: true | 'START_LIVE_TRADING' };
}

export interface LiveStopBody {
  confirm: true;
  reason?: string;
}

export interface LiveHaltBody extends LiveStopBody {
  /** True cancels resting orders and sells confirmed positions with reduce-only orders. */
  flatten?: boolean;
}

export interface LiveConsentBody {
  termsVersion: string;
  termsHash: string;
  acknowledge: 'I_ACCEPT_LIVE_TRADING_RISK';
}

export interface LiveConsent {
  id: string;
  termsVersion: string;
  termsHash: string;
  actorType: 'account' | 'api_key';
  acceptedAt: string;
  revokedAt: string | null;
}

type Lane = LiveBindingInput['lane'];

export interface LiveEligibility {
  eligible: boolean;
  planEntitled: boolean;
  consentActive: boolean;
  currentTermsVersion: string | null;
  /** SHA-256 hash of the current terms, sent back as `termsHash` on consent. Older servers omit it. */
  currentTermsHash?: string | null;
  limitsConfigured: boolean;
  activeLiveRuns: number;
  maxLiveRuns: 1;
  verifiedBindings: number;
  enabledLanes: Lane[];
  reasons: string[];
}

export interface LiveBinding {
  id: string;
  lane: Lane;
  venue: string;
  status: 'pending' | 'verified' | 'suspended' | 'revoked' | 'failed';
  credentialId: string | null;
  relayId: string | null;
  walletAddress: string | null;
  dedicated: boolean;
  country: string | null;
  countryAttestedAt: string | null;
  verifiedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  failureCode: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface LiveRelayInput {
  name: string;
  baseUrl: string;
  keyId: string;
  publicKey: string;
}

export interface LiveRelay extends Omit<LiveRelayInput, 'publicKey'> {
  id: string;
  kind: 'self' | 'partner';
  status: 'pending' | 'verified' | 'suspended';
  createdAt: string;
  updatedAt: string;
}

export type LiveReadinessCheckCode =
  | 'REVISION_VALID'
  | 'KILL_SWITCH_CLEAR'
  | 'TARGETS_OPEN'
  | 'BOOKS_FRESH'
  | 'FEES_VERIFIED'
  | 'VENUE_CAPABLE'
  | 'PLAN_ENTITLED'
  | 'LIMITS_SET'
  | 'PAYOUT_COMPATIBLE'
  | 'LIVE_CONSENT'
  | 'LIVE_CAPS'
  | 'LIVE_BINDINGS'
  | 'LIVE_EXECUTOR'
  | 'LIVE_RUN_SLOT'
  | 'VENUE_BALANCE';

export interface LiveReadiness {
  id: string;
  passed: boolean;
  expiresAt: string;
  killEpoch: number;
  definitionHash: string;
  checks: { code: LiveReadinessCheckCode; passed: boolean; detail: string }[];
}

export type LiveReconciliationStatus = Omit<LiveRun, 'caps' | 'legPolicy' | 'bindings' | 'usage'>;

export interface LiveRunEnvelope extends Omit<AgentRun, 'mode' | 'status'> {
  mode: 'live';
  status: LiveRunStatus;
  live: LiveRun;
}

export interface HaltLiveRunResult {
  run: LiveRunEnvelope;
  liveCancelSummary: LiveCancelSummary;
  positionsLeftOpen: AgentPosition[];
  positionsFinal: boolean;
  /** Present when `flatten: true` was sent. True while the run is still selling its positions. */
  flattening?: boolean;
}

export interface KillLiveRunResult extends Omit<HaltLiveRunResult, 'flattening'> {
  killSwitch: AgentKillSwitch;
  fence: 'postgres_only';
}

export interface LiveRunOrder extends AgentPaperOrder {
  live: LiveOrderDetail;
}

export interface LiveOrderQuery extends AgentListParams {
  state?: LiveOrderDetail['state'];
  receiptsState?: LiveOrderDetail['receiptsState'];
}

const BASE = '/api/platform/v1/agents';

function refuse(code: string, message: string): never {
  throw new ValidationError({ status: 400, code, message, retryable: false });
}

function segment(id: string): string {
  if (
    typeof id !== 'string' ||
    !id ||
    id.trim() !== id ||
    id === '.' ||
    id === '..' ||
    /[/\\\p{Cc}\p{Cs}]|%(?:25|2e|2f|5c|[01][a-f0-9]|7f)/iu.test(id)
  ) {
    refuse('INVALID_PATH_SEGMENT', 'Expected a single non-empty, unpadded path id');
  }
  return encodeURIComponent(id);
}

function runPath(id: string): string {
  return `/runs/${segment(id)}/live`;
}

function headers(method: string, opts?: LiveRequestOptions): Record<string, string> {
  const result: Record<string, string> = { 'x-predictefy-agents-contract': 'agents-v1.3' };
  let key = opts?.idempotencyKey;
  if (key === undefined && method !== 'GET') key = randomUUID();
  if (key !== undefined) {
    if (
      typeof key !== 'string' ||
      !/^[!-+.-~-]{1,200}$/.test(key) ||
      /^(undefined|null|none)$/i.test(key)
    ) {
      refuse(
        'INVALID_IDEMPOTENCY_KEY',
        'Expected 1 to 200 visible ASCII characters without commas',
      );
    }
    result['idempotency-key'] = key;
  }
  return result;
}

// Adapt only the Portal success flag. HttpClient retains auth, deadlines and typed errors.
class PortalResponse extends Response {
  override json = async (): Promise<unknown> => {
    const envelope: unknown = JSON.parse(await this.text());
    if (envelope && typeof envelope === 'object' && 'ok' in envelope && !('success' in envelope)) {
      return { ...envelope, success: envelope.ok };
    }
    return envelope;
  };
}

function portalHttp(options: HttpClientOptions): HttpClient {
  const send = options.fetchFn ?? globalThis.fetch;
  return new HttpClient({
    ...options,
    fetchFn: async (input, init) => {
      const response = await send(input, init);
      return response.ok ? new PortalResponse(response.body, response) : response;
    },
  });
}

/** Pass Portal HTTP options or a transport that already returns SDK envelopes.
 * Each write gets a fresh UUID unless the caller supplies a stable retry key. */
export class AgentsLiveClient {
  private readonly http: Pick<HttpClient, 'request'>;

  constructor(http: Pick<HttpClient, 'request'> | HttpClientOptions) {
    this.http = 'request' in http ? http : portalHttp(http);
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    opts?: LiveRequestOptions,
    body?: object,
    query?: LiveOrderQuery,
  ): Promise<T> {
    const limit = query?.limit;
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) {
      refuse('VALIDATION_ERROR', 'limit must be an integer from 1 to 100');
    }
    const { data } = await this.http.request<T>(method, BASE + path, {
      headers: headers(method, opts),
      body,
      query,
    });
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new NetworkError({
        status: 0,
        code: 'INVALID_RESPONSE',
        retryable: false,
        message: 'Expected a live execution data object',
      });
    }
    return data;
  }

  getEligibility(opts?: LiveRequestOptions): Promise<{ eligibility: LiveEligibility }> {
    return this.request('GET', '/live/eligibility', opts);
  }

  recordConsent(
    body: LiveConsentBody,
    opts?: LiveRequestOptions,
  ): Promise<{ consent: LiveConsent }> {
    return this.request('POST', '/live/consents', opts, body);
  }

  revokeConsent(opts?: LiveRequestOptions): Promise<{ revoked: true }> {
    return this.request('DELETE', '/live/consents/current', opts);
  }

  getLimits(opts?: LiveRequestOptions): Promise<{ limits: LiveCaps | null; ceilings: LiveCaps }> {
    return this.request('GET', '/live/limits', opts);
  }

  updateLimits(body: LiveCaps, opts?: LiveRequestOptions): Promise<{ limits: LiveCaps }> {
    return this.request('PATCH', '/live/limits', opts, body);
  }

  listBindings(
    query: AgentListParams = {},
    opts?: LiveRequestOptions,
  ): Promise<{ bindings: LiveBinding[]; page: AgentPage }> {
    return this.request('GET', '/live/bindings', opts, undefined, query);
  }

  createBinding(
    body: LiveBindingInput,
    opts?: LiveRequestOptions,
  ): Promise<{ binding: LiveBinding }> {
    return this.request('POST', '/live/bindings', opts, body);
  }

  async getBinding(id: string, opts?: LiveRequestOptions): Promise<{ binding: LiveBinding }> {
    return this.request('GET', `/live/bindings/${segment(id)}`, opts);
  }

  async revokeBinding(id: string, opts?: LiveRequestOptions): Promise<{ revoked: true }> {
    return this.request('DELETE', `/live/bindings/${segment(id)}`, opts);
  }

  listRelays(opts?: LiveRequestOptions): Promise<{ relays: LiveRelay[] }> {
    return this.request('GET', '/live/relays', opts);
  }

  registerRelay(body: LiveRelayInput, opts?: LiveRequestOptions): Promise<{ relay: LiveRelay }> {
    return this.request('POST', '/live/relays', opts, body);
  }

  checkReadiness(
    body: LiveReadinessBody,
    opts?: LiveRequestOptions,
  ): Promise<{ readiness: LiveReadiness }> {
    return this.request('POST', '/live/readiness', opts, body);
  }

  async startLiveRun(
    strategyId: string,
    body: StartLiveRunBody,
    opts?: LiveRequestOptions,
  ): Promise<{ run: LiveRunEnvelope }> {
    const confirmation = body?.live?.confirmLive;
    if (
      body?.confirm !== true ||
      (confirmation !== true && confirmation !== 'START_LIVE_TRADING')
    ) {
      refuse('LIVE_CONFIRMATION_REQUIRED', 'Starting a live run requires both confirmations');
    }
    return this.request('POST', `/strategies/${segment(strategyId)}/live/runs`, opts, body);
  }

  async getLiveRun(runId: string, opts?: LiveRequestOptions): Promise<{ live: LiveRun }> {
    return this.request('GET', runPath(runId), opts);
  }

  async updateLiveRunCaps(
    runId: string,
    body: LiveCapsPatchBody,
    opts?: LiveRequestOptions,
  ): Promise<{ live: LiveRun }> {
    return this.request('PATCH', runPath(runId), opts, body);
  }

  async haltLiveRun(
    runId: string,
    body: LiveHaltBody = { confirm: true },
    opts?: LiveRequestOptions,
  ): Promise<HaltLiveRunResult> {
    return this.request('POST', runPath(runId) + '/halt', opts, body);
  }

  async killLiveRun(
    runId: string,
    body: LiveStopBody = { confirm: true },
    opts?: LiveRequestOptions,
  ): Promise<KillLiveRunResult> {
    return this.request('POST', runPath(runId) + '/kill', opts, body);
  }

  async listLiveOrders(
    runId: string,
    query: LiveOrderQuery = {},
    opts?: LiveRequestOptions,
  ): Promise<{ orders: LiveRunOrder[]; page: AgentPage }> {
    return this.request('GET', runPath(runId) + '/orders', opts, undefined, query);
  }

  async getLiveReconciliation(
    runId: string,
    opts?: LiveRequestOptions,
  ): Promise<{ reconciliation: LiveReconciliationStatus }> {
    return this.request('GET', runPath(runId) + '/reconciliation', opts);
  }
}
