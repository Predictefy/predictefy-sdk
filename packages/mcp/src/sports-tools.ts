// sports-tools.ts: seven read-only tools over the nine /v1/sports reads.
// A cross-venue price comparison, never an arbitrage claim. The tools register while
// the routes are dark and preserve each refusal with an actionable hint.
// WHY (2026-09-23, L12): Small pages and a competition-scoped cascade keep grids usable;
// a byte-budget truncation withholds the cursor so an agent cannot skip unseen rows.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { PredictefyError, type Predictefy, type SportsPageOf } from '@predictefy/sdk';
import { MAX_LIST_LIMIT, MAX_RESPONSE_BYTES, capPayload, clampLimit } from './guardrails.js';
import { assertVenue } from './venues.js';
import {
  READ_ONLY,
  type ToolRunner,
  capCompleteSet,
  cursorArg,
  rejectUnsupported,
  requirePathSegment,
} from './tool-shared.js';

export interface SportsToolDeps {
  run: ToolRunner;
  api: Predictefy;
}

const SPORTS_ERROR_HINTS: Record<string, string> = {
  ROUTE_NOT_FOUND:
    'the sports surface is not switched on for this API deployment. A deployment can have it ' +
    'switched off and get_sports_screen has a second switch, so the catalogue tools can answer ' +
    'while the screen still returns this. Nothing is wrong with the call and it was not charged. ' +
    'If PREDICTEFY_API_URL points somewhere other than the hosted API, check that first.',
  SPORTS_FIXTURE_NOT_FOUND:
    'that fixtureId is not in the current mirror; find live ids with get_fixtures.',
  SPORTS_BLOCK_NOT_FOUND:
    'this fixture has no block for that marketType / period / lineTeam; read get_fixture ' +
    'or the markets of get_fixtures.',
  SPORTS_SCREEN_UNAVAILABLE:
    'retryable: the snapshot mirror is loading or the fixture changed while it was read; ' +
    'retry in a few seconds.',
};

// WHY (2026-09-29, SPORTS-3.1): History has its own gate and beta allowlist.
const SPORTS_HISTORY_ERROR_HINTS: Record<string, string> = {
  ...SPORTS_ERROR_HINTS,
  ROUTE_NOT_FOUND:
    'the sports surface is not switched on for this API deployment, or price history is behind ' +
    'its own second switch and beta allowlist. ' +
    'Nothing is wrong with the call and it was not charged. ' +
    'If PREDICTEFY_API_URL points somewhere other than the hosted API, check that first.',
};

const SPORTS_ERROR_HINT_MAP: ReadonlyMap<string, string> = new Map(
  Object.entries(SPORTS_ERROR_HINTS),
);

const SPORTS_HISTORY_ERROR_HINT_MAP: ReadonlyMap<string, string> = new Map(
  Object.entries(SPORTS_HISTORY_ERROR_HINTS),
);

function enrichSportsError(err: unknown, hints: ReadonlyMap<string, string>): never {
  if (!(err instanceof PredictefyError)) throw err;
  const hint = hints.get(err.code);
  if (hint === undefined) throw err;
  throw new PredictefyError({
    status: err.status,
    code: err.code,
    message: `${err.message}. ${hint}`,
    retryable: err.retryable,
    requestId: err.requestId,
    exchange: err.exchange,
  });
}

/** Add known sports hints without changing codes, retryability or request ids. */
function withSportsHints<T>(
  work: () => Promise<T>,
  hints: ReadonlyMap<string, string> = SPORTS_ERROR_HINT_MAP,
): Promise<T> {
  try {
    return work().catch((err) => enrichSportsError(err, hints));
  } catch (err) {
    enrichSportsError(err, hints);
  }
}

/** WHY (2026-09-23, L12): The server cursor resumes after its full page, not our prefix. */
function sportsPagePayload(rows: SportsPageOf<unknown>): string {
  const envelope: Record<string, unknown> = {
    meta: rows.meta,
    page: rows.page,
  };
  if (rows.nextCursor !== undefined) envelope.nextCursor = rows.nextCursor;
  envelope.data = rows;
  const full = JSON.stringify(envelope);
  if (Buffer.byteLength(full, 'utf8') <= MAX_RESPONSE_BYTES) return full;
  return capPayload([...rows], {
    meta: rows.meta,
    page: { ...rows.page, nextCursor: null },
    cursorWithheld:
      'The byte budget dropped rows. The server cursor would skip unseen rows; lower limit ' +
      'or pass fewer venues and repeat this page.',
  });
}

function isPrintableAsciiNonSpace(code: number): boolean {
  return code >= 33 && code <= 126;
}

function fastTrim(value: string): string {
  const len = value.length;
  if (
    len > 0 &&
    isPrintableAsciiNonSpace(value.charCodeAt(0)) &&
    isPrintableAsciiNonSpace(value.charCodeAt(len - 1))
  ) {
    return value;
  }
  return value.trim();
}

function venueList(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const venues: string[] = [];
  let start = 0;
  for (;;) {
    const comma = value.indexOf(',', start);
    const raw = comma === -1 ? value.slice(start) : value.slice(start, comma);
    const item = fastTrim(raw);
    if (item.length > 0) {
      assertVenue(item);
      venues.push(item);
    }
    if (comma === -1) break;
    start = comma + 1;
  }
  return venues.length > 0 ? venues : undefined;
}

const AVG_WEIGHT_ENTRY_RE = /^([a-z0-9_]{1,32}):(\d+)$/;
const AVG_WEIGHTS_ERROR =
  'avgWeights must use polymarket:2,kalshi:1 form with integer weights 0..10.';

function averageWeights(value: string | undefined): Record<string, number> | undefined {
  if (value === undefined) return undefined;
  const weights: Record<string, number> = {};
  let start = 0;
  for (;;) {
    const comma = value.indexOf(',', start);
    const raw = comma === -1 ? value.slice(start) : value.slice(start, comma);
    const match = AVG_WEIGHT_ENTRY_RE.exec(fastTrim(raw));
    if (!match) {
      throw new Error(AVG_WEIGHTS_ERROR);
    }
    const weight = Number(match[2]);
    if (weight > 10) {
      throw new Error(AVG_WEIGHTS_ERROR);
    }
    const venue = match[1]!;
    assertVenue(venue);
    weights[venue] = weight;
    if (comma === -1) break;
    start = comma + 1;
  }
  return weights;
}

const fixtureStatus = z.enum(['scheduled', 'live', 'final', 'postponed', 'cancelled']);
type FixtureStatus = z.infer<typeof fixtureStatus>;
const FIXTURE_STATUS_MAP: ReadonlyMap<string, FixtureStatus> = new Map<string, FixtureStatus>([
  ['scheduled', 'scheduled'],
  ['live', 'live'],
  ['final', 'final'],
  ['postponed', 'postponed'],
  ['cancelled', 'cancelled'],
]);

function statusList(value: string | undefined): FixtureStatus[] | undefined {
  if (value === undefined) return undefined;
  const statuses: FixtureStatus[] = [];
  let start = 0;
  for (;;) {
    const comma = value.indexOf(',', start);
    const raw = comma === -1 ? value.slice(start) : value.slice(start, comma);
    const token = fastTrim(raw);
    if (token.length > 0) {
      const known = FIXTURE_STATUS_MAP.get(token);
      statuses.push(known !== undefined ? known : fixtureStatus.parse(token));
    }
    if (comma === -1) break;
    start = comma + 1;
  }
  return statuses.length > 0 ? statuses : undefined;
}

/** WHY (2026-09-23, L12): An empty id hits an unmatched route and falsely looks dark. */
function requireFixtureId(value: string): string {
  return fastTrim(
    requirePathSegment(value, 'fixtureId', {
      missingMessage: 'fixtureId is required; find ids with get_fixtures.',
    }),
  );
}

const identityArgs = {
  sport: z.string().optional().describe('Sport slug.'),
  competition: z.string().optional().describe('Competition id from kind=competitions.'),
};
const windowArgs = {
  from: z.string().optional().describe('ISO instant with seconds and offset, or YYYY-MM-DD.'),
  to: z.string().optional().describe('Window end; at most 31 days after from.'),
  status: z.string().optional().describe('CSV: scheduled, live, final, postponed, cancelled.'),
  team: z.string().optional().describe('Team id, not a team name.'),
};
const priceArgs = {
  marketType: z
    .enum(['moneyline', 'match_result', 'spread', 'total', 'team_total', 'btts', 'halftime_result'])
    .optional(),
  period: z.string().optional().describe('Market period, such as full.'),
  lineTeam: z.enum(['team1', 'team2']).optional().describe('Team slot for team_total.'),
  venues: z.string().optional().describe('Comma-separated venue ids for displayed prices.'),
  avgVenues: z.string().optional().describe('Comma-separated venue ids for the average.'),
  avgWeights: z.string().optional().describe('Integer weights 0..10, e.g. polymarket:2,kalshi:1.'),
};
const fixtureIdArg = z.string().describe('Fixture id from get_fixtures; must not be blank.');
const darkDescription =
  ' Returns ROUTE_NOT_FOUND when a deployment has the sports surface switched off.';
const definitions =
  " avg, fair, edge and hold are Predictefy's own calculations: fair is the no-vig average, " +
  'edge = fair / best - 1 and may be negative. This is not a guarantee or an arbitrage claim.';

/** Register pure reads unconditionally. Deployment availability is decided on each API call. */
export function registerSportsTools(server: McpServer, deps: SportsToolDeps): void {
  const run = (work: () => Promise<string>, hints = SPORTS_ERROR_HINT_MAP) =>
    deps.run(() => withSportsHints(work, hints));

  server.registerTool(
    'get_sports_facets',
    {
      title: 'Browse sports facets, competitions or teams',
      description:
        'GET /v1/sports/facets, /v1/sports/competitions or /v1/sports/teams by kind. ' +
        'Start with kind=competitions, then supply a competition for kind=cascade. ' +
        'kind=teams accepts query to search team names.' +
        darkDescription,
      inputSchema: {
        kind: z.enum(['cascade', 'competitions', 'teams']).optional().describe('Default: cascade.'),
        ...identityArgs,
        query: z.string().optional().describe('kind=teams only: team search text (1..64 chars).'),
      },
      annotations: READ_ONLY,
    },
    (args) =>
      run(async () => {
        const kind = args.kind ?? 'cascade';
        if (kind === 'cascade') {
          if (args.query !== undefined) {
            rejectUnsupported('get_sports_facets', kind, 'kind=teams', { query: args.query });
          }
          if (!args.competition || !fastTrim(args.competition)) {
            throw new Error(
              'kind=cascade requires competition; list ids with kind=competitions first.',
            );
          }
          const result = await deps.api.fetchSportsFacets({
            sport: args.sport,
            competition: args.competition,
          });
          return capCompleteSet(
            result.sports,
            { meta: result.meta },
            'Narrow with `sport` or `competition`, then repeat.',
          );
        }
        if (kind === 'competitions') {
          if (args.competition !== undefined || args.query !== undefined) {
            rejectUnsupported(
              'get_sports_facets',
              kind,
              'kind=teams (competition also on cascade)',
              {
                competition: args.competition,
                query: args.query,
              },
            );
          }
          const rows = await deps.api.fetchSportsCompetitions({ sport: args.sport });
          return capCompleteSet(
            [...rows],
            { meta: rows.meta },
            'Narrow with `sport`, then repeat.',
          );
        }
        const rows = await deps.api.fetchSportsTeams({
          sport: args.sport,
          competition: args.competition,
          q: args.query,
        });
        return capCompleteSet(
          [...rows],
          { meta: rows.meta },
          'Narrow with `query`, `sport` or `competition`, then repeat.',
        );
      }),
  );

  // 2026-11-06: the static launch answer, read once per call and
  // passed through unchanged. launchStatus is a label; preview sports are served too.
  // 2026-11-08: the description names venueJoins (per-venue join dates), which the record carries.
  server.registerTool(
    'get_sports_launches',
    {
      title: 'Read launch status per sport',
      description:
        'GET /v1/sports/launches: Launch status per sport: launched or preview, with the launch ' +
        'record (venues, venue count, per-venue join dates in venueJoins, served pairs at the ' +
        'audited launch snapshot) and the soccer ' +
        'settlement disclosure. Read the record; do not infer a launch from a sport name. ' +
        'launchStatus is a label, not a filter: preview sports are served too.' +
        darkDescription,
      inputSchema: {},
      annotations: READ_ONLY,
    },
    () =>
      run(async () => {
        const launches = await deps.api.fetchSportsLaunches();
        const raw = JSON.stringify(launches);
        if (Buffer.byteLength(raw, 'utf8') <= MAX_RESPONSE_BYTES) return raw;
        return capPayload(launches);
      }),
  );

  server.registerTool(
    'get_sports_screen',
    {
      title: 'Compare sports prices across venues',
      description:
        'GET /v1/sports/screen: a cross-venue sports price comparison grid. best is the cheapest ' +
        'executable price net of known venue fees; catalog, stale, and sub-minimum cells never win. ' +
        'Unknown fees fall back to gross and set edgeOnGross only when no verified-net live quote ' +
        'is available.' +
        definitions +
        ' meta.degraded means some cells come from an older snapshot. If truncated, lower limit ' +
        'or pass fewer venues. The screen has a second switch, independent of catalogue reads.' +
        darkDescription,
      inputSchema: {
        ...identityArgs,
        ...priceArgs,
        line: z.number().optional().describe('Line filter, including negative spreads.'),
        ...windowArgs,
        sort: z.enum(['kickoff', 'edge']).optional(),
        limit: z.number().optional().describe('Max rows; default 5, capped at 25.'),
        cursor: cursorArg,
      },
      annotations: READ_ONLY,
    },
    (args) =>
      run(async () => {
        const rows = await deps.api.fetchSportsScreen({
          ...args,
          status: statusList(args.status),
          venues: venueList(args.venues),
          avgVenues: venueList(args.avgVenues),
          avgWeights: averageWeights(args.avgWeights),
          limit: clampLimit(args.limit, 25, 5),
        });
        return sportsPagePayload(rows);
      }),
  );

  server.registerTool(
    'get_fixtures',
    {
      title: 'List sports fixtures',
      description:
        'GET /v1/sports/fixtures: fixture identity and available market blocks, with cursor paging. ' +
        'final means our keyed markets closed, not a settlement claim. If truncated, lower limit.' +
        darkDescription,
      inputSchema: {
        ...identityArgs,
        ...windowArgs,
        venue: z.string().optional().describe('One venue id.'),
        limit: z.number().optional().describe('Max rows; default 20, capped at 100.'),
        cursor: cursorArg,
      },
      annotations: READ_ONLY,
    },
    (args) =>
      run(async () => {
        if (args.venue !== undefined) assertVenue(args.venue);
        const rows = await deps.api.fetchSportsFixtures({
          ...args,
          status: statusList(args.status),
          limit: clampLimit(args.limit, MAX_LIST_LIMIT, 20),
        });
        return sportsPagePayload(rows);
      }),
  );

  server.registerTool(
    'get_fixture',
    {
      title: 'Read one sports fixture and its prices',
      description:
        'GET /v1/sports/fixtures/{fixtureId}: fixture identity plus market blocks for price comparison.' +
        definitions +
        darkDescription,
      inputSchema: { fixtureId: fixtureIdArg },
      annotations: READ_ONLY,
    },
    (args) =>
      run(async () => {
        const { meta, markets, ...fixture } = await deps.api.fetchSportsFixture(
          requireFixtureId(args.fixtureId),
        );
        return capCompleteSet(
          markets,
          { fixture, meta },
          'The fixture market set is complete; read one market at a time with get_market for this `fixtureId`.',
        );
      }),
  );

  server.registerTool(
    'compare_fixture_prices',
    {
      title: 'Compare one fixture across venues and lines',
      description:
        'GET /v1/sports/fixtures/{fixtureId}/compare: price comparison blocks for every line of ' +
        'the selected marketType / period / lineTeam.' +
        definitions +
        darkDescription,
      inputSchema: { fixtureId: fixtureIdArg, ...priceArgs },
      annotations: READ_ONLY,
    },
    (args) =>
      run(async () => {
        const blocks = await deps.api.compareFixturePrices({
          ...args,
          fixtureId: requireFixtureId(args.fixtureId),
          venues: venueList(args.venues),
          avgVenues: venueList(args.avgVenues),
          avgWeights: averageWeights(args.avgWeights),
        });
        return capCompleteSet(
          [...blocks],
          { meta: blocks.meta },
          'Narrow with `marketType`, `period` or `venues`, then repeat.',
        );
      }),
  );

  server.registerTool(
    'get_fixture_price_history',
    {
      title: 'Price history of one fixture market block',
      description:
        'GET /v1/sports/fixtures/{fixtureId}/history: History-database prices with ' +
        'priceBasis: best_ask. Off by default behind the sports history and ' +
        'sports switches; returns ROUTE_NOT_FOUND when unavailable. Samples are retained ' +
        '90 days; opening and closing marks are kept forever. The closing block is the recorded ' +
        'kickoff state. net is available only when feeUnknown is false. Metered at the history ' +
        "weight; the tool's default interval is 1h; when `truncated` is true, narrow " +
        '`venues`/`from`/`to` or coarsen `interval`.',
      inputSchema: {
        fixtureId: fixtureIdArg,
        marketType: priceArgs.marketType,
        period: priceArgs.period,
        lineTeam: priceArgs.lineTeam,
        line: z.number().optional().describe('Line filter, including negative spreads.'),
        venues: priceArgs.venues,
        from: windowArgs.from,
        to: windowArgs.to.describe('History window end as an ISO instant or YYYY-MM-DD.'),
        interval: z.enum(['1m', '5m', '15m', '1h', '6h', '1d']).optional().describe('Default: 1h.'),
      },
      annotations: READ_ONLY,
    },
    (args) =>
      run(async () => {
        const { meta, series, ...history } = await deps.api.fetchFixturePriceHistory({
          ...args,
          fixtureId: requireFixtureId(args.fixtureId),
          venues: venueList(args.venues),
          interval: args.interval ?? '1h',
        });
        // WHY (2026-09-29, SPORTS-3.1): Budget whole series, keeping history and metadata intact.
        return capCompleteSet(
          Object.hasOwn(series, 'meta') ? [...series] : series,
          { history, meta },
          'Narrow with `venues`, `from`/`to` or `interval`, then repeat.',
        );
      }, SPORTS_HISTORY_ERROR_HINT_MAP),
  );
}
