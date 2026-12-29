import { isCredentialField } from './output.js';

// Matches config field names that carry credentials, API keys, private keys, tokens, or secrets.
// Suffix-anchored so safe helper fields such as `other_api_key_hint` or `token_id` stay readable.
const CONFIG_SECRET_FIELD =
  /(?:apikey|apisecret|clientsecret|webhooksecret|hmacsecret|signingsecret|secretkey|secret|privatekey(?:pem|hex|b64|base64)?|signingkey(?:pem|hex|b64|base64)?|(?:evm|wallet|master|encryption|decryption|hmac|ssh|tls|ssl|cert|pem|l2|clob|funder|signer)key(?:pem|hex|b64|base64)?|(?:private|key)pem|password|passphrase|passwd|pwd|(?:access|refresh|session|auth|bearer|api|id|oauth|bot|client|user|venue|wallet|personal|pat|csrf|xsrf|jwt)token|authorization|mnemonic|seedphrase|recoveryphrase|walletseed|credential)s?$|^(?:token|tokens|jwt|bearer|cookie|cookies|pem)$/i;

// Keys like `auth` are credentials when assigned a scalar, but structured config containers
// (holding both `api_key` and non-secret `base_url`) when assigned an object or table.
const SCALAR_ONLY_SECRET_FIELD = /^auth$/i;

// Section headers and object containers whose child entries all store sensitive credentials.
const CONFIG_SECRET_CONTAINER =
  /(?:credentials?|secrets?|apikeys|privatekeys|signingkeys|passwords|passphrases|tokens)$/i;

const PEM_BLOCK = /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?)-----[\s\S]*?-----END \1-----/g;
const PEM_UNTERMINATED =
  /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?)-----(?![\s\S]*?-----END \1-----)[\s\S]*/g;
const URL_USERINFO = /([a-z][a-z0-9+.-]*:\/\/)([^/?#\s"<>]+)@/gi;
const URL_QUERY_PARAM = /([?&#])([^=&#\s"'<>]+)(=)([^&#\s"'<>]+)/g;
const URL_CREDENTIAL_PARAM_NAME =
  /^(?:(?:x[-_])?api[-_]?key|(?:access|refresh|auth|bearer|session|id)[-_]?token|token|(?:api[-_]?|client[-_]?|private[-_]?|signing[-_]?)?secret(?:[-_]?key)?|(?:private|signing)[-_]?key|auth(?:orization)?|key|sig(?:nature)?|pass(?:word|wd|phrase)?|pwd|jwt|bearer|credential|cookie|mnemonic)$/i;
const PREFIXED_ENV_TOKEN =
  /(?<![A-Za-z0-9_-])((?:pfy|pk|sk|rk)_(?:live|test|proj|prod|dev|staging|sandbox|sk|pk)_)([A-Za-z0-9_-]+)/gi;
const GENERIC_SK_UNDERSCORE = /(?<![A-Za-z0-9_-])(sk_)([A-Za-z0-9_-]{6,})/gi;
const GENERIC_SK_DASH = /(?<![A-Za-z0-9_-])(sk-(?:proj-|live-|test-)?)[A-Za-z0-9_-]{12,}/gi;
const WEBHOOK_SECRET_TOKEN = /(?<![A-Za-z0-9_-])(whsec_)([A-Za-z0-9_-]{6,})/gi;
const GITHUB_TOKEN = /(?<![A-Za-z0-9_-])((?:ghp|gho|ghu|ghs|ghr)_|github_pat_)([A-Za-z0-9_-]{8,})/g;
const SLACK_TOKEN = /(?<![A-Za-z0-9_-])(xox[baprs]-)([A-Za-z0-9-]{8,})/g;
const AWS_KEY_ID = /(?<![A-Za-z0-9_-])(AKIA)[0-9A-Z]{16}(?![0-9A-Z])/g;
const GOOGLE_API_KEY = /(?<![A-Za-z0-9_-])(AIza)[0-9A-Za-z_-]{35}/g;
const JWT_TOKEN =
  /(?<![A-Za-z0-9_-])(eyJ)[A-Za-z0-9_-]{4,}\.eyJ[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]+)?/g;
const BEARER_TOKEN = /\b(Bearer)([ \t]+)([^\s"',}\]]+)/gi;
const BASIC_TOKEN = /\b(Basic)([ \t]+)([A-Za-z0-9+/]{3,}={0,2})(?![A-Za-z0-9+/=])/gi;
const HEX_0X_PRIVATE_KEY = /(?<![0-9a-fA-F])(0x)[0-9a-fA-F]{64}(?![0-9a-fA-F])/g;
// Require at least one hex letter a-f so 64-digit decimal IDs are never corrupted.
const HEX_BARE_PRIVATE_KEY =
  /(?<![0-9a-fA-F_-])(?=[0-9a-fA-F]{64}(?![0-9a-fA-F_-]))(?=[0-9]*[a-fA-F])[0-9a-fA-F]{64}/g;

/** Returns true when a config field name is known to hold an API key, token, or secret. */
export function isConfigSecretField(key: string): boolean {
  const normalized = key.replace(/[-_ ]/g, '');
  if (!normalized) return false;
  return (
    isCredentialField(key) ||
    normalized.toLowerCase().startsWith('predictefyvenuecred') ||
    CONFIG_SECRET_FIELD.test(normalized)
  );
}

/** Returns true when a section or object key is a container whose child values are secrets. */
export function isConfigSecretContainer(key: string): boolean {
  const normalized = key.replace(/[-_ ]/g, '');
  if (!normalized) return false;
  return CONFIG_SECRET_CONTAINER.test(normalized);
}

/** Returns true when a key is sensitive only when holding a scalar (not a sub-table/object). */
export function isScalarOnlySecretField(key: string): boolean {
  return SCALAR_ONLY_SECRET_FIELD.test(key.replace(/[-_ ]/g, ''));
}

function decodeUrlParamName(raw: string): string {
  const spaced = raw.replace(/\+/g, ' ');
  if (!spaced.includes('%')) return spaced;
  try {
    return decodeURIComponent(spaced);
  } catch {
    return spaced.replace(/%([0-9a-fA-F]{2})/g, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
  }
}

function isSensitiveUrlParamName(raw: string): boolean {
  const decoded = decodeUrlParamName(raw).trim();
  return (
    Boolean(decoded) && (URL_CREDENTIAL_PARAM_NAME.test(decoded) || isConfigSecretField(decoded))
  );
}

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if ((code < 0x20 && code !== 0x09) || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

function isPrintableLatin1Bytes(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i]!;
    if ((b < 0x20 && b !== 0x09) || (b >= 0x7f && b <= 0x9f)) return false;
  }
  return true;
}

function isValidBasicCredentialBytes(bytes: Uint8Array): boolean {
  if (isPrintableLatin1Bytes(bytes)) return true;
  try {
    return !hasControlChar(UTF8_DECODER.decode(bytes));
  } catch {
    return false;
  }
}

function isShortBasicCredential(token: string): boolean {
  if (token.length % 4 === 1) return false;
  if (token.includes('=') && token.length % 4 !== 0) return false;
  const bytes = Buffer.from(token, 'base64');
  if (bytes.length < 2 || !bytes.includes(0x3a) || !isValidBasicCredentialBytes(bytes)) {
    return false;
  }
  const canonical = bytes.toString('base64').replace(/=+$/, '');
  return canonical === token.replace(/=+$/, '');
}

/** Redacts known secret token shapes, PEM private keys, 32-byte hex keys, JWTs, Bearer/Basic
 *  tokens, and URL credentials while keeping non-secret type prefixes readable for debugging. */
export function redactSecretTokens(text: string): string {
  return text
    .replace(PEM_BLOCK, '-----BEGIN $1-----[REDACTED]-----END $1-----')
    .replace(PEM_UNTERMINATED, '-----BEGIN $1-----[REDACTED]')
    .replace(URL_USERINFO, '$1[REDACTED]@')
    .replace(URL_QUERY_PARAM, (match, sep: string, name: string, eq: string) =>
      isSensitiveUrlParamName(name) ? `${sep}${name}${eq}[REDACTED]` : match,
    )
    .replace(PREFIXED_ENV_TOKEN, '$1[REDACTED]')
    .replace(GENERIC_SK_UNDERSCORE, '$1[REDACTED]')
    .replace(GENERIC_SK_DASH, '$1[REDACTED]')
    .replace(WEBHOOK_SECRET_TOKEN, '$1[REDACTED]')
    .replace(GITHUB_TOKEN, '$1[REDACTED]')
    .replace(SLACK_TOKEN, '$1[REDACTED]')
    .replace(AWS_KEY_ID, '$1[REDACTED]')
    .replace(GOOGLE_API_KEY, '$1[REDACTED]')
    .replace(JWT_TOKEN, '$1[REDACTED]')
    .replace(BEARER_TOKEN, (match, scheme: string, space: string, token: string) =>
      /^\[?REDACTED\]?$/i.test(token) ? match : `${scheme}${space}[REDACTED]`,
    )
    .replace(BASIC_TOKEN, (match, scheme: string, space: string, token: string) =>
      token.length >= 16 || isShortBasicCredential(token) ? `${scheme}${space}[REDACTED]` : match,
    )
    .replace(HEX_0X_PRIVATE_KEY, '$1[REDACTED]')
    .replace(HEX_BARE_PRIVATE_KEY, '[REDACTED]');
}

/** Deeply redacts any parsed JSON or JavaScript configuration structure. Handles null,
 *  sparse arrays, circular references, non-plain objects, and sensitive keys or token values. */
export function redactConfigValue(value: unknown, key?: string): unknown {
  const startSecret =
    typeof key === 'string' &&
    (isConfigSecretField(key) ||
      isConfigSecretContainer(key) ||
      (isScalarOnlySecretField(key) && (typeof value !== 'object' || value === null)));
  return redactNode(value, startSecret, new WeakSet());
}

function redactNode(value: unknown, inSecret: boolean, active: WeakSet<object>): unknown {
  if (inSecret) {
    if (value === null || value === undefined || typeof value !== 'object') return 'REDACTED';
    if (active.has(value)) return 'REDACTED';
    if (Array.isArray(value)) {
      active.add(value);
      const out = new Array<unknown>(value.length);
      for (let i = 0; i < value.length; i += 1) {
        if (i in value) out[i] = redactNode(value[i], true, active);
      }
      active.delete(value);
      return out;
    }
    if (isPlainRecord(value)) {
      active.add(value);
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        const safeKey = redactSecretTokens(k);
        Object.defineProperty(out, safeKey, {
          value: redactNode(v, true, active),
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
      active.delete(value);
      return out;
    }
    return 'REDACTED';
  }

  if (typeof value === 'string') return redactSecretTokens(value);
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (active.has(value)) return '[CIRCULAR]';

  if (Array.isArray(value)) {
    active.add(value);
    const out = new Array<unknown>(value.length);
    for (let i = 0; i < value.length; i += 1) {
      if (i in value) out[i] = redactNode(value[i], false, active);
    }
    active.delete(value);
    return out;
  }

  if (isPlainRecord(value)) {
    active.add(value);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const safeKey = redactSecretTokens(k);
      const childSecret =
        isConfigSecretField(k) ||
        isConfigSecretContainer(k) ||
        (isScalarOnlySecretField(k) && (typeof v !== 'object' || v === null));
      Object.defineProperty(out, safeKey, {
        value: redactNode(v, childSecret, active),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    active.delete(value);
    return out;
  }

  return value;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const tag = Object.prototype.toString.call(value);
  if (tag !== '[object Object]') return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === null || proto === Object.prototype;
}
