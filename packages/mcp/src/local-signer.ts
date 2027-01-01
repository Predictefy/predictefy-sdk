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
import {
  secretRedactor,
  secretValues,
  stripCallerSignedCredentialFields,
  venueCredentials,
} from './venue-credentials.js';
import {
  CALLER_SIGNED_V3_VENUE,
  buildL1ApproveAgent,
  createL1EvmSigner,
  L1_EVM_SIGNER_VENUE,
} from './venues.js';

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
  /** Safe maker address, for venues that need it beside the owner. Not a secret. */
  safeAddress?: string;
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

function refuse(message: string): never {
  throw new Error(`REFUSED: ${message} ${NOTHING_SENT}`);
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

// The SDK pins the Base Safe order by its question id and intent, separately from side-based orders.
function usesPredSafe(venue: string): boolean {
  const envelope = CLOB_SIGNING_ENVELOPES[venue];
  return envelope?.chainId === 8453 && envelope.encodedType.includes('bytes32 questionId,');
}

function safeOwner(owner: unknown, signer: unknown): string {
  const address = trimmed(owner);
  if (
    !address ||
    !/^0x[0-9a-f]{40}$/i.test(address) ||
    /^0x0{40}$/i.test(address) ||
    address.toLowerCase() === trimmed(signer)?.toLowerCase()
  ) {
    refuse('Provide a Safe owner distinct from the signing EOA.');
  }
  return address;
}

/** Only the build takes the EOA. External signers can supply it without configuring a local key. */
export function prepareOrder(
  venue: string,
  order: Record<string, unknown>,
  local?: LocalSigning,
  env: Record<string, string> = {},
): Record<string, unknown> {
  if (!usesPredSafe(venue)) return order;
  const { safeAddress, ...body } = order;
  const creds = venueCredentials(env, venue);
  const signer = body.signer ?? local?.owner;
  const owner = safeOwner(body.owner ?? safeAddress ?? creds.owner ?? creds.safeAddress, signer);
  return { ...body, owner, signer };
}

export function submitCredentials(venue: string, fields: Record<string, unknown>) {
  if (venue === CALLER_SIGNED_V3_VENUE) {
    return stripCallerSignedCredentialFields(fields);
  }
  if (usesPredSafe(venue)) {
    fields.owner ??= fields.safeAddress;
    delete fields.safeAddress;
    delete fields.signer;
  }
  return fields;
}

// Some REST builds store the create body directly, others wrap it in a POST request.
function isRestOrder(built: ExecutionDTO): boolean {
  if (
    built.intent !== 'order' ||
    built.status !== 'built' ||
    built.error != null ||
    isLocalSigningVenue(built.venue)
  )
    return false;
  const artifact = record(built.unsigned);
  if (!artifact || (artifact.venue !== undefined && artifact.venue !== built.venue)) return false;
  if (artifact.venue === undefined) {
    return (
      Boolean(trimmed(artifact.ticker) && trimmed(artifact.client_order_id)) &&
      (artifact.side === 'bid' || artifact.side === 'ask')
    );
  }
  if (artifact.request === '/v1/prediction-markets/order') return !!record(artifact.body);
  const request = record(artifact.request);
  return artifact.intent === 'order' && request?.method === 'POST' && !!record(request.body);
}

/** Evaluate stored-relay eligibility from an already-fetched build and venue rows. */
export function isStoredRelayFromRows(
  stored: unknown,
  rows: unknown,
  input: { venue: string; executionId: string },
): boolean {
  if (
    !isPersistedBuild(stored) ||
    stored.venue !== input.venue ||
    stored.executionId !== input.executionId
  )
    return false;
  if (stored.intent === 'cancel') return stored.venue !== L1_EVM_SIGNER_VENUE;
  if (!isRestOrder(stored)) return false;
  const row = venueRow(rows, input.venue);
  if (!row || row.submissionAuth === 'caller-signed') return false;
  const credentials = record(row.requirements)?.credentials;
  return (
    Array.isArray(credentials) &&
    credentials.length > 0 &&
    Array.from(credentials, (entry) => record(entry)?.kind).every(
      (kind) =>
        kind === 'venue_api_key' ||
        kind === 'venue_api_secret' ||
        kind === 'oauth_client_pair' ||
        kind === 'access_token',
    )
  );
}

/** A stored cancel may carry no signature. Orders additionally require a hosted credential lane. */
export async function isStoredRelay(
  exec: ExecClient,
  input: { venue: string; executionId: string },
): Promise<boolean> {
  const stored = await exec.getOrder(input);
  if (
    !isPersistedBuild(stored) ||
    stored.venue !== input.venue ||
    stored.executionId !== input.executionId
  )
    return false;
  if (stored.intent === 'cancel') return stored.venue !== L1_EVM_SIGNER_VENUE;
  if (!isRestOrder(stored)) return false;
  return isStoredRelayFromRows(stored, await exec.listVenues(), input);
}

function venueRow(rows: unknown, venue: string) {
  const matches = Array.isArray(rows) ? rows.map(record).filter((r) => r?.venue === venue) : [];
  const row = matches[0];
  return matches.length === 1 && row?.submit === true ? row : undefined;
}

export function assertSigningPermissions(rows: unknown, venue: string): void {
  const row = venueRow(rows, venue);
  if (!row) refuse(`the execution service does not arm submit for ${venue}.`);
  const gating = record(row.gating);
  if (gating?.artifactBounds === false) refuse(`${venue} is armed without artifact bounds.`);
  // geoRestricted describes venue policy. The service enforces it for the current caller.
  if (
    gating?.armed !== true ||
    typeof gating.geoRestricted !== 'boolean' ||
    gating.artifactBounds !== true
  ) {
    const policy = gating?.geoRestricted === true ? 'geo-restricted ' : '';
    refuse(`the execution service did not confirm all signing permissions for ${policy}${venue}.`);
  }
}

/** exec_prepare envelope extras for a persisted build (kept outside `data`). */
export function prepareExtras(data: unknown, local?: LocalSigning): Record<string, unknown> {
  if (!isPersistedBuild(data)) return {};
  // Honest per venue: a key in env cannot sign non-EVM or venue-key-only exchanges.
  const available = Boolean(local) && isLocalSigningVenue(data.venue);
  return {
    artifactDigest: executionArtifactDigest(data),
    localSignerAvailable: available,
    ...(isRestOrder(data)
      ? {
          instruction:
            'For hosted venue credentials, call exec_submit with executionId and omit signature. Caller-signed requests require signed headers.',
        }
      : {}),
    ...(available && local ? { localSignerOwner: local.owner } : {}),
  };
}

/** Cap a cancel/modify payload, adding local-signing digest extras on L1 EVM lifecycle venues. */
export function capLifecycle(
  venue: string,
  data: unknown,
  local: LocalSigning | undefined,
  base: Record<string, unknown>,
): string {
  return capPayload(
    data,
    venue === L1_EVM_SIGNER_VENUE ? { ...base, ...prepareExtras(data, local) } : base,
  );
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
  const redact = secretRedactor([privateKey, ...secretValues(venueEnv)]);

  async function signPersisted(exec: ExecClient, input: LocalSubmitInput) {
    const { venue, executionId } = input;
    assertSigningIntent(input);
    assertSigningPermissions(await exec.listVenues(), venue);
    // Gating above refuses before signing. Never sign LLM-supplied fields: re-fetch the build.
    const built = await exec.getOrder({ venue, executionId });
    if (!isPersistedBuild(built)) refuse('only a persisted build (no dry run) can be signed.');
    if (built.venue !== venue || built.executionId !== executionId) {
      refuse('the persisted venue or executionId does not match the requested order.');
    }
    if (built.status !== 'built') refuse(`execution status is '${String(built.status)}'.`);
    const intent = built.intent;
    const isL1Venue = venue === L1_EVM_SIGNER_VENUE;
    const isL1Lifecycle =
      isL1Venue &&
      (intent === 'order' ||
        intent === 'cancel' ||
        intent === 'modify' ||
        intent === 'approveAgent');
    if (intent !== 'order' && !isL1Lifecycle) {
      refuse(`intent '${String(intent)}' is not an order.`);
    }
    if (built.error != null) refuse('the persisted order reports a build error.');
    assertPersistedNotional(intent, built.notionalUsd);
    const digest = executionArtifactDigest(built).toLowerCase();
    if (digest !== input.artifactDigest.toLowerCase()) refuse('artifactDigest does not match.');
    const declared = record(built.unsigned)?.venue;
    if (typeof declared === 'string' && declared !== venue) {
      refuse(`the artifact is stamped for '${declared}', not ${venue}.`);
    }
    assertToolDeadline();
    if (isL1Venue) {
      if (intent === 'approveAgent') {
        const signed = await signL1ApproveAgent(built.unsigned, signer);
        return { ...signed, executionId: built.executionId };
      }
      if (intent === 'order') assertL1Order(built.unsigned, input.side);
      else if (intent === 'cancel') assertL1Cancel(built.unsigned);
      else assertL1Modify(built.unsigned, input.side);
      const signed = await signer(built.unsigned);
      return { ...(record(signed) ?? { signedArtifact: signed }), executionId: built.executionId };
    }
    const envCreds = venueCredentials(venueEnv, venue);
    const safe = usesPredSafe(venue);
    const owner = safe
      ? safeOwner(
          input.owner ?? input.safeAddress ?? envCreds.owner ?? envCreds.safeAddress,
          signer.owner,
        )
      : (trimmed(input.owner) ?? trimmed(envCreds.owner) ?? signer.owner);
    if (
      safe &&
      trimmed(record(record(built.unsigned)?.message)?.maker)?.toLowerCase() !== owner.toLowerCase()
    ) {
      refuse('the order maker does not match the requested Safe owner.');
    }
    // The SDK signs Safe orders with the EOA and wraps smart-account orders in Kernel.
    const { signature } = await signClobOrder(built.unsigned, signer, {
      venue,
      owner: safe ? signer.owner : owner,
      isBuy: input.side === 'buy',
      ...(input.funder ? { funder: input.funder } : {}),
    });
    // Validated fields last, so env credentials cannot shadow them.
    return submitCredentials(venue, {
      ...envCreds,
      ...(input.safeAddress === undefined ? {} : { safeAddress: input.safeAddress }),
      executionId: built.executionId,
      signature,
      owner,
    });
  }

  return { owner: signer.owner, redact, signPersisted };
}

const HEX_PREFIXED_RE = /^0x[0-9a-fA-F]+$/;
const ECDSA_SIG_HEX_RE = /^0x([0-9a-fA-F]{64})([0-9a-fA-F]{64})([0-9a-fA-F]{2})$/;
const ZERO_BYTES32_HEX = '0'.repeat(64);
const APPROVE_AGENT_ACTION_KEYS = new Set([
  'type',
  'hyperliquidChain',
  'signatureChainId',
  'agentAddress',
  'agentName',
  'nonce',
]);

function isHexPrefixed(value: unknown): value is `0x${string}` {
  return typeof value === 'string' && HEX_PREFIXED_RE.test(value);
}

function assertPersistedNotional(intent: string, amount: unknown): void {
  if (intent === 'cancel') {
    if (typeof amount !== 'number' || amount !== 0 || Object.is(amount, -0)) {
      refuse('the persisted cancel has an invalid USD notional.');
    }
    return;
  }
  if (intent === 'approveAgent') {
    if (amount === null) return;
    if (typeof amount !== 'number' || amount !== 0 || Object.is(amount, -0)) {
      refuse('the persisted approveAgent has an invalid USD notional.');
    }
    return;
  }
  if (typeof amount !== 'number' || !(amount > 0 && amount <= Number.MAX_SAFE_INTEGER)) {
    refuse('the persisted order has an invalid USD notional.');
  }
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

/** L1 EVM venue: sign only a non-empty `cancel` or `cancelByCloid` action under intent `cancel`. */
function assertL1Cancel(unsigned: unknown): void {
  const action = record(record(unsigned)?.action);
  const cancels = action?.cancels;
  if (
    (action?.type !== 'cancel' && action?.type !== 'cancelByCloid') ||
    !Array.isArray(cancels) ||
    cancels.length === 0
  ) {
    refuse(`the L1 cancel artifact is not a cancel action ('${String(action?.type)}').`);
  }
}

/** L1 EVM venue: sign only a well-formed `modify` action under intent `modify`. */
function assertL1Modify(unsigned: unknown, side?: 'buy' | 'sell'): void {
  const action = record(record(unsigned)?.action);
  const order = record(action?.order);
  const oid = action?.oid;
  if (
    action?.type !== 'modify' ||
    typeof oid !== 'number' ||
    !Number.isSafeInteger(oid) ||
    oid <= 0 ||
    !order
  ) {
    refuse(`the L1 modify artifact is not a modify action ('${String(action?.type)}').`);
  }
  if (side === undefined) return;
  const isBuy = side === 'buy';
  if (typeof order.b !== 'boolean' || order.b !== isBuy) {
    refuse(`the L1 modify order does not match side '${side}'.`);
  }
}

function sameTypedFields(
  actual: unknown,
  expected: ReadonlyArray<{ name: string; type: string }>,
): boolean {
  if (!Array.isArray(actual) || actual.length !== expected.length) return false;
  for (let i = 0; i < expected.length; i += 1) {
    const item = record(actual[i]);
    const want = expected[i]!;
    if (!item || Object.keys(item).length !== 2) return false;
    if (item.name !== want.name || item.type !== want.type) return false;
  }
  return true;
}

function splitEcdsaHexSignature(signature: string): { r: string; s: string; v: 27 | 28 } {
  const match = ECDSA_SIG_HEX_RE.exec(signature);
  if (!match) refuse('the local signer produced a malformed ECDSA signature.');
  const rHex = match[1]!.toLowerCase();
  const sHex = match[2]!.toLowerCase();
  const rawV = Number.parseInt(match[3]!, 16);
  const v = rawV < 27 ? rawV + 27 : rawV;
  if (rHex === ZERO_BYTES32_HEX || sHex === ZERO_BYTES32_HEX || (v !== 27 && v !== 28)) {
    refuse('the local signer produced an invalid ECDSA signature.');
  }
  return { r: `0x${rHex}`, s: `0x${sHex}`, v };
}

/** L1 EVM venue: verify and sign a persisted user-signed `approveAgent` artifact using the SDK's
 *  canonical approveAgent builder and the local signer's EIP-712 signTypedData seam. */
async function signL1ApproveAgent(
  unsigned: unknown,
  signer: ReturnType<typeof createL1EvmSigner>,
): Promise<Record<string, unknown>> {
  const payload = record(unsigned);
  if (!payload) refuse('the approveAgent artifact is missing its payload.');
  if (payload.owner !== undefined) {
    if (typeof payload.owner !== 'string' || payload.owner.toLowerCase() !== signer.owner) {
      refuse('the approveAgent owner does not match the local signing key.');
    }
  }
  const action = record(payload.action);
  if (!action || action.type !== 'approveAgent') {
    refuse(`the approveAgent artifact is not an approveAgent action ('${String(action?.type)}').`);
  }
  for (const key of Object.keys(action)) {
    if (!APPROVE_AGENT_ACTION_KEYS.has(key)) {
      refuse(`the approveAgent action carries unexpected field '${key}'.`);
    }
  }
  const chain = action.hyperliquidChain;
  if (chain !== 'Mainnet' && chain !== 'Testnet') {
    refuse('the approveAgent chain must be Mainnet or Testnet.');
  }
  if (!isHexPrefixed(action.signatureChainId)) {
    refuse('the approveAgent signatureChainId must be a 0x hex string.');
  }
  if (typeof action.agentAddress !== 'string') {
    refuse('the approveAgent agentAddress is required.');
  }
  if (action.agentName !== undefined && typeof action.agentName !== 'string') {
    refuse('the approveAgent agentName must be a string.');
  }
  const nonce = action.nonce;
  if (typeof nonce !== 'number' || !Number.isSafeInteger(nonce) || nonce <= 0) {
    refuse('the approveAgent nonce must be a safe positive integer.');
  }
  if (payload.nonce !== nonce) {
    refuse('the approveAgent payload nonce does not match action.nonce.');
  }
  const expected = buildL1ApproveAgent({
    hyperliquidChain: chain,
    signatureChainId: action.signatureChainId,
    agentAddress: action.agentAddress,
    agentName: action.agentName ?? '',
    nonce,
  });
  const typedData = record(payload.typedData);
  const domain = record(typedData?.domain);
  const types = record(typedData?.types);
  const message = record(typedData?.message);
  const primaryType = expected.typedData.primaryType;
  if (
    !typedData ||
    !domain ||
    !types ||
    !message ||
    typedData.primaryType !== primaryType ||
    Object.keys(domain).length !== 4 ||
    domain.name !== expected.typedData.domain.name ||
    domain.version !== expected.typedData.domain.version ||
    domain.chainId !== expected.typedData.domain.chainId ||
    domain.verifyingContract !== expected.typedData.domain.verifyingContract
  ) {
    refuse(
      'the approveAgent typedData domain or primaryType does not match the canonical envelope.',
    );
  }
  const typeKeys = Object.keys(types);
  const allowedTypeKeys = typeKeys.every((k) => k === primaryType || k === 'EIP712Domain');
  const expectedPrimaryFields = expected.typedData.types[primaryType] ?? [];
  const expectedDomainFields = expected.typedData.types.EIP712Domain ?? [];
  if (
    !allowedTypeKeys ||
    !sameTypedFields(types[primaryType], expectedPrimaryFields) ||
    (types.EIP712Domain !== undefined && !sameTypedFields(types.EIP712Domain, expectedDomainFields))
  ) {
    refuse('the approveAgent typedData types do not match the canonical envelope.');
  }
  if (
    Object.keys(message).length !== 4 ||
    message.hyperliquidChain !== expected.typedData.message.hyperliquidChain ||
    typeof message.agentAddress !== 'string' ||
    message.agentAddress.toLowerCase() !== expected.typedData.message.agentAddress ||
    message.agentName !== expected.typedData.message.agentName ||
    message.nonce !== expected.typedData.message.nonce
  ) {
    refuse('the approveAgent typedData message does not match the visible action.');
  }
  const rawSignature = await signer.signTypedData({
    domain: expected.typedData.domain,
    types: expected.typedData.types,
    primaryType,
    message: expected.typedData.message,
  });
  return {
    action: expected.action,
    nonce: expected.nonce,
    signature: splitEcdsaHexSignature(rawSignature),
    owner: signer.owner,
  };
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
