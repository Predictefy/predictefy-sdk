// Default WebSocket resolver for the hosted stream helpers (watchFeedTicker, openStream).
//
// Node 20 and 22 ship undici v6 as globalThis.WebSocket, which never offers RFC 7692
// permessage-deflate, so a watchArbitrage caller downloads the full uncompressed JSON
// (about 180 MB instead of 10 to 15 MB). The optional `ws` dependency offers deflate by
// default, so on Node < 24 the SDK prefers it when installed. Node 24+ (undici v7),
// browsers, Bun, Deno and edge runtimes keep globalThis.WebSocket, including edge runtimes
// with a Node compat layer (Cloudflare Workers nodejs_compat, Vercel Edge).
//
// Bundler safety: this file has no static `ws` or `node:` import. `ws` loads only through
// process.getBuiltinModule (Node >= 20.16 / 22.3, inside the engines range), so no bundler
// pulls `ws` in. Edge runtimes that also expose getBuiltinModule are detected by name and
// never reach that load (see isNonNodeRuntime).
import type { WebSocketCtor } from './types.js';

/** The first Node major whose globalThis.WebSocket negotiates permessage-deflate. */
const NATIVE_DEFLATE_NODE_MAJOR = 24;

/** The runtime facts the resolver reads. Injectable so tests can stand in for any runtime. */
export interface WebSocketRuntime {
  /** process.versions.node on real Node; undefined in browsers, edge, Bun and Deno. */
  nodeVersion?: string;
  /** Synchronously loads the `ws` module; throws when it is not installed. */
  loadWs?: () => unknown;
  globalWebSocket?: WebSocketCtor;
}

interface NodeProcessLike {
  versions?: { node?: unknown; bun?: unknown; deno?: unknown };
  getBuiltinModule?: (id: string) => unknown;
}

/** The major version of a Node version string, or undefined when it is not one. */
export function nodeMajor(version: unknown): number | undefined {
  if (typeof version !== 'string') return undefined;
  const match = /^v?(\d+)\./.exec(version.trim());
  return match ? Number(match[1]) : undefined;
}

/** `require('ws')` returns the WebSocket class itself; accept the named and default shapes too. */
function wsConstructor(mod: unknown): WebSocketCtor | undefined {
  if (typeof mod === 'function') return mod as WebSocketCtor;
  if (mod === null || typeof mod !== 'object') return undefined;
  const { WebSocket, default: fallback } = mod as { WebSocket?: unknown; default?: unknown };
  if (typeof WebSocket === 'function') return WebSocket as WebSocketCtor;
  return typeof fallback === 'function' ? (fallback as WebSocketCtor) : undefined;
}

/** Pick the WebSocket constructor for a runtime. Callers apply options.webSocket first. */
export function resolveDefaultWebSocket(
  runtime: WebSocketRuntime = detectRuntime(),
): WebSocketCtor | undefined {
  const major = nodeMajor(runtime.nodeVersion);
  if (major !== undefined && major < NATIVE_DEFLATE_NODE_MAJOR && runtime.loadWs) {
    try {
      const ctor = wsConstructor(runtime.loadWs());
      if (ctor) return ctor;
    } catch {
      // `ws` is an optional dependency: when it is absent, fall back to the global.
    }
  }
  return runtime.globalWebSocket;
}

/** Load `ws` relative to this file, so the SDK's own optional dependency is found. */
function loadWsFrom(proc: NodeProcessLike): () => unknown {
  return () => {
    const nodeModule = proc.getBuiltinModule?.('node:module') as
      | { createRequire?: (from: string) => (id: string) => unknown }
      | undefined;
    if (!nodeModule?.createRequire) throw new Error('node:module is unavailable');
    return nodeModule.createRequire(import.meta.url)('ws');
  };
}

/** The globals the runtime probe reads. Injectable so tests can stand in for edge runtimes. */
export interface RuntimeGlobals {
  process?: NodeProcessLike;
  WebSocket?: WebSocketCtor;
  WebSocketPair?: unknown;
  EdgeRuntime?: unknown;
  Deno?: unknown;
  Bun?: unknown;
  navigator?: { userAgent?: unknown };
}

/** True on runtimes that may emulate Node (process.versions.node, getBuiltinModule) but are
 *  not Node: Cloudflare Workers (workerd), Vercel Edge, Deno and Bun. Their global
 *  WebSocket is the right choice, and a `ws` load there either fails or pulls in a Node
 *  socket stack the runtime does not support. */
export function isNonNodeRuntime(globals: RuntimeGlobals): boolean {
  const versions = globals.process?.versions;
  const userAgent = globals.navigator?.userAgent;
  return (
    typeof globals.WebSocketPair === 'function' ||
    (typeof userAgent === 'string' && userAgent.startsWith('Cloudflare-Workers')) ||
    typeof globals.EdgeRuntime === 'string' ||
    globals.Deno !== undefined ||
    globals.Bun !== undefined ||
    versions?.bun !== undefined ||
    versions?.deno !== undefined
  );
}

/** Read a runtime. Only real Node gets a `ws` loader: edge runtimes, Bun and Deno report a
 *  Node version under their Node compat layers but keep globalThis.WebSocket. */
export function detectRuntime(
  globals: RuntimeGlobals = globalThis as RuntimeGlobals,
): WebSocketRuntime {
  const proc = globals.process;
  const nodeVersion = proc?.versions?.node;
  const realNode =
    typeof nodeVersion === 'string' &&
    typeof proc?.getBuiltinModule === 'function' &&
    !isNonNodeRuntime(globals);
  return {
    nodeVersion: realNode ? nodeVersion : undefined,
    loadWs: realNode && proc ? loadWsFrom(proc) : undefined,
    globalWebSocket: globals.WebSocket,
  };
}
