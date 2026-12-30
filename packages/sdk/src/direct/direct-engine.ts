// Venue-agnostic bounded-lease lifecycle state machine for direct execution.
// Reuses EX-04 kill-switch, scoped cancel, batch bounds, and exact decimal primitives.
import { predictfunVenueId } from '../account/registry.js';
import { PredictefyError, ValidationError } from '../errors.js';
import {
  MAX_BATCH_ORDERS,
  openingCollateral,
  validateOrderBatch,
  type BatchCheck,
  type BatchOrderBounds,
} from './batch-order-bounds.js';
import { evaluateKillSwitch, type KillDecision, type KillSwitchRequest } from './kill-switch.js';
import {
  DirectLeaseClient,
  MAX_LEASE_TAG,
  type AcquireLeaseParams,
  type LeaseGrant,
  type ReconcileLeaseParams,
  type ReconcileLeaseResult,
  type RenewLeaseResult,
} from './lease-client.js';
import {
  compareScaled,
  scaledToNumber,
  toScaledDecimal,
  type ScaledDecimal,
} from './scaled-decimal.js';
import { CANCEL_CHUNK_SIZE, resolveScopedCancel, type CancelScope } from './scoped-cancel.js';

export const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
export const DEFAULT_QUARANTINE_BUFFER_MS = 5_000;
export const MAX_SEQ32 = 0xffff_ffff;
// Predict.fun /v1/orders requires a positive signed 32-bit salt. Keep all 21 lease-tag bits.
const INT32_SALTS_PER_TAG = 2 ** 10;

export type QuarantineReason =
  | 'expiry_imminent'
  | 'lease_epoch_stale'
  | 'lease_not_active'
  | 'salt_exhausted'
  | 'reconciling'
  | 'reconcile_incomplete'
  | 'manual';
export type ActiveLease = Omit<LeaseGrant, 'serverNowMs'> & {
  venue: string;
  accountId: string;
  exposureSlice: number;
  filledSlice: number;
};
export type DirectEngineOptions = {
  leaseClient: DirectLeaseClient;
  accountId: string;
  heartbeatIntervalMs?: number;
  quarantineBufferMs?: number;
  initialSeq32?: number;
  /** Local per-order USD cap. The lower of this and the lease's own cap applies. */
  maxPerOrderUsd?: number;
  onQuarantine?: (reason: QuarantineReason, lease: ActiveLease) => void;
  onHeartbeatError?: (error: unknown) => void;
};
export type EngineReconcileParams = Omit<ReconcileLeaseParams, 'leaseId' | 'epoch' | 'leaseTag'>;
export type DirectEngineSnapshot = {
  status: 'idle' | 'active' | 'quarantined' | 'reconciled' | 'disposed';
  lease: ActiveLease | null;
  leaseQuarantined: boolean;
  quarantineReason: QuarantineReason | null;
  reservedNotional: number;
  realizedNotional: number | null;
  nextSeq32: number;
  disposed: boolean;
};
export type SignedBatchCheck =
  | BatchCheck
  | { ok: false; code: 'lease_quarantined' }
  | { ok: false; code: 'max_per_order_exceeded'; index: number };
export type FailedCancelChunk = {
  chunkIndex: number;
  ids: string[];
  error: unknown;
};
export type ScopedCancelExecutionResult =
  | {
      ok: true;
      chunks: string[][];
      matched: number;
      skipped: number;
      dispatchedChunks: number;
      succeededChunks: string[][];
      failedChunks: [];
    }
  | {
      ok: false;
      code: 'partial_failure';
      chunks: string[][];
      matched: number;
      skipped: number;
      dispatchedChunks: number;
      succeededChunks: string[][];
      failedChunks: FailedCancelChunk[];
    }
  | { ok: false; code: 'bad_scope' | 'bad_rows' };
export type CancelChunkDispatcher = (
  ids: readonly string[],
  scope: CancelScope,
) => Promise<void> | void;

const ZERO: ScaledDecimal = { units: 0n, scale: 0 };
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const isRec = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const posNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
function badArg(message: string): never {
  throw new ValidationError({ status: 400, code: 'VALIDATION_ERROR', message, retryable: false });
}
function conflict(code: string, message: string, retryable = false): never {
  throw new PredictefyError({ status: 409, code, message, retryable });
}

/** Pure 53-bit safe order salt: ((leaseTag << 32) | seq32) <= 2^53 - 1. */
export function computeOrderSalt(leaseTag: number, seq32: number): number {
  if (!Number.isInteger(leaseTag) || leaseTag < 0 || leaseTag > MAX_LEASE_TAG)
    badArg('bad leaseTag');
  if (!Number.isInteger(seq32) || seq32 < 0 || seq32 > MAX_SEQ32) badArg('bad seq32');
  const salt = (BigInt(leaseTag) << 32n) | BigInt(seq32);
  return salt > MAX_SAFE ? badArg('salt exceeds MAX_SAFE_INTEGER') : Number(salt);
}

type ReplyWindow = { expiresAtMs: number; serverNowMs: number };

/** Each renewal extends the expiry until the one-hour limit, where server time breaks the tie. */
const isOlderReply = (reply: ReplyWindow, held: ReplyWindow): boolean =>
  reply.expiresAtMs === held.expiresAtMs
    ? reply.serverNowMs < held.serverNowMs
    : reply.expiresAtMs < held.expiresAtMs;

export class DirectEngine {
  private readonly opts: DirectEngineOptions & {
    heartbeatIntervalMs: number;
    quarantineBufferMs: number;
    initialSeq32: number;
  };
  private lease: ActiveLease | null = null;
  /** Server time of the reply that set the current lease window. Orders overlapping renewals. */
  private leaseServerNowMs = 0;
  /** Expiry of the reply that set the current per-order cap. It can be earlier than the lease expiry,
   *  because a renewal may extend the lease without reporting a cap. */
  private capExpiresAtMs = 0;
  private quarantined = false;
  private reason: QuarantineReason | null = null;
  private reserved: ScaledDecimal = ZERO;
  private realized: ScaledDecimal | null = null;
  private reconciled = false;
  private seq32 = 0;
  private renewAttempt = 0;
  private acquiring = false;
  private renewing = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  constructor(opts: DirectEngineOptions) {
    if (!isRec(opts) || !(opts.leaseClient instanceof DirectLeaseClient)) badArg('bad leaseClient');
    const accountId = typeof opts.accountId === 'string' ? opts.accountId.trim() : '';
    const heartbeatIntervalMs = opts.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    const quarantineBufferMs = opts.quarantineBufferMs ?? DEFAULT_QUARANTINE_BUFFER_MS;
    const initialSeq32 = opts.initialSeq32 ?? 0;
    if (!accountId || !posNum(heartbeatIntervalMs) || !posNum(quarantineBufferMs)) {
      badArg('bad engine config');
    }
    if (!Number.isInteger(initialSeq32) || initialSeq32 < 0 || initialSeq32 > MAX_SEQ32 + 1) {
      badArg('bad initialSeq32');
    }
    if (opts.maxPerOrderUsd !== undefined && !posNum(opts.maxPerOrderUsd)) {
      badArg('bad maxPerOrderUsd');
    }
    this.opts = { ...opts, accountId, heartbeatIntervalMs, quarantineBufferMs, initialSeq32 };
  }

  getSnapshot(): DirectEngineSnapshot {
    this.checkExpiryGuard();
    let status: DirectEngineSnapshot['status'] = this.quarantined ? 'quarantined' : 'active';
    if (this.disposed) status = 'disposed';
    else if (!this.lease) status = this.reconciled ? 'reconciled' : 'idle';
    return {
      status,
      lease: this.lease ? { ...this.lease } : null,
      leaseQuarantined: this.quarantined,
      quarantineReason: this.reason,
      reservedNotional: scaledToNumber(this.reserved),
      realizedNotional: this.realized ? scaledToNumber(this.realized) : null,
      nextSeq32: this.seq32,
      disposed: this.disposed,
    };
  }

  getReservedNotional = (): ScaledDecimal => ({ ...this.reserved });
  isQuarantined = (): boolean => (this.checkExpiryGuard(), this.quarantined);

  async acquire(params: AcquireLeaseParams): Promise<ActiveLease> {
    if (this.disposed || this.lease !== null) badArg('engine disposed or lease already held');
    if (this.acquiring) conflict('lease_acquire_in_progress', 'lease acquire already in progress');
    this.acquiring = true;
    try {
      const { serverNowMs, ...grant } = await this.opts.leaseClient.acquire(params);
      if (this.disposed) badArg('engine disposed during acquire');
      this.lease = {
        ...grant,
        venue: params.venue.trim(),
        accountId: this.opts.accountId,
        exposureSlice: params.exposureSlice,
        filledSlice: params.filledSlice,
      };
      this.leaseServerNowMs = serverNowMs;
      this.capExpiresAtMs = grant.expiresAtMs;
      this.quarantined = false;
      this.reason = null;
      this.reconciled = false;
      this.realized = null;
      this.reserved = toScaledDecimal(params.exposureSlice);
      this.seq32 = this.opts.initialSeq32;
      this.renewAttempt = 0;
      if (!this.checkExpiryGuard()) this.startHeartbeat();
      return { ...this.lease };
    } finally {
      this.acquiring = false;
    }
  }

  /** Resolves with the server's own reply, which may be older than the lease the engine holds when
   *  renewals overlap. Read `getSnapshot().lease` for the expiry and cap in force. */
  async renewNow(idempotencyKey?: string, signal?: AbortSignal): Promise<RenewLeaseResult> {
    const lease = this.requireLease();
    this.checkExpiryGuard();
    if (this.quarantined) conflict('lease_quarantined', 'cannot renew a quarantined lease');
    const key = idempotencyKey ?? `renew:${lease.leaseId}:${lease.epoch}:${++this.renewAttempt}`;
    try {
      const res = await this.opts.leaseClient.renew({
        leaseId: lease.leaseId,
        epoch: lease.epoch,
        idempotencyKey: key,
        signal,
      });
      if (this.disposed || this.quarantined || this.lease?.leaseId !== lease.leaseId)
        conflict('lease_quarantined', 'lease inactive');
      this.applyRenewal(this.lease, res);
      this.checkExpiryGuard();
      return res;
    } catch (err) {
      if (
        err instanceof PredictefyError &&
        err.status === 409 &&
        (err.code === 'lease_epoch_stale' || err.code === 'lease_not_active')
      ) {
        this.enterQuarantine(err.code);
      }
      throw err;
    }
  }

  allocateSalt(): number {
    const lease = this.requireLease();
    this.checkExpiryGuard();
    if (this.quarantined) conflict('lease_quarantined', 'cannot allocate salt while quarantined');
    if (lease.venue === predictfunVenueId) {
      // Zero starts a fresh lease. The WAL resumes with the last wire salt plus one.
      const start = lease.leaseTag * INT32_SALTS_PER_TAG;
      const salt = this.seq32 === 0 ? Math.max(1, start) : this.seq32;
      if (salt < start || salt >= start + INT32_SALTS_PER_TAG || salt > 0x7fff_ffff) {
        this.enterQuarantine('salt_exhausted');
        conflict('salt_exhausted', 'Predict.fun salt sequence exhausted for this lease');
      }
      this.seq32 = salt + 1;
      return salt;
    }
    if (this.seq32 > MAX_SEQ32) {
      this.enterQuarantine('salt_exhausted');
      conflict('salt_exhausted', 'lease 32-bit salt sequence exhausted');
    }
    return computeOrderSalt(lease.leaseTag, this.seq32++);
  }

  evaluateIntent(
    request: KillSwitchRequest | unknown,
    externalState?: unknown,
    opts?: { maxFeedStaleMs?: number },
  ): KillDecision {
    this.checkExpiryGuard();
    let normalizedReq: Record<string, unknown>;
    try {
      if (!isRec(request)) return { allow: false, code: 'bad_request' };
      const accountId = typeof request.accountId === 'string' ? request.accountId.trim() : '';
      const venue = typeof request.venue === 'string' ? request.venue.trim() : '';
      if (!accountId || !venue) return { allow: false, code: 'bad_request' };
      if (accountId !== this.opts.accountId) return { allow: false, code: 'bad_request' };
      if (this.lease !== null && venue !== this.lease.venue) {
        return { allow: false, code: 'bad_request' };
      }
      normalizedReq = { ...request, accountId, venue };
    } catch {
      return { allow: false, code: 'bad_request' };
    }
    const blocked = this.disposed || this.lease === null || this.quarantined;
    let state: unknown = externalState;
    if (externalState === undefined) {
      state = {
        halts: [],
        breakers: { feedStaleMs: 0, walError: false, leaseQuarantined: blocked },
      };
    } else {
      try {
        if (
          isRec(externalState) &&
          isRec(externalState.breakers) &&
          typeof externalState.breakers.leaseQuarantined === 'boolean'
        ) {
          state = {
            ...externalState,
            breakers: {
              ...externalState.breakers,
              leaseQuarantined: externalState.breakers.leaseQuarantined || blocked,
            },
          };
        }
      } catch {
        // Leave state untouched so cancel stays exempt and place fails closed in evaluateKillSwitch.
      }
    }
    return evaluateKillSwitch(state, normalizedReq, opts);
  }

  validateSignedBatch(orders: unknown, bounds?: Partial<BatchOrderBounds>): SignedBatchCheck {
    this.checkExpiryGuard();
    if (this.disposed || this.lease === null || this.quarantined) {
      return { ok: false, code: 'lease_quarantined' };
    }
    try {
      if (bounds !== undefined && !isRec(bounds)) return { ok: false, code: 'bad_bounds' };
      const maxBatch = bounds?.maxBatch ?? MAX_BATCH_ORDERS;
      const requestedCap = bounds?.maxGrossNotional;
      let maxGrossNotional = this.lease.exposureSlice;
      if (requestedCap !== undefined) {
        if (!posNum(requestedCap)) return { ok: false, code: 'bad_bounds' };
        if (
          compareScaled(toScaledDecimal(requestedCap), toScaledDecimal(this.lease.exposureSlice)) >
          0
        ) {
          return { ok: false, code: 'bad_bounds' };
        }
        maxGrossNotional = requestedCap;
      }
      // The lease decides the venue. Caller bounds cannot relax its collateral rule.
      const { venue } = this.lease;
      const check = validateOrderBatch(orders, { maxBatch, maxGrossNotional, venue });
      const caps = [this.opts.maxPerOrderUsd, this.lease.maxPerOrderUsd].filter(posNum);
      if (!check.ok || caps.length === 0) return check;
      // The slice bounds the batch total, so each order also needs its own check.
      const cap = toScaledDecimal(Math.min(...caps));
      const index = (orders as { side?: unknown; size: number; price: number }[]).findIndex(
        (order) => compareScaled(openingCollateral(order, venue), cap) > 0,
      );
      return index < 0 ? check : { ok: false, code: 'max_per_order_exceeded', index };
    } catch {
      return { ok: false, code: 'bad_bounds' };
    }
  }

  /** Throws a non-retryable ValidationError when `validateSignedBatch` refuses the whole batch. */
  assertBatchWithinLease(orders: unknown): void {
    const check = this.validateSignedBatch(orders);
    if (check.ok) return;
    const at = 'index' in check && check.index !== undefined ? ` at order ${check.index}` : '';
    throw new ValidationError({
      status: 400,
      code: check.code,
      message: `order batch refused: ${check.code}${at}`,
      retryable: false,
    });
  }

  async cancelScoped(
    rows: unknown,
    rawScope: unknown,
    dispatchChunk: CancelChunkDispatcher,
    externalState?: unknown,
  ): Promise<ScopedCancelExecutionResult> {
    if (typeof dispatchChunk !== 'function') badArg('dispatchChunk must be a function');
    const resolved = resolveScopedCancel(rows, rawScope);
    if (!resolved.ok) return resolved;
    const raw = rawScope as CancelScope;
    const scope: CancelScope = {
      accountId: raw.accountId.trim(),
      venue: raw.venue.trim(),
      ...(raw.marketId ? { marketId: raw.marketId.trim() } : {}),
      ...(raw.leaseId ? { leaseId: raw.leaseId.trim() } : {}),
    };
    if (scope.accountId !== this.opts.accountId) return { ok: false, code: 'bad_scope' };
    if (this.lease !== null && scope.venue !== this.lease.venue) {
      return { ok: false, code: 'bad_scope' };
    }
    if (!this.evaluateIntent({ intent: 'cancel', ...scope }, externalState).allow)
      return { ok: false, code: 'bad_scope' };
    for (const chunk of resolved.chunks) {
      if (chunk.length > CANCEL_CHUNK_SIZE) return { ok: false, code: 'bad_rows' };
    }
    const succeededChunks: string[][] = [];
    const failedChunks: FailedCancelChunk[] = [];
    for (let i = 0; i < resolved.chunks.length; i += 1) {
      const ids = [...resolved.chunks[i]!];
      try {
        await dispatchChunk([...ids], scope);
        succeededChunks.push(ids);
      } catch (error) {
        failedChunks.push({ chunkIndex: i, ids, error });
      }
    }
    if (failedChunks.length > 0) {
      return {
        ok: false,
        code: 'partial_failure',
        chunks: resolved.chunks,
        matched: resolved.matched,
        skipped: resolved.skipped,
        dispatchedChunks: succeededChunks.length,
        succeededChunks,
        failedChunks,
      };
    }
    return {
      ...resolved,
      dispatchedChunks: succeededChunks.length,
      succeededChunks,
      failedChunks: [],
    };
  }

  async quarantineAndCancelAll(
    rows: unknown,
    rawScope: unknown,
    dispatchChunk: CancelChunkDispatcher,
    reason: QuarantineReason = 'manual',
    externalState?: unknown,
  ): Promise<ScopedCancelExecutionResult> {
    this.enterQuarantine(reason);
    return this.cancelScoped(rows, rawScope, dispatchChunk, externalState);
  }

  async reconcile(params: EngineReconcileParams): Promise<ReconcileLeaseResult> {
    const lease = this.requireLease();
    if (!isRec(params)) badArg('reconcile params must be an object');
    // Immediately quarantine and stop heartbeat before dispatching release HTTP.
    this.enterQuarantine('reconciling');
    // The held identity comes last, so params cannot override it. A reply for another epoch or tag
    // throws here, which keeps the reservation.
    const { leaseId, epoch, leaseTag } = lease;
    const res = await this.opts.leaseClient.reconcile({ ...params, leaseId, epoch, leaseTag });
    const terminal = res.status === 'closed' || res.status === 'released';
    if (res.restingOrders !== 0 || !terminal || res.reconciledAt === null) {
      if (this.reason === 'reconciling') this.reason = 'reconcile_incomplete';
      this.enterQuarantine('reconcile_incomplete');
      conflict('lease_reconcile_incomplete', 'cannot release lease with restingOrders > 0', true);
    }
    this.stopHeartbeat();
    if (this.lease?.leaseId === lease.leaseId) {
      this.reserved = ZERO;
      this.realized = toScaledDecimal(res.realizedNotional);
      this.lease = null;
      this.quarantined = false;
      this.reason = null;
      this.reconciled = true;
    }
    return res;
  }

  dispose(): void {
    this.stopHeartbeat();
    this.disposed = true;
  }

  checkExpiryGuard(): boolean {
    if (!this.lease) return false;
    if (this.quarantined) return true;
    const nowMs = this.opts.leaseClient.estimateServerNowMs();
    if (
      nowMs === undefined ||
      !Number.isFinite(nowMs) ||
      nowMs >= this.lease.expiresAtMs - this.opts.quarantineBufferMs
    ) {
      this.enterQuarantine('expiry_imminent');
      return true;
    }
    return false;
  }

  private requireLease(): ActiveLease {
    return this.disposed || !this.lease ? badArg('engine disposed or no lease held') : this.lease;
  }

  /** Applies a renewal. Replies can arrive out of order when a manual renewal overlaps the heartbeat,
   *  or when a retry replays a stored reply. The lease window and the cap are ordered separately, so
   *  a late reply cannot shorten the lease but can still deliver the latest reported cap. */
  private applyRenewal(lease: ActiveLease, res: RenewLeaseResult): void {
    // Checked before any change: a reply for another lease must not move the expiry or the cap.
    // A renewal may omit the tag, so only a tag that is present can mismatch.
    if (res.leaseTag !== undefined && res.leaseTag !== lease.leaseTag)
      conflict('lease_tag_mismatch', 'renewal reply carries another leaseTag');
    if (res.epoch < lease.epoch) return;
    const held = { expiresAtMs: lease.expiresAtMs, serverNowMs: this.leaseServerNowMs };
    if (res.epoch > lease.epoch || !isOlderReply(res, held)) {
      lease.epoch = res.epoch;
      lease.expiresAt = res.expiresAt;
      lease.expiresAtMs = res.expiresAtMs;
      this.leaseServerNowMs = res.serverNowMs;
    }
    this.applyRenewedCap(lease, res);
  }

  /** Only a later expiry proves that a cap is newer. Request order and server time do not, because a
   *  replay is a new request that carries an old cap and expiry with a fresh server time. */
  private applyRenewedCap(lease: ActiveLease, res: RenewLeaseResult): void {
    // A reply without a usable cap keeps the earlier one, so a renewal cannot erase it.
    if (!posNum(res.maxPerOrderUsd) || res.expiresAtMs < this.capExpiresAtMs) return;
    // Replies with an equal expiry have no provable order, so the lower cap always wins.
    const sameExpiry = res.expiresAtMs === this.capExpiresAtMs;
    lease.maxPerOrderUsd =
      sameExpiry && posNum(lease.maxPerOrderUsd)
        ? Math.min(lease.maxPerOrderUsd, res.maxPerOrderUsd)
        : res.maxPerOrderUsd;
    this.capExpiresAtMs = res.expiresAtMs;
  }

  private enterQuarantine(reason: QuarantineReason): void {
    this.stopHeartbeat();
    if (this.quarantined) return;
    this.quarantined = true;
    this.reason = reason;
    if (this.lease && this.opts.onQuarantine) this.opts.onQuarantine(reason, { ...this.lease });
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    const t = setInterval(() => {
      if (this.disposed || this.quarantined || !this.lease || this.renewing) return;
      this.renewing = true;
      void this.renewNow()
        .catch((err) => this.opts.onHeartbeatError?.(err))
        .finally(() => {
          this.renewing = false;
        });
    }, this.opts.heartbeatIntervalMs);
    t.unref?.();
    this.timer = t;
  }

  private stopHeartbeat(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
