// agents-ta3.test.ts: `agents preview-backtest`, `agents clone`, `agents halt --flatten`, automatic
// previews and the default live caps. It checks the exact request, that a refused input sends
// nothing, the printed results, and redaction.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  AUTO_PREVIEW_STATUSES,
  formatAutoPreview,
  parseAutoPreview,
} from '../src/agents-auto-preview.js';
import {
  formatClone,
  formatFlatten,
  formatPreviewBacktest,
  templateSlug,
  validatePreviewDefinition,
} from '../src/agents-ta3.js';
import { runCli } from '../src/index.js';

const PORTAL = 'https://portal.example.test';
const TOKEN = 'portal-session-value-1234567890';
const STRATEGY = '6b1f0c52-8d0e-4c57-9a2b-3f7d5e1c9a02';
const HASH = 'a'.repeat(64);
const DEFINITION = { schemaVersion: 3, targets: [], rules: { language: 'pfy-rule@3' } };
const INLINE = JSON.stringify(DEFINITION);
const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/;

const IN_SAMPLE = {
  netPnlMicros: 12_500_000,
  returnBps: 125,
  winRateBps: 6_000,
  maxDrawdownBps: 210,
  totalFeesMicros: 350_000,
  tradeCount: 10,
};
const PREVIEW = {
  previewId: 'preview-1',
  oosMode: 'continuous',
  splitTsMs: 1_798_000_000_000,
  processedThroughTsMs: 1_798_100_000_000,
  truncated: false,
  warmupTruncated: false,
  coveragePctBps: 9_850,
  gapCount: 2,
  denialCounts: { max_exposure: 3 },
  resultHash: HASH,
  summary: {
    window: { startMs: 1_797_900_000_000, endMs: 1_798_100_000_000 },
    oosPct: 30,
    truncationReason: null,
    marksCarried: false,
  },
  inSample: IN_SAMPLE,
  outOfSample: { ...IN_SAMPLE, returnBps: -45, winRateBps: null, tradeCount: 0 },
  equityCurve: [],
  sampleFills: [],
};
const CLONE = {
  strategy: {
    id: STRATEGY,
    name: 'Momentum copy',
    description: 'Buys strength.',
    head: { revision: 1, definitionHash: HASH, definition: { params: { sizeContracts: 5 } } },
  },
  editableDraft: {
    currentDraft: { definition: DEFINITION },
    provenance: { clonedFromSlug: 'momentum-1', clonedFromRevision: 4 },
  },
};

interface Call {
  url: string;
  method: string | undefined;
  headers: Headers;
  body: unknown;
}
const calls: Call[] = [];
let answer: () => Response;
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'predictefy-ta3-'));
  calls.length = 0;
  answer = () => portalOk(PREVIEW);
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({
      url: String(input),
      method: init?.method,
      headers: new Headers(init?.headers),
      body,
    });
    return answer();
  });
});
afterEach(() => {
  jest.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const portalOk = (data: unknown) => Response.json({ ok: true, data });

const agents = (args: string[], env?: Record<string, string>) => cli(['agents', ...args], env);

async function cli(args: string[], env: Record<string, string> = {}) {
  let out = '';
  let err = '';
  const code = await runCli(args, {
    env: { PREDICTEFY_PORTAL_TOKEN: TOKEN, PREDICTEFY_PORTAL_URL: PORTAL, ...env },
    homedir: () => dir,
    stdout: (text) => void (out += text),
    stderr: (text) => void (err += text),
  });
  return { code, out, err };
}

describe('agents preview-backtest', () => {
  it('sends only what the caller set and prints both parts side by side', async () => {
    const { code, out } = await agents(['preview-backtest', '--definition', INLINE]);
    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.url).toBe(`${PORTAL}/api/platform/v1/agents/preview-backtest`);
    expect(calls[0]?.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
    expect(calls[0]?.body).toEqual({ definition: DEFINITION });
    expect(out).toContain('in-sample (70%)');
    expect(out).toContain('held-out (30%)');
    expect(out).toMatch(/return\s+1\.25%\s+-0\.45%/);
    expect(out).toMatch(/win rate\s+60\.00%\s+unknown/);
    expect(out).toMatch(/max drawdown\s+2\.10%\s+2\.10%/);
    expect(out).toMatch(/fees \(USD\)\s+0\.35\s+0\.35/);
    expect(out).toContain('98.50%');
    expect(out).toContain('max_exposure: 3');
    expect(out).toContain('not real returns');
    expect(out).not.toContain('WARNING');
  });

  it('reads a file, forwards the bounds, and passes the envelope through under --json', async () => {
    const file = join(dir, 'definition.json');
    writeFileSync(file, INLINE.padEnd(32 * 1024));
    const args = ['--definition', file, '--window-hours', '168', '--oos-pct', '10', '--json'];
    const { code, out } = await agents(['preview-backtest', ...args]);
    expect(code).toBe(0);
    expect(calls[0]?.body).toEqual({ definition: DEFINITION, windowHours: 168, oosPct: 10 });
    expect(JSON.parse(out)).toEqual({ ok: true, data: PREVIEW });
  });

  it('rejects a file one byte over 32 KB even if parsing would discard the padding', async () => {
    const file = join(dir, 'oversized.json');
    writeFileSync(file, INLINE.padEnd(32 * 1024 + 1));
    const { code, err } = await agents(['preview-backtest', '--definition', file]);
    expect(code).toBe(2);
    expect(err).toContain('--definition must be at most 32 KB');
    expect(calls).toHaveLength(0);
  });

  it('rejects a non-regular file before reading it', async () => {
    const { code, err } = await agents(['preview-backtest', '--definition', dir]);
    expect(code).toBe(2);
    expect(err).toContain('regular file');
    expect(calls).toHaveLength(0);
  });

  it('rejects a file with invalid UTF-8 bytes before JSON parsing', async () => {
    const file = join(dir, 'invalid-utf8.json');
    // Byte 0xFF inside a JSON string would become U+FFFD under non-fatal UTF-8 decoding.
    writeFileSync(
      file,
      Buffer.concat([Buffer.from('{"name":"'), Buffer.from([0xff]), Buffer.from('"}')]),
    );
    const { code, err } = await agents(['preview-backtest', '--definition', file]);
    expect(code).toBe(2);
    expect(err).toContain('--definition file must be valid UTF-8.');
    expect(calls).toHaveLength(0);
  });

  it('warns when the replay stopped early', async () => {
    const summary = { ...PREVIEW.summary, truncationReason: 'max_frames', marksCarried: true };
    answer = () => portalOk({ ...PREVIEW, truncated: true, warmupTruncated: true, summary });
    const { out } = await agents(['preview-backtest', '--definition', INLINE]);
    expect(out).toContain('stopped early (max_frames)');
    expect(out.match(/WARNING/g)).toHaveLength(3);
  });

  it.each([
    ['--window-hours', '0'],
    ['--window-hours', '169'],
    ['--window-hours', '1.5'],
    ['--oos-pct', '9'],
    ['--oos-pct', '51'],
    ['--oos-pct', 'abc'],
  ])('refuses %s %s and sends nothing', async (flag, value) => {
    const { code } = await agents(['preview-backtest', '--definition', INLINE, flag, value]);
    expect([code, calls.length]).toEqual([2, 0]);
  });

  it.each(['', '[]', '{bad', '{"a":1e999}', '{"__proto__":{"a":1}}', '/no/such/file.json'])(
    'refuses the definition %j and sends nothing',
    async (definition) => {
      const { code } = await agents(['preview-backtest', '--definition', definition]);
      expect([code, calls.length]).toEqual([2, 0]);
    },
  );

  it('needs --definition and a Portal session, and refuses --venue', async () => {
    expect((await agents(['preview-backtest'])).code).toBe(2);
    const args = ['preview-backtest', '--definition', INLINE];
    const noSession = await agents(args, { PREDICTEFY_PORTAL_TOKEN: '' });
    expect(noSession.code).toBe(2);
    expect(noSession.err).toContain('PREDICTEFY_PORTAL_TOKEN');
    expect((await agents([...args, '--venue', 'kalshi'])).code).toBe(2);
    expect(calls).toHaveLength(0);
  });

  it('says that a failed preview is safe to repeat', async () => {
    answer = () => Response.json({ ok: false, error: { code: 'RATE_LIMITED' } }, { status: 429 });
    const { code, err } = await agents(['preview-backtest', '--definition', INLINE]);
    expect(code).toBe(1);
    expect(err).toContain('RATE_LIMITED');
    expect(err).toContain('safe to run it again');
  });
});

describe('agents clone', () => {
  beforeEach(() => {
    answer = () => portalOk(CLONE);
  });

  it('sends one keyed request and prints the draft with the next command', async () => {
    const { code, out } = await agents(['clone', 'momentum-1']);
    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.url).toBe(
      `${PORTAL}/api/platform/v1/agents/public/templates/momentum-1/clone`,
    );
    expect(calls[0]?.headers.get('idempotency-key')).toMatch(UUID);
    expect(calls[0]?.body).toEqual({});
    for (const text of [STRATEGY, 'Momentum copy', 'sizeContracts', '--base-revision 1']) {
      expect(out).toContain(text);
    }
    expect(out).toContain('No run was started');
  });

  it('encodes the slug and prints the envelope under --json', async () => {
    const { out } = await agents(['clone', 'a?b#c', '--json']);
    expect(calls[0]?.url).toMatch(/\/templates\/a%3Fb%23c\/clone$/);
    expect(JSON.parse(out)).toEqual({ ok: true, data: CLONE });
  });

  it.each(['', ' ', '.', '..', '../runs', 'a/b', 'a\\b', ' a', 'a b', '%2e%2e', 'a%2Fb', 'a\n'])(
    'refuses the slug %j and sends nothing',
    async (slug) => {
      const { code } = await agents(['clone', slug]);
      expect([code, calls.length]).toEqual([2, 0]);
    },
  );

  it('gives a retry key when the answer is lost, and keeps a key that the caller chose', async () => {
    answer = () => {
      throw new Error('socket closed');
    };
    const lost = await agents(['clone', 'momentum-1']);
    expect(lost.code).toBe(1);
    expect(lost.err).toContain(
      `--idempotency-key ${calls[0]?.headers.get('idempotency-key') ?? 'missing'}`,
    );
    const own = await agents(['clone', 'momentum-1', '--idempotency-key', 'my-key']);
    expect(calls[1]?.headers.get('idempotency-key')).toBe('my-key');
    expect(own.err).not.toContain('To retry safely');
    expect((await agents(['clone', 'momentum-1', '--idempotency-key', 'a b'])).code).toBe(2);
    expect(calls).toHaveLength(2);
  });

  it.each([[[]], [['--json']]])(
    'hides the session and tokens in the answer (%j)',
    async (flags) => {
      // Fake key, assembled at runtime so the public-SDK audit (stripe_live_secret) does not flag the source.
      const stripeShapedKey = ['sk', 'live', 'abcdefgh12345678'].join('_');
      const leak = `echo ${TOKEN} ${stripeShapedKey}`;
      answer = () => portalOk({ ...CLONE, strategy: { ...CLONE.strategy, description: leak } });
      const { code, out, err } = await agents(['clone', 'momentum-1', ...flags]);
      expect(code).toBe(0);
      expect(out + err).not.toContain(TOKEN);
      expect(out + err).not.toContain('sk_live_');
    },
  );
});

describe('agents halt --flatten', () => {
  const RUN = '2c9d4e7a-1b3f-4a5c-8d6e-7f8091a2b3c4';
  const HALT = ['halt', RUN, '--flatten', '--idempotency-key', 'stop-1'];
  const FLATTENING = {
    run: {
      id: RUN,
      mode: 'live',
      status: 'flattening',
      statusReason: 'OWNER_FLATTEN',
      live: { tradingState: 'flattening', haltReason: 'OWNER_FLATTEN' },
    },
    liveCancelSummary: {
      total: 1,
      neverPlaced: 0,
      cancelRequested: 1,
      venueConfirmed: 0,
      filled: 0,
      unresolved: 0,
    },
    positionsLeftOpen: [
      {
        venue: 'kalshi',
        marketId: 'KXBTC-1',
        outcomeId: 'yes',
        sizeMicros: 3_000_000,
        avgCostMicros: 500_000,
      },
    ],
    positionsFinal: false,
    flattening: true,
  };
  beforeEach(() => {
    answer = () => portalOk(FLATTENING);
  });

  it('sends flatten to the live halt route and prints that the run has not stopped', async () => {
    const { code, out, err } = await agents([...HALT, '--confirm', '--reason', 'take profit']);
    expect([code, err]).toEqual([0, '']);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.url).toBe(`${PORTAL}/api/platform/v1/agents/runs/${RUN}/live/halt`);
    expect(calls[0]?.headers.get('idempotency-key')).toBe('stop-1');
    expect(calls[0]?.body).toEqual({ confirm: true, flatten: true, reason: 'take profit' });
    expect(out).toContain('status: flattening');
    expect(out).toContain('tradingState: flattening');
    expect(out).toContain('reason: OWNER_FLATTEN');
    expect(out).toContain('flattening: yes');
    expect(out).toContain('has not stopped yet');
    expect(out).toContain('orders can still be open');
    expect(out).toMatch(/kalshi\s+KXBTC-1\s+yes\s+3\s+0\.5/);
    expect(out).toContain(`agents live status ${RUN}`);
  });

  it('prints the envelope unchanged under --json', async () => {
    const { code, out } = await agents([...HALT, '--confirm', '--json']);
    expect(code).toBe(0);
    expect(calls[0]?.body).toEqual({ confirm: true, flatten: true });
    expect(JSON.parse(out)).toEqual({ ok: true, data: FLATTENING });
  });

  it('needs --confirm and a Portal session, and is named in the help', async () => {
    const unconfirmed = await agents(HALT);
    expect(unconfirmed.code).toBe(2);
    expect(unconfirmed.err).toContain('REAL money');
    const noSession = await agents([...HALT, '--confirm'], { PREDICTEFY_PORTAL_TOKEN: '' });
    expect(noSession.code).toBe(2);
    expect(noSession.err).toContain('PREDICTEFY_PORTAL_TOKEN');
    expect(calls).toHaveLength(0);
    expect((await agents(['halt', '--help'])).out).toContain('--flatten');
    // The parent help must not promise simulation only: this flag sells real positions.
    const help = (await agents(['--help'])).out.replace(/\s+/g, ' ');
    expect(help).not.toContain('simulated only');
    expect(help).toContain('halt --flatten can cancel orders and sell real live positions');
  });

  it('sends no flatten field and keeps the paper route without the flag', async () => {
    const args = ['halt', RUN, '--confirm', '--idempotency-key', 'stop-2', '--json'];
    await agents(args, { PREDICTEFY_API_KEY: 'test-key-1' });
    expect(calls).toHaveLength(1);
    expect(new URL(calls[0]?.url ?? '').pathname).toBe(`/v1/agents/runs/${RUN}/halt`);
    expect(calls[0]?.body).toEqual({ confirm: true });
  });

  it('says that a refused flatten is not confirmed', async () => {
    answer = () => Response.json({ ok: false, error: { code: 'RUN_NOT_ACTIVE' } }, { status: 409 });
    const { code, err } = await agents([...HALT, '--confirm']);
    expect(code).toBe(1);
    expect(err).toContain('RUN_NOT_ACTIVE');
    expect(err).toContain('NOT confirmed');
  });

  it('never reports a flatten or a closed position that the server did not confirm', () => {
    for (const data of [{}, { run: null, positionsLeftOpen: 'x', flattening: 'true' }]) {
      const text = formatFlatten(data, RUN);
      expect(text).toContain('flattening: unknown');
      expect(text).toContain('did not confirm the flatten');
      expect(text).toContain('Positions still open: unknown');
    }
    const done = formatFlatten({ flattening: false, positionsLeftOpen: [] }, RUN);
    expect(done).toContain('not flattening');
    expect(done).toContain('none reported');
  });
});

describe('automatic preview of an assistant answer', () => {
  const RESULTS = {
    previewId: 'auto-1',
    oosMode: 'continuous',
    windowHours: 72,
    splitTsMs: 1_798_000_000_000,
    inSample: IN_SAMPLE,
    outOfSample: { ...IN_SAMPLE, returnBps: -45 },
    totalFeesMicros: 700_000,
    coveragePctBps: 9_850,
    truncated: false,
    sampleFills: [],
  };
  const reply = (autoPreview: unknown) => ({
    reply: { kind: 'draft', text: 'Ready.', autoPreview },
  });

  it('prints the results of an attached preview', () => {
    const data = reply({ status: 'attached', preview: RESULTS });
    expect(parseAutoPreview(data)).toEqual({ status: 'attached', reason: null, preview: RESULTS });
    const text = formatAutoPreview(data);
    expect(text).toContain('Automatic preview: done');
    expect(text).toMatch(/return\s+1\.25%\s+-0\.45%/);
    expect(text).toContain('not real returns');
    expect(text).not.toContain('WARNING');
  });

  it('prints why there is no preview when the budget is used up', () => {
    const auto = { status: 'budget_exhausted', reason: 'budget_exhausted', preview: null };
    expect(parseAutoPreview(reply(auto))).toEqual(auto);
    const text = formatAutoPreview(reply(auto));
    expect(text).toContain('used up its preview budget');
    expect(text).toContain('reason: budget_exhausted');
    expect(text).toContain('agents preview-backtest');
    expect(text).not.toContain('in-sample');
  });

  it.each(AUTO_PREVIEW_STATUSES)('accepts the status %s with a null preview', (status) => {
    const data = reply({ status, preview: null });
    expect(parseAutoPreview(data)).toEqual({ status, reason: null, preview: null });
    expect(formatAutoPreview(data)).toContain('Automatic preview: ');
    expect(formatAutoPreview(data)).not.toMatch(/undefined|in-sample/);
  });

  it('prints nothing without a preview, and never results for a malformed one', () => {
    for (const data of [null, undefined, [], {}, { reply: null }, reply(null)]) {
      expect(formatAutoPreview(data)).toBe('');
    }
    for (const bad of ['x', [], {}, { status: 'ATTACHED', preview: RESULTS }, { status: 1 }]) {
      expect(parseAutoPreview(reply(bad))).toEqual({
        status: 'unknown',
        reason: null,
        preview: null,
      });
    }
    expect(parseAutoPreview(reply({ status: 'failed', preview: RESULTS }))?.preview).toBeNull();
    expect(formatAutoPreview(reply({ status: 'attached', preview: [] }))).toContain('no results');
    const odd = { inSample: null, splitTsMs: 1e300 };
    const text = formatAutoPreview(reply({ status: 'attached', preview: odd }));
    expect(text).toMatch(/return\s+unknown\s+unknown/);
  });

  // Both commands send the same request, so both must print the preview without --json.
  describe.each([
    ['agents propose', ['agents', 'propose']],
    ['agents-v2 assistant propose', ['agents-v2', 'assistant', 'propose', '--new-agent']],
  ])('in the text output of %s', (_name, command) => {
    const propose = async (auto: unknown) => {
      answer = () => portalOk({ ...reply(auto), proposal: null });
      const { code, out } = await cli([
        ...command,
        ...['--message', 'buy dips', '--idempotency-key', 'ask-1'],
      ]);
      expect(code).toBe(0);
      expect(calls).toHaveLength(1);
      expect(out).toContain('Ready.');
      return out;
    };

    it('prints the results of an attached preview', async () => {
      const out = await propose({ status: 'attached', preview: RESULTS });
      expect(out).toContain('Automatic preview: done');
      expect(out).toMatch(/return\s+1\.25%\s+-0\.45%/);
      expect(out).toContain('not real returns');
    });

    it.each([
      ['budget_exhausted', 'budget_exhausted', 'used up its preview budget'],
      ['skipped', 'no_history', 'Automatic preview: skipped'],
      ['invalid_draft', 'bad_target', 'the draft is not valid'],
      ['failed', 'timeout', 'Automatic preview: failed'],
    ])('prints the reason and no results for %s', async (status, reason, words) => {
      const out = await propose({ status, reason, preview: null });
      expect(out).toContain(words);
      expect(out).toContain(`reason: ${reason}`);
      expect(out).not.toContain('in-sample');
    });

    it('prints nothing about a preview when the answer has none', async () => {
      expect(await propose(undefined)).not.toContain('Automatic preview');
    });
  });

  it.each([
    [{ status: 'attached', preview: RESULTS }],
    [{ status: 'budget_exhausted', reason: 'budget_exhausted', preview: null }],
  ])('keeps the exact shape under --json (%#)', async (auto) => {
    const data = { ...reply(auto), proposal: null };
    answer = () => portalOk(data);
    const args = ['propose', '--message', 'buy dips', '--idempotency-key', 'ask-1', '--json'];
    const { code, out } = await agents(args);
    expect(code).toBe(0);
    expect(JSON.parse(out)).toEqual({ ok: true, data });
  });
});

describe('default live caps', () => {
  it('prints the default caps that live eligibility returns', async () => {
    const defaultCaps = {
      maxOrderUsd: '5',
      maxOpenExposureUsd: '25',
      maxDailySpendUsd: '50',
      maxDailyLossUsd: '10',
      maxOrdersPerMinute: 6,
      maxOpenOrders: 4,
    };
    answer = () => portalOk({ eligible: true, defaultCaps });
    const { code, out } = await agents(['live', 'eligibility'], {
      PREDICTEFY_API_KEY: 'test-key-1',
    });
    expect(code).toBe(0);
    expect(out).toContain('defaultCaps');
    for (const [name, value] of Object.entries(defaultCaps)) {
      expect(out).toMatch(new RegExp(`${name}\\W+${value}\\b`));
    }
  });
});

describe('boundary helpers', () => {
  it('refuses malformed definitions without throwing', () => {
    let deep: unknown = {};
    for (let i = 0; i < 40; i += 1) deep = { deep };
    const bad = [
      null,
      undefined,
      1,
      'x',
      [],
      { a: NaN },
      { a: [Infinity] },
      { a: 'x'.repeat(33_000) },
    ];
    for (const value of [...bad, deep, JSON.parse('{"a":{"constructor":1}}')]) {
      expect(validatePreviewDefinition(value).ok).toBe(false);
    }
    const sparse: unknown[] = [];
    sparse[3] = 1;
    expect(validatePreviewDefinition({ a: sparse, b: null, c: 1e300 }).ok).toBe(true);
    expect(() => templateSlug('x'.repeat(101))).toThrow();
  });

  it('prints unknown for missing or malformed results, and never a zero', () => {
    const odd = { inSample: [], outOfSample: { returnBps: 'x' }, splitTsMs: 1e300, summary: null };
    for (const data of [{}, odd]) {
      const text = formatPreviewBacktest(data);
      expect(text).toMatch(/return\s+unknown\s+unknown/);
      expect(text).toContain('did not say whether');
    }
    expect(formatClone({ strategy: null, editableDraft: [] })).toContain('private draft');
  });
});
