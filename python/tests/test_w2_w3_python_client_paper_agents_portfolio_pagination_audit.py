"""W2/W3/W4 audit regressions for Python SDK client, async client, paper, agents, portfolio, and pagination.

Covers verifiable post-#7519 defects across:
- Per-request secret redaction in x-request-id (sync, async, streamed) and non-finite JSON body keys
- base_url validation without credential leakage in sync/async HTTP clients
- Concurrent Predictefy.exec lazy pool initialization (no unclosed HTTP session leak)
- Sports avg_weights non-finite / negative / bool / delimiter-injection validation
- Paper trading, qualification, and execution-price input bounds (NaN/Inf/negative/zero/bool)
- Pagination loop guards and malformed envelope handling (iterate_markets, serve_conditional, fetch_usage, missing data)
- Agents fork_strategy org_id validation (sync + async)
- Backtest Portfolio and Backtest._place NaN/Inf/negative/bool/overflow bounds
"""

from __future__ import annotations

import asyncio
import math
import threading
from decimal import Decimal
from typing import Any

import httpx
import pytest

from helpers import err, make_client, ok
from predictefy import (
    AsyncPredictefyClient,
    NetworkError,
    Predictefy,
    PredictefyError,
    ServerError,
    ValidationError,
)
from predictefy import _http as http_mod
from predictefy import client as client_mod
from predictefy._http import HttpClient
from predictefy.async_client import AsyncHttpClient
from predictefy.backtest import Backtest, Portfolio, Strategy, TobEvent


# ---------------------------------------------------------------------------
# 1. Secret redaction in x-request-id, non-finite body keys, and base_url validation
# ---------------------------------------------------------------------------


def test_sync_http_redacts_per_request_sensitive_headers_in_x_request_id() -> None:
    per_req_secret = "per_req_secret_token_98765"

    def handler(req: httpx.Request) -> httpx.Response:
        if req.url.path == "/v1/err":
            return httpx.Response(
                502,
                text="bad gateway",
                headers={"x-request-id": f"trace-{per_req_secret}"},
            )
        return httpx.Response(
            200,
            text="not-json",
            headers={"x-request-id": f"bad-{per_req_secret}"},
        )

    http = HttpClient(base_url="https://api.test", transport=httpx.MockTransport(handler))
    try:
        with pytest.raises(ServerError) as err_exc:
            http.request("GET", "/v1/err", headers={"x-api-key": per_req_secret})
        assert err_exc.value.request_id is not None
        assert per_req_secret not in err_exc.value.request_id
        assert "[redacted]" in err_exc.value.request_id

        with pytest.raises(NetworkError) as bad_exc:
            http.request("GET", "/v1/bad", headers={"authorization": f"Bearer {per_req_secret}"})
        assert bad_exc.value.request_id is not None
        assert per_req_secret not in bad_exc.value.request_id
        assert "[redacted]" in bad_exc.value.request_id
    finally:
        http.close()


def test_stream_lines_redacts_per_request_sensitive_headers_in_x_request_id(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    per_req_secret = "stream_header_secret_44321"
    monkeypatch.setattr(http_mod, "_MAX_STREAM_LINE_BYTES", 8)

    def handler(_req: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            text="0123456789abcdef\n",
            headers={"x-request-id": f"line-{per_req_secret}"},
        )

    http = HttpClient(base_url="https://api.test", transport=httpx.MockTransport(handler))
    try:
        with pytest.raises(NetworkError) as exc:
            list(http.stream_lines("GET", "/v1/stream", headers={"x-api-key": per_req_secret}))
        assert exc.value.code == "RESPONSE_TOO_LARGE"
        assert exc.value.request_id is not None
        assert per_req_secret not in exc.value.request_id
        assert "[redacted]" in exc.value.request_id
    finally:
        http.close()


def test_async_http_redacts_per_request_sensitive_headers_in_x_request_id(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    per_req_secret = "async_header_secret_55123"
    monkeypatch.setattr(http_mod, "_MAX_RESPONSE_BYTES", 8)
    monkeypatch.setattr("predictefy.async_client._MAX_RESPONSE_BYTES", 8)

    async def scenario() -> None:
        def handler(req: httpx.Request) -> httpx.Response:
            if req.url.path == "/v1/big":
                return httpx.Response(
                    200,
                    content=b"0123456789abcdef",
                    headers={"x-request-id": f"big-{per_req_secret}"},
                )
            return httpx.Response(
                502,
                text="gateway fail",
                headers={"x-request-id": f"err-{per_req_secret}"},
            )

        http = AsyncHttpClient(base_url="https://api.test", transport=httpx.MockTransport(handler))
        try:
            with pytest.raises(NetworkError) as big_exc:
                await http.request("GET", "/v1/big", headers={"x-api-key": per_req_secret})
            assert big_exc.value.code == "RESPONSE_TOO_LARGE"
            assert big_exc.value.request_id is not None
            assert per_req_secret not in big_exc.value.request_id
            assert "[redacted]" in big_exc.value.request_id

            with pytest.raises(ServerError) as err_exc:
                await http.request("GET", "/v1/err", headers={"poly_passphrase": per_req_secret})
            assert err_exc.value.request_id is not None
            assert per_req_secret not in err_exc.value.request_id
            assert "[redacted]" in err_exc.value.request_id
        finally:
            await http.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("bad_key", [float("nan"), float("inf"), float("-inf"), Decimal("NaN")])
def test_http_clients_reject_non_finite_dict_keys_in_body(bad_key: Any) -> None:
    calls = 0

    def handler(_req: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return ok({})

    sync_http = HttpClient(base_url="https://api.test", transport=httpx.MockTransport(handler))
    try:
        with pytest.raises(ValidationError) as sync_exc:
            sync_http.request("POST", "/v1/x", body={bad_key: 1})
        assert sync_exc.value.code == "INVALID_BODY_PARAM"
    finally:
        sync_http.close()

    async def run_async() -> None:
        async_http = AsyncHttpClient(
            base_url="https://api.test", transport=httpx.MockTransport(handler)
        )
        try:
            with pytest.raises(ValidationError) as async_exc:
                await async_http.request("POST", "/v1/x", body={"nested": {bad_key: 1}})
            assert async_exc.value.code == "INVALID_BODY_PARAM"
        finally:
            await async_http.close()

    asyncio.run(run_async())
    assert calls == 0


@pytest.mark.parametrize(
    "bad_url",
    [
        "",
        "   ",
        None,
        123,
        "ftp://user:secret_pass_999@api.test",
        "file:///etc/passwd",
        "https://user:secret_pass_999@api.test\r\nX-Injected: 1",
        "https://api.test\x00/v1",
        "https://user:secret_pass_999@api.test:99999",
        "https://api.test:0",
        "https:///no-host",
    ],
)
def test_sync_and_async_http_clients_reject_invalid_base_url_without_leaking_credentials(
    bad_url: Any,
) -> None:
    with pytest.raises(ValidationError) as sync_exc:
        HttpClient(base_url=bad_url)  # type: ignore[arg-type]
    assert sync_exc.value.code == "INVALID_BASE_URL"
    assert "secret_pass_999" not in str(sync_exc.value)

    with pytest.raises(ValidationError) as async_exc:
        AsyncHttpClient(base_url=bad_url)  # type: ignore[arg-type]
    assert async_exc.value.code == "INVALID_BASE_URL"
    assert "secret_pass_999" not in str(async_exc.value)


# ---------------------------------------------------------------------------
# 2. Concurrent Predictefy.exec lazy initialization (no unclosed HttpClient leak)
# ---------------------------------------------------------------------------


def test_predictefy_exec_concurrent_init_creates_single_http_pool(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    real_http_client = client_mod.HttpClient
    created: list[HttpClient] = []
    init_barrier = threading.Barrier(4, timeout=5)

    def tracking_http_client(*args: Any, **kwargs: Any) -> HttpClient:
        if kwargs.get("base_url") == "https://exec.test":
            # Force overlap if exec init is not serialized by a lock.
            try:
                init_barrier.wait(timeout=0.05)
            except threading.BrokenBarrierError:
                pass
            inst = real_http_client(*args, **kwargs)
            created.append(inst)
            return inst
        return real_http_client(*args, **kwargs)

    monkeypatch.setattr(client_mod, "HttpClient", tracking_http_client)
    client = Predictefy(
        api_key="pk_exec_race",
        base_url="https://api.test",
        exec_base_url="https://exec.test",
        transport=httpx.MockTransport(lambda _req: ok([])),
    )

    start_barrier = threading.Barrier(4, timeout=5)
    exec_clients: list[Any] = []
    errors: list[BaseException] = []

    def worker() -> None:
        try:
            start_barrier.wait()
            exec_clients.append(client.exec)
        except BaseException as exc:  # pragma: no cover
            errors.append(exc)

    threads = [threading.Thread(target=worker) for _ in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=10)

    client.close()
    assert errors == []
    assert len(created) == 1
    assert len({id(c) for c in exec_clients}) == 1
    assert created[0]._client.is_closed is True


# ---------------------------------------------------------------------------
# 3. Sports avg_weights validation (NaN/Inf/negative/bool/injection)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "bad_weights",
    [
        {"polymarket": float("nan")},
        {"polymarket": float("inf")},
        {"polymarket": float("-inf")},
        {"polymarket": -1},
        {"polymarket": 11},
        {"polymarket": 1.5},
        {"polymarket": True},
        {"polymarket": False},
        {"polymarket:2,kalshi": 1},
        {"polymarket,kalshi": 1},
        {" polymarket ": 1},
        {"": 1},
        {"poly\nmarket": 1},
        "polymarket:2",
    ],
)
def test_sports_avg_weights_rejects_non_finite_negative_bool_and_injection(
    bad_weights: Any,
) -> None:
    calls = 0

    def handler(_req: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return ok([])

    client = make_client(handler)
    with pytest.raises(ValidationError) as screen_exc:
        client.fetch_sports_screen(avg_weights=bad_weights)
    assert screen_exc.value.status == 400
    assert screen_exc.value.code == "VALIDATION_ERROR"

    with pytest.raises(ValidationError) as cmp_exc:
        client.compare_fixture_prices("fx-1", avg_weights=bad_weights)
    assert cmp_exc.value.status == 400
    assert cmp_exc.value.code == "VALIDATION_ERROR"
    assert calls == 0


# ---------------------------------------------------------------------------
# 4. Paper trading, qualification, and execution-price input bounds
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "bad_price",
    [float("nan"), float("inf"), float("-inf"), -0.5, 0, 0.0, 1.01, True, False, "0.5", None],
)
def test_place_paper_order_rejects_invalid_price_before_network(bad_price: Any) -> None:
    calls = 0

    def handler(_req: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return ok({})

    client = make_client(handler)
    with pytest.raises(ValidationError) as exc:
        client.paper.place("kalshi", "M", "O", "buy", bad_price, 10, idempotency_key="ik-1")
    assert exc.value.status == 400
    assert exc.value.code == "VALIDATION_ERROR"
    assert calls == 0


@pytest.mark.parametrize(
    "bad_size",
    [float("nan"), float("inf"), float("-inf"), -10, 0, 0.0, True, False, "10", None],
)
def test_place_paper_order_and_exec_price_and_qualify_reject_invalid_size(bad_size: Any) -> None:
    calls = 0

    def handler(_req: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return ok({})

    client = make_client(handler)
    with pytest.raises(ValidationError):
        client.paper.place("kalshi", "M", "O", "buy", 0.5, bad_size, idempotency_key="ik-1")
    with pytest.raises(ValidationError):
        client.qualify_discrepancy({"clusterId": "c1", "size": bad_size})
    with pytest.raises(ValidationError):
        client.polymarket.get_execution_price({"bids": [], "asks": []}, "buy", bad_size)
    with pytest.raises(ValidationError):
        client.polymarket.get_execution_price_detailed({"bids": [], "asks": []}, "sell", bad_size)
    assert calls == 0


@pytest.mark.parametrize("bad_side", ["BUY", "short", "", None, 1])
def test_place_paper_order_rejects_invalid_side_and_blank_ids(bad_side: Any) -> None:
    calls = 0

    def handler(_req: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return ok({})

    client = make_client(handler)
    with pytest.raises(ValidationError):
        client.paper.place("kalshi", "M", "O", bad_side, 0.5, 10, idempotency_key="ik-1")
    for field_args in (
        ("", "M", "O"),
        ("  ", "M", "O"),
        ("kalshi", "", "O"),
        ("kalshi", "M", "   "),
        ("kalshi", "M\x001", "O"),
    ):
        with pytest.raises(ValidationError):
            client.paper.place(*field_args, "buy", 0.5, 10, idempotency_key="ik-1")
    assert calls == 0


@pytest.mark.parametrize(
    "bad_cash",
    [float("nan"), float("inf"), float("-inf"), -100, 0, 0.0, True, False, "100"],
)
def test_reset_paper_account_rejects_invalid_initial_cash_before_network(bad_cash: Any) -> None:
    calls = 0

    def handler(_req: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return ok({})

    client = make_client(handler)
    with pytest.raises(ValidationError) as exc:
        client.paper.reset(bad_cash)
    assert exc.value.status == 400
    assert exc.value.code == "VALIDATION_ERROR"
    assert calls == 0


# ---------------------------------------------------------------------------
# 5. Pagination loop guards and malformed payload handling
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("bad_cursor", ["", "   ", " c1", "c1 "])
def test_iterate_markets_rejects_blank_or_padded_next_cursor_without_refetch(
    bad_cursor: str,
) -> None:
    calls = 0

    def handler(_req: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return ok([{"marketId": f"m-{calls}"}], nextCursor=bad_cursor)

    client = make_client(handler)
    with pytest.raises(NetworkError) as exc:
        list(client.polymarket.iterate_markets())
    assert exc.value.code == "INVALID_RESPONSE"
    assert exc.value.retryable is False
    assert calls == 1


def test_iterate_markets_enforces_max_page_cap(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(client_mod, "_MAX_MARKET_PAGES", 3)
    calls = 0

    def handler(_req: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return ok([{"marketId": f"m-{calls}"}], nextCursor=f"cur-{calls}")

    client = make_client(handler)
    with pytest.raises(NetworkError) as exc:
        list(client.polymarket.iterate_markets())
    assert exc.value.code == "INVALID_RESPONSE"
    assert "page limit" in exc.value.message
    assert calls == 3


@pytest.mark.parametrize(
    "bad_page",
    [
        pytest.param(ok(["not-an-object"]), id="non-mapping-order"),
        pytest.param(ok([{"fireMode": "client"}]), id="missing-id"),
        pytest.param(ok([{"fireMode": "client", "id": ""}]), id="blank-id"),
        pytest.param(ok([{"fireMode": "client", "id": ["bad"]}]), id="unhashable-id"),
        pytest.param(
            ok([{"fireMode": "client", "id": "ok-1"}], meta={"nextCursor": ""}),
            id="blank-cursor",
        ),
        pytest.param(
            ok([{"fireMode": "client", "id": "ok-1"}], meta={"nextCursor": " padded "}),
            id="padded-cursor",
        ),
    ],
)
def test_serve_conditional_reports_malformed_row_or_cursor_to_on_error_instead_of_crashing(
    bad_page: httpx.Response,
) -> None:
    stop = threading.Event()
    errors: list[BaseException] = []
    calls = 0

    def handler(_req: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        if calls >= 2:
            stop.set()
            return ok([])
        return bad_page

    def on_error(exc: BaseException) -> None:
        errors.append(exc)
        stop.set()

    client = make_client(handler, exec_base_url="https://exec.test")
    client.exec.serve_conditional(
        lambda _order: None, poll_s=0.001, stop=stop, on_error=on_error
    )
    assert len(errors) == 1
    assert isinstance(errors[0], NetworkError)
    assert errors[0].code == "INVALID_RESPONSE"
    assert calls == 1


@pytest.mark.parametrize(
    "payload",
    [
        {"success": True},
        {"success": True, "data": None},
        {"success": True, "data": ["secret_leak_check"]},
        {"success": True, "data": {}, "page": ["secret_page_leak"]},
        {"success": True, "data": {}, "page": "bad-page-secret"},
    ],
)
def test_fetch_usage_raises_invalid_response_on_malformed_envelope(
    payload: dict[str, Any],
) -> None:
    client = make_client(lambda _req: httpx.Response(200, json=payload))
    with pytest.raises(NetworkError) as exc:
        client.fetch_usage()
    assert exc.value.code == "INVALID_RESPONSE"
    assert exc.value.retryable is False
    assert "secret_leak_check" not in exc.value.message
    assert "secret_page_leak" not in exc.value.message
    assert "bad-page-secret" not in exc.value.message


def test_missing_data_key_raises_network_error_instead_of_key_error() -> None:
    def handler(_req: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"success": True})

    sync_client = make_client(handler)
    for fn in (
        lambda: sync_client.paper_account(),
        lambda: sync_client.fetch_portfolio("0xabc"),
        lambda: sync_client.polymarket.fetch_market("m-1"),
        lambda: sync_client.agents.get_schema(),
        lambda: sync_client.auth.scopes(),
    ):
        with pytest.raises(NetworkError) as exc:
            fn()
        assert exc.value.code == "INVALID_RESPONSE"
        assert exc.value.retryable is False

    async def run_async() -> None:
        async with AsyncPredictefyClient(
            api_key="testkey",
            base_url="https://api.test",
            transport=httpx.MockTransport(handler),
        ) as async_client:
            with pytest.raises(NetworkError) as exc:
                await async_client.agents.get_schema()
            assert exc.value.code == "INVALID_RESPONSE"
            assert exc.value.retryable is False

    asyncio.run(run_async())


# ---------------------------------------------------------------------------
# 6. Agents fork_strategy org_id validation (sync + async)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("bad_org_id", ["", "   ", "org\x00id", "org\nid", 123, True])
def test_agents_fork_strategy_rejects_invalid_org_id_sync_and_async(bad_org_id: Any) -> None:
    calls = 0

    def handler(_req: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return ok({})

    sync_client = make_client(handler)
    with pytest.raises(ValidationError) as sync_exc:
        sync_client.agents.fork_strategy(
            "strat-1", idempotency_key="ik-1", org_id=bad_org_id
        )
    assert sync_exc.value.code == "INVALID_ID"

    async def run_async() -> None:
        async with AsyncPredictefyClient(
            api_key="testkey",
            base_url="https://api.test",
            transport=httpx.MockTransport(handler),
        ) as async_client:
            with pytest.raises(ValidationError) as async_exc:
                await async_client.agents.fork_strategy(
                    "strat-1", idempotency_key="ik-1", org_id=bad_org_id
                )
            assert async_exc.value.code == "INVALID_ID"

    asyncio.run(run_async())
    assert calls == 0


# ---------------------------------------------------------------------------
# 7. Backtest Portfolio & Backtest._place NaN/Inf/negative/bool/overflow bounds
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "bad_cash",
    [float("nan"), float("inf"), float("-inf"), -1.0, True, False, "100"],
)
def test_portfolio_rejects_invalid_initial_cash(bad_cash: Any) -> None:
    with pytest.raises(ValueError):
        Portfolio(initial_cash=bad_cash)


def test_portfolio_can_reserve_rejects_negative_non_finite_bool_and_unknown_side() -> None:
    p = Portfolio(initial_cash=100.0)
    assert p.can_reserve("buy", -1.0, 10.0) is False
    assert p.can_reserve("buy", 0.5, -10.0) is False
    assert p.can_reserve("buy", 0.5, 0.0) is False
    assert p.can_reserve("buy", 0.5, 10.0, fee=-50.0) is False
    assert p.can_reserve("buy", float("nan"), 10.0) is False
    assert p.can_reserve("buy", float("inf"), 10.0) is False
    assert p.can_reserve("buy", True, 10.0) is False  # type: ignore[arg-type]
    assert p.can_reserve("sell", 0.5, -10.0) is False
    assert p.can_reserve("sell", 0.5, 10.0, fee=float("nan")) is False
    assert p.can_reserve("short", 0.5, 1.0) is False  # type: ignore[arg-type]


def test_portfolio_mutators_reject_nan_inf_negative_and_bool_without_corrupting_state() -> None:
    p = Portfolio(initial_cash=100.0)

    for bad in (float("nan"), float("inf"), float("-inf"), -1.0, True):
        with pytest.raises(ValueError):
            p.reserve("buy", bad, 1.0)
        with pytest.raises(ValueError):
            p.reserve("buy", 0.5, bad)
        with pytest.raises(ValueError):
            p.reserve("buy", 0.5, 1.0, fee=bad)
        with pytest.raises(ValueError):
            p.release("buy", 0.5, bad)
        with pytest.raises(ValueError):
            p.apply_fill(1000, "buy", bad, 1.0, 0.0)
        with pytest.raises(ValueError):
            p.apply_fill(1000, "buy", 0.5, bad, 0.0)
        with pytest.raises(ValueError):
            p.apply_fill(1000, "buy", 0.5, 1.0, bad)
        with pytest.raises(ValueError):
            p.charge_fee(bad)
        with pytest.raises(ValueError):
            p.mark_price(bad)

    assert p.cash == 100.0
    assert p.reserved_cash == 0.0
    assert p.reserved_shares == 0.0
    assert p.position == 0.0
    assert p.fees_paid == 0.0
    assert p.mark is None
    assert math.isfinite(p.equity())


def test_backtest_place_rejects_bool_str_and_huge_int_without_crashing() -> None:
    class AdversarialStrategy(Strategy):
        def on_event(self, ev: Any, ctx: Any) -> None:
            if ev.ts == 1_000:
                ctx.buy(True, 0.5)  # type: ignore[arg-type]
                ctx.buy(1, True)  # type: ignore[arg-type]
                ctx.buy("10", 0.5)  # type: ignore[arg-type]
                ctx.buy(10**400, 0.5)
                ctx.buy(1, "0.5")  # type: ignore[arg-type]
                ctx.buy(1, 10**400)

    feed = [
        TobEvent(1_000, 0.4, 0.5, 10, 10, mid=0.45, last=None, mechanism=None),
        TobEvent(2_000, 0.4, 0.5, 10, 10, mid=0.45, last=None, mechanism=None),
    ]
    result = Backtest(feed, AdversarialStrategy(), venue="sxbet", initial_cash=100.0).run()
    assert len(result.orders) == 6
    assert all(o.status == "rejected" and o.reject_reason == "invalid_order" for o in result.orders)
    assert result.fills == ()
    assert result.portfolio.cash == 100.0
