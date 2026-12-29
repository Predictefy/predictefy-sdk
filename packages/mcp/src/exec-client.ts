// exec-client.ts — the MCP's minimal HTTP seam to the ISOLATED execution service
// (packages/execution). That service is a SEPARATE origin from the hosted reads API
// (hard rule 7: isolate execution from the public read service), reached via
// MCP_EXEC_BASE_URL. This client ONLY calls an ALLOWLIST of named lifecycle verbs —
// build/submit (D7) plus the cancel/modify/refresh builds and the account reads added for
// REST parity — over the documented /v1/exec/... contract. It NEVER exposes a generic
// signing/relay endpoint or a pass-through path parameter: the server holds no key, the
// CLIENT signs every unsigned artifact itself and posts the signed one back. Injectable
// fetch (tests fake it — no real network). Zero logging (never log keys, signatures, or
// venue creds).

import {
  HEADER_UNSAFE_HELP,
  isHeaderSafe,
  redactSecret,
  remainingToolTimeMs,
  withTimeout,
} from './guardrails.js';

/** One exec call: a venue, a client-chosen idempotency key, and the venue-shaped body. */
export interface ExecCallInput {
  /** The venue slug (path segment). */
  venue: string;
  /** Client-chosen idempotency key, sent as the required `Idempotency-Key` header. NEVER
   *  auto-minted — a fresh key per retry breaks idempotency (the legacy gap the execution
   *  service explicitly warns about), so the caller owns it end to end. */
  idempotencyKey: string;
  /** The venue-shaped request body — build: the venue SDK build result; submit: the
   *  client-signed artifact ({executionId, signature, owner, …}). Forwarded verbatim. */
  body: unknown;
}

/** A POST against ONE existing execution (cancel / modify / refresh). */
export interface ExecOrderCallInput extends ExecCallInput {
  /** The executionId returned by a prior build. Path-encoded, never concatenated raw. */
  executionId: string;
}

/** A refresh is a read, so the execution service needs no idempotency key for it. */
export type ExecRefreshInput = Omit<ExecOrderCallInput, 'idempotencyKey'> & {
  idempotencyKey?: string;
};

/** A GET against one venue's exec account surface. */
export interface ExecVenueQuery {
  venue: string;
  /** Order status filter — only meaningful for the orders list. */
  status?: 'open' | 'closed' | 'all';
  cursor?: string;
  limit?: number;
}

export interface ExecAccountReadQuery extends ExecVenueQuery {
  /** Configured venue credentials plus filters; present selects POST, absent selects GET. */
  credentials?: Record<string, unknown>;
}

/** A list read's envelope: rows plus whatever pagination the exec service returned. */
export interface ExecListEnvelope {
  data: unknown;
  meta?: unknown;
  page?: unknown;
  nextCursor?: string;
}

export interface ExecClient {
  /** POST /v1/exec/:venue/orders/build — returns the ExecutionDTO `data` (unsigned + executionId). */
  build(input: ExecCallInput): Promise<unknown>;
  /** POST /v1/exec/:venue/orders/submit — returns the ExecutionDTO `data` (+ fills). */
  submit(input: ExecCallInput): Promise<unknown>;
  /** POST /v1/exec/:venue/orders/:id/cancel — returns the UNSIGNED cancel artifact.
   *  The caller signs it and relays it through submit; nothing is signed here. */
  cancel(input: ExecOrderCallInput): Promise<unknown>;
  /** POST /v1/exec/:venue/orders/:id/modify — returns the UNSIGNED modify artifact. */
  modify(input: ExecOrderCallInput): Promise<unknown>;
  /** POST /v1/exec/:venue/orders/:id/refresh — re-reads venue status with the caller's
   *  configured credential (the service stores none). Changes no order state. */
  refresh(input: ExecRefreshInput): Promise<unknown>;
  /** GET /v1/exec/venues — the armed venues (build/submit/cancel/modify per venue). */
  listVenues(): Promise<unknown>;
  /** GET /v1/exec/:venue/orders/:id — one execution plus any fills. */
  getOrder(input: { venue: string; executionId: string }): Promise<unknown>;
  /** GET /v1/exec/:venue/orders?status=… — this account's executions. */
  listOrders(query: ExecVenueQuery): Promise<ExecListEnvelope>;
  /** GET /v1/exec/:venue/trades — this account's fills. */
  listTrades(query: ExecVenueQuery): Promise<ExecListEnvelope>;
  /** Native or derived positions via GET, or a transient credentialed POST read. */
  listPositions(query: ExecAccountReadQuery): Promise<ExecListEnvelope>;
  /** Native balance via GET or credentialed POST; unsupported paths answer 501. */
  getBalance(query: ExecAccountReadQuery): Promise<unknown>;
}

interface SubmitErrorDetails {
  executionId: string;
  venueRef: string | null;
  status: string;
  error: string | null;
}

/** A shaped execution-service error. `.message` is `${code}: ${message}` so the MCP's
 *  shared run() funnel surfaces the server's honest code+message verbatim (redacted) —
 *  spend-cap / scope / validation / relay failures are NEVER swallowed. */
export class ExecHttpError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryable: boolean;
  readonly requestId: string | null;
  readonly details?: SubmitErrorDetails;
  /** Why the service refused, such as `per_order_cap` or the operator's halt reason. */
  readonly reason?: string;
  readonly exchange?: string;
  constructor(args: {
    code: string;
    message: string;
    status: number;
    retryable: boolean;
    requestId?: string | null;
    details?: SubmitErrorDetails;
    reason?: string;
    exchange?: string;
  }) {
    super(`${args.code}: ${args.message}`);
    this.name = 'ExecHttpError';
    this.code = args.code;
    this.status = args.status;
    this.retryable = args.retryable;
    this.requestId = args.requestId ?? null;
    this.details = args.details;
    this.reason = args.reason;
    this.exchange = args.exchange;
  }
}

/** True when a hostname is an IPv4 address in the link-local block 169.254.0.0/16 — which
 *  includes the classic cloud-metadata endpoint 169.254.169.254 (AWS/GCP/Azure SSRF
 *  credential-theft target). We block the whole /16, not just the single IP. */
function isLinkLocalIpv4(hostname: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!m) return false;
  const octets = m.slice(1, 5).map(Number);
  if (octets.some((o) => o > 255)) return false;
  return octets[0] === 169 && octets[1] === 254;
}

/** GCP metadata hostnames and their subdomains (same set as the gateway's ssrf.ts guard). Test a
 *  lowercased host; trailing dots are allowed, so `metadata.google.internal.` is caught too. */
const METADATA_HOSTNAME = /^(?:metadata|(?:.+\.)?metadata\.(?:goog|google\.internal))\.*$/;

/** Expand IPv6 text (bracket-stripped, lowercased) to its 8 hextets, else null. Prefix checks
 *  are then numeric, not spelling-sensitive (mirrors pinned-fetch.ts ipv6Hextets). */
function ipv6Hextets(address: string): number[] | null {
  if (!address.includes(':')) return null;
  const halves = address.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves[1] ? halves[1].split(':') : [];
  const missing = 8 - left.length - right.length;
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null;
  const parts = [...left, ...Array.from({ length: missing }, () => '0'), ...right];
  if (parts.some((p) => !/^[0-9a-f]{1,4}$/.test(p))) return null;
  return parts.map((p) => parseInt(p, 16));
}

/** The high 16 bits of the IPv4 address an IPv6 address carries, else null. Every form can route
 *  to that IPv4 host: compatible (::/96), mapped (::ffff:0:0/96), translated (::ffff:0:0:0/96),
 *  NAT64 (64:ff9b::/96 and 64:ff9b:1::/48) and 6to4 (2002::/16). */
function embeddedIpv4High(h: number[]): number | null {
  if (h[0] === 0x2002) return h[1]!;
  const prefix = h
    .slice(0, 6)
    .map((part) => part.toString(16))
    .join(':');
  const embeds =
    /^0:0:0:0:(?:0:0|0:ffff|ffff:0)$/.test(prefix) || /^64:ff9b:(?:0:0:0:0$|1:)/.test(prefix);
  return embeds ? h[6]! : null;
}

/** True for the IPv6 link-local range fe80::/10, the AWS IMDS IPv6 address fd00:ec2::254, and any
 *  IPv6 spelling of an IPv4 link-local address (169.254.0.0/16 is the high half 0xa9fe). */
function isBlockedIpv6(hostname: string): boolean {
  const h = ipv6Hextets(hostname);
  if (!h) return false;
  if ((h[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if (embeddedIpv4High(h) === 0xa9fe) return true;
  return (
    h[0] === 0xfd00 &&
    h[1] === 0x0ec2 &&
    h[2] === 0 &&
    h[3] === 0 &&
    h[4] === 0 &&
    h[5] === 0 &&
    h[6] === 0 &&
    h[7] === 0x0254
  ); // fd00:ec2::254 AWS IMDSv2 over IPv6
}

/** True when an allowlist entry, lowercased and bracket-stripped, equals the bare host. */
function isAllowedHost(allowedHosts: ReadonlySet<string>, bareHost: string): boolean {
  for (const entry of allowedHosts) {
    const normalized = entry.trim().toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
    if (normalized === bareHost) return true;
  }
  return false;
}

/** Fail-closed validation of MCP_EXEC_BASE_URL. The exec service is ISOLATED and INTERNAL, so
 *  we deliberately do NOT require https or blanket-reject private/loopback hosts (a Railway
 *  private domain is a legitimate plain-http internal target). But once trade is armed the MCP
 *  sends the client's Bearer API key + the signed order + venue creds to this origin, so a
 *  mistyped/malicious value could exfiltrate credentials. We enforce the minimum that closes
 *  that hole: a well-formed http(s) URL that is NOT the cloud-metadata / link-local endpoint,
 *  plus an OPTIONAL operator host allowlist (MCP_EXEC_ALLOWED_HOSTS; unset = any well-formed
 *  non-metadata http(s) host). THROWS on any violation — the operator must point this only at
 *  the trusted execution service. Returns the raw URL when accepted. */
export function validateExecBaseUrl(rawUrl: string, allowedHosts?: ReadonlySet<string>): string {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('MCP_EXEC_BASE_URL is not a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(
      `MCP_EXEC_BASE_URL must be an http(s) URL — refusing protocol "${url.protocol}"`,
    );
  }
  if (url.username || url.password || /[?#]/.test(rawUrl)) {
    throw new Error('MCP_EXEC_BASE_URL must have no credentials, query or fragment');
  }
  const host = url.hostname.toLowerCase();
  // Strip surrounding [ ] (Node keeps them on IPv6 hostnames) before the address checks.
  const bareHost = host.replace(/^\[/, '').replace(/\]$/, '');
  if (METADATA_HOSTNAME.test(bareHost) || isLinkLocalIpv4(bareHost) || isBlockedIpv6(bareHost)) {
    throw new Error(
      `MCP_EXEC_BASE_URL points at a link-local / cloud-metadata address (${host}) — refusing to send credentials there`,
    );
  }
  // Allowlist entries match the host bracketed or bare, case-insensitively, so `::1`,
  // `[::1]` and `Exec.Internal` all name what the operator meant.
  if (allowedHosts && allowedHosts.size > 0 && !isAllowedHost(allowedHosts, bareHost)) {
    throw new Error(`MCP_EXEC_BASE_URL host "${host}" is not in MCP_EXEC_ALLOWED_HOSTS`);
  }
  return rawUrl;
}

/** 2026-12-16 (board #12): a refusal raised BEFORE the wire, so a malformed call never
 *  carries the Bearer key, a signed artifact, or venue credentials anywhere. */
function invalidRequest(message: string): ExecHttpError {
  return new ExecHttpError({ code: 'EXEC_INVALID_REQUEST', message, status: 0, retryable: false });
}

/** A venue, executionId, idempotency key, or cursor must carry text. A blank one became an
 *  empty path segment (`/v1/exec//orders/build`), an empty `Idempotency-Key` header, or
 *  `cursor=`. Padded non-blank values pass through untouched; callers own trimming. A lone UTF-16
 *  surrogate has no UTF-8 form: it threw a bare URIError in a path and was silently rewritten to
 *  U+FFFD in a cursor, so it is refused here. */
function requireText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalidRequest(`${field} must be a non-blank string`);
  }
  if (/\p{Surrogate}/u.test(value)) throw invalidRequest(`${field} must be valid Unicode text`);
  return value;
}

/** The replay key travels as a header. fetch throws on text a header cannot carry, which read as a
 *  retryable network failure although no retry could ever succeed. */
function requireIdempotencyKey(value: unknown): string {
  const key = requireText(value, 'idempotencyKey');
  if (!isHeaderSafe(key)) throw invalidRequest(`idempotencyKey ${HEADER_UNSAFE_HELP}`);
  return key;
}

/** A venue or executionId becomes one URL path segment. encodeURIComponent leaves `.`
 *  and `..` unchanged, so the URL resolver collapsed `/orders/../cancel` to `/cancel` and
 *  `/v1/exec/..` to `/v1` (cross-lab review R1 P1, board #12). Dot segments (also when
 *  padded) and ASCII control characters (NUL included) are refused before a URL is built. */
function requireSegmentText(value: unknown, field: string): string {
  const text = requireText(value, field);
  const bare = text.trim();
  if (bare === '.' || bare === '..' || /[\x00-\x1f\x7f]/.test(text)) {
    throw invalidRequest(`${field} must be a single path segment (no dot segment or control char)`);
  }
  return text;
}

/** A venue names a route, so it must also carry no `/` or `\` at all. */
function requireVenue(value: unknown): string {
  const text = requireSegmentText(value, 'venue');
  if (/[/\\]/.test(text)) throw invalidRequest('venue must not contain a slash');
  return text;
}

/** An executionId is an opaque service id: a `/` in it is path-encoded (`ex/1` -> `ex%2F1`,
 *  the exec-client.test.ts contract), never refused. It must not be whitespace-padded,
 *  because a padded id would name a different order than the one the caller saw. */
export function requireExecutionId(value: unknown): string {
  const text = requireSegmentText(value, 'executionId');
  if (text !== text.trim()) throw invalidRequest('executionId must not be whitespace-padded');
  return text;
}

/** A list page size must be a positive safe integer; NaN, Infinity, 0, negatives and
 *  fractions were serialized verbatim (`limit=NaN`) for the service to guess at. */
function requireLimit(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw invalidRequest('limit must be a positive integer');
  }
  return value;
}

export interface HttpExecClientOptions {
  /** The execution service origin (MCP_EXEC_BASE_URL). Validated fail-closed at construction. */
  baseUrl: string;
  /** The API key, sent as `Authorization: Bearer …` so the exec service can enforce the
   *  `trade` scope + spend caps (GET /v1/exec/venues is the exception: a `read` key works).
   *  The MCP never fabricates scope, it forwards the key. */
  apiKey?: string;
  /** Optional operator host allowlist (MCP_EXEC_ALLOWED_HOSTS). Empty/undefined = any
   *  well-formed, non-metadata http(s) host. */
  allowedHosts?: ReadonlySet<string>;
  /** Injectable fetch (tests / the tool-call timeout-signal wrapper). */
  fetch: typeof fetch;
  /** User-Agent on every exec call. The MCP server passes its `predictefy-mcp/<version>` so
   *  the API can count adoption by client; omitted, the runtime's own default goes out. */
  userAgent?: string;
}

// Allow room for complete order pages before the smaller MCP output budget is applied.
const MAX_EXEC_BYTES = 1024 * 1024;

async function readExecJson(response: Response, signal: AbortSignal): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let bytes = 0;
    let text = '';
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(text + decoder.decode());
      bytes += value.byteLength;
      if (bytes > MAX_EXEC_BYTES) break;
      text += decoder.decode(value, { stream: true });
    }
    cancel();
  } catch {
    cancel();
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
  return undefined;
}

interface ExecRequest {
  idempotencyKey?: string;
  body?: unknown;
  submit?: { venue: string; executionId: string };
}

const SUBMITTED_STATUSES = new Set(['submitted', 'acked', 'partly_filled', 'filled', 'canceled']);

function validateSubmitReceipt(
  data: unknown,
  expected: NonNullable<ExecRequest['submit']>,
  httpStatus: number,
  apiKey?: string,
): void {
  const receipt =
    data && typeof data === 'object' && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : undefined;
  let details: SubmitErrorDetails | undefined;
  if (receipt?.executionId === expected.executionId && receipt.venue === expected.venue) {
    const { status, error, venueRef } = receipt;
    // The signed lane records verification and uses error for its client broadcast note.
    if (status === 'signed' && (error == null || typeof error === 'string')) return;
    const submitted = typeof status === 'string' && SUBMITTED_STATUSES.has(status);
    if (submitted && error == null) return;
    if (submitted || status === 'failed' || status === 'expired') {
      details = {
        status,
        executionId: redactSecret(expected.executionId, apiKey),
        venueRef: typeof venueRef === 'string' ? redactSecret(venueRef, apiKey) : null,
        error: typeof error === 'string' ? redactSecret(error, apiKey) : null,
      };
    }
  }
  // MCP callers see only the message. Include the same limited fields as the HTTP client.
  const reason =
    details?.status === 'failed' || details?.status === 'expired'
      ? 'stored execution ' + details.status
      : 'unconfirmed submit';
  throw new ExecHttpError({
    code: 'EXEC_INVALID_RESPONSE',
    message:
      `${reason} (HTTP ${httpStatus}), check order status before retrying` +
      (details ? ` ${JSON.stringify(details)}` : ''),
    status: httpStatus,
    retryable: false,
    details,
  });
}

/** Build an ExecClient over the documented HTTP contract. Fail-closed: a malformed or
 *  metadata/link-local base URL THROWS here, so a misconfigured trade deployment never boots
 *  a client that could ship credentials to the wrong host. */
export function createHttpExecClient(opts: HttpExecClientOptions): ExecClient {
  // Validate BEFORE trimming/using — refuse to build a credential-carrying client otherwise.
  const baseUrl = validateExecBaseUrl(opts.baseUrl, opts.allowedHosts).replace(/\/+$/, '');

  /** One exec-service round trip. POSTs carry a body and any supplied idempotency key;
   *  GETs carry neither. Lists retain the full success envelope, including pagination. */
  async function request(
    method: 'GET' | 'POST',
    path: string,
    init: ExecRequest = {},
  ): Promise<ExecListEnvelope> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (opts.userAgent) headers['user-agent'] = opts.userAgent;
    if (method === 'POST') {
      headers['content-type'] = 'application/json';
      // 2026-09-19: read-only POSTs need no key; mutations retain the caller's replay key.
      if (init.idempotencyKey !== undefined) headers['idempotency-key'] = init.idempotencyKey;
    }
    // Rail #1: the key rides as Bearer so the exec service verifies it + enforces the trade
    // scope. A read-only key is rejected server-side (403 SCOPE_MISSING) — the MCP forwards.
    if (opts.apiKey) headers.authorization = `Bearer ${opts.apiKey}`;

    const controller = new AbortController();
    const timeout = remainingToolTimeMs();
    const exchange = async () => {
      const res = await opts.fetch(`${baseUrl}${path}`, {
        method,
        headers,
        signal: controller.signal,
        // Only the configured origin passed validateExecBaseUrl.
        redirect: 'error',
        ...(method === 'POST' ? { body: JSON.stringify(init.body ?? {}) } : {}),
      });
      return { res, parsed: await readExecJson(res, controller.signal) };
    };
    let res: Response;
    let parsed: unknown;
    try {
      if (!(timeout > 0)) throw new Error('deadline expired');
      ({ res, parsed } = await withTimeout(exchange(), timeout, controller));
    } catch {
      // Transport exceptions can include authorization headers. Never echo them.
      throw new ExecHttpError({
        code: 'EXEC_NETWORK',
        message: init.submit
          ? 'execution request failed: check order status before retrying'
          : 'execution request failed: transport unavailable',
        status: 0,
        retryable: !init.submit,
      });
    }
    /** A server string with the API key removed, or undefined for any other type. */
    const redacted = (value: unknown): string | undefined =>
      typeof value === 'string' ? redactSecret(value, opts.apiKey) : undefined;
    // The trading halt is the one refusal sent as a plain string. It is checked before any relay,
    // so a halted submit is a definite refusal and never an unconfirmed one.
    const halt = parsed as { error?: unknown; reason?: unknown } | null | undefined;
    if (!res.ok && halt?.error === 'TRADING_HALTED') {
      throw new ExecHttpError({
        code: halt.error,
        message: 'trading is halted',
        status: res.status,
        retryable: !init.submit,
        reason: redacted(halt.reason),
      });
    }
    const env = parsed as
      | {
          success?: unknown;
          data?: unknown;
          meta?: unknown;
          page?: unknown;
          nextCursor?: unknown;
          error?: {
            code?: unknown;
            message?: unknown;
            retryable?: unknown;
            requestId?: unknown;
            exchange?: unknown;
            reason?: unknown;
            hint?: unknown;
          };
        }
      | undefined;

    if (res.ok && env?.success === true && env.data != null && env.error == null) {
      if (init.submit) validateSubmitReceipt(env.data, init.submit, res.status, opts.apiKey);
      const envelope: ExecListEnvelope = { data: env.data };
      if (env.meta !== undefined) envelope.meta = env.meta;
      if (env.page !== undefined) envelope.page = env.page;
      if (typeof env.nextCursor === 'string') envelope.nextCursor = env.nextCursor;
      return envelope;
    }

    // Error path (or a mis-statused {success:false}) — surface the server's code+message
    // honestly, never a generic "failed". Spend-cap/scope/validation/relay errors flow through.
    if (env?.success === false && env.error) {
      const hint = redacted(env.error.hint);
      throw new ExecHttpError({
        code:
          typeof env.error.code === 'string'
            ? redactSecret(env.error.code, opts.apiKey)
            : `HTTP_${res.status}`,
        message:
          (redacted(env.error.message) ?? `execution error (HTTP ${res.status})`) +
          (hint ? ` (${hint})` : ''),
        status: res.status,
        retryable: !init.submit && env.error.retryable === true,
        requestId:
          typeof env.error.requestId === 'string'
            ? redactSecret(env.error.requestId, opts.apiKey)
            : null,
        reason: redacted(env.error.reason),
        exchange: redacted(env.error.exchange),
      });
    }
    throw new ExecHttpError({
      code: 'EXEC_INVALID_RESPONSE',
      message: init.submit
        ? `unconfirmed submit (HTTP ${res.status}), check order status before retrying`
        : `unexpected execution-service response (HTTP ${res.status})`,
      status: res.status,
      retryable: false,
    });
  }

  /** The `data` half of a round trip — the shape the order verbs return. */
  const data = async (method: 'GET' | 'POST', path: string, init?: ExecRequest): Promise<unknown> =>
    (await request(method, path, init)).data;

  /** `/v1/exec/:venue` — the venue is ALWAYS path-encoded (never concatenated raw). */
  const venuePath = (venue: string, suffix: string): string =>
    `/v1/exec/${encodeURIComponent(requireVenue(venue))}${suffix}`;

  /** `/v1/exec/:venue/orders/:executionId` + a verb suffix. */
  const orderPath = (input: { venue: string; executionId: string }, suffix = ''): string =>
    venuePath(
      input.venue,
      `/orders/${encodeURIComponent(requireExecutionId(input.executionId))}${suffix}`,
    );

  /** A mutating POST: the path is validated first, then the caller's replay key. */
  const mutate = (path: string, input: ExecCallInput): Promise<unknown> =>
    data('POST', path, {
      idempotencyKey: requireIdempotencyKey(input.idempotencyKey),
      body: input.body,
    });

  /** Build `?key=value` from the defined entries only — an absent filter must not become
   *  the literal string "undefined" at the wire. */
  const query = (params: Record<string, string | number | undefined>): string => {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) search.set(key, String(value));
    }
    return search.size > 0 ? `?${search.toString()}` : '';
  };

  /** The validated cursor and limit of a list read; an absent one stays absent. */
  const paging = (q: ExecVenueQuery): { cursor?: string; limit?: number } => ({
    cursor: q.cursor === undefined ? undefined : requireText(q.cursor, 'cursor'),
    limit: requireLimit(q.limit),
  });

  return {
    // Each verb is async, so a refusal arrives as a rejection exactly like a wire error.
    build: async (input) => mutate(venuePath(input.venue, '/orders/build'), input),
    submit: async (input) => {
      const path = venuePath(input.venue, '/orders/submit');
      const idempotencyKey = requireIdempotencyKey(input.idempotencyKey);
      const executionId = requireExecutionId(
        (input.body as { executionId?: unknown } | null)?.executionId,
      );
      return data('POST', path, {
        idempotencyKey,
        body: input.body,
        submit: { venue: input.venue, executionId },
      });
    },
    // cancel/modify BUILD unsigned intents — the response is an artifact to sign, never a
    // completed action (hard rule 7: this server holds no key and signs nothing).
    cancel: async (input) => mutate(orderPath(input, '/cancel'), input),
    modify: async (input) => mutate(orderPath(input, '/modify'), input),
    // The key is optional here, but a supplied one must still carry text.
    refresh: async (input) => {
      const path = orderPath(input, '/refresh');
      if (input.idempotencyKey === undefined) return data('POST', path, { body: input.body });
      return mutate(path, { ...input, idempotencyKey: input.idempotencyKey });
    },
    listVenues: () => data('GET', '/v1/exec/venues'),
    getOrder: async (input) => data('GET', orderPath(input)),
    listOrders: async (q) =>
      request('GET', venuePath(q.venue, '/orders') + query({ status: q.status, ...paging(q) })),
    listTrades: async (q) => request('GET', venuePath(q.venue, '/trades') + query(paging(q))),
    listPositions: async (q) =>
      request(
        q.credentials === undefined ? 'GET' : 'POST',
        venuePath(q.venue, '/positions'),
        q.credentials === undefined ? undefined : { body: q.credentials },
      ),
    getBalance: async (q) =>
      data(
        q.credentials === undefined ? 'GET' : 'POST',
        venuePath(q.venue, '/balance'),
        q.credentials === undefined ? undefined : { body: q.credentials },
      ),
  };
}
