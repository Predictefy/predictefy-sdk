import { afterEach, describe, expect, it } from '@jest/globals';
import { apiError, callTool, connect, ok, type Rig } from './helpers.js';

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

const build = { venue: 'polymarket', idempotencyKey: 'intent-1' };
const execution = { ...build, executionId: 'ex-1' };
const submit = { ...execution, signature: 'sample-signature', confirm: true };
const paper = {
  ...build,
  marketId: 'mk-1',
  outcomeId: 'oc-1',
  side: 'buy',
  price: 0.5,
  size: 2,
};

async function expectLocalError(name: string, args: Record<string, unknown>, field: string) {
  rig = await connect([ok({ status: 'submitted' })], { enableTrade: true });
  const result = await callTool(rig.client, name, args);
  expect(rig.calls).toHaveLength(0);
  expect(result.isError).toBe(true);
  expect(result.text).toContain(field);
}

describe('write arguments are never silently discarded', () => {
  it.each<[string, Record<string, unknown>]>([
    ['exec_submit', submit],
    ['exec_prepare', { ...build, order: { price: 0.5 } }],
    ['exec_modify', { ...execution, order: { size: 2 } }],
    ['exec_cancel', execution],
    ['exec_refresh', execution],
    ['prepare_funding', { kind: 'steps', venue: build.venue, amount: '1' }],
    ['paper_place_order', paper],
    ['paper_cancel_order', { orderId: 'po-1' }],
    ['paper_reset_account', { confirm: true }],
    ['manage_webhook', { action: 'delete', id: 'wh-1', confirm: true }],
    ['create_billing_session', { kind: 'portal' }],
  ])('%s refuses an undeclared dryRun instruction', async (name, args) => {
    await expectLocalError(name, { ...args, dryRun: true }, 'dryRun');
  });
});

describe('execution inputs retain caller intent', () => {
  it.each<[string, Record<string, unknown>]>([
    ['exec_submit', submit],
    ['exec_refresh', execution],
    ['exec_cancel', execution],
    ['exec_modify', { ...execution, order: { size: 2 } }],
    ['exec_orders', { venue: build.venue, kind: 'order' }],
  ])('%s refuses a padded executionId instead of targeting another order', async (name, args) => {
    await expectLocalError(name, { ...args, executionId: ' ex-1 ' }, 'executionId');
  });

  it.each([0, -1, 1.5, Number.MAX_VALUE])(
    'exec_orders refuses limit %p before clamping',
    async (limit) => {
      await expectLocalError('exec_orders', { venue: build.venue, kind: 'list', limit }, 'limit');
    },
  );

  it.each(['exec_prepare', 'exec_modify'])('%s rejects malformed price and size', async (name) => {
    rig = await connect([], { enableTrade: true });
    for (const [field, value] of [
      ['price', null],
      ['price', 1.1],
      ['price', 'NaN'],
      ['price', -1],
      ['price', '0'],
      ['size', 0],
      ['size', '  '],
      ['size', '1e400'],
      ['size', false],
      ['size', [1]],
      ['size', new Array(2)],
      ['price', Number.NaN],
      ['size', Infinity],
    ] as const) {
      const args = name === 'exec_prepare' ? build : execution;
      const result = await callTool(rig.client, name, { ...args, order: { [field]: value } });
      expect(rig.calls).toHaveLength(0);
      expect(result.isError).toBe(true);
      expect(result.text).toContain(field);
    }
  });

  it.each(['fromVenue', 'toVenue'])(
    'checks transfer %s before requesting a signable plan',
    async (field) => {
      await expectLocalError(
        'get_funding_artifacts',
        {
          kind: 'transfer-plan',
          fromVenue: 'hyperliquid',
          toVenue: build.venue,
          amount: '1',
          owner: 'owner-1',
          [field]: 'not-a-venue',
        },
        'Unknown venue',
      );
    },
  );
});

describe('paper orders follow the order route contract', () => {
  it.each<[string, unknown]>([
    ['marketId', ' '],
    ['outcomeId', ''],
    ['clientOrderId', 'x'.repeat(257)],
    ['size', 1.0000001],
    ['size', 1_000_000_000],
    ['expiresAt', '2099-02-30T00:00:00Z'],
    ['expiresAt', 'not-a-date'],
    ['expiresAt', '2000-01-01T00:00:00Z'],
  ])('refuses invalid %s (%p)', async (field, value) => {
    await expectLocalError('paper_place_order', { ...paper, [field]: value }, field);
  });
});

describe('MCP error text', () => {
  it.each<[string, Record<string, unknown>]>([
    ['exec_submit', submit],
    ['exec_refresh', execution],
    ['exec_orders', { venue: build.venue, kind: 'balance', owner: '0xowner' }],
  ])('%s keeps transient fields out of errors', async (name, args) => {
    const venueCredentialEnv = {
      PREDICTEFY_VENUE_CRED_POLYMARKET_API_SECRET: 'test-credential',
      PREDICTEFY_VENUE_CRED_POLYMARKET_ACCESS_TOKEN: 'test-credential-long',
    };
    rig = await connect(
      [
        apiError(
          400,
          'REFUSED',
          'test-credential-long test-credential' +
            (name === 'exec_submit' ? ' sample-signature' : ''),
          { requestId: 'req-test-credential' },
        ),
      ],
      { enableTrade: true, venueCredentialEnv },
    );
    const result = await callTool(rig.client, name, args);
    expect(result.isError).toBe(true);
    expect(result.text).toContain('REFUSED');
    expect(result.text).toContain('status: 400');
    expect(result.text).not.toMatch(/test-credential|-long|sample-signature/);
  });

  it('keeps useful diagnostics without auth headers, key material or stack frames', async () => {
    const message =
      'unavailable Authorization: Bearer sample-token x-api-key: sample-key ' +
      'privateKey=sample-wallet\n    at internalFunction (/app/internal.ts:12:3)';
    rig = await connect([apiError(400, 'BAD_REQUEST', message)]);
    const result = await callTool(rig.client, 'get_market', {
      venue: build.venue,
      marketId: 'mk-1',
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('BAD_REQUEST: unavailable');
    expect(result.text).toContain('requestId: mcp-test-request-id');
    expect(result.text).not.toMatch(/sample-|internalFunction|internal.ts/);
  });
});

describe('IDs and diagnostic fields', () => {
  it.each(['paper_get_order', 'paper_cancel_order'])(
    '%s never rewrites the order id',
    async (name) => {
      await expectLocalError(name, { orderId: ' po-1 ' }, 'orderId');
    },
  );

  it('rejects a blank outcome before fetching a quote', async () => {
    await expectLocalError(
      'exec_quote',
      { venue: build.venue, outcomeId: '  ', side: 'buy', size: 1 },
      'outcomeId',
    );
  });

  it.each([
    'failure\n    at sample-frame (/app/source.ts:12:3)',
    'failure {"x-api-key":"sample-key"}',
    'failure ?api_key=sample-key',
    'failure Bearer sample-auth',
    'failure {"privateKey":"sample-wallet"}',
    'failure Authorization: Basic sample-encoded',
  ])('sanitizes a diagnostic field: %s', async (message) => {
    rig = await connect([apiError(400, 'BAD_REQUEST', message, { requestId: 'sample-request' })]);
    const result = await callTool(rig.client, 'get_market', {
      venue: build.venue,
      marketId: 'mk-1',
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('BAD_REQUEST: failure');
    expect(result.text).toContain('requestId: sample-request');
    expect(result.text).not.toMatch(/sample-(frame|key|auth|wallet|encoded)/);
  });

  it('redacts configured signing material even on a read error', async () => {
    const evmPrivateKey = '0x' + 'ab'.repeat(32);
    rig = await connect([apiError(400, 'BAD_REQUEST', 'failure ' + evmPrivateKey.slice(2))], {
      enableTrade: true,
      evmPrivateKey,
    });
    const result = await callTool(rig.client, 'get_market', {
      venue: build.venue,
      marketId: 'mk-1',
    });
    expect(result.isError).toBe(true);
    expect(result.text).not.toContain(evmPrivateKey.slice(2));
  });
});

describe('decimal order values', () => {
  it('refuses prices above one even when rounding to a number would hide the excess', async () => {
    await expectLocalError(
      'exec_modify',
      { ...execution, order: { price: '1.000000000000000001' } },
      'price',
    );
  });

  it.each([
    ['rain', '500000000000000000'],
    ['polymarket', '0.500000'],
  ])('forwards valid %s pricing verbatim', async (venue, price) => {
    rig = await connect([ok({ executionId: 'ex-1' })], { enableTrade: true });
    const order = { price, size: '10.50' };
    const result = await callTool(rig.client, 'exec_prepare', { ...build, venue, order });
    expect(result.isError).toBe(false);
    expect(JSON.parse(rig.calls[0]!.body!)).toEqual(order);
  });
});
