"""PRED's published fee table and the TypeScript fill model's buy bound."""

from decimal import ROUND_DOWN, Decimal

import pytest

from predictefy.backtest.fees import (
    FillFee,
    Side,
    TakerFeeResult,
    fee_for_fill,
    fee_for_order,
    taker_fee,
)


@pytest.mark.parametrize("side", ["buy", "sell"])
def test_pred_makers_pay_zero(side: Side) -> None:
    assert fee_for_fill("pred", 0.5, 100, side, liquidity="maker") == FillFee(
        0.0, "verified", "cash", "verified"
    )


@pytest.mark.parametrize(
    "price, usdc, winning_value",
    [(0.10, 0.225, 2.25), (0.50, 0.625, 1.25), (0.90, 0.225, 0.25)],
)
def test_pred_250_bps_buy_for_100_shares(price: float, usdc: float, winning_value: float) -> None:
    # The fee table values shares at the trade price. The buy bound values them at $1.
    fill = fee_for_fill("pred", price, 100)
    assert fill.fee * price == pytest.approx(usdc, rel=1e-15)
    assert fill.fee == pytest.approx(winning_value, rel=1e-15)
    assert fill == FillFee(fill.fee, "verified", "outcome_token", "verified")
    expected = TakerFeeResult(fill.fee, True, "taker-shares-base-rate")
    assert taker_fee("pred", price, 100) == expected
    assert taker_fee("pred", price, 100, per_market_rate=0) == expected


@pytest.mark.parametrize(
    "shares, raw_bound, charged_usdc",
    [
        (0.000001, 0.0000000125, "0.000000"),
        (0.000159, 0.0000019875, "0.000000"),
        (0.000160, 0.0000020000, "0.000001"),
        (0.000319, 0.0000039875, "0.000001"),
    ],
)
def test_pred_buy_keeps_the_bound_before_venue_rounding(
    shares: float, raw_bound: float, charged_usdc: str
) -> None:
    order = fee_for_order("pred", 0.50, shares)
    assert order.total == order.per_fill_fee
    assert order.total == pytest.approx(raw_bound, rel=1e-15)
    assert order.order_minimum == order.fixed_fee == 0
    # One micro-USDC is the smallest nonzero charge after flooring each fill.
    cash = Decimal(str(order.total)) * Decimal("0.50")
    assert cash.quantize(Decimal("0.000001"), rounding=ROUND_DOWN) == Decimal(charged_usdc)


def test_pred_taker_sell_does_not_use_the_buy_bound() -> None:
    assert fee_for_fill("pred", 0.50, 100, "sell") == FillFee(
        0.0, "unverified", "cash", "unverified"
    )


def test_pred_rejects_nonfinite_prices_even_for_free_makers() -> None:
    with pytest.raises(ValueError, match="Fill price"):
        fee_for_fill("pred", float("nan"), 100, liquidity="maker")
