"""Each error class maps from its HTTP status / error code."""

from __future__ import annotations

import asyncio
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
    PlanRequiredError,
    PredictefyError,
    RateLimitError,
    ScopeError,
    ServerError,
    ValidationError,
)
from predictefy.direct.drop_copy import AsyncDropCopyBatcher, _parse_drop_copy_response
from predictefy.errors import sanitize_error_detail


@pytest.mark.parametrize(
    "status,code,expected",
    [
        (400, "VALIDATION_ERROR", ValidationError),
        (401, "UNAUTHORIZED", AuthenticationError),
        (402, "INSUFFICIENT_CREDITS", InsufficientCreditsError),
        (403, "FORBIDDEN", ScopeError),
        (403, "SCOPE_MISSING", ScopeError),
        (403, "PLAN_REQUIRED", PlanRequiredError),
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


def test_plan_required_is_not_a_scope_error() -> None:
    # A scope fix cannot help here, so `except ScopeError` must not catch it.
    assert not issubclass(PlanRequiredError, ScopeError)


@pytest.mark.parametrize(
    "body_id,header_id,expected",
    [
        ("req-body", "req-header", "req-body"),  # the envelope is authoritative
        (None, "req-header", "req-header"),
        ("", "req-header", "req-header"),
        (42, "req-header", "req-header"),  # a malformed id is no id
        ("req-pk_secret", None, "req-[redacted]"),
        (None, "req-pk_secret", "req-[redacted]"),
        (None, None, None),
    ],
)
def test_request_id_is_kept_from_body_or_header(
    body_id: object, header_id: str | None, expected: str | None
) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            500,
            headers={"x-request-id": header_id} if header_id else {},
            json={"success": False, "error": {"code": "INTERNAL", "requestId": body_id}},
        )

    with pytest.raises(ServerError) as excinfo:
        make_client(handler, api_key="pk_secret").polymarket.fetch_markets()
    assert excinfo.value.request_id == expected


@pytest.mark.parametrize("status,expected", [(502, ServerError), (200, NetworkError)])
def test_request_id_survives_a_body_with_no_envelope(status: int, expected: type) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(status, headers={"x-request-id": "req-1"}, text="<html>")

    with pytest.raises(expected) as excinfo:
        make_client(handler).polymarket.fetch_markets()
    assert excinfo.value.request_id == "req-1"


DROP_COPY_EVENT = {
    "venue": "venue-a",
    "accountRef": "acct-1",
    "marketId": "mkt-1",
    "outcomeId": "out-yes",
    "clientOrderId": "a",
    "venueOrderId": None,
    "eventId": "ev-a-1",
    "orderStatus": "submitted",
    "settlementStatus": None,
    "filledSize": "0",
    "remainingSize": "10.5",
    "sourceTimestamp": "2024-05-01T12:00:00.123Z",
    "receivedAt": 1_700_000_000_000,
    "sequence": 1,
    "rawStatus": "OPEN",
}

_STRUCTURED_ERRORS = [
    (409, "REVISION_CONFLICT", {"headRevision": 7}, PredictefyError),
    (
        400,
        "STRATEGY_INVALID",
        {"issues": [{"path": ["legs", 0], "message": "required"}]},
        ValidationError,
    ),
    (402, "PLAN_REQUIRED", {"requiredPlan": "pro"}, PlanRequiredError),
    (402, "INSUFFICIENT_CREDITS", {"balance": 0}, InsufficientCreditsError),
    (402, "PAYMENT_REQUIRED", None, InsufficientCreditsError),  # any other 402 is still credits
]


def _structured_error(status: int, code: str, details: object) -> httpx.Response:
    error: dict[str, object] = {"code": code, "message": "nope"}
    if details is not None:
        error["details"] = details
    return httpx.Response(status, json={"success": False, "error": error})


@pytest.mark.parametrize("status,code,details,expected", _STRUCTURED_ERRORS)
def test_sync_client_keeps_details_and_splits_402(
    status: int, code: str, details: object, expected: type
) -> None:
    client = make_client(lambda _request: _structured_error(status, code, details))
    with pytest.raises(PredictefyError) as excinfo:
        client.polymarket.fetch_markets()
    assert type(excinfo.value) is expected
    assert (excinfo.value.status, excinfo.value.code) == (status, code)
    assert excinfo.value.details == details


@pytest.mark.parametrize("status,code,details,expected", _STRUCTURED_ERRORS)
def test_async_client_keeps_details_and_splits_402(
    monkeypatch: pytest.MonkeyPatch, status: int, code: str, details: object, expected: type
) -> None:
    # AsyncDropCopyBatcher is the SDK's async HTTP client. It handles a refusal itself, so
    # record the typed error it acts on.
    batcher = AsyncDropCopyBatcher(
        base_url="https://api.test", lease_id="11111111-1111-4111-8111-111111111111"
    )
    seen: list[BaseException] = []
    plan_failure = batcher._plan_failure

    def spy(events: list[dict[str, object]], exc: BaseException, attempt: int) -> object:
        seen.append(exc)
        return plan_failure(events, exc, attempt)

    monkeypatch.setattr(batcher, "_plan_failure", spy)

    async def run() -> None:
        batcher._client = httpx.AsyncClient(
            transport=httpx.MockTransport(lambda _request: _structured_error(status, code, details))
        )
        batcher.enqueue(DROP_COPY_EVENT)
        await batcher.close()

    asyncio.run(run())
    assert len(seen) == 1
    exc = seen[0]
    assert isinstance(exc, PredictefyError)
    assert type(exc) is expected
    assert (exc.status, exc.code, exc.details) == (status, code, details)


def test_a_success_status_drop_copy_refusal_keeps_details() -> None:
    body = {"success": False, "error": {"code": "NOPE", "details": {"headRevision": 7}}}
    with pytest.raises(PredictefyError) as excinfo:
        _parse_drop_copy_response(body, 1, None)
    assert excinfo.value.details == {"headRevision": 7}


def test_details_are_redacted_at_every_depth() -> None:
    raw = {
        "pk_live_abc123": [
            "a pk_live_abc123",
            {"n": 1, "ok": True, "none": None, "deep": "pk_live_abc123"},
        ],
        "pk_secret": ["should_be_redacted_as_sensitive_suffix"],
    }
    detail = sanitize_error_detail({"message": "x", "details": raw}, "pk_live_abc123", 400)
    assert detail is not None
    assert detail["details"] == {
        "[redacted]": [
            "a [redacted]",
            {"n": 1, "ok": True, "none": None, "deep": "[redacted]"},
        ],
        "pk_secret": "[redacted]",
    }


@pytest.mark.parametrize("details", [None, "text", 42, True, ["a"]])
def test_details_that_are_not_an_object_are_dropped(details: object) -> None:
    assert sanitize_error_detail({"message": "x", "details": details}, None, 400) == {"message": "x"}


def test_35_level_details_truncate_only_containers_at_depth_32() -> None:
    nested: dict[str, object] = {
        "object": {"d": {"d": {}}},
        "array": [1],
        "key": "pk_secret",
        "headRevision": 7,
    }
    for _ in range(31):
        nested = {"d": nested}

    detail = sanitize_error_detail({"details": nested}, "pk_secret", 409)
    assert detail is not None
    current = detail["details"]
    for _ in range(31):
        assert isinstance(current, dict)
        current = current["d"]
    assert current == {
        "object": "[truncated]",
        "array": "[truncated]",
        "key": "[redacted]",
        "headRevision": 7,
    }


def test_details_nested_too_deep_never_hide_the_api_error() -> None:
    nested: dict[str, object] = {}
    for _ in range(100_000):
        nested = {"d": nested}
    detail = sanitize_error_detail({"code": "BAD_REQUEST", "details": nested}, "pk_secret", 400)
    assert detail is not None
    assert detail["code"] == "BAD_REQUEST"
    assert detail["message"] == "HTTP 400"
    assert "details" in detail


@pytest.mark.parametrize("suffix", ["\n", "\r\n", "\t"])
def test_redact_secret_and_sanitize_catch_escaped_and_stripped_key_variants(suffix: str) -> None:
    from predictefy.errors import redact_secret

    core = "_".join(["pk", "live", "escaped_secret_12345"])
    secret = f"{core}{suffix}"
    escaped_msg = f"Illegal header value b'Bearer {core}{repr(suffix)[1:-1]}'"
    redacted = redact_secret(escaped_msg, secret)
    assert core not in redacted
    assert "[redacted]" in redacted

    stripped_msg = f"rejected token {core}"
    assert core not in redact_secret(stripped_msg, secret)

    detail = sanitize_error_detail(
        {
            "code": f"BAD_{core}",
            "message": escaped_msg,
            "requestId": f"req-{core}",
            "exchange": f"ex-{core}",
            "details": {"raw": escaped_msg},
        },
        secret,
        400,
    )
    assert detail is not None
    assert "code" not in detail
    assert core not in str(detail)


@pytest.mark.parametrize(
    "raw,expected,forbidden",
    [
        (
            "https://data.predictefy.com",
            "https://data.predictefy.com",
            (),
        ),
        (
            "https://api.test:8443/v1",
            "https://api.test:8443/v1",
            (),
        ),
        (
            "https://[::1]:8443/v1",
            "https://[::1]:8443/v1",
            (),
        ),
        (
            "https://user:password@proxy.example",
            "https://***@proxy.example",
            ("user", "password"),
        ),
        (
            "https://user:password@proxy.example:8443/v1?token=secret_tok&a=1#frag_sec",
            "https://***@proxy.example:8443/v1",
            ("user", "password", "token", "secret_tok", "frag_sec"),
        ),
        (
            "https://onlyuser@proxy.example/v1",
            "https://***@proxy.example/v1",
            ("onlyuser",),
        ),
        (
            "https://:onlypass@proxy.example/v1",
            "https://***@proxy.example/v1",
            ("onlypass",),
        ),
        (
            "https://user:p@ss:w0rd@proxy.example/v1",
            "https://***@proxy.example/v1",
            ("user", "p@ss", "w0rd"),
        ),
        (
            "https://user:password@[2001:db8::1]:8443/v1?api_key=k123#f123",
            "https://***@[2001:db8::1]:8443/v1",
            ("user", "password", "api_key", "k123", "f123"),
        ),
        (
            "wss://user:password@stream.example/v1/stream?token=ws_tok#ws_frag",
            "wss://***@stream.example/v1/stream",
            ("user", "password", "ws_tok", "ws_frag"),
        ),
        (
            "//user:password@proxy.example/v1?k=v#f",
            "//***@proxy.example/v1",
            ("user", "password", "k=v"),
        ),
        (
            "  https://user:password@proxy.example/v1  ",
            "https://***@proxy.example/v1",
            ("user", "password"),
        ),
        (
            "https://proxy.example/v1?token=query_secret#frag_secret",
            "https://proxy.example/v1",
            ("token", "query_secret", "frag_secret"),
        ),
    ],
)
def test_redact_url_userinfo_redacts_credentials_and_strips_query_and_fragment(
    raw: str, expected: str, forbidden: tuple[str, ...]
) -> None:
    from predictefy.errors import redact_url_userinfo

    result = redact_url_userinfo(raw)
    assert result == expected
    for secret in forbidden:
        assert secret not in result


@pytest.mark.parametrize(
    "bad_input,forbidden",
    [
        ("", ()),
        ("   ", ()),
        ("user:password@proxy.example/v1", ("user", "password")),
        ("https:user:password@proxy.example/v1", ("user", "password")),
        ("https://user:password@[::1", ("user", "password")),
        ("https://user:password", ("user", "password")),
        ("https://user:password@proxy.example\r\nX-Test: 1", ("user", "password", "X-Test")),
        ("https://proxy.example\\@user:password", ("user", "password")),
        ("https://user:password\\@proxy.example", ("user", "password")),
        (None, ()),
        (12345, ()),
        (["https://user:password@proxy.example"], ("user", "password")),
    ],
)
def test_redact_url_userinfo_handles_adversarial_and_malformed_inputs(
    bad_input: object, forbidden: tuple[str, ...]
) -> None:
    from predictefy.errors import redact_url_userinfo

    result = redact_url_userinfo(bad_input)  # type: ignore[arg-type]
    assert isinstance(result, str)
    for secret in forbidden:
        assert secret not in result


@pytest.mark.parametrize(
    "status,code",
    [
        (409, "POLYMARKET_MAX_PUSD_APPROVAL_REQUIRED"),
        (409, "POLYMARKET_CTF_APPROVAL_REQUIRED"),
        (400, "LIMITLESS_APPROVAL_REQUIRED"),
    ],
)
def test_hosted_wallet_approval_codes_map_to_wallet_approval_required_error(
    status: int, code: str
) -> None:
    import predictefy
    from predictefy import (
        PolymarketMaxPusdApprovalRequiredError,
        WalletApprovalRequiredError,
    )

    assert "WalletApprovalRequiredError" in predictefy.__all__
    assert issubclass(PolymarketMaxPusdApprovalRequiredError, WalletApprovalRequiredError)

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            status,
            json={
                "success": False,
                "error": {
                    "code": code,
                    "message": "Approve 0xE111180000d2663C0091e4f400237545B87B996B now",
                    "retryable": True,
                    "exchange": "polymarket",
                    "requestId": "req-approval-1",
                    "details": {
                        "spenders": ["0xE111180000d2663C0091e4f400237545B87B996B"],
                    },
                },
            },
        )

    client = make_client(handler, exec_base_url="https://exec.test", retry_on_429=False)
    with pytest.raises(WalletApprovalRequiredError) as caught:
        client.exec.submit_order("polymarket", {"executionId": "e1", "signature": "0x01"})
    exc = caught.value
    # Hosted envelope carries no verified spender, so it must NOT claim PolymarketMaxPusdApprovalRequiredError.
    assert not isinstance(exc, PolymarketMaxPusdApprovalRequiredError)
    assert exc.status == status
    assert exc.code == code
    assert exc.retryable is False
    assert exc.requires_explicit_wallet_authorization is True
    assert exc.spenders == ()
    assert exc.token_address is None
    assert exc.token_symbol is None
    assert exc.chain_id is None
    assert exc.wallet_prompt is None
    assert exc.details is None
    assert exc.exchange == "polymarket"
    assert exc.request_id == "req-approval-1"
    # Unverified spender addresses from server text must be replaced with neutral guidance.
    assert "0xE111180000d2663C0091e4f400237545B87B996B" not in exc.message
    assert "wallet approval" in exc.message.lower()


@pytest.mark.parametrize(
    "code",
    [
        "APPROVAL_REQUIRED",
        "_APPROVAL_REQUIRED",
        "polymarket_max_pusd_approval_required",
        "POLYMARKET_APPROVAL_REQUIRED_EXTRA",
        "POLYMARKET__APPROVAL_REQUIRED",
    ],
)
def test_non_matching_approval_codes_do_not_map_to_wallet_approval_required_error(
    code: str,
) -> None:
    from predictefy import WalletApprovalRequiredError
    from predictefy.errors import map_api_error

    err_obj = map_api_error(409, {"code": code, "message": "raw"})
    assert not isinstance(err_obj, WalletApprovalRequiredError)
    assert type(err_obj) is PredictefyError
    assert err_obj.code == code
