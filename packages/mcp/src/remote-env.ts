// remote-env.ts - boot checks and config for the hosted remote MCP server.
//
// Fail-closed rule: the hosted server refuses to start when ANY trading, paper, webhook,
// billing, wallet, private-key or shared API-key variable is present in its environment, set to
// any value (empty included). A hosted read service has no use for one, so its presence means a
// misconfigured deploy. Error messages name the variables, never their values.
import { DEFAULT_BASE_URL } from '@predictefy/sdk';
import { DEFAULT_TIMEOUT_MS } from './guardrails.js';
import { parseReadOnlyEnv } from './read-only-mode.js';
import { VENUES } from './venues.js';

/** Exact names that must be absent. PREDICTEFY_API_KEY is here because a shared key in the
 *  environment would be a credential every caller could borrow; each request brings its own. */
const FORBIDDEN_EXACT = new Set([
  'MCP_ENABLE_TRADE',
  'PREDICTEFY_API_KEY',
  'PREDICTEFY_EVM_PRIVATE_KEY',
]);

/** Name prefixes that must be absent: exec service config and local-signing venue credentials. */
const FORBIDDEN_PREFIXES = ['MCP_EXEC_', 'PREDICTEFY_VENUE_CRED_'];

/** Substrings that mark key material anywhere in a name. */
const FORBIDDEN_SUBSTRINGS = ['PRIVATE_KEY', 'PRIVATEKEY', 'MNEMONIC', 'SEED_PHRASE'];

/** Underscore-separated words that mark a write or money surface anywhere in a name. */
const FORBIDDEN_WORDS = new Set([
  'TRADE',
  'TRADING',
  'PAPER',
  'WEBHOOK',
  'WEBHOOKS',
  'BILLING',
  'STRIPE',
  'WALLET',
]);

/** Uppercase venue prefixes derived from the venue registry: venue credentials of any kind. */
const VENUE_PREFIXES = Object.keys(VENUES).map((venue) => `${venue.toUpperCase()}_`);

/** True when an env var name matches any forbidden rule. Pure. */
export function isForbiddenRemoteEnvName(name: string): boolean {
  if (typeof name !== 'string' || name.length === 0) return false;
  const upper = name.toUpperCase();
  if (FORBIDDEN_EXACT.has(upper)) return true;
  if (FORBIDDEN_PREFIXES.some((prefix) => upper.startsWith(prefix))) return true;
  if (VENUE_PREFIXES.some((prefix) => upper.startsWith(prefix))) return true;
  if (FORBIDDEN_SUBSTRINGS.some((part) => upper.includes(part))) return true;
  return upper.split('_').some((word) => FORBIDDEN_WORDS.has(word));
}

/** The forbidden variable names present in env (set to anything, empty included), sorted. */
export function forbiddenRemoteEnvNames(env: NodeJS.ProcessEnv): string[] {
  return Object.keys(env)
    .filter((name) => env[name] !== undefined && isForbiddenRemoteEnvName(name))
    .sort();
}

/** Refuse to boot on any forbidden variable, or on MCP_READ_ONLY set to anything other than an
 *  "on" value: hosted remote mode is always read-only. Names only, never values. */
export function assertRemoteBootEnv(env: NodeJS.ProcessEnv): void {
  const forbidden = forbiddenRemoteEnvNames(env);
  if (forbidden.length > 0) {
    throw new Error(
      'hosted remote MCP refuses to start: remove these trading, wallet, key or account ' +
        `variables from its environment: ${forbidden.join(', ')}`,
    );
  }
  if (env.MCP_READ_ONLY !== undefined && parseReadOnlyEnv(env.MCP_READ_ONLY) !== true) {
    throw new Error('hosted remote MCP is always read-only; unset MCP_READ_ONLY or set it to true');
  }
}

/** Request body cap from the spec (64 KiB). An MCP request is a small JSON-RPC message. */
export const REMOTE_MAX_BODY_BYTES = 64 * 1024;
/** Per-instance cap on requests in flight (spec section 4.3). Above it the server answers 503. */
export const REMOTE_MAX_CONCURRENT = 64;
/** Upper bound for the per-tool upstream budget (spec section 2: at most 15 s). */
const MAX_TIMEOUT_MS = 15_000;

export interface RemoteConfig {
  /** TCP port to listen on (PORT, default 8080, as Cloud Run sets it; 0 picks a free port). */
  port: number;
  /** Interface to bind (MCP_REMOTE_HOST, default 0.0.0.0 for a container). */
  host: string;
  /** Reads API origin each caller's key is forwarded to (PREDICTEFY_API_URL). */
  baseUrl: string;
  /** Per-tool-call upstream budget in ms (PREDICTEFY_MCP_TIMEOUT_MS, at most 15000). */
  timeoutMs: number;
  /** Browser origins allowed to call /mcp (MCP_REMOTE_ALLOWED_ORIGINS, comma-separated). Empty
   *  means a request that carries any Origin header is refused. */
  allowedOrigins: ReadonlySet<string>;
  maxBodyBytes: number;
  maxConcurrent: number;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** PREDICTEFY_API_URL receives the caller's API key, so it must be https (plain http only on
 *  loopback, for local runs) with no credentials, query or fragment. The stdio server applies the
 *  same rule (server.ts). Errors never echo the value. */
export function parseBaseUrl(value: string | undefined): string {
  if (value === undefined) return DEFAULT_BASE_URL;
  const raw = value.trim();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('PREDICTEFY_API_URL is not a valid URL');
  }
  const loopback = LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new Error('PREDICTEFY_API_URL must be https (plain http is allowed only on loopback)');
  }
  if (url.username !== '' || url.password !== '') {
    throw new Error('PREDICTEFY_API_URL must not embed credentials');
  }
  // URL() drops tabs, newlines and a bare trailing `?` or `#`, so the raw text is checked. A query
  // or fragment would swallow every path that is appended to this address.
  if (/[\s\p{Cc}?#\\]/u.test(raw)) {
    throw new Error(
      'PREDICTEFY_API_URL must have no whitespace, control character, query or fragment',
    );
  }
  return raw.replace(/\/+$/, '');
}

function parseIntegerInRange(raw: string | undefined, name: string, min: number, max: number) {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (raw.trim() === '' || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer in [${min}, ${max}]`);
  }
  return value;
}

/** Each entry must be a bare origin such as https://claude.ai (scheme, host, optional port). */
function parseAllowedOrigins(raw: string | undefined): ReadonlySet<string> {
  const origins = new Set<string>();
  for (const entry of (raw ?? '').split(',')) {
    const trimmed = entry.trim();
    if (trimmed === '') continue;
    let origin: string;
    try {
      origin = new URL(trimmed).origin;
    } catch {
      throw new Error(
        'MCP_REMOTE_ALLOWED_ORIGINS entries must be origins like https://example.com',
      );
    }
    if (origin === 'null' || origin !== trimmed.replace(/\/$/, '').toLowerCase()) {
      throw new Error(
        'MCP_REMOTE_ALLOWED_ORIGINS entries must be origins like https://example.com',
      );
    }
    origins.add(origin);
  }
  return origins;
}

/** Build the runtime config from env. Call assertRemoteBootEnv first. Any bad value throws. */
export function remoteConfigFromEnv(env: NodeJS.ProcessEnv): RemoteConfig {
  return {
    port: parseIntegerInRange(env.PORT, 'PORT', 0, 65_535) ?? 8080,
    host: env.MCP_REMOTE_HOST?.trim() || '0.0.0.0',
    baseUrl: parseBaseUrl(env.PREDICTEFY_API_URL),
    timeoutMs:
      parseIntegerInRange(
        env.PREDICTEFY_MCP_TIMEOUT_MS,
        'PREDICTEFY_MCP_TIMEOUT_MS',
        1,
        MAX_TIMEOUT_MS,
      ) ?? Math.min(DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS),
    allowedOrigins: parseAllowedOrigins(env.MCP_REMOTE_ALLOWED_ORIGINS),
    maxBodyBytes: REMOTE_MAX_BODY_BYTES,
    maxConcurrent: REMOTE_MAX_CONCURRENT,
  };
}
