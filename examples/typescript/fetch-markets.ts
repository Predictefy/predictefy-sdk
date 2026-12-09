import Predictefy from '@predictefy/sdk';

const apiKey = process.env.PREDICTEFY_API_KEY;
if (!apiKey) {
  throw new Error('Set PREDICTEFY_API_KEY before running this example.');
}

const client = new Predictefy({ apiKey });

async function main() {
  const markets = await client.router.fetchMarkets({
    query: 'fed',
    status: 'active',
    limit: 5,
  });

  console.log(`Returned ${markets.length} active markets across all 16 served venues:`);
  for (const m of markets) {
    const prices = m.outcomes.map((o) => `${o.label}=${o.price ?? 'n/a'}`).join(', ');
    console.log(`- [${m.sourceExchange ?? 'unknown'}] ${m.title} (${prices})`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
