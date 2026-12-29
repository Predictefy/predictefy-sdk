"""``AsyncPredictefyClient``: the async REST client. It serves ``client.agents`` only, so far.

    async with AsyncPredictefyClient(api_key="pk_...") as client:
        page = await client.agents.list_templates()

Use :class:`Predictefy` for every other REST route and ``AsyncPredictefyStream`` for live data.
"""

from __future__ import annotations

import asyncio
import os
from typing import Any, Awaitable, Callable, Mapping, Optional

import httpx

from ._http import (
    _DROPPED_CONNECTION_ERRORS,
    _ERROR_BODY_BYTES,
    _MAX_RESPONSE_BYTES,
    TRANSPORT_RETRY_DELAYS_MS,
    HttpClient,
    _aread_bounded_bytes,
    _assert_finite_body,
    _assert_safe_path,
    _body_secrets,
    _declared_not_retryable,
    _extract_url_body_secrets,
    _extract_url_secrets,
    _json_object,
    _validate_base_url,
    _validate_timeout,
    _with_query,
    parse_retry_after,
)
from .errors import NetworkError, _MaskedSecret, redact_url_userinfo, validate_api_key


class AsyncHttpClient:
    """:class:`HttpClient` on ``httpx.AsyncClient``: same auth, errors and GET retries."""

    # Borrowed, not copied, so decoding, error mapping and key redaction cannot drift apart.
    _decode = HttpClient._decode
    _raise_api_error = HttpClient._raise_api_error
    _header_request_id = HttpClient._header_request_id
    _redact = HttpClient._redact
    _raw_api_key = HttpClient._raw_api_key
    _transport_error = HttpClient._transport_error

    def __init__(
        self,
        *,
        base_url: str,
        api_key: Optional[str] = None,
        retry_on_429: bool = True,
        transport: Optional[httpx.AsyncBaseTransport] = None,
        sleep: Optional[Callable[[int], Awaitable[None]]] = None,
        timeout: float = 30.0,
    ) -> None:
        from . import __version__  # set only after the package imports this module

        validated_key = validate_api_key(api_key)
        validated_timeout = _validate_timeout(timeout)
        validated_base_url = _validate_base_url(base_url)
        self._api_key: Optional[_MaskedSecret] = _MaskedSecret(validated_key) if validated_key else None
        self._url_secrets: tuple[_MaskedSecret, ...] = _extract_url_secrets(validated_base_url)
        self._url_body_secrets: tuple[_MaskedSecret, ...] = _extract_url_body_secrets(validated_base_url)
        self._retry_on_429 = retry_on_429
        self._sleep = sleep or (lambda ms: asyncio.sleep(ms / 1000))
        headers = {"accept": "application/json", "user-agent": f"predictefy-python/{__version__}"}
        if validated_key:
            headers["authorization"] = f"Bearer {validated_key}"
        self._client = httpx.AsyncClient(
            base_url=validated_base_url,
            headers=headers,
            transport=transport,
            timeout=validated_timeout,
            follow_redirects=False,
        )

    def __repr__(self) -> str:
        key_state = "'***'" if self._api_key is not None else "None"
        safe_url = redact_url_userinfo(str(self._client.base_url))
        return f"AsyncHttpClient(base_url={safe_url!r}, api_key={key_state})"

    async def close(self) -> None:
        await self._client.aclose()

    async def request(
        self,
        method: str,
        path: str,
        *,
        query: Optional[Mapping[str, Any]] = None,
        body: Any = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> dict[str, Any]:
        """Send the request. Only a GET is retried: once on a 429 that the server lets us retry.

        A GET whose connection drops before a response is also retried, up to twice. A timeout and
        a drop while reading the body are not.
        """
        _assert_safe_path(path)
        body_secrets: tuple[str, ...] = ()
        if body is not None:
            _assert_finite_body(body)
            body_secrets = _body_secrets(body)
        url = _with_query(path, query)
        retry = method == "GET" and self._retry_on_429
        drops = 0  # counted apart from `retry`, so a drop never spends the 429 retry
        while True:
            retry_delay: Optional[int] = None
            responded = False
            try:
                async with self._client.stream(
                    method, url, json=body, headers=headers
                ) as resp:
                    responded = True
                    if resp.status_code == 429 and retry:
                        raw = await _aread_bounded_bytes(resp, _ERROR_BODY_BYTES)
                        envelope = _json_object(raw) if raw is not None else None
                        if _declared_not_retryable(envelope):
                            self._raise_api_error(
                                resp, envelope, headers=headers, extra_secrets=body_secrets
                            )
                        retry_delay = parse_retry_after(resp.headers.get("retry-after"))
                    elif resp.is_success:
                        raw = await _aread_bounded_bytes(resp, _MAX_RESPONSE_BYTES)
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
                        raw = await _aread_bounded_bytes(resp, _ERROR_BODY_BYTES)
                        envelope = _json_object(raw) if raw is not None else None
                        self._raise_api_error(
                            resp, envelope, headers=headers, extra_secrets=body_secrets
                        )
            except httpx.HTTPError as err:
                if (
                    method != "GET"
                    or responded
                    or not isinstance(err, _DROPPED_CONNECTION_ERRORS)
                    or drops >= len(TRANSPORT_RETRY_DELAYS_MS)
                ):
                    # `from None`: a chained cause would print the driver's unredacted message.
                    raise self._transport_error(
                        err, method=method, headers=headers, extra_secrets=body_secrets
                    ) from None
                retry_delay = TRANSPORT_RETRY_DELAYS_MS[drops]
                drops += 1
            else:
                retry = False
                drops = 0  # the repeated request gets its own budget, as in the sync client
            assert retry_delay is not None
            await self._sleep(retry_delay)


class AsyncPredictefyClient:
    """The async hosted API client. Use ``async with``, or call :meth:`close`.

    The arguments match :class:`Predictefy`, but ``transport`` is an ``httpx.AsyncBaseTransport``
    and ``sleep`` is awaited. ``api_key`` falls back to ``PREDICTEFY_API_KEY``.
    """

    def __init__(
        self,
        *,
        api_key: Optional[str] = None,
        base_url: Optional[str] = None,
        retry_on_429: bool = True,
        transport: Optional[httpx.AsyncBaseTransport] = None,
        sleep: Optional[Callable[[int], Awaitable[None]]] = None,
        timeout: float = 30.0,
    ) -> None:
        # Imported here because client.py imports agents.py, which imports this module.
        from .agents import AsyncAgentsClient
        from .client import DEFAULT_BASE_URL

        self._http = AsyncHttpClient(
            base_url=DEFAULT_BASE_URL if base_url is None else base_url,
            api_key=api_key if api_key is not None else os.environ.get("PREDICTEFY_API_KEY"),
            retry_on_429=retry_on_429,
            transport=transport,
            sleep=sleep,
            timeout=timeout,
        )
        #: Trading Agent Studio: strategies, backtests and simulated runs.
        self.agents = AsyncAgentsClient(self._http)

    def __repr__(self) -> str:
        key_state = "'***'" if self._http._api_key is not None else "None"
        safe_url = redact_url_userinfo(str(self._http._client.base_url))
        return f"AsyncPredictefyClient(base_url={safe_url!r}, api_key={key_state})"

    async def close(self) -> None:
        await self._http.close()

    async def __aenter__(self) -> "AsyncPredictefyClient":
        return self

    async def __aexit__(self, *exc: object) -> None:
        await self.close()
