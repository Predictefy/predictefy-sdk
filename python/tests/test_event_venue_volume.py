"""UnifiedEvent.venueVolume typing parity and runtime wire preservation."""

from __future__ import annotations

from typing import Any, get_args, get_type_hints

import httpx

from helpers import make_client, ok
from predictefy.client import UnifiedEvent


def _make_event(**overrides: Any) -> dict[str, Any]:
    event: dict[str, Any] = {
        "id": "evt-1",
        "title": "Presidential Election Winner 2028",
        "description": "Parent event description",
        "slug": "presidential-election-winner-2028",
        "markets": [],
        "marketCount": 12,
        "marketsTruncated": True,
        "createdAt": "2026-01-15T00:00:00.000Z",
        "volume24h": 1250000.0,
        "venueVolume24h": 1300000.0,
        "venueVolume": 763870000.0,
        "url": "https://polymarket.com/event/presidential-election-winner-2028",
        "canonicalCategory": "politics",
        "canonicalTags": ["elections"],
        "sourceExchange": "polymarket",
        "asOf": "2026-12-30T12:00:00.000Z",
        "provenance": {"source": "venue-rest"},
    }
    event.update(overrides)
    return event


def test_unified_event_venue_volume_type_matches_venue_volume_24h() -> None:
    """UnifiedEvent declares venueVolume: Optional[float] alongside venueVolume24h."""
    hints = get_type_hints(UnifiedEvent)

    assert "venueVolume" in hints
    assert set(get_args(hints["venueVolume"])) == {float, type(None)}
    assert hints["venueVolume"] == hints["venueVolume24h"]
    assert "venueVolume" in UnifiedEvent.__required_keys__
    assert "venueVolume24h" in UnifiedEvent.__required_keys__
    # UnifiedEvent retains total=False for its optional aggregate metadata fields.
    assert "volume24hSource" in UnifiedEvent.__optional_keys__


def test_fetch_events_preserves_numeric_and_none_venue_volume() -> None:
    """fetch_events preserves large, fractional, zero, and explicit None venueVolume."""
    events_payload = [
        _make_event(
            id="evt-large",
            slug="evt-large",
            venueVolume=763870000.0,
            venueVolume24h=4250000.0,
        ),
        _make_event(
            id="evt-fractional",
            slug="evt-fractional",
            venueVolume=18423.45,
            venueVolume24h=912.25,
        ),
        _make_event(
            id="evt-zero",
            slug="evt-zero",
            venueVolume=0.0,
            venueVolume24h=0.0,
        ),
        _make_event(
            id="evt-none",
            slug="evt-none",
            venueVolume=None,
            venueVolume24h=None,
            sourceExchange="kalshi",
        ),
    ]
    seen_paths: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen_paths.append(request.url.path)
        return ok(
            events_payload,
            meta={"asOf": "2026-12-30T12:00:00.000Z", "provenance": {"source": "venue-rest"}},
            page={"limit": 10, "offset": 0, "total": 4, "hasMore": False},
        )

    events = make_client(handler).router.fetch_events({"limit": 10})

    assert seen_paths == ["/api/router/fetchEvents"]
    assert len(events) == 4
    assert events[0]["venueVolume"] == 763870000.0
    assert events[0]["venueVolume24h"] == 4250000.0
    assert events[1]["venueVolume"] == 18423.45
    assert events[2]["venueVolume"] == 0.0
    assert events[2]["venueVolume"] is not None
    assert "venueVolume" in events[3]
    assert events[3]["venueVolume"] is None
    assert events[3]["venueVolume24h"] is None


def test_fetch_events_paginated_preserves_venue_volume() -> None:
    """fetch_events_paginated preserves both numeric and None venueVolume values."""
    payload = [
        _make_event(id="evt-page-1", venueVolume=763870000.0),
        _make_event(id="evt-page-2", venueVolume=None),
    ]

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/api/polymarket/fetchEvents"
        return ok(payload, page={"limit": 2, "offset": 0, "total": 2, "hasMore": False})

    events = make_client(handler).polymarket.fetch_events_paginated({"limit": 2})

    assert [event["venueVolume"] for event in events] == [763870000.0, None]
    assert "venueVolume" in events[1]


def test_fetch_event_preserves_numeric_and_none_venue_volume() -> None:
    """fetch_event preserves numeric and None venueVolume on exchange and router calls."""
    numeric_event = _make_event(id="evt-detail-num", venueVolume=763870000.0)
    none_event = _make_event(
        id="evt-detail-none",
        slug="evt-detail-none",
        venueVolume=None,
        venueVolume24h=None,
        sourceExchange="kalshi",
    )
    responses = iter((ok(numeric_event), ok(none_event)))
    seen: list[tuple[str, dict[str, str]]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append((request.url.path, dict(request.url.params)))
        return next(responses)

    client = make_client(handler)
    first = client.polymarket.fetch_event("evt-detail-num")
    second = client.router.fetch_event({"slug": "evt-detail-none"})

    assert seen == [
        ("/api/polymarket/fetchEvent", {"eventId": "evt-detail-num"}),
        ("/api/router/fetchEvent", {"slug": "evt-detail-none"}),
    ]
    assert first["venueVolume"] == 763870000.0
    assert "venueVolume" in second
    assert second["venueVolume"] is None


def test_legacy_server_omitting_venue_volume_decodes_cleanly() -> None:
    """An older server omitting venueVolume decodes without error or key injection."""
    legacy_event = _make_event(id="evt-legacy")
    del legacy_event["venueVolume"]
    responses = iter((ok([legacy_event]), ok(legacy_event)))

    def handler(request: httpx.Request) -> httpx.Response:
        return next(responses)

    client = make_client(handler)
    listed = client.router.fetch_events()
    fetched = client.polymarket.fetch_event("evt-legacy")

    assert len(listed) == 1
    assert "venueVolume" not in listed[0]
    assert listed[0]["venueVolume24h"] == 1300000.0
    assert "venueVolume" not in fetched
    assert fetched["venueVolume24h"] == 1300000.0
