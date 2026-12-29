import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { executionArtifactDigest, type ExecutionDTO, type ExecSigner } from '@predictefy/sdk';
import { runCli } from '../src/index.js';
import { skillManifest } from '../src/skill-manifest.js';
import { harness, mockSdk } from './helpers.js';

const PRIVATE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const homes: string[] = [];

afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

async function tradingHome(enabled = true): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'predictefy-cli-trade-'));
  homes.push(root);
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'config.toml'), `[trading]\nenabled = ${enabled}\n`);
  return root;
}

/** One local EVM key serves BOTH paths: callable for Hyperliquid L1, signTypedData for CLOB. */
function signerFactory() {
  const signer = Object.assign(
    jest.fn<ExecSigner>(async () => ({ signed: true })),
    {
      owner: '0xabc',
      signTypedData: jest.fn<(payload: unknown) => Promise<string>>(async () => '0xsignature'),
    },
  );
  return { signer, factory: jest.fn(() => signer) };
}

describe('webhooks listen', () => {
  const forwardedDelivery = {
    id: '11',
    event: 'matcher.run.completed',
    payload: { runId: 'match-1' },
    status: 'delivered',
    createdAt: '2026-08-02T00:00:00.000Z',
    deliveredAt: '2026-08-02T00:00:01.000Z',
  };

  function forwardHarness(fetch?: typeof globalThis.fetch) {
    const controller = new AbortController();
    const { client, webhooks } = mockSdk();
    webhooks.deliveries.mockResolvedValueOnce({
      deliveries: [forwardedDelivery],
      nextCursor: '11',
    });
    return harness(client, {
      env: { PREDICTEFY_API_KEY: 'pk_test' },
      fetch,
      signal: controller.signal,
      sleep: async () => controller.abort(),
    });
  }

  const forwardArgs = (url: string) => [
    'webhooks',
    'listen',
    '--endpoint',
    'wh-existing',
    '--forward',
    url,
  ];
  const forwardUrl = 'http://localhost:4321/hook';

  it('maps create, list, delete, and rotate directly to the SDK namespace', async () => {
    const { client, webhooks } = mockSdk();
    const rotated = {
      id: 'wh-1',
      url: 'https://hooks.example.com/cli',
      events: ['ingest.run.completed'],
      active: true,
      createdAt: '2026-09-01T00:00:00.000Z',
      secret: 'whsec_rotated',
      rotatedAt: '2026-09-15T00:00:00.000Z',
    };
    const rotate = jest.fn<typeof client.webhooks.rotate>(async () => rotated);
    client.webhooks.rotate = rotate;
    const { deps, stdout, stderr } = harness(client);

    expect(
      await runCli(
        [
          'webhooks',
          'create',
          '--url',
          'https://hooks.example.com/cli',
          '--events',
          'ingest.run.completed,execution.status.changed',
        ],
        deps,
      ),
    ).toBe(0);
    expect(await runCli(['webhooks', 'list'], deps)).toBe(0);
    expect(await runCli(['webhooks', 'delete', 'wh-1'], deps)).toBe(0);

    expect(webhooks.create).toHaveBeenCalledWith({
      url: 'https://hooks.example.com/cli',
      events: ['ingest.run.completed', 'execution.status.changed'],
    });
    expect(webhooks.list).toHaveBeenCalledTimes(1);
    expect(webhooks.delete).toHaveBeenCalledWith('wh-1');

    stdout.length = 0;
    expect(await runCli(['webhooks', 'rotate', 'wh-1'], deps)).toBe(0);
    expect(rotate).toHaveBeenCalledTimes(1);
    expect(rotate).toHaveBeenCalledWith('wh-1');
    expect(stdout.join('')).toContain('id: wh-1');
    expect(stdout.join('')).toContain(`secret: ${rotated.secret}`);
    expect(stdout.join('')).toContain(`rotatedAt: ${rotated.rotatedAt}`);
    expect(stdout.join('').match(/whsec_rotated/g)).toHaveLength(1);
    expect(stderr.join('')).toBe('');
  });

  it('prints the unchanged rotate response envelope in JSON mode', async () => {
    const { client } = mockSdk();
    const rotated = {
      id: 'wh-1',
      url: 'https://hooks.example.com/cli',
      events: ['ingest.run.completed'],
      active: true,
      createdAt: '2026-09-01T00:00:00.000Z',
      secret: 'whsec_rotated_json',
      rotatedAt: '2026-09-15T00:00:00.000Z',
    };
    const rotate = jest.fn<typeof client.webhooks.rotate>(async () => rotated);
    client.webhooks.rotate = rotate;
    const raw = ` { "success": true, "data": ${JSON.stringify(rotated)} }\n`;
    const { deps, stdout, stderr } = harness(client, { takeEnvelope: () => raw });

    expect(await runCli(['webhooks', 'rotate', 'wh-1', '--json'], deps)).toBe(0);
    expect(rotate).toHaveBeenCalledTimes(1);
    expect(rotate).toHaveBeenCalledWith('wh-1');
    expect(stdout.join('')).toBe(raw);
    expect(stderr.join('')).toBe('');
  });

  it('lists rotate once in the command reference and forbids it in read-only mode', () => {
    expect(skillManifest(false).match(/`webhooks rotate`/g)).toHaveLength(1);
    const readOnly = skillManifest(true);
    expect(readOnly.match(/`webhooks rotate`/g)).toHaveLength(2);
    expect(readOnly).toContain(
      'Do not run `webhooks create`, `webhooks delete`, `webhooks rotate`',
    );
  });

  it('prints each delivery once, advances the cursor, and deletes its temporary endpoint', async () => {
    const delivery = {
      id: '10',
      event: 'ingest.run.completed',
      payload: { runId: 'run-1' },
      status: 'pending',
      createdAt: '2026-08-02T00:00:00.000Z',
      deliveredAt: null,
    };
    const controller = new AbortController();
    const { client, webhooks } = mockSdk();
    webhooks.deliveries
      .mockImplementationOnce(async () => ({ deliveries: [delivery], nextCursor: '10' }))
      .mockImplementationOnce(async () => {
        controller.abort();
        return { deliveries: [], nextCursor: '10' };
      });
    const { deps, stdout, stderr } = harness(client, {
      env: { PREDICTEFY_API_KEY: 'pk_test' },
      signal: controller.signal,
      sleep: async () => undefined,
    });

    expect(
      await runCli(
        ['webhooks', 'listen', '--events', 'ingest.run.completed', '--interval', '0.01'],
        deps,
      ),
    ).toBe(0);

    expect(webhooks.create).toHaveBeenCalledWith({
      url: 'https://predictefy-cli-listen.invalid/temporary',
      events: ['ingest.run.completed'],
    });
    expect(webhooks.deliveries).toHaveBeenNthCalledWith(1, 'wh-1', {
      after: undefined,
      limit: 200,
    });
    expect(webhooks.deliveries).toHaveBeenNthCalledWith(2, 'wh-1', {
      after: '10',
      limit: 200,
    });
    expect(stdout.join('')).toContain('ingest.run.completed');
    expect(stdout.join('').match(/run-1/g)).toHaveLength(1);
    expect(webhooks.delete).toHaveBeenCalledWith('wh-1');
    expect(stderr.join('')).toBe('');
  });

  it('keeps polling after a local forward failure and prints JSON deliveries as NDJSON', async () => {
    const controller = new AbortController();
    const { client, webhooks } = mockSdk();
    webhooks.deliveries.mockImplementationOnce(async () => {
      controller.abort();
      return { deliveries: [forwardedDelivery], nextCursor: '11' };
    });
    const forward = jest.fn<typeof fetch>(async () => {
      throw new Error('listener unavailable');
    });
    const { deps, stdout, stderr } = harness(client, {
      env: { PREDICTEFY_API_KEY: 'pk_test' },
      signal: controller.signal,
      fetch: forward,
    });

    expect(await runCli([...forwardArgs(forwardUrl), '--json'], deps)).toBe(0);

    expect(stdout.join('')).toBe(`${JSON.stringify(forwardedDelivery)}\n`);
    expect(stderr.join('')).toContain('forward failed');
    expect(forward).toHaveBeenCalledTimes(1);
    expect(forward).toHaveBeenCalledWith(
      forwardUrl,
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ 'X-Predictefy-Event': 'matcher.run.completed' }),
        redirect: 'error',
      }),
    );
    // The forward signal also carries a deadline, so it follows the listener's signal.
    expect(forward.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(webhooks.create).not.toHaveBeenCalled();
    expect(webhooks.delete).not.toHaveBeenCalled();
  });

  it.each([200, 500])(
    'awaits cancellation of the HTTP %i forward response body',
    async (status) => {
      let finishCancel!: () => void;
      const cancellation = new Promise<void>((resolve) => {
        finishCancel = resolve;
      });
      const response = new Response('unused', { status });
      const cancel = jest.spyOn(response.body!, 'cancel').mockReturnValue(cancellation);
      const { deps, stderr } = forwardHarness(async () => response);

      let finished = false;
      const run = runCli(forwardArgs(forwardUrl), deps).then((code) => {
        finished = true;
        return code;
      });
      await setImmediate();
      const cancelsBeforeRelease = cancel.mock.calls.length;
      const finishedBeforeRelease = finished;
      finishCancel();

      expect(await run).toBe(0);
      expect(cancelsBeforeRelease).toBe(1);
      expect(finishedBeforeRelease).toBe(false);
      expect(stderr.join('')).toBe(
        status === 500 ? 'warning: forward failed for delivery 11: HTTP 500\n' : '',
      );
    },
  );

  it.each<[string, number, () => Promise<void>]>([
    [
      'throws an error',
      200,
      () => {
        throw new Error('cancel failed');
      },
    ],
    ['returns a rejected promise', 500, () => Promise.reject(new Error('cancel failed'))],
    [
      'throws a rejected promise',
      500,
      () => {
        throw Promise.reject(new Error('cancel failed'));
      },
    ],
    ...(
      [
        ['same-realm', () => Promise.reject(new Error('cancel failed'))],
        ['cross-realm', () => runInNewContext('Promise.reject(new Error("cancel failed"))')],
      ] as const
    ).map<[string, number, () => Promise<void>]>(([realm, reject]) => [
      `throws a ${realm} rejected promise with a throwing then getter`,
      500,
      () => {
        const rejection: unknown = reject();
        Object.defineProperty(rejection, 'then', {
          get() {
            throw new Error('then lookup failed');
          },
        });
        throw rejection;
      },
    ]),
    [
      'throws a thenable with a throwing getter',
      500,
      () => {
        throw {
          get then() {
            throw new Error('then lookup failed');
          },
        };
      },
    ],
  ])(
    'preserves the forward result when cancellation %s (HTTP %i)',
    async (_name, status, cancelBody) => {
      const response = new Response('unused', { status });
      const cancel = jest.spyOn(response.body!, 'cancel').mockImplementation(cancelBody);
      const { deps, stderr } = forwardHarness(async () => response);

      expect(await runCli(forwardArgs(forwardUrl), deps)).toBe(0);
      // Give Node a turn to report any unhandled cancellation rejection to Jest.
      await setImmediate();
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(stderr.join('')).toBe(
        status === 500 ? 'warning: forward failed for delivery 11: HTTP 500\n' : '',
      );
    },
  );

  it.each([302, 307])(
    'refuses a loopback HTTP %i without forwarding the payload or event header to its target',
    async (status) => {
      const requests: {
        path: string | undefined;
        event: string | string[] | undefined;
        body: string;
      }[] = [];
      const server = createServer((request, response) => {
        let body = '';
        request.setEncoding('utf8');
        request.on('data', (chunk: string) => {
          body += chunk;
        });
        request.on('end', () => {
          requests.push({ path: request.url, event: request.headers['x-predictefy-event'], body });
          if (request.url === '/hook') {
            response.writeHead(status, { location: '/redirect-target' });
          }
          response.end();
        });
      });
      try {
        await once(server.listen(0, '127.0.0.1'), 'listening');
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('No loopback address');
        const { deps, stderr } = forwardHarness();

        expect(await runCli(forwardArgs(`http://127.0.0.1:${address.port}/hook`), deps)).toBe(0);
        expect(requests).toEqual([
          { path: '/hook', event: 'matcher.run.completed', body: '{"runId":"match-1"}' },
        ]);
        expect(stderr.join('')).toContain('warning: forward failed for delivery 11:');
      } finally {
        if (server.listening) {
          server.closeAllConnections?.();
          await new Promise<void>((resolve, reject) =>
            server.close((err) => (err ? reject(err) : resolve())),
          );
        }
      }
    },
  );

  it('prints a manual cleanup reminder when deleting a temporary endpoint fails', async () => {
    const controller = new AbortController();
    const { client, webhooks } = mockSdk();
    webhooks.deliveries.mockImplementationOnce(async () => {
      controller.abort();
      return { deliveries: [], nextCursor: null };
    });
    webhooks.delete.mockRejectedValueOnce(new Error('API unavailable'));
    const { deps, stderr } = harness(client, {
      signal: controller.signal,
    });

    expect(await runCli(['webhooks', 'listen'], deps)).toBe(0);

    expect(stderr.join('')).toContain('delete it manually');
    expect(stderr.join('')).toContain('wh-1');
  });
});

describe('preview-confirm trade commands', () => {
  it('defaults buy to preview and never signs or submits', async () => {
    const root = await tradingHome();
    const { client, exec } = mockSdk();
    const { signer, factory } = signerFactory();
    const { deps, stdout } = harness(client, {
      env: {
        PREDICTEFY_HOME: root,
        PREDICTEFY_API_KEY: 'pk_test',
        PREDICTEFY_EXEC_BASE_URL: 'https://exec.example.com',
        PREDICTEFY_EVM_PRIVATE_KEY: PRIVATE_KEY,
      },
      makeHyperliquidSigner: factory,
    });

    expect(
      await runCli(
        ['trade', 'buy', '100000070', 'yes', '10', '--venue', 'hyperliquid', '--price', '0.42'],
        deps,
      ),
    ).toBe(0);

    expect(exec.buildOrder).toHaveBeenCalledWith({
      venue: 'hyperliquid',
      outcome: 100000070,
      outcomeSide: 'YES',
      isBuy: true,
      price: 0.42,
      size: 10,
      owner: '0xabc',
    });
    expect(signer).not.toHaveBeenCalled();
    expect(exec.submitOrder).not.toHaveBeenCalled();
    expect(stdout.join('')).toContain('Nothing was signed or sent.');
  });

  it('signs and submits only after the persisted artifact digest is confirmed', async () => {
    const root = await tradingHome();
    const { client, exec } = mockSdk();
    const stored = (await exec.fetchOrder()) as ExecutionDTO;
    const action = { type: 'order', orders: [{ a: 1100000701, b: false }], grouping: 'na' };
    const execution = { ...stored, unsigned: { ...(stored.unsigned as object), action } };
    exec.buildOrder.mockImplementation(async () => execution);
    exec.fetchOrder.mockImplementation(async () => execution);
    exec.fetchOrder.mockClear();
    const { signer, factory } = signerFactory();
    const raw = '{"success":true,"data":{"executionId":"exec-1","status":"submitted"}}';
    const { deps, stdout } = harness(client, {
      env: {
        PREDICTEFY_HOME: root,
        PREDICTEFY_API_KEY: 'pk_test',
        PREDICTEFY_EXEC_BASE_URL: 'https://exec.example.com',
        PREDICTEFY_EVM_PRIVATE_KEY: PRIVATE_KEY,
      },
      makeHyperliquidSigner: factory,
      takeEnvelope: () => raw,
    });

    expect(
      await runCli(
        ['trade', 'sell', '100000070', 'no', '5', '--venue', 'hyperliquid', '--price', '0.6'],
        deps,
      ),
    ).toBe(0);
    expect(signer).not.toHaveBeenCalled();
    expect(exec.submitOrder).not.toHaveBeenCalled();

    stdout.splice(0);
    expect(
      await runCli(
        [
          'trade',
          'submit',
          execution.executionId,
          '--venue',
          'hyperliquid',
          '--side',
          'sell',
          '--artifact-digest',
          executionArtifactDigest(execution),
          '--yes',
          '--json',
        ],
        deps,
      ),
    ).toBe(0);

    expect(factory).toHaveBeenCalledWith({ privateKey: PRIVATE_KEY });
    // The whole server-built artifact is what gets signed, typed-data envelope included.
    expect(signer).toHaveBeenCalledWith(
      expect.objectContaining({ venue: 'hyperliquid', nonce: 1 }),
    );
    expect(exec.submitOrder).toHaveBeenCalledWith({
      venue: 'hyperliquid',
      executionId: 'exec-1',
      signed: true,
    });
    expect(stdout.join('')).toBe(raw);
  });

  it('enforces the trading config, exec origin, and env-only signing key gates', async () => {
    const disabled = await tradingHome(false);
    const enabled = await tradingHome(true);
    const { client, exec } = mockSdk();
    const first = harness(client, {
      env: {
        PREDICTEFY_HOME: disabled,
        PREDICTEFY_EXEC_BASE_URL: 'https://exec.example.com',
        PREDICTEFY_EVM_PRIVATE_KEY: PRIVATE_KEY,
      },
    });
    expect(
      await runCli(
        ['trade', 'buy', '1', 'yes', '1', '--venue', 'hyperliquid', '--price', '0.5'],
        first.deps,
      ),
    ).toBe(1);
    expect(first.stderr.join('')).toContain('[trading] enabled = true');

    const second = harness(client, {
      env: {
        PREDICTEFY_HOME: enabled,
        PREDICTEFY_EXEC_BASE_URL: 'https://exec.example.com',
      },
    });
    expect(
      await runCli(
        ['trade', 'buy', '1', 'yes', '1', '--venue', 'hyperliquid', '--price', '0.5'],
        second.deps,
      ),
    ).toBe(1);
    expect(second.stderr.join('')).toContain('PREDICTEFY_EVM_PRIVATE_KEY');
    expect(exec.buildOrder).not.toHaveBeenCalled();
  });

  it('maps cancel and status refresh to the Hyperliquid exec verbs', async () => {
    const root = await tradingHome();
    const { client, exec } = mockSdk();
    const { signer, factory } = signerFactory();
    const env = {
      PREDICTEFY_HOME: root,
      PREDICTEFY_EXEC_BASE_URL: 'https://exec.example.com',
      PREDICTEFY_EVM_PRIVATE_KEY: PRIVATE_KEY,
    };
    const cancel = harness(client, { env, makeHyperliquidSigner: factory });
    const status = harness(client, { env });

    expect(await runCli(['trade', 'cancel', 'exec-1', '--venue', 'hyperliquid'], cancel.deps)).toBe(
      0,
    );
    expect(
      await runCli(
        ['trade', 'status', 'exec-1', '--venue', 'hyperliquid', '--refresh'],
        status.deps,
      ),
    ).toBe(0);

    expect(exec.cancelOrder).toHaveBeenCalledWith(
      { venue: 'hyperliquid', executionId: 'exec-1' },
      signer,
    );
    expect(exec.refreshOrderStatus).toHaveBeenCalledWith({
      venue: 'hyperliquid',
      executionId: 'exec-1',
    });
    expect(exec.fetchOrder).not.toHaveBeenCalled();
  });

  // The refusal now comes from the SERVER venue registry, not a venue list in the CLI: the
  // default mock registry arms hyperliquid only, so polymarket is refused and hyperliquid named.
  it('rejects venues the venue registry does not arm', async () => {
    const root = await tradingHome();
    const { client } = mockSdk();
    const { deps, stderr } = harness(client, {
      env: {
        PREDICTEFY_HOME: root,
        PREDICTEFY_EXEC_BASE_URL: 'https://exec.example.com',
        PREDICTEFY_EVM_PRIVATE_KEY: PRIVATE_KEY,
      },
    });

    expect(
      await runCli(
        ['trade', 'buy', '1', 'yes', '1', '--venue', 'polymarket', '--price', '0.5'],
        deps,
      ),
    ).toBe(1);
    expect(stderr.join('')).toContain('NOT_SUPPORTED');
    expect(stderr.join('')).toContain('does not arm polymarket');
    expect(stderr.join('')).toContain('hyperliquid');
  });

  it('rejects a Hyperliquid price above one as usage', async () => {
    const { client } = mockSdk();
    const { deps, stderr } = harness(client);

    expect(
      await runCli(
        ['trade', 'buy', '1', 'yes', '1', '--venue', 'hyperliquid', '--price', '1.01'],
        deps,
      ),
    ).toBe(2);
    expect(stderr.join('')).toContain('(0, 1]');
  });
});
