// caller-signed.ts: transient V3 caller-signed header signing for MCP exec_submit and exec_refresh.
// Keys come only from the injected venueCredentialEnv map, are imported as non-extractable
// WebCrypto CryptoKeys per call, are never stored or logged, and fail closed on any mismatch.
import { createHash, createPrivateKey, webcrypto } from 'node:crypto';
import type { ExecNovigCallerSigningKey } from '@predictefy/sdk';
import { ExecHttpError, type ExecClient } from './exec-client.js';
import { assertToolDeadline, capPayload } from './guardrails.js';
import { isStoredRelay, isStoredRelayFromRows, submitExtras } from './local-signer.js';
import {
  callerSignedCredentials,
  secretRedactor,
  stripCallerSignedCredentialFields,
  venueCredentialPrefix,
  venueCredentials,
} from './venue-credentials.js';
import {
  CALLER_SIGNED_V3_HEADER_NAMES,
  CALLER_SIGNED_V3_VENUE,
  signCallerSignedV3Request,
} from './venues.js';

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const HEX_64_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const V3_PATH_PREFIX = '/v3/';
const V3_ORDERS_PATH_PREFIX = '/v3/orders/';
const EMPTY_BODY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const EMPTY_ENV: Record<string, string> = Object.freeze({});

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function trimmed(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function refuse(message: string): never {
  throw new Error(`REFUSED: ${message}`);
}

function requireValidIdempotencyKey(value: string): string {
  const key = value.trim();
  if (!key) throw new Error('idempotencyKey is required (a stable client-chosen key).');
  if (CONTROL_CHARS_RE.test(value)) {
    throw new Error('idempotencyKey must not contain control characters.');
  }
  return key;
}

/** True when an unsigned execution payload is a persisted V3 caller-signed build artifact. */
export function isCallerSignedV3Artifact(unsigned: unknown, venue: string): boolean {
  if (!isRecord(unsigned)) return false;
  if (unsigned.venue !== venue || unsigned.buildVersion !== 2) return false;
  if (unsigned.intent !== 'order' && unsigned.intent !== 'cancel') return false;
  const req = unsigned.request;
  if (!isRecord(req)) return false;
  return typeof req.path === 'string' && req.path.startsWith(V3_PATH_PREFIX);
}

/** Import an Ed25519 or P-256 PEM private key transiently as a non-extractable WebCrypto key. */
export async function importCallerSigningKey(
  privateKeyPem: string,
  venue: string,
): Promise<ExecNovigCallerSigningKey> {
  const prefix = venueCredentialPrefix(venue);
  let keyObj: ReturnType<typeof createPrivateKey>;
  try {
    keyObj = createPrivateKey(privateKeyPem);
  } catch {
    refuse(`${prefix}PRIVATE_KEY_PEM could not be parsed as a valid private key.`);
  }
  if (keyObj.type !== 'private') {
    refuse(`${prefix}PRIVATE_KEY_PEM must contain a private key.`);
  }
  const keyType = keyObj.asymmetricKeyType;
  try {
    if (keyType === 'ed25519') {
      const der = keyObj.export({ format: 'der', type: 'pkcs8' });
      return await webcrypto.subtle.importKey('pkcs8', der, { name: 'Ed25519' }, false, ['sign']);
    }
    if (keyType === 'ec' && keyObj.asymmetricKeyDetails?.namedCurve === 'prime256v1') {
      const der = keyObj.export({ format: 'der', type: 'pkcs8' });
      return await webcrypto.subtle.importKey(
        'pkcs8',
        der,
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['sign'],
      );
    }
  } catch {
    refuse(`${prefix}PRIVATE_KEY_PEM could not be imported as an Ed25519 or P-256 signing key.`);
  }
  refuse(`${prefix}PRIVATE_KEY_PEM must be an Ed25519 or P-256 (ECDSA) private key.`);
}

interface ParsedCallerAuthRequest {
  readonly intent?: 'order' | 'cancel';
  readonly method: 'GET' | 'POST' | 'DELETE';
  readonly path: string;
  readonly canonicalQuery: string;
  readonly bodyString?: string;
  readonly bodySha256?: string;
}

/** Strictly parse and validate the signing instructions returned by caller-auth-request. */
export function parseCallerAuthRequest(
  raw: unknown,
  venue: string,
  purpose: 'submit' | 'refresh',
): ParsedCallerAuthRequest {
  if (!isRecord(raw)) refuse('caller-auth-request returned an invalid response.');
  if (raw.venue !== venue) refuse('caller-auth-request venue does not match the requested venue.');
  if (raw.purpose !== undefined && raw.purpose !== purpose) {
    refuse('caller-auth-request purpose does not match the requested operation.');
  }
  let intent: 'order' | 'cancel' | undefined;
  if (raw.intent !== undefined) {
    if (raw.intent !== 'order' && raw.intent !== 'cancel') {
      refuse('caller-auth-request returned an invalid intent.');
    }
    intent = raw.intent;
  }
  const rawMethod = typeof raw.method === 'string' ? raw.method.trim().toUpperCase() : '';
  const validMethod =
    purpose === 'refresh' ? rawMethod === 'GET' : rawMethod === 'POST' || rawMethod === 'DELETE';
  if (!validMethod) {
    refuse(`caller-auth-request returned unexpected method '${rawMethod}'.`);
  }
  const method: 'GET' | 'POST' | 'DELETE' =
    rawMethod === 'GET' ? 'GET' : rawMethod === 'POST' ? 'POST' : 'DELETE';
  const path = raw.path;
  if (typeof path !== 'string' || !path.startsWith(V3_PATH_PREFIX) || /[\r\n]/.test(path)) {
    refuse('caller-auth-request returned an invalid V3 path.');
  }
  if (purpose === 'refresh' && !path.startsWith(V3_ORDERS_PATH_PREFIX)) {
    refuse('caller-auth-request refresh path must target a V3 order.');
  }
  const canonicalQuery = raw.canonicalQuery === undefined ? '' : raw.canonicalQuery;
  if (typeof canonicalQuery !== 'string' || /[\r\n]/.test(canonicalQuery)) {
    refuse('caller-auth-request returned an invalid canonicalQuery.');
  }
  if (raw.body !== undefined) {
    if (purpose === 'refresh') {
      refuse('caller-auth-request refresh must not include a body.');
    }
    if (raw.bodyString === undefined) {
      refuse('caller-auth-request supplied body without bodyString.');
    }
  }
  let bodyString: string | undefined;
  if (raw.bodyString !== undefined) {
    if (
      purpose === 'refresh' ||
      typeof raw.bodyString !== 'string' ||
      raw.bodyString.length === 0
    ) {
      refuse('caller-auth-request returned an invalid bodyString.');
    }
    bodyString = raw.bodyString;
  }
  let bodySha256: string | undefined;
  if (raw.bodySha256 !== undefined) {
    if (typeof raw.bodySha256 !== 'string' || !HEX_64_RE.test(raw.bodySha256)) {
      refuse('caller-auth-request returned an invalid bodySha256.');
    }
    const expectedSha = bodyString === undefined ? EMPTY_BODY_SHA256 : sha256Hex(bodyString);
    if (raw.bodySha256 !== expectedSha) {
      refuse('caller-auth-request bodySha256 does not match the request body.');
    }
    bodySha256 = raw.bodySha256;
  }
  return {
    ...(intent === undefined ? {} : { intent }),
    method,
    path,
    canonicalQuery,
    ...(bodyString === undefined ? {} : { bodyString }),
    ...(bodySha256 === undefined ? {} : { bodySha256 }),
  };
}

function assertStoredExecutionIdentity(
  stored: unknown,
  venue: string,
  executionId: string,
  label: string,
): asserts stored is Record<string, unknown> {
  if (
    !isRecord(stored) ||
    (stored.dryRun !== undefined && stored.dryRun !== false) ||
    stored.venue !== venue ||
    stored.executionId !== executionId
  ) {
    refuse(`stored execution does not match the requested ${label}.`);
  }
}

async function loadSigningKey(
  env: Record<string, string>,
  venue: string,
): Promise<{ keyId: string; privateKey: ExecNovigCallerSigningKey }> {
  const creds = callerSignedCredentials(env, venue);
  return {
    keyId: creds.keyId,
    privateKey: await importCallerSigningKey(creds.privateKeyPem, venue),
  };
}

function callerAuthFromStoredArtifact(
  stored: Record<string, unknown>,
  venue: string,
  purpose: 'submit' | 'refresh',
): ParsedCallerAuthRequest {
  const unsigned = stored.unsigned;
  if (!isCallerSignedV3Artifact(unsigned, venue) || !isRecord(unsigned)) {
    refuse('stored execution is not a V3 caller-signed artifact.');
  }
  if (stored.intent !== undefined && unsigned.intent !== stored.intent) {
    refuse('stored V3 artifact intent does not match the execution.');
  }
  if (purpose === 'refresh') {
    const venueRef = trimmed(stored.venueRef);
    if (!venueRef || !UUID_RE.test(venueRef)) {
      refuse('cannot sign a V3 refresh without a valid venue order id.');
    }
    const intent =
      stored.intent === 'order' || stored.intent === 'cancel' ? stored.intent : undefined;
    return {
      ...(intent === undefined ? {} : { intent }),
      method: 'GET',
      path: `${V3_ORDERS_PATH_PREFIX}${encodeURIComponent(venueRef)}`,
      canonicalQuery: '',
      bodySha256: EMPTY_BODY_SHA256,
    };
  }
  if (stored.intent !== 'order' && stored.intent !== 'cancel') {
    refuse('stored V3 artifact intent is invalid for submit.');
  }
  const req = unsigned.request;
  if (!isRecord(req)) refuse('stored V3 artifact is missing its request descriptor.');
  const expectedMethod = stored.intent === 'order' ? 'POST' : 'DELETE';
  if (req.method !== expectedMethod) {
    refuse('stored V3 artifact method does not match its intent.');
  }
  const hasBody = req.body !== undefined || req.bodyString !== undefined;
  let bodyString: string | undefined;
  let bodySha256 = EMPTY_BODY_SHA256;
  if (hasBody) {
    if (typeof req.bodyString !== 'string' || req.bodyString.length === 0) {
      refuse('stored V3 artifact is missing its exact bodyString.');
    }
    bodyString = req.bodyString;
    bodySha256 = sha256Hex(bodyString);
    if (req.bodySha256 !== undefined && req.bodySha256 !== bodySha256) {
      refuse('stored V3 artifact bodySha256 does not match bodyString.');
    }
  } else {
    if (stored.intent === 'order') refuse('stored V3 order artifact is missing its request body.');
    if (req.bodySha256 !== undefined && req.bodySha256 !== EMPTY_BODY_SHA256) {
      refuse('stored bodyless V3 artifact carries a non-empty bodySha256.');
    }
  }
  return parseCallerAuthRequest(
    {
      venue,
      purpose: 'submit',
      intent: stored.intent,
      method: req.method,
      path: req.path,
      canonicalQuery: req.canonicalQuery,
      ...(bodyString === undefined ? {} : { bodyString }),
      bodySha256,
    },
    venue,
    'submit',
  );
}

function assertMatchesExpectedRequest(
  parsed: ParsedCallerAuthRequest,
  expected: ParsedCallerAuthRequest,
  label: string,
): void {
  if (
    parsed.intent !== undefined &&
    expected.intent !== undefined &&
    parsed.intent !== expected.intent
  ) {
    refuse(`caller-auth-request intent does not match the stored ${label}.`);
  }
  if (parsed.method !== expected.method || parsed.path !== expected.path) {
    refuse(`caller-auth-request method or path does not match the stored ${label}.`);
  }
  if (parsed.canonicalQuery !== expected.canonicalQuery) {
    refuse(`caller-auth-request canonicalQuery does not match the stored ${label}.`);
  }
  if (expected.bodyString === undefined) {
    if (parsed.bodyString !== undefined) {
      refuse(`caller-auth-request supplied a body for a bodyless stored ${label}.`);
    }
    if (parsed.bodySha256 !== undefined && parsed.bodySha256 !== EMPTY_BODY_SHA256) {
      refuse(`caller-auth-request bodySha256 does not match the stored ${label}.`);
    }
    return;
  }
  if (parsed.bodyString !== expected.bodyString) {
    refuse(`caller-auth-request bodyString does not match the stored ${label}.`);
  }
  if (parsed.bodySha256 !== undefined && parsed.bodySha256 !== expected.bodySha256) {
    refuse(`caller-auth-request bodySha256 does not match the stored ${label}.`);
  }
}

async function runRedactingSignedHeaders<T>(
  headers: Readonly<Record<string, string>>,
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const secrets = CALLER_SIGNED_V3_HEADER_NAMES.map((name) => headers[name]).filter(
      (v): v is string => typeof v === 'string' && v.length > 0,
    );
    if (error instanceof Error && secrets.length > 0) {
      const redact = secretRedactor(secrets);
      if (error instanceof ExecHttpError) {
        const prefix = `${error.code}: `;
        const bodyMessage = error.message.startsWith(prefix)
          ? error.message.slice(prefix.length)
          : error.message;
        throw new ExecHttpError({
          code: redact(error.code),
          message: redact(bodyMessage),
          status: error.status,
          retryable: error.retryable,
          requestId: error.requestId === null ? null : redact(error.requestId),
          ...(error.reason === undefined ? {} : { reason: redact(error.reason) }),
          ...(error.exchange === undefined ? {} : { exchange: redact(error.exchange) }),
          ...(error.details === undefined
            ? {}
            : {
                details: {
                  executionId: redact(error.details.executionId),
                  venueRef: error.details.venueRef === null ? null : redact(error.details.venueRef),
                  status: redact(error.details.status),
                  error: error.details.error === null ? null : redact(error.details.error),
                },
              }),
        });
      }
      const redacted = redact(error.message);
      try {
        error.message = redacted;
      } catch {
        throw new Error(redacted);
      }
    }
    throw error;
  }
}

export interface CallerSignedSubmitArgs {
  venue: string;
  idempotencyKey: string;
  artifactDigest?: string;
  signedTransaction?: string;
  action?: Record<string, unknown>;
  nonce?: number;
  owner?: string;
  safeAddress?: string;
  confirm?: boolean;
}

export interface CallerSignedDeps {
  exec?: ExecClient;
  venueCredentialEnv?: Record<string, string>;
}

export type CallerSignedSubmitOutcome =
  | { readonly kind: 'handled'; readonly payload: string }
  | { readonly kind: 'relay'; readonly unsignedRelay: boolean };

/** Handle caller-signed V3 exec_submit (both order and cancel builds). Returns undefined when the
 *  request does not target the V3 caller-signed venue, or a pre-resolved legacy relay decision so
 *  the caller never fetches getOrder/listVenues twice. */
export async function tryCallerSignedSubmit(
  deps: CallerSignedDeps,
  args: CallerSignedSubmitArgs,
  executionId: string,
  signature: string | undefined,
): Promise<CallerSignedSubmitOutcome | undefined> {
  const exec = deps.exec;
  if (
    args.venue !== CALLER_SIGNED_V3_VENUE ||
    signature !== undefined ||
    args.artifactDigest !== undefined ||
    args.signedTransaction !== undefined ||
    exec === undefined
  ) {
    return undefined;
  }
  const stored = await exec.getOrder({ venue: args.venue, executionId });
  if (
    !isRecord(stored) ||
    (stored.dryRun !== undefined && stored.dryRun !== false) ||
    stored.venue !== args.venue ||
    stored.executionId !== executionId ||
    stored.status !== 'built' ||
    (stored.intent !== 'order' && stored.intent !== 'cancel')
  ) {
    return { kind: 'relay', unsignedRelay: false };
  }
  // Require a matching persisted V3 artifact before signing. Never sign a Core-supplied request
  // solely because listVenues() reports caller-signed auth.
  if (!isCallerSignedV3Artifact(stored.unsigned, args.venue)) {
    const rows = await exec.listVenues();
    return {
      kind: 'relay',
      unsignedRelay: isStoredRelayFromRows(stored, rows, { venue: args.venue, executionId }),
    };
  }
  if (stored.error != null) {
    refuse('the persisted execution reports a build error.');
  }

  if (
    args.action !== undefined ||
    args.nonce !== undefined ||
    args.owner !== undefined ||
    args.safeAddress !== undefined
  ) {
    refuse('caller-signed V3 submit does not accept action, nonce, owner, or safeAddress.');
  }
  const idempotencyKey = requireValidIdempotencyKey(args.idempotencyKey);
  const env = deps.venueCredentialEnv ?? EMPTY_ENV;
  // Validate credentials fail-closed before preview or network signing.
  const loaded = await loadSigningKey(env, args.venue);
  const expected = callerAuthFromStoredArtifact(stored, args.venue, 'submit');

  if (args.confirm !== true) {
    return {
      kind: 'handled',
      payload: capPayload(
        {
          dryRun: true,
          willSubmit: false,
          venue: args.venue,
          executionId,
          signaturePresent: false,
          idempotencyKey,
        },
        {
          note: 'DRY RUN: nothing was submitted. Re-call exec_submit with confirm:true to sign and relay this caller-signed request.',
        },
      ),
    };
  }

  const parsed = exec.callerAuthRequest
    ? parseCallerAuthRequest(
        await exec.callerAuthRequest({
          venue: args.venue,
          executionId,
          purpose: 'submit',
        }),
        args.venue,
        'submit',
      )
    : expected;
  assertMatchesExpectedRequest(parsed, expected, 'V3 build');
  assertToolDeadline();

  const headers = await signCallerSignedV3Request({
    keyId: loaded.keyId,
    privateKey: loaded.privateKey,
    method: parsed.method,
    path: parsed.path,
    canonicalQuery: parsed.canonicalQuery,
    ...(parsed.bodyString === undefined ? {} : { bodyString: parsed.bodyString }),
    ...(parsed.bodySha256 === undefined ? {} : { bodySha256: parsed.bodySha256 }),
  });
  assertToolDeadline();

  const body: Record<string, unknown> = { executionId };
  if (parsed.bodyString !== undefined) body.bodyString = parsed.bodyString;

  const data = await runRedactingSignedHeaders(headers, () =>
    exec.submit({ venue: args.venue, idempotencyKey, body, headers }),
  );
  return { kind: 'handled', payload: capPayload(data, submitExtras(data)) };
}

/** Resolve caller-signed V3 submit OR standard unsigned relay in a single pass without duplicate
 *  getOrder/listVenues calls. */
export async function resolveSubmitRelay(
  deps: CallerSignedDeps,
  args: CallerSignedSubmitArgs,
  executionId: string,
  signature: string | undefined,
): Promise<CallerSignedSubmitOutcome> {
  const v3 = await tryCallerSignedSubmit(deps, args, executionId, signature);
  if (v3 !== undefined) return v3;
  const unsignedRelay =
    signature === undefined &&
    args.artifactDigest === undefined &&
    (args.signedTransaction !== undefined
      ? args.signedTransaction.trim() !== ''
      : deps.exec !== undefined &&
        (await isStoredRelay(deps.exec, { venue: args.venue, executionId })));
  return { kind: 'relay', unsignedRelay };
}

/** Handle caller-signed V3 exec_refresh. Falls back to legacy token refresh on 501 (or non-V3
 *  stored artifacts) whenever a legacy token is configured, stripping V3 signing key fields so
 *  private keys are never serialized in a JSON body during credential migration. */
export async function tryCallerSignedRefresh(
  exec: ExecClient,
  deps: CallerSignedDeps,
  args: { venue: string; owner?: string; signer?: string },
  executionId: string,
  idempotencyKey: string | undefined,
): Promise<string | undefined> {
  const venue = args.venue;
  if (venue !== CALLER_SIGNED_V3_VENUE) return undefined;
  const env = deps.venueCredentialEnv ?? EMPTY_ENV;
  const rawCreds = venueCredentials(env, venue);
  const hasLegacyToken =
    typeof rawCreds.callerAccessToken === 'string' && rawCreds.callerAccessToken.trim().length > 0;

  // Without a legacy token, validate V3 credentials immediately before any network call.
  let loaded = hasLegacyToken ? undefined : await loadSigningKey(env, venue);

  const runLegacyRefresh = async (): Promise<string> => {
    const body = stripCallerSignedCredentialFields(rawCreds);
    if (args.owner !== undefined) body.owner = args.owner;
    if (args.signer !== undefined) body.signer = args.signer;
    return capPayload(await exec.refresh({ venue, executionId, idempotencyKey, body }));
  };

  let parsed: ParsedCallerAuthRequest;
  if (exec.callerAuthRequest) {
    try {
      const raw = await exec.callerAuthRequest({ venue, executionId, purpose: 'refresh' });
      parsed = parseCallerAuthRequest(raw, venue, 'refresh');
    } catch (error) {
      if (error instanceof ExecHttpError && error.status === 501 && hasLegacyToken) {
        return runLegacyRefresh();
      }
      throw error;
    }
    const stored = await exec.getOrder({ venue, executionId });
    assertStoredExecutionIdentity(stored, venue, executionId, 'refresh target');
    const expected = callerAuthFromStoredArtifact(stored, venue, 'refresh');
    assertMatchesExpectedRequest(parsed, expected, 'V3 order');
  } else {
    const stored = await exec.getOrder({ venue, executionId });
    if (!isRecord(stored) || !isCallerSignedV3Artifact(stored.unsigned, venue)) {
      if (hasLegacyToken) return runLegacyRefresh();
      refuse('stored execution is not a V3 caller-signed artifact.');
    }
    assertStoredExecutionIdentity(stored, venue, executionId, 'refresh target');
    parsed = callerAuthFromStoredArtifact(stored, venue, 'refresh');
  }

  loaded ??= await loadSigningKey(env, venue);
  assertToolDeadline();

  const headers = await signCallerSignedV3Request({
    keyId: loaded.keyId,
    privateKey: loaded.privateKey,
    method: parsed.method,
    path: parsed.path,
    canonicalQuery: parsed.canonicalQuery,
    ...(parsed.bodySha256 === undefined ? {} : { bodySha256: parsed.bodySha256 }),
  });
  assertToolDeadline();

  const data = await runRedactingSignedHeaders(headers, () =>
    exec.refresh({
      venue,
      executionId,
      idempotencyKey,
      body: {},
      headers,
    }),
  );
  return capPayload(data);
}
