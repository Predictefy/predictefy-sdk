// Standalone agents-v1.3 client. Only credential references cross this boundary.
import type {
  AgentIdempotencyParams,
  AgentRunOrdersParams,
  AgentStopRunParams,
} from './agents-api-types.js';
import { NetworkError, ValidationError } from './errors.js';
import type { HttpClient } from './http.js';

const base = '/v1/agents';
const contract = { 'x-predictefy-agents-contract': 'agents-v1.3' };

export type LiveErrorCode =
  | 'LIVE_CONFIRMATION_REQUIRED'
  | 'LIVE_CAPS_REQUIRED'
  | 'LIVE_CONSENT_REQUIRED'
  | 'GEO_BLOCKED'
  | 'CONSENT_NOT_FOUND'
  | 'CREDENTIAL_NOT_FOUND'
  | 'LIVE_BINDING_NOT_FOUND'
  | 'LIVE_RELAY_NOT_FOUND'
  | 'LIVE_BINDING_NOT_VERIFIED'
  | 'LIVE_CAPS_CAN_ONLY_DECREASE'
  | 'LIVE_CAPS_IN_USE'
  | 'LIVE_RUN_LIMIT'
  | 'LIVE_SETTLEMENT_PENDING'
  | 'RUN_NOT_LIVE'
  | 'TERMS_VERSION_STALE'
  | 'FEE_UNVERIFIED'
  | 'LEG_POLICY_REQUIRED'
  | 'LIVE_CAPS_EXCEEDED'
  | 'RELAY_VERIFICATION_FAILED'
  | 'VENUE_NOT_CAPABLE'
  | 'LIVE_EXECUTOR_UNAVAILABLE';

function refuse(code = 'VALIDATION_ERROR'): never {
  throw new ValidationError({
    status: 400,
    code,
    message: 'Invalid live trading request',
    retryable: false,
  });
}

type Guard<T> = (value: unknown) => value is T;
type Checked<G> = G extends Guard<infer T> ? T : never;
type Fields = Record<string, Guard<unknown>>;
type Values<S extends Fields> = { [K in keyof S]: Checked<S[K]> };

function record(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  // Fetch can supply JSON from another realm.
  return (
    proto === null || (Object.getPrototypeOf(proto) === null && Object.hasOwn(proto, 'constructor'))
  );
}

function shape<S extends Fields>(fields: S): Guard<Values<S>> {
  return (value): value is Values<S> =>
    record(value) &&
    Reflect.ownKeys(value).every((key) => Object.hasOwn(fields, key)) &&
    Object.entries(fields).every(([key, test]) => {
      const field = Object.getOwnPropertyDescriptor(value, key);
      return field
        ? field.enumerable && 'value' in field && field.value !== undefined && test(field.value)
        : test(undefined);
    });
}

function list<T>(test: Guard<T>, min = 0, max = Number.MAX_SAFE_INTEGER): Guard<T[]> {
  return (v): v is T[] =>
    Array.isArray(v) &&
    v.length >= min &&
    v.length <= max &&
    Reflect.ownKeys(v).length === v.length + 1 &&
    Object.keys(v).length === v.length &&
    Object.keys(v).every((key, i) => {
      const field = Object.getOwnPropertyDescriptor(v, key);
      return key === String(i) && !!field && 'value' in field && test(field.value);
    });
}

function oneOf<const T extends string[]>(...options: T): Guard<T[number]> {
  return (v): v is T[number] => options.some((option) => v === option);
}
function either<A, B>(a: Guard<A>, b: Guard<B>): Guard<A | B> {
  return (v): v is A | B => a(v) || b(v);
}
const nullable =
  <T>(test: Guard<T>): Guard<T | null> =>
  (v): v is T | null =>
    v === null || test(v);
const optional =
  <T>(test: Guard<T>): Guard<T | undefined> =>
  (v): v is T | undefined =>
    v === undefined || test(v);
const bool = (v: unknown): v is boolean => typeof v === 'boolean';
const yes = (v: unknown): v is true => v === true;
const text = (v: unknown): v is string => typeof v === 'string';
const id = (v: unknown): v is string =>
  text(v) && v.length > 0 && v.trim() === v && !/\p{Cc}/u.test(v);
const time = (v: unknown): v is string =>
  id(v) && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(v) && Number.isFinite(Date.parse(v));
const integer =
  (min: number, max = Number.MAX_SAFE_INTEGER): Guard<number> =>
  (v): v is number =>
    typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
const count = integer(0);
const signed = integer(Number.MIN_SAFE_INTEGER);
const revision = integer(1, 2_147_483_647);
const limit = integer(1, 100);
const decimal = (v: unknown): v is string =>
  text(v) && /^(0|[1-9][0-9]{0,8})(\.[0-9]{1,6})?$/.test(v);

function micros(value: string) {
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole + fraction.padEnd(6, '0'));
}
const positive = (v: unknown): v is string => decimal(v) && micros(v) > 0n;
const capFields = shape({
  maxOrderUsd: positive,
  maxOpenExposureUsd: positive,
  maxDailySpendUsd: positive,
  maxDailyLossUsd: positive,
  maxOrdersPerMinute: integer(1, 600),
  maxOpenOrders: integer(1, 1000),
});
export type LiveCaps = Checked<typeof capFields>;
function caps(v: unknown): v is LiveCaps {
  return (
    capFields(v) &&
    micros(v.maxOrderUsd) <= micros(v.maxOpenExposureUsd) &&
    micros(v.maxOrderUsd) <= micros(v.maxDailySpendUsd)
  );
}

const legPolicy = either(
  shape({ mode: oneOf('single_venue') }),
  shape({
    mode: oneOf('bounded_multi_leg'),
    maxUnhedgedUsd: positive,
    hedgeTimeoutMs: integer(500, 10000),
    maxUnwindLossUsd: decimal,
  }),
);
export type LegPolicy = Checked<typeof legPolicy>;
function withinExposure(policy: LegPolicy, limits: LiveCaps) {
  return (
    policy.mode === 'single_venue' ||
    micros(policy.maxUnhedgedUsd) <= micros(limits.maxOpenExposureUsd)
  );
}

const lane = oneOf('core_execution', 'delegated_wallet_relay');
const binding = { id, venue: id, lane };
const termsHash = (v: unknown): v is string => text(v) && /^[0-9a-f]{64}$/.test(v);
const termsVersion = (v: unknown): v is string => id(v) && Array.from(v).length <= 64;
const consent = shape({
  termsVersion,
  termsHash,
  acknowledge: oneOf('I_ACCEPT_LIVE_TRADING_RISK'),
});
const bindingInput = either(
  shape({ lane: oneOf('core_execution'), venue: id, credentialId: id }),
  shape({ lane: oneOf('delegated_wallet_relay'), venue: id, relayId: id, linkCode: optional(id) }),
);
export type BindingInput =
  | { lane: 'core_execution'; venue: string; credentialId: string }
  | { lane: 'delegated_wallet_relay'; venue: string; relayId: string; linkCode?: string };

const bindingIds = list(id, 1, 2);
const settings = {
  caps,
  legPolicy,
  bindings: (v: unknown): v is string[] => bindingIds(v) && new Set(v).size === v.length,
};
const readinessLive = shape(settings);
const startLive = shape({ ...settings, confirmLive: oneOf('START_LIVE_TRADING') });
export type LiveStart = Checked<typeof startLive>;
const common = { revision, mode: oneOf('live') };
const checkBody = shape({ ...common, strategyId: id, live: readinessLive });
const startBody = shape({
  ...common,
  confirm: yes,
  readinessId: id,
  initialCashCents: optional(integer(100, 100_000_000)),
  live: startLive,
});
export type LiveReadinessParams = AgentIdempotencyParams & Checked<typeof checkBody>;
export type LiveStartRunParams = AgentIdempotencyParams &
  Omit<Checked<typeof startBody>, 'initialCashCents'> & { initialCashCents?: number };
const stopBody = shape({
  confirm: yes,
  reason: optional((v): v is string => text(v) && !v.includes('\0') && Array.from(v).length <= 200),
});
const status = oneOf('open', 'partially_filled', 'filled', 'canceled', 'rejected');
const orderQuery = shape({
  status: optional(status),
  cursor: optional((v): v is string => id(v) && v.length <= 1000),
  limit: optional(limit),
});

// Snapshot only own data properties. Accessors and serialization hooks cannot change a checked order.
const privateKey = /BEGIN [A-Z ]*PRIVATE KEY|^(?:0x)?[a-f\d]{64}$/i;
function snapshot(value: unknown, depth = 0, name = ''): unknown {
  if (depth > 4) refuse();
  if (text(value)) {
    if (name !== 'termsHash' && privateKey.test(value)) refuse();
    return value;
  }
  if (typeof value !== 'object' || !value) return value;
  const array = Array.isArray(value);
  if (array ? Object.getPrototypeOf(value) !== Array.prototype || value.length > 2 : !record(value))
    refuse();
  const copy: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(value)) {
    if (array && key === 'length') continue;
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (
      typeof key !== 'string' ||
      !field?.enumerable ||
      !('value' in field) ||
      ['__proto__', 'constructor', 'prototype', 'toJSON'].includes(key)
    )
      refuse();
    copy[key] = snapshot(field.value, depth + 1, key);
  }
  if (!array) return copy;
  if (
    Object.keys(copy).length !== value.length ||
    !Object.keys(copy).every((key, i) => key === String(i))
  )
    refuse();
  return Object.values(copy);
}

function segment(value: unknown) {
  if (!id(value) || /^(\.|\.\.)$|[/\\]|%(?:25|2e|2f|5c)/i.test(value) || privateKey.test(value))
    refuse('INVALID_PATH_SEGMENT');
  try {
    return encodeURIComponent(value);
  } catch {
    refuse('INVALID_PATH_SEGMENT');
  }
}

function keyed(params: unknown) {
  const input = snapshot(params);
  if (!record(input) || !Object.hasOwn(input, 'idempotencyKey')) refuse('INVALID_IDEMPOTENCY_KEY');
  const { idempotencyKey: key, ...body } = input;
  if (!text(key) || !/^[!-+.-~-]{1,200}$/.test(key) || /^(undefined|null)$/i.test(key))
    refuse('INVALID_IDEMPOTENCY_KEY');
  return { headers: { ...contract, 'idempotency-key': key }, body };
}

function validateLive(body: Record<string, unknown>, start: boolean) {
  const live = body.live;
  if (!record(live) || !caps(live.caps)) refuse('LIVE_CAPS_REQUIRED');
  if (start && live.confirmLive !== 'START_LIVE_TRADING') refuse('LIVE_CONFIRMATION_REQUIRED');
  if (!legPolicy(live.legPolicy) || !withinExposure(live.legPolicy, live.caps))
    refuse('LEG_POLICY_REQUIRED');
  if (!(start ? startBody(body) : checkBody(body))) refuse();
}

const summary = shape({
  total: count,
  neverPlaced: count,
  cancelRequested: count,
  venueConfirmed: count,
  filled: count,
  unresolved: count,
});
export type LiveCancelSummary = Checked<typeof summary>;
function balanced(v: unknown): v is LiveCancelSummary {
  return (
    summary(v) &&
    v.total === v.neverPlaced + v.cancelRequested + v.venueConfirmed + v.filled + v.unresolved
  );
}

const position = shape({
  venue: id,
  marketId: id,
  outcomeId: id,
  sizeMicros: count,
  avgCostMicros: count,
});
const liveRunFields = shape({
  runId: id,
  tradingState: oneOf('active', 'paused', 'flattening', 'stopping', 'settled', 'reopened'),
  haltReason: nullable(
    oneOf(
      'STALE_BOOK',
      'RUN_CONTINUITY_LOST',
      'VALUATION_LOST',
      'VENUE_AUTH_REJECTED',
      'VENUE_REJECTED',
      'ORDER_OUTCOME_UNKNOWN',
      'TRANSPORT_FAILED',
      'RECONCILE_DRIFT',
      'POSITION_MISSING',
      'RECEIPT_MISMATCH',
      'LEDGER_DRIFT',
      'FEE_MISMATCH',
      'RELAY_SIGNATURE_INVALID',
      'RELAY_PROOF_MISSING',
      'RELAY_SUSPENDED',
      'DAILY_LOSS_CAP',
      'EXPOSURE_CAP_BREACHED',
      'PAIR_UNHEDGED',
      'VENUE_MINIMUM_DRIFT',
      'DUST_BUDGET_DRIFT',
      'SCHEDULE_UNVERIFIED',
      'CREDENTIAL_REVOKED',
      'CONSENT_REVOKED',
      'GEO_BLOCKED',
      'PLATFORM_HALT',
      'RUNNER_LOST',
      'OWNER_HALT',
      // The database sets this reason together with the flattening state (migration 0526).
      'OWNER_FLATTEN',
      'KILL_SWITCH',
    ),
  ),
  caps,
  legPolicy,
  bindings: list(shape(binding), 1, 2),
  usage: shape({
    exposureUsd: decimal,
    spend24hUsd: decimal,
    loss24hUsd: decimal,
    unvaluedPositions: count,
    openOrders: count,
    ordersLastMinute: count,
  }),
  orders: shape({
    reserved: count,
    dispatching: count,
    working: count,
    unknown: count,
    cancelPending: count,
    receiptsPending: count,
  }),
  liveCancelSummary: nullable(balanced),
  positionsLeftOpen: list(position),
  positionsFinal: bool,
  finalityVersion: count,
  positionCheck: oneOf('exact', 'at_least'),
  lastReconciledAt: nullable(time),
  stoppedAt: nullable(time),
  settledAt: nullable(time),
});
export type LiveRun = Checked<typeof liveRunFields>;
function liveRun(v: unknown): v is LiveRun {
  return liveRunFields(v) && withinExposure(v.legPolicy, v.caps);
}

const orderDetail = shape({
  state: oneOf(
    'reserved',
    'dispatching',
    'working',
    'partially_filled',
    'unknown',
    'filled',
    'canceled',
    'expired',
    'rejected',
    'not_placed',
  ),
  heldUsd: decimal,
  cancelState: oneOf('none', 'requested', 'sent', 'done'),
  receiptsState: oneOf('open', 'pending', 'complete'),
  sendStartedAt: nullable(time),
  idempotencyKey: id,
  lane,
  venueOrderId: nullable(id),
  executionId: nullable(id),
  legRole: oneOf('single', 'first', 'hedge', 'unwind'),
  pairId: nullable(id),
  feeMicros: count,
  expiresAt: nullable(time),
});
export type LiveOrderDetail = Checked<typeof orderDetail>;
const order = shape({
  id,
  intentKey: id,
  venue: id,
  marketId: id,
  outcomeId: id,
  side: oneOf('buy', 'sell'),
  priceMicros: count,
  sizeMicros: count,
  filledMicros: count,
  status,
  reason: nullable(text),
  createdAt: time,
  updatedAt: time,
  live: orderDetail,
});

const readiness = shape({
  id,
  passed: bool,
  expiresAt: time,
  killEpoch: count,
  definitionHash: id,
  checks: list(
    shape({
      code: oneOf(
        'REVISION_VALID',
        'KILL_SWITCH_CLEAR',
        'TARGETS_OPEN',
        'BOOKS_FRESH',
        'FEES_VERIFIED',
        'VENUE_CAPABLE',
        'PLAN_ENTITLED',
        'LIMITS_SET',
        'PAYOUT_COMPATIBLE',
        'LIVE_CONSENT',
        'LIVE_CAPS',
        'LIVE_BINDINGS',
        'LIVE_EXECUTOR',
        'LIVE_RUN_SLOT',
        'VENUE_BALANCE',
      ),
      passed: bool,
      detail: text,
    }),
  ),
});
const run = shape({
  id,
  strategyId: id,
  revision,
  definitionHash: id,
  mode: oneOf('live'),
  status: oneOf(
    'starting',
    'running',
    'flattening',
    'quarantined',
    'halted',
    'killed',
    'completed',
    'failed',
  ),
  statusReason: nullable(text),
  readinessId: id,
  killEpoch: count,
  lastSeq: count,
  assumptions: list(text),
  summary: shape({
    asOfSeq: count,
    cashMicros: signed,
    realizedPnlMicros: signed,
    unrealizedPnlMicros: nullable(signed),
    feesMicros: count,
    exposureMicros: count,
    openOrders: count,
    fillCount: count,
    alertCount: count,
    riskDenialCount: count,
    gapCount: count,
    unpairedExposureMicros: count,
    lastInputAt: nullable(time),
  }),
  createdAt: time,
  startedAt: nullable(time),
  endedAt: nullable(time),
});

const stop = {
  run,
  cancelSummary: shape({ requested: count, acknowledged: count, failed: count }),
  positionsLeftOpen: list(position),
};
// An emergency fallback can omit both live fields. Only reconciliation can confirm venue outcomes.
const parts = {
  liveCancelSummary: (v: unknown): v is LiveCancelSummary =>
    balanced(v) && v.venueConfirmed === 0 && v.filled === 0,
  positionsFinal: bool,
};
const kill = {
  ...stop,
  fence: oneOf('postgres_only'),
  killSwitch: shape({
    active: bool,
    epoch: count,
    reason: nullable(text),
    engagedAt: nullable(time),
    clearedAt: nullable(time),
    activeRuns: count,
  }),
};
const haltResult = either(shape({ ...stop, ...parts }), shape(stop));
const killResult = either(shape({ ...kill, ...parts }), shape(kill));

type Requester = {
  request(...args: Parameters<HttpClient['request']>): Promise<{ data: unknown }>;
};

/** Reuse the exact key and body after an ambiguous write. The client never repeats a mutation. */
export class AgentsLiveClient {
  constructor(private readonly http: Requester) {}

  private async send<T>(
    method: 'POST' | 'DELETE' | 'GET',
    path: string,
    test: Guard<T>,
    options: Parameters<HttpClient['request']>[2],
  ) {
    let status = 200;
    const { data } = await this.http.request(method, base + path, {
      ...options,
      onResponseStatus: (code) => {
        status = code;
      },
    });
    if (!test(data))
      throw new NetworkError({
        status,
        code: 'INVALID_RESPONSE',
        message: 'Invalid live trading response',
        retryable: false,
      });
    return data;
  }

  async recordLiveConsent(params: AgentIdempotencyParams & Checked<typeof consent>) {
    const write = keyed(params);
    if (!consent(write.body)) refuse();
    const result = shape({
      id,
      termsVersion: optional(termsVersion),
      termsHash: optional(termsHash),
      acceptedAt: optional(time),
      revokedAt: optional(nullable(time)),
    });
    return this.send('POST', '/live/consents', shape({ consent: result }), write);
  }

  async createLiveBinding(params: AgentIdempotencyParams & BindingInput) {
    const write = keyed(params);
    if (!bindingInput(write.body)) refuse();
    const result = shape({
      ...binding,
      status: optional(oneOf('pending', 'verified', 'suspended', 'revoked', 'failed')),
      verifiedAt: optional(nullable(time)),
    });
    return this.send('POST', '/live/bindings', shape({ binding: result }), write);
  }

  async revokeLiveBinding(id: string, params: AgentIdempotencyParams) {
    const { headers, body } = keyed(params);
    if (Object.keys(body).length) refuse();
    return this.send('DELETE', '/live/bindings/' + segment(id), shape({ revoked: yes }), {
      headers,
    });
  }

  async checkLiveReadiness(params: LiveReadinessParams) {
    const write = keyed(params);
    validateLive(write.body, false);
    return this.send('POST', '/readiness', shape({ readiness }), write);
  }

  async startLiveRun(strategyId: string, params: LiveStartRunParams) {
    const write = keyed(params);
    validateLive(write.body, true);
    return this.send('POST', '/strategies/' + segment(strategyId) + '/runs', shape({ run }), write);
  }

  async haltLiveRun(id: string, params: AgentStopRunParams) {
    const write = keyed(params);
    if (!stopBody(write.body)) refuse();
    return this.send('POST', '/runs/' + segment(id) + '/halt', haltResult, write);
  }

  async killLiveRun(id: string, params: AgentStopRunParams) {
    const write = keyed(params);
    if (!stopBody(write.body)) refuse();
    return this.send('POST', '/runs/' + segment(id) + '/kill', killResult, write);
  }

  async listLiveOrders(id: string, params: AgentRunOrdersParams = {}) {
    const query = snapshot(params);
    if (!orderQuery(query)) refuse();
    const result = shape({
      orders: list(order),
      page: shape({ limit, nextCursor: nullable(text) }),
    });
    return this.send('GET', '/runs/' + segment(id) + '/orders', result, {
      headers: contract,
      query,
    });
  }

  async getLiveReconciliation(id: string) {
    return this.send('GET', '/runs/' + segment(id) + '/live', shape({ live: liveRun }), {
      headers: contract,
    });
  }
}
