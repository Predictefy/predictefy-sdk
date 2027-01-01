import { createPrivateKey, createPublicKey, sign, webcrypto } from 'node:crypto';
import {
  buildRainOrderTransaction,
  signPascalServerPermit,
  signRainTransaction,
  type ExecClient,
  type ExecVenueCapability,
} from '@predictefy/sdk';
import { positiveNumber, UsageError } from '../args.js';
import { defined } from './context.js';

type WalletlessProtocol = 'v3' | 'api-key-id' | 'api-key-pair' | 'long-short' | undefined;
type Fields = Record<string, unknown>;
type Credentials = Record<string, string>;

function object(value: unknown): value is Fields {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_TARGET_ID_LEN = 512;
const MAX_EXECUTION_ID_LEN = 128;

/** Validate target positional IDs before any network call without echoing raw values. */
export function validateTargetId(value: string, name: string, venue: string): void {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new UsageError(`${venue} ${name} must not be blank`);
  }
  if (CONTROL_CHAR_RE.test(value)) {
    throw new UsageError(`${venue} ${name} must not contain control characters`);
  }
  if (name === 'executionId') {
    if (trimmed !== value) {
      throw new UsageError(`${venue} executionId must not be whitespace-padded`);
    }
    if (value.length > MAX_EXECUTION_ID_LEN) {
      throw new UsageError(
        `${venue} executionId must be at most ${MAX_EXECUTION_ID_LEN} characters`,
      );
    }
    if (value === '.' || value === '..') {
      throw new UsageError(`${venue} executionId must not be a dot segment`);
    }
    return;
  }
  if (value.length > MAX_TARGET_ID_LEN) {
    throw new UsageError(`${venue} ${name} must be at most ${MAX_TARGET_ID_LEN} characters`);
  }
}

/** A venue-qualified outcome id whose last part is the outcome index: 0 is YES, 1 is NO. A builder
 *  that takes this id rejects a separate `outcomeSide`. The index is absent on a bare market id. */
const INDEXED_OUTCOME_ID = /^([a-z0-9_]+):(?:amm|ob):\d+:\d+(?::(-?\d+))?$/;

/** Convert numeric IDs only when the number preserves both precision and spelling. */
export function outcomeId(value: string): string | number {
  if (!/^\d+$/.test(value)) return value;
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) && String(numeric) === value ? numeric : value;
}

/** Commander reports parser errors only while it parses flags, so a bad positional size thrown as
 *  one from inside the action would exit 2 with no message. */
export function orderSize(value: string): number {
  try {
    return positiveNumber(value);
  } catch {
    throw new UsageError('size must be a positive number');
  }
}

export function binaryOutcome(value: string): 'YES' | 'NO' {
  const normalized = value.toUpperCase();
  if (normalized !== 'YES' && normalized !== 'NO') {
    throw new UsageError('outcome must be YES or NO');
  }
  return normalized;
}

/** True when the id itself names the side, so `outcomeSide` must stay off the wire. The server then
 *  never sees the typed side, so an id that contradicts it is refused here instead of building the
 *  opposite outcome. */
export function idCarriesSide(venue: string, id: string, side: 'YES' | 'NO'): boolean {
  const match = INDEXED_OUTCOME_ID.exec(id);
  if (match?.[1] !== venue) return false;
  const index = side === 'YES' ? '0' : '1';
  if (match[2] !== index) {
    throw new UsageError(
      `a ${side} order on ${venue} needs an outcome id ending in :${index} ` +
        '(<venue>:ob:<networkId>:<marketId>:<index>, where 0 is YES and 1 is NO). ' +
        'Nothing was built, signed or sent.',
    );
  }
  return true;
}

const nonWallet = new Set([
  'venue_api_key',
  'venue_api_secret',
  'venue_api_passphrase',
  'session_token',
  'oauth_client_pair',
  'access_token',
  'none',
]);

// An empty list is valid on caller-signed lanes. Visit holes so sparse rows fail closed.
export function tradesWithoutWallet(row: ExecVenueCapability): boolean {
  const entries: unknown = row.requirements?.credentials;
  if (!Array.isArray(entries)) return false;
  return Array.from(entries).every((entry: unknown) => {
    return object(entry) && typeof entry.kind === 'string' && nonWallet.has(entry.kind);
  });
}

// Use the same separator-free venue prefix and camelCase body keys expected by MCP.
export function credentials(env: NodeJS.ProcessEnv, venue: string): Credentials {
  const prefix = `PREDICTEFY_VENUE_CRED_${venue.toUpperCase().replace(/[^A-Z0-9]/g, '')}_`;
  const result: Credentials = {};
  for (const [name, value] of Object.entries(env)) {
    if (!name.startsWith(prefix) || name.length === prefix.length || !value?.trim()) continue;
    const field = name
      .slice(prefix.length)
      .toLowerCase()
      .replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
    result[field] = value.trim();
  }
  return result;
}

// Local signing material must never join a transit body, including reads and cancellation.
export function transitCredentials(
  env: NodeJS.ProcessEnv,
  venue: string,
  protocol: WalletlessProtocol,
  row?: Pick<ExecVenueCapability, 'venue' | 'submissionAuth'>,
): Credentials {
  if (venue === 'pascal' || venue === 'rain') return {};
  const fields = credentials(env, venue);
  const { callerAccessToken } = fields;
  if (protocol === 'v3') return callerAccessToken ? { callerAccessToken } : {};
  // Hosted registry rows can omit submissionAuth. A missing row never authorizes a PEM.
  const hosted =
    row?.venue === venue && (row.submissionAuth === 'hosted' || row.submissionAuth === undefined);
  return Object.fromEntries(
    Object.entries(fields).filter(
      ([field]) =>
        !/privateKey|signingKey|seed|mnemonic/i.test(field) ||
        (hosted && protocol === 'api-key-id' && field === 'privateKeyPem'),
    ),
  );
}

export function accountCredentials(fields: Credentials) {
  delete fields.privateKeyPem;
  if (fields.safeAddress) {
    fields.owner ??= fields.safeAddress;
    delete fields.safeAddress;
  }
  return Object.keys(fields).length ? { credentials: fields } : {};
}

function localKey(fields: Credentials) {
  const raw = fields.privateKeyPem ?? fields.privateKey ?? fields.privateKeySeedHex;
  if (!raw)
    throw new UsageError('Set the venue PRIVATE_KEY or PRIVATE_KEY_PEM in the environment.');
  try {
    if (raw.startsWith('-----BEGIN')) return createPrivateKey(raw.replaceAll('\\n', '\n'));
    // PKCS#8 wraps a raw 32-byte Ed25519 seed in a fixed algorithm identifier.
    const key = /^(0x)?[a-f0-9]{64}$/i.test(raw)
      ? Buffer.from('302e020100300506032b657004220420' + raw.replace(/^0x/i, ''), 'hex')
      : Buffer.from(raw, 'base64');
    return createPrivateKey({ key, type: 'pkcs8', format: 'der' });
  } catch {
    throw new UsageError('Invalid venue signing key. Use PKCS#8 or a hex Ed25519 seed.');
  }
}

async function signingKey(fields: Credentials) {
  const key = localKey(fields);
  const der = key.export({ format: 'der', type: 'pkcs8' });
  const algorithm =
    key.asymmetricKeyType === 'ed25519'
      ? 'Ed25519'
      : key.asymmetricKeyType === 'ec'
        ? { name: 'ECDSA', namedCurve: 'P-256' }
        : { name: 'RSA-PSS', hash: 'SHA-256' };
  return webcrypto.subtle.importKey('pkcs8', der, algorithm, false, ['sign']);
}

export async function apiKeyAuth(fields: Credentials) {
  if (!fields.apiKeyId) throw new UsageError('Set the venue API_KEY_ID for caller signing.');
  return { apiKeyId: fields.apiKeyId, privateKey: await signingKey(fields) };
}

export async function v3Auth(fields: Credentials) {
  if (!fields.keyId) throw new UsageError('Set the venue KEY_ID for V3 caller signing.');
  return { keyId: fields.keyId, privateKey: await signingKey(fields) };
}

export function assertV3Buy(unsigned: Fields, side: string) {
  const request = unsigned.request;
  if (
    side !== 'buy' ||
    !object(request) ||
    request.method !== 'POST' ||
    request.path !== '/v3/orders' ||
    typeof request.bodyString !== 'string' ||
    !request.bodyString.trim()
  ) {
    throw new Error('REFUSED: expected a V3 limit buy.');
  }
}

export function assertBookSide(
  unsigned: Fields,
  side: string,
  outcome: 'YES' | 'NO' = 'YES',
  storedSide?: unknown,
) {
  // The artifact quotes the YES book, so buying NO is an ask and selling NO is a bid.
  const bid = outcome === 'YES' ? side === 'buy' : side === 'sell';
  if (
    unsigned.side !== (bid ? 'bid' : 'ask') ||
    (storedSide !== undefined && storedSide !== side)
  ) {
    throw new Error('REFUSED: order does not match --side.');
  }
}

export function submitTransit(
  exec: ExecClient,
  protocol: WalletlessProtocol,
  order: { venue: string; executionId: string; idempotencyKey?: string },
  unsigned: Fields,
  fields: Credentials,
  side: string,
) {
  const body = object(unsigned.body) ? unsigned.body : unsigned;
  let transit;
  if (protocol === 'long-short') {
    const request = unsigned.request;
    const intent = object(request) && object(request.body) ? request.body.intent : undefined;
    if (
      intent !== `ORDER_INTENT_${side.toUpperCase()}_LONG` &&
      intent !== `ORDER_INTENT_${side.toUpperCase()}_SHORT`
    ) {
      throw new Error('REFUSED: order intent does not match --side.');
    }
    transit = { keyId: fields.keyId, secretKey: fields.secretKey };
  } else if (protocol === 'api-key-id') {
    transit = { apiKeyId: fields.apiKeyId, privateKeyPem: fields.privateKeyPem };
  } else if (protocol === 'v3') {
    transit = { callerAccessToken: fields.callerAccessToken };
  } else if (protocol === 'api-key-pair') {
    if (body.side !== side) throw new Error('REFUSED: order does not match --side.');
    const { apiKey, apiSecret, account } = fields;
    transit = { apiKey, apiSecret, ...defined({ account }) };
  } else throw new Error('Unsupported transit credential protocol.');
  if (Object.values(transit).some((value) => !value))
    throw new UsageError('Missing venue credentials.');
  return exec.submitOrder({ ...order, ...transit });
}

function base58(bytes: Buffer): string {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let value = BigInt('0x' + bytes.toString('hex'));
  let text = '';
  while (value) {
    text = alphabet[Number(value % 58n)] + text;
    value /= 58n;
  }
  for (const byte of bytes) {
    if (byte !== 0) break;
    text = '1' + text;
  }
  return text;
}

function permitIdentity(fields: Credentials) {
  const signer =
    fields.signer ??
    base58(createPublicKey(localKey(fields)).export({ type: 'spki', format: 'der' }).subarray(-32));
  const owner = fields.owner ?? signer;
  if (![signer, owner].every((id) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(id))) {
    throw new UsageError('Pascal requires base58 owner and signer public keys.');
  }
  return { owner, signer };
}

export async function signPermit(
  unsigned: unknown,
  env: NodeJS.ProcessEnv,
  isBuy: boolean,
  side: 'YES' | 'NO',
) {
  const fields = credentials(env, 'pascal');
  const key = localKey(fields);
  const request = object(unsigned) ? unsigned.request : undefined;
  if (
    key.asymmetricKeyType !== 'ed25519' ||
    !object(request) ||
    typeof request.symbol !== 'string' ||
    !['GTC', 'GTT', 'IOC'].includes(String(request.tif)) ||
    typeof request.post_only !== 'boolean'
  ) {
    throw new Error('REFUSED: expected an Ed25519 key and Pascal order permit.');
  }
  // The confirmed digest covers the native request. The SDK checks every permit byte and its expiry.
  const { owner, signer } = permitIdentity(fields);
  const micros = Math.round(Number(request.price) * 1e6);
  const { signature } = await signPascalServerPermit(
    unsigned,
    (bytes) => base58(sign(null, bytes, key)),
    owner,
    {
      signer,
      symbol: request.symbol,
      side,
      isBuy,
      size: Number(request.size),
      price: (side === 'YES' ? micros : 1e6 - micros) / 1e6,
      tif: request.tif === 'GTT' || request.tif === 'IOC' ? request.tif : 'GTC',
      postOnly: request.post_only,
      expiresAt: Number(request.expires_ts_ms ?? 0),
    },
    Date.now(),
  );
  return { owner, signature };
}

export function isPermitVenue(venue: string) {
  return venue === 'pascal';
}

export function catalogOutcome(protocol: WalletlessProtocol) {
  return protocol === 'v3' || protocol === 'long-short';
}

export function venueOrder(
  order: {
    venue: string;
    protocol: WalletlessProtocol;
    marketId: string;
    outcome: string;
    side: string;
    price: number;
    size: number;
  },
  fields: Fields,
  env: NodeJS.ProcessEnv,
) {
  const { venue, protocol, marketId, outcome, side, price, size } = order;
  const isBuy = side === 'buy';
  if (catalogOutcome(protocol)) {
    const { outcomeId, oppositeOutcomeId, ...extra } = fields;
    const binary = /^(yes|no)$/i.test(outcome);
    const id = binary ? outcomeId : outcome;
    const token =
      protocol === 'long-short'
        ? `${marketId}:${outcome.toUpperCase() === 'YES' ? 'long' : 'short'}`
        : undefined;
    if (
      typeof id !== 'string' ||
      !id.trim() ||
      id.trim() !== id ||
      (!binary && outcomeId !== undefined) ||
      (token && id !== token && (binary || ![`${marketId}:long`, `${marketId}:short`].includes(id)))
    ) {
      throw new UsageError(
        'marketId/outcomeId/side/type/amount require the catalog outcome ID in <outcome> or --field outcomeId=...',
      );
    }
    if (['marketId', 'type', 'amount'].some((k) => Object.hasOwn(extra, k)))
      throw new UsageError('Cannot override derived limit fields.');
    const limit = { ...extra, marketId, type: 'limit', amount: size, price };
    if (token) return { ...limit, outcomeId: id, side };
    // The V3 wire order always buys. Never send a sell against the original outcome.
    const target = isBuy ? id : oppositeOutcomeId;
    if (typeof target !== 'string' || !target.trim() || !Number.isSafeInteger(size)) {
      throw new UsageError(
        'V3 requires whole contracts and --field oppositeOutcomeId=... for a complementary buy on sell.',
      );
    }
    const composite = (value: string) => (value.includes(':') ? value : `${marketId}:${value}`);
    if (
      ![id, target].every(
        (v) => composite(v).startsWith(marketId + ':') && !/\s/.test(v) && !v.endsWith(':'),
      ) ||
      (!isBuy &&
        (composite(id) === composite(target) || Number(price.toFixed(3)) !== price || price >= 1))
    ) {
      throw new UsageError('Invalid V3 outcome or complementary price.');
    }
    return {
      ...limit,
      outcomeId: composite(target),
      price: isBuy ? price : (1000 - Math.round(price * 1000)) / 1000,
    };
  }
  if (venue === 'pascal' && !Number.isSafeInteger(size))
    throw new UsageError('Pascal requires whole contracts.');
  if (venue === 'pascal')
    return {
      ...fields,
      market: marketId,
      side: outcome.toUpperCase(),
      isBuy,
      price,
      size,
      ...permitIdentity(credentials(env, venue)),
    };
  if (venue === 'rain') {
    // Buys spend base currency. Sells quote shares. Both use six decimal places.
    const option = Number(fields.option);
    const atoms = Math.round(size * 1e6);
    if (
      !Number.isSafeInteger(option) ||
      option < 1 ||
      typeof fields.option !== 'number' ||
      !Number.isSafeInteger(atoms) ||
      atoms / 1e6 !== size ||
      Number(price.toFixed(2)) !== price ||
      price >= 1
    ) {
      throw new UsageError(
        'Rain requires --field option=<positive index>, 6-decimal units and a cent tick.',
      );
    }
    return {
      ...fields,
      marketId,
      action: 'limit',
      orderSide: side.toUpperCase(),
      optionSide: outcome.toUpperCase(),
      option: String(option),
      price: String(BigInt(Math.round(price * 100)) * 10n ** 16n),
      [isBuy ? 'amount' : 'shares']: String(atoms),
    };
  }
  return undefined;
}

export function signPoolOrder(
  venue: string,
  unsigned: unknown,
  intent: { owner: string; isBuy: boolean },
  signer: string,
  env: NodeJS.ProcessEnv,
) {
  if (venue !== 'rain') return undefined;
  const { owner, isBuy } = intent;
  const privateKey = env.PREDICTEFY_EVM_PRIVATE_KEY?.trim();
  const { nonce, gasLimit, gasPrice, pool } = credentials(env, venue);
  const order = object(unsigned) ? unsigned.order : undefined;
  const tx = object(unsigned) ? unsigned.tx : undefined;
  if (
    !object(unsigned) ||
    !privateKey ||
    owner.toLowerCase() !== signer.toLowerCase() ||
    unsigned.chainId !== 42161 ||
    unsigned.owner !== owner.toLowerCase() ||
    unsigned.action !== (isBuy ? 'placeBuyOrder' : 'placeSellOrder') ||
    !object(tx) ||
    !object(order) ||
    !pool ||
    unsigned.pool !== pool.toLowerCase() ||
    tx.to !== unsigned.pool ||
    tx.value !== '0' ||
    (order.optionSide !== 1 && order.optionSide !== 2) ||
    typeof order.postOnly !== 'boolean' ||
    !nonce ||
    !/^\d+$/.test(nonce) ||
    !Number.isSafeInteger(Number(nonce)) ||
    !gasLimit ||
    !gasPrice ||
    ![gasLimit, gasPrice].every((v) => /^[1-9]\d{0,19}$/.test(v))
  ) {
    throw new UsageError(
      'Rain requires a matching limit order, POOL, NONCE, GAS_LIMIT and GAS_PRICE.',
    );
  }
  const expected = buildRainOrderTransaction({
    type: 'limit',
    contractAddress: pool,
    choiceIndex: Number(order.option),
    optionSide: order.optionSide,
    side: isBuy ? 'buy' : 'sell',
    decimals: 6,
    amount: Number(isBuy ? order.amount : order.shares) / 1e6,
    price: Number(order.price) / 1e18,
    postOnly: order.postOnly,
  });
  if (tx.data !== expected.data) throw new Error('REFUSED: Rain calldata mismatch.');
  return signRainTransaction(privateKey, {
    ...expected,
    nonce: Number(nonce),
    gasLimit: BigInt(gasLimit),
    gasPrice: BigInt(gasPrice),
  });
}
