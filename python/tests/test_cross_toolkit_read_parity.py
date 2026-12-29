"""The core read methods must send the same query and return the same values as the TypeScript SDK.

Both suites replay byte-identical copies of one table
(packages/sdk/test/cross-toolkit-read-parity.test.ts), so neither side can change alone.
"""

from __future__ import annotations

import asyncio
import json
import threading
import time as time_mod
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path
from typing import Any, Callable, Union

import httpx
import pytest

from helpers import err, make_client, ok
from predictefy import (
    AsyncPredictefyClient,
    NetworkError,
    Predictefy,
    PredictefyError,
    ValidationError,
)

TABLE = json.loads(
    (Path(__file__).with_name("fixtures") / "read_parity.json").read_text(encoding="utf-8")
)
METHODS = {
    "fetchMarkets": "fetch_markets",
    "fetchMarket": "fetch_market",
    "fetchOrderBook": "fetch_order_book",
    "fetchOHLCV": "fetch_ohlcv",
    "fetchTrades": "fetch_trades",
    "fetchEvents": "fetch_events",
    "fetchArbitrage": "fetch_arbitrage",
}
ENVELOPE_VERBS = ("fetchOrderBook", "fetchOHLCV")  # these return the whole envelope in Python


def _cases(group: str) -> list[Any]:
    return [pytest.param(case, id=f"{case['verb']}-{case['name']}") for case in TABLE[group]]


def _read(client: Predictefy, case: dict[str, Any]) -> Any:
    owner: Any = client.router if case["verb"] == "fetchArbitrage" else client.exchange("venue-a")
    return getattr(owner, METHODS[case["verb"]])(case["params"])


def _queue(
    *items: Union[httpx.Response, Exception],
) -> tuple[Callable[[httpx.Request], httpx.Response], list[httpx.Request]]:
    pending = iter(items)
    calls: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        item = next(pending)
        if isinstance(item, Exception):
            raise item
        return item

    return handler, calls


def _empty_reply(case: dict[str, Any]) -> httpx.Response:
    """A reply each verb accepts, so a request case can finish."""
    if case["verb"] == "fetchMarket":
        return ok({"marketId": "m1"})
    params = case["params"]
    if case["verb"] == "fetchMarkets" and "closeAfter" in params:
        return ok([], meta={"closeAfter": "2026-01-01T00:00:00.123Z"})
    is_range = isinstance(params, dict) and params.get("since") is not None
    single_book = case["verb"] == "fetchOrderBook" and not is_range
    return ok({"bids": [], "asks": []} if single_book else [])


@pytest.mark.parametrize("case", _cases("requests"))
def test_sends_the_shared_query(case: dict[str, Any]) -> None:
    handler, calls = _queue(_empty_reply(case))
    date_keys = case.get("dateKeys") or ([case["dateKey"]] if case.get("dateKey") else [])
    if date_keys:
        params = dict(case["params"])
        for key in date_keys:
            raw = params[key]
            # Python 3.10 fromisoformat rejects trailing "Z"; normalize if ever added.
            params[key] = datetime.fromisoformat(
                raw[:-1] + "+00:00" if isinstance(raw, str) and raw.endswith("Z") else raw
            )
        case = {**case, "params": params}
    _read(make_client(handler, base_url="https://reads.parity.test"), case)
    assert len(calls) == 1
    venue = "router" if case["verb"] == "fetchArbitrage" else "venue-a"
    suffix = "?" + case["query"] if case["query"] else ""
    assert calls[0].method == "GET"
    assert str(calls[0].url) == f"https://reads.parity.test/api/{venue}/{case['verb']}{suffix}"


def test_snapshot_keeps_submillisecond_precision() -> None:
    handler, calls = _queue(ok({"bids": [], "asks": []}))
    at = datetime.fromisoformat("2026-01-01T01:00:00.123456+01:00")
    make_client(handler).exchange("venue-a").fetch_order_book({"outcomeId": "o", "at": at})
    assert calls[0].url.params["at"] == "2026-01-01T00:00:00.123456Z"


@pytest.mark.parametrize("case", _cases("replies"))
def test_returns_the_shared_values(case: dict[str, Any]) -> None:
    body = case["body"]
    handler, _ = _queue(httpx.Response(200, json=body))
    result = _read(make_client(handler), case)
    if case["verb"] in ENVELOPE_VERBS:
        assert result == body
    else:
        assert result == body["data"]
        if case["verb"] == "fetchMarkets":
            assert result.page == body.get("page")
            assert result.meta == body.get("meta")
        assert getattr(result, "next_cursor", None) == case.get("nextCursor")


@pytest.mark.parametrize("case", _cases("refusals"))
def test_refuses_the_shared_bad_replies(case: dict[str, Any]) -> None:
    handler, _ = _queue(httpx.Response(200, json=case["body"]))
    with pytest.raises(PredictefyError) as raised:
        _read(make_client(handler), case)
    assert raised.value.code == case["code"]
    assert raised.value.retryable is False


@pytest.mark.parametrize("token", ["NaN", "Infinity", "-Infinity"])
def test_refuses_a_body_holding_a_token_that_is_not_json(token: str) -> None:
    body = f'{{"success":true,"data":[{{"price":{token}}}]}}'
    handler, _ = _queue(httpx.Response(200, content=body.encode()))
    with pytest.raises(NetworkError) as raised:
        make_client(handler).exchange("venue-a").fetch_trades("o-1")
    assert raised.value.code == "INVALID_RESPONSE"


def test_close_bound_held_as_a_float_is_sent_and_checked_as_whole_milliseconds() -> None:
    handler, calls = _queue(ok([], meta={"closeAfter": "2026-10-05T00:00:00.000Z"}))
    params: Any = {"closeAfter": 1791158400000.0}
    assert make_client(handler).router.fetch_markets(params) == []
    assert calls[0].url.query == b"closeAfter=1791158400000"


def test_lookup_check_uses_the_sent_values_when_the_caller_changes_them_in_flight() -> None:
    params: dict[str, Any] = {"marketId": "m1", "detailProfile": "polymarket-native-catalog-v1"}

    def handler(request: httpx.Request) -> httpx.Response:
        params.pop("detailProfile")
        return ok({"marketId": "m1"})

    with pytest.raises(PredictefyError) as raised:
        make_client(handler).polymarket.fetch_market(params)
    assert raised.value.code == "DETAIL_PROFILE_IGNORED"


# ---------------------------------------------------------------------------
# Retries
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "failure",
    [
        httpx.ConnectError("refused"),
        httpx.ReadError("reset"),
        httpx.RemoteProtocolError("server disconnected"),
    ],
    ids=lambda failure: type(failure).__name__,
)
def test_dropped_connection_is_retried_twice_then_reported(failure: Exception) -> None:
    slept: list[int] = []
    handler, calls = _queue(failure, failure, failure)
    with pytest.raises(NetworkError) as raised:
        make_client(handler, sleep=slept.append).exchange("venue-a").fetch_trades("o-1")
    assert raised.value.code == "NETWORK_ERROR"
    assert raised.value.retryable is True
    assert len(calls) == 3
    assert slept == [250, 750]


def test_429_retry_is_separate_from_the_dropped_connection_retries() -> None:
    slept: list[int] = []
    drop = httpx.ReadError("reset")
    limited = err(429, "RATE_LIMITED", retryable=True, headers={"retry-after": "1"})
    handler, calls = _queue(drop, limited, drop, ok([]))
    assert make_client(handler, sleep=slept.append).exchange("venue-a").fetch_trades("o-1") == []
    assert len(calls) == 4
    assert slept == [250, 1000, 250]


def test_timeout_is_not_retried() -> None:
    handler, calls = _queue(httpx.ReadTimeout("slow"))
    with pytest.raises(NetworkError) as raised:
        make_client(handler).exchange("venue-a").fetch_trades("o-1")
    assert raised.value.code == "REQUEST_TIMEOUT"
    assert len(calls) == 1


def test_post_read_is_not_retried_after_a_dropped_connection() -> None:
    handler, calls = _queue(httpx.ReadError("reset"))
    with pytest.raises(NetworkError):
        make_client(handler).exchange("venue-a").fetch_order_books(["o-1"])
    assert len(calls) == 1


class _DropsMidBody(httpx.SyncByteStream):
    def __iter__(self) -> Any:
        yield b'{"success":true,'
        raise httpx.ReadError("reset mid-body")


def test_connection_dropped_while_reading_the_body_is_not_retried() -> None:
    handler, calls = _queue(httpx.Response(200, stream=_DropsMidBody()))
    with pytest.raises(NetworkError) as raised:
        make_client(handler).exchange("venue-a").fetch_trades("o-1")
    assert raised.value.code == "NETWORK_ERROR"
    assert len(calls) == 1


def test_stop_during_the_retry_wait_sends_nothing_more() -> None:
    stop = threading.Event()
    handler, calls = _queue(httpx.ReadError("reset"))
    client = make_client(handler, sleep=lambda ms: stop.set())
    with pytest.raises(NetworkError) as raised:
        client._http.request("GET", "/v1/x", should_stop=stop.is_set)
    assert raised.value.code == "NETWORK_ERROR"
    assert len(calls) == 1


def test_concurrent_reads_on_one_client_keep_their_own_retry_budget() -> None:
    """Interleaved reads share one client; one read's drops must not spend another's retries."""
    workers = 8
    lock = threading.Lock()
    first_drop = threading.Barrier(workers, timeout=10)
    seen: dict[str, int] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        outcome = request.url.params["outcomeId"]
        with lock:
            seen[outcome] = attempt = seen.get(outcome, 0) + 1
        if attempt == 1:
            first_drop.wait()  # every read is in flight before the first one fails
        if attempt < 3:
            raise httpx.ReadError("reset")
        return ok([{"id": outcome}])

    client = make_client(handler)
    results: dict[str, Any] = {}

    def read(outcome: str) -> None:
        results[outcome] = list(client.exchange("venue-a").fetch_trades(outcome))

    names = [f"o{n}" for n in range(workers)]
    threads = [threading.Thread(target=read, args=(name,)) for name in names]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=20)
    assert results == {name: [{"id": name}] for name in names}
    assert seen == {name: 3 for name in names}


@pytest.mark.parametrize("status", [502, 503, 504])
def test_bare_gateway_error_is_retryable_but_not_retried(status: int) -> None:
    handler, calls = _queue(httpx.Response(status, text="<html>"))
    with pytest.raises(PredictefyError) as raised:
        make_client(handler).exchange("venue-a").fetch_trades("o-1")
    assert (raised.value.status, raised.value.retryable) == (status, True)
    assert len(calls) == 1


# ---------------------------------------------------------------------------
# The async client retries exactly as the sync client does
# ---------------------------------------------------------------------------


def _async_request(
    *items: Union[httpx.Response, Exception], method: str = "GET"
) -> tuple[Union[dict[str, Any], PredictefyError], int, list[int]]:
    """Send one async request; return its reply or error, the requests sent and the waits."""
    handler, calls = _queue(*items)
    slept: list[int] = []

    async def sleep(ms: int) -> None:
        slept.append(ms)

    async def main() -> Union[dict[str, Any], PredictefyError]:
        async with AsyncPredictefyClient(
            api_key="testkey",
            base_url="https://api.test",
            transport=httpx.MockTransport(handler),
            sleep=sleep,
        ) as client:
            try:
                return await client._http.request(method, "/v1/x")
            except PredictefyError as error:
                return error

    return asyncio.run(main()), len(calls), slept


@pytest.mark.parametrize(
    "failure",
    [
        httpx.ConnectError("refused"),
        httpx.ReadError("reset"),
        httpx.RemoteProtocolError("server disconnected"),
    ],
    ids=lambda failure: type(failure).__name__,
)
def test_async_dropped_connection_is_retried_twice_then_reported(failure: Exception) -> None:
    result, sent, slept = _async_request(failure, failure, failure)
    assert isinstance(result, NetworkError)
    assert (result.code, result.retryable) == ("NETWORK_ERROR", True)
    assert (sent, slept) == (3, [250, 750])


def test_async_get_succeeds_after_two_dropped_connections() -> None:
    drop = httpx.ReadError("reset")
    result, sent, slept = _async_request(drop, drop, ok([{"id": "t1"}]))
    assert isinstance(result, dict) and result["data"] == [{"id": "t1"}]
    assert (sent, slept) == (3, [250, 750])


def test_async_429_retry_is_separate_from_the_dropped_connection_retries() -> None:
    drop = httpx.ReadError("reset")
    limited = err(429, "RATE_LIMITED", retryable=True, headers={"retry-after": "1"})
    result, sent, slept = _async_request(drop, limited, drop, drop, ok([]))
    assert isinstance(result, dict) and result["data"] == []
    assert (sent, slept) == (5, [250, 1000, 250, 750])


class _AsyncDropsMidBody(httpx.AsyncByteStream):
    async def __aiter__(self) -> Any:
        yield b'{"success":true,'
        raise httpx.ReadError("reset mid-body")


@pytest.mark.parametrize(
    ("method", "item", "code"),
    [
        pytest.param("POST", httpx.ReadError("reset"), "NETWORK_ERROR", id="post-read-error"),
        pytest.param("POST", httpx.ConnectError("refused"), "NETWORK_ERROR", id="post-connect-error"),
        pytest.param("GET", httpx.ReadTimeout("slow"), "REQUEST_TIMEOUT", id="read-timeout"),
        pytest.param("GET", httpx.ConnectTimeout("slow"), "REQUEST_TIMEOUT", id="connect-timeout"),
        pytest.param(
            "GET", httpx.Response(200, stream=_AsyncDropsMidBody()), "NETWORK_ERROR", id="mid-body-drop"
        ),
        pytest.param(
            "GET", httpx.Response(429, stream=_AsyncDropsMidBody()), "NETWORK_ERROR", id="mid-429-drop"
        ),
    ],
)
def test_async_failure_that_is_not_a_dropped_get_is_not_retried(
    method: str, item: Union[httpx.Response, Exception], code: str
) -> None:
    result, sent, slept = _async_request(item, method=method)
    assert isinstance(result, NetworkError)
    assert result.code == code
    assert (sent, slept) == (1, [])


@pytest.mark.parametrize("status", [502, 503, 504])
def test_async_gateway_error_without_json_is_retryable_but_not_retried(status: int) -> None:
    result, sent, slept = _async_request(httpx.Response(status, text="<html>"))
    assert isinstance(result, PredictefyError)
    assert (result.status, result.retryable) == (status, True)
    assert (sent, slept) == (1, [])


# ---------------------------------------------------------------------------
# fetchOHLCV and fetchTrades query, header, timezone, retry, and boundary parity
# ---------------------------------------------------------------------------


def _candles_24() -> list[dict[str, Any]]:
    start_ms = int(datetime(2026, 12, 27, 2, 0, 0, tzinfo=timezone.utc).timestamp() * 1000)
    return [
        {
            "timestamp": start_ms + idx * 3_600_000,
            "open": 0.4,
            "high": 0.55,
            "low": 0.35,
            "close": 0.5,
            "volume": None if idx == 0 else idx * 10,
            "source": "official",
            "sourceType": "true-candle",
            "quality": "ok",
            "isTrueCandle": True,
        }
        for idx in range(24)
    ]


def test_fetch_ohlcv_sends_exact_url_neutral_headers_and_preserves_24_candles() -> None:
    candles = _candles_24()
    handler, calls = _queue(
        ok(
            candles,
            meta={
                "provenance": "predictefy-store",
                "asOf": "2026-12-28T01:00:00.000Z",
            },
        )
    )
    client = make_client(
        handler,
        api_key="pk_parity_test_key",
        base_url="https://reads.parity.test",
    )
    result = client.exchange("venue-a").fetch_ohlcv(
        {
            "outcomeId": "o-24",
            "marketId": "venue-a:m/24",
            "resolution": "1h",
            "start": "2026-12-27T02:00:00Z",
            "end": "2026-12-28T02:00:00Z",
            "limit": 24,
        }
    )

    assert len(calls) == 1
    assert str(calls[0].url) == (
        "https://reads.parity.test/api/venue-a/fetchOHLCV"
        "?outcomeId=o-24&marketId=venue-a%3Am%2F24&resolution=1h"
        "&start=2026-12-27T02%3A00%3A00Z&end=2026-12-28T02%3A00%3A00Z&limit=24"
    )
    assert calls[0].headers.get("accept") == "application/json"
    assert calls[0].headers.get("authorization") == "Bearer pk_parity_test_key"
    assert calls[0].headers.get("cache-control") is None
    assert calls[0].headers.get("if-none-match") is None

    assert len(result["data"]) == 24
    assert result["data"][0]["timestamp"] == candles[0]["timestamp"]
    assert result["data"][23]["timestamp"] == candles[23]["timestamp"]
    assert result["meta"] == {
        "provenance": "predictefy-store",
        "asOf": "2026-12-28T01:00:00.000Z",
    }


def test_fetch_ohlcv_retry_and_503_504_parity() -> None:
    candles = _candles_24()
    slept: list[int] = []
    drop = httpx.ReadError("reset")
    limited = err(429, "RATE_LIMITED", retryable=True, headers={"retry-after": "1"})
    handler, calls = _queue(
        drop,
        limited,
        drop,
        drop,
        ok(candles, meta={"provenance": "predictefy-store"}),
    )
    result = (
        make_client(handler, sleep=slept.append)
        .exchange("venue-a")
        .fetch_ohlcv(
            {
                "outcomeId": "o-24",
                "resolution": "1h",
                "start": "2026-12-27T02:00:00Z",
                "limit": 24,
            }
        )
    )
    assert len(result["data"]) == 24
    assert len(calls) == 5
    assert slept == [250, 1000, 250, 750]

    for status in (503, 504):
        err_handler, err_calls = _queue(
            err(status, "HISTORY_UNAVAILABLE", "temporarily unavailable", retryable=True),
            err(status, "HISTORY_UNAVAILABLE", "disabled", retryable=False),
        )
        ex = make_client(err_handler).exchange("venue-a")
        with pytest.raises(PredictefyError) as retryable_exc:
            ex.fetch_ohlcv({"outcomeId": "o-24", "resolution": "1h", "limit": 24})
        assert (retryable_exc.value.status, retryable_exc.value.retryable) == (status, True)
        with pytest.raises(PredictefyError) as permanent_exc:
            ex.fetch_ohlcv({"outcomeId": "o-24", "resolution": "1h", "limit": 24})
        assert (permanent_exc.value.status, permanent_exc.value.retryable) == (status, False)
        assert len(err_calls) == 2


def test_fetch_ohlcv_and_fetch_trades_have_zero_local_timezone_drift(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    handler, calls = _queue(ok([]), ok([]))
    start_est = datetime(2026, 12, 26, 21, 0, 0, tzinfo=timezone(timedelta(hours=-5)))
    end_jst = datetime(2026, 12, 28, 11, 0, 0, tzinfo=timezone(timedelta(hours=9)))

    monkeypatch.setenv("TZ", "Asia/Tokyo")
    time_mod.tzset()
    try:
        ex = make_client(handler, base_url="https://reads.parity.test").exchange("venue-a")
        ex.fetch_ohlcv(
            {
                "outcomeId": "o-tz",
                "resolution": "1h",
                "start": start_est,
                "end": end_jst,
                "limit": 24,
            }
        )
        ex.fetch_trades(
            {
                "outcomeId": "o-tz",
                "start": start_est,
                "end": end_jst,
                "limit": 24,
            }
        )
    finally:
        monkeypatch.undo()
        time_mod.tzset()

    assert calls[0].url.params["start"] == "2026-12-27T02:00:00.000Z"
    assert calls[0].url.params["end"] == "2026-12-28T02:00:00.000Z"
    assert calls[1].url.params["start"] == "2026-12-27T02:00:00.000Z"
    assert calls[1].url.params["end"] == "2026-12-28T02:00:00.000Z"


def test_read_methods_reject_naive_datetimes_and_non_finite_bounds_before_network() -> None:
    handler, calls = _queue(ok([]))
    ex = make_client(handler).exchange("venue-a")
    naive = datetime(2026, 12, 27, 2, 0, 0)

    with pytest.raises(ValueError, match="timezone-aware"):
        ex.fetch_ohlcv({"outcomeId": "o-24", "resolution": "1h", "start": naive})
    with pytest.raises(ValueError, match="timezone-aware"):
        ex.fetch_ohlcv({"outcomeId": "o-24", "resolution": "1h", "end": naive})
    with pytest.raises(ValueError, match="timezone-aware"):
        ex.fetch_trades({"outcomeId": "o-24", "start": naive})
    with pytest.raises(ValueError, match="timezone-aware"):
        ex.fetch_trades({"outcomeId": "o-24", "end": naive})
    with pytest.raises(ValueError, match="timezone-aware"):
        ex.fetch_order_book({"outcomeId": "o-24", "at": naive})
    with pytest.raises(ValueError, match="timezone-aware"):
        ex.fetch_markets({"closeAfter": naive})

    for bad_num in (
        float("nan"),
        float("inf"),
        float("-inf"),
        Decimal("NaN"),
        Decimal("Infinity"),
        Decimal("sNaN"),
    ):
        for params in (
            {"outcomeId": "o-24", "resolution": "1h", "start": bad_num},
            {"outcomeId": "o-24", "resolution": "1h", "end": bad_num},
            {"outcomeId": "o-24", "resolution": "1h", "limit": bad_num},
        ):
            with pytest.raises(ValidationError) as excinfo:
                ex.fetch_ohlcv(params)
            assert excinfo.value.code == "INVALID_QUERY_PARAM"
            assert excinfo.value.status == 400
            assert excinfo.value.retryable is False
        with pytest.raises(ValidationError) as trade_exc:
            ex.fetch_trades({"outcomeId": "o-24", "start": bad_num})
        assert trade_exc.value.code == "INVALID_QUERY_PARAM"

    assert calls == []
