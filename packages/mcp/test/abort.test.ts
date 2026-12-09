// abort.test.ts — a timed-out tool call must not leave work running behind it:
// the in-flight fetch is aborted and the SDK's 429 retry sleep can never fire a
// late retry after the MCP response has already been returned (a review finding).
import { abortableSleep } from '../src/guardrails.js';
import { jsonResponse, connect, callTool, type Rig } from './helpers.js';

let rig: Rig;

afterEach(async () => {
  await rig.close();
});

describe('tool timeout abort propagation', () => {
  it('aborts the in-flight upstream fetch when the tool call times out', async () => {
    rig = await connect(['hang'], { timeoutMs: 50 });

    const res = await callTool(rig.client, 'get_market', {
      venue: 'kalshi',
      marketId: 'mk-1',
    });

    expect(res.isError).toBe(true);
    expect(res.text).toContain('timed out');
    // The wrapped fetch must have carried the tool call's signal, now fired.
    expect(rig.calls).toHaveLength(1);
    expect(rig.calls[0]!.signal?.aborted).toBe(true);
  });

  it('never fires a late 429 retry after the tool call has timed out', async () => {
    // First response: 429 with a 1s Retry-After — the SDK would normally sleep
    // then retry. The tool times out at 60ms, which must kill the sleeping
    // retry; the queued second response must never be fetched.
    const rateLimited = jsonResponse(
      {
        success: false,
        error: {
          code: 'RATE_LIMITED',
          message: 'slow down',
          retryable: true,
          requestId: 'abort-rate-limit',
        },
      },
      { status: 429, headers: { 'retry-after': '1' } },
    );
    rig = await connect([rateLimited, jsonResponse({ success: true, data: {} })], {
      timeoutMs: 60,
    });

    const res = await callTool(rig.client, 'get_market', { venue: 'kalshi', marketId: 'mk-1' });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('timed out');

    // Outlive the Retry-After window: a live (unaborted) retry would fire here.
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(rig.calls).toHaveLength(1);
  });
});

describe('abortableSleep', () => {
  it('rejects with the signal reason when the signal is ALREADY aborted', async () => {
    // Regression (a second review): the pre-aborted path used to hit `timer`
    // in its temporal dead zone and crash with a ReferenceError.
    rig = await connect(); // satisfies the shared afterEach teardown
    const controller = new AbortController();
    const reason = new Error('pre-aborted');
    controller.abort(reason);
    await expect(abortableSleep(50, controller.signal)).rejects.toBe(reason);
  });
});
