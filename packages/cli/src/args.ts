// Shared argument parsers and the usage-error type. Extracted from cli.ts so every
// command family module validates identically instead of re-deriving its own rules.
import { InvalidArgumentError, type Command } from 'commander';

/** A caller mistake (exit 2), never an API failure (exit 1). */
export class UsageError extends Error {}

// Accepts standard decimal notation only: no hex (0x), binary (0b), or octal (0o) prefixes.
const DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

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
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new InvalidArgumentError('expected a positive number');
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

export function commaSeparated(value: string): string[] {
  const values = value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  if (values.length === 0) throw new InvalidArgumentError('expected a comma-separated list');
  return values;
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
]);

/** `--field` stays open for additive venue fields and closed for everything derived. */
export function additiveFields(
  field: Record<string, unknown> | undefined,
  verb: string,
): Record<string, unknown> {
  const rejected = Object.keys(field ?? {}).filter((key) => DERIVED_FIELD_KEYS.has(key));
  if (rejected.length > 0) {
    throw new UsageError(
      `--field cannot set ${rejected.join(', ')} on ${verb}: those come from the command's own ` +
        'arguments, --venue, its dedicated flags, and the signing key, and the safety gates ' +
        'already ran against them. Use --field only for additive venue-shaped fields.',
    );
  }
  return field ?? {};
}

function jsonScalar(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw; // a bare string such as an address or slug
  }
}

/** Parse a JSON argument (filter criteria, market/event arrays) with an honest message. */
export function jsonArgument(value: string, label: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    throw new UsageError(`${label} must be valid JSON`);
  }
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
