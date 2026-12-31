// TA1L (agents-v1.3) live execution CLI commands: all 19 operations from agents-contract/live.mjs.
import { randomUUID } from 'node:crypto';
import { Option, type Command } from 'commander';
import { isConfigSecretField, redactSecretTokens } from '../config-redact.js';
import { distinctKey, formatHuman, formatTable, redactErrorText } from '../output.js';

const USD_RE = /^(0|[1-9][0-9]{0,8})(\.[0-9]{1,6})?$/;
const KEY_RE = /^[!-+.-~-]{1,200}$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const SECRET_RE =
  /(?:secret|password|passphrase|apikey|privatekey|signingkey|token|authorization|cookie|signature|idempotencykey|intentkey|linkcode|relaycode|pairingcode|credentialid|auth|keymaterial|mnemonic|seedphrase)/i;
const ORDER_STATES = new Set(
  'reserved,dispatching,working,partially_filled,unknown,filled,canceled,expired,rejected,not_placed'.split(
    ',',
  ),
);
const RECEIPT_STATES = new Set(['open', 'pending', 'complete']);
const CANCEL_COLS = 'total,neverPlaced,cancelRequested,venueConfirmed,filled,unresolved'.split(',');
const CAPS_F =
  '--max-order-usd <u1>,--max-open-exposure-usd <u2>,--max-daily-spend-usd <u3>,--max-daily-loss-usd <u4>,--max-orders-per-minute <n1>,--max-open-orders <n2>';
const RUN_F = `${CAPS_F},--revision <n>,--bindings <ids>,--leg-policy <m>,--max-unhedged-usd <u>,--max-unwind-loss-usd <u>,--hedge-timeout-ms <ms>,--idempotency-key <k>`;
const TERMS_HINT =
  'Run `predictefy agents live eligibility` to get currentTermsVersion and currentTermsHash.';
const VERSION_RULE = `must be 1 to 64 characters. ${TERMS_HINT}`;
const HASH_RULE = `must be 64 lowercase hex characters. ${TERMS_HINT}`;
const W_F = '--confirm,--idempotency-key <k>';
const P_F = '--limit <n>,--cursor <c>';
const F = {
  consent: `--terms-version <v>,--terms-hash <h>,--acknowledge <t>,${W_F}`,
  limits: `${CAPS_F},${W_F}`,
  binding: `--lane <l>,--venue <v>,--credential-id <id>,--relay-id <id>,--link-code <c>,${W_F}`,
  relay: `--name <n>,--base-url <u>,--key-id <k>,--public-key <p>,${W_F}`,
  ready: `${RUN_F},--strategy-id <id>`,
  start: `${RUN_F},--readiness-id <id>,--confirm`,
  orders: `${P_F},--state <s>,--receipts-state <r>`,
};

export interface AgentsLiveDeps {
  baseUrl: () => string;
  getApiKey?: () => Promise<string | undefined> | string | undefined;
  key?: () => Promise<string | undefined>;
  fetch?: typeof fetch;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  setExitCode: (code: number) => void;
  userAgent?: string;
  signal?: AbortSignal;
  apiPrefix?: string;
  generateIdempotencyKey?: () => string;
  knownSecrets?: () => readonly string[];
}
export interface LiveCaps {
  maxOrderUsd: string;
  maxOpenExposureUsd: string;
  maxDailySpendUsd: string;
  maxDailyLossUsd: string;
  maxOrdersPerMinute: number;
  maxOpenOrders: number;
}
export type LiveCapsPatch = Partial<LiveCaps>;
export type LiveLegPolicy =
  | { mode: 'single_venue' }
  | {
      mode: 'bounded_multi_leg';
      maxUnhedgedUsd: string;
      hedgeTimeoutMs: number;
      maxUnwindLossUsd: string;
    };

class FailClosedError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}
type OptMap = Record<string, unknown>;
type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';
interface LiveReq {
  method: HttpMethod;
  path: string;
  query?: Record<string, string>;
  body?: OptMap;
  idempotencyKey?: string;
  extraSecrets?: readonly string[];
}

const isRec = (v: unknown): v is OptMap => typeof v === 'object' && v !== null && !Array.isArray(v);
function fail(code: string, msg: string): never {
  throw new FailClosedError(code, msg);
}
const isJson = (cmd: Command) => cmd.optsWithGlobals<{ json?: boolean }>().json === true;
const encId = (raw: unknown, label: string) => encodeURIComponent(validatePathId(raw, label));
const matchStr = (raw: unknown, re: RegExp, msg: string) =>
  typeof raw === 'string' && re.test(raw) ? raw : fail('VALIDATION', msg);
const enumStr = (raw: unknown, set: ReadonlySet<string>, flag: string) =>
  typeof raw === 'string' && set.has(raw) ? raw : fail('VALIDATION', `Invalid ${flag}.`);
const confirmReq = (o: OptMap, effect: string) => {
  if (o.confirm !== true) fail('CONFIRMATION_REQUIRED', `${effect} Repeat with --confirm.`);
};
const mkReq = (
  m: HttpMethod,
  path: string,
  o?: OptMap,
  body?: OptMap,
  sec?: string[],
): LiveReq => ({
  method: m,
  path,
  body,
  idempotencyKey: o && typeof o.idempotencyKey === 'string' ? o.idempotencyKey : undefined,
  extraSecrets: sec,
});

/** Deterministic USD decimal string to micro-USD BigInt parser (no floating point). */
export function parseUsdToMicros(value: unknown): bigint | null {
  if (typeof value !== 'string' || !USD_RE.test(value)) return null;
  const dot = value.indexOf('.');
  const whole = dot === -1 ? value : value.slice(0, dot);
  const frac = dot === -1 ? '' : value.slice(dot + 1);
  return BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, '0'));
}

export function validatePathId(raw: unknown, label = 'id'): string {
  const ok =
    typeof raw === 'string' &&
    raw.length > 0 &&
    raw === raw.trim() &&
    !/\p{Cc}|[/\\]|\.\.|BEGIN [A-Z ]*PRIVATE KEY/iu.test(raw) &&
    ID_RE.test(raw);
  return ok ? raw : fail('INVALID_ID', `Invalid ${label}: expected safe 1-128 char identifier.`);
}

export function validateIdempotencyKey(raw: unknown): string {
  return typeof raw === 'string' && KEY_RE.test(raw) && !/^(undefined|null)$/i.test(raw)
    ? raw
    : fail('INVALID_IDEMPOTENCY_KEY', 'Invalid --idempotency-key value.');
}

export function resolveIdempotencyKey(
  explicit: unknown,
  generate: () => string = randomUUID,
): string {
  if (explicit !== undefined) return validateIdempotencyKey(explicit);
  return validateIdempotencyKey(generate());
}

const ENVELOPE_KEYS = new Set(['ok', 'success', 'data', 'error', 'code', 'message']);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function collectSecretForms(extraSecrets: readonly string[]): string[] {
  const forms = new Set<string>();
  for (const raw of extraSecrets) {
    if (typeof raw !== 'string' || raw.trim().length === 0) continue;
    forms.add(raw);
    const jsonEscaped = JSON.stringify(raw).slice(1, -1);
    if (jsonEscaped.length > 0) forms.add(jsonEscaped);
    try {
      const urlEncoded = encodeURIComponent(raw);
      if (urlEncoded.length > 0) forms.add(urlEncoded);
    } catch {
      // Ignore malformed surrogate sequences and keep the raw form.
    }
  }
  return [...forms].sort((a, b) => b.length - a.length);
}

/** True when the text holds a configured secret in any form `redactLiveText` masks. A public
 *  hash exemption checks this first, so a 64-hex API key cannot pass as a digest. */
export function containsSecret(text: string, extraSecrets: readonly string[]): boolean {
  const lower = text.toLowerCase();
  return collectSecretForms(extraSecrets).some((form) => lower.includes(form.toLowerCase()));
}

/** Masks the configured secrets first, so a key such as `pfy_abcdefgh.tail` is replaced whole
 *  before a token-prefix rule can split it and leave `.tail` behind. */
export function redactLiveText(text: string, extraSecrets: readonly string[] = []): string {
  let clean = text;
  const forms = collectSecretForms(extraSecrets);
  if (forms.length > 0) {
    // Match existing markers too, so a short secret such as `e` cannot split `[redacted]`.
    const pattern = new RegExp('\\[redacted\\]|' + forms.map(escapeRegExp).join('|'), 'gi');
    clean = clean.replace(pattern, '[redacted]');
  }
  return redactSecretTokens(redactErrorText(clean));
}

function redactValue(value: unknown, sec: readonly string[], depth = 0): unknown {
  if (depth > 16) return '[redacted]';
  if (typeof value === 'string') return redactLiveText(value, sec);
  if (typeof value === 'number' || typeof value === 'bigint') {
    const text = String(value);
    return sec.some((s) => s.trim().length > 0 && s.toLowerCase() === text.toLowerCase())
      ? '[redacted]'
      : value;
  }
  if (Array.isArray(value)) return value.map((i) => redactValue(i, sec, depth + 1));
  if (!isRec(value)) return value;
  const out: OptMap = {};
  const used = new Set<string>();
  for (const [k, v] of Object.entries(value)) {
    const safeKey = distinctKey(ENVELOPE_KEYS.has(k) ? k : redactLiveText(k, sec), used);
    if (isConfigSecretField(k) || SECRET_RE.test(k.replace(/[-_ ]/g, '')))
      out[safeKey] = '[redacted]';
    else if (
      typeof v === 'string' &&
      /hash$/i.test(k) &&
      SHA256_RE.test(v) &&
      !containsSecret(v, sec)
    )
      out[safeKey] = v;
    else out[safeKey] = redactValue(v, sec, depth + 1);
  }
  return out;
}

function usd(raw: unknown, flag: string, allowZero = false): string {
  const m = parseUsdToMicros(raw);
  if (typeof raw !== 'string' || m === null || (allowZero ? m < 0n : m <= 0n))
    fail('INVALID_CAP', `${flag} must be a ${allowZero ? 'non-negative' : 'positive'} USD.`);
  return raw;
}

function intRange(raw: unknown, min: number, max: number, flag: string): number {
  const dig = typeof raw === 'string' && /^\d+$/.test(raw);
  const n = typeof raw === 'number' ? raw : dig ? Number(raw) : NaN;
  return Number.isSafeInteger(n) && n >= min && n <= max
    ? n
    : fail('INVALID_INT', `${flag}: ${min}..${max}.`);
}

function line(raw: unknown, max: number, flag: string): string {
  const t = typeof raw === 'string' ? raw.trim() : '';
  return t && Array.from(t).length <= max && !/\p{Cc}/u.test(t) ? t : fail('VALIDATION', flag);
}

function parseReason(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  const t = typeof raw === 'string' ? raw.trim() : fail('VALIDATION', 'Invalid --reason.');
  if (t.includes('\0') || Array.from(t).length > 200) fail('VALIDATION', 'Invalid --reason.');
  return t || undefined;
}

function parseCapsPatch(o: OptMap): LiveCapsPatch {
  const p: LiveCapsPatch = {};
  if (o.maxOrderUsd !== undefined) p.maxOrderUsd = usd(o.maxOrderUsd, '--max-order-usd');
  if (o.maxOpenExposureUsd !== undefined) p.maxOpenExposureUsd = usd(o.maxOpenExposureUsd, 'exp');
  if (o.maxDailySpendUsd !== undefined) p.maxDailySpendUsd = usd(o.maxDailySpendUsd, 'spend');
  if (o.maxDailyLossUsd !== undefined) p.maxDailyLossUsd = usd(o.maxDailyLossUsd, 'loss');
  if (o.maxOrdersPerMinute !== undefined)
    p.maxOrdersPerMinute = intRange(o.maxOrdersPerMinute, 1, 600, 'rpm');
  if (o.maxOpenOrders !== undefined) p.maxOpenOrders = intRange(o.maxOpenOrders, 1, 1000, 'orders');
  const ord = p.maxOrderUsd ? parseUsdToMicros(p.maxOrderUsd) : null;
  const exp = p.maxOpenExposureUsd ? parseUsdToMicros(p.maxOpenExposureUsd) : null;
  const spd = p.maxDailySpendUsd ? parseUsdToMicros(p.maxDailySpendUsd) : null;
  if (ord !== null && exp !== null && exp < ord) fail('INVALID_CAP', 'exposure < max-order.');
  if (ord !== null && spd !== null && spd < ord) fail('INVALID_CAP', 'daily-spend < max-order.');
  return p;
}

function parseLiveBundle(o: OptMap) {
  const p = parseCapsPatch(o);
  const { maxOrderUsd, maxOpenExposureUsd, maxDailySpendUsd, maxDailyLossUsd } = p;
  const { maxOrdersPerMinute, maxOpenOrders } = p;
  if (
    !maxOrderUsd ||
    !maxOpenExposureUsd ||
    !maxDailySpendUsd ||
    !maxDailyLossUsd ||
    !maxOrdersPerMinute ||
    !maxOpenOrders
  ) {
    fail('LIVE_CAPS_REQUIRED', 'Supply all six positive live cap flags.');
  }
  const caps: LiveCaps = {
    maxOrderUsd,
    maxOpenExposureUsd,
    maxDailySpendUsd,
    maxDailyLossUsd,
    maxOrdersPerMinute,
    maxOpenOrders,
  };
  const rawB = typeof o.bindings === 'string' && o.bindings.trim() ? o.bindings : '';
  if (!rawB) fail('VALIDATION', '--bindings requires 1-2 IDs.');
  const bindings = rawB.split(',').map((i) => validatePathId(i, 'binding id'));
  if (bindings.length > 2 || new Set(bindings).size !== bindings.length)
    fail('VALIDATION', 'Need 1-2 unique bindings.');
  const mode = o.legPolicy ?? 'single_venue';
  let legPolicy: LiveLegPolicy;
  if (mode === 'single_venue') {
    if (
      bindings.length !== 1 ||
      (o.maxUnhedgedUsd ?? o.maxUnwindLossUsd ?? o.hedgeTimeoutMs) !== undefined
    )
      fail('LEG_POLICY_REQUIRED', 'Bad single_venue.');
    legPolicy = { mode: 'single_venue' };
  } else {
    if (mode !== 'bounded_multi_leg' || bindings.length !== 2)
      fail('LEG_POLICY_REQUIRED', 'Need 2 bindings.');
    const maxUnhedgedUsd = usd(o.maxUnhedgedUsd, '--max-unhedged-usd');
    const maxUnwindLossUsd = usd(o.maxUnwindLossUsd, '--max-unwind-loss-usd', true);
    const hedgeTimeoutMs = intRange(o.hedgeTimeoutMs, 500, 10_000, '--hedge-timeout-ms');
    const u = parseUsdToMicros(maxUnhedgedUsd);
    const e = parseUsdToMicros(caps.maxOpenExposureUsd);
    if (u !== null && e !== null && u > e) fail('LEG_POLICY_REQUIRED', 'max-unhedged > exposure.');
    legPolicy = { mode: 'bounded_multi_leg', maxUnhedgedUsd, maxUnwindLossUsd, hedgeTimeoutMs };
  }
  return { caps, legPolicy, bindings };
}

function formatLiveData(data: OptMap): string {
  const out: string[] = [];
  for (const [key, val] of Object.entries(data)) {
    if (key === 'liveCancelSummary') {
      if (val === null) out.push('Live cancellations: none recorded yet.\n');
      else if (isRec(val)) {
        out.push(
          'Live cancellations:\n' + formatTable(CANCEL_COLS, [CANCEL_COLS.map((c) => val[c])]),
        );
        if (val.cancelRequested !== 0 || val.unresolved !== 0)
          out.push('Warning: some orders may still be open; verify reconciliation.\n');
      }
    } else if (key === 'page' && isRec(val)) {
      if (typeof val.nextCursor === 'string' && val.nextCursor)
        out.push(`Next page: --cursor ${val.nextCursor}\n`);
    } else if (Array.isArray(val) && val.length > 0 && val.every(isRec)) {
      const cols = [...new Set(val.flatMap((r) => Object.keys(r)))].slice(0, 7);
      out.push(
        `${key}:\n${formatTable(
          cols,
          val.map((r) => cols.map((c) => r[c])),
        )}`,
      );
    } else out.push(isRec(val) ? `${key}:\n${formatHuman(val)}` : formatHuman({ [key]: val }));
  }
  return out.join('') || '(empty)\n';
}

function parsePage(o: OptMap): Record<string, string> {
  const q: Record<string, string> = {};
  if (o.limit !== undefined) q.limit = String(intRange(o.limit, 1, 100, '--limit'));
  if (o.cursor !== undefined) q.cursor = line(o.cursor, 1000, '--cursor');
  return q;
}

function emitFail(
  d: AgentsLiveDeps,
  c: Command,
  exit: number,
  code: string,
  msg: string,
  sec: string[],
) {
  const clean = redactLiveText(msg, sec);
  d.setExitCode(exit);
  if (isJson(c)) d.stdout(JSON.stringify({ ok: false, error: { code, message: clean } }) + '\n');
  else d.stderr(`Error (${code}): ${clean}\n`);
}

async function dispatchLive(deps: AgentsLiveDeps, cmd: Command, req: LiveReq): Promise<void> {
  const apiKey = deps.getApiKey ? await deps.getApiKey() : deps.key ? await deps.key() : undefined;
  const sec = [
    ...(req.extraSecrets ?? []),
    ...(apiKey ? [apiKey] : []),
    ...(deps.knownSecrets?.() ?? []),
  ];
  if (!apiKey?.trim()) return emitFail(deps, cmd, 2, 'MISSING_API_KEY', 'API key required.', sec);
  const base = deps.baseUrl().replace(/\/+$/, '');
  const prefix = (deps.apiPrefix ?? '/api/platform/v1/agents').replace(/\/+$/, '');
  const url = new URL(`${base}${prefix}${req.path}`);
  if (req.query) for (const [k, v] of Object.entries(req.query)) url.searchParams.set(k, v);
  const headers = new Headers({
    accept: 'application/json',
    authorization: `Bearer ${apiKey}`,
    'user-agent': deps.userAgent ?? 'predictefy-cli',
    'X-Predictefy-Agents-Contract': 'agents-v1.3',
  });
  let body: string | undefined;
  if (req.method !== 'GET') {
    const idem = resolveIdempotencyKey(req.idempotencyKey, deps.generateIdempotencyKey);
    headers.set('Idempotency-Key', idem);
    if (req.body !== undefined) {
      headers.set('content-type', 'application/json');
      body = JSON.stringify(req.body);
    }
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 30_000);
  const signal = deps.signal ? AbortSignal.any([deps.signal, ac.signal]) : ac.signal;
  let res: Response;
  let parsed: unknown;
  try {
    const fn = deps.fetch ?? globalThis.fetch;
    res = await fn(url.href, { method: req.method, headers, body, redirect: 'error', signal });
    parsed = JSON.parse(await res.text());
  } catch (err) {
    const d = err instanceof Error ? err.message : 'transport error';
    const m =
      req.method === 'GET'
        ? `Live request failed: ${d}`
        : `Outcome unconfirmed (${d}). Retry with same --idempotency-key.`;
    return emitFail(deps, cmd, 1, 'TRANSPORT_ERROR', m, sec);
  } finally {
    clearTimeout(timer);
  }
  const red = redactValue(parsed, sec);
  if (!res.ok) {
    deps.setExitCode(1);
    const e = isRec(red) && isRec(red.error) ? red.error : undefined;
    const c = typeof e?.code === 'string' ? e.code : `HTTP_${res.status}`;
    const m = typeof e?.message === 'string' ? e.message : `HTTP ${res.status}`;
    if (isJson(cmd)) deps.stdout(JSON.stringify(red) + '\n');
    else deps.stderr(`Error (${c}): ${redactLiveText(m, sec)}\n`);
    return;
  }
  if (!isRec(red) || (red.ok !== true && red.success !== true) || !isRec(red.data)) {
    return emitFail(deps, cmd, 1, 'INVALID_RESPONSE', 'Unexpected response.', sec);
  }
  deps.stdout(isJson(cmd) ? JSON.stringify(red) + '\n' : formatLiveData(red.data));
}

function resolveExplicitGlobalVenue(cmd: Command): unknown {
  for (let cur: Command | null = cmd.parent; cur; cur = cur.parent) {
    if (cur.options.some((o) => o.long === '--venue')) {
      return cur.getOptionValueSource('venue') === 'cli'
        ? cmd.optsWithGlobals<{ venue?: unknown }>().venue
        : undefined;
    }
  }
  return undefined;
}

function buildBindingCreate(o: OptMap, cmd?: Command): LiveReq {
  confirmReq(o, 'Creating a live binding authorizes real-money execution.');
  const rawVenue =
    o.venue !== undefined ? o.venue : cmd ? resolveExplicitGlobalVenue(cmd) : undefined;
  const venue = matchStr(rawVenue, /^[a-z0-9_]{1,40}$/, 'Invalid --venue slug.');
  if (o.lane === 'core_execution') {
    if ((o.relayId ?? o.linkCode) !== undefined) fail('VALIDATION', 'Bad core_execution flags.');
    return mkReq('POST', '/live/bindings', o, {
      lane: 'core_execution',
      venue,
      credentialId: validatePathId(o.credentialId, 'credential id'),
    });
  }
  if (o.lane !== 'delegated_wallet_relay') fail('VALIDATION', 'Invalid --lane.');
  if (o.credentialId !== undefined) fail('VALIDATION', 'Forbids --credential-id.');
  const body: OptMap = {
    lane: 'delegated_wallet_relay',
    venue,
    relayId: validatePathId(o.relayId, 'relay id'),
  };
  const sec: string[] = [];
  if (o.linkCode !== undefined) {
    const lc = matchStr(o.linkCode, /^[^\s\p{Cc}]{1,128}$/u, 'Invalid --link-code.');
    sec.push(lc);
    body.linkCode = lc;
  }
  return mkReq('POST', '/live/bindings', o, body, sec);
}

export function registerAgentsLiveCommands(parentCommand: Command, deps: AgentsLiveDeps): Command {
  const live = parentCommand.command('live').description('manage TA1L real-money live execution');
  let hasJson = false;
  for (let c: Command | null = parentCommand; c; c = c.parent)
    if (c.options.some((o) => o.long === '--json')) hasJson = true;
  if (!hasJson) live.option('--json', 'output raw JSON');
  const add = (
    p: Command,
    spec: string,
    flags: string,
    fn: (o: OptMap, a: string | undefined, cmd: Command) => LiveReq,
  ) => {
    const [sig, desc = ''] = spec.split('|');
    const cmd = p.command(sig ?? spec).description(desc);
    if (flags) for (const f of flags.split(',')) cmd.option(f, f);
    cmd.action(async (arg?: string) => {
      const opts = cmd.opts<OptMap>();
      try {
        await dispatchLive(deps, cmd, fn(opts, arg, cmd));
      } catch (err) {
        const fc = err instanceof FailClosedError;
        const msg = err instanceof Error ? err.message : 'Error.';
        const catchSec = [
          ...(typeof opts.linkCode === 'string' && opts.linkCode ? [opts.linkCode] : []),
          ...(deps.knownSecrets?.() ?? []),
        ];
        emitFail(deps, cmd, fc ? 2 : 1, fc ? err.code : 'INTERNAL_ERROR', msg, catchSec);
      }
    });
    return cmd;
  };
  add(live, 'eligibility|check live eligibility', '', () => mkReq('GET', '/live/eligibility'));
  add(live, 'consent|accept live risk terms', F.consent, (o) => {
    confirmReq(o, 'Accepting live consent enables real-money runs.');
    const termsVersion = line(o.termsVersion, 64, `--terms-version ${VERSION_RULE}`);
    const termsHash = matchStr(o.termsHash, SHA256_RE, `--terms-hash ${HASH_RULE}`);
    const ack = 'I_ACCEPT_LIVE_TRADING_RISK';
    if (o.acknowledge !== undefined && o.acknowledge !== ack)
      fail('VALIDATION', 'Bad --acknowledge.');
    return mkReq('POST', '/live/consents', o, { termsVersion, termsHash, acknowledge: ack });
  }).addHelpText('after', `\n${TERMS_HINT}`);
  add(live, 'revoke-consent|revoke live consent', W_F, (o) => {
    confirmReq(o, 'Revoking live consent halts active live runs.');
    return mkReq('DELETE', '/live/consents/current', o);
  });
  add(live, 'limits|read or update live risk caps', F.limits, (o) => {
    const patch = parseCapsPatch(o);
    if (Object.keys(patch).length === 0) {
      if (o.confirm === true || o.idempotencyKey !== undefined)
        fail('LIVE_CAPS_REQUIRED', 'Need caps.');
      return mkReq('GET', '/live/limits');
    }
    confirmReq(o, 'Updating live limits changes real-money ceilings.');
    return mkReq('PATCH', '/live/limits', o, patch);
  });
  const bindings = live.command('bindings').description('manage live bindings');
  add(bindings, 'list|list live bindings', P_F, (o) => ({
    method: 'GET',
    path: '/live/bindings',
    query: parsePage(o),
  }));
  add(bindings, 'create|create live binding', F.binding, (o, _a, cmd) =>
    buildBindingCreate(o, cmd),
  );
  add(bindings, 'get <id>|get live binding', '', (_, id) =>
    mkReq('GET', `/live/bindings/${encId(id, 'binding id')}`),
  );
  add(bindings, 'revoke <id>|revoke live binding', W_F, (o, id) => {
    const bid = validatePathId(id, 'binding id');
    confirmReq(o, `Revoking binding ${bid} halts active live runs.`);
    return mkReq('DELETE', `/live/bindings/${encodeURIComponent(bid)}`, o);
  });
  const relays = live.command('relays').description('manage delegated relays');
  add(relays, 'list|list live relays', '', () => mkReq('GET', '/live/relays'));
  const relayRegister = add(relays, 'register|register live relay', F.relay, (o) => {
    confirmReq(o, 'Registering a relay configures live order routing.');
    const uRe = /^https:\/\/[a-z0-9.-]+(:[0-9]+)?(\/[A-Za-z0-9._~/-]*)?$/;
    const rawBaseUrl = o.relayBaseUrl !== undefined ? o.relayBaseUrl : o.baseUrl;
    const body = {
      name: line(o.name, 80, '--name'),
      baseUrl: matchStr(rawBaseUrl, uRe, '--base-url must be https://.'),
      keyId: matchStr(o.keyId, /^[A-Za-z0-9._-]{1,64}$/, 'Invalid --key-id.'),
      publicKey: matchStr(o.publicKey, /^[A-Za-z0-9_-]{43}=?$/, 'Invalid --public-key.'),
    };
    return mkReq('POST', '/live/relays', o, body);
  });
  relayRegister.addOption(new Option('--relay-base-url <u>').hideHelp());
  add(live, 'readiness [strategyId]|run live readiness', F.ready, (o, pos) => {
    const optId = typeof o.strategyId === 'string' ? o.strategyId : undefined;
    if (pos && optId && pos !== optId) fail('VALIDATION', 'Conflicting strategy IDs.');
    const strategyId = validatePathId(pos ?? optId, 'strategy id');
    const revision = intRange(o.revision, 1, 2_147_483_647, '--revision');
    const body = { strategyId, revision, mode: 'live', live: parseLiveBundle(o) };
    return mkReq('POST', '/live/readiness', o, body);
  });
  add(live, 'start <strategyId>|start live run', F.start, (o, id) => {
    const sid = validatePathId(id, 'strategy id');
    confirmReq(o, `Starting live run for ${sid} places real-money orders.`);
    const revision = intRange(o.revision, 1, 2_147_483_647, '--revision');
    const readinessId = validatePathId(o.readinessId, 'readiness id');
    const liveBody = { ...parseLiveBundle(o), confirmLive: 'START_LIVE_TRADING' };
    const body = { revision, mode: 'live', readinessId, confirm: true, live: liveBody };
    return mkReq('POST', `/strategies/${encodeURIComponent(sid)}/live/runs`, o, body);
  });
  add(live, 'status <runId>|get live run status', '', (_, id) =>
    mkReq('GET', `/runs/${encId(id, 'run id')}/live`),
  );
  add(live, 'update-caps <runId>|lower live run caps', F.limits, (o, id) => {
    const runId = validatePathId(id, 'run id');
    confirmReq(o, `Updating caps on run ${runId} restricts live execution.`);
    const patch = parseCapsPatch(o);
    if (Object.keys(patch).length === 0) fail('LIVE_CAPS_REQUIRED', 'Provide cap flags.');
    return mkReq('PATCH', `/runs/${encodeURIComponent(runId)}/live`, o, patch);
  });
  for (const act of ['halt', 'kill']) {
    const flags = `--reason <t>,--confirm,--idempotency-key <k>${act === 'kill' ? ',--force' : ''}`;
    add(live, `${act} <runId>|${act} a live run`, flags, (o, id) => {
      const reason = parseReason(o.reason);
      const body = reason ? { confirm: true, reason } : { confirm: true };
      return mkReq('POST', `/runs/${encId(id, 'run id')}/live/${act}`, o, body);
    });
  }
  add(live, 'orders <runId>|list live run orders', F.orders, (o, id) => {
    const query = parsePage(o);
    if (o.state !== undefined) query.state = enumStr(o.state, ORDER_STATES, '--state');
    if (o.receiptsState !== undefined)
      query.receiptsState = enumStr(o.receiptsState, RECEIPT_STATES, '--receipts-state');
    return { method: 'GET', path: `/runs/${encId(id, 'run id')}/live/orders`, query };
  });
  add(live, 'reconciliation <runId>|get reconciliation', '', (_, id) =>
    mkReq('GET', `/runs/${encId(id, 'run id')}/live/reconciliation`),
  );
  return live;
}
