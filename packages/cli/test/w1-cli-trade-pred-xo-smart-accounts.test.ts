import { expect, it } from '@jest/globals';
import {
  CLOB_SIGNING_ENVELOPES,
  executionArtifactDigest,
  makeHyperliquidSigner,
  type ExecutionDTO,
} from '@predictefy/sdk';
import { runCli } from '../src/index.js';
import { execVenue, tradingHomes } from './helpers.js';

const key = `0x${'11'.repeat(32)}`;
const eoa = makeHyperliquidSigner({ privateKey: key }).owner;
const smart = `0x${'22'.repeat(20)}`;
const zero = `0x${'00'.repeat(20)}`;
const bytes32 = `0x${'00'.repeat(32)}`;
const kernel = /^0x01845adb2c711129d4f3966735ed98a9f09fc4ce57[0-9a-f]{130}$/i;
const executionId = 'exec-1';

function build(venue: string, unsigned: unknown): ExecutionDTO {
  return {
    venue,
    executionId,
    unsigned,
    intent: 'order',
    status: 'built',
    notionalUsd: 4.2,
    submittedArtifact: null,
    venueRef: null,
    feeEstimate: null,
    error: null,
  };
}

function order(venue: string, maker = smart, signer = venue === 'xo' ? smart : eoa) {
  const pin = CLOB_SIGNING_ENVELOPES[venue]!;
  const domain = {
    name: pin.domainName,
    version: pin.domainVersion,
    chainId: pin.chainId,
    verifyingContract: pin.verifyingContracts[0],
  };
  const fields = pin.encodedType
    .slice(6, -1)
    .split(',')
    .map((pair) => {
      const [type, name] = pair.split(' ');
      return { type, name };
    });
  const common = { maker, signer, salt: '021234567890', expiration: '0', nonce: '0' };
  const amounts = { tokenId: '9', makerAmount: '4200000', takerAmount: '10000000', side: 0 };
  const message =
    venue === 'pred'
      ? {
          ...common,
          taker: zero,
          price: '420000',
          quantity: '10000000',
          questionId: bytes32,
          feeRateBps: '0',
          intent: 0,
          signatureType: 2,
        }
      : {
          ...common,
          ...amounts,
          beneficiary: zero,
          identifier: `0x${'00'.repeat(16)}`,
          metadata: bytes32,
          signatureType: 3,
        };
  return { venue, domain, types: { Order: fields }, primaryType: 'Order', message, order: message };
}

const home = tradingHomes();

function cli(venue: string, unsigned = order(venue)) {
  const built = build(venue, unsigned);
  const env = {
    PREDICTEFY_HOME: home(),
    PREDICTEFY_API_KEY: 'pk_test',
    PREDICTEFY_EXEC_BASE_URL: 'https://exec.example.test',
    PREDICTEFY_EVM_PRIVATE_KEY: key,
    PREDICTEFY_VENUE_CRED_PRED_API_KEY: 'test-api',
    PREDICTEFY_VENUE_CRED_PRED_SAFE_ADDRESS: smart,
    PREDICTEFY_VENUE_CRED_PRED_SIGNER: zero,
  };
  const bodies: unknown[] = [];
  const errors: string[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (typeof init?.body === 'string') bodies.push(JSON.parse(init.body));
    const data = url.endsWith('/venues')
      ? [execVenue(venue)]
      : url.endsWith('/submit')
        ? { ...built, status: 'acked' }
        : built;
    return Response.json({ success: true, data });
  };
  const run = (args: string[], owner: string) =>
    runCli(['trade', ...args, '--venue', venue, '--owner', owner], {
      env,
      fetch,
      stdout: () => {},
      stderr: (line) => errors.push(line),
    });
  return {
    bodies,
    errors,
    buy: (owner = smart) =>
      run(
        [
          'buy',
          '42',
          'yes',
          '10',
          '--price',
          '0.42',
          ...(venue === 'pred' ? ['--field', `safeAddress=${smart}`] : []),
        ],
        owner,
      ),
    submit: () =>
      run(
        [
          'submit',
          executionId,
          '--side',
          'buy',
          '--artifact-digest',
          executionArtifactDigest(built),
          '--yes',
        ],
        smart,
      ),
  };
}

it('builds for the PRED Safe, signs with its EOA, and submits only the Safe owner', async () => {
  const { buy, submit, bodies, errors } = cli('pred');
  expect({ code: await buy(), errors }).toEqual({ code: 0, errors: [] });
  expect(bodies[0]).toMatchObject({ owner: smart, signer: eoa });
  expect(bodies[0]).not.toHaveProperty('safeAddress');
  expect(await submit()).toBe(0);
  expect(bodies[1]).toEqual({
    executionId,
    owner: smart,
    apiKey: 'test-api',
    signature: expect.stringMatching(/^0x[0-9a-f]{130}$/i),
  });
});

it('refuses the EOA itself for the PRED Safe', async () => {
  const { buy, bodies, errors } = cli('pred');
  expect(await buy(eoa)).not.toBe(0);
  expect(errors.join('')).toMatch(/Safe/);
  expect(bodies).toHaveLength(0);
});

it.each([
  [zero, eoa],
  [smart, zero],
])('refuses swapped PRED maker or signer (%s, %s)', async (maker, signer) => {
  const { submit, bodies } = cli('pred', order('pred', maker, signer));
  expect(await submit()).not.toBe(0);
  expect(bodies).toHaveLength(0);
});

it('relays the XO Kernel validator and 65-byte owner signature together', async () => {
  const { submit, bodies } = cli('xo');
  expect(await submit()).toBe(0);
  expect(bodies[0]).toMatchObject({
    executionId,
    owner: smart,
    signature: expect.stringMatching(kernel),
  });
});
