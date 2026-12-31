// `predictefy agents preview-backtest` and `predictefy agents clone`: replay an unsaved strategy
// definition, and copy a public template into an editable private draft. Neither command starts a
// run or changes one that is already running. This file also sends `agents halt --flatten`.
// Every request needs a Portal session.
import { randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { InvalidArgumentError, Option, type Command } from 'commander';
import { atMost, nonBlank } from './agents-args.js';
import { agentDispatcher, record, type AgentContext, type Fields } from './agents-contract.js';
import { count, fields, finite, metricsTable, percent, time, usd } from './agents-auto-preview.js';
import { portalResolver } from './agents-portal.js';
import {
  formatTargetList,
  MAX_TEMPLATE_SLUG_LENGTH,
  type ValidationResult,
} from './agents-ta1b.js';
import { jsonArgument, positiveInteger, UsageError } from './args.js';
import { resolveIdempotencyKey, validateIdempotencyKey } from './commands/agents-live.js';
import type { CommandContext } from './commands/context.js';
import { formatHuman, formatTable } from './output.js';

export const MAX_WINDOW_HOURS = 168;
export const MIN_OOS_PCT = 10;
export const MAX_OOS_PCT = 50;
/** The limits that the preview route puts on a definition. */
const MAX_DEFINITION_BYTES = 32 * 1024;
const MAX_DEFINITION_DEPTH = 32;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const UNSAFE_SLUG = /^\.{1,2}$|[\s/\\\p{Cc}\p{Cs}]|%(?:25|2e|2f|5c|[01][a-f0-9]|7f)/iu;

/** What the Portal requests need beyond CommandContext. Missing parts get the CLI's defaults. */
export type PreviewContext = CommandContext &
  Partial<Pick<AgentContext, 'fetch' | 'userAgent' | 'addSecret' | 'knownSecrets'>>;

// Boundary parsing.

/** Check the shape of a definition before it is sent. The server still validates its content. */
export function validatePreviewDefinition(value: unknown): ValidationResult<Fields> {
  if (!record(value)) return { ok: false, error: 'must be a JSON object' };
  const stack: Array<{ item: unknown; depth: number }> = [{ item: value, depth: 0 }];
  for (let next = stack.pop(); next; next = stack.pop()) {
    const { item, depth } = next;
    if (typeof item === 'number' && !Number.isFinite(item)) {
      return { ok: false, error: 'must hold only finite numbers' };
    }
    if (typeof item !== 'object' || item === null) continue;
    if (depth > MAX_DEFINITION_DEPTH) return { ok: false, error: 'is nested too deeply' };
    for (const [key, child] of Object.entries(item)) {
      if (FORBIDDEN_KEYS.has(key)) return { ok: false, error: 'holds a forbidden key' };
      stack.push({ item: child, depth: depth + 1 });
    }
  }
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > MAX_DEFINITION_BYTES) {
    return { ok: false, error: 'must be at most 32 KB' };
  }
  return { ok: true, value };
}

/** One path segment. A blank, padded or traversal slug could address another route. */
export function templateSlug(value: string): string {
  if (value === '' || value.length > MAX_TEMPLATE_SLUG_LENGTH || UNSAFE_SLUG.test(value)) {
    throw new InvalidArgumentError(
      `expected a template slug: 1 to ${MAX_TEMPLATE_SLUG_LENGTH} characters without spaces or slashes`,
    );
  }
  return value;
}

function heldOutPercent(value: string): number {
  const percent = positiveInteger(value);
  if (percent < MIN_OOS_PCT || percent > MAX_OOS_PCT) {
    throw new InvalidArgumentError(`expected an integer from ${MIN_OOS_PCT} to ${MAX_OOS_PCT}`);
  }
  return percent;
}

function retryKey(value: string): string {
  try {
    return validateIdempotencyKey(value);
  } catch {
    throw new InvalidArgumentError(
      'expected 1 to 200 printable ASCII characters with no whitespace or commas',
    );
  }
}

function checkDefinitionFile(info: Stats): void {
  if (!info.isFile()) throw new UsageError('--definition must point to a regular file.');
  if (info.size > MAX_DEFINITION_BYTES) throw new UsageError('--definition must be at most 32 KB');
}

function decodeDefinitionUtf8(buffer: Buffer, length: number): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length));
  } catch {
    throw new UsageError('--definition file must be valid UTF-8.');
  }
}

async function readDefinitionFile(filePath: string): Promise<string> {
  try {
    checkDefinitionFile(await stat(filePath));
    // A swapped-in pipe must not block open. Check the actual handle before reading.
    const file = await open(filePath, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      checkDefinitionFile(await file.stat());
      // Read one extra byte to detect growth after stat, even across short reads.
      const buffer = Buffer.alloc(MAX_DEFINITION_BYTES + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await file.read(buffer, offset, buffer.length - offset);
        if (bytesRead === 0) return decodeDefinitionUtf8(buffer, offset);
        offset += bytesRead;
      }
      throw new UsageError('--definition must be at most 32 KB');
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error instanceof UsageError) throw error;
    throw new UsageError('--definition is neither a JSON object nor a readable file.');
  }
}

/** Text that starts like JSON is JSON. Anything else is a file path. */
async function readDefinition(input: string): Promise<Fields> {
  const text = /^[[{]/.test(input) ? input : await readDefinitionFile(input);
  const checked = validatePreviewDefinition(jsonArgument(text, '--definition'));
  if (!checked.ok) throw new UsageError(`--definition ${checked.error}`);
  return checked.value;
}

// Human output.

/** The simulated results before and after the split, then how much of the window they cover. */
export function formatPreviewBacktest(data: Fields): string {
  const summary = fields(data.summary);
  const window = fields(summary.window);
  const denials = Object.entries(fields(data.denialCounts));
  let output =
    formatHuman({
      previewId: data.previewId,
      window: `${time(window.startMs)} to ${time(window.endMs)}`,
      'held-out part starts': time(data.splitTsMs),
    }) +
    '\nSimulated results:\n' +
    metricsTable(fields(data.inSample), fields(data.outOfSample), summary.oosPct) +
    '\n' +
    formatHuman({
      'replayed until': time(data.processedThroughTsMs),
      'data coverage': percent(data.coveragePctBps),
      'data gaps': count(data.gapCount),
      ...(denials.length > 0
        ? { 'orders refused': denials.map(([reason, n]) => `${reason}: ${count(n)}`).join(', ') }
        : {}),
      resultHash: data.resultHash,
    });
  if (data.truncated !== false) {
    const reason =
      typeof summary.truncationReason === 'string' ? ` (${summary.truncationReason})` : '';
    output +=
      data.truncated === true
        ? `WARNING: the replay stopped early${reason}, so the results cover only part of the window.\n`
        : 'WARNING: the server did not say whether the replay covered the whole window.\n';
  }
  if (data.warmupTruncated === true) {
    output += 'WARNING: the history before the window was cut short.\n';
  }
  if (summary.marksCarried === true) {
    output += 'WARNING: a stale price affected the results, so they are less certain.\n';
  }
  return output + 'These are simulated results, not real returns. Nothing was saved.\n';
}

// Stop and flatten: cancel the open orders of a live run, then sell what it holds.

const CANCEL_COLUMNS = [
  'total',
  'neverPlaced',
  'cancelRequested',
  'venueConfirmed',
  'filled',
  'unresolved',
];

/** What the server confirmed about a flatten. A run that is flattening has not stopped yet. */
export function formatFlatten(data: Fields, runId: string): string {
  const run = fields(data.run);
  const live = fields(run.live);
  const { flattening, liveCancelSummary: cancels, positionsLeftOpen: positions } = data;
  let output = formatHuman({
    run: runId,
    status: run.status,
    tradingState: live.tradingState,
    reason: live.haltReason ?? run.statusReason,
    flattening: typeof flattening === 'boolean' ? flattening : 'unknown',
  });
  if (flattening === true) {
    output += 'The run is still selling its positions. It has not stopped yet.\n';
  } else if (flattening === false) {
    output += 'The run is not flattening. Check the positions below.\n';
  } else {
    output += 'WARNING: the server did not confirm the flatten, so positions can stay open.\n';
  }
  if (record(cancels)) {
    output += `Live cancellations:\n${formatTable(CANCEL_COLUMNS, [
      CANCEL_COLUMNS.map((column) => cancels[column]),
    ])}`;
  }
  if (!record(cancels) || cancels.cancelRequested !== 0 || cancels.unresolved !== 0) {
    output += 'WARNING: some orders can still be open.\n';
  }
  if (!Array.isArray(positions)) output += 'Positions still open: unknown\n';
  else if (positions.length === 0) output += 'Positions still open: none reported\n';
  else {
    const rows = positions.map(fields);
    output += `Positions still open: ${rows.length}\n${formatTable(
      ['venue', 'market', 'outcome', 'contracts', 'average cost (USD)'],
      rows.map((p) => [p.venue, p.marketId, p.outcomeId, usd(p.sizeMicros), usd(p.avgCostMicros)]),
    )}`;
  }
  if (data.positionsFinal !== true) output += 'These positions are not final and can change.\n';
  return `${output}Follow it: predictefy agents live status ${runId}\n`;
}

/** The new private draft, with the command that edits it next. */
export function formatClone(data: Fields): string {
  const strategy = fields(data.strategy);
  const head = fields(strategy.head);
  const draft = fields(data.editableDraft);
  const source = fields(draft.provenance);
  const definition = record(head.definition)
    ? head.definition
    : fields(fields(draft.currentDraft).definition);
  const params = Object.entries(fields(definition.params));
  const targets = formatTargetList(definition.targets);
  return (
    formatHuman({
      strategyId: strategy.id,
      name: strategy.name ?? draft.name,
      description: strategy.description ?? draft.description,
      revision: head.revision,
      definitionHash: head.definitionHash ?? draft.definitionHash,
      'copied from': source.clonedFromSlug,
      'source revision': source.clonedFromRevision,
    }) +
    (params.length > 0 ? `\nParameters:\n${formatTable(['parameter', 'value'], params)}` : '') +
    (targets ? `\nTargets:\n${targets}` : '') +
    '\nThis is a private draft. No run was started.\n' +
    (typeof strategy.id === 'string' && finite(head.revision)
      ? `Change it: predictefy agents propose --strategy-id ${strategy.id} --base-revision ${head.revision} --message <text> --idempotency-key <key>\n`
      : '')
  );
}

// Commands.

/** A sender for Portal requests. `failed` tells whether one of its requests failed. */
function portalSender(context: PreviewContext) {
  let failed = false;
  const portal: AgentContext = {
    ...context,
    fetch: context.fetch ?? ((input, init) => globalThis.fetch(input, init)),
    userAgent: context.userAgent ?? 'predictefy-cli',
    addSecret: context.addSecret ?? (() => undefined),
    // The Portal session is required, so the API address and key are never read.
    baseUrl: () => {
      throw new UsageError('A signed-in Portal session is required.');
    },
    key: async () => undefined,
    setExitCode: (code) => {
      failed ||= code !== 0;
      context.setExitCode(code);
    },
  };
  const send = agentDispatcher(portal, 'agents-v2', portalResolver(portal, true));
  return { send, failed: () => failed };
}

/** Send one stop-and-flatten request for a live run. The caller has already confirmed it. */
export async function flattenRun(
  context: PreviewContext,
  command: Command,
  runId: string,
  { idempotencyKey, reason }: { idempotencyKey: string; reason?: string },
): Promise<void> {
  const { send, failed } = portalSender(context);
  const body: Fields = { confirm: true, flatten: true };
  if (reason !== undefined) body.reason = reason;
  const path = `runs/${runId}/live/halt`;
  await send(command, { method: 'POST', path, idempotencyKey, body }, (data) =>
    formatFlatten(data, runId),
  );
  if (failed()) {
    context.stderr(
      'The flatten is NOT confirmed, so the run can still be trading. ' +
        `Check it: predictefy agents live status ${runId}\n`,
    );
  }
}

/** Register `agents preview-backtest` and `agents clone` on the `agents` command. */
export function registerAgentsTa3(agents: Command, context: PreviewContext): void {
  const { send, failed } = portalSender(context);

  const preview = agents
    .command('preview-backtest')
    .description('backtest an unsaved strategy definition over a signed-in Portal session')
    .requiredOption('--definition <json-or-file>', 'definition as JSON, or a JSON file', nonBlank)
    .option(
      '--window-hours <n>',
      `hours of history, 1 to ${MAX_WINDOW_HOURS} (server default: 72)`,
      atMost(MAX_WINDOW_HOURS),
    )
    .option(
      '--oos-pct <n>',
      `percent of the window to hold out, ${MIN_OOS_PCT} to ${MAX_OOS_PCT} (server default: 30)`,
      heldOutPercent,
    );
  preview.action(async () => {
    context.noVenueFilter(preview, 'agents preview-backtest');
    const { definition, windowHours, oosPct } = preview.opts<{
      definition: string;
      windowHours?: number;
      oosPct?: number;
    }>();
    const body: Fields = { definition: await readDefinition(definition) };
    if (windowHours !== undefined) body.windowHours = windowHours;
    if (oosPct !== undefined) body.oosPct = oosPct;
    // The shared dispatcher puts a key on every POST. This route saves nothing and ignores it.
    const request = { path: 'preview-backtest', idempotencyKey: randomUUID(), body };
    await send(preview, { method: 'POST', ...request }, formatPreviewBacktest);
    if (failed()) context.stderr('A preview saves nothing, so it is safe to run it again.\n');
  });

  const clone = agents
    .command('clone')
    .argument('<slug>', 'public template slug', templateSlug)
    .description('copy a public template into a private draft over a signed-in Portal session')
    .addOption(
      new Option(
        '--idempotency-key <key>',
        'your own id, to retry without a second copy (default: a new one)',
      ).argParser(retryKey),
    );
  clone.action(async (slug: string) => {
    context.noVenueFilter(clone, 'agents clone');
    const given = clone.opts<{ idempotencyKey?: string }>().idempotencyKey;
    const idempotencyKey = resolveIdempotencyKey(given);
    const path = `public/templates/${encodeURIComponent(slug)}/clone`;
    await send(clone, { method: 'POST', path, idempotencyKey, body: {} }, formatClone);
    // Without this key a retry after a lost answer would make a second copy.
    if (failed() && given === undefined) {
      context.stderr(`To retry safely, add --idempotency-key ${idempotencyKey}\n`);
    }
  });
}
