// local-signer.ts: opt-in LOCAL signing for exec_submit (board #94), armed only by MCP_ENABLE_TRADE
// plus PREDICTEFY_EVM_PRIVATE_KEY in this process env. The key is never a tool arg and is redacted
// from all output. Only a re-fetched, digest-matched, persisted `order` build is ever signed.
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import {
  CLOB_SIGNING_ENVELOPES,
  executionArtifactDigest,
  signClobOrder,
  type ExecutionDTO,
} from '@predictefy/sdk';
import { assertToolDeadline, capPayload } from './guardrails.js';
import type { ExecClient } from './exec-client.js';
import { createL1EvmSigner, L1_EVM_SIGNER_VENUE } from './venues.js';

const CRED_PREFIX = 'PREDICTEFY_VENUE_CRED_';
const NOTHING_SENT = 'Nothing was signed or sent.';
type Run = (work: () => Promise<string>) => Promise<CallToolResult>;

export interface LocalSigning {
  /** Lower-cased public EOA address derived from the key (never the key itself). */
  readonly owner: string;
  redact(text: string): string;
  signPersisted(exec: ExecClient, input: LocalSubmitInput): Promise<Record<string, unknown>>;
}

export interface LocalSubmitInput {
  venue: string;
  executionId: string;
  artifactDigest: string;
  side?: 'buy' | 'sell';
  funder?: string;
  /** Smart-account or Safe owner; defaults to the key's EOA (see resolveOwner). */
  owner?: string;
  credentials?: Record<string, unknown>;
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

function refuse(message: string): never {
  throw new Error(`REFUSED: ${message} ${NOTHING_SENT}`);
}

/** Collect the non-blank PREDICTEFY_VENUE_CRED_* entries from the given env. */
export function venueCredentialEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const entries = Object.entries(env).filter(([k, v]) => k.startsWith(CRED_PREFIX) && v?.trim());
  return Object.fromEntries(entries.map(([k, v]) => [k, (v as string).trim()]));
}

/** PREDICTEFY_VENUE_CRED_<VENUE>_<FIELD> -> { field } (strips non-alphanumerics from venue,
 *  and converts SCREAMING_SNAKE field names to camelCase, e.g. API_KEY -> apiKey). */
function venueCredentials(venueEnv: Record<string, string>, venue: string) {
  const prefix = `${CRED_PREFIX}${venue.toUpperCase().replace(/[^A-Z0-9]/g, '')}_`;
  const camel = (s: string) =>
    s.toLowerCase().replace(/_([a-z0-9])/g, (_m, c: string) => c.toUpperCase());
  return Object.fromEntries(
    Object.entries(venueEnv)
      .filter(([k]) => k.startsWith(prefix) && k.length > prefix.length)
      .map(([k, v]) => [camel(k.slice(prefix.length)), v]),
  );
}

/** Venues PREDICTEFY_EVM_PRIVATE_KEY can sign: L1 EVM venue plus the pinned CLOB envelopes. */
export function isLocalSigningVenue(venue: unknown): boolean {
  return (
    typeof venue === 'string' &&
    (venue === L1_EVM_SIGNER_VENUE || Boolean(CLOB_SIGNING_ENVELOPES[venue]))
  );
}

const trimmed = (value: unknown) =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;

/** A persisted build: not a dry-run preview, and carrying a non-blank executionId. */
function isPersistedBuild(value: unknown): value is ExecutionDTO {
  const built = record(value);
  if (built?.dryRun !== undefined && built.dryRun !== false) return false;
  const id = built?.executionId;
  return typeof id === 'string' && id.trim() !== '';
}

/** exec_prepare envelope extras for a persisted build (kept outside `data`). */
export function prepareExtras(data: unknown, local?: LocalSigning): Record<string, unknown> {
  if (!isPersistedBuild(data)) return {};
  // Honest per venue: a key in env cannot sign non-EVM or venue-key-only exchanges.
  const available = Boolean(local) && isLocalSigningVenue(data.venue);
  return {
    artifactDigest: executionArtifactDigest(data),
    localSignerAvailable: available,
    ...(available && local ? { localSignerOwner: local.owner } : {}),
  };
}

/** Both signing paths can receive a recorded transaction that still needs a broadcast. */
export function submitExtras(data: unknown): Record<string, unknown> {
  if (record(data)?.status !== 'signed') return { submitted: true };
  return {
    submitted: false,
    recorded: true,
    instruction:
      'The client must broadcast the signed transaction. The execution service only recorded it.',
  };
}

function assertSigningIntent({ venue, side }: LocalSubmitInput): void {
  if (!isLocalSigningVenue(venue)) {
    const supported = [L1_EVM_SIGNER_VENUE, ...Object.keys(CLOB_SIGNING_ENVELOPES).sort()].join(
      ', ',
    );
    throw new Error(
      `NOT_SUPPORTED: ${venue} has no local signing path. PREDICTEFY_EVM_PRIVATE_KEY signs only ` +
        `these EVM venues: ${supported}. Non-EVM venues and venues using venue-issued API keys ` +
        `need an external signature or venue-specific credentials. ${NOTHING_SENT}`,
    );
  }
  if ((venue !== L1_EVM_SIGNER_VENUE || side !== undefined) && side !== 'buy' && side !== 'sell') {
    refuse(`side ('buy' or 'sell') is required to sign a ${venue} order.`);
  }
}

/** exec_submit without `signature`: validate first, dry-run unless confirm is exactly true. */
export async function submitLocally(
  local: LocalSigning,
  exec: () => ExecClient,
  input: LocalSubmitInput & { idempotencyKey: string; confirm?: boolean },
): Promise<string> {
  const { venue, executionId, artifactDigest, idempotencyKey } = input;
  if (!/^0x[0-9a-fA-F]{64}$/.test(artifactDigest)) {
    refuse('artifactDigest (0x + 64 hex, from exec_prepare) is required for local signing.');
  }
  assertSigningIntent(input);
  if (input.confirm !== true) {
    const preview = { dryRun: true, willSubmit: false, venue, executionId, localSigning: true };
    return capPayload(
      { ...preview, artifactDigest, idempotencyKey },
      { note: 'DRY RUN: nothing was signed or sent. Re-call with confirm:true to submit.' },
    );
  }
  const client = exec();
  const body = await local.signPersisted(client, input);
  assertToolDeadline();
  const data = await client.submit({ venue, idempotencyKey, body });
  return capPayload(data, { ...submitExtras(data), signedLocally: true });
}

/** Build the local signer once; a malformed key throws, so the server refuses to boot. */
export function createLocalSigning(
  privateKey: string,
  venueEnv: Record<string, string> = {},
): LocalSigning {
  const signer = createL1EvmSigner({ privateKey });
  // Case-insensitive, 0x-agnostic for secrets of 8+ chars; exact match for shorter ones.
  // Deduped and longest first, so a shorter secret that prefixes a longer one cannot leave
  // the longer secret's suffix unredacted.
  const secrets = [privateKey, ...Object.values(venueEnv)]
    .map((s) => s.trim().replace(/^0x/i, ''))
    .filter((s) => s.length >= 4);
  const patterns = [...new Set(secrets)]
    .sort((a, b) => b.length - a.length)
    .map((s) => new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), s.length >= 8 ? 'gi' : 'g'));
  const redact = (text: string) => patterns.reduce((out, p) => out.replace(p, '[redacted]'), text);

  async function signPersisted(exec: ExecClient, input: LocalSubmitInput) {
    const { venue, executionId } = input;
    assertSigningIntent(input);
    const rows = await exec.listVenues();
    const matches = Array.isArray(rows) ? rows.map(record).filter((r) => r?.venue === venue) : [];
    const row = matches[0];
    if (matches.length !== 1 || row?.submit !== true)
      refuse(`the execution service does not arm submit for ${venue}.`);
    const gating = record(row.gating);
    if (gating?.geoRestricted === true) refuse(`${venue} is geo-restricted for this deployment.`);
    if (gating?.artifactBounds === false) refuse(`${venue} is armed without artifact bounds.`);
    if (
      gating?.armed !== true ||
      gating.geoRestricted !== false ||
      gating.artifactBounds !== true
    ) {
      refuse('the execution service did not confirm all signing permissions.');
    }
    // Gating above refuses before signing. Never sign LLM-supplied fields: re-fetch the build.
    const built = await exec.getOrder({ venue, executionId });
    if (!isPersistedBuild(built)) refuse('only a persisted build (no dry run) can be signed.');
    if (built.venue !== venue || built.executionId !== executionId) {
      refuse('the persisted venue or executionId does not match the requested order.');
    }
    if (built.status !== 'built') refuse(`execution status is '${String(built.status)}'.`);
    if (built.intent !== 'order') refuse(`intent '${String(built.intent)}' is not an order.`);
    if (built.error != null) refuse('the persisted order reports a build error.');
    const amount = built.notionalUsd;
    if (typeof amount !== 'number' || !(amount > 0 && amount <= Number.MAX_SAFE_INTEGER)) {
      refuse('the persisted order has an invalid USD notional.');
    }
    const digest = executionArtifactDigest(built).toLowerCase();
    if (digest !== input.artifactDigest.toLowerCase()) refuse('artifactDigest does not match.');
    const declared = record(built.unsigned)?.venue;
    if (typeof declared === 'string' && declared !== venue) {
      refuse(`the artifact is stamped for '${declared}', not ${venue}.`);
    }
    assertToolDeadline();
    if (venue === L1_EVM_SIGNER_VENUE) {
      assertL1Order(built.unsigned, input.side);
      const signed = await signer(built.unsigned);
      return { ...(record(signed) ?? { signedArtifact: signed }), executionId: built.executionId };
    }
    const envCreds = venueCredentials(venueEnv, venue);
    // Mirrors the CLI: a smart-account or Safe owner must not become the EOA.
    const owner =
      trimmed(input.owner) ??
      trimmed(envCreds.owner) ??
      trimmed(input.credentials?.owner) ??
      signer.owner;
    const { signature } = await signClobOrder(built.unsigned, signer, {
      venue,
      owner,
      isBuy: input.side === 'buy',
      ...(input.funder ? { funder: input.funder } : {}),
    });
    // Validated fields last, so env or tool credentials cannot shadow them.
    return {
      ...envCreds,
      ...(input.credentials ?? {}),
      executionId: built.executionId,
      signature,
      owner,
    };
  }

  return { owner: signer.owner, redact, signPersisted };
}

/** L1 EVM venue: sign only a non-empty `order` action whose every leg matches `side`.
 *  Refuses cancel, cancelByCloid, modify, and malformed actions before any signature. */
function assertL1Order(unsigned: unknown, side?: 'buy' | 'sell'): void {
  const action = record(record(unsigned)?.action);
  const orders = action?.orders;
  if (action?.type !== 'order' || !Array.isArray(orders) || orders.length === 0) {
    refuse(`the L1 order artifact is not an order action ('${String(action?.type)}').`);
  }
  if (side === undefined) return;
  const isBuy = side === 'buy';
  for (const o of orders) {
    const leg = record(o);
    if (typeof leg?.b !== 'boolean' || leg.b !== isBuy) {
      refuse(`an L1 order leg does not match side '${side}'.`);
    }
  }
}

/** Wrap the shared run rail so BOTH success and error text pass through `redact`. */
export function redactingRun(run: Run, redact: (text: string) => string): Run {
  return async (work) => {
    const result = await run(work);
    const content = result.content.map((c) =>
      c.type === 'text' ? { ...c, text: redact(c.text) } : c,
    );
    return { ...result, content };
  };
}
