"""Typed error hierarchy for the Predictefy SDK.

Mirrors the platform + reads error envelope (``{success:false, error:{code,message,
retryable,exchange?}}``): the server's ``code`` and ``message`` are ALWAYS preserved on
the thrown error (never swallowed). The class is the coarse discriminant; ``.code`` is
the fine one. Catch :class:`PredictefyError` to catch them all.
"""

from __future__ import annotations

import re
from typing import Mapping, Optional, Sequence
from urllib.parse import urlsplit, urlunsplit


class PredictefyError(Exception):
    """Base class for every SDK error.

    Attributes:
        status: HTTP status (``0`` for transport-level failures).
        code: The error body's machine code, verbatim (e.g. ``'MARKET_NOT_FOUND'``).
        message: Human-readable message (API key redacted).
        retryable: Whether retrying the same request can succeed (server-declared when present).
        exchange: The venue the error came from, when the server attributed one.
        request_id: The server's request id for support and logs, when the server sent one.
        details: The error body's structured ``details`` object (API key redacted), such as
            ``{'headRevision': 7}`` on ``REVISION_CONFLICT``. ``None`` when the server sent no
            ``details`` object.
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
        details: Optional[dict[str, object]] = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.retryable = retryable
        self.exchange = exchange
        self.request_id = request_id
        self.details = details

    def __str__(self) -> str:  # pragma: no cover - trivial formatting
        return f"[{self.status} {self.code}] {self.message}"


class ValidationError(PredictefyError):
    """400: bad input (VALIDATION_ERROR / BAD_REQUEST / INVALID_SIGNATURE)."""


class AuthenticationError(PredictefyError):
    """401: missing, unknown, or revoked API key (UNAUTHORIZED / AUTHENTICATION_ERROR)."""


class InsufficientCreditsError(PredictefyError):
    """402 INSUFFICIENT_CREDITS: the account balance cannot cover this request."""

    #: How to top up, surfaced so agents/CLIs can print an actionable next step.
    top_up_hint = (
        "Top up credits: client.billing.checkout({'packId': ...}) "
        "(POST /v1/billing/checkout) or visit the Predictefy portal."
    )


class ScopeError(PredictefyError):
    """403: the API key lacks the scope/permission for this route (FORBIDDEN / INSUFFICIENT_SCOPE)."""


class PlanRequiredError(PredictefyError):
    """402/403 PLAN_REQUIRED: the account's plan does not include this feature.

    Not a :class:`ScopeError` or an :class:`InsufficientCreditsError`: more key scopes or more
    credits cannot fix it, only a plan change can.
    """


class NotFoundError(PredictefyError):
    """404: unknown exchange/market/event/outcome/cluster/route. ``.code`` says which."""


class NotSupportedError(PredictefyError):
    """NOT_SUPPORTED (400/501): The venue does not support this operation or parameter."""


class RateLimitError(PredictefyError):
    """429 RATE_LIMITED / RATE_LIMIT_EXCEEDED, raised once the bounded retry is exhausted,
    or straight away when the server declared the 429 non-retryable.

    ``.retryable`` is the server's own flag, not an inference from the status: treat it as
    authoritative. Only an ABSENT flag falls back to "a 429 is retryable".
    """

    def __init__(self, *, retry_after_ms: Optional[int] = None, **kwargs: object) -> None:
        super().__init__(**kwargs)  # type: ignore[arg-type]
        #: Parsed Retry-After delay (ms) when the server sent one.
        self.retry_after_ms = retry_after_ms


class ServerError(PredictefyError):
    """5xx: the platform failed (500/502/503/504). Usually transient/retryable."""


class FeatureDisabledError(ServerError):
    """503: The requested feature is disabled (e.g. ARBITRAGE_UNAVAILABLE,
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


class WalletApprovalRequiredError(PredictefyError):
    """The venue needs an explicit wallet token approval before it accepts the order.

    The SDK never signs or broadens an approval itself. Token and spender fields are populated
    ONLY from a verified order context; a hosted error envelope carries none, so they stay
    None/empty and the error never recommends approving a contract it could not verify.
    """

    requires_explicit_wallet_authorization = True

    def __init__(
        self,
        *,
        status: int,
        code: str,
        message: str,
        exchange: Optional[str] = None,
        request_id: Optional[str] = None,
        details: Optional[dict[str, object]] = None,
        token_address: Optional[str] = None,
        token_symbol: Optional[str] = None,
        chain_id: Optional[int] = None,
        spenders: tuple[str, ...] = (),
        wallet_prompt: Optional[str] = None,
    ) -> None:
        super().__init__(
            status=status,
            code=code,
            message=message,
            retryable=False,
            exchange=exchange,
            request_id=request_id,
            details=details,
        )
        self.token_address = token_address
        self.token_symbol = token_symbol
        self.chain_id = chain_id
        self.spenders = tuple(spenders)
        self.wallet_prompt = wallet_prompt


class PolymarketMaxPusdApprovalRequiredError(WalletApprovalRequiredError):
    """409: Polymarket refused a direct order until the wallet approves max pUSD.

    The SDK never sends or widens an approval, and the wallet owner decides whether to grant one.
    Check the current ``token_address`` allowance for each of ``spenders``. If the owner changes
    it, wait for confirmation, then place a new order.

    ``spenders`` holds only contracts verified from the signed order. When it is empty, confirm
    the spender for the order before you authorize anything.
    """

    token_address = "0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB"
    token_symbol = "pUSD"
    chain_id = 137
    requires_explicit_wallet_authorization = True

    def __init__(self, *, spenders: tuple[str, ...] = ()) -> None:
        target = (
            f"Polymarket requires an explicit max-pUSD wallet approval for pUSD "
            f"({self.token_address}) on Polygon (chain {self.chain_id})"
        )
        #: Wallet guidance that is safe to show to the user as is.
        self.prompt = (
            f"{target} for spender(s) {', '.join(spenders)}. Predictefy never silently broadens "
            "finite approvals; whether to grant this approval is the wallet owner's decision."
            if spenders else
            f"{target}, but the order's exchange is unknown, so no spender is verified. Predictefy "
            "never silently broadens finite approvals; confirm the spender for this order before "
            "authorizing any pUSD allowance in your wallet."
        )
        super().__init__(
            status=409,
            code="POLYMARKET_MAX_PUSD_APPROVAL_REQUIRED",
            message=self.prompt,
            exchange="polymarket",
            token_address=self.token_address,
            token_symbol=self.token_symbol,
            chain_id=self.chain_id,
            spenders=spenders,
            wallet_prompt=self.prompt,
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


class _MaskedSecret:
    """Opaque wrapper so repr()/str()/vars() never expose an API key."""

    __slots__ = ("_value",)

    def __init__(self, value: str) -> None:
        self._value = value

    def reveal(self) -> str:
        return self._value

    def __repr__(self) -> str:
        return "'***'"

    def __str__(self) -> str:
        return "***"


def _has_forbidden_api_key_chars(value: str) -> bool:
    return not value.isascii() or any(
        ord(ch) < 0x20 or ord(ch) == 0x7F or ch.isspace() for ch in value
    )


def validate_api_key(api_key: Optional[str]) -> Optional[str]:
    """Reject API keys with control characters, whitespace, or non-ASCII bytes without echoing them."""
    if api_key is None or api_key == "":
        return api_key
    if type(api_key) is not str:
        raise ValidationError(
            status=400,
            code="INVALID_API_KEY",
            message="api_key must be a string without control characters or whitespace",
            retryable=False,
        )
    if _has_forbidden_api_key_chars(api_key):
        raise ValidationError(
            status=400,
            code="INVALID_API_KEY",
            message="api_key must not contain control characters, whitespace, or non-ASCII characters",
            retryable=False,
        )
    return api_key


def _secret_variants(secret: Optional[str]) -> tuple[str, ...]:
    """Raw, repr-escaped, bytes-escaped, and stripped forms of a secret, longest first."""
    if not secret:
        return ()
    candidates = {secret}
    escaped = repr(secret)[1:-1]
    if escaped:
        candidates.add(escaped)
    try:
        bytes_escaped = repr(secret.encode("utf-8"))[2:-1]
    except Exception:  # noqa: BLE001
        bytes_escaped = ""
    if bytes_escaped:
        candidates.add(bytes_escaped)
    stripped = secret.strip()
    if stripped:
        candidates.add(stripped)
        stripped_escaped = repr(stripped)[1:-1]
        if stripped_escaped:
            candidates.add(stripped_escaped)
    return tuple(sorted(candidates, key=lambda item: (-len(item), item)))


def _contains_secret(text: str, secret: Optional[str]) -> bool:
    return any(variant in text for variant in _secret_variants(secret))


_PEM_PRIVATE_KEY_RE = re.compile(
    r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----"
)
_URL_USERINFO_RE = re.compile(r"([a-zA-Z][a-zA-Z0-9+.-]*://)([^\s/?#]+@)")
_AUTH_PROSE_WORDS = frozenset(
    {
        "apikey",
        "auth",
        "authentication",
        "basic",
        "bearer",
        "credentials",
        "digest",
        "expired",
        "failed",
        "format",
        "header",
        "invalid",
        "mac",
        "missing",
        "prefix",
        "required",
        "scheme",
        "token",
        "unauthorized",
        "value",
    }
)
_KV_PROSE_WORDS = frozenset(
    {
        "absent",
        "blank",
        "empty",
        "expired",
        "failed",
        "false",
        "invalid",
        "mismatch",
        "missing",
        "no",
        "none",
        "null",
        "rejected",
        "required",
        "true",
        "unknown",
        "valid",
        "yes",
    }
)
_AUTHORIZATION_HEADER_RE = re.compile(
    r"(?i)(?<![A-Za-z0-9_-])([\"']?(?:proxy-)?authorization[\"']?\s*[:=]\s*)"
    r"([\"']?)(?:(Bearer|Basic|Token|ApiKey|Digest|MAC)\s+)?"
    r"(?!\[redacted\](?=[\s\"',;)}\]]|$))([^\s\"',;)}\]]+)(\2)"
)
_BEARER_TOKEN_RE = re.compile(
    r"(?i)\b((?:Bearer|Basic)\s+)(?!\[redacted\](?=[\s\"',;)}\]]|$))([^\s\"',;)}\]]+)"
)
_QUERY_SECRET_RE = re.compile(
    r"(?i)([?&](?:api[_-]?key|apikey|x[_-]?api[_-]?key|api[_-]?secret|apisecret|"
    r"private[_-]?key|privatekey|secret[_-]?key|secretkey|client[_-]?secret|clientsecret|"
    r"access[_-]?key|accesskey|token|access[_-]?token|auth[_-]?token|"
    r"refresh[_-]?token|refreshtoken|session[_-]?token|sessiontoken|secret|signature|"
    r"passphrase|password|authorization|proxy[_-]?authorization|"
    r"relay[_-]?code|relaycode|link[_-]?code|linkcode|relay[_-]?secret|relaysecret|"
    r"relay[_-]?token|relaytoken)=)"
    r"(?!\[redacted\](?=[&#\s\"',;)}\]]|$))([^&#\s\"',;)}\]]+)"
)
_RELAY_SECRET_TOKEN_RE = re.compile(r"(?<![A-Za-z0-9])(?:relay_link|pfy_relay)_[A-Za-z0-9_-]{4,}")
_API_KEY_TOKEN_RE = re.compile(r"(?<![A-Za-z0-9_])(?:pfy|sk)_[A-Za-z0-9_-]{8,}")
_INLINE_SECRET_KV_RE = re.compile(
    r"(?i)(?<![A-Za-z0-9_-])([\"']?)"
    r"(relay[_-]?code|relaycode|link[_-]?code|linkcode|relay[_-]?secret|relaysecret|"
    r"relay[_-]?token|relaytoken|api[_-]?key|apikey|x-api-key|api[_-]?secret|apisecret|"
    r"private[_-]?key|privatekey|priv[_-]?key|privkey|secret[_-]?key|secretkey|"
    r"signing[_-]?key|signingkey|signer[_-]?key|signerkey|client[_-]?secret|clientsecret|"
    r"access[_-]?token|auth[_-]?token|refresh[_-]?token|session[_-]?token|"
    r"passphrase|password|secret|signature|token)"
    r"(\1\s*[:=]\s*)([\"']?)(?!\[redacted\](?=[\s\"',;)}\]]|$))([^\s\"',;)}\]]+)(\4)"
)
_HEX_PRIVATE_KEY_PREFIX_RE = re.compile(
    r"(?i)(\b(?:private|priv|secret|signing|signer|wallet)\s+key\b"
    r"(?:\s+(?:is|was|for|value|hex))?\s*[:=(]?\s*[\"']?)"
    r"(?:0x)?[0-9a-f]{64}(?![0-9a-f])"
)
_HEX_PRIVATE_KEY_SUFFIX_RE = re.compile(
    r"(?i)(?<![0-9a-f])(?:0x)?[0-9a-f]{64}(?![0-9a-f])"
    r"(?=\s*[\"'`)]?\s+(?:is\s+(?:not\s+)?(?:a\s+|an\s+)?(?:valid\s+|invalid\s+)?)?"
    r"(?:private|priv|secret|signing|signer|wallet)[ _-]?key\b)"
)
_PROSE_SENSITIVE_KV_KEYS = frozenset({"secret", "signature", "token", "password"})


def _looks_like_bearer_credential(token: str) -> bool:
    """True when the word after ``Bearer `` looks like a credential rather than English prose."""
    core = token.rstrip(".,:;!?")
    if not core:
        return False
    # Real bearer tokens (API keys, JWTs, OAuth/hex/base64 tokens) contain digits,
    # token punctuation (_, -, ., +, /, =, ...), irregular casing (e.g. eyJ...),
    # or are long opaque strings (>= 16 chars, longer than words like "authentication").
    if len(core) >= 16:
        return True
    if not (core.isascii() and core.isalpha()):
        return True
    if core.islower() or core.isupper() or (core[0].isupper() and core[1:].islower()):
        return False
    return True


_REDACTED_MARKER = "[redacted]"


def _find_all_occurrences(text: str, needle: str) -> list[tuple[int, int]]:
    spans: list[tuple[int, int]] = []
    start = 0
    step = len(needle)
    while True:
        idx = text.find(needle, start)
        if idx == -1:
            break
        spans.append((idx, idx + step))
        start = idx + step
    return spans


def _collect_literal_secret_spans(
    text: str, variants: Sequence[str]
) -> list[tuple[int, int, str]]:
    """Find literal occurrences of known secret variants without splitting existing markers."""
    if not text or not variants:
        return []
    marker_spans = (
        _find_all_occurrences(text, _REDACTED_MARKER) if _REDACTED_MARKER in text else []
    )
    spans: list[tuple[int, int, str]] = []
    for variant in variants:
        if not variant or variant == _REDACTED_MARKER:
            continue
        is_marker_substring = variant in _REDACTED_MARKER
        start = 0
        vlen = len(variant)
        while True:
            idx = text.find(variant, start)
            if idx == -1:
                break
            end = idx + vlen
            if is_marker_substring and any(
                m_start <= idx and end <= m_end for m_start, m_end in marker_spans
            ):
                start = idx + 1
                continue
            spans.append((idx, end, _REDACTED_MARKER))
            start = end
    return spans


def _collect_pattern_secret_spans(text: str) -> list[tuple[int, int, str]]:
    """Collect structured URL, header, query, token, KV, and hex private-key spans."""
    spans: list[tuple[int, int, str]] = []
    for match in _PEM_PRIVATE_KEY_RE.finditer(text):
        spans.append((match.start(), match.end(), _REDACTED_MARKER))
    for match in _URL_USERINFO_RE.finditer(text):
        spans.append((match.start(2), match.end(2), "***@"))
    for match in _AUTHORIZATION_HEADER_RE.finditer(text):
        token = match.group(4)
        core = token.rstrip(".,:;!?")
        if not core:
            continue
        if core.lower() in _AUTH_PROSE_WORDS and not _looks_like_bearer_credential(token):
            continue
        spans.append((match.start(4), match.end(4), _REDACTED_MARKER))
    for match in _BEARER_TOKEN_RE.finditer(text):
        if _looks_like_bearer_credential(match.group(2)):
            spans.append((match.start(2), match.end(2), _REDACTED_MARKER))
    for match in _QUERY_SECRET_RE.finditer(text):
        spans.append((match.start(2), match.end(2), _REDACTED_MARKER))
    for match in _RELAY_SECRET_TOKEN_RE.finditer(text):
        spans.append((match.start(), match.end(), _REDACTED_MARKER))
    for match in _API_KEY_TOKEN_RE.finditer(text):
        spans.append((match.start(), match.end(), _REDACTED_MARKER))
    for match in _INLINE_SECRET_KV_RE.finditer(text):
        key_name = match.group(2)
        val = match.group(5)
        core = val.rstrip(".,:;!?")
        if not core:
            continue
        if key_name.lower() in _PROSE_SENSITIVE_KV_KEYS and core.lower() in _KV_PROSE_WORDS:
            continue
        spans.append((match.start(5), match.end(5), _REDACTED_MARKER))
    for match in _HEX_PRIVATE_KEY_PREFIX_RE.finditer(text):
        spans.append((match.end(1), match.end(0), _REDACTED_MARKER))
    for match in _HEX_PRIVATE_KEY_SUFFIX_RE.finditer(text):
        spans.append((match.start(), match.end(), _REDACTED_MARKER))
    return spans


def _apply_redaction_spans(text: str, spans: list[tuple[int, int, str]]) -> str:
    """Merge overlapping redaction spans and apply them in a single pass."""
    if not spans:
        return text
    spans.sort(key=lambda item: (item[0], -item[1], 0 if item[2] == "***@" else 1))
    merged: list[tuple[int, int, str]] = []
    for start, end, replacement in spans:
        if start >= end:
            continue
        if not merged:
            merged.append((start, end, replacement))
            continue
        prev_start, prev_end, prev_rep = merged[-1]
        if start < prev_end:
            new_end = max(prev_end, end)
            if prev_rep == "***@" and end <= prev_end:
                new_rep = "***@"
            elif replacement == "***@" and start == prev_start and end >= prev_end:
                new_rep = "***@"
            else:
                new_rep = _REDACTED_MARKER
            merged[-1] = (prev_start, new_end, new_rep)
        else:
            merged.append((start, end, replacement))
    parts: list[str] = []
    cursor = 0
    for start, end, replacement in merged:
        if start > cursor:
            parts.append(text[cursor:start])
        parts.append(replacement)
        cursor = end
    if cursor < len(text):
        parts.append(text[cursor:])
    return "".join(parts)


def redact_secret(text: str, secret: Optional[str]) -> str:
    """Replace every occurrence of the API key (raw, escaped, or stripped) in a message."""
    variants = _secret_variants(secret)
    if not variants:
        return text
    return _apply_redaction_spans(text, _collect_literal_secret_spans(text, variants))


def redact_text_secrets(text: str, *secrets: Optional[str]) -> str:
    """Redact credentials, API keys, relay codes, private keys, and known secrets.

    Known literal credentials are matched longest-first alongside structured URL, header, query,
    and token matchers on the original text, then overlapping spans are merged in a single pass.
    This prevents a token regex from partially rewriting a known credential (such as an opaque
    linkCode ending in ``pfy_...``) while still scrubbing structured query or Bearer values if a
    known secret collides with a parameter name or auth scheme keyword.
    """
    variants: set[str] = set()
    for secret in secrets:
        if secret:
            variants.update(_secret_variants(secret))
    sorted_variants = tuple(sorted(variants, key=lambda item: (-len(item), item)))
    spans = _collect_literal_secret_spans(text, sorted_variants)
    spans.extend(_collect_pattern_secret_spans(text))
    return _apply_redaction_spans(text, spans)


def redact_url_userinfo(url: str) -> str:
    """Return a log-safe URL with any userinfo redacted and query/fragment stripped."""
    if not isinstance(url, str):
        return "[redacted]"
    stripped = url.strip()
    if not stripped:
        return ""
    if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in stripped):
        return "[redacted]"
    try:
        parts = urlsplit(stripped)
        _ = parts.port
    except ValueError:
        return "[redacted]"
    if not parts.netloc:
        if "@" in parts.path or "@" in stripped:
            return "[redacted]"
        return urlunsplit((parts.scheme, "", parts.path, "", ""))
    if "\\" in parts.netloc:
        return "[redacted]"
    _userinfo, sep, hostport = parts.netloc.rpartition("@")
    safe_netloc = f"***@{hostport}" if sep else hostport
    return urlunsplit((parts.scheme, safe_netloc, parts.path, "", ""))


_MAX_DETAILS_DEPTH = 32
_KEY_NORMALIZE_RE = re.compile(r"[^a-z0-9]")
_SENSITIVE_DETAIL_KEYS = frozenset(
    {
        "authorization",
        "proxyauthorization",
        "apikey",
        "xapikey",
        "xsxapikey",
        "polyapikey",
        "xgeminiapikey",
        "lmtsapikey",
        "accesskey",
        "kalshiaccesskey",
        "xpmaccesskey",
        "apisecret",
        "clientsecret",
        "secret",
        "secretkey",
        "signingsecret",
        "webhooksecret",
        "relaysecret",
        "privatekey",
        "privkey",
        "signingkey",
        "signerkey",
        "mnemonic",
        "seedphrase",
        "passphrase",
        "polypassphrase",
        "password",
        "token",
        "accesstoken",
        "authtoken",
        "refreshtoken",
        "sessiontoken",
        "bearertoken",
        "idtoken",
        "apitoken",
        "relaytoken",
        "secrettoken",
        "csrftoken",
        "relaycode",
        "linkcode",
        "relaylinkcode",
        "signature",
        "polysignature",
        "kalshiaccesssignature",
        "xgeminisignature",
        "xpmsignature",
        "lmtssignature",
    }
)
_SENSITIVE_DETAIL_KEY_SUFFIXES = (
    "authorization",
    "apikey",
    "privatekey",
    "privkey",
    "signingkey",
    "signerkey",
    "secretkey",
    "secret",
    "passphrase",
    "password",
    "signature",
    "relaycode",
    "linkcode",
    "accesstoken",
    "authtoken",
    "refreshtoken",
    "sessiontoken",
    "relaytoken",
)


def _is_sensitive_detail_key(key: str) -> bool:
    """True when a mapping key names a secret, credential, token, relay code, or signature."""
    normalized = _KEY_NORMALIZE_RE.sub("", key.lower())
    if not normalized:
        return False
    if normalized in _SENSITIVE_DETAIL_KEYS:
        return True
    return normalized.endswith(_SENSITIVE_DETAIL_KEY_SUFFIXES)


def _redact_json(
    value: object,
    secret: Optional[str],
    depth: int = 0,
    extra_secrets: Sequence[Optional[str]] = (),
    _active: Optional[set[int]] = None,
) -> object:
    """Copy a decoded JSON value with secrets redacted from strings, keys, and sensitive fields."""
    if isinstance(value, str):
        return redact_text_secrets(value, secret, *extra_secrets)
    if not isinstance(value, (Mapping, list, tuple)):
        return value
    # Match the TypeScript SDK: count the details object as depth zero and cap only containers.
    if depth >= _MAX_DETAILS_DEPTH:
        return "[truncated]"
    active = _active if _active is not None else set()
    obj_id = id(value)
    if obj_id in active:
        return "[circular]"
    active.add(obj_id)
    try:
        if isinstance(value, (list, tuple)):
            return [
                _redact_json(item, secret, depth + 1, extra_secrets, active)
                for item in value
            ]
        out: dict[str, object] = {}
        for k, v in value.items():
            raw_key = str(k)
            redacted_key = redact_text_secrets(raw_key, secret, *extra_secrets)
            if _is_sensitive_detail_key(raw_key):
                out[redacted_key] = None if v is None else "[redacted]"
            else:
                out[redacted_key] = _redact_json(v, secret, depth + 1, extra_secrets, active)
        return out
    finally:
        active.discard(obj_id)


_TOO_EARLY_MESSAGE = (
    "HTTP 425 Too Early: the venue is paused or close-only (maintenance window). "
    "Retry after the window."
)

# Venue codes asking for an explicit wallet approval (for example POLYMARKET_MAX_PUSD_APPROVAL_REQUIRED).
_WALLET_APPROVAL_REQUIRED_CODE_RE = re.compile(r"\A[A-Z0-9]+(?:_[A-Z0-9]+)*_APPROVAL_REQUIRED\Z")
_HOSTED_WALLET_APPROVAL_MESSAGE = (
    "The venue requires an explicit wallet approval before accepting this order. No spender is "
    "verified for this response, so confirm the spender for this order in your wallet before "
    "authorizing any allowance."
)


def sanitize_error_detail(
    error: object,
    secret: Optional[str],
    status: int,
    *,
    extra_secrets: Sequence[Optional[str]] = (),
) -> Optional[dict[str, object]]:
    """Narrow a raw error envelope to the fields the funnel forwards, key redacted.

    An ALLOW-list (``code``/``message``/``retryable``/``requestId``/``exchange``/
    ``details``), so a server that ever adds internals beside them cannot leak them through a
    raised error. ``details`` retains up to 32 levels of objects and arrays. The API key
    can echo back in ANY string field: a bad-key ``code``, a ``requestId`` carrying the
    query, a venue-propagated ``exchange``, so every kept string is redacted, not just
    ``message``. ``code`` is the exception: it selects the error CLASS, so a key inside it
    drops the whole field instead of rewriting the discriminant. Malformed values are
    DROPPED rather than coerced, which lets :func:`map_api_error` fall back
    (``HTTP_<status>``, no exchange, status retryability) instead of surfacing ``'42'`` as
    a machine code.
    """
    # The execution service's trading halt is the one refusal it sends as a plain string.
    if error == "TRADING_HALTED":
        return {"code": error, "message": "trading is halted"}
    if not isinstance(error, Mapping):
        return None  # no error object (or a string/list where one belongs) -> no detail
    all_secrets = (secret, *extra_secrets)
    # The default fills in only for an ABSENT message; an explicit null keeps the plain
    # str() coercion this replaced. Container messages are bounded and redacted first.
    raw_message = error.get("message", f"HTTP {status}")
    if isinstance(raw_message, (Mapping, list, tuple)):
        raw_message = _redact_json(raw_message, secret, extra_secrets=extra_secrets)
    detail: dict[str, object] = {
        "message": redact_text_secrets(str(raw_message), *all_secrets)
    }
    # `code` is the discriminant map_api_error switches on FIRST, so it is never
    # REWRITTEN: "[redacted]_NOT_FOUND" is a machine code the platform never emits and
    # could land the caller in a different error class. A code carrying a secret is dropped
    # instead, and the mapper falls back to `HTTP_<status>`.
    code = error.get("code")
    if (
        isinstance(code, str)
        and not any(_contains_secret(code, item) for item in all_secrets)
        and redact_text_secrets(code, *all_secrets) == code
    ):
        detail["code"] = code
    for field in ("requestId", "exchange"):
        value = error.get(field)
        if isinstance(value, str):
            detail[field] = redact_text_secrets(value, *all_secrets)
    declared = error.get("retryable")
    if isinstance(declared, bool):  # a non-boolean flag is no declaration at all
        detail["retryable"] = declared
    details = error.get("details")
    if isinstance(details, Mapping):
        detail["details"] = _redact_json(details, secret, extra_secrets=extra_secrets)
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
    default_message = _TOO_EARLY_MESSAGE if status == 425 else f"HTTP {status}"
    message = (
        str(detail.get("message"))
        if detail and detail.get("message") is not None
        else default_message
    )
    exchange_raw = detail.get("exchange") if detail else None
    exchange = str(exchange_raw) if exchange_raw is not None else None
    request_id = detail.get("requestId") if detail else None

    # Server-declared retryable wins; otherwise 425/429/502/503/504 default to retryable.
    declared = detail.get("retryable") if detail else None
    if isinstance(declared, bool):
        retryable = declared
    else:
        retryable = status in (425, 429, 502, 503, 504)

    init: dict[str, object] = {
        "status": status,
        "code": code,
        "message": message,
        "retryable": retryable,
        "exchange": exchange,
        "request_id": request_id,
        "details": detail.get("details") if detail else None,
    }

    # Before the bare 402 and 403 rules below, which would tell the caller to top up credits
    # or change key scopes when only a plan change helps.
    if code == "PLAN_REQUIRED":
        return PlanRequiredError(**init)  # type: ignore[arg-type]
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
        code in ("NOT_SUPPORTED", "TRADERS_UNSUPPORTED", "ACCOUNTS_UNSUPPORTED", "BRIDGE_UNSUPPORTED")
        or status == 501
    ):
        return NotSupportedError(**init)  # type: ignore[arg-type]
    if _WALLET_APPROVAL_REQUIRED_CODE_RE.fullmatch(code):
        # The hosted envelope carries no verified spender, and its message/details may name
        # unverified spender addresses, so replace message and drop details (mirrors TS funnel).
        return WalletApprovalRequiredError(
            status=status,
            code=code,
            message=_HOSTED_WALLET_APPROVAL_MESSAGE,
            exchange=exchange,
            request_id=request_id if isinstance(request_id, str) else None,
            details=None,
        )
    if status == 404 or code in NOT_FOUND_CODES:
        return NotFoundError(**init)  # type: ignore[arg-type]
    if status == 400 or code in ("VALIDATION_ERROR", "BAD_REQUEST", "INVALID_SIGNATURE"):
        return ValidationError(**init)  # type: ignore[arg-type]
    # 503 AND a dark-feature code → FeatureDisabledError (a dark code on a non-503
    # status is not "intentionally off", it falls through to the status bucket).
    if status == 503 and code in FEATURE_DISABLED_CODES:
        # No forced True here either: 503 already defaults to retryable above, and a server
        # that explicitly says `retryable: false` is authoritative on EVERY branch.
        return FeatureDisabledError(**init)  # type: ignore[arg-type]
    if status >= 500:
        return ServerError(**init)  # type: ignore[arg-type]
    return PredictefyError(**init)  # type: ignore[arg-type]
