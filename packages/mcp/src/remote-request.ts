// remote-request.ts - pure boundary parsers for the hosted remote MCP server.
// No I/O here: the HTTP module calls these, and tests drive them with hostile input directly.

/** RFC 6750 b64token: the only characters a Bearer credential may hold. */
const B64TOKEN = /^[A-Za-z0-9\-._~+/]+=*$/;
/** Bounds on a credential. Shorter is junk; longer is abuse, not an API key. */
const MIN_TOKEN_LENGTH = 8;
const MAX_TOKEN_LENGTH = 512;

/** Read the API key from an Authorization header value. Returns undefined for a missing header,
 *  a non-Bearer scheme, or a token outside the RFC 6750 alphabet or the
 *  length bounds. The scheme match is case-insensitive, as RFC 7235 requires. */
export function parseBearerToken(header: unknown): string | undefined {
  if (typeof header !== 'string') return undefined;
  const match = /^Bearer +(\S+) *$/i.exec(header);
  const token = match?.[1];
  if (token === undefined) return undefined;
  if (token.length < MIN_TOKEN_LENGTH || token.length > MAX_TOKEN_LENGTH) return undefined;
  return B64TOKEN.test(token) ? token : undefined;
}

/** Safe log fields from a parsed JSON-RPC body: the method and, for tools/call, the tool name.
 *  Only short identifier-like strings are kept, so a hostile body cannot inject log content.
 *  Arguments are never read, because they can carry caller data. */
export interface RpcLogFields {
  rpcMethod?: string;
  toolName?: string;
}

const IDENTIFIER = /^[A-Za-z0-9_./-]{1,64}$/;

function safeIdentifier(value: unknown): string | undefined {
  return typeof value === 'string' && IDENTIFIER.test(value) ? value : undefined;
}

export function rpcLogFields(body: unknown): RpcLogFields {
  if (Array.isArray(body)) return { rpcMethod: 'batch' };
  if (typeof body !== 'object' || body === null) return {};
  const message = body as { method?: unknown; params?: unknown };
  const rpcMethod = safeIdentifier(message.method);
  const fields: RpcLogFields = rpcMethod === undefined ? {} : { rpcMethod };
  if (rpcMethod === 'tools/call' && typeof message.params === 'object' && message.params !== null) {
    const toolName = safeIdentifier((message.params as { name?: unknown }).name);
    if (toolName !== undefined) fields.toolName = toolName;
  }
  return fields;
}

/** True when the Content-Type header names JSON (parameters such as charset are allowed). */
export function isJsonContentType(header: unknown): boolean {
  if (typeof header !== 'string') return false;
  return header.split(';')[0]?.trim().toLowerCase() === 'application/json';
}
