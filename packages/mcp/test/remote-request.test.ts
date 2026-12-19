// remote-request.test.ts - adversarial boundary tests for the pure parsers
// of the hosted remote server (Bearer header, JSON-RPC log fields, content type).
import { describe, it, expect } from '@jest/globals';
import { isJsonContentType, parseBearerToken, rpcLogFields } from '../src/remote-request.js';

describe('parseBearerToken', () => {
  it.each([
    ['Bearer pk_test_abcdef123456', 'pk_test_abcdef123456'],
    ['bearer pk_test_abcdef123456', 'pk_test_abcdef123456'],
    ['BEARER pk_test_abcdef123456', 'pk_test_abcdef123456'],
    ['Bearer   pk_test_abcdef123456  ', 'pk_test_abcdef123456'],
    ['Bearer abc.def-ghi~jkl+mno/pq==', 'abc.def-ghi~jkl+mno/pq=='],
  ])('accepts %j', (header, token) => {
    expect(parseBearerToken(header)).toBe(token);
  });

  it.each([
    undefined,
    null,
    42,
    {},
    ['Bearer pk_test_abcdef123456'],
    '',
    ' ',
    'Bearer',
    'Bearer ',
    'Bearer short',
    'Basic cGtfbGl2ZTpzZWNyZXQ=',
    'Token pk_test_abcdef123456',
    'pk_test_abcdef123456',
    'Bearer pk_test_abc def123456',
    'Bearer pk_test_abcdef123456 extra',
    'Bearer pk_test_<script>alert(1)',
    'Bearer pk_test_abcdef123456\r\nX-Evil: 1',
    'Bearer pk_test_abc=def123456',
    'Bearer\tpk_test_abcdef123456',
    `Bearer ${'a'.repeat(513)}`,
    'Bearer pk_test_éééééé',
  ])('rejects %j', (header) => {
    expect(parseBearerToken(header)).toBeUndefined();
  });

  it('accepts the length bounds exactly', () => {
    expect(parseBearerToken(`Bearer ${'a'.repeat(8)}`)).toBe('a'.repeat(8));
    expect(parseBearerToken(`Bearer ${'a'.repeat(512)}`)).toBe('a'.repeat(512));
    expect(parseBearerToken(`Bearer ${'a'.repeat(7)}`)).toBeUndefined();
  });
});

describe('rpcLogFields', () => {
  it('keeps the method and the tools/call tool name', () => {
    expect(rpcLogFields({ method: 'tools/list' })).toEqual({ rpcMethod: 'tools/list' });
    expect(rpcLogFields({ method: 'tools/call', params: { name: 'get_market' } })).toEqual({
      rpcMethod: 'tools/call',
      toolName: 'get_market',
    });
  });

  it('never reads tool arguments', () => {
    const fields = rpcLogFields({
      method: 'tools/call',
      params: { name: 'search_markets', arguments: { query: 'pk_test_secret' } },
    });
    expect(JSON.stringify(fields)).not.toContain('pk_test_secret');
  });

  it.each([
    [null, {}],
    [undefined, {}],
    ['tools/list', {}],
    [42, {}],
    [[], { rpcMethod: 'batch' }],
    [[{ method: 'tools/list' }], { rpcMethod: 'batch' }],
    [{}, {}],
    [{ method: 42 }, {}],
    [{ method: '' }, {}],
    [{ method: 'a'.repeat(65) }, {}],
    [{ method: 'tools/list\n{"level":"error"}' }, {}],
    [{ method: 'tools/call', params: null }, { rpcMethod: 'tools/call' }],
    [{ method: 'tools/call', params: { name: 'x y' } }, { rpcMethod: 'tools/call' }],
    [{ method: 'tools/call', params: { name: ['get_market'] } }, { rpcMethod: 'tools/call' }],
    [{ method: 'tools/list', params: { name: 'get_market' } }, { rpcMethod: 'tools/list' }],
  ])('maps the hostile body %j to %j', (body, expected) => {
    expect(rpcLogFields(body)).toEqual(expected);
  });
});

describe('isJsonContentType', () => {
  it.each(['application/json', 'Application/JSON', 'application/json; charset=utf-8'])(
    'accepts %j',
    (value) => {
      expect(isJsonContentType(value)).toBe(true);
    },
  );

  it.each([undefined, null, 1, '', 'text/plain', 'application/jsonx', 'multipart/form-data'])(
    'rejects %j',
    (value) => {
      expect(isJsonContentType(value)).toBe(false);
    },
  );
});
