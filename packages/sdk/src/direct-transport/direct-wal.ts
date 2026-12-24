import {
  closeSync,
  constants,
  fsyncSync,
  ftruncateSync,
  linkSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { serialize, deserialize } from 'node:v8';
import { MAX_SEQ32 } from '../direct/direct-engine.js';
import {
  apply,
  checkFinalFills,
  emptyState,
  isIdUsed,
  orderKey,
  parseRecord,
  restoreCheckpoint,
  sameFill,
  type Entry,
  type WalRecord,
  type WalState,
} from './wal-state.js';

export type { WalRecord, WalState, DropCopy, Reservation, Fill } from './wal-state.js';

const exclusive = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY;
function writeAll(fd: number, b: Buffer) {
  let offset = 0;
  while (offset < b.length) {
    const n = writeSync(fd, b, offset, b.length - offset);
    if (!n) throw Error('Short WAL write');
    offset += n;
  }
}
function syncParent(path: string) {
  const dir = openSync(dirname(path), 'r');
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}

function stale(lock: string): boolean {
  try {
    const { pid, timestamp } = JSON.parse(readFileSync(lock, 'utf8'));
    if (
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      !Number.isSafeInteger(timestamp) ||
      timestamp <= 0
    )
      return false;
    try {
      process.kill(pid, 0);
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ESRCH';
    }
  } catch {
    /* Unreadable metadata does not prove the owner died. */
  }
  return false;
}

function claim(lock: string, owner: string) {
  try {
    linkSync(owner, lock);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || !stale(lock))
      throw Error('WAL locked or inaccessible');
    // A crashed reclaimer leaves a guard. Serialize its recovery just like the main lock.
    const guard = lock + '.reclaim';
    claim(guard, owner);
    try {
      if (!stale(lock)) throw Error('WAL locked');
      unlinkSync(lock);
      linkSync(owner, lock);
    } finally {
      unlinkSync(guard);
    }
  }
}

function acquire(lock: string) {
  // Publish only complete metadata, even if the process dies while writing it.
  const owner = lock + '.' + randomUUID() + '.tmp';
  const fd = openSync(owner, exclusive, 0o600);
  try {
    try {
      writeAll(fd, Buffer.from(JSON.stringify({ pid: process.pid, timestamp: Date.now() })));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    claim(lock, owner);
  } finally {
    unlinkSync(owner);
  }
}

// IEEE CRC32, including support for Node 20 where zlib.crc32 is absent.
const table = Uint32Array.from({ length: 256 }, (_, i) => {
  let c = i;
  for (let bit = 0; bit < 8; bit++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  return c;
});
function crc32(bytes: Buffer) {
  let c = 0xffffffff;
  for (const byte of bytes) c = (c >>> 8) ^ table[(c ^ byte) & 255]!;
  return ~c >>> 0;
}

const HEADER = 16;
const RECORD = 0x57414c31;
const SNAPSHOT = 0x534e5031;
function frame(kind: number, data: unknown) {
  const body = serialize(data);
  const header = Buffer.alloc(HEADER);
  header.writeUInt32LE(kind);
  header.writeUInt32LE(body.length, 4);
  header.writeUInt32LE(crc32(header.subarray(0, 8)), 8);
  header.writeUInt32LE(crc32(body), 12);
  return Buffer.concat([header, body]);
}

function replay(fd: number): WalState {
  let state = emptyState();
  // A separate read descriptor starts at offset zero even after appends.
  const data = readFileSync(fd);
  let offset = 0;
  while (offset < data.length) {
    const header = data.subarray(offset, offset + HEADER);
    if (header.length < HEADER) break;
    const kind = header.readUInt32LE();
    if (
      (kind !== RECORD && kind !== SNAPSHOT) ||
      header.readUInt32LE(8) !== crc32(header.subarray(0, 8))
    )
      throw Error('Corrupt WAL header');
    const start = offset + HEADER;
    const end = start + header.readUInt32LE(4);
    const body = data.subarray(start, end);
    if (end > data.length || crc32(body) !== header.readUInt32LE(12)) {
      // A checkpoint replaces the entire history and must never be discarded.
      if (kind === SNAPSHOT || end < data.length) throw Error('Corrupt WAL history');
      break;
    }
    if (kind === SNAPSHOT) {
      if (offset !== 0) throw Error('Unexpected WAL checkpoint');
      state = restoreCheckpoint(deserialize(body) as WalState);
    } else {
      const { seq, record } = deserialize(body) as { seq: number; record: Entry };
      if (seq !== state.lastSeq + 1) throw Error('WAL sequence gap');
      apply(state, record.type === 'flushed' ? record : parseRecord(record));
    }
    offset = end;
  }
  if (offset !== data.length) {
    ftruncateSync(fd, offset);
    fsyncSync(fd);
  }
  return state;
}

/** One owner per local file. An I/O failure fences further writes until reopen. */
export class DirectWal {
  private readonly path: string;
  private readonly lock: string;
  private fd: number;
  private state: WalState;
  private closed = false;
  private failed = false;

  constructor(path: string) {
    this.path = resolve(path);
    this.lock = this.path + '.lock';
    acquire(this.lock);
    try {
      this.fd = openSync(
        this.path,
        constants.O_CREAT | constants.O_APPEND | constants.O_RDWR,
        0o600,
      );
      try {
        syncParent(this.path);
        this.state = replay(this.fd);
      } catch (e) {
        closeSync(this.fd);
        throw e;
      }
    } catch (e) {
      unlinkSync(this.lock);
      throw e;
    }
  }

  private ready() {
    if (this.closed || this.failed) throw Error('WAL unavailable');
  }

  recover(): WalState {
    this.ready();
    try {
      const fd = openSync(this.path, 'r+');
      try {
        this.state = replay(fd);
      } finally {
        closeSync(fd);
      }
      return structuredClone(this.state);
    } catch (e) {
      this.failed = true;
      throw e;
    }
  }

  leaseState(leaseId: string) {
    this.ready();
    const amount = this.state.reservedExposureByLease.get(leaseId);
    const lastSalt = this.state.lastSaltByLease.get(leaseId);
    const nextSeq32 = lastSalt === undefined ? 0 : (lastSalt % 2 ** 32) + 1;
    if (nextSeq32 > MAX_SEQ32) throw Error('Lease sequence exhausted, rotate lease');
    return {
      reserved: amount ? { ...amount } : { units: 0n, scale: 0 },
      quarantined: this.state.quarantinedLeases.has(leaseId),
      lastSalt,
      // Pass this as DirectEngine.initialSeq32 when resuming the same lease.
      nextSeq32,
    };
  }

  // An already allocated salt can still be dispatched after the sequence is exhausted.
  isQuarantined(leaseId: string) {
    this.ready();
    return this.state.quarantinedLeases.has(leaseId);
  }

  hasReservation(leaseId: string, id: string) {
    this.ready();
    return this.state.reservations.has(orderKey(leaseId, id));
  }

  /** True for an open order's ID and for any ID that was ever dispatched. */
  isIdUsed(leaseId: string, id: string) {
    this.ready();
    return isIdUsed(this.state, leaseId, id);
  }

  /** Frees an ended order's unfilled hold once its journaled fills equal the venue's final size. */
  reconcile(leaseId: string, id: string, finalFilledSize: number) {
    this.ready();
    if (checkFinalFills(this.state, { leaseId, id }, finalFilledSize))
      this.commit({ type: 'release', leaseId, id });
  }

  nextDropCopy() {
    this.ready();
    const event = this.state.unflushedDropCopies[0];
    return event && { ...event };
  }

  markFlushed(through: number) {
    return this.commit({ type: 'flushed', through });
  }

  /** Returns the sequence. A redelivered fill returns its original sequence and writes nothing. */
  append(record: WalRecord) {
    this.ready();
    const parsed = parseRecord(structuredClone(record));
    if (parsed.type === 'reserve' && isIdUsed(this.state, parsed.leaseId, parsed.id))
      throw Error('Client order ID already used');
    if (parsed.type === 'fill') {
      const sent = this.state.sentOrders.get(orderKey(parsed.leaseId, parsed.id));
      const known = sent?.fills.get(parsed.fillId);
      if (known && !sameFill(known, parsed)) throw Error('Conflicting fill for order');
      if (known) return known.seq;
    }
    return this.commit(parsed);
  }

  private commit(record: Entry) {
    this.ready();
    const bytes = frame(RECORD, { seq: this.state.lastSeq + 1, record });
    const seq = apply(this.state, record);
    try {
      writeAll(this.fd, bytes);
      fsyncSync(this.fd);
      return seq;
    } catch (e) {
      this.failed = true;
      throw e;
    }
  }

  compact() {
    this.ready();
    const temp = this.path + '.' + randomUUID() + '.tmp';
    const fd = openSync(temp, exclusive | constants.O_APPEND, 0o600);
    let renamed = false;
    try {
      writeAll(fd, frame(SNAPSHOT, this.state));
      fsyncSync(fd);
      renameSync(temp, this.path);
      renamed = true;
      const old = this.fd;
      this.fd = fd;
      closeSync(old);
      syncParent(this.path);
    } catch (e) {
      if (renamed) this.failed = true;
      else {
        closeSync(fd);
        unlinkSync(temp);
      }
      throw e;
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      closeSync(this.fd);
    } finally {
      unlinkSync(this.lock);
    }
  }
}
