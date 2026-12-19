// remote-isolation.test.ts - per-request credential isolation,
// log hygiene, the concurrency cap, fail-closed boot, and SIGTERM shutdown of the hosted server.
import { describe, it, expect, afterEach } from '@jest/globals';
import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import { bootRemoteServer, installShutdown, SHUTDOWN_GRACE_MS } from '../src/remote-main.js';
import type { RunningRemoteServer } from '../src/remote-http.js';
import { USAGE_BODY, callRemoteTool, rpc, startRig, type RemoteRig } from './remote-helpers.js';

const KEY_A = 'pk_test_caller_A_0123456789';
const KEY_B = 'pk_test_caller_B_9876543210';

let rig: RemoteRig | undefined;
let booted: RunningRemoteServer | undefined;
afterEach(async () => {
  await rig?.close();
  await booted?.close(100);
  rig = undefined;
  booted = undefined;
});

/** A gate that opens once `count` upstream calls are waiting, so the calls truly overlap. */
function barrier(count: number) {
  let waiting = 0;
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return async () => {
    waiting++;
    if (waiting >= count) open();
    await opened;
  };
}

const usageResponse = () => Response.json(USAGE_BODY);

describe('per-request credential isolation', () => {
  it('two concurrent callers each reach upstream with only their own key', async () => {
    const wait = barrier(2);
    rig = await startRig({}, async () => {
      await wait();
      return usageResponse();
    });
    const [a, b] = await Promise.all([
      callRemoteTool(rig.mcpUrl, KEY_A, 'get_usage', { cursor: 'from-A' }),
      callRemoteTool(rig.mcpUrl, KEY_B, 'get_usage', { cursor: 'from-B' }),
    ]);
    expect(a.isError).toBe(false);
    expect(b.isError).toBe(false);
    expect(rig.upstream).toHaveLength(2);
    for (const call of rig.upstream) {
      const cursor = new URL(call.url).searchParams.get('cursor');
      expect(call.authorization).toBe(cursor === 'from-A' ? `Bearer ${KEY_A}` : `Bearer ${KEY_B}`);
    }
  });

  it('keeps keys apart across many interleaved callers', async () => {
    const callers = Array.from({ length: 12 }, (_, i) => `pk_test_caller_${i}_abcdefgh`);
    const wait = barrier(callers.length);
    rig = await startRig({}, async () => {
      await wait();
      return usageResponse();
    });
    await Promise.all(
      callers.map((key, i) => callRemoteTool(rig!.mcpUrl, key, 'get_usage', { cursor: `c${i}` })),
    );
    expect(rig.upstream).toHaveLength(callers.length);
    for (const call of rig.upstream) {
      const index = Number(new URL(call.url).searchParams.get('cursor')!.slice(1));
      expect(call.authorization).toBe(`Bearer ${callers[index]}`);
    }
  });

  it('a request without a key after a keyed one is still refused (nothing is cached)', async () => {
    rig = await startRig({}, usageResponse);
    expect((await callRemoteTool(rig.mcpUrl, KEY_A, 'get_usage')).isError).toBe(false);
    const { status } = await rpc(rig.mcpUrl, undefined, 'tools/call', { name: 'get_usage' });
    expect(status).toBe(401);
    expect(rig.upstream).toHaveLength(1);
  });
});

describe('log hygiene', () => {
  it('logs one structured line per request and never the key or arguments', async () => {
    rig = await startRig({}, usageResponse);
    await callRemoteTool(rig.mcpUrl, KEY_A, 'get_usage', { cursor: 'private-cursor-value' });
    await rpc(rig.mcpUrl, undefined, 'tools/list');
    await rpc(rig.mcpUrl, 'pk_test_rejected_key_xyz short', 'tools/list');
    // The close handler logs after the response is flushed; give it one tick.
    await new Promise((resolve) => setImmediate(resolve));
    const serialized = JSON.stringify(rig.logs);
    expect(serialized).not.toContain(KEY_A);
    expect(serialized).not.toContain('pk_test_rejected_key_xyz');
    expect(serialized).not.toContain('private-cursor-value');
    const requests = rig.logs.filter((entry) => entry.msg === 'mcp_http_request');
    expect(requests).toHaveLength(3);
    expect(requests[0]).toMatchObject({
      method: 'POST',
      path: '/mcp',
      status: 200,
      authKind: 'api_key',
      rpcMethod: 'tools/call',
      toolName: 'get_usage',
    });
    expect(typeof requests[0]!.reqId).toBe('string');
    expect(typeof requests[0]!.durationMs).toBe('number');
    expect(requests[1]).toMatchObject({ status: 401, authKind: 'none' });
  });

  it('logs an unknown path as "other", never the raw path', async () => {
    rig = await startRig();
    await fetch(`${rig.url}/pk_test_in_a_path_segment`);
    await new Promise((resolve) => setImmediate(resolve));
    expect(JSON.stringify(rig.logs)).not.toContain('pk_test_in_a_path_segment');
    expect(rig.logs[0]).toMatchObject({ path: 'other', status: 404 });
  });
});

describe('concurrency cap', () => {
  it('answers 503 with Retry-After once maxConcurrent requests are in flight', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    rig = await startRig({ maxConcurrent: 1 }, async () => {
      await held;
      return usageResponse();
    });
    const first = callRemoteTool(rig.mcpUrl, KEY_A, 'get_usage');
    while (rig.upstream.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    const { status, headers } = await rpc(rig.mcpUrl, KEY_B, 'tools/list');
    expect(status).toBe(503);
    expect(headers.get('retry-after')).toBe('1');
    release();
    expect((await first).isError).toBe(false);
    expect((await rpc(rig.mcpUrl, KEY_B, 'tools/list')).status).toBe(200);
  });
});

describe('fail-closed boot', () => {
  it.each([
    ['MCP_ENABLE_TRADE', 'false'],
    ['MCP_EXEC_BASE_URL', 'https://exec.predictefy.com'],
    ['POLYMARKET_PRIVATE_KEY', '0xdeadbeef'],
    ['KALSHI_PRIVATE_KEY', '-----BEGIN KEY-----'],
    ['PREDICTEFY_API_KEY', 'pk_test_shared'],
    ['PREDICTEFY_EVM_PRIVATE_KEY', '0x01'],
  ])('refuses to start with %s set and never listens', async (name, value) => {
    const env = { PORT: '0', MCP_REMOTE_HOST: '127.0.0.1', [name]: value };
    await expect(bootRemoteServer(env, { log: () => {} })).rejects.toThrow(name);
  });

  it('boots on a clean environment and serves health', async () => {
    const logs: Array<Record<string, unknown>> = [];
    booted = await bootRemoteServer(
      { PORT: '0', MCP_REMOTE_HOST: '127.0.0.1', MCP_READ_ONLY: 'true' },
      { log: (entry) => logs.push(entry) },
    );
    const { port } = booted.server.address() as AddressInfo;
    expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);
    expect(logs[0]).toMatchObject({ msg: 'predictefy-mcp-remote ready', tools: 46 });
  });
});

describe('SIGTERM shutdown', () => {
  it('drains on the first signal, exits 0, and absorbs duplicate signals', async () => {
    booted = await bootRemoteServer({ PORT: '0', MCP_REMOTE_HOST: '127.0.0.1' }, { log: () => {} });
    const signals = new EventEmitter();
    const exits: number[] = [];
    let closeGrace: number | undefined;
    const running: RunningRemoteServer = {
      server: booted.server,
      close: (graceMs) => {
        closeGrace = graceMs;
        return booted!.close(graceMs);
      },
    };
    const exited = new Promise<void>((resolve) =>
      installShutdown(
        signals as unknown as NodeJS.Process,
        running,
        (code) => {
          exits.push(code);
          resolve();
        },
        () => {},
      ),
    );
    signals.emit('SIGTERM');
    signals.emit('SIGTERM');
    signals.emit('SIGINT');
    // Handlers stay attached, so a repeat signal never reaches Node's default termination.
    expect(signals.listenerCount('SIGTERM')).toBe(1);
    expect(signals.listenerCount('SIGINT')).toBe(1);
    await exited;
    expect(exits).toEqual([0]);
    expect(closeGrace).toBe(SHUTDOWN_GRACE_MS);
    expect(booted.server.listening).toBe(false);
  });
});
