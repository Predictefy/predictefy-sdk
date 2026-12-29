// Shared request boundary for the opt-in versioned agent tools.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { agentsCursorArg, idempotencyKeyArg } from './agents-inputs.js';
import {
  MAX_LIST_LIMIT,
  MAX_RESPONSE_BYTES,
  assertToolDeadline,
  capPayload,
  fetchPageWithinBudget,
} from './guardrails.js';
import { requirePathSegment, type ToolRunner } from './tool-shared.js';
import { isCredentialField, secretRedactor } from './venue-credentials.js';

type Query = Record<string, string | number | undefined>;
type WriteMethod = 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface AgentToolDeps {
  readOnly: boolean;
  enableTrade?: boolean;
  run: ToolRunner;
  /** Authenticated Reads transport. Return the success envelope or throw on failure. */
  request: (
    method: 'GET' | WriteMethod,
    path: string,
    options: { headers: Record<string, string>; query?: Query; body?: unknown },
  ) => Promise<{ data: unknown }>;
  /** Configured credentials to remove even when echoed in unrelated fields. */
  secrets?: readonly string[];
}

// Unlike the older inputs, reject padding and controls before normalization.
export const agentId = z
  .string()
  .regex(/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i, 'Expected a UUID.');
export const revision = z.int().min(1).max(2_147_483_647);
export const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const pagination = {
  cursor: agentsCursorArg,
  limit: z.int().min(1).max(MAX_LIST_LIMIT).optional(),
};

export function segment(id: string): string {
  return encodeURIComponent(requirePathSegment(id, 'id', { forbidSlash: true }));
}

const sensitive =
  /token|signature|cookie|(?:relay(?:link)?|link|pairing)code|idempotencykey|^key$|^auth$|^seedphrase$/i;
const embeddedCaseInsensitive =
  /\b(?:bearer|basic)\s+\S+|BEGIN [A-Z ]*PRIVATE KEY|:\/\/[^/\s]+@|\b[\w-]*(?:secret|token|password|passphrase|authorization|api[_ -]?key|private[_ -]?key|credential|signature|(?:relay(?:[_ -]?link)?|link|pairing)[_ -]?code)[\w-]*["']?\s*[:=]|\b(?:private[_ -]?key|key|secret)\b["']?(?:\s*[:=]\s*|\s+(?:is\s+)?)["']?0x[a-f\d]{64}\b|\beyJ[\w-]+\.[\w-]+\.[\w-]+/i;
// Keep credential prefixes case-sensitive with a strict left boundary so ordinary snake_case
// identifiers like risk_limit_exceeded, task_12345678, and ask_price_cents stay untouched.
const embeddedPrefix =
  /(?<![A-Za-z0-9_])(?:(?:pk|sk)_(?:live|test)_[A-Za-z0-9_-]*|(?:pfy_|sk_)[A-Za-z0-9_-]{8,}|(?:relay_link_|pfy_relay_)[A-Za-z0-9_-]+)/;
const MAX_SANITIZE_DEPTH = 32;

function hasEmbeddedSecret(text: string): boolean {
  return embeddedCaseInsensitive.test(text) || embeddedPrefix.test(text);
}

function hidden(key: string): boolean {
  return (
    isCredentialField(key) ||
    sensitive.test(key.replace(/[^a-z]/gi, '')) ||
    ['__proto__', 'prototype', 'constructor'].includes(key) ||
    hasEmbeddedSecret(key)
  );
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// The general redactor preserves short matches inside words. Live echoes can embed
// even a one-character code in a label, error code or free-text value. Match configured
// secrets (raw and trimmed) before prefix patterns so suffixed keys like pfy_abcdefgh.tail
// never leave a visible tail behind.
function liveRedactor(values: readonly string[]) {
  const needles = [
    ...new Set(
      values.flatMap((value) => {
        const trimmed = value.trim();
        if (!trimmed) return [];
        return trimmed === value ? [value] : [value, trimmed];
      }),
    ),
  ];
  const redact = secretRedactor(needles);
  return (text: string) =>
    needles.some((value) => text.includes(value)) ? '[redacted]' : redact(text);
}

// Scrub before pagination or truncation. A preview must never contain a partial secret.
function sanitize(
  value: unknown,
  redact: (text: string) => string,
  ancestors: Set<object> = new Set(),
): unknown {
  if (typeof value === 'string') {
    const scrubbed = redact(value);
    return hasEmbeddedSecret(scrubbed) ? '[redacted]' : scrubbed;
  }
  if (typeof value !== 'object' || value === null) return value;
  if (ancestors.size >= MAX_SANITIZE_DEPTH || ancestors.has(value)) return '[truncated]';
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      if (
        value.some(
          (label: unknown, index) => index % 2 === 0 && typeof label === 'string' && hidden(label),
        )
      )
        return '[redacted]';
      return value.map((item: unknown) => sanitize(item, redact, ancestors));
    }
    if (!record(value)) return value;
    for (const label of [value.name, value.header, value.key]) {
      if (typeof label === 'string' && hidden(label) && 'value' in value) return '[redacted]';
    }
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !hidden(key) && redact(key) === key)
        .map(([key, item]) => [key, sanitize(item, redact, ancestors)]),
    );
  } finally {
    ancestors.delete(value);
  }
}

function payload(data: unknown): string {
  // Keep the stop evidence structured even if an oversized run would force a preview.
  if (
    record(data) &&
    'positionsLeftOpen' in data &&
    Buffer.byteLength(JSON.stringify({ data })) > MAX_RESPONSE_BYTES
  ) {
    const { liveCancelSummary, positionsLeftOpen, positionsFinal, cancelSummary, fence } = data;
    return capPayload(
      { liveCancelSummary, positionsFinal, cancelSummary, fence, positionsLeftOpen },
      {
        truncated: true,
        truncatedNote: 'Showing stop details only. Check reconciliation for final positions.',
      },
    );
  }
  return capPayload(data);
}

export function agentContract(
  deps: AgentToolDeps,
  version: 'agents-v1.3' | 'agents-v2' | 'agents-assistant',
) {
  const assistant = version === 'agents-assistant';
  const headers: Record<string, string> = assistant
    ? {}
    : { 'X-Predictefy-Agents-Contract': version };
  const basePath = assistant ? '/api/platform/v1/agents' : '/v1/agents';
  const live = version === 'agents-v1.3';
  const hardened = live || assistant;
  const secrets = deps.secrets ?? [];
  const redact = hardened ? liveRedactor(secrets) : secretRedactor(secrets);

  async function request(
    method: 'GET' | WriteMethod,
    path: string,
    options: { query?: Query; body?: unknown; key?: string },
  ) {
    assertToolDeadline();
    const { key: suppliedKey, ...params } = options;
    const requestHeaders: Record<string, string> = { ...headers };
    let scrub = redact;
    if (method !== 'GET') {
      const key = live && suppliedKey === undefined ? randomUUID() : suppliedKey;
      if (
        deps.readOnly !== false ||
        key === undefined ||
        !idempotencyKeyArg.safeParse(key).success
      ) {
        throw new Error('Agent write refused.');
      }
      requestHeaders['Idempotency-Key'] = key;
      // Only scrub actual per-request secrets: relay linkCode, MCP-generated UUID keys, or a
      // caller idempotencyKey that itself matches a secret/token pattern. Never feed plain
      // caller idempotencyKey values (like "r", "id", or "s") into liveRedactor, or sanitize
      // will erase matching JSON property names and corrupt normal response strings.
      if (hardened) {
        const linkCode = live && record(options.body) ? options.body.linkCode : undefined;
        const extraSecrets = [
          ...(typeof linkCode === 'string' ? [linkCode] : []),
          ...(live && suppliedKey === undefined ? [key] : []),
          ...(hasEmbeddedSecret(key) ? [key] : []),
        ];
        if (extraSecrets.length > 0) {
          scrub = liveRedactor([...secrets, ...extraSecrets]);
        }
      }
    }
    try {
      const { data } = await deps.request(method, basePath + path, {
        ...params,
        headers: requestHeaders,
      });
      return sanitize(data, scrub);
    } catch (error) {
      // Never forward upstream text, request identifiers or transport errors.
      const code =
        record(error) &&
        typeof error.code === 'string' &&
        /^[A-Z][A-Z_]{1,63}$/.test(error.code) &&
        !hidden(error.code) &&
        scrub(error.code) === error.code
          ? error.code
          : 'AGENT_REQUEST_FAILED';
      if (method === 'GET') throw new Error(code);
      const hint =
        suppliedKey === undefined
          ? 'A fresh key was generated. Check the current state before repeating this action.'
          : 'If retrying, use the same idempotencyKey.';
      throw new Error(code + '. ' + hint);
    }
  }

  const get = (path: string, query?: Query) => request('GET', path, { query });
  const write = (method: WriteMethod, path: string, key: string | undefined, body?: unknown) =>
    request(method, path, { key, ...(body === undefined ? {} : { body }) });
  const read = (path: string) => deps.run(async () => payload(await get(path)));
  const mutate = (method: WriteMethod, path: string, key: string | undefined, body?: unknown) =>
    deps.run(async () => payload(await write(method, path, key, body)));

  function list(tool: string, path: string, field: string, query: Query & { limit?: number }) {
    return deps.run(() =>
      fetchPageWithinBudget(
        async (limit) => {
          const result = await get(path, { ...query, limit });
          if (!record(result)) throw new Error('Invalid agent response.');
          const { [field]: rows, page, ...extra } = result;
          if (!Array.isArray(rows) || !record(page)) {
            throw new Error('Invalid agent page.');
          }
          return { ...extra, page, data: rows };
        },
        query.limit ?? 25,
        (page) => JSON.stringify(page),
        MAX_RESPONSE_BYTES,
        tool,
      ),
    );
  }

  return { read, mutate, list, get, write };
}
