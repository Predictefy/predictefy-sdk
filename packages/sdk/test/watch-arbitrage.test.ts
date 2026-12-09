// watchArbitrage — the hosted cross-venue executable-arbitrage streaming helper.
// Zero network: an injected WebSocket fake fires 'open' synchronously and records
// sent frames. Authenticates over the SAFE first-frame handshake (never a ?apiKey=
// URL) and filters the shared socket down to arbitrage frames.
import { describe, it, expect, jest } from '@jest/globals';
import { Predictefy } from '../src/client.js';
import type {
  ArbitrageAssessment,
  ArbitrageUpdate,
  StreamArbitrageDeltaFrame,
  StreamArbitrageFrame,
  StreamArbitrageSnapshotFrame,
  StreamErrorFrame,
  WebSocketCtor,
} from '../src/types.js';

/** Fake WHATWG WebSocket: fires 'open' synchronously on listener registration so the
 *  helper's auth+subscribe frames are sent by the time the call returns. */
class FakeWebSocket {
  static last: FakeWebSocket | undefined;
  /** Counts constructions so a throw BEFORE the socket exists is provable. */
  static constructed = 0;
  readyState = 0;
  sent: string[] = [];
  closed = false;
  private messageListeners: Array<(e: { data: unknown }) => void> = [];
  private closeListeners: Array<(e: { code?: number; reason?: string }) => void> = [];

  constructor(readonly url: string) {
    FakeWebSocket.last = this;
    FakeWebSocket.constructed += 1;
  }
  addEventListener(
    type: string,
    listener: (event?: { data?: unknown; code?: number; reason?: string }) => void,
  ): void {
    if (type === 'open') {
      this.readyState = 1;
      listener();
    } else if (type === 'message') {
      this.messageListeners.push(listener as (e: { data: unknown }) => void);
    } else if (type === 'close') {
      this.closeListeners.push(listener as (e: { code?: number; reason?: string }) => void);
    }
  }
  /** Test helper: the socket dropped (what a real runtime reports on a dead stream). */
  emitClose(detail: { code?: number; reason?: string }): void {
    this.readyState = 3;
    for (const l of this.closeListeners) l(detail);
  }
  removeEventListener(type: string, listener: (event?: { data?: unknown }) => void): void {
    if (type !== 'message') return;
    const idx = this.messageListeners.indexOf(listener as (e: { data: unknown }) => void);
    if (idx >= 0) this.messageListeners.splice(idx, 1);
  }
  /** Test helper: how many handlers are still attached (the leak this pins). */
  get listenerCount(): number {
    return this.messageListeners.length;
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.closed = true;
    this.readyState = 3;
  }
  /** Test helper: deliver a server frame to the message listeners. */
  emit(msg: unknown): void {
    for (const l of this.messageListeners) l({ data: JSON.stringify(msg) });
  }
}

const Ctor = FakeWebSocket as unknown as WebSocketCtor;
const STREAM_URL = 'wss://stream.predictefy.com/v1/stream';

const leg = (venue: string, side: 'yes' | 'no'): ArbitrageAssessment['legs']['buyYes'] => ({
  venue,
  canonicalMarketId: `${venue}:real`,
  side,
  executable: true,
  reasons: [],
  vwap: 0.43,
  cost: 43,
  fee: 0,
  filled: 100,
  fullyFilled: true,
});

const assessment = (overrides: Partial<ArbitrageAssessment> = {}): ArbitrageAssessment => ({
  clusterId: 'cluster:real',
  question: 'Will Team A win?',
  similarity: 0.92,
  contracts: 100,
  legs: { buyYes: leg('polymarket', 'yes'), buyNo: leg('kalshi', 'no') },
  resolution: { compatible: true, reason: '', auditReasons: [] },
  settlementFee: 0,
  totalCost: 86.7,
  payout: 100,
  netEdge: 13.3,
  roi: 0.1534,
  resolutionEquivalence: 'verified',
  matchScore: 100,
  matchBand: 'verified',
  matchDifferences: [],
  executable: true,
  reasons: [],
  label: 'arbitrage',
  asOf: '2026-08-13T11:59:58.000Z',
  ...overrides,
});

const surface = (rows: ArbitrageAssessment[]): StreamArbitrageFrame => ({
  exchange: 'router',
  computedAt: '2026-08-13T12:00:00.000Z',
  publishedAt: '2026-08-13T12:00:00.004Z',
  intervalMs: 3_000,
  heartbeatMs: 30_000,
  contracts: 100,
  limit: 10,
  rows,
});

const arbitrageFrame = (rows: ArbitrageAssessment[]) => ({
  type: 'arbitrage',
  data: surface(rows),
  ts: 1780000000123,
});

const v2Base = (seq: number) => ({
  exchange: 'router' as const,
  seq,
  computedAt: '2026-08-31T12:00:00.000Z',
  publishedAt: '2026-08-31T12:00:00.004Z',
  intervalMs: 3_000,
  heartbeatMs: 30_000,
  contracts: 100,
});

const snapshotPart = (
  seq: number,
  i: number,
  n: number,
  rows: ArbitrageAssessment[],
  limit: number,
): { type: 'arbitrage'; data: StreamArbitrageSnapshotFrame; ts: number } => ({
  type: 'arbitrage',
  data: { ...v2Base(seq), kind: 'snapshot', limit, part: { i, n }, rows },
  ts: 1788177600004,
});

const deltaPart = (
  seq: number,
  upserts: ArbitrageAssessment[],
  removes: string[],
  limit: number,
): { type: 'arbitrage'; data: StreamArbitrageDeltaFrame; ts: number } => ({
  type: 'arbitrage',
  data: { ...v2Base(seq), kind: 'delta', limit, part: { i: 1, n: 1 }, upserts, removes },
  ts: 1788177600004,
});

describe('watchArbitrage', () => {
  it('authenticates then sends the subscribeArbitrage frame (default hosted origin)', () => {
    const client = new Predictefy({ apiKey: 'pk_live_x', webSocket: Ctor });
    client.watchArbitrage();

    const fake = FakeWebSocket.last!;
    expect(fake.url).toBe(STREAM_URL);
    expect(fake.sent[0]).toBe(JSON.stringify({ op: 'auth', apiKey: 'pk_live_x' }));
    // The path is cross-venue: the op carries no venue and no marketId.
    expect(fake.sent[1]).toBe(JSON.stringify({ op: 'subscribeArbitrage' }));
  });

  it('passes optional v2 filters through on every subscription', () => {
    const client = new Predictefy({ apiKey: 'pk_live_x', webSocket: Ctor });
    client.watchArbitrage(undefined, {
      executableOnly: true,
      venues: ['polymarket', 'kalshi'],
      minEdge: 2.5,
    });

    expect(FakeWebSocket.last!.sent[1]).toBe(
      JSON.stringify({
        op: 'subscribeArbitrage',
        executableOnly: true,
        venues: ['polymarket', 'kalshi'],
        minEdge: 2.5,
      }),
    );
  });

  it('reassembles a three-part v2 snapshot before emitting the full surface', () => {
    const client = new Predictefy({ apiKey: 'pk_live_x', webSocket: Ctor });
    const seen: ArbitrageUpdate[] = [];
    client.watchArbitrage((update) => seen.push(update));
    const rows = [
      assessment({ clusterId: 'cluster:ced1bf82' }),
      assessment({ clusterId: 'cluster:2048d514', netEdge: 8.1 }),
      assessment({ clusterId: 'cluster:9a2f114c', netEdge: 4.2 }),
    ];

    const socket = FakeWebSocket.last!;
    socket.emit(snapshotPart(41, 1, 3, [rows[0]!], rows.length));
    socket.emit(snapshotPart(41, 2, 3, [rows[1]!], rows.length));
    expect(seen).toHaveLength(0);
    socket.emit(snapshotPart(41, 3, 3, [rows[2]!], rows.length));

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ rows, seq: 41, kind: 'snapshot' });
    expect(seen[0]!.frame.rows).toEqual(rows);
  });

  it('applies v2 upserts and removals to the reconstructed surface', () => {
    const client = new Predictefy({ apiKey: 'pk_live_x', webSocket: Ctor });
    const seen: ArbitrageUpdate[] = [];
    client.watchArbitrage((update) => seen.push(update));
    const removed = assessment({ clusterId: 'cluster:ced1bf82' });
    const retained = assessment({ clusterId: 'cluster:2048d514', netEdge: 8.1 });
    const updated = assessment({ clusterId: 'cluster:2048d514', netEdge: 11.4 });
    const inserted = assessment({ clusterId: 'cluster:9a2f114c', netEdge: 3.7 });

    const socket = FakeWebSocket.last!;
    socket.emit(snapshotPart(80, 1, 1, [removed, retained], 2));
    socket.emit(deltaPart(81, [updated, inserted], [removed.clusterId], 2));

    expect(seen).toHaveLength(2);
    expect(seen[1]).toMatchObject({ rows: [updated, inserted], seq: 81, kind: 'delta' });
    expect(seen[1]!.frame.rows).toEqual([updated, inserted]);
  });

  // 2026-11-17 (AW121 6): A replacement socket starts from its own snapshot.
  it.each<[string, number]>([
    ['the same sequence', 80],
    ['a lower sequence', 1],
  ])('accepts a reconnect snapshot at %s and applies the next delta', (_label, seq) => {
    jest.useFakeTimers();
    const random = jest.spyOn(Math, 'random').mockReturnValue(0.5);
    const client = new Predictefy({ apiKey: 'pk_live_x', webSocket: Ctor });
    const seen: ArbitrageUpdate[] = [];
    const close = client.watchArbitrage((update) => seen.push(update), {
      reconnect: { initialBackoffMs: 100 },
    });
    try {
      const row = assessment();
      const updated = assessment({ netEdge: 11.4 });
      const first = FakeWebSocket.last!;
      first.emit(snapshotPart(80, 1, 1, [row], 1));
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ rows: [row], seq: 80, kind: 'snapshot' });
      first.emitClose({ code: 1006 });
      jest.advanceTimersByTime(50);

      const replacement = FakeWebSocket.last!;
      expect(replacement).not.toBe(first);
      replacement.emit(deltaPart(seq, [updated], [], 1));
      expect(seen).toHaveLength(1);
      replacement.emit(snapshotPart(seq, 1, 1, [row], 1));
      replacement.emit(deltaPart(seq + 1, [updated], [], 1));

      expect(seen.slice(1).map(({ seq, kind }) => ({ seq, kind }))).toEqual([
        { seq, kind: 'snapshot' },
        { seq: seq + 1, kind: 'delta' },
      ]);
      expect(seen[1]!.rows).toEqual([row]);
      expect(seen[2]!.rows).toEqual([updated]);
    } finally {
      close();
      random.mockRestore();
      jest.useRealTimers();
    }
  });

  it('drops snapshot parts at or below the applied sequence on the same socket', () => {
    const client = new Predictefy({ apiKey: 'pk_live_x', webSocket: Ctor });
    const seen: ArbitrageUpdate[] = [];
    const close = client.watchArbitrage((update) => seen.push(update));
    try {
      const row = assessment();
      const updated = assessment({ netEdge: 11.4 });
      const socket = FakeWebSocket.last!;
      socket.emit(snapshotPart(80, 1, 1, [row], 1));
      socket.emit(snapshotPart(80, 1, 1, [updated], 1));
      socket.emit(snapshotPart(79, 1, 1, [updated], 1));
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ rows: [row], seq: 80, kind: 'snapshot' });

      socket.emit(deltaPart(81, [updated], [], 1));
      expect(seen).toHaveLength(2);
      expect(seen[1]).toMatchObject({ rows: [updated], seq: 81, kind: 'delta' });
    } finally {
      close();
    }
  });

  it('surfaces a sequence-gap resync and adopts the next complete snapshot', () => {
    const client = new Predictefy({ apiKey: 'pk_live_x', webSocket: Ctor });
    const seen: ArbitrageUpdate[] = [];
    const resyncs: unknown[] = [];
    client.watchArbitrage((update) => seen.push(update), {
      onResync: (event) => resyncs.push(event),
    });
    const before = assessment({ clusterId: 'cluster:ced1bf82' });
    const skipped = assessment({ clusterId: 'cluster:2048d514', netEdge: 7.2 });
    const repaired = assessment({ clusterId: 'cluster:9a2f114c', netEdge: 5.6 });

    const socket = FakeWebSocket.last!;
    socket.emit(snapshotPart(100, 1, 1, [before], 1));
    socket.emit(deltaPart(102, [skipped], [before.clusterId], 1));
    socket.emit(deltaPart(103, [skipped], [], 1));

    expect(resyncs).toEqual([{ reason: 'sequence-gap', expectedSeq: 101, receivedSeq: 102 }]);
    expect(seen).toHaveLength(1);

    socket.emit(snapshotPart(110, 1, 1, [repaired], 1));
    expect(seen).toHaveLength(2);
    expect(seen[1]).toMatchObject({ rows: [repaired], seq: 110, kind: 'snapshot' });
  });

  it('streams arbitrage surfaces and ignores acks, errors, and other paths', () => {
    const client = new Predictefy({ apiKey: 'pk_live_x', webSocket: Ctor });
    const seen: ArbitrageUpdate[] = [];
    client.watchArbitrage((u) => seen.push(u));

    const fake = FakeWebSocket.last!;
    fake.emit(arbitrageFrame([assessment()]));
    fake.emit({ type: 'subscribed', channel: 'arbitrage' });
    fake.emit({ type: 'error', code: 'NOT_SUPPORTED', message: 'nope' });
    fake.emit({ type: 'trade', venue: 'sxbet', marketId: 'M1', data: {}, ts: 1 });
    fake.emit(arbitrageFrame([assessment({ netEdge: 2 })]));

    expect(seen).toHaveLength(2);
    expect(seen[0]?.frame).toEqual(surface([assessment()]));
    expect(seen[0]).toMatchObject({ rows: [assessment()], seq: null, kind: 'snapshot' });
    expect(seen[1]?.frame.rows[0]?.netEdge).toBe(2);
  });

  it('delivers indicative rows with the reasons behind their label', () => {
    const client = new Predictefy({ apiKey: 'pk_live_x', webSocket: Ctor });
    const seen: ArbitrageUpdate[] = [];
    client.watchArbitrage((u) => seen.push(u));

    const indicative = assessment({
      executable: false,
      label: 'indicative price discrepancy',
      resolutionEquivalence: 'unverified',
      matchScore: 75,
      matchBand: 'material',
      matchDifferences: [
        { kind: 'deadline_handling', detail: 'Different cutoff.', points: 20 },
        { kind: 'confidence', detail: 'judge confidence: medium', points: 5 },
      ],
      reasons: ['no_positive_edge', 'resolution_equivalence_unverified'],
      netEdge: -1.2,
    });
    FakeWebSocket.last!.emit(arbitrageFrame([indicative]));

    // The surface is not filtered down to executable rows: a caller must be able to
    // see WHY a row is only indicative.
    const row = seen[0]!.frame.rows[0]!;
    expect(row.label).toBe('indicative price discrepancy');
    expect(row.executable).toBe(false);
    expect(row.resolutionEquivalence).toBe('unverified');
    expect(row.matchScore).toBe(75);
    expect(row.matchBand).toBe('material');
    expect(row.matchDifferences).toEqual([
      { kind: 'deadline_handling', detail: 'Different cutoff.', points: 20 },
      { kind: 'confidence', detail: 'judge confidence: medium', points: 5 },
    ]);
    expect(row.reasons).toEqual(['no_positive_edge', 'resolution_equivalence_unverified']);
  });

  it('exposes the true cadence on every frame, heartbeats included', () => {
    const client = new Predictefy({ apiKey: 'pk_live_x', webSocket: Ctor });
    const seen: ArbitrageUpdate[] = [];
    client.watchArbitrage((u) => seen.push(u));

    FakeWebSocket.last!.emit(arbitrageFrame([assessment()]));
    expect(seen[0]?.frame.intervalMs).toBe(3_000);
    expect(seen[0]?.frame.heartbeatMs).toBe(30_000);
    expect(seen[0]?.frame.computedAt).toBe('2026-08-13T12:00:00.000Z');
  });

  it('drops malformed frames instead of handing back a rowless surface', () => {
    const client = new Predictefy({ apiKey: 'pk_live_x', webSocket: Ctor });
    const seen: ArbitrageUpdate[] = [];
    client.watchArbitrage((u) => seen.push(u));

    const fake = FakeWebSocket.last!;
    fake.emit({ type: 'arbitrage', ts: 1 }); // no data
    fake.emit({ type: 'arbitrage', data: { exchange: 'router' }, ts: 1 }); // no rows
    expect(seen).toHaveLength(0);
  });

  it('refuses a partial envelope rather than typing missing fields as numbers', () => {
    const client = new Predictefy({ apiKey: 'pk_live_x', webSocket: Ctor });
    const seen: ArbitrageUpdate[] = [];
    client.watchArbitrage((u) => seen.push(u));

    const fake = FakeWebSocket.last!;
    const full = surface([assessment()]);
    // Each of these type-checks as StreamArbitrageFrame to a consumer, but hands it
    // an undefined where the type promises a value — the cadence disclosure the whole
    // honest-feed contract rests on would silently read as `undefined`.
    for (const partial of [
      { ...full, heartbeatMs: undefined },
      { ...full, intervalMs: undefined },
      { ...full, computedAt: undefined },
      { ...full, publishedAt: '' },
      { ...full, contracts: 'one hundred' },
      { ...full, exchange: 'polymarket' },
      { rows: [] },
    ]) {
      fake.emit({ type: 'arbitrage', data: partial, ts: 1 });
    }
    expect(seen).toHaveLength(0);

    // …and a complete envelope still arrives.
    fake.emit(arbitrageFrame([assessment()]));
    expect(seen).toHaveLength(1);
  });

  it('surfaces the plan denial instead of leaving the caller in silence', () => {
    const client = new Predictefy({ apiKey: 'pk_live_x', webSocket: Ctor });
    const errors: StreamErrorFrame[] = [];
    const seen: ArbitrageUpdate[] = [];
    client.watchArbitrage((u) => seen.push(u), { onError: (e) => errors.push(e) });

    const denial = {
      type: 'error',
      code: 'PLAN_UPGRADE_REQUIRED',
      // 2026-10-13 (pricing v5): the stream's real denial text, which names Pro.
      message: 'the "arbitrage" feature requires the Pro plan or higher (current plan: "free")',
      channel: 'arbitrage',
    };
    FakeWebSocket.last!.emit(denial);

    // An open socket that will never deliver a frame looks exactly like a market with
    // no discrepancies. The code is the difference between "upgrade" and "wait".
    expect(errors).toEqual([denial]);
    expect(seen).toHaveLength(0);
  });

  it('the returned close() detaches, so a frame in flight cannot call back', () => {
    const client = new Predictefy({ apiKey: 'pk_live_x', webSocket: Ctor });
    const seen: ArbitrageUpdate[] = [];
    const errors: StreamErrorFrame[] = [];
    const close = client.watchArbitrage((u) => seen.push(u), { onError: (e) => errors.push(e) });

    const fake = FakeWebSocket.last!;
    expect(fake.listenerCount).toBe(1);
    close();
    expect(fake.listenerCount).toBe(0);

    // Closing is a handshake, not an instant cutoff — frames can still arrive.
    fake.emit(arbitrageFrame([assessment()]));
    fake.emit({ type: 'error', code: 'PLAN_UPGRADE_REQUIRED', message: 'nope' });
    expect(seen).toHaveLength(0);
    expect(errors).toHaveLength(0);

    close(); // idempotent — a second unsubscribe frame is never sent
    expect(fake.sent).toHaveLength(3);
  });

  it('the returned close() sends unsubscribeArbitrage and closes the socket', () => {
    const client = new Predictefy({ apiKey: 'pk_live_x', webSocket: Ctor });
    const close = client.watchArbitrage();

    const fake = FakeWebSocket.last!;
    close();
    expect(fake.sent[2]).toBe(JSON.stringify({ op: 'unsubscribeArbitrage' }));
    expect(fake.closed).toBe(true);
  });

  it('reports a dropped socket to onClose, but a deliberate close() is not a drop', () => {
    const client = new Predictefy({ apiKey: 'pk_live_x', webSocket: Ctor });
    const closes: Array<{ code?: number; reason?: string }> = [];
    const close = client.watchArbitrage(undefined, { onClose: (e) => closes.push(e) });

    const fake = FakeWebSocket.last!;
    fake.emitClose({ code: 1006, reason: 'abnormal closure' });
    expect(closes).toEqual([{ code: 1006, reason: 'abnormal closure' }]);

    close();
    fake.emitClose({ code: 1000, reason: 'normal' });
    expect(closes).toHaveLength(1);
  });

  it('honors a custom streamUrl', () => {
    const client = new Predictefy({
      apiKey: 'pk_live_x',
      streamUrl: 'wss://stream.example.test/v1/stream',
      webSocket: Ctor,
    });
    client.watchArbitrage();

    const fake = FakeWebSocket.last!;
    expect(fake.url).toBe('wss://stream.example.test/v1/stream');
    expect(fake.sent[1]).toBe(JSON.stringify({ op: 'subscribeArbitrage' }));
  });

  it('refuses to open a doomed anonymous socket when no API key is set', () => {
    const client = new Predictefy({
      streamUrl: 'wss://stream.example.test/v1/stream',
      webSocket: Ctor,
    });
    const before = FakeWebSocket.constructed;
    // The stream closes an unauthenticated socket with 4001 and the caller hears
    // nothing at all, so the SDK has to refuse BEFORE the socket exists.
    expect(() => client.watchArbitrage()).toThrow(/requires an API key/);
    expect(FakeWebSocket.constructed).toBe(before);
  });
});

it('assembles snapshots with sanitized public difference sentences', () => {
  const client = new Predictefy({ apiKey: 'pk_live_x', webSocket: Ctor });
  const seen: ArbitrageUpdate[] = [];
  client.watchArbitrage((update) => seen.push(update));
  const row = assessment({
    matchBand: 'minor',
    matchScore: 95,
    matchDifferences: [
      { kind: 'other', points: 5, detail: 'These markets have different settlement terms.' },
    ],
  });
  const socket = FakeWebSocket.last!;
  socket.emit(snapshotPart(41, 1, 1, [row], 1));
  expect(seen[0]?.rows).toEqual([row]);
  expect(JSON.stringify(seen)).not.toContain('INTERNAL_DETAIL_MARKER_7b9');
});
