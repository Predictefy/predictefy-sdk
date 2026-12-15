// Default WebSocket resolver: Node < 24 prefers the optional `ws` package (it offers
// permessage-deflate, which Node 20/22's undici v6 global omits); Node 24+, browsers and
// edge keep globalThis.WebSocket; options.webSocket always wins. The resolver tests run
// on injected runtimes, so they hold on any Node the CI matrix uses.
import { createRequire } from 'node:module';
import { describe, it, expect, afterEach } from '@jest/globals';
import { Predictefy } from '../src/client.js';
import {
  detectRuntime,
  isNonNodeRuntime,
  nodeMajor,
  resolveDefaultWebSocket,
  type RuntimeGlobals,
} from '../src/default-websocket.js';
import type { SdkWebSocket, WebSocketCtor } from '../src/types.js';

const require = createRequire(import.meta.url);

/** Minimal socket fake that records which constructor the client picked. */
function fakeCtor(tag: string, log: string[]): WebSocketCtor {
  return class {
    readyState = 0;
    constructor(readonly url: string) {
      log.push(tag);
    }
    send(): void {}
    close(): void {}
    addEventListener(): void {}
  } as unknown as WebSocketCtor;
}

const GLOBAL = fakeCtor('global', []);
const WS = fakeCtor('ws', []);

describe('nodeMajor', () => {
  it('parses Node version strings and rejects everything else', () => {
    expect(nodeMajor('22.12.0')).toBe(22);
    expect(nodeMajor('v24.1.0')).toBe(24);
    expect(nodeMajor(' 20.19.0 ')).toBe(20);
    for (const bad of [undefined, null, '', ' ', 'abc', '22', '.22.0', 22, NaN, Infinity, {}, []]) {
      expect(nodeMajor(bad)).toBeUndefined();
    }
  });

  it('keeps an absurdly large major numeric, so it never selects ws', () => {
    const major = nodeMajor('999999999999999999999.0.0');
    expect(major).toBeGreaterThan(24);
    expect(
      resolveDefaultWebSocket({ nodeVersion: '999999999999999999999.0.0', loadWs: () => WS }),
    ).toBeUndefined();
  });
});

describe('resolveDefaultWebSocket', () => {
  it.each(['20.19.0', '22.12.0', '23.11.0'])('Node %s selects ws when it is installed', (v) => {
    expect(
      resolveDefaultWebSocket({ nodeVersion: v, loadWs: () => WS, globalWebSocket: GLOBAL }),
    ).toBe(WS);
  });

  it('accepts the named and default export shapes of ws', () => {
    const runtime = { nodeVersion: '22.12.0', globalWebSocket: GLOBAL };
    expect(resolveDefaultWebSocket({ ...runtime, loadWs: () => ({ WebSocket: WS }) })).toBe(WS);
    expect(resolveDefaultWebSocket({ ...runtime, loadWs: () => ({ default: WS }) })).toBe(WS);
  });

  it('falls back to globalThis.WebSocket on Node 22 when ws is absent or malformed', () => {
    const missing = () => {
      throw Object.assign(new Error("Cannot find module 'ws'"), { code: 'MODULE_NOT_FOUND' });
    };
    for (const loadWs of [missing, () => null, () => 42, () => ({}), () => ({ WebSocket: 'x' })]) {
      expect(
        resolveDefaultWebSocket({ nodeVersion: '22.12.0', loadWs, globalWebSocket: GLOBAL }),
      ).toBe(GLOBAL);
    }
  });

  it.each(['24.0.0', '25.2.1'])('Node %s keeps globalThis.WebSocket and never loads ws', (v) => {
    let loads = 0;
    const loadWs = () => {
      loads += 1;
      return WS;
    };
    expect(resolveDefaultWebSocket({ nodeVersion: v, loadWs, globalWebSocket: GLOBAL })).toBe(
      GLOBAL,
    );
    expect(loads).toBe(0);
  });

  it('browser and edge runtimes (no Node version) keep globalThis.WebSocket and never load ws', () => {
    let loads = 0;
    const loadWs = () => {
      loads += 1;
      return WS;
    };
    expect(resolveDefaultWebSocket({ loadWs, globalWebSocket: GLOBAL })).toBe(GLOBAL);
    expect(resolveDefaultWebSocket({ nodeVersion: 'not-a-version', globalWebSocket: GLOBAL })).toBe(
      GLOBAL,
    );
    expect(loads).toBe(0);
  });

  it('returns undefined when the runtime has neither ws nor a global (NO_WEBSOCKET path)', () => {
    expect(resolveDefaultWebSocket({})).toBeUndefined();
    expect(resolveDefaultWebSocket({ nodeVersion: '22.12.0' })).toBeUndefined();
  });

  it('on this process, picks the real ws below Node 24 and the global from 24 on', () => {
    const picked = resolveDefaultWebSocket() as (WebSocketCtor & { Server?: unknown }) | undefined;
    if ((nodeMajor(process.versions.node) ?? 0) >= 24) {
      expect(picked).toBe(globalThis.WebSocket);
      return;
    }
    // Jest's module registry and the resolver's real Node require each hold their own copy
    // of the ws class, so check the shape (ws exports Server on its WebSocket class).
    expect(picked).not.toBe(globalThis.WebSocket);
    expect(typeof picked?.Server).toBe('function');
  });
});

describe('detectRuntime (edge runtimes with a Node compat layer)', () => {
  /** A Node 22 compat process whose getBuiltinModule counts every call, so a test proves
   *  the `ws` loader never ran (not just that it happened to fail). */
  function node22Compat(): { proc: NonNullable<RuntimeGlobals['process']>; calls: string[] } {
    const calls: string[] = [];
    const proc = {
      versions: { node: '22.23.4' },
      getBuiltinModule: (id: string) => {
        calls.push(id);
        return { createRequire: () => () => WS };
      },
    };
    return { proc, calls };
  }

  const edgeMarkers: Array<[string, Partial<RuntimeGlobals>]> = [
    ['Cloudflare Workers (WebSocketPair)', { WebSocketPair: function WebSocketPair() {} }],
    [
      'Cloudflare Workers (navigator.userAgent)',
      { navigator: { userAgent: 'Cloudflare-Workers' } },
    ],
    ['Vercel Edge (EdgeRuntime)', { EdgeRuntime: 'edge-runtime' }],
    ['Deno (globalThis.Deno)', { Deno: {} }],
    ['Bun (globalThis.Bun)', { Bun: {} }],
  ];

  it.each(edgeMarkers)('%s skips the ws loader and returns globalThis.WebSocket', (_, marker) => {
    const { proc, calls } = node22Compat();
    const globals: RuntimeGlobals = { process: proc, WebSocket: GLOBAL, ...marker };
    expect(isNonNodeRuntime(globals)).toBe(true);
    const runtime = detectRuntime(globals);
    expect(runtime.nodeVersion).toBeUndefined();
    expect(runtime.loadWs).toBeUndefined();
    expect(resolveDefaultWebSocket(runtime)).toBe(GLOBAL);
    expect(calls).toEqual([]);
  });

  it('Bun and Deno process.versions markers skip the ws loader', () => {
    for (const extra of [{ bun: '1.3.0' }, { deno: '2.5.0' }]) {
      const { proc, calls } = node22Compat();
      proc.versions = { ...proc.versions, ...extra };
      expect(resolveDefaultWebSocket(detectRuntime({ process: proc, WebSocket: GLOBAL }))).toBe(
        GLOBAL,
      );
      expect(calls).toEqual([]);
    }
  });

  it('real Node 22 (no edge markers) loads ws through getBuiltinModule', () => {
    const { proc, calls } = node22Compat();
    const globals: RuntimeGlobals = { process: proc, WebSocket: GLOBAL };
    expect(isNonNodeRuntime(globals)).toBe(false);
    expect(resolveDefaultWebSocket(detectRuntime(globals))).toBe(WS);
    expect(calls).toEqual(['node:module']);
  });

  it('ignores malformed globals without throwing or loading ws', () => {
    const odd: RuntimeGlobals[] = [
      {},
      { process: {} },
      { process: { versions: { node: 22 } }, WebSocket: GLOBAL },
      { process: { versions: { node: '22.23.4' } }, WebSocket: GLOBAL },
      { navigator: { userAgent: 42 }, WebSocketPair: 'not-a-function', EdgeRuntime: 1 },
    ];
    for (const globals of odd) {
      expect(detectRuntime(globals).loadWs).toBeUndefined();
      expect(resolveDefaultWebSocket(detectRuntime(globals))).toBe(globals.WebSocket);
    }
    expect(isNonNodeRuntime(odd[4]!)).toBe(false);
  });
});

describe('ws negotiates permessage-deflate (the reason Node < 24 prefers it)', () => {
  type WsServer = {
    address(): { port: number };
    on(event: 'listening', cb: () => void): void;
    close(cb: () => void): void;
  };
  let server: WsServer | undefined;
  afterEach(async () => {
    await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
    server = undefined;
  });

  it('a default ws client sent through the resolver agrees deflate with the server', async () => {
    const { WebSocketServer } = require('ws') as {
      WebSocketServer: new (opts: { port: number; perMessageDeflate: boolean }) => WsServer;
    };
    const srv = new WebSocketServer({ port: 0, perMessageDeflate: true });
    server = srv;
    await new Promise<void>((done) => srv.on('listening', done));
    const Ctor = resolveDefaultWebSocket({
      nodeVersion: '22.12.0',
      loadWs: () => require('ws'),
      globalWebSocket: GLOBAL,
    });
    expect(Ctor).not.toBe(GLOBAL);
    const socket = new Ctor!(`ws://127.0.0.1:${srv.address().port}`) as SdkWebSocket & {
      extensions: string;
    };
    try {
      await new Promise<void>((done, fail) => {
        socket.addEventListener('open', () => done());
        socket.addEventListener('error', (e) => fail(new Error(String(e?.message))));
      });
      expect(socket.extensions).toContain('permessage-deflate');
    } finally {
      // Always close so server teardown in afterEach never hangs on a failed assertion.
      socket.close();
    }
  });
});

describe('Predictefy stream constructor selection', () => {
  const original = (globalThis as { WebSocket?: unknown }).WebSocket;
  afterEach(() => {
    (globalThis as { WebSocket?: unknown }).WebSocket = original;
  });

  it('an explicit options.webSocket wins over globalThis.WebSocket and ws', () => {
    const log: string[] = [];
    (globalThis as { WebSocket?: unknown }).WebSocket = fakeCtor('global', log);
    const client = new Predictefy({ apiKey: 'pk_test', webSocket: fakeCtor('explicit', log) });
    const close = client.watchFeedTicker({ feed: 'binance', symbol: 'BTC/USDT' }, () => {});
    close();
    expect(log).toEqual(['explicit']);
  });
});
