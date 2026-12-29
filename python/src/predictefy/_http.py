"""The single HTTP core every SDK method goes through.

URL/query building, Bearer auth, success-envelope decode, error mapping, key
redaction, the single automatic 429 retry (honoring ``Retry-After``), and the bounded retry of
a GET whose connection dropped before a response. Built on
``httpx.Client``; a custom ``transport`` and ``sleep`` are injectable for tests
(``httpx.MockTransport`` → zero network). No logging, no other dependency.
"""

from __future__ import annotations

import json
import math
import time
from datetime import datetime, timezone
from decimal import Decimal
from email.utils import parsedate_to_datetime
from typing import Any, Callable, Iterator, Mapping, NoReturn, Optional, Sequence
from urllib.parse import unquote, urlencode, urlsplit

import httpx

from .errors import (
    NetworkError,
    ValidationError,
    _MaskedSecret,
    _is_sensitive_detail_key,
    map_api_error,
    redact_text_secrets,
    redact_url_userinfo,
    sanitize_error_detail,
    validate_api_key,
)

DEFAULT_RETRY_AFTER_MS = 1_000  # the platform's rate window is one second
MAX_RETRY_AFTER_MS = 30_000  # never stall a caller longer than this
# The wait before each retry of a GET whose connection dropped, as in the TypeScript SDK.
TRANSPORT_RETRY_DELAYS_MS = (250, 750)
# A connection that dropped or never opened. Timeouts are left out: a retry would triple the wait.
_DROPPED_CONNECTION_ERRORS = (httpx.NetworkError, httpx.RemoteProtocolError)
BACKOFF_SLICE_MS = 250  # a caller that stops is noticed within this much of a Retry-After
MAX_TIMEOUT_S = 2_147_483.647  # matches TS SDK MAX_TIMER_MS (2^31 - 1 ms)
_ERROR_BODY_BYTES = 64 * 1024
_MAX_RESPONSE_BYTES = 32 * 1024 * 1024
_MAX_STREAM_LINE_BYTES = 16 * 1024 * 1024
_SENSITIVE_HEADER_NAMES = frozenset(
    {
        "authorization",
        "proxy-authorization",
        "x-api-key",
        "apikey",
        "api-key",
        "x-sx-api-key",
        "poly_api_key",
        "poly_passphrase",
        "poly_signature",
        "kalshi-access-key",
        "kalshi-access-signature",
        "x-gemini-apikey",
        "x-gemini-signature",
        "x-pm-access-key",
        "x-pm-signature",
        "lmts-api-key",
        "lmts-signature",
    }
)


def _validate_timeout(timeout: Any) -> float:
    """Require a positive finite timeout in seconds so None/NaN/Inf cannot disable deadlines."""
    if type(timeout) not in (int, float):
        raise ValidationError(
            status=400,
            code="INVALID_TIMEOUT",
            message=f"timeout must be a finite number > 0 and <= {MAX_TIMEOUT_S}",
            retryable=False,
        )
    try:
        value = float(timeout)
    except OverflowError:
        value = float("inf")
    if not math.isfinite(value) or not (0.0 < value <= MAX_TIMEOUT_S):
        raise ValidationError(
            status=400,
            code="INVALID_TIMEOUT",
            message=f"timeout must be a finite number > 0 and <= {MAX_TIMEOUT_S}",
            retryable=False,
        )
    return value


def _validate_base_url(base_url: Any) -> str:
    """Require an http(s) base URL with a valid host/port and no control characters."""
    if not isinstance(base_url, str) or not base_url.strip():
        raise ValidationError(
            status=400,
            code="INVALID_BASE_URL",
            message="base_url must be a non-empty http:// or https:// URL",
            retryable=False,
        )
    if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in base_url):
        raise ValidationError(
            status=400,
            code="INVALID_BASE_URL",
            message="base_url must not contain control characters",
            retryable=False,
        )
    stripped = base_url.strip()
    try:
        parts = urlsplit(stripped)
        port = parts.port
    except ValueError:
        raise ValidationError(
            status=400,
            code="INVALID_BASE_URL",
            message="base_url is not a valid http:// or https:// URL",
            retryable=False,
        ) from None
    if parts.scheme.lower() not in ("http", "https") or not parts.hostname or port == 0:
        raise ValidationError(
            status=400,
            code="INVALID_BASE_URL",
            message="base_url must use http:// or https:// with a valid host and port",
            retryable=False,
        )
    return stripped.rstrip("/")


def _unwrap_data(env: Mapping[str, Any]) -> Any:
    """Return ``env['data']`` or raise a typed INVALID_RESPONSE when the key is absent."""
    if not isinstance(env, Mapping) or "data" not in env:
        raise NetworkError(
            status=0,
            code="INVALID_RESPONSE",
            message="response envelope is missing 'data'",
            retryable=False,
        )
    return env["data"]


_MIN_URL_BODY_SECRET_LEN = 4


def _extract_url_secrets(url: str) -> tuple[_MaskedSecret, ...]:
    """Capture URL userinfo pieces inside _MaskedSecret wrappers for transport-error redaction."""
    if not isinstance(url, str):
        return ()
    try:
        parts = urlsplit(url.strip())
    except ValueError:
        return ()
    found: list[str] = []
    raw_userinfo, sep, _hostport = parts.netloc.rpartition("@")
    if sep and raw_userinfo and parts.password:
        for authority in (raw_userinfo, unquote(raw_userinfo)):
            if authority:
                found.append(f"{authority}@")
    for raw in (parts.username, parts.password):
        if raw:
            for candidate in (raw, unquote(raw)):
                if len(candidate) >= _MIN_URL_BODY_SECRET_LEN:
                    found.append(candidate)
    return tuple(_MaskedSecret(item) for item in dict.fromkeys(found))


def _extract_url_body_secrets(url: str) -> tuple[_MaskedSecret, ...]:
    """Capture URL password and user:pass@ authority tokens for error-body redaction.

    Bare usernames and short tokens are excluded so a short proxy username like ``u`` in
    ``https://u:secret@proxy.test`` never corrupts error codes, messages, or request IDs.
    """
    if not isinstance(url, str):
        return ()
    try:
        parts = urlsplit(url.strip())
    except ValueError:
        return ()
    found: list[str] = []
    raw_userinfo, sep, _hostport = parts.netloc.rpartition("@")
    if sep and raw_userinfo and parts.password:
        for authority in (raw_userinfo, unquote(raw_userinfo)):
            if authority:
                found.append(f"{authority}@")
    if parts.password:
        for candidate in (parts.password, unquote(parts.password)):
            if len(candidate) >= _MIN_URL_BODY_SECRET_LEN:
                found.append(candidate)
    return tuple(_MaskedSecret(item) for item in dict.fromkeys(found))


def _header_secrets(headers: Optional[Mapping[str, str]]) -> tuple[str, ...]:
    """Extract sensitive per-request header values so transport errors never echo them."""
    if not headers:
        return ()
    found: list[str] = []
    for name, value in headers.items():
        if not isinstance(name, str) or not isinstance(value, str) or not value:
            continue
        if name.lower() not in _SENSITIVE_HEADER_NAMES:
            continue
        found.append(value)
        stripped = value.strip()
        lowered = stripped.lower()
        for scheme_prefix in ("bearer ", "basic ", "token ", "apikey "):
            if lowered.startswith(scheme_prefix):
                token = stripped[len(scheme_prefix):].strip()
                if token:
                    found.append(token)
                break
    return tuple(dict.fromkeys(found))


def _body_secrets(body: Any) -> tuple[str, ...]:
    """Extract sensitive string values from an outgoing JSON body so errors never echo them."""
    if not isinstance(body, (Mapping, list, tuple)):
        return ()
    found: list[str] = []
    stack: list[tuple[Any, int]] = [(body, 0)]
    seen: set[int] = set()
    while stack:
        node, depth = stack.pop()
        if depth >= 16:
            continue
        node_id = id(node)
        if node_id in seen:
            continue
        seen.add(node_id)
        if isinstance(node, Mapping):
            for key, value in node.items():
                if isinstance(key, str) and _is_sensitive_detail_key(key):
                    if isinstance(value, str) and len(value.strip()) >= _MIN_URL_BODY_SECRET_LEN:
                        found.append(value)
                elif isinstance(value, (Mapping, list, tuple)):
                    stack.append((value, depth + 1))
        elif isinstance(node, (list, tuple)):
            for item in node:
                if isinstance(item, (Mapping, list, tuple)):
                    stack.append((item, depth + 1))
    return tuple(dict.fromkeys(found))


def _read_bounded_bytes(resp: httpx.Response, limit: int) -> Optional[bytes]:
    """Read at most ``limit`` bytes from a streaming response; return None on overflow."""
    body = bytearray()
    for chunk in resp.iter_bytes():
        remaining = limit + 1 - len(body)
        body.extend(chunk[:remaining])
        if len(body) > limit:
            return None
    return bytes(body)


async def _aread_bounded_bytes(resp: httpx.Response, limit: int) -> Optional[bytes]:
    """Async counterpart of :func:`_read_bounded_bytes`."""
    body = bytearray()
    async for chunk in resp.aiter_bytes():
        remaining = limit + 1 - len(body)
        body.extend(chunk[:remaining])
        if len(body) > limit:
            return None
    return bytes(body)


def _clamp_delay(ms: float) -> int:
    return int(min(max(ms, 0), MAX_RETRY_AFTER_MS))


def _http_date_delay_ms(header: str) -> int:
    """Delay in ms until an HTTP-date, or the default when it cannot be read."""
    try:
        parsed = parsedate_to_datetime(header)
        if parsed.tzinfo is None:
            # A date with no zone (``-0000``) is UTC by RFC 7231, never the local zone.
            parsed = parsed.replace(tzinfo=timezone.utc)
        return _clamp_delay(parsed.timestamp() * 1000 - time.time() * 1000)
    except (TypeError, ValueError, OverflowError, OSError):
        return DEFAULT_RETRY_AFTER_MS


def parse_retry_after(header: Optional[str]) -> int:
    """Parse a ``Retry-After`` header (delta-seconds or HTTP-date) into a clamped ms delay.

    Non-finite or negative seconds and unreadable dates fall back to the default delay.
    """
    if header:
        try:
            secs = float(header)
        except ValueError:
            return _http_date_delay_ms(header)
        if math.isfinite(secs) and secs >= 0:
            return _clamp_delay(secs * 1000)
    return DEFAULT_RETRY_AFTER_MS


def _refuse_json_constant(token: str) -> NoReturn:
    raise ValueError(f"{token} is not JSON")


def _json_object(content: bytes | bytearray) -> Optional[dict[str, Any]]:
    """The response body as a JSON object, or None when no envelope can be decoded."""
    try:
        # Python also reads NaN and Infinity, which are not JSON and which the TS SDK refuses.
        body: Any = json.loads(content, parse_constant=_refuse_json_constant)
    except Exception:  # noqa: BLE001 - any decode failure is "no envelope"
        return None
    return body if isinstance(body, dict) else None


def _stream_error_envelope(resp: httpx.Response) -> Optional[dict[str, Any]]:
    raw = _read_bounded_bytes(resp, _ERROR_BODY_BYTES)
    return _json_object(raw) if raw is not None else None


# Sentinel for "no pre-parsed envelope": None is not usable, because a body that is not
# a JSON object legitimately PARSES to None.
_UNPARSED: Any = object()


def _declared_not_retryable(envelope: Optional[dict[str, Any]]) -> bool:
    """True only when the envelope EXPLICITLY declares ``error.retryable: false``.

    The server's flag is AUTHORITATIVE over the status code (the platform's own agent
    guidance): a 429 it calls non-retryable cannot be fixed by replaying. Absent, null,
    or non-boolean is NOT a declaration — those keep today's status fallback (429 →
    retryable), so an edge/proxy 429 with no envelope is still retried once.
    """
    if envelope is None:
        return False
    error = envelope.get("error")
    return isinstance(error, Mapping) and error.get("retryable") is False


def _is_non_finite(value: Any) -> bool:
    """True for a NaN or infinite float or Decimal."""
    if isinstance(value, Decimal):
        return not value.is_finite()  # math.isfinite raises ValueError on sNaN
    return isinstance(value, float) and not math.isfinite(value)


def _assert_finite_body(body: Any) -> None:
    """Refuse NaN and Infinity anywhere in a JSON request body before sending any request.

    Matches the TypeScript SDK encodeBody guard: Python's json.dumps allows NaN/Infinity by
    default and would otherwise emit invalid JSON on the wire.
    """
    stack: list[tuple[str, Any]] = [("body", body)]
    seen: set[int] = set()
    while stack:
        label, value = stack.pop()
        if _is_non_finite(value):
            raise ValidationError(
                status=400,
                code="INVALID_BODY_PARAM",
                message=f"body field {label} must be a finite number",
                retryable=False,
            )
        if isinstance(value, Mapping):
            obj_id = id(value)
            if obj_id in seen:
                continue
            seen.add(obj_id)
            for key, item in value.items():
                if _is_non_finite(key):
                    raise ValidationError(
                        status=400,
                        code="INVALID_BODY_PARAM",
                        message=f"body field {label} has a non-finite key",
                        retryable=False,
                    )
                stack.append((str(key), item))
        elif isinstance(value, (list, tuple)):
            obj_id = id(value)
            if obj_id in seen:
                continue
            seen.add(obj_id)
            for item in value:
                stack.append((label, item))


def _build_query(query: Optional[Mapping[str, Any]]) -> Optional[dict[str, Any]]:
    """Select params: skip None, datetime -> ISO, everything else passes through
    (``_query_text`` renders it). NaN and Infinity are refused, as in the TS SDK: a
    route can read "nan" as unset and silently drop the caller's bound."""
    if not query:
        return None
    out: dict[str, Any] = {}
    for key, value in query.items():
        if value is None:
            continue
        if isinstance(value, (list, tuple)):
            normalized: list[Any] = []
            for item in value:
                if item is None:
                    continue
                if _is_non_finite(item):
                    raise ValidationError(
                        status=400,
                        code="INVALID_QUERY_PARAM",
                        message=f"query parameter {key} must be a finite number",
                        retryable=False,
                    )
                normalized.append(item.isoformat() if isinstance(item, datetime) else item)
            if normalized:
                out[key] = normalized
            continue
        if _is_non_finite(value):
            raise ValidationError(
                status=400,
                code="INVALID_QUERY_PARAM",
                message=f"query parameter {key} must be a finite number",
                retryable=False,
            )
        out[key] = value.isoformat() if isinstance(value, datetime) else value
    return out or None


def _query_text(value: Any) -> str:
    """One query value as sent, matching the TS SDK: ``True`` is ``true`` and ``5.0`` is ``5``.

    The server refuses a close bound with a decimal point, such as ``1791158400000.0``.
    """
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, float):
        if value == 0:
            return "0"
        # JS uses fixed notation from 1e-6 up to 1e21 and never pads exponents.
        text = str(value)
        if "e" in text:
            if 1e-6 <= abs(value) < 1e21:
                return format(Decimal(text), "f")
            return text.replace("e-0", "e-")
        return text.removesuffix(".0")
    return str(value)


def _with_query(path: str, query: Optional[Mapping[str, Any]]) -> str:
    """``path`` plus its query string, byte-identical to the TS SDK's URLSearchParams.

    Encoded here, not by httpx: httpx 0.27 leaves ``%2F`` inside a value alone, so the server
    would read the id ``a%2Fb`` as ``a/b`` and answer for a different market.
    """
    pairs = [
        (key, _query_text(item))
        for key, value in (_build_query(query) or {}).items()
        for item in (value if isinstance(value, (list, tuple)) else (value,))
    ]
    encoded = urlencode(pairs, safe="*").replace("~", "%7E")
    return f"{path}?{encoded}" if encoded else path


def _assert_safe_path(path: str) -> None:
    """Refuse a path that names no resource or that httpx would rewrite, as the TS SDK does.

    ``quote()`` leaves ``.`` and ``..`` as they are, and httpx resolves ``/orders/../cancel`` to a
    SIBLING route that carries the same key. An empty, blank, padded, control-character, or
    unquoted query/fragment id selects the wrong route or none. Each segment is checked raw for
    unquoted ``?``/``#`` and decoded for path/control-character safety.
    """
    root, *segments = path.split("/")
    has_unquoted_delimiter = any("?" in seg or "#" in seg for seg in segments)
    decoded = [unquote(segment) for segment in segments]
    if (
        root
        or not segments
        or has_unquoted_delimiter
        or any(
            s in ("", ".", "..")
            or s.strip() != s
            or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in s)
            for s in decoded
        )
    ):
        raise ValidationError(
            status=400,
            code="INVALID_PATH_SEGMENT",
            message=(
                "request path has an empty, blank, padded, control-character, unquoted "
                "query/fragment, or dot (. or ..) segment; check the ids"
            ),
            retryable=False,
        )


class HttpClient:
    """Perform one API call and return the raw success envelope (callers unwrap)."""

    def __init__(
        self,
        *,
        base_url: str,
        api_key: Optional[str] = None,
        retry_on_429: bool = True,
        transport: Optional[httpx.BaseTransport] = None,
        sleep: Optional[Callable[[int], None]] = None,
        timeout: float = 30.0,
    ) -> None:
        validated_key = validate_api_key(api_key)
        validated_timeout = _validate_timeout(timeout)
        validated_base_url = _validate_base_url(base_url)
        self._api_key: Optional[_MaskedSecret] = _MaskedSecret(validated_key) if validated_key else None
        self._url_secrets: tuple[_MaskedSecret, ...] = _extract_url_secrets(validated_base_url)
        self._url_body_secrets: tuple[_MaskedSecret, ...] = _extract_url_body_secrets(validated_base_url)
        self._retry_on_429 = retry_on_429
        self._sleep = sleep or (lambda ms: time.sleep(ms / 1000))
        # Imported here, not at module top: the package __init__ sets __version__ only after
        # importing the client, which imports this module, so it does not exist yet up there.
        from . import __version__

        # The ops dashboard counts adoption by client from the start of this header; httpx
        # would otherwise send its own python-httpx/<v>. A per-request header still wins.
        headers = {"accept": "application/json", "user-agent": f"predictefy-python/{__version__}"}
        if validated_key:
            headers["authorization"] = f"Bearer {validated_key}"
        self._client = httpx.Client(
            base_url=validated_base_url,
            headers=headers,
            transport=transport,
            timeout=validated_timeout,
            follow_redirects=False,
        )

    def __repr__(self) -> str:
        key_state = "'***'" if self._api_key is not None else "None"
        safe_url = redact_url_userinfo(str(self._client.base_url))
        return f"HttpClient(base_url={safe_url!r}, api_key={key_state})"

    def _raw_api_key(self) -> Optional[str]:
        return self._api_key.reveal() if self._api_key is not None else None

    def close(self) -> None:
        self._client.close()

    def request(
        self,
        method: str,
        path: str,
        *,
        query: Optional[Mapping[str, Any]] = None,
        body: Any = None,
        headers: Optional[Mapping[str, str]] = None,
        retry_on_429: Optional[bool] = None,
        should_stop: Optional[Callable[[], bool]] = None,
    ) -> dict[str, Any]:
        """Send the request, auto-retrying a GET once on 429 (honoring Retry-After).

        A GET whose connection drops before a response is also retried, up to twice. A timeout,
        a drop while reading the body and every other method are not.

        POSTs are NEVER auto-retried by default: a POST can hit an upstream 429 AFTER
        partial route work (a live batch fan-out) or a credit debit, so replay could
        double both. Pass ``retry_on_429`` to override per call.

        ``headers`` adds per-request headers (the execution routes' ``Idempotency-Key``)
        on top of the client-wide accept/authorization pair.

        ``should_stop`` is consulted before and DURING the backoff: a caller that has
        stopped gets the rate-limit error rather than sitting out Retry-After and having
        another request issued on its behalf.
        """
        _assert_safe_path(path)
        retry = retry_on_429 if retry_on_429 is not None else (method == "GET" and self._retry_on_429)
        url = _with_query(path, query)
        kwargs: dict[str, Any] = {}
        body_secrets: tuple[str, ...] = ()
        if body is not None:
            _assert_finite_body(body)
            body_secrets = _body_secrets(body)
            kwargs["json"] = body
        if headers:
            kwargs["headers"] = dict(headers)

        attempt = 0
        drops = 0  # counted apart from `attempt`, so a drop never spends the 429 retry
        while True:
            retry_delay: Optional[int] = None
            responded = False
            try:
                with self._client.stream(method, url, **kwargs) as resp:
                    responded = True
                    # ONE automatic retry on 429, honoring Retry-After (gating decided above).
                    if resp.status_code == 429 and retry and attempt == 0:
                        # Read the bounded envelope FIRST: a server-declared `retryable: false`
                        # ends the call here (one request, no backoff) instead of replaying
                        # something the server already said cannot succeed.
                        envelope = _stream_error_envelope(resp)
                        if _declared_not_retryable(envelope):
                            self._raise_api_error(
                                resp, envelope, headers=headers, extra_secrets=body_secrets
                            )
                        retry_delay = parse_retry_after(resp.headers.get("retry-after"))
                    elif resp.is_success:
                        raw = _read_bounded_bytes(resp, _MAX_RESPONSE_BYTES)
                        if raw is None:
                            raise NetworkError(
                                status=resp.status_code,
                                code="RESPONSE_TOO_LARGE",
                                message=(
                                    "response body exceeded maximum size of "
                                    f"{_MAX_RESPONSE_BYTES} bytes"
                                ),
                                retryable=False,
                                request_id=self._header_request_id(
                                    resp, headers=headers, extra_secrets=body_secrets
                                ),
                            )
                        if body_secrets:
                            return self._decode(
                                resp,
                                _json_object(raw),
                                headers=headers,
                                extra_secrets=body_secrets,
                            )
                        return self._decode(resp, _json_object(raw), headers=headers)
                    else:
                        self._raise_api_error(
                            resp,
                            _stream_error_envelope(resp),
                            headers=headers,
                            extra_secrets=body_secrets,
                        )
            except httpx.HTTPError as err:
                if (
                    method == "GET"
                    and not responded
                    and isinstance(err, _DROPPED_CONNECTION_ERRORS)
                    and drops < len(TRANSPORT_RETRY_DELAYS_MS)
                    and self._backoff(TRANSPORT_RETRY_DELAYS_MS[drops], should_stop)
                ):
                    drops += 1
                    continue
                # `from None`, not `from err`: a chained cause is rendered by
                # traceback.format_exception(), and the driver's own message is unredacted.
                raise self._transport_error(
                    err, method=method, headers=headers, extra_secrets=body_secrets
                ) from None
            assert retry_delay is not None
            if self._backoff(retry_delay, should_stop):
                attempt += 1
                drops = 0  # the repeated request gets its own budget, as in the TS SDK
                continue
            # Stopped before or during the backoff: raise the rate limit using the already-parsed
            # envelope without re-parsing or replaying.
            self._raise_api_error(resp, envelope, headers=headers, extra_secrets=body_secrets)

    def _backoff(self, ms: int, should_stop: Optional[Callable[[], bool]]) -> bool:
        """Wait out a retry delay; False when ``should_stop`` says to give up instead.

        Without a predicate this is exactly the injected sleep, called once. With one the
        wait is SLICED, because httpx cannot cancel a wait from another thread and a stop
        set during a 30s Retry-After must not be sat out.
        """
        if should_stop is None:
            self._sleep(ms)
            return True
        remaining = ms
        while remaining > 0:
            if should_stop():
                return False
            step = min(remaining, BACKOFF_SLICE_MS)
            self._sleep(step)
            remaining -= step
        return not should_stop()

    def stream_lines(
        self,
        method: str,
        path: str,
        *,
        query: Optional[Mapping[str, Any]] = None,
        headers: Optional[Mapping[str, str]] = None,
        retry_on_429: Optional[bool] = None,
    ) -> Iterator[str]:
        """Stream an ``application/x-ndjson`` body line by line (no whole-body buffering).

        ``request()`` cannot serve NDJSON: it always calls ``resp.json()`` and demands a
        success envelope. This path keeps everything else identical — same auth, same
        query building, same typed errors, same ONE automatic 429 retry — and differs only
        in what it does with a 2xx body: it yields the decoded lines instead of a dict.
        That retry honors the same authoritative envelope flag as ``request()``: a 429
        declaring ``retryable: false`` raises immediately, with no backoff and no replay.

        Non-2xx bodies up to 64 KiB use the same envelope decode as ``request()``.
        Larger bodies fall back to status-based error handling. Blank lines are skipped:
        NDJSON has none, and a body's trailing newline must not look like a row.

        The response stays open for as long as the caller iterates; abandoning the
        generator closes it (the ``with`` block unwinds on ``GeneratorExit``).
        """
        _assert_safe_path(path)
        retry = retry_on_429 if retry_on_429 is not None else (method == "GET" and self._retry_on_429)
        url = _with_query(path, query)
        kwargs: dict[str, Any] = {}
        if headers:
            kwargs["headers"] = dict(headers)

        attempt = 0
        drops = 0
        delay = DEFAULT_RETRY_AFTER_MS
        while True:
            responded = False
            try:
                with self._client.stream(method, url, **kwargs) as resp:
                    responded = True
                    # ONE automatic retry on 429, honoring Retry-After (gating as above).
                    if resp.status_code == 429 and retry and attempt == 0:
                        envelope = _stream_error_envelope(resp)
                        if _declared_not_retryable(envelope):
                            self._raise_api_error(resp, envelope, headers=headers)
                        delay = parse_retry_after(resp.headers.get("retry-after"))
                    else:
                        if not resp.is_success:
                            self._raise_api_error(
                                resp, _stream_error_envelope(resp), headers=headers
                            )
                        yield from self._iter_bounded_lines(resp, headers=headers)
                        return
            except httpx.HTTPError as err:
                if (
                    method == "GET"
                    and not responded
                    and isinstance(err, _DROPPED_CONNECTION_ERRORS)
                    and drops < len(TRANSPORT_RETRY_DELAYS_MS)
                ):
                    self._sleep(TRANSPORT_RETRY_DELAYS_MS[drops])
                    drops += 1
                    continue
                # `from None`, not `from err`: a chained cause is rendered by
                # traceback.format_exception(), and the driver's own message is unredacted.
                raise self._transport_error(err, method=method, headers=headers) from None
            self._sleep(delay)
            attempt += 1
            drops = 0

    def _iter_bounded_lines(
        self, resp: httpx.Response, *, headers: Optional[Mapping[str, str]] = None
    ) -> Iterator[str]:
        """Yield non-empty NDJSON lines while capping each line to avoid unbounded buffering."""
        encoding = resp.encoding or "utf-8"
        buf = bytearray()
        for chunk in resp.iter_bytes():
            start = 0
            while True:
                nl = chunk.find(b"\n", start)
                if nl == -1:
                    tail = chunk[start:]
                    if len(buf) + len(tail) > _MAX_STREAM_LINE_BYTES:
                        raise NetworkError(
                            status=resp.status_code,
                            code="RESPONSE_TOO_LARGE",
                            message=(
                                "streamed line exceeded maximum size of "
                                f"{_MAX_STREAM_LINE_BYTES} bytes"
                            ),
                            retryable=False,
                            request_id=self._header_request_id(resp, headers=headers),
                        )
                    buf.extend(tail)
                    break
                segment = chunk[start:nl]
                if len(buf) + len(segment) > _MAX_STREAM_LINE_BYTES:
                    raise NetworkError(
                        status=resp.status_code,
                        code="RESPONSE_TOO_LARGE",
                        message=(
                            "streamed line exceeded maximum size of "
                            f"{_MAX_STREAM_LINE_BYTES} bytes"
                        ),
                        retryable=False,
                        request_id=self._header_request_id(resp, headers=headers),
                    )
                if buf:
                    buf.extend(segment)
                    raw_line = bytes(buf)
                    buf.clear()
                else:
                    raw_line = segment
                if raw_line.endswith(b"\r"):
                    raw_line = raw_line[:-1]
                if raw_line:
                    yield raw_line.decode(encoding, errors="replace")
                start = nl + 1
        if buf:
            if buf.endswith(b"\r"):
                del buf[-1:]
            if buf:
                yield bytes(buf).decode(encoding, errors="replace")

    def _decode(
        self,
        resp: httpx.Response,
        envelope: Any = _UNPARSED,
        *,
        headers: Optional[Mapping[str, str]] = None,
        extra_secrets: Sequence[str] = (),
    ) -> dict[str, Any]:
        """Unwrap a success envelope, or funnel a server-shaped failure into a typed error.

        ``envelope`` carries the ALREADY-parsed body when a caller has one (the 429
        pre-check), so no response is ever JSON-parsed twice.
        """
        if envelope is _UNPARSED:
            envelope = _json_object(resp.content)

        if resp.is_success and envelope is not None and envelope.get("success") is True:
            return envelope
        # A 2xx carrying {success:false} is still a server-shaped error - fall through
        # so its code/message survive. Only a 2xx that is NEITHER a success envelope
        # nor an error envelope is an unexpected body.
        if resp.is_success and (envelope is None or envelope.get("success") is not False):
            raise NetworkError(
                status=resp.status_code,
                code="INVALID_RESPONSE",
                message="unexpected response body from API",
                retryable=False,
                request_id=self._header_request_id(
                    resp, headers=headers, extra_secrets=extra_secrets
                ),
            )
        self._raise_api_error(resp, envelope, headers=headers, extra_secrets=extra_secrets)

    def _raise_api_error(
        self,
        resp: httpx.Response,
        envelope: Optional[dict[str, Any]],
        *,
        headers: Optional[Mapping[str, str]] = None,
        extra_secrets: Sequence[str] = (),
    ) -> NoReturn:
        """Map a server-shaped failure onto the typed hierarchy (shared with ``stream_lines``)."""
        # Never swallow the body's code/message - map them onto the funnel. The sanitizer
        # allow-lists the forwarded fields and redacts secrets from ALL of them (they can echo
        # back in `code`/`requestId`/`exchange`/`details`, not just `message`).
        error = envelope.get("error") if envelope is not None else None
        extra = (
            *(s.reveal() for s in self._url_body_secrets),
            *_header_secrets(headers),
            *extra_secrets,
        )
        detail = (
            sanitize_error_detail(
                error, self._raw_api_key(), resp.status_code, extra_secrets=extra
            )
            or {}
        )
        if not detail.get("requestId"):  # a proxy page or an older envelope: use the header
            detail["requestId"] = self._header_request_id(
                resp, headers=headers, extra_secrets=extra_secrets
            )
        retry_after_ms = (
            parse_retry_after(resp.headers.get("retry-after")) if resp.status_code == 429 else None
        )
        raise map_api_error(resp.status_code, detail, retry_after_ms=retry_after_ms)

    def _header_request_id(
        self,
        resp: httpx.Response,
        *,
        headers: Optional[Mapping[str, str]] = None,
        extra_secrets: Sequence[str] = (),
    ) -> Optional[str]:
        value = resp.headers.get("x-request-id")
        if not value:
            return None
        secrets = (
            self._raw_api_key(),
            *(s.reveal() for s in self._url_body_secrets),
            *_header_secrets(headers),
            *extra_secrets,
        )
        return redact_text_secrets(value, *secrets)

    def _redact(self, text: str, *, extra_secrets: Sequence[str] = ()) -> str:
        secrets = [self._raw_api_key(), *(s.reveal() for s in self._url_secrets), *extra_secrets]
        return redact_text_secrets(text, *secrets)

    def _transport_error(
        self,
        err: httpx.HTTPError,
        *,
        method: str,
        headers: Optional[Mapping[str, str]] = None,
        extra_secrets: Sequence[str] = (),
    ) -> NetworkError:
        """Map a transport or timeout failure onto NetworkError with write-safety semantics."""
        replayable = method == "GET"
        redacted = self._redact(
            f"request failed: {err}", extra_secrets=(*_header_secrets(headers), *extra_secrets)
        )
        if isinstance(err, httpx.TimeoutException):
            suffix = (
                ""
                if replayable
                else "; the server may have processed it, so check its state before retrying"
            )
            return NetworkError(
                status=0,
                code="REQUEST_TIMEOUT",
                message=f"{redacted}{suffix}",
                retryable=replayable,
            )
        ambiguous_write = (not replayable) and not isinstance(err, httpx.ConnectError)
        suffix = (
            "; the server may have processed it, so check its state before retrying"
            if ambiguous_write
            else ""
        )
        return NetworkError(
            status=0,
            code="NETWORK_ERROR",
            message=f"{redacted}{suffix}",
            retryable=replayable,
        )
