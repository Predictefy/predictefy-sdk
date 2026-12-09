"""Shared test helpers — build a MockTransport-backed client (ZERO network)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Callable, Optional

import httpx

from predictefy import Predictefy

Handler = Callable[[httpx.Request], httpx.Response]


def make_client(
    handler: Handler,
    *,
    api_key: str = "testkey",
    base_url: str = "https://api.test",
    exec_base_url: Optional[str] = None,
    retry_on_429: bool = True,
    sleep: Optional[Callable[[int], None]] = None,
) -> Predictefy:
    """A Predictefy client whose every request is served by ``handler`` (no sockets).

    ``exec_base_url`` opts the client into ``client.exec``; the same mock transport serves
    both origins, so tests assert on the request host to prove the isolation.
    """
    return Predictefy(
        api_key=api_key,
        base_url=base_url,
        exec_base_url=exec_base_url,
        retry_on_429=retry_on_429,
        transport=httpx.MockTransport(handler),
        sleep=sleep or (lambda ms: None),
    )


def fidelity_response(name: str) -> dict[str, Any]:
    """Load one recorded success envelope matching the OpenAPI response shape."""
    fixture_path = Path(__file__).with_name("fixtures") / "sdk_fidelity_responses.json"
    return json.loads(fixture_path.read_text(encoding="utf-8"))[name]


def ok(data: Any, **extra: Any) -> httpx.Response:
    """A 200 success envelope: {success: true, data, ...extra (page/meta/nextCursor)}."""
    body = {"success": True, "data": data}
    body.update(extra)
    return httpx.Response(200, json=body)


def err(
    status: int,
    code: str,
    message: str = "boom",
    *,
    retryable: bool = False,
    headers: Optional[dict[str, str]] = None,
) -> httpx.Response:
    """An error envelope: {success: false, error: {code, message, retryable}}."""
    body = {"success": False, "error": {"code": code, "message": message, "retryable": retryable}}
    return httpx.Response(status, json=body, headers=headers or {})
