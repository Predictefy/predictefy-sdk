// read-only-mode.ts - the opt-in read-only mode (owner directive 2026-12-15, P1-2).
//
// Read-only mode registers only read tools: the market-data reads plus the read-only account and
// usage reads get_account and get_usage. It drops the trade tools, the nine simulated paper_*
// tools, the 16 agents_* tools, and the account webhook and billing tools. It is opt-in through
// MCP_READ_ONLY=true|1, the --read-only CLI flag, or the readOnly server option. Off by default,
// so the default tool surface is unchanged.
//
// Fail-closed rules live here, apart from the server wiring:
// - An unrecognized MCP_READ_ONLY value refuses to start. A typo such as MCP_READ_ONLY=yes must
//   never boot the wider default surface while the operator believes it is read-only.
// - MCP_READ_ONLY set to an empty or blank value refuses to start. Only unset leaves it off.
// - A misspelled read-only flag refuses to start too: any dash-led flag within one or two typos
//   of --read-only (--raed-only, --read-onyl, --red-only, --readonly, --read_only,
//   --read-only=...), as isNearMissFlag below defines. So does the bare word without its dashes
//   (read-only, readonly, read-only=...).
// - Read-only mode together with trade mode refuses to start. Trading is never enabled silently.

/** The CLI flag that turns on read-only mode. */
export const READ_ONLY_FLAG = '--read-only';

/** Values of MCP_READ_ONLY that turn read-only mode on. */
const READ_ONLY_ON = new Set(['true', '1']);
/** Values of MCP_READ_ONLY that leave it off. Unset also leaves it off. */
const READ_ONLY_OFF = new Set(['false', '0']);

/** Parse MCP_READ_ONLY strictly. Unset, 'false' and '0' are off; 'true' and '1' are on.
 *  Set but empty or blank throws: an operator who wrote MCP_READ_ONLY= meant to set it, so the
 *  wider surface must not boot. Any other value throws too, so a typo cannot boot it either. The
 *  errors never echo the value, because a mistyped env line can carry a pasted secret. */
export function parseReadOnlyEnv(value: string | undefined): boolean {
  if (value === undefined) return false;
  if (value.trim() === '') {
    throw new Error('MCP_READ_ONLY is set but empty; set it to true, 1, false, or 0, or unset it');
  }
  if (READ_ONLY_ON.has(value)) return true;
  if (READ_ONLY_OFF.has(value)) return false;
  throw new Error('MCP_READ_ONLY must be one of true, 1, false, 0, or unset');
}

export interface CliArgs {
  /** True when --read-only appears on the command line. */
  readOnly: boolean;
}

/** Damerau-Levenshtein distance (optimal string alignment variant): the fewest single-character
 *  insertions, deletions, substitutions, or adjacent transpositions that turn a into b. Pure. */
export function damerauLevenshtein(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)),
  );
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
      }
    }
  }
  return d[a.length]![b.length]!;
}

/** The normalized form of the read-only flag that near misses are measured against. */
const READ_ONLY_KEY = 'readonly';

/** True for an argument other than exactly --read-only that looks like an attempt at it.
 *  The argument is lowercased, up to two leading dashes and any "=value" are dropped, and all
 *  dashes and underscores are removed. It is a near miss when that form is within edit distance 2
 *  of "readonly" (any one or two typos, including a swap of adjacent letters anywhere, such as
 *  --raed-only or --read-olny), contains both "read" and "only" (--no-read-only, --mcp-readonly),
 *  or starts with "read" or "noread" (--read, --read-on). A word without a leading dash is held to
 *  the edit distance alone, so read-only is a near miss but a path such as /srv/read-only/x is not.
 *  Unrelated flags such as --stdio, -v and --verbose stay ignored. */
function isNearMissFlag(arg: string): boolean {
  // A padded flag is a near miss. Only the exact spelling enables read-only mode.
  const flag = arg.trim();
  if (arg === READ_ONLY_FLAG) return false;
  const key = flag
    .toLowerCase()
    .replace(/^--?/, '')
    .replace(/[=].*$/, '')
    .replace(/[_-]+/g, '');
  if (damerauLevenshtein(key, READ_ONLY_KEY) <= 2) return true;
  if (!flag.startsWith('-')) return false;
  if (key.includes('read') && key.includes('only')) return true;
  return /^(no)?read/.test(key);
}

/** Parse the predictefy-mcp argv (process.argv.slice(2)). Only --read-only is recognized.
 *  Other arguments are ignored, as they always were, so existing launch lines keep working.
 *  A near miss of --read-only throws instead of booting the default surface. */
export function parseCliArgs(argv: readonly string[]): CliArgs {
  let readOnly = false;
  for (const arg of argv) {
    if (typeof arg !== 'string') continue;
    if (arg === READ_ONLY_FLAG) {
      readOnly = true;
      continue;
    }
    if (isNearMissFlag(arg)) {
      throw new Error(`unrecognized flag; use exactly ${READ_ONLY_FLAG} to enable read-only mode`);
    }
  }
  return { readOnly };
}

/** What this server can do, for the MCP server title and the boot line. Only read-only mode may say
 *  read-only: the default surface also writes webhooks, billing sessions and paper orders. */
export function describeMode(modes: { readOnly?: boolean; enableTrade?: boolean }): string {
  if (modes.readOnly === true) return 'prediction-market data (read-only)';
  if (modes.enableTrade === true) return 'prediction-market data and trading';
  return 'prediction-market data (trading off)';
}

/** The account-management tools read-only mode drops beside the trade and paper families. */
export const READ_ONLY_EXCLUDED_ACCOUNT_TOOLS = [
  'get_webhooks',
  'manage_webhook',
  'create_billing_session',
] as const;

/** Refuse to boot when read-only mode and trade mode are both on. The message names both
 *  switches so the operator can turn one off. */
export function assertModesCompatible(modes: { readOnly: boolean; enableTrade: boolean }): void {
  if (modes.readOnly && modes.enableTrade) {
    throw new Error(
      'read-only mode (MCP_READ_ONLY / --read-only / readOnly) and trade mode ' +
        '(MCP_ENABLE_TRADE / enableTrade) are both enabled; refusing to start. ' +
        'Turn one of them off.',
    );
  }
}
