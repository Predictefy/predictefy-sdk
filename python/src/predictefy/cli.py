"""Minimal ``predictefy`` CLI (argparse, zero extra deps).

Commands::

    predictefy markets <venue> [--limit N] [--q TEXT]
    predictefy market <venue> <id>
    predictefy discrepancies [--limit N] [--live]
    predictefy clusters [--limit N]
    predictefy account <resource> <venue> [account-id]
    predictefy sports <command> [filters]

Reads ``PREDICTEFY_API_KEY`` (or ``--api-key``) and optional ``PREDICTEFY_BASE_URL``
(or ``--base-url``). Catalog commands use human-readable tables; account commands use
JSON because their resource shapes differ. ``--json`` requests raw JSON where applicable.
The ``sports`` family mirrors every Python SDK sports read: ``launches``, ``facets``,
``competitions``, ``teams``, ``fixtures``, ``fixture``, ``screen``, ``compare`` and
``history``. A sports price comparison is never an arbitrage claim.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
from typing import Any, Optional, Sequence

from .client import DEFAULT_BASE_URL, Predictefy
from .errors import PredictefyError


def _build_client(args: argparse.Namespace) -> Predictefy:
    base_url = args.base_url or os.environ.get("PREDICTEFY_BASE_URL") or DEFAULT_BASE_URL
    api_key = args.api_key or os.environ.get("PREDICTEFY_API_KEY")
    return Predictefy(api_key=api_key, base_url=base_url)


def _truncate(text: str, width: int) -> str:
    return text if len(text) <= width else text[: width - 1] + "…"


def _print_table(rows: list[list[str]], headers: list[str]) -> None:
    """Print a simple left-aligned, space-padded table to stdout."""
    cols = list(zip(*([headers] + rows))) if rows else [[h] for h in headers]
    widths = [min(max(len(str(c)) for c in col), 60) for col in cols]
    line = "  ".join(str(h).ljust(w) for h, w in zip(headers, widths))
    print(line)
    print("  ".join("-" * w for w in widths))
    for row in rows:
        print("  ".join(_truncate(str(c), w).ljust(w) for c, w in zip(row, widths)))


def _is_finite_number(value: Any) -> bool:
    """True for finite ints/floats, excluding bools, NaN, and Infinity."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    try:
        return math.isfinite(float(value))
    except OverflowError:
        return False


def _yes_price(market: dict[str, Any]) -> str:
    """Best-effort YES probability for a market row (honest '-' when absent)."""
    yes = market.get("yes") or {}
    price = yes.get("price") if isinstance(yes, dict) else None
    if price is None:
        for outcome in market.get("outcomes") or []:
            if isinstance(outcome, dict) and str(outcome.get("label", "")).lower() == "yes":
                price = outcome.get("price")
                break
    return f"{price:.3f}" if _is_finite_number(price) else "-"


def _cmd_markets(client: Predictefy, args: argparse.Namespace) -> int:
    params: dict[str, Any] = {}
    if args.limit is not None:
        params["limit"] = args.limit
    if args.q is not None:
        params["query"] = args.q
    markets = client.exchange(args.venue).fetch_markets(params)
    if args.json:
        print(json.dumps(list(markets), indent=2))
        return 0
    rows = [[str(m.get("marketId", "")), _yes_price(m), str(m.get("title", ""))] for m in markets]
    _print_table(rows, ["marketId", "yes", "title"])
    total = markets.page.get("total") if markets.page else len(markets)
    # A null total means the server served the page without counting it — say that
    # instead of printing "None", which reads like a broken client.
    suffix = f"{total} total" if total is not None else "total not counted"
    print(f"\n{len(markets)} shown / {suffix}")
    return 0


def _cmd_market(client: Predictefy, args: argparse.Namespace) -> int:
    market = client.exchange(args.venue).fetch_market(args.id)
    if args.json:
        print(json.dumps(market, indent=2))
        return 0
    print(f"{market.get('marketId', '')}  {market.get('title', '')}")
    print(f"venue={args.venue}  volume24h={market.get('volume24h')}  liquidity={market.get('liquidity')}")
    for outcome in market.get("outcomes") or []:
        price = outcome.get("price")
        shown = f"{price:.3f}" if _is_finite_number(price) else "-"
        print(f"  - {outcome.get('label', '')}: {shown}")
    return 0


def _cmd_discrepancies(client: Predictefy, args: argparse.Namespace) -> int:
    discrepancies = client.fetch_discrepancies(live=args.live, limit=args.limit)
    if args.json:
        print(json.dumps(list(discrepancies), indent=2))
        return 0
    rows = [
        [
            str(d.get("clusterId", "")),
            f"{d.get('spread'):.3f}" if _is_finite_number(d.get("spread")) else "-",
            ",".join(d.get("venues") or []),
            str(d.get("question", "")),
        ]
        for d in discrepancies
    ]
    # Honest label — these are indicative price discrepancies, never "arbitrage".
    _print_table(rows, ["clusterId", "spread", "venues", "question (indicative)"])
    if discrepancies.meta and discrepancies.meta.get("live"):
        print("\n(recomputed from live order-book mids)")
    return 0


def _cmd_clusters(client: Predictefy, args: argparse.Namespace) -> int:
    params: dict[str, Any] = {}
    if args.limit is not None:
        params["limit"] = args.limit
    clusters = client.fetch_clusters(params)
    if args.json:
        print(json.dumps(list(clusters), indent=2))
        return 0
    rows = [
        [
            str(c.get("clusterId", "")),
            str(c.get("venueCount", "")),
            f"{c.get('maxSpread'):.3f}" if _is_finite_number(c.get("maxSpread")) else "-",
            str(c.get("question", "")),
        ]
        for c in clusters
    ]
    _print_table(rows, ["clusterId", "venues", "maxSpread", "question"])
    return 0


def _cmd_account(client: Predictefy, args: argparse.Namespace) -> int:
    """Run one hosted Account Intelligence command and print its unwrapped data."""
    if args.account_command == "capabilities":
        result: Any = client.account.fetch_capabilities(args.venue)
    elif args.account_command == "snapshot":
        result = client.account.fetch_snapshot(args.venue, args.account_id)
    elif args.account_command == "balances":
        result = client.account.fetch_balances(args.venue, args.account_id, args.limit)
    else:
        method = {
            "positions": client.account.fetch_positions,
            "open-orders": client.account.fetch_open_orders,
            "fills": client.account.fetch_fills,
        }[args.account_command]
        result = method(args.venue, args.account_id, args.limit, args.cursor)

    # Account rows vary by resource, so JSON is the stable human and machine format.
    payload = list(result) if isinstance(result, list) else result
    print(json.dumps(payload, indent=2))
    return 0


# ---------------------------------------------------------------------------
# sports commands (cards 671 and 775): one command per Python SDK sports read.
# WHY (2026-11-09): the SDK already had all nine reads; only the CLI was missing.
# ---------------------------------------------------------------------------

SPORTS_STATUSES = ("scheduled", "live", "final", "postponed", "cancelled")
SPORTS_MARKET_TYPES = (
    "moneyline",
    "match_result",
    "spread",
    "total",
    "team_total",
    "btts",
    "halftime_result",
)
SPORTS_INTERVALS = ("1m", "5m", "15m", "1h", "6h", "1d")

EDGE_NOTE = (
    "* fair and edge are Predictefy's own definitions (fair = the no-vig average across "
    "venues; edge = fair / best - 1 and may be negative). Best is a price comparison, "
    "not an arbitrage claim."
)


def _number(value: Any) -> str:
    """A numeric field as compact text; an honest '-' when absent or null."""
    return f"{value:g}" if _is_finite_number(value) else "-"


def _price_text(price: Any) -> str:
    """One server price as 'american / decimal'; '-' when the cell has no price."""
    if not isinstance(price, dict):
        return "-"
    american, decimal = price.get("american"), price.get("decimal")
    if not _is_finite_number(american) or not _is_finite_number(decimal):
        return "-"
    return f"{american:+g} / {decimal:.3f}"


def _best_text(row: dict[str, Any]) -> str:
    """The winning venue and its price; an unknown fee ranks on gross and says so."""
    best = row.get("best")
    if not isinstance(best, dict):
        return "-"
    unknown = bool(best.get("feeUnknown"))
    # WHY (2026-11-02, card 585): an unknown fee never ranks on net; show gross.
    price = best.get("gross") if unknown else best.get("net")
    text = f"{best.get('venue', '')} {_price_text(price)}".strip()
    return text + (" (gross; fee unknown)" if unknown else "")


def _edge_text(row: dict[str, Any]) -> str:
    """Edge as a signed percentage, with (gross) when it is computed on a gross price."""
    edge = row.get("edge")
    if not _is_finite_number(edge):
        return "-"
    return f"{edge * 100:+.2f}%" + (" (gross)" if row.get("edgeOnGross") else "")


def _selection_text(selection: Any) -> str:
    """A canonical selection label: the team name when stated, else the key."""
    if not isinstance(selection, dict):
        return "-"
    team = selection.get("team") or {}
    return str(team.get("name") or selection.get("key") or "-")


def _line_text(block: dict[str, Any]) -> str:
    """The line, with its team slot for spread and team_total blocks."""
    line = block.get("line")
    if not _is_finite_number(line):
        return "-"
    line_team = block.get("lineTeam")
    if block.get("marketType") in ("spread", "team_total") and isinstance(line_team, dict):
        return f"{line:g} ({_selection_text(line_team)})"
    return f"{line:g}"


def _fixture_label(row: dict[str, Any]) -> str:
    """Home v away when both are stated, else the first two teams, else '-'."""
    home, away = row.get("home"), row.get("away")
    if isinstance(home, dict) and isinstance(away, dict):
        return f"{home.get('name', '')} v {away.get('name', '')}"
    teams = row.get("teams") or []
    if len(teams) >= 2:
        return f"{teams[0].get('name', '')} / {teams[1].get('name', '')}"
    return "-"


def _kickoff(row: dict[str, Any]) -> str:
    """The kickoff instant, marked as a date-only value when that is all we know."""
    if row.get("kickoffPrecision") == "date":
        return f"{row.get('eventDate', '')} (date)"
    return str(row.get("kickoffAt") or "-")


def _sports_meta(result: Any) -> dict[str, Any]:
    """The meta dict of a list result (attribute) or an envelope result (key)."""
    meta = result.get("meta") if isinstance(result, dict) else getattr(result, "meta", None)
    return meta if isinstance(meta, dict) else {}


def _print_sports_footer(result: Any) -> None:
    """Shared notes under a sports table: degraded state and the next page cursor."""
    meta = _sports_meta(result)
    if meta.get("degraded"):
        print(
            f"DEGRADED ({meta.get('degradedReason')}): some prices come from the last "
            "good snapshot; check the stale flag per cell."
        )
    cursor = getattr(result, "next_cursor", None)
    if cursor:
        print(f"Next page: --cursor {cursor}")


def _block_rows(blocks: list[dict[str, Any]]) -> list[list[str]]:
    """Flatten market blocks into one row per selection."""
    rows: list[list[str]] = []
    for block in blocks:
        for row in block.get("selections") or []:
            rows.append(
                [
                    str(block.get("marketType", "")),
                    str(block.get("period", "")),
                    _line_text(block),
                    _selection_text(row.get("selection")),
                    _best_text(row),
                    _price_text(row.get("avg")),
                    _edge_text(row),
                ]
            )
    return rows


def _print_block_table(blocks: list[dict[str, Any]]) -> None:
    """Print the shared market block table and the fair/edge definitions note."""
    rows = _block_rows(blocks)
    _print_table(rows, ["market", "period", "line", "selection", "best", "avg", "edge*"])
    if rows:
        print(EDGE_NOTE)


def _history_price(point: Any) -> str:
    """One recorded price point; an unknown fee shows gross and says so."""
    if not isinstance(point, dict):
        return "-"
    unknown = bool(point.get("feeUnknown"))
    price = point.get("gross") if unknown else point.get("net")
    text = _price_text(price)
    return text + (" (gross; fee unknown)" if unknown and isinstance(price, dict) else "")


def _cmd_sports_launches(client: Predictefy, args: argparse.Namespace) -> int:
    result = client.fetch_sports_launches()
    if args.json:
        print(json.dumps(result, indent=2))
        return 0
    rows = []
    for row in result["data"]["sports"]:
        record = row.get("record") or {}
        launched = row.get("launchStatus") == "launched" and record
        # WHY (2026-11-06): servedPairs is the audited launch snapshot, not a live total,
        # so the snapshot date is printed beside it.
        rows.append(
            [
                str(row.get("sport", "")),
                str(row.get("launchStatus", "")),
                _number(record.get("venueCount")) if launched else "-",
                str(record.get("launchedAt", ""))[:10] if launched else "-",
                (
                    f"{_number(record.get('servedPairs'))} at "
                    f"{str(record.get('snapshotAt', ''))[:10]}"
                    if launched
                    else "-"
                ),
                ", ".join(record.get("venues") or []) if launched else "-",
            ]
        )
    _print_table(
        rows,
        ["sport", "status", "venues", "launchedAt", "servedPairs (at snapshot)", "venue list"],
    )
    return 0


def _cmd_sports_facets(client: Predictefy, args: argparse.Namespace) -> int:
    result = client.fetch_sports_facets(sport=args.sport, competition=args.competition)
    if args.json:
        print(json.dumps(result, indent=2))
        return 0
    rows = []
    for sport in result["data"]["sports"]:
        for competition in sport.get("competitions") or []:
            for market in competition.get("marketTypes") or []:
                for period in market.get("periods") or []:
                    rows.append(
                        [
                            str(sport.get("sport", "")),
                            str(competition.get("name", "")),
                            str(market.get("marketType", "")),
                            "yes" if market.get("active") else "no",
                            str(period.get("period", "")),
                            _number(period.get("count")),
                            _number(period.get("fixtures")),
                            ", ".join(period.get("venues") or []),
                        ]
                    )
    _print_table(
        rows,
        [
            "sport",
            "competition",
            "marketType",
            "screenable",
            "period",
            "markets",
            "fixtures",
            "venues",
        ],
    )
    _print_sports_footer(result)
    return 0


def _cmd_sports_competitions(client: Predictefy, args: argparse.Namespace) -> int:
    competitions = client.fetch_sports_competitions(sport=args.sport)
    if args.json:
        print(json.dumps(list(competitions), indent=2))
        return 0
    rows = [
        [
            str(row.get("id", "")),
            str(row.get("name", "")),
            str(row.get("sport", "")),
            "yes" if row.get("active") else "no",
            ", ".join(row.get("venues") or []),
            _number(row.get("count")),
        ]
        for row in competitions
    ]
    _print_table(rows, ["id", "name", "sport", "active", "venues", "markets"])
    _print_sports_footer(competitions)
    return 0


def _cmd_sports_teams(client: Predictefy, args: argparse.Namespace) -> int:
    teams = client.fetch_sports_teams(
        sport=args.sport, competition=args.competition, q=args.query
    )
    if args.json:
        print(json.dumps(list(teams), indent=2))
        return 0
    rows = [
        [
            str(row.get("id", "")),
            str(row.get("name", "")),
            str(row.get("sport", "")),
            ", ".join(row.get("competitions") or []),
        ]
        for row in teams
    ]
    _print_table(rows, ["id", "name", "sport", "competitions"])
    _print_sports_footer(teams)
    return 0


def _cmd_sports_fixtures(client: Predictefy, args: argparse.Namespace) -> int:
    fixtures = client.fetch_sports_fixtures(
        sport=args.sport,
        competition=args.competition,
        team=args.team,
        from_=args.from_,
        to=args.to,
        venue=args.venue,
        status=args.status,
        limit=args.limit,
        cursor=args.cursor,
    )
    if args.json:
        print(json.dumps(list(fixtures), indent=2))
        return 0
    rows = [
        [
            _kickoff(row),
            _fixture_label(row),
            str((row.get("competition") or {}).get("name", "")),
            str(row.get("status", "")),
            ", ".join(row.get("venues") or []),
            str(len(row.get("markets") or [])),
        ]
        for row in fixtures
    ]
    _print_table(rows, ["kickoff", "fixture", "competition", "status", "venues", "blocks"])
    _print_sports_footer(fixtures)
    return 0


def _cmd_sports_fixture(client: Predictefy, args: argparse.Namespace) -> int:
    result = client.fetch_sports_fixture(args.fixture_id)
    if args.json:
        print(json.dumps(result, indent=2))
        return 0
    fixture = result["data"]
    print(f"Fixture: {_fixture_label(fixture)}")
    print(f"Fixture ID: {fixture.get('fixtureId', '')}")
    print(f"Sport: {fixture.get('sport', '')}")
    print(f"Competition: {(fixture.get('competition') or {}).get('name', '')}")
    print(f"Kickoff: {_kickoff(fixture)}")
    print(f"Status: {fixture.get('status', '')}")
    print(f"Venues: {', '.join(fixture.get('venues') or [])}")
    print()
    _print_block_table(fixture.get("markets") or [])
    _print_sports_footer(result)
    return 0


def _cmd_sports_screen(client: Predictefy, args: argparse.Namespace) -> int:
    screen = client.fetch_sports_screen(
        sport=args.sport,
        competition=args.competition,
        market_type=args.market_type,
        period=args.period,
        line_team=args.line_team,
        line=args.line,
        from_=args.from_,
        to=args.to,
        status=args.status,
        team=args.team,
        venues=args.venues,
        avg_venues=args.avg_venues,
        avg_weights=args.avg_weights,
        sort=args.sort,
        limit=args.limit,
        cursor=args.cursor,
    )
    if args.json:
        print(json.dumps(list(screen), indent=2))
        return 0
    rows = []
    for row in screen:
        identity = [_kickoff(row), _fixture_label(row), str(row.get("status", ""))]
        block = row.get("market")
        if not isinstance(block, dict):
            rows.append(identity + ["-", "-", "-", "-", "-"])
            continue
        for selection in block.get("selections") or []:
            rows.append(
                identity
                + [
                    _line_text(block),
                    _selection_text(selection.get("selection")),
                    _best_text(selection),
                    _price_text(selection.get("avg")),
                    _edge_text(selection),
                ]
            )
    _print_table(
        rows, ["kickoff", "fixture", "status", "line", "selection", "best", "avg", "edge*"]
    )
    if rows:
        print(EDGE_NOTE)
    _print_sports_footer(screen)
    return 0


def _cmd_sports_compare(client: Predictefy, args: argparse.Namespace) -> int:
    blocks = client.compare_fixture_prices(
        args.fixture_id,
        market_type=args.market_type,
        period=args.period,
        line_team=args.line_team,
        venues=args.venues,
        avg_venues=args.avg_venues,
        avg_weights=args.avg_weights,
    )
    if args.json:
        print(json.dumps(list(blocks), indent=2))
        return 0
    _print_block_table(list(blocks))
    _print_sports_footer(blocks)
    return 0


def _cmd_sports_history(client: Predictefy, args: argparse.Namespace) -> int:
    result = client.fetch_fixture_price_history(
        args.fixture_id,
        market_type=args.market_type,
        period=args.period,
        line_team=args.line_team,
        line=args.line,
        venues=args.venues,
        from_=args.from_,
        to=args.to,
        interval=args.interval,
    )
    if args.json:
        print(json.dumps(result, indent=2))
        return 0
    history = result["data"]
    rows = [
        [
            str(series.get("venue", "")),
            _selection_text(series.get("selection")),
            _number(series.get("line")),
            _history_price(series.get("open")),
            _history_price(series.get("close")),
            _history_price(series.get("current")),
            str(len(series.get("points") or [])),
        ]
        for series in history.get("series") or []
    ]
    _print_table(rows, ["venue", "selection", "line", "open", "close", "current", "points"])
    movement = history.get("movement") or {}
    open_line = (movement.get("open") or {}).get("line")
    current_line = (movement.get("current") or {}).get("line")
    print(
        f"\nMovement: open {_number(open_line)}, close {_number(movement.get('close'))}, "
        f"current {_number(current_line)}; {len(movement.get('changes') or [])} changes"
    )
    _print_sports_footer(result)
    return 0


def _csv_list(value: str) -> list[str]:
    """A comma-separated flag value as a trimmed list; argparse reports bad input."""
    items = [item.strip() for item in value.split(",") if item.strip()]
    if not items:
        raise argparse.ArgumentTypeError("expected a comma-separated list")
    return items


def _status_list(value: str) -> list[str]:
    """A comma-separated fixture status list, validated before any request."""
    statuses = _csv_list(value)
    if any(status not in SPORTS_STATUSES for status in statuses):
        raise argparse.ArgumentTypeError(f"status must be one of {', '.join(SPORTS_STATUSES)}")
    return statuses


def _finite_float(value: str) -> float:
    """Parse a finite floating-point flag value, rejecting NaN and Infinity."""
    try:
        parsed = float(value)
    except ValueError as err:
        raise argparse.ArgumentTypeError("expected a finite number") from err
    if not math.isfinite(parsed):
        raise argparse.ArgumentTypeError("expected a finite number")
    return parsed


def _avg_weights(value: str) -> dict[str, int]:
    """Parse polymarket:2,kalshi:1 into averaging weights."""
    weights: dict[str, int] = {}
    for item in _csv_list(value):
        venue, separator, weight = item.partition(":")
        if not separator or not venue or not (weight.isascii() and weight.isdigit()) or int(weight) > 10:
            raise argparse.ArgumentTypeError(
                "avg-weights must use polymarket:2,kalshi:1 form with integer weights 0..10"
            )
        weights[venue] = int(weight)
    return weights


def _add_catalog_filters(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--sport", default=None, help="Sport slug.")
    parser.add_argument("--competition", default=None, help="Competition id.")


def _add_window_filters(parser: argparse.ArgumentParser) -> None:
    _add_catalog_filters(parser)
    parser.add_argument("--team", default=None, help="Team id, not a team name.")
    parser.add_argument(
        "--from",
        dest="from_",
        default=None,
        help="Window start, ISO instant with offset or YYYY-MM-DD.",
    )
    parser.add_argument("--to", default=None, help="Window end, at most 31 days after --from.")
    parser.add_argument(
        "--status",
        type=_status_list,
        default=None,
        help="CSV fixture statuses: scheduled, live, final, postponed, cancelled.",
    )


def _add_price_filters(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--market-type", choices=SPORTS_MARKET_TYPES, default=None)
    parser.add_argument("--period", default=None, help="Market period, such as full.")
    parser.add_argument("--line-team", choices=("team1", "team2"), default=None)
    parser.add_argument(
        "--venues", type=_csv_list, default=None, help="Comma-separated venue ids for prices."
    )
    parser.add_argument(
        "--avg-venues",
        type=_csv_list,
        default=None,
        help="Comma-separated venue ids for the average.",
    )
    parser.add_argument(
        "--avg-weights",
        type=_avg_weights,
        default=None,
        help="Integer weights 0..10, e.g. polymarket:2,kalshi:1.",
    )


def _add_common(parser: argparse.ArgumentParser, *, suppress: bool) -> None:
    """The shared --api-key/--base-url/--json options, addable at ROOT and subcommand
    position. Subcommand copies use SUPPRESS defaults: argparse copies the whole
    sub-namespace over the root one, so a real subparser default would clobber a flag
    given at the root position (`predictefy --json markets ...`)."""
    d = argparse.SUPPRESS if suppress else None
    j = argparse.SUPPRESS if suppress else False
    parser.add_argument("--api-key", default=d, help="API key (else $PREDICTEFY_API_KEY).")
    parser.add_argument("--base-url", default=d, help="API origin (else $PREDICTEFY_BASE_URL).")
    parser.add_argument("--json", action="store_true", default=j, help="Emit raw JSON instead of a table.")


def _build_parser() -> argparse.ArgumentParser:
    common = argparse.ArgumentParser(add_help=False)
    _add_common(common, suppress=True)

    parser = argparse.ArgumentParser(prog="predictefy", description="Predictefy unified prediction-market API.")
    _add_common(parser, suppress=False)  # root-level: `predictefy --json markets ...`
    sub = parser.add_subparsers(dest="command")

    p_markets = sub.add_parser("markets", parents=[common], help="List a venue's markets.")
    p_markets.add_argument("venue")
    p_markets.add_argument("--limit", type=int, default=None)
    p_markets.add_argument("--q", default=None, help="Search query (title FTS).")
    p_markets.set_defaults(func=_cmd_markets)

    p_market = sub.add_parser("market", parents=[common], help="Fetch one market by id.")
    p_market.add_argument("venue")
    p_market.add_argument("id")
    p_market.set_defaults(func=_cmd_market)

    p_disc = sub.add_parser("discrepancies", parents=[common], help="Indicative cross-venue price discrepancies.")
    p_disc.add_argument("--limit", type=int, default=None)
    p_disc.add_argument("--live", action="store_true", help="Recompute from live order-book mids.")
    p_disc.set_defaults(func=_cmd_discrepancies)

    p_clusters = sub.add_parser("clusters", parents=[common], help="Cross-venue matched clusters.")
    p_clusters.add_argument("--limit", type=int, default=None)
    p_clusters.set_defaults(func=_cmd_clusters)

    p_account = sub.add_parser(
        "account", parents=[common], help="Hosted Account Intelligence reads."
    )
    account_sub = p_account.add_subparsers(dest="account_command", required=True)

    p_capabilities = account_sub.add_parser(
        "capabilities", parents=[common], help="Show one venue's hosted account capabilities."
    )
    p_capabilities.add_argument("venue")
    p_capabilities.set_defaults(func=_cmd_account)

    p_snapshot = account_sub.add_parser(
        "snapshot", parents=[common], help="Fetch a bounded hosted account snapshot."
    )
    p_snapshot.add_argument("venue")
    p_snapshot.add_argument("account_id")
    p_snapshot.set_defaults(func=_cmd_account)

    for name in ("balances", "positions", "open-orders", "fills"):
        account_list = account_sub.add_parser(
            name, parents=[common], help=f"Fetch hosted account {name}."
        )
        account_list.add_argument("venue")
        account_list.add_argument("account_id")
        account_list.add_argument("--limit", type=int, default=None)
        if name != "balances":
            account_list.add_argument("--cursor", default=None)
        account_list.set_defaults(func=_cmd_account)

    # The sports family mirrors every Python SDK sports read, one command each.
    p_sports = sub.add_parser(
        "sports", parents=[common], help="Sports catalog and cross-venue price comparisons."
    )
    sports_sub = p_sports.add_subparsers(dest="sports_command", required=True)

    p_launches = sports_sub.add_parser(
        "launches", parents=[common], help="Show launch status per sport."
    )
    p_launches.set_defaults(func=_cmd_sports_launches)

    p_facets = sports_sub.add_parser(
        "facets", parents=[common], help="Browse the sports facet cascade."
    )
    _add_catalog_filters(p_facets)
    p_facets.set_defaults(func=_cmd_sports_facets)

    p_competitions = sports_sub.add_parser(
        "competitions", parents=[common], help="List sports competitions."
    )
    p_competitions.add_argument("--sport", default=None, help="Sport slug.")
    p_competitions.set_defaults(func=_cmd_sports_competitions)

    p_teams = sports_sub.add_parser("teams", parents=[common], help="Find teams by name.")
    p_teams.add_argument("query", nargs="?", default=None, help="Team search text (1..64 chars).")
    _add_catalog_filters(p_teams)
    p_teams.set_defaults(func=_cmd_sports_teams)

    p_fixtures = sports_sub.add_parser(
        "fixtures", parents=[common], help="List fixture identities and blocks."
    )
    _add_window_filters(p_fixtures)
    p_fixtures.add_argument("--venue", default=None, help="One venue id.")
    p_fixtures.add_argument("--limit", type=int, default=None)
    p_fixtures.add_argument("--cursor", default=None)
    p_fixtures.set_defaults(func=_cmd_sports_fixtures)

    p_fixture = sports_sub.add_parser(
        "fixture", parents=[common], help="Read one fixture and its price blocks."
    )
    p_fixture.add_argument("fixture_id")
    p_fixture.set_defaults(func=_cmd_sports_fixture)

    p_screen = sports_sub.add_parser(
        "screen", parents=[common], help="Compare sports prices across venues."
    )
    _add_window_filters(p_screen)
    _add_price_filters(p_screen)
    p_screen.add_argument(
        "--line", type=_finite_float, default=None, help="Line filter, including negative spreads."
    )
    p_screen.add_argument("--sort", choices=("kickoff", "edge"), default=None)
    p_screen.add_argument("--limit", type=int, default=None)
    p_screen.add_argument("--cursor", default=None)
    p_screen.set_defaults(func=_cmd_sports_screen)

    p_compare = sports_sub.add_parser(
        "compare", parents=[common], help="Compare every line of a fixture market block."
    )
    p_compare.add_argument("fixture_id")
    _add_price_filters(p_compare)
    p_compare.set_defaults(func=_cmd_sports_compare)

    p_history = sports_sub.add_parser(
        "history", parents=[common], help="Read fixture price history."
    )
    p_history.add_argument("fixture_id")
    p_history.add_argument("--market-type", choices=SPORTS_MARKET_TYPES, default=None)
    p_history.add_argument("--period", default=None, help="Market period, such as full.")
    p_history.add_argument("--line-team", choices=("team1", "team2"), default=None)
    p_history.add_argument(
        "--line", type=_finite_float, default=None, help="Line filter, including negative spreads."
    )
    p_history.add_argument(
        "--venues", type=_csv_list, default=None, help="Comma-separated venue ids."
    )
    p_history.add_argument(
        "--from",
        dest="from_",
        default=None,
        help="History window start, ISO instant or YYYY-MM-DD.",
    )
    p_history.add_argument(
        "--to", default=None, help="History window end, ISO instant or YYYY-MM-DD."
    )
    p_history.add_argument(
        "--interval",
        choices=SPORTS_INTERVALS,
        default=None,
        help="Sample interval; the server default is 1h.",
    )
    p_history.set_defaults(func=_cmd_sports_history)

    return parser


def main(argv: Optional[Sequence[str]] = None, *, client: Optional[Predictefy] = None) -> int:
    """CLI entry point. ``client`` is injectable for tests (else built from args/env)."""
    parser = _build_parser()
    args = parser.parse_args(argv)
    if not getattr(args, "command", None):
        parser.print_help()
        return 2
    own_client = client is None
    try:
        if own_client:
            client = _build_client(args)
        assert client is not None
        return args.func(client, args)
    except PredictefyError as err:
        print(f"error: {err}", file=sys.stderr)
        return 1
    finally:
        if own_client and client is not None:
            client.close()


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
