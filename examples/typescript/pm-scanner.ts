import Predictefy from '@predictefy/sdk';

const apiKey = process.env.PREDICTEFY_API_KEY;
if (!apiKey) {
  throw new Error('Set PREDICTEFY_API_KEY before running this example.');
}

const client = new Predictefy({ apiKey });

async function main() {
  const bestOdds = await client.fetchPmScannerBestOdds({ limit: 10 });
  console.log(`Best-odds rows: ${bestOdds.items.length} of ${bestOdds.total}`);
  for (const row of bestOdds.items) {
    console.log(
      `#${row.rank} ${row.selectionKey} -> ${row.quote.venue} @ ${row.quote.price} (depth: ${row.quote.depth})`,
    );
  }

  const movements = await client.fetchPmScannerLineMovements({ limit: 5 });
  console.log(`Recent line movements: ${movements.items.length} of ${movements.total}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
