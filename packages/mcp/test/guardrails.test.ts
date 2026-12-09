// guardrails.test.ts — the server-side rails every tool call passes through:
// hard limit clamps, the response byte budget (explicit truncation, never silent),
// the per-request timeout, and secret redaction. Pure unit tests, zero network.
import { describe, it, expect, jest } from '@jest/globals';
import {
  MAX_LIST_LIMIT,
  MAX_OHLCV_LIMIT,
  MAX_OFFSET,
  MAX_RESPONSE_BYTES,
  DEFAULT_TIMEOUT_MS,
  clampLimit,
  clampOffset,
  capPayload,
  fetchPageWithinBudget,
  type PageResult,
  withTimeout,
  ToolTimeoutError,
  redactSecret,
} from '../src/guardrails.js';

describe('limit clamps', () => {
  it('exposes the hard caps the brief mandates', () => {
    expect(MAX_LIST_LIMIT).toBe(100);
    expect(MAX_OHLCV_LIMIT).toBe(5000);
    expect(MAX_OFFSET).toBe(10_000);
    expect(MAX_RESPONSE_BYTES).toBe(50_000);
    expect(DEFAULT_TIMEOUT_MS).toBe(15_000);
  });

  it('clamps an over-ask down to the max, regardless of what was requested', () => {
    expect(clampLimit(1_000_000, MAX_LIST_LIMIT, 20)).toBe(100);
    expect(clampLimit(101, MAX_LIST_LIMIT, 20)).toBe(100);
    expect(clampLimit(99_999, MAX_OHLCV_LIMIT, 500)).toBe(5000);
  });

  it('passes sane values through and applies the fallback when omitted', () => {
    expect(clampLimit(7, MAX_LIST_LIMIT, 20)).toBe(7);
    expect(clampLimit(undefined, MAX_LIST_LIMIT, 20)).toBe(20);
  });

  it('floors zero/negative/non-integer asks to at least 1', () => {
    expect(clampLimit(0, MAX_LIST_LIMIT, 20)).toBe(1);
    expect(clampLimit(-5, MAX_LIST_LIMIT, 20)).toBe(1);
    expect(clampLimit(2.9, MAX_LIST_LIMIT, 20)).toBe(2);
  });
});

describe('clampOffset', () => {
  it('preserves undefined so omitted offsets are not forced into query strings', () => {
    expect(clampOffset(undefined)).toBeUndefined();
  });

  it('floors negative, NaN, and non-finite offsets to 0', () => {
    expect(clampOffset(-5)).toBe(0);
    expect(clampOffset(-0)).toBe(0);
    expect(clampOffset(Number.NaN)).toBe(0);
    expect(clampOffset(Number.POSITIVE_INFINITY)).toBe(0);
    expect(clampOffset(Number.NEGATIVE_INFINITY)).toBe(0);
  });

  it('truncates fractional values and keeps valid integers within [0, MAX_OFFSET]', () => {
    expect(clampOffset(0)).toBe(0);
    expect(clampOffset(42.9)).toBe(42);
    expect(clampOffset(10_000)).toBe(10_000);
  });

  it('clamps values above MAX_OFFSET down to 10_000 or an explicit max', () => {
    expect(clampOffset(10_001)).toBe(10_000);
    expect(clampOffset(999_999)).toBe(10_000);
    expect(clampOffset(15_000, 20_000)).toBe(15_000);
    expect(clampOffset(25_000, 20_000)).toBe(20_000);
  });

  it('normalizes negative, zero, fractional, and non-finite custom caps', () => {
    expect(clampOffset(5, -1)).toBe(0);
    expect(clampOffset(5, 0)).toBe(0);
    expect(clampOffset(5, 2.5)).toBe(2);
    expect(clampOffset(5, Number.NaN)).toBe(5);
    expect(clampOffset(20_000, Number.NaN)).toBe(10_000);
    expect(clampOffset(20_000, Number.POSITIVE_INFINITY)).toBe(10_000);
  });
});

describe('capPayload (response byte budget)', () => {
  it('returns the full JSON envelope when it fits the budget', () => {
    const out = capPayload([{ a: 1 }], { meta: { asOf: 'now' } });
    const parsed = JSON.parse(out);
    expect(parsed.data).toEqual([{ a: 1 }]);
    expect(parsed.meta).toEqual({ asOf: 'now' });
    expect(parsed.truncated).toBeUndefined();
  });

  it('slices an oversized array and marks truncated:true explicitly', () => {
    const items = Array.from({ length: 200 }, (_, i) => ({ id: i, pad: 'x'.repeat(1000) }));
    const out = capPayload(items, {}, 50_000);
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(50_000);
    const parsed = JSON.parse(out);
    expect(parsed.truncated).toBe(true);
    expect(parsed.data.length).toBeGreaterThan(0);
    expect(parsed.data.length).toBeLessThan(200);
    expect(parsed.truncatedNote).toContain('200');
    // The kept prefix is intact (no half-serialized items).
    expect(parsed.data[0]).toEqual(items[0]);
  });

  it('truncates an oversized non-array payload to a marked preview, never silently', () => {
    const huge = { blob: 'y'.repeat(120_000) };
    const out = capPayload(huge, {}, 50_000);
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(50_000);
    const parsed = JSON.parse(out);
    expect(parsed.truncated).toBe(true);
    expect(typeof parsed.dataPreview).toBe('string');
  });

  it.each([
    ['中', 30_000],
    ['😀', 20_000],
  ])('keeps the largest complete %s preview within the UTF-8 byte budget', (char, count) => {
    const data = { blob: char.repeat(count) };
    const out = capPayload(data);
    const parsed = JSON.parse(out) as { truncated: boolean; dataPreview: string };

    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
    expect(parsed.truncated).toBe(true);
    expect(/[\uD800-\uDFFF]/u.test(parsed.dataPreview)).toBe(false);
    expect(JSON.stringify(data).startsWith(parsed.dataPreview)).toBe(true);
    const longer = JSON.stringify({ ...parsed, dataPreview: parsed.dataPreview + char });
    expect(Buffer.byteLength(longer, 'utf8')).toBeGreaterThan(MAX_RESPONSE_BYTES);
  });

  it('keeps the truncation note when oversized metadata is dropped but the note fits', () => {
    const budget = 200;
    const out = capPayload({ blob: 'x'.repeat(1000) }, { meta: 'x'.repeat(500) }, budget);

    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(budget);
    expect(JSON.parse(out)).toEqual({
      truncated: true,
      truncatedNote: `payload exceeded the ${budget}-byte response budget; showing a JSON prefix`,
    });
  });

  it.each([0, 1, 2, 17, 18, 122])(
    'fits a %i-byte budget even when an empty preview with metadata is too large',
    (budget) => {
      const out = capPayload({ blob: '中'.repeat(1000) }, { meta: 'x'.repeat(500) }, budget);

      expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(budget);
      if (budget >= 18) expect(JSON.parse(out)).toMatchObject({ truncated: true });
    },
  );
});

describe('withTimeout', () => {
  it('resolves normally when the work finishes in time', async () => {
    await expect(withTimeout(Promise.resolve(42), 1000)).resolves.toBe(42);
  });

  it('rejects with ToolTimeoutError when the work hangs', async () => {
    const hang = new Promise(() => {}); // never settles
    await expect(withTimeout(hang, 25)).rejects.toBeInstanceOf(ToolTimeoutError);
    await expect(withTimeout(hang, 25)).rejects.toThrow('timed out after 25ms');
  });

  it('propagates the inner rejection untouched when it loses to no one', async () => {
    await expect(withTimeout(Promise.reject(new Error('boom')), 1000)).rejects.toThrow('boom');
  });
});

describe('redactSecret', () => {
  it('removes every occurrence of the secret', () => {
    expect(redactSecret('key pk_123 leaked pk_123 twice', 'pk_123')).toBe(
      'key [redacted] leaked [redacted] twice',
    );
  });

  it('is a no-op without a secret configured', () => {
    expect(redactSecret('nothing to hide', undefined)).toBe('nothing to hide');
    expect(redactSecret('nothing to hide', '')).toBe('nothing to hide');
  });
});

// 2026-10-29: the refetch-to-fit helper. A page cut to the byte
// budget is fetched AGAIN at the largest fitting prefix, so the API's own cursor describes
// exactly the rows served and a client that follows it can never skip a row.
describe('fetchPageWithinBudget (page refetch)', () => {
  const serialize = (result: PageResult): string => JSON.stringify(result);

  interface ParsedPage {
    data: unknown[];
    page?: {
      limit?: number;
      nextCursor?: string | null;
      hasMore?: boolean;
      returned?: number;
      resumeOffset?: number;
      restartRequired?: boolean;
      limitReduced?: {
        requested: number;
        served: number;
        reason: string;
        requests: number;
        note: string;
      };
      [key: string]: unknown;
    };
    nextCursor?: string;
    truncated?: boolean;
    truncatedNote?: string;
    cursorWithheld?: string;
    dataPreview?: string;
    [key: string]: unknown;
  }
  const parse = (out: string): ParsedPage => JSON.parse(out) as ParsedPage;
  const bytes = (text: string): number => Buffer.byteLength(text, 'utf8');

  /** `count` rows whose JSON carries about `pad` bytes of padding each. */
  const rowsOf = (count: number, pad: number): Array<{ id: string; pad: string }> =>
    Array.from({ length: count }, (_, index) => ({ id: `r-${index}`, pad: 'x'.repeat(pad) }));

  /** Capture stderr only; stdout must stay clean for the MCP stdio protocol. */
  function captureLogs(): { finish: () => { stderr: string[]; stdout: string[] } } {
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const write = jest
      .spyOn(process.stderr, 'write')
      .mockImplementation((() => true) as unknown as typeof process.stderr.write);
    return {
      finish: () => {
        const stderr = [
          ...[...err.mock.calls, ...warn.mock.calls].map((call) => call.map(String).join(' ')),
          ...write.mock.calls.map((call) => String(call[0])),
        ];
        const stdout = log.mock.calls.map((call) => call.map(String).join(' '));
        err.mockRestore();
        warn.mockRestore();
        log.mockRestore();
        write.mockRestore();
        return { stderr, stdout };
      },
    };
  }

  it('returns a fitting page byte-identically and never refetches', async () => {
    const calls: number[] = [];
    const page: PageResult = {
      page: { offset: 0, limit: 10, total: 3, hasMore: false },
      data: rowsOf(3, 10),
    };
    const out = await fetchPageWithinBudget(
      async (limit) => {
        calls.push(limit);
        return page;
      },
      10,
      serialize,
      8000,
    );
    expect(out).toBe(JSON.stringify(page));
    expect(calls).toEqual([10]);
  });

  it('refetches once at the largest fitting prefix and carries that call cursor', async () => {
    const full = rowsOf(20, 1000);
    const calls: number[] = [];
    const fetchPage = async (limit: number): Promise<PageResult> => {
      calls.push(limit);
      return {
        page: {
          offset: 0,
          limit,
          total: full.length,
          hasMore: limit < full.length,
          nextCursor: `cur:${limit}`,
        },
        nextCursor: `cur:${limit}`,
        data: full.slice(0, limit),
      };
    };

    const out = await fetchPageWithinBudget(fetchPage, 20, serialize, 8000);
    const parsed = parse(out);
    const reduced = parsed.page?.limitReduced;
    expect(reduced).toBeDefined();
    const served = reduced!.served;

    // Exactly one refetch, asked for the largest fitting prefix.
    expect(calls).toEqual([20, served]);
    expect(served).toBeGreaterThan(0);
    expect(served).toBeLessThan(20);
    expect(bytes(out)).toBeLessThanOrEqual(8000);
    // One more row would not fit, so `served` is the MAXIMUM fitting prefix.
    const oneMore = JSON.stringify({ ...parsed, data: [...parsed.data, full[served]!] });
    expect(bytes(oneMore)).toBeGreaterThan(8000);

    // The response describes exactly the rows served, with the REFETCH's own cursor.
    expect(parsed.data).toHaveLength(served);
    expect(parsed.page?.limit).toBe(served);
    expect(parsed.page?.nextCursor).toBe(`cur:${served}`);
    expect(parsed.nextCursor).toBe(`cur:${served}`);
    expect(parsed.truncated).toBe(true);
    expect(parsed.truncatedNote).toBe(`showing ${served} of 20 items (8000-byte response budget)`);
    expect(reduced).toEqual({
      requested: 20,
      served,
      reason: 'response_budget',
      // 2026-10-29: the first fetch plus one refetch.
      requests: 2,
      note: 'page.nextCursor continues after the last row shown',
    });
  });

  it('writes one stderr log line per refetch with requested, served and bytes', async () => {
    const full = rowsOf(20, 1000);
    const calls: number[] = [];
    const capture = captureLogs();
    let out: string | undefined;
    let logs: { stderr: string[]; stdout: string[] } | undefined;
    try {
      out = await fetchPageWithinBudget(
        async (limit) => {
          calls.push(limit);
          return {
            page: {
              offset: 0,
              limit,
              total: full.length,
              hasMore: true,
              nextCursor: `cur:${limit}`,
            },
            nextCursor: `cur:${limit}`,
            data: full.slice(0, limit),
          };
        },
        20,
        serialize,
        8000,
      );
    } finally {
      logs = capture.finish();
    }
    const served = parse(out!).page?.limitReduced?.served ?? 0;
    const lines = logs.stderr.filter(
      (line) => /requested/i.test(line) && /served/i.test(line) && /bytes/i.test(line),
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(new RegExp(`served\\D{0,16}${served}\\b`));
    expect(lines[0]).toMatch(/requested\D{0,16}20\b/);
    expect(lines[0]).toMatch(/bytes\D{0,16}\d+/i);
    // The MCP stdio protocol owns stdout; a log line there would corrupt it.
    expect(logs.stdout.filter((line) => /requested/i.test(line))).toHaveLength(0);
  });

  it('retries at most twice, then withholds the cursor with resumeOffset for offset paging', async () => {
    // Rows grow on every call, so each refetched page still blows the budget.
    const pads = [2000, 3000, 4000];
    const calls: number[] = [];
    const fetchPage = async (limit: number): Promise<PageResult> => {
      calls.push(limit);
      const pad = pads[calls.length - 1] ?? pads[pads.length - 1]!;
      return {
        page: { offset: 0, limit, total: 20, hasMore: true, nextCursor: `cur:${limit}` },
        nextCursor: `cur:${limit}`,
        data: rowsOf(20, pad).slice(0, limit),
      };
    };

    const out = await fetchPageWithinBudget(fetchPage, 20, serialize, 8000);
    const parsed = parse(out);
    // One first fetch plus at most two retries.
    expect(calls).toHaveLength(3);
    expect(bytes(out)).toBeLessThanOrEqual(8000);

    const returned = parsed.page?.returned;
    expect(returned).toBeGreaterThan(0);
    expect(parsed.data).toHaveLength(returned!);
    expect(parsed.page?.nextCursor).toBeNull();
    expect('nextCursor' in parsed).toBe(false);
    expect(parsed.page?.hasMore).toBe(true);
    expect(parsed.page?.resumeOffset).toBe(0 + returned!);
    expect(parsed.page?.restartRequired).toBeUndefined();
    expect(typeof parsed.cursorWithheld).toBe('string');
    expect(parsed.cursorWithheld!.length).toBeGreaterThan(0);
    expect(parsed.truncated).toBe(true);
    expect(parsed.truncatedNote).toBe(
      `showing ${returned} of 20 items (8000-byte response budget)`,
    );
    expect(parsed.page?.limitReduced?.served).toBe(returned);
    // 2026-10-29: limit is the rows served, and the
    // count reports every attempt (first fetch plus two refetches).
    expect(parsed.page?.limit).toBe(returned);
    expect(parsed.page?.limitReduced?.requests).toBe(3);
  });

  it('withholds the cursor with restartRequired when the page has no finite offset', async () => {
    const pads = [2000, 3000, 4000];
    const calls: number[] = [];
    const fetchPage = async (limit: number): Promise<PageResult> => {
      calls.push(limit);
      const pad = pads[calls.length - 1] ?? pads[pads.length - 1]!;
      // A keyset page: no offset, so resumeOffset cannot be computed.
      return {
        page: { limit, total: 20, hasMore: true, nextCursor: `cur:${limit}` },
        nextCursor: `cur:${limit}`,
        data: rowsOf(20, pad).slice(0, limit),
      };
    };

    const out = await fetchPageWithinBudget(fetchPage, 20, serialize, 8000);
    const parsed = parse(out);
    expect(calls).toHaveLength(3);
    expect(parsed.page?.restartRequired).toBe(true);
    expect(parsed.page?.resumeOffset).toBeUndefined();
    expect(parsed.page?.nextCursor).toBeNull();
    expect('nextCursor' in parsed).toBe(false);
    expect(parsed.page?.hasMore).toBe(true);
    expect(parsed.page?.returned).toBe(parsed.data.length);
    // 2026-10-29: a withheld page's limit is the
    // rows served, and every attempt is counted.
    expect(parsed.page?.limit).toBe(parsed.data.length);
    expect(parsed.page?.limitReduced?.requests).toBe(3);
  });

  it("keeps today's marked-preview behavior when even one row does not fit (k = 0)", async () => {
    const calls: number[] = [];
    const out = await fetchPageWithinBudget(
      async (limit) => {
        calls.push(limit);
        return { data: rowsOf(1, 20_000) };
      },
      20,
      serialize,
      8000,
    );
    const parsed = parse(out);
    expect(calls).toEqual([20]);
    expect(parsed.truncated).toBe(true);
    expect(parsed.truncatedNote).toBe(
      'payload exceeded the 8000-byte response budget; showing a JSON prefix',
    );
    expect(typeof parsed.dataPreview).toBe('string');
    expect(parsed.page?.limitReduced).toBeUndefined();
  });
});

it('preserves fixed public wording in full responses and oversize previews', () => {
  const check = {
    matchBand: 'minor',
    differences: ['These markets have different settlement terms.'],
    matchDeductions: [
      { kind: 'other', points: 5, detail: 'These markets have different settlement terms.' },
    ],
  };
  for (const data of [
    { checks: { resolutionEquivalence: check } },
    [{ matchDifferences: check.matchDeductions }],
  ]) {
    for (const budget of [50000, 180]) {
      const text = capPayload(data, {}, budget);
      expect(text).not.toContain('INTERNAL_DETAIL_MARKER_7b9');
      expect(() => JSON.parse(text)).not.toThrow();
    }
  }
});
