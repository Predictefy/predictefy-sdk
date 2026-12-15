"""Replay the fee grid (`vectors/fees/fees-v1.json`) through the Python fee port.

The rule 4 half of the Fill Model v1 contract: 15 venues x 8 prices x 4 sizes = 480
rows of `feeForFill` results, generated and guarded on the TypeScript side by
`packages/fill-model/test/fee-vectors.test.ts`. The verified per-venue models live in
`packages/arbitrage/src/fees.ts` with their sources pinned there and stay the single
source of truth — neither port may fork a formula, and this file only records what
`fee_for_fill(venue, price, shares)` answers.
"""

from __future__ import annotations

import dataclasses
import json
from pathlib import Path
from typing import Any

import pytest

from predictefy.backtest.fees import (
    FeeProvenance,
    FillFee,
    TakerFeeResult,
    fee_evidence_for,
    fee_for_fill,
    fee_for_order,
    fill_fee_model,
    taker_fee,
)

#: Compare `fee` within 1e-9; compare `feeModel` EXACTLY. The file really does carry
#: values like 0.06999999999999999 — binary floating point represents almost no cent
#: value exactly. The label carries the honesty claim and has no such excuse.
FEE_TOLERANCE = 1e-9

REPO_VECTORS = Path(__file__).resolve().parents[3] / "packages" / "fill-model" / "vectors"
LOCAL_VECTORS = Path(__file__).with_name("vectors")
VECTOR_DIR = REPO_VECTORS if REPO_VECTORS.is_dir() else LOCAL_VECTORS

FEE_VECTORS: dict[str, Any] = json.loads(
    (VECTOR_DIR / "fees" / "fees-v1.json").read_text(encoding="utf-8")
)
ROWS: list[dict[str, Any]] = FEE_VECTORS["rows"]


def rows_for(venue: str) -> list[dict[str, Any]]:
    return [row for row in ROWS if row["venue"] == venue]


def test_the_file_is_the_versioned_committed_contract() -> None:
    assert FEE_VECTORS["v"] == 1
    assert FEE_VECTORS["generatedFrom"] == "@predictefy/arbitrage fees.ts"
    assert len(ROWS) == 15 * 8 * 4 == 480


def test_every_row_matches_the_port() -> None:
    """One assertion, every drifted row listed — a fee change is rarely alone."""
    drift: list[str] = []
    for row in ROWS:
        got = fee_for_fill(row["venue"], row["price"], row["shares"])
        where = f"{row['venue']} @ {row['price']} x {row['shares']}"
        if abs(got.fee - row["fee"]) > FEE_TOLERANCE:
            drift.append(f"{where}: fee {row['fee']} committed, {got.fee} computed")
        if got.fee_model != row["feeModel"]:
            drift.append(f"{where}: feeModel '{row['feeModel']}' committed, '{got.fee_model}'")
    assert drift == []


def test_a_fill_row_never_carries_per_market() -> None:
    # `fee_model_kind` DOES return 'per_market' for pascal and predictstreet, but a
    # simulated fill carries no venue-published rate, so `fee_for_fill` downgrades to a
    # LABELLED zero. A port expecting three labels on a fill row is porting the
    # arbitrage layer's vocabulary, not this one's.
    labels = {fee_for_fill(r["venue"], r["price"], r["shares"]).fee_model for r in ROWS}
    assert sorted(labels) == ["unverified", "verified"]
    for venue in ("pascal", "predictstreet"):
        results = [fee_for_fill(venue, r["price"], r["shares"]) for r in rows_for(venue)]
        assert all(r.fee == 0 and r.fee_model == "unverified" for r in results), venue


def test_a_verified_zero_is_not_an_unverified_zero() -> None:
    # Both charge nothing; only the label says whether that is a fact or an admission.
    # Collapsing them is the single worst way to port rule 4 — the number stays right
    # and the claim becomes a lie.
    # 2026-10-18: PRED now charges outcome shares; sxbet remains a verified zero.
    results = [fee_for_fill("sxbet", r["price"], r["shares"]) for r in rows_for("sxbet")]
    assert all(r.fee == 0 and r.fee_model == "verified" for r in results)
    for venue in ("rain", "xo"):
        results = [fee_for_fill(venue, r["price"], r["shares"]) for r in rows_for(venue)]
        assert all(r.fee == 0 and r.fee_model == "unverified" for r in results), venue


@pytest.mark.parametrize(
    "venue",
    ["kalshi", "polymarket", "gemini", "novig", "predictfun", "pred", "limitless", "opinion", "myriad",
     "hyperliquid"],
)
def test_every_evaluable_model_charges_somewhere(venue: str) -> None:
    """Guards against a regression that quietly zeroes a charging venue."""
    results = [fee_for_fill(venue, r["price"], r["shares"]) for r in rows_for(venue)]
    assert any(r.fee > 0 and r.fee_model == "verified" for r in results)


def test_kalshis_own_documented_example_row() -> None:
    """The fee-rounding doc's example: 100 contracts at $0.45 nets $1.74, not $1.7325."""
    assert fee_for_fill("kalshi", 0.45, 100).fee == pytest.approx(1.74, abs=FEE_TOLERANCE)


def test_novig_uses_the_live_straight_contract_taker_rate() -> None:
    assert taker_fee("novig", 0.5, 100) == TakerFeeResult(
        1.5, True, "straight-in-game-worst-case"
    )


def test_an_unknown_venue_is_a_labelled_zero_not_a_silent_one() -> None:
    result = fee_for_fill("not-a-venue", 0.5, 100)
    assert (result.fee, result.fee_model) == (0.0, "unverified")


# -- fees-v2.json: the SIDE and the per-ORDER charges -----------------------------
#
# v1 records the three-argument `fee_for_fill`, still the whole contract for a venue
# that prices both sides alike and publishes no order-level charge. v2 pins what v1
# cannot say: buy-only models (PRED and limitless buys are valued in outcome
# tokens; their sell models remain unproven), that every OTHER venue is
# side-independent, and `fee_for_order`'s combination rule
# `max(per_fill_fee, order_minimum) + fixed_fee` (Codex #1371 F1, F2).

ORDER_FEE_VECTORS: dict[str, Any] = json.loads(
    (VECTOR_DIR / "fees" / "fees-v2.json").read_text(encoding="utf-8")
)
ORDER_ROWS: list[dict[str, Any]] = ORDER_FEE_VECTORS["rows"]


def order_rows_for(venue: str, side: str) -> list[dict[str, Any]]:
    return [row for row in ORDER_ROWS if row["venue"] == venue and row["side"] == side]


def test_the_order_fee_file_is_the_versioned_committed_contract() -> None:
    assert ORDER_FEE_VECTORS["v"] == 2
    assert ORDER_FEE_VECTORS["generatedFrom"] == "@predictefy/arbitrage fees.ts"
    assert len(ORDER_ROWS) == 15 * 5 * 3 * 2 == 450


def test_every_order_row_matches_the_port() -> None:
    """One assertion, every drifted row listed — a fee change is rarely alone."""
    drift: list[str] = []
    for row in ORDER_ROWS:
        where = f"{row['venue']} {row['side']} @ {row['price']} x {row['shares']}"
        fill = fee_for_fill(row["venue"], row["price"], row["shares"], row["side"])
        order = fee_for_order(row["venue"], row["price"], row["shares"], row["side"])
        for field, got, want in (
            ("fee", fill.fee, row["fee"]),
            ("perFillFee", order.per_fill_fee, row["fee"]),
            ("orderMinimum", order.order_minimum, row["orderMinimum"]),
            ("fixedFee", order.fixed_fee, row["fixedFee"]),
            ("orderTotal", order.total, row["orderTotal"]),
        ):
            if abs(got - want) > FEE_TOLERANCE:
                drift.append(f"{where}: {field} {want} committed, {got} computed")
        if fill.fee_model != row["feeModel"] or order.fee_model != row["feeModel"]:
            drift.append(f"{where}: feeModel '{row['feeModel']}' committed")
    assert drift == []


@pytest.mark.parametrize("venue", ["limitless", "pred"])
def test_a_sell_is_labelled_rather_than_charged_the_buy_curve(venue: str) -> None:
    # 2026-10-18: PRED and limitless buy models do not prove sell-side charges.
    assert all(
        r["fee"] > 0 and r["feeModel"] == "verified" for r in order_rows_for(venue, "buy")
    )
    for row in order_rows_for(venue, "sell"):
        got = fee_for_fill(venue, row["price"], row["shares"], "sell")
        assert (got.fee, got.fee_model) == (0.0, "unverified")


def test_every_other_venue_prices_both_sides_alike() -> None:
    # 2026-10-18: only PRED and limitless have buy-only models in this adapter.
    for venue in {row["venue"] for row in ORDER_ROWS} - {"limitless", "pred"}:
        buys = order_rows_for(venue, "buy")
        sells = order_rows_for(venue, "sell")
        assert [(r["fee"], r["feeModel"], r["orderTotal"]) for r in sells] == [
            (r["fee"], r["feeModel"], r["orderTotal"]) for r in buys
        ], venue


def test_the_opinion_minimum_is_a_floor_not_an_extra_fee() -> None:
    rows = order_rows_for("opinion", "buy")
    assert all(r["orderMinimum"] == 0.25 and r["fixedFee"] == 0 for r in rows)
    assert all(r["orderTotal"] == max(r["fee"], 0.25) for r in rows)
    assert any(r["orderTotal"] > 0.25 for r in rows)  # a floor, not a flat charge
    assert any(r["fee"] < 0.25 and r["orderTotal"] == 0.25 for r in rows)
    assert any(r["fee"] == 0.25 and r["orderTotal"] == 0.25 for r in rows)  # exact tie


def test_the_myriad_app_fee_is_added_once_on_top() -> None:
    rows = order_rows_for("myriad", "buy")
    assert all(r["fixedFee"] == 0.0085 and r["orderMinimum"] == 0 for r in rows)
    assert all(abs(r["orderTotal"] - (r["fee"] + 0.0085)) <= FEE_TOLERANCE for r in rows)


def test_no_other_venue_carries_an_order_level_charge() -> None:
    # Only myriad and opinion publish one. Charging a minimum anywhere else would
    # invent a fee — the mirror of the bug that dropped one.
    for row in ORDER_ROWS:
        if row["venue"] in ("myriad", "opinion"):
            continue
        assert (row["orderMinimum"], row["fixedFee"], row["orderTotal"]) == (0, 0, row["fee"])


def test_fill_fee_model_answers_without_a_fill_to_price() -> None:
    # An evaluation that filled NOTHING still reports how a fee here would be proven —
    # the whole provenance, not just the fill row's label.
    assert fill_fee_model("kalshi", 0.5, "buy") == FeeProvenance("verified", "cash", "verified")
    assert fill_fee_model("rain", 0.5, "buy").fee_model == "unverified"
    assert fill_fee_model("limitless", 0.5, "sell").evidence == "unverified"
    assert fill_fee_model("limitless", 0.5, "buy") == FeeProvenance(
        "verified", "outcome_token", "verified"
    )


def test_every_row_carries_its_denomination_and_evidence() -> None:
    """`evidence` refines `fee_model`; only 'unverified' means the same in both.

    These five venues charge a bound at every price; limitless charges the venue's own
    number at a published price and the dearer bracket between two of them."""
    always_estimated = {"polymarket", "novig", "myriad", "opinion", "hyperliquid"}
    published_limitless_prices = {0.01, 0.25, 0.5, 0.99}
    for row in ORDER_ROWS:
        got = fee_for_fill(row["venue"], row["price"], row["shares"], row["side"])
        where = f"{row['venue']} {row['side']} @ {row['price']}"
        wants_tokens = row["venue"] in ("limitless", "pred") and row["side"] == "buy"
        assert got.denomination == ("outcome_token" if wants_tokens else "cash"), where
        assert got.denomination == row["denomination"], where
        assert got.evidence == row["evidence"], where
        if got.fee_model == "unverified":
            assert got.evidence == "unverified", where
            continue
        bounded = row["venue"] in always_estimated or (
            row["venue"] == "limitless" and row["price"] not in published_limitless_prices
        )
        assert got.evidence == ("estimated" if bounded else "verified"), where


def test_an_unread_rate_descriptor_is_a_bound_not_an_exact_formula() -> None:
    """The classifier used to list the BOUNDS and call everything else exact, so a
    descriptor nobody had read was published as the venue's own arithmetic."""
    assert fee_evidence_for("a-descriptor-nobody-has-read", 0.5) == "estimated"
    assert fee_evidence_for("", 0.5) == "estimated"
    for exact in ("general-nondirect", "taker", "exact", "taker-shares-base-rate", "single-bet-free"):
        assert fee_evidence_for(exact, 0.5) == "verified"
    for bound in ("ceiling", "amm-ceiling", "outcome-exit-ceiling", "conviction-curve-capped"):
        assert fee_evidence_for(bound, 0.5) == "estimated"


def test_a_limitless_price_between_published_points_is_a_bound() -> None:
    # $0.54 is not in the venue's table; the model charges the dearer $0.50 bracket.
    assert fee_for_fill("limitless", 0.54, 100, "buy").evidence == "estimated"
    assert fee_for_fill("limitless", 0.9995, 100, "buy").evidence == "estimated"
    for price in (0.01, 0.25, 0.5, 0.55, 0.75, 0.95, 0.99, 0.999):
        assert fee_for_fill("limitless", price, 100, "buy").evidence == "verified", price


def test_no_venue_mixes_token_fees_with_cash_order_charges() -> None:
    """`orderTotal` is one number in one denomination, so a venue charging tokens per fill
    AND cash per order would need it split. None does; this fails the day one starts."""
    for row in ORDER_ROWS:
        if row["denomination"] != "cash":
            assert (row["orderMinimum"], row["fixedFee"]) == (0, 0), row["venue"]


def test_a_fee_result_is_a_value_one_caller_cannot_corrupt_the_next() -> None:
    """The TypeScript side handed every unproven caller ONE shared object, so a caller
    that wrote to its result rewrote every later unproven fee (Codex round 3). This port
    was already safe — FillFee and OrderFee are frozen dataclasses — and this pins that
    guarantee so a future edit cannot quietly drop `frozen=True`."""
    unproven = fee_for_fill("rain", 0.5, 100)
    with pytest.raises(dataclasses.FrozenInstanceError):
        unproven.fee = 99.0  # type: ignore[misc]
    with pytest.raises(dataclasses.FrozenInstanceError):
        fee_for_order("opinion", 0.5, 1).total = 99.0  # type: ignore[misc]
    assert fee_for_fill("rain", 0.5, 100) == FillFee(0.0, "unverified", "cash", "unverified")


# 2026-12-12 (P0 fee audit): the polymarket finance/tech/politics rates moved 0.04 -> 0.05
# and polymarket_us moved to the Tier 1 ceiling 0.11. These rows pin the Python port to
# the exact numbers packages/arbitrage/test/fees.test.ts pins for the TypeScript source.


def test_polymarket_finance_tech_politics_charge_the_live_005_rate() -> None:
    # The P0 leg: 0.05 x 1000 x 0.21 x 0.79 = $8.295 (0.04 said $6.636).
    assert taker_fee("polymarket", 0.21, 1000, category="finance").fee == pytest.approx(
        8.295, abs=FEE_TOLERANCE
    )
    for category in ("finance", "tech", "politics", "FINANCE", " Tech "):
        assert taker_fee("polymarket", 0.5, 100, category=category) == TakerFeeResult(
            1.25, True, category.strip().lower()
        )


def test_polymarket_prefers_a_valid_per_market_rate() -> None:
    assert taker_fee(
        "polymarket", 0.5, 100, category="finance", per_market_rate=0.03
    ) == TakerFeeResult(0.75, True, "venue_per_market_rate")
    assert taker_fee("polymarket", 0.5, 100, per_market_rate=0).fee == 0
    for bad in (-0.01, 0.2500001, float("nan"), float("inf"), float("-inf"), True):
        assert taker_fee(
            "polymarket", 0.5, 100, category="finance", per_market_rate=bad
        ) == TakerFeeResult(1.25, True, "finance"), bad
    for category in ("constructor", "__proto__", "", "   "):
        assert taker_fee("polymarket", 0.5, 100, category=category) == TakerFeeResult(
            1.75, True, "unknown-category-conservative"
        )


def test_polymarket_us_charges_the_tier1_ceiling_with_bankers_rounding() -> None:
    assert taker_fee("polymarket_us", 0.50, 100).fee == pytest.approx(2.75, abs=FEE_TOLERANCE)
    assert taker_fee("polymarket_us", 0.50, 100).basis == "taker-tier1-conservative"
    # Half-to-even ties at 0.11: 0.165 -> 0.16, 0.055 -> 0.06, 0.825 -> 0.82.
    for contracts, want in ((6, 0.16), (2, 0.06), (30, 0.82), (75, 2.06)):
        assert taker_fee("polymarket_us", 0.5, contracts).fee == pytest.approx(
            want, abs=FEE_TOLERANCE
        ), contracts
    # A ceiling over the unknown tier is a bound, not the venue's exact arithmetic.
    assert fee_for_fill("polymarket_us", 0.5, 100).evidence == "estimated"


def test_polymarket_us_rounds_the_exact_decimal_straight_to_the_cent() -> None:
    # Codex P1: raw 0.11 x 25 x 0.41 x 0.59 = $0.665225 is above the half cent, so $0.67.
    # A millicent pre-round made it a false $0.665 tie and charged $0.66.
    assert taker_fee("polymarket_us", 0.41, 25).fee == 0.67
    # Reachable exact ties (multiples of 0.11) still go half-to-even: 60.5c -> $0.60,
    # 71.5c -> $0.72. Sub-millicent distance from a tie is not a tie.
    cases = (
        (0.5, 22, 0.6),
        (0.5, 26, 0.72),
        (0.5, 6.0000001, 0.17),
        (0.5, 5.9999999, 0.16),
        # Adversarial boundaries, the same values the TypeScript test pins.
        (0, 100, 0.0),
        (1, 100, 0.0),
        (1e-7, 1, 0.0),
        (5e-324, 1e300, 0.0),
        (0.5, 1e21, 2.75e19),
    )
    for price, contracts, want in cases:
        assert taker_fee("polymarket_us", price, contracts).fee == want, (price, contracts)
