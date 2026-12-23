import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DirectWal, type Reservation, type WalRecord } from '../src/direct-transport/index.js';

const ref = { leaseId: 'lease', id: 'order' };
const reserve: Reservation = {
  ...ref,
  type: 'reserve',
  marketId: 'm',
  outcomeId: 'yes',
  side: 'buy',
  size: 3,
  price: 0.1,
  salt: 1,
};
let dir: string;
let path: string;
let wal: DirectWal;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'direct-wal-'));
  path = join(dir, 'orders');
  wal = new DirectWal(path);
});
afterEach(() => {
  wal.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('DirectWal', () => {
  it('reopens at the last durable intent with exact outstanding spend and ordered copies', () => {
    wal.append(reserve);
    wal.append({ ...ref, type: 'submit_intent' });
    wal.append({ ...ref, type: 'venue_ack', accepted: true, venueOrderId: 'venue-id' });
    wal.append({ ...ref, type: 'fill', fillId: 'one', price: 0.1, size: 1 });
    wal.append({ ...reserve, id: 'second', salt: 2, size: 1, price: 1e-18 });
    wal.append({ ...ref, type: 'submit_intent', id: 'second' });
    wal.append({ type: 'quarantine', leaseId: 'lease' });
    wal.close();
    wal = new DirectWal(path);
    const state = wal.recover();
    expect(state.lastSeq).toBe(7);
    expect(state.reservedExposureByLease.get('lease')).toEqual({
      units: 300000000000000001n,
      scale: 18,
    });
    expect([...state.pendingIntents.values()]).toEqual([
      { type: 'submit_intent', leaseId: 'lease', id: 'second' },
    ]);
    expect(state.unflushedDropCopies.map((e) => e.type)).toEqual([
      'order_submitted',
      'venue_ack',
      'fill',
      'order_submitted',
    ]);
    expect(wal.leaseState('lease').quarantined).toBe(true);
    state.reservations.clear();
    expect(wal.hasReservation('lease', 'order')).toBe(true);
  });

  it.each(['partial header', 'partial payload', 'bad checksum'])(
    'trims only the damaged last frame on %s',
    (damage) => {
      wal.append(reserve);
      const committed = statSync(path).size;
      wal.append({ ...ref, type: 'release' });
      wal.close();
      const data = readFileSync(path);
      if (damage === 'bad checksum') {
        data[data.length - 1] = data[data.length - 1]! ^ 1;
        writeFileSync(path, data);
      } else truncateSync(path, damage === 'partial header' ? committed + 7 : data.length - 3);
      wal = new DirectWal(path);
      expect(statSync(path).size).toBe(committed);
      expect(wal.recover().lastSeq).toBe(1);
      expect(wal.leaseState('lease').reserved.units).toBe(3n);
      expect(wal.append({ ...ref, type: 'release' })).toBe(2);
      expect(wal.recover().reservedExposureByLease.size).toBe(0);
    },
  );

  it('refuses interior corruption without erasing later commitments', () => {
    wal.append(reserve);
    const offset = statSync(path).size - 1;
    wal.append({ ...reserve, id: 'other', salt: 2 });
    wal.close();
    const data = readFileSync(path);
    data[offset] = data[offset]! ^ 1;
    writeFileSync(path, data);
    expect(() => new DirectWal(path)).toThrow('Corrupt WAL history');
    expect(readFileSync(path)).toEqual(data);
  });

  it('excludes live owners, reclaims dead PIDs, and fails closed on unreadable locks', () => {
    expect(() => new DirectWal(path)).toThrow('locked');
    expect(JSON.parse(readFileSync(path + '.lock', 'utf8'))).toMatchObject({
      pid: process.pid,
      timestamp: expect.any(Number),
    });
    wal.close();
    wal = new DirectWal(path);
    wal.close();
    writeFileSync(path + '.lock', '{}');
    expect(() => new DirectWal(path)).toThrow('locked');
    writeFileSync(path + '.lock', JSON.stringify({ pid: 2147483647, timestamp: 1 }));
    wal = new DirectWal(path);
    wal.append(reserve);
  });

  it('recovers after a dead owner and a dead reclaimer without losing reservations', () => {
    wal.append(reserve);
    wal.close();
    const stale = JSON.stringify({ pid: 2147483647, timestamp: 1 });
    writeFileSync(path + '.lock', stale);
    writeFileSync(path + '.lock.reclaim', stale);
    // Observe the guard while the reclaimer rechecks the main lock.
    const kill = process.kill;
    const guard = path + '.lock.reclaim';
    let metadata: unknown;
    const probe = jest.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      metadata = JSON.parse(readFileSync(guard, 'utf8'));
      return kill(pid, signal);
    });
    try {
      wal = new DirectWal(path);
    } finally {
      probe.mockRestore();
    }
    expect(metadata).toEqual({ pid: process.pid, timestamp: expect.any(Number) });
    expect(wal.hasReservation(ref.leaseId, ref.id)).toBe(true);
    expect(existsSync(path + '.lock.reclaim')).toBe(false);
    expect(() => new DirectWal(path)).toThrow('locked');
  });

  it.each([JSON.stringify({ pid: process.pid, timestamp: 1 }), '{}', ''])(
    'leaves a live or unreadable reclaim guard intact (%p)',
    (guard) => {
      wal.close();
      const stale = JSON.stringify({ pid: 2147483647, timestamp: 1 });
      writeFileSync(path + '.lock', stale);
      writeFileSync(path + '.lock.reclaim', guard);
      expect(() => new DirectWal(path)).toThrow('locked');
      expect(readFileSync(path + '.lock', 'utf8')).toBe(stale);
      expect(readFileSync(path + '.lock.reclaim', 'utf8')).toBe(guard);
    },
  );

  it('refuses to resume an exhausted 32-bit sequence even after replay', () => {
    expect(wal.leaseState('lease').nextSeq32).toBe(0);
    wal.append({ ...reserve, salt: Number.MAX_SAFE_INTEGER - 1 });
    expect(wal.leaseState('lease').nextSeq32).toBe(0xffffffff);
    wal.append({ ...reserve, id: 'last', salt: Number.MAX_SAFE_INTEGER });
    expect(() => wal.leaseState('lease')).toThrow('sequence exhausted');
    wal.close();
    wal = new DirectWal(path);
    expect(() => wal.leaseState('lease')).toThrow('sequence exhausted');
    expect(wal.leaseState('new-lease').nextSeq32).toBe(0);
  });

  it('checkpoints outstanding state, including unconfirmed delivery and salt history', () => {
    for (let salt = 1; salt <= 20; salt++) {
      wal.append({ ...reserve, salt });
      wal.append({ ...ref, type: 'release' });
    }
    wal.append({ ...reserve, salt: 21 });
    wal.append({ ...ref, type: 'submit_intent' });
    wal.append({ ...ref, type: 'venue_ack', accepted: true });
    wal.markFlushed(42);
    wal.append({ ...reserve, salt: 22, id: 'pending' });
    wal.append({ ...ref, type: 'submit_intent', id: 'pending' });
    const before = wal.recover();
    const size = statSync(path).size;
    wal.compact();
    expect(statSync(path).size).toBeLessThan(size);
    expect(wal.recover()).toEqual(before);
    wal.append({ ...ref, type: 'release', id: 'pending' });
    wal.close();
    wal = new DirectWal(path);
    expect(wal.recover().lastSeq).toBe(before.lastSeq + 1);
    expect(() => wal.append({ ...reserve, id: 'third', salt: 22 })).toThrow('stale salt');
    expect(wal.nextDropCopy()?.type).toBe('venue_ack');
  });

  it('rejects malformed amounts, identifiers and transitions before writing', () => {
    for (const bad of [
      null,
      {},
      { ...reserve, price: Infinity },
      { ...reserve, size: '1' },
      { ...reserve, id: '  ' },
      { ...ref, type: 'release' },
    ])
      expect(() => wal.append(bad as WalRecord)).toThrow();
    expect(statSync(path).size).toBe(0);
    wal.append({ ...reserve, size: Number.MAX_VALUE, price: Number.MIN_VALUE });
    expect(wal.recover().reservedExposureByLease.get('lease')?.units).toBeGreaterThan(0n);
  });
});
