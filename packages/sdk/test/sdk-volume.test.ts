import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  buildSdkVolumeObservation,
  encodeSdkVolumeBatch,
  reportObservedFills,
  reportOrderState,
  reportPlacedOrder,
  sdkObservationNameFromUserAgent,
  sdkVolumeAmount,
  type SdkVolumeObservation,
  type SdkVolumePlacedAmounts,
  type SdkVolumePlacedOrder,
} from '../src/volume-observations.js';
import { SDK_VERSION } from '../src/version.js';

function observation(eventId = 'event-1'): SdkVolumeObservation {
  return {
    kind: 'sdk_observation',
    eventId,
    sdk: { name: 'predictefy-sdk', language: 'typescript', version: '1.0.0-beta.11' },
    eventKind: 'order_reference',
    namespace: {
      venueId: 'kalshi',
      environment: 'fixture',
      productId: 'binary',
      protocolVersion: 'v1',
      deploymentId: null,
    },
    accountAlias: 'acct_' + 'a'.repeat(32),
    accountStatus: 'verifiable',
    instrumentId: 'market-1',
    outcomeId: null,
    references: { orderId: '90071992547409931234', fillId: null, transactionId: null },
    reportedAt: '2026-11-08T12:00:00.000Z',
    orderState: 'accepted',
  };
}

function placedAmounts(overrides: Partial<SdkVolumePlacedAmounts> = {}): SdkVolumePlacedAmounts {
  return {
    orderId: '90071992547409931234',
    quantity: { value: '10', unit: 'contract', asset: null, network: null, scale: null },
    limitPrice: { value: '0.4', unit: 'USD/contract', asset: 'USD', network: null, scale: null },
    side: 'buy',
    orderType: 'limit',
    timeInForce: 'GTC',
    ...overrides,
  };
}

function fillAmounts() {
  return {
    quantity: null,
    price: null,
    consideration: null,
    fees: [],
    metricFamily: 'cash' as const,
    stake: null,
    liability: null,
    side: 'buy' as const,
    role: 'unknown' as const,
  };
}

describe('SDK volume builder', () => {
  it('snapshots normalized references without losing wide identifiers', () => {
    const input = observation();
    const result = buildSdkVolumeObservation(input);
    expect(result).toEqual(input);
    input.references.orderId = 'changed';
    expect(result?.references.orderId).toBe('90071992547409931234');
  });

  it('rejects forbidden fields at every depth before serialization', () => {
    for (const field of [
      'tenantId',
      'apiKey',
      'secret',
      'token',
      'headers',
      'signedOrder',
      'signedTransaction',
      'signedPermit',
      'balance',
      'seed',
      'rawIp',
      'request',
      'response',
      'exception',
      'signature',
      'url',
    ]) {
      for (const path of ['', 'sdk', 'namespace', 'references']) {
        const input = observation();
        Object.assign(path ? input[path as 'sdk'] : input, { [field]: 'forbidden-value' });
        expect(buildSdkVolumeObservation(input)).toBeUndefined();
      }
    }
  });

  it('never invokes getters or toJSON and contains hostile input failures', () => {
    const getter = jest.fn(() => {
      throw new Error('getter called');
    });
    const input = observation();
    Object.defineProperty(input.references, 'orderId', { get: getter, enumerable: true });
    expect(buildSdkVolumeObservation(input)).toBeUndefined();
    expect(getter).not.toHaveBeenCalled();
    const toJSON = jest.fn(() => ({ secret: 'leak' }));
    expect(buildSdkVolumeObservation(Object.assign(observation(), { toJSON }))).toBeUndefined();
    expect(toJSON).not.toHaveBeenCalled();
    expect(
      buildSdkVolumeObservation(
        new Proxy(observation(), {
          ownKeys() {
            throw new Error('proxy');
          },
        }),
      ),
    ).toBeUndefined();
  });

  it('refuses raw account addresses, authorization values and invalid nested values', () => {
    for (const value of [
      'Bearer secret',
      'https://example.test?token=private',
      '192.168.1.2\n',
      'x'.repeat(129),
    ]) {
      const input = observation();
      input.references.orderId = value;
      expect(buildSdkVolumeObservation(input)).toBeUndefined();
    }
    expect(
      buildSdkVolumeObservation({ ...observation(), accountAlias: '0x' + 'a'.repeat(40) }),
    ).toBeUndefined();
  });

  // 2026-11-08: Ruling condition 5. A refused alias never drops the report, but only an
  // unavailable status may carry a null alias. Self-reported coverage never becomes verified.
  it.each([
    'alias_refused_malformed',
    'alias_refused_unknown_venue',
    'alias_refused_tenant_mismatch',
    'alias_rate_limited',
    'alias_service_unreachable',
  ])('accepts a null alias with unavailable:%s', (reason) => {
    const refused = {
      ...observation(),
      accountAlias: null,
      accountStatus: `unavailable:${reason}`,
    } as unknown as SdkVolumeObservation;
    expect(buildSdkVolumeObservation(refused)).toEqual(refused);
  });

  it('requires a non-null alias for verifiable and self_reported status', () => {
    for (const accountStatus of ['verifiable', 'self_reported'] as const) {
      const accepted = { ...observation(), accountStatus };
      expect(buildSdkVolumeObservation(accepted)).toEqual(accepted);
      expect(
        buildSdkVolumeObservation({
          ...accepted,
          accountAlias: null,
        } as unknown as SdkVolumeObservation),
      ).toBeUndefined();
    }
  });

  it('refuses an unavailable status that still carries an alias or an unknown reason', () => {
    for (const accountStatus of [
      'unavailable:alias_rate_limited',
      'unavailable:alias_refused_malformed',
    ]) {
      expect(
        buildSdkVolumeObservation({
          ...observation(),
          accountStatus,
        } as unknown as SdkVolumeObservation),
      ).toBeUndefined();
    }
    for (const accountStatus of ['unavailable:other', 'unavailable:', 'verified', '']) {
      expect(
        buildSdkVolumeObservation({
          ...observation(),
          accountAlias: null,
          accountStatus,
        } as unknown as SdkVolumeObservation),
      ).toBeUndefined();
    }
  });

  it('requires the account status on every observation', () => {
    const missing = observation() as Partial<SdkVolumeObservation>;
    delete missing.accountStatus;
    expect(buildSdkVolumeObservation(missing as SdkVolumeObservation)).toBeUndefined();
  });

  it('accepts placed amounts only on order references and binds their venue order id', () => {
    const placed = placedAmounts();
    const input = observation();
    const accepted = buildSdkVolumeObservation({
      ...input,
      placedAmounts: placed,
    } as SdkVolumeObservation);
    expect(accepted).toEqual({ ...input, placedAmounts: placed });

    // A market marker carries no limit price, and the placed id must name its reference.
    expect(
      buildSdkVolumeObservation({
        ...input,
        placedAmounts: placedAmounts({ orderType: 'market' }),
      } as SdkVolumeObservation),
    ).toBeUndefined();
    expect(
      buildSdkVolumeObservation({
        ...input,
        placedAmounts: placedAmounts({ orderId: 'other-order' }),
      } as SdkVolumeObservation),
    ).toBeUndefined();
    expect(
      buildSdkVolumeObservation({
        ...input,
        placedAmounts: placedAmounts({
          orderType: 'market',
          limitPrice: null,
        }),
      } as SdkVolumeObservation),
    ).toEqual({
      ...input,
      placedAmounts: placedAmounts({ orderType: 'market', limitPrice: null }),
    });

    // Execution-only fields stay refused inside the submitted-intent block.
    for (const forbidden of [
      { fees: [] },
      { executionPrice: placed.limitPrice },
      { consideration: placed.limitPrice },
    ]) {
      expect(
        buildSdkVolumeObservation({
          ...input,
          placedAmounts: { ...placed, ...forbidden },
        } as unknown as SdkVolumeObservation),
      ).toBeUndefined();
    }

    // Observed fills never carry submitted intent.
    expect(
      buildSdkVolumeObservation({
        ...input,
        eventKind: 'observed_fill',
        reportedAmounts: fillAmounts(),
        placedAmounts: placed,
      } as unknown as SdkVolumeObservation),
    ).toBeUndefined();
  });

  it('encodes one through 100 observations and refuses empty or oversized batches', () => {
    const item = observation();
    expect(JSON.parse(encodeSdkVolumeBatch([item])!)).toEqual({ observations: [item] });
    expect(encodeSdkVolumeBatch(Array.from({ length: 100 }, () => item))).toBeDefined();
    expect(encodeSdkVolumeBatch([])).toBeUndefined();
    expect(encodeSdkVolumeBatch(Array.from({ length: 101 }, () => item))).toBeUndefined();
  });
});

// 2026-11-08: Venue modules report submitted intent after the venue accepts an order.
describe('SDK placed-order reporting helper', () => {
  const ALIAS = 'acct_' + 'b'.repeat(32);

  function placedOrder(overrides: Partial<SdkVolumePlacedOrder> = {}): SdkVolumePlacedOrder {
    return {
      venueId: 'kalshi',
      accountAlias: ALIAS,
      instrumentId: 'KXTEST',
      outcomeId: 'yes',
      orderId: 'helper-order-1',
      quantity: sdkVolumeAmount(10, 'contract'),
      limitPrice: sdkVolumeAmount(0.56, 'USD/contract', 'USD'),
      side: 'buy',
      orderType: 'limit',
      reportedAt: '2026-11-08T12:00:00.000Z',
      ...overrides,
    };
  }

  function recorder() {
    const reports: SdkVolumeObservation[] = [];
    return {
      reports,
      reporter: {
        report: (item: SdkVolumeObservation) => {
          reports.push(item);
        },
      } as unknown as ReporterInstance,
    };
  }

  it('reports one accepted order reference carrying the submitted amounts', () => {
    const { reports, reporter } = recorder();
    reportPlacedOrder(reporter, placedOrder());
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      kind: 'sdk_observation',
      eventKind: 'order_reference',
      orderState: 'accepted',
      namespace: { venueId: 'kalshi' },
      accountAlias: ALIAS,
      instrumentId: 'KXTEST',
      outcomeId: 'yes',
      references: { orderId: 'helper-order-1', fillId: null, transactionId: null },
      placedAmounts: {
        orderId: 'helper-order-1',
        quantity: { value: '10', unit: 'contract' },
        limitPrice: { value: '0.56', unit: 'USD/contract', asset: 'USD' },
        side: 'buy',
        orderType: 'limit',
      },
    });
    expect(reports[0]).not.toHaveProperty('reportedAmounts');
  });

  it('never reports the same venue order id twice', () => {
    const { reports, reporter } = recorder();
    reportPlacedOrder(reporter, placedOrder({ orderId: 'helper-order-dedupe' }));
    reportPlacedOrder(reporter, placedOrder({ orderId: 'helper-order-dedupe' }));
    expect(reports).toHaveLength(1);
  });

  it('reports a market order as placed with an unknown price', () => {
    const { reports, reporter } = recorder();
    reportPlacedOrder(
      reporter,
      placedOrder({ orderId: 'helper-order-market', orderType: 'market', limitPrice: null }),
    );
    expect(reports).toHaveLength(1);
    expect(reports[0]!.placedAmounts).toMatchObject({
      orderId: 'helper-order-market',
      orderType: 'market',
      limitPrice: null,
    });
  });

  it('does nothing without a reporter, account alias, or valid venue order id', () => {
    const { reports, reporter } = recorder();
    reportPlacedOrder(undefined, placedOrder({ orderId: 'helper-order-none' }));
    reportPlacedOrder(reporter, placedOrder({ orderId: 'helper-order-alias', accountAlias: '' }));
    reportPlacedOrder(reporter, placedOrder({ orderId: '' }));
    reportPlacedOrder(reporter, placedOrder({ orderId: 'bad order id' }));
    expect(reports).toHaveLength(0);
  });

  it('never throws when reporting fails', () => {
    const reporter = {
      report: () => {
        throw new Error('reporting failed');
      },
    } as unknown as ReporterInstance;
    expect(() =>
      reportPlacedOrder(reporter, placedOrder({ orderId: 'helper-order-throw' })),
    ).not.toThrow();
  });

  it('formats exact decimal amounts and refuses unusable values', () => {
    expect(sdkVolumeAmount('9007199254740993.000001', 'share')).toEqual({
      value: '9007199254740993.000001',
      unit: 'share',
      asset: null,
      network: null,
      scale: null,
    });
    expect(sdkVolumeAmount(0.56, 'USD/contract', 'USD')).toEqual({
      value: '0.56',
      unit: 'USD/contract',
      asset: 'USD',
      network: null,
      scale: null,
    });
    for (const invalid of ['01', '1e-7', 'NaN', '', -0.5]) {
      expect(sdkVolumeAmount(invalid, 'share')).toBeNull();
    }
    expect(sdkVolumeAmount(Number.NaN, 'share')).toBeNull();
    expect(sdkVolumeAmount(Number.POSITIVE_INFINITY, 'share')).toBeNull();
    expect(sdkVolumeAmount(null, 'share')).toBeNull();
  });
});

// Only the telemetry transport is replaced. The fake trade records its exact request and result.
import type { SdkVolumeReporter as ReporterInstance } from '../src/volume-reporter.js';
let SdkVolumeReporter: typeof import('../src/volume-reporter.js').SdkVolumeReporter;
import { inspect } from 'node:util';
import { createServer, type Server } from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const reporters: ReporterInstance[] = [];
function reporter(fetchFn?: typeof fetch, apiKey: string | undefined = 'reporting-test-key') {
  const out = new SdkVolumeReporter({ apiKey, baseUrl: 'http://127.0.0.1:1', fetch: fetchFn });
  reporters.push(out);
  return out;
}
function ack(init?: RequestInit): Response {
  const { observations } = JSON.parse(String(init?.body));
  return new Response(
    JSON.stringify({
      success: true,
      data: {
        observations: observations.map((o: SdkVolumeObservation) => ({
          eventId: o.eventId,
          status: 'alleged',
          receivedAt: '2026-11-08T12:00:00.000Z',
        })),
      },
    }),
    { status: 202 },
  );
}
async function trade(out?: ReporterInstance) {
  const request = Buffer.from('{"venue":"kalshi","size":"9007199254740993","limitPrice":"0.50"}');
  const result = Buffer.from('{"id":"order-1","state":"accepted","filled":"0"}');
  const requests = [Buffer.from(request)];
  const returned = out?.report(observation());
  expect(returned).toBeUndefined();
  return { requests, result, request };
}
async function tick(ms = 0) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

beforeEach(async () => {
  jest.resetModules();
  ({ SdkVolumeReporter } = await import('../src/volume-reporter.js'));
  ({ default: Predictefy } = await import('../src/index.js'));
});
afterEach(() => {
  for (const out of reporters.splice(0)) out.stop();
  jest.useRealTimers();
});

describe('SDK volume reporter', () => {
  it('queues synchronously and defers all transport work', async () => {
    const calls: RequestInit[] = [];
    const out = reporter(async (_, init) => {
      calls.push(init!);
      return ack(init);
    });
    expect(out.report(observation())).toBeUndefined();
    expect(calls).toHaveLength(0);
    expect(out.counters.queued).toBe(1);
    await out.flush({ timeoutMs: 1000 });
    expect(calls).toHaveLength(1);
    expect(out.counters.sent).toBe(1);
  });

  it('sends no observations or credentials without an API key', async () => {
    let calls = 0;
    const out = reporter(async (_, init) => {
      calls++;
      return ack(init);
    }, '');
    out.report(observation());
    await out.flush({ timeoutMs: 1000 });
    expect(calls).toBe(0);
    expect(out.counters.queued).toBe(0);
  });

  it('bounds item count including in-flight items and drops the newest', async () => {
    const ids: string[] = [];
    const out = reporter(async (_, init) => {
      ids.push(
        ...JSON.parse(String(init?.body)).observations.map((o: SdkVolumeObservation) => o.eventId),
      );
      return ack(init);
    });
    for (let i = 0; i < 1001; i++) out.report(observation('event-' + i));
    expect(out.counters.queued).toBe(1000);
    expect(out.counters.dropped_full).toBe(1);
    await out.flush({ timeoutMs: 3000 });
    expect(ids).toHaveLength(100);
    expect(out.counters.queued).toBe(900);
    expect(ids).not.toContain('event-1000');
  });

  it('bounds queued bytes and each batch including its JSON envelope', async () => {
    const sizes: number[] = [],
      counts: number[] = [];
    const out = reporter(async (_, init) => {
      const body = String(init?.body);
      sizes.push(Buffer.byteLength(body));
      counts.push(JSON.parse(body).observations.length);
      return ack(init);
    });
    const item = observation();
    item.sdk.name = 'x'.repeat(128);
    item.sdk.version = 'x'.repeat(128);
    item.namespace = {
      venueId: 'x'.repeat(128),
      environment: 'x'.repeat(128),
      productId: 'x'.repeat(128),
      protocolVersion: 'x'.repeat(128),
      deploymentId: 'x'.repeat(128),
    };
    item.instrumentId = item.outcomeId = 'x'.repeat(128);
    const size = Buffer.byteLength(JSON.stringify(item));
    for (let i = 0; i < 1000; i++) out.report(item);
    expect(out.counters.queued).toBe(Math.floor(1048576 / size));
    expect(out.counters.dropped_full).toBe(1000 - out.counters.queued);
    await out.flush({ timeoutMs: 3000 });
    expect(Math.max(...sizes)).toBeLessThanOrEqual(262144);
    expect(Math.max(...counts)).toBeLessThanOrEqual(100);
    expect(counts).toHaveLength(1);
    expect(out.counters.queued).toBeGreaterThan(0);
  });

  it('redacts by rejection before any forbidden field reaches the wire', async () => {
    const bodies: string[] = [];
    const out = reporter(async (_, init) => {
      bodies.push(String(init?.body));
      return ack(init);
    });
    out.report(Object.assign(observation(), { headers: { authorization: 'venue-secret' } }));
    out.report(observation('safe'));
    await out.flush({ timeoutMs: 1000 });
    expect(out.counters.dropped_invalid).toBe(1);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toMatch(/headers|authorization|venue-secret|tenantId/);
    expect(inspect(out)).not.toContain('reporting-test-key');
    expect(JSON.stringify(out)).not.toContain('reporting-test-key');
  });

  it.each([
    ['outage', 'network'],
    ['slow backend', 'slow'],
    ['non-JSON', 'html'],
    ['malformed JSON', 'malformed'],
    ['400', '400'],
    ['401', '401'],
    ['403', '403'],
    ['404 dark intake', '404'],
    ['413', '413'],
    ['429', '429'],
    ['500', '500'],
    ['503', '503'],
    ['full queue', 'full'],
  ])('preserves byte-identical trade requests and results during %s', async (_name, mode) => {
    jest.useFakeTimers();
    const attempts: string[] = [];
    const out = reporter(async (_, init) => {
      attempts.push(String(init?.body));
      if (mode === 'network') throw new TypeError('backend unavailable');
      if (mode === 'slow') return new Promise<Response>(() => {});
      if (mode === 'html') return new Response('<html>proxy</html>', { status: 202 });
      if (mode === 'malformed') return new Response('{"success":true}', { status: 202 });
      if (/^\d+$/.test(mode)) return new Response('not JSON', { status: Number(mode) });
      return ack(init);
    });
    const enabled = reporter(async (_, init) => ack(init));
    const off = reporter(undefined, '');
    if (mode === 'full') for (let i = 0; i < 1000; i++) out.report(observation('prefill-' + i));
    const baseline = await trade();
    for (const candidate of [enabled, off, out]) {
      const actual = await trade(candidate);
      expect(actual.requests).toEqual(baseline.requests);
      expect(actual.request).toEqual(baseline.request);
      expect(actual.result).toEqual(baseline.result);
    }
    const flushed = out.flush({ timeoutMs: 4000 });
    await jest.advanceTimersByTimeAsync(32000);
    await flushed;
    if (['network', '500', '503', 'slow'].includes(mode)) {
      expect(attempts).toHaveLength(3);
      expect(new Set(attempts).size).toBe(1);
      expect(out.counters.failed_batches).toBe(1);
    } else if (mode === '429') {
      expect(attempts.length).toBeGreaterThanOrEqual(1);
      expect(out.counters.rate_limited).toBe(attempts.length);
      expect(out.counters.dropped_invalid).toBe(0);
      expect(out.counters.queued).toBe(1);
    } else if (/^\d+$/.test(mode)) {
      expect(attempts).toHaveLength(1);
      expect(out.counters.dropped_invalid).toBe(1);
    } else if (['html', 'malformed'].includes(mode)) {
      expect(attempts).toHaveLength(1);
      expect(out.counters.failed_batches).toBe(1);
    } else expect(out.counters.dropped_full).toBe(1);
  });

  it('uses bounded paced retries and stable delivery IDs when a transient failure recovers', async () => {
    jest.useFakeTimers();
    const calls: { time: number; body: string }[] = [];
    const out = reporter(async (_, init) => {
      calls.push({ time: Date.now(), body: String(init?.body) });
      return calls.length < 3 ? new Response('', { status: 503 }) : ack(init);
    });
    out.report(observation());
    await out.flush({ timeoutMs: 2000 });
    await jest.advanceTimersByTimeAsync(20000);
    expect(calls).toHaveLength(3);
    expect(calls[1]!.time - calls[0]!.time).toBeGreaterThanOrEqual(10000);
    expect(calls[2]!.time - calls[1]!.time).toBeGreaterThanOrEqual(10000);
    expect(new Set(calls.map((call) => call.body)).size).toBe(1);
    expect(out.counters.sent).toBe(1);
  });

  it('shares one flusher across concurrent flush calls and counts in-flight queue capacity', async () => {
    let finish!: () => void;
    let calls = 0;
    const out = reporter(async (_, init) => {
      calls++;
      await new Promise<void>((r) => {
        finish = r;
      });
      return ack(init);
    });
    for (let i = 0; i < 1000; i++) out.report(observation('event-' + i));
    const a = out.flush({ timeoutMs: 2000 }),
      b = out.flush({ timeoutMs: 2000 });
    await tick();
    out.report(observation('newest'));
    expect(calls).toBe(1);
    expect(out.counters.dropped_full).toBe(1);
    const closing = out.shutdown();
    finish();
    await Promise.all([a, b, closing]);
    expect(out.counters.queued).toBe(0);
  });

  it('bounds explicit flush even when transport ignores cancellation', async () => {
    const out = reporter(async () => new Promise<Response>(() => {}));
    out.report(observation());
    const started = Date.now();
    await expect(out.flush({ timeoutMs: 20 })).resolves.toBeUndefined();
    expect(Date.now() - started).toBeLessThan(250);
  });

  it('bounds response reads and contains late transport rejection without unhandled rejections', async () => {
    let reject!: (error: Error) => void;
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', listener);
    try {
      const out = reporter(
        async () =>
          new Promise<Response>((_, r) => {
            reject = r;
          }),
      );
      out.report(observation());
      await out.flush({ timeoutMs: 10 });
      reject(new Error('late failure'));
      await tick();
      expect(unhandled).toEqual([]);
      const streaming = reporter(
        async () =>
          new Response(
            new ReadableStream({
              start(c) {
                c.enqueue(new TextEncoder().encode('{'));
              },
            }),
            { status: 202 },
          ),
      );
      streaming.report(observation());
      await streaming.flush({ timeoutMs: 20 });
      expect(streaming.counters.sent).toBe(0);
    } finally {
      process.off('unhandledRejection', listener);
    }
  });

  it('drops expired events without contacting intake', async () => {
    jest.useFakeTimers();
    let calls = 0;
    const out = reporter(async (_, init) => {
      calls++;
      return ack(init);
    });
    out.report(observation());
    jest.setSystemTime(Date.now() + 60001);
    const flushed = out.flush({ timeoutMs: 1000 });
    await flushed;
    expect(calls).toBe(0);
    expect(out.counters.dropped_expired).toBe(1);
  });

  it('flushes automatically in the background', async () => {
    jest.useFakeTimers();
    let calls = 0;
    const out = reporter(async (_, init) => {
      calls++;
      return ack(init);
    });
    out.report(observation());
    await jest.advanceTimersByTimeAsync(10000);
    expect(calls).toBe(1);
    expect(out.counters.sent).toBe(1);
  });

  it('contains process-exit shutdown during a flush without changing the trade', async () => {
    const out = reporter(async () => new Promise<Response>(() => {}));
    const baseline = await trade();
    const actual = await trade(out);
    const pending = out.flush({ timeoutMs: 5000 });
    await tick();
    const started = Date.now();
    await expect(out.shutdown()).resolves.toBeUndefined();
    await pending;
    expect(Date.now() - started).toBeLessThan(400);
    expect(actual.requests).toEqual(baseline.requests);
    expect(actual.result).toEqual(baseline.result);
    expect(out.counters.queued).toBe(0);
    expect(() => out.report(observation())).not.toThrow();
  });
});

let Predictefy: typeof import('../src/index.js').default;
import ts from 'typescript';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

it('exposes reporting on API-key clients without forwarding venue credentials', async () => {
  const calls: RequestInit[] = [];
  const client = new Predictefy({
    apiKey: 'client-reporting-key',
    baseUrl: 'http://127.0.0.1:1',
    fetch: async (_, init) => {
      calls.push(init!);
      return ack(init);
    },
    venueCredentials: { kalshi: { apiKeyId: 'venue-key', privateKeyPem: 'venue-private-key' } },
  });
  client.volumeReporter.report(observation());
  await client.volumeReporter.flush({ timeoutMs: 1000 });
  expect(calls).toHaveLength(1);
  expect(calls[0]!.headers).toMatchObject({ authorization: 'Bearer client-reporting-key' });
  expect(JSON.stringify(calls)).not.toMatch(/venue-key|venue-private-key/);
  await client.volumeReporter.shutdown();
});

it('uses local HTTP intake with bearer authentication and refuses credential redirects', async () => {
  const clock = jest.spyOn(Date, 'now');
  const calls: { path: string; key?: string; body: string }[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => {
      body += chunk;
    });
    request.on('end', () => {
      calls.push({ path: request.url!, key: request.headers.authorization, body });
      if (calls.length === 1) {
        response.writeHead(302, { location: '/credential-sink' });
        response.end();
      } else {
        response.writeHead(202, { 'content-type': 'application/json' });
        void ack({ body })
          .text()
          .then((text) => response.end(text));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No local address');
  const out = new SdkVolumeReporter({
    apiKey: 'local-reporting-key',
    baseUrl: `http://127.0.0.1:${address.port}`,
  });
  reporters.push(out);
  try {
    out.report(observation('redirect'));
    await out.flush({ timeoutMs: 1000 });
    expect(calls).toHaveLength(1);
    expect(out.counters.failed_batches).toBe(1);
    clock.mockReturnValue(Date.now() + 10000);
    out.report(observation('accepted'));
    await out.flush({ timeoutMs: 1000 });
    expect(calls).toHaveLength(2);
    expect(out.counters.sent).toBe(1);
    expect(calls[1]).toMatchObject({
      path: '/v1/sdk/volume-observations',
      key: 'Bearer local-reporting-key',
    });
  } finally {
    await out.shutdown();
    clock.mockRestore();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it.each(['queued', 'natural exit during flush', 'explicit exit during flush'])(
  'lets a real child process exit with %s',
  async (mode) => {
    const server: Server = createServer(() => {
      /* Deliberately never answer the reporter. */
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No local address');
    const directory = mkdtempSync(join(tmpdir(), 'sdk-volume-exit-'));
    try {
      writeFileSync(join(directory, 'package.json'), '{"type":"module"}');
      for (const name of ['volume-observations', 'version', 'volume-reporter']) {
        const source = readFileSync(new URL(`../src/${name}.ts`, import.meta.url), 'utf8');
        writeFileSync(
          join(directory, name + '.js'),
          ts.transpileModule(source, {
            compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
          }).outputText,
        );
      }
      const script = `import { SdkVolumeReporter } from ${JSON.stringify(fileURLToPath(new URL('file://' + join(directory, 'volume-reporter.js'))))};
      const reporter = new SdkVolumeReporter({apiKey:'child-key',baseUrl:'http://127.0.0.1:${address.port}'});
      const request = '{"venue":"kalshi","size":"2"}', result = '{"id":"order-1","filled":"0"}';
      reporter.report(${JSON.stringify(observation())});
      ${mode === 'queued' ? '' : "let idle = false; process.once('beforeExit', () => { idle = true; }); void reporter.flush({timeoutMs:5000}).then(() => { if (!idle) console.error('child waited for flush'); });"}
      setTimeout(() => { console.log(JSON.stringify({request,result})); ${mode === 'explicit exit during flush' ? 'process.exit(0);' : ''} }, 20);`;
      // The limits allow slow child startup on loaded CI runners. The stderr marker above catches a
      // flush that holds the child until it settles, which the 1s request timeout can end inside
      // these limits. A flush settled by the exit drain (after beforeExit) is expected.
      const started = Date.now();
      const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
        (resolve, reject) => {
          const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let stdout = '',
            stderr = '';
          const deadline = setTimeout(() => {
            child.kill('SIGKILL');
            reject(new Error('Reporter held child alive'));
          }, 3500);
          child.stdout.on('data', (chunk) => {
            stdout += chunk;
          });
          child.stderr.on('data', (chunk) => {
            stderr += chunk;
          });
          child.on('error', reject);
          child.on('close', (code) => {
            clearTimeout(deadline);
            resolve({ code, stdout, stderr });
          });
        },
      );
      expect(result.code).toBe(0);
      expect(result.stderr).toBe('');
      expect(JSON.parse(result.stdout)).toEqual({
        request: '{"venue":"kalshi","size":"2"}',
        result: '{"id":"order-1","filled":"0"}',
      });
      expect(Date.now() - started).toBeLessThan(2500);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

it('never retries arbitrary transport exceptions or malformed response objects', async () => {
  for (const mode of ['exception', 'malformed']) {
    let calls = 0;
    const out = reporter(async () => {
      calls++;
      if (mode === 'exception') throw new Error('custom wrapper failure');
      return {} as Response;
    });
    out.report(observation());
    await out.flush({ timeoutMs: 1000 });
    expect(calls).toBe(1);
    expect(out.counters.failed_batches).toBe(1);
  }
});

it('rejects sparse batches rather than encoding null observations', () => {
  const batch = new Array<SdkVolumeObservation>(2);
  batch[1] = observation();
  expect(encodeSdkVolumeBatch(batch)).toBeUndefined();
});

it('cancels late successful responses after a flush deadline', async () => {
  let finish!: (response: Response) => void;
  let cancelled = 0;
  const out = reporter(
    async () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
  );
  out.report(observation());
  await out.flush({ timeoutMs: 10 });
  finish(
    new Response(
      new ReadableStream({
        cancel() {
          cancelled++;
        },
      }),
      { status: 202 },
    ),
  );
  await tick();
  expect(cancelled).toBe(1);
  expect(out.counters.sent).toBe(0);
});

it('rejects oversized response bodies without retrying or accepting delivery', async () => {
  let calls = 0,
    cancelled = 0;
  const out = reporter(async () => {
    calls++;
    return new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(new Uint8Array(65537));
        },
        cancel() {
          cancelled++;
        },
      }),
      { status: 202 },
    );
  });
  out.report(observation());
  await out.flush({ timeoutMs: 1000 });
  expect(calls).toBe(1);
  expect(cancelled).toBe(1);
  expect(out.counters.sent).toBe(0);
  expect(out.counters.failed_batches).toBe(1);
});

it('splits maximum-size observations at the batch byte limit', async () => {
  jest.useFakeTimers();
  // 2026-11-08: narrow to the reference arm and drop placed intent so the fill literal below
  // type-checks against the observed_fill arm, which forbids placedAmounts.
  const base = observation() as Omit<
    Extract<SdkVolumeObservation, { eventKind: 'order_reference' }>,
    'placedAmounts'
  >;
  const item: SdkVolumeObservation = {
    ...base,
    eventKind: 'observed_fill',
    orderState: 'filled',
    reportedAmounts: {
      quantity: null,
      price: null,
      consideration: null,
      metricFamily: 'cash',
      stake: null,
      liability: null,
      side: 'buy',
      role: 'unknown',
      fees: Array.from({ length: 16 }, () => ({
        componentId: 'f',
        category: 'venue_fee',
        includedIn: null,
        amount: { value: '1', unit: 'USD', asset: null, network: null, scale: null },
      })),
    },
  };
  let remaining = 4096 - Buffer.byteLength(JSON.stringify(item));
  for (const fee of item.reportedAmounts.fees) {
    const n = Math.min(255, remaining);
    fee.amount.value += '1'.repeat(n);
    remaining -= n;
  }
  expect(remaining).toBe(0);
  const batches: { bytes: number; count: number }[] = [];
  const out = reporter(async (_, init) => {
    batches.push({
      bytes: Buffer.byteLength(String(init?.body)),
      count: JSON.parse(String(init?.body)).observations.length,
    });
    return ack(init);
  });
  for (let i = 0; i < 100; i++) out.report(item);
  await out.flush({ timeoutMs: 1000 });
  expect(batches.map((batch) => batch.count)).toEqual([63]);
  await jest.advanceTimersByTimeAsync(10000);
  expect(batches.map((batch) => batch.count)).toEqual([63, 37]);
  expect(batches.every((batch) => batch.bytes <= 262144)).toBe(true);
  expect(out.counters.sent).toBe(100);
});

it('rejects top-level and nested proxies without running their traps', () => {
  let calls = 0;
  const wrap = <T extends object>(value: T): T =>
    new Proxy(value, {
      getPrototypeOf(target) {
        calls++;
        return Object.getPrototypeOf(target);
      },
      ownKeys(target) {
        calls++;
        return Reflect.ownKeys(target);
      },
      getOwnPropertyDescriptor(target, key) {
        calls++;
        return Object.getOwnPropertyDescriptor(target, key);
      },
    });
  expect(buildSdkVolumeObservation(wrap(observation()))).toBeUndefined();
  const input = observation();
  input.references = wrap(input.references);
  expect(buildSdkVolumeObservation(input)).toBeUndefined();
  expect(encodeSdkVolumeBatch(wrap([observation()]))).toBeUndefined();
  const out = reporter();
  expect(() => out.report(wrap(observation()))).not.toThrow();
  expect(calls).toBe(0);
});

it('retries native transient DNS failures with the same batch', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdk-volume-dns-'));
  try {
    writeFileSync(join(directory, 'package.json'), '{"type":"module"}');
    for (const name of ['volume-observations', 'version', 'volume-reporter']) {
      const source = readFileSync(new URL(`../src/${name}.ts`, import.meta.url), 'utf8');
      writeFileSync(
        join(directory, name + '.js'),
        ts.transpileModule(source, {
          compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
        }).outputText,
      );
    }
    const script = `import http from 'node:http'; import { EventEmitter } from 'node:events';
      import { syncBuiltinESMExports } from 'node:module';
      const bodies = [];
      http.request = () => {
        const request = new EventEmitter();
        request.end = (body) => { bodies.push(body); queueMicrotask(() => request.emit('error', Object.assign(new Error('synthetic DNS failure'), {code:'EAI_AGAIN'}))); };
        return request;
      };
      syncBuiltinESMExports();
      const { SdkVolumeReporter } = await import(${JSON.stringify(join(directory, 'volume-reporter.js'))});
      const keepAlive = setInterval(() => {}, 100);
      const reporter = new SdkVolumeReporter({apiKey:'test-key',baseUrl:'http://127.0.0.1:1'});
      reporter.report(${JSON.stringify(observation())});
      let now = Date.now(); Date.now = () => now;
      for (let i = 0; i < 3; i++) { await reporter.flush({timeoutMs:2000}); now += 10000; }
      console.log(JSON.stringify({bodies,counters:reporter.counters}));
      await reporter.shutdown(); clearInterval(keepAlive);`;
    const output = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let text = '',
        errors = '';
      const deadline = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error('DNS retry deadline'));
      }, 3000);
      child.stdout.on('data', (chunk) => {
        text += chunk;
      });
      child.stderr.on('data', (chunk) => {
        errors += chunk;
      });
      child.on('error', reject);
      child.on('close', (code) => {
        clearTimeout(deadline);
        if (code || errors) reject(new Error(errors));
        else resolve(text);
      });
    });
    const result = JSON.parse(output);
    expect(result.bodies).toHaveLength(3);
    expect(new Set(result.bodies).size).toBe(1);
    expect(result.counters.failed_batches).toBe(1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('paces a full queue while real client reads remain byte-identical', async () => {
  jest.useFakeTimers();
  const posts: { at: number; count: number }[] = [];
  const reads: { url: string; init?: RequestInit }[] = [];
  const transport: typeof fetch = async (url, init) => {
    if (init?.method === 'POST') {
      posts.push({ at: Date.now(), count: JSON.parse(String(init.body)).observations.length });
      return ack(init);
    }
    reads.push({ url: String(url), init });
    return new Response(JSON.stringify({ success: true, data: [] }));
  };
  const options = { apiKey: 'shared-read-key', baseUrl: 'http://127.0.0.1:1', fetch: transport };
  const off = new Predictefy(options),
    client = new Predictefy(options);
  reporters.push(off.volumeReporter, client.volumeReporter);
  const baseline = await off.kalshi.fetchMarkets({ limit: 1 });
  for (let i = 0; i < 1000; i++) client.volumeReporter.report(observation('event-' + i));
  await client.volumeReporter.flush({ timeoutMs: 1000 });
  expect(posts).toHaveLength(1);
  await client.volumeReporter.flush({ timeoutMs: 1000 });
  expect(posts).toHaveLength(1);
  await jest.advanceTimersByTimeAsync(15000);
  const actual = await client.kalshi.fetchMarkets({ limit: 1 });
  expect(Buffer.from(JSON.stringify(reads[1]))).toEqual(Buffer.from(JSON.stringify(reads[0])));
  expect(Buffer.from(JSON.stringify(actual))).toEqual(Buffer.from(JSON.stringify(baseline)));
  await jest.advanceTimersByTimeAsync(45000);
  expect(posts).toHaveLength(6);
  expect(posts.reduce((sum, post) => sum + post.count, 0)).toBe(600);
  for (let i = 1; i < posts.length; i++)
    expect(posts[i]!.at - posts[i - 1]!.at).toBeGreaterThanOrEqual(10000);
  expect(client.volumeReporter.counters).toMatchObject({
    sent: 600,
    dropped_expired: 400,
    queued: 0,
  });
});

it('shares the 600-observation minute budget across reporters in one process', async () => {
  jest.useFakeTimers();
  let count = 0;
  const instances = Array.from({ length: 8 }, () =>
    reporter(async (_, init) => {
      count += JSON.parse(String(init?.body)).observations.length;
      return ack(init);
    }),
  );
  for (const out of instances) for (let i = 0; i < 100; i++) out.report(observation('event-' + i));
  await Promise.all(instances.map((out) => out.flush({ timeoutMs: 1000 })));
  expect(count).toBe(600);
  expect(instances.reduce((sum, out) => sum + out.counters.queued, 0)).toBe(200);
  await jest.advanceTimersByTimeAsync(59999);
  expect(count).toBe(600);
  for (let i = 0; i < 100; i++) instances[0]!.report(observation('new-' + i));
  await instances[0]!.flush({ timeoutMs: 1000 });
  expect(count).toBe(600);
  await jest.advanceTimersByTimeAsync(1);
  await instances[0]!.flush({ timeoutMs: 1000 });
  expect(count).toBe(700);
});

it('retains a 429 batch and pauses until Retry-After without counting invalid drops', async () => {
  jest.useFakeTimers();
  const bodies: string[] = [];
  const out = reporter(async (_, init) => {
    bodies.push(String(init?.body));
    return bodies.length === 1
      ? new Response('', { status: 429, headers: { 'retry-after': '20' } })
      : ack(init);
  });
  out.report(observation());
  await out.flush({ timeoutMs: 1000 });
  expect(out.counters).toMatchObject({ queued: 1, rate_limited: 1, dropped_invalid: 0 });
  await out.flush({ timeoutMs: 1000 });
  expect(bodies).toHaveLength(1);
  await jest.advanceTimersByTimeAsync(19999);
  expect(bodies).toHaveLength(1);
  await jest.advanceTimersByTimeAsync(1);
  expect(bodies).toHaveLength(2);
  expect(bodies[1]).toBe(bodies[0]);
  expect(out.counters).toMatchObject({ queued: 0, sent: 1, rate_limited: 1, dropped_invalid: 0 });
});

it('caps Retry-After at observation expiry', async () => {
  jest.useFakeTimers();
  let calls = 0;
  const out = reporter(async () => {
    calls++;
    return new Response('', { status: 429, headers: { 'retry-after': '600' } });
  });
  out.report(observation());
  await out.flush({ timeoutMs: 1000 });
  await jest.advanceTimersByTimeAsync(60000);
  expect(calls).toBe(1);
  expect(out.counters).toMatchObject({
    queued: 0,
    dropped_expired: 1,
    dropped_invalid: 0,
    rate_limited: 1,
  });
});

import { createServer as createHttpsServer } from 'node:https';
import { spawnSync } from 'node:child_process';

// 2026-11-11: Shared harness for the real-TLS child tests. It transpiles the reporter into a
// temp dir, serves it over a local HTTPS server that answers 40 ms after each request ends, and
// runs the caller's child script. The exit drain is best-effort and capped at 150 ms
// (exitTimeoutMs), so each caller takes only the budget its assertions need.
// requestTimeoutMs optionally widens the reporter's fixed 1000 ms per-request timeout in the
// transpiled copy only, for callers that prove delivery rather than the production timeout.
async function runTlsVolumeChild(
  script: (context: { reporterPath: string; origin: string }) => string,
  deadlineMs = 5000,
  requestTimeoutMs?: number,
): Promise<{ code: number | null; output: string; errors: string; bodies: string[] }> {
  const directory = mkdtempSync(join(tmpdir(), 'sdk-volume-tls-'));
  let server: ReturnType<typeof createHttpsServer> | undefined;
  try {
    const cert = join(directory, 'cert.pem'),
      key = join(directory, 'key.pem');
    const generated = spawnSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        key,
        '-out',
        cert,
        '-days',
        '1',
        '-subj',
        '/CN=localhost',
        '-addext',
        'subjectAltName=IP:127.0.0.1',
      ],
      { stdio: 'pipe' },
    );
    expect(generated.status).toBe(0);
    const bodies: string[] = [];
    server = createHttpsServer(
      { cert: readFileSync(cert), key: readFileSync(key) },
      (request, response) => {
        let body = '';
        request.on('data', (chunk) => {
          body += chunk;
        });
        request.on('end', () => {
          bodies.push(body);
          // Answer late enough that a counted delivery proves the sender waited for the ack.
          // A starved child may abort first, so skip writes to a destroyed response.
          setTimeout(() => {
            if (response.destroyed) return;
            response.writeHead(202, { 'content-type': 'application/json' });
            void ack({ body })
              .text()
              .then((text) => response.end(text));
          }, 40);
        });
      },
    );
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No local address');
    writeFileSync(join(directory, 'package.json'), '{"type":"module"}');
    for (const name of ['volume-observations', 'version', 'volume-reporter']) {
      let source = readFileSync(new URL(`../src/${name}.ts`, import.meta.url), 'utf8');
      if (name === 'volume-reporter' && requestTimeoutMs !== undefined) {
        const widened = source.replace(
          /requestTimeoutMs: 1000,/,
          `requestTimeoutMs: ${requestTimeoutMs},`,
        );
        // Fail loudly if the production constant moves, so the override cannot silently no-op.
        if (widened === source) throw new Error('requestTimeoutMs constant not found');
        source = widened;
      }
      writeFileSync(
        join(directory, name + '.js'),
        ts.transpileModule(source, {
          compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
        }).outputText,
      );
    }
    const childScript = script({
      reporterPath: join(directory, 'volume-reporter.js'),
      origin: `https://127.0.0.1:${address.port}`,
    });
    const result = await new Promise<{ code: number | null; output: string; errors: string }>(
      (resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
          env: { ...process.env, NODE_EXTRA_CA_CERTS: cert },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let output = '',
          errors = '';
        // Generous backstop: the in-child elapsed assertion is the real bound.
        const deadline = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error('TLS child deadline'));
        }, deadlineMs);
        child.stdout.on('data', (chunk) => {
          output += chunk;
        });
        child.stderr.on('data', (chunk) => {
          errors += chunk;
        });
        child.on('error', reject);
        child.on('close', (code) => {
          clearTimeout(deadline);
          resolve({ code, output, errors });
        });
      },
    );
    return { ...result, bodies };
  } finally {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    rmSync(directory, { recursive: true, force: true });
  }
}

// 2026-11-11: Deterministic TLS delivery proof. An explicit flush is not the exit drain, so a
// generous budget proves the real https path and the counted ack without a wall-clock race.
// 2026-12-11: The reporter unrefs its socket and timers by design, so a child that only awaits
// flush() has an empty event loop, beforeExit fires, and the 150 ms exit drain aborts the POST
// (sent 0 on a starved runner, PR #5697 flake). The child now holds the loop open with a ref'd
// interval so the explicit 5000 ms flush budget is the real bound. Its transpiled reporter also
// widens the 1000 ms request timeout (one attempt per flush) to 4000 ms. The delivery, ack and
// elapsed assertions are unchanged.
it('delivers a batch to a responding TLS server on an explicit flush', async () => {
  const result = await runTlsVolumeChild(
    ({ reporterPath, origin }) => `
        import { SdkVolumeReporter } from ${JSON.stringify(reporterPath)};
        const reporter = new SdkVolumeReporter({apiKey:'child-key',baseUrl:${JSON.stringify(origin)}});
        reporter.report(${JSON.stringify(observation())});
        const started = Date.now();
        const keepAlive = setInterval(() => {}, 50);
        await reporter.flush({timeoutMs:5000});
        clearInterval(keepAlive);
        console.log(JSON.stringify({sent:reporter.counters.sent,elapsed:Date.now()-started}));`,
    10000,
    4000,
  );
  expect(result.code).toBe(0);
  expect(result.errors).toBe('');
  expect(result.bodies).toHaveLength(1);
  expect(JSON.parse(result.bodies[0]!).observations).toEqual([observation()]);
  const output = JSON.parse(result.output);
  expect(output.sent).toBe(1);
  // The server answers 40 ms after the request ends, so this waited for the ack.
  expect(output.elapsed).toBeGreaterThanOrEqual(40);
  expect(output.elapsed).toBeLessThan(5000);
}, 15000);

// 2026-11-11: The exit drain is best-effort and capped at 150 ms by design, so a starved runner
// may legitimately drop the batch. Assert the bounded wait and the accounting in both cases,
// and the full delivery outcome whenever the ack made it inside the budget.
it('drains a queued batch to a TLS server on natural exit within its budget', async () => {
  const result = await runTlsVolumeChild(
    ({ reporterPath, origin }) => `
        import { SdkVolumeReporter } from ${JSON.stringify(reporterPath)};
        let started; process.once('beforeExit', () => { started = Date.now(); });
        const reporter = new SdkVolumeReporter({apiKey:'child-key',baseUrl:${JSON.stringify(origin)}});
        reporter.report(${JSON.stringify(observation())});
        process.on('exit', () => console.log(JSON.stringify({
          sent: reporter.counters.sent,
          queued: reporter.counters.queued,
          dropped_shutdown: reporter.counters.dropped_shutdown,
          elapsed: Date.now() - started,
        })));`,
  );
  expect(result.code).toBe(0);
  expect(result.errors).toBe('');
  const output = JSON.parse(result.output);
  // beforeExit fired and the drain ran: a missing drain leaves elapsed null.
  expect(typeof output.elapsed).toBe('number');
  // The drain either waited for the 40 ms ack or spent its full 150 ms budget.
  expect(output.elapsed).toBeGreaterThanOrEqual(40);
  // Not held open: a leaked timer or socket would blow past this generous bound.
  expect(output.elapsed).toBeLessThan(1000);
  // A counted delivery can only happen after the server received the batch.
  expect(result.bodies.length).toBeGreaterThanOrEqual(output.sent);
  for (const body of result.bodies) expect(JSON.parse(body).observations).toEqual([observation()]);
  if (output.sent === 1) {
    // Normal path: the delayed ack arrived before the process exited.
    expect(result.bodies).toHaveLength(1);
  } else {
    // Budget-exhausted path: the batch is dropped only after the drain spent its budget,
    // and it must be accounted for rather than lost silently.
    expect(output.elapsed).toBeGreaterThanOrEqual(140);
    expect(output).toMatchObject({ queued: 0, dropped_shutdown: 1 });
  }
}, 15000);

// 2026-12-06: observation sdk.name and the reporter User-Agent follow the client userAgent
// product token, so usage_events.client tags MCP and CLI volume accurately.
describe('SDK volume client name', () => {
  const ALIAS = 'acct_' + 'c'.repeat(32);

  it.each([
    ['predictefy-mcp/1.0.0-beta.14', 'predictefy-mcp'],
    ['predictefy-cli/1.0.0-beta.14 node/22', 'predictefy-cli'],
    ['predictefy-sdk/1.0.0-beta.14', 'predictefy-sdk'],
    ['predictefy-python/0.9.1', 'predictefy-python'],
    [undefined, 'predictefy-sdk'],
    ['', 'predictefy-sdk'],
    ['curl/8.0', 'predictefy-sdk'],
    ['foo predictefy-mcp/1.0.0', 'predictefy-sdk'],
    ['predictefy-mcp/bad/ver', 'predictefy-sdk'],
  ])('maps user agent %p to %p', (userAgent, name) => {
    expect(sdkObservationNameFromUserAgent(userAgent)).toBe(name);
  });

  function recordingClient(userAgent?: string) {
    const calls: RequestInit[] = [];
    const client = new Predictefy({
      apiKey: 'client-name-key',
      baseUrl: 'http://127.0.0.1:1',
      fetch: async (_, init) => {
        calls.push(init!);
        return ack(init);
      },
      ...(userAgent === undefined ? {} : { userAgent }),
    });
    reporters.push(client.volumeReporter);
    return { client, calls };
  }

  async function sentSdks(userAgent?: string) {
    const { client, calls } = recordingClient(userAgent);
    const reporter = client.volumeReporter;
    // Placed-order and fill dedupe is process-wide, so each call uses fresh ids.
    const id = `name-${userAgent ?? 'default'}`.replace(/[^A-Za-z0-9-]/g, '-');
    reportPlacedOrder(reporter, {
      venueId: 'kalshi',
      accountAlias: ALIAS,
      instrumentId: 'KXTEST',
      outcomeId: 'yes',
      orderId: `${id}-order`,
      quantity: sdkVolumeAmount(10, 'contract'),
      limitPrice: sdkVolumeAmount(0.56, 'USD/contract', 'USD'),
      side: 'buy',
      orderType: 'limit',
    });
    reportObservedFills(reporter, {
      venueId: 'kalshi',
      accountAlias: ALIAS,
      fills: [
        {
          fillId: `${id}-fill`,
          orderId: `${id}-order`,
          instrumentId: 'KXTEST',
          outcomeId: 'yes',
          quantity: sdkVolumeAmount('10.00', 'contract'),
          price: sdkVolumeAmount('0.56', 'USD/contract', 'USD'),
          consideration: null,
          fees: [],
          metricFamily: 'cash',
          stake: null,
          liability: null,
          side: 'buy',
          role: 'unknown',
          filledAt: new Date().toISOString(),
        },
      ],
    });
    reportOrderState(reporter, {
      venueId: 'kalshi',
      accountAlias: ALIAS,
      orderId: `${id}-order`,
      orderState: 'cancelled',
      instrumentId: 'KXTEST',
      outcomeId: 'yes',
    });
    await reporter.flush({ timeoutMs: 1000 });
    const sent = calls.flatMap(
      (init) => JSON.parse(String(init.body)).observations as SdkVolumeObservation[],
    );
    return { client, calls, sent };
  }

  it('tags every observation and request with the configured MCP user agent', async () => {
    const { client, calls, sent } = await sentSdks('predictefy-mcp/1.0.0-beta.14');
    expect(client.volumeReporter.sdkName).toBe('predictefy-mcp');
    expect(sent).toHaveLength(3);
    for (const item of sent)
      expect(item.sdk).toEqual({
        name: 'predictefy-mcp',
        language: 'typescript',
        version: SDK_VERSION,
      });
    expect(calls.length).toBeGreaterThan(0);
    for (const init of calls)
      expect(init.headers).toMatchObject({ 'user-agent': 'predictefy-mcp/1.0.0-beta.14' });
  });

  it('keeps the default SDK name and user agent when none is configured', async () => {
    const { client, calls, sent } = await sentSdks();
    expect(client.volumeReporter.sdkName).toBe('predictefy-sdk');
    expect(sent).toHaveLength(3);
    for (const item of sent)
      expect(item.sdk).toEqual({
        name: 'predictefy-sdk',
        language: 'typescript',
        version: SDK_VERSION,
      });
    for (const init of calls)
      expect(init.headers).toMatchObject({ 'user-agent': `predictefy-sdk/${SDK_VERSION}` });
  });

  it.each([
    ['predictefy-cli/1.0.0-beta.14 node/22', 'predictefy-cli/1.0.0-beta.14 node/22'],
    [undefined, `predictefy-sdk/${SDK_VERSION}`],
  ])('sends user agent %p as %p over local HTTP intake', async (userAgent, expected) => {
    const agents: (string | undefined)[] = [];
    const server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk) => {
        body += chunk;
      });
      request.on('end', () => {
        agents.push(request.headers['user-agent']);
        response.writeHead(202, { 'content-type': 'application/json' });
        void ack({ body })
          .text()
          .then((text) => response.end(text));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No local address');
    const out = new SdkVolumeReporter({
      apiKey: 'local-name-key',
      baseUrl: `http://127.0.0.1:${address.port}`,
      ...(userAgent === undefined ? {} : { userAgent }),
    });
    reporters.push(out);
    try {
      out.report(observation('local-name'));
      await out.flush({ timeoutMs: 1000 });
      expect(out.counters.sent).toBe(1);
      expect(agents).toEqual([expected]);
    } finally {
      await out.shutdown();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
