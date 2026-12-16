// platform-tools.ts — account-scoped platform management: developer webhooks and billing
// sessions. These are PLAIN tools (not behind MCP_ENABLE_TRADE): they cannot touch a market or
// move collateral, and they only ever exercise the caller's OWN API-key permissions on the
// caller's OWN account. They are, however, honestly annotated — creating or deleting a webhook
// and opening a Stripe session are writes, so readOnlyHint is false and the delete path is
// marked destructive. A host that trusts readOnlyHint is never handed a write behind it.
//
// SKIPPED DELIBERATELY: the Stripe webhook callback route. It is an INBOUND provider callback
// with no client meaning (the TypeScript SDK omits it too) — exposing it as a tool would invent
// a capability the product does not have.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Predictefy } from '@predictefy/sdk';
import { MAX_LIST_LIMIT, capPayload, clampLimit } from './guardrails.js';
import { DESTRUCTIVE, MUTATING, READ_ONLY, type ToolRunner, csvList } from './tool-shared.js';

export interface PlatformToolDeps {
  /** The shared per-call rails (time budget, typed-error mapping, key redaction). */
  run: ToolRunner;
  /** The hosted-API SDK client — the ONLY transport these tools use. */
  api: Predictefy;
  /** 2026-12-15 (P1-2): false drops get_webhooks, manage_webhook and create_billing_session
   *  (read-only mode). Omitted or true registers them, the default. */
  accountManagement?: boolean;
}

/** Register the account usage, webhook + billing tools. */
export function registerPlatformTools(server: McpServer, deps: PlatformToolDeps): void {
  // 2026-10-08: API credits belong to this key's account, separate from venue wallets.
  server.registerTool(
    'get_usage',
    {
      title: 'Read API credits and usage',
      description:
        "Read the Predictefy API account behind this server's API key. Returns its credit balance, " +
        "the current billing period's request and credit totals with the per-weight breakdown, " +
        'and one page of the credit ledger. Calls GET /v1/usage, costs 1 credit, and needs the ' +
        'read scope. This is the API account, not a venue wallet. For venue balances, positions, ' +
        'orders and fills, use get_account.',
      inputSchema: {
        limit: z
          .number()
          .optional()
          .describe(`Ledger page size (default 25; server-side cap: ${MAX_LIST_LIMIT}).`),
        cursor: z.string().optional().describe('Opaque ledger cursor from the prior page.'),
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      deps.run(async () =>
        capPayload(
          await deps.api.fetchUsage({
            limit: clampLimit(args.limit, MAX_LIST_LIMIT, 25),
            ...(args.cursor === undefined ? {} : { cursor: args.cursor }),
          }),
        ),
      ),
  );

  // 2026-12-15 (P1-2): read-only mode stops here, after the pure get_usage read.
  if (deps.accountManagement === false) return;

  // ── get_webhooks ── pure reads over this account's endpoints + their deliveries. ─────
  server.registerTool(
    'get_webhooks',
    {
      title: 'List webhooks or their deliveries',
      description:
        "Read this account's registered webhook endpoints (`kind=endpoints`) or one endpoint's " +
        'delivery history (`kind=deliveries`, oldest-to-newest, cursor-paged via `after`). ' +
        'Signing secrets are NEVER returned on reads — the secret is shown exactly once, at ' +
        'creation.',
      inputSchema: {
        kind: z
          .enum(['endpoints', 'deliveries'])
          .optional()
          .describe('endpoints = the registered targets (default); deliveries = one target log.'),
        id: z.string().optional().describe('kind=deliveries: the webhook endpoint id.'),
        after: z.string().optional().describe('kind=deliveries: stable delivery id to page after.'),
        limit: z
          .number()
          .optional()
          .describe(`kind=deliveries: page size (server-side cap: ${MAX_LIST_LIMIT}).`),
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      deps.run(async () => {
        if (args.kind === 'deliveries') {
          if (args.id === undefined) throw new Error('kind=deliveries needs a webhook id.');
          return capPayload(
            await deps.api.webhooks.deliveries(args.id, {
              after: args.after,
              limit: clampLimit(args.limit, MAX_LIST_LIMIT, 50),
            }),
          );
        }
        return capPayload(await deps.api.webhooks.list());
      }),
  );

  // ── manage_webhook ── create / delete this account's own endpoints. ──────────────────
  server.registerTool(
    'manage_webhook',
    {
      title: 'Create, delete, or rotate a webhook endpoint',
      description:
        "WRITE tool for this account's own webhook endpoints. ALL actions PREVIEW by default " +
        'and do nothing unless `confirm` is exactly true. `action=create` registers a public ' +
        'https target for the given events and returns the signing `secret` ONE TIME — store it ' +
        'immediately, it is never shown again. `action=delete` removes an endpoint and cascades ' +
        "its delivery history; deleting an id that is not this account's 404s. Registration and " +
        'delivery are both SSRF-guarded server-side. `action=rotate` immediately replaces an ' +
        "endpoint's signing secret and returns the new `secret` ONE TIME; store it now.",
      inputSchema: {
        action: z
          .enum(['create', 'delete', 'rotate'])
          .describe('create a target, delete one, or rotate its signing secret.'),
        url: z.string().optional().describe('action=create: public https target URL.'),
        events: z
          .string()
          .optional()
          .describe(
            'action=create: comma-separated event names, e.g. ' +
              'ingest.run.completed, matcher.run.completed, execution.status.changed.',
          ),
        id: z.string().optional().describe('action=delete or rotate: the endpoint id.'),
        confirm: z
          .boolean()
          .optional()
          .describe(
            'MUST be exactly true to actually create, delete, or rotate. Omitted or false = ' +
              'PREVIEW (nothing is registered, removed, or rotated).',
          ),
      },
      // Delete removes caller state, so the whole tool is annotated destructive — an honest
      // over-warning beats a host trusting a non-destructive hint on a delete path.
      annotations: DESTRUCTIVE,
    },
    async (args) =>
      deps.run(async () => {
        if (args.action === 'create') {
          if (args.url === undefined) throw new Error('action=create needs a url.');
          const events = csvList(args.events);
          if (events === undefined) throw new Error('action=create needs at least one event name.');
          // Create writes real state AND mints a one-time secret, so it previews by default just
          // like delete and exec_submit — an accidental call must never register a live target.
          if (args.confirm !== true) {
            return capPayload(
              { dryRun: true, willCreate: false, url: args.url, events },
              {
                note:
                  'DRY RUN — nothing was registered. Re-call manage_webhook with confirm:true to ' +
                  'create this endpoint and receive its one-time signing secret.',
              },
            );
          }
          const created = await deps.api.webhooks.create({ url: args.url, events });
          return capPayload(created, {
            instruction:
              'The `secret` above is returned ONCE and never again — store it now. Use it to ' +
              'verify delivery signatures.',
          });
        }
        if (args.id === undefined) throw new Error(`action=${args.action} needs an endpoint id.`);
        if (args.action === 'rotate') {
          if (args.confirm !== true) {
            return capPayload(
              { dryRun: true, willRotate: false, id: args.id },
              {
                note:
                  'DRY RUN: nothing was rotated. Re-call manage_webhook with confirm:true to ' +
                  'rotate; the old secret stops signing immediately with no grace period. ' +
                  'For zero downtime, register a second endpoint, verify deliveries there, ' +
                  'then delete the original.',
              },
            );
          }
          const rotated = await deps.api.webhooks.rotate(args.id);
          return capPayload(rotated, {
            instruction:
              'The `secret` above is returned ONCE and never again; store it now. Use it to ' +
              'verify delivery signatures.',
          });
        }
        // Deletes cascade the delivery history, so require an explicit confirmation the same
        // way exec_submit does — an accidental tool call must never destroy state.
        if (args.confirm !== true) {
          return capPayload(
            { dryRun: true, willDelete: false, id: args.id },
            {
              note:
                'DRY RUN — nothing was deleted. Re-call manage_webhook with confirm:true to ' +
                'delete this endpoint and its delivery history.',
            },
          );
        }
        await deps.api.webhooks.delete(args.id);
        return capPayload({ deleted: true, id: args.id });
      }),
  );

  // ── create_billing_session ── open a Stripe session; the HUMAN completes it. ─────────
  server.registerTool(
    'create_billing_session',
    {
      title: 'Open a billing session',
      description:
        'Open a hosted Stripe session for THIS account and return its URL for a human to open. ' +
        'No money moves here — this only creates the session; the purchase happens when a person ' +
        'completes checkout in a browser. `kind=checkout` buys a credit pack (`packId`), ' +
        '`kind=subscribe` starts a plan subscription (`planId`), `kind=portal` opens the customer ' +
        'portal to manage an existing subscription and payment methods.',
      inputSchema: {
        kind: z
          .enum(['checkout', 'subscribe', 'portal'])
          .describe('checkout = credit pack, subscribe = plan, portal = manage existing.'),
        packId: z.string().optional().describe('kind=checkout: the credit-pack id.'),
        planId: z.string().optional().describe('kind=subscribe: the plan id.'),
      },
      annotations: MUTATING,
    },
    async (args) =>
      deps.run(async () => {
        const billing = deps.api.billing;
        const session =
          args.kind === 'portal'
            ? await billing.createBillingPortalSession()
            : args.kind === 'subscribe'
              ? await billing.subscribe({
                  planId: (() => {
                    if (args.planId === undefined)
                      throw new Error('kind=subscribe needs a planId.');
                    return args.planId;
                  })(),
                })
              : await billing.checkout({
                  packId: (() => {
                    if (args.packId === undefined) throw new Error('kind=checkout needs a packId.');
                    return args.packId;
                  })(),
                });
        return capPayload(session, {
          instruction:
            'Nothing has been purchased. Give the `url` to a human to open in a browser — the ' +
            'charge only happens if they complete the Stripe flow themselves.',
        });
      }),
  );
}
