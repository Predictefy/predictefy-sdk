// TA1L Check 7: CLI error redaction parity with the TypeScript and Python SDKs.
// The configured key is masked first, unrelated credential tokens use a strict left boundary,
// and sensitive `details` fields are hidden at any depth across every HTTP error status.
import { describe, expect, it } from '@jest/globals';
import { errorDetails, redactErrorText } from '../src/output.js';
import { redactLiveText } from '../src/commands/agents-live.js';
import { runCli } from '../src/index.js';

const RUN_ID = '0b7e4c1a-3f52-4d8e-9c60-5a1b2c3d4e5f';
// A key whose `pfy_` prefix rule would stop at the dot. Masking it first hides `.tail` too.
const SUFFIX_KEY = 'pfy_abcdefgh.tail';
const KEY_TAIL = '.tail';
const BEARER_SECRET = 'opaque-bearer-ta1l-7a6b5c4d';
const RELAY_LINK_SECRET = 'relay_link_9f8e7d6c5b4a';
const PFY_RELAY_SECRET = 'pfy_relay_1a2b3c4d5e6f';
const SK_SECRET = 'sk_unrelated0token77';
const PFY_SECRET = 'pfy_unrelated0token88';
const SURVIVORS: readonly string[] = ['risk_limit_exceeded', 'task_12345678', 'ask_price_cents'];

const SENSITIVE_KEYS: readonly string[] = [
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'apiKey',
  'api_key',
  'token',
  'sessionToken',
  'session_token',
  'secret',
  'password',
  'passphrase',
  'privateKey',
  'private_key',
  'relayCode',
  'relay_code',
  'linkCode',
  'link_code',
  'signature',
];

/** A value no token rule recognizes, so only the field name can hide it. */
const fieldSecret = (key: string) => `plain-${key.replace(/[^A-Za-z]/g, '')}-value-q7`;
const TOKEN_SECRETS: readonly string[] = [
  SUFFIX_KEY,
  KEY_TAIL,
  BEARER_SECRET,
  RELAY_LINK_SECRET,
  PFY_RELAY_SECRET,
  SK_SECRET,
  PFY_SECRET,
];
const ALL_SECRETS: readonly string[] = [...TOKEN_SECRETS, ...SENSITIVE_KEYS.map(fieldSecret)];

function sensitiveDetails(): Record<string, unknown> {
  const flat = Object.fromEntries(SENSITIVE_KEYS.map((key) => [key, fieldSecret(key)]));
  return {
    ...flat,
    reason: SURVIVORS[0],
    taskId: SURVIVORS[1],
    field: SURVIVORS[2],
    nested: { deeper: [{ ...flat, reason: SURVIVORS[0] }] },
  };
}

function errorBody(status: number): Record<string, unknown> {
  return {
    ok: false,
    success: false,
    error: {
      code: `LIVE_REFUSED_${status}`,
      message:
        `key ${SUFFIX_KEY} refused; upstream sent Bearer ${BEARER_SECRET}; ` +
        `relay ${RELAY_LINK_SECRET} ${PFY_RELAY_SECRET} ${SK_SECRET} ${PFY_SECRET}; ` +
        `reasons ${SURVIVORS.join(' ')}`,
      details: sensitiveDetails(),
    },
  };
}

interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

async function run(args: readonly string[], status: number): Promise<RunResult> {
  let stdout = '';
  let stderr = '';
  const exitCode = await runCli([...args], {
    env: { PREDICTEFY_API_URL: 'https://api.example.test', PREDICTEFY_API_KEY: SUFFIX_KEY },
    homedir: () => '/nonexistent-predictefy-home',
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    fetch: async () => Response.json(errorBody(status), { status }),
  });
  return { exitCode, stdout, stderr };
}

function expectRedacted(output: string): void {
  for (const secret of ALL_SECRETS) expect(output).not.toContain(secret);
  expect(output).toMatch(/\[redacted\]/i);
}

const STATUSES: readonly number[] = [401, 403, 409, 429, 500];
const COMMANDS: readonly (readonly string[])[] = [
  ['agents', 'live', 'eligibility'],
  ['agents-live', 'reconciliation', RUN_ID],
];

describe('TA1L CLI error redaction parity across HTTP error statuses', () => {
  for (const command of COMMANDS) {
    for (const status of STATUSES) {
      it(`${command.join(' ')} redacts keys, tokens, and details on HTTP ${status}`, async () => {
        const human = await run(command, status);
        expect(human.exitCode).toBe(1);
        expect(human.stdout).toBe('');
        expectRedacted(human.stderr);
        for (const word of SURVIVORS) expect(human.stderr).toContain(word);

        const json = await run([...command, '--json'], status);
        expect(json.exitCode).toBe(1);
        expect(json.stderr).toBe('');
        expectRedacted(json.stdout);
        const parsed: unknown = JSON.parse(json.stdout);
        const text = JSON.stringify(parsed);
        for (const word of SURVIVORS) expect(text).toContain(word);
        for (const key of SENSITIVE_KEYS) expect(text).toContain(`"${key}":"[redacted]"`);
      });
    }
  }

  it('SDK-backed commands redact the server body and message on every status', async () => {
    for (const status of STATUSES) {
      const json = await run(['markets', 'list', '--json'], status);
      expect(json.exitCode).toBe(1);
      expectRedacted(json.stdout);
      for (const word of SURVIVORS) expect(json.stdout).toContain(word);
      for (const key of SENSITIVE_KEYS) expect(json.stdout).toContain(`"${key}":"[redacted]"`);

      const human = await run(['markets', 'list'], status);
      expect(human.exitCode).toBe(1);
      for (const secret of TOKEN_SECRETS) expect(human.stderr).not.toContain(secret);
    }
  });
});

// Token-shaped JSON field names. Only key redaction can hide them, because their values are plain.
// No name ends in `token`, because that suffix is a credential field whose value is hidden too.
const KEY_TOKENS: readonly string[] = [
  SUFFIX_KEY,
  'pfy_fieldname0opaque11',
  'sk_fieldname0opaque22',
  'relay_link_field33',
  'pfy_relay_field44',
];
const KEY_SURVIVORS: readonly string[] = [
  'risk_limit_exceeded',
  'ask_price_cents',
  'task_12345678',
];

function tokenKeyedFields(): Record<string, unknown> {
  return {
    ...Object.fromEntries(KEY_TOKENS.map((key, index) => [key, `plain-visible-${index}`])),
    ...Object.fromEntries(KEY_SURVIVORS.map((key) => [key, `survivor-${key}`])),
    ...Object.fromEntries(SENSITIVE_KEYS.map((key) => [key, fieldSecret(key)])),
  };
}

async function runBody(
  args: readonly string[],
  body: Record<string, unknown>,
  status: number,
  apiKey: string = SUFFIX_KEY,
): Promise<RunResult> {
  let stdout = '';
  let stderr = '';
  const exitCode = await runCli([...args], {
    env: { PREDICTEFY_API_URL: 'https://api.example.test', PREDICTEFY_API_KEY: apiKey },
    homedir: () => '/nonexistent-predictefy-home',
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    fetch: async () => Response.json(body, { status }),
  });
  return { exitCode, stdout, stderr };
}

describe('TA1L CLI --json redacts token-shaped and sensitive field names', () => {
  const nested = () => ({ ...tokenKeyedFields(), deeper: [{ ...tokenKeyedFields() }] });
  const bodies: readonly (readonly [string, number, Record<string, unknown>])[] = [
    ['success', 200, { ok: true, success: true, data: nested() }],
    [
      'error',
      409,
      {
        ok: false,
        success: false,
        error: { code: 'LIVE_REFUSED', message: 'no', details: nested() },
      },
    ],
  ];
  for (const command of COMMANDS) {
    for (const [label, status, body] of bodies) {
      it(`${command.join(' ')} --json hides field names on a ${label} body`, async () => {
        const out = await runBody([...command, '--json'], body, status);
        expect(out.stderr).toBe('');
        expect(out.exitCode).toBe(status === 200 ? 0 : 1);
        const text = JSON.stringify(JSON.parse(out.stdout));
        for (const key of KEY_TOKENS) expect(text).not.toContain(key);
        expect(text).not.toContain(KEY_TAIL);
        for (const key of SENSITIVE_KEYS) {
          expect(text).not.toContain(fieldSecret(key));
          expect(text).toContain(`"${key}":"[redacted]"`);
        }
        // Snake_case names that merely contain a prefix keep their name and value.
        for (const key of KEY_SURVIVORS) expect(text).toContain(`"${key}":"survivor-${key}"`);
        expect(text).toMatch(/"\[redacted\]"\s*:|"\[REDACTED\]"\s*:/);
        // Names that redact to one marker get numbered suffixes, so no value is lost.
        // Each value appears once at the top level and once in `deeper`.
        KEY_TOKENS.forEach((_, index) => {
          expect(text.split(`"plain-visible-${index}"`).length - 1).toBe(2);
        });
        expect(text).toMatch(/"\[(?:redacted|REDACTED)\]#2"\s*:"plain-visible-\d"/);
      });
    }
  }
});

// A configured key that is itself 64 lowercase hex digits looks like a public digest.
const HEX_KEY = 'a'.repeat(64);
const PUBLIC_HASH = '0123456789abcdef'.repeat(4);

describe('TA1L CLI masks a configured key before the public hash exemption', () => {
  for (const command of COMMANDS) {
    it(`${command.join(' ')} --json redacts a 64-hex key echoed as definitionHash`, async () => {
      const body = {
        ok: true,
        success: true,
        data: { definitionHash: HEX_KEY, termsHash: PUBLIC_HASH, nested: { hash: HEX_KEY } },
      };
      const out = await runBody([...command, '--json'], body, 200, HEX_KEY);
      expect(out.stderr).toBe('');
      expect(out.exitCode).toBe(0);
      const text = JSON.stringify(JSON.parse(out.stdout));
      expect(text).not.toContain(HEX_KEY);
      expect(text).toContain('"definitionHash":"[redacted]"');
      // A real digest that is not the configured key stays visible for approval.
      expect(text).toContain(`"termsHash":"${PUBLIC_HASH}"`);
    });
  }
});

const CODE_PARAMS: readonly string[] = [
  'relayCode',
  'relay_code',
  'linkCode',
  'link_code',
  'pairingCode',
  'pairing_code',
];

describe('TA1L CLI redacts opaque pairing codes in error URLs', () => {
  it('redactErrorText hides relay, link, and pairing code query parameters', () => {
    for (const name of CODE_PARAMS) {
      expect(redactErrorText(`see https://example.test/connect?${name}=opaque123`)).toBe(
        `see https://example.test/connect?${name}=[redacted]`,
      );
      expect(redactErrorText(`https://example.test/connect?a=1&${name}=opaque123#x`)).toBe(
        `https://example.test/connect?a=1&${name}=[redacted]#x`,
      );
    }
  });

  for (const command of COMMANDS) {
    it(`${command.join(' ')} hides codes in an error message URL`, async () => {
      const message = CODE_PARAMS.map(
        (name, index) => `https://example.test/connect?${name}=opaque${index}code`,
      ).join(' ');
      const body = { ok: false, success: false, error: { code: 'LIVE_REFUSED', message } };
      for (const args of [command, [...command, '--json']]) {
        const out = await runBody(args, body, 409);
        expect(out.exitCode).toBe(1);
        const output = out.stdout + out.stderr;
        CODE_PARAMS.forEach((name, index) => {
          expect(output).not.toContain(`opaque${index}code`);
          expect(output).toContain(`${name}=[redacted]`);
        });
      }
    });
  }
});

describe('TA1L CLI redaction primitives', () => {
  it('masks the configured key before any prefix rule can split off its suffix', () => {
    const out = redactLiveText(`denied for ${SUFFIX_KEY} and Bearer ${BEARER_SECRET}`, [
      SUFFIX_KEY,
    ]);
    expect(out).not.toContain(KEY_TAIL);
    expect(out).not.toContain(BEARER_SECRET);
    expect(out).toBe('denied for [redacted] and [redacted]');
  });

  it('redacts unrelated pfy_, sk_, relay_link_, and pfy_relay_ tokens at a real boundary', () => {
    const out = redactErrorText(
      `a ${PFY_SECRET} b (${SK_SECRET}) c="${RELAY_LINK_SECRET}" d=${PFY_RELAY_SECRET}`,
    );
    expect(out).toBe('a [REDACTED] b ([REDACTED]) c="[REDACTED]" d=[REDACTED]');
  });

  it('never corrupts snake_case words that contain a token prefix', () => {
    const words = [
      ...SURVIVORS,
      'desk_12345678',
      'mypfy_abcdefghij',
      'xrelay_link_abc',
      'apfy_relay_abc',
    ].join(' ');
    expect(redactErrorText(words)).toBe(words);
    expect(redactLiveText(words, [SUFFIX_KEY])).toBe(words);
  });

  it('hides every sensitive details key at any depth and fails closed on cycles', () => {
    let deep: Record<string, unknown> = { token: 'deep-token-value', reason: SURVIVORS[0] };
    for (let i = 0; i < 100; i += 1) deep = { child: deep };
    const copy = errorDetails({ details: { ...sensitiveDetails(), deep } });
    expect(copy).toBeDefined();
    const text = JSON.stringify(copy);
    for (const key of SENSITIVE_KEYS) expect(text).not.toContain(fieldSecret(key));
    expect(text).not.toContain('deep-token-value');
    expect(text).toContain(SURVIVORS[0]);
    expect(copy?.reason).toBe(SURVIVORS[0]);

    // A cycle or a stack-exhausting branch drops the details, never the error being reported.
    const cyclic: Record<string, unknown> = { password: 'cyclic-secret' };
    cyclic.self = cyclic;
    expect(errorDetails({ details: cyclic })).toBeUndefined();
    let abyss: Record<string, unknown> = { secret: 'abyss-secret' };
    for (let i = 0; i < 200_000; i += 1) abyss = { child: abyss };
    expect(errorDetails({ details: abyss })).toBeUndefined();
  });

  it('fails closed on adversarial details shapes', () => {
    expect(errorDetails(null)).toBeUndefined();
    expect(errorDetails({ details: null })).toBeUndefined();
    expect(errorDetails({ details: [1, 2] })).toBeUndefined();
    expect(errorDetails({ details: 'token=abc' })).toBeUndefined();
    // Sparse arrays become JSON nulls, extreme floats become null, and bigint fails closed.
    const sparse: unknown[] = [];
    sparse[2] = { password: 'sparse-secret' };
    const copy = errorDetails({ details: { sparse, huge: Number.MAX_VALUE, nan: Number.NaN } });
    expect(JSON.stringify(copy)).toBe(
      `{"sparse":[null,null,{"password":"[redacted]"}],"huge":${Number.MAX_VALUE},"nan":null}`,
    );
    expect(errorDetails({ details: { amount: 1n } })).toBeUndefined();
    expect(errorDetails({ details: { '': '', ' ': 'blank-id' } })).toEqual({
      '': '',
      ' ': 'blank-id',
    });
  });
});
