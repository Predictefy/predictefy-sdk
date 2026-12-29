// Shared argument parsers and the usage-error type. Extracted from cli.ts so every
// command family module validates identically instead of re-deriving its own rules.
import { InvalidArgumentError, type Command } from 'commander';
import { isCredentialField } from './output.js';

/** A caller mistake (exit 2), never an API failure (exit 1). */
export class UsageError extends Error {}

// Accepts standard decimal notation only: no hex (0x), binary (0b), or octal (0o) prefixes.
export const DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

export function positiveInteger(value: string): number {
  if (!/^\d+$/.test(value)) throw new InvalidArgumentError('expected a positive integer');
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new InvalidArgumentError('expected a positive integer');
  }
  return parsed;
}

export function nonNegativeInteger(value: string): number {
  if (!/^\d+$/.test(value)) throw new InvalidArgumentError('expected a non-negative integer');
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new InvalidArgumentError('expected a non-negative integer');
  }
  return parsed;
}

export function positiveNumber(value: string): number {
  if (!DECIMAL_RE.test(value.trim())) {
    throw new InvalidArgumentError('expected a positive number');
  }
  const parsed = Number(value);
  if (!isLosslessNumber(parsed) || parsed <= 0) {
    throw new InvalidArgumentError('expected a positive number');
  }
  return parsed;
}

// setTimeout holds at most 2^31-1 ms. A longer wait fires after 1 ms, so polling would never pause.
const MAX_POLL_SECONDS = 2_147_483;

/** Seconds between polls, short enough for one timer to hold. */
export function pollSeconds(value: string): number {
  const parsed = positiveNumber(value);
  if (parsed > MAX_POLL_SECONDS) {
    throw new InvalidArgumentError(`expected at most ${MAX_POLL_SECONDS} seconds`);
  }
  return parsed;
}

// WHY (2026-09-29, SPORTS-3.1): Validate USD cents before the SDK can make a request.
export function stakeUsd(value: string): number {
  if (!/^\d+(\.\d{1,2})?$/.test(value)) {
    throw new InvalidArgumentError('stake must be a decimal number with at most 2 decimal places');
  }
  const parsed = Number(value);
  if (parsed <= 0) throw new InvalidArgumentError('stake must be positive');
  if (!Number.isFinite(parsed) || parsed > 1_000_000) {
    throw new InvalidArgumentError('stake must be at most 1,000,000 USD');
  }
  return parsed;
}

/** Probability-space price: venues quote outcome contracts in (0, 1]. */
export function probability(value: string): number {
  const parsed = positiveNumber(value);
  if (parsed > 1) throw new InvalidArgumentError('expected a number in (0, 1]');
  return parsed;
}

/** Similarity/difference filters are raw cosine-like scores in [0, 1]. */
export function unitInterval(value: string): number {
  if (!DECIMAL_RE.test(value.trim())) {
    throw new InvalidArgumentError('expected a number in [0, 1]');
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    throw new InvalidArgumentError('expected a number in [0, 1]');
  }
  return parsed;
}

/** Strict base-10 integer in [0, 100] for 0-100 score filters. */
export function scoreInteger(value: string): number {
  if (!/^\d+$/.test(value)) {
    throw new InvalidArgumentError('expected an integer in [0, 100]');
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 100) {
    throw new InvalidArgumentError('expected an integer in [0, 100]');
  }
  return parsed;
}

export function commaSeparated(value: string): string[] {
  const values = value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  if (values.length === 0) throw new InvalidArgumentError('expected a comma-separated list');
  return values;
}

/** A caller-chosen idempotency key. A blank key, or the text of an unset script variable, would
 *  either be refused by the service or shared by unrelated orders, so both stop here. */
export function idempotencyKey(value: string): string {
  const key = value.trim();
  if (!key || /^(undefined|null)$/i.test(key)) {
    throw new UsageError('--idempotency-key must be a non-empty key that you choose per order');
  }
  return key;
}

// Prototype-chain keys that must never reach a plain object to prevent prototype pollution.
const FORBIDDEN_FIELD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Repeatable `--field key=value`: the escape hatch for venue-shaped request bodies the
 *  server (not the CLI) is authoritative over. Values parse as JSON when they can, so
 *  numbers/booleans/objects survive; anything else stays the literal string. */
export function keyValue(
  value: string,
  previous: Record<string, unknown> = {},
): Record<string, unknown> {
  const separator = value.indexOf('=');
  if (separator < 1) throw new InvalidArgumentError('expected key=value');
  const key = value.slice(0, separator).trim();
  if (!key) throw new InvalidArgumentError('expected a non-empty key');
  if (FORBIDDEN_FIELD_KEYS.has(key)) {
    throw new InvalidArgumentError(`"${key}" is a forbidden field key`);
  }
  return { ...previous, [key]: jsonScalar(value.slice(separator + 1)) };
}

/** Request-body keys the CLI derives itself — from positional arguments, --venue, dedicated
 *  flags, and the local signing key. `--field` must never reach one: overriding them moves
 *  the request to another venue, account, side, price, or size than the one the user typed,
 *  and past the safety gates, which already ran against the typed values. */
const DERIVED_FIELD_KEYS = new Set([
  'venue',
  'executionId',
  'owner',
  'signer',
  'funder',
  'isBuy',
  'side',
  'price',
  'size',
  'outcome',
  'outcomeSide',
  'asset',
  'targetAmount',
  'dryRun',
  'idempotencyKey',
  // The SDK falls back to a build body's clientOrderId as the idempotency key, so an additive
  // field would otherwise choose the key without --idempotency-key and its checks.
  'clientOrderId',
]);

// Covers venue credential names (including Predict.fun authToken and JWT/API keys) so secrets
// never travel through argv --field flags into process lists, shell history, or CI logs.
const EXTRA_CREDENTIAL_FIELD =
  /^(?:credentials?|jwt|bearer|userApiKey|apiKeyId|callerAccessToken|oauthClientPair|secretKey|accessKey|keyId|clientId)$/i;
const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const PAIR_LABEL = /^(?:name|key|header|headername|headerkey|field|fieldname|label|k|n)$/i;

function isFieldCredentialKey(key: string): boolean {
  return isCredentialField(key) || EXTRA_CREDENTIAL_FIELD.test(key.replace(/[-_ ]/g, ''));
}

function isCredentialLabel(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!/^[\w.-]+:?$/.test(trimmed)) return false;
  return isFieldCredentialKey(trimmed.replace(/:$/, ''));
}

function hasCredentialHeader(text: string): boolean {
  const headers = text.matchAll(/^[ \t]*([\w.-]+)[ \t]*:(?=\s*\S)/gm);
  return Array.from(headers).some(([, name]) => isFieldCredentialKey(name as string));
}

// Catches headers written as { name/key, value } objects, 2-element [name, value] tuples,
// or flat [name, value, ...] lists, while leaving typed-data { name, type } schemas alone.
function isCredentialPair(item: object): boolean {
  if (Array.isArray(item)) {
    for (let i = 0; i + 1 < item.length; i += 2) {
      if (isCredentialLabel(item[i])) return true;
    }
    return false;
  }
  const keys = Object.keys(item);
  return Object.entries(item).some(
    ([label, name]) =>
      PAIR_LABEL.test(label.replace(/[-_ ]/g, '')) &&
      isCredentialLabel(name) &&
      keys.some((key) => key !== label && key !== 'type'),
  );
}

function containsCredential(value: unknown): boolean {
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const item = stack.pop();
    if (typeof item === 'string') {
      if (PRIVATE_KEY_BLOCK.test(item) || hasCredentialHeader(item)) return true;
      continue;
    }
    if (typeof item !== 'object' || item === null) continue;
    if (
      (!Array.isArray(item) && Object.keys(item).some(isFieldCredentialKey)) ||
      isCredentialPair(item)
    ) {
      return true;
    }
    for (const child of Object.values(item)) stack.push(child);
  }
  return false;
}

/** `--field` stays open for additive venue fields and closed for everything derived or secret. */
export function additiveFields(
  field: Record<string, unknown> | undefined,
  verb: string,
): Record<string, unknown> {
  const entries = field ?? {};
  if (containsCredential(entries)) {
    throw new UsageError(
      `--field cannot carry venue credentials on ${verb}: credentials belong only in environment ` +
        'variables (PREDICTEFY_VENUE_CRED_<VENUE>_<FIELD>), never in command arguments.',
    );
  }
  const rejected = Object.keys(entries).filter((key) => DERIVED_FIELD_KEYS.has(key));
  if (rejected.length > 0) {
    throw new UsageError(
      `--field cannot set ${rejected.join(', ')} on ${verb}: those come from the command's own ` +
        'arguments, --venue, its dedicated flags, and the signing key, and the safety gates ' +
        'already ran against them. Use --field only for additive venue-shaped fields.' +
        (rejected.some((key) => key === 'clientOrderId' || key === 'idempotencyKey')
          ? ' To give an order your own id, use --idempotency-key on trade buy or trade sell.'
          : ''),
    );
  }
  return entries;
}

function jsonScalar(raw: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return raw; // a bare string such as an address or slug
  }
  // A bare number that JSON cannot carry exactly (1e999, a 77-digit token ID) stays the
  // literal string, like any other non-JSON value, instead of becoming null or a rounded float.
  if (typeof parsed === 'number' && !isLosslessNumber(parsed)) return raw;
  if (hasLossyNumber(parsed)) {
    throw new InvalidArgumentError(LOSSY_NUMBER_HINT);
  }
  return parsed;
}

/** Parse a JSON argument (filter criteria, market/event arrays) with an honest message. */
export function jsonArgument(value: string, label: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new UsageError(`${label} must be valid JSON`);
  }
  // JSON.parse turns 1e999 into Infinity, which the request body then sends as null: a
  // filter bound would silently vanish. Refuse instead of sending a different request.
  if (hasLossyNumber(parsed)) throw new UsageError(`${label}: ${LOSSY_NUMBER_HINT}`);
  return parsed;
}

const LOSSY_NUMBER_HINT =
  'numbers must be finite and integers within +/-2^53; quote larger IDs as JSON strings';

/** True for a number that survives JSON.stringify unchanged in meaning. */
function isLosslessNumber(value: number): boolean {
  return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value));
}

/** Walk parsed JSON (plain objects and arrays only) for a number that would not round-trip. */
function hasLossyNumber(value: unknown): boolean {
  if (typeof value === 'number') return !isLosslessNumber(value);
  if (value === null || typeof value !== 'object') return false;
  return Object.values(value).some(hasLossyNumber);
}

export function addPageOptions(command: Command): void {
  command.option('--limit <n>', 'maximum rows', positiveInteger);
  command.option('--offset <n>', 'row offset', nonNegativeInteger);
}

/** Cursor pagination used by the account and execution list verbs. */
export function addCursorOptions(command: Command): void {
  command.option('--limit <n>', 'maximum rows', positiveInteger);
  command.option('--cursor <cursor>', 'opaque page cursor from the previous response');
}

// Commander consumes the next flag as a required option's value. Check each occurrence
// before a repeated option can replace it. Signed numbers still go to their own parser.
export function guardOptionValues(command: Command): void {
  for (const option of command.options) {
    if (!option.required) continue;
    command.on(`option:${option.name()}`, (value: string) => {
      if (/^-(?:-|[a-z])/i.test(value) || (option.long === '--venue' && !value.trim())) {
        throw new UsageError(`${option.long} needs a value`);
      }
    });
  }
  for (const child of command.commands) {
    if (child.name() !== 'agents') guardOptionValues(child);
  }
}
