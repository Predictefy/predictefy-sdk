// remote-http.ts - the stateless Streamable HTTP front of the hosted remote MCP server
// (https://mcp.predictefy.com/mcp).
//
// Routes: POST /mcp (MCP over Streamable HTTP, JSON responses), OPTIONS /mcp (CORS preflight for
// allowlisted origins), GET /healthz and GET /health/ready (200, no auth). GET and DELETE /mcp
// answer 405, because a stateless server has no session and pushes nothing. Every other path is
// 404.
//
// Each POST builds a fresh MCP server and transport bound to that request's Bearer key, and both
// are closed when the response closes. No session map, no shared client, no cached key: two
// concurrent callers can never see each other's credential. The key is never logged.
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { redactSecret } from './guardrails.js';
import type { RemoteConfig } from './remote-env.js';
import { isJsonContentType, parseBearerToken, rpcLogFields } from './remote-request.js';
import { createRemoteMcpServer } from './remote-tools.js';
import { safeDiagnostic } from './screening-semantics.js';

export const MCP_PATH = '/mcp';
/** /health/ready is the spec name and the probe path for Cloud Run; /healthz is kept beside it
 *  for proxies that expect it. */
export const HEALTH_PATHS: ReadonlySet<string> = new Set(['/healthz', '/health/ready']);

const REALM = 'Bearer realm="predictefy-mcp"';
const CORS_ALLOW_HEADERS = 'authorization, content-type, accept, mcp-protocol-version';

/** One structured log line. Callers pass only safe fields; never the key or a request body. */
export type RemoteLogger = (entry: Record<string, unknown>) => void;

export const jsonLineLogger: RemoteLogger = (entry) => {
  process.stdout.write(`${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`);
};

export interface RemoteHttpDeps {
  /** Injectable upstream fetch (tests). */
  fetch?: typeof fetch;
  /** Structured logger (default: one JSON line per entry on stdout). */
  log?: RemoteLogger;
}

class BodyTooLargeError extends Error {}

/** Read the body up to limit bytes. A declared Content-Length over the limit fails before any
 *  byte is read; a chunked body fails as soon as it crosses the limit. */
async function readBody(req: IncomingMessage, limit: number): Promise<string> {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > limit) throw new BodyTooLargeError();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) throw new BodyTooLargeError();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function rpcError(code: number, message: string) {
  return { jsonrpc: '2.0', error: { code, message }, id: null };
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

/** The request path, or undefined when the target is not a plain origin-form path. */
function pathOf(rawUrl: string | undefined): string | undefined {
  if (rawUrl === undefined || !rawUrl.startsWith('/')) return undefined;
  try {
    return new URL(rawUrl, 'http://localhost').pathname;
  } catch {
    return undefined;
  }
}

/** Node keeps only the first Authorization header, so count the raw ones: a request with two is
 *  ambiguous and is refused rather than guessed at. */
function authorizationHeaderCount(req: IncomingMessage): number {
  let count = 0;
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    if (req.rawHeaders[i]?.toLowerCase() === 'authorization') count++;
  }
  return count;
}

/** Build the request handler. Exposed apart from the listener so tests can mount it anywhere. */
export function createRemoteRequestHandler(
  config: RemoteConfig,
  deps: RemoteHttpDeps = {},
): (req: IncomingMessage, res: ServerResponse) => void {
  const log = deps.log ?? jsonLineLogger;
  let inFlight = 0;

  async function handleMcpPost(
    req: IncomingMessage,
    res: ServerResponse,
    fields: Record<string, unknown>,
  ): Promise<void> {
    const header = req.headers.authorization;
    const apiKey = authorizationHeaderCount(req) === 1 ? parseBearerToken(header) : undefined;
    if (apiKey === undefined) {
      fields.authKind = 'none';
      // RFC 6750 section 3: no error code when no credential was sent at all.
      const challenge = header === undefined ? REALM : `${REALM}, error="invalid_token"`;
      sendJson(res, 401, rpcError(-32001, 'Unauthorized: send Authorization: Bearer <API key>'), {
        'www-authenticate': challenge,
      });
      return;
    }
    fields.authKind = 'api_key';
    if (!isJsonContentType(req.headers['content-type'])) {
      sendJson(res, 415, rpcError(-32000, 'Unsupported Media Type: use application/json'));
      return;
    }
    if (inFlight >= config.maxConcurrent) {
      sendJson(res, 503, rpcError(-32000, 'Server busy; retry shortly'), { 'retry-after': '1' });
      return;
    }
    inFlight++;
    res.once('close', () => inFlight--);

    let raw: string;
    try {
      raw = await readBody(req, config.maxBodyBytes);
    } catch (err) {
      // A client that hangs up mid-body aborts the read; that is not a server failure.
      if (res.closed || res.destroyed) return;
      if (!(err instanceof BodyTooLargeError)) throw err;
      sendJson(res, 413, rpcError(-32000, `Request body exceeds ${config.maxBodyBytes} bytes`), {
        connection: 'close',
      });
      return;
    }
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      sendJson(res, 400, rpcError(-32700, 'Parse error: body is not valid JSON'));
      return;
    }
    Object.assign(fields, rpcLogFields(body));

    const settings = {
      baseUrl: config.baseUrl,
      timeoutMs: config.timeoutMs,
      ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    };
    // The client may have hung up while the body was read; skip building a server for it.
    if (res.closed || res.destroyed) return;
    const server = createRemoteMcpServer(apiKey, settings);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    // Idempotent: runs on 'close', or at once below if the response closed during connect.
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      void transport.close();
      void server.close();
    };
    res.once('close', cleanup);
    try {
      await server.connect(transport);
      if (res.closed || res.destroyed) return;
      await transport.handleRequest(req, res, body);
    } finally {
      if (res.closed || res.destroyed) cleanup();
    }
  }

  async function route(
    req: IncomingMessage,
    res: ServerResponse,
    fields: Record<string, unknown>,
  ): Promise<void> {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    const path = pathOf(req.url);
    fields.path =
      path === undefined || path === MCP_PATH || HEALTH_PATHS.has(path) ? path : 'other';
    if (req.method === 'GET' && path !== undefined && HEALTH_PATHS.has(path)) {
      sendJson(res, 200, { status: 'ok' });
      return;
    }
    if (path !== MCP_PATH) {
      sendJson(res, 404, { error: 'not_found' });
      return;
    }
    // DNS-rebinding and CORS guard: a browser request must come from an allowlisted origin.
    const origin = req.headers.origin;
    if (origin !== undefined) {
      if (!config.allowedOrigins.has(origin)) {
        sendJson(res, 403, rpcError(-32000, 'Forbidden: origin not allowed'));
        return;
      }
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('access-control-expose-headers', 'www-authenticate');
      res.setHeader('vary', 'Origin');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-methods': 'POST, OPTIONS',
        'access-control-allow-headers': CORS_ALLOW_HEADERS,
        'access-control-max-age': '600',
      });
      res.end();
      return;
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, rpcError(-32000, 'Method not allowed: stateless server, use POST'), {
        allow: 'POST, OPTIONS',
      });
      return;
    }
    await handleMcpPost(req, res, fields);
  }

  return (req, res) => {
    const started = Date.now();
    const fields: Record<string, unknown> = {};
    const reqId = randomUUID();
    res.setHeader('x-request-id', reqId);
    res.once('close', () => {
      log({
        level: res.statusCode >= 500 ? 'error' : 'info',
        msg: 'mcp_http_request',
        reqId,
        method: req.method,
        ...fields,
        status: res.statusCode,
        durationMs: Date.now() - started,
      });
    });
    route(req, res, fields).catch((err: unknown) => {
      // Nothing here is expected to echo the caller's key; redact it anyway before it is logged.
      const error = safeDiagnostic(
        redactSecret(String(err), parseBearerToken(req.headers.authorization)),
      );
      log({ level: 'error', msg: 'mcp_http_failure', reqId, error });
      if (res.headersSent) res.destroy();
      else sendJson(res, 500, rpcError(-32603, 'Internal error'));
    });
  };
}

export interface RunningRemoteServer {
  server: Server;
  /** Stop accepting, let requests in flight finish, and force-close after graceMs. */
  close(graceMs?: number): Promise<void>;
}

/** Listen on config.host:config.port with bounded header and request timeouts. */
export async function startRemoteHttpServer(
  config: RemoteConfig,
  deps: RemoteHttpDeps = {},
): Promise<RunningRemoteServer> {
  const server = createServer(createRemoteRequestHandler(config, deps));
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  return {
    server,
    close: (graceMs = 8_000) =>
      new Promise<void>((resolve) => {
        const force = setTimeout(() => server.closeAllConnections(), graceMs);
        force.unref();
        server.close(() => {
          clearTimeout(force);
          resolve();
        });
        server.closeIdleConnections();
      }),
  };
}
