// output-safety.test.ts: what the CLI must never print (secrets, terminal control codes) and what
// it must never hide (a one-time secret, a refused argument, an ignored --venue).
import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { runCli } from '../src/index.js';
import { formatHuman } from '../src/output.js';
import { guardClosedOutput } from '../src/runtime.js';
import { skillManifest } from '../src/skill-manifest.js';
import { harness, mockSdk } from './helpers.js';

const EXEC_ENV = { PREDICTEFY_EXEC_BASE_URL: 'https://exec.example.com' };
let home: string;
beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'predictefy-cli-output-'));
});
afterAll(() => rm(home, { recursive: true, force: true }));

describe('one-time webhook secrets', () => {
  // The gateway mints `whsec_` plus 48 hex characters and returns it exactly once.
  const secret = `whsec_${'a1b2c3d4'.repeat(6)}`;

  it('prints the whole secret on create', async () => {
    const { client, webhooks } = mockSdk();
    webhooks.create.mockResolvedValue({ id: 'wh-1', secret });
    const { deps, stdout } = harness(client);
    const args = ['webhooks', 'create', '--url', 'https://e.com/h', '--events'];
    expect(await runCli([...args, 'ingest.run.completed'], deps)).toBe(0);
    expect(stdout.join('')).toContain(`secret: ${secret}\n`);
  });

  it('still clips long values in tables', () => {
    expect(formatHuman([{ title: 'x'.repeat(60) }])).toContain(`${'x'.repeat(41)}…`);
  });
});

describe('secret redaction', () => {
  it.each([
    ['LF', '\n'],
    ['CRLF', '\r\n'],
  ])('redacts a multi-line PEM key (%s) in JSON and human output', async (_name, eol) => {
    // Markers are split so the public mirror audit (private_key_block) does not flag this fake key.
    const pem = [
      '-----BEGIN ' + 'PRIVATE KEY-----',
      'MIIBSECRETBODY',
      '-----END ' + 'PRIVATE KEY-----',
    ];
    const key = pem.join(eol);
    const env = { ...EXEC_ENV, PREDICTEFY_VENUE_CRED_KALSHI_PRIVATE_KEY_PEM: key };
    for (const flags of [['--json'], []]) {
      const { client, exec } = mockSdk();
      exec.refreshOrderStatus.mockRejectedValue(new Error(`rejected ${key}`));
      const body = JSON.stringify({ success: false, error: { code: 'BAD', echo: key } });
      const { deps, stdout, stderr } = harness(client, {
        env,
        takeEnvelope: () => ({ body, status: 400 }),
      });
      const args = ['trade', 'status', 'ex-1', '--venue', 'kalshi', '--refresh', ...flags];
      expect(await runCli(args, deps)).toBe(1);
      const output = stdout.join('') + stderr.join('');
      expect(output).toContain('[redacted]');
      expect(output).not.toContain('SECRETBODY');
    }
  });

  it('redacts a secret whole when a shorter one is its prefix', async () => {
    const { client, exec } = mockSdk();
    exec.fetchOrder.mockRejectedValue(new Error('denied abcdefgh-SUFFIX'));
    const { deps, stderr } = harness(client, {
      env: {
        ...EXEC_ENV,
        PREDICTEFY_VENUE_CRED_XO_API_KEY: 'abcdefgh',
        PREDICTEFY_VENUE_CRED_XO_API_SECRET: 'abcdefgh-SUFFIX',
      },
    });
    expect(await runCli(['trade', 'status', 'ex-1', '--venue', 'xo'], deps)).toBe(1);
    expect(stderr.join('')).toBe('error: denied [redacted]\n');
  });
});

describe('terminal control codes', () => {
  const hostile = 'evil\u001b]52;c;aGk=\u0007\u001b[2J\r\u009bname';

  it('drops them from human output and from errors', async () => {
    const { client, top } = mockSdk();
    top.fetchTopTraders.mockResolvedValueOnce([{ name: hostile }]);
    const shown = harness(client);
    expect(await runCli(['traders', 'leaderboard'], shown.deps)).toBe(0);
    expect(shown.stdout.join('')).toContain('evil]52;c;aGk=[2Jname');

    top.fetchTopTraders.mockRejectedValueOnce(new Error(hostile));
    const failed = harness(client);
    expect(await runCli(['traders', 'leaderboard'], failed.deps)).toBe(1);
    expect(failed.stderr.join('')).toBe('error: evil]52;c;aGk=[2Jname\n');
  });

  it('leaves --json bytes unchanged', async () => {
    const { client } = mockSdk();
    const body = '{"success":true,\r\n"data":"tab\\t\u009b"}';
    const { deps, stdout } = harness(client, { takeEnvelope: () => body });
    expect(await runCli(['traders', 'leaderboard', '--json'], deps)).toBe(0);
    expect(stdout.join('')).toBe(body);
  });
});

describe('whoami', () => {
  it.each<[unknown, string]>([
    [{ scopes: ['read', 'trade'] }, 'Scopes: read, trade\n'],
    [{ scopes: [] }, 'Scopes: none\n'],
    [{}, 'Scopes: unknown\n'],
    [null, 'Scopes: unknown\n'],
  ])('reports the scopes in %j', async (answer, line) => {
    const { client, auth } = mockSdk();
    auth.scopes.mockResolvedValue(answer);
    const { deps, stdout } = harness(client, { env: { PREDICTEFY_API_KEY: 'pk_test' } });
    expect(await runCli(['whoami'], deps)).toBe(0);
    expect(stdout.join('')).toContain(`API key: valid\n${line}`);
    expect(stdout.join('')).not.toContain('scopes/plan/credits');
  });
});

describe('refused arguments', () => {
  it.each(['0', 'abc', '1e999', 'NaN', ''])('names a bad trade size %j', async (size) => {
    await writeFile(join(home, 'config.toml'), '[trading]\nenabled = true\n');
    const { client, exec } = mockSdk();
    const { deps, stderr } = harness(client, {
      env: { ...EXEC_ENV, PREDICTEFY_HOME: home, PREDICTEFY_EVM_PRIVATE_KEY: '11'.repeat(32) },
    });
    const args = ['trade', 'buy', 'tok-1', 'yes', size, '--venue', 'xo', '--price', '0.4'];
    expect(await runCli(args, deps)).toBe(2);
    expect(stderr.join('')).toBe('error: size must be a positive number\n');
    expect(exec.execListVenues).not.toHaveBeenCalled();
  });

  it.each([
    [['discrepancies']],
    [['portfolio', '0xabc']],
    [['markets', 'filter', '{}', '--markets', '[]']],
    [['matches', 'list']],
    [['matches', 'compare', '--slug', 's']],
    [['matches', 'events']],
  ])('refuses a --venue that %j cannot apply', async (args) => {
    const { client } = mockSdk();
    const refused = harness(client);
    expect(await runCli([...args, '--venue', 'kalshi'], refused.deps)).toBe(2);
    expect(refused.stderr.join('')).toContain('does not support --venue');
    expect(refused.stdout).toEqual([]);
    expect(await runCli(args, harness(client).deps)).toBe(0);
  });

  it('refuses a poll interval that one timer cannot hold', async () => {
    const { client, webhooks } = mockSdk();
    const { deps, stderr } = harness(client, { signal: AbortSignal.abort() });
    const args = ['webhooks', 'listen', '--endpoint', 'wh-1', '--interval'];
    expect(await runCli([...args, '2147484'], deps)).toBe(2);
    expect(stderr.join('')).toContain('expected at most 2147483 seconds');
    expect(await runCli([...args, '2147483'], deps)).toBe(0);
    expect(webhooks.deliveries).not.toHaveBeenCalled();
  });
});

describe('exit codes and local errors', () => {
  it.each([
    [['help'], 0],
    [['help', 'trade'], 0],
    [['--help'], 0],
    [['--version'], 0],
    [['markets'], 2],
    [['nosuch'], 2],
  ])('%j exits %i', async (args, code) => {
    expect(await runCli(args, harness(mockSdk().client).deps)).toBe(code);
  });

  it('explains an existing and a missing config', async () => {
    const root = join(home, 'config-messages');
    const run = async (verb: string) => {
      const { deps, stderr } = harness(mockSdk().client, { env: { PREDICTEFY_HOME: root } });
      const code = await runCli(['config', verb], deps);
      return [code, stderr.join('')];
    };
    const path = join(root, 'config.toml');
    const missing = `error: no config at ${path}; run predictefy config init to create one\n`;
    expect(await run('show')).toEqual([1, missing]);
    expect(await run('init')).toEqual([0, '']);
    expect(await run('init')).toEqual([
      1,
      `error: a config already exists at ${path}; it was not changed\n`,
    ]);
  });
});

describe('a closed output pipe', () => {
  // A real child process, because only Node itself can turn a closed pipe into an uncaught crash.
  // It writes, works on, writes again, and only then sets its exit code, like `trade submit`.
  const childScript = `
    import { guardClosedOutput } from './runtime.mjs';
    guardClosedOutput(process);
    process.stdin.once('data', async () => {
      process.stdout.write('signing\\n');
      process.stderr.write('signing\\n');
      await new Promise((resolve) => setTimeout(resolve, 50));
      process.stdout.write('result\\n');
      process.stderr.write('finished\\n');
      process.exitCode = Number(process.argv[2]);
    });
  `;
  let script: string;
  beforeAll(async () => {
    const source = await readFile(new URL('../src/runtime.ts', import.meta.url), 'utf8');
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    await writeFile(join(home, 'runtime.mjs'), outputText);
    script = join(home, 'child.mjs');
    await writeFile(script, childScript);
  });

  async function runWithClosed(streams: ('stdout' | 'stderr')[], exitCode: number) {
    const child = spawn(process.execPath, [script, String(exitCode)]);
    let stderr = '';
    child.stderr.on('data', (chunk) => (stderr += String(chunk)));
    const exited = once(child, 'close');
    for (const name of streams) {
      const closed = once(child[name], 'close');
      child[name].destroy();
      await closed;
    }
    // The child writes nothing until the readers are gone, so every write hits a closed pipe.
    child.stdin.end('go');
    const [code] = await exited;
    return { code, stderr };
  }

  it.each([0, 3])('finishes the work in flight and keeps exit code %i', async (exitCode) => {
    expect(await runWithClosed(['stdout'], exitCode)).toEqual({
      code: exitCode,
      stderr: 'signing\nfinished\n',
    });
  });

  it('does the same when stderr shares the closed pipe', async () => {
    expect((await runWithClosed(['stdout', 'stderr'], 3)).code).toBe(3);
  });

  function fakeProcess() {
    const streams = { stdout: new EventEmitter(), stderr: new EventEmitter() };
    const proc = Object.assign(new EventEmitter(), streams, { exit: jest.fn() });
    guardClosedOutput(proc as unknown as NodeJS.Process);
    return proc;
  }
  const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });

  it('deletes the temporary endpoint of webhooks listen, then exits 0', async () => {
    const { client, webhooks } = mockSdk();
    webhooks.deliveries.mockResolvedValue({
      deliveries: [{ id: 'd-1', event: 'ingest.run.completed', payload: {} }],
      nextCursor: null,
    });
    // `webhooks listen` listens for SIGINT on the real process, so forward the signal to it.
    const proc = fakeProcess();
    proc.once('SIGINT', () => process.emit('SIGINT', 'SIGINT'));
    const { deps } = harness(client, { stdout: () => proc.stdout.emit('error', epipe) });
    expect(await runCli(['webhooks', 'listen', '--json'], deps)).toBe(0);
    expect(webhooks.delete).toHaveBeenCalledWith('wh-1');
    expect(proc.exit).not.toHaveBeenCalled();
  });

  it('sends SIGINT once, and only when stdout closes', () => {
    const proc = fakeProcess();
    const cleanUp = jest.fn();
    proc.on('SIGINT', cleanUp);
    proc.stderr.emit('error', epipe);
    expect(cleanUp).not.toHaveBeenCalled();
    proc.stdout.emit('error', epipe);
    proc.stdout.emit('error', epipe);
    expect(cleanUp).toHaveBeenCalledTimes(1);
    expect(proc.exit).not.toHaveBeenCalled();
  });

  it.each(['stdout', 'stderr'] as const)('does not hide any other %s error', (name) => {
    const other = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    expect(() => fakeProcess()[name].emit('error', other)).toThrow('disk full');
  });
});

describe('read-only skill', () => {
  it('forbids every command that writes', () => {
    const note = skillManifest(true).split('## Read-only mode')[1]!;
    const writes = ['webhooks create', 'webhooks delete', 'webhooks rotate', 'trade buy'];
    writes.push('trade sell', 'trade submit', 'trade cancel', 'trade modify', 'billing checkout');
    writes.push('billing subscribe', 'billing portal', 'bridge session create');
    writes.push('agents fork', 'agents halt', 'agents kill');
    writes.push('agents kill-switch engage', 'agents kill-switch reset');
    for (const verb of [...writes, 'bridge session payment']) {
      expect(note).toContain(`\`${verb}\``);
    }
  });
});

describe('credential handling at the CLI boundary', () => {
  it.each(['--api-key', '--private-key', '--api-secret'])(
    'does not echo rejected %s values',
    async (flag) => {
      const { deps, stderr } = harness(mockSdk().client);
      expect(await runCli(['whoami', flag + '=hidden-value'], deps)).toBe(2);
      expect(stderr.join('')).toContain('unknown option');
      expect(stderr.join('')).not.toContain('hidden-value');
    },
  );

  it.each([{ flags: [] }, { flags: ['--json'] }])(
    'cleans upstream error messages with $flags',
    async ({ flags }) => {
      const { client, top } = mockSdk();
      top.fetchVenueMetrics.mockRejectedValueOnce(
        new Error('failed https://user:hidden@example.org/?token=hidden Bearer hidden'),
      );
      const { deps, stdout, stderr } = harness(client);
      expect(await runCli(['venues', 'metrics', ...flags], deps)).toBe(1);
      const text = flags.length ? JSON.parse(stdout.join('')).error.message : stderr.join('');
      expect(text).toContain('failed');
      expect(text).not.toContain('hidden');
    },
  );

  it('redacts a non-2xx JSON error while keeping safe details', async () => {
    const body = JSON.stringify({
      success: false,
      error: {
        code: 'DENIED',
        message: 'Bearer hidden',
        details: {
          authorization: { headers: ['hidden', { value: 'hidden' }] },
          tokenId: 'public',
          nested: [{ api_passphrase: 'hidden', privateKeyPem: 'hidden' }],
        },
      },
    });
    const { deps, stdout } = harness(mockSdk().client, {
      fetch: async () => new Response(body, { status: 403 }),
    });
    expect(await runCli(['status', '--json'], deps)).toBe(1);
    expect(JSON.parse(stdout.join('')).error).toEqual({
      code: 'DENIED',
      message: '[redacted]',
      details: {
        authorization: '[redacted]',
        tokenId: 'public',
        nested: [{ api_passphrase: '[redacted]', privateKeyPem: '[redacted]' }],
      },
    });
  });

  it('redacts a short configured venue passphrase in a diagnostic', async () => {
    const { client, top } = mockSdk();
    top.fetchVenueMetrics.mockRejectedValueOnce(new Error('rejected q7#r'));
    const { deps, stderr } = harness(client, {
      env: { PREDICTEFY_VENUE_CRED_XO_API_PASSPHRASE: 'q7#r' },
    });
    expect(await runCli(['venues', 'metrics'], deps)).toBe(1);
    expect(stderr.join('')).toBe('error: rejected [redacted]\n');
  });

  it('redacts a configured venue secret before clipping human table cells', async () => {
    const secret = 'opaque-' + 'x'.repeat(50);
    const { client, top } = mockSdk();
    top.fetchVenueMetrics.mockResolvedValueOnce([{ message: 'rejected ' + secret }]);
    const { deps, stdout } = harness(client, {
      env: { PREDICTEFY_VENUE_CRED_XO_API_SECRET: secret },
    });
    expect(await runCli(['venues', 'metrics'], deps)).toBe(0);
    expect(stdout.join('')).toContain('rejected [redacted]');
    expect(stdout.join('')).not.toContain('opaque-');
  });

  it('protects escaped secrets without corrupting unrelated JSON numbers', async () => {
    const body =
      '{"success":true,"data":{"id":12345678,"echo":"opaque\\u002dsecret","api_key":"hidden"}}';
    const { deps, stdout } = harness(mockSdk().client, {
      env: { PREDICTEFY_API_KEY: 'opaque-secret', PREDICTEFY_VENUE_CRED_XO_API_KEY: '12345678' },
      takeEnvelope: () => body,
    });
    expect(await runCli(['venues', 'metrics', '--json'], deps)).toBe(0);
    expect(JSON.parse(stdout.join('')).data).toEqual({
      id: 12345678,
      echo: '[redacted]',
      api_key: '[redacted]',
    });
  });
});

it('masks credentials in a rejected flag even when the value contains spaces', async () => {
  const { deps, stderr } = harness(mockSdk().client);
  expect(await runCli(['whoami', "--api-secret=one hidden'suffix"], deps)).toBe(2);
  expect(stderr.join('')).not.toMatch(/hidden|suffix/);
});

it('keeps large IDs byte-exact beside redacted credentials', async () => {
  const body =
    '{ "success": true, "data": { "id": 9007199254740993, "positionId": "98765432109876543210", "apiKey": "hidden", "authToken": "jwt-hidden", "bearerToken": "bearer-hidden" } }';
  const { deps, stdout } = harness(mockSdk().client, { takeEnvelope: () => body });
  expect(await runCli(['venues', 'metrics', '--json'], deps)).toBe(0);
  expect(stdout.join('')).toBe(
    body
      .replace('"hidden"', '"[redacted]"')
      .replace('"jwt-hidden"', '"[redacted]"')
      .replace('"bearer-hidden"', '"[redacted]"'),
  );
});

it('redacts Predict.fun authToken in human output while keeping positionId visible', () => {
  const rendered = formatHuman({
    protocol: 'PREDICT',
    positionId: '98765432109876543210',
    authToken: 'eyJhbGciOiJIUzI1NiJ9.payload.sig',
    bearerToken: 'secret-bearer',
  });
  expect(rendered).toContain('protocol: PREDICT');
  expect(rendered).toContain('positionId: 98765432109876543210');
  expect(rendered).toContain('authToken: [redacted]');
  expect(rendered).toContain('bearerToken: [redacted]');
  expect(rendered).not.toContain('eyJhbGciOiJIUzI1NiJ9');
  expect(rendered).not.toContain('secret-bearer');
});

describe('direct JSON output', () => {
  it('keeps numeric sizes intact in raw watch frames', async () => {
    const controller = new AbortController();
    const { client, watch } = mockSdk();
    watch.watchOrderBook.mockImplementation((_params, callback) => {
      (callback as (frame: unknown) => void)({ size: 12345678, apiKey: 'hidden' });
      controller.abort();
      return () => {};
    });
    const { deps, stdout } = harness(client, {
      signal: controller.signal,
      env: { PREDICTEFY_VENUE_CRED_XO_API_KEY: '12345678' },
    });
    expect(await runCli(['watch', 'orderbook', 'm1', '--venue', 'xo', '--raw'], deps)).toBe(0);
    expect(JSON.parse(stdout.join(''))).toEqual({ size: 12345678, apiKey: '[redacted]' });
  });

  it('keeps booleans intact in the trade doctor report', async () => {
    const { client, exec } = mockSdk();
    exec.execListVenues.mockResolvedValueOnce([
      {
        venue: 'xo',
        submit: true,
        gating: { armed: true, geoRestricted: false, artifactBounds: true },
        readiness: { buildable: true },
      },
    ]);
    const { deps, stdout } = harness(client, {
      env: { ...EXEC_ENV, PREDICTEFY_VENUE_CRED_XO_API_PASSPHRASE: 'true' },
    });
    expect(await runCli(['trade', 'doctor', '--json'], deps)).toBe(0);
    expect(JSON.parse(stdout.join('')).venues[0].armed).toBe(true);
  });
});
