// Opt-in tools for a signed-in Portal session: backtest an unsaved strategy definition, and copy a
// public template into a private draft. No tool here starts a run or changes a running one.
// Requests and redaction go through agents-contract.ts, as they do for the assistant tools.
import { randomUUID } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { agentContract, segment, type AgentToolDeps } from './agents-contract.js';
import { idempotencyKeyArg } from './agents-inputs.js';
import { capPayload } from './guardrails.js';
import { MUTATING, READ_ONLY } from './tool-shared.js';

type Fields = Record<string, unknown>;

/** The limits that the preview route puts on a definition. */
const MAX_DEFINITION_BYTES = 32 * 1024;
const MAX_DEFINITION_DEPTH = 32;
const MAX_SLUG_LENGTH = 100;
/** Fills shown for each part of the window. The full lists would crowd out the results. */
const SHOWN_FILLS = 5;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const UNSAFE_SLUG = /^\.{1,2}$|[\s/\\\p{Cc}\p{Cs}]|%(?:25|2e|2f|5c|[01][a-f0-9]|7f)/iu;

const METRICS = [
  'returnBps',
  'netPnlMicros',
  'winRateBps',
  'maxDrawdownBps',
  'totalFeesMicros',
  'tradeCount',
];
const RUN_FACTS = [
  'previewId',
  'oosMode',
  'splitTsMs',
  'processedThroughTsMs',
  'truncated',
  'warmupTruncated',
  'coveragePctBps',
  'gapCount',
  'denialCounts',
  'resultHash',
];
const SUMMARY_FACTS = [
  ...METRICS,
  'window',
  'oosPct',
  'initialCashMicros',
  'truncationReason',
  'coverageScope',
  'marksCarried',
  'schemaVersion',
  'definitionHash',
  'engineVersion',
];

function record(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pick(source: Fields, keys: readonly string[]): Fields {
  return Object.fromEntries(
    keys.filter((key) => Object.hasOwn(source, key)).map((key) => [key, source[key]]),
  );
}

// Boundary parsing.

/** Why a definition cannot be sent, or undefined. The server still validates its content. */
export function definitionProblem(value: unknown): string | undefined {
  if (!record(value)) return 'definition must be a JSON object';
  const stack: Array<{ item: unknown; depth: number }> = [{ item: value, depth: 0 }];
  for (let next = stack.pop(); next; next = stack.pop()) {
    const { item, depth } = next;
    if (typeof item === 'number' && !Number.isFinite(item)) {
      return 'definition must hold only finite numbers';
    }
    if (typeof item !== 'object' || item === null) continue;
    if (depth > MAX_DEFINITION_DEPTH) return 'definition is nested too deeply';
    for (const [key, child] of Object.entries(item)) {
      if (FORBIDDEN_KEYS.has(key)) return 'definition holds a forbidden key';
      stack.push({ item: child, depth: depth + 1 });
    }
  }
  return Buffer.byteLength(JSON.stringify(value), 'utf8') > MAX_DEFINITION_BYTES
    ? 'definition must be at most 32 KB'
    : undefined;
}

export const previewBacktestSchema = z.strictObject({
  definition: z
    .record(z.string(), z.unknown())
    .superRefine((value, ctx) => {
      const message = definitionProblem(value);
      if (message !== undefined) ctx.addIssue({ code: 'custom', message });
    })
    .describe('The full unsaved definition object, for example the one of a cloned draft.'),
  windowHours: z
    .int()
    .min(1)
    .max(168)
    .optional()
    .describe('Hours of history to replay, 1 to 168 (server default 72).'),
  oosPct: z
    .int()
    .min(10)
    .max(50)
    .optional()
    .describe('Percent of the window to hold out, 10 to 50 (server default 30).'),
});

export const clonePublicTemplateSchema = z.strictObject({
  slug: z
    .string()
    .min(1)
    .max(MAX_SLUG_LENGTH)
    .refine(
      (value) => !UNSAFE_SLUG.test(value),
      'Expected one template slug without spaces, slashes or dot segments.',
    )
    .describe('Slug of the public template.'),
  idempotencyKey: idempotencyKeyArg
    .optional()
    .describe(
      'Optional key that makes a retry safe. Omit it for a fresh random key. After a failure, ' +
        'repeat the call with the key from the error, or a retry can make a second copy.',
    ),
});

// Answers. Both keep named fields only, so a new server field cannot leak through.

function splitResult(value: Fields): Fields {
  const fills = Array.isArray(value.sampleFills) ? value.sampleFills.slice(0, SHOWN_FILLS) : [];
  return { ...pick(value, METRICS), sampleFills: fills };
}

/** The separate results of the in-sample and held-out parts, without the equity curve. */
export function previewSummary(data: unknown): Fields {
  if (!record(data) || !record(data.inSample) || !record(data.outOfSample)) {
    throw new Error('Invalid agent response.');
  }
  return {
    simulated: true,
    ...pick(data, RUN_FACTS),
    summary: record(data.summary) ? pick(data.summary, SUMMARY_FACTS) : null,
    inSample: splitResult(data.inSample),
    outOfSample: splitResult(data.outOfSample),
  };
}

/** The caller's new draft. Account ids, owners and other creator data are left out. */
export function clonedDraft(data: unknown): Fields {
  const strategy = record(data) ? data.strategy : undefined;
  const draft = record(data) ? data.editableDraft : undefined;
  const current = record(draft) ? draft.currentDraft : undefined;
  if (!record(strategy) || !record(draft) || !record(current) || !record(current.definition)) {
    throw new Error('Invalid agent response.');
  }
  const head = record(strategy.head) ? strategy.head : {};
  return {
    strategyId: strategy.id,
    revision: head.revision,
    ...pick(draft, ['name', 'description', 'definitionHash']),
    currentDraft: pick(current, ['definition', 'templateSlug']),
    provenance: record(draft.provenance)
      ? pick(draft.provenance, ['clonedFromSlug', 'clonedFromRevision', 'sourceKind'])
      : null,
  };
}

function withRetryKey(result: CallToolResult, key: string): CallToolResult {
  const retryNote = `Retry with idempotencyKey ${key}`;
  const first = result.content[0];
  if (first?.type === 'text') {
    if (first.text.includes(retryNote)) return result;
    const text = first.text
      ? `${first.text}${/[.!?]$/.test(first.text) ? ' ' : '. '}${retryNote}`
      : retryNote;
    return {
      ...result,
      content: [{ ...first, text }, ...result.content.slice(1)],
    };
  }
  return {
    ...result,
    content: [{ type: 'text', text: retryNote }, ...result.content],
  };
}

/** Register the preview tool, and the clone tool unless the server is read-only. */
export function registerAgentsTa3Tools(server: McpServer, deps: AgentToolDeps): void {
  // The preview is a POST that saves nothing, so it also works in read-only mode, where the shared
  // boundary refuses every other POST. This instance must send nothing but the preview.
  const previewApi = agentContract({ ...deps, readOnly: false }, 'agents-assistant');
  const api = agentContract(deps, 'agents-assistant');

  server.registerTool(
    'agents_preview_backtest',
    {
      title: 'Backtest an unsaved strategy',
      description:
        'Replay an unsaved strategy definition on recent history and save nothing. Returns separate ' +
        'in-sample and held-out results: return, win rate, drawdown and fees. Rates ending in Bps ' +
        'are basis points, and amounts ending in Micros are millionths of a USD. Report the ' +
        'coverage and `truncated` with the results: they are simulated, not real returns. An ' +
        'assistant reply can already hold such a result in `reply.autoPreview`. Its `status` is ' +
        '`attached`, `skipped`, `invalid_draft`, `budget_exhausted` or `failed`, with an optional ' +
        '`reason`. When the status is `attached`, `preview` holds valid simulated results: report ' +
        'them. Only when the status is `skipped`, `invalid_draft`, `budget_exhausted` or ' +
        '`failed`, `preview` is null: never report simulation results for that reply, and use ' +
        'this tool to test a valid draft.',
      inputSchema: previewBacktestSchema,
      annotations: READ_ONLY,
    },
    async (body) =>
      deps.run(async () => {
        try {
          // The shared boundary puts a key on every POST. This route ignores it.
          const data = await previewApi.write('POST', '/preview-backtest', randomUUID(), body);
          return capPayload(previewSummary(data));
        } catch (error) {
          const code = error instanceof Error ? error.message.split('. ')[0] : 'Preview failed';
          throw new Error(`${code}. Nothing was saved, so a retry is safe.`, { cause: error });
        }
      }),
  );

  if (deps.readOnly !== false) return;

  server.registerTool(
    'agents_clone_public_template',
    {
      title: 'Copy a public template into a draft',
      description:
        'Copy a public template into a private draft that you can edit and preview. It starts no ' +
        'run and changes no existing strategy.',
      inputSchema: clonePublicTemplateSchema,
      annotations: MUTATING,
    },
    async ({ slug, idempotencyKey }) => {
      const key = idempotencyKey ?? randomUUID();
      try {
        const result = await deps.run(async () => {
          try {
            const path = `/public/templates/${segment(slug)}/clone`;
            return capPayload(clonedDraft(await api.write('POST', path, key, {})));
          } catch (error) {
            if (idempotencyKey !== undefined || !(error instanceof Error)) throw error;
            // The caller never saw this key, and a retry with another one can make a second copy.
            throw new Error(`${error.message} Retry with idempotencyKey ${key}`, { cause: error });
          }
        });
        if (idempotencyKey !== undefined || !result.isError) return result;
        // The outer tool timeout bypasses the inner catch block, so preserve the key here too.
        return withRetryKey(result, key);
      } catch (error) {
        if (idempotencyKey !== undefined || !(error instanceof Error)) throw error;
        if (error.message.includes(`Retry with idempotencyKey ${key}`)) throw error;
        throw new Error(`${error.message} Retry with idempotencyKey ${key}`, { cause: error });
      }
    },
  );
}
