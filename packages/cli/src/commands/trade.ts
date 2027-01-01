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
  type ExecClient,
  type ExecDryRunBuild,
  type ExecGeminiBuildOrderParams,
  type ExecKalshiCallerSignedParams,
  type ExecNovigCallerSignedParams,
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
import {
  accountCredentials,
  apiKeyAuth,
  assertBookSide,
  assertV3Buy,
  binaryOutcome,
  catalogOutcome,
  credentials,
  idCarriesSide,
  isPermitVenue,
  orderSize,
  outcomeId,
  signPermit,
  signPoolOrder,
  submitTransit,
  tradesWithoutWallet,
  transitCredentials,
  v3Auth,
  validateTargetId,
  venueOrder,
} from './trade-venue-builders.js';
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
  geminiVenue: ExecGeminiBuildOrderParams['venue'];
  kalshiVenue: ExecKalshiCallerSignedParams['venue'];
  novigVenue: ExecNovigCallerSignedParams['venue'];
}

interface OrderOptions {
  price?: number;
  /** Undefined unless the user passed --tif: only hyperliquid's builder accepts the field. */
  tif?: 'Alo' | 'Ioc' | 'Gtc';
  owner?: string;
  funder?: string;
  preview?: boolean;
  idempotencyKey?: string;
  idem?: string;
  field?: Record<string, unknown>;
}

interface CancelOptions {
  owner?: string;
  idempotencyKey?: string;
  idem?: string;
  preview?: boolean;
  dryRun?: boolean;
  yes?: boolean;
}

const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const ZERO_ADDRESS_RE = /^0x0{40}$/i;
/** Strict EVM address parser for --owner and --funder flags. Never echoes the rejected value. */
function evmAddress(flag: '--owner' | '--funder'): (value: string) => string {
  return (value: string): string => {
    if (value.length !== 42 || !EVM_ADDRESS_RE.test(value) || ZERO_ADDRESS_RE.test(value)) {
      throw new UsageError(`${flag} must be a non-zero 0x-prefixed 40-hex EVM address`);
    }
    return value;
  };
}

/** Resolve owner with CLI flag > env venue owner > local signer EOA precedence. */
function resolveOwner(
  flagOwner: string | undefined,
  envOwner: string | undefined,
  signerOwner: string,
): string {
  if (flagOwner !== undefined) return flagOwner;
  if (envOwner !== undefined) return evmAddress('--owner')(envOwner);
  return signerOwner;
}

// The SDK pins the Base Safe order by its question id and intent, separately from side-based orders.
function usesPredSafe(venue: string): boolean {
  const envelope = CLOB_SIGNING_ENVELOPES[venue];
  return envelope?.chainId === 8453 && envelope.encodedType.includes('bytes32 questionId,');
}

/** Resolve and validate order owner consistently across preview (buy/sell) and submit. */
function resolveOrderOwner(options: {
  venue: string;
  flagOwner: string | undefined;
  envOwner: string | undefined;
  flagFunder: string | undefined;
  signerOwner: string;
}): string {
  const resolvedOwner = resolveOwner(options.flagOwner, options.envOwner, options.signerOwner);
  const sameSigner = resolvedOwner.toLowerCase() === options.signerOwner.toLowerCase();
  if (usesPredSafe(options.venue) && sameSigner) {
    throw new UsageError('Use --owner to specify a Safe distinct from the signing EOA.');
  }
  if (options.venue === HYPERLIQUID && !sameSigner) {
    throw new UsageError(`--owner must match the local signing account on ${HYPERLIQUID}`);
  }
  if (
    options.flagFunder !== undefined &&
    resolvedOwner.toLowerCase() === options.flagFunder.toLowerCase()
  ) {
    throw new UsageError('--funder must differ from the order owner');
  }
  return resolvedOwner;
}

function resolveHostedCancelOwner(
  venue: string,
  flagOwner: string | undefined,
  envOwner: string | undefined,
  deps: TradeDependencies,
  required: boolean,
): string | undefined {
  if (flagOwner !== undefined) return flagOwner;
  if (envOwner !== undefined) return evmAddress('--owner')(envOwner);
  const privateKey = deps.env.PREDICTEFY_EVM_PRIVATE_KEY?.trim();
  if (privateKey) return deps.makeSigner({ privateKey }).owner;
  if (required) {
    throw new Error(
      `trade cancel for ${venue} requires --owner <address> or PREDICTEFY_EVM_PRIVATE_KEY`,
    );
  }
  return undefined;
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

const TIF_VENUE = HYPERLIQUID;

// The registry arms each verb. Only the requested venue selects the wire protocol.
function walletlessLane(venue: string, deps: TradeDependencies) {
  if (venue === deps.novigVenue) return { venue, kind: 'v3' } as const;
  if (venue === deps.kalshiVenue) return { venue, kind: 'api-key-id' } as const;
  if (venue === deps.geminiVenue) return { venue, kind: 'api-key-pair' } as const;
  if (venue === 'polymarket_us') return { venue, kind: 'long-short' } as const;
  return undefined;
}

function venueCredentials(deps: TradeDependencies, venue: string, row?: ExecVenueCapability) {
  return transitCredentials(deps.env, venue, walletlessLane(venue, deps)?.kind, row);
}

async function refreshStatus(
  exec: ExecClient,
  venue: string,
  executionId: string,
  deps: TradeDependencies,
) {
  const fields = credentials(deps.env, venue);
  const lane = walletlessLane(venue, deps);
  let row: ExecVenueCapability | undefined;
  if (lane?.kind === 'api-key-id' && (fields.privateKey || fields.privateKeyPem)) {
    row = (await exec.execListVenues()).find((entry) => entry.venue === venue);
    if (row?.submissionAuth === 'caller-signed' || fields.privateKey) {
      const auth = await apiKeyAuth(fields);
      return exec.refreshKalshiCallerSigned({ venue: lane.venue, executionId, ...auth });
    }
  }
  if (lane?.kind === 'v3' && (fields.keyId || !fields.callerAccessToken)) {
    const auth = await v3Auth(fields);
    return exec.refreshNovigCallerSigned({ venue: lane.venue, executionId, ...auth });
  }
  return exec.refreshOrderStatus({
    venue,
    executionId,
    ...venueCredentials(deps, venue, row),
  } as Parameters<typeof exec.refreshOrderStatus>[0]);
}

async function submitWalletless(
  exec: ExecClient,
  row: ExecVenueCapability,
  built: ExecutionDTO,
  deps: TradeDependencies,
  side: string,
  outcomeSide?: 'YES' | 'NO',
  idempotencyKey?: string,
) {
  const { venue } = row;
  const { executionId } = built;
  const unsigned = record(built.unsigned);
  if (!unsigned) throw new Error('REFUSED: missing order artifact.');
  const fields = credentials(deps.env, venue);
  const lane = walletlessLane(venue, deps);
  const order = { executionId, ...defined({ idempotencyKey }) };
  const callerSigned = row.submissionAuth === 'caller-signed';
  if (lane?.kind === 'v3' && (callerSigned || fields.keyId || !fields.callerAccessToken)) {
    assertV3Buy(unsigned, side);
    const auth = await v3Auth(fields);
    return exec.submitNovigCallerSigned({ venue: lane.venue, ...order, ...auth });
  }
  if (lane?.kind === 'api-key-id') {
    assertBookSide(unsigned, side, outcomeSide, record(built)?.side);
    if (callerSigned) {
      const auth = await apiKeyAuth(fields);
      return exec.submitKalshiCallerSigned({ venue: lane.venue, ...order, ...auth });
    }
  }
  if (callerSigned) throw new Error('Unsupported caller signing protocol.');
  return submitTransit(exec, lane?.kind, { venue, ...order }, unsigned, fields, side);
}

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

  async function orderAccount(venue: string, verb: 'build' | 'submit', flags: OrderOptions) {
    await requireTrading(deps, false);
    function wallet() {
      const signer = deps.makeSigner({ privateKey: evmKey(deps.env) });
      const creds = venueCredentials(deps, venue);
      const owner = resolveOrderOwner({
        venue,
        flagOwner: flags.owner,
        flagFunder: flags.funder,
        signerOwner: signer.owner,
        envOwner: creds.owner ?? (usesPredSafe(venue) ? creds.safeAddress : undefined),
      });
      return { signer, owner };
    }
    // Preserve local rejection of a mismatched L1 account before contacting execution.
    const local = venue === HYPERLIQUID ? wallet() : undefined;
    const row = await requireArmed(venue, [verb], verb === 'submit');
    if (tradesWithoutWallet(row) || isPermitVenue(venue)) {
      if (flags.owner !== undefined || flags.funder !== undefined) {
        throw new UsageError(
          `--owner and --funder are not supported on ${venue}, which does not use a wallet signer`,
        );
      }
      return { row, wallet: undefined };
    }
    return { row, wallet: local ?? wallet() };
  }

  const trade = program.command('trade').description('preview and submit guarded trades');

  trade.hook('preAction', (_trade, command) => {
    // Every trade action with a positional argument starts with its target ID.
    const target = command.args[0];
    if (target !== undefined) {
      const argName = command.registeredArguments[0]?.name() ?? 'id';
      validateTargetId(target, argName, context.venue(command));
    }
  });

  const addOrder = (name: 'buy' | 'sell') => {
    const command = trade
      .command(`${name} <marketId> <outcome> <size>`)
      .description(`${name} an outcome contract on any armed venue`);
    command.addHelpText(
      'after',
      'Use a catalog outcome ID for limit orders that require one. V3 sells require --field oppositeOutcomeId=<id> and confirm a complementary buy.',
    );
    command.option('--price <price>', 'limit price in dollars', probability);
    command.addOption(
      new Option('--tif <tif>', 'time in force (hyperliquid only)').choices(['Alo', 'Ioc', 'Gtc']),
    );
    command.option(
      '--owner <address>',
      'smart-account, Safe, or EOA owner address',
      evmAddress('--owner'),
    );
    command.option(
      '--funder <address>',
      'deposit wallet or proxy funder address',
      evmAddress('--funder'),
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
      if (local.tif !== undefined && venue !== TIF_VENUE) {
        throw new UsageError(tifRefusal(venue));
      }
      if (local.funder !== undefined && venue === HYPERLIQUID) {
        throw new UsageError(`--funder is not supported on ${HYPERLIQUID}`);
      }
      if (
        local.owner !== undefined &&
        local.funder !== undefined &&
        local.owner.toLowerCase() === local.funder.toLowerCase()
      ) {
        throw new UsageError('--funder must differ from --owner');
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
      const protocol = walletlessLane(venue, deps)?.kind;
      const outcomeSide = catalogOutcome(protocol) ? undefined : binaryOutcome(outcome);
      const sideInId = outcomeSide && idCarriesSide(venue, marketId, outcomeSide);
      const outcomeValue = outcomeId(marketId);
      const l1Asset =
        key !== undefined
          ? l1OutcomeAsset({ venue, outcome: outcomeValue, outcomeSide })
          : undefined;
      if (local.price === undefined) throw new UsageError('--price is required for a limit order');
      const contracts = orderSize(size);
      const order = {
        venue,
        protocol,
        marketId,
        outcome,
        side: name,
        price: local.price,
        size: contracts,
      };
      const special = venueOrder(order, fields, deps.env);
      const { wallet } = await orderAccount(venue, 'build', local);
      const safe = usesPredSafe(venue);
      if (safe) delete fields.safeAddress;
      const params = {
        ...(special ?? {
          ...fields,
          outcome: outcomeValue,
          ...(sideInId ? {} : { outcomeSide }),
          isBuy: name === 'buy',
          price: local.price,
          size: contracts,
        }),
        venue,
        ...(wallet
          ? { owner: wallet.owner, ...(safe ? { signer: wallet.signer.owner } : {}) }
          : {}),
        ...defined({ funder: local.funder, tif: local.tif, idempotencyKey: key }),
      };
      const confirmSide = protocol === 'v3' ? 'buy' : name;
      if (confirmSide !== name)
        stderr(
          'V3 only buys. This preview buys the opposite outcome at the complementary price.\n',
        );
      const json = command.optsWithGlobals<{ json?: boolean }>().json ?? false;
      const confirmFlags = {
        owner: local.owner,
        funder: local.funder,
        outcomeSide: isPermitVenue(venue) || protocol === 'api-key-id' ? outcomeSide : undefined,
      };
      let builtOrder: ExecutionDTO | undefined;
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
              preview = await exec.buildOrder({
                ...params,
                idempotencyKey: undefined,
                dryRun: true,
              });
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
          const built = persistedBuild(await exec.buildOrder(params), venue);
          if (key !== undefined) {
            assertReplayMatches(built, params, preview, l1Asset);
          }
          builtOrder = built;
          if (json) stderr(confirmation(built, confirmSide, confirmFlags));
          return built;
        },
        (value) =>
          builtOrder ? confirmation(builtOrder, confirmSide, confirmFlags) : artifact(value),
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
  submit.option('--outcome-side <side>', 'confirmed outcome (YES or NO)', binaryOutcome);
  submit.option('--artifact-digest <digest>', 'digest printed by the persisted preview');
  submit.option(
    '--owner <address>',
    'smart-account, Safe, or EOA owner address',
    evmAddress('--owner'),
  );
  submit.option(
    '--funder <address>',
    'deposit wallet or proxy funder address',
    evmAddress('--funder'),
  );
  submit.option('--idempotency-key <key>', 'your own id for this submit', idempotencyKey);
  submit.addOption(idemOption());
  submit.option('--yes', 'confirm signing and submission of this exact digest');
  submit.action(async (executionId: string) => {
    const local = submit.opts<{
      side?: 'buy' | 'sell';
      artifactDigest?: string;
      outcomeSide?: 'YES' | 'NO';
      owner?: string;
      funder?: string;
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
    if (local.funder !== undefined && venue === HYPERLIQUID) {
      throw new UsageError(`--funder is not supported on ${HYPERLIQUID}`);
    }
    if (
      local.owner !== undefined &&
      local.funder !== undefined &&
      local.owner.toLowerCase() === local.funder.toLowerCase()
    ) {
      throw new UsageError('--funder must differ from --owner');
    }
    const { row, wallet } = await orderAccount(venue, 'submit', local);
    const { side, outcomeSide } = local;
    const json = submit.optsWithGlobals<{ json?: boolean }>().json ?? false;
    return remote(submit, async () => {
      const sdk = await client();
      const built = persistedBuild(await sdk.exec.fetchOrder({ venue, executionId }), venue);
      if (
        built.executionId !== executionId ||
        built.venue !== venue ||
        built.status !== 'built' ||
        built.intent !== 'order'
      ) {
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
      const idempotencyKey = local.idempotencyKey ?? local.idem;
      const declared = record(built.unsigned)?.venue;
      // A mismatched venue must never receive a signature or transit credentials.
      if (declared !== undefined && declared !== venue) {
        throw new Error(
          `REFUSED: --venue ${venue} but the execution service returned an artifact for '${declared}'. Nothing was signed or sent.`,
        );
      }
      (json ? stderr : stdout)(signing(built));
      if (isPermitVenue(venue)) {
        const signed = await signPermit(
          built.unsigned,
          deps.env,
          side === 'buy',
          outcomeSide ?? 'YES',
        );
        const params = { venue, executionId, ...signed, ...defined({ idempotencyKey }) };
        return sdk.exec.submitOrder(params);
      }
      if (!wallet)
        return submitWalletless(sdk.exec, row, built, deps, side, outcomeSide, idempotencyKey);
      const intent = {
        owner: wallet.owner,
        isBuy: side === 'buy',
        ...defined({ funder: local.funder }),
      };
      return submitSigned(sdk, venue, built, wallet.signer, deps, intent, idempotencyKey);
    });
  });

  const cancel = trade.command('cancel <executionId>').description('cancel an execution');
  cancel.option(
    '--owner <address>',
    'owner address for hosted cancel authorization',
    evmAddress('--owner'),
  );
  cancel.option('--idempotency-key <key>', 'your own id for this cancel', idempotencyKey);
  cancel.addOption(idemOption());
  cancel.addOption(
    new Option('--preview', 'build the unsigned cancel without relaying or submitting')
      .conflicts('yes')
      .conflicts('dryRun'),
  );
  cancel.addOption(
    new Option('--dry-run', 'alias for --preview').conflicts('yes').conflicts('preview'),
  );
  cancel.option('--yes', 'confirm relaying a hosted cancel to the venue');
  cancel.action(async (executionId: string) => {
    const local = cancel.opts<CancelOptions>();
    const key = local.idempotencyKey ?? local.idem;
    const previewOnly = Boolean(local.preview || local.dryRun);
    const venue = requiredVenue(context, cancel, 'trade cancel');
    const json = cancel.optsWithGlobals<{ json?: boolean }>().json ?? false;

    if (venue === HYPERLIQUID) {
      if (local.owner !== undefined) {
        throw new UsageError(
          `--owner is not supported for ${HYPERLIQUID} cancel; ${HYPERLIQUID} signs with PREDICTEFY_EVM_PRIVATE_KEY`,
        );
      }
      const privateKey = await requireTrading(deps, true);
      await requireArmed(venue, ['cancel'], !previewOnly);
      if (previewOnly) {
        return remote(
          cancel,
          async () => {
            const sdk = await client();
            const built = persistedCancel(
              await sdk.exec.buildCancel({
                venue,
                executionId,
                ...defined({ idempotencyKey: key }),
              }),
              venue,
            );
            const target = await sdk.exec.fetchOrder({ venue, executionId });
            assertCancelTargetsOrder(built, target, venue, executionId);
            if (json) stderr(cancelConfirmation(built, executionId, venue, undefined, key));
            return built;
          },
          (value) => cancelConfirmation(value, executionId, venue, undefined, key),
        );
      }
      const signer = deps.makeSigner({ privateKey: privateKey! });
      return remote(cancel, () =>
        client().then((sdk) =>
          sdk.exec.cancelOrder({ venue, executionId, ...defined({ idempotencyKey: key }) }, signer),
        ),
      );
    }

    // Credentialed / hosted CLOB cancel (build unsigned cancel intent, then unsigned relay).
    await requireTrading(deps, false);
    const confirmRelay = Boolean(local.yes) && !previewOnly;
    const row = await requireArmed(
      venue,
      confirmRelay ? ['cancel', 'submit'] : ['cancel'],
      confirmRelay,
    );
    const withoutWallet = tradesWithoutWallet(row);
    if (withoutWallet && local.owner !== undefined) {
      throw new UsageError(
        `--owner is not supported on ${venue}, which does not use a wallet signer`,
      );
    }
    const envCreds = venueCredentials(deps, venue, row);
    const { owner: envOwner, signature: _ignoredSignature, ...safeCreds } = envCreds;
    const resolvedOwner = withoutWallet
      ? undefined
      : resolveHostedCancelOwner(venue, local.owner, envOwner, deps, confirmRelay);

    return remote(
      cancel,
      async () => {
        const sdk = await client();
        const built = persistedCancel(
          await sdk.exec.buildCancel({
            venue,
            executionId,
            ...defined({ idempotencyKey: key }),
          }),
          venue,
        );
        assertUnsignedRelayCancel(built.unsigned, venue);
        assertCancelOwnerMatches(built.unsigned, resolvedOwner);
        const target = await sdk.exec.fetchOrder({ venue, executionId });
        assertCancelTargetsOrder(built, target, venue, executionId);

        // Idempotent replay that already progressed is returned as-is without re-submitting.
        if (built.status !== 'built') {
          if (json && !confirmRelay) {
            stderr(cancelConfirmation(built, executionId, venue, local.owner, key));
          }
          return built;
        }

        if (!confirmRelay) {
          if (json) stderr(cancelConfirmation(built, executionId, venue, local.owner, key));
          return built;
        }

        (json ? stderr : stdout)(relayingCancel(built));
        try {
          return await sdk.exec.submitOrder({
            ...safeCreds,
            venue,
            executionId: built.executionId,
            ...(resolvedOwner === undefined ? {} : { owner: resolvedOwner }),
            ...defined({ idempotencyKey: key }),
          });
        } catch (error) {
          stderr(cancelUnknownOutcomeHint(built.executionId, venue));
          throw error;
        }
      },
      confirmRelay
        ? undefined
        : (value) => cancelConfirmation(value, executionId, venue, local.owner, key),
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
    requireExecOrigin(deps);
    return remote(status, async () => {
      const { exec } = await client();
      return local.refresh
        ? refreshStatus(exec, venue, executionId, deps)
        : exec.fetchOrder({ venue, executionId });
    });
  });

  registerTradeDoctor(
    context,
    trade,
    (venue) => venue === HYPERLIQUID || Boolean(CLOB_SIGNING_ENVELOPES[venue]),
  );
  registerExec(context, deps, trade);
}

/** `predictefy exec *` — the read-only execution lifecycle surface. Reads sign nothing, so
 *  they take only the execution-origin requirement, exactly like `trade status`. */
function registerExec(
  context: CommandContext,
  deps: TradeDependencies,
  trade: CommandContext['program'],
): void {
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
    parent: typeof exec,
    name: 'trades' | 'positions' | 'balance',
    description: string,
    call: (
      sdk: Awaited<ReturnType<typeof client>>,
      params: { venue: string; limit?: number; cursor?: string },
    ) => Promise<unknown>,
  ) => {
    // Keep account reads listed under exec. Trade also accepts both aliases.
    const command = parent.command(name, { hidden: parent === trade }).description(description);
    if (name !== 'balance') addCursorOptions(command);
    command.action(() => {
      const local = command.opts<{ limit?: number; cursor?: string }>();
      const venue = requiredVenue(context, command, `${parent.name()} ${name}`);
      requireExecOrigin(deps);
      return remote(command, () =>
        client().then((sdk) =>
          call(sdk, {
            venue,
            ...defined({ limit: local.limit, cursor: local.cursor }),
            ...(name === 'trades' ? {} : accountCredentials(venueCredentials(deps, venue))),
          }),
        ),
      );
    });
  };
  list(exec, 'trades', 'list execution fills', (sdk, params) => sdk.exec.fetchMyTrades(params));
  for (const parent of [trade, exec]) {
    list(parent, 'positions', 'list execution positions', (sdk, params) =>
      sdk.exec.fetchPositions(params),
    );
    list(parent, 'balance', 'show the execution account balance', (sdk, params) =>
      sdk.exec.fetchBalance(params),
    );
  }
}

/** Sign the SERVER-BUILT artifact locally and submit it — the SDK buildSignSubmit flow,
 *  routed on the venue the USER asked for. The artifact never chooses its own signer. */
async function submitSigned(
  sdk: Awaited<ReturnType<CommandContext['client']>>,
  venue: string,
  built: ExecutionDTO,
  signer: LocalSigner,
  deps: TradeDependencies,
  intent: { owner: string; isBuy: boolean; funder?: string },
  key: string | undefined,
): Promise<ExecutionDTO> {
  const unsigned = built.unsigned;
  const signedTransaction = await signPoolOrder(venue, unsigned, intent, signer.owner, deps.env);
  if (signedTransaction) {
    return sdk.exec.submitOrder({
      venue,
      executionId: built.executionId,
      signedTransaction,
      owner: intent.owner,
      ...defined({ idempotencyKey: key }),
    });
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
    const safeCreds = venueCredentials(deps, venue);
    const safe = usesPredSafe(venue);
    if (safe) {
      delete safeCreds.safeAddress;
      delete safeCreds.signer;
      const maker = record(record(unsigned)?.message)?.maker;
      if (typeof maker !== 'string' || maker.toLowerCase() !== intent.owner.toLowerCase()) {
        throw new Error('REFUSED: Order maker does not match the requested Safe owner.');
      }
    }
    // The SDK checks the pinned signer and wraps smart-account orders in Kernel.
    const owner = safe ? signer.owner : intent.owner;
    const { signature } = await signClobOrder(unsigned, signer, { venue, ...intent, owner });
    return sdk.exec.submitOrder({
      // Venue API credentials the path requires at submit time: env-only, never argv.
      ...safeCreds,
      venue,
      executionId: built.executionId,
      signature,
      owner: intent.owner,
      ...defined({ idempotencyKey: key }),
    });
  }
  throw new Error(localSigningRefusal(venue));
}

/** Refuse a venue whose lifecycle mutation the local EVM key cannot serve, naming what it
 *  CAN serve -- instead of leaking the SDK signer's internal "can only sign hyperliquid". */
function requireLocalSigningVenue(venue: string, verb: 'modify'): void {
  if (venue === HYPERLIQUID) return;
  throw new UsageError(
    `NOT_SUPPORTED: CLI signing for a ${venue} ${verb} is not implemented. The execution ` +
      `service builds ${verb} artifacts per venue, but only hyperliquid's is signable by the ` +
      'local EVM key today. Use the REST API or the SDK. Nothing was signed or sent.',
  );
}

/** Validate a server-built cancel execution before previewing or relaying it. */
function persistedCancel(built: ExecutionDTO, venue: string): ExecutionDTO {
  const checked = persistedBuild(built, venue);
  if (checked.venue !== venue) {
    throw new Error(
      `REFUSED: --venue ${venue} but the execution service returned a cancel for ` +
        `'${printable(checked.venue)}'. Nothing was signed or sent.`,
    );
  }
  if (checked.intent !== 'cancel') {
    throw new Error(
      `REFUSED: execution ${printable(checked.executionId)} is a ${printable(checked.intent)}, ` +
        'not a cancel. Nothing was signed or sent.',
    );
  }
  const declared = record(checked.unsigned)?.venue;
  if (typeof declared === 'string' && declared !== venue) {
    throw new Error(
      `REFUSED: --venue ${venue} but the execution service returned an artifact for ` +
        `'${printable(declared)}'. Nothing was signed or sent.`,
    );
  }
  return checked;
}

/** Refuse cancel artifacts that require client-side signing or raw tx broadcast. */
function assertUnsignedRelayCancel(unsigned: unknown, venue: string): void {
  const payload = record(unsigned);
  if (!payload) return;
  const requiresSignature =
    payload.mode === 'onchain' ||
    payload.rawTransaction !== undefined ||
    payload.unsignedTransaction !== undefined ||
    payload.typedData !== undefined ||
    (payload.domain !== undefined &&
      payload.types !== undefined &&
      payload.primaryType !== undefined) ||
    (payload.commandType !== undefined && payload.envelope !== undefined);
  if (requiresSignature) {
    throw new Error(
      `NOT_SUPPORTED: ${venue} cancel requires a client signature that this CLI cannot sign ` +
        'locally. Use the REST API or the SDK. Nothing was signed or sent.',
    );
  }
}

/** Refuse relaying a cancel whose server-stored owner disagrees with the caller-declared owner. */
function assertCancelOwnerMatches(unsigned: unknown, owner: string | undefined): void {
  if (owner === undefined) return;
  const artifactOwner = record(unsigned)?.owner;
  if (
    typeof artifactOwner === 'string' &&
    EVM_ADDRESS_RE.test(artifactOwner) &&
    artifactOwner.toLowerCase() !== owner.toLowerCase()
  ) {
    throw new Error(
      'REFUSED: cancel artifact owner does not match the caller owner. Nothing was signed or sent.',
    );
  }
}

const CANCEL_PATH_ORDER_ID_RE = /\/orders?\/([^/?#]+)(?:\/cancel)?$/;
const CANCEL_BATCH_KEYS: readonly string[] = [
  'orderIds',
  'order_ids',
  'orderHashes',
  'order_hashes',
];
const CANCEL_TARGET_ID_KEYS: readonly string[] = ['orderId', 'order_id', 'orderHash', 'venueRef'];

interface CancelArtifactTarget {
  kind: 'venue-ref' | 'struct-hash' | 'cloid';
  id: string;
}

function normalizedCancelId(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase();
    return trimmed || null;
  }
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
  }
  return null;
}

/** Extract the single target venue order identifier named by a cancel artifact, failing closed
 *  when the artifact is missing an identifier, names conflicting identifiers, or is a batch. */
function extractCancelTarget(unsigned: unknown, venue: string): CancelArtifactTarget | undefined {
  const payload = record(unsigned);
  if (!payload) return undefined;

  const idKind = payload.idKind;
  if (idKind !== undefined && idKind !== 'venue-ref' && idKind !== 'struct-hash') {
    return undefined;
  }

  const request = record(payload.request);
  const holders = [payload, record(payload.body), request, record(request?.body)];

  for (const holder of holders) {
    if (!holder) continue;
    for (const key of CANCEL_BATCH_KEYS) {
      if (Object.prototype.hasOwnProperty.call(holder, key) && holder[key] !== undefined) {
        return undefined;
      }
    }
  }

  const found: string[] = [];
  for (const holder of holders) {
    if (!holder) continue;
    for (const key of CANCEL_TARGET_ID_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(holder, key) || holder[key] === undefined) continue;
      const parsed = normalizedCancelId(holder[key]);
      if (parsed === null) return undefined;
      found.push(parsed);
    }
  }

  const path = request?.path;
  if (typeof path === 'string') {
    const match = CANCEL_PATH_ORDER_ID_RE.exec(path);
    if (match?.[1]) {
      try {
        const parsed = normalizedCancelId(decodeURIComponent(match[1]));
        if (parsed === null) return undefined;
        found.push(parsed);
      } catch {
        return undefined;
      }
    }
  }

  if (venue === HYPERLIQUID) {
    const action = record(payload.action);
    const cancels = action?.cancels;
    if (Array.isArray(cancels)) {
      if (cancels.length !== 1 || found.length > 0) return undefined;
      const entry = record(cancels[0]);
      if (action?.type === 'cancel') {
        const oid = normalizedCancelId(entry?.o);
        return oid === null ? undefined : { kind: 'venue-ref', id: oid };
      }
      if (action?.type === 'cancelByCloid') {
        const cloid = normalizedCancelId(entry?.cloid);
        return cloid === null ? undefined : { kind: 'cloid', id: cloid };
      }
      return undefined;
    }
  }

  if (found.length === 0) return undefined;
  const unique = new Set(found);
  if (unique.size !== 1) return undefined;
  return {
    kind: idKind === 'struct-hash' ? 'struct-hash' : 'venue-ref',
    id: found[0]!,
  };
}

function expectedTargetOrderId(
  target: ExecutionDTO,
  kind: CancelArtifactTarget['kind'],
): string | null {
  if (kind === 'struct-hash') {
    return normalizedCancelId(record(target.unsigned)?.structHash);
  }
  if (kind === 'cloid') {
    const unsigned = record(target.unsigned);
    const memberIndex = unsigned?.memberIndex === undefined ? 0 : unsigned.memberIndex;
    if (typeof memberIndex !== 'number' || !Number.isSafeInteger(memberIndex) || memberIndex < 0) {
      return null;
    }
    const orders = record(unsigned?.action)?.orders;
    if (!Array.isArray(orders) || memberIndex >= orders.length) return null;
    return normalizedCancelId(record(orders[memberIndex])?.c);
  }
  return normalizedCancelId(target.venueRef);
}

/** Refuse any cancel execution that does not explicitly target the requested order execution.
 *  Prevents --idempotency-key replays for another order under the same venue and owner from
 *  previewing or canceling the wrong order. */
function assertCancelTargetsOrder(
  built: ExecutionDTO,
  target: ExecutionDTO,
  venue: string,
  requestedExecutionId: string,
): void {
  const expectedExecId = requestedExecutionId.trim().toLowerCase();
  const builtRecord = record(built);
  const unsignedRecord = record(built.unsigned);
  if (
    builtRecord?.batchTargetExecutionIds !== undefined &&
    builtRecord.batchTargetExecutionIds !== null
  ) {
    throw new Error(
      `REFUSED: cancel execution ${printable(built.executionId)} is a batch cancel, not a single ` +
        `cancel for ${printable(requestedExecutionId)}. Nothing was signed or sent.`,
    );
  }
  for (const explicitTarget of [
    builtRecord?.targetExecutionId,
    unsignedRecord?.targetExecutionId,
  ]) {
    if (explicitTarget === undefined || explicitTarget === null) continue;
    const normalized = normalizedCancelId(explicitTarget);
    if (normalized === null || normalized !== expectedExecId) {
      throw new Error(
        `REFUSED: cancel execution ${printable(built.executionId)} targets a different execution ` +
          `than ${printable(requestedExecutionId)}. Nothing was signed or sent.`,
      );
    }
  }

  const targetRecord = record(target);
  const targetExecId = normalizedCancelId(targetRecord?.executionId);
  if (
    !targetRecord ||
    targetRecord.venue !== venue ||
    targetExecId !== expectedExecId ||
    (targetRecord.intent !== 'order' && targetRecord.intent !== 'modify')
  ) {
    throw new Error(
      `REFUSED: could not verify target order ${printable(requestedExecutionId)} on ${venue}. ` +
        'Nothing was signed or sent.',
    );
  }

  const cancelTarget = extractCancelTarget(built.unsigned, venue);
  if (!cancelTarget) {
    throw new Error(
      `REFUSED: cancel execution ${printable(built.executionId)} does not identify a single ` +
        `target order for ${printable(requestedExecutionId)}. Nothing was signed or sent.`,
    );
  }

  const expectedOrderId = expectedTargetOrderId(target, cancelTarget.kind);
  if (expectedOrderId === null || cancelTarget.id !== expectedOrderId) {
    throw new Error(
      `REFUSED: cancel execution ${printable(built.executionId)} does not target execution ` +
        `${printable(requestedExecutionId)}. Use a new --idempotency-key for a different cancel. ` +
        'Nothing was signed or sent.',
    );
  }
}

function localSigningRefusal(venue: string): string {
  return (
    `NOT_SUPPORTED: ${venue} has no local signing path in this CLI. ` +
    'PREDICTEFY_EVM_PRIVATE_KEY is an EVM key: it signs Hyperliquid L1 order envelopes and the ' +
    `pinned EIP-712 CLOB envelopes of ${Object.keys(CLOB_SIGNING_ENVELOPES).sort().join(', ')}. ` +
    'Nothing was signed or sent.'
  );
}

/** Port of the SDK's `persistedBuildData` guard: a preview is not a submittable execution.
 *  Signing one produces a real signature over an order the server never persisted. */
function persistedBuild(built: ExecutionDTO, venue: string): ExecutionDTO {
  if (record(built)?.dryRun === true) {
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
  return isPermitVenue(venue)
    ? '--tif is a hyperliquid order field. This venue uses GTC|GTT|IOC. Omit --tif.'
    : `--tif is a hyperliquid order field; the ${venue} builder rejects the key outright. Omit --tif.`;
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
  return evmKey(deps.env);
}

function evmKey(env: NodeJS.ProcessEnv): string {
  const key = env.PREDICTEFY_EVM_PRIVATE_KEY?.trim();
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

function confirmation(
  value: ExecutionDTO,
  side: 'buy' | 'sell',
  flags?: { owner?: string; funder?: string; outcomeSide?: string },
): string {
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
  const ownerFlag = flags?.owner ? ` --owner ${flags.owner}` : '';
  const outcomeFlag = flags?.outcomeSide ? ` --outcome-side ${flags.outcomeSide}` : '';
  const funderFlag = flags?.funder ? ` --funder ${flags.funder}` : '';
  const command = safeCommandTarget
    ? `Confirm this exact artifact with: predictefy trade submit ${value.executionId} ` +
      `--venue ${value.venue} --side ${side} --artifact-digest ${digest}${ownerFlag}${funderFlag}${outcomeFlag} --yes\n`
    : 'Copyable submit command omitted because the server returned an unexpected executionId or venue.\n';
  return `${artifact(value)}Nothing was signed or sent.\n${command}`;
}

function executionSummary(
  value: unknown,
): { executionId: string; venue: string; status: string } | undefined {
  const row = record(value);
  if (
    typeof row?.executionId === 'string' &&
    typeof row.venue === 'string' &&
    typeof row.status === 'string'
  ) {
    return { executionId: row.executionId, venue: row.venue, status: row.status };
  }
  return undefined;
}

function cancelConfirmation(
  value: unknown,
  targetExecutionId: string,
  venue: string,
  owner: string | undefined,
  key: string | undefined,
): string {
  const row = executionSummary(value);
  if (!row) return `${artifact(value)}Nothing was signed or sent.\n`;
  if (row.status !== 'built') {
    const safeStatusTarget = isSafeShellToken(row.executionId) && isSafeShellToken(row.venue);
    const command = safeStatusTarget
      ? `Check it with: predictefy trade status ${row.executionId} --venue ${row.venue}\n`
      : 'Copyable status command omitted because the server returned an unexpected executionId or venue.\n';
    return (
      `This cancel already belongs to execution ${printable(row.executionId)} ` +
      `(status: ${printable(row.status)}). No new cancel was sent.\n` +
      command
    );
  }
  const safeTarget =
    isSafeShellToken(targetExecutionId) &&
    isSafeShellToken(venue) &&
    (key === undefined || isSafeShellToken(key));
  const ownerFlag = owner ? ` --owner ${owner}` : '';
  const idemFlag = key ? ` --idempotency-key ${key}` : '';
  const command = safeTarget
    ? `Confirm this cancel with: predictefy trade cancel ${targetExecutionId} ` +
      `--venue ${venue}${ownerFlag}${idemFlag} --yes\n`
    : 'Copyable cancel command omitted because the executionId, venue, or key is not a plain shell token.\n';
  return `${artifact(value)}Nothing was signed or sent.\n${command}`;
}

function relayingCancel(value: unknown): string {
  return `${artifact(value)}Relaying this cancel.\n`;
}

function cancelUnknownOutcomeHint(cancelExecutionId: string, venue: string): string {
  const safeTarget = isSafeShellToken(cancelExecutionId) && isSafeShellToken(venue);
  return safeTarget
    ? `Cancel intent ${cancelExecutionId} was built, but submission did not complete cleanly. ` +
        `Check its status before retrying: predictefy trade status ${cancelExecutionId} --venue ${venue}\n`
    : `Cancel intent ${printable(cancelExecutionId)} was built, but submission did not complete cleanly. ` +
        'Check its status before retrying.\n';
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
