"""Sports wire types, mirroring the OpenAPI schemas and sports-screen library.

A deployment can have the routes switched off (ROUTE_NOT_FOUND, not charged).
Prices and Predictefy's own fair, edge, and hold
calculations describe a price comparison, not an arbitrage claim.
"""

from __future__ import annotations

from typing import Literal, Optional, TypeAlias, TypedDict, Union


SportsScreenMarketType: TypeAlias = Literal[
    "moneyline", "match_result", "spread", "total", "team_total", "btts", "halftime_result"
]
SportsFixtureStatus: TypeAlias = Literal[
    "scheduled", "live", "final", "postponed", "cancelled"
]
SportsPriceNullReason: TypeAlias = Literal[
    "no_asks", "book_unavailable", "synthetic_book", "market_not_open"
]
FixturePriceHistoryReason: TypeAlias = Union[SportsPriceNullReason, Literal["removed"]]
SportsSelectionKind: TypeAlias = Literal["team", "draw", "over", "under", "yes", "no"]
SportsLineTeam: TypeAlias = Literal["team1", "team2"]
SportsScreenSort: TypeAlias = Literal["kickoff", "edge"]
SportsUnplacedReason: TypeAlias = Literal[
    "selections_unmapped",
    "line_team_unknown",
    "line_missing",
    "home_away_unstated",
    "selection_team_not_in_fixture",
    "selection_not_in_set",
]
SportsDegradedReason: TypeAlias = Literal[
    "engine_heartbeat_missing", "engine_heartbeat_stale", "redis_unavailable"
]


class SportsTeamRef(TypedDict):
    """Canonical team identity."""

    id: str
    name: str


class SportsCompetitionRef(TypedDict):
    """Canonical competition identity and its stated time zone."""

    id: str
    name: str
    timeZone: Optional[str]


class SportsPrice(TypedDict):
    """One server-provided price in probability, American, and decimal forms."""

    probability: float
    american: float
    decimal: float


class SportsSelectionRef(TypedDict):
    """Canonical selection; side and team are null when not stated."""

    key: str
    kind: SportsSelectionKind
    side: Optional[Literal["home", "away"]]
    team: Optional[SportsTeamRef]


class _RequiredSportsCell(TypedDict):
    venue: str
    marketId: str
    outcomeId: str
    selection: str
    gross: Optional[SportsPrice]
    grossReason: Optional[SportsPriceNullReason]
    net: Optional[SportsPrice]
    feeBps: Optional[float]
    feeUnknown: bool
    sizeAtPrice: Optional[float]
    asOf: Optional[str]
    stale: bool
    source: Literal["live", "catalog"]
    # 2026-11-01 (card 585, ruling 18:31:25Z): the cell's sport and venue claim.
    launchStatus: SportsLaunchStatus


class SportsCell(_RequiredSportsCell, total=False):
    """A venue quote; catalog and stale cells never win best.

    ``feeUnknown`` always has ``net: null``; ``asOf`` is the quote clock.
    """

    # WHY (2026-12-16, #2607): total=False keeps eventSlug NotRequired on Python 3.10 too.
    eventSlug: Optional[str]


class SportsSelectionRow(TypedDict):
    """Per-selection prices with Predictefy's own avg, fair, and edge calculations.

    Edge is null whenever fair is null; edgeOnGross marks an unknown-fee best.
    """

    selection: SportsSelectionRef
    cells: list[SportsCell]
    best: Optional[SportsCell]
    avg: Optional[SportsPrice]
    fair: Optional[SportsPrice]
    edge: Optional[float]
    edgeOnGross: bool


class SportsLineSummary(TypedDict):
    """Available venues for one line."""

    line: Optional[float]
    venues: list[str]


class SportsHold(TypedDict):
    """Predictefy's own average and per-venue hold calculations."""

    average: Optional[float]
    byVenue: dict[str, float]


class SportsMarketBlock(TypedDict):
    """Selections and comparison prices for one market type, period, and line."""

    marketType: SportsScreenMarketType
    period: str
    line: Optional[float]
    lineTeam: Optional[SportsSelectionRef]
    lines: list[SportsLineSummary]
    hold: SportsHold
    selections: list[SportsSelectionRow]


class SportsBlockAvailability(TypedDict):
    """Available lines and venues for a fixture's market block."""

    marketType: SportsScreenMarketType
    period: str
    slot: Optional[SportsLineTeam]
    lines: list[Optional[float]]
    venues: list[str]


class SportsUnplaced(TypedDict, total=False):
    """Sparse counts of markets that could not be placed in the grid."""

    selections_unmapped: int
    line_team_unknown: int
    line_missing: int
    home_away_unstated: int
    selection_team_not_in_fixture: int
    selection_not_in_set: int


# 2026-10-29 (card 585, sport-by-sport launch): the launch status, the launch record and the
# static soccer settlement disclosure, mirroring the OpenAPI schemas in document order.
SportsLaunchStatus: TypeAlias = Literal["launched", "preview"]
# The 16 venues with a soccer venue pair; opinion and rain joined on 2026-11-01.
SportsSoccerVenue: TypeAlias = Literal[
    "gemini",
    "hyperliquid",
    "kalshi",
    "limitless",
    "myriad",
    "novig",
    "opinion",
    "pascal",
    "polymarket",
    "polymarket_us",
    "pred",
    "predictfun",
    "predictstreet",
    "rain",
    "sxbet",
    "xo",
]
# 2026-11-12: disclosure enums follow OpenAPI member order, including football additions.
SportsDisclosureClassKey: TypeAlias = Literal[
    "postponement_void_window",
    "extra_time_penalties",
    "stat_correction",
    "player_did_not_play",
    "exact_line_push",
    "draw_payout",
    "overtime_period_scope",
    "tie_payout",
]
SportsDisclosureBasis: TypeAlias = Literal[
    "sport_rule",
    "venue_wide_rule",
    "other_sport_terms",
    "partial",
    "convention",
    "market_text",
]


class SportsDisclosureStatedCell(TypedDict):
    """A stated cell: the venue rule, its source, the read date and the basis."""

    code: str
    sentence: str
    sourceUrl: str
    readOn: str
    basis: SportsDisclosureBasis


class SportsDisclosureNotStatedCell(TypedDict):
    """The fixed not-stated cell: no basis and no source URL."""

    code: Literal["not_stated"]
    sentence: Literal["not stated by the venue"]
    sourceUrl: None
    readOn: str


class SportsDisclosurePendingCell(TypedDict):
    """The pending form: a rule withdrawn until its verification against live text ends."""

    code: Literal["pending_verification"]
    sentence: Literal["Verification of this rule against live market text is in progress."]
    sourceUrl: None
    readOn: str


class SportsDisclosureNotApplicableCell(TypedDict):
    """The not-applicable form: no soccer market read at the venue carries the feature."""

    code: Literal["not_applicable"]
    sentence: Literal["No soccer market read at this venue carries the feature this rule describes."]
    sourceUrl: None
    readOn: str


# One settlement cell: stated, not stated, pending verification or not applicable (OpenAPI oneOf).
SportsDisclosureCell: TypeAlias = Union[
    SportsDisclosureStatedCell,
    SportsDisclosureNotStatedCell,
    SportsDisclosurePendingCell,
    SportsDisclosureNotApplicableCell,
]


class SportsSettlementVenueCells(TypedDict):
    """One venue's cell for every settlement class."""

    postponement_void_window: SportsDisclosureCell
    extra_time_penalties: SportsDisclosureCell
    stat_correction: SportsDisclosureCell
    player_did_not_play: SportsDisclosureCell
    exact_line_push: SportsDisclosureCell
    draw_payout: SportsDisclosureCell


class _RequiredSportsSettlementPairCell(TypedDict):
    venue: SportsSoccerVenue
    code: str
    sentence: str
    sourceUrl: Optional[str]
    readOn: str


class SportsSettlementPairCell(_RequiredSportsSettlementPairCell, total=False):
    """One venue's cell inside a derived pair mark.

    basis is absent when the cell is not stated, pending or not applicable.
    """

    basis: SportsDisclosureBasis


SportsPairMarkValue: TypeAlias = Literal["same", "differs", "not_stated"]

# Functional syntax preserves the wire key "class", a Python keyword.
# One derived mark for one class on one venue pair, carrying both cells.
SportsSettlementPairMark = TypedDict(
    "SportsSettlementPairMark",
    {
        "venueA": SportsSoccerVenue,
        "venueB": SportsSoccerVenue,
        "class": SportsDisclosureClassKey,
        "mark": SportsPairMarkValue,
        "cells": list[SportsSettlementPairCell],
    },
)


class SportsDisclosureClass(TypedDict):
    """One settlement class in the published hazard order."""

    key: SportsDisclosureClassKey
    description: str


class SportsSettlementVenue(TypedDict):
    """One soccer venue and its six settlement cells."""

    venue: SportsSoccerVenue
    cells: SportsSettlementVenueCells


class SportsSettlementDisclosure(TypedDict):
    """The static soccer settlement matrix served on the soccer launch row."""

    version: str
    researchReadOn: str
    classes: list[SportsDisclosureClass]
    venues: list[SportsSettlementVenue]
    pairMarks: list[SportsSettlementPairMark]


# 2026-10-31 (card 585 lane LC-2, owner decision 12:36:04Z): the launch record carries coverage
# facts only and mirrors the reads SportLaunch type.
class SportsLaunchVenueJoin(TypedDict):
    """One venue and the date it entered the launch (2026-11-06, card 585 launch venue joins)."""

    venue: str
    # The start of the venue's flip window, UTC, as the window record states; equals launchedAt
    # for venues present at the launch; never before launchedAt. The roll's completion stamp lives
    # in the window record. xo is the documented exception (its api-2 roll's completion stamp).
    joinedAt: str


class _RequiredSportsLaunchRecord(TypedDict):
    """Every required launch coverage fact."""

    sport: str
    # ISO date-time of the launch flip window.
    launchedAt: str
    # The time the launch coverage facts were measured; never after launchedAt. The servedPairs
    # count is as of this time.
    snapshotAt: str
    # Venue slugs the launch covers, sorted ascending.
    venues: list[str]
    # Number of covered venues; equals len(venues), including venues that joined after snapshotAt.
    venueCount: int
    # Pairs served when the sport launched, measured at snapshotAt. Not a live count; it does not
    # change after launch.
    servedPairs: int
    # The settlement disclosure version the launch published.
    disclosureVersion: str


class SportsLaunchRecord(_RequiredSportsLaunchRecord, total=False):
    """One sport's launch coverage facts (2026-10-31, card 585 lane LC-2).

    venueJoins is optional so an answer served before the field existed still parses.
    """

    # 2026-11-06 (card 585 launch venue joins): each venue's entry, in venues order.
    venueJoins: list[SportsLaunchVenueJoin]


class SportsLaunchesRow(TypedDict):
    """One sport row of GET /v1/sports/launches; record is null for a preview sport."""

    sport: str
    launchStatus: SportsLaunchStatus
    record: Optional[SportsLaunchRecord]
    settlementDisclosure: Optional[SportsSettlementDisclosure]


class SportsLaunchesData(TypedDict):
    """The static launch answer data, cached by ETag."""

    generatedAt: str
    disclosureVersion: str
    sports: list[SportsLaunchesRow]


class SportsLaunchesResponse(TypedDict):
    """The full static launch answer envelope."""

    success: Literal[True]
    data: SportsLaunchesData


class _RequiredSportsFixtureRow(TypedDict):
    fixtureId: str
    sport: str
    # 2026-10-29 (card 585): always served from now on; TypedDicts never validate, so an
    # answer served before this field existed still decodes and reads with .get().
    launchStatus: SportsLaunchStatus
    competition: SportsCompetitionRef
    home: Optional[SportsTeamRef]
    away: Optional[SportsTeamRef]
    teams: list[SportsTeamRef]
    kickoffAt: Optional[str]
    kickoffPrecision: Literal["exact", "date"]
    eventDate: str
    status: SportsFixtureStatus
    venues: list[str]
    market: Optional[SportsMarketBlock]


# WHY (2026-09-23, L12): keep sparse fields optional on Python 3.10 too.
class SportsFixtureRow(_RequiredSportsFixtureRow, total=False):
    """A screen row; final means our keyed markets closed, not a settlement claim."""

    degradedReason: Literal["snapshot_unavailable"]


class SportsFixtureListRow(TypedDict):
    """Fixture identity and block availability, with no selected price block."""

    fixtureId: str
    sport: str
    launchStatus: SportsLaunchStatus
    competition: SportsCompetitionRef
    home: Optional[SportsTeamRef]
    away: Optional[SportsTeamRef]
    teams: list[SportsTeamRef]
    kickoffAt: Optional[str]
    kickoffPrecision: Literal["exact", "date"]
    eventDate: str
    status: SportsFixtureStatus
    venues: list[str]
    market: None
    markets: list[SportsBlockAvailability]
    unplaced: SportsUnplaced


class SportsFixtureDetail(TypedDict):
    """Fixture identity and all price blocks; final is not a settlement claim."""

    fixtureId: str
    sport: str
    launchStatus: SportsLaunchStatus
    competition: SportsCompetitionRef
    home: Optional[SportsTeamRef]
    away: Optional[SportsTeamRef]
    teams: list[SportsTeamRef]
    kickoffAt: Optional[str]
    kickoffPrecision: Literal["exact", "date"]
    eventDate: str
    status: SportsFixtureStatus
    venues: list[str]
    market: None
    markets: list[SportsMarketBlock]
    unplaced: SportsUnplaced


class SportsCompetition(TypedDict):
    """Competition catalogue entry and market count."""

    id: str
    sport: str
    launchStatus: SportsLaunchStatus
    name: str
    active: bool
    venues: list[str]
    count: int


class SportsTeam(TypedDict):
    """Team catalogue entry and competition membership."""

    id: str
    name: str
    sport: str
    launchStatus: SportsLaunchStatus
    competitions: list[str]


class SportsEngineMeta(TypedDict):
    """Snapshot engine heartbeat, lag, and inventory counts."""

    heartbeatAt: Optional[str]
    lagMs: Optional[float]
    fixtures: int
    blocks: int


class SportsIndexMeta(TypedDict):
    """Fixture index refresh clock and count."""

    refreshedAt: str
    fixtures: int


class SportsFreshness(TypedDict):
    """Server freshness thresholds in milliseconds."""

    live: Literal[30000]
    day: Literal[120000]
    week: Literal[1200000]


class SportsMeta(TypedDict):
    """Sports catalogue metadata, including unavailable facets."""

    asOf: str
    degraded: bool
    degradedReason: Optional[Union[SportsDegradedReason, Literal["facets_unavailable"]]]
    engine: SportsEngineMeta
    index: SportsIndexMeta


class SportsScreenMeta(TypedDict):
    """Screen freshness and degradation metadata with unplaced-market counts."""

    asOf: str
    degraded: bool
    degradedReason: Optional[SportsDegradedReason]
    engine: SportsEngineMeta
    index: SportsIndexMeta
    freshness: SportsFreshness
    unplaced: SportsUnplaced


class SportsFixtureMeta(TypedDict):
    """Fixture freshness and degradation metadata with its snapshot revision."""

    asOf: str
    degraded: bool
    degradedReason: Optional[SportsDegradedReason]
    engine: SportsEngineMeta
    index: SportsIndexMeta
    freshness: SportsFreshness
    unplaced: SportsUnplaced
    rev: int


class SportsPage(TypedDict):
    """Keyset page hints; the wire cursor is null on the final page."""

    limit: int
    hasMore: bool
    nextCursor: Optional[str]


class SportsFacetLineFixtures(TypedDict):
    """Per-venue fixture counts for a facet line."""

    byVenue: dict[str, int]


class SportsFacetLine(TypedDict):
    """Line-level facet counts and venues."""

    line: Optional[float]
    count: int
    fixtures: SportsFacetLineFixtures
    venues: list[str]


class SportsFacetPeriod(TypedDict):
    """Period-level facet counts and available lines."""

    period: str
    count: int
    fixtures: Optional[int]
    venues: list[str]
    lines: list[SportsFacetLine]


class SportsFacetMarketType(TypedDict):
    """A facet marketType is a string: facets include types the screen cannot show."""

    marketType: str
    active: bool
    count: int
    fixtures: Optional[int]
    venues: list[str]
    periods: list[SportsFacetPeriod]


class SportsFacetCompetition(TypedDict):
    """Competition-level facet counts and market types."""

    id: str
    name: str
    active: bool
    count: int
    fixtures: int
    venues: list[str]
    marketTypes: list[SportsFacetMarketType]


class SportsFacetSport(TypedDict):
    """Sport-level facet counts and competitions."""

    sport: str
    launchStatus: SportsLaunchStatus
    count: int
    fixtures: int
    venues: list[str]
    competitions: list[SportsFacetCompetition]


class SportsFacets(TypedDict):
    """The sports facet tree."""

    sports: list[SportsFacetSport]


class SportsFacetsResponse(TypedDict):
    """Full facets envelope, retaining degradation metadata."""

    success: Literal[True]
    data: SportsFacets
    meta: SportsMeta


class SportsFixtureResponse(TypedDict):
    """Full fixture envelope, retaining freshness and revision metadata."""

    success: Literal[True]
    data: SportsFixtureDetail
    meta: SportsFixtureMeta


class FixturePriceHistoryPoint(TypedDict):
    """Recorded best_ask state; net is non-null only when feeUnknown is false.

    at is the recorded time or window anchor; asOf is source freshness.
    """

    at: str
    asOf: Optional[str]
    gross: Optional[SportsPrice]
    net: Optional[SportsPrice]
    feeUnknown: bool
    sizeAtPrice: Optional[float]
    stale: bool
    source: Literal["live", "catalog"]
    reason: Optional[FixturePriceHistoryReason]
    marketId: str
    outcomeId: str


class FixturePriceHistoryMainLinePoint(TypedDict):
    """One recorded main-line state."""

    at: str
    line: Optional[float]


class FixturePriceHistoryMovement(TypedDict):
    """Recorded main-line changes; close is the line in the recorded kickoff block."""

    open: Optional[FixturePriceHistoryMainLinePoint]
    current: Optional[FixturePriceHistoryMainLinePoint]
    close: Optional[float]
    changes: list[FixturePriceHistoryMainLinePoint]


class FixturePriceHistorySeries(TypedDict):
    """One venue, selection, and line; opening and closing marks survive retention.

    current is the latest retained state and may fall outside the requested window.
    """

    venue: str
    # 2026-11-01 (card 585, ruling 18:31:25Z): the series entry's sport and venue claim.
    launchStatus: SportsLaunchStatus
    selection: SportsSelectionRef
    line: Optional[float]
    open: Optional[FixturePriceHistoryPoint]
    close: Optional[FixturePriceHistoryPoint]
    current: Optional[FixturePriceHistoryPoint]
    points: list[FixturePriceHistoryPoint]


class FixturePriceHistory(TypedDict):
    """History database best_ask prices, with 90-day sample retention.

    Opening and closing marks are kept forever. closing is the recorded kickoff state.
    """

    fixtureId: str
    sport: str
    launchStatus: SportsLaunchStatus
    competition: SportsCompetitionRef
    home: Optional[SportsTeamRef]
    away: Optional[SportsTeamRef]
    teams: list[SportsTeamRef]
    kickoffAt: Optional[str]
    kickoffPrecision: Literal["exact", "date"]
    eventDate: str
    status: SportsFixtureStatus
    marketType: SportsScreenMarketType
    period: str
    lineTeam: Optional[SportsSelectionRef]
    line: Optional[float]
    lines: list[Optional[float]]
    movement: FixturePriceHistoryMovement
    closing: Optional[SportsMarketBlock]
    closingUnavailable: Optional[Literal["kickoff_not_exact", "before_kickoff", "no_samples"]]
    series: list[FixturePriceHistorySeries]


# Functional syntax preserves the wire key "from", a Python keyword.
_RequiredFixturePriceHistoryMeta = TypedDict(
    "_RequiredFixturePriceHistoryMeta",
    {
        "asOf": str,
        "from": str,
        "to": str,
        "interval": Literal["1m", "5m", "15m", "1h", "6h", "1d"],
        "priceBasis": Literal["best_ask"],
        "retentionDays": Literal[90],
        "truncated": bool,
        "degraded": bool,
    },
)


class FixturePriceHistoryMeta(_RequiredFixturePriceHistoryMeta, total=False):
    """Resolved window and recorder health; healthy responses omit degradedReason."""

    degradedReason: Optional[Literal["recorder_stale", "recorder_not_writing", "redis_unavailable"]]


class SportsPriceHistoryResponse(TypedDict):
    """Full history envelope, retaining sampling and degradation metadata."""

    success: Literal[True]
    data: FixturePriceHistory
    meta: FixturePriceHistoryMeta
