// agents-args.ts: the options and argument checks of `predictefy agents`. The limits are those of the
// OpenAPI spec of /v1/agents/*, so a bad value is a usage error (exit 2) and sends nothing.
// test/agents-openapi-parity.test.ts compares the two.
import { InvalidArgumentError, Option, type Command } from 'commander';
import type { AgentRun, AgentRunEvent } from '@predictefy/sdk';
import { positiveInteger, UsageError } from './args.js';

const MAX_PAGE = 100;
export const MAX_EVENTS = 500;
const MAX_REASON_LENGTH = 200;
const MAX_CURSOR_LENGTH = 1000;
export const MAX_SEARCH_LENGTH = 100;
export const MAX_NAME_LENGTH = 80;
export const MAX_REVISION = 2_147_483_647;
/** A revision in a query has at most nine digits. */
export const MAX_QUERY_REVISION = 999_999_999;

export const RUN_STATUSES = [
  'starting',
  'running',
  'quarantined',
  'halted',
  'killed',
  'completed',
  'failed',
] as const satisfies ReadonlyArray<AgentRun['status']>;

export const EVENT_KINDS = [
  'run_started',
  'input_gap',
  'decision',
  'signal',
  'alert',
  'risk_denial',
  'order_placed',
  'order_canceled',
  'fill',
  'pair_frozen',
  'quarantined',
  'settlement',
  'halted',
  'killed',
  'completed',
  'failed',
] as const satisfies ReadonlyArray<AgentRunEvent['kind']>;

// Argument parsers.

/**
 * The API's key rules, checked here so that a bad key is a usage error (exit 2). Never trim the key:
 * " stop-1" would become "stop-1" and replay that earlier stop instead of stopping anything.
 */
function requestKey(key: string): string {
  if (!/^[!-+.-~-]{1,200}$/.test(key) || /^(undefined|null)$/i.test(key)) {
    throw new InvalidArgumentError(
      'expected 1 to 200 printable ASCII characters with no whitespace or commas',
    );
  }
  return key;
}

/** An empty shell variable must not widen a filter, or turn a one-run stop into an account stop. */
export function nonBlank(value: string): string {
  const text = value.trim();
  if (text === '') throw new InvalidArgumentError('expected a non-empty value');
  return text;
}

/** A UUID of any version, as the API accepts it. */
export function uuid(value: string): string {
  const id = value.trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    throw new InvalidArgumentError('expected an id in UUID form');
  }
  return id;
}

/** One line of text with at most `max` characters. */
export function line(max: number): (value: string) => string {
  return (value) => {
    const text = nonBlank(value);
    // Count whole characters, as the API does, so an emoji counts once.
    if (Array.from(text).length > max || /\p{Cc}/u.test(text)) {
      throw new InvalidArgumentError(
        `expected at most ${max} characters and no control characters`,
      );
    }
    return text;
  };
}

function pageCursor(value: string): string {
  const cursor = nonBlank(value);
  if (cursor.length > MAX_CURSOR_LENGTH) {
    throw new InvalidArgumentError(`expected at most ${MAX_CURSOR_LENGTH} characters`);
  }
  return cursor;
}

function stopReason(value: string): string {
  const reason = nonBlank(value);
  // Count whole characters, as the API does, so an emoji counts once.
  if (Array.from(reason).length > MAX_REASON_LENGTH) {
    throw new InvalidArgumentError(`expected at most ${MAX_REASON_LENGTH} characters`);
  }
  return reason;
}

export function atMost(max: number): (value: string) => number {
  return (value) => {
    const parsed = positiveInteger(value);
    if (parsed > max) throw new InvalidArgumentError(`expected an integer from 1 to ${max}`);
    return parsed;
  };
}

export function addListOptions(command: Command): void {
  command.option('--limit <n>', `maximum rows, 1 to ${MAX_PAGE}`, atMost(MAX_PAGE));
  command.option('--cursor <cursor>', 'page cursor from the previous response', pageCursor);
}

export function addKeyOption(command: Command): void {
  command.addOption(
    new Option(
      '--idempotency-key <key>',
      'your own id: a new one for each action, the same one to retry',
    )
      .argParser(requestKey)
      .makeOptionMandatory(),
  );
}

export function addReasonOption(command: Command): void {
  command.option('--reason <text>', `why, at most ${MAX_REASON_LENGTH} characters`, stopReason);
}

export function requireConfirm(confirmed: boolean | undefined, effect: string): void {
  if (!confirmed) throw new UsageError(`${effect} Repeat the command with --confirm to continue.`);
}

/**
 * Refuse a flag in the place of an option value. With an unset $KEY, `--idempotency-key $KEY
 * --run-id=run-1` makes `--run-id=run-1` the key. The run id is then lost, and a one-run stop
 * becomes an account stop.
 */
function parseFlagValue(flagName: string): (value: string) => string {
  return (value) => {
    if (value.trim().startsWith('-')) {
      throw new InvalidArgumentError(
        `${flagName} needs a value that does not start with "-". Check for an empty shell variable.`,
      );
    }
    return value;
  };
}

/**
 * Put parseFlagValue in front of the parser of every value option below `command`. It must run
 * while Commander parses: a repeated option keeps only its last value, so a later check misses a
 * flag that an earlier one took.
 */
export function refuseFlagValues(command: Command): void {
  for (const option of command.options) {
    if (!option.required && !option.optional) continue;
    const check = parseFlagValue(option.long ?? option.flags);
    const parse = option.parseArg;
    option.argParser((value: string, previous: unknown) => {
      const checked = check(value);
      // Choosing the last key or target could replay an old stop or stop the wrong run.
      if (
        previous !== undefined &&
        (option.long === '--idempotency-key' || option.long === '--run-id')
      ) {
        throw new UsageError(`Pass ${option.long} only once.`);
      }
      return parse ? parse(checked, previous) : checked;
    });
  }
  command.commands.forEach(refuseFlagValues);
}

/**
 * The same check for the global options (--venue, --base-url). Other commands share them, so their
 * parsers stay unchanged: note the first bad value during parsing, and refuse it only for `agents`.
 */
export function refuseGlobalFlagValues(program: Command, agents: Command): void {
  let refused: UsageError | undefined;
  for (const option of program.options) {
    if (!option.required && !option.optional) continue;
    const check = parseFlagValue(option.long ?? option.flags);
    program.on(`option:${option.name()}`, (value: string) => {
      try {
        check(value);
      } catch (error) {
        refused ??= new UsageError((error as Error).message);
      }
    });
  }
  // Commander runs this before the action of every subcommand, so before any request.
  agents.hook('preAction', () => {
    if (refused) throw refused;
  });
}
