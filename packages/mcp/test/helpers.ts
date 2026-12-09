// helpers.ts — test rig for the MCP server: an injected fetch fake (zero network,
// same pattern as packages/sdk/test/helpers.ts) plus a real MCP client wired to
// the server over the SDK's linked in-memory transport pair.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer, type PredictefyMcpOptions } from '../src/server.js';

export interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
  /** The AbortSignal the server attached (tool-call timeout propagation). */
  signal: AbortSignal | null | undefined;
}

/** Build a JSON Response (global since Node 18). */
export function jsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'content-type': 'application/json', ...init.headers },
  });
}

/** A success envelope Response: { success: true, data, ...extra }. */
export function ok(data: unknown, extra: Record<string, unknown> = {}): Response {
  return jsonResponse({ success: true, data, ...extra });
}

/** Build the server's always-quotable error envelope. */
export function apiError(
  status: number,
  code: string,
  message: string,
  opts: { retryable?: boolean; requestId?: string; exchange?: string } = {},
): Response {
  return jsonResponse(
    {
      success: false,
      error: {
        code,
        message,
        retryable: opts.retryable ?? false,
        requestId: opts.requestId ?? 'mcp-test-request-id',
        ...(opts.exchange === undefined ? {} : { exchange: opts.exchange }),
      },
    },
    { status },
  );
}

/** A fetch fake that shifts queued responses (or throws queued Errors) and records calls.
 *  Queue a literal 'hang' to simulate an upstream that never answers. */
export function fakeFetch(...queue: Array<Response | Error | 'hang'>): {
  fn: typeof fetch;
  calls: FetchCall[];
} {
  const calls: FetchCall[] = [];
  const fn: typeof fetch = async (input, init) => {
    calls.push({
      url: String(input),
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === 'string' ? init.body : undefined,
      signal: init?.signal,
    });
    const next = queue.shift();
    if (!next) throw new Error('fakeFetch: no queued response');
    if (next === 'hang') return new Promise<Response>(() => {}); // never settles
    if (next instanceof Error) throw next;
    return next;
  };
  return { fn, calls };
}

interface RedirectRequests {
  originHits: number;
  originAuthorization: string | undefined;
  targetHits: number;
  targetAuthorizationHits: number;
}

/** Run a check against a loopback origin that responds with a cross-origin 302. */
export async function withRedirectServers(
  check: (baseUrl: string, requests: RedirectRequests) => Promise<void>,
): Promise<void> {
  const requests: RedirectRequests = {
    originHits: 0,
    originAuthorization: undefined,
    targetHits: 0,
    targetAuthorizationHits: 0,
  };
  const target = createServer((request, response) => {
    requests.targetHits++;
    if (request.headers.authorization !== undefined) requests.targetAuthorizationHits++;
    response.setHeader('content-type', 'application/json');
    response.end('{"success":true,"data":{}}');
  });
  const origin = createServer((request, response) => {
    requests.originHits++;
    requests.originAuthorization = request.headers.authorization;
    response.writeHead(302, { location: `${loopbackUrl(target)}/redirect-target` });
    response.end();
  });
  try {
    await once(target.listen(0, '127.0.0.1'), 'listening');
    await once(origin.listen(0, '127.0.0.1'), 'listening');
    await check(loopbackUrl(origin), requests);
  } finally {
    await Promise.all([closeHttpServer(origin), closeHttpServer(target)]);
  }
}

function loopbackUrl(server: Server): string {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a loopback TCP address');
  return `http://127.0.0.1:${address.port}`;
}

async function closeHttpServer(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeAllConnections();
  });
}

/** Parse a recorded call's URL into path + params for assertions. */
export function parseUrl(url: string): { origin: string; path: string; params: URLSearchParams } {
  const u = new URL(url);
  return { origin: u.origin, path: u.pathname, params: u.searchParams };
}

export interface Rig {
  client: Client;
  calls: FetchCall[];
  close: () => Promise<void>;
}

/** Boot the server with a fake fetch and connect a real MCP client to it in-memory. */
export async function connect(
  queue: Array<Response | Error | 'hang'> = [],
  options: PredictefyMcpOptions = {},
): Promise<Rig> {
  const { fn, calls } = fakeFetch(...queue);
  const server = createMcpServer({ apiKey: 'pk_test_mcp', fetch: fn, ...options });
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    calls,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

/** Call a tool and return { text, isError, json } (json parsed when possible). */
export async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ text: string; isError: boolean; json: unknown }> {
  const result = (await client.callTool({ name, arguments: args })) as {
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
  };
  const text = result.content?.map((c) => c.text ?? '').join('') ?? '';
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { text, isError: result.isError === true, json };
}
