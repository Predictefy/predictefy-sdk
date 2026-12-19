// remote-helpers.ts - test rig for the hosted remote MCP server: a real loopback
// listener, a recording upstream fetch fake, captured log lines, and raw JSON-RPC helpers.
import type { AddressInfo } from 'node:net';
import { REMOTE_MAX_BODY_BYTES, type RemoteConfig } from '../src/remote-env.js';
import { startRemoteHttpServer, type RunningRemoteServer } from '../src/remote-http.js';

export interface UpstreamCall {
  url: string;
  authorization: string | null;
}

export interface RemoteRig {
  url: string;
  mcpUrl: string;
  running: RunningRemoteServer;
  logs: Array<Record<string, unknown>>;
  upstream: UpstreamCall[];
  close: () => Promise<void>;
}

/** A usage snapshot body the get_usage tool accepts. */
export const USAGE_BODY = {
  success: true,
  data: {
    balance: 10,
    period: { startsAt: '2026-12-01T00:00:00.000Z', endsAt: '2027-01-01T00:00:00.000Z' },
    ledger: [],
  },
};

export type UpstreamResponder = (call: UpstreamCall) => Promise<Response> | Response;

const defaultResponder: UpstreamResponder = () =>
  new Response(JSON.stringify(USAGE_BODY), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

/** Start the hosted server on 127.0.0.1 with an ephemeral port and a fake upstream. */
export async function startRig(
  overrides: Partial<RemoteConfig> = {},
  responder: UpstreamResponder = defaultResponder,
): Promise<RemoteRig> {
  const logs: Array<Record<string, unknown>> = [];
  const upstream: UpstreamCall[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const call = {
      url: String(input),
      authorization: new Headers(init?.headers).get('authorization'),
    };
    upstream.push(call);
    return responder(call);
  };
  const config: RemoteConfig = {
    port: 0,
    host: '127.0.0.1',
    baseUrl: 'https://upstream.test',
    timeoutMs: 5_000,
    allowedOrigins: new Set<string>(),
    maxBodyBytes: REMOTE_MAX_BODY_BYTES,
    maxConcurrent: 64,
    ...overrides,
  };
  const running = await startRemoteHttpServer(config, {
    fetch: fakeFetch,
    log: (entry) => logs.push(entry),
  });
  const { port } = running.server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}`;
  return {
    url,
    mcpUrl: `${url}/mcp`,
    running,
    logs,
    upstream,
    close: () => running.close(100),
  };
}

/** Headers of a well-formed MCP POST with the given key. */
export function mcpHeaders(key: string | undefined, extra: Record<string, string> = {}) {
  return {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...(key === undefined ? {} : { authorization: `Bearer ${key}` }),
    ...extra,
  };
}

let nextId = 1;

/** The parts of a JSON-RPC response body the tests read. */
export interface RpcBody {
  result?: {
    tools?: Array<{ name: string }>;
    content?: Array<{ text?: string }>;
    isError?: boolean;
  };
  error?: { code?: number; message?: string };
}

/** POST one JSON-RPC request and return the status, headers and parsed body. */
export async function rpc(
  mcpUrl: string,
  key: string | undefined,
  method: string,
  params: Record<string, unknown> = {},
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; headers: Headers; body: RpcBody }> {
  const response = await fetch(mcpUrl, {
    method: 'POST',
    headers: mcpHeaders(key, extraHeaders),
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
  });
  const text = await response.text();
  let body: RpcBody = {};
  try {
    body = JSON.parse(text) as RpcBody;
  } catch {
    body = {};
  }
  return { status: response.status, headers: response.headers, body };
}

/** Call a tool through raw JSON-RPC and return the text content and error flag. */
export async function callRemoteTool(
  mcpUrl: string,
  key: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ status: number; text: string; isError: boolean; rpcError: unknown }> {
  const { status, body } = await rpc(mcpUrl, key, 'tools/call', { name, arguments: args });
  const content = body.result?.content ?? [];
  return {
    status,
    text: content.map((c) => c.text ?? '').join(''),
    isError: body.result?.isError === true,
    rpcError: body.error,
  };
}
