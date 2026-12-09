"""Each error class maps from its HTTP status / error code."""

from __future__ import annotations

import traceback

import httpx
import pytest

from helpers import err, make_client
from predictefy import (
    AuthenticationError,
    FeatureDisabledError,
    InsufficientCreditsError,
    NetworkError,
    NotFoundError,
    NotSupportedError,
    PredictefyError,
    RateLimitError,
    ScopeError,
    ServerError,
    ValidationError,
)
from predictefy.errors import sanitize_error_detail


@pytest.mark.parametrize(
    "status,code,expected",
    [
        (400, "VALIDATION_ERROR", ValidationError),
        (401, "UNAUTHORIZED", AuthenticationError),
        (402, "INSUFFICIENT_CREDITS", InsufficientCreditsError),
        (403, "FORBIDDEN", ScopeError),
        (404, "MARKET_NOT_FOUND", NotFoundError),
        (429, "RATE_LIMITED", RateLimitError),
        # NOT_SUPPORTED maps by code (any status) AND by bare 501 status (TS parity).
        (400, "NOT_SUPPORTED", NotSupportedError),
        (501, "NOT_IMPLEMENTED", NotSupportedError),
        (500, "INTERNAL", ServerError),
        (502, "BAD_GATEWAY", ServerError),
        (503, "PLATFORM_UNAVAILABLE", ServerError),
        (503, "ARBITRAGE_UNAVAILABLE", FeatureDisabledError),
        (503, "FEEDS_UNAVAILABLE", FeatureDisabledError),
        (503, "MATCHES_UNAVAILABLE", FeatureDisabledError),
    ],
)
def test_status_maps_to_error_class(status: int, code: str, expected: type) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        # retry disabled so a 429 surfaces immediately as RateLimitError.
        return err(status, code, message="nope")

    client = make_client(handler, retry_on_429=False)
    with pytest.raises(expected) as excinfo:
        client.polymarket.fetch_markets()
    exc = excinfo.value
    assert isinstance(exc, PredictefyError)
    assert exc.status == status
    assert exc.code == code
    assert exc.message == "nope"  # server message preserved verbatim


def test_feature_disabled_is_a_server_error_subclass() -> None:
    # `except ServerError` must still catch a dark-feature 503.
    assert issubclass(FeatureDisabledError, ServerError)

    def handler(request: httpx.Request) -> httpx.Response:
        return err(503, "ARBITRAGE_UNAVAILABLE")

    with pytest.raises(ServerError):
        make_client(handler).polymarket.fetch_markets()


# 2026-11-21 (AW226 task 6): a same-cursor retry uses the existing error class.
def test_fetch_arbitrage_uses_standard_feature_disabled_error() -> None:
    message = "arbitrage surface changed again while preparing this page; retry the same request in a few seconds"

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.params["cursor"] == "next"
        return err(503, "ARBITRAGE_UNAVAILABLE", message, retryable=True)

    with pytest.raises(FeatureDisabledError) as excinfo:
        make_client(handler).router.fetch_arbitrage({"cursor": "next"})

    assert excinfo.value.status == 503
    assert excinfo.value.code == "ARBITRAGE_UNAVAILABLE"
    assert excinfo.value.message == message
    assert excinfo.value.retryable is True


@pytest.mark.parametrize("status,expected", [(500, ServerError), (400, ValidationError)])
def test_feature_disabled_requires_503_status(status: int, expected: type) -> None:
    # A dark-feature CODE with a non-503 status must map by STATUS to the generic
    # class — FeatureDisabledError is gated on 503 AND the code.
    def handler(request: httpx.Request) -> httpx.Response:
        return err(status, "ARBITRAGE_UNAVAILABLE")

    with pytest.raises(expected) as excinfo:
        make_client(handler).polymarket.fetch_markets()
    assert type(excinfo.value) is expected  # exactly the generic class, never FeatureDisabled
    assert not isinstance(excinfo.value, FeatureDisabledError)


def test_insufficient_credits_carries_top_up_hint() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return err(402, "INSUFFICIENT_CREDITS")

    with pytest.raises(InsufficientCreditsError) as excinfo:
        make_client(handler).polymarket.fetch_markets()
    assert "checkout" in excinfo.value.top_up_hint


def test_transport_failure_becomes_network_error_and_redacts_key() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("boom for pk_secret", request=request)

    client = make_client(handler, api_key="pk_secret")
    with pytest.raises(NetworkError) as excinfo:
        client.polymarket.fetch_markets()
    assert excinfo.value.status == 0
    assert "pk_secret" not in excinfo.value.message
    assert "[redacted]" in excinfo.value.message


def test_unknown_status_stays_base_error() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return err(418, "IM_A_TEAPOT")

    with pytest.raises(PredictefyError) as excinfo:
        make_client(handler).polymarket.fetch_markets()
    # Not one of the specialized subclasses.
    assert type(excinfo.value) is PredictefyError
    assert excinfo.value.code == "IM_A_TEAPOT"


@pytest.mark.parametrize(
    "status,code,method_name,expected",
    [
        (404, "VENUE_NOT_AVAILABLE", "fetch_capabilities", NotFoundError),
        (401, "UNAUTHORIZED", "fetch_balances", AuthenticationError),
        (400, "ACCOUNTS_UNSUPPORTED", "fetch_positions", NotSupportedError),
    ],
)
def test_account_errors_use_standard_error_classes(
    status: int, code: str, method_name: str, expected: type
) -> None:
    client = make_client(lambda request: err(status, code), retry_on_429=False)
    method = getattr(client.account, method_name)
    args = ("unknown",) if method_name == "fetch_capabilities" else ("polymarket", "acct-1")

    with pytest.raises(expected) as excinfo:
        method(*args)

    assert excinfo.value.status == status
    assert excinfo.value.code == code


def test_every_error_field_is_redacted_not_just_the_message() -> None:
    """A key can echo back in code/requestId/exchange too — redact the WHOLE envelope."""

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            400,
            json={
                "success": False,
                "error": {
                    "code": "BAD_pk_secret",
                    "message": "key pk_secret is invalid",
                    "requestId": "req-pk_secret",
                    "exchange": "venue-pk_secret",
                },
            },
        )

    with pytest.raises(ValidationError) as excinfo:
        make_client(handler, api_key="pk_secret").polymarket.fetch_markets()
    exc = excinfo.value
    # `code` is the class discriminant, so a key inside it is DROPPED, never rewritten:
    # "[redacted]_NOT_FOUND" would be a machine code the platform never emitted.
    assert exc.code == "HTTP_400"
    assert exc.exchange is not None
    for field in (exc.message, exc.exchange):
        assert "pk_secret" not in field
        assert "[redacted]" in field


def test_non_string_code_and_exchange_are_dropped() -> None:
    """A malformed envelope must not turn a number into a code/venue — fall back cleanly."""

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            400,
            json={
                "success": False,
                "error": {"code": 42, "message": "nope", "exchange": 7, "retryable": "yes"},
            },
        )

    with pytest.raises(ValidationError) as excinfo:
        make_client(handler).polymarket.fetch_markets()
    assert excinfo.value.code == "HTTP_400"  # non-str code omitted → status fallback
    assert excinfo.value.exchange is None
    assert excinfo.value.retryable is False  # non-bool flag ignored; 400 is not retryable
    assert excinfo.value.message == "nope"


@pytest.mark.parametrize(
    "error_body,expected",
    [
        ({"code": "RATE_LIMITED", "message": "slow down", "retryable": True}, True),
        # The server's explicit False is authoritative — the status must not override it.
        ({"code": "RATE_LIMITED", "message": "slow down", "retryable": False}, False),
        # No flag at all → today's status fallback (429 → retryable) still applies.
        ({"code": "RATE_LIMITED", "message": "slow down"}, True),
    ],
)
def test_429_keeps_the_declared_retryable_flag(
    error_body: dict[str, object], expected: bool
) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(429, json={"success": False, "error": error_body})

    client = make_client(handler, retry_on_429=False)
    with pytest.raises(RateLimitError) as excinfo:
        client.polymarket.fetch_markets()
    assert excinfo.value.retryable is expected


def test_sanitize_error_detail_redacts_every_kept_field_and_drops_the_rest() -> None:
    detail = sanitize_error_detail(
        {
            "code": "BAD_pk_secret",
            "message": "key pk_secret",
            "retryable": False,
            "requestId": "req-pk_secret",
            "exchange": "venue-pk_secret",
            "stack": "internal trace pk_secret",  # server internals are never forwarded
        },
        "pk_secret",
        400,
    )
    assert detail == {
        # No "code": it carried the key, so it is dropped rather than rewritten.
        "message": "key [redacted]",
        "retryable": False,
        "requestId": "req-[redacted]",
        "exchange": "venue-[redacted]",
    }


def test_sanitize_error_detail_falls_back_to_the_status_message() -> None:
    assert sanitize_error_detail({}, None, 503) == {"message": "HTTP 503"}


def test_sanitize_error_detail_returns_none_for_a_non_mapping() -> None:
    # No error object (or a string/list where one belongs) → no detail at all.
    assert sanitize_error_detail("nope", "pk_secret", 400) is None
    assert sanitize_error_detail(None, None, 500) is None


@pytest.mark.parametrize(
    "error_body,expected",
    [
        # An explicit server False is authoritative on EVERY mapper branch, not just 429.
        ({"code": "FEEDS_UNAVAILABLE", "message": "dark", "retryable": False}, False),
        ({"code": "HISTORY_UNAVAILABLE", "message": "dark"}, True),  # no flag → 503 fallback
        ({"code": "HISTORY_UNAVAILABLE", "message": "dark", "retryable": True}, True),
    ],
)
def test_feature_disabled_keeps_the_declared_retryable_flag(
    error_body: dict[str, object], expected: bool
) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(503, json={"success": False, "error": error_body})

    with pytest.raises(FeatureDisabledError) as excinfo:
        make_client(handler).polymarket.fetch_markets()
    assert excinfo.value.retryable is expected


def test_a_clean_code_survives_verbatim_alongside_a_live_key() -> None:
    """Dropping a poisoned code must not touch the ordinary case: the class still maps."""
    key = "pk_live_abc123"

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            404,
            json={"success": False, "error": {"code": "MARKET_NOT_FOUND", "message": "gone"}},
        )

    with pytest.raises(NotFoundError) as excinfo:
        make_client(handler, api_key=key).polymarket.fetch_markets()
    assert excinfo.value.code == "MARKET_NOT_FOUND"  # verbatim, not redacted or dropped


def test_a_code_that_is_the_key_is_dropped_from_every_surface() -> None:
    """The worst case: the whole code IS the key. It must not reach any printable surface."""
    key = "pk_live_abc123"

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            400, json={"success": False, "error": {"code": key, "message": f"bad {key}"}}
        )

    with pytest.raises(ValidationError) as excinfo:
        make_client(handler, api_key=key).polymarket.fetch_markets()
    exc = excinfo.value
    assert exc.code == "HTTP_400"  # dropped → the mapper's status fallback
    for surface in (str(exc), repr(exc), str(vars(exc))):
        assert key not in surface


def test_a_transport_failures_traceback_never_carries_the_key() -> None:
    """`.message` is redacted, but chaining the raw httpx error would PRINT it unredacted."""
    key = "pk_secret"

    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError(f"dial failed for {key}", request=request)

    with pytest.raises(NetworkError) as excinfo:
        make_client(handler, api_key=key).polymarket.fetch_markets()
    exc = excinfo.value
    assert "[redacted]" in exc.message
    assert exc.__cause__ is None  # the raw driver error is NOT chained onto the wrapper
    rendered = "".join(traceback.format_exception(type(exc), exc, exc.__traceback__))
    assert key not in rendered
