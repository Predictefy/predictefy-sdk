"""Execution verbs — mocked isolated-execution transport only (ZERO network).

Every fixture is shaped exactly like its OpenAPI response, so these assert the contract,
not just the plumbing. The suite also pins the security posture: builds return unsigned
artifacts, submits carry only caller-supplied pre-signed material, and the SDK never signs.
"""

from __future__ import annotations

import inspect
import json
import threading
import uuid

import httpx
import pytest
from typing import Union, get_args, get_origin, get_type_hints

from helpers import err, fidelity_response, make_client, ok
from predictefy import (
    PREDICTEFY_EXEC_BASE_URL,
    ConditionalArmParams,
    ExecClient,
    ExecutionStatus,
    NotSupportedError,
    PredictefyError,
    StoredTriggerSpec,
    TpslTriggerSpec,
    TriggerSpecParams,
    ValidationError,
)

EXEC_URL = "https://exec.test"
EXECUTION_ID = "00000000-0000-4000-8000-0000000000e1"


def _record(response_factory):
    """Record (method, host, path, params, body, headers) and return a fixed response."""
    seen: dict[str, object] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["method"] = request.method
        seen["host"] = f"{request.url.scheme}://{request.url.host}"
        seen["path"] = request.url.path
        seen["raw_path"] = request.url.raw_path.split(b"?", 1)[0].decode()
        seen["params"] = dict(request.url.params)
        seen["body"] = json.loads(request.content) if request.content else None
        seen["idempotency_key"] = request.headers.get("idempotency-key")
        return response_factory()

    return handler, seen


def _exec_client(handler):
    return make_client(handler, exec_base_url=EXEC_URL).exec


def test_exec_requires_an_explicit_execution_origin() -> None:
    """The reads API does not proxy execution, so client.exec stays closed until opted in."""
    client = make_client(lambda request: ok([]))

    with pytest.raises(PredictefyError) as caught:
        client.exec

    assert caught.value.code == "EXEC_BASE_URL_REQUIRED"
    assert caught.value.retryable is False


def test_exec_uses_the_isolated_origin_not_the_reads_api() -> None:
    handler, seen = _record(lambda: httpx.Response(200, json=fidelity_response("execListVenues")))

    venues = _exec_client(handler).list_venues()

    assert seen["method"] == "GET"
    assert seen["host"] == EXEC_URL  # never https://api.test
    assert seen["path"] == "/v1/exec/venues"
    assert venues[0]["venue"] == "polymarket"
    assert venues[0]["gating"] == {
        "armed": True,
        "artifactBounds": True,
        "geoRestricted": True,
    }


def test_exec_client_never_exposes_a_signing_surface() -> None:
    """Pre-signed artifacts only: no signer callback or key material may enter this SDK.

    ``idempotency_key`` is a request-dedupe token, not a credential, so it is not banned.
    """
    banned = ("sign", "private", "mnemonic", "seed", "secret", "wallet", "credential")
    for name, method in inspect.getmembers(ExecClient, inspect.isfunction):
        if name.startswith("_"):
            continue
        params = set(inspect.signature(method).parameters) - {"self"}
        assert not any(word in param.lower() for param in params for word in banned), name


def test_build_order_mints_an_idempotency_key_and_keeps_warnings_reachable() -> None:
    response = fidelity_response("execBuildOrder")
    handler, seen = _record(lambda: httpx.Response(200, json=response))

    built = _exec_client(handler).build_order(
        "polymarket",
        {
            "outcome": "42",
            "outcomeSide": "YES",
            "isBuy": True,
            "price": 0.52,
            "size": 10,
            "owner": "0x1111111111111111111111111111111111111111",
        },
    )

    assert seen["method"] == "POST"
    assert seen["path"] == "/v1/exec/polymarket/orders/build"
    assert seen["body"]["outcomeSide"] == "YES"
    # The route requires a unique key per new intent; the SDK mints a UUID when omitted.
    assert uuid.UUID(str(seen["idempotency_key"])).version == 4
    assert built["status"] == "built"
    assert built["submittedArtifact"] is None
    assert built["unsigned"]["buildVersion"] == 2
    # Pre-signing advisories ride beside `data` on the wire — they must survive unwrapping.
    assert built["warnings"] == response["warnings"]


def test_build_order_forwards_a_caller_supplied_idempotency_key() -> None:
    handler, seen = _record(lambda: httpx.Response(200, json=fidelity_response("execBuildOrder")))

    _exec_client(handler).build_order(
        "polymarket", {"outcome": "42"}, idempotency_key="caller-key-1"
    )

    assert seen["idempotency_key"] == "caller-key-1"


def test_precheck_order_sets_dry_run_and_returns_the_preview() -> None:
    response = fidelity_response("execDryRunBuild")
    handler, seen = _record(lambda: httpx.Response(200, json=response))

    result = _exec_client(handler).precheck_order(
        "hyperliquid", {"asset": "100000070", "isBuy": True, "price": 0.5, "size": 25}
    )

    assert seen["path"] == "/v1/exec/hyperliquid/orders/build"
    assert seen["body"]["dryRun"] is True
    assert result["ok"] is True
    preview = result["result"]
    assert preview["dryRun"] is True
    assert "executionId" not in preview  # nothing was persisted
    assert preview["collateral"] == {"ledger": "spot", "destinationDex": None}
    assert preview["warnings"] == response["warnings"]


def test_precheck_order_returns_typed_server_refusals() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            404,
            json={
                "success": False,
                "error": {
                    "code": "VENUE_NOT_SUPPORTED",
                    "message": "lane not armed",
                    "retryable": False,
                },
            },
        )

    result = _exec_client(handler).precheck_order("gemini", {"outcome": "x"})

    assert result["ok"] is False
    assert result["refusal"].code == "VENUE_NOT_SUPPORTED"


def test_precheck_order_still_raises_transport_failures() -> None:
    """No decision arrived, so this is not a refusal — it must stay loud."""

    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("boom")

    with pytest.raises(PredictefyError) as caught:
        _exec_client(handler).precheck_order("polymarket", {"outcome": "42"})

    assert caught.value.code == "NETWORK_ERROR"


def test_submit_order_relays_only_caller_signed_material() -> None:
    response = fidelity_response("execOrderWithFills")
    handler, seen = _record(lambda: httpx.Response(200, json=response))

    submitted = _exec_client(handler).submit_order(
        "polymarket",
        {
            "executionId": EXECUTION_ID,
            "signature": "0xsignature",
            "owner": "0x1111111111111111111111111111111111111111",
        },
        idempotency_key="submit-key-1",
    )

    assert seen["method"] == "POST"
    assert seen["path"] == "/v1/exec/polymarket/orders/submit"
    assert seen["body"] == {
        "executionId": EXECUTION_ID,
        "signature": "0xsignature",
        "owner": "0x1111111111111111111111111111111111111111",
    }
    assert seen["idempotency_key"] == "submit-key-1"
    assert submitted["status"] == "acked"  # accepted and relayed, NOT proven filled
    assert submitted["fills"][0]["size"] == "10"


def test_fetch_order_reads_one_owned_execution() -> None:
    response = fidelity_response("execOrderWithFills")
    handler, seen = _record(lambda: httpx.Response(200, json=response))

    execution = _exec_client(handler).fetch_order("polymarket", EXECUTION_ID)

    assert seen["method"] == "GET"
    assert seen["path"] == f"/v1/exec/polymarket/orders/{EXECUTION_ID}"
    assert execution == response["data"]


def test_build_cancel_returns_a_new_unsigned_intent() -> None:
    response = fidelity_response("execBuildCancel")
    handler, seen = _record(lambda: httpx.Response(200, json=response))

    cancel = _exec_client(handler).build_cancel("polymarket", EXECUTION_ID)

    assert seen["method"] == "POST"
    assert seen["path"] == f"/v1/exec/polymarket/orders/{EXECUTION_ID}/cancel"
    assert seen["body"] == {}
    assert uuid.UUID(str(seen["idempotency_key"])).version == 4
    assert cancel["intent"] == "cancel"
    # The cancel build carries its OWN id — that is what gets signed and submitted.
    assert cancel["executionId"] != EXECUTION_ID


def test_build_cancel_forwards_venue_specific_body() -> None:
    handler, seen = _record(lambda: httpx.Response(200, json=fidelity_response("execBuildCancel")))

    _exec_client(handler).build_cancel("rain", EXECUTION_ID, {"orderId": "17"})

    assert seen["body"] == {"orderId": "17"}


def test_build_modify_posts_the_requested_changes() -> None:
    handler, seen = _record(lambda: httpx.Response(200, json=fidelity_response("execBuildCancel")))

    _exec_client(handler).build_modify(
        "hyperliquid", EXECUTION_ID, {"price": 0.55, "size": 12}, idempotency_key="modify-1"
    )

    assert seen["method"] == "POST"
    assert seen["path"] == f"/v1/exec/hyperliquid/orders/{EXECUTION_ID}/modify"
    assert seen["body"] == {"price": 0.55, "size": 12}
    assert seen["idempotency_key"] == "modify-1"


def test_refresh_order_status_sends_no_idempotency_key() -> None:
    """Refresh only reads venue state, so the route requires no key (and we send none)."""
    response = fidelity_response("execOrderWithFills")
    handler, seen = _record(lambda: httpx.Response(200, json=response))

    refreshed = _exec_client(handler).refresh_order_status(
        "gemini", EXECUTION_ID, {"apiKey": "caller-key", "apiSecret": "caller-secret"}
    )

    assert seen["method"] == "POST"
    assert seen["path"] == f"/v1/exec/gemini/orders/{EXECUTION_ID}/refresh"
    assert seen["idempotency_key"] is None
    # Transient caller credentials are forwarded verbatim for this read; never stored here.
    assert seen["body"] == {"apiKey": "caller-key", "apiSecret": "caller-secret"}
    assert refreshed["venueRef"] == "0xvenue-order-ref"


@pytest.mark.parametrize(
    "method_name,status",
    [
        ("fetch_open_orders", "open"),
        ("fetch_closed_orders", "closed"),
        ("fetch_all_orders", "all"),
    ],
)
def test_order_list_verbs_send_their_status_bucket(method_name: str, status: str) -> None:
    response = fidelity_response("execOrderList")
    handler, seen = _record(lambda: httpx.Response(200, json=response))
    method = getattr(_exec_client(handler), method_name)

    orders = method("polymarket", cursor="cur-1", limit=25)

    assert seen["method"] == "GET"
    assert seen["path"] == "/v1/exec/polymarket/orders"
    assert seen["params"] == {"status": status, "cursor": "cur-1", "limit": "25"}
    assert orders == response["data"]
    assert orders.next_cursor == response["nextCursor"]


def test_partly_filled_is_an_execution_status_and_listed_as_open() -> None:
    assert "partly_filled" in get_args(ExecutionStatus)
    # The open and closed buckets together cover every status the server persists.
    assert set(get_args(ExecutionStatus)) == {
        "built", "signed", "submitted", "acked", "partly_filled",
        "filled", "failed", "expired", "canceled",
    }
    assert "partly_filled" in (ExecClient.fetch_open_orders.__doc__ or "")
    assert "partly_filled" not in (ExecClient.fetch_closed_orders.__doc__ or "")

    response = fidelity_response("execOrderList")
    order = {**response["data"][0], "status": "partly_filled"}
    handler, seen = _record(lambda: httpx.Response(200, json={**response, "data": [order]}))
    orders = _exec_client(handler).fetch_open_orders("polymarket")

    assert seen["params"] == {"status": "open"}
    assert orders[0]["status"] == "partly_filled"


def test_fetch_my_trades_pages_the_fill_tape() -> None:
    response = fidelity_response("execTradeList")
    handler, seen = _record(lambda: httpx.Response(200, json=response))

    fills = _exec_client(handler).fetch_my_trades("polymarket", cursor="1041", limit=50)

    assert seen["path"] == "/v1/exec/polymarket/trades"
    assert seen["params"] == {"cursor": "1041", "limit": "50"}
    assert fills[0]["fillId"] == "1042"
    assert fills.next_cursor == "1042"  # fill cursors are decimal, not UUIDs


def test_fetch_positions_preserves_the_derivation_disclosure() -> None:
    response = fidelity_response("execPositionList")
    handler, seen = _record(lambda: httpx.Response(200, json=response))

    positions = _exec_client(handler).fetch_positions("polymarket")

    assert seen["path"] == "/v1/exec/polymarket/positions"
    assert seen["params"] == {}
    assert positions[0]["netSize"] == 10
    # Fill-derived rows must stay labelled as derived, never passed off as venue-native.
    assert positions.meta == {"derivation": "fills"}


def test_fetch_balance_surfaces_the_honest_not_supported_refusal() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            501,
            json={
                "success": False,
                "error": {
                    "code": "NOT_SUPPORTED",
                    "message": "no lane exposes a native balance reader",
                    "retryable": False,
                },
            },
        )

    with pytest.raises(NotSupportedError):
        _exec_client(handler).fetch_balance("polymarket")


def test_exec_venue_and_execution_ids_are_url_encoded() -> None:
    handler, seen = _record(lambda: httpx.Response(200, json=fidelity_response("execBuildCancel")))

    _exec_client(handler).build_cancel("venue/x", "id/1")

    assert seen["raw_path"] == "/v1/exec/venue%2Fx/orders/id%2F1/cancel"


def test_hosted_execution_origin_constant_matches_openapi() -> None:
    assert PREDICTEFY_EXEC_BASE_URL == "https://exec.predictefy.com"


# -- Conditional (take-profit / stop-loss) orders ------------------------------
# Arm a trigger on an already-BUILT execution, then let Predictefy watch the book. The
# family is addressed under the reserved ``conditional`` venue slug, so these also pin
# that the paths are built from it rather than from a real venue.

CONDITIONAL_ID = "00000000-0000-4000-8000-0000000000c1"
SECOND_CONDITIONAL_ID = "00000000-0000-4000-8000-0000000000c2"

CONDITIONAL_ORDER = {
    "armCountry": "US",
    "createdAt": "2026-09-05T00:00:00.000Z",
    "executionId": EXECUTION_ID,
    "expiresAt": "2026-11-01T00:00:00.000Z",
    "fireAttempts": 0,
    "fireMode": "client",
    "id": CONDITIONAL_ID,
    "lastError": None,
    "marketId": "PRES-2028-DEM",
    "ocoGroupId": None,
    "outcomeId": "kalshi:PRES-2028-DEM:yes",
    "status": "armed",
    "trigger": {"when": "at_or_below", "price": 0.4, "tpsl": "sl"},
    "triggerEvidence": None,
    "triggeredAt": None,
    "updatedAt": "2026-09-05T00:00:00.000Z",
    "venue": "kalshi",
}

TRIGGERED_ORDER = {
    **CONDITIONAL_ORDER,
    "status": "triggered",
    "triggeredAt": "2026-09-05T00:05:00.000Z",
    "triggerEvidence": {"mark": 0.39, "samples": 2},
}


def test_arm_params_accept_every_trigger_shape() -> None:
    """The arm body takes the loose dict OR either precise shape.

    TypedDict requiredness is invariant, so naming only the loose one would make a
    checker reject the very shapes the SDK ships for precision.
    """
    trigger_hint = get_type_hints(ConditionalArmParams)["trigger"]
    assert get_origin(trigger_hint) is Union
    assert set(get_args(trigger_hint)) == {
        TriggerSpecParams,
        StoredTriggerSpec,
        TpslTriggerSpec,
    }

    shapes = [
        TriggerSpecParams(tpsl="sl", price=0.4),
        StoredTriggerSpec(when="at_or_below", price=0.4),
        TpslTriggerSpec(tpsl="tp", price=0.75),
    ]
    for index, trigger in enumerate(shapes):
        handler, seen = _record(
            lambda: httpx.Response(201, json={"success": True, "data": CONDITIONAL_ORDER})
        )
        params: ConditionalArmParams = {
            "fireMode": "client",
            "trigger": trigger,
            "expiresAt": "2026-11-01T00:00:00.000Z",
        }
        _exec_client(handler).arm_conditional_order(
            "kalshi", EXECUTION_ID, params, idempotency_key=f"arm-shape-{index}"
        )
        assert seen["body"]["trigger"] == dict(trigger)


def test_trigger_spec_params_is_constructible_either_way() -> None:
    """It is a CALLABLE TypedDict, and callers build trigger rules with it."""
    explicit = TriggerSpecParams(when="at_or_below", price=0.4)
    shorthand = TriggerSpecParams(tpsl="sl", price=0.4)

    assert explicit == {"when": "at_or_below", "price": 0.4}
    assert shorthand == {"tpsl": "sl", "price": 0.4}
    # Exactly one of `when` / `tpsl` is required, which no single TypedDict can state, so
    # neither is required here and the precise shapes carry that contract instead.
    assert TriggerSpecParams.__required_keys__ == frozenset({"price"})
    assert {"when", "tpsl"} <= TriggerSpecParams.__optional_keys__


def test_trigger_spec_accepts_the_tpsl_shorthand_without_when() -> None:
    """The guide documents ``{"tpsl": "sl", "price": 0.4}``: the route derives ``when`` from
    the stored order's side, so a typed caller must not be forced to supply it."""
    assert TpslTriggerSpec.__required_keys__ == frozenset({"price", "tpsl"})
    assert "when" in TpslTriggerSpec.__optional_keys__
    # The stored rule is always fully explicit, so reading one still finds `when`.
    assert StoredTriggerSpec.__required_keys__ == frozenset({"price", "when"})
    assert "tpsl" in StoredTriggerSpec.__optional_keys__

    handler, seen = _record(
        lambda: httpx.Response(201, json={"success": True, "data": CONDITIONAL_ORDER})
    )
    shorthand: TriggerSpecParams = {"tpsl": "sl", "price": 0.4}
    _exec_client(handler).arm_conditional_order(
        "kalshi",
        EXECUTION_ID,
        {
            "fireMode": "client",
            "trigger": shorthand,
            "expiresAt": "2026-11-01T00:00:00.000Z",
        },
        idempotency_key="arm-tpsl-1",
    )

    assert seen["body"]["trigger"] == {"tpsl": "sl", "price": 0.4}


def test_list_venues_reports_the_conditional_modes_per_venue() -> None:
    """The capability row is derived per venue: hyperliquid holds its own trigger."""
    handler, _ = _record(lambda: httpx.Response(200, json=fidelity_response("execListVenues")))

    venues = _exec_client(handler).list_venues()

    assert venues[0]["conditional"] == {"native": False, "hosted": False, "client": True}
    assert venues[1]["conditional"] == {"native": True, "hosted": False, "client": True}


def test_arm_conditional_order_posts_the_trigger_under_the_callers_own_key() -> None:
    handler, seen = _record(lambda: httpx.Response(201, json={"success": True, "data": CONDITIONAL_ORDER}))

    armed = _exec_client(handler).arm_conditional_order(
        "kalshi",
        EXECUTION_ID,
        {
            "fireMode": "client",
            "trigger": {"when": "at_or_below", "price": 0.4, "tpsl": "sl"},
            "expiresAt": "2026-11-01T00:00:00.000Z",
        },
        idempotency_key="arm-1",
    )

    assert seen["method"] == "POST"
    assert seen["path"] == f"/v1/exec/kalshi/orders/{EXECUTION_ID}/arm"
    # Never minted here: a fresh key per retry would arm a SECOND conditional order.
    assert seen["idempotency_key"] == "arm-1"
    assert seen["body"]["fireMode"] == "client"
    assert seen["body"]["trigger"]["tpsl"] == "sl"
    assert armed["status"] == "armed"


@pytest.mark.parametrize("key", ["", "   ", "\t\n", "undefined", "None", None, 7, []])
def test_arm_conditional_order_refuses_a_blank_or_malformed_key(key: object) -> None:
    # A blank key used to be replaced by a fresh one, so a retry armed a SECOND conditional order.
    handler, seen = _record(
        lambda: httpx.Response(201, json={"success": True, "data": CONDITIONAL_ORDER})
    )

    with pytest.raises(ValidationError) as caught:
        _exec_client(handler).arm_conditional_order(
            "kalshi",
            EXECUTION_ID,
            {
                "fireMode": "client",
                "trigger": {"tpsl": "sl", "price": 0.4},
                "expiresAt": "2026-11-01T00:00:00.000Z",
            },
            idempotency_key=key,  # type: ignore[arg-type]
        )

    assert caught.value.code == "INVALID_IDEMPOTENCY_KEY"
    assert caught.value.retryable is False
    assert seen == {}


def test_arm_conditional_order_carries_the_hosted_artifact_verbatim() -> None:
    hosted = {**CONDITIONAL_ORDER, "fireMode": "hosted", "venue": "limitless"}
    handler, seen = _record(lambda: httpx.Response(201, json={"success": True, "data": hosted}))

    _exec_client(handler).arm_conditional_order(
        "limitless",
        EXECUTION_ID,
        {
            "fireMode": "hosted",
            "trigger": {"when": "at_or_above", "price": 0.75},
            "expiresAt": "2026-11-01T00:00:00.000Z",
            "artifact": {"executionId": EXECUTION_ID, "signature": "0xabc"},
        },
        idempotency_key="arm-hosted-1",
    )

    assert seen["body"]["artifact"] == {"executionId": EXECUTION_ID, "signature": "0xabc"}


def test_list_conditional_orders_sends_the_filters_and_lifts_the_meta_cursor() -> None:
    handler, seen = _record(
        lambda: ok([CONDITIONAL_ORDER], meta={"nextCursor": CONDITIONAL_ID})
    )

    page = _exec_client(handler).list_conditional_orders(
        status="armed,triggered", venue="kalshi", limit=25
    )

    assert seen["method"] == "GET"
    assert seen["path"] == "/v1/exec/conditional"
    assert seen["params"] == {"status": "armed,triggered", "venue": "kalshi", "limit": "25"}
    assert page == [CONDITIONAL_ORDER]
    # The cursor rides inside `meta` here, so the shared unwrapper would have left it unset.
    assert page.next_cursor == CONDITIONAL_ID


def test_list_conditional_orders_narrows_the_page_locally_for_a_fire_mode() -> None:
    hosted = {**CONDITIONAL_ORDER, "id": SECOND_CONDITIONAL_ID, "fireMode": "hosted"}
    handler, seen = _record(
        lambda: ok([hosted, CONDITIONAL_ORDER], meta={"nextCursor": CONDITIONAL_ID})
    )

    page = _exec_client(handler).list_conditional_orders(fire_mode="client")

    assert seen["params"]["fireMode"] == "client"
    # A server that does not filter yet returns every mode, so the page is narrowed here.
    assert page == [CONDITIONAL_ORDER]
    # The cursor belongs to the UNFILTERED page and still pages the caller forward, and
    # rawCount says how many rows that page actually held.
    assert page.next_cursor == CONDITIONAL_ID
    assert page.meta["rawCount"] == 2


def test_list_conditional_orders_returns_every_mode_without_a_fire_mode() -> None:
    hosted = {**CONDITIONAL_ORDER, "id": SECOND_CONDITIONAL_ID, "fireMode": "hosted"}
    handler, seen = _record(lambda: ok([hosted, CONDITIONAL_ORDER], meta={"nextCursor": None}))

    page = _exec_client(handler).list_conditional_orders()

    assert "fireMode" not in seen["params"]
    assert page == [hosted, CONDITIONAL_ORDER]
    assert page.meta["rawCount"] == 2  # nothing was narrowed away


def test_list_conditional_orders_drops_the_null_cursor_of_the_last_page() -> None:
    handler, seen = _record(lambda: ok([CONDITIONAL_ORDER], meta={"nextCursor": None}))

    page = _exec_client(handler).list_conditional_orders()

    assert seen["params"] == {}
    assert page.next_cursor is None


def test_get_conditional_order_reads_one_order_with_its_event_trail() -> None:
    events = [
        {
            "actor": "api",
            "evidence": {"fireMode": "client"},
            "fromStatus": None,
            "id": 1,
            "toStatus": "armed",
            "ts": "2026-09-05T00:00:00.000Z",
        }
    ]
    handler, seen = _record(lambda: ok({**CONDITIONAL_ORDER, "events": events}))

    order = _exec_client(handler).get_conditional_order(CONDITIONAL_ID)

    assert seen["method"] == "GET"
    assert seen["path"] == f"/v1/exec/conditional/{CONDITIONAL_ID}"
    assert order["events"] == events


def test_cancel_conditional_order_uses_a_stable_per_order_key() -> None:
    handler, seen = _record(lambda: ok({**CONDITIONAL_ORDER, "status": "canceled"}))

    canceled = _exec_client(handler).cancel_conditional_order(CONDITIONAL_ID)

    assert seen["method"] == "POST"
    assert seen["path"] == f"/v1/exec/conditional/{CONDITIONAL_ID}/cancel"
    # Cancelling twice is a no-op success, so the default key is stable, not a fresh uuid.
    assert seen["idempotency_key"] == f"cancel-conditional:{CONDITIONAL_ID}"
    assert seen["body"] == {}
    assert canceled["status"] == "canceled"


def test_report_conditional_order_posts_the_execution_and_venue_reference() -> None:
    handler, seen = _record(lambda: ok({**TRIGGERED_ORDER, "status": "fired"}))

    fired = _exec_client(handler).report_conditional_order(
        CONDITIONAL_ID,
        execution_id=EXECUTION_ID,
        venue_ref="kalshi-order-77",
        idempotency_key="report-1",
    )

    assert seen["method"] == "POST"
    assert seen["path"] == f"/v1/exec/conditional/{CONDITIONAL_ID}/report"
    assert seen["idempotency_key"] == "report-1"
    assert seen["body"] == {"executionId": EXECUTION_ID, "venueRef": "kalshi-order-77"}
    assert fired["status"] == "fired"


def test_report_conditional_order_sends_a_not_submitted_outcome() -> None:
    """The escape hatch from an order that can no longer be canceled: the venue never took it."""
    handler, seen = _record(lambda: ok({**TRIGGERED_ORDER, "status": "fire_failed"}))

    closed = _exec_client(handler).report_conditional_order(
        CONDITIONAL_ID, outcome="not_submitted"
    )

    assert seen["method"] == "POST"
    assert seen["path"] == f"/v1/exec/conditional/{CONDITIONAL_ID}/report"
    # No executionId or venueRef: the route refuses a not_submitted report carrying either.
    assert seen["body"] == {"outcome": "not_submitted"}
    assert closed["status"] == "fire_failed"


def test_report_conditional_order_passes_an_explicit_fired_outcome() -> None:
    handler, seen = _record(lambda: ok({**TRIGGERED_ORDER, "status": "fired"}))

    _exec_client(handler).report_conditional_order(
        CONDITIONAL_ID, outcome="fired", execution_id=EXECUTION_ID
    )

    assert seen["body"] == {"outcome": "fired", "executionId": EXECUTION_ID}


def test_report_conditional_order_omits_absent_fields_and_defaults_its_key() -> None:
    handler, seen = _record(lambda: ok({**TRIGGERED_ORDER, "status": "fired"}))

    _exec_client(handler).report_conditional_order(CONDITIONAL_ID)

    assert seen["idempotency_key"] == f"report-conditional:{CONDITIONAL_ID}"
    assert seen["body"] == {}  # absent fields are omitted, never sent as nulls


def test_serve_conditional_fires_each_order_once_and_stops_when_asked() -> None:
    """Poll two REPEATS the order already served and adds a new one, so the dedupe is what
    decides: the repeat must be skipped and only the new order fired."""
    stop = threading.Event()
    second = {**TRIGGERED_ORDER, "id": SECOND_CONDITIONAL_ID}
    polls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal polls
        polls += 1
        assert dict(request.url.params) == {"status": "triggered", "fireMode": "client"}
        if polls == 1:
            return ok([TRIGGERED_ORDER], meta={"nextCursor": None})
        return ok([TRIGGERED_ORDER, second], meta={"nextCursor": None})

    seen: list[str] = []

    def on_triggered(order: dict) -> None:
        seen.append(order["id"])
        if order["id"] == SECOND_CONDITIONAL_ID:
            stop.set()

    _exec_client(handler).serve_conditional(on_triggered, poll_s=0.001, stop=stop)

    assert polls == 2
    assert seen == [CONDITIONAL_ID, SECOND_CONDITIONAL_ID]


def test_serve_conditional_asks_for_client_mode_and_skips_a_hosted_order() -> None:
    """A hosted order is Predictefy's to fire, never the caller's.

    An older server without the query filter still returns one, so the loop must also
    filter what it got back.
    """
    stop = threading.Event()
    hosted = {**TRIGGERED_ORDER, "id": SECOND_CONDITIONAL_ID, "fireMode": "hosted"}
    polls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal polls
        polls += 1
        params = dict(request.url.params)
        assert params["status"] == "triggered"
        assert params["fireMode"] == "client"
        if polls == 2:
            stop.set()
        return ok([hosted, TRIGGERED_ORDER], meta={"nextCursor": None})

    seen: list[str] = []
    _exec_client(handler).serve_conditional(
        lambda order: seen.append(order["id"]), poll_s=0.001, stop=stop
    )

    assert seen == [CONDITIONAL_ID]


def test_serve_conditional_stops_the_batch_the_moment_a_callback_stops_it() -> None:
    """One page carrying TWO triggered orders: A's callback stops, so B must never fire."""
    stop = threading.Event()
    second = {**TRIGGERED_ORDER, "id": SECOND_CONDITIONAL_ID}
    polls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal polls
        polls += 1
        return ok([TRIGGERED_ORDER, second], meta={"nextCursor": None})

    seen: list[str] = []

    def on_triggered(order: dict) -> None:
        seen.append(order["id"])
        stop.set()

    _exec_client(handler).serve_conditional(on_triggered, poll_s=0.001, stop=stop)

    # Shutdown must not initiate another submission.
    assert seen == [CONDITIONAL_ID]
    assert polls == 1


def test_serve_conditional_serves_nothing_when_stopped_during_the_list_call() -> None:
    stop = threading.Event()
    polls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal polls
        polls += 1
        stop.set()  # stopped while the page is still on the wire
        return ok(
            [TRIGGERED_ORDER, {**TRIGGERED_ORDER, "id": SECOND_CONDITIONAL_ID}],
            meta={"nextCursor": None},
        )

    seen: list[str] = []
    _exec_client(handler).serve_conditional(seen.append, poll_s=0.001, stop=stop)

    assert polls == 1
    assert seen == []


def test_serve_conditional_walks_every_page_so_an_older_trigger_is_never_starved() -> None:
    """The route serves the 50 NEWEST first.

    Without a cursor walk the 51st trigger sits behind a full page of already-served ids
    and never reaches the callback.
    """
    stop = threading.Event()
    page_one = [{**TRIGGERED_ORDER, "id": f"page1-{i}"} for i in range(50)]
    page_two = {**TRIGGERED_ORDER, "id": "page2-0"}
    cursors: list[str | None] = []
    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        cursors.append(dict(request.url.params).get("cursor"))
        if calls == 3:
            stop.set()  # the walk under test finished on the first poll
        if calls == 2:
            return ok([page_two], meta={"nextCursor": None})
        return ok(page_one, meta={"nextCursor": "CUR1"})

    seen: list[str] = []
    _exec_client(handler).serve_conditional(
        lambda order: seen.append(order["id"]), poll_s=0.001, stop=stop
    )

    assert len(seen) == 51
    assert seen[-1] == "page2-0"
    # Page two carries EXACTLY the cursor page one handed back; each poll restarts at page one.
    assert cursors == [None, "CUR1", None]


def test_serve_conditional_starts_no_further_page_request_once_stopped() -> None:
    """Every page carries a continuation cursor, so only the stop can end this walk.

    The one order on the page is also its LAST, which is where the old check never
    looked again.
    """
    stop = threading.Event()
    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return ok([{**TRIGGERED_ORDER, "id": f"o-{calls}"}], meta={"nextCursor": f"CUR{calls}"})

    errors: list[BaseException] = []
    seen: list[str] = []

    def on_triggered(order: dict) -> None:
        seen.append(order["id"])
        stop.set()

    _exec_client(handler).serve_conditional(
        on_triggered, poll_s=0.001, stop=stop, on_error=errors.append
    )

    assert calls == 1
    assert seen == ["o-1"]
    assert errors == []


def test_serve_conditional_resumes_past_max_pages_so_a_deep_trigger_is_never_starved() -> None:
    """1,001 triggers at 50 rows a page is 21 pages: one bounded walk cannot reach the last."""
    stop = threading.Event()
    every = [{**TRIGGERED_ORDER, "id": f"t-{i:04d}"} for i in range(1001)]
    ids = [order["id"] for order in every]
    calls = 0

    # Keyset paging over the whole set, exactly as the route does: the cursor is the last id
    # of the previous page.
    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        if calls > 100:
            stop.set()  # a loop that never reaches the end must not hang
        cursor = dict(request.url.params).get("cursor")
        start = 0 if cursor is None else ids.index(cursor) + 1
        rows = every[start : start + 50]
        next_cursor = rows[-1]["id"] if start + len(rows) < len(every) else None
        return ok(rows, meta={"nextCursor": next_cursor})

    seen: list[str] = []

    def on_triggered(order: dict) -> None:
        seen.append(order["id"])
        if len(seen) == len(every):
            stop.set()

    _exec_client(handler).serve_conditional(
        on_triggered, poll_s=0.001, max_pages=20, stop=stop
    )

    assert len(seen) == 1001
    assert len(set(seen)) == 1001
    # 20 pages on the first poll, then the walk RESUMES at page 21 rather than restarting.
    assert calls == 21


def test_serve_conditional_keeps_paging_when_narrowing_empties_a_page() -> None:
    """The route does not filter fireMode yet: page one is 50 hosted rows, so narrowing
    empties it, and the only client trigger sits on page two behind them. An empty NARROWED
    page is not the end of the window; only the server's cursor says that."""
    stop = threading.Event()
    hosted_page = [
        {**TRIGGERED_ORDER, "id": f"hosted-{i}", "fireMode": "hosted"} for i in range(50)
    ]
    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        if calls > 20:
            stop.set()  # a loop that never reaches page two must not hang
        if "cursor" in dict(request.url.params):
            return ok([TRIGGERED_ORDER], meta={"nextCursor": None})
        return ok(hosted_page, meta={"nextCursor": "CUR1"})

    seen: list[str] = []

    def on_triggered(order: dict) -> None:
        seen.append(order["id"])
        stop.set()

    _exec_client(handler).serve_conditional(on_triggered, poll_s=0.001, stop=stop)

    assert seen == [CONDITIONAL_ID]
    assert calls == 2  # both pages inside the FIRST poll


def test_serve_conditional_stops_walking_pages_at_max_pages() -> None:
    """A server that always hands back a cursor must not pin the loop inside one poll."""
    stop = threading.Event()
    cursors: list[str | None] = []
    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        cursors.append(dict(request.url.params).get("cursor"))
        if calls == 3:
            stop.set()  # the 3rd call is the SECOND poll's first page
        return ok([{**TRIGGERED_ORDER, "id": f"o-{calls}"}], meta={"nextCursor": f"CUR{calls}"})

    seen: list[str] = []
    _exec_client(handler).serve_conditional(
        lambda order: seen.append(order["id"]), poll_s=0.001, max_pages=2, stop=stop
    )

    assert calls == 3
    assert seen == ["o-1", "o-2"]
    # Two pages inside ONE poll, then the next tick RESUMES at the third rather than
    # restarting: the bound paces the walk, it does not truncate the window.
    assert cursors == [None, "CUR1", "CUR2"]


def test_serve_conditional_keeps_polling_after_a_failed_list_call() -> None:
    stop = threading.Event()
    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        if calls == 1:
            return err(503, "UPSTREAM_UNAVAILABLE", "venue read failed", retryable=True)
        if calls == 3:
            stop.set()
        return ok([TRIGGERED_ORDER], meta={"nextCursor": None})

    errors: list[BaseException] = []
    seen: list[str] = []
    _exec_client(handler).serve_conditional(
        lambda order: seen.append(order["id"]),
        poll_s=0.001,
        stop=stop,
        on_error=errors.append,
    )

    # A lost poll is a retry on the next tick, not the end of the loop.
    assert calls == 3
    assert seen == [CONDITIONAL_ID]
    assert len(errors) == 1
    assert isinstance(errors[0], PredictefyError)


def test_serve_conditional_swallows_a_failed_poll_without_an_on_error() -> None:
    stop = threading.Event()
    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        if calls == 1:
            return err(503, "UPSTREAM_UNAVAILABLE", "venue read failed", retryable=True)
        if calls == 3:
            stop.set()
        return ok([TRIGGERED_ORDER], meta={"nextCursor": None})

    seen: list[str] = []
    _exec_client(handler).serve_conditional(
        lambda order: seen.append(order["id"]), poll_s=0.001, stop=stop
    )

    assert seen == [CONDITIONAL_ID]


def test_serve_conditional_still_ends_the_loop_when_the_callback_raises() -> None:
    """A failed POLL is retried; a failed CALLBACK is the caller's own error and propagates."""
    stop = threading.Event()

    def handler(request: httpx.Request) -> httpx.Response:
        return ok([TRIGGERED_ORDER], meta={"nextCursor": None})

    def on_triggered(order: dict) -> None:
        raise RuntimeError("submit failed")

    with pytest.raises(RuntimeError, match="submit failed"):
        _exec_client(handler).serve_conditional(on_triggered, poll_s=0.001, stop=stop)


def test_serve_conditional_stops_during_a_429_backoff_without_polling_again() -> None:
    """The route asks for a 30s backoff.

    A caller who stops during it must not have another GET issued on its behalf when the
    wait ends.
    """
    stop = threading.Event()
    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return err(429, "RATE_LIMITED", retryable=True, headers={"retry-after": "30"})

    slept: list[int] = []

    def sleep(ms: int) -> None:
        slept.append(ms)
        stop.set()  # the caller stops WHILE the backoff is running

    def on_triggered(order: dict) -> None:
        raise AssertionError("must not be called")

    errors: list[BaseException] = []
    client = make_client(handler, exec_base_url=EXEC_URL, sleep=sleep).exec
    client.serve_conditional(on_triggered, poll_s=0.001, stop=stop, on_error=errors.append)

    # The backoff is waited in slices, so the stop is noticed instead of sat out.
    assert slept == [250]
    assert calls == 1
    # A stop is the caller's own doing, so the loop leaves quietly rather than reporting.
    assert errors == []


def test_serve_conditional_returns_without_polling_when_already_stopped() -> None:
    stop = threading.Event()
    stop.set()

    def handler(request: httpx.Request) -> httpx.Response:
        raise AssertionError("must not poll once stopped")

    def on_triggered(order: dict) -> None:
        raise AssertionError("must not be called")

    _exec_client(handler).serve_conditional(on_triggered, stop=stop)


@pytest.mark.parametrize("max_pages", [0, -1, False, True, 1.5, "3", None])
def test_serve_conditional_rejects_a_bad_max_pages_before_any_request(max_pages) -> None:
    """``max_pages <= 0`` would poll an empty range forever and silently serve nothing."""

    def handler(request: httpx.Request) -> httpx.Response:
        raise AssertionError("must not call the API with an invalid argument")

    with pytest.raises(ValueError, match="max_pages must be an integer >= 1"):
        _exec_client(handler).serve_conditional(lambda order: None, max_pages=max_pages)


@pytest.mark.parametrize(
    "poll_s", [-0.1, float("nan"), float("inf"), -(10**400), 10**400, True, "1", None]
)
def test_serve_conditional_rejects_a_bad_poll_s_before_any_request(poll_s) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        raise AssertionError("must not call the API with an invalid argument")

    with pytest.raises(ValueError, match="poll_s must be a finite number >= 0"):
        _exec_client(handler).serve_conditional(lambda order: None, poll_s=poll_s)


def test_serve_conditional_forgets_ids_that_left_triggered_after_a_complete_sweep() -> None:
    """Sweep two no longer lists ``a``, so a finished sweep frees it. ``b`` stays triggered
    through every sweep and is served once. ``a`` reappearing in sweep three is served again
    only because its memory was released."""
    stop = threading.Event()
    a = {**TRIGGERED_ORDER, "id": "a"}
    b = {**TRIGGERED_ORDER, "id": "b"}
    windows = [[a, b], [b], [a, b]]
    polls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal polls
        rows = windows[min(polls, len(windows) - 1)]
        polls += 1
        if polls > 10:
            stop.set()  # a loop that never serves the third order must not hang
        return ok(rows, meta={"nextCursor": None})

    seen: list[str] = []

    def on_triggered(order: dict) -> None:
        seen.append(order["id"])
        if len(seen) == 3:
            stop.set()

    _exec_client(handler).serve_conditional(on_triggered, poll_s=0.001, stop=stop)

    assert seen == ["a", "b", "a"]
    assert polls == 3


def test_serve_conditional_keeps_ids_when_a_truncated_sweep_resumes_across_polls() -> None:
    """With ``max_pages=1`` one sweep spans two polls. Pruning against only the LAST poll's
    ids would forget ``a`` (page one) and serve it twice when the next sweep starts."""
    stop = threading.Event()
    a = {**TRIGGERED_ORDER, "id": "a"}
    b = {**TRIGGERED_ORDER, "id": "b"}
    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        if calls == 5:
            stop.set()
        if dict(request.url.params).get("cursor") == "C1":
            return ok([b], meta={"nextCursor": None})
        return ok([a], meta={"nextCursor": "C1"})

    seen: list[str] = []
    _exec_client(handler).serve_conditional(
        lambda order: seen.append(order["id"]), poll_s=0.001, max_pages=1, stop=stop
    )

    assert calls == 5  # a, b, a, b, a pages: two full sweeps and the start of a third
    assert seen == ["a", "b"]


def test_serve_conditional_keeps_ids_when_a_sweep_errors_partway() -> None:
    """The errored sweep only saw page one, so it must not prune ``a`` from page two."""
    stop = threading.Event()
    a = {**TRIGGERED_ORDER, "id": "a"}
    b = {**TRIGGERED_ORDER, "id": "b"}
    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        on_page_two = dict(request.url.params).get("cursor") == "C1"
        if calls == 4:  # poll two, page two: the sweep fails after page one
            return err(503, "UPSTREAM_UNAVAILABLE", "venue read failed", retryable=True)
        if calls == 7:
            stop.set()  # poll four: call 6 (poll three, page two) ran the loop and re-listed a
        return ok([a] if on_page_two else [b], meta={"nextCursor": None if on_page_two else "C1"})

    errors: list[BaseException] = []
    seen: list[str] = []
    _exec_client(handler).serve_conditional(
        lambda order: seen.append(order["id"]),
        poll_s=0.001,
        stop=stop,
        on_error=errors.append,
    )

    assert calls == 7
    assert len(errors) == 1
    assert seen == ["b", "a"]  # a is never served twice


def test_serve_conditional_bounds_its_memory_when_sweeps_never_complete(monkeypatch) -> None:
    """A server that always returns a cursor never finishes a sweep, so only the safety cap
    bounds the dedupe set. The oldest id is dropped first."""
    import importlib

    monkeypatch.setattr(importlib.import_module("predictefy.client"), "_MAX_SERVED_IDS", 3)
    stop = threading.Event()
    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        if calls > 10:
            stop.set()  # a loop that never re-serves the evicted id must not hang
        # Calls 1-4 are new ids, call 5 repeats a recent one, call 6 repeats the evicted one.
        order_id = {1: "o-1", 2: "o-2", 3: "o-3", 4: "o-4", 5: "o-4", 6: "o-1"}[calls]
        return ok([{**TRIGGERED_ORDER, "id": order_id}], meta={"nextCursor": f"CUR{calls}"})

    seen: list[str] = []

    def on_triggered(order: dict) -> None:
        seen.append(order["id"])
        if len(seen) == 5:
            stop.set()

    _exec_client(handler).serve_conditional(on_triggered, poll_s=0.001, max_pages=1, stop=stop)

    assert seen == ["o-1", "o-2", "o-3", "o-4", "o-1"]
    assert calls == 6


def _serve_windows(windows: list[str], cap: int, monkeypatch) -> list[str]:
    """Run ``serve_conditional`` over one single-page window per poll (each letter is an order
    id) with the served-id cap set to ``cap``. Returns the ids handed to the callback."""
    import importlib

    monkeypatch.setattr(importlib.import_module("predictefy.client"), "_MAX_SERVED_IDS", cap)
    stop = threading.Event()
    polls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal polls
        rows = [{**TRIGGERED_ORDER, "id": c} for c in windows[min(polls, len(windows) - 1)]]
        polls += 1
        if polls > len(windows):
            stop.set()  # one extra poll proves the last window finished without a re-serve
        return ok(rows, meta={"nextCursor": None})

    seen: list[str] = []
    _exec_client(handler).serve_conditional(
        lambda order: seen.append(order["id"]), poll_s=0.001, stop=stop
    )
    return seen


def test_serve_conditional_does_not_reserve_an_id_a_complete_sweep_evicted(monkeypatch) -> None:
    """Cap 2: sweep two evicts ``b`` to fit ``c`` but ``a`` is still listed, so sweep three must
    not serve ``a`` again."""
    assert _serve_windows(["ab", "ac", "ac"], 2, monkeypatch) == ["a", "b", "c"]


def test_serve_conditional_drops_a_stale_id_after_an_oversized_complete_sweep(monkeypatch) -> None:
    """Cap 3: sweep two lists four ids and does not list ``s``. ``s`` must not be retained, so
    it is served again when it returns in sweep three."""
    seen = _serve_windows(["abs", "abcd", "s"], 3, monkeypatch)
    assert seen == ["a", "b", "s", "c", "d", "s"]
