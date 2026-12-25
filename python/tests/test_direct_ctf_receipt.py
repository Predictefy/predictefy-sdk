"""Unit tests for fail-closed CTF receipt, cancel, and no-eviction order-binding parser."""
from __future__ import annotations

import json
from dataclasses import replace
from fractions import Fraction
from typing import Any

import pytest

from predictefy.direct import Fill, OrderResult, VenueResponse
from predictefy.direct._ctf_receipt import (
    BoundedOrderRegistry,
    SubmittedCtfOrderBinding,
    parse_ctf_cancel_receipt,
    parse_ctf_submit_receipt,
)

MAKER = "0x17c5185167401eD00cF5F5b2fc97D9BBfDb7D025"
OTHER_ADDR = "0x05c748E2f4DcDe0ec9Fa8DDc40DE6b867f923fa5"
ZERO_ADDR = "0x0000000000000000000000000000000000000000"
SIG_A = "0x" + "ab" * 65
SIG_B = "0x" + "cd" * 65
TX_HASH = "0x" + "ef" * 32


def _resp(body: object, status: int = 200) -> VenueResponse:
    return VenueResponse(status, json.dumps(body).encode("utf-8"))


def _binding(
    client_id: str = "c-1",
    *,
    venue_order_id: str | None = "o-1",
    side: str = "buy",
    price: str = "0.50",
    quantity: str = "10",
    token_id: str = "123456",
    salt: str = "42",
    signature: str = SIG_A,
    maker: str = MAKER,
) -> SubmittedCtfOrderBinding:
    return SubmittedCtfOrderBinding(
        client_order_id=client_id,
        token_id=token_id,
        maker=maker,
        side=side,  # type: ignore[arg-type]
        price=Fraction(price),
        quantity=Fraction(quantity),
        salt=salt,
        signature=signature,
        venue_order_id=venue_order_id,
    )


def test_binding_validation_and_normalization() -> None:
    b = _binding(maker=MAKER.lower(), signature="0x" + SIG_A[2:].upper(), token_id=98765, salt=7)  # type: ignore[arg-type]
    assert b.maker == MAKER
    assert b.signature == SIG_A
    assert b.token_id == "98765"
    assert b.salt == "7"
    assert b.side == "buy"

    bad_kwargs: list[dict[str, Any]] = [
        {"client_order_id": "  "},
        {"client_order_id": ""},
        {"token_id": "  "},
        {"token_id": -1},
        {"maker": ZERO_ADDR},
        {"maker": "0x1234"},
        {"side": "long"},
        {"side": 0},
        {"side": True},
        {"price": Fraction(0)},
        {"price": Fraction(1)},
        {"price": Fraction(-1, 2)},
        {"price": 0.5},
        {"quantity": Fraction(0)},
        {"quantity": Fraction(-5)},
        {"quantity": 10},
        {"salt": -1},
        {"salt": True},
        {"salt": "001"},
        {"salt": str(1 << 256)},
        {"signature": "0x" + "ab" * 64},
        {"signature": "ab" * 65},
        {"signature": "0x" + "zz" * 65},
        {"signature": "0X" + "AB" * 65},
        {"venue_order_id": "  "},
    ]
    for kw in bad_kwargs:
        base: dict[str, Any] = dict(
            client_order_id="c-1",
            token_id="1",
            maker=MAKER,
            side="buy",
            price=Fraction("0.5"),
            quantity=Fraction(10),
            salt="1",
            signature=SIG_A,
            venue_order_id="o-1",
        )
        base.update(kw)
        with pytest.raises(ValueError):
            SubmittedCtfOrderBinding(**base)


def test_registry_no_eviction_capacity_and_lifecycle() -> None:
    for bad_cap in (0, -1, True, "2"):
        with pytest.raises(ValueError):
            BoundedOrderRegistry(max_entries=bad_cap)  # type: ignore[arg-type]

    reg = BoundedOrderRegistry(max_entries=2)
    b1 = _binding("c-1", venue_order_id=None)
    b2 = _binding("c-2", venue_order_id="o-2")
    b3 = _binding("c-3", venue_order_id="o-3")
    reg.register(b1)
    reg.register(b2)
    assert len(reg) == 2

    # Duplicate client ID and duplicate venue ID fail closed.
    with pytest.raises(ValueError):
        reg.register(b1)
    with pytest.raises(ValueError):
        reg.register(_binding("c-dup", venue_order_id="o-2"))

    # Capacity guard fails closed with zero silent eviction.
    with pytest.raises(RuntimeError, match="capacity"):
        reg.register(b3)
    assert len(reg) == 2
    assert reg.get("c-1") == b1
    assert reg.get_by_venue_id("o-2") == b2
    assert reg.get("c-3") is None

    # Open receipt binds venue_order_id and keeps entry active.
    res_open = parse_ctf_submit_receipt(
        _resp({"orderId": "o-1", "clientOrderId": "c-1", "status": "OPEN"}),
        registry=reg,
    )
    assert res_open == OrderResult(True, "o-1", ())
    assert reg.get_by_venue_id("o-1") == replace(b1, venue_order_id="o-1")

    # Conflicting rebind fails closed.
    with pytest.raises(ValueError):
        reg.bind_venue_order_id("c-1", "o-999")
    with pytest.raises(ValueError):
        reg.bind_venue_order_id("c-1", "o-2")

    # Invalid receipt raises and does NOT release binding.
    with pytest.raises(ValueError):
        parse_ctf_submit_receipt(
            _resp({"orderId": "o-1", "clientOrderId": "c-1", "status": "FILLED", "filledQuantity": "0"}),
            registry=reg,
        )
    assert len(reg) == 2

    # Unregistered order receipt fails closed when registry is passed.
    with pytest.raises(ValueError):
        parse_ctf_submit_receipt(
            _resp({"orderId": "o-3", "clientOrderId": "c-3", "status": "OPEN"}),
            registry=reg,
        )

    # Partial fill keeps entry active; terminal fill releases it and frees a slot.
    res_part = parse_ctf_submit_receipt(
        _resp({
            "orderId": "o-2",
            "clientOrderId": "c-2",
            "status": "PARTIAL",
            "fills": [{"fillId": "f1", "size": "4", "price": "0.48"}],
        }),
        registry=reg,
    )
    assert res_part == OrderResult(True, "o-2", (Fill("f1", 4.0, 0.48),))
    assert reg.get("c-2") is not None

    res_fill = parse_ctf_submit_receipt(
        _resp({
            "orderId": "o-2",
            "clientOrderId": "c-2",
            "status": "FILLED",
            "fills": [
                {"fillId": "f1", "size": "4", "price": "0.48"},
                {"fillId": "f2", "size": "6", "price": "0.50"},
            ],
        }),
        registry=reg,
    )
    assert res_fill == OrderResult(True, "o-2", (Fill("f1", 4.0, 0.48), Fill("f2", 6.0, 0.5)))
    assert len(reg) == 1
    assert reg.get("c-2") is None
    assert reg.get_by_venue_id("o-2") is None

    # Freed slot accepts b3 now.
    reg.register(b3)
    assert len(reg) == 2

    # Terminal cancel releases b3; terminal reject releases b1.
    reg.record_pending_cancel("o-3")
    assert parse_ctf_cancel_receipt(_resp({"removed": ["o-3"]}), expected_order_id="o-3", registry=reg) == (True, "o-3")
    assert reg.get("c-3") is None
    assert reg.pending_cancels == {}
    assert parse_ctf_submit_receipt(_resp({"orderId": "o-1", "clientOrderId": "c-1", "status": "REJECTED"}), registry=reg) == OrderResult(False)
    assert len(reg) == 0


def test_registry_cancel_capacity_no_eviction() -> None:
    reg = BoundedOrderRegistry(max_entries=2)
    reg.record_pending_cancel("o-1")
    reg.record_pending_cancel("o-2")
    with pytest.raises(RuntimeError, match="Too many pending cancellations"):
        reg.record_pending_cancel("o-3")
    assert reg.pending_cancels == {"o-1": 1, "o-2": 1}
    # Retry of existing pending ID works at capacity without eviction.
    reg.record_pending_cancel("o-1")
    assert reg.pending_cancels == {"o-1": 2, "o-2": 1}
    reg.clear()
    assert reg.pending_cancels == {}


def test_submit_happy_paths_and_full_identity_echo() -> None:
    b_buy = _binding(side="buy", price="0.50", quantity="10")
    echo = {
        "orderId": "o-1",
        "clientOrderId": "c-1",
        "tokenId": "123456",
        "maker": MAKER.lower(),
        "salt": 42,
        "signature": "0x" + SIG_A[2:].upper(),
        "side": 0,
        "limitPrice": "0.50",
        "originalQuantity": "10",
    }
    assert parse_ctf_submit_receipt(_resp({**echo, "status": "RESTED"}), binding=b_buy) == OrderResult(True, "o-1", ())
    assert parse_ctf_submit_receipt(
        _resp({
            **echo,
            "status": "FILLED",
            "filledQuantity": "10",
            "remainingQuantity": "0",
            "avgExecutionPrice": "0.46",
            "usdGross": "4.60",
            "settlementStatus": "CONFIRMED",
            "fills": [
                {"fillId": "f1", "size": "4", "price": "0.40"},
                {"fillId": "f2", "size": "6", "price": "0.50"},
            ],
        }),
        binding=b_buy,
    ) == OrderResult(True, "o-1", (Fill("f1", 4.0, 0.4), Fill("f2", 6.0, 0.5)))

    b_sell = _binding(side="sell", price="0.45", quantity="5")
    assert parse_ctf_submit_receipt(
        _resp({
            "orderId": "o-1",
            "side": "SELL",
            "status": "PARTIAL_FILL_CANCELED",
            "originalQuantity": "5",
            "filledQuantity": "2",
            "remainingQuantity": "3",
            "usdGross": "0.96",
            "fills": [{"fillId": "fs1", "size": "2", "price": "0.48"}],
        }),
        binding=b_sell,
    ) == OrderResult(True, "o-1", (Fill("fs1", 2.0, 0.48),))

    # Non-terminating weighted avg (1/3) within 1e-6 passes.
    b_third = _binding(side="buy", price="0.75", quantity="3")
    assert parse_ctf_submit_receipt(
        _resp({
            "orderId": "o-1",
            "status": "FILLED",
            "avgExecutionPrice": "0.333333",
            "fills": [
                {"fillId": "f1", "size": "1", "price": "0.10"},
                {"fillId": "f2", "size": "1", "price": "0.20"},
                {"fillId": "f3", "size": "1", "price": "0.70"},
            ],
        }),
        binding=b_third,
    ) == OrderResult(True, "o-1", (Fill("f1", 1.0, 0.1), Fill("f2", 1.0, 0.2), Fill("f3", 1.0, 0.7)))


def test_submit_identity_mismatches_fail_closed() -> None:
    b = _binding(side="buy", price="0.50", quantity="10")
    mismatches = [
        {"orderId": "o-wrong"},
        {"clientOrderId": "c-wrong"},
        {"tokenId": "999"},
        {"outcomeId": "999"},
        {"maker": OTHER_ADDR},
        {"salt": "99"},
        {"signature": SIG_B},
        {"side": 1},
        {"side": "sell"},
        {"limitPrice": "0.51"},
        {"price": "0.49"},
        {"originalQuantity": "11"},
        {"size": "9"},
    ]
    for status in ("OPEN", "REJECTED", "CANCELED"):
        for patch in mismatches:
            with pytest.raises(ValueError):
                parse_ctf_submit_receipt(_resp({"status": status, **patch}), binding=b)


def test_submit_price_limit_usd_gross_and_settlement_edges() -> None:
    b_buy = _binding(side="buy", price="0.50", quantity="10")
    # Overpriced single fill inside passing average MUST fail.
    with pytest.raises(ValueError):
        parse_ctf_submit_receipt(
            _resp({
                "orderId": "o-1",
                "status": "FILLED",
                "avgExecutionPrice": "0.475",
                "fills": [
                    {"fillId": "f1", "size": "5", "price": "0.40"},
                    {"fillId": "f2", "size": "5", "price": "0.55"},
                ],
            }),
            binding=b_buy,
        )

    # Symmetric underpriced single fill on sell inside passing average MUST fail.
    b_sell = _binding(side="sell", price="0.50", quantity="10")
    with pytest.raises(ValueError):
        parse_ctf_submit_receipt(
            _resp({
                "orderId": "o-1",
                "status": "FILLED",
                "avgExecutionPrice": "0.525",
                "fills": [
                    {"fillId": "f1", "size": "5", "price": "0.60"},
                    {"fillId": "f2", "size": "5", "price": "0.45"},
                ],
            }),
            binding=b_sell,
        )

    # Weighted-average drift / wrong avg inside [min, max] MUST fail.
    with pytest.raises(ValueError):
        parse_ctf_submit_receipt(
            _resp({
                "orderId": "o-1",
                "status": "FILLED",
                "avgExecutionPrice": "0.48",
                "fills": [
                    {"fillId": "f1", "size": "5", "price": "0.40"},
                    {"fillId": "f2", "size": "5", "price": "0.50"},
                ],
            }),
            binding=b_buy,
        )

    bad_payloads: list[dict[str, Any]] = [
        # Effective usdGross / shares breaches limit price (buy > 0.50).
        {"orderId": "o-1", "status": "FILLED", "filledQuantity": "10", "avgExecutionPrice": "0.50", "usdGross": "5.01"},
        # usdGross disagrees with fills notional even inside limit.
        {"orderId": "o-1", "status": "FILLED", "usdGross": "4.90", "fills": [{"fillId": "f1", "size": "10", "price": "0.45"}]},
        # Zero contracts with positive filledQuantity/usdGross.
        {"orderId": "o-1", "status": "FILLED", "filledQuantity": "0", "usdGross": "5.00"},
        {"orderId": "o-1", "status": "OPEN", "usdGross": "0.01"},
        {"orderId": "o-1", "status": "FILLED", "fills": [], "usdGross": "1.00"},
        {"orderId": "o-1", "status": "FILLED", "filledQuantity": "10", "avgExecutionPrice": "0.50", "usdGross": "0"},
        {"orderId": "o-1", "status": "FILLED", "filledQuantity": "0"},
        # Positive fills / USD alongside REJECTED, CANCELED, or settlementStatus=FAILED.
        {"orderId": "o-1", "status": "REJECTED", "usdGross": "1.00"},
        {"orderId": "o-1", "status": "REJECTED", "fills": [{"fillId": "f1", "size": "1", "price": "0.5"}]},
        {"orderId": "o-1", "status": "CANCELED", "usdGross": "1.00"},
        {"orderId": "o-1", "status": "CANCELED", "filledQuantity": "1", "avgExecutionPrice": "0.5"},
        {"orderId": "o-1", "status": "FILLED", "settlementStatus": "FAILED", "fills": [{"fillId": "f1", "size": "10", "price": "0.5"}]},
        {"orderId": "o-1", "status": "PARTIAL", "settlementStatus": "REVERTED", "filledQuantity": "2", "avgExecutionPrice": "0.5"},
        {"orderId": "o-1", "status": "FILLED", "settlementStatus": "FAILED", "usdGross": "5.00"},
        {"orderId": "o-1", "status": "OPEN", "settlementStatus": "CONFIRMED"},
        {"orderId": "o-1", "status": "OPEN", "settlementStatus": "FAILED"},
        {"orderId": "o-1", "status": "CANCELED", "settlementStatus": "CONFIRMED"},
        {"orderId": "o-1", "status": "OPEN", "settlementStatus": "UNKNOWN_STATE"},
        {"orderId": "o-1", "status": "OPEN", "settlementStatus": 123},
        # Strict nested success checks.
        {"orderId": "o-1", "status": "OPEN", "success": "true"},
        {"orderId": "o-1", "status": "OPEN", "success": 1},
        {"orderId": "o-1", "status": "OPEN", "data": {"success": False}},
        {"orderId": "o-1", "status": "OPEN", "data": {"order": {"success": "false"}}},
        {"orderId": "o-1", "status": "REJECTED", "success": True},
        # Duplicate envelope data.order vs body.order mismatches.
        {"data": {"order": {"orderId": "o-1", "status": "OPEN"}}, "body": {"order": {"orderId": "o-2", "status": "OPEN"}}},
        {"data": {"order": {"orderId": "o-1", "status": "OPEN", "tokenId": "123456"}}, "body": {"order": {"orderId": "o-1", "status": "OPEN", "tokenId": "999"}}},
        {"data": {"order": {"orderId": "o-1", "status": "FILLED", "fills": [{"fillId": "f1", "size": "10", "price": "0.5"}]}}, "body": {"order": {"orderId": "o-1", "status": "OPEN"}}},
        {"data": {"order": {"orderId": "o-1", "status": "OPEN", "settlementStatus": "PENDING"}}, "body": {"order": {"orderId": "o-1", "status": "OPEN", "settlementStatus": "CONFIRMED"}}},
        # Empty outer fills hiding nested fills or contradicting filledQuantity.
        {"orderId": "o-1", "status": "RESTED", "fills": [], "data": {"fills": [{"fillId": "f1", "size": "1", "price": "0.5"}]}},
        {"orderId": "o-1", "status": "FILLED", "fills": [], "filledQuantity": "10", "avgExecutionPrice": "0.5"},
        # Short fill caught via binding.quantity even when originalQuantity omitted.
        {"orderId": "o-1", "status": "FILLED", "fills": [{"fillId": "f1", "size": "4", "price": "0.5"}]},
        # Limit price cannot fabricate execution price.
        {"orderId": "o-1", "status": "FILLED", "filledQuantity": "10", "limitPrice": "0.5"},
        {"orderId": "o-1", "status": "FILLED", "filledQuantity": "10", "price": "0.5"},
        # ID alone cannot confirm acceptance.
        {"orderId": "o-1"},
    ]
    for payload in bad_payloads:
        with pytest.raises(ValueError):
            parse_ctf_submit_receipt(_resp(payload), binding=b_buy)

    # Matching data.order and body.order passes.
    assert parse_ctf_submit_receipt(
        _resp({
            "data": {"order": {"orderId": "o-1", "clientOrderId": "c-1", "status": "OPEN", "success": True}},
            "body": {"order": {"orderId": "o-1", "clientOrderId": "c-1", "status": "OPEN", "success": True}},
        }),
        binding=b_buy,
    ) == OrderResult(True, "o-1", ())


def test_cancel_strict_flags_settlement_predictfun_and_envelopes() -> None:
    b = _binding("c-1", venue_order_id="o-1")
    # Clean happy paths.
    assert parse_ctf_cancel_receipt(_resp({"canceled": True, "orderId": "o-1"}), binding=b) == (True, "o-1")
    assert parse_ctf_cancel_receipt(_resp({"canceled": True, "settlementStatus": "CANCELED"}), expected_order_id="o-1") == (True, "o-1")
    assert parse_ctf_cancel_receipt(_resp({"removed": ["o-1"]}), expected_order_id="o-1") == (True, "o-1")
    assert parse_ctf_cancel_receipt(_resp({"canceled": False, "error": "not found"}), expected_order_id="o-1") == (False, "o-1")

    # Malformed non-bool cancel flags ("false", "true", 0, 1, dict) MUST fail.
    bad_cancels: list[dict[str, Any]] = [
        {"canceled": "false"},
        {"canceled": "true"},
        {"cancelled": "false"},
        {"removed": "o-1"},
        {"canceled": 0},
        {"canceled": 1},
        {"canceled": {}},
        {"canceled": True, "success": "false"},
        {"canceled": True, "success": 1},
        {"canceled": True, "failed": "false"},
        {"canceled": True, "noop": "true"},
        # Execution / settlement consistency even when status is omitted.
        {"canceled": True, "settlementStatus": "CONFIRMED"},
        {"canceled": True, "settlementStatus": "PENDING"},
        {"canceled": True, "settlementStatus": "FAILED"},
        {"canceled": True, "filledQuantity": "1"},
        {"canceled": True, "usdGross": "0.50"},
        {"canceled": True, "avgExecutionPrice": "0.50"},
        {"canceled": True, "fills": [{"fillId": "f1", "size": "1", "price": "0.5"}]},
        # Contradictory flags / IDs / duplicate envelopes.
        {"canceled": True, "orderId": "o-other"},
        {"canceled": True, "clientOrderId": "c-wrong"},
        {"canceled": True, "status": "filled"},
        {"canceled": True, "cancelled": False},
        {"canceled": True, "data": {"order": {"canceled": False}}},
        {"data": {"order": {"canceled": True, "orderId": "o-1"}}, "body": {"order": {"canceled": True, "orderId": "o-2"}}},
        {"data": {"order": {"canceled": True, "settlementStatus": "CANCELED"}}, "body": {"order": {"canceled": True, "settlementStatus": "CONFIRMED"}}},
        {"removed": ["o-other"]},
        {"removed": ["o-1"], "not_canceled": {"o-1": "filled"}},
    ]
    for payload in bad_cancels:
        with pytest.raises(ValueError):
            parse_ctf_cancel_receipt(_resp(payload), expected_order_id="o-1", binding=b)

    # Predict.fun on-chain cancel confirmation guard.
    for offchain_only in [
        {"removed": ["o-1"]},
        {"canceled": True, "orderId": "o-1"},
        {"removed": ["o-1"], "onChainCanceled": False},
        {"removed": ["o-1"], "onChainCanceled": "true"},
        {"removed": ["o-1"], "cancelTxHash": TX_HASH},
        {"removed": ["o-1"], "cancelTxHash": TX_HASH, "settlementStatus": "PENDING"},
        {"removed": ["o-1"], "cancelTxHash": "0x" + "00" * 32, "settlementStatus": "CANCELED"},
        {"removed": ["o-1"], "cancelTxHash": "0x1234", "settlementStatus": "CANCELED"},
    ]:
        with pytest.raises(ValueError):
            parse_ctf_cancel_receipt(
                _resp(offchain_only),
                expected_order_id="o-1",
                require_onchain_cancel_confirmation=True,
            )

    assert parse_ctf_cancel_receipt(
        _resp({"removed": ["o-1"], "cancelTxHash": TX_HASH, "settlementStatus": "CANCELED"}),
        expected_order_id="o-1",
        require_onchain_cancel_confirmation=True,
    ) == (True, "o-1")
    assert parse_ctf_cancel_receipt(
        _resp({"removed": ["o-1"], "onChainCanceled": True}),
        expected_order_id="o-1",
        require_onchain_cancel_confirmation=True,
    ) == (True, "o-1")
    assert parse_ctf_cancel_receipt(
        _resp({"canceled": False, "error": "already filled"}),
        expected_order_id="o-1",
        require_onchain_cancel_confirmation=True,
    ) == (False, "o-1")

    # Non-bool require_onchain_cancel_confirmation rejected.
    with pytest.raises(ValueError):
        parse_ctf_cancel_receipt(_resp({"canceled": True}), require_onchain_cancel_confirmation="yes")  # type: ignore[arg-type]


def test_cancel_overlapping_pending_and_atomic_onchain_failure() -> None:
    reg = BoundedOrderRegistry(max_entries=8)
    ba = _binding("ca", venue_order_id="ord-A")
    bb = _binding("cb", venue_order_id="ord-B")
    reg.register(ba)
    reg.register(bb)
    reg.record_pending_cancel("ord-A")
    reg.record_pending_cancel("ord-B")

    with pytest.raises(ValueError, match="multiple distinct cancellations are pending"):
        parse_ctf_cancel_receipt(_resp({"canceled": ["ord-B"]}), registry=reg)
    assert reg.pending_cancels == {"ord-A": 1, "ord-B": 1}
    assert len(reg) == 2

    # Off-chain-only cancel failure with require_onchain does NOT consume pending cancel or release binding.
    with pytest.raises(ValueError):
        parse_ctf_cancel_receipt(
            _resp({"canceled": ["ord-B"]}),
            expected_order_id="ord-B",
            registry=reg,
            require_onchain_cancel_confirmation=True,
        )
    assert reg.pending_cancels == {"ord-A": 1, "ord-B": 1}
    assert reg.get("cb") == bb

    # Wrong echoed clientOrderId against registered binding fails closed atomically.
    with pytest.raises(ValueError):
        parse_ctf_cancel_receipt(
            _resp({"canceled": ["ord-B"], "clientOrderId": "ca"}),
            expected_order_id="ord-B",
            registry=reg,
        )
    assert reg.pending_cancels == {"ord-A": 1, "ord-B": 1}

    # Explicit expected_order_id consumes and releases only ord-B.
    assert parse_ctf_cancel_receipt(_resp({"canceled": ["ord-B"]}), expected_order_id="ord-B", registry=reg) == (True, "ord-B")
    assert reg.pending_cancels == {"ord-A": 1}
    assert reg.get("cb") is None
    assert parse_ctf_cancel_receipt(_resp({"canceled": True}), registry=reg) == (True, "ord-A")
    assert len(reg) == 0
    assert reg.pending_cancels == {}


def test_adversarial_boundaries() -> None:
    bad_responses = [
        _resp(None),
        _resp([]),
        _resp({"orderId": "   ", "status": "OPEN"}),
        _resp({"orderId": "o-1\n", "status": "OPEN"}),
        _resp({"orderId": "o-1", "status": "FILLED", "fills": [None]}),
        _resp({"orderId": "o-1", "status": "FILLED", "fills": [123]}),
        _resp({"orderId": "o-1", "status": "FILLED", "fills": [{"fillId": "f1", "size": "1e309", "price": "0.5"}]}),
        _resp({"orderId": "o-1", "status": "FILLED", "fills": [{"fillId": "f1", "size": "1", "price": "1.5"}]}),
        VenueResponse(200, b'{"orderId":"o-1","status":"FILLED","filledQuantity":1e309,"avgExecutionPrice":"0.5"}'),
        VenueResponse(200, b'{"orderId":"o-1","status":"OPEN","status":"REJECTED"}'),
        VenueResponse(500, b'{"orderId":"o-1","status":"OPEN"}'),
        VenueResponse(302, b'{"orderId":"o-1","status":"OPEN"}'),
        VenueResponse(200, b"\xff\xfe"),
    ]
    for bad in bad_responses:
        with pytest.raises(ValueError):
            parse_ctf_submit_receipt(bad)
        with pytest.raises(ValueError):
            parse_ctf_cancel_receipt(bad)


def test_settlement_failure_voided_canceled_with_fills_fails_closed() -> None:
    b = _binding("c-1", venue_order_id="o-1", quantity="10")
    reg = BoundedOrderRegistry(max_entries=4)
    reg.register(b)

    bad_settlements = ("FAILED", "VOIDED", "CANCELED", "CANCELLED", "REVERTED", "REJECTED", "ERROR")
    exec_shapes: list[dict[str, Any]] = [
        {"status": "FILLED", "fills": [{"fillId": "f1", "size": "10", "price": "0.5"}]},
        {"status": "PARTIAL", "fills": [{"fillId": "f1", "size": "4", "price": "0.5"}]},
        {"status": "PARTIAL_FILL_CANCELED", "fills": [{"fillId": "f1", "size": "4", "price": "0.5"}]},
        {"fills": [{"fillId": "f1", "size": "10", "price": "0.5"}]},
        {"matches": [{"id": "m1", "size": "10", "price": "0.5"}]},
        {"status": "FILLED", "filledQuantity": "10", "avgExecutionPrice": "0.5"},
        {"filledQuantity": "4", "avgExecutionPrice": "0.5"},
    ]
    for st in bad_settlements:
        for shape in exec_shapes:
            with pytest.raises(ValueError):
                parse_ctf_submit_receipt(_resp({"orderId": "o-1", "settlementStatus": st, **shape}), registry=reg)
            assert reg.get("c-1") == b
            assert len(reg) == 1

    # Statusless success=True with canceled/voided settlement fails closed too.
    for st in ("CANCELED", "CANCELLED", "VOIDED"):
        with pytest.raises(ValueError):
            parse_ctf_submit_receipt(_resp({"orderId": "o-1", "success": True, "settlementStatus": st}), registry=reg)
        assert reg.get("c-1") == b


def test_per_fill_identity_validation_fails_closed() -> None:
    b = replace(_binding("c-1", venue_order_id="ord-A", side="buy", price="0.50", quantity="10", token_id="123456"), market_id="mkt-1")
    reg = BoundedOrderRegistry(max_entries=4)
    reg.register(b)

    bad_fill_patches: list[dict[str, Any]] = [
        {"orderId": "ord-B"},
        {"order_id": "ord-B"},
        {"orderHash": "ord-B"},
        {"orderId": "ord-A", "orderHash": "ord-B"},
        {"clientOrderId": "c-wrong"},
        {"tokenId": "999999"},
        {"token_id": "999999"},
        {"assetId": "999999"},
        {"outcome": "999999"},
        {"maker": OTHER_ADDR},
        {"makerAddress": OTHER_ADDR},
        {"side": "sell"},
        {"side": 1},
        {"orderSide": "sell"},
        {"marketId": "mkt-2"},
        {"market_id": "mkt-2"},
    ]
    for patch in bad_fill_patches:
        with pytest.raises(ValueError):
            parse_ctf_submit_receipt(
                _resp({"orderId": "ord-A", "status": "FILLED", "fills": [{"fillId": "f1", "size": "10", "price": "0.5", **patch}]}),
                registry=reg,
            )
        assert reg.get("c-1") == b

    # Parent omits orderId; fill identifying ord-B still fails against binding.venue_order_id.
    with pytest.raises(ValueError):
        parse_ctf_submit_receipt(
            _resp({"status": "FILLED", "matches": [{"id": "m1", "size": "10", "price": "0.5", "orderId": "ord-B"}]}),
            binding=b,
        )

    # Without binding: fill disagreeing with parent orderId or sibling fill fails closed.
    with pytest.raises(ValueError):
        parse_ctf_submit_receipt(
            _resp({"orderId": "ord-A", "status": "FILLED", "fills": [{"fillId": "f1", "size": "5", "price": "0.5", "orderId": "ord-B"}]}),
        )
    with pytest.raises(ValueError):
        parse_ctf_submit_receipt(
            _resp({
                "status": "FILLED",
                "fills": [
                    {"fillId": "f1", "size": "5", "price": "0.5", "orderId": "ord-A"},
                    {"fillId": "f2", "size": "5", "price": "0.5", "orderId": "ord-B"},
                ],
            }),
        )
    with pytest.raises(ValueError):
        parse_ctf_submit_receipt(
            _resp({
                "data": {"fills": [{"fillId": "f1", "size": "10", "price": "0.5", "orderId": "ord-A"}]},
                "body": {"fills": [{"fillId": "f1", "size": "10", "price": "0.5", "orderId": "ord-B"}]},
                "orderId": "ord-A",
                "status": "FILLED",
            }),
        )

    # Matching per-fill identity fields (including fill-level `id` distinct from orderId) pass.
    res = parse_ctf_submit_receipt(
        _resp({
            "orderId": "ord-A",
            "status": "FILLED",
            "fills": [{
                "id": "fill-1",
                "orderId": "ord-A",
                "clientOrderId": "c-1",
                "tokenId": "123456",
                "maker": MAKER.lower(),
                "side": 0,
                "marketId": "mkt-1",
                "size": "10",
                "price": "0.50",
            }],
        }),
        registry=reg,
    )
    assert res == OrderResult(True, "ord-A", (Fill("fill-1", 10.0, 0.5),))
    assert len(reg) == 0


def test_open_branch_remaining_quantity_reconciliation() -> None:
    b = _binding("c-1", venue_order_id="o-1", quantity="10")
    reg = BoundedOrderRegistry(max_entries=4)
    reg.register(b)

    for bad_rem in (
        {"remainingQuantity": "0"},
        {"remainingSize": "0"},
        {"unfilledQuantity": "0"},
        {"unfilledSize": "0"},
        {"leavesQty": "0"},
        {"remainingQuantity": "5"},
        {"remainingQuantity": "9.999999"},
        {"remainingQuantity": "10.0001"},
        {"remainingQuantity": "10", "unfilledQuantity": "9"},
        {"filledQuantity": "0", "remainingQuantity": "0"},
        {"filledQuantity": "1", "remainingQuantity": "9"},
    ):
        with pytest.raises(ValueError):
            parse_ctf_submit_receipt(_resp({"orderId": "o-1", "status": "OPEN", **bad_rem}), registry=reg)
        assert reg.get("c-1") == b

    # Also fail closed without binding when originalQuantity disagrees or remaining is 0.
    with pytest.raises(ValueError):
        parse_ctf_submit_receipt(_resp({"orderId": "o-1", "status": "OPEN", "originalQuantity": "10", "remainingQuantity": "5"}))
    with pytest.raises(ValueError):
        parse_ctf_submit_receipt(_resp({"orderId": "o-1", "status": "OPEN", "remainingQuantity": "0"}))

    # Matching or omitted remaining quantities succeed.
    for ok_rem in (
        {},
        {"remainingQuantity": "10"},
        {"remainingQuantity": "10.00"},
        {"remainingSize": "10", "unfilledQuantity": "10"},
        {"filledQuantity": "0", "remainingQuantity": "10"},
    ):
        assert parse_ctf_submit_receipt(_resp({"orderId": "o-1", "status": "OPEN", **ok_rem}), binding=b) == OrderResult(True, "o-1", ())

    b_frac = _binding("c-f", venue_order_id="o-f", quantity="0.3")
    assert parse_ctf_submit_receipt(_resp({"orderId": "o-f", "status": "OPEN", "remainingQuantity": "0.3"}), binding=b_frac) == OrderResult(True, "o-f", ())
    with pytest.raises(ValueError):
        parse_ctf_submit_receipt(_resp({"orderId": "o-f", "status": "OPEN", "remainingQuantity": "0.299999999999"}), binding=b_frac)


def test_idless_cancel_correlation_preserves_concurrent_retries() -> None:
    reg = BoundedOrderRegistry(max_entries=8)
    ba = _binding("ca", venue_order_id="ord-A")
    bb = _binding("cb", venue_order_id="ord-B")
    reg.register(ba)
    reg.register(bb)

    # Two cancel requests started for A and one for B.
    reg.record_pending_cancel("ord-A")
    reg.record_pending_cancel("ord-A")
    reg.record_pending_cancel("ord-B")

    # Explicit response releases A, but MUST preserve A's second pending cancel request.
    assert parse_ctf_cancel_receipt(_resp({"canceled": True, "orderId": "ord-A"}), expected_order_id="ord-A", registry=reg) == (True, "ord-A")
    assert reg.get("ca") is None
    assert reg.get("cb") == bb
    assert reg.pending_cancels == {"ord-A": 1, "ord-B": 1}

    # Delayed ID-less success for A MUST fail closed and NEVER release B.
    with pytest.raises(ValueError, match="multiple distinct cancellations are pending"):
        parse_ctf_cancel_receipt(_resp({"canceled": True}), registry=reg)
    assert reg.get("cb") == bb
    assert reg.pending_cancels == {"ord-A": 1, "ord-B": 1}

    # Explicit cancel for B releases B cleanly while keeping A's unacked retry marker.
    assert parse_ctf_cancel_receipt(_resp({"canceled": True, "orderId": "ord-B"}), expected_order_id="ord-B", registry=reg) == (True, "ord-B")
    assert reg.get("cb") is None
    assert reg.pending_cancels == {"ord-A": 1}

    # Also verify a terminal fill release for A preserves A's pending cancel against B.
    reg2 = BoundedOrderRegistry(max_entries=8)
    reg2.register(ba)
    reg2.register(bb)
    reg2.record_pending_cancel("ord-A")
    reg2.record_pending_cancel("ord-B")
    assert parse_ctf_submit_receipt(
        _resp({"orderId": "ord-A", "status": "FILLED", "fills": [{"fillId": "f1", "size": "10", "price": "0.5"}]}),
        registry=reg2,
    ) == OrderResult(True, "ord-A", (Fill("f1", 10.0, 0.5),))
    assert reg2.get("ca") is None
    assert reg2.pending_cancels == {"ord-A": 1, "ord-B": 1}
    with pytest.raises(ValueError, match="multiple distinct cancellations are pending"):
        parse_ctf_cancel_receipt(_resp({"canceled": True}), registry=reg2)
    assert reg2.get("cb") == bb


def test_cancel_receipt_validates_all_binding_fields() -> None:
    with pytest.raises(ValueError):
        SubmittedCtfOrderBinding(
            client_order_id="c-1",
            token_id="1",
            maker=MAKER,
            side="buy",
            price=Fraction("0.5"),
            quantity=Fraction(10),
            salt="1",
            signature=SIG_A,
            venue_order_id="o-1",
            market_id="  ",
        )

    b = replace(_binding("c-1", venue_order_id="o-1", side="buy", price="0.50", quantity="10", token_id="123456", salt="42", signature=SIG_A), market_id="mkt-1")
    reg = BoundedOrderRegistry(max_entries=4)
    reg.register(b)
    reg.record_pending_cancel("o-1")

    mismatches: list[dict[str, Any]] = [
        {"tokenId": "999999"},
        {"token_id": "999999"},
        {"assetId": "999999"},
        {"outcome": "999999"},
        {"maker": OTHER_ADDR},
        {"makerAddress": OTHER_ADDR},
        {"signature": SIG_B},
        {"sig": SIG_B},
        {"salt": "99"},
        {"marketId": "mkt-2"},
        {"market_id": "mkt-2"},
        {"side": "sell"},
        {"orderSide": 1},
        {"price": "0.51"},
        {"limitPrice": "0.49"},
        {"quantity": "11"},
        {"size": "9"},
        {"originalQuantity": "12"},
        {"orderHash": "o-other"},
    ]
    for canceled_flag in (True, False):
        for patch in mismatches:
            with pytest.raises(ValueError):
                parse_ctf_cancel_receipt(
                    _resp({"canceled": canceled_flag, "orderId": "o-1", **patch}),
                    expected_order_id="o-1",
                    registry=reg,
                )
            assert reg.get("c-1") == b
            assert reg.pending_cancels == {"o-1": 1}

    # Cancel echoing expected orderId and all matching binding fields passes and releases binding.
    assert parse_ctf_cancel_receipt(
        _resp({
            "canceled": True,
            "orderId": "o-1",
            "tokenId": "123456",
            "maker": MAKER.lower(),
            "signature": "0x" + SIG_A[2:].upper(),
            "salt": 42,
            "marketId": "mkt-1",
            "side": 0,
            "price": "0.50",
            "quantity": "10",
        }),
        expected_order_id="o-1",
        registry=reg,
    ) == (True, "o-1")
    assert reg.get("c-1") is None
    assert reg.pending_cancels == {}


def test_registry_release_identity_checks_and_adversarial_boundaries() -> None:
    from predictefy.direct.wal import DirectOrder

    digest_a = "0x" + "aa" * 32
    digest_b = "0x" + "bb" * 32
    order_a = DirectOrder("c-1", "mkt-1", "123456", "buy", 0.5, 10.0)
    b = replace(
        _binding("c-1", venue_order_id="o-1", side="buy", price="0.50", quantity="10", token_id="123456", salt="42", signature=SIG_A),
        market_id="mkt-1",
        digest=digest_a,
    )
    reg = BoundedOrderRegistry(max_entries=2)
    reg.register(b)
    reg.record_pending_cancel("o-1")
    reg.record_pending_cancel("o-other")

    # Non-matching identity filters leave the live binding and its pending cancel intact.
    for kwargs in (
        {"salt": 99},
        {"salt": "99"},
        {"venue_order_id": "o-2"},
        {"digest": digest_b},
        {"signature": SIG_B},
        {"order": DirectOrder("c-1", "mkt-2", "123456", "buy", 0.5, 10.0)},
        {"order": DirectOrder("c-1", "mkt-1", "999999", "buy", 0.5, 10.0)},
        {"order": DirectOrder("c-1", "mkt-1", "123456", "sell", 0.5, 10.0)},
        {"order": DirectOrder("c-1", "mkt-1", "123456", "buy", 0.51, 10.0)},
        {"order": DirectOrder("c-1", "mkt-1", "123456", "buy", 0.5, 11.0)},
    ):
        assert reg.release("c-1", **kwargs) is None
        assert reg.get("c-1") == b
        assert reg.pending_cancels == {"o-1": 1, "o-other": 1}

    # Adversarial boundary inputs fail closed without mutating registry state.
    for bad_kwargs in (
        {"salt": True},
        {"salt": -1},
        {"salt": "not-uint"},
        {"venue_order_id": ""},
        {"venue_order_id": "   "},
        {"digest": "0x" + "00" * 32},
        {"digest": "not-hex"},
        {"signature": "0x1234"},
        {"clear_pending_cancel": "yes"},
        {"order": "not-an-order"},
        {"order": DirectOrder("other-id", "mkt-1", "123456", "buy", 0.5, 10.0)},
        {"order": DirectOrder("c-1", "mkt-1", "123456", "buy", float("nan"), 10.0)},
        {"order": DirectOrder("c-1", "mkt-1", "123456", "buy", 0.5, float("inf"))},
        {"order": DirectOrder("c-1", "mkt-1", "123456", "buy", 1.0, 10.0)},
    ):
        with pytest.raises(ValueError):
            reg.release("c-1", **bad_kwargs)  # type: ignore[arg-type]
    assert reg.get("c-1") == b and reg.pending_cancels == {"o-1": 1, "o-other": 1}

    # Matching identity with clear_pending_cancel=False preserves pending_cancels.
    assert reg.release("c-1", salt=42, venue_order_id="o-1", order=order_a, digest=digest_a, signature=SIG_A, clear_pending_cancel=False) == b
    assert reg.get("c-1") is None
    assert reg.pending_cancels == {"o-1": 1, "o-other": 1}

    # Post-release reconciliation clears the matching pending cancel while preserving unrelated ones.
    assert reg.release("c-1", salt=42, venue_order_id="o-1", order=order_a, clear_pending_cancel=True) is None
    assert reg.pending_cancels == {"o-other": 1}
