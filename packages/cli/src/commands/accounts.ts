// `predictefy accounts *` — the six hosted Unified Account Intelligence reads.
// Every verb is venue-scoped: 'router' is a catalog aggregate, never an account.
import { addCursorOptions } from '../args.js';
import { requiredVenue, type CommandContext } from './context.js';

interface ListOptions {
  limit?: number;
  cursor?: string;
}

export function registerAccounts(context: CommandContext): void {
  const { program, client, remote } = context;
  const accounts = program
    .command('accounts')
    .description('read hosted venue account capabilities, balances, positions, orders, and fills');

  const capabilities = accounts
    .command('capabilities')
    .description('show which account resources a venue serves');
  capabilities.action(() =>
    remote(capabilities, () =>
      client().then((sdk) =>
        sdk.account.fetchCapabilities({
          venue: requiredVenue(context, capabilities, 'accounts capabilities'),
        }),
      ),
    ),
  );

  const snapshot = accounts
    .command('snapshot <accountId>')
    .description('fetch one account snapshot');
  snapshot.action((accountId: string) =>
    remote(snapshot, () =>
      client().then((sdk) =>
        sdk.account.fetchSnapshot({
          venue: requiredVenue(context, snapshot, 'accounts snapshot'),
          accountId,
        }),
      ),
    ),
  );

  // The four list resources share one cursor-paginated shape, so they share one factory.
  const list = (
    name: 'balances' | 'positions' | 'open-orders' | 'fills',
    description: string,
    call: (
      sdk: Awaited<ReturnType<typeof client>>,
      params: { venue: string; accountId: string; limit?: number; cursor?: string },
    ) => Promise<unknown>,
  ) => {
    const command = accounts.command(`${name} <accountId>`).description(description);
    addCursorOptions(command);
    command.action((accountId: string) => {
      const local = command.opts<ListOptions>();
      return remote(command, () =>
        client().then((sdk) =>
          call(sdk, {
            venue: requiredVenue(context, command, `accounts ${name}`),
            accountId,
            limit: local.limit,
            cursor: local.cursor,
          }),
        ),
      );
    });
  };

  list('balances', 'list account balances', (sdk, params) => sdk.account.fetchBalances(params));
  list('positions', 'list account positions', (sdk, params) => sdk.account.fetchPositions(params));
  list('open-orders', 'list resting account orders', (sdk, params) =>
    sdk.account.fetchOpenOrders(params),
  );
  list('fills', 'list account fills', (sdk, params) => sdk.account.fetchFills(params));
}
