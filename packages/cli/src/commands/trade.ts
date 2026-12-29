// `predictefy trade *` and `predictefy exec *` — guarded multi-venue hosted trading.
//
// VENUE SUPPORT IS NOT A LIST IN THIS FILE. Every trading verb first reads the server's
// venue registry (GET /v1/exec/venues) and allows exactly the venues whose row arms the
// requested verb. When a venue or verb is not armed the CLI reports that honestly and names
// the venues that ARE, so this surface can never drift ahead of, or behind, the deployment.
//
// SIGNING is local and env-only. PREDICTEFY_EVM_PRIVATE_KEY never enters argv, config.toml,
// a log line, or a request body — the SDK signer holds it in-process and only signatures
// leave. Which local signing path applies is decided by the venue the USER asked for, never
// by the shape of the artifact the server returned: an artifact that disagrees with --venue
// is refused, and an EIP-712 envelope is only signed after the SDK matches it against that
// venue's pinned exchange domain (CLOB_SIGNING_ENVELOPES). A server that returns some other
// struct — a token Permit, a Permit2 batch — gets a named refusal, not a signature.
import { Option } from 'commander';
import {
  CLOB_SIGNING_ENVELOPES,
  executionArtifactDigest,
  signClobOrder,
  type ClobTypedDataSigner,
  type ExecBuildOrderParams,
  type ExecDryRunBuild,
  type ExecSigner,
  type ExecutionDTO,
  type ExecVenueCapability,
} from '@predictefy/sdk';
import {
  addCursorOptions,
  additiveFields,
  idempotencyKey,
  keyValue,
  positiveNumber,
  probability,
  UsageError,
} from '../args.js';
import { formatTable } from '../output.js';
import { defined, requiredVenue, type CommandContext } from './context.js';
import { registerTradeDoctor } from './trade-doctor.js';
import { assertComparablePreview, assertL1Side, assertReplayMatches } from './trade-replay.js';

/** The signer the CLI builds from the local EVM key. ONE key, BOTH local signing paths:
 *  callable as an ExecSigner for Hyperliquid L1 artifacts, and a ClobTypedDataSigner for
 *  EIP-712 CLOB artifacts. `makeHyperliquidSigner` already returns exactly this shape. */
export type LocalSigner = ExecSigner & ClobTypedDataSigner & { readonly owner: string };

export interface TradeDependencies {
  env: NodeJS.ProcessEnv;
  home: string;
  loadTradingEnabled: (env: NodeJS.ProcessEnv, home: string) => Promise<boolean>;
  makeSigner: (options: { privateKey: string }) => LocalSigner;
}

interface OrderOptions {
  price?: number;
  /** Undefined unless the user passed --tif: only hyperliquid's builder accepts the field. */
  tif?: 'Alo' | 'Ioc' | 'Gtc';
  preview?: boolean;
  idempotencyKey?: string;
  idem?: string;
  field?: Record<string, unknown>;
}

function idemOption(): Option {
  return new Option('--idem <key>', 'alias for --idempotency-key')
    .argParser(idempotencyKey)
    .conflicts('idempotencyKey');
}

/** A lifecycle verb as the registry names it. */
type Verb = 'build' | 'submit' | 'cancel' | 'modify';

/** The venue whose native L1 agent envelope the local EVM key signs directly. */
const HYPERLIQUID = 'hyperliquid';

/** Hyperliquid numbers an outcome contract as this base + 10 * outcome + (YES ? 0 : 1). */
const HYPERLIQUID_OUTCOME_ASSET_BASE = 100_000_000;

/** The L1 contract number of a typed order, or undefined on a venue without native L1 orders. */
function l1OutcomeAsset(
  params: Pick<ExecBuildOrderParams, 'venue' | 'outcome' | 'outcomeSide'>,
): number | undefined {
  if (params.venue !== HYPERLIQUID) return undefined;
  const raw = typeof params.outcome === 'string' ? params.outcome : String(params.outcome);
  if (!/^\d+$/.test(raw)) {
    throw new UsageError(
      'hyperliquid marketId must be a non-negative base-10 integer when using --idempotency-key',
    );
  }
  const market = Number(raw);
  const asset =
    HYPERLIQUID_OUTCOME_ASSET_BASE + 10 * market + (params.outcomeSide === 'YES' ? 0 : 1);
  if (!Number.isSafeInteger(market) || !Number.isSafeInteger(asset)) {
    throw new UsageError(
      'hyperliquid marketId must be a safe non-negative integer when using --idempotency-key',
    );
  }
  return asset;
}

/** Only hyperliquid's builder takes `tif`; ten of the other paths hard-reject the key and
 *  pascal rejects the VALUE (its enum is GTC|GTT|IOC). The flag is therefore venue-scoped
 *  rather than translated — translating would invent an order the caller did not describe. */
const TIF_VENUE = HYPERLIQUID;

/** Venues whose builder does not take the CLI's generic order body at all. polymarket_us
 *  speaks marketId/outcomeId/side/type/amount, so every field this surface derives would be
 *  rejected; a named refusal beats a 400 that looks like an outage.
 *  Null-prototype: `--venue constructor` must miss, not inherit a match from Object.prototype. */
const GENERIC_BODY_UNSUPPORTED: Readonly<Record<string, string>> = Object.freeze(
  Object.assign(Object.create(null) as Record<string, string>, {
    polymarket_us:
      'its builder takes marketId/outcomeId/side/type/amount, not outcome/outcomeSide/isBuy/price/size/owner',
  }),
);

/** A venue-qualified outcome id whose last part is the outcome index: 0 is YES, 1 is NO. A builder
 *  that takes this id rejects a separate `outcomeSide`. The index is absent on a bare market id. */
const INDEXED_OUTCOME_ID = /^([a-z0-9_]+):(?:amm|ob):\d+:\d+(?::(-?\d+))?$/;

export function registerTrade(context: CommandContext, deps: TradeDependencies): void {
  const { program, client, remote, stdout, stderr } = context;

  /** Resolve the registry row for one venue and assert it arms every requested verb.
   *  `signing` additionally honors the gating the registry already publishes. */
  const requireArmed = async (
    venue: string,
    verbs: Verb[],
    signing = false,
  ): Promise<ExecVenueCapability> => {
    const rows = await (await client()).exec.execListVenues();
    const row = rows.find((entry) => entry.venue === venue);
    if (row?.gating?.armed !== true) throw new Error(notArmed(venue, rows, verbs));
    const missing = verbs.filter((verb) => row[verb] !== true);
    if (missing.length > 0) {
      throw new Error(
        `NOT_SUPPORTED: the execution service does not arm ${missing.join(' + ')} for ${venue}. ` +
          `${armedFor(rows, verbs)}`,
      );
    }
    // Gating the registry already knows about must refuse BEFORE a signature exists, not
    // after the venue rejects the submit.
    if (
      signing &&
      (typeof row.gating.geoRestricted !== 'boolean' ||
        typeof row.gating.artifactBounds !== 'boolean')
    ) {
      throw new Error(
        `NOT_SUPPORTED: incomplete signing checks for ${venue}. Nothing was signed or sent.`,
      );
    }
    if (signing && row.gating.geoRestricted !== false) {
      throw new Error(
        `NOT_SUPPORTED: ${venue} is geo-restricted for this deployment and will reject the ` +
          'submit. Nothing was signed or sent.',
      );
    }
    if (signing && row.gating.artifactBounds !== true) {
      throw new Error(
        `NOT_SUPPORTED: ${venue} is armed without artifact bounds, so the server cannot ` +
          're-derive the order it asked you to sign. Nothing was signed or sent.',
      );
    }
    return row;
  };

  const trade = program.command('trade').description('preview and submit guarded trades');

  trade.hook('preAction', (_trade, command) => {
    // Every trade action with a positional argument starts with its target ID.
    if (command.args[0] !== undefined && !command.args[0].trim()) {
      throw new UsageError(
        `${context.venue(command)} ${command.registeredArguments[0]!.name()} must not be blank`,
      );
    }
  });

  const addOrder = (name: 'buy' | 'sell') => {
    const command = trade
      .command(`${name} <marketId> <outcome> <size>`)
      .description(`${name} an outcome contract on any armed venue`);
    command.option('--price <price>', 'limit price in dollars', probability);
    command.addOption(
      new Option('--tif <tif>', 'time in force (hyperliquid only)').choices(['Alo', 'Ioc', 'Gtc']),
    );
    command.option('--preview', 'explicitly preview without signing or submitting');
    command.option(
      '--idempotency-key <key>',
      'your own id for this order; repeat it to get the same stored preview back',
      idempotencyKey,
    );
    command.addOption(idemOption());
    command.option(
      '--field <key=value>',
      'additive venue-shaped build field (repeatable)',
      keyValue,
    );
    command.action(async (marketId: string, outcome: string, size: string) => {
      const local = command.opts<OrderOptions>();
      const key = local.idempotencyKey ?? local.idem;
      const venue = requiredVenue(context, command, `trade ${name}`);
      const unsupported = GENERIC_BODY_UNSUPPORTED[venue];
      if (unsupported) {
        throw new UsageError(
          `NOT_SUPPORTED: the CLI's generic order body does not fit ${venue} — ${unsupported}. ` +
            `Use the REST API or the SDK for ${venue} orders.`,
        );
      }
      if (local.tif !== undefined && venue !== TIF_VENUE) {
        throw new UsageError(tifRefusal(venue));
      }
      const fields = additiveFields(local.field, `trade ${name}`);
      if (
        (local.tif !== undefined || venue === TIF_VENUE) &&
        Object.prototype.hasOwnProperty.call(fields, 'tif')
      ) {
        throw new UsageError(
          `--field cannot set tif on trade ${name} for ${venue}: use --tif to set time in force.`,
        );
      }
      const outcomeSide = binaryOutcome(outcome);
      const sideInId = idCarriesSide(venue, marketId, outcomeSide);
      const outcomeValue = outcomeId(marketId);
      const l1Asset =
        key !== undefined
          ? l1OutcomeAsset({ venue, outcome: outcomeValue, outcomeSide })
          : undefined;
      // Local gates and usage errors first: a disabled config must never cost a network call.
      // The signing key is read even for a preview because the artifact is built FOR that
      // account — its address is the only thing taken from the key, and nothing is signed.
      const privateKey = await requireTrading(deps, true);
      if (local.price === undefined) throw new UsageError('--price is required for a limit order');
      const contracts = orderSize(size);
      const row = await requireArmed(venue, ['build']);
      const signer = deps.makeSigner({ privateKey: privateKey! });
      const params = {
        ...fields,
        venue,
        outcome: outcomeValue,
        ...(sideInId ? {} : { outcomeSide }),
        isBuy: name === 'buy',
        price: local.price,
        size: contracts,
        ...(tradesWithoutWallet(row) ? {} : { owner: signer.owner }),
        ...defined({ tif: local.tif, idempotencyKey: key }),
      };

      const json = command.optsWithGlobals<{ json?: boolean }>().json ?? false;
      return remote(
        command,
        async () => {
          const { exec } = await client();
          // Only a caller key can return an earlier order. Hyperliquid's artifact is checked on its
          // own. Elsewhere the free dry run must pass FIRST: a build holds daily spend, so no order
          // is stored that could not be checked afterwards.
          let preview: ExecDryRunBuild | undefined;
          if (key !== undefined && venue !== HYPERLIQUID) {
            try {
              preview = (await exec.buildOrder({
                ...params,
                idempotencyKey: undefined,
                dryRun: true,
              })) as ExecDryRunBuild;
              assertComparablePreview(preview);
            } catch (error) {
              stderr(
                'The order check failed, so this command stored and sent no order. If you used ' +
                  'this key before, find that order with: ' +
                  `predictefy exec orders --status all --venue ${venue}\n`,
              );
              throw error;
            }
          }
          const built = persistedBuild((await exec.buildOrder(params)) as ExecutionDTO, venue);
          if (key !== undefined) {
            assertReplayMatches(built, params, preview, l1Asset);
          }
          if (json) stderr(confirmation(built, name));
          return built;
        },
        (value) => confirmation(value as ExecutionDTO, name),
      );
    });
  };
  addOrder('buy');
  addOrder('sell');

  const submit = trade
    .command('submit <executionId>')
    .description('sign and submit an exact persisted preview');
  submit.addOption(
    new Option('--side <side>', 'caller-confirmed order side').choices(['buy', 'sell']),
  );
  submit.option('--artifact-digest <digest>', 'digest printed by the persisted preview');
  submit.option('--idempotency-key <key>', 'your own id for this submit', idempotencyKey);
  submit.addOption(idemOption());
  submit.option('--yes', 'confirm signing and submission of this exact digest');
  submit.action(async (executionId: string) => {
    const local = submit.opts<{
      side?: 'buy' | 'sell';
      artifactDigest?: string;
      idempotencyKey?: string;
      idem?: string;
      yes?: boolean;
    }>();
    const expectedDigest = local.artifactDigest;
    if (!local.yes) throw new UsageError('trade submit requires --yes');
    if (!local.side) throw new UsageError('trade submit requires --side buy|sell');
    if (!expectedDigest || !/^0x[0-9a-fA-F]{64}$/.test(expectedDigest)) {
      throw new UsageError('trade submit requires --artifact-digest <0x-prefixed 32-byte digest>');
    }
    const venue = requiredVenue(context, submit, 'trade submit');
    const privateKey = await requireTrading(deps, true);
    await requireArmed(venue, ['submit'], true);
    const signer = deps.makeSigner({ privateKey: privateKey! });
    const json = submit.optsWithGlobals<{ json?: boolean }>().json ?? false;
    return remote(submit, async () => {
      const sdk = await client();
      const built = persistedBuild(await sdk.exec.fetchOrder({ venue, executionId }), venue);
      if (built.status !== 'built' || built.intent !== 'order') {
        throw new Error(
          `REFUSED: execution ${executionId} is not a built order. Nothing was signed or sent.`,
        );
      }
      const digest = executionArtifactDigest(built);
      if (digest.toLowerCase() !== expectedDigest.toLowerCase()) {
        throw new Error(
          `REFUSED: artifact digest does not match execution ${executionId}. ` +
            'Nothing was signed or sent.',
        );
      }
      (json ? stderr : stdout)(signing(built));
      return submitSigned(
        sdk,
        venue,
        built,
        signer,
        deps.env,
        { owner: signer.owner, isBuy: local.side === 'buy' },
        local.idempotencyKey ?? local.idem,
      );
    });
  });

  const cancel = trade.command('cancel <executionId>').description('cancel an execution');
  cancel.action(async (executionId: string) => {
    const venue = requiredVenue(context, cancel, 'trade cancel');
    requireLocalSigningVenue(venue, 'cancel');
    const privateKey = await requireTrading(deps, true);
    await requireArmed(venue, ['cancel'], true);
    const signer = deps.makeSigner({ privateKey: privateKey! });
    return remote(cancel, () =>
      client().then((sdk) => sdk.exec.cancelOrder({ venue, executionId }, signer)),
    );
  });

  const modify = trade.command('modify <executionId>').description('modify a resting execution');
  modify.option('--price <price>', 'replacement limit price', probability);
  modify.option('--size <size>', 'replacement size', positiveNumber);
  modify.option('--field <key=value>', 'additive venue-shaped modify field (repeatable)', keyValue);
  modify.action(async (executionId: string) => {
    const local = modify.opts<{ price?: number; size?: number; field?: Record<string, unknown> }>();
    const venue = requiredVenue(context, modify, 'trade modify');
    requireLocalSigningVenue(venue, 'modify');
    const changes = {
      ...defined({ price: local.price, size: local.size }),
      ...additiveFields(local.field, 'trade modify'),
    };
    if (Object.keys(changes).length === 0) {
      throw new UsageError('trade modify requires --price, --size, or --field');
    }
    const privateKey = await requireTrading(deps, true);
    await requireArmed(venue, ['modify'], true);
    const signer = deps.makeSigner({ privateKey: privateKey! });
    return remote(modify, () =>
      client().then((sdk) =>
        sdk.exec.modifyOrder(
          { venue, executionId, ...changes } as Parameters<typeof sdk.exec.modifyOrder>[0],
          signer,
        ),
      ),
    );
  });

  const status = trade.command('status <executionId>').description('fetch execution status');
  status.option('--refresh', 'refresh status from the venue before returning');
  status.action(async (executionId: string) => {
    const venue = requiredVenue(context, status, 'trade status');
    const local = status.opts<{ refresh?: boolean }>();
    // Reading status signs nothing, so it takes the same rule as `exec *`: the execution
    // origin must be configured, and nothing else.
    requireExecOrigin(deps);
    return remote(status, () =>
      client().then((sdk) =>
        local.refresh
          ? sdk.exec.refreshOrderStatus({
              venue,
              executionId,
              ...venueCredentials(deps.env, venue),
            } as Parameters<typeof sdk.exec.refreshOrderStatus>[0])
          : sdk.exec.fetchOrder({ venue, executionId }),
      ),
    );
  });

  registerTradeDoctor(
    context,
    trade,
    (venue) => venue === HYPERLIQUID || Boolean(CLOB_SIGNING_ENVELOPES[venue]),
  );
  registerExec(context, deps);
}

/** `predictefy exec *` — the read-only execution lifecycle surface. Reads sign nothing, so
 *  they take only the execution-origin requirement, exactly like `trade status`. */
function registerExec(context: CommandContext, deps: TradeDependencies): void {
  const { program, client, remote } = context;
  const exec = program
    .command('exec')
    .description('inspect the execution service: armed venues, orders, trades, positions, balance');

  const venues = exec.command('venues').description('list venues the execution service arms');
  venues.action(() => {
    requireExecOrigin(deps);
    return remote(
      venues,
      () => client().then((sdk) => sdk.exec.execListVenues()),
      formatVenueLanes,
    );
  });

  const orders = exec.command('orders').description('list stored executions');
  orders.addOption(
    new Option('--status <status>', 'lifecycle filter')
      .choices(['open', 'closed', 'all'])
      .default('open'),
  );
  addCursorOptions(orders);
  orders.action(() => {
    const local = orders.opts<{
      status: 'open' | 'closed' | 'all';
      limit?: number;
      cursor?: string;
    }>();
    const venue = requiredVenue(context, orders, 'exec orders');
    requireExecOrigin(deps);
    const params = { venue, ...defined({ limit: local.limit, cursor: local.cursor }) };
    return remote(orders, () =>
      client().then((sdk) =>
        local.status === 'open'
          ? sdk.exec.fetchOpenOrders(params)
          : local.status === 'closed'
            ? sdk.exec.fetchClosedOrders(params)
            : sdk.exec.fetchAllOrders(params),
      ),
    );
  });

  const list = (
    name: 'trades' | 'positions' | 'balance',
    description: string,
    call: (
      sdk: Awaited<ReturnType<typeof client>>,
      params: { venue: string; limit?: number; cursor?: string },
    ) => Promise<unknown>,
  ) => {
    const command = exec.command(name).description(description);
    if (name !== 'balance') addCursorOptions(command);
    command.action(() => {
      const local = command.opts<{ limit?: number; cursor?: string }>();
      const venue = requiredVenue(context, command, `exec ${name}`);
      requireExecOrigin(deps);
      return remote(command, () =>
        client().then((sdk) =>
          call(sdk, { venue, ...defined({ limit: local.limit, cursor: local.cursor }) }),
        ),
      );
    });
  };
  list('trades', 'list execution fills', (sdk, params) => sdk.exec.fetchMyTrades(params));
  list('positions', 'list execution positions', (sdk, params) => sdk.exec.fetchPositions(params));
  list('balance', 'show the execution account balance', (sdk, params) =>
    sdk.exec.fetchBalance(params),
  );
}

/** Sign the SERVER-BUILT artifact locally and submit it — the SDK buildSignSubmit flow,
 *  routed on the venue the USER asked for. The artifact never chooses its own signer. */
async function submitSigned(
  sdk: Awaited<ReturnType<CommandContext['client']>>,
  venue: string,
  built: ExecutionDTO,
  signer: LocalSigner,
  env: NodeJS.ProcessEnv,
  intent: { owner: string; isBuy: boolean },
  key: string | undefined,
): Promise<ExecutionDTO> {
  const unsigned = built.unsigned;
  // A server that returns an artifact stamped for another venue is either confused or
  // hostile. Either way it does not get a signature.
  const declared = record(unsigned)?.venue;
  if (typeof declared === 'string' && declared !== venue) {
    throw new Error(
      `REFUSED: --venue ${venue} but the execution service returned an artifact for ` +
        `'${declared}'. Nothing was signed or sent.`,
    );
  }
  if (venue === HYPERLIQUID) {
    assertL1Side(venue, unsigned, intent.isBuy);
    const signed = await signer(unsigned);
    return sdk.exec.submitOrder({
      venue,
      executionId: built.executionId,
      ...signedFields(signed),
      ...defined({ idempotencyKey: key }),
    });
  }
  if (CLOB_SIGNING_ENVELOPES[venue]) {
    // signClobOrder matches the envelope against this venue's pinned exchange domain and
    // the caller's own intent BEFORE any signature exists.
    const { signature } = await signClobOrder(unsigned, signer, { venue, ...intent });
    return sdk.exec.submitOrder({
      venue,
      executionId: built.executionId,
      signature,
      owner: signer.owner,
      // Venue API credentials the path requires at submit time — env-only, never argv.
      ...venueCredentials(env, venue),
      ...defined({ idempotencyKey: key }),
    });
  }
  throw new Error(localSigningRefusal(venue));
}

/** Refuse a venue whose lifecycle mutation the local EVM key cannot serve, naming what it
 *  CAN serve — instead of leaking the SDK signer's internal "can only sign hyperliquid". */
function requireLocalSigningVenue(venue: string, verb: 'cancel' | 'modify'): void {
  if (venue === HYPERLIQUID) return;
  throw new UsageError(
    `NOT_SUPPORTED: CLI signing for a ${venue} ${verb} is not implemented. The execution ` +
      `service builds ${verb} artifacts per venue, but only hyperliquid's is signable by the ` +
      'local EVM key today. Use the REST API or the SDK. Nothing was signed or sent.',
  );
}

function localSigningRefusal(venue: string): string {
  return (
    `NOT_SUPPORTED: ${venue} has no local signing path in this CLI. ` +
    'PREDICTEFY_EVM_PRIVATE_KEY is an EVM key: it signs Hyperliquid L1 order envelopes and the ' +
    `pinned EIP-712 CLOB envelopes of ${Object.keys(CLOB_SIGNING_ENVELOPES).sort().join(', ')}. ` +
    'Venues authenticating with venue-issued API credentials, or signing with a non-EVM key, ' +
    'are not signable from this command surface. Nothing was signed or sent.'
  );
}

/** Port of the SDK's `persistedBuildData` guard: a preview is not a submittable execution.
 *  Signing one produces a real signature over an order the server never persisted. */
function persistedBuild(built: ExecutionDTO, venue: string): ExecutionDTO {
  if ((built as unknown as { dryRun?: unknown }).dryRun === true) {
    throw new Error(
      `REFUSED: a ${venue} dry-run preview cannot be signed or submitted. Nothing was signed or sent.`,
    );
  }
  if (typeof built.executionId !== 'string' || !built.executionId.trim()) {
    throw new Error(
      `REFUSED: ${venue} returned a build with no persisted executionId, so there is nothing ` +
        'to submit it against. Nothing was signed or sent.',
    );
  }
  return built;
}

function tifRefusal(venue: string): string {
  if (venue === 'pascal') {
    return (
      '--tif is a hyperliquid order field. pascal has its own time-in-force vocabulary ' +
      "(GTC|GTT|IOC, uppercase) which this flag does NOT translate — 'Gtc' is not 'GTC'. " +
      'Omit --tif and let the pascal builder apply its own default.'
    );
  }
  return (
    `--tif is a hyperliquid order field; the ${venue} builder rejects the key outright. ` +
    'Omit --tif.'
  );
}

/** Venue API credentials come from the environment ONLY — never argv, where they would land
 *  in the process list, shell history, and CI logs. One variable per field:
 *  PREDICTEFY_VENUE_CRED_<VENUE>_<FIELD>, venue upper-cased with separators removed
 *  (polymarket_us -> POLYMARKETUS) and field SCREAMING_SNAKE (API_KEY -> apiKey). */
function venueCredentials(env: NodeJS.ProcessEnv, venue: string): Record<string, string> {
  const prefix = `PREDICTEFY_VENUE_CRED_${venue.toUpperCase().replace(/[^A-Z0-9]/g, '')}_`;
  const credentials: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (!name.startsWith(prefix) || !value?.trim()) continue;
    credentials[camelCase(name.slice(prefix.length))] = value.trim();
  }
  return credentials;
}

function camelCase(screamingSnake: string): string {
  return screamingSnake
    .toLowerCase()
    .replace(/_([a-z0-9])/g, (_match, character: string) => character.toUpperCase());
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function signedFields(value: unknown): Record<string, unknown> {
  return record(value) ?? { signedArtifact: value };
}

/** Every execution-service call needs its origin; only the SIGNING verbs take the two
 *  deliberate-friction gates on top. That single rule covers `exec *` and `trade status`
 *  alike, so no read is gated more tightly than its neighbour. */
function requireExecOrigin(deps: TradeDependencies): void {
  if (!deps.env.PREDICTEFY_EXEC_BASE_URL?.trim()) {
    throw new Error('the execution service requires PREDICTEFY_EXEC_BASE_URL');
  }
}

/** The three deliberate trading gates. They are unchanged by multi-venue support: only the
 *  venue restriction is gone. `signingKey` is false for reads, which sign nothing. */
async function requireTrading(
  deps: TradeDependencies,
  signingKey: boolean,
): Promise<string | undefined> {
  if (!(await deps.loadTradingEnabled(deps.env, deps.home))) {
    throw new Error('trading is disabled; set [trading] enabled = true in config.toml');
  }
  requireExecOrigin(deps);
  if (!signingKey) return undefined;
  const key = deps.env.PREDICTEFY_EVM_PRIVATE_KEY?.trim();
  if (!key) {
    throw new Error(
      'this verb requires PREDICTEFY_EVM_PRIVATE_KEY: the order is built for, and signed by, ' +
        'that account. A preview reads only its address and signs nothing.',
    );
  }
  return key;
}

function notArmed(venue: string, rows: ExecVenueCapability[], verbs: Verb[]): string {
  return `NOT_SUPPORTED: the execution service does not arm ${venue}. ${armedFor(rows, verbs)}`;
}

/** Always name what IS available, from the registry — never a message this file invented. */
function armedFor(rows: ExecVenueCapability[], verbs: Verb[]): string {
  const armed = rows
    .filter((row) => row.gating?.armed === true && verbs.every((verb) => row[verb] === true))
    .map((row) => row.venue);
  const label = verbs.join(' + ');
  return armed.length > 0
    ? `Venues arming ${label}: ${armed.join(', ')}.`
    : `No venue currently arms ${label}.`;
}

/** Safe unquoted CLI token: starts with alnum and contains no shell metacharacters or controls. */
const SAFE_SHELL_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

function isSafeShellToken(value: unknown): value is string {
  return typeof value === 'string' && SAFE_SHELL_TOKEN.test(value);
}

function confirmation(value: ExecutionDTO, side: 'buy' | 'sell'): string {
  const safeCommandTarget = isSafeShellToken(value.executionId) && isSafeShellToken(value.venue);
  // A reused --idempotency-key returns its original execution, which may be past the preview stage.
  if (value.status !== 'built') {
    const command = safeCommandTarget
      ? `Check it with: predictefy trade status ${value.executionId} --venue ${value.venue}\n`
      : 'Copyable status command omitted because the server returned an unexpected executionId or venue.\n';
    return (
      `This --idempotency-key already belongs to execution ${printable(value.executionId)} ` +
      `(status: ${printable(value.status)}). No new order was created.\n` +
      command
    );
  }
  const digest = executionArtifactDigest(value);
  const command = safeCommandTarget
    ? `Confirm this exact artifact with: predictefy trade submit ${value.executionId} ` +
      `--venue ${value.venue} --side ${side} --artifact-digest ${digest} --yes\n`
    : 'Copyable submit command omitted because the server returned an unexpected executionId or venue.\n';
  return `${artifact(value)}Nothing was signed or sent.\n${command}`;
}

/** The persisted artifact whose digest was confirmed in an earlier preview. */
function signing(value: unknown): string {
  return `${artifact(value)}Signing and submitting this artifact.\n`;
}

function artifact(value: unknown): string {
  const execution = value as ExecutionDTO;
  return (
    `Unsigned artifact:\n${JSON.stringify(execution.unsigned, null, 2)}\n` +
    `Bounds: notionalUsd=${execution.notionalUsd ?? 'unknown'} feeEstimate=${JSON.stringify(execution.feeEstimate)}\n` +
    `Artifact digest: ${executionArtifactDigest(execution)}\n` +
    warningSection((value as { warnings?: unknown }).warnings)
  );
}

/** Build advisories (funding shortfall, relay restriction) the user must see before confirming.
 *  The API sends strings; any other shape is still printed, and only an entry with no content at
 *  all is left out. */
function warningSection(warnings: unknown): string {
  const entries = Array.isArray(warnings) ? warnings : warnings == null ? [] : [warnings];
  const lines = entries.map(warningText).filter((text) => text !== '');
  if (lines.length === 0) return '';
  return `Warnings:\n${lines.map((line) => `  - ${line}\n`).join('')}`;
}

/** One printable line, or '' when the entry holds nothing to show. */
function warningText(entry: unknown): string {
  const { code, message } = record(entry) ?? {};
  const text = printable(typeof entry === 'string' ? entry : message);
  if (text) {
    const label = printable(code);
    return label ? `${label}: ${text}` : text;
  }
  // No usable message: show the whole entry, because its other fields may explain the problem.
  const serialized = typeof entry === 'string' ? '' : printable(JSON.stringify(entry));
  return serialized === '{}' || serialized === '[]' ? '' : serialized;
}

/** Server text must not move the cursor or reorder the confirmation around it. */
function printable(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').trim();
}

function formatVenueLanes(value: unknown): string {
  const rows = (value as ExecVenueCapability[]) ?? [];
  return formatTable(
    ['venue', 'build', 'submit', 'cancel', 'modify', 'redeem', 'geoRestricted'],
    rows.map((row) => [
      row.venue,
      row.build,
      row.submit,
      row.cancel,
      row.modify,
      row.redeem,
      row.gating?.geoRestricted,
    ]),
  );
}

/** Convert numeric IDs only when the number preserves both precision and spelling. */
function outcomeId(value: string): string | number {
  if (!/^\d+$/.test(value)) return value;
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) && String(numeric) === value ? numeric : value;
}

/** Commander reports parser errors only while it parses flags, so a bad positional size thrown as
 *  one from inside the action would exit 2 with no message. */
function orderSize(value: string): number {
  try {
    return positiveNumber(value);
  } catch {
    throw new UsageError('size must be a positive number');
  }
}

function binaryOutcome(value: string): 'YES' | 'NO' {
  const normalized = value.toUpperCase();
  if (normalized !== 'YES' && normalized !== 'NO') {
    throw new UsageError('outcome must be YES or NO');
  }
  return normalized;
}

/** True when the id itself names the side, so `outcomeSide` must stay off the wire. The server then
 *  never sees the typed side, so an id that contradicts it is refused here instead of building the
 *  opposite outcome. */
function idCarriesSide(venue: string, id: string, side: 'YES' | 'NO'): boolean {
  const match = INDEXED_OUTCOME_ID.exec(id);
  if (match?.[1] !== venue) return false;
  const index = side === 'YES' ? '0' : '1';
  if (match[2] !== index) {
    throw new UsageError(
      `a ${side} order on ${venue} needs an outcome id ending in :${index} ` +
        '(<venue>:ob:<networkId>:<marketId>:<index>, where 0 is YES and 1 is NO). ' +
        'Nothing was built, signed or sent.',
    );
  }
  return true;
}

/** Every credential kind the registry publishes except wallet_signer. An unlisted kind keeps `owner`. */
const NON_WALLET_CREDENTIAL_KINDS: ReadonlySet<unknown> = new Set([
  'venue_api_key',
  'venue_api_secret',
  'venue_api_passphrase',
  'session_token',
  'oauth_client_pair',
  'access_token',
  'none',
]);

/** The registry lists a wallet_signer credential for every venue whose orders belong to a wallet.
 *  Builders without one authenticate with venue-issued keys and reject `owner` as an unknown field.
 *  A row whose requirements are missing, malformed or unrecognized proves nothing, so it keeps
 *  `owner`. An empty list is valid: caller-signed venues publish no body credential. */
function tradesWithoutWallet(row: ExecVenueCapability): boolean {
  const credentials: unknown = record(row.requirements)?.credentials;
  if (!Array.isArray(credentials)) return false;
  // Array.from visits holes too, which `every` would skip.
  return Array.from(credentials, (entry) => record(entry)?.kind).every((kind) =>
    NON_WALLET_CREDENTIAL_KINDS.has(kind),
  );
}
