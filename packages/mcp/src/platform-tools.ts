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
import type { ExecClient } from './exec-client.js';
import { MAX_LIST_LIMIT, capPayload, clampLimit, runWithinBudget } from './guardrails.js';
import { isLocalSigningVenue } from './local-signer.js';
import {
  DESTRUCTIVE,
  MUTATING,
  READ_ONLY,
  type ToolRunner,
  csvList,
  requireNonBlank,
  requirePathSegment,
} from './tool-shared.js';

export interface PlatformToolDeps {
  /** The shared per-call rails (time budget, typed-error mapping, key redaction). */
  run: ToolRunner;
  /** The hosted-API SDK client — the ONLY transport these tools use. */
  api: Predictefy;
  /** 2026-12-15 (P1-2): false drops get_webhooks, manage_webhook and create_billing_session
   *  (read-only mode). Omitted or true registers them, the default. */
  accountManagement?: boolean;
  /** Built on the first trade_doctor call, so a bad execution origin never stops the server. */
  getExec: () => ExecClient;
  /** Which trading variables are set: names and a boolean, never values. */
  tradingEnv: TradingEnvPresence;
}

export type TradeDoctorPresence = 'present' | 'missing' | 'unknown';

/** The venue is listed, but every submit to it is refused. */
export type TradeDoctorBlockerCode = 'VENUE_SUBMIT_DISABLED' | 'VENUE_ARTIFACT_BOUNDS_DISABLED';

/** Fixed next-step codes, in the order they are checked. */
export type TradeDoctorStepCode =
  | 'VENUE_NOT_ARMED'
  | TradeDoctorBlockerCode
  | 'VENUE_NOT_BUILDABLE'
  | 'VERIFY_API_KEY_SCOPES'
  | 'ADD_TRADE_SCOPE'
  | 'CHECK_VENUE_ELIGIBILITY'
  | 'SET_VENUE_CREDENTIALS'
  | 'SET_WALLET_SIGNER'
  | 'REVIEW_VENUE_SETUP'
  | 'CONFIRM_APPROVALS_AND_FUNDING';

export interface TradeDoctorVenue {
  venue: string;
  armed: boolean;
  buildable: boolean;
  credentials: TradeDoctorPresence;
  wallet_signer: TradeDoctorPresence;
  approvals: 'unknown';
  funding: 'unknown';
  nextStep: { code: TradeDoctorStepCode; url: string };
}

/** Presence only: env NAMES and one boolean, so no secret value can reach the output. */
export interface TradingEnvPresence {
  venueCredentialNames: readonly string[];
  evmPrivateKey: boolean;
}

export interface TradeDoctorInput {
  scopes: readonly string[] | 'unknown';
  env: TradingEnvPresence;
  isLocalSigningVenue: (venue: string) => boolean;
}

const DOCS_ORIGIN = 'https://docs.predictefy.com';
const API_KEYS_URL = 'https://portal.predictefy.com/keys';

const objectOf = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** Read which trading variables are set (non-blank) without keeping any value. */
export function tradingEnvPresence(env: NodeJS.ProcessEnv): TradingEnvPresence {
  return {
    venueCredentialNames: Object.keys(env).filter(
      (name) => name.startsWith('PREDICTEFY_VENUE_CRED_') && Boolean(env[name]?.trim()),
    ),
    evmPrivateKey: Boolean(env.PREDICTEFY_EVM_PRIVATE_KEY?.trim()),
  };
}

/** `present` means every variable the venue needs is set, not that the values work. Omitted
 *  requirements are `unknown`; malformed ones return undefined, so the row is reported invalid. */
function credentialPresence(
  row: Record<string, unknown>,
  slug: string,
  names: readonly string[],
): TradeDoctorPresence | undefined {
  // The service sends null when it has no recorded requirements for a venue.
  if (row.requirements === undefined || row.requirements === null) return 'unknown';
  const requirements = objectOf(row.requirements);
  if (!requirements) return undefined;
  const listed = requirements.credentials;
  if (listed === undefined) return 'unknown';
  if (!Array.isArray(listed)) return undefined;
  const items = Array.from(listed, objectOf);
  const mintsToken = items.some((item) => item?.kind === 'access_token');
  const fields: string[] = [];
  for (const item of items) {
    if (typeof item?.field !== 'string' || !item.field.trim()) return undefined;
    if (typeof item.kind !== 'string' || !item.kind.trim()) return undefined;
    if (item.kind === 'wallet_signer' || item.kind === 'none') continue;
    // The client pair only mints the access token, and submit accepts just the token.
    if (item.kind === 'oauth_client_pair' && mintsToken) continue;
    fields.push(item.field);
  }
  // Caller-signed venues use a key held outside these variables, so its presence is not known.
  if (fields.length === 0 && row.submissionAuth === 'caller-signed') return 'unknown';
  const prefix = `PREDICTEFY_VENUE_CRED_${slug.toUpperCase().replace(/[^A-Z0-9]/g, '')}_`;
  // Same name rule as submit: API_KEY -> apiKey.
  const set = new Set(
    names
      .filter((name) => name.startsWith(prefix))
      .map((name) =>
        name
          .slice(prefix.length)
          .toLowerCase()
          .replace(/_([a-z0-9])/g, (_match, character: string) => character.toUpperCase()),
      ),
  );
  return fields.every((field) => set.has(field)) ? 'present' : 'missing';
}

/** Only a plain relative docs path is used; anything else falls back to the trading guide. */
function guideLink(row: Record<string, unknown>): string {
  const path = objectOf(row.requirements)?.guideUrl;
  return typeof path === 'string' && /^\/[a-z0-9][a-z0-9/-]*$/i.test(path)
    ? `${DOCS_ORIGIN}${path}`
    : `${DOCS_ORIGIN}/guides/trading/`;
}

/** Every reason submit refuses this venue, whatever else the setup still needs. */
function submitBlockers(row: Record<string, unknown>): TradeDoctorBlockerCode[] {
  const blockers: TradeDoctorBlockerCode[] = [];
  if (row.submit === false) blockers.push('VENUE_SUBMIT_DISABLED');
  if (objectOf(row.gating)?.artifactBounds === false) {
    blockers.push('VENUE_ARTIFACT_BOUNDS_DISABLED');
  }
  return blockers;
}

/** Turn one row of GET /v1/exec/venues into a doctor row; undefined when it is malformed. */
export function evaluateTradeDoctorRow(
  value: unknown,
  input: TradeDoctorInput,
): TradeDoctorVenue | undefined {
  const row = objectOf(value);
  const slug = row?.venue;
  if (!row || typeof slug !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(slug)) {
    return undefined;
  }
  const gating = objectOf(row.gating);
  const armed = gating?.armed;
  const geoRestricted = gating?.geoRestricted;
  const buildable = objectOf(row.readiness)?.buildable;
  // A missing or mistyped flag makes the row unreadable; it must not pass as a real "false".
  if (typeof armed !== 'boolean' || typeof buildable !== 'boolean') return undefined;
  if (typeof row.submit !== 'boolean' || typeof gating?.artifactBounds !== 'boolean') {
    return undefined;
  }
  if (geoRestricted !== undefined && typeof geoRestricted !== 'boolean') return undefined;
  const credentials = credentialPresence(row, slug, input.env.venueCredentialNames);
  if (credentials === undefined) return undefined;
  const [blocker] = submitBlockers(row);
  const signer: TradeDoctorPresence = !input.isLocalSigningVenue(slug)
    ? 'unknown'
    : input.env.evmPrivateKey
      ? 'present'
      : 'missing';
  const step = (): TradeDoctorStepCode => {
    if (!armed) return 'VENUE_NOT_ARMED';
    // Before buildable: missing artifact bounds are also why such a venue cannot build.
    if (blocker) return blocker;
    if (!buildable) return 'VENUE_NOT_BUILDABLE';
    // Later steps assume a confirmed trade scope, so an unread scope list stops here.
    if (input.scopes === 'unknown') return 'VERIFY_API_KEY_SCOPES';
    if (!input.scopes.includes('trade')) return 'ADD_TRADE_SCOPE';
    // Only an explicit false clears this check, the same rule local signing applies.
    if (geoRestricted !== false) return 'CHECK_VENUE_ELIGIBILITY';
    if (credentials === 'missing') return 'SET_VENUE_CREDENTIALS';
    if (signer === 'missing') return 'SET_WALLET_SIGNER';
    if (credentials === 'unknown' || signer === 'unknown') return 'REVIEW_VENUE_SETUP';
    return 'CONFIRM_APPROVALS_AND_FUNDING';
  };
  const code = step();
  const isKeyStep = code === 'VERIFY_API_KEY_SCOPES' || code === 'ADD_TRADE_SCOPE';
  return {
    venue: slug,
    armed,
    buildable,
    credentials,
    wallet_signer: signer,
    // Nothing here checks approvals or balances, so neither is ever reported as ready.
    approvals: 'unknown',
    funding: 'unknown',
    nextStep: { code, url: isKeyStep ? API_KEYS_URL : guideLink(row) },
  };
}

/** Fixed codes only: upstream error text is never copied into the report. */
export type TradeDoctorIssueCode =
  | 'SCOPES_UNAUTHORIZED'
  | 'SCOPES_UNAVAILABLE'
  | 'VENUES_UNAUTHORIZED'
  | 'VENUES_UNAVAILABLE'
  | 'VENUE_ROW_INVALID'
  | TradeDoctorBlockerCode
  | 'EXEC_BASE_URL_REQUIRED'
  | 'EXEC_BASE_URL_INVALID';

export interface TradeDoctorIssue {
  code: TradeDoctorIssueCode;
  /** Set when the issue is about one readable venue. */
  venue?: string;
}

export interface TradeDoctorReport {
  scopes: string[] | 'unknown';
  venues: TradeDoctorVenue[];
  issues: TradeDoctorIssue[];
}

function issueCode(source: 'SCOPES' | 'VENUES', error: unknown): TradeDoctorIssueCode {
  const failure = objectOf(error);
  if (failure?.code === 'EXEC_BASE_URL_REQUIRED' || failure?.code === 'EXEC_BASE_URL_INVALID') {
    return failure.code;
  }
  return failure?.status === 401 || failure?.status === 403
    ? `${source}_UNAUTHORIZED`
    : `${source}_UNAVAILABLE`;
}

/** Combine both reads. A failed read becomes an issue, never an empty-looking success. */
export function tradeDoctorReport(
  scopesRead: PromiseSettledResult<unknown>,
  venuesRead: PromiseSettledResult<unknown>,
  setup: Omit<TradeDoctorInput, 'scopes'>,
): TradeDoctorReport {
  const issues: TradeDoctorIssue[] = [];
  let scopes: string[] | 'unknown' = 'unknown';
  if (scopesRead.status === 'rejected') {
    issues.push({ code: issueCode('SCOPES', scopesRead.reason) });
  } else {
    const listed = objectOf(scopesRead.value)?.scopes;
    const valid = (scope: unknown): scope is string =>
      typeof scope === 'string' && /^[a-z][a-z0-9:_-]{0,63}$/.test(scope);
    if (Array.isArray(listed) && Array.from(listed).every(valid)) scopes = [...listed];
    else issues.push({ code: 'SCOPES_UNAVAILABLE' });
  }
  const venues: TradeDoctorVenue[] = [];
  if (venuesRead.status === 'rejected') {
    issues.push({ code: issueCode('VENUES', venuesRead.reason) });
  } else if (!Array.isArray(venuesRead.value)) {
    issues.push({ code: 'VENUES_UNAVAILABLE' });
  } else {
    const rows = Array.from(venuesRead.value as unknown[], objectOf);
    for (const row of rows) {
      const venue = evaluateTradeDoctorRow(row, { ...setup, scopes });
      if (!row || !venue) continue;
      venues.push(venue);
      issues.push(...submitBlockers(row).map((code) => ({ code, venue: venue.venue })));
    }
    if (venues.length < rows.length) issues.push({ code: 'VENUE_ROW_INVALID' });
  }
  return { scopes, venues, issues };
}

/** Validate a webhook registration target URL before previewing or sending it upstream.
 *  Never echoes the raw URL on failure so embedded credentials cannot leak into errors. */
function requireWebhookUrl(rawUrl: string | undefined): string {
  const text = requireNonBlank(rawUrl, 'url', 'action=create needs a url.');
  if (text !== text.trim() || /[\x00-\x1f\x7f]/.test(text)) {
    throw new Error(
      'action=create url must not have leading/trailing whitespace or control chars.',
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    throw new Error('action=create url must be a valid https URL.');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('action=create url must use the https protocol.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('action=create url must not contain embedded credentials.');
  }
  return text;
}

/** Strip query parameters and fragments from a validated webhook URL before echoing it
 *  in a dry-run preview, so query credentials (such as ?token=...) are never echoed. */
function previewWebhookUrl(rawUrl: string): {
  url: string;
  strippedQueryOrFragment: boolean;
} {
  const parsed = new URL(rawUrl);
  const strippedQueryOrFragment =
    parsed.search.length > 0 ||
    parsed.hash.length > 0 ||
    rawUrl.includes('?') ||
    rawUrl.includes('#');
  return {
    url: `${parsed.origin}${parsed.pathname}`,
    strippedQueryOrFragment,
  };
}

/** Register the account usage, trading setup, webhook + billing tools. */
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

  // A pure read, so it registers before the read-only return below.
  server.registerTool(
    'trade_doctor',
    {
      title: 'Check trading setup',
      description:
        'Read-only check of what this setup still needs before trading. Returns the API key ' +
        '`scopes`, one row for each execution venue the service has enabled (`armed`, ' +
        '`buildable`, `credentials`, `wallet_signer`, `approvals`, `funding`, `nextStep`), and ' +
        '`issues` for anything that could not be read or any venue that refuses submission. An ' +
        'empty venue list with an issue is not "no venues". `present` means the variable is set, not that the credential works. ' +
        '`approvals` and `funding` are always unknown because they are not checked. Never ' +
        'returns or signs with a secret. Trading itself also needs MCP_ENABLE_TRADE=true.',
      inputSchema: {},
      annotations: READ_ONLY,
    },
    async () =>
      deps.run(async () => {
        const [scopes, venues] = await Promise.allSettled([
          runWithinBudget(() => deps.api.auth.scopes()),
          runWithinBudget(async () => deps.getExec().listVenues()),
        ]);
        return capPayload(
          tradeDoctorReport(scopes, venues, { env: deps.tradingEnv, isLocalSigningVenue }),
        );
      }),
  );

  // 2026-12-15 (P1-2): read-only mode stops here, after the pure reads above.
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
          const id = requirePathSegment(args.id, 'id', {
            missingMessage: 'kind=deliveries needs a webhook id.',
          });
          return capPayload(
            await deps.api.webhooks.deliveries(id, {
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
          const url = requireWebhookUrl(args.url);
          const events = csvList(args.events);
          if (events === undefined) throw new Error('action=create needs at least one event name.');
          // Create writes real state AND mints a one-time secret, so it previews by default just
          // like delete and exec_submit — an accidental call must never register a live target.
          if (args.confirm !== true) {
            const preview = previewWebhookUrl(url);
            return capPayload(
              { dryRun: true, willCreate: false, url: preview.url, events },
              {
                note:
                  'DRY RUN: nothing was registered. Re-call manage_webhook with confirm:true to ' +
                  'create this endpoint and receive its one-time signing secret.' +
                  (preview.strippedQueryOrFragment
                    ? ' Query parameters and fragments were omitted from the preview URL.'
                    : ''),
              },
            );
          }
          const created = await deps.api.webhooks.create({ url, events });
          return capPayload(created, {
            instruction:
              'The `secret` above is returned ONCE and never again — store it now. Use it to ' +
              'verify delivery signatures.',
          });
        }
        const id = requirePathSegment(args.id, 'id', {
          missingMessage: `action=${args.action} needs an endpoint id.`,
        });
        if (args.action === 'rotate') {
          if (args.confirm !== true) {
            return capPayload(
              { dryRun: true, willRotate: false, id },
              {
                note:
                  'DRY RUN: nothing was rotated. Re-call manage_webhook with confirm:true to ' +
                  'rotate; the old secret stops signing immediately with no grace period. ' +
                  'For zero downtime, register a second endpoint, verify deliveries there, ' +
                  'then delete the original.',
              },
            );
          }
          const rotated = await deps.api.webhooks.rotate(id);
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
            { dryRun: true, willDelete: false, id },
            {
              note:
                'DRY RUN — nothing was deleted. Re-call manage_webhook with confirm:true to ' +
                'delete this endpoint and its delivery history.',
            },
          );
        }
        await deps.api.webhooks.delete(id);
        return capPayload({ deleted: true, id });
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
                  planId: requireNonBlank(args.planId, 'planId', 'kind=subscribe needs a planId.'),
                })
              : await billing.checkout({
                  packId: requireNonBlank(args.packId, 'packId', 'kind=checkout needs a packId.'),
                });
        return capPayload(session, {
          instruction:
            'Nothing has been purchased. Give the `url` to a human to open in a browser — the ' +
            'charge only happens if they complete the Stripe flow themselves.',
        });
      }),
  );
}
