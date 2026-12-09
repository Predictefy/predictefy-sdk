"""CLI subcommands, driven through the entry function with an injected client (no subprocess)."""

from __future__ import annotations

import json

import httpx

from helpers import make_client, ok
from predictefy.cli import main


def _client(response_factory):
    return make_client(lambda request: response_factory())


def test_markets_table(capsys) -> None:
    client = _client(
        lambda: ok(
            [{"marketId": "m1", "title": "Fed cut in March?", "yes": {"price": 0.62}}],
            page={"total": 1},
        )
    )
    rc = main(["markets", "polymarket", "--limit", "5", "--q", "fed"], client=client)
    out = capsys.readouterr().out
    assert rc == 0
    assert "m1" in out
    assert "Fed cut in March?" in out
    assert "0.620" in out
    assert "1 total" in out


def test_markets_json(capsys) -> None:
    client = _client(lambda: ok([{"marketId": "m1", "title": "T"}]))
    rc = main(["markets", "polymarket", "--json"], client=client)
    out = capsys.readouterr().out
    assert rc == 0
    parsed = json.loads(out)
    assert parsed[0]["marketId"] == "m1"


def test_global_flags_accepted_before_subcommand(capsys) -> None:
    # Common options must also work at the ROOT position: `predictefy --json markets ...`.
    client = _client(lambda: ok([{"marketId": "m1", "title": "T"}]))
    rc = main(["--json", "markets", "polymarket"], client=client)
    out = capsys.readouterr().out
    assert rc == 0
    parsed = json.loads(out)
    assert parsed[0]["marketId"] == "m1"


def test_market_detail(capsys) -> None:
    client = _client(
        lambda: ok(
            {
                "marketId": "m1",
                "title": "T",
                "volume24h": 100,
                "liquidity": 50,
                "outcomes": [{"label": "Yes", "price": 0.6}, {"label": "No", "price": 0.4}],
            }
        )
    )
    rc = main(["market", "kalshi", "m1"], client=client)
    out = capsys.readouterr().out
    assert rc == 0
    assert "m1" in out
    assert "Yes: 0.600" in out
    assert "No: 0.400" in out


def test_discrepancies_live(capsys) -> None:
    seen: dict[str, object] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["params"] = dict(request.url.params)
        return ok(
            [{"clusterId": "cl1", "spread": 0.08, "venues": ["polymarket", "kalshi"], "question": "Q"}],
            meta={"live": True},
        )

    client = make_client(handler)
    rc = main(["discrepancies", "--limit", "10", "--live"], client=client)
    out = capsys.readouterr().out
    assert rc == 0
    assert seen["params"] == {"limit": "10", "live": "true"}
    assert "cl1" in out
    assert "0.080" in out
    assert "indicative" in out.lower()  # honest label, never "arbitrage"
    assert "live order-book mids" in out


def test_clusters_table(capsys) -> None:
    client = _client(
        lambda: ok([{"clusterId": "cl1", "venueCount": 3, "maxSpread": 0.05, "question": "Q?"}])
    )
    rc = main(["clusters", "--limit", "20"], client=client)
    out = capsys.readouterr().out
    assert rc == 0
    assert "cl1" in out
    assert "0.050" in out


def test_no_command_prints_help(capsys) -> None:
    rc = main([], client=None)
    out = capsys.readouterr().out
    assert rc == 2
    assert "usage:" in out.lower()


def test_error_is_reported_nonzero(capsys) -> None:
    from helpers import err

    client = make_client(lambda request: err(404, "MARKET_NOT_FOUND", "gone"), retry_on_429=False)
    rc = main(["market", "polymarket", "nope"], client=client)
    captured = capsys.readouterr()
    assert rc == 1
    assert "error:" in captured.err
    assert "MARKET_NOT_FOUND" in captured.err


def test_account_balances_subcommand(capsys) -> None:
    seen: dict[str, object] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["path"] = request.url.path
        seen["params"] = dict(request.url.params)
        return ok([{"currency": "USDC", "total": 12.5}], totalCount=1)

    rc = main(
        ["account", "balances", "polymarket", "acct-1", "--limit", "5", "--json"],
        client=make_client(handler),
    )

    assert rc == 0
    assert seen["path"] == "/v1/accounts/polymarket/acct-1/balances"
    assert seen["params"] == {"limit": "5"}
    assert json.loads(capsys.readouterr().out) == [{"currency": "USDC", "total": 12.5}]


# ---------------------------------------------------------------------------
# sports subcommands (cards 671 and 775): every Python SDK sports read gets a
# command, and each command reaches the matching REST path with its filters.
# ---------------------------------------------------------------------------


def _team(team_id: str, name: str) -> dict:
    return {"id": team_id, "name": name}


def _price(american: float, decimal: float) -> dict:
    return {"probability": round(1 / decimal, 4), "american": american, "decimal": decimal}


def _selection(key: str, name: str) -> dict:
    return {"key": key, "kind": "team", "side": "home", "team": _team(key, name)}


def _cell(venue: str, key: str, american: float, decimal: float) -> dict:
    price = _price(american, decimal)
    return {
        "venue": venue,
        "marketId": f"{venue}-m1",
        "outcomeId": f"{venue}-o1",
        "selection": key,
        "gross": price,
        "grossReason": None,
        "net": price,
        "feeBps": 0,
        "feeUnknown": False,
        "sizeAtPrice": 100.0,
        "asOf": "2026-11-09T12:00:00Z",
        "stale": False,
        "source": "live",
        "launchStatus": "launched",
    }


def _selection_row(key: str, name: str, cells: list[dict]) -> dict:
    best = cells[0] if cells else None
    return {
        "selection": _selection(key, name),
        "cells": cells,
        "best": best,
        "avg": best["net"] if best else None,
        "fair": best["net"] if best else None,
        "edge": 0.0123 if best else None,
        "edgeOnGross": False,
    }


def _market_block() -> dict:
    return {
        "marketType": "moneyline",
        "period": "full",
        "line": None,
        "lineTeam": None,
        "lines": [],
        "hold": {"average": None, "byVenue": {}},
        "selections": [
            _selection_row("home", "Falcons", [_cell("polymarket", "home", 120, 2.2)]),
            _selection_row("away", "Hawks", [_cell("kalshi", "away", -110, 1.9)]),
        ],
    }


def _competition() -> dict:
    return {"id": "epl", "name": "Premier League", "timeZone": "Europe/London"}


def _fixture_row() -> dict:
    return {
        "fixtureId": "fx-1",
        "sport": "soccer",
        "launchStatus": "launched",
        "competition": _competition(),
        "home": _team("t1", "Falcons"),
        "away": _team("t2", "Hawks"),
        "teams": [_team("t1", "Falcons"), _team("t2", "Hawks")],
        "kickoffAt": "2026-11-09T19:30:00Z",
        "kickoffPrecision": "exact",
        "eventDate": "2026-11-09",
        "status": "scheduled",
        "venues": ["polymarket", "kalshi"],
        "market": _market_block(),
    }


def _fixture_list_row() -> dict:
    return {
        **_fixture_row(),
        "market": None,
        "markets": [
            {
                "marketType": "moneyline",
                "period": "full",
                "slot": None,
                "lines": [None],
                "venues": ["polymarket", "kalshi"],
            }
        ],
        "unplaced": {},
    }


def _fixture_detail() -> dict:
    return {**_fixture_row(), "market": None, "markets": [_market_block()], "unplaced": {}}


def _history_point(decimal: float) -> dict:
    return {
        "at": "2026-11-09T12:00:00Z",
        "asOf": "2026-11-09T12:00:00Z",
        "gross": _price(120, decimal),
        "net": _price(120, decimal),
        "feeUnknown": False,
        "sizeAtPrice": 100.0,
        "stale": False,
        "source": "live",
        "reason": None,
        "marketId": "m1",
        "outcomeId": "o1",
    }


def _history_result() -> dict:
    return {
        "success": True,
        "data": {
            "fixtureId": "fx-1",
            "sport": "soccer",
            "launchStatus": "launched",
            "competition": _competition(),
            "home": _team("t1", "Falcons"),
            "away": _team("t2", "Hawks"),
            "teams": [_team("t1", "Falcons"), _team("t2", "Hawks")],
            "kickoffAt": "2026-11-09T19:30:00Z",
            "kickoffPrecision": "exact",
            "eventDate": "2026-11-09",
            "status": "scheduled",
            "marketType": "moneyline",
            "period": "full",
            "lineTeam": None,
            "line": None,
            "lines": [],
            "movement": {
                "open": {"at": "2026-11-09T12:00:00Z", "line": 1.5},
                "current": {"at": "2026-11-09T12:00:00Z", "line": 1.5},
                "close": 2.5,
                "changes": [{"at": "2026-11-09T12:00:00Z", "line": 1.5}],
            },
            "closing": None,
            "closingUnavailable": "before_kickoff",
            "series": [
                {
                    "venue": "polymarket",
                    "launchStatus": "launched",
                    "selection": _selection("home", "Falcons"),
                    "line": None,
                    "open": _history_point(2.2),
                    "close": None,
                    "current": _history_point(1.9),
                    "points": [_history_point(1.9)],
                }
            ],
        },
        "meta": {
            "asOf": "2026-11-09T12:00:00Z",
            "from": "2026-11-08T12:00:00Z",
            "to": "2026-11-09T12:00:00Z",
            "interval": "1h",
            "priceBasis": "best_ask",
            "retentionDays": 90,
            "truncated": False,
            "degraded": False,
        },
    }


def _launches() -> dict:
    return {
        "generatedAt": "2026-11-09T00:00:00Z",
        "disclosureVersion": "1.0",
        "sports": [
            {
                "sport": "soccer",
                "launchStatus": "launched",
                "record": {
                    "sport": "soccer",
                    "launchedAt": "2026-09-29T00:00:00Z",
                    "snapshotAt": "2026-09-29T00:00:00Z",
                    "venues": ["polymarket", "kalshi"],
                    "venueCount": 2,
                    "servedPairs": 34,
                    "disclosureVersion": "1.0",
                },
                "settlementDisclosure": None,
            },
            {
                "sport": "basketball",
                "launchStatus": "preview",
                "record": None,
                "settlementDisclosure": None,
            },
        ],
    }


def test_sports_launches_json(capsys) -> None:
    seen: dict[str, object] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["path"] = request.url.path
        return ok(_launches())

    rc = main(["sports", "launches", "--json"], client=make_client(handler))
    assert rc == 0
    assert seen["path"] == "/v1/sports/launches"
    assert json.loads(capsys.readouterr().out) == {"success": True, "data": _launches()}


def test_sports_launches_table_marks_preview(capsys) -> None:
    rc = main(["sports", "launches"], client=_client(lambda: ok(_launches())))
    out = capsys.readouterr().out
    assert rc == 0
    assert "soccer" in out
    assert "launched" in out
    assert "34 at 2026-09-29" in out
    assert "basketball" in out
    assert "preview" in out


def test_sports_facets_json_sends_identity_filters(capsys) -> None:
    seen: dict[str, object] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["path"] = request.url.path
        seen["params"] = dict(request.url.params)
        return ok({"sports": []}, meta={})

    rc = main(
        ["sports", "facets", "--sport", "soccer", "--competition", "epl", "--json"],
        client=make_client(handler),
    )
    assert rc == 0
    assert seen["path"] == "/v1/sports/facets"
    assert seen["params"] == {"sport": "soccer", "competition": "epl"}


def test_sports_competitions_json(capsys) -> None:
    seen: dict[str, object] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["path"] = request.url.path
        seen["params"] = dict(request.url.params)
        return ok([{"id": "epl", "name": "Premier League"}], meta={})

    rc = main(["sports", "competitions", "--sport", "soccer", "--json"], client=make_client(handler))
    assert rc == 0
    assert seen["path"] == "/v1/sports/competitions"
    assert seen["params"] == {"sport": "soccer"}
    assert json.loads(capsys.readouterr().out)[0]["id"] == "epl"


def test_sports_teams_json_sends_query(capsys) -> None:
    seen: dict[str, object] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["path"] = request.url.path
        seen["params"] = dict(request.url.params)
        return ok([{"id": "t1", "name": "Falcons"}], meta={})

    rc = main(
        ["sports", "teams", "fal", "--sport", "soccer", "--competition", "epl", "--json"],
        client=make_client(handler),
    )
    assert rc == 0
    assert seen["path"] == "/v1/sports/teams"
    assert seen["params"] == {"sport": "soccer", "competition": "epl", "q": "fal"}


def test_sports_fixtures_json_sends_window_filters(capsys) -> None:
    seen: dict[str, object] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["path"] = request.url.path
        seen["params"] = dict(request.url.params)
        return ok([_fixture_list_row()], meta={})

    rc = main(
        [
            "sports",
            "fixtures",
            "--sport",
            "soccer",
            "--team",
            "t1",
            "--from",
            "2026-11-09T00:00:00Z",
            "--to",
            "2026-11-10T00:00:00Z",
            "--venue",
            "polymarket",
            "--status",
            "live,final",
            "--limit",
            "5",
            "--cursor",
            "next",
            "--json",
        ],
        client=make_client(handler),
    )
    assert rc == 0
    assert seen["path"] == "/v1/sports/fixtures"
    assert seen["params"] == {
        "sport": "soccer",
        "team": "t1",
        "from": "2026-11-09T00:00:00Z",
        "to": "2026-11-10T00:00:00Z",
        "venue": "polymarket",
        "status": "live,final",
        "limit": "5",
        "cursor": "next",
    }


def test_sports_fixture_json_returns_the_envelope(capsys) -> None:
    seen: dict[str, object] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["path"] = request.url.path
        return ok(_fixture_detail(), meta={"rev": 7})

    rc = main(["sports", "fixture", "fx-1", "--json"], client=make_client(handler))
    assert rc == 0
    assert seen["path"] == "/v1/sports/fixtures/fx-1"
    assert json.loads(capsys.readouterr().out)["meta"]["rev"] == 7


def test_sports_screen_json_sends_every_filter(capsys) -> None:
    seen: dict[str, object] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["path"] = request.url.path
        seen["params"] = dict(request.url.params)
        return ok([_fixture_row()], meta={}, page={"limit": 10, "hasMore": False, "nextCursor": None})

    rc = main(
        [
            "sports",
            "screen",
            "--sport",
            "soccer",
            "--competition",
            "epl",
            "--market-type",
            "moneyline",
            "--period",
            "full",
            "--line-team",
            "team1",
            "--line",
            "-1.5",
            "--from",
            "2026-11-09T00:00:00Z",
            "--to",
            "2026-11-10T00:00:00Z",
            "--status",
            "live,final",
            "--team",
            "t1",
            "--venues",
            "polymarket,kalshi",
            "--avg-venues",
            "polymarket",
            "--avg-weights",
            "polymarket:2",
            "--sort",
            "edge",
            "--limit",
            "10",
            "--cursor",
            "next",
            "--json",
        ],
        client=make_client(handler),
    )
    assert rc == 0
    assert seen["path"] == "/v1/sports/screen"
    assert seen["params"] == {
        "sport": "soccer",
        "competition": "epl",
        "marketType": "moneyline",
        "period": "full",
        "lineTeam": "team1",
        "line": "-1.5",
        "from": "2026-11-09T00:00:00Z",
        "to": "2026-11-10T00:00:00Z",
        "status": "live,final",
        "team": "t1",
        "venues": "polymarket,kalshi",
        "avgVenues": "polymarket",
        "avgWeights": "polymarket:2",
        "sort": "edge",
        "limit": "10",
        "cursor": "next",
    }
    assert json.loads(capsys.readouterr().out)[0]["fixtureId"] == "fx-1"


def test_sports_compare_json(capsys) -> None:
    seen: dict[str, object] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["path"] = request.url.path
        seen["params"] = dict(request.url.params)
        return ok([_market_block()], meta={"rev": 7})

    rc = main(
        [
            "sports",
            "compare",
            "fx-1",
            "--market-type",
            "spread",
            "--period",
            "full",
            "--line-team",
            "team1",
            "--venues",
            "polymarket,kalshi",
            "--avg-venues",
            "polymarket",
            "--avg-weights",
            "polymarket:2",
            "--json",
        ],
        client=make_client(handler),
    )
    assert rc == 0
    assert seen["path"] == "/v1/sports/fixtures/fx-1/compare"
    assert seen["params"] == {
        "marketType": "spread",
        "period": "full",
        "lineTeam": "team1",
        "venues": "polymarket,kalshi",
        "avgVenues": "polymarket",
        "avgWeights": "polymarket:2",
    }
    assert json.loads(capsys.readouterr().out)[0]["marketType"] == "moneyline"


def test_sports_history_json(capsys) -> None:
    seen: dict[str, object] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["path"] = request.url.path
        seen["params"] = dict(request.url.params)
        return httpx.Response(200, json=_history_result())

    rc = main(
        [
            "sports",
            "history",
            "fx-1",
            "--market-type",
            "moneyline",
            "--period",
            "full",
            "--line-team",
            "team1",
            "--line",
            "-1.5",
            "--venues",
            "polymarket",
            "--from",
            "2026-11-08T00:00:00Z",
            "--to",
            "2026-11-09T00:00:00Z",
            "--interval",
            "1h",
            "--json",
        ],
        client=make_client(handler),
    )
    assert rc == 0
    assert seen["path"] == "/v1/sports/fixtures/fx-1/history"
    assert seen["params"] == {
        "marketType": "moneyline",
        "period": "full",
        "lineTeam": "team1",
        "line": "-1.5",
        "venues": "polymarket",
        "from": "2026-11-08T00:00:00Z",
        "to": "2026-11-09T00:00:00Z",
        "interval": "1h",
    }
    assert json.loads(capsys.readouterr().out)["data"]["fixtureId"] == "fx-1"


def test_sports_fixture_table_shows_blocks(capsys) -> None:
    rc = main(
        ["sports", "fixture", "fx-1"],
        client=_client(lambda: ok(_fixture_detail(), meta={"rev": 7})),
    )
    out = capsys.readouterr().out
    assert rc == 0
    assert "Falcons v Hawks" in out
    assert "Premier League" in out
    assert "polymarket +120 / 2.200" in out
    assert "not an arbitrage claim" in out


def test_sports_screen_table_shows_best_and_edge(capsys) -> None:
    client = _client(
        lambda: ok([_fixture_row()], meta={}, page={"limit": 50, "hasMore": False, "nextCursor": None})
    )
    rc = main(["sports", "screen"], client=client)
    out = capsys.readouterr().out
    assert rc == 0
    assert "Falcons v Hawks" in out
    assert "polymarket +120 / 2.200" in out
    assert "+1.23%" in out
    assert "Next page" not in out


def test_sports_history_table_shows_movement(capsys) -> None:
    client = _client(lambda: httpx.Response(200, json=_history_result()))
    rc = main(["sports", "history", "fx-1"], client=client)
    out = capsys.readouterr().out
    assert rc == 0
    assert "polymarket" in out
    assert "Falcons" in out
    assert "2.200" in out
    assert "1.900" in out
    assert "Movement: open 1.5, close 2.5, current 1.5; 1 changes" in out


def test_sports_fixture_blank_id_is_refused_without_a_request(capsys) -> None:
    calls: list[httpx.Request] = []
    client = make_client(lambda request: calls.append(request) or ok({}))
    rc = main(["sports", "fixture", "  "], client=client)
    captured = capsys.readouterr()
    assert rc == 1
    assert "fixture_id is required" in captured.err
    assert calls == []


def test_sports_dark_route_reports_error(capsys) -> None:
    from helpers import err

    client = make_client(lambda request: err(404, "ROUTE_NOT_FOUND", "not found"), retry_on_429=False)
    rc = main(["sports", "launches"], client=client)
    captured = capsys.readouterr()
    assert rc == 1
    assert "ROUTE_NOT_FOUND" in captured.err
