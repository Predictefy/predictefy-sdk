"""Funding and bridge verbs — mocked reads transport only (ZERO network).

Every response here is caller-signable or provider-native material: the SDK transports it,
never signs it, and never receives a key. Fixtures mirror the OpenAPI response shapes.
"""

from __future__ import annotations

import json

import httpx

from helpers import fidelity_response, make_client
from predictefy import ExecutableFundingStep


def _record(response_factory):
    """Record (method, path, params, body) and return a fixed response."""
    seen: dict[str, object] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["method"] = request.method
        seen["path"] = request.url.path
        seen["raw_path"] = request.url.raw_path.split(b"?", 1)[0].decode()
        seen["params"] = dict(request.url.params)
        seen["body"] = json.loads(request.content) if request.content else None
        return response_factory()

    return handler, seen


def _funding(handler):
    return make_client(handler).funding


def test_get_requirements_returns_the_registry_entry() -> None:
    response = fidelity_response("fundingRequirements")
    handler, seen = _record(lambda: httpx.Response(200, json=response))

    requirements = _funding(handler).get_requirements("polymarket")

    assert seen["method"] == "GET"
    assert seen["path"] == "/v1/funding/polymarket/requirements"
    assert requirements == response["data"]
    assert requirements["fundingClass"] == "needs_deposit"
    assert requirements["approval"]["kind"] == "erc20_approve"


def test_get_requirements_encodes_the_venue_segment() -> None:
    response = fidelity_response("fundingRequirements")
    handler, seen = _record(lambda: httpx.Response(200, json=response))

    _funding(handler).get_requirements("venue/x")

    assert seen["raw_path"] == "/v1/funding/venue%2Fx/requirements"


def test_build_funding_steps_returns_ordered_unsigned_polymarket_transactions() -> None:
    response = fidelity_response("polymarketFundingSteps")
    handler, seen = _record(lambda: httpx.Response(200, json=response))

    steps = _funding(handler).build_funding_steps(
        "polymarket",
        {
            "amount": "25",
            "sourceAsset": "usdce",
            "exchange": "ctf",
            "recipient": "0x1111111111111111111111111111111111111111",
        },
    )

    assert seen["method"] == "POST"
    assert seen["path"] == "/v1/funding/polymarket/steps"
    assert seen["body"]["sourceAsset"] == "usdce"
    assert steps == response["data"]
    # The caller signs and broadcasts each transaction itself, in index order.
    assert [step["index"] for step in steps["steps"]] == [1, 2, 3]
    assert steps["steps"][0]["unsignedTransaction"]["chainId"] == 137
    # Only the finite pUSD approval is flagged; the other steps omit the optional key.
    assert [step.get("skipIfMaxApproved") for step in steps["steps"]] == [None, None, True]
    assert "skipIfMaxApproved" in ExecutableFundingStep.__annotations__
    assert "skipIfMaxApproved" in ExecutableFundingStep.__optional_keys__


def test_build_funding_steps_reports_hyperliquid_readiness_without_steps() -> None:
    response = fidelity_response("hyperliquidFundingSteps")
    handler, seen = _record(lambda: httpx.Response(200, json=response))

    steps = _funding(handler).build_funding_steps(
        "hyperliquid",
        {"owner": "0x1111111111111111111111111111111111111111", "targetAmount": "12.5"},
    )

    assert seen["path"] == "/v1/funding/hyperliquid/steps"
    assert steps["reason"] == "insufficient_spot_usdc"
    assert steps["readiness"]["shortfall"] == "8.000000"
    # First-party HIP-4 collateral already lives in spot, so no transfer step is returned.
    assert steps["steps"] == []


def test_get_bridge_quote_preserves_provider_provenance() -> None:
    response = fidelity_response("bridgeQuote")
    handler, seen = _record(lambda: httpx.Response(200, json=response))

    quote = _funding(handler).get_bridge_quote(
        {
            "fromChain": "42161",
            "fromToken": "0x5555555555555555555555555555555555555555",
            "fromAmount": "25000000",
            "fromAddress": "0x1111111111111111111111111111111111111111",
            "toVenue": "hyperliquid",
        }
    )

    assert seen["method"] == "GET"
    assert seen["path"] == "/v1/bridge/quote"
    assert seen["params"] == {
        "fromChain": "42161",
        "fromToken": "0x5555555555555555555555555555555555555555",
        "fromAmount": "25000000",
        "fromAddress": "0x1111111111111111111111111111111111111111",
        "toVenue": "hyperliquid",
    }
    # The envelope is preserved: meta.provenance names which provider actually answered.
    assert quote == response
    assert quote["meta"]["provenance"] == {"source": "glide"}
    assert quote["data"][0]["totalFeeUSD"] == "0.27"


def test_create_bridge_session_returns_the_unsigned_payment_envelope() -> None:
    response = fidelity_response("bridgeSession")
    handler, seen = _record(lambda: httpx.Response(200, json=response))

    session = _funding(handler).create_bridge_session(
        {
            "fromChain": 42161,
            "fromToken": "0x5555555555555555555555555555555555555555",
            "fromAmount": "25000000",
            "fromAddress": "0x1111111111111111111111111111111111111111",
            "toVenue": "hyperliquid",
            "paymentCurrency": "eip155:42161/erc20:0x5555555555555555555555555555555555555555",
        }
    )

    assert seen["method"] == "POST"
    assert seen["path"] == "/v1/bridge/session"
    assert seen["body"]["toVenue"] == "hyperliquid"
    assert session["data"]["paymentAction"] == "signAndSendTransaction"
    # The caller's own wallet signs and broadcasts this; Predictefy never holds the key.
    assert session["data"]["unsignedTransaction"]["input"] == "0xa9059cbb"
    assert session["meta"]["provenance"] == {"source": "glide"}


def test_get_bridge_session_polls_provider_status_verbatim() -> None:
    response = fidelity_response("bridgeSession")
    handler, seen = _record(lambda: httpx.Response(200, json=response))
    session_id = "00000000-0000-4000-8000-0000000000b1"

    session = _funding(handler).get_bridge_session(session_id)

    assert seen["method"] == "GET"
    assert seen["path"] == f"/v1/bridge/session/{session_id}"
    assert session == response
    assert session["data"]["sponsoredTransactionHash"] is None


def test_update_bridge_session_payment_reports_the_broadcast_hash() -> None:
    response = fidelity_response("bridgeSessionPaymentUpdate")
    handler, seen = _record(lambda: httpx.Response(200, json=response))
    session_id = "00000000-0000-4000-8000-0000000000b1"
    tx_hash = "0x" + "11" * 32

    result = _funding(handler).update_bridge_session_payment(
        session_id, {"paymentTransactionHash": tx_hash}
    )

    assert seen["method"] == "POST"
    assert seen["path"] == f"/v1/bridge/session/{session_id}/payment"
    assert seen["body"] == {"paymentTransactionHash": tx_hash}
    assert result["data"]["success"] is True


def test_bridge_session_id_is_url_encoded() -> None:
    handler, seen = _record(lambda: httpx.Response(200, json=fidelity_response("bridgeSession")))

    _funding(handler).get_bridge_session("session/1")

    assert seen["raw_path"] == "/v1/bridge/session/session%2F1"


def test_get_bridge_status_preserves_recovery_substates() -> None:
    response = fidelity_response("bridgeStatus")
    handler, seen = _record(lambda: httpx.Response(200, json=response))

    status = _funding(handler).get_bridge_status(
        {"txHash": "0x" + "11" * 32, "fromChain": "42161", "toChain": "1"}
    )

    assert seen["method"] == "GET"
    assert seen["path"] == "/v1/bridge/status"
    assert seen["params"]["txHash"] == "0x" + "11" * 32
    # Status is richer than PENDING/DONE/FAILED — never collapse the provider's vocabulary.
    assert status["data"]["status"] == "PARTIAL"
    assert status["data"]["substatus"] == "REFUNDED"
    assert status["meta"]["provenance"] == {"source": "lifi"}
