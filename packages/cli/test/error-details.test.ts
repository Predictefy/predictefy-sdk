// error-details.test.ts: what a typed error prints when the CLI has no server body to replay.
import { describe, expect, it } from '@jest/globals';
import { PredictefyError } from '@predictefy/sdk';
import { runCli } from '../src/index.js';
import { harness, mockSdk, statusFetch } from './helpers.js';

const API_KEY = 'pk_test_CONFIGUREDKEY123';

function apiError(code: string, status: number, extra: object = {}): PredictefyError {
  return Object.assign(
    new PredictefyError({ status, code, message: 'refused', retryable: false }),
    extra,
  );
}

/** Fail one `--json` call with this error and return the printed text. */
async function printed(error: Error): Promise<string> {
  const { client, top } = mockSdk();
  top.fetchVenueMetrics.mockRejectedValueOnce(error);
  const { deps, stdout, stderr } = harness(client, { env: { PREDICTEFY_API_KEY: API_KEY } });
  expect(await runCli(['venues', 'metrics', '--json'], deps)).toBe(1);
  expect(stderr.join('')).toBe('');
  return stdout.join('');
}

describe('--json error details', () => {
  it.each([
    ['REVISION_CONFLICT', 409, { headRevision: 7 }],
    [
      'STRATEGY_INVALID',
      422,
      { issues: [{ path: 'entry.tokenId', code: 'REQUIRED', message: 'tokenId is required' }] },
    ],
  ])('keeps the details of %s', async (code, status, details) => {
    expect(JSON.parse(await printed(apiError(code, status, { details })))).toEqual({
      success: false,
      error: { code, message: 'refused', retryable: false, details },
    });
  });

  it('keeps the details of an error that is not an SDK error', async () => {
    const error = Object.assign(new Error('local'), { details: { step: 'sign' } });
    expect(JSON.parse(await printed(error)).error).toEqual({
      code: 'CLI_ERROR',
      message: 'local',
      retryable: false,
      details: { step: 'sign' },
    });
  });

  it('redacts credentials at any depth and keeps the safe fields', async () => {
    const details = {
      headRevision: 3,
      tokenId: 'tok-1',
      echo: `sent ${API_KEY}`,
      [`by ${API_KEY}`]: 1,
      'x-api-key': 'hidden-1',
      token: 'hidden-2',
      issues: [
        { path: 'auth', client_secret: 'hidden-3', apiPassphrase: 'hidden-4' },
        { nested: { Authorization: { value: 'hidden-5' }, accessToken: 'hidden-6' } },
        'other key pfy_test_hidden-7',
        'header\nBearer hidden-8-abcdefghijkl',
        'jwt eyJhidden9.eyJhidden9.hidden9',
      ],
    };
    const output = await printed(apiError('STRATEGY_INVALID', 422, { details }));
    expect(output).not.toMatch(/hidden|CONFIGUREDKEY/);
    expect(JSON.parse(output).error.details).toEqual({
      headRevision: 3,
      tokenId: 'tok-1',
      echo: 'sent [redacted]',
      'by [redacted]': 1,
      'x-api-key': '[redacted]',
      token: '[redacted]',
      issues: [
        { path: 'auth', client_secret: '[redacted]', apiPassphrase: '[redacted]' },
        { nested: { Authorization: '[redacted]', accessToken: '[redacted]' } },
        'other key [redacted]',
        'header\n[redacted]',
        'jwt [redacted]',
      ],
    });
  });

  it.each([
    ['the RFC 6750 example', 'Bearer mF_9.B5f-4.1JqM', '[redacted]'],
    ['one character', 'sent bearer x to venue', 'sent [redacted] to venue'],
    ['a quote and a backslash', 'Bearer a"b\\c, next', '[redacted] next'],
    ['a tab before it and a newline after it', 'Bearer\tabc\nnext', '[redacted]\nnext'],
  ])('redacts a short bearer token: %s', async (_name, echo, expected) => {
    const output = await printed(apiError('BAD', 400, { details: { echo, headRevision: 3 } }));
    expect(JSON.parse(output).error.details).toEqual({ echo: expected, headRevision: 3 });
  });

  it.each([
    [
      'api_key query param',
      'https://example.com/?api_key=abc123',
      'https://example.com/?api_key=[redacted]',
      'abc123',
    ],
    [
      'multiple credential query params alongside safe params',
      'https://example.com/v1?tokenId=tok-1&apikey=s1&token=s2&secret=s3&access_token=s4&auth=s5&key=s6&signature=s7&password=s8&limit=25',
      'https://example.com/v1?tokenId=tok-1&apikey=[redacted]&token=[redacted]&secret=[redacted]&access_token=[redacted]&auth=[redacted]&key=[redacted]&signature=[redacted]&password=[redacted]&limit=25',
      's1',
    ],
    [
      'fragment access_token',
      'https://example.com/callback#access_token=fragsecret&state=ok',
      'https://example.com/callback#access_token=[redacted]&state=ok',
      'fragsecret',
    ],
    [
      'userinfo user:secret',
      'https://user:secret@example.com/path',
      'https://[redacted]@example.com/path',
      'secret',
    ],
    [
      'userinfo with apostrophe in password',
      "https://user:don'ttell@example.com/path",
      'https://[redacted]@example.com/path',
      "don'ttell",
    ],
    [
      'userinfo with RFC 3986 sub-delims in password',
      "https://user:p!a$s&s'w(o)r*d+1,2;3=4@example.com/path",
      'https://[redacted]@example.com/path',
      "p!a$s&s'w(o)r*d+1,2;3=4",
    ],
    [
      'userinfo with @ in password and credential query',
      'wss://user:p@ssword@ws.example.com/stream?x-api-key=wskey99',
      'wss://[redacted]@ws.example.com/stream?x-api-key=[redacted]',
      'wskey99',
    ],
    [
      'query-param secrets with apostrophes and pass/pwd variants inside double quotes',
      '"https://example.com/?api_key=don\'ttell&pass=p\'1&pwd=p\'2&limit=5" "https://example.com/?secret=s\'3"',
      '"https://example.com/?api_key=[redacted]&pass=[redacted]&pwd=[redacted]&limit=5" "https://example.com/?secret=[redacted]"',
      "don'ttell",
    ],
    [
      'URL embedded in message text',
      'upstream GET https://user:secret@example.com/?api_key=abc123 failed',
      'upstream GET https://[redacted]@example.com/?api_key=[redacted] failed',
      'abc123',
    ],
  ])('redacts credentials embedded in URLs: %s', async (_name, url, expected, leaked) => {
    const output = await printed(apiError('UPSTREAM', 502, { details: { url } }));
    expect(output).not.toContain(leaked);
    expect(JSON.parse(output).error.details).toEqual({ url: expected });
  });

  it('redacts URL credentials in keys and keeps safe @ paths and query params intact', async () => {
    const details = {
      url: 'https://example.com/users/alice@example.com?tokenId=tok-1&email=bob@example.com',
      'https://user:keypass@example.com/?api_key=abc123': 1,
    };
    const output = await printed(apiError('UPSTREAM', 502, { details }));
    expect(output).not.toMatch(/keypass|abc123/);
    expect(JSON.parse(output).error.details).toEqual({
      url: 'https://example.com/users/alice@example.com?tokenId=tok-1&email=bob@example.com',
      'https://[redacted]@example.com/?api_key=[redacted]': 1,
    });
  });

  const circular: Record<string, unknown> = {};
  circular.self = circular;
  it.each<[string, object]>([
    ['missing', {}],
    ['undefined', { details: undefined }],
    ['null', { details: null }],
    ['a string', { details: 'text' }],
    ['a number', { details: Number.MAX_VALUE }],
    ['an array', { details: [{ headRevision: 1 }] }],
    ['a Date', { details: new Date(0) }],
    ['a Map', { details: new Map([['headRevision', 1]]) }],
    ['circular', { details: circular }],
    ['not serializable', { details: { size: 1n } }],
  ])('omits details that are %s', async (_name, extra) => {
    expect(await printed(apiError('BAD', 400, extra))).toBe(
      '{"success":false,"error":{"code":"BAD","message":"refused","retryable":false}}',
    );
  });
});

describe('doctor hints', () => {
  async function doctor(code: string): Promise<string> {
    const { client, exchange } = mockSdk();
    exchange.fetchMarkets.mockRejectedValueOnce(apiError(code, 402));
    const { deps, stdout } = harness(client, {
      env: { PREDICTEFY_API_KEY: API_KEY },
      fetch: statusFetch,
    });
    expect(await runCli(['doctor'], deps)).toBe(1);
    return stdout.join('');
  }

  it('points PLAN_REQUIRED at a plan upgrade, not at credits', async () => {
    const output = await doctor('PLAN_REQUIRED');
    expect(output).toContain('Hint: upgrade your plan');
    expect(output).not.toContain('credits');
  });

  it('keeps the credits hint for INSUFFICIENT_CREDITS', async () => {
    expect(await doctor('INSUFFICIENT_CREDITS')).toContain('Hint: check key credits/scopes');
  });
});
