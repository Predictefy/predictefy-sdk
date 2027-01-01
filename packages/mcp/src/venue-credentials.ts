// venue-credentials.ts: where venue secrets may come from (Coms #35 MCP-07). A tool argument is
// visible to the model, the host transcript and its telemetry, so no tool accepts a venue secret.
// They come only from PREDICTEFY_VENUE_CRED_<VENUE>_<FIELD> in the server env, or the matching
// createMcpServer option, and are redacted from all output.

const CRED_PREFIX = 'PREDICTEFY_VENUE_CRED_';

/** Names no value, so it is safe in any refusal. */
export const CREDENTIAL_ARGUMENT_HELP =
  'Venue credentials are never accepted as tool arguments. Set ' +
  'PREDICTEFY_VENUE_CRED_<VENUE>_<FIELD> in the MCP server env, and rotate any secret already sent ' +
  'in a tool call.';

/** Collect the non-blank PREDICTEFY_VENUE_CRED_* entries from the given env. */
export function venueCredentialEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const entries = Object.entries(env).filter(([k, v]) => k.startsWith(CRED_PREFIX) && v?.trim());
  return Object.fromEntries(entries.map(([k, v]) => [k, (v as string).trim()]));
}

/** The env name prefix of one venue (strips non-alphanumerics from the slug). */
export function venueCredentialPrefix(venue: string): string {
  return `${CRED_PREFIX}${venue.toUpperCase().replace(/[^A-Z0-9]/g, '')}_`;
}

/** PREDICTEFY_VENUE_CRED_<VENUE>_<FIELD> -> { field } (converts SCREAMING_SNAKE field names to
 *  camelCase, e.g. API_KEY -> apiKey). */
export function venueCredentials(
  venueEnv: Record<string, string>,
  venue: string,
): Record<string, string> {
  const prefix = venueCredentialPrefix(venue);
  const camel = (s: string) =>
    s.toLowerCase().replace(/_([a-z0-9])/g, (_m, c: string) => c.toUpperCase());
  return Object.fromEntries(
    Object.entries(venueEnv)
      .filter(([k]) => k.startsWith(prefix) && k.length > prefix.length)
      .map(([k, v]) => [camel(k.slice(prefix.length)), v]),
  );
}

const CALLER_KEY_ID_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PRIVATE_KEY_END_RE = /-----END [A-Z ]*PRIVATE KEY-----/;

export interface CallerSigningCredentials {
  readonly keyId: string;
  readonly privateKeyPem: string;
}

function pickUniqueCredential(
  credentials: Record<string, string>,
  fields: readonly string[],
  label: string,
  prefix: string,
): string | undefined {
  let selected: string | undefined;
  for (const field of fields) {
    const raw = Object.hasOwn(credentials, field) ? credentials[field] : undefined;
    const value = typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : undefined;
    if (value === undefined) continue;
    if (selected !== undefined && selected !== value) {
      throw new Error(
        `REFUSED: conflicting ${label} credentials configured under ${prefix}*. Set only one.`,
      );
    }
    selected = value;
  }
  return selected;
}

const CALLER_SIGNED_CREDENTIAL_FIELDS: readonly string[] = [
  'keyId',
  'v3KeyId',
  'privateKeyPem',
  'v3PrivateKeyPem',
  'privateKey',
];
const CALLER_SIGNED_CREDENTIAL_FIELD_SET = new Set(CALLER_SIGNED_CREDENTIAL_FIELDS);

/** True when any caller-signed key id or private key credential is configured for this venue. */
export function hasCallerSignedCredentials(
  venueEnv: Record<string, string>,
  venue: string,
): boolean {
  const creds = venueCredentials(venueEnv, venue);
  for (const field of CALLER_SIGNED_CREDENTIAL_FIELDS) {
    const value = Object.hasOwn(creds, field) ? creds[field] : undefined;
    if (typeof value === 'string' && value.trim().length > 0) return true;
  }
  return false;
}

/** Return a copy of venue credentials without V3 caller-signing key fields, so private signing
 *  material is never serialized into a legacy JSON body during credential migration. */
export function stripCallerSignedCredentialFields<T extends Record<string, unknown>>(
  credentials: T,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(credentials)) {
    if (!CALLER_SIGNED_CREDENTIAL_FIELD_SET.has(key)) out[key] = value;
  }
  return out;
}

/** Read and fail-closed validate transient caller-signed credentials from the injected venue env.
 *  Never reads process.env directly and never echoes secret values in errors. */
export function callerSignedCredentials(
  venueEnv: Record<string, string>,
  venue: string,
): CallerSigningCredentials {
  const prefix = venueCredentialPrefix(venue);
  const creds = venueCredentials(venueEnv, venue);
  const keyId = pickUniqueCredential(creds, ['keyId', 'v3KeyId'], 'caller key id', prefix);
  const rawPem = pickUniqueCredential(
    creds,
    ['privateKeyPem', 'v3PrivateKeyPem', 'privateKey'],
    'caller private key',
    prefix,
  );
  if (!keyId || !rawPem) {
    throw new Error(
      `REFUSED: caller-signed ${venue} requests require ${prefix}KEY_ID and ` +
        `${prefix}PRIVATE_KEY_PEM in the MCP server env.`,
    );
  }
  if (!CALLER_KEY_ID_UUID_RE.test(keyId)) {
    throw new Error(`REFUSED: ${prefix}KEY_ID must be a valid key UUID.`);
  }
  const privateKeyPem =
    rawPem.includes('\\n') && !rawPem.includes('\n') ? rawPem.replace(/\\n/g, '\n') : rawPem;
  if (!PRIVATE_KEY_BLOCK.test(privateKeyPem) || !PRIVATE_KEY_END_RE.test(privateKeyPem)) {
    throw new Error(`REFUSED: ${prefix}PRIVATE_KEY_PEM must be a valid PEM private key.`);
  }
  return { keyId, privateKeyPem };
}

// Covers every name in the execution service's CALLER_CREDENTIAL_FIELDS plus common wallet names.
// Matched on the lower-cased alphanumerics, so api_key, API-KEY and apiKey are one name.
const CREDENTIAL_NAME =
  /apikey|accesskey|secret|passphrase|password|privatekey|signingkey|mnemonic|seedphrase|(?:access|refresh|session|auth|bearer)token|authorization|credential|oauth|^(?:keyid|clientid|jwt)$/;
const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;

/** True for a field name that carries a venue or wallet credential. */
export function isCredentialField(name: string): boolean {
  return CREDENTIAL_NAME.test(name.toLowerCase().replace(/[^a-z0-9]/g, ''));
}

// The property that names a header in a `{ name, value }` style pair.
const PAIR_LABEL = /^(?:name|key|header|headername|headerkey|field|fieldname|label|k|n)$/i;

/** True for a string that is a credential header name. A header name has no spaces, so a market title
 *  that mentions a secret does not match. */
function isCredentialLabel(value: unknown): boolean {
  return typeof value === 'string' && /^\s*[\w.-]+:?\s*$/.test(value) && isCredentialField(value);
}

/** True for text with a line that is a credential header, such as `Authorization: Bearer ...`. */
function hasCredentialHeader(text: string): boolean {
  const headers = text.matchAll(/^[ \t]*([\w.-]+)[ \t]*:(?=\s*\S)/gm);
  return Array.from(headers).some(([, name]) => isCredentialField(name as string));
}

/** True for a pair that names a credential in a value instead of a key: `{ name, value }`,
 *  `[name, value]`, or a flat `[name, value, name, value]` list. A typed-data field declaration
 *  (`{ name, type }`) holds no value, so it is not a pair. */
function isCredentialPair(item: object): boolean {
  if (Array.isArray(item)) {
    return item.some((v, i) => i % 2 === 0 && i + 1 < item.length && isCredentialLabel(v));
  }
  return Object.entries(item).some(
    ([label, name]) =>
      PAIR_LABEL.test(label) &&
      isCredentialLabel(name) &&
      Object.keys(item).some((key) => key !== label && key !== 'type'),
  );
}

/** Refuse a free-form tool argument that carries a credential at any depth. The error names only
 *  the argument, because a nested key or value can be the secret itself. */
export function assertNoCredentialFields(argument: string, value: unknown): void {
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const item = pending.pop();
    const isObject = typeof item === 'object' && item !== null;
    if (
      (typeof item === 'string' && (PRIVATE_KEY_BLOCK.test(item) || hasCredentialHeader(item))) ||
      (isObject && (Object.keys(item).some(isCredentialField) || isCredentialPair(item)))
    ) {
      throw new Error(
        `REFUSED: \`${argument}\` contains a credential. ${CREDENTIAL_ARGUMENT_HELP}`,
      );
    }
    if (isObject) for (const child of Object.values(item)) pending.push(child);
  }
}

// Public routing fields that may sit beside the secrets. Redacting them would corrupt the maker or
// signer of an unsigned order the caller still has to sign. Any other field is treated as secret.
const PUBLIC_FIELD = /_(?:OWNER|SIGNER|FUNDER|SAFE_ADDRESS|ACCOUNT|SUBACCOUNT)$/;

/** The configured values that must never reach the output. */
export function secretValues(venueEnv: Record<string, string> = {}): string[] {
  return Object.entries(venueEnv).flatMap(([name, v]) => (PUBLIC_FIELD.test(name) ? [] : [v]));
}

// A 1 to 3 character secret is matched only where it stands alone, because replacing it inside words
// and numbers would destroy the output. The letter of a JSON escape such as \n is not part of a word.
const STANDS_ALONE_START = String.raw`(?:(?<![A-Za-z0-9])|(?<=\\[bfnrt]))`;
const STANDS_ALONE_END = '(?![A-Za-z0-9])';

/** The pattern that finds one secret: any case for 8+ chars, exact case for shorter ones. */
function secretPattern(secret: string): RegExp {
  const literal = secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (secret.length >= 4) return new RegExp(literal, secret.length >= 8 ? 'gi' : 'g');
  const alone = `${STANDS_ALONE_START}(?:0[xX])?${literal}${STANDS_ALONE_END}`;
  // A digits-only secret must not eat one side of a decimal such as a price.
  return new RegExp(/^\d+$/.test(secret) ? `(?<!\\d\\.)${alone}(?!\\.\\d)` : alone, 'g');
}

/** Replace every match with the placeholder. All matches are found before any is replaced, so
 *  overlapping secrets leave no remainder and a short secret cannot match inside the placeholder. */
function replaceMatches(text: string, patterns: readonly RegExp[]): string {
  const matches = patterns
    .flatMap((p) =>
      Array.from(text.matchAll(p), (m) => ({ from: m.index, to: m.index + m[0].length })),
    )
    .sort((a, b) => a.from - b.from);
  let out = '';
  let end = 0;
  for (const { from, to } of matches) {
    if (from >= end) out += `${text.slice(end, from)}[redacted]`;
    end = Math.max(end, to);
  }
  return out + text.slice(end);
}

// One string, or one number, true, false or null, of a valid JSON text.
const JSON_TOKEN = /"[^"\\]*(?:\\.[^"\\]*)*"|[^\s{}[\],:"]+/g;

/** True for a serialized JSON object or array, which is what a tool result is. */
function isJsonDocument(text: string): boolean {
  if (!/^\s*[{[]/.test(text)) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** Build a redactor for every non-blank configured secret, with or without its 0x prefix. Each secret
 *  is also matched in its JSON-escaped form, because error text can embed serialized JSON.
 *  A JSON document is redacted one token at a time, so it stays valid and every other byte is kept.
 *  A bare number is left alone for a 1 to 3 character secret, because it is almost always a real
 *  price or size. A longer secret found in a number replaces it with a quoted placeholder. */
export function secretRedactor(values: readonly string[]): (text: string) => string {
  const secrets = values
    .map((s) => s.trim().replace(/^0x(?=.)/i, ''))
    .filter((s) => s.length > 0)
    .flatMap((s) => [s, JSON.stringify(s).slice(1, -1)]);
  const unique = [...new Set(secrets)];
  const patterns = unique.map(secretPattern);
  const longPatterns = unique.filter((s) => s.length >= 4).map(secretPattern);
  const redactToken = (token: string): string => {
    if (!token.startsWith('"')) {
      return replaceMatches(token, longPatterns) === token ? token : '"[redacted]"';
    }
    const value = JSON.parse(token) as string;
    const redacted = replaceMatches(value, patterns);
    return redacted === value ? token : JSON.stringify(redacted);
  };
  return (text) =>
    isJsonDocument(text) ? text.replace(JSON_TOKEN, redactToken) : replaceMatches(text, patterns);
}
