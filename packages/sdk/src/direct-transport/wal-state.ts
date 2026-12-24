import { isKalshi } from '../account/registry.js';
import { openingCollateral } from '../direct/batch-order-bounds.js';
import {
  addScaled,
  compareScaled,
  toScaledDecimal,
  type ScaledDecimal,
} from '../direct/scaled-decimal.js';

type Lease = { leaseId: string };
type Ref = Lease & { id: string };
export type Reservation = Ref & {
  type: 'reserve';
  /** Sets the collateral rule. Absent only in records written before venues were journaled. */
  venue?: string;
  salt: number;
  marketId: string;
  outcomeId: string;
  side: 'buy' | 'sell';
  price: number;
  size: number;
};
type Intent = Ref & { type: 'submit_intent' };
type Ack = Ref & { type: 'venue_ack'; accepted: boolean; venueOrderId?: string };
export type Fill = { fillId: string; size: number; price: number };
type Execution = Ref & Fill & { type: 'fill' };
export type WalRecord =
  | Reservation
  | Intent
  | Ack
  | Execution
  | (Ref & { type: 'release' })
  | (Lease & { type: 'quarantine' });
export type DropCopy = { seq: number } & (
  | (Omit<Reservation, 'type'> & { type: 'order_submitted' })
  | Ack
  | Execution
);
export type Entry = WalRecord | { type: 'flushed'; through: number };

export function validId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 512 &&
    value.trim() === value &&
    !/[\p{Cc}\p{Cf}]/u.test(value)
  );
}
const positive = (n: number) => Number.isFinite(n) && n > 0;

export function validFill(f: Fill): boolean {
  return !!f && validId(f.fillId) && positive(f.size) && positive(f.price);
}

// Only persist the closed record schema. Signed requests never belong in this log.
export function parseRecord(r: WalRecord): WalRecord {
  if (!r || !validId(r.leaseId)) throw Error('Invalid lease');
  const { type, leaseId } = r;
  if (type === 'quarantine') return { type, leaseId };
  const { id } = r;
  if (!validId(id)) throw Error('Invalid order');
  switch (type) {
    case 'reserve': {
      const { price, size, salt, marketId, outcomeId, side, venue } = r;
      if (
        (venue === undefined || validId(venue)) &&
        positive(price) &&
        positive(size) &&
        Number.isSafeInteger(salt) &&
        salt >= 0 &&
        validId(marketId) &&
        validId(outcomeId) &&
        (side === 'buy' || side === 'sell')
      )
        return {
          type,
          leaseId,
          id,
          price,
          size,
          salt,
          marketId,
          outcomeId,
          side,
          ...(venue === undefined ? {} : { venue }),
        };
      break;
    }
    case 'submit_intent':
    case 'release':
      return { type, leaseId, id };
    case 'venue_ack':
      if (
        typeof r.accepted === 'boolean' &&
        (r.venueOrderId === undefined || validId(r.venueOrderId))
      )
        return {
          type,
          leaseId,
          id,
          accepted: r.accepted,
          ...(r.venueOrderId === undefined ? {} : { venueOrderId: r.venueOrderId }),
        };
      break;
    case 'fill':
      if (validFill(r))
        return { type, leaseId, id, fillId: r.fillId, size: r.size, price: r.price };
  }
  throw Error('Invalid WAL record');
}

/** An order that was dispatched. It is never removed, so its ID always means this order. */
export interface SentOrder {
  order: Reservation;
  /** The venue refused the order before any fill, so it accepts none after its release. */
  rejected?: boolean;
  /** Fills by ID, with the sequence that first recorded each one. */
  fills: Map<string, Fill & { seq: number }>;
  /** Collateral the fills spent. A release never frees it. */
  consumed: ScaledDecimal;
}

export interface WalState {
  /** Full collateral of each open order, plus what the fills of released orders consumed. */
  reservedExposureByLease: Map<string, ScaledDecimal>;
  reservations: Map<string, Reservation>;
  /** Outlives the reservation, so a late fill still counts and a used ID stays used. */
  sentOrders: Map<string, SentOrder>;
  pendingIntents: Map<string, Intent>;
  quarantinedLeases: Set<string>;
  lastSaltByLease: Map<string, number>;
  unflushedDropCopies: DropCopy[];
  lastSeq: number;
}

export function emptyState(): WalState {
  return {
    reservedExposureByLease: new Map(),
    reservations: new Map(),
    sentOrders: new Map(),
    pendingIntents: new Map(),
    quarantinedLeases: new Set(),
    lastSaltByLease: new Map(),
    unflushedDropCopies: [],
    lastSeq: 0,
  };
}

/**
 * Older checkpoints stored sells at price * size and did not track fills. Re-sum their open orders
 * under today's rule, and recover the fills that still wait for reporting.
 */
export function restoreCheckpoint(state: WalState): WalState {
  if (state.sentOrders) return state;
  const exposure = new Map<string, ScaledDecimal>();
  const sentOrders = new Map<string, SentOrder>();
  for (const [key, r] of state.reservations) {
    sentOrders.set(key, sentOrder(r));
    const balance = exposure.get(r.leaseId) ?? toScaledDecimal(0);
    exposure.set(r.leaseId, addScaled(balance, openingCollateral(r, r.venue)));
  }
  for (const copy of state.unflushedDropCopies) {
    const sent = sentOrders.get(orderKey(copy.leaseId, copy.id));
    if (sent && copy.type === 'fill') consume(sent, copy, copy.seq);
  }
  return { ...state, reservedExposureByLease: exposure, sentOrders };
}

function sentOrder(order: Reservation): SentOrder {
  return { order, fills: new Map(), consumed: toScaledDecimal(0) };
}

/** An `isKalshi` sell stays at its limit price, so its fills consume exactly what the order reserved. */
function fillCollateral(order: Reservation, fill: Fill): ScaledDecimal {
  const { side, venue } = order;
  const atLimit = side === 'sell' && (venue === undefined || isKalshi(venue));
  const price = atLimit ? order.price : fill.price;
  return openingCollateral({ side, size: fill.size, price }, venue);
}

export function sameFill(a: Fill, b: Fill): boolean {
  return a.fillId === b.fillId && a.size === b.size && a.price === b.price;
}

/** Returns the collateral this fill adds. Only journals from older versions can repeat a fill. */
function consume(sent: SentOrder, fill: Fill, seq: number): ScaledDecimal {
  const { fillId, size, price } = fill;
  const known = sent.fills.get(fillId);
  if (known && sameFill(known, fill)) return toScaledDecimal(0);
  const amount = fillCollateral(sent.order, fill);
  if (!known) sent.fills.set(fillId, { fillId, size, price, seq });
  sent.consumed = addScaled(sent.consumed, amount);
  return amount;
}

/**
 * The part of a released order's collateral its fills did not consume. An order refused before any
 * fill accepts none later, so it leaves nothing at risk.
 */
function unspentCollateral({ order, rejected, fills, consumed }: SentOrder): ScaledDecimal {
  const full = openingCollateral(order, order.venue);
  if ((rejected && !fills.size) || compareScaled(full, consumed) <= 0) return toScaledDecimal(0);
  return addScaled(full, { ...consumed, units: -consumed.units });
}

/** Only an order that was never dispatched gives its ID back. The check covers every lease. */
export function isIdUsed(state: WalState, leaseId: string, id: string): boolean {
  if (state.reservations.has(orderKey(leaseId, id))) return true;
  for (const { order } of state.sentOrders.values()) if (order.id === id) return true;
  return false;
}

/**
 * Checks the venue's final filled size against the journaled fills. Returns true when the order
 * still has a hold to free. Any disagreement throws, so the hold stays.
 */
export function checkFinalFills(state: WalState, ref: Ref, finalFilledSize: number): boolean {
  const key = orderKey(ref.leaseId, ref.id);
  const sent = state.sentOrders.get(key);
  if (!sent || state.pendingIntents.has(key)) throw Error('Missing acknowledged order');
  if (
    !(finalFilledSize === 0 || positive(finalFilledSize)) ||
    compareScaled(toScaledDecimal(finalFilledSize), toScaledDecimal(sent.order.size)) > 0
  )
    throw Error('Invalid final filled size');
  let filled = toScaledDecimal(0);
  for (const { size } of sent.fills.values()) filled = addScaled(filled, toScaledDecimal(size));
  if (compareScaled(filled, toScaledDecimal(finalFilledSize)) !== 0)
    throw Error('Recorded fills do not match the final filled size');
  return state.reservations.has(key);
}

export function orderKey(leaseId: string, id: string): string {
  return JSON.stringify([leaseId, id]);
}

export function apply(state: WalState, r: Entry): number {
  const seq = state.lastSeq + 1;
  if (!Number.isSafeInteger(seq)) throw Error('WAL exhausted');
  if (r.type === 'flushed') {
    const index = state.unflushedDropCopies.findIndex((e) => e.seq === r.through);
    if (index < 0) throw Error('Unknown drop copy');
    state.unflushedDropCopies.splice(0, index + 1);
  } else if (r.type === 'quarantine') {
    state.quarantinedLeases.add(r.leaseId);
  } else {
    const { leaseId, id } = r;
    const key = orderKey(leaseId, id);
    const held = state.reservations.get(key);
    const balance = state.reservedExposureByLease.get(leaseId) ?? toScaledDecimal(0);
    if (r.type === 'reserve') {
      if (
        held ||
        r.salt <= (state.lastSaltByLease.get(leaseId) ?? -1) ||
        state.quarantinedLeases.has(leaseId)
      )
        throw Error('Duplicate order, stale salt or quarantined lease');
      // Only replay gets here with a used ID, from a journal written before reuse was refused.
      // A late fill can no longer be matched to the first order, so its full hold stays spent.
      const reused = state.sentOrders.get(key);
      const spent = reused ? addScaled(balance, unspentCollateral(reused)) : balance;
      state.sentOrders.delete(key);
      state.reservedExposureByLease.set(leaseId, addScaled(spent, openingCollateral(r, r.venue)));
      state.reservations.set(key, r);
      state.lastSaltByLease.set(leaseId, r.salt);
    } else if (r.type === 'fill') {
      let sent = state.sentOrders.get(key);
      if (!held && (!sent || (sent.rejected && !sent.fills.size)))
        throw Error('Missing reservation');
      if (!sent) {
        state.sentOrders.set(key, (sent = sentOrder(held!)));
      }
      const amount = consume(sent, r, seq);
      // An open order already holds its full collateral. After release, the fill is new spend.
      if (!held) state.reservedExposureByLease.set(leaseId, addScaled(balance, amount));
      state.unflushedDropCopies.push({ ...r, seq });
    } else {
      if (!held) throw Error('Missing reservation');
      switch (r.type) {
        case 'submit_intent':
          if (state.pendingIntents.has(key)) throw Error('Duplicate intent');
          state.pendingIntents.set(key, r);
          if (!state.sentOrders.has(key)) state.sentOrders.set(key, sentOrder(held));
          state.unflushedDropCopies.push({ ...held, type: 'order_submitted', seq });
          break;
        case 'venue_ack': {
          if (!state.pendingIntents.delete(key)) throw Error('Missing intent');
          const sent = state.sentOrders.get(key)!;
          // A recorded fill outranks a later rejection, so its spend is kept.
          if (!r.accepted && !sent.fills.size) sent.rejected = true;
          state.unflushedDropCopies.push({ ...r, seq });
          break;
        }
        case 'release': {
          const amount = openingCollateral(held, held.venue);
          const unheld = addScaled(balance, { ...amount, units: -amount.units });
          const consumed = state.sentOrders.get(key)?.consumed;
          const next = consumed ? addScaled(unheld, consumed) : unheld;
          if (next.units === 0n) state.reservedExposureByLease.delete(leaseId);
          else state.reservedExposureByLease.set(leaseId, next);
          state.pendingIntents.delete(key);
          state.reservations.delete(key);
        }
      }
    }
  }
  return (state.lastSeq = seq);
}
