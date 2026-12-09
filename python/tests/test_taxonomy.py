"""Canonical taxonomy discovery verbs — typed rows, router paths, filters, and errors."""

from __future__ import annotations

from collections.abc import Iterator

import httpx
import pytest

from helpers import err, make_client, ok
from predictefy import (
    AuthenticationError,
    CanonicalCategory,
    CanonicalTag,
    NotFoundError,
    PredictefyError,
)


def test_fetch_categories_gets_venue_rows() -> None:
    category: CanonicalCategory = {
        "slug": "sports",
        "label": "Sports",
        "marketCount": 42,
        "volume24h": 1250.5,
    }
    seen: dict[str, object] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["method"] = request.method
        seen["path"] = request.url.path
        seen["params"] = dict(request.url.params)
        return ok([category])

    rows = make_client(handler).polymarket.fetch_categories()

    assert seen == {
        "method": "GET",
        "path": "/api/polymarket/fetchCategories",
        "params": {},
    }
    assert rows == [category]


def test_fetch_tags_supports_router_and_optional_category_filter() -> None:
    tag: CanonicalTag = {
        "slug": "nfl",
        "label": "NFL",
        "category": "sports",
        "marketCount": 12,
    }
    responses: Iterator[httpx.Response] = iter((ok([tag]), ok([tag])))
    calls: list[tuple[str, dict[str, str]]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append((request.url.path, dict(request.url.params)))
        return next(responses)

    client = make_client(handler)
    assert client.router.fetch_tags() == [tag]
    assert client.router.fetch_tags({"category": "sports"}) == [tag]
    assert calls == [
        ("/api/router/fetchTags", {}),
        ("/api/router/fetchTags", {"category": "sports"}),
    ]


@pytest.mark.parametrize(
    "surface,method_name,status,code,expected",
    [
        ("polymarket", "fetch_categories", 401, "UNAUTHORIZED", AuthenticationError),
        ("router", "fetch_tags", 404, "ROUTE_NOT_FOUND", NotFoundError),
    ],
)
def test_taxonomy_errors_use_standard_error_classes(
    surface: str,
    method_name: str,
    status: int,
    code: str,
    expected: type[PredictefyError],
) -> None:
    client = make_client(lambda request: err(status, code), retry_on_429=False)
    target = client.router if surface == "router" else client.polymarket

    with pytest.raises(expected) as excinfo:
        getattr(target, method_name)()

    assert excinfo.value.status == status
    assert excinfo.value.code == code
