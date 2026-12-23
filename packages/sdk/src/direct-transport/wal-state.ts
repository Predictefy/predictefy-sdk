import {
  addScaled,
  mulScaled,
  toScaledDecimal,
  type ScaledDecimal,
} from '../direct/scaled-decimal.js';

type Lease = { leaseId: string };
type Ref = Lease & { id: string };
export type Reservation = Ref & {
  type: 'reserve';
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
      const { price, size, salt, marketId, outcomeId, side } = r;
      if (
        positive(price) &&
        positive(size) &&
        Number.isSafeInteger(salt) &&
        salt >= 0 &&
        validId(marketId) &&
        validId(outcomeId) &&
        (side === 'buy' || side === 'sell')
      )
        return { type, leaseId, id, price, size, salt, marketId, outcomeId, side };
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

export function notional({ size, price }: Pick<Reservation, 'size' | 'price'>): ScaledDecimal {
  return mulScaled(toScaledDecimal(size), toScaledDecimal(price));
}
export interface WalState {
  reservedExposureByLease: Map<string, ScaledDecimal>;
  reservations: Map<string, Reservation>;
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
    pendingIntents: new Map(),
    quarantinedLeases: new Set(),
    lastSaltByLease: new Map(),
    unflushedDropCopies: [],
    lastSeq: 0,
  };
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
      state.reservedExposureByLease.set(leaseId, addScaled(balance, notional(r)));
      state.reservations.set(key, r);
      state.lastSaltByLease.set(leaseId, r.salt);
    } else {
      if (!held) throw Error('Missing reservation');
      switch (r.type) {
        case 'submit_intent':
          if (state.pendingIntents.has(key)) throw Error('Duplicate intent');
          state.pendingIntents.set(key, r);
          state.unflushedDropCopies.push({ ...held, type: 'order_submitted', seq });
          break;
        case 'venue_ack':
          if (!state.pendingIntents.delete(key)) throw Error('Missing intent');
          state.unflushedDropCopies.push({ ...r, seq });
          break;
        case 'fill':
          state.unflushedDropCopies.push({ ...r, seq });
          break;
        case 'release': {
          const amount = notional(held);
          const next = addScaled(balance, { ...amount, units: -amount.units });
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
