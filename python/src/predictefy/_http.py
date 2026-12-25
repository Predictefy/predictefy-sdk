"""The single HTTP core every SDK method goes through.

URL/query building, Bearer auth, success-envelope decode, error mapping, key
redaction, and the single automatic 429 retry (honoring ``Retry-After``). Built on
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
from typing import Any, Callable, Iterator, Mapping, NoReturn, Optional
from urllib.parse import unquote

import httpx

from .errors import NetworkError, ValidationError, map_api_error, redact_secret, sanitize_error_detail

DEFAULT_RETRY_AFTER_MS = 1_000  # the platform's rate window is one second
MAX_RETRY_AFTER_MS = 30_000  # never stall a caller longer than this
BACKOFF_SLICE_MS = 250  # a caller that stops is noticed within this much of a Retry-After
_ERROR_BODY_BYTES = 64 * 1024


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


def _json_object(content: bytes | bytearray) -> Optional[dict[str, Any]]:
    """The response body as a JSON object, or None when no envelope can be decoded."""
    try:
        body: Any = json.loads(content)
    except Exception:  # noqa: BLE001 - any decode failure is "no envelope"
        return None
    return body if isinstance(body, dict) else None


def _stream_error_envelope(resp: httpx.Response) -> Optional[dict[str, Any]]:
    body = bytearray()
    for chunk in resp.iter_bytes():
        # One extra byte detects overflow. The stream context closes any unread body.
        remaining = _ERROR_BODY_BYTES + 1 - len(body)
        body.extend(chunk[:remaining])
        if len(body) > _ERROR_BODY_BYTES:
            return None
    return _json_object(body)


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


def _build_query(query: Optional[Mapping[str, Any]]) -> Optional[dict[str, Any]]:
    """Serialize params: skip None, datetime → ISO, everything else passes through
    (httpx renders bool → 'true'/'false'). NaN and Infinity are refused, as in the TS SDK: a
    route can read "nan" as unset and silently drop the caller's bound."""
    if not query:
        return None
    out: dict[str, Any] = {}
    for key, value in query.items():
        if value is None:
            continue
        items = value if isinstance(value, (list, tuple)) else (value,)
        if any(_is_non_finite(item) for item in items):
            raise ValidationError(
                status=400,
                code="INVALID_QUERY_PARAM",
                message=f"query parameter {key} must be a finite number",
                retryable=False,
            )
        out[key] = value.isoformat() if isinstance(value, datetime) else value
    return out or None


def _assert_safe_path(path: str) -> None:
    """Refuse a path that names no resource or that httpx would rewrite, as the TS SDK does.

    ``quote()`` leaves ``.`` and ``..`` as they are, and httpx resolves ``/orders/../cancel`` to a
    SIBLING route that carries the same key. An empty, blank or padded id selects a list route or
    none. Each segment is checked decoded, as a URL parser reads it.
    """
    root, *segments = path.split("/")
    decoded = [unquote(segment) for segment in segments]
    if root or any(s in ("", ".", "..") or s.strip() != s for s in decoded):
        raise ValidationError(
            status=400,
            code="INVALID_PATH_SEGMENT",
            message="request path has an empty, blank, padded or dot (. or ..) segment; check the ids",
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
        self._api_key = api_key
        self._retry_on_429 = retry_on_429
        self._sleep = sleep or (lambda ms: time.sleep(ms / 1000))
        # Imported here, not at module top: the package __init__ sets __version__ only after
        # importing the client, which imports this module, so it does not exist yet up there.
        from . import __version__

        # The ops dashboard counts adoption by client from the start of this header; httpx
        # would otherwise send its own python-httpx/<v>. A per-request header still wins.
        headers = {"accept": "application/json", "user-agent": f"predictefy-python/{__version__}"}
        if api_key:
            headers["authorization"] = f"Bearer {api_key}"
        self._client = httpx.Client(
            base_url=base_url.rstrip("/"),
            headers=headers,
            transport=transport,
            timeout=timeout,
            follow_redirects=False,
        )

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
        params = _build_query(query)
        kwargs: dict[str, Any] = {}
        if params is not None:
            kwargs["params"] = params
        if body is not None:
            kwargs["json"] = body
        if headers:
            kwargs["headers"] = dict(headers)

        attempt = 0
        while True:
            try:
                resp = self._client.request(method, path, **kwargs)
            except httpx.HTTPError as err:  # transport failure — wrap + redact the key
                # `from None`, not `from err`: a chained cause is RENDERED by
                # traceback.format_exception(), and the driver's own message is unredacted.
                # The wrapper already carries that text, redacted, so nothing is lost.
                raise NetworkError(
                    status=0,
                    code="NETWORK_ERROR",
                    message=self._redact(f"request failed: {err}"),
                    retryable=True,
                ) from None
            envelope: Any = _UNPARSED  # only the 429 pre-check below parses eagerly
            # ONE automatic retry on 429, honoring Retry-After (gating decided above).
            if resp.status_code == 429 and retry and attempt == 0:
                # Read the envelope FIRST: a server-declared `retryable: false` ends the
                # call here (one request, no backoff) instead of replaying something the
                # server already said cannot succeed. httpx buffered this body, so the
                # parse is free; it is handed on so the raise path never parses twice.
                envelope = _json_object(resp.content)
                if _declared_not_retryable(envelope):
                    self._raise_api_error(resp, envelope)
                delay = parse_retry_after(resp.headers.get("retry-after"))
                if self._backoff(delay, should_stop):
                    attempt += 1
                    continue
                # Stopped before or during the backoff: fall through and raise the rate
                # limit instead of retrying for a caller that has gone away — handing on
                # the envelope this branch already parsed.
            return self._decode(resp, envelope)

    def _backoff(self, ms: int, should_stop: Optional[Callable[[], bool]]) -> bool:
        """Wait out a Retry-After; False when ``should_stop`` says to give up instead.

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
        retry = retry_on_429 if retry_on_429 is not None else (method == "GET" and self._retry_on_429)
        params = _build_query(query)
        kwargs: dict[str, Any] = {}
        if params is not None:
            kwargs["params"] = params
        if headers:
            kwargs["headers"] = dict(headers)

        attempt = 0
        delay = DEFAULT_RETRY_AFTER_MS
        while True:
            try:
                with self._client.stream(method, path, **kwargs) as resp:
                    # ONE automatic retry on 429, honoring Retry-After (gating as above).
                    if resp.status_code == 429 and retry and attempt == 0:
                        envelope = _stream_error_envelope(resp)
                        if _declared_not_retryable(envelope):
                            self._raise_api_error(resp, envelope)
                        delay = parse_retry_after(resp.headers.get("retry-after"))
                    else:
                        if not resp.is_success:
                            self._raise_api_error(resp, _stream_error_envelope(resp))
                        for line in resp.iter_lines():
                            if line:
                                yield line
                        return
            except httpx.HTTPError as err:  # transport failure — wrap + redact the key
                # `from None`, not `from err`: a chained cause is RENDERED by
                # traceback.format_exception(), and the driver's own message is unredacted.
                # The wrapper already carries that text, redacted, so nothing is lost.
                raise NetworkError(
                    status=0,
                    code="NETWORK_ERROR",
                    message=self._redact(f"request failed: {err}"),
                    retryable=True,
                ) from None
            self._sleep(delay)
            attempt += 1

    def _decode(self, resp: httpx.Response, envelope: Any = _UNPARSED) -> dict[str, Any]:
        """Unwrap a success envelope, or funnel a server-shaped failure into a typed error.

        ``envelope`` carries the ALREADY-parsed body when a caller has one (the 429
        pre-check), so no response is ever JSON-parsed twice.
        """
        if envelope is _UNPARSED:
            envelope = _json_object(resp.content)

        if resp.is_success and envelope is not None and envelope.get("success") is True:
            return envelope
        # A 2xx carrying {success:false} is still a server-shaped error — fall through
        # so its code/message survive. Only a 2xx that is NEITHER a success envelope
        # nor an error envelope is an unexpected body.
        if resp.is_success and (envelope is None or envelope.get("success") is not False):
            raise NetworkError(
                status=resp.status_code,
                code="INVALID_RESPONSE",
                message="unexpected response body from API",
                retryable=False,
            )
        self._raise_api_error(resp, envelope)

    def _raise_api_error(
        self, resp: httpx.Response, envelope: Optional[dict[str, Any]]
    ) -> NoReturn:
        """Map a server-shaped failure onto the typed hierarchy (shared with ``stream_lines``)."""
        # Never swallow the body's code/message — map them onto the funnel. The sanitizer
        # allow-lists the forwarded fields and redacts the key from ALL of them (it can echo
        # back in `code`/`requestId`/`exchange`, not just `message`).
        error = envelope.get("error") if envelope is not None else None
        detail = sanitize_error_detail(error, self._api_key, resp.status_code)
        retry_after_ms = (
            parse_retry_after(resp.headers.get("retry-after")) if resp.status_code == 429 else None
        )
        raise map_api_error(resp.status_code, detail, retry_after_ms=retry_after_ms)

    def _redact(self, text: str) -> str:
        return redact_secret(text, self._api_key)
