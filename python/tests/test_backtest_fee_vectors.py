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
import decimal
import json
import math
import sys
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
from predictefy.backtest.fill_model import (
    Book,
    BookLevel,
    FillModelConfig,
    SimOrder,
    apply_fill_model,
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
    assert min(r["fee"] for r in rows) == 0.25  # every taker fill already carries it
    assert fee_for_order("opinion", 0.5, 50).total == 0.25  # exact tie


def test_the_opinion_minimum_applies_to_each_taker_fill_before_summing() -> None:
    # The 6814 example: 40 at $0.949 and 60 at $0.951 are two fills, so two minimums.
    result = apply_fill_model(
        SimOrder(side="buy", price=0.96, remaining=100),
        Book(ts_recv=1_000, asks=[BookLevel(price=0.949, size=40), BookLevel(price=0.951, size=60)]),
        "opinion",
        1_000,
        config=FillModelConfig(participation_cap=1),
    )
    assert [(f.price, f.size, f.fee) for f in result.fills] == [(0.949, 40, 0.25), (0.951, 60, 0.25)]
    assert result.order_fee.total == 0.50


def test_pascal_rounds_the_exact_decimal_fee() -> None:
    # The TypeScript test pins the same fee. A float product charged $19.00001.
    assert taker_fee("pascal", 0.95, 20_000, per_market_rate=0.02) == TakerFeeResult(
        19.0, True, "venue_per_market_rate"
    )
    # Any real excess still rounds up, and the extremes stay finite.
    for price, contracts, want in ((0.5, 0.001, 0.00001), (0.0, 100, 0.0), (1.0, 100, 0.0),
                                   (5e-324, 1, 0.00001)):
        assert taker_fee("pascal", price, contracts, per_market_rate=0.02).fee == want, price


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

    These six venues charge a bound at every price (gemini because no row carries the event
    date that picks its schedule); limitless charges the venue's own
    number at a published price and the dearer bracket between two of them."""
    always_estimated = {"polymarket", "gemini", "novig", "myriad", "opinion", "hyperliquid"}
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
    for exact in ("general-nondirect", "taker", "legacy_taker", "exact", "taker-shares-base-rate", "single-bet-free"):
        assert fee_evidence_for(exact, 0.5) == "verified"
    for bound in ("ceiling", "amm-ceiling", "outcome-exit-ceiling", "conviction-curve-capped",
                  "taker_conservative"):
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


def test_polymarket_rounds_the_exact_decimal_fee() -> None:
    # Exact 5dp boundaries that overshot by +0.00001 under float multiplication.
    assert taker_fee("polymarket", 0.95, 20_000, category="sports") == TakerFeeResult(
        47.5, True, "sports"
    )
    assert taker_fee("polymarket", 0.95, 20_000, category="crypto") == TakerFeeResult(
        66.5, True, "crypto"
    )
    assert taker_fee("polymarket", 0.95, 20_000, per_market_rate=0.02) == TakerFeeResult(
        19.0, True, "venue_per_market_rate"
    )
    # Exact 5dp value vs sub-epsilon positive remainder (matches TS fees.test.ts).
    assert taker_fee("polymarket", 0.1, 1, category="sports").fee == 0.0045
    assert taker_fee("polymarket", 0.1, 1.000000000001, category="sports").fee == 0.00451
    assert taker_fee("polymarket", 0.5, 0.07 * 100, category="sports").fee == 0.08751
    # Boundary extremes keep positive zero and finite ceilings.
    for price, contracts, want in (
        (0.0, 100, 0.0),
        (-0.0, 100, 0.0),
        (1.0, 100, 0.0),
        (5e-324, 1, 0.00001),
    ):
        fee = taker_fee("polymarket", price, contracts, category="sports").fee
        assert fee == want and math.copysign(1.0, fee) == 1.0, (price, contracts)


def test_predictstreet_rounds_the_exact_decimal_fee() -> None:
    # Exact 5dp boundary that overshot by +0.00001 under float math.
    assert taker_fee("predictstreet", 0.95, 20_000, per_market_rate=0.02) == TakerFeeResult(
        19.0, True, "venue_per_market_rate"
    )
    # Sub-epsilon positive remainders must ceil up instead of being swallowed by -1e-9.
    assert taker_fee("predictstreet", 0.1, 1.000000000001, per_market_rate=0.05).fee == 0.00451
    assert taker_fee("predictstreet", 0.5, 0.07 * 100, per_market_rate=0.05).fee == 0.08751
    for price, contracts, want in (
        (0.0, 100, 0.0),
        (-0.0, 100, 0.0),
        (1.0, 100, 0.0),
        (5e-324, 1, 0.00001),
    ):
        fee = taker_fee("predictstreet", price, contracts, per_market_rate=0.02).fee
        assert fee == want and math.copysign(1.0, fee) == 1.0, (price, contracts)
    assert taker_fee("predictstreet", 0.5, 100, per_market_rate=0).fee == 0.0
    assert taker_fee("predictstreet", 0.5, 100, per_market_rate=False) is None  # type: ignore[arg-type]


def test_novig_rounds_the_exact_decimal_fee() -> None:
    # Exact 5dp boundary that overshot to 57.00001 under float math.
    assert taker_fee("novig", 0.95, 20_000) == TakerFeeResult(
        57.0, True, "straight-in-game-worst-case"
    )
    # Sub-epsilon positive remainders must ceil up to the next 5dp step.
    assert taker_fee("novig", 0.1, 1.000000000001).fee == 0.00541
    assert taker_fee("novig", 0.5, 0.07 * 100).fee == 0.10501
    assert taker_fee("novig", 0.45, 500).fee == 7.425
    assert taker_fee("novig", 0.5, 0.01).fee == 0.00015
    assert taker_fee("novig", 0.1, 0.01).fee == 0.00006
    for price, contracts, want in (
        (0.0, 100, 0.0),
        (-0.0, 100, 0.0),
        (1.0, 100, 0.0),
        (5e-324, 1, 0.00001),
    ):
        fee = taker_fee("novig", price, contracts).fee
        assert fee == want and math.copysign(1.0, fee) == 1.0, (price, contracts)


GEMINI_LEGACY = {"eventCreatedAt": "2026-03-17T23:59:59.999Z"}
GEMINI_CURRENT = {"eventCreatedAt": "2026-03-18T00:00:00.000Z"}
#: (liquidity, price, shares, legacy fee, current fee), the same table as
#: packages/fill-model/test/fee-vectors.test.ts. The grids carry no event date.
GEMINI_DATED: tuple[tuple[Any, float, float, float, float], ...] = (
    ("taker", 0.5, 100, 2.5, 1.75),
    ("taker", 0.9, 100, 0.5, 0.63),
    ("taker", 0.11, 32, 0.18, 0.22),
    ("taker", 0.04, 68, 0.14, 0.19),
    ("taker", 0.33, 144.730891, 2.39, 2.25),
    ("maker", 0.5, 100, 0.5, 0.44),
    ("maker", 0.1, 100, 0.1, 0.16),
    ("maker", 0.9, 100, 0.1, 0.16),
    ("maker", 0.33, 144.730891, 0.48, 0.57),
    ("maker", 0.5, 0.000001, 0.01, 0.01),
    ("maker", 5e-324, 1, 0.01, 0.01),
    ("taker", 5e-324, 1, 0.01, 0.01),
    ("maker", 0, 100, 0, 0),
    ("taker", 1, 100, 0, 0),
)


@pytest.mark.parametrize(("liquidity", "price", "shares", "legacy", "current"), GEMINI_DATED)
def test_gemini_picks_its_schedule_by_event_creation_instant(
    liquidity: Any, price: float, shares: float, legacy: float, current: float
) -> None:
    def at(source_metadata: object = None) -> FillFee:
        return fee_for_fill("gemini", price, shares, "buy", liquidity, source_metadata)

    assert at(GEMINI_LEGACY) == FillFee(legacy, "verified", "cash", "verified")
    assert at(GEMINI_CURRENT) == FillFee(current, "verified", "cash", "verified")
    # Undated and unreadable instants pay the dearer schedule and admit it is a bound.
    unreadable: tuple[object, ...] = (
        None, "", float("nan"), 1_772_233_298_581, [], {}, True, "2026-02-27",
        "2026-02-30T00:00:00Z", "2026-13-01T00:00:00Z", "2026-03-17T24:00:00Z",
        "2026-03-17T23:59:60Z", "2026-02-27T23:01:38+00:00", "2026-02-27T23:01:38Z\n",
        "\u0662026-02-27T23:01:38Z",
    )
    bound = FillFee(max(legacy, current), "verified", "cash", "estimated")
    for bad in (None, [], {}, "text", 7, *({"eventCreatedAt": value} for value in unreadable)):
        assert at(bad) == bound, bad


def test_gemini_dated_evidence_reaches_the_order_and_never_leaks_between_markets() -> None:
    dated = fee_for_order("gemini", 0.5, 100, source_metadata=GEMINI_LEGACY)
    assert (dated.total, dated.evidence) == (2.5, "verified")
    undated = fee_for_order("gemini", 0.5, 100)
    assert (undated.total, undated.evidence) == (2.5, "estimated")
    assert fill_fee_model("gemini", 0.5, source_metadata=GEMINI_CURRENT).evidence == "verified"
    for _ in range(3):
        assert fee_for_fill("gemini", 0.9, 100, "sell", "maker", GEMINI_LEGACY).fee == 0.1
        assert fee_for_fill("gemini", 0.9, 100, "sell", "maker").evidence == "estimated"
        assert fee_for_fill("gemini", 0.9, 100, "sell", "maker", GEMINI_CURRENT).fee == 0.16
    assert taker_fee("gemini", 0.5, 100) == TakerFeeResult(2.5, True, "taker_conservative")
    assert taker_fee("gemini", 0.5, 100, source_metadata=GEMINI_LEGACY) == TakerFeeResult(
        2.5, True, "legacy_taker"
    )


def test_gemini_rounds_the_exact_decimal_fee() -> None:
    # TS P0 regression: 0.07 * 144.730891 * 0.33 * 0.67 = 2.240000000007 -> $2.25.
    dated: dict[str, Any] = {"source_metadata": GEMINI_CURRENT}
    assert taker_fee("gemini", 0.33, 144.730891, **dated) == TakerFeeResult(2.25, True, "taker")
    # 0.1 + 0.2 is 0.30000000000000004, so raw fee is strictly above $1.47 -> $1.48.
    assert taker_fee("gemini", 0.1 + 0.2, 100, **dated).fee == 1.48
    # Large exact cent multiple must not overshoot to $66,500.01 under float math.
    assert taker_fee("gemini", 0.95, 20_000_000, **dated).fee == 66_500.0
    # Exact cent values remain exact despite binary float product noise.
    for price, contracts, want in (
        (0.5, 128, 2.24),
        (0.2, 200, 2.24),
        (0.4, 100, 1.68),
        (0.9, 100, 0.63),
        (0.5, 0.07 * 100, 0.13),
        (0.0, 100, 0.0),
        (-0.0, 100, 0.0),
        (1.0, 100, 0.0),
        (5e-324, 1, 0.01),
    ):
        fee = taker_fee("gemini", price, contracts, **dated).fee
        assert fee == want and math.copysign(1.0, fee) == 1.0, (price, contracts)


def test_kalshi_rounds_the_exact_decimal_net_fee() -> None:
    # Exact subtraction eliminates 1-ULP float drift (3.01 - 2.88 == 0.13 exact).
    assert taker_fee("kalshi", 0.36, 8) == TakerFeeResult(0.13, True, "general-nondirect")
    # Cent-boundary share counts at $1 (matches TS fill-model/test/fees.test.ts).
    assert fee_for_fill("kalshi", 1.0, 0.29999999999999993).fee == 7e-17
    assert fee_for_fill("kalshi", 1.0, 0.3).fee == 0.0
    assert fee_for_fill("kalshi", 1.0, 0.1 + 0.2).fee == 0.00999999999999996
    assert fee_for_fill("kalshi", 1.0, 0.07 * 100).fee == 0.009999999999999
    assert taker_fee("kalshi", 0.5, 0.07 * 100).fee == 0.1299999999999995
    # Large exact cent multiples must not overshoot by a cent under float math.
    assert taker_fee("kalshi", 0.95, 200_000).fee == 665.0
    assert taker_fee("kalshi", 0.95, 20_000_000).fee == 66_500.0
    # Sub-cent position cost and extreme finite contract counts match TS exactly.
    assert taker_fee("kalshi", 0.12345, 1.5).fee == 0.014825
    assert taker_fee("kalshi", 0.5, 1e306).fee == 1.75e304
    assert taker_fee("kalshi", 0.5, sys.float_info.max).fee == math.inf
    with pytest.raises(ValueError, match="finite"):
        fee_for_fill("kalshi", 0.5, sys.float_info.max)
    for price, contracts, want in (
        (0.0, 100, 0.0),
        (-0.0, 100, 0.0),
        (5e-324, 1, 0.01),
    ):
        fee = taker_fee("kalshi", price, contracts).fee
        assert fee == want and math.copysign(1.0, fee) == 1.0, (price, contracts)


def test_decimal_fee_adversarial_boundaries() -> None:
    # Bad types, non-finite numbers, out-of-range values, and blank venue slugs fail closed.
    bad_prices: tuple[Any, ...] = (
        None, "0.5", True, False, [], {}, float("nan"), float("inf"), -0.01, 1.01
    )
    for bad_price in bad_prices:
        with pytest.raises(ValueError):
            taker_fee("kalshi", bad_price, 10)
        with pytest.raises(ValueError):
            fee_for_fill("gemini", bad_price, 10)
    bad_sizes: tuple[Any, ...] = (
        None, "10", True, False, [], {}, float("nan"), float("inf"), 0, -1
    )
    for bad_contracts in bad_sizes:
        with pytest.raises(ValueError):
            taker_fee("novig", 0.5, bad_contracts)
        with pytest.raises(ValueError):
            fee_for_fill("polymarket", 0.5, bad_contracts)
    for blank_venue in ("", "   "):
        with pytest.raises(ValueError):
            fee_for_fill(blank_venue, 0.5, 10)
    # Extreme finite contract counts stay finite on exact quadratic-ceiling venues.
    for venue, kw in (
        ("polymarket", {"category": "crypto"}),
        ("predictstreet", {"per_market_rate": 0.1}),
        ("novig", {}),
        ("gemini", {}),
    ):
        res = taker_fee(venue, 0.5, sys.float_info.max, **kw)
        assert res is not None and math.isfinite(res.fee), venue


def test_taker_fee_ignores_caller_decimal_rounded_trap_across_all_venues() -> None:
    """Caller context with traps[Rounded] = True must never raise during intentional rounding."""
    cases: tuple[tuple[str, float, float, dict[str, Any], float], ...] = (
        ("gemini", 0.5, 1, {"source_metadata": GEMINI_CURRENT}, 0.02),
        ("gemini", 0.5, 128, {"source_metadata": GEMINI_CURRENT}, 2.24),
        ("gemini", 0.5, 128, {"source_metadata": GEMINI_LEGACY}, 3.2),
        ("gemini", 0.5, 128, {}, 3.2),
        ("kalshi", 0.5, 1, {}, 0.02),
        ("kalshi", 0.45, 100, {}, 1.74),
        ("kalshi", 0.95, 200_000, {}, 665.0),
        ("polymarket", 0.33, 1, {"category": "crypto"}, 0.01548),
        ("polymarket", 0.33, 1, {"per_market_rate": 0.03}, 0.00664),
        ("polymarket", 0.95, 20_000, {"category": "sports"}, 47.5),
        ("predictstreet", 0.33, 1, {"per_market_rate": 0.05}, 0.01106),
        ("predictstreet", 0.95, 20_000, {"per_market_rate": 0.02}, 19.0),
        ("novig", 0.33, 1, {}, 0.01327),
        ("novig", 0.95, 20_000, {}, 57.0),
        ("pascal", 0.33, 1, {"per_market_rate": 0.02}, 0.00443),
        ("pascal", 0.95, 20_000, {"per_market_rate": 0.02}, 19.0),
        ("polymarket_us", 0.5, 1, {}, 0.03),
        ("polymarket_us", 0.41, 25, {}, 0.67),
        ("polymarket_us", 0.5, 100, {}, 2.75),
        ("opinion", 0.5, 100, {}, 0.5),
        ("predictfun", 0.5, 1, {}, 0.01),
        ("pred", 0.5, 1, {}, 0.0125),
        ("sxbet", 0.5, 1, {}, 0.0),
        ("xo", 0.5, 1, {"book_kind": "clob"}, 0.02),
        ("limitless", 0.5, 1, {}, 0.03),
        ("myriad", 0.5, 1, {"book_kind": "clob"}, 0.0075),
        ("myriad", 0.5, 1, {}, 0.01),
        ("hyperliquid", 0.5, 1, {}, 0.0007),
    )
    with decimal.localcontext():
        decimal.getcontext().traps[decimal.Rounded] = True
        for venue, price, contracts, kw, want in cases:
            res = taker_fee(venue, price, contracts, **kw)
            assert res is not None, (venue, price, contracts)
            assert res.fee == pytest.approx(want, abs=FEE_TOLERANCE), (venue, price, contracts)
        # Subnormal/extreme boundaries and fill/order wrappers also stay trap-safe.
        assert taker_fee("gemini", 5e-324, 1).fee == 0.01
        assert taker_fee("kalshi", 5e-324, 1).fee == 0.01
        assert taker_fee("polymarket", 5e-324, 1, category="sports").fee == 0.00001
        assert taker_fee("polymarket_us", 5e-324, 1).fee == 0.0
        assert fee_for_fill("gemini", 0.5, 1).fee == 0.03
        assert fee_for_order("kalshi", 0.45, 100).total == pytest.approx(1.74, abs=FEE_TOLERANCE)
        # Caller's context trap setting must remain intact.
        assert decimal.getcontext().traps[decimal.Rounded] is True


# -- Kalshi signed balance-fee rounding parity (hotfix-3506 / Wave 2 #4) ----------


def test_kalshi_taker_sell_rounds_signed_proceeds_down_to_whole_cents() -> None:
    # $0.502 less $0.017500 trade fee credits $0.48 -> $0.022 net fee.
    # A purchase at $0.502 debits $0.52 -> $0.018 net fee.
    assert fee_for_fill(" KALSHI ", 0.502, 1, "sell").fee == 0.022
    assert fee_for_order("kalshi", 0.502, 1, "sell").total == 0.022
    assert fee_for_fill("kalshi", 0.502, 1, "buy").fee == 0.018
    # At $1 with a fractional share count, buy rounds debit up and sell rounds proceeds down.
    assert fee_for_fill("kalshi", 1.0, 0.29999999999999993, "sell").fee == 0.00999999999999993


@pytest.mark.parametrize("liquidity", ["maker", "taker"])
def test_kalshi_rounds_trade_fee_to_microdollars_before_credit(liquidity: str) -> None:
    # $0.000010 of proceeds covers the $0.000001 trade fee, so the balance stays flat.
    assert fee_for_fill("kalshi", 0.001, 0.01, "sell", liquidity).fee == 0.00001  # type: ignore[arg-type]


@pytest.mark.parametrize("liquidity", ["maker", "taker"])
def test_kalshi_does_not_add_a_cent_to_sub_cent_buy_that_fits_in_debit(liquidity: str) -> None:
    # $0.009990 plus a $0.000001 trade fee still fits in a one-cent debit.
    assert fee_for_fill("kalshi", 0.999, 0.01, "buy", liquidity).fee == 0.00001  # type: ignore[arg-type]


def test_kalshi_maker_exact_conversion_and_overflow_rejection() -> None:
    # Single power-of-ten float conversion avoids 1e-12 double-rounding drift.
    assert fee_for_fill("kalshi", 5e-324, 1, "sell", "maker").fee == 0.01
    assert fee_for_fill("kalshi", 0.5, 1e-13, "buy", "maker").fee == 0.00999999999995
    # Overflowing balance debit in cents must raise ValueError, never raw OverflowError.
    for side in ("buy", "sell"):
        with pytest.raises(ValueError, match="finite"):
            fee_for_fill("kalshi", 0.5, sys.float_info.max, side, "maker")


@pytest.mark.parametrize("side", ["buy", "sell"])
@pytest.mark.parametrize(
    ("price", "shares"),
    [
        (0.502, 1),
        (0.503, 1),
        (0.001, 0.01),
        (0.999, 0.01),
        (0.45, 100),
        (0.12345, 1.5),
        (0.0, 100),
        (1.0, 100),
        (5e-324, 1),
    ],
)
def test_kalshi_maker_never_exceeds_taker_for_either_side(
    side: str, price: float, shares: float
) -> None:
    maker = fee_for_fill("kalshi", price, shares, side, "maker")  # type: ignore[arg-type]
    taker = fee_for_fill("kalshi", price, shares, side, "taker")  # type: ignore[arg-type]
    assert maker.fee <= taker.fee
    assert maker.fee >= 0.0 and math.copysign(1.0, maker.fee) == 1.0
    assert taker.fee >= 0.0 and math.copysign(1.0, taker.fee) == 1.0


def test_kalshi_sell_walk_conserves_proceeds_with_duplicate_bid_and_limit() -> None:
    result = apply_fill_model(
        SimOrder(side="sell", price=0.501, remaining=3, tif="IOC"),
        Book(
            ts_recv=1_000,
            bids=[
                BookLevel(price=0.5, size=10),
                BookLevel(price=0.501, size=1),
                BookLevel(price=0.502, size=1),
                BookLevel(price=0.502, size=10),
            ],
        ),
        "kalshi",
        1_000,
        config=FillModelConfig(participation_cap=1),
    )
    assert result.filled_size == 2
    assert result.remaining == 1
    assert result.disposition == "canceled"
    assert result.duplicate_levels_dropped == 1
    assert [(f.price, f.size, f.fee) for f in result.fills] == [
        (0.502, 1, 0.022),
        (0.501, 1, 0.021),
    ]
    gross = sum(f.size * f.price for f in result.fills)
    assert gross - result.order_fee.total == pytest.approx(0.96, abs=1e-12)
