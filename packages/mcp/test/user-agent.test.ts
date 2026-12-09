// user-agent.test.ts — every request this server makes to Predictefy names it
// `predictefy-mcp/<package version>`: the reads it makes through the SDK, the trader reads it
// makes around the SDK, and the exec client. The ops dashboard counts adoption by client from
// the start of that header. Zero network (the rig's injected fetch).
import { describe, it, expect, afterEach } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { connect, callTool, ok, parseUrl, type Rig } from './helpers.js';
import { DEFAULT_EXEC_BASE_URL } from '../src/server.js';

// Read from package.json rather than the server's own VERSION, so the check stays independent.
const { version } = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as { version: string };
const USER_AGENT = `predictefy-mcp/${version}`;

let rig: Rig | undefined;

afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

describe('User-Agent', () => {
  it('reads through the SDK send predictefy-mcp/<version>', async () => {
    rig = await connect([ok({ id: 'm1' })], { enableTrade: false });
    await callTool(rig.client, 'get_market', { venue: 'polymarket', marketId: 'm1' });
    expect(rig.calls.map((call) => call.headers['user-agent'])).toEqual([USER_AGENT]);
  });

  it('the trader reads made around the SDK send it too', async () => {
    rig = await connect([ok([])], { enableTrade: false });
    await callTool(rig.client, 'get_market_traders', { venue: 'polymarket', marketId: 'm1' });
    expect(rig.calls.map((call) => call.headers['user-agent'])).toEqual([USER_AGENT]);
  });

  it('the exec client sends it too', async () => {
    rig = await connect([ok({})], { enableTrade: true });
    await callTool(rig.client, 'exec_prepare', {
      venue: 'polymarket',
      idempotencyKey: 'idem-ua',
      order: {},
    });
    const call = rig.calls.at(-1)!;
    expect(parseUrl(call.url).origin).toBe(DEFAULT_EXEC_BASE_URL);
    expect(call.headers['user-agent']).toBe(USER_AGENT);
  });
});
