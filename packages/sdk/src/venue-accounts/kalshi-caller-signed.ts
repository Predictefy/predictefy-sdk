// kalshi-caller-signed.ts: browser-safe Kalshi request signing for Core's caller-signed relay.
//
// The caller keeps its Kalshi private key: a WebCrypto CryptoKey MAY be non-extractable, because
// this module only ever calls `subtle.sign`. The three KALSHI-ACCESS-* headers travel to Core,
// which forwards them unchanged to Kalshi; Core never receives the key.
//
// Kalshi's documented rule
// (https://docs.kalshi.com/getting_started/quick_start_authenticated_requests):
//   message = timestamp (Unix milliseconds) + upper-case HTTP method + path
// The query string is EXCLUDED from the signed path. RSA keys sign RSA-PSS over SHA-256 with a
// digest-length salt; Ed25519 keys sign the message itself. The result is standard base64.
import { PredictefyError } from '../errors.js';
import type { ExecKalshiCallerSigningKey } from '../types.js';

export const KALSHI_CALLER_SIGNED_HEADER_NAMES = [
  'KALSHI-ACCESS-KEY',
  'KALSHI-ACCESS-TIMESTAMP',
  'KALSHI-ACCESS-SIGNATURE',
] as const;

/** The exact bytes and headers Kalshi expects for one caller-signed request. */
export interface KalshiCallerSignedRequest {
  method: string;
  path: string;
  timestamp: number;
  headers: {
    'KALSHI-ACCESS-KEY': string;
    'KALSHI-ACCESS-TIMESTAMP': string;
    'KALSHI-ACCESS-SIGNATURE': string;
  };
}

export interface SignKalshiCallerRequestParams {
  /** The caller's Kalshi API key id (public; not the private key). */
  apiKeyId: string;
  /** An RSA-PSS (SHA-256) or Ed25519 WebCrypto private key. Non-extractable keys work. */
  privateKey: ExecKalshiCallerSigningKey;
  /** HTTP method Core will send: GET, POST, or DELETE. */
  method: string;
  /** The exact path returned by Core's caller-auth-request, before any query string. */
  path: string;
  /** Unix milliseconds. Defaults to a STRICTLY INCREASING value, so two requests signed in the
   *  same millisecond still differ. Required for Ed25519: that signature is deterministic, and
   *  two orders with the same timestamp, method and path would produce identical signature bytes,
   *  which Core refuses as a replay. A caller-supplied value is used as-is. */
  timestamp?: number;
}

export type SignKalshiCallerRequestResult = KalshiCallerSignedRequest['headers'];

interface WebCryptoLike {
  subtle: {
    sign(algorithm: unknown, key: unknown, data: Uint8Array): Promise<ArrayBuffer>;
  };
}

function validation(message: string): PredictefyError {
  return new PredictefyError({
    status: 400,
    code: 'VALIDATION_ERROR',
    message,
    retryable: false,
    exchange: 'kalshi',
  });
}

/** WebCrypto exists in browsers and Node 18+. Read it structurally so this module needs no DOM
 *  lib and no Node-only types. */
function webCrypto(): WebCryptoLike {
  const value = (globalThis as { crypto?: WebCryptoLike }).crypto;
  if (!value?.subtle) {
    throw validation('WebCrypto subtle is required to sign a Kalshi request');
  }
  return value;
}

/** Kalshi's signed message is ASCII (digits, an upper-case method, and a URL path). */
function asciiBytes(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code > 0x7f) throw validation('Kalshi signed message must be ASCII');
    bytes[index] = code;
  }
  return bytes;
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Standard base64 without touching btoa / Buffer, so the same code runs in a browser and Node. */
function base64(bytes: Uint8Array): string {
  let output = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index]!;
    const second = bytes[index + 1];
    const third = bytes[index + 2];
    const chunk = (first << 16) | ((second ?? 0) << 8) | (third ?? 0);
    output += BASE64_ALPHABET[(chunk >> 18) & 0x3f]!;
    output += BASE64_ALPHABET[(chunk >> 12) & 0x3f]!;
    output += second === undefined ? '=' : BASE64_ALPHABET[(chunk >> 6) & 0x3f]!;
    output += third === undefined ? '=' : BASE64_ALPHABET[chunk & 0x3f]!;
  }
  return output;
}

/** The WebCrypto signing algorithm for a Kalshi key. Kalshi documents RSA-PSS/SHA-256 and
 *  Ed25519 only; anything else is refused before a signature is attempted. */
function signingAlgorithm(key: ExecKalshiCallerSigningKey): Record<string, unknown> {
  switch (key.algorithm.name) {
    case 'RSA-PSS': {
      const hash = key.algorithm.hash?.name;
      if (hash !== 'SHA-256') {
        throw validation('Kalshi RSA-PSS keys must use SHA-256');
      }
      // Kalshi uses a digest-length salt: SHA-256 is 32 bytes.
      return { name: 'RSA-PSS', saltLength: 32 };
    }
    case 'Ed25519':
      return { name: 'Ed25519' };
    default:
      throw validation(
        `Kalshi caller signing needs an RSA-PSS (SHA-256) or Ed25519 private key, not ${key.algorithm.name}`,
      );
  }
}

/** Strictly increasing Unix-millisecond clock for signatures. Two requests created in the same
 *  millisecond get different timestamps, so a deterministic Ed25519 signature cannot collide with
 *  a previous one on the same method and path and be refused as a replay. */
let lastSignatureTimestamp = 0;
function nextTimestamp(now = Date.now()): number {
  lastSignatureTimestamp = now > lastSignatureTimestamp ? now : lastSignatureTimestamp + 1;
  return lastSignatureTimestamp;
}

/**
 * Sign one Kalshi request with the caller's own WebCrypto key and return the three headers Core
 * forwards verbatim. Nothing here reads or exports the key: a non-extractable CryptoKey works.
 */
export async function signKalshiCallerRequest(
  params: SignKalshiCallerRequestParams,
): Promise<SignKalshiCallerRequestResult> {
  if (typeof params.apiKeyId !== 'string' || !params.apiKeyId.trim()) {
    throw validation('Kalshi apiKeyId is required');
  }
  const method = params.method.trim().toUpperCase();
  if (method !== 'GET' && method !== 'POST' && method !== 'DELETE') {
    throw validation('Kalshi caller signing supports GET, POST, or DELETE');
  }
  const path = params.path.split('?')[0] ?? params.path;
  if (!path.startsWith('/')) {
    throw validation('Kalshi signed path must start with "/"');
  }
  const timestamp = params.timestamp ?? nextTimestamp();
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) {
    throw validation('Kalshi signing timestamp must be a positive Unix-millisecond integer');
  }

  const message = asciiBytes(`${timestamp}${method}${path}`);
  const signature = await webCrypto().subtle.sign(
    signingAlgorithm(params.privateKey),
    params.privateKey,
    message,
  );
  return {
    'KALSHI-ACCESS-KEY': params.apiKeyId,
    'KALSHI-ACCESS-TIMESTAMP': String(timestamp),
    'KALSHI-ACCESS-SIGNATURE': base64(new Uint8Array(signature)),
  };
}
