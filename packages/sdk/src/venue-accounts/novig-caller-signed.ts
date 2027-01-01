// novig-caller-signed.ts: browser-safe Novig V3 request signing for Core's caller-signed relay.
//
// The caller keeps its Novig trading key: a WebCrypto CryptoKey MAY be non-extractable, because
// this module only ever calls `subtle.digest` and `subtle.sign`. The three Novig-* headers travel
// to Core, which forwards them unchanged to Novig; Core never receives the key.
//
// Novig's documented rule (https://docs.novig.com/api/signing.md):
//   NOVIG-V3
//   {unix_millis}
//   {METHOD}
//   {path}
//   {canonical_query}
//   {lowercase_hex(sha256(raw_body))}
// Ed25519 signs the string itself. P-256 signs ECDSA/SHA-256 and must be DER-encoded; WebCrypto
// returns raw r||s, which Novig never accepts. The result is standard padded base64.
import type {
  AccountBalanceRow,
  AccountFillRow,
  AccountOpenOrderRow,
  AccountPositionRow,
} from '../account/types.js';
import { PredictefyError } from '../errors.js';
import type { ExecNovigCallerSigningKey } from '../types.js';
import { accountBaseUrl, fetchVenueJson, resolveFetch } from './shared.js';
import {
  normalizeV3Balances,
  normalizeV3Fills,
  normalizeV3OpenOrders,
  normalizeV3Positions,
} from './v3-account-normalizers.js';

export const DEFAULT_NOVIG_V3_API_URL = 'https://api.novig.com';

export const NOVIG_CALLER_SIGNED_HEADER_NAMES = [
  'Novig-Key-Id',
  'Novig-Timestamp',
  'Novig-Signature',
] as const;

export interface NovigCallerSignedRequest {
  method: string;
  path: string;
  canonicalQuery: string;
  timestamp: number;
  headers: {
    'Novig-Key-Id': string;
    'Novig-Timestamp': string;
    'Novig-Signature': string;
  };
}

export interface SignNovigCallerRequestParams {
  /** The caller's Novig key UUID (public; not the private key). */
  keyId: string;
  /** An Ed25519 or ECDSA P-256 WebCrypto private key. Non-extractable keys work. */
  privateKey: ExecNovigCallerSigningKey;
  /** HTTP method Core will send: GET, POST, or DELETE. */
  method: string;
  /** The exact path returned by Core's caller-auth-request, starting at the leading "/". */
  path: string;
  /** The exact canonical query string returned by Core. Empty when there is no query. */
  canonicalQuery?: string;
  /** The exact raw body bytes returned by Core. Omit for a bodyless request. */
  bodyString?: string;
  /** The hash Core returned. When supplied, a mismatch is refused before signing. */
  bodySha256?: string;
  /** Unix milliseconds. Defaults to a STRICTLY INCREASING value, so two requests signed in the
   *  same millisecond still differ. Required for Ed25519: that signature is deterministic, and
   *  two identical requests would produce identical signature bytes, which Core refuses as a
   *  replay. A caller-supplied value is used as-is. */
  timestamp?: number;
}

export type SignNovigCallerRequestResult = NovigCallerSignedRequest['headers'];

interface WebCryptoLike {
  subtle: {
    digest(algorithm: string, data: Uint8Array): Promise<ArrayBuffer>;
    sign(algorithm: unknown, key: unknown, data: Uint8Array): Promise<ArrayBuffer>;
  };
}

function validation(message: string): PredictefyError {
  return new PredictefyError({
    status: 400,
    code: 'VALIDATION_ERROR',
    message,
    retryable: false,
    exchange: 'novig',
  });
}

/** WebCrypto exists in browsers and Node 18+. Read it structurally so this module needs no DOM. */
function webCrypto(): WebCryptoLike {
  const value = (globalThis as { crypto?: WebCryptoLike }).crypto;
  if (!value?.subtle) {
    throw validation('WebCrypto subtle is required to sign a Novig request');
  }
  return value;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_64_RE = /^[0-9a-f]{64}$/;

/** UTF-8 encode the canonical string. The lines themselves never contain a newline (checked). */
function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return bytesToHex(new Uint8Array(await webCrypto().subtle.digest('SHA-256', bytes)));
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Standard base64 without touching btoa / Buffer, so the same code runs in a browser and Node. */
function base64(bytes: Uint8Array): string {
  let output = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index]!;
    const second = bytes[index + 1];
    const third = bytes[index + 2];
    const chunk = (first << 16) | ((second ?? 0) << 8) | (third ?? 0);
    output += BASE64_ALPHABET[(chunk >> 18) & 0x3f]!;
    output += BASE64_ALPHABET[(chunk >> 12) & 0x3f]!;
    output += second === undefined ? '=' : BASE64_ALPHABET[(chunk >> 6) & 0x3f]!;
    output += third === undefined ? '=' : BASE64_ALPHABET[chunk & 0x3f]!;
  }
  return output;
}

/** DER INTEGER from an unsigned big-endian value. A high bit needs a leading zero byte. */
function derInteger(value: Uint8Array): Uint8Array {
  let start = 0;
  while (start < value.length - 1 && value[start] === 0) start += 1;
  const trimmed = value.slice(start);
  const pad = (trimmed[0]! & 0x80) !== 0;
  const content = new Uint8Array((pad ? 1 : 0) + trimmed.length);
  if (pad) content[0] = 0;
  content.set(trimmed, pad ? 1 : 0);
  const encoded = new Uint8Array(2 + content.length);
  encoded[0] = 0x02;
  encoded[1] = content.length;
  encoded.set(content, 2);
  return encoded;
}

/** WebCrypto returns raw r||s (64 bytes) for P-256; Novig documents a DER SEQUENCE. */
function rawEcdsaToDer(raw: Uint8Array): Uint8Array {
  if (raw.length !== 64) {
    throw validation('Novig P-256 signatures must be 64 raw bytes from WebCrypto');
  }
  const r = derInteger(raw.slice(0, 32));
  const s = derInteger(raw.slice(32));
  const encoded = new Uint8Array(2 + r.length + s.length);
  encoded[0] = 0x30;
  encoded[1] = r.length + s.length;
  encoded.set(r, 2);
  encoded.set(s, 2 + r.length);
  return encoded;
}

/** The WebCrypto signing algorithm for a Novig key. Ed25519 and ECDSA P-256 only. */
function signingAlgorithm(key: ExecNovigCallerSigningKey): Record<string, unknown> {
  switch (key.algorithm.name) {
    case 'Ed25519':
      return { name: 'Ed25519' };
    case 'ECDSA':
      if (key.algorithm.namedCurve !== 'P-256') {
        throw validation('Novig ECDSA keys must use the P-256 curve');
      }
      return { name: 'ECDSA', hash: 'SHA-256' };
    default:
      throw validation(
        `Novig caller signing needs an Ed25519 or P-256 (ECDSA) private key, not ${key.algorithm.name}`,
      );
  }
}

function isP256(key: ExecNovigCallerSigningKey): boolean {
  return key.algorithm.name === 'ECDSA';
}

/** Strictly increasing Unix-millisecond clock. Two identical requests signed in the same
 *  millisecond would otherwise produce the same deterministic Ed25519 signature. */
let lastSignatureTimestamp = 0;
function nextTimestamp(now = Date.now()): number {
  lastSignatureTimestamp = now > lastSignatureTimestamp ? now : lastSignatureTimestamp + 1;
  return lastSignatureTimestamp;
}

/**
 * Build the six-line canonical string. It is exported so the Terminal spec and tests can pin the
 * exact bytes without duplicating the rule.
 */
export function buildNovigCanonicalString(input: {
  timestamp: string | number;
  method: string;
  path: string;
  canonicalQuery?: string;
  bodySha256: string;
}): string {
  return [
    'NOVIG-V3',
    String(input.timestamp),
    input.method.trim().toUpperCase(),
    input.path,
    input.canonicalQuery ?? '',
    input.bodySha256,
  ].join('\n');
}

/**
 * Sign one Novig V3 request with the caller's own WebCrypto key and return the three headers Core
 * forwards verbatim. Nothing here reads or exports the key: a non-extractable CryptoKey works.
 */
export async function signNovigCallerRequest(
  params: SignNovigCallerRequestParams,
): Promise<SignNovigCallerRequestResult> {
  if (typeof params.keyId !== 'string' || !UUID_RE.test(params.keyId)) {
    throw validation('Novig keyId must be the key UUID');
  }
  const method = params.method.trim().toUpperCase();
  if (method !== 'GET' && method !== 'POST' && method !== 'DELETE') {
    throw validation('Novig caller signing supports GET, POST, or DELETE');
  }
  const path = params.path;
  if (!path.startsWith('/')) {
    throw validation('Novig signed path must start with "/"');
  }
  // A newline in any signed line would let a value forge an extra canonical line.
  if (/[\r\n]/.test(path)) {
    throw validation('Novig signed path must not contain a newline');
  }
  const canonicalQuery = params.canonicalQuery ?? '';
  if (/[\r\n]/.test(canonicalQuery)) {
    throw validation('Novig canonical query must not contain a newline');
  }
  const timestamp = params.timestamp ?? nextTimestamp();
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) {
    throw validation('Novig signing timestamp must be a positive Unix-millisecond integer');
  }

  const bodySha256 =
    params.bodyString === undefined
      ? await sha256Hex(new Uint8Array())
      : await sha256Hex(utf8(params.bodyString));
  if (
    params.bodySha256 !== undefined &&
    (!HEX_64_RE.test(params.bodySha256) || params.bodySha256 !== bodySha256)
  ) {
    throw validation('Novig bodySha256 does not match the exact bodyString bytes');
  }
  const canonical = buildNovigCanonicalString({
    timestamp,
    method,
    path,
    canonicalQuery,
    bodySha256,
  });

  const signature = new Uint8Array(
    await webCrypto().subtle.sign(
      signingAlgorithm(params.privateKey),
      params.privateKey,
      utf8(canonical),
    ),
  );
  return {
    'Novig-Key-Id': params.keyId,
    'Novig-Timestamp': String(timestamp),
    'Novig-Signature': base64(isP256(params.privateKey) ? rawEcdsaToDer(signature) : signature),
  };
}

export interface NovigVenueCredentials {
  /** Caller's Novig V3 key UUID. */
  keyId: string;
  /** Non-extractable or extractable Ed25519 or P-256 WebCrypto private key. */
  privateKey: ExecNovigCallerSigningKey;
}

export interface NovigReadOptions {
  /** Optional transient caller credentials; never stored on the client. */
  credentials?: NovigVenueCredentials;
}

export interface NovigBalanceReadOptions extends NovigReadOptions {
  /** Optional subaccount trading key UUID for /v3/account/subaccounts/{keyId}/balance. */
  subaccountKeyId?: string;
}

export interface NovigPositionsReadOptions extends NovigReadOptions {
  eventId?: string;
  marketId?: string;
  outcomeId?: string;
  limit?: number;
  cursor?: string;
}

export interface NovigOpenOrdersReadOptions extends NovigReadOptions {
  status?: 'OPEN' | 'FILLED' | 'CANCELED' | 'REJECTED' | 'PENDING';
  marketId?: string;
  eventId?: string;
  outcomeId?: string;
  limit?: number;
  cursor?: string;
}

export interface NovigFillsReadOptions extends NovigReadOptions {
  marketId?: string;
  orderId?: string;
  outcomeId?: string;
  limit?: number;
  cursor?: string;
}

const NOVIG_EDGE_RESERVED_QUERY_KEYS = new Set(['Expires', 'Key-Pair-Id', 'Policy', 'Signature']);
const NOVIG_ORDER_STATUSES = new Set(['OPEN', 'FILLED', 'CANCELED', 'REJECTED', 'PENDING']);

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function canonicalNovigQuery(params: Record<string, string | number | undefined>): string {
  const queryEntries: Array<{ name: string; value: string }> = [];
  for (const [key, raw] of Object.entries(params)) {
    if (raw === undefined) continue;
    if (NOVIG_EDGE_RESERVED_QUERY_KEYS.has(key)) {
      throw validation(`Novig query parameter ${key} is reserved`);
    }
    const text = String(raw);
    if (/[\r\n\0]/.test(text) || !text.trim()) {
      throw validation(`Novig query parameter ${key} must be a non-empty single-line value`);
    }
    queryEntries.push({ name: encodeRfc3986(key), value: encodeRfc3986(text) });
  }
  queryEntries.sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : a.value < b.value ? -1 : a.value > b.value ? 1 : 0,
  );
  return queryEntries.map(({ name, value }) => `${name}=${value}`).join('&');
}

function novigOptText(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.trim() !== value ||
    /[\r\n\0]/.test(value)
  ) {
    throw validation(`Novig ${field} must be a non-empty string`);
  }
  return value;
}

function novigOptLimit(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 1_000) {
    throw validation('Novig limit must be an integer between 1 and 1000');
  }
  return value;
}

/** Browser-safe Novig V3 caller-signed direct account reader (Ed25519 / P-256 WebCrypto). */
export class NovigAccountClient {
  readonly #credentials?: NovigVenueCredentials;
  private readonly fetchImpl: typeof fetch;
  readonly #baseUrl: string;
  private readonly clock?: () => number;

  constructor(
    opts: {
      credentials?: NovigVenueCredentials;
      fetchImpl?: typeof fetch;
      baseUrl?: string;
      clock?: () => number;
    } = {},
  ) {
    this.#credentials = opts.credentials;
    this.fetchImpl = resolveFetch(opts.fetchImpl);
    this.#baseUrl = accountBaseUrl(opts.baseUrl ?? DEFAULT_NOVIG_V3_API_URL);
    this.clock = opts.clock;
  }

  isConfigured(): boolean {
    return Boolean(this.#credentials?.keyId && this.#credentials?.privateKey);
  }

  async fetchBalances(opts?: NovigBalanceReadOptions): Promise<AccountBalanceRow[]> {
    const subKey = opts?.subaccountKeyId;
    if (subKey !== undefined && (typeof subKey !== 'string' || !UUID_RE.test(subKey))) {
      throw validation('Novig subaccountKeyId must be a valid key UUID');
    }
    const path = subKey ? `/v3/account/subaccounts/${subKey}/balance` : '/v3/account/balance';
    const raw = await this.signedGet(path, {}, opts?.credentials);
    return normalizeV3Balances(
      raw,
      'novig',
      subKey ?? 'owner',
      new Date((this.clock ?? Date.now)()).toISOString(),
    );
  }

  fetchBalance(opts?: NovigBalanceReadOptions): Promise<AccountBalanceRow[]> {
    return this.fetchBalances(opts);
  }

  async fetchPositions(opts?: NovigPositionsReadOptions): Promise<AccountPositionRow[]> {
    const raw = await this.signedGet(
      '/v3/portfolio/positions',
      {
        eventId: novigOptText(opts?.eventId, 'eventId'),
        marketId: novigOptText(opts?.marketId, 'marketId'),
        outcomeId: novigOptText(opts?.outcomeId, 'outcomeId'),
        limit: novigOptLimit(opts?.limit),
        cursor: novigOptText(opts?.cursor, 'cursor'),
      },
      opts?.credentials,
    );
    return normalizeV3Positions(raw, 'novig', new Date((this.clock ?? Date.now)()).toISOString());
  }

  async fetchOpenOrders(opts?: NovigOpenOrdersReadOptions): Promise<AccountOpenOrderRow[]> {
    const status = opts?.status ?? 'OPEN';
    if (typeof status !== 'string' || !NOVIG_ORDER_STATUSES.has(status)) {
      throw validation('Novig order status must be OPEN, FILLED, CANCELED, REJECTED, or PENDING');
    }
    const raw = await this.signedGet(
      '/v3/orders',
      {
        status,
        marketId: novigOptText(opts?.marketId, 'marketId'),
        eventId: novigOptText(opts?.eventId, 'eventId'),
        outcomeId: novigOptText(opts?.outcomeId, 'outcomeId'),
        limit: novigOptLimit(opts?.limit),
        cursor: novigOptText(opts?.cursor, 'cursor'),
      },
      opts?.credentials,
    );
    return normalizeV3OpenOrders(raw, 'novig', status);
  }

  async fetchFills(opts?: NovigFillsReadOptions): Promise<AccountFillRow[]> {
    const raw = await this.signedGet(
      '/v3/portfolio/fills',
      {
        marketId: novigOptText(opts?.marketId, 'marketId'),
        orderId: novigOptText(opts?.orderId, 'orderId'),
        outcomeId: novigOptText(opts?.outcomeId, 'outcomeId'),
        limit: novigOptLimit(opts?.limit),
        cursor: novigOptText(opts?.cursor, 'cursor'),
      },
      opts?.credentials,
    );
    return normalizeV3Fills(raw, 'novig');
  }

  private async signedGet(
    path: string,
    params: Record<string, string | number | undefined>,
    override?: NovigVenueCredentials,
  ): Promise<unknown> {
    const creds = override ?? this.#credentials;
    if (!creds?.keyId || !creds?.privateKey) {
      throw new PredictefyError({
        status: 0,
        code: 'VENUE_CREDENTIALS_REQUIRED',
        message: 'Novig V3 keyId and privateKey are required for signed account reads',
        retryable: false,
        exchange: 'novig',
      });
    }
    const canonicalQuery = canonicalNovigQuery(params);
    const headers = await signNovigCallerRequest({
      keyId: creds.keyId,
      privateKey: creds.privateKey,
      method: 'GET',
      path,
      canonicalQuery,
      ...(this.clock ? { timestamp: this.clock() } : {}),
    });
    const url = `${this.#baseUrl}${path}${canonicalQuery ? `?${canonicalQuery}` : ''}`;
    return fetchVenueJson<unknown>(this.fetchImpl, url, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        ...headers,
      },
      redirect: 'error',
    });
  }
}
