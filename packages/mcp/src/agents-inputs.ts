// agents-inputs.ts: the input fields of the Trading Agent Studio tools. Each rule matches the
// OpenAPI spec of /v1/agents/*, so a bad value is refused before any request, and a preview never
// describes a call that the API would refuse.
// test/agents-openapi-parity.test.ts compares the two.
import { z } from 'zod';
import type { AgentRun, AgentRunEvent } from '@predictefy/sdk';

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

/** A UUID of any version, as the API accepts it. z.uuid() would refuse some of these. */
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export const idArg = (description: string) =>
  z.string().trim().regex(UUID, 'must be a UUID').describe(description);
export const strategyIdArg = idArg('Strategy id (from agents_list_strategies).');
export const runIdArg = idArg('Run id (from agents_list_runs).');
export const slugArg = z
  .string()
  .trim()
  .min(1)
  .describe('Template slug (from agents_list_templates).');

/**
 * One line of text. The API also trims it before it counts the characters. `.min()` and `.max()` of
 * the zod versions that this package allows (4.6.6 and later) count Unicode code points and not
 * UTF-16 units, as the API does, so an emoji counts once. The parity test checks this limit.
 */
const lineArg = (min: number, max: number) =>
  z
    .string()
    .trim()
    .min(min)
    .max(max)
    .regex(/^\P{Cc}*$/u, 'must not contain control characters')
    .optional();
export const searchArg = lineArg(0, 100).describe('Search text, at most 100 characters.');
export const nameArg = lineArg(1, 80).describe(
  'Name of the copy, 1 to 80 characters (default: the template name).',
);
export const templateVenueArg = z
  .string()
  .regex(/^[a-z0-9_]{1,40}$/, 'must be a venue id such as example_venue')
  .optional()
  .describe('Only templates that use this venue id.');
export const agentsCursorArg = z
  .string()
  .max(1000)
  .optional()
  .describe('Opaque cursor from the prior page.');

const revisionArg = (max: number) => z.number().int().min(1).max(max).optional();
export const forkRevisionArg = revisionArg(2_147_483_647).describe(
  'Template revision to copy (default: the newest).',
);
/** This one is a query parameter, where the API accepts at most nine digits. */
export const backtestRevisionArg = revisionArg(999_999_999).describe(
  'Only backtests of this strategy revision.',
);

// The `u` flag counts whole characters, as the API does, so an emoji counts once.
export const reasonArg = z
  .string()
  .regex(/^[^\0]{0,200}$/u, 'must have at most 200 characters and no NUL character')
  .optional()
  .describe('Why, in at most 200 characters.');

// Never trim this key: " copy-1" would become "copy-1" and replay the action of that other key.
const KEY_RULE =
  'idempotencyKey must have 1 to 200 printable ASCII characters with no whitespace or commas, ' +
  'and must not be the text "undefined" or "null".';
export const idempotencyKeyArg = z
  .string()
  .regex(/^[!-+.-~-]{1,200}$/, KEY_RULE)
  .refine((key) => !/^(undefined|null)$/i.test(key), KEY_RULE)
  .describe(
    'REQUIRED key that you choose (1 to 200 printable ASCII characters with no whitespace or ' +
      'commas). It is never generated for you. Use a NEW key for each new action. ' +
      'Reuse the same key only to retry ' +
      'the same request, including after a timeout. If the first request is still running, an ' +
      'identical retry returns HTTP 409 IDEMPOTENCY_IN_FLIGHT. Wait briefly and retry with the same ' +
      'key. Once the first request finishes, retries within 24 hours return the stored answer and ' +
      'do nothing new. After 24 hours the same request can act again. A ' +
      'different request with a used key, such as the same call with another name or reason, fails ' +
      'with HTTP 422 IDEMPOTENCY_KEY_REUSED.',
  );
export const confirmArg = z
  .boolean()
  .optional()
  .describe('MUST be exactly true to act. Omitted or false returns a PREVIEW and sends nothing.');
