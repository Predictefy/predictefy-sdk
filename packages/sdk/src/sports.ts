// sports.ts: mirrors the OpenAPI Sports* schemas name for name.
// Wire shapes come from @predictefy/sports-screen. Routes are off by default.
// WHY (2026-09-23, L12): Keep field declarations parseable by the reads parity guard.

/** Market types supported by the sports price comparison screen. */
export type SportsScreenMarketType =
  | 'moneyline'
  | 'match_result'
  | 'spread'
  | 'total'
  | 'team_total'
  | 'btts'
  | 'halftime_result';
/** Mirror status; final means our keyed markets closed, not a settlement claim. */
export type SportsFixtureStatus = 'scheduled' | 'live' | 'final' | 'postponed' | 'cancelled';
/** The reason an executable quote is absent. */
export type SportsPriceNullReason =
  | 'no_asks'
  | 'book_unavailable'
  | 'synthetic_book'
  | 'market_not_open';
/** The selection kind within a sports market. */
export type SportsSelectionKind = 'team' | 'draw' | 'over' | 'under' | 'yes' | 'no';
/** The canonical fixture team slot for a line. */
export type SportsLineTeam = 'team1' | 'team2';
/** The server ordering for the sports screen. */
export type SportsScreenSort = 'kickoff' | 'edge';
/** Why a market could not be placed in a fixture block. */
export type SportsUnplacedReason =
  | 'selections_unmapped'
  | 'line_team_unknown'
  | 'line_missing'
  | 'home_away_unstated'
  | 'selection_team_not_in_fixture'
  | 'selection_not_in_set';
/** Why the sports mirror is serving degraded data. */
export type SportsDegradedReason =
  | 'engine_heartbeat_missing'
  | 'engine_heartbeat_stale'
  | 'redis_unavailable';

/** Canonical team identity. */
export interface SportsTeamRef {
  id: string;
  name: string;
}
/** Canonical competition identity and source-stated time zone. */
export interface SportsCompetitionRef {
  id: string;
  name: string;
  timeZone: string | null;
}
/** Server-provided probability, American odds and decimal odds. */
export interface SportsPrice {
  probability: number;
  american: number;
  decimal: number;
}
/** Canonical selection identity with source-stated side and team. */
export interface SportsSelectionRef {
  key: string;
  kind: SportsSelectionKind;
  side: 'home' | 'away' | null;
  team: SportsTeamRef | null;
}
/** Catalog and stale cells never win best; feeUnknown implies net: null; asOf is the quote clock. */
export interface SportsCell {
  venue: string;
  marketId: string;
  outcomeId: string;
  selection: string;
  gross: SportsPrice | null;
  grossReason: SportsPriceNullReason | null;
  net: SportsPrice | null;
  feeBps: number | null;
  feeUnknown: boolean;
  sizeAtPrice: number | null;
  asOf: string | null;
  stale: boolean;
  source: 'live' | 'catalog';
  /** The venue's parent event slug. Set only for the venues the repo projects it for, and omitted when unknown. */
  eventSlug?: string | null;
  /** 2026-11-01: the cell's sport and venue claim. */
  launchStatus: SportsLaunchStatus;
}
/** avg, fair, edge and hold are Predictefy's own calculations; edge is null if fair is null; edgeOnGross marks unknown fees. */
export interface SportsSelectionRow {
  selection: SportsSelectionRef;
  cells: SportsCell[];
  best: SportsCell | null;
  avg: SportsPrice | null;
  fair: SportsPrice | null;
  edge: number | null;
  edgeOnGross: boolean;
}
/** A line and the venues that offer it. */
export interface SportsLineSummary {
  line: number | null;
  venues: string[];
}
/** Predictefy's own hold calculation, averaged and per venue. */
export interface SportsHold {
  average: number | null;
  byVenue: Record<string, number>;
}
/** One market, period and line with its price comparison selections. */
export interface SportsMarketBlock {
  marketType: SportsScreenMarketType;
  period: string;
  line: number | null;
  lineTeam: SportsSelectionRef | null;
  lines: SportsLineSummary[];
  hold: SportsHold;
  selections: SportsSelectionRow[];
}
/** Available lines and venues for a fixture market block. */
export interface SportsBlockAvailability {
  marketType: SportsScreenMarketType;
  period: string;
  slot: SportsLineTeam | null;
  lines: (number | null)[];
  venues: string[];
}
/** Counts of markets omitted from comparison, keyed by reason. */
export interface SportsUnplaced {
  selections_unmapped?: number;
  line_team_unknown?: number;
  line_missing?: number;
  home_away_unstated?: number;
  selection_team_not_in_fixture?: number;
  selection_not_in_set?: number;
}

// 2026-10-29: the launch status, the launch record and the
// static soccer settlement disclosure, mirroring the OpenAPI schemas in document order.
/** launched or preview; see the Launch status section of the sports guide. */
export type SportsLaunchStatus = 'launched' | 'preview';
/** The 16 venues with a soccer venue pair; opinion and rain joined on 2026-11-01. */
export type SportsSoccerVenue =
  | 'gemini'
  | 'hyperliquid'
  | 'kalshi'
  | 'limitless'
  | 'myriad'
  | 'novig'
  | 'opinion'
  | 'pascal'
  | 'polymarket'
  | 'polymarket_us'
  | 'pred'
  | 'predictfun'
  | 'predictstreet'
  | 'rain'
  | 'sxbet'
  | 'xo';
/** 2026-11-12: all disclosure classes in OpenAPI enum order. */
export type SportsDisclosureClassKey =
  | 'postponement_void_window'
  | 'extra_time_penalties'
  | 'stat_correction'
  | 'player_did_not_play'
  | 'exact_line_push'
  | 'draw_payout'
  | 'overtime_period_scope'
  | 'tie_payout';
/** 2026-11-12: soccer keys keep classes-to-cells indexing within the six soccer cells. */
export type SportsSoccerDisclosureClassKey =
  | 'postponement_void_window'
  | 'extra_time_penalties'
  | 'stat_correction'
  | 'player_did_not_play'
  | 'exact_line_push'
  | 'draw_payout';
/** 2026-11-12: American football keys stay separate from the served soccer contract. */
export type SportsAmericanFootballDisclosureClassKey =
  | 'postponement_void_window'
  | 'overtime_period_scope'
  | 'player_did_not_play'
  | 'stat_correction'
  | 'tie_payout'
  | 'exact_line_push';
/**
 * Why a stated cell counts as stated. sport_rule, venue_wide_rule, convention and market_text
 * can derive a mark.
 * 2026-11-10 (AF disclosure condition 2(b)): convention and market_text joined the enum.
 */
export type SportsDisclosureBasis =
  | 'sport_rule'
  | 'venue_wide_rule'
  | 'other_sport_terms'
  | 'partial'
  | 'convention'
  | 'market_text';
/** A stated cell: the venue rule, its source, the read date and why it counts as stated. */
export interface SportsDisclosureStatedCell {
  code: string;
  sentence: string;
  sourceUrl: string;
  readOn: string;
  basis: SportsDisclosureBasis;
}
/** The fixed not-stated cell: no basis and no source URL. */
export interface SportsDisclosureNotStatedCell {
  code: 'not_stated';
  sentence: 'not stated by the venue';
  sourceUrl: null;
  readOn: string;
}
/** The pending form: a rule withdrawn until its verification against live market text ends. */
export interface SportsDisclosurePendingCell {
  code: 'pending_verification';
  sentence: 'Verification of this rule against live market text is in progress.';
  sourceUrl: null;
  readOn: string;
}
/**
 * The not-applicable form (authority F3, 2026-11-01): no soccer market read at this venue
 * carries the feature the rule describes. It claims nothing, so it has no basis.
 */
export interface SportsDisclosureNotApplicableCell {
  code: 'not_applicable';
  sentence: 'No soccer market read at this venue carries the feature this rule describes.';
  sourceUrl: null;
  readOn: string;
}
/** One settlement cell, stated, not stated, pending verification or not applicable. */
export type SportsDisclosureCell =
  | SportsDisclosureStatedCell
  | SportsDisclosureNotStatedCell
  | SportsDisclosurePendingCell
  | SportsDisclosureNotApplicableCell;
/**
 * One venue's cell for every SportsSoccerDisclosureClassKey.
 * 2026-11-12: explicit fields preserve the OpenAPI interface parity check.
 */
export interface SportsSettlementVenueCells {
  postponement_void_window: SportsDisclosureCell;
  extra_time_penalties: SportsDisclosureCell;
  stat_correction: SportsDisclosureCell;
  player_did_not_play: SportsDisclosureCell;
  exact_line_push: SportsDisclosureCell;
  draw_payout: SportsDisclosureCell;
}
/** One venue's cell inside a derived pair mark; basis is absent when not stated, pending or not applicable. */
export interface SportsSettlementPairCell {
  venue: SportsSoccerVenue;
  code: string;
  sentence: string;
  sourceUrl: string | null;
  readOn: string;
  basis?: SportsDisclosureBasis;
}
/** Three-valued derived mark; same and differs need two comparable stated cells. */
export type SportsPairMarkValue = 'same' | 'differs' | 'not_stated';
/** One derived mark for one class on one venue pair, carrying both cells. */
export interface SportsSettlementPairMark {
  venueA: SportsSoccerVenue;
  venueB: SportsSoccerVenue;
  class: SportsSoccerDisclosureClassKey;
  mark: SportsPairMarkValue;
  cells: [SportsSettlementPairCell, SportsSettlementPairCell];
}
/** One settlement class in the published hazard order. */
export interface SportsDisclosureClass {
  key: SportsSoccerDisclosureClassKey;
  description: string;
}
/** One soccer venue and its six settlement cells. */
export interface SportsSettlementVenue {
  venue: SportsSoccerVenue;
  cells: SportsSettlementVenueCells;
}
/** The static soccer settlement matrix served on the soccer launch row. */
export interface SportsSettlementDisclosure {
  version: string;
  researchReadOn: string;
  classes: SportsDisclosureClass[];
  venues: SportsSettlementVenue[];
  pairMarks: SportsSettlementPairMark[];
}
/** 2026-11-12: football cells cover only the six football settlement classes. */
export type SportsAmericanFootballSettlementVenueCells = Record<
  SportsAmericanFootballDisclosureClassKey,
  SportsDisclosureCell
>;
/** 2026-11-12: football venues are fixed by the launch freeze, separately from soccer. */
export interface SportsAmericanFootballSettlementPairCell extends Omit<
  SportsSettlementPairCell,
  'venue'
> {
  venue: string;
}
/** 2026-11-12: football pair marks use football keys and the frozen venue set. */
export interface SportsAmericanFootballSettlementPairMark extends Omit<
  SportsSettlementPairMark,
  'venueA' | 'venueB' | 'class' | 'cells'
> {
  venueA: string;
  venueB: string;
  class: SportsAmericanFootballDisclosureClassKey;
  cells: [SportsAmericanFootballSettlementPairCell, SportsAmericanFootballSettlementPairCell];
}
/** 2026-11-12: a separate football disclosure preserves soccer consumer indexing. */
export interface SportsAmericanFootballSettlementDisclosure extends Omit<
  SportsSettlementDisclosure,
  'classes' | 'venues' | 'pairMarks'
> {
  classes: { key: SportsAmericanFootballDisclosureClassKey; description: string }[];
  venues: { venue: string; cells: SportsAmericanFootballSettlementVenueCells }[];
  pairMarks: SportsAmericanFootballSettlementPairMark[];
}
// 2026-10-31: the launch record carries coverage
// facts only and mirrors the reads SportLaunch type.
// 2026-11-06: venueJoins is optional here, unlike reads, so an
// answer served before the field existed still parses.
/** One venue and the date it entered the launch. */
export interface SportsLaunchVenueJoin {
  /** Venue slug; one of the launch's venues. */
  venue: string;
  /**
   * The start of the venue's flip window, UTC, exactly as the window record states; equals
   * launchedAt for venues present at the launch; never before launchedAt. The roll's completion
   * stamp lives in the window record, not in the API. xo is the documented exception: its entry is
   * the completion stamp of the second API host roll.
   * 2026-11-08: align with the reads window-start convention.
   */
  joinedAt: string;
}
/** One sport's launch coverage facts (2026-10-31 path LC-2). */
export interface SportsLaunchRecord {
  /** Canonical sport slug. */
  sport: string;
  /** ISO date-time of the launch flip window. */
  launchedAt: string;
  /** The time the launch coverage facts were measured; never after launchedAt. The servedPairs
   *  count is as of this time. */
  snapshotAt: string;
  /** Venue slugs the launch covers, sorted ascending. */
  venues: readonly string[];
  /**
   * Each venue's entry into the launch, in venues order. Optional so an answer served before
   * the field existed still parses.
   */
  venueJoins?: readonly SportsLaunchVenueJoin[];
  /** Number of covered venues; equals venues.length, including venues that joined after
   *  snapshotAt. */
  venueCount: number;
  /** Pairs served when the sport launched, measured at snapshotAt. Not a live count; it does not
   *  change after launch. */
  servedPairs: number;
  /** The settlement disclosure version the launch published. */
  disclosureVersion: string;
}
/** One sport row of GET /v1/sports/launches; record is null for a preview sport. */
export interface SportsLaunchesRow {
  sport: string;
  launchStatus: SportsLaunchStatus;
  record: SportsLaunchRecord | null;
  settlementDisclosure: SportsSettlementDisclosure | null;
}
/** 2026-11-12: use football disclosure types only when explicitly typing the football row. */
export interface SportsAmericanFootballLaunchesRow extends Omit<
  SportsLaunchesRow,
  'sport' | 'settlementDisclosure'
> {
  sport: 'american_football';
  settlementDisclosure: SportsAmericanFootballSettlementDisclosure | null;
}
/** The static launch answer data, cached by ETag. */
export interface SportsLaunchesData {
  generatedAt: string;
  disclosureVersion: string;
  sports: SportsLaunchesRow[];
}

/** One screen row; status final means our keyed markets closed, not a settlement claim. */
export interface SportsFixtureRow {
  fixtureId: string;
  sport: string;
  launchStatus: SportsLaunchStatus;
  competition: SportsCompetitionRef;
  home: SportsTeamRef | null;
  away: SportsTeamRef | null;
  teams: [SportsTeamRef, SportsTeamRef];
  kickoffAt: string | null;
  kickoffPrecision: 'exact' | 'date';
  eventDate: string;
  status: SportsFixtureStatus;
  venues: string[];
  market: SportsMarketBlock | null;
  degradedReason?: 'snapshot_unavailable';
}
/** Fixture identity with block availability, without price cells. */
export interface SportsFixtureListRow {
  fixtureId: string;
  sport: string;
  launchStatus: SportsLaunchStatus;
  competition: SportsCompetitionRef;
  home: SportsTeamRef | null;
  away: SportsTeamRef | null;
  teams: [SportsTeamRef, SportsTeamRef];
  kickoffAt: string | null;
  kickoffPrecision: 'exact' | 'date';
  eventDate: string;
  status: SportsFixtureStatus;
  venues: string[];
  market: null;
  markets: SportsBlockAvailability[];
  unplaced: SportsUnplaced;
}
/** Fixture identity with full price comparison blocks. */
export interface SportsFixtureDetail {
  fixtureId: string;
  sport: string;
  launchStatus: SportsLaunchStatus;
  competition: SportsCompetitionRef;
  home: SportsTeamRef | null;
  away: SportsTeamRef | null;
  teams: [SportsTeamRef, SportsTeamRef];
  kickoffAt: string | null;
  kickoffPrecision: 'exact' | 'date';
  eventDate: string;
  status: SportsFixtureStatus;
  venues: string[];
  market: null;
  markets: SportsMarketBlock[];
  unplaced: SportsUnplaced;
}
/** A competition in the current sports catalog. */
export interface SportsCompetition {
  id: string;
  sport: string;
  launchStatus: SportsLaunchStatus;
  name: string;
  active: boolean;
  venues: string[];
  count: number;
}
/** A team and its catalog competitions. */
export interface SportsTeam {
  id: string;
  name: string;
  sport: string;
  launchStatus: SportsLaunchStatus;
  competitions: string[];
}
/** Engine heartbeat and snapshot counts. */
export interface SportsEngineMeta {
  heartbeatAt: string | null;
  lagMs: number | null;
  fixtures: number;
  blocks: number;
}
/** Index refresh time and fixture count. */
export interface SportsIndexMeta {
  refreshedAt: string;
  fixtures: number;
}
/** Server freshness thresholds in milliseconds. */
export interface SportsFreshness {
  live: 30000;
  day: 120000;
  week: 1200000;
}
/** Catalog metadata, including degraded and unavailable facets states. */
export interface SportsMeta {
  asOf: string;
  degraded: boolean;
  degradedReason: SportsDegradedReason | 'facets_unavailable' | null;
  engine: SportsEngineMeta;
  index: SportsIndexMeta;
}
/** Screen metadata with freshness thresholds and unplaced counts. */
export interface SportsScreenMeta {
  asOf: string;
  degraded: boolean;
  degradedReason: SportsDegradedReason | null;
  engine: SportsEngineMeta;
  index: SportsIndexMeta;
  freshness: SportsFreshness;
  unplaced: SportsUnplaced;
}
/** Fixture metadata with snapshot revision. */
export interface SportsFixtureMeta {
  asOf: string;
  degraded: boolean;
  degradedReason: SportsDegradedReason | null;
  engine: SportsEngineMeta;
  index: SportsIndexMeta;
  freshness: SportsFreshness;
  unplaced: SportsUnplaced;
  rev: number;
}
/** Keyset page metadata; nextCursor stays null at the end. */
export interface SportsPage {
  limit: number;
  hasMore: boolean;
  nextCursor: string | null;
}
/** Fixture counts by venue for a facet line. */
export interface SportsFacetLineFixtures {
  byVenue: Record<string, number>;
}
/** Line-level counts and venue availability. */
export interface SportsFacetLine {
  line: number | null;
  count: number;
  fixtures: SportsFacetLineFixtures;
  venues: string[];
}
/** Period-level counts, venues and lines. */
export interface SportsFacetPeriod {
  period: string;
  count: number;
  fixtures: number | null;
  venues: string[];
  lines: SportsFacetLine[];
}
/** marketType is a string because facets include every type, screenable or not. */
export interface SportsFacetMarketType {
  marketType: string;
  active: boolean;
  count: number;
  fixtures: number | null;
  venues: string[];
  periods: SportsFacetPeriod[];
}
/** Competition-level facet counts and market types. */
export interface SportsFacetCompetition {
  id: string;
  name: string;
  active: boolean;
  count: number;
  fixtures: number;
  venues: string[];
  marketTypes: SportsFacetMarketType[];
}
/** Sport-level facet counts and competitions. */
export interface SportsFacetSport {
  sport: string;
  launchStatus: SportsLaunchStatus;
  count: number;
  fixtures: number;
  venues: string[];
  competitions: SportsFacetCompetition[];
}
/** The sports facet tree. */
export interface SportsFacets {
  sports: SportsFacetSport[];
}

/** Sampling intervals supported by fixture price history. */
type FixturePriceHistoryInterval = '1m' | '5m' | '15m' | '1h' | '6h' | '1d';
/** Why the recorded kickoff block is unavailable. */
type FixturePriceHistoryClosingUnavailable = 'kickoff_not_exact' | 'before_kickoff' | 'no_samples';
// WHY (2026-09-29, SPORTS-3.1): Recorder health is separate from sports mirror health.
/** Why retained fixture history is served with degraded recorder metadata. */
export type FixturePriceHistoryDegradedReason =
  | 'recorder_stale'
  | 'recorder_not_writing'
  | 'redis_unavailable';

/** Recorded best ask; net is non-null only when feeUnknown is false and net is available. */
export interface FixturePriceHistoryPoint {
  at: string;
  asOf: string | null;
  gross: SportsPrice | null;
  net: SportsPrice | null;
  feeUnknown: boolean;
  sizeAtPrice: number | null;
  stale: boolean;
  source: 'live' | 'catalog';
  reason: SportsPriceNullReason | 'removed' | null;
  marketId: string;
  outcomeId: string;
}
/** One venue, selection and line; opening and closing marks survive sample retention. */
export interface FixturePriceHistorySeries {
  venue: string;
  /** 2026-11-01: the series entry's sport and venue claim. */
  launchStatus: SportsLaunchStatus;
  selection: SportsSelectionRef;
  line: number | null;
  open: FixturePriceHistoryPoint | null;
  close: FixturePriceHistoryPoint | null;
  /** Latest retained state, which can fall outside the requested window. */
  current: FixturePriceHistoryPoint | null;
  points: FixturePriceHistoryPoint[];
}
/** One recorded main-line change. */
export interface FixturePriceHistoryMainLinePoint {
  at: string;
  line: number | null;
}
/** Main-line movement; close is the line from the recorded kickoff block. */
export interface FixturePriceHistoryMovement {
  open: FixturePriceHistoryMainLinePoint | null;
  current: FixturePriceHistoryMainLinePoint | null;
  close: number | null;
  changes: FixturePriceHistoryMainLinePoint[];
}
/** Recorded history from the History database with priceBasis best_ask.
 *  Samples are retained for 90 days. */
export interface FixturePriceHistory {
  fixtureId: string;
  sport: string;
  launchStatus: SportsLaunchStatus;
  competition: SportsCompetitionRef;
  home: SportsTeamRef | null;
  away: SportsTeamRef | null;
  teams: [SportsTeamRef, SportsTeamRef];
  kickoffAt: string | null;
  kickoffPrecision: 'exact' | 'date';
  eventDate: string;
  status: SportsFixtureStatus;
  marketType: SportsScreenMarketType;
  period: string;
  lineTeam: SportsSelectionRef | null;
  line: number | null;
  lines: (number | null)[];
  movement: FixturePriceHistoryMovement;
  /** Recorded kickoff state; fair, edge and hold are Predictefy calculations. */
  closing: SportsMarketBlock | null;
  closingUnavailable: FixturePriceHistoryClosingUnavailable | null;
  series: FixturePriceHistorySeries[];
}
/** Resolved window and recorder health; retained prices remain available when degraded. */
export interface FixturePriceHistoryMeta {
  asOf: string;
  from: string;
  to: string;
  interval: FixturePriceHistoryInterval;
  priceBasis: 'best_ask';
  retentionDays: 90;
  truncated: boolean;
  degraded: boolean;
  degradedReason: FixturePriceHistoryDegradedReason | null;
}

// Request params: the REST query vocabulary. The SDK joins lists with commas.
/** Facet filters; time-window filters are not exposed. */
export interface SportsFacetsParams {
  sport?: string;
  competition?: string;
}
/** Competition catalog filters; limit caps the rows returned, an integer 1..200. */
export interface SportsCompetitionsParams {
  sport?: string;
  limit?: number;
}
/** Team catalog filters; q searches team names and limit is an integer 1..200. */
export interface SportsTeamsParams {
  sport?: string;
  competition?: string;
  q?: string;
  limit?: number;
}
/** Fixture filters; dates are ISO strings with seconds and an offset, dates, or Date objects. */
export interface SportsFixturesParams {
  sport?: string;
  competition?: string;
  team?: string;
  from?: string | Date;
  to?: string | Date;
  venue?: string;
  status?: SportsFixtureStatus[];
  limit?: number;
  cursor?: string;
}
/** Screen filters; the SDK joins lists and weight pairs for the REST query. */
export interface SportsScreenParams {
  sport?: string;
  competition?: string;
  marketType?: SportsScreenMarketType;
  period?: string;
  lineTeam?: SportsLineTeam;
  line?: number;
  from?: string | Date;
  to?: string | Date;
  status?: SportsFixtureStatus[];
  team?: string;
  venues?: string[];
  avgVenues?: string[];
  avgWeights?: Record<string, number>;
  sort?: SportsScreenSort;
  limit?: number;
  cursor?: string;
}
/** Fixture comparison filters; line is not exposed because the route returns every line. */
export interface CompareFixturePricesParams {
  fixtureId: string;
  marketType?: SportsScreenMarketType;
  period?: string;
  lineTeam?: SportsLineTeam;
  venues?: string[];
  avgVenues?: string[];
  avgWeights?: Record<string, number>;
}
/** History filters; off by default behind the sports and sports history switches.
 *  Public access requires both flags. Metered at the history weight (sports_history). */
export interface FetchFixturePriceHistoryParams {
  fixtureId: string;
  marketType?: SportsScreenMarketType;
  period?: string;
  lineTeam?: SportsLineTeam;
  line?: number;
  venues?: string[];
  from?: Date | string;
  to?: Date | string;
  interval?: FixturePriceHistoryInterval;
}

// Results: the data with the route's meta attached.
/** A sports data array with required route metadata attached. */
export type SportsListOf<T, M = SportsMeta> = T[] & { meta: M };
/** A sports data array with metadata, the wire page and an optional continuation cursor. */
export type SportsPageOf<T> = T[] & {
  meta: SportsScreenMeta;
  page: SportsPage;
  nextCursor?: string;
};
/** The facet tree with route metadata attached. */
export type SportsFacetsResult = SportsFacets & { meta: SportsMeta };
/** Fixture detail with revision metadata attached. */
export type SportsFixtureResult = SportsFixtureDetail & { meta: SportsFixtureMeta };
/** Recorded fixture prices with required history metadata attached. */
export type FixturePriceHistoryResult = FixturePriceHistory & { meta: FixturePriceHistoryMeta };
