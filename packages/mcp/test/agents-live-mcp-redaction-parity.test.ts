// TA1L Check 7: 19-endpoint live execution MCP tool safety, confirm-guard, UUID
// Idempotency-Key, and HTTP/transport error secret-redaction parity suite.
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from '@jest/globals';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { PredictefyError } from '@predictefy/sdk';
import type { AgentToolDeps } from '../src/agents-contract.js';
import { registerAgentsLiveTools } from '../src/agents-live-tools.js';
import { guardToolSchemas } from '../src/tool-shared.js';
import { LIVE_BINDING_VENUES } from '../src/venues.js';
import { callTool } from './helpers.js';

type Args = Record<string, unknown>;
type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';
type ConfirmMode = 'required' | 'optional_stop' | 'forbidden_strict';

interface LiveToolSpec {
  readonly name: string;
  readonly method: HttpMethod;
  readonly path: string;
  readonly args: Args;
  readonly readOnly: boolean;
  readonly confirmMode?: ConfirmMode;
  readonly listField?: string;
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PRIMARY_ID = '6b1f0c52-8d0e-4c57-9a2b-1f0e6c3d2a11';
const SECONDARY_ID = '7d3f8a52-1b0c-4e65-8a91-3c5d7e9f1b22';
const TERMS_HASH = 'a'.repeat(64);
const RELAY_PUBLIC_KEY = 'A'.repeat(43);

const CAPS = {
  maxOrderUsd: '5',
  maxOpenExposureUsd: '25',
  maxDailySpendUsd: '20',
  maxDailyLossUsd: '10',
  maxOrdersPerMinute: 10,
  maxOpenOrders: 4,
};

const LIVE_SETTINGS = {
  caps: CAPS,
  bindings: [SECONDARY_ID],
  legPolicy: {
    mode: 'bounded_multi_leg',
    maxUnhedgedUsd: '15',
    hedgeTimeoutMs: 1000,
    maxUnwindLossUsd: '1',
  },
};

const CONSENT_ARGS = {
  termsVersion: 'v1',
  termsHash: TERMS_HASH,
  acknowledge: 'I_ACCEPT_LIVE_TRADING_RISK',
  confirm: true,
};

const RELAY_ARGS = {
  name: 'Primary relay',
  baseUrl: 'https://relay.example.com:443/live',
  keyId: 'relay-key-1',
  publicKey: RELAY_PUBLIC_KEY,
  confirm: true,
};

function makeSecrets() {
  const apiKeyHex = randomUUID().replace(/-/g, '');
  const secretKeyHex = randomUUID().replace(/-/g, '');
  const bearerRaw = randomUUID().replace(/-/g, '');
  const jwtPart = randomUUID().replace(/-/g, '');
  const jwt = `eyJhbGciOiJIUzI1NiJ9.${jwtPart}.sig${bearerRaw.slice(0, 12)}`;
  const relaySecret = `rly_${randomUUID().replace(/-/g, '')}`;
  const linkCode = `relay_link_${randomUUID().replace(/-/g, '')}`;
  const opaqueLinkCode = `lk_${randomUUID().replace(/-/g, '')}`;
  const suffixedApiKeyPrefix = `pfy_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const suffixedApiKeyTail = `.tail${randomUUID().replace(/-/g, '').slice(0, 10)}`;
  const suffixedApiKey = `${suffixedApiKeyPrefix}${suffixedApiKeyTail}`;
  const unrelatedBearer = `unrel_${randomUUID().replace(/-/g, '')}`;
  const unconfiguredPfy = `pfy_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const unconfiguredSk = `sk_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const unconfiguredPfyRelay = `pfy_relay_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const opaqueFieldSecret = `opaque_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const pemBody = randomUUID().replace(/-/g, '');
  const pemHeader = ['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' ');
  const pemFooter = ['-----END', 'PRIVATE', 'KEY-----'].join(' ');
  const pemPrivateKey = `${pemHeader}\n${pemBody}\n${pemFooter}`;
  const evmHexBody = (randomUUID() + randomUUID()).replace(/-/g, '');
  const evmPrivateKey = `0x${evmHexBody}`;
  const apiKey = ['pk', 'live', apiKeyHex].join('_');
  const secretApiKey = ['sk', 'live', secretKeyHex].join('_');
  const bearerHeader = `Bearer ${bearerRaw}`;

  return {
    apiKey,
    apiKeyHex,
    secretApiKey,
    secretKeyHex,
    bearerRaw,
    bearerHeader,
    jwt,
    jwtPart,
    relaySecret,
    linkCode,
    opaqueLinkCode,
    suffixedApiKey,
    suffixedApiKeyPrefix,
    suffixedApiKeyTail,
    unrelatedBearer,
    unconfiguredPfy,
    unconfiguredSk,
    unconfiguredPfyRelay,
    opaqueFieldSecret,
    pemBody,
    pemPrivateKey,
    evmHexBody,
    evmPrivateKey,
    configured: [
      apiKey,
      secretApiKey,
      suffixedApiKey,
      bearerRaw,
      jwt,
      relaySecret,
      pemBody,
      evmPrivateKey,
    ],
    forbiddenSubstrings: [
      apiKey,
      apiKeyHex,
      secretApiKey,
      secretKeyHex,
      suffixedApiKey,
      suffixedApiKeyPrefix,
      suffixedApiKeyTail,
      bearerRaw,
      unrelatedBearer,
      jwt,
      jwtPart,
      relaySecret,
      linkCode,
      unconfiguredPfy,
      unconfiguredSk,
      unconfiguredPfyRelay,
      opaqueFieldSecret,
      pemBody,
      'BEGIN PRIVATE KEY',
      evmHexBody,
      evmPrivateKey,
    ],
  };
}

function buildSpecs(linkCode: string): readonly LiveToolSpec[] {
  return [
    {
      name: 'agent_live_readiness',
      method: 'GET',
      path: '/v1/agents/live/eligibility',
      args: {},
      readOnly: true,
    },
    {
      name: 'agent_live_limits_get',
      method: 'GET',
      path: '/v1/agents/live/limits',
      args: {},
      readOnly: true,
    },
    {
      name: 'agent_live_binding_list',
      method: 'GET',
      path: '/v1/agents/live/bindings',
      args: { limit: 10 },
      readOnly: true,
      listField: 'bindings',
    },
    {
      name: 'agent_live_binding_get',
      method: 'GET',
      path: `/v1/agents/live/bindings/${PRIMARY_ID}`,
      args: { bindingId: PRIMARY_ID },
      readOnly: true,
    },
    {
      name: 'agent_live_relay_list',
      method: 'GET',
      path: '/v1/agents/live/relays',
      args: {},
      readOnly: true,
    },
    {
      name: 'agent_live_run_get',
      method: 'GET',
      path: `/v1/agents/runs/${PRIMARY_ID}/live`,
      args: { runId: PRIMARY_ID },
      readOnly: true,
    },
    {
      name: 'agent_live_orders',
      method: 'GET',
      path: `/v1/agents/runs/${PRIMARY_ID}/live/orders`,
      args: { runId: PRIMARY_ID, limit: 10, state: 'working' },
      readOnly: true,
      listField: 'orders',
    },
    {
      name: 'agent_live_reconciliation',
      method: 'GET',
      path: `/v1/agents/runs/${PRIMARY_ID}/live/reconciliation`,
      args: { runId: PRIMARY_ID },
      readOnly: true,
    },
    {
      name: 'agent_live_consent',
      method: 'POST',
      path: '/v1/agents/live/consents',
      args: CONSENT_ARGS,
      readOnly: false,
      confirmMode: 'required',
    },
    {
      name: 'agent_live_consent_revoke',
      method: 'DELETE',
      path: '/v1/agents/live/consents/current',
      args: { confirm: true },
      readOnly: false,
      confirmMode: 'required',
    },
    {
      name: 'agent_live_limits_update',
      method: 'PATCH',
      path: '/v1/agents/live/limits',
      args: { ...CAPS, confirm: true },
      readOnly: false,
      confirmMode: 'required',
    },
    {
      name: 'agent_live_binding_create',
      method: 'POST',
      path: '/v1/agents/live/bindings',
      args: {
        lane: 'delegated_wallet_relay',
        venue: LIVE_BINDING_VENUES.delegated_wallet_relay,
        relayId: SECONDARY_ID,
        linkCode,
        confirm: true,
      },
      readOnly: false,
      confirmMode: 'required',
    },
    {
      name: 'agent_live_binding_revoke',
      method: 'DELETE',
      path: `/v1/agents/live/bindings/${PRIMARY_ID}`,
      args: { bindingId: PRIMARY_ID, confirm: true },
      readOnly: false,
      confirmMode: 'required',
    },
    {
      name: 'agent_live_relay_register',
      method: 'POST',
      path: '/v1/agents/live/relays',
      args: RELAY_ARGS,
      readOnly: false,
      confirmMode: 'required',
    },
    {
      name: 'agent_live_readiness_check',
      method: 'POST',
      path: '/v1/agents/live/readiness',
      args: { strategyId: PRIMARY_ID, revision: 2, ...LIVE_SETTINGS },
      readOnly: false,
      confirmMode: 'forbidden_strict',
    },
    {
      name: 'agent_live_run_caps_update',
      method: 'PATCH',
      path: `/v1/agents/runs/${PRIMARY_ID}/live`,
      args: { runId: PRIMARY_ID, maxOpenOrders: 2, confirm: true },
      readOnly: false,
      confirmMode: 'required',
    },
    {
      name: 'agent_live_run_halt',
      method: 'POST',
      path: `/v1/agents/runs/${PRIMARY_ID}/live/halt`,
      args: { runId: PRIMARY_ID, reason: 'operator halt', confirm: true },
      readOnly: false,
      confirmMode: 'optional_stop',
    },
    {
      name: 'agent_live_run_kill',
      method: 'POST',
      path: `/v1/agents/runs/${PRIMARY_ID}/live/kill`,
      args: { runId: PRIMARY_ID, reason: 'emergency kill', confirm: true },
      readOnly: false,
      confirmMode: 'optional_stop',
    },
    {
      name: 'agent_live_run_start',
      method: 'POST',
      path: `/v1/agents/strategies/${PRIMARY_ID}/live/runs`,
      args: {
        strategyId: PRIMARY_ID,
        revision: 2,
        readinessId: SECONDARY_ID,
        ...LIVE_SETTINGS,
        confirm: true,
      },
      readOnly: false,
      confirmMode: 'required',
    },
  ];
}

interface RecordedRequest {
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly query?: Record<string, string | number | undefined>;
  readonly body?: unknown;
}

interface HarnessOptions {
  readonly readOnly?: boolean;
  readonly enableTrade?: boolean;
  readonly secrets?: readonly string[];
}

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (closers.length > 0) {
    const close = closers.pop();
    if (close) await close();
  }
});

async function createHarness(options: HarnessOptions = {}) {
  const sent: RecordedRequest[] = [];
  let nextOutcome: (req: RecordedRequest) => unknown = () => ({
    orders: [],
    bindings: [],
    page: { nextCursor: null, limit: 10 },
  });

  const server = new McpServer({ name: 'ta1l-redaction-parity', version: '1' });
  guardToolSchemas(server);

  const deps: AgentToolDeps = {
    readOnly: options.readOnly ?? false,
    enableTrade: options.enableTrade ?? true,
    secrets: options.secrets ?? [],
    async request(method, path, reqOptions) {
      const recorded: RecordedRequest = {
        method,
        path,
        headers: { ...reqOptions.headers },
        query: reqOptions.query,
        body: reqOptions.body,
      };
      sent.push(recorded);
      const result = nextOutcome(recorded);
      return { data: result };
    },
    async run(work) {
      try {
        return { content: [{ type: 'text', text: await work() }] };
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: String(error) }] };
      }
    },
  };

  registerAgentsLiveTools(server, deps);

  const client = new Client({ name: 'ta1l-redaction-parity-client', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

  closers.push(async () => {
    await client.close();
    await server.close();
  });

  return {
    client,
    sent,
    setReply(value: unknown) {
      nextOutcome = () => value;
    },
    setReplyFactory(factory: (req: RecordedRequest) => unknown) {
      nextOutcome = factory;
    },
    setFailure(failure: unknown) {
      nextOutcome = () => {
        throw failure;
      };
    },
    call(name: string, args: Args) {
      return callTool(client, name, args);
    },
  };
}

function assertNoSecretLeak(
  context: string,
  result: { text: string; json: unknown },
  forbidden: readonly string[],
) {
  const serializedJson = result.json === undefined ? '' : JSON.stringify(result.json);
  for (const needle of forbidden) {
    expect([context, 'text', result.text.includes(needle)]).toEqual([context, 'text', false]);
    expect([context, 'json', serializedJson.includes(needle)]).toEqual([context, 'json', false]);
  }
}

function withoutConfirm(args: Args): Args {
  const copy: Args = {};
  for (const [key, value] of Object.entries(args)) {
    if (key !== 'confirm') copy[key] = value;
  }
  return copy;
}

describe('TA1L Check 7: 19-endpoint MCP live tool safety and redaction parity', () => {
  it('registers all 19 TA1L live tools with exact readOnlyHint separation and mode gates', async () => {
    const secrets = makeSecrets();
    const specs = buildSpecs(secrets.linkCode);
    expect(specs).toHaveLength(19);
    expect(specs.filter((spec) => spec.readOnly)).toHaveLength(8);
    expect(specs.filter((spec) => !spec.readOnly)).toHaveLength(11);

    const full = await createHarness({ readOnly: false, enableTrade: true });
    const fullTools = (await full.client.listTools()).tools;
    expect(fullTools.map((tool) => tool.name).sort()).toEqual(
      specs.map((spec) => spec.name).sort(),
    );
    for (const spec of specs) {
      const tool = fullTools.find((item) => item.name === spec.name);
      expect([spec.name, tool?.annotations?.readOnlyHint]).toEqual([spec.name, spec.readOnly]);
    }

    const readOnlyHarness = await createHarness({ readOnly: true, enableTrade: false });
    const readOnlyTools = (await readOnlyHarness.client.listTools()).tools;
    expect(readOnlyTools.map((tool) => tool.name).sort()).toEqual(
      specs
        .filter((spec) => spec.readOnly)
        .map((spec) => spec.name)
        .sort(),
    );
    for (const spec of specs.filter((item) => !item.readOnly)) {
      const result = await readOnlyHarness.call(spec.name, spec.args);
      expect([spec.name, result.isError, readOnlyHarness.sent.length]).toEqual([
        spec.name,
        true,
        0,
      ]);
    }

    const noTradeHarness = await createHarness({ readOnly: false, enableTrade: false });
    const noTradeNames = (await noTradeHarness.client.listTools()).tools.map((tool) => tool.name);
    expect(noTradeNames).toHaveLength(18);
    expect(noTradeNames).not.toContain('agent_live_run_start');
    expect(noTradeNames).toContain('agent_live_run_halt');
    expect(noTradeNames).toContain('agent_live_run_kill');
    const startBlocked = await noTradeHarness.call(
      'agent_live_run_start',
      specs.find((spec) => spec.name === 'agent_live_run_start')!.args,
    );
    expect([startBlocked.isError, noTradeHarness.sent.length]).toEqual([true, 0]);
  });

  it('rejects missing or false confirm with zero HTTP calls across all mutating live tools', async () => {
    const secrets = makeSecrets();
    const specs = buildSpecs(secrets.linkCode);
    const mutating = specs.filter((spec) => !spec.readOnly);
    expect(mutating).toHaveLength(11);

    const harness = await createHarness({
      readOnly: false,
      enableTrade: true,
      secrets: secrets.configured,
    });

    const requiredConfirmTools = mutating.filter((spec) => spec.confirmMode === 'required');
    const stopTools = mutating.filter((spec) => spec.confirmMode === 'optional_stop');
    const strictPreFlightTools = mutating.filter((spec) => spec.confirmMode === 'forbidden_strict');

    expect(requiredConfirmTools).toHaveLength(8);
    expect(stopTools).toHaveLength(2);
    expect(strictPreFlightTools).toHaveLength(1);

    // Every confirm-gated mutating tool rejects omitted, undefined, false, and non-boolean confirm.
    for (const spec of requiredConfirmTools) {
      const base = withoutConfirm(spec.args);
      const omitted = await harness.call(spec.name, base);
      expect([spec.name, 'omitted', omitted.isError, harness.sent.length]).toEqual([
        spec.name,
        'omitted',
        true,
        0,
      ]);

      for (const badConfirm of [undefined, false, null, 'true', 'false', 1, 0, {}, []]) {
        const result = await harness.call(spec.name, { ...base, confirm: badConfirm });
        expect([spec.name, String(badConfirm), result.isError, harness.sent.length]).toEqual([
          spec.name,
          String(badConfirm),
          true,
          0,
        ]);
      }

      const aliasBypass = await harness.call(spec.name, { ...base, confirmLive: true });
      expect([spec.name, 'confirmLive-bypass', aliasBypass.isError, harness.sent.length]).toEqual([
        spec.name,
        'confirmLive-bypass',
        true,
        0,
      ]);
    }

    // Emergency stops reject false and non-true confirm with zero HTTP calls, while permitting
    // omitted confirm and still forwarding confirm: true on the HTTP wire contract.
    for (const spec of stopTools) {
      const base = withoutConfirm(spec.args);
      for (const badConfirm of [false, null, 'true', 'false', 1, 0]) {
        const result = await harness.call(spec.name, { ...base, confirm: badConfirm });
        expect([spec.name, String(badConfirm), result.isError, harness.sent.length]).toEqual([
          spec.name,
          String(badConfirm),
          true,
          0,
        ]);
      }

      const omittedStop = await harness.call(spec.name, base);
      expect([spec.name, omittedStop.isError, harness.sent.length]).toEqual([spec.name, false, 1]);
      expect(harness.sent.pop()?.body).toEqual({
        confirm: true,
        reason: base.reason,
      });
    }

    // Readiness check is a non-money pre-flight POST whose strict schema refuses confirm: false.
    for (const spec of strictPreFlightTools) {
      for (const extraConfirm of [false, true, null, 'true']) {
        const result = await harness.call(spec.name, { ...spec.args, confirm: extraConfirm });
        expect([spec.name, String(extraConfirm), result.isError, harness.sent.length]).toEqual([
          spec.name,
          String(extraConfirm),
          true,
          0,
        ]);
      }
    }
  });

  it('sends distinct valid UUID Idempotency-Key headers on all 11 mutating tools and omits them on all 8 read-only tools', async () => {
    const secrets = makeSecrets();
    const specs = buildSpecs(secrets.linkCode);
    const harness = await createHarness({
      readOnly: false,
      enableTrade: true,
      secrets: secrets.configured,
    });

    const generatedKeys = new Set<string>();
    const mutating = specs.filter((spec) => !spec.readOnly);
    const readOnly = specs.filter((spec) => spec.readOnly);

    for (const spec of mutating) {
      const first = await harness.call(spec.name, spec.args);
      const second = await harness.call(spec.name, spec.args);
      expect([spec.name, first.isError, second.isError]).toEqual([spec.name, false, false]);
      expect(harness.sent).toHaveLength(2);

      const reqA = harness.sent.shift()!;
      const reqB = harness.sent.shift()!;
      const keyA = reqA.headers['Idempotency-Key'];
      const keyB = reqB.headers['Idempotency-Key'];

      expect(reqA.method).toBe(spec.method);
      expect(reqB.method).toBe(spec.method);
      expect(reqA.path).toBe(spec.path);
      expect(reqB.path).toBe(spec.path);
      expect(reqA.headers['X-Predictefy-Agents-Contract']).toBe('agents-v1.3');
      expect(reqB.headers['X-Predictefy-Agents-Contract']).toBe('agents-v1.3');
      expect(keyA).toMatch(UUID_V4);
      expect(keyB).toMatch(UUID_V4);
      expect(keyA).not.toBe(keyB);
      generatedKeys.add(keyA!);
      generatedKeys.add(keyB!);

      // Explicit retry key is forwarded verbatim; malformed keys are rejected with zero HTTP calls.
      const explicitKey = `retry-${randomUUID()}`;
      const retried = await harness.call(spec.name, { ...spec.args, idempotencyKey: explicitKey });
      expect([spec.name, retried.isError]).toEqual([spec.name, false]);
      expect(harness.sent.pop()?.headers['Idempotency-Key']).toBe(explicitKey);

      for (const badKey of ['', ' ', 'a,b', 'null', 'undefined', ' padded', 'x'.repeat(201)]) {
        const refused = await harness.call(spec.name, { ...spec.args, idempotencyKey: badKey });
        expect([spec.name, badKey, refused.isError, harness.sent.length]).toEqual([
          spec.name,
          badKey,
          true,
          0,
        ]);
      }
    }

    expect(generatedKeys.size).toBe(mutating.length * 2);

    for (const spec of readOnly) {
      const result = await harness.call(spec.name, spec.args);
      expect([spec.name, result.isError]).toEqual([spec.name, false]);
      expect(harness.sent).toHaveLength(1);
      const req = harness.sent.pop()!;
      expect(req.method).toBe('GET');
      expect(req.path).toBe(spec.path);
      expect(req.headers['X-Predictefy-Agents-Contract']).toBe('agents-v1.3');
      const headerNamesLower = Object.keys(req.headers).map((name) => name.toLowerCase());
      expect(headerNamesLower).not.toContain('idempotency-key');

      // Read-only live tools also refuse caller-supplied idempotencyKey arguments locally.
      const refused = await harness.call(spec.name, {
        ...spec.args,
        idempotencyKey: randomUUID(),
      });
      expect([spec.name, refused.isError, harness.sent.length]).toEqual([spec.name, true, 0]);
    }
  });

  it('never leaks API keys, bearer tokens, relay secrets, or private keys across HTTP 400/401/403/409/422/500 errors on all 19 tools', async () => {
    const secrets = makeSecrets();
    const specs = buildSpecs(secrets.linkCode);
    const harness = await createHarness({
      readOnly: false,
      enableTrade: true,
      secrets: secrets.configured,
    });

    const httpErrorCases: ReadonlyArray<{ readonly status: number; readonly code: string }> = [
      { status: 400, code: 'BAD_REQUEST' },
      { status: 401, code: 'UNAUTHORIZED' },
      { status: 403, code: 'ORG_ACCESS_DENIED' },
      { status: 409, code: 'IDEMPOTENCY_IN_FLIGHT' },
      { status: 422, code: 'LIVE_CAPS_EXCEEDED' },
      { status: 500, code: 'INTERNAL_SERVER_ERROR' },
    ];

    const leakyMessage = [
      `apiKey=${secrets.apiKey}`,
      `secret=${secrets.secretApiKey}`,
      `Authorization: ${secrets.bearerHeader}`,
      `jwt=${secrets.jwt}`,
      `relaySecret=${secrets.relaySecret}`,
      `linkCode=${secrets.linkCode}`,
      `evmPrivateKey=${secrets.evmPrivateKey}`,
      secrets.pemPrivateKey,
    ].join(' | ');

    for (const spec of specs) {
      for (const { status, code } of httpErrorCases) {
        const sdkError = new PredictefyError({
          status,
          code,
          message: leakyMessage,
          retryable: status === 409 || status === 500,
          requestId: `req-${secrets.relaySecret}`,
          exchange: `venue-${secrets.apiKey}`,
          details: {
            apiKey: secrets.apiKey,
            authorization: secrets.bearerHeader,
            relaySecret: secrets.relaySecret,
            privateKey: secrets.evmPrivateKey,
            pem: secrets.pemPrivateKey,
            linkCode: secrets.linkCode,
          },
        });
        harness.setFailure(sdkError);

        const result = await harness.call(spec.name, spec.args);
        expect([spec.name, status, result.isError]).toEqual([spec.name, status, true]);
        expect(result.text).toContain(code);

        const req = harness.sent.pop();
        const sentKey = req?.headers['Idempotency-Key'];
        const forbidden = sentKey
          ? [...secrets.forbiddenSubstrings, sentKey]
          : secrets.forbiddenSubstrings;

        assertNoSecretLeak(`${spec.name} HTTP ${status}`, result, forbidden);
        if (spec.readOnly) {
          expect(result.text).not.toContain('idempotencyKey');
        } else {
          expect(result.text).toContain('Check the current state before repeating this action.');
        }
      }
    }
  });

  it('masks secret-bearing or credential-named error codes and redacts transport errors on all 19 tools', async () => {
    const secrets = makeSecrets();
    const specs = buildSpecs(secrets.linkCode);
    const harness = await createHarness({
      readOnly: false,
      enableTrade: true,
      secrets: secrets.configured,
    });

    const credentialCodes = [
      'API_KEY_INVALID',
      'X_API_KEY_INVALID',
      'ACCESS_TOKEN_EXPIRED',
      'SESSION_TOKEN_REVOKED',
      'PROXY_AUTHORIZATION_REQUIRED',
      'PASSWORD_INVALID',
      'PASSPHRASE_REQUIRED',
      'RELAY_SECRET_MISMATCH',
      'RELAY_CODE_INVALID',
      'LINK_CODE_EXPIRED',
      'PAIRING_CODE_MISMATCH',
      'PRIVATE_KEY_REJECTED',
      'IDEMPOTENCY_KEY_REUSED',
      `RAW_${secrets.apiKey}`,
      `RAW_${secrets.suffixedApiKey}`,
    ];

    for (const spec of specs) {
      for (const badCode of credentialCodes) {
        harness.setFailure(
          Object.assign(
            new Error(
              `leak ${secrets.apiKey} ${secrets.suffixedApiKey} Bearer ${secrets.unrelatedBearer} ${secrets.evmPrivateKey}`,
            ),
            {
              status: 401,
              code: badCode,
            },
          ),
        );
        const result = await harness.call(spec.name, spec.args);
        expect([spec.name, badCode, result.isError]).toEqual([spec.name, badCode, true]);
        expect(result.text).toContain('AGENT_REQUEST_FAILED');
        const sentKey = harness.sent.pop()?.headers['Idempotency-Key'];
        assertNoSecretLeak(`${spec.name} code:${badCode}`, result, [
          ...secrets.forbiddenSubstrings,
          ...(sentKey ? [sentKey] : []),
        ]);
      }
    }

    const transportFailures: ReadonlyArray<{ readonly label: string; readonly failure: unknown }> =
      [
        {
          label: 'TypeError-fetch-failed',
          failure: new TypeError(
            `fetch failed https://user:${secrets.relaySecret}@relay.example.com ` +
              `Authorization: ${secrets.bearerHeader} key=${secrets.apiKey}`,
          ),
        },
        {
          label: 'ECONNREFUSED-with-cause',
          failure: Object.assign(new Error(`connect ECONNREFUSED ${secrets.evmPrivateKey}`), {
            code: 'ECONNREFUSED',
            cause: new Error(
              `socket error ${secrets.secretApiKey} ${secrets.pemPrivateKey} ${secrets.jwt}`,
            ),
          }),
        },
        {
          label: 'ETIMEDOUT-socket',
          failure: Object.assign(new Error(`timeout bearer ${secrets.bearerHeader}`), {
            code: 'ETIMEDOUT',
          }),
        },
        {
          label: 'AbortError-DOMException',
          failure: new DOMException(
            `aborted with ${secrets.apiKey} ${secrets.relaySecret} ${secrets.evmPrivateKey}`,
            'AbortError',
          ),
        },
        {
          label: 'non-Error-string',
          failure: `raw transport failure ${secrets.apiKey} ${secrets.bearerHeader} ${secrets.relaySecret} ${secrets.pemPrivateKey} ${secrets.evmPrivateKey}`,
        },
        {
          label: 'non-Error-object',
          failure: {
            code: 'socket hang up',
            headers: {
              Authorization: secrets.bearerHeader,
              'X-Api-Key': secrets.apiKey,
            },
            relaySecret: secrets.relaySecret,
            privateKey: secrets.evmPrivateKey,
          },
        },
      ];

    for (const spec of specs) {
      for (const { label, failure } of transportFailures) {
        harness.setFailure(failure);
        const result = await harness.call(spec.name, spec.args);
        expect([spec.name, label, result.isError]).toEqual([spec.name, label, true]);
        const sentKey = harness.sent.pop()?.headers['Idempotency-Key'];
        assertNoSecretLeak(`${spec.name} ${label}`, result, [
          ...secrets.forbiddenSubstrings,
          ...(sentKey ? [sentKey] : []),
        ]);
      }
    }
  });

  it('redacts echoed secrets, bearer tokens, relay link codes, sensitive fields, and private keys in success payloads across all 19 tools', async () => {
    const secrets = makeSecrets();
    const specs = buildSpecs(secrets.linkCode);
    const harness = await createHarness({
      readOnly: false,
      enableTrade: true,
      secrets: secrets.configured,
    });

    const explicitKey = `idem-${randomUUID()}`;
    const leakyRow = {
      id: PRIMARY_ID,
      status: 'active',
      note: `apiKey=${secrets.apiKey}`,
      suffixedKeyLine: `Rejected ${secrets.suffixedApiKey} with Bearer ${secrets.suffixedApiKey}`,
      [secrets.suffixedApiKey]: 'should-be-dropped',
      authLine: `Authorization: ${secrets.bearerHeader}`,
      unrelatedBearerLine: `Bearer ${secrets.unrelatedBearer}`,
      jwtField: secrets.jwt,
      relayNote: `unexpected sibling ${secrets.linkCode}`,
      relaySecretNote: `secret=${secrets.relaySecret}`,
      prefixedSecretsLine: `${secrets.unconfiguredPfy} ${secrets.unconfiguredSk} ${secrets.unconfiguredPfyRelay}`,
      sensitiveAssignmentLine: `relayCode=${secrets.opaqueFieldSecret} passphrase=${secrets.opaqueFieldSecret}`,
      pemBlob: secrets.pemPrivateKey,
      evmKey: secrets.evmPrivateKey,
      idempotencyKey: explicitKey,
      idempotencyHeaderObject: { header: 'Idempotency-Key', value: explicitKey },
      idempotencyHeaderPair: ['idempotency-key', explicitKey],
      'x-api-key': secrets.opaqueFieldSecret,
      'proxy-authorization': `Basic ${secrets.opaqueFieldSecret}`,
      sessionToken: secrets.opaqueFieldSecret,
      session_token: secrets.opaqueFieldSecret,
      password: secrets.opaqueFieldSecret,
      passphrase: secrets.opaqueFieldSecret,
      relayCode: secrets.opaqueFieldSecret,
      relay_code: secrets.opaqueFieldSecret,
      pairingCode: secrets.opaqueFieldSecret,
      privateKey: secrets.evmPrivateKey,
      apiSecret: secrets.secretApiKey,
      linkCode: secrets.linkCode,
      link_code: secrets.opaqueFieldSecret,
      headerObject: { header: 'proxy-authorization', value: secrets.unrelatedBearer },
      headerPair: ['x-api-key', secrets.opaqueFieldSecret],
      relayCodeObject: { key: 'relayCode', value: secrets.opaqueFieldSecret },
      sessionPair: ['session_token', secrets.opaqueFieldSecret],
    };

    const strippedPropertyMarkers = [
      '"idempotencyKey"',
      '"x-api-key"',
      '"proxy-authorization"',
      '"sessionToken"',
      '"session_token"',
      '"password"',
      '"passphrase"',
      '"relayCode"',
      '"relay_code"',
      '"pairingCode"',
      '"linkCode"',
      '"link_code"',
      '"privateKey"',
      'should-be-dropped',
    ];

    for (const spec of specs) {
      harness.setReply(
        spec.listField
          ? { [spec.listField]: [leakyRow], page: { nextCursor: null, limit: 10 } }
          : { record: leakyRow },
      );

      const args = spec.readOnly ? spec.args : { ...spec.args, idempotencyKey: explicitKey };
      const result = await harness.call(spec.name, args);
      expect([spec.name, result.isError]).toEqual([spec.name, false]);
      expect(result.text).toContain(PRIMARY_ID);
      harness.sent.pop();

      const forbidden = [
        ...secrets.forbiddenSubstrings,
        ...strippedPropertyMarkers,
        ...(spec.readOnly ? [] : [explicitKey]),
      ];
      assertNoSecretLeak(`success:${spec.name}`, result, forbidden);
    }

    // Request-scoped linkCode scrubbing must also remove arbitrary non-prefixed link codes
    // echoed in unexpected sibling fields like relayNote on binding creation.
    const bindingSpec = specs.find((item) => item.name === 'agent_live_binding_create')!;
    harness.setReply({
      record: {
        id: PRIMARY_ID,
        relayNote: `echoed ${secrets.opaqueLinkCode}`,
        linkCode: secrets.opaqueLinkCode,
      },
    });
    const opaqueResult = await harness.call(bindingSpec.name, {
      ...bindingSpec.args,
      linkCode: secrets.opaqueLinkCode,
    });
    expect(opaqueResult.isError).toBe(false);
    expect(opaqueResult.text).toContain(PRIMARY_ID);
    harness.sent.pop();
    assertNoSecretLeak('success:opaque-link-code', opaqueResult, [
      secrets.opaqueLinkCode,
      '"linkCode"',
    ]);
  });

  it('preserves safe snake_case identifiers risk_limit_exceeded, task_12345678, ask_price_cents and truncates cyclic payloads', async () => {
    const secrets = makeSecrets();
    const specs = buildSpecs(secrets.linkCode);
    const harness = await createHarness({
      readOnly: false,
      enableTrade: true,
      secrets: ['pfy_abcdefgh.tail'],
    });

    const safePayload = {
      id: PRIMARY_ID,
      risk_limit_exceeded: 'risk_limit_exceeded',
      task_12345678: 'task_12345678',
      ask_price_cents: 42,
      field_pfy_abcdefgh: 'field_pfy_abcdefgh',
      field_relay_link_once: 'field_relay_link_once',
      field_pfy_relay_x: 'field_pfy_relay_x',
      summary: 'risk_limit_exceeded task_12345678 ask_price_cents',
    };

    for (const toolName of ['agent_live_run_get', 'agent_live_run_start']) {
      const spec = specs.find((item) => item.name === toolName)!;
      harness.setReply(safePayload);
      const result = await harness.call(spec.name, spec.args);
      expect([toolName, result.isError]).toEqual([toolName, false]);
      harness.sent.pop();
      expect(result.json).toMatchObject({ data: safePayload });
      for (const token of [
        'risk_limit_exceeded',
        'task_12345678',
        'ask_price_cents',
        'field_pfy_abcdefgh',
        'field_relay_link_once',
        'field_pfy_relay_x',
      ]) {
        expect(result.text).toContain(token);
      }

      // Uppercase RISK_LIMIT_EXCEEDED error code must also pass through untouched.
      harness.setFailure(
        Object.assign(new Error('raw server message pfy_abcdefgh.tail'), {
          status: 422,
          code: 'RISK_LIMIT_EXCEEDED',
        }),
      );
      const errResult = await harness.call(spec.name, spec.args);
      expect([toolName, errResult.isError]).toEqual([toolName, true]);
      harness.sent.pop();
      expect(errResult.text).toContain('RISK_LIMIT_EXCEEDED');
      expect(errResult.text).not.toContain('pfy_abcdefgh');
      expect(errResult.text).not.toContain('.tail');
    }

    // Configured key with suffix is scrubbed completely before prefix matching can leave .tail.
    const runGetSpec = specs.find((item) => item.name === 'agent_live_run_get')!;
    harness.setReply({
      id: PRIMARY_ID,
      detail: 'Rejected pfy_abcdefgh.tail with Bearer pfy_abcdefgh.tail',
      'pfy_abcdefgh.tail': 'dropped-value',
    });
    const suffixResult = await harness.call(runGetSpec.name, runGetSpec.args);
    expect(suffixResult.isError).toBe(false);
    harness.sent.pop();
    expect(suffixResult.text).toContain(PRIMARY_ID);
    assertNoSecretLeak('configured-suffix-key', suffixResult, [
      'pfy_abcdefgh.tail',
      'pfy_abcdefgh',
      '.tail',
      'dropped-value',
    ]);

    // Cyclic response structures truncate safely while keeping safe sibling fields intact.
    const cyclic: Record<string, unknown> = {
      id: PRIMARY_ID,
      risk_limit_exceeded: true,
      sessionToken: secrets.opaqueFieldSecret,
    };
    cyclic.self = [cyclic];
    harness.setReply(cyclic);
    const cyclicResult = await harness.call(runGetSpec.name, runGetSpec.args);
    expect(cyclicResult.isError).toBe(false);
    harness.sent.pop();
    expect(cyclicResult.json).toMatchObject({
      data: { id: PRIMARY_ID, risk_limit_exceeded: true, self: ['[truncated]'] },
    });
    assertNoSecretLeak('cyclic-payload', cyclicResult, [
      secrets.opaqueFieldSecret,
      '"sessionToken"',
    ]);
  });

  it('preserves all live kill-switch, halt, and run-start response fields for short idempotencyKey values ("r", "id", "s") while redacting echoed secrets and token-shaped keys', async () => {
    const secrets = makeSecrets();
    const specs = buildSpecs(secrets.linkCode);
    const harness = await createHarness({
      readOnly: false,
      enableTrade: true,
      secrets: secrets.configured,
    });

    const killSpec = specs.find((item) => item.name === 'agent_live_run_kill')!;
    const haltSpec = specs.find((item) => item.name === 'agent_live_run_halt')!;
    const startSpec = specs.find((item) => item.name === 'agent_live_run_start')!;

    const killBase = {
      run: {
        id: PRIMARY_ID,
        status: 'killed',
        strategy: 'btc-5m-live',
        revision: 2,
      },
      status: 'killed',
      positionsLeftOpen: true,
      positionsFinal: false,
      cancelledCount: 3,
      orders: [
        {
          id: SECONDARY_ID,
          state: 'canceled',
          receiptsState: 'pending',
        },
      ],
      liveCancelSummary: { requested: 3, canceled: 3, pending: 0 },
      cancelSummary: { openOrdersRemaining: 0 },
      fence: { revision: 2, active: true },
    };

    const startBase = {
      run: {
        id: PRIMARY_ID,
        strategyId: PRIMARY_ID,
        revision: 2,
        status: 'running',
        mode: 'live',
      },
      status: 'running',
      strategy: { id: PRIMARY_ID, revision: 2, name: 'BTC 5m live strategy' },
      revision: 2,
      positionsLeftOpen: false,
      cancelledCount: 0,
      orders: [
        {
          id: SECONDARY_ID,
          state: 'working',
          receiptsState: 'open',
        },
      ],
    };

    const leakyFields = {
      note: `Rejected ${secrets.suffixedApiKey} with Bearer ${secrets.bearerRaw}`,
      [secrets.suffixedApiKey]: 'dropped-live-secret',
      authLine: `Authorization: ${secrets.bearerHeader}`,
      jwtField: secrets.jwt,
      relayNote: `secret=${secrets.relaySecret}`,
      prefixedLine: `${secrets.unconfiguredPfy} ${secrets.unconfiguredSk} ${secrets.unconfiguredPfyRelay}`,
      evmKey: secrets.evmPrivateKey,
      pemBlob: secrets.pemPrivateKey,
      cookie: secrets.opaqueFieldSecret,
      sessionToken: secrets.opaqueFieldSecret,
      privateKey: secrets.evmPrivateKey,
      'x-api-key': secrets.opaqueFieldSecret,
      relayCode: secrets.opaqueFieldSecret,
      linkCode: secrets.linkCode,
      headerObject: { header: 'authorization', value: secrets.bearerHeader },
      headerPair: ['x-api-key', secrets.opaqueFieldSecret],
    };

    const expectedRedactedSiblings = {
      note: '[redacted]',
      authLine: '[redacted]',
      jwtField: '[redacted]',
      relayNote: '[redacted]',
      prefixedLine: '[redacted]',
      evmKey: '[redacted]',
      pemBlob: '[redacted]',
      headerObject: '[redacted]',
      headerPair: '[redacted]',
    };

    const strippedMarkers = [
      '"cookie"',
      '"sessionToken"',
      '"privateKey"',
      '"x-api-key"',
      '"relayCode"',
      '"linkCode"',
      '"idempotencyKey"',
      'dropped-live-secret',
    ];

    const shortKeyCases: ReadonlyArray<{
      readonly spec: LiveToolSpec;
      readonly basePayload: Record<string, unknown>;
    }> = [
      { spec: killSpec, basePayload: killBase },
      {
        spec: haltSpec,
        basePayload: { ...killBase, status: 'halted', run: { ...killBase.run, status: 'halted' } },
      },
      { spec: startSpec, basePayload: startBase },
    ];

    for (const shortKey of ['r', 'id', 's']) {
      for (const { spec, basePayload } of shortKeyCases) {
        harness.setReply({
          ...basePayload,
          ...leakyFields,
          idempotencyKey: shortKey,
        });
        const result = await harness.call(spec.name, {
          ...spec.args,
          idempotencyKey: shortKey,
        });
        expect([spec.name, shortKey, result.isError]).toEqual([spec.name, shortKey, false]);
        expect(harness.sent.pop()?.headers['Idempotency-Key']).toBe(shortKey);
        expect(result.json).toEqual({
          data: {
            ...basePayload,
            ...expectedRedactedSiblings,
          },
        });
        assertNoSecretLeak(`short-key:${spec.name}:${shortKey}`, result, [
          ...secrets.forbiddenSubstrings,
          ...strippedMarkers,
        ]);
      }
    }

    // Reusing runId as caller idempotencyKey must not redact run.id in the response.
    harness.setReply(killBase);
    const sameIdResult = await harness.call(killSpec.name, {
      ...killSpec.args,
      idempotencyKey: PRIMARY_ID,
    });
    expect(sameIdResult.isError).toBe(false);
    expect(harness.sent.pop()?.headers['Idempotency-Key']).toBe(PRIMARY_ID);
    expect(sameIdResult.json).toEqual({ data: killBase });

    // Short uppercase caller idempotencyKey values ("R", "ID") must not mask safe error codes.
    for (const upperShortKey of ['R', 'ID']) {
      harness.setFailure(
        new PredictefyError({
          status: 422,
          code: 'LIVE_CAPS_EXCEEDED',
          message: `Authorization: ${secrets.bearerHeader} apiKey=${secrets.apiKey}`,
          retryable: false,
          requestId: secrets.relaySecret,
        }),
      );
      const errResult = await harness.call(startSpec.name, {
        ...startSpec.args,
        idempotencyKey: upperShortKey,
      });
      expect(errResult.isError).toBe(true);
      expect(harness.sent.pop()?.headers['Idempotency-Key']).toBe(upperShortKey);
      expect(errResult.text).toContain('LIVE_CAPS_EXCEEDED');
      assertNoSecretLeak(`short-upper-err:${upperShortKey}`, errResult, [
        ...secrets.forbiddenSubstrings,
      ]);
    }

    // Token-shaped secrets placed inside idempotencyKey are still redacted everywhere
    // without disturbing any normal response fields.
    const tokenKeys = [
      `pfy_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      `sk_live_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      `pfy_relay_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    ];
    for (const tokenKey of tokenKeys) {
      harness.setReply({
        ...killBase,
        echoedKey: tokenKey,
        embeddedKeyNote: `prefix_${tokenKey}_suffix`,
        [tokenKey]: 'dropped-token-key',
      });
      const tokenResult = await harness.call(killSpec.name, {
        ...killSpec.args,
        idempotencyKey: tokenKey,
      });
      expect(tokenResult.isError).toBe(false);
      expect(harness.sent.pop()?.headers['Idempotency-Key']).toBe(tokenKey);
      expect(tokenResult.json).toEqual({
        data: {
          ...killBase,
          echoedKey: '[redacted]',
          embeddedKeyNote: '[redacted]',
        },
      });
      assertNoSecretLeak(`token-key:${tokenKey.slice(0, 8)}`, tokenResult, [
        tokenKey,
        'dropped-token-key',
      ]);
    }

    // Omitting idempotencyKey generates a fresh UUID that is still scrubbed if echoed back.
    harness.setReplyFactory((req) => {
      const autoKey = req.headers['Idempotency-Key'] ?? '';
      return {
        ...killBase,
        echoedAutoKey: autoKey,
        [autoKey]: 'dropped-auto-key',
      };
    });
    const autoProbe = await harness.call(killSpec.name, killSpec.args);
    expect(autoProbe.isError).toBe(false);
    const capturedAutoKey = harness.sent.pop()?.headers['Idempotency-Key'] ?? '';
    expect(capturedAutoKey).toMatch(UUID_V4);
    expect(autoProbe.json).toEqual({
      data: {
        ...killBase,
        echoedAutoKey: '[redacted]',
      },
    });
    assertNoSecretLeak('auto-generated-uuid', autoProbe, [capturedAutoKey, 'dropped-auto-key']);
  });

  it('TA1L/TA3 Check 8: preserves currentTermsHash (64-hex, null, omitted) on agent_live_readiness while redacting secrets and private keys', async () => {
    const secrets = makeSecrets();
    const publicTermsHash = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';
    const leakySecrets = {
      note: `apiKey=${secrets.apiKey} secret=${secrets.secretApiKey}`,
      authLine: `Authorization: ${secrets.bearerHeader}`,
      jwtField: secrets.jwt,
      relayNote: `relaySecret=${secrets.relaySecret}`,
      evmKeyField: secrets.evmPrivateKey,
      bareEvmKeyLine: `wallet=${secrets.evmHexBody}`,
      pemBlob: secrets.pemPrivateKey,
      privateKey: secrets.evmPrivateKey,
      sessionToken: secrets.opaqueFieldSecret,
      'x-api-key': secrets.apiKey,
      linkCode: secrets.linkCode,
    };
    const expectedRedactedNotes = {
      note: '[redacted]',
      authLine: '[redacted]',
      jwtField: '[redacted]',
      relayNote: '[redacted]',
      evmKeyField: '[redacted]',
      bareEvmKeyLine: 'wallet=[redacted]',
      pemBlob: '[redacted]',
    };
    const strippedMarkers = ['"privateKey"', '"sessionToken"', '"x-api-key"', '"linkCode"'];

    for (const readOnly of [true, false]) {
      const harness = await createHarness({
        readOnly,
        enableTrade: !readOnly,
        secrets: secrets.configured,
      });

      const tools = (await harness.client.listTools()).tools;
      const readinessTool = tools.find((tool) => tool.name === 'agent_live_readiness');
      expect(readinessTool?.description).toContain('currentTermsVersion');
      expect(readinessTool?.description).toContain('currentTermsHash');
      expect(Buffer.byteLength(readinessTool?.description ?? '', 'utf8')).toBeLessThanOrEqual(
        1_024,
      );

      const baseEligibility = {
        eligible: false,
        planEntitled: true,
        consentActive: false,
        currentTermsVersion: '2026-12-30-v1',
        limitsConfigured: true,
        activeLiveRuns: 0,
        maxLiveRuns: 2,
        verifiedBindings: 1,
        enabledLanes: ['core_execution'],
        reasons: ['CONSENT_REQUIRED'],
      };

      // Case 1: 64-hex SHA-256 string passes through intact alongside redacted secrets/private keys.
      harness.setReply({
        ...baseEligibility,
        currentTermsHash: publicTermsHash,
        ...leakySecrets,
      });
      const stringResult = await harness.call('agent_live_readiness', {});
      expect(stringResult.isError).toBe(false);
      expect(harness.sent.pop()?.path).toBe('/v1/agents/live/eligibility');
      expect(stringResult.json).toEqual({
        data: {
          ...baseEligibility,
          currentTermsHash: publicTermsHash,
          ...expectedRedactedNotes,
        },
      });
      expect(stringResult.text).toContain(publicTermsHash);
      assertNoSecretLeak(`readiness-hash-string:ro=${String(readOnly)}`, stringResult, [
        ...secrets.forbiddenSubstrings,
        ...strippedMarkers,
      ]);

      // Case 2: null currentTermsHash passes through as null while secrets stay redacted.
      harness.setReply({
        ...baseEligibility,
        currentTermsVersion: null,
        currentTermsHash: null,
        ...leakySecrets,
      });
      const nullResult = await harness.call('agent_live_readiness', {});
      expect(nullResult.isError).toBe(false);
      harness.sent.pop();
      expect(nullResult.json).toEqual({
        data: {
          ...baseEligibility,
          currentTermsVersion: null,
          currentTermsHash: null,
          ...expectedRedactedNotes,
        },
      });
      assertNoSecretLeak(`readiness-hash-null:ro=${String(readOnly)}`, nullResult, [
        ...secrets.forbiddenSubstrings,
        ...strippedMarkers,
      ]);

      // Case 3: omitted currentTermsHash remains omitted while secrets stay redacted.
      harness.setReply({
        ...baseEligibility,
        ...leakySecrets,
      });
      const omittedResult = await harness.call('agent_live_readiness', {});
      expect(omittedResult.isError).toBe(false);
      harness.sent.pop();
      expect(omittedResult.json).toEqual({
        data: {
          ...baseEligibility,
          ...expectedRedactedNotes,
        },
      });
      expect(omittedResult.text).not.toContain('currentTermsHash');
      assertNoSecretLeak(`readiness-hash-omitted:ro=${String(readOnly)}`, omittedResult, [
        ...secrets.forbiddenSubstrings,
        ...strippedMarkers,
      ]);
    }
  });
});
