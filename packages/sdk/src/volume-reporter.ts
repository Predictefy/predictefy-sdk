import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Socket } from 'node:net';
import { SDK_VERSION } from './version.js';
import {
  buildSdkVolumeObservation,
  SDK_VOLUME_LIMITS,
  sdkObservationNameFromUserAgent,
  type SdkVolumeObservation,
} from './volume-observations.js';

export const SDK_VOLUME_REPORTER_LIMITS = Object.freeze({
  queueItems: 1000,
  queueBytes: 1024 * 1024,
  eventAgeMs: 60_000,
  intervalMs: 10_000,
  requestTimeoutMs: 1000,
  attempts: 3,
  backoffMs: [100, 200] as readonly number[],
  flushTimeoutMs: 5000,
  exitTimeoutMs: 150,
  responseBytes: 64 * 1024,
  observationsPerMinute: 600,
});
const PATH = '/v1/sdk/volume-observations';
const NETWORK_CODES = new Set([
  'EAI_AGAIN',
  'ENOTFOUND',
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENETDOWN',
  'EPIPE',
  'ETIMEDOUT',
  'ERR_STREAM_PREMATURE_CLOSE',
]);
export interface SdkVolumeReporterOptions {
  apiKey?: string;
  baseUrl: string;
  /** Optional hosted transport. Its resources remain the caller's responsibility. */
  fetch?: typeof fetch;
  /** The client User-Agent. It sets the observation sdk.name and the intake User-Agent. */
  userAgent?: string;
}
export interface SdkVolumeCounters {
  queued: number;
  sent: number;
  dropped_full: number;
  dropped_invalid: number;
  rate_limited: number;
  failed_batches: number;
  dropped_expired: number;
  dropped_shutdown: number;
}
interface Entry {
  json: string;
  bytes: number;
  at: number;
}
interface Answer {
  status: number;
  retryAfter?: string | null;
  body?: unknown;
}
interface Batch {
  entries: Entry[];
  body: string;
  failures: number;
  retryAt: number;
}
// Match reads/src/app.ts's default intake allowance. Count attempts, including retries,
// across all reporter instances so opening another client cannot bypass this budget.
const observationAttempts: { at: number; count: number }[] = [];
function reserveObservations(now: number, count: number): boolean {
  while (observationAttempts[0] && observationAttempts[0].at <= now - 60_000)
    observationAttempts.shift();
  if (
    observationAttempts.reduce((sum, attempt) => sum + attempt.count, 0) + count >
    SDK_VOLUME_REPORTER_LIMITS.observationsPerMinute
  )
    return false;
  observationAttempts.push({ at: now, count });
  return true;
}
function retryAfterMs(header: string | null | undefined, now: number): number {
  if (!header?.trim()) return SDK_VOLUME_REPORTER_LIMITS.intervalMs;
  const seconds = Number(header);
  const delay =
    Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : Date.parse(header) - now;
  return Number.isFinite(delay) ? Math.max(0, delay) : SDK_VOLUME_REPORTER_LIMITS.intervalMs;
}
const pending = new Set<SdkVolumeReporter>();
function beforeExit(): void {
  for (const reporter of pending) void reporter.shutdown();
}
function exit(): void {
  for (const reporter of pending) reporter.stop();
}
function register(reporter: SdkVolumeReporter): void {
  if (!pending.size) {
    process.on('beforeExit', beforeExit);
    process.on('exit', exit);
  }
  pending.add(reporter);
}
function unregister(reporter: SdkVolumeReporter): void {
  pending.delete(reporter);
  if (!pending.size) {
    process.off('beforeExit', beforeExit);
    process.off('exit', exit);
  }
}
function timer(callback: () => void, ms: number): ReturnType<typeof setTimeout> {
  const handle = setTimeout(callback, ms);
  handle.unref();
  return handle;
}
function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(handle);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const handle = timer(done, ms);
    signal.addEventListener('abort', done, { once: true });
    if (signal.aborted) done();
  });
}

/** Best-effort reporting only. It owns no trade requests, signers, or venue credentials. */
export class SdkVolumeReporter {
  /** The observation sdk.name derived from the client User-Agent product token. */
  readonly sdkName: string;
  readonly #apiKey?: string;
  readonly #userAgent: string;
  readonly #url: string;
  readonly #fetch?: typeof fetch;
  #queue: Entry[] = [];
  #bytes = 0;
  #closed = false;
  #batch?: Batch;
  #nextPostAt = 0;
  #pauseUntil = 0;
  #socket?: Socket;
  #holdForExit = false;
  #exitTimer?: ReturnType<typeof setTimeout>;
  #timer?: ReturnType<typeof setTimeout>;
  #flight?: { promise: Promise<void>; controller: AbortController };
  #counts: SdkVolumeCounters = {
    queued: 0,
    sent: 0,
    dropped_full: 0,
    dropped_invalid: 0,
    rate_limited: 0,
    failed_batches: 0,
    dropped_expired: 0,
    dropped_shutdown: 0,
  };

  constructor(options: SdkVolumeReporterOptions) {
    this.#apiKey = options.apiKey?.trim() ? options.apiKey : undefined;
    this.#url = options.baseUrl.replace(/\/+$/, '') + PATH;
    this.#fetch = options.fetch;
    this.sdkName = sdkObservationNameFromUserAgent(options.userAgent);
    // Matches the HttpClient default without importing ./http.js (exit tests transpile only
    // volume-observations, version and volume-reporter).
    this.#userAgent = options.userAgent?.trim()
      ? options.userAgent.trim()
      : `predictefy-sdk/${SDK_VERSION}`;
  }
  /** A detached snapshot. queued is current occupancy, including the in-flight batch. */
  get counters(): Readonly<SdkVolumeCounters> {
    return { ...this.#counts, queued: this.#queue.length };
  }

  /** Synchronous, bounded validation and enqueue. No network or caller callbacks run here. */
  report(observation: SdkVolumeObservation): void {
    try {
      if (!this.#apiKey) return;
      if (this.#closed) {
        this.#counts.dropped_shutdown++;
        return;
      }
      const snapshot = buildSdkVolumeObservation(observation);
      if (!snapshot) {
        this.#counts.dropped_invalid++;
        return;
      }
      const json = JSON.stringify(snapshot),
        bytes = Buffer.byteLength(json);
      if (
        this.#queue.length >= SDK_VOLUME_REPORTER_LIMITS.queueItems ||
        this.#bytes + bytes > SDK_VOLUME_REPORTER_LIMITS.queueBytes
      ) {
        this.#counts.dropped_full++;
        return;
      }
      this.#queue.push({ json, bytes, at: Date.now() });
      this.#bytes += bytes;
      register(this);
      this.schedule();
    } catch {
      this.#counts.dropped_invalid++;
    }
  }

  /** Attempts one eligible batch or resolves at the deadline. Pacing also applies to explicit flushes. */
  async flush(options: { timeoutMs: number }): Promise<void> {
    try {
      const ms = Math.min(
        SDK_VOLUME_REPORTER_LIMITS.flushTimeoutMs,
        Math.max(0, options.timeoutMs),
      );
      if (!Number.isFinite(ms) || !this.#queue.length || !this.#apiKey) return;
      const flight = this.start();
      await Promise.race([
        flight.promise,
        wait(ms, flight.controller.signal).then(() => flight.controller.abort()),
      ]);
    } catch {
      /* Reporting cannot throw into callers. */
    }
  }

  /** Best-effort exit drain, at most 150 ms. Does not install or replace signal handlers. */
  async shutdown(): Promise<void> {
    if (this.#closed) return;
    try {
      this.#closed = true;
      this.#holdForExit = true;
      // Natural exit needs a live handle for TCP/TLS and the response, but only for 150 ms.
      this.#exitTimer = setTimeout(() => this.stop(), SDK_VOLUME_REPORTER_LIMITS.exitTimeoutMs);
      this.#socket?.ref();
      // 2026-12-02: one batch holds at most 100 observations, so keep draining while each pass
      // makes progress, inside the same fixed exit budget.
      const deadline = Date.now() + SDK_VOLUME_REPORTER_LIMITS.exitTimeoutMs;
      for (;;) {
        const before = this.#queue.length;
        const left = deadline - Date.now();
        if (!before || left <= 0) break;
        await this.flush({ timeoutMs: left });
        if (this.#queue.length >= before) break;
      }
    } catch {
      /* Cleanup stays independent of execution. */
    } finally {
      this.stop();
    }
  }

  /** Immediate exit cleanup. Node's exit event cannot await asynchronous work. */
  stop(): void {
    try {
      this.#closed = true;
      clearTimeout(this.#exitTimer);
      this.#exitTimer = undefined;
      this.#socket?.unref();
      clearTimeout(this.#timer);
      this.#timer = undefined;
      this.#flight?.controller.abort();
      this.#counts.dropped_shutdown += this.#queue.length;
      this.#queue = [];
      this.#batch = undefined;
      this.#bytes = 0;
      unregister(this);
    } catch {
      /* Even process exit must remain safe. */
    }
  }

  private schedule(): void {
    if (this.#timer || this.#flight || this.#closed || !this.#queue.length) return;
    this.#timer = timer(
      () => {
        this.#timer = undefined;
        this.start();
      },
      Math.max(SDK_VOLUME_REPORTER_LIMITS.intervalMs, this.#pauseUntil - Date.now()),
    );
  }
  private start(): { promise: Promise<void>; controller: AbortController } {
    if (this.#flight) return this.#flight;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const controller = new AbortController();
    const promise = Promise.resolve()
      .then(() => this.drain(controller.signal))
      .catch(() => {
        this.#counts.failed_batches++;
      })
      .finally(() => {
        this.#flight = undefined;
        controller.abort();
        if (!this.#queue.length) unregister(this);
        else this.schedule();
      });
    this.#flight = { promise, controller };
    return this.#flight;
  }
  private remove(count: number): void {
    for (const entry of this.#queue.splice(0, count)) this.#bytes -= entry.bytes;
  }
  private async drain(signal: AbortSignal): Promise<void> {
    // One batch and one POST per tick. Failed attempts resume on a later paced tick.
    while (
      this.#queue[0] &&
      Date.now() - this.#queue[0].at >= SDK_VOLUME_REPORTER_LIMITS.eventAgeMs
    ) {
      this.remove(1);
      this.#counts.dropped_expired++;
    }
    if (this.#batch && this.#batch.entries[0] !== this.#queue[0]) this.#batch = undefined;
    const now = Date.now();
    if (
      !this.#queue.length ||
      signal.aborted ||
      // 2026-12-02: the exit drain skips the 10 s spacing so queued observations are not dropped
      // at exit. The 429 pause, retry backoff and the shared per-minute budget still apply.
      now <
        Math.max(
          this.#holdForExit ? 0 : this.#nextPostAt,
          this.#pauseUntil,
          this.#batch?.retryAt ?? 0,
        )
    )
      return;
    if (!this.#batch) {
      const entries: Entry[] = [];
      let bytes = Buffer.byteLength('{"observations":[]}');
      for (const entry of this.#queue) {
        const next = bytes + entry.bytes + (entries.length ? 1 : 0);
        if (entries.length === SDK_VOLUME_LIMITS.batchItems || next > SDK_VOLUME_LIMITS.batchBytes)
          break;
        entries.push(entry);
        bytes = next;
      }
      this.#batch = {
        entries,
        body: '{"observations":[' + entries.map((entry) => entry.json).join(',') + ']}',
        failures: 0,
        retryAt: 0,
      };
    }
    const batch = this.#batch;
    if (!reserveObservations(now, batch.entries.length)) return;
    this.#nextPostAt = now + SDK_VOLUME_REPORTER_LIMITS.intervalMs;
    const answer = await this.send(batch.body, signal);
    // stop() may have discarded the batch while its transport was pending.
    if (this.#queue[0] !== batch.entries[0]) return;
    if (!signal.aborted && answer?.status === 429) {
      this.#counts.rate_limited++;
      const remainingAge = Math.max(
        0,
        batch.entries[0]!.at + SDK_VOLUME_REPORTER_LIMITS.eventAgeMs - Date.now(),
      );
      this.#pauseUntil =
        Date.now() + Math.min(retryAfterMs(answer.retryAfter, Date.now()), remainingAge);
      return;
    }
    if (!signal.aborted && (!answer || answer.status >= 500)) {
      batch.failures++;
      const backoff = SDK_VOLUME_REPORTER_LIMITS.backoffMs[batch.failures - 1];
      if (backoff !== undefined) {
        batch.retryAt = Date.now() + backoff;
        return;
      }
    }
    this.remove(batch.entries.length);
    this.#batch = undefined;
    if (!signal.aborted && answer && answer.status >= 400 && answer.status < 500)
      this.#counts.dropped_invalid += batch.entries.length;
    else if (!signal.aborted && answer?.status === 202 && accepted(answer.body, batch.entries))
      this.#counts.sent += batch.entries.length;
    else this.#counts.failed_batches++;
  }
  private async send(body: string, signal: AbortSignal): Promise<Answer | undefined> {
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const cancelled = new Promise<undefined>((resolve) => {
        controller.signal.addEventListener('abort', () => resolve(undefined), { once: true });
        if (controller.signal.aborted) resolve(undefined);
      });
      deadline = timer(abort, SDK_VOLUME_REPORTER_LIMITS.requestTimeoutMs);
      const operation = this.#fetch
        ? fetchAnswer(
            this.#fetch,
            this.#url,
            body,
            this.#apiKey!,
            this.#userAgent,
            controller.signal,
          )
        : nodeAnswer(
            this.#url,
            body,
            this.#apiKey!,
            this.#userAgent,
            controller.signal,
            (socket) => {
              this.#socket = socket;
              if (this.#holdForExit) socket.ref();
              else socket.unref();
            },
          );
      return await Promise.race([
        operation.catch((error: unknown) => {
          const failure = error as { name?: string; code?: string } | undefined;
          const network = this.#fetch
            ? failure?.name === 'TypeError'
            : NETWORK_CODES.has(failure?.code ?? '');
          return network ? undefined : { status: 0 };
        }),
        cancelled,
      ]);
    } catch {
      return undefined;
    } finally {
      clearTimeout(deadline);
      signal.removeEventListener('abort', abort);
      controller.abort();
      this.#socket?.unref();
      this.#socket = undefined;
    }
  }
}

function accepted(body: unknown, entries: Entry[]): boolean {
  const value = body as
    | {
        success?: unknown;
        data?: { observations?: { eventId?: unknown; status?: unknown; receivedAt?: unknown }[] };
      }
    | undefined;
  const receipts = value?.data?.observations;
  return (
    value?.success === true &&
    Array.isArray(receipts) &&
    receipts.length === entries.length &&
    receipts.every(
      (receipt, i) =>
        receipt?.eventId === JSON.parse(entries[i]!.json).eventId &&
        receipt.status === 'alleged' &&
        typeof receipt.receivedAt === 'string',
    )
  );
}
function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
async function fetchAnswer(
  fetchFn: typeof fetch,
  url: string,
  body: string,
  key: string,
  userAgent: string,
  signal: AbortSignal,
): Promise<Answer> {
  const response = await fetchFn(url, {
    method: 'POST',
    redirect: 'error',
    headers: {
      authorization: `Bearer ${key}`,
      'content-type': 'application/json',
      accept: 'application/json',
      'user-agent': userAgent,
    },
    body,
    signal,
  });
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  // A broken response object is not a transport failure and must not trigger a retry.
  try {
    reader = response.body?.getReader();
  } catch {
    return { status: 0 };
  }
  if (!Number.isInteger(response.status) || response.status < 100 || response.status > 599)
    return { status: 0 };
  const abort = () => {
    void reader?.cancel().catch(() => {});
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    if (signal.aborted) {
      abort();
      return { status: response.status };
    }
    if (response.status !== 202) {
      abort();
      return { status: response.status, retryAfter: response.headers?.get('retry-after') };
    }
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    if (reader)
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > SDK_VOLUME_REPORTER_LIMITS.responseBytes) return { status: response.status };
        chunks.push(value);
      }
    return { status: response.status, body: parse(Buffer.concat(chunks).toString('utf8')) };
  } finally {
    signal.removeEventListener('abort', abort);
    abort();
  }
}
function nodeAnswer(
  url: string,
  body: string,
  key: string,
  userAgent: string,
  signal: AbortSignal,
  onSocket: (socket: Socket) => void,
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) {
      reject(new Error('Invalid reporting origin'));
      return;
    }
    const request = (target.protocol === 'https:' ? httpsRequest : httpRequest)(
      target,
      {
        method: 'POST',
        agent: false,
        signal,
        headers: {
          authorization: `Bearer ${key}`,
          'content-type': 'application/json',
          accept: 'application/json',
          'user-agent': userAgent,
          'content-length': Buffer.byteLength(body),
        },
      },
      (response) => {
        const status = response.statusCode ?? 0;
        if (status !== 202) {
          response.destroy();
          resolve({ status, retryAfter: response.headers['retry-after'] });
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.on('error', reject);
        response.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > SDK_VOLUME_REPORTER_LIMITS.responseBytes) {
            response.destroy();
            resolve({ status });
          } else chunks.push(chunk);
        });
        response.on('end', () =>
          resolve({ status, body: parse(Buffer.concat(chunks).toString('utf8')) }),
        );
      },
    );
    // Ref only during the bounded exit drain; ordinary reporting must not keep a CLI alive.
    request.on('socket', onSocket);
    request.on('error', reject);
    request.end(body);
  });
}
