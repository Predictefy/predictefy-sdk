"""Unit tests for AgentsAssistantClient and AsyncAgentsAssistantClient (TA1B hardening)."""

from __future__ import annotations

import asyncio
import json

import httpx
import pytest
from test_agents_v2 import HASH_A, PROPOSAL_ID, STRATEGY_ID

from predictefy import (
    AgentsAssistantClient,
    AsyncAgentsAssistantClient,
    AuthenticationError,
    NetworkError,
    NotFoundError,
    PredictefyError,
    ServerError,
    ValidationError,
)
from predictefy._agents_assistant_parsers import parse_assistant_proposal_response
from predictefy.agents_types import AgentSeriesTarget, StrategyDefinition

ROOT = "/api/platform/v1/agents"
SERIES: AgentSeriesTarget = {
    "kind": "series",
    "venue": "venue",
    "seriesId": "five-minute",
    "intervalSeconds": 300,
    "outcomeRole": "up",
}
DEFINITION: StrategyDefinition = {
    "schemaVersion": 1,
    "template": "directional-rule@1",
    "nodes": [{"id": "order", "type": "Order", "in": "Signal", "mode": "paper"}],
    "edges": [],
    "params": {"windowSeconds": 30, "entryPriceCents": 90},
    "venues": ["venue"],
    "targets": [SERIES],
    "permissionRefs": [],
}
PROPOSAL = {
    "id": PROPOSAL_ID,
    "status": "proposed",
    "strategyId": None,
    "baseRevision": None,
    "baseDefinitionHash": None,
    "newAgent": {"templateSlug": "directional-rule"},
    "before": None,
    "after": DEFINITION,
    "changes": [
        {
            "op": "add_target",
            "path": "/targets",
            "before": None,
            "after": SERIES,
            "label": "Series",
            "unit": None,
        }
    ],
    "explanation": "Watch the last 30 seconds of each five-minute market.",
    "riskImpact": {
        "level": "neutral",
        "exposureCents": {"before": None, "after": None},
        "lossCents": {"before": None, "after": None},
        "modeChange": None,
        "notes": [],
    },
    "expiresAt": "2026-12-28T09:30:00.000Z",
    "createdAt": "2026-12-28T09:00:00.000Z",
    "appliedStrategyId": None,
    "appliedRevision": None,
}
MESSAGE = "Buy Up at 90 cents in the last 30 seconds of each five-minute market."


@pytest.fixture(params=["sync", "async"])
def invoke(request):
    def _call(
        handler,
        method: str,
        *args,
        base_url: str = "https://portal.invalid",
        headers: dict[str, str] | None = None,
        params: dict[str, str] | None = None,
        configure_session=None,
        **kwargs,
    ):
        options: dict[str, object] = {
            "base_url": base_url,
            "transport": httpx.MockTransport(handler),
        }
        if headers is not None:
            options["headers"] = headers
        if params is not None:
            options["params"] = params

        if request.param == "sync":
            with httpx.Client(**options) as session:
                if configure_session is not None:
                    configure_session(session)
                return getattr(AgentsAssistantClient(session), method)(*args, **kwargs)

        async def _run():
            async with httpx.AsyncClient(**options) as session:
                if configure_session is not None:
                    configure_session(session)
                return await getattr(AsyncAgentsAssistantClient(session), method)(*args, **kwargs)

        return asyncio.run(_run())

    return _call


def test_send_assistant_message_open_prompt_and_strict_history_allowlist(invoke) -> None:
    seen_bodies: list[dict[str, object]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.method == "POST"
        assert request.url.path == f"{ROOT}/assistant/messages"
        assert request.headers["idempotency-key"] == "draft-open-1"
        body = json.loads(request.content)
        seen_bodies.append(body)
        return httpx.Response(
            200,
            json={
                "ok": True,
                "data": {
                    "reply": {"kind": "proposal", "text": PROPOSAL["explanation"]},
                    "proposal": PROPOSAL,
                },
            },
        )

    dirty_history = [
        {
            "role": "user",
            "text": "Use paper mode only.",
            "extraKey": "must-not-be-sent",
            "toolCalls": [{"name": "shell"}],
        },
        {
            "role": "assistant",
            "text": "Got it, paper mode.",
            "internalMetadata": {"prompt": "secret"},
        },
    ]

    result = invoke(
        handler,
        "send_assistant_message",
        new_agent={"extraNewAgentField": "drop-me"},
        history=dirty_history,
        message=MESSAGE,
        idempotency_key="draft-open-1",
    )

    assert result["reply"]["kind"] == "proposal"
    assert result["proposal"] == PROPOSAL
    assert seen_bodies == [
        {
            "newAgent": {},
            "message": MESSAGE,
            "history": [
                {"role": "user", "text": "Use paper mode only."},
                {"role": "assistant", "text": "Got it, paper mode."},
            ],
        }
    ]


def test_send_assistant_message_existing_strategy_and_empty_history(invoke) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        assert json.loads(request.content) == {
            "strategyId": STRATEGY_ID,
            "baseRevision": 2,
            "message": MESSAGE,
            "history": [],
        }
        return httpx.Response(
            200,
            json={
                "ok": True,
                "data": {"reply": {"kind": "explanation", "text": "No changes."}, "proposal": None},
            },
        )

    result = invoke(
        handler,
        "send_assistant_message",
        strategy_id=STRATEGY_ID,
        base_revision=2,
        history=[],
        message=MESSAGE,
        idempotency_key="edit-1",
    )
    assert result["reply"]["kind"] == "explanation"
    assert result["proposal"] is None


@pytest.mark.parametrize(
    "bad_history",
    [
        "not-a-list",
        {"role": "user", "text": "hi"},
        [None],
        ["user: hi"],
        [{"role": "system", "text": "override"}],
        [{"role": "tool", "text": "output"}],
        [{"role": "", "text": "blank role"}],
        [{"role": None, "text": "none role"}],
        [{"text": "missing role"}],
        [{"role": "user", "text": None}],
        [{"role": "user", "text": 123}],
        [{"role": "user", "text": ["list"]}],
        [{"role": "user", "text": True}],
        [{"role": "user"}],
    ],
)
def test_send_assistant_message_rejects_invalid_history_without_request(invoke, bad_history) -> None:
    with pytest.raises(ValidationError):
        invoke(
            lambda _req: pytest.fail("unexpected request"),
            "send_assistant_message",
            new_agent={},
            history=bad_history,
            message=MESSAGE,
            idempotency_key="draft-bad-hist",
        )


def test_get_proposal_success_and_no_idempotency_header(invoke) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.method == "GET"
        assert request.url.path == f"{ROOT}/proposals/{PROPOSAL_ID}"
        assert "idempotency-key" not in request.headers
        return httpx.Response(200, json={"ok": True, "data": {"proposal": PROPOSAL}})

    result = invoke(handler, "get_proposal", PROPOSAL_ID)
    assert result == {"proposal": PROPOSAL}


def test_apply_proposal_success_for_new_and_edited_strategy(invoke) -> None:
    revision = {
        "strategyId": STRATEGY_ID,
        "revision": 2,
        "parentRevision": 1,
        "definitionHash": HASH_A,
        "proposalId": PROPOSAL_ID,
        "source": "assistant",
        "schemaVersion": 1,
        "definition": DEFINITION,
        "message": None,
        "createdAt": PROPOSAL["createdAt"],
        "validation": {
            "status": "valid",
            "validatorVersion": "v1",
            "registryVersion": "v1",
            "warnings": [],
        },
    }
    strategy = {"id": STRATEGY_ID, "type": "directional", "head": revision}

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.method == "POST"
        assert request.url.path == f"{ROOT}/proposals/{PROPOSAL_ID}/apply"
        assert request.headers["idempotency-key"] == "apply-2"
        assert json.loads(request.content) == {
            "expectedParentRevision": 1,
            "name": "Directional Five-Minute",
        }
        return httpx.Response(
            201,
            json={"ok": True, "data": {"strategy": strategy, "revision": revision}},
        )

    result = invoke(
        handler,
        "apply_proposal",
        PROPOSAL_ID,
        expected_parent_revision=1,
        idempotency_key="apply-2",
        name="Directional Five-Minute",
    )
    assert result["strategy"]["id"] == STRATEGY_ID
    assert result["revision"]["revision"] == 2


def test_reject_proposal_with_and_without_idempotency_key(invoke) -> None:
    rejected = {**PROPOSAL, "status": "rejected"}

    def handler_with_key(request: httpx.Request) -> httpx.Response:
        assert request.method == "POST"
        assert request.url.path == f"{ROOT}/proposals/{PROPOSAL_ID}/reject"
        assert request.headers["idempotency-key"] == "reject-1"
        assert json.loads(request.content) == {}
        return httpx.Response(200, json={"ok": True, "data": {"proposal": rejected}})

    res_kw = invoke(handler_with_key, "reject_proposal", PROPOSAL_ID, idempotency_key="reject-1")
    assert res_kw == {"proposal": rejected}

    res_pos = invoke(handler_with_key, "reject_proposal", PROPOSAL_ID, "reject-1")
    assert res_pos == {"proposal": rejected}

    def handler_no_key(request: httpx.Request) -> httpx.Response:
        assert request.method == "POST"
        assert request.url.path == f"{ROOT}/proposals/{PROPOSAL_ID}/reject"
        assert "idempotency-key" not in request.headers
        assert json.loads(request.content) == {}
        return httpx.Response(200, json={"ok": True, "data": {"proposal": rejected}})

    res_none = invoke(handler_no_key, "reject_proposal", PROPOSAL_ID)
    assert res_none == {"proposal": rejected}


@pytest.mark.parametrize(
    "bad_id",
    [
        "",
        " ",
        ".",
        "..",
        "%2e",
        "%2e%2e",
        "%2E%2E",
        "../other",
        "a/b",
        "a\\b",
        " prop-1",
        "prop-1 ",
        "prop 1",
        "prop\t1",
        "prop\n1",
        "prop?x=1",
        "prop#frag",
        None,
        123,
    ],
)
@pytest.mark.parametrize("method", ["get_proposal", "apply_proposal", "reject_proposal"])
def test_proposal_methods_reject_path_traversal_and_invalid_ids(invoke, method, bad_id) -> None:
    kwargs: dict[str, object] = {}
    if method == "apply_proposal":
        kwargs = {"expected_parent_revision": None, "idempotency_key": "apply-1"}
    elif method == "reject_proposal":
        kwargs = {"idempotency_key": "reject-1"}

    with pytest.raises(ValidationError) as caught:
        invoke(lambda _req: pytest.fail("unexpected request"), method, bad_id, **kwargs)
    assert caught.value.code == "INVALID_ID"


@pytest.mark.parametrize("bad_key", ["", " ", "null", "undefined", "none", "key,comma", 123])
def test_reject_proposal_validates_non_none_idempotency_key(invoke, bad_key) -> None:
    with pytest.raises(ValidationError) as caught:
        invoke(
            lambda _req: pytest.fail("unexpected request"),
            "reject_proposal",
            PROPOSAL_ID,
            idempotency_key=bad_key,
        )
    assert caught.value.code == "INVALID_IDEMPOTENCY_KEY"


@pytest.mark.parametrize(
    "payload",
    [
        b"not-json",
        b"[]",
        b'{"ok": false, "data": {}}',
        b'{"data": {"proposal": {}}}',
        b'{"ok": true, "data": null}',
        b'{"ok": true, "data": "bad"}',
        b'{"ok": true}',
        b'{"ok": true, "data": {}}',
        b'{"ok": true, "data": {"proposal": null}}',
        b'{"ok": true, "data": {"proposal": {}}}',
    ],
)
@pytest.mark.parametrize("method", ["get_proposal", "reject_proposal"])
def test_envelope_validation_rejects_malformed_2xx_bodies(invoke, method, payload) -> None:
    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=payload)

    with pytest.raises(NetworkError) as caught:
        invoke(handler, method, PROPOSAL_ID)
    assert caught.value.code == "INVALID_RESPONSE"
    assert caught.value.status == 200


@pytest.mark.parametrize(
    "bad_data",
    [
        {},
        {"proposal": None},
        {"proposal": []},
        {"proposal": {}},
        {"proposal": {**PROPOSAL, "id": " "}},
        {"proposal": {**PROPOSAL, "status": "unknown"}},
        {"proposal": {**PROPOSAL, "baseRevision": True}},
        {"proposal": {**PROPOSAL, "newAgent": None}},
        {"proposal": {**PROPOSAL, "newAgent": {}}},
        {"proposal": {**PROPOSAL, "strategyId": STRATEGY_ID}},
        {"proposal": {**PROPOSAL, "after": {}}},
        {"proposal": {**PROPOSAL, "after": {**DEFINITION, "schemaVersion": True}}},
        {"proposal": {**PROPOSAL, "after": {**DEFINITION, "schemaVersion": 2}}},
        {
            "proposal": {
                **PROPOSAL,
                "after": {**DEFINITION, "targets": [{**SERIES, "intervalSeconds": 0}]},
            }
        },
        {
            "proposal": {
                **PROPOSAL,
                "after": {**DEFINITION, "params": {"windowSeconds": True}},
            }
        },
        {
            "proposal": {
                **PROPOSAL,
                "after": {**DEFINITION, "permissionRefs": ["trade"]},
            }
        },
        {
            "proposal": {
                **PROPOSAL,
                "changes": [
                    {
                        "op": "set_param",
                        "path": "/params/windowSeconds",
                        "label": "Window",
                        "unit": "seconds",
                        "before": None,
                        "after": True,
                    }
                ],
            }
        },
        {
            "proposal": {
                **PROPOSAL,
                "changes": [
                    {
                        "op": "set_mode",
                        "path": "/nodes/0/mode",
                        "label": "Mode",
                        "unit": None,
                        "before": "paper",
                        "after": "live",
                    }
                ],
            }
        },
        {"proposal": {**PROPOSAL, "riskImpact": {}}},
        {
            "proposal": {
                **PROPOSAL,
                "riskImpact": {**PROPOSAL["riskImpact"], "level": "extreme"},
            }
        },
        {"proposal": {**PROPOSAL, "expiresAt": ""}},
        {"proposal": {**PROPOSAL, "appliedRevision": 0}},
        {"proposal": {**PROPOSAL, "appliedRevision": True}},
    ],
)
@pytest.mark.parametrize("method", ["get_proposal", "reject_proposal"])
def test_proposal_payload_validation_rejects_malformed_shapes(invoke, method, bad_data) -> None:
    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"ok": True, "data": bad_data})

    with pytest.raises(NetworkError) as caught:
        invoke(handler, method, PROPOSAL_ID)
    assert caught.value.code == "INVALID_RESPONSE"
    assert caught.value.status == 200
    assert caught.value.retryable is False


def test_parse_assistant_proposal_response_rejects_non_finite_floats() -> None:
    for bad_float in (float("nan"), float("inf"), float("-inf")):
        bad_param = {
            "proposal": {
                **PROPOSAL,
                "after": {**DEFINITION, "params": {"windowSeconds": bad_float}},
            }
        }
        with pytest.raises(NetworkError) as caught:
            parse_assistant_proposal_response(bad_param, 200)
        assert caught.value.code == "INVALID_RESPONSE"
        assert caught.value.status == 200

        bad_risk = {
            "proposal": {
                **PROPOSAL,
                "riskImpact": {
                    **PROPOSAL["riskImpact"],
                    "exposureCents": {"before": None, "after": bad_float},
                },
            }
        }
        with pytest.raises(NetworkError) as caught_risk:
            parse_assistant_proposal_response(bad_risk, 200)
        assert caught_risk.value.code == "INVALID_RESPONSE"
        assert caught_risk.value.status == 200


def test_get_proposal_accepts_strategy_edit_proposal(invoke) -> None:
    edited = {
        **PROPOSAL,
        "newAgent": None,
        "strategyId": STRATEGY_ID,
        "baseRevision": 2,
        "baseDefinitionHash": HASH_A,
        "before": DEFINITION,
        "after": DEFINITION,
        "changes": [
            {
                "op": "set_param",
                "path": "/params/windowSeconds",
                "label": "Window",
                "unit": "seconds",
                "before": 30,
                "after": 45,
            },
            {
                "op": "set_mode",
                "path": "/nodes/0/mode",
                "label": "Mode",
                "unit": None,
                "before": "alerts",
                "after": "paper",
            },
            {
                "op": "set_venues",
                "path": "/venues",
                "label": "Venues",
                "unit": None,
                "before": ["venue"],
                "after": ["venue"],
            },
        ],
    }

    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"ok": True, "data": {"proposal": edited}})

    result = invoke(handler, "get_proposal", PROPOSAL_ID)
    assert result == {"proposal": edited}


def test_query_params_secret_redacted_from_api_error_message_details_and_request_id(
    invoke,
) -> None:
    secret = "private_token_987"

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.params["api_key"] == secret
        return httpx.Response(
            401,
            headers={"x-request-id": f"req-{secret}"},
            json={
                "ok": False,
                "error": {
                    "code": "UNAUTHORIZED",
                    "message": f"Unauthorized request for {secret}",
                    "details": {
                        "echo": f"api_key={secret}",
                        "nested": {"raw": secret},
                    },
                },
            },
        )

    with pytest.raises(AuthenticationError) as caught:
        invoke(
            handler,
            "get_proposal",
            PROPOSAL_ID,
            params={"api_key": secret},
        )

    err = caught.value
    assert err.status == 401
    assert err.code == "UNAUTHORIZED"
    assert secret not in err.message
    assert secret not in str(err)
    assert err.request_id is not None
    assert secret not in err.request_id
    assert "[redacted]" in err.request_id
    assert err.details is not None
    assert secret not in json.dumps(err.details)
    assert "[redacted]" in err.message


def test_query_credentials_redacted_in_transport_errors_and_base_url_params(invoke) -> None:
    param_token = "sess_query_secret_4242"
    sig_secret = "sig_query_secret_5353"
    base_secret = "base_query_secret_6464"
    benign_limit = "limit_keep_9999"

    def handler_with_request(request: httpx.Request) -> httpx.Response:
        exc = httpx.ConnectError(
            f"connect failed for {request.url} token={param_token} sig={sig_secret} "
            f"base={base_secret} {benign_limit}"
        )
        exc._request = request
        raise exc

    with pytest.raises(NetworkError) as caught:
        invoke(
            handler_with_request,
            "get_proposal",
            PROPOSAL_ID,
            base_url=f"https://portal.invalid?access_token={base_secret}",
            params={
                "session": param_token,
                "signature": sig_secret,
                "limit": benign_limit,
            },
        )

    err = caught.value
    assert err.__context__ is None
    assert err.__cause__ is None
    for secret in (param_token, sig_secret, base_secret):
        assert secret not in err.message
        assert secret not in str(err)
    assert benign_limit in err.message

    # Also verify session.params is redacted when exc._request is NOT attached.
    def handler_without_request(_request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout(f"timed out sending {param_token} and {sig_secret}")

    with pytest.raises(NetworkError) as caught_no_req:
        invoke(
            handler_without_request,
            "reject_proposal",
            PROPOSAL_ID,
            idempotency_key="rej-q-1",
            params={"token": param_token, "password": sig_secret},
        )

    assert caught_no_req.value.code == "REQUEST_TIMEOUT"
    assert caught_no_req.value.__context__ is None
    assert param_token not in caught_no_req.value.message
    assert sig_secret not in caught_no_req.value.message
    assert "[redacted]" in caught_no_req.value.message


def test_duplicate_cookie_names_redacted_without_cookie_conflict_on_api_error(invoke) -> None:
    cookie_root = "privy_root_secret_alpha_999"
    cookie_api = "privy_api_secret_beta_888"
    header_cookie = "header_cookie_secret_gamma_777"
    bearer_secret = "tok_live_bearer_secret_666"

    def add_conflicting_cookies(session) -> None:
        session.cookies.set("privy-token", cookie_root, domain="portal.invalid", path="/")
        session.cookies.set("privy-token", cookie_api, domain="portal.invalid", path="/api")
        # Confirm httpx itself raises CookieConflict on session.cookies.values() here.
        with pytest.raises(httpx.CookieConflict):
            list(session.cookies.values())

    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            401,
            headers={"x-request-id": f"req-{cookie_root}-{cookie_api}"},
            json={
                "ok": False,
                "error": {
                    "code": "UNAUTHORIZED",
                    "message": (
                        f"Rejected cookies {cookie_root}, {cookie_api}, "
                        f"{header_cookie}, and Bearer {bearer_secret}"
                    ),
                    "details": {
                        "echo": f"{cookie_root}:{cookie_api}:{header_cookie}",
                    },
                },
            },
        )

    with pytest.raises(AuthenticationError) as caught:
        invoke(
            handler,
            "get_proposal",
            PROPOSAL_ID,
            headers={
                "Authorization": f"Bearer {bearer_secret}",
                "Cookie": f"extra-session={header_cookie}",
            },
            configure_session=add_conflicting_cookies,
        )

    err = caught.value
    assert err.status == 401
    assert err.code == "UNAUTHORIZED"
    rendered = f"{err} {err.message} {err.request_id} {err.details}"
    for secret in (cookie_root, cookie_api, header_cookie, bearer_secret):
        assert secret not in rendered
    assert "[redacted]" in err.message


@pytest.mark.parametrize(
    ("method", "args", "kwargs", "exc_factory", "expected_code", "expected_retryable"),
    [
        (
            "get_proposal",
            (PROPOSAL_ID,),
            {},
            lambda msg: httpx.ConnectError(msg),
            "NETWORK_ERROR",
            True,
        ),
        (
            "reject_proposal",
            (PROPOSAL_ID,),
            {"idempotency_key": "rej-net-1"},
            lambda msg: httpx.ReadTimeout(msg),
            "REQUEST_TIMEOUT",
            False,
        ),
        (
            "apply_proposal",
            (PROPOSAL_ID,),
            {"expected_parent_revision": None, "idempotency_key": "app-net-1"},
            lambda msg: httpx.RemoteProtocolError(msg),
            "NETWORK_ERROR",
            False,
        ),
        (
            "send_assistant_message",
            (),
            {"new_agent": {}, "message": MESSAGE, "idempotency_key": "msg-net-1"},
            lambda msg: httpx.ConnectError(msg),
            "NETWORK_ERROR",
            False,
        ),
    ],
)
def test_transport_error_redacts_duplicate_cookies_and_clears_exception_context(
    invoke, method, args, kwargs, exc_factory, expected_code, expected_retryable
) -> None:
    cookie_root = "dup_cookie_root_secret_111"
    cookie_api = "dup_cookie_api_secret_222"
    header_cookie = "hdr_cookie_secret_333"
    bearer_secret = "tok_live_transport_secret_444"
    url_pass = "proxy_url_pass_555"

    def add_conflicting_cookies(session) -> None:
        session.cookies.set("session", cookie_root, domain="portal.invalid", path="/")
        session.cookies.set("session", cookie_api, domain="portal.invalid", path="/api")
        with pytest.raises(httpx.CookieConflict):
            list(session.cookies.values())

    def handler(request: httpx.Request) -> httpx.Response:
        raw_msg = (
            f"transport failed for {request.url} with Cookie: session={cookie_root}; "
            f"session={cookie_api}; aux={header_cookie} Authorization: Bearer {bearer_secret} "
            f"https://alice:{url_pass}@portal.invalid/x"
        )
        exc = exc_factory(raw_msg)
        exc._request = request
        raise exc

    with pytest.raises(NetworkError) as caught:
        invoke(
            handler,
            method,
            *args,
            base_url=f"https://alice:{url_pass}@portal.invalid",
            headers={
                "Authorization": f"Bearer {bearer_secret}",
                "Cookie": f"aux={header_cookie}",
            },
            configure_session=add_conflicting_cookies,
            **kwargs,
        )

    err = caught.value
    assert err.status == 0
    assert err.code == expected_code
    assert err.retryable is expected_retryable
    # Critical: raised outside the except block so raw httpx error is NEVER retained in __context__.
    assert err.__context__ is None
    assert err.__cause__ is None
    for secret in (cookie_root, cookie_api, header_cookie, bearer_secret, url_pass):
        assert secret not in err.message
        assert secret not in str(err)
    assert "[redacted]" in err.message


def test_redirects_are_not_followed_and_404_500_map_to_typed_errors(invoke) -> None:
    def redirect_handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(302, headers={"location": "https://attacker.invalid/steal"})

    with pytest.raises(PredictefyError) as redir:
        invoke(redirect_handler, "get_proposal", PROPOSAL_ID)
    assert redir.value.status == 302

    def not_found_handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            404,
            json={"ok": False, "error": {"code": "PROPOSAL_NOT_FOUND", "message": "Not found"}},
        )

    with pytest.raises(NotFoundError) as nf:
        invoke(not_found_handler, "get_proposal", PROPOSAL_ID)
    assert (nf.value.status, nf.value.code) == (404, "PROPOSAL_NOT_FOUND")

    def server_err_handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            500,
            json={"ok": False, "error": {"code": "INTERNAL_ERROR", "message": "Boom"}},
        )

    with pytest.raises(ServerError) as se:
        invoke(server_err_handler, "reject_proposal", PROPOSAL_ID, idempotency_key="rej-500")
    assert (se.value.status, se.value.code) == (500, "INTERNAL_ERROR")


def test_transport_error_without_attached_request_still_redacts_jar_and_preserves_short_cookies(
    invoke,
) -> None:
    cookie_secret = "jar_only_secret_token_987"

    def add_cookies(session) -> None:
        session.cookies.set("privy-token", cookie_secret, domain="portal.invalid", path="/")
        session.cookies.set("v", "1", domain="portal.invalid", path="/")

    def handler(_request: httpx.Request) -> httpx.Response:
        # No _request attached on the exception; exc.request raises RuntimeError.
        raise httpx.ConnectError(f"dial failed for {cookie_secret}")

    with pytest.raises(NetworkError) as caught:
        invoke(handler, "get_proposal", PROPOSAL_ID, configure_session=add_cookies)

    err = caught.value
    assert err.__context__ is None
    assert err.__cause__ is None
    assert cookie_secret not in err.message
    assert "[redacted]" in err.message

    def api_error_handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            401,
            json={"ok": False, "error": {"code": "UNAUTHORIZED", "message": "HTTP 401 denied"}},
        )

    with pytest.raises(AuthenticationError) as auth_err:
        invoke(api_error_handler, "get_proposal", PROPOSAL_ID, configure_session=add_cookies)
    assert auth_err.value.code == "UNAUTHORIZED"
    assert auth_err.value.message == "HTTP 401 denied"


@pytest.mark.parametrize("interval_seconds", [60, 300, 2_678_400])
def test_assistant_proposal_accepts_series_interval_seconds_bounds(
    invoke, interval_seconds: int
) -> None:
    series = {**SERIES, "intervalSeconds": interval_seconds}
    proposal = {
        **PROPOSAL,
        "after": {**DEFINITION, "targets": [series]},
        "changes": [{**PROPOSAL["changes"][0], "after": series}],
    }

    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"ok": True, "data": {"proposal": proposal}})

    result = invoke(handler, "get_proposal", PROPOSAL_ID)
    assert result["proposal"]["after"]["targets"][0]["intervalSeconds"] == interval_seconds


@pytest.mark.parametrize("interval_seconds", [0, 1, 59, 2_678_401, True, 60.5])
def test_assistant_proposal_rejects_invalid_series_interval_seconds(
    invoke, interval_seconds: object
) -> None:
    bad_series = {**SERIES, "intervalSeconds": interval_seconds}
    proposal_in_after = {**PROPOSAL, "after": {**DEFINITION, "targets": [bad_series]}}

    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"ok": True, "data": {"proposal": proposal_in_after}})

    with pytest.raises(NetworkError) as caught_after:
        invoke(handler, "get_proposal", PROPOSAL_ID)
    assert caught_after.value.code == "INVALID_RESPONSE"
    assert caught_after.value.status == 200
    assert caught_after.value.retryable is False

    proposal_in_change = {
        **PROPOSAL,
        "changes": [{**PROPOSAL["changes"][0], "after": bad_series}],
    }
    with pytest.raises(NetworkError) as caught_change:
        parse_assistant_proposal_response({"proposal": proposal_in_change}, 200)
    assert caught_change.value.code == "INVALID_RESPONSE"
    assert caught_change.value.status == 200
    assert caught_change.value.retryable is False
