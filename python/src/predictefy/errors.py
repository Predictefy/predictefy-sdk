"""Typed error hierarchy for the Predictefy SDK.

Mirrors the platform + reads error envelope (``{success:false, error:{code,message,
retryable,exchange?}}``): the server's ``code`` and ``message`` are ALWAYS preserved on
the thrown error (never swallowed). The class is the coarse discriminant; ``.code`` is
the fine one. Catch :class:`PredictefyError` to catch them all.
"""

from __future__ import annotations

from typing import Mapping, Optional


class PredictefyError(Exception):
    """Base class for every SDK error.

    Attributes:
        status: HTTP status (``0`` for transport-level failures).
        code: The error body's machine code, verbatim (e.g. ``'MARKET_NOT_FOUND'``).
        message: Human-readable message (API key redacted).
        retryable: Whether retrying the same request can succeed (server-declared when present).
        exchange: The venue the error came from, when the server attributed one.
        request_id: The server's request id for support and logs, when the server sent one.
    """

    def __init__(
        self,
        *,
        status: int,
        code: str,
        message: str,
        retryable: bool = False,
        exchange: Optional[str] = None,
        request_id: Optional[str] = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.retryable = retryable
        self.exchange = exchange
        self.request_id = request_id

    def __str__(self) -> str:  # pragma: no cover - trivial formatting
        return f"[{self.status} {self.code}] {self.message}"


class ValidationError(PredictefyError):
    """400 — bad input (VALIDATION_ERROR / BAD_REQUEST / INVALID_SIGNATURE)."""


class AuthenticationError(PredictefyError):
    """401 — missing, unknown, or revoked API key (UNAUTHORIZED / AUTHENTICATION_ERROR)."""


class InsufficientCreditsError(PredictefyError):
    """402 INSUFFICIENT_CREDITS — the account balance cannot cover this request."""

    #: How to top up — surfaced so agents/CLIs can print an actionable next step.
    top_up_hint = (
        "Top up credits: client.billing.checkout({'packId': ...}) "
        "(POST /v1/billing/checkout) or visit the Predictefy portal."
    )


class ScopeError(PredictefyError):
    """403 — the API key lacks the scope/permission for this route (FORBIDDEN / INSUFFICIENT_SCOPE)."""


class NotFoundError(PredictefyError):
    """404 — unknown exchange/market/event/outcome/cluster/route. ``.code`` says which."""


class NotSupportedError(PredictefyError):
    """NOT_SUPPORTED (400/501) — an honest "this venue/param can't do that" (TS parity)."""


class RateLimitError(PredictefyError):
    """429 RATE_LIMITED / RATE_LIMIT_EXCEEDED — raised once the bounded retry is exhausted,
    or straight away when the server declared the 429 non-retryable.

    ``.retryable`` is the server's own flag, not an inference from the status: treat it as
    authoritative. Only an ABSENT flag falls back to "a 429 is retryable".
    """

    def __init__(self, *, retry_after_ms: Optional[int] = None, **kwargs: object) -> None:
        super().__init__(**kwargs)  # type: ignore[arg-type]
        #: Parsed Retry-After delay (ms) when the server sent one.
        self.retry_after_ms = retry_after_ms


class ServerError(PredictefyError):
    """5xx — the platform failed (500/502/503/504). Usually transient/retryable."""


class FeatureDisabledError(ServerError):
    """503 — a documented route is dark on this deployment (e.g. ARBITRAGE_UNAVAILABLE,
    FEEDS_UNAVAILABLE, MATCHES_UNAVAILABLE, BILLING_UNAVAILABLE, HISTORY_UNAVAILABLE).

    Distinct from a transient 5xx: the feature is intentionally off, not merely down.
    Subclasses :class:`ServerError` so ``except ServerError`` still catches it.
    """


class NetworkError(PredictefyError):
    """Transport-level failure (the HTTP client threw) or an unparseable response body."""


# Verified pUSD spenders on Polygon, keyed by the signed order's neg_risk flag.
POLYMARKET_PUSD_SPENDERS = {
    False: ("0xE111180000d2663C0091e4f400237545B87B996B",),
    True: ("0xe2222d279d744050d28e00520010520000310F59", "0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296"),
}


class PolymarketMaxPusdApprovalRequiredError(PredictefyError):
    """409: Polymarket refused a direct order until the wallet approves max pUSD.

    The SDK never sends or widens an approval. Authorize ``token_address`` for each of
    ``spenders`` from your own wallet, then place a new order.

    ``spenders`` holds only contracts verified from the signed order. When it is empty, confirm
    the spender for the order before you authorize anything.
    """

    token_address = "0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB"
    token_symbol = "pUSD"
    chain_id = 137
    requires_explicit_wallet_authorization = True

    def __init__(self, *, spenders: tuple[str, ...] = ()) -> None:
        self.spenders = spenders
        target = (
            f"Polymarket requires an explicit max-pUSD wallet approval for pUSD "
            f"({self.token_address}) on Polygon (chain {self.chain_id})"
        )
        #: Wallet guidance that is safe to show to the user as is.
        self.prompt = (
            f"{target} for spender(s) {', '.join(spenders)}. Predictefy never silently broadens "
            "finite approvals; authorize the pUSD allowance directly in your wallet before retrying."
            if spenders else
            f"{target}, but the order's exchange is unknown, so no spender is verified. Predictefy "
            "never silently broadens finite approvals; confirm the spender for this order before "
            "authorizing any pUSD allowance in your wallet."
        )
        super().__init__(
            status=409, code="POLYMARKET_MAX_PUSD_APPROVAL_REQUIRED", message=self.prompt,
            retryable=False, exchange="polymarket",
        )


# 404-family codes the reads funnel emits (plus any venue-propagated NOT_FOUND).
NOT_FOUND_CODES = frozenset(
    {
        "EXCHANGE_NOT_AVAILABLE",
        "MARKET_NOT_FOUND",
        "EVENT_NOT_FOUND",
        "OUTCOME_NOT_FOUND",
        "CLUSTER_NOT_FOUND",
        "PACK_NOT_FOUND",
        "ROUTE_NOT_FOUND",
        "VENUE_NOT_AVAILABLE",
        "NOT_FOUND",
    }
)

# 503 "feature is dark on this deployment" codes (reads app.ts OWN_ERROR_CODES).
FEATURE_DISABLED_CODES = frozenset(
    {
        "ARBITRAGE_UNAVAILABLE",
        "FEEDS_UNAVAILABLE",
        "MATCHES_UNAVAILABLE",
        "BILLING_UNAVAILABLE",
        "HISTORY_UNAVAILABLE",
    }
)


def redact_secret(text: str, secret: Optional[str]) -> str:
    """Replace every occurrence of the API key in a message (keys never leak into errors)."""
    if not secret:
        return text
    return text.replace(secret, "[redacted]")


def sanitize_error_detail(
    error: object, secret: Optional[str], status: int
) -> Optional[dict[str, object]]:
    """Narrow a raw error envelope to the fields the funnel forwards, key redacted.

    An ALLOW-list (``code``/``message``/``retryable``/``requestId``/``exchange``), so a
    server that ever adds internals cannot leak them through a raised error. The API key
    can echo back in ANY string field — a bad-key ``code``, a ``requestId`` carrying the
    query, a venue-propagated ``exchange`` — so every kept string is redacted, not just
    ``message``. ``code`` is the exception: it selects the error CLASS, so a key inside it
    drops the whole field instead of rewriting the discriminant. Malformed values are
    DROPPED rather than coerced, which lets :func:`map_api_error` fall back
    (``HTTP_<status>``, no exchange, status retryability) instead of surfacing ``'42'`` as
    a machine code.
    """
    if not isinstance(error, Mapping):
        return None  # no error object (or a string/list where one belongs) → no detail
    # The default fills in only for an ABSENT message; an explicit null keeps the plain
    # str() coercion this replaced.
    detail: dict[str, object] = {
        "message": redact_secret(str(error.get("message", f"HTTP {status}")), secret)
    }
    # `code` is the discriminant map_api_error switches on FIRST, so it is never
    # REWRITTEN: "[redacted]_NOT_FOUND" is a machine code the platform never emits and
    # could land the caller in a different error class. A code carrying the key is dropped
    # instead, and the mapper falls back to `HTTP_<status>`.
    code = error.get("code")
    if isinstance(code, str) and (not secret or secret not in code):
        detail["code"] = code
    for field in ("requestId", "exchange"):
        value = error.get(field)
        if isinstance(value, str):
            detail[field] = redact_secret(value, secret)
    declared = error.get("retryable")
    if isinstance(declared, bool):  # a non-boolean flag is no declaration at all
        detail["retryable"] = declared
    return detail


def map_api_error(
    status: int,
    detail: Optional[Mapping[str, object]],
    *,
    retry_after_ms: Optional[int] = None,
) -> PredictefyError:
    """Map a ``(status, error)`` pair onto the typed funnel.

    Code-first (the platform's codes are the contract), status as fallback so unknown
    codes still land in the right class. Anything unmapped stays a base
    :class:`PredictefyError` with the code preserved.
    """
    code = str(detail.get("code")) if detail and detail.get("code") is not None else f"HTTP_{status}"
    message = (
        str(detail.get("message")) if detail and detail.get("message") is not None else f"HTTP {status}"
    )
    exchange_raw = detail.get("exchange") if detail else None
    exchange = str(exchange_raw) if exchange_raw is not None else None
    request_id = detail.get("requestId") if detail else None

    # Server-declared retryable wins; otherwise 429/502/503/504 default to retryable.
    declared = detail.get("retryable") if detail else None
    if isinstance(declared, bool):
        retryable = declared
    else:
        retryable = status in (429, 502, 503, 504)

    init: dict[str, object] = {
        "status": status,
        "code": code,
        "message": message,
        "retryable": retryable,
        "exchange": exchange,
        "request_id": request_id,
    }

    if code == "INSUFFICIENT_CREDITS" or status == 402:
        return InsufficientCreditsError(**init)  # type: ignore[arg-type]
    if code in ("UNAUTHORIZED", "AUTHENTICATION_ERROR") or status == 401:
        return AuthenticationError(**init)  # type: ignore[arg-type]
    if code in ("FORBIDDEN", "INSUFFICIENT_SCOPE", "SCOPE_ERROR") or status == 403:
        return ScopeError(**init)  # type: ignore[arg-type]
    if code in ("RATE_LIMITED", "RATE_LIMIT_EXCEEDED") or status == 429:
        # No forced True here: the rule above already defaults a 429 to retryable, and a
        # server that explicitly says `retryable: false` is authoritative over the status.
        return RateLimitError(retry_after_ms=retry_after_ms, **init)  # type: ignore[arg-type]
    # NOT_SUPPORTED / 501 before the generic 400/5xx buckets (mirrors the TS funnel).
    if (
        code in ("NOT_SUPPORTED", "TRADERS_UNSUPPORTED", "ACCOUNTS_UNSUPPORTED")
        or status == 501
    ):
        return NotSupportedError(**init)  # type: ignore[arg-type]
    if status == 404 or code in NOT_FOUND_CODES:
        return NotFoundError(**init)  # type: ignore[arg-type]
    if status == 400 or code in ("VALIDATION_ERROR", "BAD_REQUEST", "INVALID_SIGNATURE"):
        return ValidationError(**init)  # type: ignore[arg-type]
    # 503 AND a dark-feature code → FeatureDisabledError (a dark code on a non-503
    # status is not "intentionally off" — it falls through to the status bucket).
    if status == 503 and code in FEATURE_DISABLED_CODES:
        # No forced True here either: 503 already defaults to retryable above, and a server
        # that explicitly says `retryable: false` is authoritative on EVERY branch.
        return FeatureDisabledError(**init)  # type: ignore[arg-type]
    if status >= 500:
        return ServerError(**init)  # type: ignore[arg-type]
    return PredictefyError(**init)  # type: ignore[arg-type]
