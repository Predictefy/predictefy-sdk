// venue-secret-args.test.ts: Coms #35 MCP-07. A tool argument is visible to the model, the host
// transcript and its telemetry, so a venue secret must never be one. Venue credentials come only
// from the MCP server's own configuration, and no output may repeat them.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from '@jest/globals';
import { createRemoteRequestHandler } from '../src/remote-http.js';
import { formatToolError } from '../src/screening-semantics.js';
import { createMcpServer, optionsFromEnv } from '../src/server.js';
import { isCredentialField, secretRedactor } from '../src/venue-credentials.js';
import { apiError, callTool, connect, ok, type Rig } from './helpers.js';

const LEAK = 'LEAKED-venue-secret-value';
const PEM = `-----BEGIN RSA ${'PRIVATE KEY'}-----\n${LEAK}\n-----END RSA ${'PRIVATE KEY'}-----`;
const ENV = {
  MCP_ENABLE_TRADE: 'true',
  PREDICTEFY_VENUE_CRED_POLYMARKET_API_KEY: 'env-poly-key',
  PREDICTEFY_VENUE_CRED_POLYMARKET_API_SECRET: 'env-poly-secret',
  PREDICTEFY_VENUE_CRED_PRED_ACCESS_TOKEN: 'env-pred-token',
};
const POLY_CREDS = { apiKey: 'env-poly-key', apiSecret: 'env-poly-secret' };
const execution = { venue: 'polymarket', executionId: 'ex-1', idempotencyKey: 'k' };
const submit = { ...execution, signature: '0xsig', confirm: true };
const receipt = { venue: 'polymarket', executionId: 'ex-1', status: 'submitted', error: null };

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

const boot = async (queue: Parameters<typeof connect>[0] = [], env: NodeJS.ProcessEnv = ENV) =>
  (rig = await connect(queue, optionsFromEnv(env)));
const sentBody = (index = 0) => JSON.parse(rig!.calls[index]!.body!) as Record<string, unknown>;

/** Refused locally: nothing left the process and the value is not repeated. */
async function expectRefused(name: string, args: Record<string, unknown>): Promise<string> {
  await boot([ok(receipt)]);
  const { text, isError } = await callTool(rig!.client, name, args);
  expect(isError).toBe(true);
  expect(text).not.toContain(LEAK);
  expect(rig!.calls).toHaveLength(0);
  return text;
}

/** Every property name declared anywhere in a JSON schema. */
function propertyNames(schema: unknown): string[] {
  if (!schema || typeof schema !== 'object') return [];
  const { properties } = schema as { properties?: object };
  return [
    ...(properties ? Object.keys(properties) : []),
    ...Object.values(schema).flatMap(propertyNames),
  ];
}

describe('no tool accepts a venue secret', () => {
  it('declares no credential argument on any tool of the fully enabled server', async () => {
    await boot();
    const { tools } = await rig!.client.listTools();
    const offending = tools.flatMap((tool) =>
      propertyNames(tool.inputSchema)
        .filter(isCredentialField)
        .map((field) => `${tool.name}.${field}`),
    );
    expect(tools.length).toBeGreaterThan(60);
    expect(offending).toEqual([]);
  });

  it.each<[string, Record<string, unknown>]>([
    ['exec_submit', submit],
    ['exec_refresh', execution],
    ['exec_orders', { venue: 'pred', kind: 'balance', owner: '0xowner' }],
  ])('%s refuses secrets and points at the server env', async (name, args) => {
    for (const extra of [
      { credentials: { apiKey: LEAK, apiSecret: LEAK, apiPassphrase: LEAK } },
      { credentials: {} },
      { privateKey: LEAK },
      { apiSecret: LEAK },
    ]) {
      const text = await expectRefused(name, { ...args, ...extra });
      expect(text).toContain('PREDICTEFY_VENUE_CRED_<VENUE>_<FIELD>');
      await rig!.close();
    }
  });

  it.each<[string, Record<string, unknown>]>([
    ['exec_prepare', { venue: 'polymarket', idempotencyKey: 'k' }],
    ['exec_modify', execution],
    ['exec_cancel', execution],
  ])('%s refuses a secret hidden in the free-form order', async (name, args) => {
    for (const order of [
      { apiKey: LEAK },
      { privateKeyPem: LEAK },
      { nested: [null, { 'POLY-PASSPHRASE': LEAK }] },
      { headers: { Authorization: `Bearer ${LEAK}` } },
      { credentials: { value: LEAK } },
      { note: PEM },
    ]) {
      const text = await expectRefused(name, { ...args, order });
      expect(text).toContain('PREDICTEFY_VENUE_CRED_<VENUE>_<FIELD>');
      await rig!.close();
    }
  });

  it('refuses a secret hidden in the signed action', async () => {
    await expectRefused('exec_submit', { ...submit, action: { type: 'order', secretKey: LEAK } });
  });

  // A header list names the credential in a value, so a check of object keys alone misses it.
  it.each<[string, unknown]>([
    ['name/value objects', [{ name: 'Authorization', value: `Bearer ${LEAK}` }]],
    ['key/value objects', [{ key: 'X-API-Key', value: LEAK }]],
    ['header/value objects', [{ header: 'POLY_PASSPHRASE', value: LEAK }]],
    ['upper-case labels and names', [{ Name: 'AUTHORIZATION', Value: LEAK }]],
    ['padded lower-case names', [{ name: ' authorization: ', value: LEAK }]],
    [
      'a later object',
      [{ name: 'Accept', value: '*/*' }, null, { name: 'x-api-key', value: LEAK }],
    ],
    ['tuples', [['Authorization', `Bearer ${LEAK}`]]],
    [
      'lower-case tuples',
      [
        ['accept', '*/*'],
        ['x-api-key', LEAK],
      ],
    ],
    ['tuples with a list value', [['AUTHORIZATION', [LEAK]]]],
    ['one bare tuple', ['Authorization', LEAK]],
    ['a flat name, value list', ['Accept', '*/*', 'Authorization', LEAK]],
    ['header strings', [`Authorization: Bearer ${LEAK}`]],
    ['a later header string', ['Accept: */*', `x-api-key:${LEAK}`]],
    ['one header string', `X-API-Key: ${LEAK}`],
    ['a header block', `Accept:\r\nAuthorization : Bearer ${LEAK}`],
  ])('refuses credential headers written as %s', async (_label, headers) => {
    const prepare = { venue: 'polymarket', idempotencyKey: 'k' };
    for (const [name, args] of [
      ['exec_prepare', { ...prepare, order: { headers } }],
      ['exec_prepare', { ...prepare, order: { buildResult: [{ request: { headers } }] } }],
      ['exec_modify', { ...execution, order: { headers } }],
      ['exec_cancel', { ...execution, order: { headers } }],
      ['exec_submit', { ...submit, action: { headers } }],
    ] as const) {
      const text = await expectRefused(name, args);
      expect(text).toContain('PREDICTEFY_VENUE_CRED_<VENUE>_<FIELD>');
      await rig!.close();
    }
  });

  it('recognizes credential names in any spelling and leaves order fields alone', () => {
    for (const name of [
      ...['apiKey', 'api_key', 'x-api-key', 'apiKeyId', 'userApiKey', 'apikey', 'keyId'],
      ...['apiSecret', 'secretKey', 'clientSecret', 'clientId', 'oauthClientPair', 'accessKey'],
      ...['apiPassphrase', 'passphrase', 'password', 'mnemonic', 'seedPhrase', 'signingKey'],
      ...['privateKey', 'PRIVATE_KEY', 'privateKeyPem', 'authToken', 'callerAccessToken'],
      ...['accessToken', 'refreshToken', 'sessionToken', 'Authorization', 'credentials'],
    ]) {
      expect([name, isCredentialField(name)]).toEqual([name, true]);
    }
    for (const name of [
      ...['', 'price', 'tokenId', 'token', 'collateralToken', 'signature', 'signer', 'owner'],
      ...['clientOrderId', 'idempotencyKey', 'marketId', 'nonce', 'salt', 'cloid', 'key'],
    ]) {
      expect([name, isCredentialField(name)]).toEqual([name, false]);
    }
  });

  it('still forwards an ordinary nested order', async () => {
    const order = {
      price: '0.5',
      size: '2',
      buildResult: { message: { tokenId: '9', signer: 'a' } },
    };
    await boot([ok({ executionId: 'ex-1' })]);
    const args = { venue: 'polymarket', idempotencyKey: 'k', order };
    expect((await callTool(rig!.client, 'exec_prepare', args)).isError).toBe(false);
    expect(sentBody()).toEqual(order);
  });

  it('still forwards pairs that hold no credential', async () => {
    const order = {
      headers: [{ name: 'Accept', value: '*/*' }, ['Content-Type', 'application/json']],
      types: {
        Order: [
          { name: 'salt', type: 'uint256' },
          { name: 'keyId', type: 'bytes32' },
        ],
      },
      outcome: { name: 'Will the secret file be released?', value: '0.5' },
      levels: [['0.5', '2'], [], [null, 'x'], ['secret']],
      lines: ['Accept: */*', 'Authorization:', 'Secret ballot: yes', 'https://a.test/secret:1'],
    };
    await boot([ok({ executionId: 'ex-1' })]);
    const args = { venue: 'polymarket', idempotencyKey: 'k', order };
    expect((await callTool(rig!.client, 'exec_prepare', args)).isError).toBe(false);
    expect(sentBody()).toEqual(order);
  });
});

describe('venue credentials come from the server configuration', () => {
  it('needs the trade opt-in but no local signing key', () => {
    const { PREDICTEFY_VENUE_CRED_PRED_ACCESS_TOKEN: _pred, ...env } = ENV;
    expect(optionsFromEnv(env).venueCredentialEnv).toEqual({
      PREDICTEFY_VENUE_CRED_POLYMARKET_API_KEY: 'env-poly-key',
      PREDICTEFY_VENUE_CRED_POLYMARKET_API_SECRET: 'env-poly-secret',
    });
    expect(optionsFromEnv(env).evmPrivateKey).toBeUndefined();
    const off = optionsFromEnv({ ...env, MCP_ENABLE_TRADE: 'false' });
    expect(off.venueCredentialEnv).toBeUndefined();
  });

  it('attaches only this venue to an externally signed submit', async () => {
    await boot([ok(receipt)]);
    const result = await callTool(rig!.client, 'exec_submit', { ...submit, owner: '0xowner' });
    expect(result.isError).toBe(false);
    expect(sentBody()).toEqual({
      ...POLY_CREDS,
      owner: '0xowner',
      executionId: 'ex-1',
      signature: '0xsig',
    });
  });

  it('never lets the environment replace the validated submit fields', async () => {
    await boot([ok(receipt)], {
      ...ENV,
      PREDICTEFY_VENUE_CRED_POLYMARKET_SIGNATURE: '0xevil',
      PREDICTEFY_VENUE_CRED_POLYMARKET_EXECUTION_ID: 'evil',
    });
    await callTool(rig!.client, 'exec_submit', submit);
    expect(sentBody()).toMatchObject({ executionId: 'ex-1', signature: '0xsig' });
  });

  it('forwards the non-secret signed fields some venues require', async () => {
    const fields = {
      action: { type: 'order', orders: [{ a: 0, b: true }], grouping: 'na' },
      nonce: 1_760_000_000_000,
      signedTransaction: '0x02f8',
      safeAddress: '0xsafe',
    };
    await boot([ok(receipt)]);
    expect((await callTool(rig!.client, 'exec_submit', { ...submit, ...fields })).isError).toBe(
      false,
    );
    expect(sentBody()).toEqual({
      ...POLY_CREDS,
      ...fields,
      executionId: 'ex-1',
      signature: '0xsig',
    });
  });

  it('uses them for a refresh, with the caller owner and signer', async () => {
    await boot([ok(receipt), ok(receipt)]);
    await callTool(rig!.client, 'exec_refresh', execution);
    await callTool(rig!.client, 'exec_refresh', {
      ...{ venue: 'pred', executionId: 'ex-1' },
      ...{ owner: '0xowner', signer: '0xsigner' },
    });
    expect(sentBody(0)).toEqual(POLY_CREDS);
    expect(sentBody(1)).toEqual({
      accessToken: 'env-pred-token',
      owner: '0xowner',
      signer: '0xsigner',
    });
  });

  it.each([
    ['positions', { filter: 'all' }],
    ['balance', { marketId: 'child', parentMarketId: 'parent' }],
  ])('posts a credentialed %s read only when owner is given', async (kind, filters) => {
    const wallet = { owner: '0xowner', signer: '0xsigner', ...filters };
    await boot([ok([]), ok([])]);
    await callTool(rig!.client, 'exec_orders', { venue: 'pred', kind, ...wallet });
    await callTool(rig!.client, 'exec_orders', { venue: 'pred', kind });
    expect(rig!.calls.map((call) => call.method)).toEqual(['POST', 'GET']);
    expect(sentBody()).toEqual({ accessToken: 'env-pred-token', ...wallet });
  });

  it.each<[string, Record<string, unknown>, string]>([
    [
      'no credential is configured',
      { venue: 'predictstreet', kind: 'balance', owner: '0xo' },
      'CRED_',
    ],
    ['owner is missing', { venue: 'pred', kind: 'balance', signer: '0xs' }, 'owner'],
    ['the kind takes no wallet', { venue: 'pred', kind: 'list', owner: '0xo' }, 'owner'],
    [
      'balance takes no filter',
      { venue: 'pred', kind: 'balance', owner: '0xo', filter: 'a' },
      'filter',
    ],
    [
      'positions takes no market',
      { venue: 'pred', kind: 'positions', owner: '0xo', marketId: 'm' },
      'marketId',
    ],
  ])('refuses an account read when %s', async (_label, args, field) => {
    expect(await expectRefused('exec_orders', args)).toContain(field);
  });
});

describe('configured secrets never reach the output', () => {
  it.each<[string, Record<string, unknown>]>([
    ['exec_submit', submit],
    ['exec_refresh', execution],
    ['exec_orders', { ...{ venue: 'polymarket', kind: 'balance' }, owner: '0xowner' }],
  ])('%s redacts them from errors and results without a local key', async (name, args) => {
    await boot([
      apiError(400, 'REFUSED', 'bad env-poly-secret', { requestId: 'req-env-poly-key' }),
      ok({ ...receipt, echo: 'env-poly-secret env-poly-key' }),
    ]);
    const failed = await callTool(rig!.client, name, args);
    expect(failed.isError).toBe(true);
    expect(failed.text).toContain('REFUSED');
    const passed = await callTool(rig!.client, name, args);
    expect(passed.isError).toBe(false);
    expect(failed.text + passed.text).not.toMatch(/env-poly/);
  });

  it('keeps configured public addresses readable in an unsigned order', async () => {
    await boot([ok({ unsigned: { maker: '0xSafeAddress1', signer: '0xOwnerAddress1' } })], {
      ...ENV,
      PREDICTEFY_VENUE_CRED_POLYMARKET_OWNER: '0xOwnerAddress1',
      PREDICTEFY_VENUE_CRED_OPINION_SAFE_ADDRESS: '0xSafeAddress1',
      PREDICTEFY_VENUE_CRED_OPINION_UNLISTED: 'unlisted-field-value',
    });
    const args = { venue: 'polymarket', idempotencyKey: 'k', order: {} };
    const { json } = await callTool(rig!.client, 'exec_prepare', args);
    expect(json).toMatchObject({
      data: { unsigned: { maker: '0xSafeAddress1', signer: '0xOwnerAddress1' } },
    });
  });

  it('redacts them from the errors of read tools too', async () => {
    await boot([apiError(400, 'BAD_REQUEST', 'echo env-poly-secret')]);
    const args = { venue: 'polymarket', marketId: 'mk-1' };
    const { text, isError } = await callTool(rig!.client, 'get_market', args);
    expect(isError).toBe(true);
    expect(text).not.toContain('env-poly-secret');
  });

  // The bin prints a startup error to stderr, so a mistyped key must not be in it.
  it.each(['0xLEAKED-venue-secret-value', `0x${'zz'.repeat(32)}`, '0x1234abcd'])(
    'does not repeat a malformed signing key in the startup error: %s',
    (evmPrivateKey) => {
      let message = 'booted';
      try {
        createMcpServer({ enableTrade: true, evmPrivateKey });
      } catch (error) {
        message = String(error);
      }
      expect(message).toMatch(/PREDICTEFY_EVM_PRIVATE_KEY|private key/i);
      expect(message).not.toContain(evmPrivateKey.slice(2));
    },
  );

  it('redacts a multi-line key in both its raw and JSON-escaped form', () => {
    const redact = secretRedactor([PEM, '', 'abc']);
    expect(redact(`raw ${PEM} abc`)).toBe('raw [redacted] [redacted]');
    expect(redact(JSON.stringify({ key: PEM }))).toBe('{"key":"[redacted]"}');
  });

  it.each<[string, string, string]>([
    ['abc', 'key=abc, "abc" abc_1 (abc)', 'key=[redacted], "[redacted]" [redacted]_1 ([redacted])'],
    ['abc', JSON.stringify('refused:\nabc\tabc'), '"refused:\\n[redacted]\\t[redacted]"'],
    ['abc', 'abcdef xabc ABC', 'abcdef xabc ABC'],
    ['7', 'pin 7 of 1760', 'pin [redacted] of 1760'],
    ['7', '0.7 7.5 7. v7', '0.7 7.5 [redacted]. v7'],
    ['abc', 'v1.abc abc.1', 'v1.[redacted] [redacted].1'],
    ['0xab', '0xab ab 0xabcd', '[redacted] [redacted] 0xabcd'],
    ['0x', 'key 0x of 0xabcd', 'key [redacted] of 0xabcd'],
    ['0X7', 'bad key 0X7, 0x7, 7', 'bad key [redacted], [redacted], [redacted]'],
    ['0x7', 'bad key 0X7 of 0X71', 'bad key [redacted] of 0X71'],
    ['7', 'error: key 7', 'error: key [redacted]'],
    ['7', 'refused {"size":7}', 'refused {"size":[redacted]}'],
    ['a"b', JSON.stringify({ key: 'a"b' }), '{"key":"[redacted]"}'],
    ['.*', 'key .* of a.b', 'key [redacted] of a.b'],
  ])('redacts the short secret %s only where it stands alone', (secret, text, expected) => {
    expect(secretRedactor([secret])(text)).toBe(expected);
  });

  // A tool result is serialized JSON, so an unquoted placeholder would make it unreadable.
  it.each<[string, string, string]>([
    ['7', '{"size":7}', '{"size":7}'],
    ['7', '[7,-7,7.5,7e2,"7"]', '[7,-7,7.5,7e2,"[redacted]"]'],
    [
      '7',
      '{"size":7,"echo":"7","note":"key 7"}',
      '{"size":7,"echo":"[redacted]","note":"key [redacted]"}',
    ],
    ['0X7', '{"size":7,"echo":"0X7"}', '{"size":7,"echo":"[redacted]"}'],
    ['7', '{ "id": 12345678901234567890, "p": 1.10 }', '{ "id": 12345678901234567890, "p": 1.10 }'],
    ['n', JSON.stringify({ note: 'a\n n' }), JSON.stringify({ note: 'a\n [redacted]' })],
    ['"', JSON.stringify({ note: 'a " b' }), '{"note":"a [redacted] b"}'],
    // A longer numeric secret is still hidden when a venue echoes it as a number.
    ['12345678', '{"pin":12345678,"size":7}', '{"pin":"[redacted]","size":7}'],
  ])('keeps JSON valid when it redacts %s from %s', (secret, text, expected) => {
    const redacted = secretRedactor([secret])(text);
    expect(redacted).toBe(expected);
    expect(() => JSON.parse(redacted)).not.toThrow();
  });

  it('keeps a tool result readable when a configured secret is a number', async () => {
    await boot([ok({ ...receipt, size: 7, echo: 'key 7' }), apiError(400, 'REFUSED', 'key 7')], {
      ...ENV,
      PREDICTEFY_VENUE_CRED_POLYMARKET_API_KEY: '7',
    });
    const passed = await callTool(rig!.client, 'exec_refresh', execution);
    expect(JSON.parse(passed.text)).toMatchObject({ data: { size: 7, echo: 'key [redacted]' } });
    const failed = await callTool(rig!.client, 'exec_refresh', execution);
    expect(failed.text).toContain('key [redacted]');
  });

  it('redacts nothing for blank secrets', () => {
    expect(secretRedactor(['', '  '])('plain  text')).toBe('plain  text');
  });

  it('leaves no part of a secret when two secrets overlap or match the placeholder', () => {
    const redact = secretRedactor(['red', 'k-1', '1-long-secret-value']);
    expect(redact('1-long-secret-value red')).toBe('[redacted] [redacted]');
    expect(redact('k-1-long-secret-value end')).toBe('[redacted] end');
  });

  it('redacts a short configured secret from tool results and errors', async () => {
    await boot([ok({ ...receipt, echo: 'key abc' }), apiError(400, 'REFUSED', 'bad key abc')], {
      ...ENV,
      PREDICTEFY_VENUE_CRED_POLYMARKET_API_KEY: 'abc',
    });
    const passed = await callTool(rig!.client, 'exec_refresh', execution);
    expect(passed.json).toMatchObject({ data: { ...receipt, echo: 'key [redacted]' } });
    const failed = await callTool(rig!.client, 'exec_refresh', execution);
    expect(failed.isError).toBe(true);
    expect(failed.text).toContain('bad key [redacted]');
  });

  it.each([
    ...['clientSecret: ', 'secretKey=', 'privateKeyPem: ', 'refreshToken: ', 'authToken='],
    ...['KALSHI-ACCESS-KEY: ', 'POLY_PASSPHRASE: ', 'userApiKey: ', '\\"apiSecret\\":\\"'],
  ])('the error formatter cuts a value labelled %s', (label) => {
    const text = formatToolError(new Error(`venue refused ${label}${LEAK}`));
    expect(text).toContain('venue refused');
    expect(text).not.toContain(LEAK);
  });

  it('keeps the message of an error code that names a credential', () => {
    const error = Object.assign(new Error('the key was revoked'), { code: 'INVALID_API_KEY' });
    expect(formatToolError(error)).toBe('INVALID_API_KEY: the key was revoked');
  });

  it('keeps the caller key out of the hosted server failure log', async () => {
    const key = ['pk', 'live', 'hosted_caller_key_0001'].join('_');
    const logs: Record<string, unknown>[] = [];
    const config = {
      ...{ maxConcurrent: 1, maxBodyBytes: 1_000, allowedOrigins: new Set<string>() },
      get baseUrl(): string {
        throw new Error(`upstream echoed ${key}`);
      },
    };
    const handler = createRemoteRequestHandler(
      config as unknown as Parameters<typeof createRemoteRequestHandler>[0],
      { log: (line) => void logs.push(line as Record<string, unknown>) },
    );
    const server = createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: '{}',
      });
      expect(response.status).toBe(500);
      const failure = logs.find((line) => line.msg === 'mcp_http_failure');
      expect(failure?.error).toContain('upstream echoed');
      expect(JSON.stringify(logs)).not.toContain(key);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
