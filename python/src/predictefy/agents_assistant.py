"""Strategy Builder for a caller-owned, signed-in portal session."""

from __future__ import annotations

import re
from typing import Any, Callable, Literal, Mapping, Optional, Sequence, TypedDict, Union
from urllib.parse import quote, unquote, unquote_plus, urlsplit

import httpx

from ._agents_assistant_parsers import (
    AgentAutoPreviewOutcome,
    parse_assistant_message_response,
    parse_assistant_proposal_response,
    validate_safe_json_object,
)
from ._agents_requests import _id, _invalid, _key, _sent
from ._http import _extract_url_secrets, _header_secrets, _json_object, parse_retry_after
from .agents_types import (
    AgentMode, AgentRevision, AgentTarget, AgentValidationIssue, StrategyDefinition, StrategyDetail,
)
from .errors import NetworkError, map_api_error, redact_text_secrets, sanitize_error_detail

_ROOT = "/api/platform/v1/agents"
_VALID_HISTORY_ROLES = ("user", "assistant")
_FORBIDDEN_PATH_CHARS = ("/", "\\", "?", "#")
_EXTRA_SENSITIVE_HEADERS = frozenset({"x-csrf-token", "x-xsrf-token", "x-session-token"})
_MIN_SECRET_LEN = 4
_SENSITIVE_PARAM_TOKENS = frozenset(
    {
        "apikey", "apisecret", "accesskey", "accesstoken", "auth", "authorization",
        "authtoken", "bearer", "clientsecret", "cookie", "cookies", "cred", "credential",
        "credentials", "creds", "csrf", "csrftoken", "hmac", "idtoken", "jwt", "pass",
        "passphrase", "passwd", "password", "private", "privatekey", "pwd", "refreshtoken",
        "secret", "secretkey", "sess", "session", "sessionid", "sessiontoken", "sid", "sig",
        "signature", "token", "xsrf", "xsrftoken",
    }
)
_SENSITIVE_KEY_PREFIXES = frozenset(
    {
        "access", "account", "api", "app", "auth", "client", "enc", "encryption", "master",
        "private", "secret", "session", "signing", "user", "x",
    }
)
_SENSITIVE_PARAM_COMPACT_SUFFIXES = (
    "apikey", "apisecret", "accesskey", "accesstoken", "authtoken", "clientsecret",
    "csrftoken", "passphrase", "password", "privatekey", "refreshtoken", "secretkey",
    "sessionid", "sessiontoken", "signature", "xsrftoken",
)


class NewAgent(TypedDict, total=False):
    templateSlug: str


class SelectedTemplate(TypedDict):
    templateSlug: str


class AgentTurn(TypedDict):
    role: Literal["user", "assistant"]
    text: str


class _Reply(TypedDict):
    kind: Literal["proposal", "explanation", "clarification", "refusal"]
    text: str


class AgentAssistantReply(_Reply, total=False):
    missingInputs: list[str]
    issues: list[AgentValidationIssue]
    suggestedPrompts: list[str]
    suggested_prompts: Optional[tuple[str, ...]]
    autoPreview: AgentAutoPreviewOutcome


class ProposalChange(TypedDict):
    op: Literal["set_param", "set_mode", "set_venues", "add_target", "remove_target", "replace_target"]
    path: str
    label: str
    unit: Optional[str]
    before: Optional[Union[int, AgentMode, list[str], AgentTarget]]
    after: Optional[Union[int, AgentMode, list[str], AgentTarget]]


class CentsChange(TypedDict):
    before: Optional[int]
    after: Optional[int]


class ModeChange(TypedDict):
    before: AgentMode
    after: AgentMode


class RiskImpact(TypedDict):
    level: Literal["lower", "neutral", "higher"]
    exposureCents: CentsChange
    lossCents: CentsChange
    modeChange: Optional[ModeChange]
    notes: list[str]


class AgentAssistantProposal(TypedDict):
    id: str
    status: Literal["proposed", "applied", "rejected", "expired", "superseded"]
    strategyId: Optional[str]
    baseRevision: Optional[int]
    baseDefinitionHash: Optional[str]
    newAgent: Optional[SelectedTemplate]
    before: Optional[StrategyDefinition]
    after: StrategyDefinition
    changes: list[ProposalChange]
    explanation: str
    riskImpact: RiskImpact
    expiresAt: str
    createdAt: str
    appliedStrategyId: Optional[str]
    appliedRevision: Optional[int]


class AgentAssistantResult(TypedDict):
    reply: AgentAssistantReply
    proposal: Optional[AgentAssistantProposal]


class AgentApplyResult(TypedDict):
    strategy: StrategyDetail
    revision: AgentRevision


class AgentProposalResult(TypedDict):
    proposal: AgentAssistantProposal


def _positive_int(value: object, name: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise _invalid("VALIDATION_ERROR", f"{name} must be a positive integer")
    return value


def _sanitize_history(history: Optional[list[AgentTurn]]) -> Optional[list[AgentTurn]]:
    if history is None:
        return None
    if not isinstance(history, (list, tuple)):
        raise _invalid("VALIDATION_ERROR", "history must be a list of turns")
    cleaned: list[AgentTurn] = []
    for turn in history:
        if not isinstance(turn, Mapping):
            raise _invalid("VALIDATION_ERROR", "each history turn must be an object with role and text")
        role = turn.get("role")
        if type(role) is not str or role not in _VALID_HISTORY_ROLES:
            raise _invalid("VALIDATION_ERROR", "history turn role must be 'user' or 'assistant'")
        if "text" not in turn or type(turn["text"]) is not str:
            raise _invalid("VALIDATION_ERROR", "history turn text must be a string")
        cleaned.append({"role": role, "text": turn["text"]})
    return cleaned


def _sanitize_new_agent(new_agent: object) -> dict[str, str]:
    if not isinstance(new_agent, Mapping):
        raise _invalid("VALIDATION_ERROR", "new_agent must be an object")
    template_slug = new_agent.get("templateSlug")
    if template_slug is None:
        return {}
    if type(template_slug) is not str or not template_slug.strip():
        raise _invalid("VALIDATION_ERROR", "new_agent.templateSlug must be a non-empty string")
    return {"templateSlug": template_slug}


def _sanitize_current_draft(current_draft: object) -> dict[str, Any]:
    try:
        return validate_safe_json_object(current_draft, "current_draft")
    except ValueError as exc:
        raise _invalid("VALIDATION_ERROR", str(exc)) from None


def _validate_draft_proposal_id(proposal_id: object) -> str:
    value = _id(proposal_id, "proposal_id")
    if (
        value in (".", "..")
        or unquote(value) in (".", "..")
        or any(ch.isspace() for ch in value)
        or any(ch in _FORBIDDEN_PATH_CHARS for ch in value)
    ):
        raise _invalid("INVALID_ID", "Invalid proposal_id")
    return value


def _message(
    message: str, history: Optional[list[AgentTurn]], new_agent: Optional[NewAgent],
    strategy_id: Optional[str], base_revision: Optional[int],
    current_draft: Optional[Mapping[str, Any]] = None,
    proposal_id: Optional[str] = None,
) -> dict[str, object]:
    if not isinstance(message, str) or not message.strip():
        raise _invalid("VALIDATION_ERROR", "message must be a non-empty string")
    cleaned_history = _sanitize_history(history)
    if new_agent is not None:
        if strategy_id is not None or base_revision is not None:
            raise _invalid("VALIDATION_ERROR", "new_agent cannot include a strategy or revision")
        if current_draft is not None and proposal_id is not None:
            raise _invalid("VALIDATION_ERROR", "provide either current_draft or proposal_id, not both")
        clean_draft = _sanitize_current_draft(current_draft) if current_draft is not None else None
        clean_proposal_id = (
            _validate_draft_proposal_id(proposal_id) if proposal_id is not None else None
        )
        return _sent(
            newAgent=_sanitize_new_agent(new_agent),
            message=message,
            history=cleaned_history,
            currentDraft=clean_draft,
            proposalId=clean_proposal_id,
        )
    if current_draft is not None or proposal_id is not None:
        raise _invalid("VALIDATION_ERROR", "current_draft and proposal_id require new_agent")
    if strategy_id is None or base_revision is None:
        raise _invalid("VALIDATION_ERROR", "provide new_agent or a strategy_id and base_revision")
    return _sent(
        strategyId=_id(strategy_id, "strategy_id"),
        baseRevision=_positive_int(base_revision, "base_revision"),
        message=message,
        history=cleaned_history,
    )


def _proposal_path(proposal_id: str, suffix: str = "") -> str:
    value = _id(proposal_id, "proposal_id")
    if (
        value in (".", "..")
        or unquote(value) in (".", "..")
        or any(ch.isspace() for ch in value)
        or any(ch in _FORBIDDEN_PATH_CHARS for ch in value)
    ):
        raise _invalid("INVALID_ID", "Invalid proposal_id")
    return f"{_ROOT}/proposals/{quote(value, safe='')}{suffix}"


def _iter_header_pairs(headers: Optional[Mapping[str, str]]) -> list[tuple[str, str]]:
    if not headers:
        return []
    if isinstance(headers, httpx.Headers):
        return [(name, value) for name, value in headers.multi_items()]
    return [
        (name, value)
        for name, value in headers.items()
        if isinstance(name, str) and isinstance(value, str)
    ]


def _add_secret_value(found: list[str], raw_token: str) -> None:
    if not raw_token:
        return
    unquoted = raw_token.strip('"')
    variants = (
        raw_token,
        unquoted,
        unquote(raw_token),
        unquote(unquoted),
        unquote_plus(raw_token),
        unquote_plus(unquoted),
    )
    for candidate in variants:
        if len(candidate) >= _MIN_SECRET_LEN:
            found.append(candidate)
        trimmed = candidate.rstrip("/")
        if trimmed != candidate and len(trimmed) >= _MIN_SECRET_LEN:
            found.append(trimmed)
    stripped = unquote_plus(unquoted).strip()
    if stripped.lower().startswith(("bearer ", "basic ")):
        token = stripped.split(None, 1)[1].strip()
        if len(token) >= _MIN_SECRET_LEN:
            found.append(token)


def _is_sensitive_query_param(name: str) -> bool:
    camel = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", name.strip())
    normalized = re.sub(r"[^a-z0-9]+", "_", camel.lower()).strip("_")
    if not normalized:
        return False
    tokens = tuple(part for part in normalized.split("_") if part)
    compact = "".join(tokens)
    if normalized == "key" or compact == "key":
        return True
    if any(token in _SENSITIVE_PARAM_TOKENS for token in tokens):
        return True
    if any(compact.endswith(suffix) for suffix in _SENSITIVE_PARAM_COMPACT_SUFFIXES):
        return True
    return "key" in tokens and any(token in _SENSITIVE_KEY_PREFIXES for token in tokens)


def _extract_url_query_secrets(url_str: str) -> list[str]:
    try:
        query = urlsplit(url_str.strip()).query
    except ValueError:
        return []
    found: list[str] = []
    for segment in query.split("&"):
        if "=" not in segment:
            continue
        raw_name, raw_value = segment.split("=", 1)
        if _is_sensitive_query_param(unquote_plus(raw_name)):
            _add_secret_value(found, raw_value)
    return found


def _query_param_secrets(params: object) -> list[str]:
    if params is None:
        return []
    pairs: list[tuple[str, str]] = []
    multi_items = getattr(params, "multi_items", None)
    if callable(multi_items):
        pairs = [
            (item[0], item[1])
            for item in multi_items()
            if isinstance(item, tuple)
            and len(item) == 2
            and isinstance(item[0], str)
            and isinstance(item[1], str)
        ]
    elif isinstance(params, Mapping):
        for name, value in params.items():
            if not isinstance(name, str):
                continue
            values = value if isinstance(value, (list, tuple)) else (value,)
            pairs.extend((name, sub) for sub in values if isinstance(sub, str))
    found: list[str] = []
    for name, value in pairs:
        if _is_sensitive_query_param(name):
            _add_secret_value(found, value)
    return found


def _url_and_query_secrets(url: object) -> list[str]:
    if url is None:
        return []
    found: list[str] = []
    url_str = str(url)
    if url_str:
        found.extend(item.reveal() for item in _extract_url_secrets(url_str))
        found.extend(_extract_url_query_secrets(url_str))
    found.extend(_query_param_secrets(getattr(url, "params", None)))
    return found


def _extract_cookie_header_secrets(raw_value: str, *, set_cookie: bool) -> list[str]:
    found: list[str] = []
    if not raw_value:
        return found
    if set_cookie:
        segments = (raw_value.split(";", 1)[0],)
    else:
        if len(raw_value) >= _MIN_SECRET_LEN:
            found.append(raw_value)
        segments = tuple(raw_value.split(";"))
    for segment in segments:
        if "=" not in segment:
            continue
        _add_secret_value(found, segment.split("=", 1)[1].strip())
    return found


def _header_and_cookie_secrets(headers: Optional[Mapping[str, str]]) -> list[str]:
    found: list[str] = []
    for name, value in _iter_header_pairs(headers):
        if not value:
            continue
        found.extend(_header_secrets({name: value}))
        lower = name.lower()
        if lower == "cookie":
            found.extend(_extract_cookie_header_secrets(value, set_cookie=False))
        elif lower == "set-cookie":
            found.extend(_extract_cookie_header_secrets(value, set_cookie=True))
        elif lower in _EXTRA_SENSITIVE_HEADERS:
            found.append(value)
    return found


def _cookie_jar_secrets(session: object) -> list[str]:
    cookies = getattr(session, "cookies", None)
    jar = getattr(cookies, "jar", None)
    if jar is None:
        return []
    found: list[str] = []
    for cookie in jar:
        value = getattr(cookie, "value", None)
        if isinstance(value, str):
            _add_secret_value(found, value)
    return found


def _collect_secrets(
    session: object,
    *header_maps: Optional[Mapping[str, str]],
    urls: Sequence[object] = (),
) -> tuple[str, ...]:
    found: list[str] = []
    found.extend(_cookie_jar_secrets(session))
    found.extend(_header_and_cookie_secrets(getattr(session, "headers", None)))
    found.extend(_url_and_query_secrets(getattr(session, "base_url", None)))
    found.extend(_query_param_secrets(getattr(session, "params", None)))
    for url in urls:
        found.extend(_url_and_query_secrets(url))
    for headers in header_maps:
        found.extend(_header_and_cookie_secrets(headers))
    return tuple(dict.fromkeys(found))


def _sanitize_transport_error(
    exc: httpx.HTTPError,
    *,
    method: str,
    session: object,
    headers: Optional[Mapping[str, str]] = None,
) -> tuple[str, str, bool]:
    try:
        exc_request = exc.request
    except RuntimeError:
        exc_request = None
    req_headers = exc_request.headers if exc_request is not None else None
    req_urls = (exc_request.url,) if exc_request is not None else ()
    secrets = _collect_secrets(session, req_headers, headers, urls=req_urls)
    redacted = redact_text_secrets(f"request failed: {exc}", *secrets)
    replayable = method == "GET"
    if isinstance(exc, httpx.TimeoutException):
        suffix = (
            ""
            if replayable
            else "; the server may have processed it, so check its state before retrying"
        )
        return ("REQUEST_TIMEOUT", f"{redacted}{suffix}", replayable)
    ambiguous_write = (not replayable) and not isinstance(exc, httpx.ConnectError)
    suffix = (
        "; the server may have processed it, so check its state before retrying"
        if ambiguous_write
        else ""
    )
    return ("NETWORK_ERROR", f"{redacted}{suffix}", replayable)


def _data(
    response: httpx.Response,
    *,
    session: object,
    headers: Optional[Mapping[str, str]] = None,
    parser: Optional[Callable[[object, int], Any]] = None,
):
    envelope = _json_object(response.content)
    if not response.is_success:
        error = envelope.get("error") if isinstance(envelope, dict) else None
        try:
            req = response.request
        except RuntimeError:
            req = None
        req_headers = req.headers if req is not None else None
        req_urls = (req.url,) if req is not None else ()
        secrets = _collect_secrets(
            session, req_headers, response.headers, headers, urls=req_urls
        )
        detail = sanitize_error_detail(
            error, None, response.status_code, extra_secrets=secrets
        ) or {}
        if not detail.get("requestId"):
            req_id = response.headers.get("x-request-id")
            if req_id:
                detail["requestId"] = redact_text_secrets(req_id, *secrets)
        retry_after_ms = (
            parse_retry_after(response.headers.get("retry-after"))
            if response.status_code == 429
            else None
        )
        raise map_api_error(response.status_code, detail, retry_after_ms=retry_after_ms)
    if (
        not isinstance(envelope, dict)
        or envelope.get("ok") is not True
        or not isinstance(envelope.get("data"), dict)
    ):
        raise NetworkError(
            status=response.status_code,
            code="INVALID_RESPONSE",
            message="Invalid assistant response",
            retryable=False,
        )
    data = envelope["data"]
    if parser is not None:
        return parser(data, response.status_code)
    return data


def _apply_body(
    expected_parent_revision: Optional[int], name: Optional[str]
) -> dict[str, object]:
    if expected_parent_revision is not None:
        _positive_int(expected_parent_revision, "expected_parent_revision")
    if name is not None and (not isinstance(name, str) or not name.strip()):
        raise _invalid("VALIDATION_ERROR", "name must be a non-empty string")
    return {"expectedParentRevision": expected_parent_revision, **_sent(name=name)}


class AgentsAssistantClient:
    def __init__(self, session: httpx.Client) -> None:
        self._session = session

    def _send(
        self, method: str, path: str, *, body: Optional[dict[str, object]] = None,
        headers: Optional[Mapping[str, str]] = None,
        parser: Optional[Callable[[object, int], Any]] = None,
    ):
        transport_error: Optional[tuple[str, str, bool]] = None
        response: Optional[httpx.Response] = None
        try:
            if method == "GET":
                response = self._session.get(path, headers=headers, follow_redirects=False)
            else:
                response = self._session.post(
                    path, json=body, headers=headers, follow_redirects=False
                )
        except httpx.HTTPError as exc:
            transport_error = _sanitize_transport_error(
                exc, method=method, session=self._session, headers=headers
            )
        if transport_error is not None:
            code, message, retryable = transport_error
            raise NetworkError(status=0, code=code, message=message, retryable=retryable)
        assert response is not None
        return _data(response, session=self._session, headers=headers, parser=parser)

    def send_assistant_message(
        self, *, message: str, idempotency_key: str, new_agent: Optional[NewAgent] = None,
        history: Optional[list[AgentTurn]] = None, strategy_id: Optional[str] = None,
        base_revision: Optional[int] = None,
        current_draft: Optional[Mapping[str, Any]] = None,
        proposal_id: Optional[str] = None,
    ) -> AgentAssistantResult:
        """Pass new_agent={} to let the server choose a template. This only drafts a proposal."""
        body = _message(
            message, history, new_agent, strategy_id, base_revision, current_draft, proposal_id
        )
        return self._send(
            "POST",
            f"{_ROOT}/assistant/messages",
            body=body,
            headers=_key(idempotency_key),
            parser=parse_assistant_message_response,
        )

    def get_proposal(self, proposal_id: str) -> AgentProposalResult:
        """Read one assistant proposal belonging to the signed-in caller."""
        return self._send(
            "GET", _proposal_path(proposal_id), parser=parse_assistant_proposal_response
        )

    def apply_proposal(
        self, proposal_id: str, *, expected_parent_revision: Optional[int],
        idempotency_key: str, name: Optional[str] = None,
    ) -> AgentApplyResult:
        """Save after approval. A new strategy requires an explicit null parent revision."""
        return self._send(
            "POST",
            _proposal_path(proposal_id, "/apply"),
            body=_apply_body(expected_parent_revision, name),
            headers=_key(idempotency_key),
        )

    def reject_proposal(
        self, proposal_id: str, idempotency_key: Optional[str] = None,
    ) -> AgentProposalResult:
        """Reject an open proposal without changing any strategy."""
        headers = _key(idempotency_key) if idempotency_key is not None else None
        return self._send(
            "POST",
            _proposal_path(proposal_id, "/reject"),
            body={},
            headers=headers,
            parser=parse_assistant_proposal_response,
        )


class AsyncAgentsAssistantClient:
    def __init__(self, session: httpx.AsyncClient) -> None:
        self._session = session

    async def _send(
        self, method: str, path: str, *, body: Optional[dict[str, object]] = None,
        headers: Optional[Mapping[str, str]] = None,
        parser: Optional[Callable[[object, int], Any]] = None,
    ):
        transport_error: Optional[tuple[str, str, bool]] = None
        response: Optional[httpx.Response] = None
        try:
            if method == "GET":
                response = await self._session.get(path, headers=headers, follow_redirects=False)
            else:
                response = await self._session.post(
                    path, json=body, headers=headers, follow_redirects=False
                )
        except httpx.HTTPError as exc:
            transport_error = _sanitize_transport_error(
                exc, method=method, session=self._session, headers=headers
            )
        if transport_error is not None:
            code, message, retryable = transport_error
            raise NetworkError(status=0, code=code, message=message, retryable=retryable)
        assert response is not None
        return _data(response, session=self._session, headers=headers, parser=parser)

    async def send_assistant_message(
        self, *, message: str, idempotency_key: str, new_agent: Optional[NewAgent] = None,
        history: Optional[list[AgentTurn]] = None, strategy_id: Optional[str] = None,
        base_revision: Optional[int] = None,
        current_draft: Optional[Mapping[str, Any]] = None,
        proposal_id: Optional[str] = None,
    ) -> AgentAssistantResult:
        body = _message(
            message, history, new_agent, strategy_id, base_revision, current_draft, proposal_id
        )
        return await self._send(
            "POST",
            f"{_ROOT}/assistant/messages",
            body=body,
            headers=_key(idempotency_key),
            parser=parse_assistant_message_response,
        )

    async def get_proposal(self, proposal_id: str) -> AgentProposalResult:
        """Read one assistant proposal belonging to the signed-in caller."""
        return await self._send(
            "GET", _proposal_path(proposal_id), parser=parse_assistant_proposal_response
        )

    async def apply_proposal(
        self, proposal_id: str, *, expected_parent_revision: Optional[int],
        idempotency_key: str, name: Optional[str] = None,
    ) -> AgentApplyResult:
        return await self._send(
            "POST",
            _proposal_path(proposal_id, "/apply"),
            body=_apply_body(expected_parent_revision, name),
            headers=_key(idempotency_key),
        )

    async def reject_proposal(
        self, proposal_id: str, idempotency_key: Optional[str] = None,
    ) -> AgentProposalResult:
        """Reject an open proposal without changing any strategy."""
        headers = _key(idempotency_key) if idempotency_key is not None else None
        return await self._send(
            "POST",
            _proposal_path(proposal_id, "/reject"),
            body={},
            headers=headers,
            parser=parse_assistant_proposal_response,
        )
