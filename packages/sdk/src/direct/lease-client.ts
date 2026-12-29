// Venue-agnostic HTTP client for /v1/exec/leases (acquire, renew, reconcile).
// Validates boundaries, tracks monotonic server clock skew, and rejects caller key material.
import { NetworkError, PredictefyError, ValidationError } from '../errors.js';
import { HttpClient, type HttpClientOptions } from '../http.js';
import { compareScaled, toScaledDecimal } from './scaled-decimal.js';

export const MAX_LEASE_TTL_SEC = 3_600;
export const MAX_LEASE_TAG = 0x1f_ffff; // 21-bit tag: (MAX_LEASE_TAG << 32) | 0xffffffff === 2^53 - 1
export const MAX_SLICE_AMOUNT = Number.MAX_SAFE_INTEGER;

const MAX_KEY_LEN = 256;
const MAX_EPOCH_MS = 8.64e15;
const MAX_DEPTH = 8;
const CTRL_RE = /[\u0000-\u001f\u007f]/;
const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const ISO_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|[+-](\d{2}):(\d{2}))$/;
const SECRET_RE =
  /(?:private|secret|passphrase|mnemonic|seed|signature|signing_?key|wallet_?key|api_?key|credential|authorization|bearer|l2_?cred)/i;
const STATUSES = new Set(['active', 'quarantined', 'closed', 'released']);

export type LeaseStatus = 'active' | 'quarantined' | 'closed' | 'released';
export type DirectLeaseClientOptions = Partial<Omit<HttpClientOptions, 'retryOn429'>> & {
  http?: HttpClient;
  monotonicNow?: () => number;
  wallNow?: () => number;
};
export type LeaseCall = { idempotencyKey: string; signal?: AbortSignal };
export type AcquireLeaseParams = LeaseCall & {
  venue: string;
  exposureSlice: number;
  filledSlice: number;
  ttlSec: number;
};
export type LeaseGrant = {
  leaseId: string;
  leaseTag: number;
  epoch: number;
  expiresAt: string;
  expiresAtMs: number;
  serverNowMs: number;
  /** The account's per-order USD cap. Absent when the server does not report one. */
  maxPerOrderUsd?: number;
};
export type RenewLeaseParams = LeaseCall & { leaseId: string; epoch: number };
export type RenewLeaseResult = Omit<LeaseGrant, 'leaseTag'> & { leaseTag?: number };
export type ReconcileLeaseParams = LeaseCall & {
  leaseId: string;
  /** Epoch of the held lease. When set, a reply that reports another epoch is rejected. */
  epoch?: number;
  /** Tag of the held lease. When set, a reply that reports another tag is rejected. */
  leaseTag?: number;
  restingOrders: number;
  realizedNotional: number;
  evidence: Record<string, unknown>;
};
type HeldLease = { leaseId: string; epoch?: number; leaseTag?: number };
export type ReconcileLeaseResult = {
  leaseId: string;
  status: LeaseStatus;
  restingOrders: number;
  realizedNotional: number;
  reconciledAt: string | null;
  reconciledAtMs: number | null;
  serverNowMs?: number;
};

const isObj = (v: unknown): v is Record<string, unknown> => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const p = Object.getPrototypeOf(v);
  return p === null || Object.getPrototypeOf(p) === null;
};
function fail(message: string, resp = false): never {
  throw new (resp ? NetworkError : ValidationError)({
    status: resp ? 200 : 400,
    code: resp ? 'INVALID_RESPONSE' : 'VALIDATION_ERROR',
    message,
    retryable: false,
  });
}
const noSecrets = (o: Record<string, unknown>): void => {
  for (const k of Reflect.ownKeys(o)) {
    if (typeof k !== 'string' || SECRET_RE.test(k)) fail('disallowed credential field');
  }
};
const str = (v: unknown, name: string, max = 128): string => {
  const s = typeof v === 'string' ? v.trim() : '';
  return !s || s.length > max || CTRL_RE.test(s) ? fail(`invalid ${name}`) : s;
};
const idOf = (v: unknown, resp = false): string => {
  const s = typeof v === 'string' ? v.trim() : '';
  return !s || s === '.' || s === '..' || !SAFE_ID_RE.test(s) ? fail('invalid leaseId', resp) : s;
};
const amt = (v: unknown, name: string, pos: boolean, resp = false): number => {
  if (
    typeof v !== 'number' ||
    !Number.isFinite(v) ||
    v < 0 ||
    (pos && v === 0) ||
    v > MAX_SLICE_AMOUNT
  ) {
    fail(`invalid ${name}`, resp);
  }
  return v === 0 ? 0 : (v as number);
};
const intIn = (v: unknown, min: number, max: number, msg: string, resp = false): number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : fail(msg, resp);

const reportedTimes = (raw: Record<string, unknown>): unknown[] =>
  [raw.reconciledAt, raw.releasedAt, raw.closedAt].filter((v) => v !== undefined);

export function parseStrictTimestamp(value: unknown): { iso: string; ms: number } | undefined {
  if (typeof value === 'number') {
    const ok = Number.isFinite(value) && value > 0 && value <= MAX_EPOCH_MS;
    return ok ? { iso: new Date(value).toISOString(), ms: value } : undefined;
  }
  const m = typeof value === 'string' ? ISO_RE.exec(value) : null;
  if (!m) return undefined;
  const [y, mo, d, h, mi, s] = [
    Number(m[1]),
    Number(m[2]),
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6]),
  ];
  const cal = new Date(Date.UTC(y, mo - 1, d));
  const okCal =
    cal.getUTCFullYear() === y && cal.getUTCMonth() === mo - 1 && cal.getUTCDate() === d;
  const okTime = mo >= 1 && mo <= 12 && d >= 1 && d <= 31 && h <= 23 && mi <= 59 && s <= 59;
  const okTz = m[7] === 'Z' || (Number(m[8]) <= 23 && Number(m[9]) <= 59);
  const ms = okCal && okTime && okTz ? Date.parse(value as string) : NaN;
  return Number.isFinite(ms) && ms > 0 && ms <= MAX_EPOCH_MS
    ? { iso: new Date(ms).toISOString(), ms }
    : undefined;
}

function cleanEvidence(v: unknown, depth: number): unknown {
  if (depth > MAX_DEPTH) fail('evidence too deep');
  if (v === null || typeof v === 'boolean') return v;
  if (typeof v === 'string') return CTRL_RE.test(v) ? fail('control chars in evidence') : v;
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || Math.abs(v) > MAX_SLICE_AMOUNT) fail('bad evidence number');
    return v === 0 ? 0 : v;
  }
  if (Array.isArray(v)) {
    return Array.from({ length: v.length }, (_, i) =>
      Object.hasOwn(v, i) ? cleanEvidence(v[i], depth + 1) : fail('sparse array in evidence'),
    );
  }
  if (!isObj(v)) fail('evidence must be JSON-safe');
  noSecrets(v);
  return Object.fromEntries(Object.keys(v).map((k) => [k, cleanEvidence(v[k], depth + 1)]));
}

function guard<T>(raw: unknown, fn: (p: Record<string, unknown>) => T) {
  try {
    if (!isObj(raw)) fail('request params must be an object');
    noSecrets(raw);
    return {
      ...fn(raw),
      key: str(raw.idempotencyKey, 'idempotencyKey', MAX_KEY_LEN),
      signal: raw.signal as AbortSignal | undefined,
    };
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    fail('invalid request payload');
  }
}

export class DirectLeaseClient {
  private readonly http: HttpClient;
  private readonly monoNow: () => number;
  private readonly wallNow: () => number;
  private serverOffsetMs: number | undefined;

  constructor(opts: DirectLeaseClientOptions) {
    if (!isObj(opts)) fail('options must be an object');
    const { http, monotonicNow, wallNow, baseUrl, ...rest } = opts;
    this.http =
      http ??
      new HttpClient({ ...rest, baseUrl: str(baseUrl, 'baseUrl', 2048), retryOn429: false });
    this.monoNow = monotonicNow ?? (() => performance.now());
    this.wallNow = wallNow ?? (() => Date.now());
  }

  estimateServerNowMs(): number | undefined {
    const mono = this.serverOffsetMs === undefined ? NaN : this.monoNow();
    return Number.isFinite(mono) ? (this.serverOffsetMs as number) + mono : undefined;
  }

  getClockSkewMs(): number | undefined {
    const srv = this.estimateServerNowMs();
    const wall = this.wallNow();
    return srv !== undefined && Number.isFinite(wall) ? srv - wall : undefined;
  }

  async acquire(params: AcquireLeaseParams): Promise<LeaseGrant> {
    const { body, key, signal } = guard(params, (p) => {
      const exposureSlice = amt(p.exposureSlice, 'exposureSlice', false);
      const filledSlice = amt(p.filledSlice, 'filledSlice', true);
      if (compareScaled(toScaledDecimal(exposureSlice), toScaledDecimal(filledSlice)) > 0)
        fail('exposureSlice exceeds filledSlice');
      return {
        body: {
          venue: str(p.venue, 'venue'),
          exposureSlice,
          filledSlice,
          ttlSec: intIn(p.ttlSec, 1, MAX_LEASE_TTL_SEC, 'invalid ttlSec'),
        },
      };
    });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const { data, mono } = await this.post('/v1/exec/leases', body, key, signal);
        return this.parseWindow(data, mono) as LeaseGrant;
      } catch (err) {
        const clash =
          err instanceof PredictefyError &&
          err.status === 409 &&
          err.code === 'lease_tag_exhausted';
        if (clash && attempt === 0 && !signal?.aborted) continue;
        throw err;
      }
    }
    throw new PredictefyError({
      status: 409,
      code: 'lease_tag_exhausted',
      message: 'tag exhausted',
      retryable: false,
    });
  }

  async renew(params: RenewLeaseParams): Promise<RenewLeaseResult> {
    const { leaseId, epoch, key, signal } = guard(params, (p) => ({
      leaseId: idOf(p.leaseId),
      epoch: intIn(p.epoch, 1, Number.MAX_SAFE_INTEGER, 'invalid epoch'),
    }));
    const { data, mono } = await this.post(
      `/v1/exec/leases/${encodeURIComponent(leaseId)}/renew`,
      { epoch },
      key,
      signal,
    );
    return this.parseWindow(data, mono, { leaseId, epoch });
  }

  async reconcile(params: ReconcileLeaseParams): Promise<ReconcileLeaseResult> {
    const { held, body, key, signal } = guard(params, (p) => {
      if (!isObj(p.evidence)) fail('evidence must be a plain object');
      const { epoch, leaseTag } = p;
      return {
        // Checked against the reply only. The server refuses unknown body fields.
        held: {
          leaseId: idOf(p.leaseId),
          epoch:
            epoch === undefined
              ? undefined
              : intIn(epoch, 1, Number.MAX_SAFE_INTEGER, 'invalid epoch'),
          leaseTag:
            leaseTag === undefined ? undefined : intIn(leaseTag, 0, MAX_LEASE_TAG, 'bad tag'),
        },
        body: {
          restingOrders: intIn(p.restingOrders, 0, Number.MAX_SAFE_INTEGER, 'bad restingOrders'),
          realizedNotional: amt(p.realizedNotional, 'realizedNotional', false),
          evidence: cleanEvidence(p.evidence, 0),
        },
      };
    });
    const { data, mono } = await this.post(
      `/v1/exec/leases/${encodeURIComponent(held.leaseId)}/reconcile`,
      body,
      key,
      signal,
    );
    return this.parseReconcile(data, held, mono, body);
  }

  private async post(path: string, body: unknown, key: string, signal?: AbortSignal) {
    const mono = this.monoNow();
    const res = await this.http.request<unknown>('POST', path, {
      body,
      headers: { 'Idempotency-Key': key },
      signal,
    });
    return { data: res.data, mono };
  }

  private parseServerNowMs(raw: unknown): number {
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0 || raw > MAX_EPOCH_MS) {
      fail('bad serverNowMs', true);
    }
    return raw;
  }

  private recordServerNowMs(serverNowMs: number, mono: number): void {
    if (!Number.isFinite(mono)) return;
    const sampleOffsetMs = serverNowMs - mono;
    // Monotonic anchor: never let an idempotent replay move server time backward.
    this.serverOffsetMs =
      this.serverOffsetMs === undefined
        ? sampleOffsetMs
        : Math.max(this.serverOffsetMs, sampleOffsetMs);
  }

  private parseWindow(
    raw: unknown,
    mono: number,
    match?: { leaseId: string; epoch: number },
  ): RenewLeaseResult {
    if (!isObj(raw)) fail('invalid lease payload', true);
    const leaseId = idOf(raw.leaseId, true);
    const epoch = intIn(raw.epoch, 1, Number.MAX_SAFE_INTEGER, 'invalid epoch', true);
    if (match && (leaseId !== match.leaseId || epoch !== match.epoch)) fail('renew mismatch', true);
    const tag =
      !match || raw.leaseTag !== undefined
        ? intIn(raw.leaseTag, 0, MAX_LEASE_TAG, 'bad tag', true)
        : undefined;
    const exp = parseStrictTimestamp(raw.expiresAt) ?? fail('invalid expiresAt', true);
    const serverNowMs = this.parseServerNowMs(raw.serverNowMs);
    if (exp.ms > serverNowMs + MAX_LEASE_TTL_SEC * 1_000) {
      fail('expiresAt exceeds max lease TTL', true);
    }
    const maxPerOrderUsd =
      raw.maxPerOrderUsd === undefined
        ? undefined
        : amt(raw.maxPerOrderUsd, 'maxPerOrderUsd', true, true);
    this.recordServerNowMs(serverNowMs, mono);
    return {
      leaseId,
      ...(tag !== undefined ? { leaseTag: tag } : {}),
      epoch,
      expiresAt: exp.iso,
      expiresAtMs: exp.ms,
      serverNowMs,
      ...(maxPerOrderUsd !== undefined ? { maxPerOrderUsd } : {}),
    };
  }

  /** The live server replies `{ leaseId, leaseTag, epoch, expiresAt, serverNowMs, status }`. It
   *  closes a lease only after recording the submitted counts, so on a terminal status an omitted
   *  count means the `sent` one. A count that is present, even null, is always validated. */
  private parseReconcile(
    raw: unknown,
    held: HeldLease,
    mono: number,
    sent: { restingOrders: number; realizedNotional: number },
  ): ReconcileLeaseResult {
    if (
      !isObj(raw) ||
      idOf(raw.leaseId, true) !== held.leaseId ||
      typeof raw.status !== 'string' ||
      !STATUSES.has(raw.status)
    ) {
      fail('invalid reconcile payload', true);
    }
    const status = raw.status as LeaseStatus;
    const terminal = status === 'closed' || status === 'released';
    this.checkReconcileMetadata(raw, terminal, held);
    const orSent = (v: unknown, fallback: number) => (v === undefined && terminal ? fallback : v);
    const restingOrders = intIn(
      orSent(raw.restingOrders, sent.restingOrders),
      0,
      Number.MAX_SAFE_INTEGER,
      'bad restingOrders',
      true,
    );
    const realizedNotional = amt(
      orSent(raw.realizedNotional, sent.realizedNotional),
      'realizedNotional',
      false,
      true,
    );
    const serverNowMs =
      raw.serverNowMs === undefined ? undefined : this.parseServerNowMs(raw.serverNowMs);
    const rec = this.parseReconciledAt(raw, terminal ? serverNowMs : undefined);
    if (terminal && (restingOrders !== 0 || !rec)) {
      fail('terminal status requires restingOrders=0 and a reconcile time', true);
    }
    if (serverNowMs !== undefined) this.recordServerNowMs(serverNowMs, mono);
    return {
      leaseId: held.leaseId,
      status,
      restingOrders,
      realizedNotional,
      reconciledAt: rec?.iso ?? null,
      reconciledAtMs: rec?.ms ?? null,
      ...(serverNowMs !== undefined ? { serverNowMs } : {}),
    };
  }

  /** A compact terminal reply leaves out a count or the reconcile time, so it must prove which lease
   *  it closed with `epoch` and `leaseTag`. Full legacy replies may omit them. Whatever lease
   *  metadata is present, even null, must be valid and must match the held lease. */
  private checkReconcileMetadata(
    raw: Record<string, unknown>,
    terminal: boolean,
    held: HeldLease,
  ): void {
    const compact =
      terminal &&
      (raw.restingOrders === undefined ||
        raw.realizedNotional === undefined ||
        reportedTimes(raw).length === 0);
    if (compact || raw.epoch !== undefined) {
      const epoch = intIn(raw.epoch, 1, Number.MAX_SAFE_INTEGER, 'invalid epoch', true);
      if (held.epoch !== undefined && epoch !== held.epoch) fail('reconcile epoch mismatch', true);
    }
    if (compact || raw.leaseTag !== undefined) {
      const tag = intIn(raw.leaseTag, 0, MAX_LEASE_TAG, 'bad tag', true);
      if (held.leaseTag !== undefined && tag !== held.leaseTag) {
        fail('reconcile leaseTag mismatch', true);
      }
    }
    if (raw.expiresAt !== undefined && !parseStrictTimestamp(raw.expiresAt)) {
      fail('invalid expiresAt', true);
    }
  }

  /** First reported reconcile time. With none reported, use `serverNowMs`: the server reads it from
   *  the same SQL now() it stores as reconciled_at. `expiresAt` is a deadline, so it never counts. */
  private parseReconciledAt(raw: Record<string, unknown>, serverNowMs: number | undefined) {
    const reported = reportedTimes(raw);
    if (reported.length === 0) return parseStrictTimestamp(serverNowMs);
    return reported
      .filter((v) => v !== null)
      .map((v) => parseStrictTimestamp(v) ?? fail('invalid reconcile timestamp', true))[0];
  }
}
