"""Strict envelope validation for list unwrappers (_unwrap_list and siblings).

Malformed list envelopes must raise NetworkError(code="INVALID_RESPONSE", retryable=False)
rather than silently coercing missing/null data to [] or iterating dict keys / string chars.
Error messages must describe value types/sizes without echoing untrusted response content.
"""

from __future__ import annotations

from types import MappingProxyType
from typing import Any, Callable

import httpx
import pytest

from helpers import make_client
from predictefy import NetworkError, PageList
from predictefy.client import (
    _unwrap_book_event_list,
    _unwrap_conditional_list,
    _unwrap_list,
    _unwrap_paper_list,
)

ALL_UNWRAPPERS: list[tuple[str, Callable[[Any], PageList[Any]]]] = [
    ("list", _unwrap_list),
    ("paper_list", _unwrap_paper_list),
    ("book_event_list", _unwrap_book_event_list),
    ("conditional_list", _unwrap_conditional_list),
]


@pytest.mark.parametrize("name,unwrap", ALL_UNWRAPPERS, ids=[n for n, _ in ALL_UNWRAPPERS])
@pytest.mark.parametrize(
    "bad_env,expected_shape",
    [
        pytest.param(None, "null", id="none"),
        pytest.param([], "an array of size 0", id="list"),
        pytest.param("pk_live_secret_env", "a string of length 18", id="str"),
        pytest.param(42, "a number", id="int"),
        pytest.param(True, "a boolean", id="bool"),
    ],
)
def test_rejects_non_mapping_envelope(
    name: str,
    unwrap: Callable[[Any], PageList[Any]],
    bad_env: Any,
    expected_shape: str,
) -> None:
    with pytest.raises(NetworkError) as excinfo:
        unwrap(bad_env)
    err = excinfo.value
    assert err.code == "INVALID_RESPONSE"
    assert err.status == 0
    assert err.retryable is False
    assert expected_shape in err.message
    assert "pk_live_secret_env" not in err.message


@pytest.mark.parametrize("name,unwrap", ALL_UNWRAPPERS, ids=[n for n, _ in ALL_UNWRAPPERS])
def test_rejects_missing_data_key(
    name: str,
    unwrap: Callable[[Any], PageList[Any]],
) -> None:
    with pytest.raises(NetworkError) as excinfo:
        unwrap({"success": True})
    err = excinfo.value
    assert err.code == "INVALID_RESPONSE"
    assert err.status == 0
    assert err.retryable is False
    assert "missing 'data'" in err.message


@pytest.mark.parametrize("name,unwrap", ALL_UNWRAPPERS, ids=[n for n, _ in ALL_UNWRAPPERS])
@pytest.mark.parametrize(
    "bad_data,expected_shape,forbidden",
    [
        pytest.param(None, "null", None, id="none"),
        pytest.param(
            {"items": [1], "secret": "pk_live_never_echo"},
            "an object of size 2",
            "pk_live_never_echo",
            id="dict",
        ),
        pytest.param(
            MappingProxyType({"secret": "pk_live_proxy_secret"}),
            "an object of size 1",
            "pk_live_proxy_secret",
            id="mapping-proxy",
        ),
        pytest.param(
            "pk_live_secret_str",
            "a string of length 18",
            "pk_live_secret_str",
            id="str",
        ),
        pytest.param(123, "a number", None, id="int"),
        pytest.param(12.5, "a number", None, id="float"),
        pytest.param(True, "a boolean", None, id="bool-true"),
        pytest.param(False, "a boolean", None, id="bool-false"),
    ],
)
def test_rejects_non_list_data_without_echoing_body(
    name: str,
    unwrap: Callable[[Any], PageList[Any]],
    bad_data: Any,
    expected_shape: str,
    forbidden: str | None,
) -> None:
    with pytest.raises(NetworkError) as excinfo:
        unwrap({"success": True, "data": bad_data})
    err = excinfo.value
    assert err.code == "INVALID_RESPONSE"
    assert err.status == 0
    assert err.retryable is False
    assert expected_shape in err.message
    if forbidden is not None:
        assert forbidden not in err.message
        assert "items" not in err.message


@pytest.mark.parametrize(
    "bad_page,expected_shape,forbidden",
    [
        pytest.param(["secret_page"], "an array of size 1", "secret_page", id="list"),
        pytest.param("pk_live_page_secret", "a string of length 19", "pk_live_page_secret", id="str"),
        pytest.param(7, "a number", None, id="int"),
        pytest.param(True, "a boolean", None, id="bool"),
    ],
)
def test_unwrap_list_rejects_non_mapping_page(
    bad_page: Any,
    expected_shape: str,
    forbidden: str | None,
) -> None:
    with pytest.raises(NetworkError) as excinfo:
        _unwrap_list({"success": True, "data": [], "page": bad_page})
    err = excinfo.value
    assert err.code == "INVALID_RESPONSE"
    assert err.status == 0
    assert err.retryable is False
    assert "'page'" in err.message
    assert expected_shape in err.message
    if forbidden is not None:
        assert forbidden not in err.message


@pytest.mark.parametrize("name,unwrap", ALL_UNWRAPPERS, ids=[n for n, _ in ALL_UNWRAPPERS])
@pytest.mark.parametrize(
    "bad_meta,expected_shape,forbidden",
    [
        pytest.param(["secret_meta"], "an array of size 1", "secret_meta", id="list"),
        pytest.param("pk_live_meta_secret", "a string of length 19", "pk_live_meta_secret", id="str"),
        pytest.param(7, "a number", None, id="int"),
        pytest.param(False, "a boolean", None, id="bool"),
    ],
)
def test_rejects_non_mapping_meta(
    name: str,
    unwrap: Callable[[Any], PageList[Any]],
    bad_meta: Any,
    expected_shape: str,
    forbidden: str | None,
) -> None:
    with pytest.raises(NetworkError) as excinfo:
        unwrap({"success": True, "data": [], "meta": bad_meta})
    err = excinfo.value
    assert err.code == "INVALID_RESPONSE"
    assert err.status == 0
    assert err.retryable is False
    assert "'meta'" in err.message
    assert expected_shape in err.message
    if forbidden is not None:
        assert forbidden not in err.message


def test_unwrap_list_preserves_empty_list_and_optional_none_hints() -> None:
    out = _unwrap_list({"success": True, "data": [], "page": None, "meta": None})
    assert isinstance(out, PageList)
    assert out == []
    assert out.page is None
    assert out.meta is None
    assert out.next_cursor is None
    assert out.total_count is None


def test_unwrap_list_preserves_rows_and_all_hints() -> None:
    env = MappingProxyType(
        {
            "success": True,
            "data": [{"marketId": "m1"}, {"marketId": "m2"}],
            "page": MappingProxyType({"limit": 2, "offset": 0, "hasMore": True, "nextCursor": "page-c"}),
            "meta": MappingProxyType({"asOf": "2026-12-21T00:00:00Z"}),
            "nextCursor": "top-c",
            "totalCount": 42,
        }
    )
    out = _unwrap_list(env)
    assert list(out) == [{"marketId": "m1"}, {"marketId": "m2"}]
    assert out.page == {"limit": 2, "offset": 0, "hasMore": True, "nextCursor": "page-c"}
    assert out.meta == {"asOf": "2026-12-21T00:00:00Z"}
    assert out.next_cursor == "top-c"
    assert out.total_count == 42


def test_unwrap_list_falls_back_to_page_next_cursor_and_ignores_bool_total_count() -> None:
    out = _unwrap_list(
        {
            "success": True,
            "data": [{"marketId": "m1"}],
            "page": {"limit": 1, "hasMore": True, "nextCursor": "from-page"},
            "totalCount": True,
        }
    )
    assert out == [{"marketId": "m1"}]
    assert out.next_cursor == "from-page"
    assert out.total_count is None


def test_sibling_unwrappers_preserve_valid_empty_and_meta_cursors() -> None:
    paper = _unwrap_paper_list(
        {"success": True, "data": [], "meta": {"nextCursor": "p2", "total": 9}}
    )
    assert paper == []
    assert paper.next_cursor == "p2"
    assert paper.total_count == 9

    paper_bool_total = _unwrap_paper_list(
        {"success": True, "data": [], "meta": {"nextCursor": None, "total": True}}
    )
    assert paper_bool_total.next_cursor is None
    assert paper_bool_total.total_count is None

    events = _unwrap_book_event_list(
        {"success": True, "data": [{"kind": "gap"}], "meta": {"cursor": "b2"}}
    )
    assert events == [{"kind": "gap"}]
    assert events.next_cursor == "b2"

    cond = _unwrap_conditional_list(
        {"success": True, "data": [{"id": "c1"}], "meta": {"nextCursor": "c2"}}
    )
    assert cond == [{"id": "c1"}]
    assert cond.next_cursor == "c2"


@pytest.mark.parametrize(
    "payload",
    [
        pytest.param({"success": True}, id="missing-data"),
        pytest.param({"success": True, "data": None}, id="null-data"),
        pytest.param({"success": True, "data": {"items": []}}, id="dict-data"),
        pytest.param({"success": True, "data": "ok"}, id="str-data"),
        pytest.param({"success": True, "data": 123}, id="int-data"),
        pytest.param({"success": True, "data": True}, id="bool-data"),
        pytest.param({"success": True, "data": [], "page": "bad"}, id="str-page"),
        pytest.param({"success": True, "data": [], "meta": ["bad"]}, id="list-meta"),
    ],
)
def test_fetch_markets_raises_invalid_response_on_malformed_list_envelope(
    payload: dict[str, Any],
) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=payload)

    with pytest.raises(NetworkError) as excinfo:
        make_client(handler).polymarket.fetch_markets()
    assert excinfo.value.code == "INVALID_RESPONSE"
    assert excinfo.value.retryable is False


def test_fetch_markets_preserves_legitimate_empty_list_envelope() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"success": True, "data": []})

    result = make_client(handler).polymarket.fetch_markets()
    assert isinstance(result, PageList)
    assert result == []
