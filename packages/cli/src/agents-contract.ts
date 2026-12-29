// The installed SDK only speaks agents-v1.2. Keep the newer contracts isolated from TA1.
import { InvalidArgumentError, type Command } from 'commander';
import { refuseFlagValues, refuseGlobalFlagValues, uuid } from './agents-args.js';
import { UsageError } from './args.js';
import { containsSecret, redactLiveText } from './commands/agents-live.js';
import type { CommandContext } from './commands/context.js';
import { isConfigSecretField } from './config-redact.js';
import { distinctKey, formatHuman, formatTable } from './output.js';

export type Fields = Record<string, unknown>;
export interface AgentContext extends CommandContext {
  baseUrl: () => string;
  key: () => Promise<string | undefined>;
  fetch: typeof fetch;
  userAgent: string;
  /** Register a value that the CLI's single output seam must mask from now on. */
  addSecret: (value: string | undefined) => void;
  /** Snapshot every configured secret registered in this CLI invocation. */
  knownSecrets?: () => readonly string[];
}

/** A signed-in Portal session: its origin, headers, and raw secrets to mask in responses. */
export interface PortalTransport {
  origin: string;
  headers: Record<string, string>;
  secrets?: readonly string[];
}

/** Decide, per command, whether a request goes to the Portal instead of the API. */
export type PortalResolver = (command: Command) => Promise<PortalTransport | undefined>;

type Request = { path: string } & (
  | { method: 'GET'; query?: Record<string, string | number> }
  | { method: 'POST' | 'PUT' | 'DELETE'; body?: Fields; idempotencyKey: string }
);

export function record(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function id(value: string): string {
  try {
    if (value === value.trim()) return uuid(value).toLowerCase();
  } catch (error) {
    if (!(error instanceof InvalidArgumentError)) throw error;
  }
  throw new UsageError('Expected a UUID without whitespace.');
}

export function hash(value: string): string {
  if (!/^[0-9a-f]{64}$/.test(value)) throw new UsageError('Expected a lowercase SHA-256 digest.');
  return value;
}

// A repeated option can silently replace a previously validated target, cap or key.
export function strictOptions(context: AgentContext, root: Command): void {
  refuseGlobalFlagValues(context.program, root);
  refuseFlagValues(root);
  function visit(command: Command) {
    for (const option of command.options) {
      const parse = option.parseArg;
      if (!parse) continue;
      option.argParser((value: string, previous: unknown) => {
        if (previous !== undefined) throw new UsageError(`Pass ${option.long} only once.`);
        try {
          return parse(value, previous);
        } catch (error) {
          // Commander would otherwise echo the rejected value, including private keys.
          if (error instanceof InvalidArgumentError)
            throw new UsageError(`${option.long} ${error.message}`);
          throw error;
        }
      });
    }
    command.commands.forEach(visit);
  }
  visit(root);
  root.hook('preAction', (_, command) => context.noVenueFilter(command, root.name()));
}

function safeValue(key: string, value: unknown, secrets: readonly string[]): unknown {
  if (
    isConfigSecretField(key) ||
    /(?:signature|idempotencykey|intentkey|linkcode|relaycode|pairingcode|credentialid|auth|keymaterial)$/i.test(
      key.replace(/[-_ ]/g, ''),
    )
  )
    return '[redacted]';
  if (typeof value !== 'string') return value;
  // The configured secrets go first, so neither the hash exemption below nor a prefix rule can
  // let them through. A 64-hex API key or session token echoed as `definitionHash` is still masked.
  if (containsSecret(value, secrets)) return redactLiveText(value, secrets);
  // Definition hashes are public approval inputs. A generic key scrubber hides 64 hex digits.
  if (/hash$/i.test(key) && /^[a-f0-9]{64}$/.test(value)) return value;
  return redactLiveText(value, secrets);
}

/** Field names are server text too. Rebuild each object so a token-shaped name such as
 *  `sk_...` or a configured secret itself cannot reach stdout as a JSON key. */
function safeKeys(value: unknown, secrets: readonly string[]): unknown {
  if (!record(value)) return value;
  const used = new Set<string>();
  return Object.fromEntries(
    Object.entries(value).map(([name, item]) => [
      distinctKey(redactLiveText(name, secrets), used),
      item,
    ]),
  );
}

export function table(data: Fields): string {
  return Object.entries(data)
    .map(([name, value]) => {
      if (Array.isArray(value) && value.every(record)) {
        const columns = [...new Set(value.flatMap((row) => Object.keys(row)))];
        return (
          name +
          '\n' +
          formatTable(
            columns,
            value.map((row) => columns.map((key) => row[key])),
          )
        );
      }
      if (record(value)) {
        // Preserve long hashes and diffs the user needs to review before approving.
        const rows = Object.entries(value);
        const long = rows.filter(([, item]) => typeof item === 'string' && item.length > 42);
        const short = rows.filter((row) => !long.includes(row));
        return (
          name +
          '\n' +
          (short.length ? formatTable(['field', 'value'], short) : '') +
          (long.length ? formatHuman(Object.fromEntries(long)) : '')
        );
      }
      return formatHuman({ [name]: value });
    })
    .join('');
}

/** The Portal mounts the same agent routes under this prefix and wraps data in { ok, data }. */
export const PORTAL_AGENTS_PREFIX = '/api/platform/v1/agents/';

export function agentDispatcher(
  context: AgentContext,
  contract: 'agents-v1.3' | 'agents-v2',
  portal?: PortalResolver,
) {
  return async (
    command: Command,
    request: Request,
    format = table,
    check?: { path: string; validate: (data: Fields) => void },
  ) => {
    // A Portal session wins over the API key. It is resolved before any request is built.
    const session = portal ? await portal(command) : undefined;
    let prefix: string;
    let auth: Record<string, string>;
    let baseSecrets: readonly string[];
    if (session) {
      prefix = session.origin + PORTAL_AGENTS_PREFIX;
      auth = session.headers;
      baseSecrets = session.secrets ?? [];
    } else {
      const origin = context.baseUrl();
      const key = await context.key();
      if (!key) throw new UsageError('An API key is required for Trading Agent Studio.');
      prefix = origin + '/v1/agents/';
      auth = { authorization: `Bearer ${key}`, 'X-Predictefy-Agents-Contract': contract };
      baseSecrets = [key];
    }
    const secrets: readonly string[] = [...baseSecrets, ...(context.knownSecrets?.() ?? [])];
    const json = command.optsWithGlobals<{ json?: boolean }>().json;
    async function send(input: Request, preview = false) {
      const url = new URL(prefix + input.path);
      const headers = new Headers({
        accept: 'application/json',
        'user-agent': context.userAgent,
        ...auth,
      });
      let body: string | undefined;
      if (input.method === 'GET') {
        for (const [name, value] of Object.entries(input.query ?? {}))
          url.searchParams.set(name, String(value));
      } else {
        headers.set('Idempotency-Key', input.idempotencyKey);
        // Portal decision routes parse a strict JSON object, so an empty write sends {}.
        const payload = input.body ?? (session ? {} : undefined);
        if (payload !== undefined) {
          headers.set('content-type', 'application/json');
          body = JSON.stringify(payload);
        }
      }
      const timeout = AbortSignal.timeout(30_000);
      let response: Response;
      let envelope: unknown;
      try {
        response = await context.fetch(url.href, {
          method: input.method,
          headers,
          body,
          redirect: 'error',
          signal: context.signal ? AbortSignal.any([context.signal, timeout]) : timeout,
        });
        envelope = JSON.parse(await response.text(), (name: string, value: unknown) =>
          safeKeys(safeValue(name, value, secrets), secrets),
        );
        if (!record(envelope)) throw new Error();
        const succeeded = session ? envelope.ok === true : envelope.success === true;
        if (response.ok && (!succeeded || !record(envelope.data))) throw new Error();
      } catch {
        const message =
          input.method === 'GET'
            ? 'Agent request failed.'
            : 'Outcome unconfirmed. Check state before retrying with the same idempotency key.';
        if (json) context.stdout(JSON.stringify({ success: false, error: { message } }) + '\n');
        else context.stderr(message + '\n');
        context.setExitCode(1);
        return;
      }
      if (!response.ok) {
        context.setExitCode(1);
        if (json) context.stdout(JSON.stringify(envelope) + '\n');
        else
          context.stderr(
            `Agent request failed (HTTP ${response.status})\n` +
              table(record(envelope.error) ? envelope.error : {}),
          );
        return;
      }
      if (!record(envelope.data)) return;
      if (!preview) context.stdout(json ? JSON.stringify(envelope) + '\n' : format(envelope.data));
      return envelope.data;
    }
    if (check) {
      const current = await send({ method: 'GET', path: check.path }, true);
      if (!current) return;
      check.validate(current);
    }
    await send(request);
  };
}
