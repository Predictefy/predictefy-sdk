// kalshi-ed25519.test.ts: local Kalshi signing accepts Ed25519 and RSA keys, and refuses others.
import { constants, generateKeyPairSync, verify, type KeyObject } from 'node:crypto';
import { describe, expect, it, jest } from '@jest/globals';
import { ValidationError } from '../src/index.js';
import {
  buildKalshiRequestHeaders,
  KalshiAccountClient,
  KalshiDirectAdapter,
} from '../src/venue-accounts/kalshi.js';
import { jsonResponse } from './helpers.js';

const NOW = 1_786_380_000_000;
const PATH = '/trade-api/v2/portfolio/orders';
const ed25519 = generateKeyPairSync('ed25519');
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pemOf = (key: KeyObject) => key.export({ type: 'pkcs8', format: 'pem' }).toString();
const ED25519_PEM = pemOf(ed25519.privateKey);
const RSA_PEM = pemOf(rsa.privateKey);
const UNSUPPORTED: Array<[name: string, pem: string]> = [
  ['EC P-256', pemOf(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)],
  ['Ed448', pemOf(generateKeyPairSync('ed448').privateKey)],
  ['X25519', pemOf(generateKeyPairSync('x25519').privateKey)],
];
const MALFORMED: Array<[name: string, pem: string]> = [
  ['empty', ''],
  ['not a PEM', 'SENSITIVE-MARKER'],
  ['truncated Ed25519', ED25519_PEM.replace(/\n(.{20}).*\n/, '\n$1\n')],
  ['public key', ed25519.publicKey.export({ type: 'spki', format: 'pem' }).toString()],
];

function verifies(publicKey: KeyObject, message: string, signature: string): boolean {
  const bytes = Buffer.from(message);
  const sig = Buffer.from(signature, 'base64');
  if (publicKey.asymmetricKeyType === 'ed25519') return verify(null, bytes, publicKey, sig);
  return verify(
    'sha256',
    bytes,
    {
      key: publicKey,
      padding: constants.RSA_PKCS1_PSS_PADDING,
      saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
    },
    sig,
  );
}

const KEYS: Array<[name: string, pem: string, publicKey: KeyObject, length: number]> = [
  ['Ed25519', ED25519_PEM, ed25519.publicKey, 64],
  ['Ed25519 with literal \\n', ED25519_PEM.replace(/\n/g, '\\n'), ed25519.publicKey, 64],
  ['RSA', RSA_PEM, rsa.publicKey, 256],
];

describe('buildKalshiRequestHeaders key types', () => {
  const build = (privateKeyPem: string) =>
    buildKalshiRequestHeaders({
      credentials: { apiKeyId: 'key-id', privateKeyPem },
      method: 'get',
      path: `${PATH}?limit=5`,
      clock: () => NOW,
    });

  it.each(KEYS)('signs timestamp + METHOD + path with %s', (_name, pem, publicKey, length) => {
    const headers = build(pem);
    const signature = headers['KALSHI-ACCESS-SIGNATURE']!;
    expect(headers['KALSHI-ACCESS-KEY']).toBe('key-id');
    expect(headers['KALSHI-ACCESS-TIMESTAMP']).toBe(String(NOW));
    expect(Buffer.from(signature, 'base64')).toHaveLength(length);
    expect(verifies(publicKey, `${NOW}GET${PATH}`, signature)).toBe(true);
    expect(verifies(publicKey, `${NOW}GET${PATH}?limit=5`, signature)).toBe(false);
  });

  it.each([...UNSUPPORTED, ...MALFORMED])('refuses %s', (_name, pem) => {
    let error: unknown;
    try {
      build(pem);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ValidationError);
    expect(String(error)).not.toContain('SENSITIVE-MARKER');
  });

  it('sends an Ed25519-signed account read', async () => {
    const fetchImpl = jest.fn<typeof fetch>(async () => jsonResponse({ balance: 100 }));
    const client = new KalshiAccountClient({
      credentials: { apiKeyId: 'key-id', privateKeyPem: ED25519_PEM },
      fetchImpl,
      clock: () => NOW,
    });
    await client.fetchBalance();
    const headers = new Headers(fetchImpl.mock.calls[0]![1]!.headers as Record<string, string>);
    expect(
      verifies(
        ed25519.publicKey,
        `${NOW}GET/trade-api/v2/portfolio/balance`,
        headers.get('KALSHI-ACCESS-SIGNATURE')!,
      ),
    ).toBe(true);
  });
});

describe('KalshiDirectAdapter key types', () => {
  // undefined is the default: it may load the RSA-only native addon when that is installed.
  it.each<
    [
      name: string,
      pem: string,
      publicKey: KeyObject,
      length: number,
      nativeSigner: false | undefined,
    ]
  >(
    KEYS.flatMap((key) => [
      [...key, undefined],
      [...key, false],
    ]),
  )('signs with %s', (_name, privateKeyPem, publicKey, length, nativeSigner) => {
    const adapter = new KalshiDirectAdapter({
      apiKeyId: 'key-id',
      privateKeyPem,
      nowMs: () => NOW,
      ...(nativeSigner === false ? { nativeSigner } : {}),
    });
    const signature = adapter.signCancel('order-1', 'KXTEST').headers['KALSHI-ACCESS-SIGNATURE'];
    expect(Buffer.from(signature, 'base64')).toHaveLength(length);
    expect(
      verifies(publicKey, `${NOW}DELETE/trade-api/v2/portfolio/events/orders/order-1`, signature),
    ).toBe(true);
    adapter.close();
  });

  it.each<[name: string, pem: string]>([
    ...UNSUPPORTED,
    ...MALFORMED,
    ['RSA 1024', pemOf(generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey)],
  ])('refuses %s', (_name, privateKeyPem) => {
    expect(
      () => new KalshiDirectAdapter({ apiKeyId: 'key-id', privateKeyPem, nativeSigner: false }),
    ).toThrow(/^Invalid Kalshi credentials$/);
  });
});
