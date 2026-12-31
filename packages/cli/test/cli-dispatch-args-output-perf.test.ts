import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it, jest } from '@jest/globals';
import { Command, InvalidArgumentError } from 'commander';
import * as args from '../src/args.js';
import { runCli, type CliDependencies } from '../src/cli.js';
import * as out from '../src/output.js';
import { skillManifest } from '../src/skill-manifest.js';
import { harness, mockSdk, statusFetch } from './helpers.js';

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function captureCall(fn: () => unknown): Record<string, unknown> {
  try {
    return { ok: true, value: fn() };
  } catch (error) {
    return {
      ok: false,
      name: error instanceof Error ? error.constructor.name : typeof error,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

function readPackageVersion(): string {
  const raw: unknown = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  );
  if (
    typeof raw === 'object' &&
    raw !== null &&
    'version' in raw &&
    typeof raw.version === 'string'
  ) {
    return raw.version;
  }
  throw new Error('packages/cli/package.json missing version string');
}

// Baseline SHA-256 digests captured verbatim from the unmodified 4 modules before optimization.
const EXPECTED_MANIFEST_DIGEST = '309b30b802cf2f5be3495c2a9d066859bb0d629cf9b2052151fa16c7b39c5df8';
const EXPECTED_ARGS_DIGEST = '7ca59f65c15241e4f172d19cae25d7397cf429001dd248256293fdfbdd3bf5eb';
const EXPECTED_OUTPUT_DIGEST = 'd0c94aa1d881380ea5378b4f3264216edd8677a46c6bcc214a4b4bcc11526d22';
// Covers the root help text. Updated in 5334, when the `agents` description stopped saying
// "simulated only", because `halt --flatten` sells real positions. No other output changed.
const EXPECTED_CLI_DIGEST = 'bd9d07b34ecfb0543be3e0540ec30dbea255f418525d815ca1095f9a6f3d1371';

describe('golden parity digests across all 4 CLI modules', () => {
  it('matches the exact baseline digest for skill-manifest.ts', () => {
    const digest = sha256(
      JSON.stringify({
        writable: skillManifest(false),
        readOnly: skillManifest(true),
      }),
    );
    expect(digest).toBe(EXPECTED_MANIFEST_DIGEST);
  });

  it('matches the exact baseline digest for args.ts', () => {
    const corpus = {
      positiveInteger: [
        '1',
        '42',
        '9007199254740991',
        '0',
        '-1',
        '',
        ' 1 ',
        '\u00A01',
        '1.5',
        '0x1',
        '9007199254740992',
      ].map((v) => captureCall(() => args.positiveInteger(v))),
      nonNegativeInteger: [
        '0',
        '100',
        '9007199254740991',
        '-1',
        '',
        ' 0',
        '1e2',
        '9007199254740992',
      ].map((v) => captureCall(() => args.nonNegativeInteger(v))),
      positiveNumber: [
        '0.5',
        '1',
        ' 2.5 ',
        '\u00A03.25\u2003',
        '.5',
        '1e3',
        '0',
        '-1',
        '',
        '   ',
        '\u00A0\u2003',
        '1e999',
        '0x1',
        'Infinity',
        'NaN',
      ].map((v) => captureCall(() => args.positiveNumber(v))),
      pollSeconds: ['1', '2147483', '2147484', '0', '0.5'].map((v) =>
        captureCall(() => args.pollSeconds(v)),
      ),
      stakeUsd: ['0.01', '100', '1000000', '1000000.01', '1.005', '0', '-5', 'abc', ''].map((v) =>
        captureCall(() => args.stakeUsd(v)),
      ),
      probability: ['0.01', '0.5', '1', '0', '1.01', '-0.1'].map((v) =>
        captureCall(() => args.probability(v)),
      ),
      unitInterval: [
        '0',
        '0.5',
        '1',
        ' .75 ',
        '\u00A00.25\u00A0',
        '-0.1',
        '1.1',
        '',
        '  ',
        '\u2003',
      ].map((v) => captureCall(() => args.unitInterval(v))),
      scoreInteger: ['0', '50', '100', '-1', '101', '50.5', '', ' 50'].map((v) =>
        captureCall(() => args.scoreInteger(v)),
      ),
      commaSeparated: [
        'a',
        'a, b , c',
        ',a,,b,',
        '  \u00A0a\u00A0 , b ',
        '',
        ' , , ',
        '\u00A0,\u2003',
      ].map((v) => captureCall(() => args.commaSeparated(v))),
      idempotencyKey: [
        'ord-1',
        '  ord-2  ',
        '',
        '   ',
        '\u00A0\u2003',
        'undefined',
        'NULL',
        'null',
        'Undefined',
      ].map((v) => captureCall(() => args.idempotencyKey(v))),
      keyValue: [
        captureCall(() => args.keyValue('foo=bar')),
        captureCall(() => args.keyValue('count=42', { a: true })),
        captureCall(() => args.keyValue('big=9007199254740993')),
        captureCall(() => args.keyValue('nested={"x":1e999}')),
        captureCall(() => args.keyValue('noeq')),
        captureCall(() => args.keyValue(' =val')),
        captureCall(() => args.keyValue('__proto__=x')),
        captureCall(() => args.keyValue('constructor=x')),
        captureCall(() => args.keyValue('prototype=x')),
      ],
      additiveFields: [
        captureCall(() => args.additiveFields(undefined, 'trade buy')),
        captureCall(() =>
          args.additiveFields(
            {
              customFlag: true,
              slippageBps: 50,
              nested: { a: [1, 'ok', { name: 'x', type: 'uint256' }] },
            },
            'trade buy',
          ),
        ),
        captureCall(() => args.additiveFields({ venue: 'x' }, 'trade buy')),
        captureCall(() => args.additiveFields({ clientOrderId: 'c1' }, 'trade buy')),
        captureCall(() => args.additiveFields({ api_key: 'secret' }, 'trade buy')),
        captureCall(() => args.additiveFields({ jwt: 'tok' }, 'trade buy')),
        captureCall(() =>
          args.additiveFields({ headers: [['Authorization', 'Bearer x']] }, 'trade buy'),
        ),
        captureCall(() =>
          args.additiveFields({ headers: [{ name: 'x-api-key', value: 'v' }] }, 'trade buy'),
        ),
        captureCall(() => args.additiveFields({ raw: 'Authorization: Bearer abc' }, 'trade buy')),
        captureCall(() =>
          args.additiveFields({ pem: '-----BEGIN ' + 'PRIVATE KEY-----\nABC' }, 'trade buy'),
        ),
      ],
      jsonArgument: [
        captureCall(() => args.jsonArgument('{"a":1,"b":[true,null,"ok"]}', 'criteria')),
        captureCall(() => args.jsonArgument('{"a":1e999}', 'criteria')),
        captureCall(() => args.jsonArgument('[9007199254740993]', 'criteria')),
        captureCall(() => args.jsonArgument('{bad', 'criteria')),
      ],
    };
    expect(sha256(JSON.stringify(corpus))).toBe(EXPECTED_ARGS_DIGEST);
  });

  it('matches the exact baseline digest for output.ts', () => {
    const marketSample = {
      marketId: 'm-1',
      title: 'Sample market',
      sourceExchange: 'sample',
      apiKey: 'should-hide',
      outcomes: [
        {
          label: 'Yes',
          price: 0.65,
          priceChange1m: 0.01,
          priceChange5m: -0.02,
          priceChange15m: 0,
          priceChange1h: null,
          priceChange6h: undefined,
          priceChange24h: 0.1,
          priceChange7d: -0.05,
          priceChange30d: 0.2,
          coverage: { mechanism: 'ws-lossless' },
        },
        'non-record-outcome',
      ],
    };
    const usedKeys = new Set<string>();
    const corpus = {
      isCredentialField: [
        'apiKey',
        'x-api-key',
        'api_secret',
        'api_passphrase',
        'private_key_pem',
        'authToken',
        'bearer_token',
        'clientSecret',
        'password',
        'secret',
        'tokenId',
        'marketId',
        'status',
        'id',
        '',
      ].map((k) => [k, out.isCredentialField(k)]),
      distinctKey: ['[redacted]', '[redacted]', '[redacted]', 'ok', 'ok'].map((k) =>
        out.distinctKey(k, usedKeys),
      ),
      redactErrorText: [
        'plain error message',
        'GET https://user:pw@example.com/v1?api_key=abc&tokenId=pub&token=xyz#access_token=frag',
        'header Bearer tok123 and pk_live_secret123 and eyJaaa.eyJbbb.ccc and sk_1234567890 and risk_limit_exceeded',
        'pfy_relay_abc123 and relay_link_xyz789',
      ].map((s) => out.redactErrorText(s)),
      redactJson: [
        out.redactJson(
          '{"success":true,"data":{"id":9007199254740993,"ok":true,"n":null,"arr":[1,2,3],"api_key":"sec1","nested":{"Authorization":{"h":["a","b"]}},"echo":"pre\\u002dsec"}}',
          (t) => t.replace('pre-sec', '[redacted]'),
          false,
        ),
        out.redactJson(
          '{"success":false,"error":{"code":"BAD","message":"Bearer secret https://u:p@h.test/?token=t","details":{"secret":"h1","tokenId":"pub","x_api_key":["a",{"b":1}]}}}',
          (t) => t,
          true,
        ),
        out.redactJson(
          '{"success":true,"data":[{"id":1,"price":0.5,"active":true}]}',
          (t) => t,
          false,
        ),
      ],
      errorDetails: [
        out.errorDetails({
          details: {
            ok: 1,
            tokenId: 'pub',
            secret: 's',
            api_key: 'k',
            note: 'pk_live_1234567890',
          },
        }),
        out.errorDetails({ details: 'not-obj' }),
        out.errorDetails({ details: [1, 2] }),
        out.errorDetails(null),
      ],
      formatHuman: [
        out.formatHuman(null),
        out.formatHuman(true),
        out.formatHuman({}),
        out.formatHuman({
          id: '1',
          apiKey: 'secret',
          note: 'pk_test_abcdef123',
          obj: { api_secret: 'x', ok: 1 },
        }),
        out.formatHuman([]),
        out.formatHuman(['a', 2, true]),
        out.formatHuman([
          { id: '1', title: 'x'.repeat(60) },
          { id: '2', title: 'short' },
        ]),
        out.formatHuman([
          {
            a: 1,
            b: 2,
            c: 3,
            d: 4,
            e: 5,
            f: 6,
            g: 7,
            marketA: 'm1',
            marketB: 'm2',
            servingClass: 'partial',
          },
        ]),
        out.formatHuman([
          {
            clusterId: 'c1',
            a: 1,
            b: 2,
            c: 3,
            d: 4,
            e: 5,
            f: 6,
            status: 'closed',
            closedAt: '2026-01-01',
            volume24hUsd: 100,
            createdAt: '2025-01-01',
            markets: [],
          },
        ]),
        out.formatHuman(marketSample),
        out.formatHuman([marketSample, marketSample]),
      ],
      formatOutcomesTable: [
        out.formatOutcomesTable([]),
        out.formatOutcomesTable(marketSample.outcomes),
      ],
      formatMarket: out.formatMarket(marketSample),
      formatTable: [
        out.formatTable(['id', 'status'], []),
        out.formatTable(['id', 'status'], [[], ['1'], ['2', 'open'], ['3', 'closed', 'extra']]),
        out.formatTable(
          ['h'.repeat(43), 'Authorization'],
          [
            ['id', 'secret-val'],
            ['ok', 'y'.repeat(50)],
          ],
        ),
      ],
    };
    expect(sha256(JSON.stringify(corpus))).toBe(EXPECTED_OUTPUT_DIGEST);
  });

  it('matches the exact baseline digest for cli.ts command dispatch', async () => {
    const version = readPackageVersion();
    async function runCase(
      argv: string[],
      env: NodeJS.ProcessEnv = {},
      overrides: Partial<CliDependencies> = {},
    ) {
      const { client, exchange, top } = mockSdk();
      exchange.fetchMarkets.mockResolvedValue([{ marketId: 'm1', title: 'Demo' }]);
      exchange.fetchEvents.mockResolvedValue([{ eventId: 'e1', title: 'Evt' }]);
      exchange.fetchMatchedMarketClusters.mockResolvedValue([
        { clusterId: 'c1', status: 'open', markets: [] },
      ]);
      top.fetchSmartMoney.mockResolvedValue([{ wallet: '0x1', score: 90 }]);
      const { deps, stdout, stderr } = harness(client, {
        env,
        homedir: () => '/tmp/predictefy-golden-home',
        fetch: statusFetch,
        ...overrides,
      });
      const code = await runCli(argv, deps);
      return {
        code,
        stdout: stdout.join('').replaceAll(version, '<CLI_VERSION>'),
        stderr: stderr.join('').replaceAll(version, '<CLI_VERSION>'),
      };
    }

    const { client: failClient, top: failTop } = mockSdk();
    failTop.fetchVenueMetrics.mockRejectedValue(new Error('boom pk_live_MYSECRET999'));

    const corpus = {
      empty: await runCase([]),
      refusedSession: await runCase(['agents', '--portal-token', 'tok']),
      version: await runCase(['--version']),
      helpRoot: await runCase(['--help']),
      helpCmd: await runCase(['help']),
      helpMarkets: await runCase(['markets', '--help']),
      helpTrade: await runCase(['help', 'trade']),
      unknownCmd: await runCase(['nosuchcmd']),
      statusHuman: await runCase(['status']),
      statusJson: await runCase(['status', '--json']),
      whoami: await runCase(['whoami'], { PREDICTEFY_API_KEY: 'pk_test_12345' }),
      marketsList: await runCase(['markets', 'list', '--limit', '5']),
      clustersMarkets: await runCase(['clusters', 'markets', '--sort', 'volume']),
      eventsList: await runCase(['events', '--close-after', '2026-10-05']),
      smartMoney: await runCase(['traders', 'smart-money', '--min-score', '75']),
      skillDryRun: await runCase(['skill', 'install', '--agents', '--read-only', '--dry-run']),
      secretErr: await runCase(
        ['venues', 'metrics'],
        { PREDICTEFY_API_KEY: 'pk_live_MYSECRET999' },
        { createClient: () => failClient },
      ),
      secretJsonErr: await runCase(
        ['venues', 'metrics', '--json'],
        { PREDICTEFY_API_KEY: 'pk_live_MYSECRET999' },
        { createClient: () => failClient },
      ),
    };
    expect(sha256(JSON.stringify(corpus))).toBe(EXPECTED_CLI_DIGEST);
  });
});

describe('deterministic work-reduction proofs', () => {
  it('skill-manifest.ts returns precomputed constant strings without re-allocating', () => {
    const writableA = skillManifest(false);
    const writableB = skillManifest(false);
    const readOnlyA = skillManifest(true);
    const readOnlyB = skillManifest(true);

    expect(Object.is(writableA, writableB)).toBe(true);
    expect(Object.is(readOnlyA, readOnlyB)).toBe(true);
    expect(readOnlyA.startsWith(writableA)).toBe(true);
    expect(readOnlyA.length).toBeGreaterThan(writableA.length);
  });

  it('cli.ts selectively registers only the invoked command family instead of all 87+ commands', async () => {
    const commandSpy = jest.spyOn(Command.prototype, 'command');
    try {
      const { client } = mockSdk();
      const runWithCount = async (argv: string[], env: NodeJS.ProcessEnv = {}) => {
        commandSpy.mockClear();
        const { deps } = harness(client, { env, fetch: statusFetch });
        const code = await runCli(argv, deps);
        return { code, commandsRegistered: commandSpy.mock.calls.length };
      };

      const fullHelp = await runWithCount(['--help']);
      expect(fullHelp.code).toBe(0);
      expect(fullHelp.commandsRegistered).toBeGreaterThan(80);

      const statusRun = await runWithCount(['status']);
      expect(statusRun).toEqual({ code: 0, commandsRegistered: 1 });

      const whoamiRun = await runWithCount(['whoami'], { PREDICTEFY_API_KEY: 'pk_test_1' });
      expect(whoamiRun).toEqual({ code: 0, commandsRegistered: 1 });

      const marketsRun = await runWithCount(['markets', 'list', '--limit', '5']);
      expect(marketsRun.code).toBe(0);
      expect(marketsRun.commandsRegistered).toBe(12);
      expect(marketsRun.commandsRegistered).toBeLessThan(fullHelp.commandsRegistered / 5);

      const versionRun = await runWithCount(['--version']);
      expect(versionRun).toEqual({ code: 0, commandsRegistered: 0 });

      const emptyRun = await runWithCount([]);
      expect(emptyRun).toEqual({ code: 2, commandsRegistered: 0 });

      const refusedRun = await runWithCount(['agents', '--portal-token', 'secret']);
      expect(refusedRun).toEqual({ code: 2, commandsRegistered: 0 });
    } finally {
      commandSpy.mockRestore();
    }
  });

  it('cli.ts skips stripControls regex and secret regex work on clean output with no secrets', async () => {
    const replaceSpy = jest.spyOn(String.prototype, 'replace');
    try {
      const { client } = mockSdk();
      const { deps, stdout } = harness(client, { fetch: statusFetch });
      replaceSpy.mockClear();
      const code = await runCli(['status'], deps);
      const controlOrRedactCalls = replaceSpy.mock.calls.filter(([pattern, replacement]) => {
        const replacementValue: unknown = replacement;
        if (replacementValue === '[redacted]') return true;
        return pattern instanceof RegExp && pattern.source.includes('\\p{Cc}');
      });
      expect(code).toBe(0);
      expect(stdout.join('')).toContain('ok: yes');
      expect(controlOrRedactCalls).toHaveLength(0);
    } finally {
      replaceSpy.mockRestore();
    }
  });

  it('output.ts redactJson avoids matchAll and skips non-string tokens completely', () => {
    const matchAllSpy = jest.spyOn(String.prototype, 'matchAll');
    try {
      const numericFields = Array.from({ length: 200 }, (_, i) => `"n${i}":${i}`).join(',');
      const payload = `{"success":true,"data":{${numericFields},"flag":false,"empty":null,"title":"ok"}}`;
      const redactFn = jest.fn((text: string) => text);

      const result = out.redactJson(payload, redactFn, false);
      expect(Object.is(result, payload)).toBe(true);
      expect(matchAllSpy).not.toHaveBeenCalled();
      // 205 string tokens: "success", "data", 200 "n*" keys, "flag", "empty", "title", "ok" = 206.
      // All 200 numbers, booleans, null, braces, and colons are skipped without calling redactFn.
      expect(redactFn).toHaveBeenCalledTimes(206);
    } finally {
      matchAllSpy.mockRestore();
    }
  });

  it('output.ts formatTable avoids per-cell regex passes and per-row map allocations on clean tables', () => {
    const replaceSpy = jest.spyOn(String.prototype, 'replace');
    const mapSpy = jest.spyOn(Array.prototype, 'map');
    try {
      const rows = Array.from({ length: 500 }, (_, i) => [String(i), 'open', '0.650', '+0.010']);
      replaceSpy.mockClear();
      mapSpy.mockClear();

      const rendered = out.formatTable(['id', 'status', 'price', '1h'], rows);
      const replaceCalls = replaceSpy.mock.calls.length;
      const mapCalls = mapSpy.mock.calls.length;

      expect(replaceCalls).toBe(0);
      expect(mapCalls).toBe(0);
      expect(rendered.split('\n')).toHaveLength(503);
    } finally {
      replaceSpy.mockRestore();
      mapSpy.mockRestore();
    }
  });

  it('output.ts redactErrorText skips irrelevant regex passes on short and plain error strings', () => {
    const replaceSpy = jest.spyOn(String.prototype, 'replace');
    try {
      replaceSpy.mockClear();
      expect(out.redactErrorText('short')).toBe('short');
      expect(replaceSpy).not.toHaveBeenCalled();

      replaceSpy.mockClear();
      expect(out.redactErrorText('plain error without url or underscore')).toBe(
        'plain error without url or underscore',
      );
      // Only ERROR_CREDENTIAL_TEXT runs; URL_USERINFO, URL_CREDENTIAL_PARAM, PREFIXED_CREDENTIAL_TOKEN skip.
      expect(replaceSpy).toHaveBeenCalledTimes(1);
    } finally {
      replaceSpy.mockRestore();
    }
  });

  it('args.ts avoids intermediate split/map/filter, Object.keys/entries/values, and regex overhead', () => {
    const splitSpy = jest.spyOn(String.prototype, 'split');
    const mapSpy = jest.spyOn(Array.prototype, 'map');
    const filterSpy = jest.spyOn(Array.prototype, 'filter');
    const keysSpy = jest.spyOn(Object, 'keys');
    const entriesSpy = jest.spyOn(Object, 'entries');
    const valuesSpy = jest.spyOn(Object, 'values');
    const matchAllSpy = jest.spyOn(String.prototype, 'matchAll');
    const trimSpy = jest.spyOn(String.prototype, 'trim');
    const regexTestSpy = jest.spyOn(RegExp.prototype, 'test');

    try {
      splitSpy.mockClear();
      mapSpy.mockClear();
      filterSpy.mockClear();
      const csv = args.commaSeparated('alpha, beta, gamma');
      const csvCounts = {
        split: splitSpy.mock.calls.length,
        map: mapSpy.mock.calls.length,
        filter: filterSpy.mock.calls.length,
      };
      expect(csv).toEqual(['alpha', 'beta', 'gamma']);
      expect(csvCounts).toEqual({ split: 0, map: 0, filter: 0 });

      keysSpy.mockClear();
      entriesSpy.mockClear();
      valuesSpy.mockClear();
      matchAllSpy.mockClear();
      const emptyFields = args.additiveFields(undefined, 'trade buy');
      const nestedFields = args.additiveFields(
        { customA: 1, customB: 'plain', nested: { x: 2, list: ['ok', 3, true] } },
        'trade buy',
      );
      const additiveCounts = {
        keys: keysSpy.mock.calls.length,
        entries: entriesSpy.mock.calls.length,
        values: valuesSpy.mock.calls.length,
        matchAll: matchAllSpy.mock.calls.length,
      };
      expect(emptyFields).toEqual({});
      expect(nestedFields).toEqual({
        customA: 1,
        customB: 'plain',
        nested: { x: 2, list: ['ok', 3, true] },
      });
      expect(additiveCounts).toEqual({ keys: 0, entries: 0, values: 0, matchAll: 0 });

      regexTestSpy.mockClear();
      const ints = [
        args.positiveInteger('42'),
        args.nonNegativeInteger('0'),
        args.scoreInteger('100'),
      ];
      const regexCount = regexTestSpy.mock.calls.length;
      expect(ints).toEqual([42, 0, 100]);
      expect(regexCount).toBe(0);

      trimSpy.mockClear();
      const posNum = args.positiveNumber(' 42.5 ');
      const posNumTrims = trimSpy.mock.calls.length;
      expect(posNum).toBe(42.5);
      expect(posNumTrims).toBe(1);

      trimSpy.mockClear();
      const unitNum = args.unitInterval(' 0.5 ');
      const unitNumTrims = trimSpy.mock.calls.length;
      expect(unitNum).toBe(0.5);
      expect(unitNumTrims).toBe(1);
    } finally {
      splitSpy.mockRestore();
      mapSpy.mockRestore();
      filterSpy.mockRestore();
      keysSpy.mockRestore();
      entriesSpy.mockRestore();
      valuesSpy.mockRestore();
      matchAllSpy.mockRestore();
      trimSpy.mockRestore();
      regexTestSpy.mockRestore();
    }
  });
});

describe('boundary and fail-closed safety checks', () => {
  it.each(['', '   ', '\t\n', '\u00A0', '\u2003\u2009', '\uFEFF'])(
    'rejects blank or Unicode-whitespace inputs %j across all numeric and list parsers',
    (blank) => {
      expect(() => args.positiveInteger(blank)).toThrow(InvalidArgumentError);
      expect(() => args.nonNegativeInteger(blank)).toThrow(InvalidArgumentError);
      expect(() => args.positiveNumber(blank)).toThrow(InvalidArgumentError);
      expect(() => args.pollSeconds(blank)).toThrow(InvalidArgumentError);
      expect(() => args.stakeUsd(blank)).toThrow(InvalidArgumentError);
      expect(() => args.probability(blank)).toThrow(InvalidArgumentError);
      expect(() => args.unitInterval(blank)).toThrow(InvalidArgumentError);
      expect(() => args.scoreInteger(blank)).toThrow(InvalidArgumentError);
      expect(() => args.commaSeparated(blank)).toThrow(InvalidArgumentError);
      expect(() => args.idempotencyKey(blank)).toThrow(args.UsageError);
      expect(() => args.keyValue(`${blank}=value`)).toThrow(InvalidArgumentError);
    },
  );

  it('rejects Unicode-whitespace --venue flag fail-closed before creating SDK client', async () => {
    const { client } = mockSdk();
    const createClient = jest.fn(() => client);
    const { deps, stderr } = harness(client, { createClient });
    expect(await runCli(['markets', 'list', '--venue', '\u00A0\u2003'], deps)).toBe(2);
    expect(stderr.join('')).toContain('--venue needs a value');
    expect(createClient).not.toHaveBeenCalled();
  });

  it('fails closed on malformed inputs, lossy numbers, prototype keys, and embedded credentials', () => {
    expect(() => args.jsonArgument('{bad json', 'criteria')).toThrow(args.UsageError);
    expect(() => args.jsonArgument('{"nested":[1e999]}', 'criteria')).toThrow(args.UsageError);
    expect(() => args.jsonArgument('{"id":9007199254740993}', 'criteria')).toThrow(args.UsageError);
    expect(() => args.keyValue('obj={"bad":1e999}')).toThrow(InvalidArgumentError);
    expect(() => args.keyValue('__proto__=pollute')).toThrow(InvalidArgumentError);
    expect(() => args.keyValue('constructor=pollute')).toThrow(InvalidArgumentError);
    expect(() => args.keyValue('prototype=pollute')).toThrow(InvalidArgumentError);

    expect(() =>
      args.additiveFields({ headers: [{ name: 'Authorization', value: 'Bearer x' }] }, 'trade buy'),
    ).toThrow(args.UsageError);
    expect(() =>
      args.additiveFields({ headers: ['x-api-key', 'secret-val'] }, 'trade buy'),
    ).toThrow(args.UsageError);
    expect(() => args.additiveFields({ raw: 'x-api-key: secret-val' }, 'trade buy')).toThrow(
      args.UsageError,
    );
    // EIP-712 typed-data { name, type } remains allowed.
    expect(
      args.additiveFields({ schema: [{ name: 'apiKey', type: 'string' }] }, 'trade buy'),
    ).toEqual({ schema: [{ name: 'apiKey', type: 'string' }] });
  });

  it('handles empty, jagged, sparse, and large tables safely while preserving redaction', () => {
    expect(out.formatHuman([])).toBe('(no results)\n');
    expect(out.formatHuman({})).toBe('(empty)\n');
    expect(out.formatOutcomesTable([])).toBe('(no outcomes)\n');
    expect(out.formatTable(['id', 'status'], [])).toBe('(no results)\n');

    const sparseRow: unknown[] = [];
    sparseRow[2] = 'tail';
    expect(out.formatTable(['a', 'b'], [sparseRow])).toBe('a  b\n-  -\n\u2014  \u2014  tail\n');

    const largeRows = Array.from({ length: 5_000 }, (_, i) => [
      String(i),
      i === 2_500 ? 'token pk_live_test_value_123456' : 'active',
    ]);
    const table = out.formatTable(['id', 'note'], largeRows);
    const lines = table.split('\n');
    expect(lines).toHaveLength(5_003);
    expect(table).not.toContain('pk_live_test_value_123456');
    expect(table).toContain('token [redacted]');
  });

  it('preserves secret redaction on malformed JSON, escaped secrets, and clipped cells', () => {
    // Unterminated trailing quote should not throw or hang.
    expect(out.redactJson('{"apiKey":"hidden","dangling":"unterminated', (t) => t, false)).toBe(
      '{"apiKey":"[redacted]","dangling":"unterminated',
    );
    // Escaped secret and large integer stay accurate.
    const raw =
      '{"id":9007199254740993,"api_key":"topsecret","nested":{"authorization":{"k":[1,2]}},"echo":"my\\u002dsecret"}';
    expect(out.redactJson(raw, (t) => t.replace('my-secret', '[redacted]'), false)).toBe(
      '{"id":9007199254740993,"api_key":"[redacted]","nested":{"authorization":"[redacted]"},"echo":"[redacted]"}',
    );

    // Cell redactor masks configured secret before 42-char clipping.
    const longSecret = 'opaque-' + 'z'.repeat(55);
    const masked = out.cellRedactor.run(
      (text) => text.replaceAll(longSecret, '[redacted]'),
      () => out.formatTable(['message'], [[`failed: ${longSecret}`]]),
    );
    expect(masked).toContain('failed: [redacted]');
    expect(masked).not.toContain('opaque-');

    // Circular and BigInt errorDetails fail closed to undefined.
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(out.errorDetails({ details: circular })).toBeUndefined();
    expect(out.errorDetails({ details: { amount: 1n } })).toBeUndefined();
  });
});
