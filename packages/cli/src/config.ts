import { constants } from 'node:fs';
import { mkdir, open, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { UsageError } from './args.js';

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

// Unicode separators can be inside a quoted value. Splitting there leaks its suffix.
const LINE_BREAK = /\r\n|[\n\r]/g;
const API_KEY_LINE = /^[^\S\r\n\u2028\u2029]*["']?api_key["']?[^\S\r\n]*=[^\S\r\n]*/m;

function apiKeyPrefix(line: string): string | undefined {
  // Quoted TOML segments can encode the same name with Unicode escapes.
  const parsed = parseKeyPath(line, true);
  if (parsed?.path.at(-1) === 'api_key' && parsed.rest.startsWith('=')) {
    return line.slice(0, line.length - parsed.rest.slice(1).trimStart().length);
  }
  // Retain malformed-key coverage, including after a JS line separator.
  const direct = API_KEY_LINE.exec(line);
  return direct ? line.slice(0, direct.index + direct[0].length) : undefined;
}

// A closed string, or a bare token with no quote in it (so `"a#b` is never split at `#`),
// followed only by a real comment.
const CLOSED_VALUE = /^(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s#"']+)(\s*(?:#.*)?)$/;

/** Replaces every api_key value with "REDACTED". It fails closed: a value it cannot parse loses
 *  the rest of its line, and an unterminated multi-line string hides the rest of the file. */
export function redactApiKeys(source: string): string {
  let out = '';
  let pos = 0;
  while (pos < source.length) {
    const [end, next] = lineEnd(source, pos);
    const line = source.slice(pos, end);
    const prefix = apiKeyPrefix(line);
    if (prefix === undefined) {
      out += source.slice(pos, next);
      pos = next;
      continue;
    }
    const value = line.slice(prefix.length);
    const delimiter = value.startsWith('"""') ? '"""' : value.startsWith("'''") ? "'''" : '';
    if (!delimiter) {
      const kept = CLOSED_VALUE.exec(value)?.[1] ?? '';
      out += `${prefix}"REDACTED"${kept}${source.slice(end, next)}`;
      pos = next;
      continue;
    }
    const close = closeMultiline(source, pos + prefix.length + 3, delimiter);
    if (close < 0) return `${out}${prefix}"REDACTED"${source.slice(end, next)}`;
    // Drop the rest of the closing line too, because extra quotes there still belong to the value.
    const [closeEnd, closeNext] = lineEnd(source, close);
    out += `${prefix}"REDACTED"${source.slice(closeEnd, closeNext)}`;
    pos = closeNext;
  }
  return out;
}

/** Returns [index of the line terminator, index of the next line] for the line at `pos`. */
function lineEnd(source: string, pos: number): [number, number] {
  LINE_BREAK.lastIndex = pos;
  const match = LINE_BREAK.exec(source);
  return match ? [match.index, match.index + match[0].length] : [source.length, source.length];
}

/** Index just past the closing delimiter, or -1 when the string never closes. In a basic
 *  string a backslash escapes the next char, so `\"""` does not close it. */
function closeMultiline(source: string, from: number, delimiter: string): number {
  if (delimiter === "'''") {
    const index = source.indexOf(delimiter, from);
    return index < 0 ? -1 : index + 3;
  }
  for (let index = from; index < source.length; index += 1) {
    if (source[index] === '\\') index += 1;
    else if (source.startsWith(delimiter, index)) return index + 3;
  }
  return -1;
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

  let source: string;
  try {
    source = await readConfig(configPath(env, home));
  } catch (error) {
    if (isMissingFile(error)) return undefined;
    throw error;
  }

  const match = source.match(
    /^[^\S\r\n]*api_key[^\S\r\n]*=[^\S\r\n]*(?:"([^"\r\n]*)"|'([^'\r\n]*)')[^\S\r\n]*(?:#[^\r\n]*)?$/m,
  );
  const value = (match?.[1] ?? match?.[2])?.trim();
  return value ? validateApiKey(value) : undefined;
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

/** Parses a TOML dotted key (bare, "basic", or 'literal' parts) into decoded segments, so
 *  `"trading"."enabled"` and `trading.enabled` compare equal. Undefined when it is not a key. */
function parseKeyPath(
  text: string,
  forRedaction = false,
): { path: string[]; rest: string } | undefined {
  const path: string[] = [];
  let rest = text.trimStart();
  for (;;) {
    const match = /^(?:([A-Za-z0-9_-]+)|("(?:\\.|[^"\\])*")|'([^']*)')/.exec(rest);
    if (!match) return undefined;
    let segment = match[1] ?? match[3];
    if (segment === undefined) {
      try {
        // Redact long TOML escapes for ASCII names too. Keep trading opt-in strict.
        const quoted = forRedaction
          ? match[2]!.replace(/\\U0000([\da-fA-F]{4})/g, '\\u$1')
          : match[2]!;
        segment = JSON.parse(quoted) as string;
      } catch {
        return undefined;
      }
    }
    path.push(segment);
    rest = rest.slice(match[0].length).trimStart();
    if (!rest.startsWith('.')) return { path, rest };
    rest = rest.slice(1).trimStart();
  }
}

function samePath(path: string[], expected: string[]): boolean {
  return path.length === expected.length && path.every((part, index) => part === expected[index]);
}

/** `trading` itself (an inline table or array), or `trading.enabled` and anything under it. The
 *  one accepted `enabled` assignment is matched before this check runs. */
function touchesTradingEnabled(path: string[]): boolean {
  return samePath(path, ['trading']) || samePath(path.slice(0, 2), ['trading', 'enabled']);
}

/** PREDICTEFY_EXEC_BASE_URL receives the API key and signed orders, so it must be an https
 *  origin (plain http only on loopback) with no credentials, query, or fragment. Blank means
 *  unset. The error never echoes the value, because it may embed credentials. */
export function execBaseUrl(env: NodeJS.ProcessEnv): string | undefined {
  const raw = env.PREDICTEFY_EXEC_BASE_URL?.trim();
  if (!raw) return undefined;
  // URL() silently drops a bare trailing `?` or `#` and strips tabs and newlines, so the raw
  // value must hold no query or fragment marker, whitespace, or control char.
  if (/[\s\p{Cc}?#\\]/u.test(raw) || !/^https?:\/\/[^/@]+(?:\/|$)/i.test(raw)) {
    throw new UsageError(
      'PREDICTEFY_EXEC_BASE_URL must be an https:// origin without whitespace, query, or fragment',
    );
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UsageError('PREDICTEFY_EXEC_BASE_URL must be an absolute https:// URL');
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const loopback = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  const secure = url.protocol === 'https:' || (url.protocol === 'http:' && loopback);
  if (!secure || url.username || url.password || url.search || url.hash) {
    throw new UsageError(
      'PREDICTEFY_EXEC_BASE_URL must be an https:// origin (http:// only for localhost) ' +
        'without credentials, query, or fragment',
    );
  }
  return raw;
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
