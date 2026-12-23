import { connect as connectH2, type ClientHttp2Session } from 'node:http2';
import { Agent, request as httpsRequest } from 'node:https';
import { connect as connectTls, type TLSSocket } from 'node:tls';
import { isIP } from 'node:net';
import { validateHeaderName, validateHeaderValue } from 'node:http';
import type { Duplex, Readable } from 'node:stream';

export interface VenueRequest {
  origin: string;
  path: string;
  method: 'GET' | 'POST' | 'DELETE' | 'PUT' | 'PATCH';
  headers?: Record<string, string>;
  body?: string | Buffer;
}
export interface VenueResponse {
  status: number;
  body: Buffer;
}
export interface VenueTransport {
  warmup(origin: string): Promise<void>;
  request(req: VenueRequest): Promise<VenueResponse & { reused?: boolean }>;
  close(): void;
}
export interface PoolOptions {
  allowedOrigins: readonly string[];
  transport?: VenueTransport;
  maxSockets?: number;
  keepAliveMsecs?: number;
  timeoutMs?: number;
}

function originOf(raw: string) {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw Error('Invalid venue origin');
  }
  if (
    typeof raw !== 'string' ||
    url.protocol !== 'https:' ||
    (raw !== url.origin && raw !== url.origin + '/')
  )
    throw Error('Invalid venue origin');
  return url.origin;
}

function normalize(input: VenueRequest, origin: string): VenueRequest {
  const { method, path, body } = input;
  if (
    !['GET', 'POST', 'DELETE', 'PUT', 'PATCH'].includes(method) ||
    typeof path !== 'string' ||
    !path.startsWith('/') ||
    path.startsWith('//') ||
    /[^!-~]|[\\#]/u.test(path) ||
    (body !== undefined && typeof body !== 'string' && !Buffer.isBuffer(body))
  )
    throw Error('Invalid venue request');
  const headers: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(input.headers ?? {})) {
    const name = key.toLowerCase();
    if (
      ['host', 'connection', 'upgrade', 'transfer-encoding', 'content-length'].includes(name) ||
      typeof value !== 'string' ||
      Object.hasOwn(headers, name)
    )
      throw Error('Invalid venue header');
    validateHeaderName(name);
    validateHeaderValue(name, value);
    headers[name] = value;
  }
  // Node HTTP/1.1 does not frame DELETE bodies automatically. Derive the
  // length here so callers cannot override it for a signed cancellation.
  if (method === 'DELETE' && body !== undefined)
    headers['content-length'] = String(Buffer.byteLength(body));
  return { method, origin, path, headers, body };
}

export class WarmVenuePool {
  private readonly allowed: Set<string>;
  private readonly transport: VenueTransport;
  private readonly warmed = new Set<string>();
  private readonly counters = { requests: 0, reusedConnections: 0, errors: 0, lastLatencyUs: 0 };
  private closed = false;

  constructor(options: PoolOptions) {
    const { allowedOrigins, maxSockets = 8, keepAliveMsecs = 1000, timeoutMs = 10000 } = options;
    if (
      !Array.isArray(allowedOrigins) ||
      !allowedOrigins.length ||
      ![maxSockets, keepAliveMsecs, timeoutMs].every(
        (n) => Number.isSafeInteger(n) && n > 0 && n <= 2147483647,
      )
    )
      throw Error('Invalid pool options');
    this.allowed = new Set(Array.from(allowedOrigins, originOf));
    this.transport = options.transport ?? new NodeTransport(maxSockets, keepAliveMsecs, timeoutMs);
  }

  get telemetry() {
    return { ...this.counters, warmedOrigins: [...this.warmed] };
  }

  private check(raw: string) {
    const origin = originOf(raw);
    if (this.closed || !this.allowed.has(origin)) throw Error('Venue unavailable');
    return origin;
  }

  async warmup(raw: string) {
    try {
      const origin = this.check(raw);
      await this.transport.warmup(origin);
      if (!this.closed) this.warmed.add(origin);
    } catch {
      this.counters.errors++;
      throw Error('Venue warmup failed');
    }
  }

  async request(input: VenueRequest): Promise<VenueResponse> {
    const start = process.hrtime.bigint();
    this.counters.requests++;
    try {
      const origin = this.check(input.origin);
      const req = normalize(input, origin);
      const { status, body, reused } = await this.transport.request(req);
      if (
        !Number.isInteger(status) ||
        status < 200 ||
        status >= 600 ||
        (status >= 300 && status < 400) ||
        !Buffer.isBuffer(body)
      )
        throw Error('Invalid venue response');
      if (reused) this.counters.reusedConnections++;
      if (!this.closed) this.warmed.add(origin);
      return { status, body };
    } catch {
      this.counters.errors++;
      throw Error('Venue request failed');
    } finally {
      this.counters.lastLatencyUs = Number((process.hrtime.bigint() - start) / 1000n);
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.warmed.clear();
    this.transport.close();
  }
}

function collect(
  stream: Readable,
  status: number,
  resolve: (r: VenueResponse) => void,
  reject: (err: Error) => void,
) {
  const chunks: Buffer[] = [];
  let size = 0;
  stream.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > 8 * 1024 * 1024) stream.destroy(Error('Venue response too large'));
    else chunks.push(chunk);
  });
  stream.once('error', reject);
  stream.once('end', () => resolve({ status, body: Buffer.concat(chunks) }));
  stream.once('close', () => {
    if (!stream.readableEnded) reject(Error('Incomplete venue response'));
  });
}

type Connection = { agent: Agent; socket?: TLSSocket } | { session: ClientHttp2Session };

// Standalone installs resolve an @types/node (22.7.5, through ethers) whose Agent
// type omits createConnection, so declare the one method the pool wraps.
type ConnectingAgent = {
  createConnection(
    options: object,
    cb?: (err: Error | null, socket: Duplex) => void,
  ): Duplex | null | undefined;
};

function hasCreateConnection(agent: object): agent is ConnectingAgent {
  return 'createConnection' in agent && typeof agent.createConnection === 'function';
}

class NodeTransport implements VenueTransport {
  private readonly connections = new Map<string, Connection>();
  private readonly opening = new Map<string, Promise<Connection>>();
  private readonly sockets = new Set<TLSSocket>();
  private readonly active = new Set<ReturnType<typeof httpsRequest>>();
  private closed = false;
  constructor(
    private maxSockets: number,
    private keepAliveMsecs: number,
    private timeoutMs: number,
  ) {}

  private open(origin: string): Promise<Connection> {
    const pending = this.opening.get(origin);
    if (pending) return pending;
    const connection = new Promise<Connection>((resolve, reject) => {
      const url = new URL(origin);
      const host = url.hostname.replace(/^\[|\]$/g, '');
      const socket = connectTls({
        host,
        port: Number(url.port || 443),
        servername: isIP(host) ? undefined : host,
        rejectUnauthorized: true,
        ALPNProtocols: ['h2', 'http/1.1'],
      });
      this.sockets.add(socket);
      socket.setTimeout(this.timeoutMs, () => socket.destroy());
      socket.on('error', reject);
      socket.once('close', () => {
        this.sockets.delete(socket);
        reject(Error('Connection closed'));
      });
      socket.once('secureConnect', () => {
        if (this.closed) {
          socket.destroy();
          return;
        }
        socket.setTimeout(0);
        socket.setKeepAlive(true, this.keepAliveMsecs);
        if (socket.alpnProtocol === 'h2') {
          const session = connectH2(origin, { createConnection: () => socket });
          session.on('error', () => session.destroy());
          session.once('goaway', () => session.close());
          const conn = { session };
          session.once('close', () => {
            if (this.connections.get(origin) === conn) this.connections.delete(origin);
          });
          resolve(conn);
        } else {
          const agent = new Agent({
            keepAlive: true,
            maxSockets: this.maxSockets,
            keepAliveMsecs: this.keepAliveMsecs,
            rejectUnauthorized: true,
          });
          const conn: Extract<Connection, { agent: Agent }> = { agent, socket };
          // Give the agent the negotiated socket for its first request, without a probe HTTP call.
          const hooked: object = agent;
          if (!hasCreateConnection(hooked)) {
            // The close handler rejects the open, so an unhookable agent fails closed.
            socket.destroy();
            return;
          }
          const create = hooked.createConnection.bind(hooked);
          hooked.createConnection = (options, cb) => {
            const first = conn.socket;
            delete conn.socket;
            return first && !first.destroyed ? first : create(options, cb);
          };
          resolve(conn);
        }
      });
    })
      .then((conn) => {
        if (this.closed) {
          // close() ran before this connection entered the pool.
          if ('session' in conn) conn.session.destroy();
          else {
            conn.agent.destroy();
            conn.socket?.destroy();
          }
          throw Error('Pool closed');
        }
        this.connections.set(origin, conn);
        return conn;
      })
      .finally(() => this.opening.delete(origin));
    this.opening.set(origin, connection);
    return connection;
  }

  private current(origin: string) {
    const conn = this.connections.get(origin);
    if (!conn) return;
    if ('session' in conn) {
      if (!conn.session.closed && !conn.session.destroyed) return conn;
    } else {
      if (!conn.socket?.destroyed) return conn;
      conn.agent.destroy();
    }
    this.connections.delete(origin);
    return;
  }

  async warmup(origin: string) {
    const conn = this.current(origin);
    if (conn) {
      if (
        'session' in conn ||
        conn.socket ||
        Object.values(conn.agent.freeSockets).some((list) => list?.length)
      )
        return;
      if (Object.values(conn.agent.sockets).some((list) => list?.length)) return;
      conn.agent.destroy();
      this.connections.delete(origin);
    }
    await this.open(origin);
  }

  async request(req: VenueRequest) {
    const { method, origin, path, headers, body } = req;
    const warm = this.current(origin);
    const conn = warm ?? (await this.open(origin));
    if (this.closed) throw Error('Pool closed');
    let reused = !!warm;
    const result = await new Promise<VenueResponse>((resolve, reject) => {
      if ('session' in conn) {
        const stream = conn.session.request(
          { ...headers, ':path': path, ':method': method },
          { endStream: false },
        );
        stream.setTimeout(this.timeoutMs, () => stream.destroy(Error('Venue timeout')));
        stream.on('error', reject);
        stream.once('close', () => reject(Error('Stream closed')));
        stream.once('response', (h) => collect(stream, Number(h[':status']), resolve, reject));
        stream.end(body);
      } else {
        const first = conn.socket;
        const request = httpsRequest(
          origin,
          { method, path, headers, agent: conn.agent },
          (res) => {
            reused = request.reusedSocket || (!!warm && !!first && request.socket === first);
            collect(res, res.statusCode ?? 0, resolve, reject);
          },
        );
        this.active.add(request);
        request.once('close', () => this.active.delete(request));
        request.once('error', reject);
        request.setTimeout(this.timeoutMs, () => request.destroy(Error('Venue timeout')));
        request.end(body);
      }
    });
    return { ...result, reused };
  }

  close() {
    this.closed = true;
    for (const req of this.active) req.destroy(Error('Pool closed'));
    for (const conn of this.connections.values()) {
      if ('session' in conn) conn.session.destroy();
      else conn.agent.destroy();
    }
    for (const socket of this.sockets) socket.destroy();
    this.connections.clear();
  }
}
