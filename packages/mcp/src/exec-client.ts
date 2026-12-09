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

/** A GET against one venue's exec account surface. */
export interface ExecVenueQuery {
  venue: string;
  /** Order status filter — only meaningful for the orders list. */
  status?: 'open' | 'closed' | 'all';
  cursor?: string;
  limit?: number;
}

export interface ExecAccountReadQuery extends ExecVenueQuery {
  /** Transient venue credentials and filters; present selects POST, absent selects GET. */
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
   *  TRANSIENT credential (the service stores none). Changes no order state. */
  refresh(input: ExecOrderCallInput): Promise<unknown>;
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

/** A shaped execution-service error. `.message` is `${code}: ${message}` so the MCP's
 *  shared run() funnel surfaces the server's honest code+message verbatim (redacted) —
 *  spend-cap / scope / validation / relay failures are NEVER swallowed. */
export class ExecHttpError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryable: boolean;
  readonly requestId: string | null;
  constructor(args: {
    code: string;
    message: string;
    status: number;
    retryable: boolean;
    requestId?: string | null;
  }) {
    super(`${args.code}: ${args.message}`);
    this.name = 'ExecHttpError';
    this.code = args.code;
    this.status = args.status;
    this.retryable = args.retryable;
    this.requestId = args.requestId ?? null;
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

/** Extract the embedded IPv4 from an IPv6-mapped IPv4 hostname (`::ffff:a.b.c.d` dotted-tail
 *  OR `::ffff:hhhh:hhhh` hex-group), else null. Node canonicalizes
 *  `http://[::ffff:169.254.169.254]/` to hostname `[::ffff:a9fe:a9fe]`, so a naive dotted-quad
 *  check misses the metadata address — we normalize BOTH forms back to dotted IPv4 and reuse the
 *  /16 link-local test. Pass the bracket-stripped, lowercased hostname. */
function ipv6MappedIpv4(hostname: string): string | null {
  const tail = /^::ffff:(.+)$/.exec(hostname)?.[1];
  if (!tail) return null;
  // Dotted-tail form: ::ffff:169.254.169.254
  if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(tail)) return tail;
  // Hex-group form: ::ffff:a9fe:a9fe → two 16-bit groups → four octets.
  const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
  if (!hex) return null;
  const g1 = parseInt(hex[1]!, 16);
  const g2 = parseInt(hex[2]!, 16);
  return `${(g1 >> 8) & 0xff}.${g1 & 0xff}.${(g2 >> 8) & 0xff}.${g2 & 0xff}`;
}

/** GCP metadata hostnames (same set as the gateway's pinned-fetch guard). Compare after
 *  lowercasing and stripping one trailing dot, so `metadata.google.internal.` is caught too. */
const METADATA_HOSTNAMES = new Set(['metadata.google.internal', 'metadata']);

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

/** True for the IPv6 link-local range fe80::/10 and the AWS IMDS IPv6 address fd00:ec2::254. */
function isBlockedIpv6(hostname: string): boolean {
  const h = ipv6Hextets(hostname);
  if (!h) return false;
  if ((h[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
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
    throw new Error(`MCP_EXEC_BASE_URL is not a valid URL: ${rawUrl}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(
      `MCP_EXEC_BASE_URL must be an http(s) URL — refusing protocol "${url.protocol}"`,
    );
  }
  const host = url.hostname.toLowerCase();
  // Strip surrounding [ ] (Node keeps them on IPv6 hostnames) before the address checks.
  const bareHost = host.replace(/^\[/, '').replace(/\]$/, '');
  const mappedIpv4 = ipv6MappedIpv4(bareHost);
  if (
    METADATA_HOSTNAMES.has(bareHost.replace(/\.$/, '')) ||
    isLinkLocalIpv4(bareHost) ||
    (mappedIpv4 !== null && isLinkLocalIpv4(mappedIpv4)) ||
    isBlockedIpv6(bareHost)
  ) {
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

export interface HttpExecClientOptions {
  /** The execution service origin (MCP_EXEC_BASE_URL). Validated fail-closed at construction. */
  baseUrl: string;
  /** The API key, sent as `Authorization: Bearer …` so the exec service can enforce the
   *  `trade` scope + spend caps. The MCP never fabricates scope — it forwards the key. */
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
    init: { idempotencyKey?: string; body?: unknown } = {},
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

    let res: Response;
    try {
      res = await opts.fetch(`${baseUrl}${path}`, {
        method,
        headers,
        // Only the configured origin passed validateExecBaseUrl.
        redirect: 'error',
        ...(method === 'POST' ? { body: JSON.stringify(init.body ?? {}) } : {}),
      });
    } catch (err) {
      const cause = err instanceof Error ? err.message : String(err);
      throw new ExecHttpError({
        code: 'EXEC_NETWORK',
        message: `execution request failed: ${cause}`,
        status: 0,
        retryable: true,
      });
    }

    let parsed: unknown;
    try {
      parsed = await res.json();
    } catch {
      const body = res.body;
      if (body && !res.bodyUsed && !body.locked) {
        void body.cancel().catch(() => {});
      }
      parsed = undefined;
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
          };
        }
      | undefined;

    if (res.ok && env?.success === true) {
      const envelope: ExecListEnvelope = { data: env.data };
      if (env.meta !== undefined) envelope.meta = env.meta;
      if (env.page !== undefined) envelope.page = env.page;
      if (typeof env.nextCursor === 'string') envelope.nextCursor = env.nextCursor;
      return envelope;
    }

    // Error path (or a mis-statused {success:false}) — surface the server's code+message
    // honestly, never a generic "failed". Spend-cap/scope/validation/relay errors flow through.
    if (env?.success === false && env.error) {
      throw new ExecHttpError({
        code: typeof env.error.code === 'string' ? env.error.code : `HTTP_${res.status}`,
        message:
          typeof env.error.message === 'string'
            ? env.error.message
            : `execution error (HTTP ${res.status})`,
        status: res.status,
        retryable: env.error.retryable === true,
        requestId: typeof env.error.requestId === 'string' ? env.error.requestId : null,
      });
    }
    throw new ExecHttpError({
      code: 'EXEC_INVALID_RESPONSE',
      message: `unexpected execution-service response (HTTP ${res.status})`,
      status: res.status,
      retryable: false,
    });
  }

  /** The `data` half of a round trip — the shape the order verbs return. */
  const data = async (
    method: 'GET' | 'POST',
    path: string,
    init?: { idempotencyKey?: string; body?: unknown },
  ): Promise<unknown> => (await request(method, path, init)).data;

  /** `/v1/exec/:venue` — the venue is ALWAYS path-encoded (never concatenated raw). */
  const venuePath = (venue: string, suffix: string): string =>
    `/v1/exec/${encodeURIComponent(venue)}${suffix}`;

  /** `/v1/exec/:venue/orders/:executionId` + a verb suffix. */
  const orderPath = (input: { venue: string; executionId: string }, suffix = ''): string =>
    venuePath(input.venue, `/orders/${encodeURIComponent(input.executionId)}${suffix}`);

  /** Build `?key=value` from the defined entries only — an absent filter must not become
   *  the literal string "undefined" at the wire. */
  const query = (params: Record<string, string | number | undefined>): string => {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) search.set(key, String(value));
    }
    return search.size > 0 ? `?${search.toString()}` : '';
  };

  return {
    build: (input) => data('POST', venuePath(input.venue, '/orders/build'), input),
    submit: (input) => data('POST', venuePath(input.venue, '/orders/submit'), input),
    // cancel/modify BUILD unsigned intents — the response is an artifact to sign, never a
    // completed action (hard rule 7: this server holds no key and signs nothing).
    cancel: (input) => data('POST', orderPath(input, '/cancel'), input),
    modify: (input) => data('POST', orderPath(input, '/modify'), input),
    refresh: (input) => data('POST', orderPath(input, '/refresh'), input),
    listVenues: () => data('GET', '/v1/exec/venues'),
    getOrder: (input) => data('GET', orderPath(input)),
    listOrders: (q) =>
      request(
        'GET',
        venuePath(q.venue, '/orders') +
          query({ status: q.status, cursor: q.cursor, limit: q.limit }),
      ),
    listTrades: (q) =>
      request('GET', venuePath(q.venue, '/trades') + query({ cursor: q.cursor, limit: q.limit })),
    listPositions: (q) =>
      request(
        q.credentials === undefined ? 'GET' : 'POST',
        venuePath(q.venue, '/positions'),
        q.credentials === undefined ? undefined : { body: q.credentials },
      ),
    getBalance: (q) =>
      data(
        q.credentials === undefined ? 'GET' : 'POST',
        venuePath(q.venue, '/balance'),
        q.credentials === undefined ? undefined : { body: q.credentials },
      ),
  };
}
