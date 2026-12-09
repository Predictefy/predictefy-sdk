// `predictefy sql` and `predictefy mappings` — the two direct data ops.
import { formatTable } from '../output.js';
import { UsageError } from '../args.js';
import type { CommandContext } from './context.js';
import type { MappingPair, SqlResult } from '@predictefy/sdk';

/** Print SQL rows as a real table keyed by the server's own field order. */
function formatSql(value: unknown): string {
  const result = value as SqlResult;
  const headers = result.fields?.map((field) => field.name) ?? [];
  const table =
    headers.length === 0
      ? '(no columns)\n'
      : formatTable(
          headers,
          (result.rows ?? []).map((row) => headers.map((header) => row[header])),
        );
  return result.truncated ? `${table}(truncated by the server)\n` : table;
}

/** `venue:marketId` is the same canonical spelling the cluster and match verbs use. */
function mappingPair(value: string): MappingPair {
  const separator = value.indexOf(':');
  if (separator < 1 || separator === value.length - 1) {
    throw new UsageError(`mapping pair must be venue:marketId; received ${value}`);
  }
  return { venue: value.slice(0, separator), marketId: value.slice(separator + 1) };
}

export function registerData(context: CommandContext): void {
  const { program, client, remote } = context;

  // Read-only, and gated server-side: a key without the `sql` scope is refused there, not here.
  const sql = program
    .command('sql <query>')
    .description('run one read-only SQL statement (requires an API key with the sql scope)');
  sql.action((query: string) =>
    remote(sql, () => client().then((sdk) => sdk.executeSql({ query })), formatSql),
  );

  const mappings = program
    .command('mappings <pairs...>')
    .description('resolve venue:marketId pairs to canonical marketPk/clusterId/status');
  mappings.action((pairs: string[]) =>
    remote(mappings, () => client().then((sdk) => sdk.fetchMappings(pairs.map(mappingPair)))),
  );
}
