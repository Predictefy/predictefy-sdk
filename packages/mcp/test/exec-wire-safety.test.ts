// exec-wire-safety.test.ts: values that must be refused before a credential-carrying request.
// Covers alternate spellings of the cloud-metadata address, text that is not valid Unicode, and
// idempotency keys an HTTP header cannot carry.
import { describe, expect, it } from '@jest/globals';
import { createHttpExecClient, validateExecBaseUrl } from '../src/exec-client.js';
import { callTool, connect, fakeFetch, ok } from './helpers.js';

const BASE = 'http://exec.internal:8080';
const LONE_SURROGATES = ['a\ud800', '\udc00a', 'a\ud800b'];
const HEADER_UNSAFE_KEYS = ['\u65e5\u672c', 'a\nb', 'a\rb', 'a\0b', 'a\x01b', 'a\x7fb', 'a\ud800'];

function clientWithSpy() {
  const { fn, calls } = fakeFetch(ok({ executionId: 'exec-1' }));
  return { client: createHttpExecClient({ baseUrl: BASE, apiKey: 'pk_test', fetch: fn }), calls };
}

const refusal = (field: string) => ({
  name: 'ExecHttpError',
  code: 'EXEC_INVALID_REQUEST',
  status: 0,
  retryable: false,
  message: expect.stringContaining(field),
});

describe('MCP_EXEC_BASE_URL: every spelling of the metadata endpoint is refused', () => {
  it.each([
    '[::ffff:169.254.169.254]', // IPv4-mapped (already refused, kept as a guard)
    '[::169.254.169.254]', // IPv4-compatible
    '[::ffff:0:169.254.169.254]', // IPv4-translated
    '[64:ff9b::169.254.169.254]', // NAT64
    '[64:ff9b:1::169.254.169.254]', // local-use NAT64
    '[2002:a9fe:a9fe::]', // 6to4
    'metadata.goog',
    'METADATA.GOOG.',
    'x.metadata.goog',
    'x.metadata.google.internal',
    'metadata.google.internal..',
  ])('refuses %s', (host) => {
    expect(() => validateExecBaseUrl(`http://${host}/`)).toThrow(/link-local \/ cloud-metadata/);
  });

  it.each([
    '[::1]',
    '[fd12:3456::1]',
    '[::ffff:10.0.0.5]',
    '[64:ff9b::10.0.0.5]',
    '[2002:a00:5::]',
    '[2001:db8::a9fe:a9fe]',
    'exec.internal',
    'metadata.goog.example.com',
    'notmetadata.goog',
  ])('still accepts %s', (host) => {
    const url = `http://${host}:8080`;
    expect(validateExecBaseUrl(url)).toBe(url);
  });
});

describe('exec client: text that is not valid Unicode never reaches the wire', () => {
  it.each(LONE_SURROGATES)('refuses %j as a venue, executionId or cursor', async (text) => {
    const { client, calls } = clientWithSpy();
    const order = { venue: 'kalshi', executionId: text, idempotencyKey: 'k', body: {} };
    await expect(client.getOrder(order)).rejects.toMatchObject(refusal('executionId'));
    await expect(client.cancel(order)).rejects.toMatchObject(refusal('executionId'));
    await expect(client.submit({ ...order, body: { executionId: text } })).rejects.toMatchObject(
      refusal('executionId'),
    );
    await expect(client.listTrades({ venue: text })).rejects.toMatchObject(refusal('venue'));
    // URLSearchParams would rewrite the cursor to U+FFFD and send a different one.
    await expect(client.listOrders({ venue: 'kalshi', cursor: text })).rejects.toMatchObject(
      refusal('cursor'),
    );
    expect(calls).toHaveLength(0);
  });

  it('still sends a paired surrogate', async () => {
    const { client, calls } = clientWithSpy();
    await client.getOrder({ venue: 'kalshi', executionId: 'a\u{1f600}' });
    expect(calls[0]!.url).toBe(`${BASE}/v1/exec/kalshi/orders/a%F0%9F%98%80`);
  });
});

describe('idempotency keys an HTTP header cannot carry', () => {
  // fetch throws on these, which used to read as a retryable network failure.
  it.each(HEADER_UNSAFE_KEYS)('exec client refuses %j on every keyed POST', async (key) => {
    const { client, calls } = clientWithSpy();
    const call = { venue: 'kalshi', idempotencyKey: key, body: { executionId: 'exec-1' } };
    const order = { ...call, executionId: 'exec-1' };
    for (const send of [
      () => client.build(call),
      () => client.submit(call),
      () => client.cancel(order),
      () => client.modify(order),
      () => client.refresh(order),
    ]) {
      await expect(send()).rejects.toMatchObject(refusal('idempotencyKey'));
    }
    expect(calls).toHaveLength(0);
  });

  it('exec client still sends a Latin-1 key', async () => {
    const { client, calls } = clientWithSpy();
    await client.build({ venue: 'kalshi', idempotencyKey: 'cl\u00e9-1', body: {} });
    expect(calls[0]!.headers['idempotency-key']).toBe('cl\u00e9-1');
  });

  it.each(HEADER_UNSAFE_KEYS)('paper_place_order refuses %j', async (idempotencyKey) => {
    const rig = await connect([ok({ orderId: 'p-1' })]);
    try {
      const result = await callTool(rig.client, 'paper_place_order', {
        venue: 'kalshi',
        marketId: 'm-1',
        outcomeId: 'o-1',
        side: 'buy',
        price: 0.5,
        size: 1,
        idempotencyKey,
      });
      expect(result.isError).toBe(true);
      expect(result.text).toContain('idempotencyKey');
      expect(rig.calls).toHaveLength(0);
    } finally {
      await rig.close();
    }
  });
});
