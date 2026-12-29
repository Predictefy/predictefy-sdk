"""Paths, headers and bodies of ``client.agents``, checked before anything is sent.

Pure functions, shared by the sync and async clients so both refuse the same input.
"""

from __future__ import annotations

import re
from typing import Any, Optional, Union
from urllib.parse import quote

from .errors import ValidationError

_ROOT = "/v1/agents"
_MAX_KEY_LENGTH = 200
# The API's own rule: visible ASCII from "!" to "~" without a comma, because a comma can join two
# repeated headers. Use fullmatch, because "$" allows a final newline.
_KEY = re.compile(rf"[!-+.-~-]{{1,{_MAX_KEY_LENGTH}}}")


def _invalid(code: str, message: str) -> ValidationError:
    return ValidationError(status=400, code=code, message=message, retryable=False)


def _id(value: object, name: str) -> str:
    """Refuse a missing, blank, or control-character id: ``None`` would otherwise be sent as "None"."""
    if (
        not isinstance(value, str)
        or not value.strip()
        or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value)
    ):
        raise _invalid("INVALID_ID", f"{name} is required and must be a non-empty string")
    return value


def _optional_id(value: object, name: str) -> Optional[str]:
    return None if value is None else _id(value, name)


def _path(collection: str, value: object, name: str, suffix: str = "") -> str:
    return f"{_ROOT}/{collection}/{quote(_id(value, name), safe='')}{suffix}"


def _strategy(strategy_id: object, suffix: str = "") -> str:
    return _path("strategies", strategy_id, "strategy_id", suffix)


def _backtest(backtest_id: object, suffix: str = "") -> str:
    return _path("backtests", backtest_id, "backtest_id", suffix)


def _run(run_id: object, suffix: str = "") -> str:
    return _path("runs", run_id, "run_id", suffix)


def _revision(strategy_id: object, revision: object) -> str:
    if not isinstance(revision, int) or isinstance(revision, bool) or revision < 1:
        raise _invalid("INVALID_REVISION", "revision must be a whole number of 1 or more")
    return _strategy(strategy_id, f"/revisions/{revision}")


def _key(key: object) -> dict[str, str]:
    """The ``Idempotency-Key`` header. Never minted: a fresh key would make a retry act twice.

    Never trimmed either: " stop-1" would become "stop-1" and replay that earlier stop.
    """
    if (
        not isinstance(key, str)
        or not _KEY.fullmatch(key)
        or key.lower() in ("none", "null", "undefined")
    ):
        raise _invalid(
            "INVALID_IDEMPOTENCY_KEY",
            f"idempotency_key is required and must have 1 to {_MAX_KEY_LENGTH} visible "
            "printable ASCII characters with no whitespace or commas, and not be exactly \"none\", "
            "\"null\" or \"undefined\"; reuse the SAME key when you retry",
        )
    return {"idempotency-key": key}


def _sent(**fields: Any) -> dict[str, Any]:
    """The fields that were given. The API refuses a null where it expects an absent field."""
    return {name: value for name, value in fields.items() if value is not None}


def _confirm(given: object, expected: Union[bool, str]) -> Union[bool, str]:
    """These calls start or stop trading, so the caller must confirm; the SDK never does it."""
    if type(given) is not type(expected) or given != expected:  # 1 == True, so check both
        raise _invalid("CONFIRMATION_REQUIRED", f"confirm must be {expected!r}")
    return expected


def _kill_body(scope: object, run_id: object, confirm: object, reason: object) -> dict[str, Any]:
    """Refuse a scope that contradicts ``run_id``: it could stop every run instead of one."""
    if scope not in ("account", "run") or (scope == "run") != (run_id is not None):
        raise _invalid(
            "INVALID_KILL_SCOPE", "use scope='run' with a run_id, or scope='account' without one"
        )
    return _sent(
        scope=scope,
        runId=_optional_id(run_id, "run_id"),
        confirm=_confirm(confirm, True),
        reason=reason,
    )
