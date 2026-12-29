import { randomUUID } from 'node:crypto';
import { NetworkError, PredictefyError, RateLimitedError } from '../errors.js';
import { HttpClient, sleepUntilAborted, type HttpClientOptions } from '../http.js';
import { isFill, parseEvent, rejectedCount, type DropCopyEvent } from './drop-copy-wire.js';

export type { DropCopyEvent } from './drop-copy-wire.js';

export type DropCopyDropReason = 'overflow' | 'closed' | 'invalid' | 'retry_exhausted';

export type DropCopyBatcherOptions = Partial<Omit<HttpClientOptions, 'retryOn429'>> & {
  http?: HttpClient;
  maxBatchSize?: number;
  maxQueueSize?: number;
  flushIntervalMs?: number;
  maxRetries?: number;
  /** Invalid input is never forwarded to an observer. */
  onDrop?: (event: DropCopyEvent | undefined, reason: DropCopyDropReason) => void;
  /** One call per known rejection. For a partial result the server supplies no event IDs,
   * so one call reports the batch and rejected count with an undefined event. */
  onReject?: (
    event: DropCopyEvent | undefined,
    status: number,
    partial?: { leaseId: string; batchId: string; rejected: number },
  ) => void;
};

interface DropCopyBatch {
  leaseId: string;
  batchId: string;
  events: Omit<DropCopyEvent, 'leaseId'>[];
}

interface QueueNode {
  event: DropCopyEvent;
  sequence: number;
  next?: QueueNode;
}

// Two FIFO lists allow constant-time eviction of the oldest non-fill, even behind
// thousands of fills. Merge by sequence when draining to preserve submission order.
class EventQueue {
  head?: QueueNode;
  private tail?: QueueNode;

  push(node: QueueNode): void {
    if (this.tail) this.tail.next = node;
    else this.head = node;
    this.tail = node;
  }

  shift(): DropCopyEvent {
    const node = this.head!;
    this.head = node.next;
    if (!this.head) this.tail = undefined;
    return node.event;
  }
}

function bounded(value: number, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new RangeError('Invalid drop-copy limit');
  return value;
}

function notify(callback: () => void): void {
  try {
    void Promise.resolve(callback()).catch(() => {});
  } catch {
    // Observer failures must never interrupt an order or a drain.
  }
}

/** In-memory telemetry only. Await close() before exiting and monitor drops for reconciliation. */
export class DropCopyBatcher {
  private readonly http: HttpClient;
  private readonly batchSize: number;
  private readonly capacity: number;
  private readonly maxRetries: number;
  private readonly timer: NodeJS.Timeout;
  private readonly onDrop: DropCopyBatcherOptions['onDrop'];
  private readonly onReject: DropCopyBatcherOptions['onReject'];
  private readonly orders = new EventQueue();
  private readonly fills = new EventQueue();
  private readonly counts = {
    queued: 0,
    inFlight: 0,
    sent: 0,
    retries: 0,
    rejected: 0,
    dropped: 0,
    overflow: 0,
  };
  private sequence = 0;
  private draining?: Promise<void>;
  private closed = false;

  constructor(options: DropCopyBatcherOptions) {
    const {
      http,
      baseUrl,
      maxBatchSize = 50,
      maxQueueSize = 10_000,
      maxRetries = 3,
      flushIntervalMs = 500,
      onDrop,
      onReject,
      ...rest
    } = options;
    if (!http && !baseUrl?.trim()) throw new TypeError('Missing drop-copy baseUrl');
    this.http = http ?? new HttpClient({ ...rest, baseUrl: baseUrl!, retryOn429: false });
    this.batchSize = bounded(maxBatchSize, 1, 500);
    this.capacity = bounded(maxQueueSize, 1, Number.MAX_SAFE_INTEGER);
    this.maxRetries = bounded(maxRetries, 0, 10);
    this.onDrop = onDrop;
    this.onReject = onReject;
    this.timer = setInterval(
      () => {
        void this.flush();
      },
      bounded(flushIntervalMs, 1, 2 ** 31 - 1),
    );
    this.timer.unref();
  }

  stats() {
    return { ...this.counts };
  }

  enqueue(raw: DropCopyEvent): void {
    let event: DropCopyEvent | undefined;
    try {
      event = parseEvent(raw);
    } catch {
      // Malformed descriptors and revocable proxies are invalid input too.
    }
    if (!event) return this.drop(undefined, 'invalid');
    if (this.closed) return this.drop(event, 'closed');
    const fill = isFill(event);
    let displaced: DropCopyEvent | undefined;
    if (this.counts.queued >= this.capacity) {
      if (!fill || !this.orders.head) return this.drop(event, 'overflow');
      displaced = this.orders.shift();
      this.counts.queued--;
    }
    const queue = fill ? this.fills : this.orders;
    queue.push({ event, sequence: this.sequence++ });
    this.counts.queued++;
    if (displaced) this.drop(displaced, 'overflow');
    if (this.counts.queued >= this.batchSize && !this.draining) void this.flush();
  }

  flush(): Promise<void> {
    if (this.draining) return this.draining;
    if (!this.counts.queued) return Promise.resolve();
    // Defer even request encoding until the order call stack has returned.
    this.draining = Promise.resolve().then(() => this.drain());
    return this.draining;
  }

  close(): Promise<void> {
    this.closed = true;
    clearInterval(this.timer);
    return this.flush();
  }

  private drop(event: DropCopyEvent | undefined, reason: DropCopyDropReason): void {
    this.counts.dropped++;
    if (reason === 'overflow') this.counts.overflow++;
    if (this.onDrop) notify(() => this.onDrop!(event, reason));
  }

  private async drain(): Promise<void> {
    try {
      while (this.counts.queued) {
        // Group one bounded window, preserving FIFO order within each lease.
        const groups = new Map<string, DropCopyEvent[]>();
        while (this.counts.queued && this.counts.inFlight < this.batchSize) {
          const order = this.orders.head;
          const fill = this.fills.head;
          const queue =
            order && (!fill || order.sequence < fill.sequence) ? this.orders : this.fills;
          const item = queue.shift();
          const group = groups.get(item.leaseId);
          if (group) group.push(item);
          else groups.set(item.leaseId, [item]);
          this.counts.queued--;
          this.counts.inFlight++;
        }
        for (const [leaseId, items] of groups) {
          await this.sendGroup(leaseId, items);
        }
      }
    } finally {
      this.draining = undefined;
    }
  }

  private async sendGroup(leaseId: string, items: DropCopyEvent[]): Promise<void> {
    let start = 0;
    while (start < items.length) {
      const body: DropCopyBatch = { leaseId, batchId: randomUUID(), events: [] };
      const { events } = body;
      // Count the empty envelope once, then each event and its separating comma.
      let bytes = Buffer.byteLength(JSON.stringify(body));
      while (start + events.length < items.length) {
        const { leaseId: _leaseId, ...event } = items[start + events.length]!;
        bytes += Buffer.byteLength(JSON.stringify(event)) + (events.length ? 1 : 0);
        if (bytes > 1_048_576) break;
        events.push(event);
      }
      await this.send(items.slice(start, start + events.length), body);
      this.counts.inFlight -= events.length;
      start += events.length;
    }
  }

  private reject(items: DropCopyEvent[], status: number): void {
    this.counts.rejected += items.length;
    for (const item of items) {
      if (this.onReject) notify(() => this.onReject!(item, status));
    }
  }

  private async send(items: DropCopyEvent[], body: DropCopyBatch): Promise<void> {
    const { batchId, leaseId } = body;
    const headers = { 'Idempotency-Key': batchId };
    for (let attempt = 0; ; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10_000);
      try {
        let responseStatus = 200;
        const response = await this.http.request('POST', '/v1/exec/drop-copy/batch', {
          headers,
          body,
          defaultRetryable5xx: true,
          onResponseStatus: (status) => {
            responseStatus = status;
          },
          signal: controller.signal,
        });
        const rejected = rejectedCount(response, items.length);
        if (rejected === items.length) return this.reject(items, responseStatus);
        // Duplicates already reached the server, including after a lost acknowledgement.
        this.counts.sent += items.length - rejected;
        this.counts.rejected += rejected;
        if (rejected && this.onReject) {
          notify(() => this.onReject!(undefined, responseStatus, { leaseId, batchId, rejected }));
        }
        return;
      } catch (error) {
        const status = error instanceof PredictefyError ? error.status : 0;
        // A body timeout keeps the received status, even a 2xx, but the outcome is still unknown.
        const timedOut = error instanceof NetworkError && error.code === 'REQUEST_TIMEOUT';
        const transient =
          (status >= 500 || status === 429 || status === 0 || timedOut) &&
          (!(error instanceof PredictefyError) || error.retryable);
        if (!transient) return this.reject(items, status);
        if (attempt >= this.maxRetries) {
          for (const item of items) this.drop(item, 'retry_exhausted');
          return;
        }
        this.counts.retries++;
        const backoff = Math.min(5_000, 100 * 2 ** attempt);
        const jittered = Math.floor(backoff * (0.5 + Math.random() / 2));
        const retryAfter = error instanceof RateLimitedError ? (error.retryAfterMs ?? 0) : 0;
        await sleepUntilAborted(Math.max(jittered, retryAfter));
      } finally {
        clearTimeout(timeout);
      }
    }
  }
}
