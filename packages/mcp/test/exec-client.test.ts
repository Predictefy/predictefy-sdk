// exec-client.test.ts — the MCP → execution-service HTTP seam. Proves the client hits the
// documented /v1/exec/... paths for every verb on its ALLOWLIST (build, submit, cancel, modify,
// refresh, and the venue/order/trade/position/balance reads), path-encodes the venue and
// executionId, carries the Bearer key (so the server can enforce the trade scope) plus the
// supplied Idempotency-Key on lifecycle POSTs, unwraps the success envelope to `data` while
// keeping list pagination, and surfaces error envelopes as ExecHttpError with the server's code
// (never swallowed). Uses fake fetch for unit tests and loopback HTTP for redirects.
import { describe, it, expect, jest } from '@jest/globals';
import { createHttpExecClient, ExecHttpError, validateExecBaseUrl } from '../src/exec-client.js';
import { DEFAULT_TIMEOUT_MS } from '../src/guardrails.js';
import { apiError, fakeFetch, jsonResponse, ok, withRedirectServers } from './helpers.js';

const BASE = 'http://exec.internal:8080';

describe('execution refusals keep their meaning', () => {
  const input = { venue: 'xo', idempotencyKey: 'key-1', body: { executionId: 'ex-1' } };
  const halted = { error: 'TRADING_HALTED', reason: 'maintenance pk_test_halt', since: null };

  it('reports a trading halt by name on build and submit', async () => {
    const { fn } = fakeFetch(
      jsonResponse(halted, { status: 503 }),
      jsonResponse(halted, { status: 503 }),
    );
    const client = createHttpExecClient({ baseUrl: BASE, apiKey: 'pk_test_halt', fetch: fn });
    const refusal = { code: 'TRADING_HALTED', status: 503, reason: 'maintenance [redacted]' };
    await expect(client.build(input)).rejects.toMatchObject({ ...refusal, retryable: true });
    // The halt is checked before the relay, so the submit is not "unconfirmed".
    await expect(client.submit(input)).rejects.toMatchObject({
      ...refusal,
      retryable: false,
      message: 'TRADING_HALTED: trading is halted',
    });
  });

  it('keeps the spend-cap reason and hint and the attributed exchange', async () => {
    const error = {
      code: 'SPEND_CAP_EXCEEDED',
      message: 'order exceeds the per-order notional cap',
      retryable: false,
      exchange: 'xo',
      reason: 'per_order_cap',
      hint: 'sell not recognised as risk-reducing: no position on record',
    };
    const { fn } = fakeFetch(jsonResponse({ success: false, error }, { status: 402 }));
    const client = createHttpExecClient({ baseUrl: BASE, fetch: fn });
    await expect(client.build(input)).rejects.toMatchObject({
      code: error.code,
      exchange: 'xo',
      reason: 'per_order_cap',
      message: `SPEND_CAP_EXCEEDED: ${error.message} (${error.hint})`,
    });
  });

  it.each([{ error: 'OTHER' }, { error: null }, { error: ['TRADING_HALTED'] }])(
    'keeps an unknown refusal %j unconfirmed on submit',
    async (body) => {
      const { fn } = fakeFetch(jsonResponse(body, { status: 503 }));
      const client = createHttpExecClient({ baseUrl: BASE, fetch: fn });
      await expect(client.submit(input)).rejects.toMatchObject({
        code: 'EXEC_INVALID_RESPONSE',
        message: expect.stringContaining('check order status before retrying'),
      });
    },
  );
});

describe('execution response bounds', () => {
  const input = { venue: 'xo', idempotencyKey: 'key-1', body: { executionId: 'ex-1' } };
  const receipt = { executionId: 'ex-1', venue: 'xo', status: 'acked' };

  it('returns a signed Rain receipt with its client broadcast note intact', async () => {
    const data = {
      executionId: 'ex-1',
      venue: 'rain',
      status: 'signed',
      venueRef: '0xabc',
      error: 'signed + verified; broadcast remains client-owned and is not claimed by this server',
    };
    const { fn } = fakeFetch(ok(data));
    const client = createHttpExecClient({ baseUrl: BASE, fetch: fn });
    await expect(client.submit({ ...input, venue: data.venue })).resolves.toEqual(data);
  });

  it.each([
    { status: 'failed', error: 'order rejected at the venue', venueRef: null },
    { status: 'expired', error: 'order expired at the venue', venueRef: 'order-2' },
    {
      status: 'submitted',
      error: 'venue may have accepted the order; confirmation was not observed',
      venueRef: 'order-3',
    },
  ])('preserves the matched $status receipt for reconciliation', async (row) => {
    const { fn, calls } = fakeFetch(ok({ ...receipt, ...row }));
    const client = createHttpExecClient({ baseUrl: BASE, fetch: fn });
    await expect(client.submit(input)).rejects.toMatchObject({
      code: 'EXEC_INVALID_RESPONSE',
      status: 200,
      retryable: false,
      details: { executionId: receipt.executionId, ...row },
      message: expect.stringContaining(row.error),
    });
    expect(calls).toHaveLength(1);
  });

  it.each([{ executionId: 'ex-2' }, { venue: 'rain' }])(
    'withholds details for a receipt with a mismatched identity %p',
    async (change) => {
      const { fn } = fakeFetch(
        ok({ ...receipt, ...change, status: 'failed', error: 'other order' }),
      );
      const client = createHttpExecClient({ baseUrl: BASE, fetch: fn });
      await expect(client.submit(input)).rejects.toMatchObject({
        code: 'EXEC_INVALID_RESPONSE',
        details: undefined,
        message: expect.not.stringContaining('other order'),
      });
    },
  );

  it('redacts the API key and excludes artifacts from reconciliation details', async () => {
    const apiKey = 'pk_test_transport';
    const { fn } = fakeFetch(
      ok({
        ...receipt,
        status: 'submitted',
        error: 'pending ' + apiKey,
        venueRef: apiKey,
        submittedArtifact: { signature: 'private' },
      }),
    );
    const client = createHttpExecClient({ baseUrl: BASE, apiKey, fetch: fn });
    const err = await client.submit(input).catch((error: ExecHttpError) => error);
    expect(err).toBeInstanceOf(ExecHttpError);
    expect(JSON.stringify(err)).not.toMatch(/pk_test_transport|private/);
    expect(String(err)).not.toMatch(/pk_test_transport|private/);
    expect(err).toMatchObject({ details: { error: 'pending [redacted]', venueRef: '[redacted]' } });
  });

  it.each([
    { success: true },
    { success: true, data: null },
    { success: true, data: [] },
    { success: true, data: {} },
    { success: true, data: receipt, error: { code: 'FAILED' } },
    ...[
      { executionId: ' ' },
      { executionId: 'ex-2' },
      { venue: 'pred' },
      { status: 'built' },
      { status: 'failed' },
      { status: 'unknown' },
      { status: 'signed', error: { message: 'malformed' } },
      { status: 'signed', executionId: 'ex-2' },
      { status: 'signed', venue: 'rain' },
      { error: 'unconfirmed' },
    ].map((change) => ({ success: true, data: { ...receipt, ...change } })),
  ])('does not confirm an ambiguous submit %p', async (envelope) => {
    const { fn, calls } = fakeFetch(jsonResponse(envelope));
    const client = createHttpExecClient({ baseUrl: BASE, fetch: fn });
    await expect(client.submit(input)).rejects.toMatchObject({
      code: 'EXEC_INVALID_RESPONSE',
      retryable: false,
      status: 200,
    });
    expect(calls).toHaveLength(1);
  });

  it.each([
    new Error('connection lost'),
    apiError(503, 'UPSTREAM', 'confirmation missing', { retryable: true }),
    jsonResponse({ success: true, data: receipt }, { status: 502 }),
  ])('never advises blind retry after submit failure %#', async (failure) => {
    const { fn, calls } = fakeFetch(failure, ok(receipt));
    const client = createHttpExecClient({ baseUrl: BASE, fetch: fn });
    await expect(client.submit(input)).rejects.toMatchObject({ retryable: false });
    expect(calls).toHaveLength(1);
  });

  it.each([null, {}, { executionId: ' ' }, { executionId: 123 }])(
    'requires a submit executionId before sending %p',
    async (body) => {
      const { fn, calls } = fakeFetch(ok(receipt));
      const client = createHttpExecClient({ baseUrl: BASE, fetch: fn });
      await expect(client.submit({ ...input, body })).rejects.toMatchObject({
        code: 'EXEC_INVALID_REQUEST',
      });
      expect(calls).toHaveLength(0);
    },
  );

  it('redacts echoed authorization from execution errors', async () => {
    const apiKey = 'pk_test_transport';
    const { fn } = fakeFetch(
      apiError(502, 'FAILED', 'invalid Bearer ' + apiKey, { requestId: apiKey }),
    );
    const client = createHttpExecClient({ baseUrl: BASE, apiKey, fetch: fn });
    await expect(client.submit(input)).rejects.toMatchObject({
      message: 'FAILED: invalid Bearer [redacted]',
      requestId: '[redacted]',
    });
  });

  it('keeps the API key out of transport exceptions', async () => {
    const apiKey = 'pk_test_transport';
    const { fn } = fakeFetch(new Error('invalid header Bearer ' + apiKey));
    const client = createHttpExecClient({ baseUrl: BASE, apiKey, fetch: fn });
    await expect(client.submit(input)).rejects.not.toThrow(apiKey);
  });

  it('bounds streamed bytes even without a length header', async () => {
    const { fn } = fakeFetch(ok({ ...receipt, padding: 'x'.repeat(1024 * 1024) }));
    const client = createHttpExecClient({ baseUrl: BASE, fetch: fn });
    await expect(client.submit(input).then(() => 'accepted')).rejects.toMatchObject({
      code: 'EXEC_INVALID_RESPONSE',
      retryable: false,
    });
  });

  it.each(['headers', 'body'])('aborts a stalled submit during %s', async (phase) => {
    jest.useFakeTimers();
    try {
      const cancel = jest.fn<() => void>();
      const { fn, calls } = fakeFetch(
        phase === 'headers' ? 'hang' : new Response(new ReadableStream({ cancel })),
      );
      const client = createHttpExecClient({ baseUrl: BASE, fetch: fn });
      const result = client.submit(input).catch((err: unknown) => err);
      await jest.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS);
      expect(calls[0]?.signal?.aborted).toBe(true);
      expect(await result).toMatchObject({ retryable: false });
      expect(calls).toHaveLength(1);
      if (phase === 'body') expect(cancel).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it.each(['?key=test', '#fragment', '?', '#'])(
    'rejects base URL suffix %p that hides the order path',
    (suffix) => {
      expect(() => validateExecBaseUrl(BASE + suffix)).toThrow(/MCP_EXEC_BASE_URL/);
    },
  );

  it('rejects credentials embedded in an execution URL', () => {
    expect(() => validateExecBaseUrl('https://user:pass@exec.internal')).toThrow(
      /MCP_EXEC_BASE_URL/,
    );
  });

  it('does not echo malformed URL credentials', () => {
    expect(() => validateExecBaseUrl('invalid?token=test-only')).not.toThrow(/test-only/);
  });
});

describe('createHttpExecClient credentialed transport', () => {
  it('rejects a 302 without contacting the target or exposing the bearer key', async () => {
    const apiKey = 'pk_test_exec_redirect';
    await withRedirectServers(async (baseUrl, requests) => {
      const client = createHttpExecClient({
        baseUrl,
        allowedHosts: new Set(['127.0.0.1']),
        apiKey,
        fetch: globalThis.fetch,
      });
      const result = client.build({
        venue: 'polymarket',
        idempotencyKey: 'idem-redirect',
        body: {},
      });
      await expect(result).rejects.toBeInstanceOf(ExecHttpError);
      await expect(result).rejects.toMatchObject({
        code: 'EXEC_NETWORK',
        status: 0,
        message: expect.stringMatching(/^EXEC_NETWORK: execution request failed:/),
      });
      await expect(result).rejects.not.toMatchObject({
        message: expect.stringContaining(apiKey),
      });
      expect(requests).toEqual({
        originHits: 1,
        originAuthorization: `Bearer ${apiKey}`,
        targetHits: 0,
        targetAuthorizationHits: 0,
      });
    });
  });

  it('cancels an unread error body when JSON reading fails', async () => {
    const cancel = jest.fn<() => Promise<void>>().mockRejectedValue(new Error('cancel failed'));
    const response = new Response(new ReadableStream({ cancel }), { status: 502 });
    const reader = response.body!.getReader();
    jest.spyOn(reader, 'read').mockRejectedValue(new Error('read failed'));
    jest.spyOn(response.body!, 'getReader').mockReturnValue(reader);
    const { fn } = fakeFetch(response);
    const client = createHttpExecClient({ baseUrl: BASE, fetch: fn });

    await expect(client.listVenues()).rejects.toMatchObject({
      code: 'EXEC_INVALID_RESPONSE',
      status: 502,
    });
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});

describe('validateExecBaseUrl — fail-closed credential-target guard', () => {
  it('accepts a normal internal http(s) URL (isolated exec service, plain http ok)', () => {
    expect(validateExecBaseUrl('http://exec.railway.internal:8080')).toBe(
      'http://exec.railway.internal:8080',
    );
    expect(validateExecBaseUrl('https://exec.predictefy.com')).toBe('https://exec.predictefy.com');
    // Private/loopback hosts are NOT blanket-rejected (the exec service is internal).
    expect(validateExecBaseUrl('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080');
    expect(validateExecBaseUrl('http://10.0.0.5:8080')).toBe('http://10.0.0.5:8080');
  });

  it('rejects a malformed URL', () => {
    expect(() => validateExecBaseUrl('not a url')).toThrow(/not a valid URL/);
  });

  it('rejects a non-http(s) protocol', () => {
    expect(() => validateExecBaseUrl('ftp://exec.internal')).toThrow(/http\(s\)/);
    expect(() => validateExecBaseUrl('file:///etc/passwd')).toThrow(/http\(s\)/);
  });

  it('rejects the cloud-metadata endpoint 169.254.169.254', () => {
    expect(() => validateExecBaseUrl('http://169.254.169.254/latest/meta-data')).toThrow(
      /link-local \/ cloud-metadata/,
    );
  });

  it('rejects the whole 169.254.0.0/16 link-local range, not just the metadata IP', () => {
    expect(() => validateExecBaseUrl('http://169.254.10.20:8080')).toThrow(/link-local/);
  });

  it('rejects the IPv6-mapped metadata address in dotted-tail and hex-group forms', () => {
    // Node canonicalizes both of these to hostname [::ffff:a9fe:a9fe].
    expect(() => validateExecBaseUrl('http://[::ffff:169.254.169.254]/')).toThrow(/link-local/);
    expect(() => validateExecBaseUrl('http://[::ffff:a9fe:a9fe]/')).toThrow(/link-local/);
    expect(() => validateExecBaseUrl('http://[::FFFF:A9FE:A9FE]/')).toThrow(/link-local/); // uppercase
  });

  it('keeps accepting a non-link-local IPv6-mapped IPv4 host', () => {
    // ::ffff:10.0.0.5 (canonicalized to [::ffff:a00:5]) is a private host, not link-local.
    expect(validateExecBaseUrl('http://[::ffff:10.0.0.5]:8080')).toBe(
      'http://[::ffff:10.0.0.5]:8080',
    );
  });

  it('enforces MCP_EXEC_ALLOWED_HOSTS when set (host must be on the allowlist)', () => {
    const allow = new Set(['exec.internal']);
    expect(validateExecBaseUrl('http://exec.internal:8080', allow)).toBe(
      'http://exec.internal:8080',
    );
    expect(() => validateExecBaseUrl('http://evil.example.com', allow)).toThrow(
      /not in MCP_EXEC_ALLOWED_HOSTS/,
    );
  });

  it('rejects the GCP metadata hostnames, with or without a trailing dot', () => {
    for (const url of [
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://metadata.google.internal./computeMetadata/v1/',
      'http://METADATA.GOOGLE.INTERNAL/',
      'http://metadata/computeMetadata/v1/',
      'http://metadata./',
    ]) {
      expect(() => validateExecBaseUrl(url)).toThrow(/cloud-metadata/);
    }
  });

  it('rejects the AWS IMDS IPv6 metadata address fd00:ec2::254', () => {
    expect(() => validateExecBaseUrl('http://[fd00:ec2::254]/latest/meta-data')).toThrow(
      /link-local \/ cloud-metadata/,
    );
    // A zero-padded spelling canonicalizes to the same address.
    expect(() => validateExecBaseUrl('http://[fd00:0ec2:0:0:0:0:0:254]/')).toThrow(
      /cloud-metadata/,
    );
  });

  it('rejects the IPv6 link-local range fe80::/10 but keeps other IPv6 hosts', () => {
    expect(() => validateExecBaseUrl('http://[fe80::1]/')).toThrow(/link-local/);
    expect(() => validateExecBaseUrl('http://[FEBF::abcd]:8080/')).toThrow(/link-local/);
    // fec0:: is just past the /10 boundary, and fd00:ec2::253 is not the IMDS address.
    expect(validateExecBaseUrl('http://[fec0::1]/')).toBe('http://[fec0::1]/');
    expect(validateExecBaseUrl('http://[fd00:ec2::253]/')).toBe('http://[fd00:ec2::253]/');
  });

  it('matches MCP_EXEC_ALLOWED_HOSTS against bracketed and bare IPv6, case-insensitively', () => {
    expect(validateExecBaseUrl('http://[::1]:8080', new Set(['::1']))).toBe('http://[::1]:8080');
    expect(validateExecBaseUrl('http://[::1]:8080', new Set(['[::1]']))).toBe('http://[::1]:8080');
    expect(validateExecBaseUrl('http://exec.internal:8080', new Set(['Exec.Internal']))).toBe(
      'http://exec.internal:8080',
    );
    expect(() => validateExecBaseUrl('http://[::2]:8080', new Set(['::1']))).toThrow(
      /not in MCP_EXEC_ALLOWED_HOSTS/,
    );
  });
});

describe('createHttpExecClient — construction fail-closed', () => {
  it('throws when the base URL is the cloud-metadata endpoint', () => {
    const { fn } = fakeFetch();
    expect(() => createHttpExecClient({ baseUrl: 'http://169.254.169.254', fetch: fn })).toThrow(
      /link-local \/ cloud-metadata/,
    );
  });

  it('throws when the base URL is malformed', () => {
    const { fn } = fakeFetch();
    expect(() => createHttpExecClient({ baseUrl: 'nope', fetch: fn })).toThrow(/not a valid URL/);
  });
});

describe('createHttpExecClient — build', () => {
  it('POSTs to /v1/exec/:venue/orders/build with Bearer + Idempotency-Key and unwraps data', async () => {
    const { fn, calls } = fakeFetch(
      jsonResponse({ success: true, data: { executionId: 'ex-1', status: 'built', unsigned: {} } }),
    );
    const exec = createHttpExecClient({ baseUrl: BASE, apiKey: 'pk_exec', fetch: fn });
    const data = (await exec.build({
      venue: 'polymarket',
      idempotencyKey: 'idem-1',
      body: { buildResult: { order: {} } },
    })) as { executionId: string };

    expect(data.executionId).toBe('ex-1');
    const call = calls[0]!;
    expect(call.url).toBe(`${BASE}/v1/exec/polymarket/orders/build`);
    expect(call.method).toBe('POST');
    expect(call.headers.authorization).toBe('Bearer pk_exec');
    expect(call.headers['idempotency-key']).toBe('idem-1');
    expect(JSON.parse(call.body!)).toEqual({ buildResult: { order: {} } });
  });
});

describe('createHttpExecClient — submit', () => {
  it('POSTs to /v1/exec/:venue/orders/submit with the signed artifact body', async () => {
    const { fn, calls } = fakeFetch(
      jsonResponse({
        success: true,
        data: { executionId: 'ex-1', venue: 'polymarket', status: 'submitted', fills: [] },
      }),
    );
    const exec = createHttpExecClient({ baseUrl: BASE, apiKey: 'pk_exec', fetch: fn });
    await exec.submit({
      venue: 'polymarket',
      idempotencyKey: 'idem-2',
      body: { executionId: 'ex-1', signature: '0xsig', owner: '0xabc' },
    });
    const call = calls[0]!;
    expect(call.url).toBe(`${BASE}/v1/exec/polymarket/orders/submit`);
    expect(call.headers['idempotency-key']).toBe('idem-2');
    expect(JSON.parse(call.body!)).toEqual({
      executionId: 'ex-1',
      signature: '0xsig',
      owner: '0xabc',
    });
  });
});

describe('createHttpExecClient — error surfacing', () => {
  it('maps an error envelope to ExecHttpError with the server code + message', async () => {
    const { fn } = fakeFetch(
      jsonResponse(
        {
          success: false,
          error: {
            code: 'SPEND_CAP_EXCEEDED',
            message: 'order exceeds a configured spend cap',
            retryable: false,
            requestId: 'execution-request-id',
          },
        },
        { status: 402 },
      ),
    );
    const exec = createHttpExecClient({ baseUrl: BASE, apiKey: 'pk_exec', fetch: fn });
    await expect(
      exec.build({ venue: 'polymarket', idempotencyKey: 'k', body: {} }),
    ).rejects.toMatchObject({
      name: 'ExecHttpError',
      code: 'SPEND_CAP_EXCEEDED',
      status: 402,
      requestId: 'execution-request-id',
    });
  });

  it("wraps a transport failure as ExecHttpError (retryable) — doesn't leak", async () => {
    const { fn } = fakeFetch(new Error('ECONNREFUSED'));
    const exec = createHttpExecClient({ baseUrl: BASE, apiKey: 'pk_exec', fetch: fn });
    const err = await exec.listVenues().catch((e) => e);
    expect(err).toBeInstanceOf(ExecHttpError);
    expect((err as ExecHttpError).code).toBe('EXEC_NETWORK');
    expect((err as ExecHttpError).retryable).toBe(true);
  });

  it('rejects a 2xx without our envelope (proxy page / truncated body)', async () => {
    const { fn } = fakeFetch(jsonResponse({ nope: true }));
    const exec = createHttpExecClient({ baseUrl: BASE, apiKey: 'pk_exec', fetch: fn });
    await expect(
      exec.build({ venue: 'polymarket', idempotencyKey: 'k', body: {} }),
    ).rejects.toMatchObject({ code: 'EXEC_INVALID_RESPONSE' });
  });

  it('omits the Authorization header when no API key is set', async () => {
    const { fn, calls } = fakeFetch(jsonResponse({ success: true, data: {} }));
    const exec = createHttpExecClient({ baseUrl: BASE, fetch: fn });
    await exec.build({ venue: 'kalshi', idempotencyKey: 'k', body: {} });
    expect(calls[0]!.headers.authorization).toBeUndefined();
  });
});

describe('createHttpExecClient — the lifecycle allowlist', () => {
  it.each<['cancel' | 'modify' | 'refresh', string]>([
    ['cancel', '/v1/exec/polymarket/orders/ex%2F1/cancel'],
    ['modify', '/v1/exec/polymarket/orders/ex%2F1/modify'],
    ['refresh', '/v1/exec/polymarket/orders/ex%2F1/refresh'],
  ])(
    '%s POSTs to %s with the idempotency key, and PATH-ENCODES the executionId',
    async (verb, path) => {
      const { fn, calls } = fakeFetch(
        jsonResponse({ success: true, data: { executionId: 'ex/1' } }),
      );
      const client = createHttpExecClient({ baseUrl: BASE, apiKey: 'pk_exec', fetch: fn });
      await client[verb]({
        venue: 'polymarket',
        executionId: 'ex/1',
        idempotencyKey: 'idem-life',
        body: { note: 'x' },
      });
      const call = calls[0]!;
      expect(call.url).toBe(`${BASE}${path}`);
      expect(call.method).toBe('POST');
      expect(call.headers.authorization).toBe('Bearer pk_exec');
      expect(call.headers['idempotency-key']).toBe('idem-life');
      expect(JSON.parse(call.body!)).toEqual({ note: 'x' });
    },
  );

  it('listVenues GETs /v1/exec/venues with no body and no idempotency key', async () => {
    const { fn, calls } = fakeFetch(
      jsonResponse({ success: true, data: [{ venue: 'polymarket' }] }),
    );
    const client = createHttpExecClient({ baseUrl: BASE, apiKey: 'pk_exec', fetch: fn });
    const data = (await client.listVenues()) as Array<{ venue: string }>;
    expect(data[0]!.venue).toBe('polymarket');
    const call = calls[0]!;
    expect(call.url).toBe(`${BASE}/v1/exec/venues`);
    expect(call.method).toBe('GET');
    expect(call.body).toBeUndefined();
    expect(call.headers['idempotency-key']).toBeUndefined();
  });

  it('getOrder GETs one execution by path-encoded id', async () => {
    const { fn, calls } = fakeFetch(jsonResponse({ success: true, data: { executionId: 'ex/1' } }));
    const client = createHttpExecClient({ baseUrl: BASE, fetch: fn });
    await client.getOrder({ venue: 'polymarket', executionId: 'ex/1' });
    expect(calls[0]!.url).toBe(`${BASE}/v1/exec/polymarket/orders/ex%2F1`);
    expect(calls[0]!.method).toBe('GET');
  });

  it('listOrders GETs with status/cursor/limit and keeps the pagination envelope', async () => {
    const { fn, calls } = fakeFetch(
      jsonResponse({ success: true, data: [{ executionId: 'ex-1' }], nextCursor: 'next:o' }),
    );
    const client = createHttpExecClient({ baseUrl: BASE, fetch: fn });
    const page = await client.listOrders({
      venue: 'polymarket',
      status: 'closed',
      cursor: 'c1',
      limit: 25,
    });
    expect(page.nextCursor).toBe('next:o');
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe('/v1/exec/polymarket/orders');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      status: 'closed',
      cursor: 'c1',
      limit: '25',
    });
  });

  it('omits absent query params rather than sending the string "undefined"', async () => {
    const { fn, calls } = fakeFetch(jsonResponse({ success: true, data: [] }));
    const client = createHttpExecClient({ baseUrl: BASE, fetch: fn });
    await client.listTrades({ venue: 'polymarket' });
    expect(calls[0]!.url).toBe(`${BASE}/v1/exec/polymarket/trades`);
  });

  it.each<['listPositions' | 'getBalance', string]>([
    ['listPositions', '/v1/exec/polymarket/positions'],
    ['getBalance', '/v1/exec/polymarket/balance'],
  ])('%s GETs %s', async (verb, path) => {
    const { fn, calls } = fakeFetch(jsonResponse({ success: true, data: [] }));
    const client = createHttpExecClient({ baseUrl: BASE, fetch: fn });
    await client[verb]({ venue: 'polymarket' });
    expect(calls[0]!.url).toBe(`${BASE}${path}`);
    expect(calls[0]!.method).toBe('GET');
  });

  it.each(['listPositions', 'getBalance'] as const)(
    '%s sends transient credentials in POST bodies, including an empty object, and otherwise uses GET',
    async (verb) => {
      const { fn, calls } = fakeFetch(
        ...Array.from({ length: 3 }, () => jsonResponse({ success: true, data: [] })),
      );
      const client = createHttpExecClient({ baseUrl: BASE, apiKey: 'pk_exec', fetch: fn });
      const credentials = Object.freeze({
        owner: '0xowner',
        signer: '0xsigner',
        accessToken: 'caller-jwt',
        ...(verb === 'getBalance' ? { marketId: 'child', parentMarketId: 'parent' } : {}),
      });
      await client[verb]({ venue: 'pred', credentials });
      await client[verb]({ venue: 'pred', credentials: {} });
      await client[verb]({ venue: 'pred' });
      const path = verb === 'listPositions' ? 'positions' : 'balance';
      expect(calls.map((call) => call.url)).toEqual(Array(3).fill(`${BASE}/v1/exec/pred/${path}`));
      expect(calls.map((call) => call.method)).toEqual(['POST', 'POST', 'GET']);
      expect(calls.map((call) => call.headers['idempotency-key'])).toEqual([
        undefined,
        undefined,
        undefined,
      ]);
      expect(calls[0]!.headers.authorization).toBe('Bearer pk_exec');
      expect(JSON.parse(calls[0]!.body!)).toEqual(credentials);
      expect(JSON.parse(calls[1]!.body!)).toEqual({});
      expect(calls[2]!.body).toBeUndefined();
    },
  );

  it('surfaces the server error code on a lifecycle GET, never a generic failure', async () => {
    // Two queued refusals: one assertion per call (the fake shifts a response per request).
    const refusal = () =>
      jsonResponse(
        { success: false, error: { code: 'NOT_SUPPORTED', message: 'no balance access' } },
        { status: 501 },
      );
    const { fn } = fakeFetch(refusal(), refusal());
    const client = createHttpExecClient({ baseUrl: BASE, fetch: fn });
    await expect(client.getBalance({ venue: 'pascal' })).rejects.toThrow(ExecHttpError);
    await expect(client.getBalance({ venue: 'pascal' })).rejects.toThrow(/NOT_SUPPORTED/);
  });
});
