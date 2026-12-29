import type { ActiveLease, DirectEngine } from '../direct/direct-engine.js';
import type { KillSwitchState } from '../direct/kill-switch.js';
import { addScaled, compareScaled } from '../direct/scaled-decimal.js';
import { openingCollateral, validateOrderBatch } from '../direct/batch-order-bounds.js';
import { verifiedSpec, type MarketSpecProvider, type MarketExecutionSpec } from './market-spec.js';
import type { WarmVenuePool, VenueRequest, VenueResponse } from './warm-pool.js';
import type { DirectWal, DropCopy, Fill, Reservation } from './direct-wal.js';
import { validFill, validId } from './wal-state.js';
import { WalletApprovalRequiredError } from '../errors.js';

export type DirectOrder = Omit<Reservation, 'type' | 'leaseId' | 'salt' | 'venue'>;
export interface OrderResult {
  accepted: boolean;
  venueOrderId?: string;
  fills?: readonly Fill[];
}
type WireRequest = Omit<VenueRequest, 'origin'>;
export interface VenueDirectAdapter {
  readonly venue: string;
  readonly origin: string;
  /** Implementations own their cached native or TypeScript signer. */
  signOrder(
    order: Readonly<DirectOrder>,
    spec: MarketExecutionSpec,
    salt: number,
  ): WireRequest | Promise<WireRequest>;
  parseOrder(
    response: VenueResponse,
    order?: Readonly<DirectOrder>,
    spec?: MarketExecutionSpec,
  ): OrderResult;
  signCancel(venueOrderId: string): WireRequest | Promise<WireRequest>;
  parseCancel(response: VenueResponse, venueOrderId?: string): boolean;
  /** Optional cleanup hook invoked when a signed order is aborted before dispatch. */
  releaseUnsentOrder?(order: Readonly<DirectOrder>, salt: number): void;
}
export interface DropCopySink {
  /** Resolve after durable handoff. Deduplicate replays by WAL sequence. */
  enqueue(copy: DropCopy): void | Promise<void>;
}
export interface DirectSessionOptions {
  engine: DirectEngine;
  wal: DirectWal;
  pool: WarmVenuePool;
  adapter: VenueDirectAdapter;
  marketSpecs: MarketSpecProvider;
  dropCopies: DropCopySink;
  killSwitch: () => KillSwitchState;
  nowMs?: () => number;
}

function resultOf(raw: OrderResult): OrderResult {
  const { accepted, venueOrderId, fills } = structuredClone(raw);
  if (typeof accepted !== 'boolean' || (venueOrderId !== undefined && !validId(venueOrderId)))
    throw Error();
  if (fills !== undefined) {
    if (!Array.isArray(fills) || (!accepted && fills.length)) throw Error();
    for (const f of fills) if (!validFill(f)) throw Error();
  }
  return { accepted, venueOrderId, fills };
}

/** Owns the supplied engine, WAL and pool. Acquire the lease before construction. */
export class DirectSession {
  private readonly lease: ActiveLease;
  private readonly now: () => number;
  private closed = false;
  private scheduled?: NodeJS.Immediate;
  private draining = false;

  constructor(private readonly opts: DirectSessionOptions) {
    const lease = opts.engine.getSnapshot().lease;
    if (!lease || lease.venue !== opts.adapter.venue)
      throw Error('Missing or mismatched venue lease');
    this.lease = lease;
    this.now = opts.nowMs ?? Date.now;
    if (opts.wal.nextDropCopy()) this.schedule();
  }

  private schedule() {
    if (this.closed || this.draining || this.scheduled) return;
    this.scheduled = setImmediate(() => {
      this.scheduled = undefined;
      void this.flushDropCopies();
    });
  }

  /** Retry an interrupted handoff. Failed copies remain replayable in sequence. */
  async flushDropCopies() {
    if (this.closed || this.draining) return;
    this.draining = true;
    const { wal, dropCopies } = this.opts;
    try {
      // Yield between small groups so replay cannot starve the venue I/O loop.
      for (let count = 0; !this.closed && count < 16; count++) {
        const event = wal.nextDropCopy();
        if (!event) return;
        const { seq } = event;
        await dropCopies.enqueue(event);
        if (this.closed) return;
        wal.markFlushed(seq);
      }
    } catch {
      // Keep the first unconfirmed event for the next enqueue or restart.
      return;
    } finally {
      this.draining = false;
    }
    this.schedule();
  }

  private guard(marketId: string) {
    const { engine, wal, killSwitch } = this.opts;
    const { venue, leaseId, accountId } = this.lease;
    if (this.closed) throw Error('Session closed');
    const snapshot = engine.getSnapshot();
    if (
      snapshot.lease?.leaseId !== leaseId ||
      snapshot.status !== 'active' ||
      wal.isQuarantined(leaseId)
    )
      throw Error('Lease inactive');
    let state: KillSwitchState;
    try {
      state = killSwitch();
    } catch {
      throw Error('Kill switch unavailable');
    }
    const decision = engine.evaluateIntent(
      { intent: 'place', accountId, venue, marketId },
      state ?? null,
    );
    if (!decision.allow) throw Error(decision.code);
  }

  async placeOrder(order: DirectOrder): Promise<OrderResult> {
    return (await this.placeOrderBatch([order]))[0]!;
  }

  async placeOrderBatch(input: readonly DirectOrder[]): Promise<OrderResult[]> {
    const { wal, adapter, marketSpecs, engine } = this.opts;
    const { leaseId, venue, exposureSlice } = this.lease;
    if (this.closed) throw Error('Session closed');
    const orders = structuredClone(input);
    const check = validateOrderBatch(orders, { maxGrossNotional: exposureSlice, venue });
    if (!check.ok)
      throw Error(
        check.code === 'duplicate_id' || check.code === 'bad_side'
          ? 'Invalid or duplicate order'
          : check.code,
      );
    let gross = wal.leaseState(leaseId).reserved;
    const seen = new Set<string>();
    const plans = orders.map((raw) => {
      const { id, marketId, outcomeId, side, size, price } = raw;
      if (
        !validId(id) ||
        seen.has(id) ||
        !validId(marketId) ||
        !validId(outcomeId) ||
        (side !== 'buy' && side !== 'sell')
      )
        throw Error('Invalid or duplicate order');
      if (wal.isIdUsed(leaseId, id)) throw Error('Client order ID already used');
      seen.add(id);
      this.guard(marketId);
      const order = Object.freeze({ id, marketId, outcomeId, side, size, price });
      const spec = verifiedSpec(marketSpecs, venue, order, this.now());
      gross = addScaled(gross, openingCollateral(order, venue));
      return { order, spec, issued: spec.issuedAtMs, expires: spec.expiresAtMs };
    });
    // DirectEngine reserves the entire slice. Subdivide it synchronously, including replayed holds.
    if (compareScaled(gross, engine.getReservedNotional()) > 0) throw Error('Lease cap exceeded');
    // The engine holds the live per-order cap; this.lease is a copy from construction.
    engine.assertBatchWithinLease(orders);
    const reserved: string[] = [];
    const signedOrders: Array<{ order: DirectOrder; salt: number }> = [];
    let signed: WireRequest[];
    try {
      const salts = plans.map(({ order }) => {
        const salt = engine.allocateSalt();
        wal.append({ ...order, type: 'reserve', leaseId, venue, salt });
        reserved.push(order.id);
        return salt;
      });
      try {
        signed = await Promise.all(
          plans.map(async ({ order, spec }, i) => {
            const wire = await adapter.signOrder(order, spec, salts[i]!);
            signedOrders.push({ order, salt: salts[i]! });
            return wire;
          }),
        );
      } catch {
        throw Error('Venue signing failed');
      }
      for (const { order, issued, expires } of plans) {
        this.guard(order.marketId);
        const now = this.now();
        if (!Number.isSafeInteger(now) || now < issued)
          throw Error('Invalid or expired market spec');
        if (now >= expires) throw Error('Market spec expired');
      }
      // A renewal can lower the per-order cap while signing is in flight.
      engine.assertBatchWithinLease(orders);
    } catch (error) {
      for (const { order, salt } of signedOrders) {
        try {
          adapter.releaseUnsentOrder?.(order, salt);
        } catch {
          // Best-effort adapter cleanup on a pre-send abort.
        }
      }
      if (!this.closed) for (const id of reserved) wal.append({ type: 'release', leaseId, id });
      throw error;
    }
    return Promise.all(plans.map(({ order, spec }, i) => this.dispatch(order, spec, signed[i]!)));
  }

  private async dispatch(
    order: DirectOrder,
    spec: MarketExecutionSpec,
    wire: WireRequest,
  ): Promise<OrderResult> {
    const { pool, adapter, wal } = this.opts;
    const { leaseId } = this.lease;
    const ref = { leaseId, id: order.id };
    wal.append({ type: 'submit_intent', ...ref });
    this.schedule();
    let result: OrderResult;
    try {
      const response = await pool.request({ ...wire, origin: adapter.origin });
      result = resultOf(adapter.parseOrder(response, order, spec));
    } catch (error) {
      if (error instanceof WalletApprovalRequiredError) {
        if (this.closed) throw Error('Session closed');
        // Definitive refusal: release reservation and surface the adapter's verified approval error.
        wal.append({ type: 'venue_ack', ...ref, accepted: false });
        wal.append({ type: 'release', ...ref });
        this.schedule();
        throw error;
      }
      // Transport and decoding failures are ambiguous. Only a definitive rejection releases spend.
      throw Error('Venue outcome unknown');
    }
    if (this.closed) throw Error('Session closed');
    const { accepted, venueOrderId, fills } = result;
    wal.append({ type: 'venue_ack', ...ref, accepted, venueOrderId });
    if (!accepted) wal.append({ type: 'release', ...ref });
    for (const { fillId, price, size } of fills ?? [])
      wal.append({ type: 'fill', ...ref, fillId, price, size });
    this.schedule();
    return result;
  }

  /** Accept later fills from a venue feed, even while placement is halted or after a cancel. */
  recordFill(id: string, fill: Fill) {
    const { fillId, price, size } = fill;
    this.opts.wal.append({ type: 'fill', leaseId: this.lease.leaseId, id, fillId, price, size });
    this.schedule();
  }

  /**
   * A confirmed cancel keeps the order's full hold, because the venue can still report earlier
   * fills. Call reconcileOrder with the final filled size to free the unfilled part.
   */
  async cancelOrder(venueOrderId: string): Promise<boolean> {
    const { engine, adapter, pool } = this.opts;
    const { venue, accountId } = this.lease;
    if (
      this.closed ||
      !validId(venueOrderId) ||
      !engine.evaluateIntent({ intent: 'cancel', venue, accountId }).allow
    )
      throw Error('Invalid cancellation');
    try {
      const wire = await adapter.signCancel(venueOrderId);
      const response = await pool.request({ ...wire, origin: adapter.origin });
      return adapter.parseCancel(response, venueOrderId) === true;
    } catch {
      throw Error('Cancellation failed');
    }
  }

  /**
   * Frees the unfilled part of an ended order's hold. Call it only after the venue reports the
   * order as canceled, expired or filled, with the total filled size from that report. It throws
   * and keeps the hold until recordFill has journaled exactly that size.
   */
  reconcileOrder(id: string, finalFilledSize: number) {
    this.opts.wal.reconcile(this.lease.leaseId, id, finalFilledSize);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearImmediate(this.scheduled);
    this.opts.engine.dispose();
    try {
      this.opts.pool.close();
    } finally {
      this.opts.wal.close();
    }
  }
}
