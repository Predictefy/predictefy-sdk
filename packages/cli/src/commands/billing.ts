// `predictefy billing *` — the three client-meaningful billing ops. Each one PRINTS a
// hosted Stripe URL for the caller to open. The CLI never collects card or payment data,
// and the Stripe webhook op is deliberately absent: Stripe calls it, a client never does.
import { Option } from 'commander';
import type { CommandContext } from './context.js';

/** A checkout/portal response is one URL; print it plainly instead of a one-cell table. */
function formatSession(value: unknown): string {
  const url = (value as { url?: string | null } | null)?.url;
  return url
    ? `Open this URL to continue in Stripe:\n${url}\n`
    : 'The API returned no URL for this session.\n';
}

export function registerBilling(context: CommandContext): void {
  const { program, client, remote } = context;
  const billing = program
    .command('billing')
    .description('open hosted Stripe checkout, subscription, and portal sessions');

  const checkout = billing.command('checkout').description('start a credit-pack checkout');
  checkout.addOption(new Option('--pack <id>', 'credit-pack id').makeOptionMandatory());
  checkout.action(() => {
    const local = checkout.opts<{ pack: string }>();
    return remote(
      checkout,
      () => client().then((sdk) => sdk.billing.checkout({ packId: local.pack })),
      formatSession,
    );
  });

  const subscribe = billing.command('subscribe').description('start a plan subscription');
  subscribe.addOption(new Option('--plan <id>', 'plan id').makeOptionMandatory());
  subscribe.action(() => {
    const local = subscribe.opts<{ plan: string }>();
    return remote(
      subscribe,
      () => client().then((sdk) => sdk.billing.subscribe({ planId: local.plan })),
      formatSession,
    );
  });

  const portal = billing.command('portal').description('open the Stripe customer portal');
  portal.action(() =>
    remote(
      portal,
      () => client().then((sdk) => sdk.billing.createBillingPortalSession()),
      formatSession,
    ),
  );
}
