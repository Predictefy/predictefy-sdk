import { constants } from 'node:fs';
import { mkdir, open, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { DEFAULT_BASE_URL } from '@predictefy/sdk';
import { UsageError } from './args.js';
import { parseKeyPath, redactConfigText } from './config-redact.js';

export const CONFIG_TEMPLATE = `# Predictefy CLI config
# API keys are never accepted as command-line arguments.
# Create a key in the Predictefy developer portal, then paste it below.
api_key = ""

[trading]
# Trading also requires PREDICTEFY_EXEC_BASE_URL and an env-only venue signing key.
enabled = false
`;

export function configPath(env: NodeJS.ProcessEnv, home: string): string {
  const root = env.PREDICTEFY_HOME?.trim() || join(home, '.predictefy');
  // A relative root (an unexpanded "~/x", or a blank home) would make the secret-bearing
  // config, and the trading opt-in, depend on the current directory.
  if (/\p{Cc}/u.test(root)) throw new UsageError('config directory contains control characters');
  if (!isAbsolute(root)) {
    throw new UsageError('the config directory must be absolute; set PREDICTEFY_HOME to one');
  }
  return join(root, 'config.toml');
}

export async function initConfig(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try {
    // Refuse to replace an existing secret-bearing config.
    await writeFile(path, CONFIG_TEMPLATE, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (!hasErrorCode(error, 'EEXIST')) throw error;
    throw new Error(`a config already exists at ${path}; it was not changed`);
  }
}

export async function showConfig(path: string): Promise<string> {
  try {
    return redactApiKeys(await readConfig(path));
  } catch (error) {
    if (!isMissingFile(error)) throw error;
    throw new Error(`no config at ${path}; run predictefy config init to create one`);
  }
}

const MAX_CONFIG_BYTES = 1024 * 1024;

async function readConfig(path: string): Promise<string> {
  // Opening a pipe must not block before the file type check.
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new UsageError('config must be a regular file');
    // Read one byte past the limit so growth during the read cannot hide a second opt-in.
    const buffer = Buffer.allocUnsafe(MAX_CONFIG_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset);
      if (!bytesRead) return buffer.toString('utf8', 0, offset);
      offset += bytesRead;
    }
    throw new UsageError('config exceeds 1 MiB');
  } finally {
    await file.close();
  }
}

/** Replaces every recognized credential value and secret token across TOML, JSON, YAML,
 *  and env-style layouts. Fails closed on malformed or unterminated values. */
export function redactApiKeys(source: string): string {
  return redactConfigText(source);
}

function validateApiKey(value: string): string {
  if (/[^\x21-\x7e]/.test(value))
    throw new UsageError('API key must contain only visible ASCII characters');
  return value;
}

export async function loadApiKey(
  env: NodeJS.ProcessEnv,
  home: string,
): Promise<string | undefined> {
  const fromEnv = env.PREDICTEFY_API_KEY?.trim();
  if (fromEnv) return validateApiKey(fromEnv);
  const value = await loadTopLevelString(env, home, 'api_key');
  return value ? validateApiKey(value) : undefined;
}

/** The Portal session token stored as top-level `portal_session_token` in the config. Its name
 *  ends in `sessiontoken`, so `config show` already redacts it. The caller validates the value. */
export async function loadPortalSessionToken(
  env: NodeJS.ProcessEnv,
  home: string,
): Promise<string | undefined> {
  return loadTopLevelString(env, home, 'portal_session_token');
}

/** The Portal session values set in the environment. The caller validates them. Portal sessions
 *  are never read from command arguments, which leak into shell history and process lists. */
export function portalSessionEnv(env: NodeJS.ProcessEnv): { token?: string; cookie?: string } {
  return { token: env.PREDICTEFY_PORTAL_TOKEN, cookie: env.PREDICTEFY_PORTAL_COOKIE };
}

/** Every Portal session source in precedence order: PREDICTEFY_PORTAL_TOKEN, then
 *  PREDICTEFY_PORTAL_COOKIE, then `portal_session_token` in the config. The config file is read
 *  only when both environment values are blank. */
export async function loadPortalSessionInputs(
  env: NodeJS.ProcessEnv,
  home: string,
): Promise<{ envToken?: string; envCookie?: string; configToken?: string }> {
  const { token, cookie } = portalSessionEnv(env);
  const configToken =
    token?.trim() || cookie?.trim() ? undefined : await loadPortalSessionToken(env, home);
  return { envToken: token, envCookie: cookie, configToken };
}

async function loadTopLevelString(
  env: NodeJS.ProcessEnv,
  home: string,
  name: string,
): Promise<string | undefined> {
  let source: string;
  try {
    source = await readConfig(configPath(env, home));
  } catch (error) {
    if (isMissingFile(error)) return undefined;
    throw error;
  }

  // Never select the first of two keys or a key belonging to another table.
  let value: string | undefined;
  let inTable = false;
  for (const line of source.split(/\r?\n/)) {
    if (line.trimStart().startsWith('[')) inTable = true;
    const parsed = parseKeyPath(line, true);
    if (parsed?.path.at(-1) !== name) continue;
    const match = /^=\s*(?:"([^"]*)"|'([^']*)')\s*(?:#.*)?$/.exec(parsed.rest);
    if (
      !match ||
      value !== undefined ||
      inTable ||
      parsed.path.length !== 1 ||
      /"""|'''|\r(?!\n)/.test(source)
    ) {
      throw new UsageError(`config must contain a single quoted ${name} at the top level`);
    }
    value = (match[1] ?? match[2]!).trim();
  }
  return value || undefined;
}

export async function loadTradingEnabled(env: NodeJS.ProcessEnv, home: string): Promise<boolean> {
  let source: string;
  try {
    source = await readConfig(configPath(env, home));
  } catch (error) {
    if (isMissingFile(error)) return false;
    throw error;
  }

  return tradingEnabled(source);
}

/** True only for exactly one `[trading]` table holding exactly one `enabled = true`. TOML rejects
 *  a repeated key or table, so any repeat, any quoted or dotted equivalent of `trading.enabled`
 *  elsewhere, or any line this scanner cannot parse leaves trading off. */
export function tradingEnabled(source: string): boolean {
  // Multi-line strings can hold fake `[trading]` lines, and a lone CR is not a TOML newline.
  if (/"""|'''|\r(?!\n)/.test(source)) return false;
  let section: string[] = [];
  let tradingTables = 0;
  const assignments: { direct: boolean; value: string }[] = [];
  for (const rawLine of source.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      const arrayTable = line.startsWith('[[');
      const close = arrayTable ? ']]' : ']';
      const parsed = parseKeyPath(line.slice(close.length));
      if (!parsed?.rest.startsWith(close)) return false;
      if (!/^\s*(?:#.*)?$/.test(parsed.rest.slice(close.length))) return false;
      section = parsed.path;
      if (samePath(section, ['trading']) && !arrayTable) tradingTables += 1;
      else if (touchesTradingEnabled(section)) return false;
      continue;
    }
    const parsed = parseKeyPath(line);
    if (!parsed?.rest.startsWith('=')) return false;
    const full = [...section, ...parsed.path];
    if (samePath(full, ['trading', 'enabled'])) {
      const direct = samePath(section, ['trading']) && parsed.path.length === 1;
      assignments.push({ direct, value: parsed.rest.slice(1).trim() });
    } else if (touchesTradingEnabled(full)) {
      return false;
    }
  }
  if (tradingTables !== 1 || assignments.length !== 1 || !assignments[0]!.direct) return false;
  return /^true\s*(?:#.*)?$/.test(assignments[0]!.value);
}

function samePath(path: string[], expected: string[]): boolean {
  return path.length === expected.length && path.every((part, index) => part === expected[index]);
}

/** `trading` itself (an inline table or array), or `trading.enabled` and anything under it. The
 *  one accepted `enabled` assignment is matched before this check runs. */
function touchesTradingEnabled(path: string[]): boolean {
  return samePath(path, ['trading']) || samePath(path.slice(0, 2), ['trading', 'enabled']);
}

/** PREDICTEFY_EXEC_BASE_URL receives the API key and signed orders. Blank means unset. */
export function execBaseUrl(env: NodeJS.ProcessEnv): string | undefined {
  const raw = env.PREDICTEFY_EXEC_BASE_URL?.trim();
  if (!raw) return undefined;
  secureUrl(raw, 'PREDICTEFY_EXEC_BASE_URL');
  return raw;
}

/** The reads API address, which receives the API key: `--base-url`, then PREDICTEFY_API_URL, then
 *  the hosted API. A blank variable means unset, but a blank flag is a mistake. The result is
 *  normalized without a trailing slash, so it compares equal to DEFAULT_BASE_URL. */
export function apiBaseUrl(env: NodeJS.ProcessEnv, flag?: string): string {
  const raw = flag?.trim() ?? env.PREDICTEFY_API_URL?.trim();
  if (flag === undefined && !raw) return DEFAULT_BASE_URL;
  const url = secureUrl(raw ?? '', flag === undefined ? 'PREDICTEFY_API_URL' : '--base-url');
  return url.href.replace(/\/+$/, '');
}

export const DEFAULT_PORTAL_URL = 'https://portal.predictefy.com';

/** The Portal address, which receives the signed-in Portal session: PREDICTEFY_PORTAL_URL, then the
 *  hosted Portal. A blank variable means unset. Normalized without a trailing slash. */
export function portalBaseUrl(env: NodeJS.ProcessEnv): string {
  const raw = env.PREDICTEFY_PORTAL_URL?.trim();
  if (!raw) return DEFAULT_PORTAL_URL;
  return secureUrl(raw, 'PREDICTEFY_PORTAL_URL').href.replace(/\/+$/, '');
}

/** An address that receives the API key must be an https origin (plain http only on loopback)
 *  with no credentials, query, or fragment. The error never echoes the value, because it may
 *  embed credentials. */
function secureUrl(raw: string, name: string): URL {
  // URL() silently drops a bare trailing `?` or `#` and strips tabs and newlines, so the raw
  // value must hold no query or fragment marker, whitespace, or control char.
  if (/[\s\p{Cc}?#\\]/u.test(raw) || !/^https?:\/\/[^/@]+(?:\/|$)/i.test(raw)) {
    throw new UsageError(
      `${name} must be an https:// origin without whitespace, query, or fragment`,
    );
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UsageError(`${name} must be an absolute https:// URL`);
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const loopback = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  const secure = url.protocol === 'https:' || (url.protocol === 'http:' && loopback);
  if (!secure || url.username || url.password || url.search || url.hash) {
    throw new UsageError(
      `${name} must be an https:// origin (http:// only for localhost) ` +
        'without credentials, query, or fragment',
    );
  }
  return url;
}

function isMissingFile(error: unknown): boolean {
  return hasErrorCode(error, 'ENOENT');
}

function hasErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as NodeJS.ErrnoException).code === code
  );
}
