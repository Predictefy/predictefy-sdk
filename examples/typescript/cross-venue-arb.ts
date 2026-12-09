import Predictefy from '@predictefy/sdk';

const apiKey = process.env.PREDICTEFY_API_KEY;
if (!apiKey) {
  throw new Error('Set PREDICTEFY_API_KEY before running this example.');
}

const client = new Predictefy({ apiKey });

async function main() {
  // Indicative cross-venue price discrepancies across matched clusters
  const discrepancies = await client.fetchDiscrepancies({ live: true, limit: 10 });
  console.log(`Found ${discrepancies.length} live cross-venue discrepancies:`);

  for (const row of discrepancies) {
    console.log(JSON.stringify(row));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
