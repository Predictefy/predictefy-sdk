// Pure boundary parsing for signed-in Portal sessions used by the assistant and proposal commands.
// The Portal API reads `Authorization: Bearer <privy access token>` and an optional
// `x-privy-id-token`. A browser cookie header carries the same tokens as `privy-token` and
// `privy-id-token`, so a cookie is converted to those headers and never forwarded as a cookie.
// No error message here ever contains the rejected value. Sessions come only from the environment
// or the config, never from command arguments, just as API keys never do.
import type { ValidationResult } from './agents-ta1b.js';
import { redactLiveText } from './commands/agents-live.js';

export const MAX_PORTAL_TOKEN_LENGTH = 8_192;
export const MAX_PORTAL_COOKIE_LENGTH = 16_384;
export const PORTAL_ACCESS_COOKIE = 'privy-token';
export const PORTAL_IDENTITY_COOKIE = 'privy-id-token';

/** Where the session came from, highest precedence first. */
export type PortalSessionSource = 'env' | 'config';
export type PortalSessionKind = 'token' | 'cookie';

export interface PortalSession {
  source: PortalSessionSource;
  kind: PortalSessionKind;
  accessToken: string;
  identityToken?: string;
  /** Every raw value that must be masked in output, including the full cookie text. */
  secrets: string[];
}

export interface PortalSessionInputs {
  envToken?: unknown;
  envCookie?: unknown;
  configToken?: unknown;
}

const TOKEN_VALUE = /^[\x21-\x7e]+$/;
// Cookie values exclude separators so one pair cannot smuggle another.
const COOKIE_VALUE = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/;
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function present(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Retired command-line session flags. A secret on argv leaks into shell history and process
 *  lists, so these are refused before parsing. */
export const REFUSED_SESSION_FLAGS = ['--portal-token', '--portal-cookie'] as const;

/** The first retired session flag in `argv` (alone or as `--flag=value`), up to a `--`
 *  terminator. Only the flag name is returned, never the value that follows it. */
export function findRefusedSessionFlag(argv: readonly unknown[]): string | undefined {
  for (const arg of argv) {
    if (typeof arg !== 'string') continue;
    if (arg === '--') return undefined;
    const name = REFUSED_SESSION_FLAGS.find((flag) => arg === flag || arg.startsWith(`${flag}=`));
    if (name !== undefined) return name;
  }
  return undefined;
}

/** The usage error for a retired session flag. It names the flag and never the value. */
export function refusedSessionFlagMessage(flag: string): string {
  return (
    `${flag} is not accepted, because command arguments leak into shell history and process ` +
    'lists. Set PREDICTEFY_PORTAL_TOKEN or PREDICTEFY_PORTAL_COOKIE, or add ' +
    'portal_session_token to the config.'
  );
}

/** Strict parser for a Portal bearer token. An optional `Bearer ` prefix is accepted. */
export function parsePortalToken(value: unknown, label: string): ValidationResult<string> {
  if (typeof value !== 'string') {
    return { ok: false, error: `${label} must be a string` };
  }
  const token = value.trim().replace(/^Bearer\s+/i, '');
  if (token.length === 0) {
    return { ok: false, error: `${label} must not be blank` };
  }
  if (token.length > MAX_PORTAL_TOKEN_LENGTH || !TOKEN_VALUE.test(token)) {
    return {
      ok: false,
      error: `${label} must be 1 to ${MAX_PORTAL_TOKEN_LENGTH} visible ASCII characters without spaces`,
    };
  }
  return { ok: true, value: token };
}

/** Strict parser for a Portal cookie header. It must hold exactly one `privy-token` pair and at
 *  most one `privy-id-token` pair. Other cookies are ignored and never sent. */
export function parsePortalCookie(
  value: unknown,
  label: string,
): ValidationResult<{ accessToken: string; identityToken?: string }> {
  if (typeof value !== 'string') {
    return { ok: false, error: `${label} must be a string` };
  }
  const text = value.trim().replace(/^cookie:\s*/i, '');
  if (text.length === 0) {
    return { ok: false, error: `${label} must not be blank` };
  }
  if (text.length > MAX_PORTAL_COOKIE_LENGTH || /\p{Cc}/u.test(text)) {
    return {
      ok: false,
      error: `${label} must be at most ${MAX_PORTAL_COOKIE_LENGTH} characters without control characters`,
    };
  }
  let accessToken: string | undefined;
  let identityToken: string | undefined;
  for (const part of text.split(';')) {
    const pair = part.trim();
    if (pair.length === 0) continue;
    const split = pair.indexOf('=');
    if (split < 1) {
      return { ok: false, error: `${label} must be a list of name=value pairs` };
    }
    const name = pair.slice(0, split).trim();
    const raw = pair.slice(split + 1).trim();
    const cookieValue =
      raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
    if (!COOKIE_NAME.test(name)) {
      return { ok: false, error: `${label} contains an invalid cookie name` };
    }
    if (name !== PORTAL_ACCESS_COOKIE && name !== PORTAL_IDENTITY_COOKIE) continue;
    if (!COOKIE_VALUE.test(cookieValue) || cookieValue.length > MAX_PORTAL_TOKEN_LENGTH) {
      return { ok: false, error: `${label} has an invalid ${name} value` };
    }
    if (name === PORTAL_ACCESS_COOKIE) {
      if (accessToken !== undefined) {
        return { ok: false, error: `${label} must hold ${PORTAL_ACCESS_COOKIE} only once` };
      }
      accessToken = cookieValue;
    } else {
      if (identityToken !== undefined) {
        return { ok: false, error: `${label} must hold ${PORTAL_IDENTITY_COOKIE} only once` };
      }
      identityToken = cookieValue;
    }
  }
  if (accessToken === undefined) {
    return { ok: false, error: `${label} must hold a ${PORTAL_ACCESS_COOKIE} cookie` };
  }
  return {
    ok: true,
    value: identityToken === undefined ? { accessToken } : { accessToken, identityToken },
  };
}

function fromToken(
  value: unknown,
  label: string,
  source: PortalSessionSource,
): ValidationResult<PortalSession> {
  const token = parsePortalToken(value, label);
  if (!token.ok) return token;
  const secrets = present(value) ? [value.trim(), token.value] : [token.value];
  return { ok: true, value: { source, kind: 'token', accessToken: token.value, secrets } };
}

function fromCookie(
  value: unknown,
  label: string,
  source: PortalSessionSource,
): ValidationResult<PortalSession> {
  const cookie = parsePortalCookie(value, label);
  if (!cookie.ok) return cookie;
  const secrets = [cookie.value.accessToken];
  if (cookie.value.identityToken !== undefined) secrets.push(cookie.value.identityToken);
  if (present(value)) secrets.push(value.trim());
  return {
    ok: true,
    value: {
      source,
      kind: 'cookie',
      accessToken: cookie.value.accessToken,
      ...(cookie.value.identityToken === undefined
        ? {}
        : { identityToken: cookie.value.identityToken }),
      secrets,
    },
  };
}

/**
 * Pick one Portal session. Precedence, highest first:
 * 1. PREDICTEFY_PORTAL_TOKEN, then PREDICTEFY_PORTAL_COOKIE,
 * 2. `portal_session_token` in the config file.
 * Blank environment and config values count as unset. A present but invalid value at the winning
 * level is an error; it never falls through to a lower level.
 */
export function resolvePortalSession(
  inputs: PortalSessionInputs,
): ValidationResult<PortalSession | undefined> {
  const { envToken, envCookie, configToken } = inputs;
  if (present(envToken)) return fromToken(envToken, 'PREDICTEFY_PORTAL_TOKEN', 'env');
  if (present(envCookie)) return fromCookie(envCookie, 'PREDICTEFY_PORTAL_COOKIE', 'env');
  if (present(configToken)) return fromToken(configToken, 'portal_session_token', 'config');
  return { ok: true, value: undefined };
}

/** The request headers that carry a Portal session. */
export function portalAuthHeaders(session: PortalSession): Record<string, string> {
  return {
    authorization: `Bearer ${session.accessToken}`,
    ...(session.identityToken === undefined ? {} : { 'x-privy-id-token': session.identityToken }),
  };
}

/** Mask every raw session secret and recognizable credential token, preserving domain codes. */
export function redactPortalSecrets(text: string, secrets: readonly string[]): string {
  return redactLiveText(text, secrets);
}
