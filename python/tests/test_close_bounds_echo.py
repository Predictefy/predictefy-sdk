from datetime import date, datetime, timezone

import pytest

from predictefy import PredictefyError
from helpers import make_client, ok


AFTER = "2026-10-05T00:00:00.000Z"
BEFORE = "2026-10-07T00:00:00.000Z"
WINDOW = {"closeAfter": AFTER, "closeBefore": BEFORE}
MARKET = {"marketId": "inside", "resolutionDate": "2026-10-06T00:00:00.000Z"}
METHODS = ["fetch_markets", "fetch_markets_paginated", "fetch_events", "fetch_events_paginated"]
BOUNDS = [
    pytest.param({"closeAfter": AFTER}, "closeAfter", id="after-only"),
    pytest.param({"closeBefore": BEFORE}, "closeBefore", id="before-only"),
    pytest.param(WINDOW, "closeAfter", id="both-bounds"),
]


def data_for(method):
    return [{"id": "event-inside", "markets": [MARKET]}] if "events" in method else [MARKET]


def assert_echo_refusal(error, field):
    assert type(error) is PredictefyError
    assert error.code == "CLOSE_BOUNDS_IGNORED"
    assert error.status == 0
    assert error.retryable is False
    assert f"meta.{field}" in str(error)
    assert "echo" in str(error).lower()


# 2026-10-10: Matching rows and empty pages cannot prove a filter was applied.
@pytest.mark.parametrize("venue", ["router", "polymarket"])
@pytest.mark.parametrize("method", METHODS)
@pytest.mark.parametrize("bounds,field", BOUNDS)
@pytest.mark.parametrize("empty", [False, True], ids=["matching-rows", "empty-page"])
def test_refuses_page_without_close_bound_echo(venue, method, bounds, field, empty):
    calls = []

    def handler(request):
        calls.append(request)
        return ok([] if empty else data_for(method), meta={"asOf": None})

    with make_client(handler) as client:
        with pytest.raises(PredictefyError) as excinfo:
            getattr(getattr(client, venue), method)(bounds)
    assert_echo_refusal(excinfo.value, field)
    assert len(calls) == 1


@pytest.mark.parametrize("method", METHODS)
@pytest.mark.parametrize(
    "extra,field",
    [
        pytest.param({"meta": {"closeAfter": AFTER}}, "closeBefore", id="partial-echo"),
        pytest.param({"meta": {"closeBefore": BEFORE}}, "closeAfter", id="missing-after-echo"),
        pytest.param({"meta": {**WINDOW, "closeAfter": BEFORE}}, "closeAfter", id="wrong-instant"),
        pytest.param({"meta": {**WINDOW, "closeBefore": AFTER}}, "closeBefore", id="wrong-before-instant"),
        pytest.param({"meta": {**WINDOW, "closeAfter": None}}, "closeAfter", id="null-echo"),
        pytest.param({"meta": {**WINDOW, "closeBefore": None}}, "closeBefore", id="null-before-echo"),
        pytest.param({"meta": {**WINDOW, "closeAfter": 1791158400000}}, "closeAfter", id="numeric-echo"),
        pytest.param({"meta": {**WINDOW, "closeBefore": 1791331200000}}, "closeBefore", id="numeric-before-echo"),
        pytest.param({"page": WINDOW, **WINDOW}, "closeAfter", id="wrong-location"),
    ],
)
def test_refuses_incomplete_or_incorrect_echo(method, extra, field):
    with make_client(lambda _: ok(data_for(method), **extra)) as client:
        with pytest.raises(PredictefyError) as excinfo:
            getattr(client.router, method)(WINDOW)
    assert_echo_refusal(excinfo.value, field)


@pytest.mark.parametrize("method", METHODS)
@pytest.mark.parametrize(
    "bounds",
    [
        {"closeAfter": "2026-10-05", "closeBefore": "2026-10-07T01:00:00+01:00"},
        {"closeAfter": 1791158400000, "closeBefore": "2026-10-07T00:00:00.000999Z"},
        {"closeAfter": date(2026, 10, 5), "closeBefore": datetime(2026, 10, 7, tzinfo=timezone.utc)},
        WINDOW,
    ],
)
def test_accepts_normalized_echo_and_preserves_metadata(method, bounds):
    meta = {**WINDOW, "provenance": {"source": "venue-rest"}, "asOf": AFTER}
    pagination = {"limit": 1, "offset": 2, "total": 4, "hasMore": True, "nextCursor": "next"}
    with make_client(lambda _: ok(data_for(method), meta=meta, page=pagination)) as client:
        page = getattr(client.router, method)(bounds)
    assert list(page) == data_for(method)
    assert page.meta == meta
    assert page.page == pagination
    assert page.next_cursor == "next"


@pytest.mark.parametrize("method", METHODS)
@pytest.mark.parametrize(
    "bounds",
    [{"closeAfter": AFTER}, {"closeBefore": BEFORE}, {"closeAfter": AFTER, "closeBefore": AFTER}],
)
def test_accepts_empty_page_echoing_exactly_the_sent_bounds(method, bounds):
    with make_client(lambda _: ok([], meta=bounds)) as client:
        page = getattr(client.router, method)(bounds)
    assert list(page) == []
    assert page.meta == bounds


@pytest.mark.parametrize("method", METHODS)
def test_accepts_unbounded_legacy_page_without_echo(method):
    with make_client(lambda _: ok(data_for(method))) as client:
        page = getattr(client.router, method)()
    assert list(page) == data_for(method)
    assert page.meta is None


@pytest.mark.parametrize("method", METHODS)
@pytest.mark.parametrize("resolution_date", [None, AFTER, BEFORE, "2026-10-08T00:00:00.000Z"])
def test_correct_echo_does_not_disable_row_validation(method, resolution_date):
    market = {"marketId": "outside", "resolutionDate": resolution_date}
    data = [{"id": "event", "markets": [market]}] if "events" in method else [market]
    with make_client(lambda _: ok(data, meta=WINDOW)) as client:
        with pytest.raises(PredictefyError) as excinfo:
            getattr(client.router, method)(WINDOW)
    assert excinfo.value.code == "CLOSE_BOUNDS_IGNORED"
    assert excinfo.value.retryable is False


def test_iterator_refuses_later_page_before_yielding_unverified_row():
    calls = []

    def handler(request):
        calls.append(request)
        if len(calls) == 1:
            return ok([MARKET], meta=WINDOW, nextCursor="next")
        return ok([{**MARKET, "marketId": "unverified"}])

    with make_client(handler) as client:
        iterator = client.router.iterate_markets(WINDOW)
        assert next(iterator) == MARKET
        with pytest.raises(PredictefyError) as excinfo:
            next(iterator)
    assert_echo_refusal(excinfo.value, "closeAfter")
    assert len(calls) == 2
    assert calls[1].url.params["cursor"] == "next"
    assert calls[1].url.params["closeAfter"] == AFTER
    assert calls[1].url.params["closeBefore"] == BEFORE


def test_compares_echo_with_bound_sent_before_caller_mutation():
    params = {"closeAfter": AFTER}

    def handler(_request):
        params["closeAfter"] = BEFORE
        return ok([MARKET], meta={"closeAfter": AFTER})

    with make_client(handler) as client:
        page = client.router.fetch_markets(params)
    assert list(page) == [MARKET]


# 2026-10-11 (API close-bound echo, round 5): Unrequested bounds can silently truncate a page.
@pytest.mark.parametrize("venue", ["router", "polymarket"])
@pytest.mark.parametrize("method", METHODS)
@pytest.mark.parametrize(
    "bounds,meta,field",
    [
        pytest.param({"closeAfter": AFTER}, WINDOW, "closeBefore", id="after-only"),
        pytest.param({"closeBefore": BEFORE}, WINDOW, "closeAfter", id="before-only"),
        pytest.param({}, {"closeAfter": AFTER}, "closeAfter", id="unbounded-after"),
        pytest.param({}, {"closeBefore": BEFORE}, "closeBefore", id="unbounded-before"),
        pytest.param(
            {"closeAfter": AFTER}, {"closeAfter": AFTER, "closeBefore": None},
            "closeBefore", id="null-before-echo",
        ),
        pytest.param({}, {"closeAfter": None}, "closeAfter", id="null-after-echo"),
    ],
)
def test_refuses_unexpected_echo(venue, method, bounds, meta, field):
    calls = []

    def handler(request):
        calls.append(request)
        return ok(data_for(method), meta=meta)

    with make_client(handler) as client:
        with pytest.raises(PredictefyError) as excinfo:
            getattr(getattr(client, venue), method)(bounds)
    assert_echo_refusal(excinfo.value, field)
    assert "unexpected" in str(excinfo.value)
    assert len(calls) == 1


@pytest.mark.parametrize("bounds", [{"closeAfter": AFTER}, {}])
def test_iterator_refuses_unexpected_echo_on_second_page(bounds):
    calls = []

    def handler(request):
        calls.append(request)
        if len(calls) == 1:
            return ok([MARKET], meta=bounds, nextCursor="next")
        return ok([{**MARKET, "marketId": "unverified"}], meta={**bounds, "closeBefore": BEFORE})

    with make_client(handler) as client:
        iterator = client.router.iterate_markets(bounds)
        assert next(iterator) == MARKET
        with pytest.raises(PredictefyError) as excinfo:
            next(iterator)
        assert_echo_refusal(excinfo.value, "closeBefore")
        assert "unexpected" in str(excinfo.value)
        assert list(iterator) == []
    assert len(calls) == 2
    assert "closeBefore" not in calls[1].url.params
