// `predictefy funding *` and `predictefy bridge *` — the eight funding/bridge reads and
// builds. Every artifact returned here is UNSIGNED: the CLI prints it, the caller signs and
// broadcasts it themselves. Nothing in this file signs or sends a transaction.
import { InvalidArgumentError, Option } from 'commander';
import { additiveFields, keyValue, UsageError } from '../args.js';
import { defined, requiredVenue, type CommandContext } from './context.js';

interface QuoteOptions {
  fromChain: string;
  fromToken: string;
  fromAmount: string;
  fromAddress: string;
  toChain?: string;
  toToken?: string;
  toVenue?: string;
  toAddress?: string;
  slippage?: string;
}

/** `--field` for funding steps. The Polymarket route takes `amount` as decimal text and refuses a
 *  JSON number, so a bare number keeps the exact text the user typed. */
function stepField(value: string, previous?: Record<string, unknown>): Record<string, unknown> {
  const fields = keyValue(value, previous);
  const separator = value.indexOf('=');
  if (value.slice(0, separator).trim() === 'amount' && typeof fields.amount === 'number') {
    fields.amount = value.slice(separator + 1).trim();
  }
  return fields;
}

/** An optional route flag. The API reads a blank value as "not supplied", so an unset shell variable
 *  would silently drop the caller's price limit or recipient. Other text is sent as typed. */
function suppliedText(value: string): string {
  if (!value.trim()) throw new InvalidArgumentError('expected a value; omit the flag to skip it');
  return value;
}

export function registerFunding(context: CommandContext): void {
  const { program, client, remote } = context;

  const funding = program
    .command('funding')
    .description('read venue funding requirements and build unsigned funding steps');

  const requirements = funding
    .command('requirements')
    .description('show what a venue requires before it can be funded');
  requirements.action(() =>
    remote(requirements, () =>
      client().then((sdk) =>
        sdk.funding.getRequirements({
          venue: requiredVenue(context, requirements, 'funding requirements'),
        }),
      ),
    ),
  );

  // Step bodies are venue-shaped (Polymarket wants owner+amount, Hyperliquid owner+target),
  // so --field passes them through to the server, which stays authoritative.
  const steps = funding
    .command('steps')
    .description('build the ordered, caller-signable funding steps for a venue');
  steps.option('--owner <address>', 'the account being funded');
  steps.option('--target-amount <amount>', 'desired resulting balance');
  steps.option('--field <key=value>', 'additive venue-shaped step field (repeatable)', stepField);
  steps.action(() => {
    const local = steps.opts<{
      owner?: string;
      targetAmount?: string;
      field?: Record<string, unknown>;
    }>();
    const venue = requiredVenue(context, steps, 'funding steps');
    const fields = additiveFields(local.field, 'funding steps');
    return remote(steps, () =>
      client().then((sdk) =>
        sdk.funding.buildFundingSteps({
          venue,
          ...defined({ owner: local.owner, targetAmount: local.targetAmount }),
          ...fields,
        } as Parameters<typeof sdk.funding.buildFundingSteps>[0]),
      ),
    );
  });

  const transferPlan = funding
    .command('transfer-plan')
    .description('plan a withdraw-bridge-approve route between two venues');
  transferPlan.addOption(
    new Option('--from-venue <slug>', 'venue funds leave').makeOptionMandatory(),
  );
  transferPlan.addOption(
    new Option('--to-venue <slug>', 'venue funds arrive').makeOptionMandatory(),
  );
  transferPlan.addOption(
    new Option('--amount <amount>', 'human decimal amount to withdraw').makeOptionMandatory(),
  );
  transferPlan.addOption(
    new Option(
      '--owner <address>',
      'your own address: destination, payer, approver',
    ).makeOptionMandatory(),
  );
  transferPlan.option(
    '--exchange <name>',
    'destination exchange for the final approval',
    suppliedText,
  );
  transferPlan.option('--slippage <value>', 'bridge slippage tolerance', suppliedText);
  transferPlan.action(() => {
    const local = transferPlan.opts<{
      fromVenue: string;
      toVenue: string;
      amount: string;
      owner: string;
      exchange?: string;
      slippage?: string;
    }>();
    return remote(transferPlan, () =>
      client().then((sdk) =>
        sdk.funding.getTransferPlan({
          fromVenue: local.fromVenue,
          toVenue: local.toVenue,
          amount: local.amount,
          owner: local.owner,
          ...defined({ exchange: local.exchange, slippage: local.slippage }),
        } as Parameters<typeof sdk.funding.getTransferPlan>[0]),
      ),
    );
  });

  const bridge = program
    .command('bridge')
    .description('quote, open, and track cross-chain bridge sessions');

  const quote = bridge.command('quote').description('quote a cross-chain funding route');
  addQuoteOptions(quote);
  quote.option('--to-chain <chain>', 'destination chain id or slug', suppliedText);
  quote.option('--to-token <token>', 'destination token', suppliedText);
  quote.option('--to-address <address>', 'destination-chain recipient', suppliedText);
  quote.option('--slippage <value>', 'slippage tolerance', suppliedText);
  quote.action(() => {
    const local = quote.opts<QuoteOptions>();
    return remote(quote, () =>
      client().then((sdk) =>
        sdk.funding.getBridgeQuote({
          fromChain: local.fromChain,
          fromToken: local.fromToken,
          fromAmount: local.fromAmount,
          fromAddress: local.fromAddress,
          ...defined({
            toChain: local.toChain,
            toToken: local.toToken,
            toVenue: local.toVenue,
            toAddress: local.toAddress,
            slippage: local.slippage,
          }),
        }),
      ),
    );
  });

  const status = bridge.command('status').description('poll a bridge transfer by payment hash');
  status.addOption(
    new Option('--tx-hash <hash>', 'the payment transaction hash').makeOptionMandatory(),
  );
  status.option('--from-chain <chain>', 'source chain id or slug', suppliedText);
  status.option('--to-chain <chain>', 'destination chain id or slug', suppliedText);
  status.option('--bridge <name>', 'bridge provider', suppliedText);
  status.action(() => {
    const local = status.opts<{
      txHash: string;
      fromChain?: string;
      toChain?: string;
      bridge?: string;
    }>();
    return remote(status, () =>
      client().then((sdk) =>
        sdk.funding.getBridgeStatus({
          txHash: local.txHash,
          ...defined({
            fromChain: local.fromChain,
            toChain: local.toChain,
            bridge: local.bridge,
          }),
        }),
      ),
    );
  });

  const session = bridge.command('session').description('manage one Glide-backed bridge session');

  const sessionCreate = session.command('create').description('open a bridge session');
  addQuoteOptions(sessionCreate);
  sessionCreate.addOption(
    new Option(
      '--payment-currency <caip19>',
      'CAIP-19 currency returned by the quote',
    ).makeOptionMandatory(),
  );
  sessionCreate.action(() => {
    const local = sessionCreate.opts<QuoteOptions & { paymentCurrency: string }>();
    if (!local.toVenue) throw new UsageError('bridge session create requires --to-venue');
    return remote(sessionCreate, () =>
      client().then((sdk) =>
        sdk.funding.createBridgeSession({
          fromChain: local.fromChain,
          fromToken: local.fromToken,
          fromAmount: local.fromAmount,
          fromAddress: local.fromAddress,
          toVenue: local.toVenue as 'sxbet' | 'hyperliquid',
          paymentCurrency: local.paymentCurrency,
        }),
      ),
    );
  });

  const sessionGet = session.command('get <sessionId>').description('fetch one bridge session');
  sessionGet.action((sessionId: string) =>
    remote(sessionGet, () => client().then((sdk) => sdk.funding.getBridgeSession(sessionId))),
  );

  // Called right after the caller broadcasts the unsigned payment transaction themselves.
  const sessionPayment = session
    .command('payment <sessionId>')
    .description('report the broadcast payment transaction hash');
  sessionPayment.addOption(
    new Option(
      '--tx-hash <hash>',
      'hash of the broadcast payment transaction',
    ).makeOptionMandatory(),
  );
  sessionPayment.action((sessionId: string) => {
    const local = sessionPayment.opts<{ txHash: string }>();
    return remote(sessionPayment, () =>
      client().then((sdk) =>
        sdk.funding.updateBridgeSessionPayment(sessionId, {
          paymentTransactionHash: local.txHash,
        }),
      ),
    );
  });
}

function addQuoteOptions(command: ReturnType<CommandContext['program']['command']>): void {
  command.addOption(
    new Option('--from-chain <chain>', 'source chain id or slug').makeOptionMandatory(),
  );
  command.addOption(new Option('--from-token <token>', 'source token').makeOptionMandatory());
  command.addOption(
    new Option('--from-amount <amount>', 'base-unit source amount').makeOptionMandatory(),
  );
  command.addOption(new Option('--from-address <address>', 'payer address').makeOptionMandatory());
  command.option('--to-venue <slug>', 'destination venue', suppliedText);
}
