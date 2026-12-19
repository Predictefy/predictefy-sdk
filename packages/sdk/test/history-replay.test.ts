// history-replay.test.ts — GET /v1/history/replay through the SDK: query construction for
// every selector, NDJSON decoding (rows + the terminating cursor line), the page walk, and
// the failures that must NEVER look like the end of a window. Zero network: injected fetch.
import { describe, it, expect } from '@jest/globals';
import {
  NetworkError,
  Predictefy,
  PredictefyError,
  ValidationError,
  type HistoryReplayPage,
  type HistoryReplayParams,
  type ReplayTradeRow,
} from '../src/index.js';
import { apiError, fakeFetch, jsonResponse, parseUrl } from './helpers.js';

const KEY = 'pk_test_history_replay';
const READS = 'https://reads.example.test';
const SINCE = '2026-01-01T00:00:00.000Z';
const UNTIL = '2026-01-08T00:00:00.000Z';

function client(fn: typeof fetch): Predictefy {
  return new Predictefy({ apiKey: KEY, baseUrl: READS, fetch: fn });
}

/** One NDJSON page body: rows, the cursor line, then the route's trailing newline. */
function ndjsonPage(rows: unknown[], next: string | null, declaredRows?: number): Response {
  const lines = [...rows, { k: 'cursor', next, rows: declaredRows ?? rows.length }];
  return new Response(`${lines.map((line) => JSON.stringify(line)).join('\n')}\n`, {
    status: 200,
    headers: { 'content-type': 'application/x-ndjson' },
  });
}

/** A raw NDJSON body, for the truncation cases a well-formed page cannot express. */
function ndjsonBody(body: string): Response {
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'application/x-ndjson' },
  });
}

const TOB_ROW = {
  k: 'tob',
  ts: 1767225600123,
  bid: 0.41,
  ask: 0.43,
  bidSize: 120,
  askSize: 80,
  mid: 0.42,
  last: null, // a null is "unknown", never zero — it must survive decoding as null
  mechanism: 'ws-lossless',
};

const TRADE_ROW = {
  k: 'trade',
  ts: 1767225600456,
  tradeId: '0xabc:1',
  price: 0.42,
  size: 25,
  side: 'buy',
  source: 'venue-rest',
  quality: 'ok',
};

describe('historyReplay query construction', () => {
  it('sends the canonical selector, window and kind with Bearer auth on the NDJSON route', async () => {
    const { fn, calls } = fakeFetch(ndjsonPage([TOB_ROW], null));
    await client(fn).historyReplay({
      venue: 'kalshi',
      outcomeId: 'OUTCOME_ID',
      kind: 'tob',
      since: SINCE,
      until: UNTIL,
      limit: 5000,
    });

    const { origin, path, params } = parseUrl(calls[0]!.url);
    expect(origin).toBe(READS);
    expect(path).toBe('/v1/history/replay');
    expect(params.get('venue')).toBe('kalshi');
    expect(params.get('outcomeId')).toBe('OUTCOME_ID');
    expect(params.get('kind')).toBe('tob');
    expect(params.get('since')).toBe(SINCE);
    expect(params.get('until')).toBe(UNTIL);
    expect(params.get('limit')).toBe('5000');
    expect(params.get('cursor')).toBeNull();
    expect(params.get('marketId')).toBeNull();
    expect(calls[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(calls[0]!.headers.accept).toBe('application/x-ndjson');
  });

  it('sends marketId, the candle resolution, and Date / epoch-ms window bounds', async () => {
    const { fn, calls } = fakeFetch(ndjsonPage([], null));
    await client(fn).historyReplay({
      venue: 'myriad',
      outcomeId: 'native-outcome-id',
      marketId: 'ob:56:mkt1',
      kind: 'candles',
      resolution: '1m',
      since: new Date(SINCE),
      until: Date.parse(UNTIL),
    });

    const { params } = parseUrl(calls[0]!.url);
    expect(params.get('marketId')).toBe('ob:56:mkt1');
    expect(params.get('kind')).toBe('candles');
    expect(params.get('resolution')).toBe('1m');
    expect(params.get('since')).toBe(SINCE); // a Date is sent as ISO-8601
    expect(params.get('until')).toBe(String(Date.parse(UNTIL))); // epoch ms rides verbatim
  });

  it('rejects a limit above the server ceiling BEFORE spending a request', async () => {
    const { fn, calls } = fakeFetch();
    await expect(
      client(fn).historyReplay({
        venue: 'kalshi',
        outcomeId: 'OUTCOME_ID',
        kind: 'trades',
        since: SINCE,
        until: UNTIL,
        limit: 20_001,
      }),
    ).rejects.toThrow(ValidationError);
    expect(calls).toHaveLength(0); // never clamped silently, never sent
  });
});

describe('historyReplay page decoding', () => {
  it('returns the rows, the next cursor and the declared row count', async () => {
    const { fn } = fakeFetch(
      ndjsonPage([TRADE_ROW, { ...TRADE_ROW, tradeId: '0xabc:2' }], 'cur-2'),
    );
    const page: HistoryReplayPage<ReplayTradeRow> = await client(fn).historyReplay({
      venue: 'kalshi',
      outcomeId: 'OUTCOME_ID',
      kind: 'trades',
      since: SINCE,
      until: UNTIL,
    });

    expect(page.rows).toEqual([TRADE_ROW, { ...TRADE_ROW, tradeId: '0xabc:2' }]);
    expect(page.rows[0]!.tradeId).toBe('0xabc:1'); // typed as trade rows, no narrowing needed
    expect(page.next).toBe('cur-2');
    expect(page.rowCount).toBe(2);
  });

  it('tolerates blank lines and decodes an empty page as zero rows and a null cursor', async () => {
    const { fn } = fakeFetch(ndjsonBody('\n{"k":"cursor","next":null,"rows":0}\n\n'));
    const page = await client(fn).historyReplay({
      venue: 'kalshi',
      outcomeId: 'OUTCOME_ID',
      kind: 'tob',
      since: SINCE,
      until: UNTIL,
    });

    expect(page.rows).toEqual([]);
    expect(page.next).toBeNull();
    expect(page.rowCount).toBe(0);
  });

  it('refuses a body with no cursor line — a truncated page is not the end of a window', async () => {
    const { fn } = fakeFetch(ndjsonBody(`${JSON.stringify(TOB_ROW)}\n`));
    await expect(
      client(fn).historyReplay({
        venue: 'kalshi',
        outcomeId: 'OUTCOME_ID',
        kind: 'tob',
        since: SINCE,
        until: UNTIL,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });

  it('refuses a footer whose row count disagrees with the rows delivered', async () => {
    const { fn } = fakeFetch(ndjsonPage([TOB_ROW], null, 5));
    await expect(
      client(fn).historyReplay({
        venue: 'kalshi',
        outcomeId: 'OUTCOME_ID',
        kind: 'tob',
        since: SINCE,
        until: UNTIL,
      }),
    ).rejects.toThrow(NetworkError);
  });
});

describe('historyReplayPages', () => {
  it('follows next across pages, repeating the selectors, and stops at a null cursor', async () => {
    const { fn, calls } = fakeFetch(
      ndjsonPage([TRADE_ROW], 'cur-2'),
      ndjsonPage([{ ...TRADE_ROW, tradeId: '0xabc:2' }], null),
    );
    const seen: string[] = [];
    for await (const page of client(fn).historyReplayPages({
      venue: 'kalshi',
      outcomeId: 'OUTCOME_ID',
      marketId: 'mkt-1',
      kind: 'trades',
      since: SINCE,
      until: UNTIL,
    })) {
      for (const row of page.rows) seen.push(row.tradeId);
    }

    expect(seen).toEqual(['0xabc:1', '0xabc:2']);
    expect(calls).toHaveLength(2); // each page requested once; the null cursor ends the walk
    expect(parseUrl(calls[0]!.url).params.get('cursor')).toBeNull();
    expect(parseUrl(calls[1]!.url).params.get('cursor')).toBe('cur-2');
    for (const call of calls) {
      const { params } = parseUrl(call.url);
      expect(params.get('marketId')).toBe('mkt-1'); // the selector rides every cursor page
      expect(params.get('kind')).toBe('trades');
    }
  });

  it('never charges for the same replay cursor again after a cycle', async () => {
    const { fn, calls } = fakeFetch(ndjsonPage([], 'b'), ndjsonPage([], 'a'), ndjsonPage([], null));
    const pages = client(fn).historyReplayPages({
      venue: 'kalshi',
      outcomeId: 'OUTCOME_ID',
      kind: 'tob',
      since: SINCE,
      until: UNTIL,
      cursor: 'a',
    });
    await pages.next();
    await pages.next();
    await expect(pages.next()).rejects.toMatchObject({ code: 'CURSOR_LOOP' });
    expect(calls).toHaveLength(2);
  });

  it('aborts loudly when the server echoes the cursor just used', async () => {
    const { fn } = fakeFetch(ndjsonPage([TOB_ROW], 'cur-2'), ndjsonPage([TOB_ROW], 'cur-2'));
    const walk = async (): Promise<void> => {
      for await (const _page of client(fn).historyReplayPages({
        venue: 'kalshi',
        outcomeId: 'OUTCOME_ID',
        kind: 'tob',
        since: SINCE,
        until: UNTIL,
      })) {
        // drain until the loop guard fires
      }
    };
    await expect(walk()).rejects.toMatchObject({ code: 'CURSOR_LOOP' });
  });
});

describe('historyReplay errors', () => {
  it('maps the 403 plan gate onto a typed error carrying PLAN_REQUIRED', async () => {
    const { fn } = fakeFetch(
      // 2026-10-13 (pricing v5): replay starts at Pro.
      apiError(403, 'PLAN_REQUIRED', 'history replay requires the Pro plan or higher'),
    );
    const failure = client(fn)
      .historyReplay({
        venue: 'kalshi',
        outcomeId: 'OUTCOME_ID',
        kind: 'tob',
        since: SINCE,
        until: UNTIL,
      })
      .catch((err: unknown) => err);

    const err = await failure;
    expect(err).toBeInstanceOf(PredictefyError);
    expect(err).toMatchObject({ status: 403, code: 'PLAN_REQUIRED', retryable: false });
    expect((err as PredictefyError).message).toContain('Pro plan');
  });

  it('maps a 400 envelope onto ValidationError, preserving the server message', async () => {
    const { fn } = fakeFetch(
      apiError(400, 'VALIDATION_ERROR', 'kind=candles requires resolution 1s, 5s, 10s'),
    );
    await expect(
      client(fn).historyReplay({
        venue: 'kalshi',
        outcomeId: 'OUTCOME_ID',
        kind: 'candles',
        since: SINCE,
        until: UNTIL,
      }),
    ).rejects.toThrow(ValidationError);
  });

  it('redacts the API key from EVERY error field, not just the message', async () => {
    const { fn } = fakeFetch(
      jsonResponse(
        {
          success: false,
          error: {
            code: `code_${KEY}`,
            message: `echo ${KEY}`,
            requestId: `req_${KEY}`,
            retryable: false,
          },
        },
        { status: 400 },
      ),
    );
    const err = (await client(fn)
      .historyReplay({
        venue: 'kalshi',
        outcomeId: 'OUTCOME_ID',
        kind: 'tob',
        since: SINCE,
        until: UNTIL,
      })
      .catch((e: unknown) => e)) as PredictefyError;

    // `code` is dropped rather than rewritten: it is the funnel's discriminant.
    expect(err.code).toBe('HTTP_400');
    expect(err.message).toBe('echo [redacted]');
    expect(err.requestId).toBe('req_[redacted]');
    // The replay path shares the funnel, so it must share the hardening: these fields are
    // enumerable and would ship the key to anyone logging the error object whole.
    expect(JSON.stringify(err)).not.toContain(KEY);
  });
});

describe('replay boundaries', () => {
  const base = { venue: 'test', outcomeId: 'id', since: SINCE, until: UNTIL };
  it('rejects impossible windows and oversized cursors before fetching', async () => {
    const { fn, calls } = fakeFetch();
    for (const since of [
      'NaN',
      '2026-02-29',
      '2026-01-01T24:00Z',
      253402300800000,
      new Date(-62135596800001),
      '2026-01-09',
      '2025-01-01',
    ]) {
      await expect(client(fn).historyReplay({ ...base, kind: 'tob', since })).rejects.toThrow(
        ValidationError,
      );
    }
    await expect(
      client(fn).historyReplay({ ...base, kind: 'tob', cursor: 'x'.repeat(4097) }),
    ).rejects.toThrow(ValidationError);
    expect(calls).toHaveLength(0);
  });

  it('rejects invalid rows, surplus rows, bad cursors and data after the footer', async () => {
    for (const response of [
      ndjsonPage([TOB_ROW], null),
      ...[
        { ts: 0.1 },
        { ts: null },
        { ts: 253402300800000 },
        { price: null },
        { size: '2' },
        { tradeId: ' ' },
      ].map((patch) => ndjsonPage([{ ...TRADE_ROW, ...patch }], null)),
      ndjsonBody(
        JSON.stringify(TRADE_ROW).replace('0.42', '1e999') +
          '\n{"k":"cursor","rows":1,"next":null}',
      ),
      ndjsonPage([TRADE_ROW, TRADE_ROW], null),
      ndjsonPage([], ' padded'),
      ndjsonPage([], 'c'.repeat(4097)),
      ndjsonBody('{"k":"cursor","rows":0,"next":null}\n{}'),
    ]) {
      await expect(
        client(fakeFetch(response).fn).historyReplay({ ...base, kind: 'trades', limit: 1 }),
      ).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    }
  });

  it('checks nullable book and candle numbers and the requested grain', async () => {
    const candle = {
      k: 'candle',
      ts: TOB_ROW.ts,
      resolution: '1m',
      open: 0,
      low: 0,
      high: 1,
      close: 1,
      volume: null,
      source: 'official',
      sourceType: 'true-candle',
      quality: 'ok',
      isTrueCandle: true,
    };
    const sdk = client(
      fakeFetch(
        ndjsonPage([{ ...TOB_ROW, bidSize: false }], null),
        ndjsonPage([candle], null),
        ndjsonPage([{ ...candle, high: null }], null),
        ndjsonPage([candle], null),
      ).fn,
    );
    await expect(sdk.historyReplay({ ...base, kind: 'tob' })).rejects.toThrow(NetworkError);
    await expect(sdk.historyReplay({ ...base, kind: 'candles', resolution: '1h' })).rejects.toThrow(
      NetworkError,
    );
    await expect(sdk.historyReplay({ ...base, kind: 'candles', resolution: '1m' })).rejects.toThrow(
      NetworkError,
    );
    await expect(
      sdk.historyReplay({ ...base, kind: 'candles', resolution: '1m' }),
    ).resolves.toMatchObject({ rows: [candle] });
  });

  it('pins selectors and the continuation before handing each page to the caller', async () => {
    const { fn, calls } = fakeFetch(ndjsonPage([TOB_ROW], 'second'), ndjsonPage([TOB_ROW], null));
    const since = new Date(SINCE);
    const request: HistoryReplayParams<'tob'> = { ...base, kind: 'tob', limit: 1, since };
    const pages = client(fn).historyReplayPages(request);
    const first = await pages.next();
    if (first.done) throw new Error('missing first page');
    first.value.next = null;
    request.limit = Infinity;
    since.setTime(NaN);
    expect((await pages.next()).done).toBe(false);
    const { params } = parseUrl(calls[1]!.url);
    expect(params.get('cursor')).toBe('second');
    expect(params.get('since')).toBe(SINCE);
    expect(params.get('limit')).toBe('1');
  });

  it('bounds a walk even when every cursor is unique', async () => {
    let requests = 0;
    const pages = client(async () => ndjsonPage([], String(++requests))).historyReplayPages({
      ...base,
      kind: 'tob',
    });
    for (let i = 0; i < 10000; i++) await pages.next();
    await expect(pages.next()).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    expect(requests).toBe(10000);
  });
});
