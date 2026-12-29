// `predictefy sports *` reads the sports catalog and cross-venue price comparisons.
// WHY (2026-09-23, L12): Ship while dark with honest errors and server-authored prices.
// Fair and edge are Predictefy's own definitions, never an arbitrage claim.
import { InvalidArgumentError, Option, type Command } from 'commander';
import {
  PredictefyError,
  type CompareFixturePricesParams,
  type FetchFixturePriceHistoryParams,
  type FixturePriceHistoryPoint,
  type FixturePriceHistoryResult,
  type SportsCompetitionsParams,
  type SportsFacetsParams,
  type SportsFacetsResult,
  type SportsFixtureResult,
  type SportsFixtureRow,
  type SportsFixturesParams,
  type SportsFixtureListRow,
  type SportsFixtureStatus,
  type SportsLaunchesData,
  type SportsLaunchVenueJoin,
  type SportsMarketBlock,
  type SportsMeta,
  type SportsPrice,
  type SportsScreenParams,
  type SportsSelectionRef,
  type SportsSelectionRow,
  type SportsTeamsParams,
} from '@predictefy/sdk';
import { addCursorOptions, commaSeparated, DECIMAL_RE, UsageError } from '../args.js';
import { formatHuman, formatTable } from '../output.js';
import { defined, type CommandContext } from './context.js';

const MARKET_TYPES = [
  'moneyline',
  'match_result',
  'spread',
  'total',
  'team_total',
  'btts',
  'halftime_result',
];
const STATUSES: SportsFixtureStatus[] = ['scheduled', 'live', 'final', 'postponed', 'cancelled'];
const ABSENT = '\u2014';
const EDGE_NOTE =
  "* fair and edge are Predictefy's own definitions (fair = the no-vig average across venues; " +
  'edge = fair / best − 1, may be negative). Best is a price comparison, not an arbitrage claim.\n';

function finiteLine(value: string): number {
  const parsed = Number(value);
  if (!DECIMAL_RE.test(value.trim()) || !Number.isFinite(parsed)) {
    throw new InvalidArgumentError('line must be a finite number');
  }
  return parsed;
}

function statuses(value: string): SportsFixtureStatus[] {
  return commaSeparated(value).map((item) => {
    if (!STATUSES.includes(item as SportsFixtureStatus)) {
      throw new InvalidArgumentError(`status must be one of ${STATUSES.join(', ')}`);
    }
    return item as SportsFixtureStatus;
  });
}

function averageWeights(value: string): Record<string, number> {
  return Object.fromEntries(
    commaSeparated(value).map((item) => {
      if (!/^[a-z0-9_]{1,32}:\d+$/.test(item)) {
        throw new InvalidArgumentError('avg-weights must use the form polymarket:2,kalshi:1');
      }
      const [venue, digits] = item.split(':');
      const weight = Number(digits);
      // The API's own bound. Without it a long number becomes Infinity in the request.
      if (weight > 10) {
        throw new InvalidArgumentError('avg-weights must be whole numbers from 0 to 10');
      }
      return [venue, weight];
    }),
  );
}

function fixtureId(value: string): string {
  if (!value.trim()) throw new UsageError('fixtureId is required');
  return value;
}

function addCatalogFilters(command: Command): void {
  command.option('--sport <slug>', 'sport slug');
  command.option('--competition <id>', 'competition id');
}

function addWindowFilters(command: Command): void {
  addCatalogFilters(command);
  command.option('--team <id>', 'team id');
  command.option('--from <when>', 'window start, ISO instant with offset or date');
  command.option('--to <when>', 'window end, ISO instant with offset or date');
  command.option('--status <list>', 'comma-separated fixture statuses', statuses);
  addCursorOptions(command);
}

function addPriceFilters(command: Command): void {
  command.addOption(new Option('--market-type <type>').choices(MARKET_TYPES));
  command.option('--period <p>', 'market period');
  command.addOption(new Option('--line-team <team>').choices(['team1', 'team2']));
  command.option('--venues <list>', 'comma-separated price venues', commaSeparated);
  command.option('--avg-venues <list>', 'comma-separated averaging venues', commaSeparated);
  command.option('--avg-weights <venue:weight,...>', 'averaging weights', averageWeights);
}

// WHY (2026-09-23, L12): Only this code means dark; other 404s describe missing sports data.
async function withSportsHint<T>(call: () => Promise<T>, history = false): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (!(error instanceof PredictefyError) || error.code !== 'ROUTE_NOT_FOUND') throw error;
    throw new PredictefyError({
      status: error.status,
      code: error.code,
      // WHY (2026-09-29, SPORTS-3.1): History can be dark while the sports catalog is live.
      message: history
        ? `${error.message}: the sports surface is not switched on for this API, or price ` +
          'history is switched off behind its own second switch. ' +
          'The call was not charged.'
        : `${error.message} ${ABSENT} the sports surface is not switched on for this API ` +
          '(this deployment has sports switched off; `sports screen` has a second switch). ' +
          'The call was not charged.',
      retryable: error.retryable,
      requestId: error.requestId,
      exchange: error.exchange,
    });
  }
}

export function registerSports(context: CommandContext): void {
  const { program, client, remote } = context;
  const sports = program.command('sports').description('sports catalog and price comparisons');

  // WHY (2026-09-23, L12): Commander owns --venue globally; never silently ignore its filter.
  function noVenue(command: Command, plural = false): void {
    if (context.venue(command) !== 'router') {
      throw new UsageError(
        plural
          ? `sports ${command.name()} takes --venues, not --venue`
          : `sports ${command.name()} takes no venue`,
      );
    }
  }

  // 2026-11-06: the discovery read. launchStatus is a label,
  // not a filter: preview sports are served too, so the help says so.
  const launches = sports
    .command('launches')
    .description(
      'launch status per sport; launchStatus is a label, not a filter: preview sports are served too',
    );
  launches.action(() => {
    noVenue(launches);
    return remote(
      launches,
      () => client().then((sdk) => withSportsHint(() => sdk.fetchSportsLaunches())),
      formatLaunches,
    );
  });

  const facets = sports.command('facets').description('browse the sports facet cascade');
  addCatalogFilters(facets);
  facets.action(() => {
    noVenue(facets);
    const params = defined({ ...facets.opts<SportsFacetsParams>() });
    return remote(
      facets,
      () => client().then((sdk) => withSportsHint(() => sdk.fetchSportsFacets(params))),
      formatFacets,
    );
  });

  const competitions = sports.command('competitions').description('list sports competitions');
  competitions.option('--sport <slug>', 'sport slug');
  competitions.action(() => {
    noVenue(competitions);
    const params = defined({ ...competitions.opts<SportsCompetitionsParams>() });
    return remote(
      competitions,
      () => client().then((sdk) => withSportsHint(() => sdk.fetchSportsCompetitions(params))),
      formatCatalog,
    );
  });

  const teams = sports.command('teams [query]').description('find teams by name');
  addCatalogFilters(teams);
  teams.action((query: string | undefined) => {
    noVenue(teams);
    const params = defined({ ...teams.opts<SportsTeamsParams>(), q: query });
    return remote(
      teams,
      () => client().then((sdk) => withSportsHint(() => sdk.fetchSportsTeams(params))),
      formatCatalog,
    );
  });

  const fixtures = sports.command('fixtures').description('list fixture identities and blocks');
  addWindowFilters(fixtures);
  fixtures.action(() => {
    const venue = context.venue(fixtures);
    const params = defined({
      ...fixtures.opts<SportsFixturesParams>(),
      venue: venue === 'router' ? undefined : venue,
    });
    return remote(
      fixtures,
      () => client().then((sdk) => withSportsHint(() => sdk.fetchSportsFixtures(params))),
      formatFixtures,
    );
  });

  const fixture = sports.command('fixture <fixtureId>').description('read one fixture');
  fixture.action((id: string) => {
    noVenue(fixture);
    const checkedId = fixtureId(id);
    return remote(
      fixture,
      () => client().then((sdk) => withSportsHint(() => sdk.fetchSportsFixture(checkedId))),
      formatFixture,
    );
  });

  const screen = sports.command('screen').description('compare sports prices across venues');
  addWindowFilters(screen);
  addPriceFilters(screen);
  screen.option('--line <n>', 'market line', finiteLine);
  screen.addOption(new Option('--sort <sort>').choices(['kickoff', 'edge']));
  screen.action(() => {
    noVenue(screen, true);
    const params = defined({ ...screen.opts<SportsScreenParams>() });
    return remote(
      screen,
      () => client().then((sdk) => withSportsHint(() => sdk.fetchSportsScreen(params))),
      formatScreen,
    );
  });

  const compare = sports
    .command('compare <fixtureId>')
    .description('compare every line of a fixture market block');
  addPriceFilters(compare);
  compare.action((id: string) => {
    noVenue(compare, true);
    const params = {
      ...defined({ ...compare.opts<Omit<CompareFixturePricesParams, 'fixtureId'>>() }),
      fixtureId: fixtureId(id),
    };
    return remote(
      compare,
      () => client().then((sdk) => withSportsHint(() => sdk.compareFixturePrices(params))),
      formatCompare,
    );
  });

  const history = sports.command('history <fixtureId>').description('read fixture price history');
  // WHY (2026-09-29, SPORTS-3.1): Recorded series accept a line, but no averaging overrides.
  history.addOption(new Option('--market-type <type>').choices(MARKET_TYPES));
  history.option('--period <p>', 'market period');
  history.addOption(new Option('--line-team <team>').choices(['team1', 'team2']));
  history.option('--line <n>', 'market line', finiteLine);
  history.option('--venues <list>', 'comma-separated price venues', commaSeparated);
  history.option('--from <iso>', 'history window start, ISO instant');
  history.option('--to <iso>', 'history window end, ISO instant');
  history.addOption(
    new Option('--interval <interval>').choices(['1m', '5m', '15m', '1h', '6h', '1d']),
  );
  history.action((id: string) => {
    noVenue(history, true);
    const params: FetchFixturePriceHistoryParams = {
      fixtureId: fixtureId(id),
      ...defined({ ...history.opts<Omit<FetchFixturePriceHistoryParams, 'fixtureId'>>() }),
    };
    return remote(
      history,
      () =>
        client().then((sdk) => withSportsHint(() => sdk.fetchFixturePriceHistory(params), true)),
      formatHistory,
    );
  });
}

interface SportsResultInfo {
  meta?: SportsMeta;
  nextCursor?: string;
}

function footer(result: SportsResultInfo, edge = false): string {
  let text = edge ? EDGE_NOTE : '';
  if (result.meta?.degraded) {
    text += `DEGRADED (${result.meta.degradedReason}): some prices come from the last good snapshot; check the stale flag per cell.\n`;
  }
  if (result.nextCursor !== undefined) text += `Next page: --cursor ${result.nextCursor}\n`;
  return text;
}

function selectionLabel(selection: SportsSelectionRef): string {
  return selection.team?.name ?? selection.key;
}

function price(value: SportsPrice | null): string {
  if (value === null) return ABSENT;
  return `${value.american > 0 ? '+' : ''}${value.american} / ${value.decimal}`;
}

function prices(row: SportsSelectionRow): string[] {
  const best = row.best;
  // WHY (2026-09-23, L12): Never fall back to net for unknown fees, even on inconsistent input.
  const bestPrice = best ? (best.feeUnknown ? best.gross : best.net) : null;
  const bestText =
    best && bestPrice
      ? `${best.venue} ${price(bestPrice)}${best.feeUnknown ? ' (gross; fee unknown)' : ''}`
      : ABSENT;
  const edge =
    row.edge === null ? ABSENT : `${row.edge > 0 ? '+' : ''}${(row.edge * 100).toFixed(2)}%`;
  return [
    selectionLabel(row.selection),
    bestText,
    price(row.avg),
    `${edge}${row.edgeOnGross ? ' (gross)' : ''}`,
  ];
}

function line(block: SportsMarketBlock): string {
  if (block.line === null) return ABSENT;
  const team =
    (block.marketType === 'spread' || block.marketType === 'team_total') && block.lineTeam
      ? ` (${selectionLabel(block.lineTeam)})`
      : '';
  return `${block.line}${team}`;
}

function fixtureLabel(row: SportsFixtureRow): string {
  return row.home && row.away
    ? `${row.home.name} v ${row.away.name}`
    : `${row.teams[0].name} / ${row.teams[1].name}`;
}

function kickoff(row: SportsFixtureRow): string {
  return row.kickoffPrecision === 'date' ? `${row.eventDate} (date)` : (row.kickoffAt ?? ABSENT);
}

function formatScreen(value: unknown): string {
  const rows = value as SportsFixtureRow[] & SportsResultInfo;
  const table = rows.flatMap((row) => {
    const identity = [kickoff(row), fixtureLabel(row), row.status];
    const block = row.market;
    return block
      ? block.selections.map((selection) => [...identity, line(block), ...prices(selection)])
      : [[...identity, ABSENT, ABSENT, ABSENT, ABSENT, ABSENT]];
  });
  return (
    formatTable(
      ['Kickoff', 'Fixture', 'Status', 'Line', 'Selection', 'Best', 'Avg', 'Edge*'],
      table,
    ) + footer(rows, table.length > 0)
  );
}

function blockTable(blocks: SportsMarketBlock[]): string {
  const rows = blocks.flatMap((block) =>
    block.selections.map((selection) => [
      block.marketType,
      block.period,
      line(block),
      ...prices(selection),
    ]),
  );
  return (
    formatTable(['Market', 'Period', 'Line', 'Selection', 'Best', 'Avg', 'Edge*'], rows) +
    (rows.length > 0 ? EDGE_NOTE : '')
  );
}

function formatCompare(value: unknown): string {
  const blocks = value as SportsMarketBlock[] & SportsResultInfo;
  return blockTable(blocks) + footer(blocks);
}

function historyPrice(point: FixturePriceHistoryPoint | null): string {
  if (point === null) return ABSENT;
  const value = point.feeUnknown ? point.gross : point.net;
  return price(value) + (value && point.feeUnknown ? ' (gross; fee unknown)' : '');
}

function formatHistory(value: unknown): string {
  const result = value as FixturePriceHistoryResult;
  const { movement, meta } = result;
  const table = formatTable(
    ['Venue', 'Selection', 'Line', 'Open', 'Close', 'Current', 'Points'],
    result.series.map((series) => [
      series.venue,
      selectionLabel(series.selection),
      series.line,
      historyPrice(series.open),
      historyPrice(series.close),
      historyPrice(series.current),
      series.points.length,
    ]),
  );
  // WHY (2026-09-29, SPORTS-3.1): Degraded history reports recorder gaps, not mirror fallback.
  const warning = meta.degraded
    ? `DEGRADED (${meta.degradedReason}): recorder stale: newest samples may be missing.\n`
    : '';
  return (
    table +
    `Movement: open ${movement.open?.line ?? ABSENT}, close ${movement.close ?? ABSENT}, ` +
    `current ${movement.current?.line ?? ABSENT}; ${movement.changes.length} changes\n` +
    warning
  );
}

function formatFixture(value: unknown): string {
  const row = value as SportsFixtureResult;
  return (
    `Fixture: ${fixtureLabel(row)}\nFixture ID: ${row.fixtureId}\nSport: ${row.sport}\n` +
    `Competition: ${row.competition.name}\nKickoff: ${kickoff(row)}\nStatus: ${row.status}\n` +
    `Venues: ${row.venues.join(', ')}\n` +
    blockTable(row.markets) +
    footer(row)
  );
}

function formatFixtures(value: unknown): string {
  const rows = value as SportsFixtureListRow[] & SportsResultInfo;
  return (
    formatTable(
      ['Kickoff', 'Fixture', 'Competition', 'Status', 'Venues', 'Blocks'],
      rows.map((row) => [
        kickoff(row),
        fixtureLabel(row),
        row.competition.name,
        row.status,
        row.venues.join(', '),
        row.markets.length,
      ]),
    ) + footer(rows)
  );
}

function formatFacets(value: unknown): string {
  const result = value as SportsFacetsResult;
  const rows = result.sports.flatMap((sport) =>
    sport.competitions.flatMap((competition) =>
      competition.marketTypes.flatMap((market) =>
        market.periods.map((period) => [
          sport.sport,
          competition.name,
          market.marketType,
          market.active,
          period.period,
          period.count,
          period.fixtures,
          period.venues.join(', '),
        ]),
      ),
    ),
  );
  return (
    formatTable(
      [
        'Sport',
        'Competition',
        'Market type',
        'Screenable',
        'Period',
        'Markets',
        'Fixtures',
        'Venues',
      ],
      rows,
    ) + footer(result)
  );
}

function formatCatalog(value: unknown): string {
  return formatHuman(value) + footer(value as SportsResultInfo);
}

/** 2026-11-06: the date part of an ISO instant, for a compact human line. */
function launchDate(value: string): string {
  return value.slice(0, 10);
}

function formatLaunches(value: unknown): string {
  const data = value as SportsLaunchesData;
  const lines = data.sports.map((row) => {
    const record = row.record;
    if (row.launchStatus !== 'launched' || record === null)
      return `${row.sport}  ${row.launchStatus}`;
    // WHY (2026-11-06): a bare servedPairs count would read as a live total. It is the
    // audited launch snapshot, so the snapshot date is printed with it.
    // 2026-11-08: venueJoins ships; older responses may omit it, so skip their join line.
    const joins: readonly SportsLaunchVenueJoin[] | undefined = record.venueJoins;
    const later = (joins ?? [])
      .filter((join) => join.joinedAt !== record.launchedAt)
      .map((join) => `${join.venue}=${join.joinedAt}`);
    return [
      `${row.sport}  ${row.launchStatus}  venues=${record.venueCount}  launchedAt=${launchDate(record.launchedAt)}`,
      `  Venues: ${record.venues.join(', ')}`,
      `  servedPairs=${record.servedPairs} (at the launch snapshot ${launchDate(record.snapshotAt)})`,
      ...(later.length > 0 ? [`  Joined later: ${later.join(', ')}`] : []),
    ].join('\n');
  });
  return lines.join('\n') + '\n';
}
