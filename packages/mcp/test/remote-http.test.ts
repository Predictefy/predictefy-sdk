// remote-http.test.ts - HTTP integration tests of the hosted
// remote MCP server on a real loopback listener. Covers routing, health, Bearer auth, origin and
// CORS, body limits, the 46-tool surface through a real MCP client, and held-tool refusal.
import { describe, it, expect, afterEach } from '@jest/globals';
import { request } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { HOSTED_REMOTE_TOOLS } from '../src/remote-tools.js';
import {
  callRemoteTool,
  mcpHeaders,
  rpc,
  startRig,
  type RemoteRig,
  type RpcBody,
} from './remote-helpers.js';

const KEY = 'pk_test_remote_test_key_A';

let rig: RemoteRig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

describe('routing and health', () => {
  it.each(['/healthz', '/health/ready'])('GET %s answers 200 without auth', async (path) => {
    rig = await startRig();
    const response = await fetch(`${rig.url}${path}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok' });
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it.each(['/', '/mcp/', '/mcpx', '/admin', '/.well-known/oauth-protected-resource'])(
    'answers 404 on %s',
    async (path) => {
      rig = await startRig();
      const response = await fetch(`${rig.url}${path}`, { headers: mcpHeaders(KEY) });
      expect(response.status).toBe(404);
    },
  );

  it.each(['GET', 'DELETE', 'PUT', 'PATCH'])('answers 405 to %s /mcp', async (method) => {
    rig = await startRig();
    const response = await fetch(rig.mcpUrl, { method, headers: mcpHeaders(KEY) });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST, OPTIONS');
  });

  it('keeps the query string out of route matching', async () => {
    rig = await startRig();
    const { status, body } = await rpc(`${rig.mcpUrl}?x=1`, KEY, 'tools/list');
    expect(status).toBe(200);
    expect(body.result?.tools).toHaveLength(46);
  });
});

describe('Bearer auth', () => {
  it('answers 401 with a bare Bearer challenge when Authorization is missing', async () => {
    rig = await startRig();
    const { status, headers, body } = await rpc(rig.mcpUrl, undefined, 'tools/list');
    expect(status).toBe(401);
    expect(headers.get('www-authenticate')).toBe('Bearer realm="predictefy-mcp"');
    expect(body.error?.code).toBe(-32001);
    expect(rig.upstream).toHaveLength(0);
  });

  it.each([
    'Basic cGtfbGl2ZTpzZWNyZXQ=',
    'Bearer',
    'Bearer short',
    'Bearer pk live with spaces',
    'pk_test_remote_test_key_A',
  ])('answers 401 invalid_token for the malformed header %j', async (authorization) => {
    rig = await startRig();
    const response = await fetch(rig.mcpUrl, {
      method: 'POST',
      headers: { ...mcpHeaders(undefined), authorization },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe(
      'Bearer realm="predictefy-mcp", error="invalid_token"',
    );
  });

  it('refuses two Authorization headers instead of picking one', async () => {
    rig = await startRig();
    const status = await new Promise<number>((resolve, reject) => {
      const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
      const req = request(rig!.mcpUrl, { method: 'POST' }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.setHeader('content-type', 'application/json');
      req.setHeader('accept', 'application/json, text/event-stream');
      req.setHeader('authorization', [`Bearer ${KEY}`, 'Bearer pk_test_other_key_B']);
      req.end(body);
    });
    expect(status).toBe(401);
  });

  it('accepts a well-formed key and returns the 46 tools', async () => {
    rig = await startRig();
    const { status, body } = await rpc(rig.mcpUrl, KEY, 'tools/list');
    expect(status).toBe(200);
    expect(body.result?.tools?.map((t) => t.name).sort()).toEqual(HOSTED_REMOTE_TOOLS);
  });
});

describe('origin and CORS', () => {
  it('refuses a browser Origin that is not allowlisted, before auth', async () => {
    rig = await startRig();
    const { status } = await rpc(
      rig.mcpUrl,
      KEY,
      'tools/list',
      {},
      { origin: 'https://evil.test' },
    );
    expect(status).toBe(403);
  });

  it('serves an allowlisted Origin with CORS headers', async () => {
    rig = await startRig({ allowedOrigins: new Set(['https://claude.ai']) });
    const { status, headers } = await rpc(
      rig.mcpUrl,
      KEY,
      'tools/list',
      {},
      {
        origin: 'https://claude.ai',
      },
    );
    expect(status).toBe(200);
    expect(headers.get('access-control-allow-origin')).toBe('https://claude.ai');
    expect(headers.get('vary')).toBe('Origin');
  });

  it('answers an allowlisted preflight with 204 and the allowed methods and headers', async () => {
    rig = await startRig({ allowedOrigins: new Set(['https://claude.ai']) });
    const response = await fetch(rig.mcpUrl, {
      method: 'OPTIONS',
      headers: { origin: 'https://claude.ai', 'access-control-request-method': 'POST' },
    });
    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-methods')).toBe('POST, OPTIONS');
    expect(response.headers.get('access-control-allow-headers')).toContain('authorization');
  });

  it('refuses a preflight from an origin that is not allowlisted', async () => {
    rig = await startRig({ allowedOrigins: new Set(['https://claude.ai']) });
    const response = await fetch(rig.mcpUrl, {
      method: 'OPTIONS',
      headers: { origin: 'https://claude.ai.evil.test' },
    });
    expect(response.status).toBe(403);
  });
});

describe('request body bounds', () => {
  it('answers 415 to a non-JSON content type', async () => {
    rig = await startRig();
    const response = await fetch(rig.mcpUrl, {
      method: 'POST',
      headers: mcpHeaders(KEY, { 'content-type': 'text/plain' }),
      body: '{}',
    });
    expect(response.status).toBe(415);
  });

  it('answers 413 to a declared Content-Length over 64 KiB', async () => {
    rig = await startRig();
    const filler = 'x'.repeat(70 * 1024);
    const response = await fetch(rig.mcpUrl, {
      method: 'POST',
      headers: mcpHeaders(KEY),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { filler } }),
    });
    expect(response.status).toBe(413);
    expect(rig.upstream).toHaveLength(0);
  });

  it('answers 413 to a chunked body that grows past the limit', async () => {
    rig = await startRig({ maxBodyBytes: 1024 });
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(rig!.mcpUrl, { method: 'POST', headers: mcpHeaders(KEY) }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.write('{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"filler":"');
      req.write('x'.repeat(2048));
      req.end('"}}');
    });
    expect(status).toBe(413);
  });

  it('answers 400 with a JSON-RPC parse error to malformed JSON', async () => {
    rig = await startRig();
    const response = await fetch(rig.mcpUrl, {
      method: 'POST',
      headers: mcpHeaders(KEY),
      body: '{"jsonrpc":',
    });
    expect(response.status).toBe(400);
    expect(((await response.json()) as RpcBody).error?.code).toBe(-32700);
  });
});

describe('client disconnect', () => {
  it('builds no server and calls no upstream when the client hangs up mid-body', async () => {
    rig = await startRig();
    const { connect } = await import('node:net');
    const url = new URL(rig.mcpUrl);
    const socket = connect(Number(url.port), url.hostname);
    await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
    socket.write(
      `POST /mcp HTTP/1.1\r\nHost: ${url.host}\r\nAuthorization: Bearer ${KEY}\r\n` +
        'Content-Type: application/json\r\nContent-Length: 200\r\n\r\n{"jsonrpc":"2.0",',
    );
    socket.destroy();
    for (let i = 0; i < 50 && !rig.logs.some((l) => l.msg === 'mcp_http_request'); i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(rig.logs.some((l) => l.msg === 'mcp_http_request')).toBe(true);
    expect(rig.logs.some((l) => l.msg === 'mcp_http_failure')).toBe(false);
    expect(rig.upstream).toHaveLength(0);
    const ok = await fetch(rig.mcpUrl, {
      method: 'POST',
      headers: mcpHeaders(KEY),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(ok.status).toBe(200);
  });
});

describe('MCP over Streamable HTTP', () => {
  it('serves a real SDK client: initialize, tools/list (46), and a tool call', async () => {
    rig = await startRig();
    const client = new Client({ name: 'remote-http-test', version: '0.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(rig.mcpUrl), {
      requestInit: { headers: { authorization: `Bearer ${KEY}` } },
    });
    await client.connect(transport);
    try {
      expect(transport.sessionId).toBeUndefined();
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name).sort()).toEqual(HOSTED_REMOTE_TOOLS);
      const result = await client.callTool({ name: 'get_usage', arguments: {} });
      expect(result.isError).not.toBe(true);
      expect(rig.upstream).toHaveLength(1);
      expect(rig.upstream[0]!.url).toMatch(/^https:\/\/upstream\.test\/v1\/usage/);
      expect(rig.upstream[0]!.authorization).toBe(`Bearer ${KEY}`);
    } finally {
      await client.close();
    }
  });

  it.each(['run_sql', 'get_funding', 'exec_submit', 'paper_place_order', 'manage_webhook'])(
    'refuses %s cleanly and never calls upstream',
    async (name) => {
      rig = await startRig();
      const { status, isError, rpcError, text } = await callRemoteTool(rig.mcpUrl, KEY, name, {});
      expect(status).toBe(200);
      // The SDK answers an unknown tool with a JSON-RPC error or an isError result.
      expect(isError || rpcError !== undefined).toBe(true);
      expect(JSON.stringify(rpcError ?? text)).toMatch(new RegExp(`${name}.*not found`, 'i'));
      expect(rig.upstream).toHaveLength(0);
    },
  );

  it('surfaces an upstream 401 as a tool error without echoing the key', async () => {
    rig = await startRig({}, () =>
      Response.json(
        { success: false, error: { code: 'UNAUTHORIZED', message: `bad key ${KEY}` } },
        { status: 401 },
      ),
    );
    const { isError, text } = await callRemoteTool(rig.mcpUrl, KEY, 'get_usage');
    expect(isError).toBe(true);
    expect(text).toContain('UNAUTHORIZED');
    expect(text).not.toContain(KEY);
  });
});
