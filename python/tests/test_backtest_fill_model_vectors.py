"""Replay the golden Fill Model v1 vectors through the Python port.

These files are the CONTRACT between this port and `packages/fill-model` (architecture
record D4: one fill model, two implementations, one set of vectors). The TypeScript
suite replays the same JSON in `packages/fill-model/test/vectors.test.ts`, so a change
to any expected number here is a change to BOTH implementations — read
`vectors/README.md` before editing one.

The vectors are read from the monorepo when this test runs inside it, and from the
committed copy under `tests/vectors/` otherwise (a released sdist/wheel checkout has no
`packages/`). When both are present they must be byte-identical — asserted below, and
again by `packages/fill-model/test/vectors-sync.test.ts` on the Node side.
"""

from __future__ import annotations

import json
import math
import random
import re
import subprocess
import sys
from dataclasses import FrozenInstanceError
from decimal import ROUND_FLOOR, Decimal
from pathlib import Path
from typing import Any

import pytest

from predictefy.backtest.fees import fee_for_fill
from predictefy.backtest import fill_model
from predictefy.backtest.fill_model import (
    Book,
    BookLevel,
    FillModelConfig,
    PriorFills,
    SimOrder,
    apply_fill_model,
)

#: Fees are cent-denominated but binary floating point cannot represent most cent values
#: exactly, and the two ports may order the arithmetic differently. Everything else —
#: prices, sizes, labels — must match EXACTLY (vectors/README.md rule 6).
FEE_TOLERANCE = 1e-9

REPO_VECTORS = Path(__file__).resolve().parents[3] / "packages" / "fill-model" / "vectors"
LOCAL_VECTORS = Path(__file__).with_name("vectors")
VECTOR_DIR = REPO_VECTORS if REPO_VECTORS.is_dir() else LOCAL_VECTORS

# Top level only. The fee grid lives in `vectors/fees/` and has its own replayer.
VECTOR_FILES = sorted(p for p in VECTOR_DIR.glob("*.json"))
VECTORS: list[tuple[str, dict[str, Any]]] = [
    (p.name, json.loads(p.read_text(encoding="utf-8"))) for p in VECTOR_FILES
]


def floor_grid(size: float) -> int:
    """The largest micro-share count that is NOT more than `size`, read off the value's
    shortest round-trip decimal text. Independent of the model's own arithmetic, so a suite
    using it checks the grid floor rather than echoing it (Opus L4 review 7 F2)."""
    return int(Decimal(repr(size)).scaleb(6).to_integral_value(rounding=ROUND_FLOOR))


MODEL_SHARE_ERROR = "Fill model share sizes must be finite and in [0, 999999999]"
#: Book levels have their own domain and their own message: a venue may quote deeper
#: than the model plans in, and only nonsense is a caller error there.
LEVEL_SIZE_ERROR = "Fill model book level sizes must be finite and >= 0"
MAX_SHARES = 999_999_999


def test_model_share_domain_exports_safe_bound() -> None:
    assert getattr(fill_model, "MAX_MODEL_SHARES", None) == MAX_SHARES
    assert MAX_SHARES * 1_000_000 < 2**53 - 1


def test_model_share_domain_keeps_micro_share_counts_exact_as_floats() -> None:
    """Why the bound is strictly below 1e9: the largest micro-share count in the domain
    is under 1e15, so it writes as at most 15 significant digits. That is what lets one
    plan travel through a share float, a vector file and JSON and read back the same."""
    top_micro = MAX_SHARES * 1_000_000
    assert top_micro < 10**15
    for micro in [top_micro, top_micro - 1, 1, 749_999_998_500_003]:
        size = micro / 1_000_000
        assert math.floor(size * 1_000_000 + 0.5) == micro
        assert int(f"{size:.6f}".replace(".", "")) == micro
        assert json.loads(json.dumps(size)) == size
    # Neighbouring grid quantities stay distinct doubles at the top of the domain.
    assert top_micro / 1_000_000 != (top_micro - 1) / 1_000_000


def test_model_share_domain_rejects_reported_ten_billion_share_gtc_order() -> None:
    with pytest.raises(ValueError, match=f"^{re.escape(MODEL_SHARE_ERROR)}$") as error:
        apply_fill_model(
            SimOrder(side="buy", price=0.000001, remaining=10_000_000_000),
            Book(ts_recv=1_000, asks=[BookLevel(price=0.000001, size=0.000001)]),
            "sxbet", 2_000, config=FillModelConfig(participation_cap=1),
        )
    assert type(error.value).__name__ == "FillModelInputError"


def test_model_share_domain_rejects_one_billion_shares() -> None:
    """One share past the bound: 1e15 micro-shares would need a 16th digit."""
    with pytest.raises(ValueError, match=f"^{re.escape(MODEL_SHARE_ERROR)}$") as error:
        apply_fill_model(
            SimOrder(side="buy", price=0.6, remaining=1_000_000_000),
            Book(ts_recv=1_000, asks=[BookLevel(price=0.5, size=100)]),
            "sxbet", 2_000,
        )
    assert type(error.value).__name__ == "FillModelInputError"


def test_model_share_domain_exact_bound_matches_typescript_remainder() -> None:
    result = apply_fill_model(
        SimOrder(side="buy", price=0.000001, remaining=MAX_SHARES),
        Book(ts_recv=1_000, asks=[BookLevel(price=0.000001, size=0.000001)]),
        "sxbet", 2_000, config=FillModelConfig(participation_cap=1),
    )
    assert [(f.price, f.size) for f in result.fills] == [(0.000001, 0.000001)]
    assert result.filled_size == 0.000001
    assert result.remaining == 999_999_998.999999
    assert result.disposition == "open"
    assert result.consumed == {"ask": {0.000001: 0.000001}}


def test_model_share_domain_accepts_level_and_lifetime_size_at_bound() -> None:
    result = apply_fill_model(
        SimOrder(side="buy", price=0.6, remaining=MAX_SHARES - 1, tif="FOK"),
        Book(ts_recv=1_000, asks=[BookLevel(price=0.5, size=MAX_SHARES)]),
        "sxbet", 2_000, config=FillModelConfig(participation_cap=1),
        prior_fills=PriorFills(size=1, evidence="verified"),
    )
    assert result.filled_size == MAX_SHARES - 1
    assert result.remaining == 0
    assert result.disposition == "filled"


def test_model_share_domain_accepts_prior_fills_at_bound_on_completed_order() -> None:
    result = apply_fill_model(
        SimOrder(side="buy", price=0.6, remaining=0), Book(ts_recv=1_000),
        "sxbet", 2_000, prior_fills=PriorFills(size=MAX_SHARES, evidence="verified"),
    )
    assert result.remaining == 0
    assert result.disposition == "filled"


@pytest.mark.parametrize("field", ["remaining", "prior_fills"])
@pytest.mark.parametrize("size", [MAX_SHARES + 0.000002, math.nan, math.inf, -math.inf])
def test_model_share_domain_rejects_invalid_input_sizes(field: str, size: float) -> None:
    order = SimOrder(side="buy", price=0.6, remaining=100)
    book = Book(ts_recv=1_000, asks=[BookLevel(price=0.5, size=100)])
    inputs = {
        "remaining": dict(order=SimOrder(side="buy", price=0.6, remaining=size), book=book),
        "prior_fills": dict(order=order, book=book, prior_fills=PriorFills(size=size)),
    }
    with pytest.raises(ValueError, match=f"^{re.escape(MODEL_SHARE_ERROR)}$") as error:
        apply_fill_model(**inputs[field], venue="sxbet", now_ms=2_000)
    assert type(error.value).__name__ == "FillModelInputError"


# A level size is VENUE data, so its domain is the level error's, not the share one's:
# nonsense still throws, but a level deeper than the bound clamps (see below).
@pytest.mark.parametrize("side", ["bids", "asks"])
@pytest.mark.parametrize("size", [math.nan, math.inf, -math.inf, -0.000001, -1])
def test_model_level_domain_rejects_nonsense_level_sizes(side: str, size: float) -> None:
    order = SimOrder(side="buy", price=0.6, remaining=100)
    book = Book(ts_recv=1_000, **{side: [BookLevel(price=0.5, size=size)]})
    with pytest.raises(ValueError, match=f"^{re.escape(LEVEL_SIZE_ERROR)}$") as error:
        apply_fill_model(order, book, venue="sxbet", now_ms=2_000)
    assert type(error.value).__name__ == "FillModelInputError"


# The domain has a FLOOR as well as a ceiling (Opus L4 pass 5 F2). A negative remaining
# is not a quantity: its micro-share count reads as `<= 0`, so `_disposition_for` called
# the order `filled` while the result REPORTED the negative remainder it was handed —
# exactly the state this lane's grid work removed.
@pytest.mark.parametrize("remaining", [-0.000001, -1, -1e300])
def test_a_negative_remaining_raises_instead_of_reporting_filled(remaining: float) -> None:
    with pytest.raises(ValueError, match=f"^{re.escape(MODEL_SHARE_ERROR)}$") as error:
        apply_fill_model(
            SimOrder(side="buy", price=0.6, remaining=remaining),
            Book(ts_recv=1_000, asks=[BookLevel(price=0.000001, size=0.000001)]),
            "sxbet", 2_000, config=FillModelConfig(participation_cap=1),
        )
    assert type(error.value).__name__ == "FillModelInputError"


@pytest.mark.parametrize("size", [-0.000001, -1])
def test_a_negative_prior_fill_size_raises(size: float) -> None:
    with pytest.raises(ValueError, match=f"^{re.escape(MODEL_SHARE_ERROR)}$") as error:
        apply_fill_model(
            SimOrder(side="buy", price=0.6, remaining=100),
            Book(ts_recv=1_000, asks=[BookLevel(price=0.5, size=100)]),
            "sxbet", 2_000, prior_fills=PriorFills(size=size),
        )
    assert type(error.value).__name__ == "FillModelInputError"


def test_a_zero_remaining_stays_a_valid_no_op() -> None:
    """Zero is IN the domain: a caller re-evaluating a completed order passes it."""
    result = apply_fill_model(
        SimOrder(side="buy", price=0.6, remaining=0),
        Book(ts_recv=1_000, asks=[BookLevel(price=0.000001, size=0.000001)]),
        "sxbet", 2_000, config=FillModelConfig(participation_cap=1),
    )
    assert result.fills == []
    assert result.remaining == 0
    assert result.filled_size == 0
    assert result.disposition == "filled"


def test_model_share_domain_bounds_whole_order_including_prior_fills() -> None:
    with pytest.raises(ValueError, match=f"^{re.escape(MODEL_SHARE_ERROR)}$") as error:
        apply_fill_model(
            # Each half is inside the domain; only their sum, the original order, is not.
            SimOrder(side="buy", price=0.6, remaining=600_000_000, tif="IOC"),
            Book(ts_recv=1_000, asks=[BookLevel(price=0.000001, size=0.000001)]),
            "sxbet", 2_000, config=FillModelConfig(participation_cap=1),
            prior_fills=PriorFills(size=500_000_000),
        )
    assert type(error.value).__name__ == "FillModelInputError"


@pytest.mark.parametrize("where", ["stale", "duplicate", "beyond_limit"])
def test_model_level_domain_validates_nonsense_levels_before_skips(where: str) -> None:
    book = Book(ts_recv=1_000, asks=[
        BookLevel(price=0.5, size=100),
        # Even a level the matcher would skip must satisfy the caller contract.
        BookLevel(price=0.7 if where == "beyond_limit" else 0.5, size=-1),
    ])
    with pytest.raises(ValueError, match=f"^{re.escape(LEVEL_SIZE_ERROR)}$") as error:
        apply_fill_model(
            SimOrder(side="buy", price=0.6, remaining=100), book, "sxbet",
            31_001 if where == "stale" else 2_000,
        )
    assert type(error.value).__name__ == "FillModelInputError"


# -- book levels are venue data, not a caller contract --------------------------------
#
# A level size arrives on the venue feed, which imposes no bound of its own, and both
# consumers hand the book straight through. Throwing there aborted the whole evaluation
# — a backtest run, or the paper engine's cross-account matching pass for that outcome,
# repeating on every book update — over depth the model does not even need (Opus L4 pass
# 5 F1). A level that deep is unlimited liquidity for our purposes, so it CLAMPS to the
# bound. Order sizes stay a caller contract.
DEEP_LEVEL = 5_000_000_000


def _capped_against(size: float) -> Any:
    return apply_fill_model(
        SimOrder(side="buy", price=0.6, remaining=300_000_000),
        Book(ts_recv=1_000, asks=[BookLevel(price=0.5, size=size)]),
        "sxbet", 2_000, config=FillModelConfig(participation_cap=0.25),
    )


def test_a_level_deeper_than_the_domain_clamps_instead_of_aborting() -> None:
    result = _capped_against(DEEP_LEVEL)
    # A quarter of the CLAMPED 999999999-share lot, floored to whole micro-shares.
    assert result.filled_size == 249_999_999.75
    assert result.remaining == 50_000_000.25
    assert result.disposition == "open"
    assert result.consumed == {"ask": {0.5: 249_999_999.75}}


def test_a_5e9_share_level_fills_exactly_as_if_it_were_the_bound() -> None:
    """The whole clamp contract in one assertion: same fills, same ledger, same fee."""
    assert _capped_against(DEEP_LEVEL) == _capped_against(MAX_SHARES)


def test_the_clamped_lot_is_what_the_ledger_draws_down() -> None:
    """Clamping only the participation cap would let the lot hand out more than the
    model can plan — the one direction a pessimistic model must never move."""
    result = apply_fill_model(
        SimOrder(side="buy", price=0.6, remaining=100),
        Book(ts_recv=1_000, asks=[BookLevel(price=0.5, size=DEEP_LEVEL)]),
        "sxbet", 2_000, consumed={"ask": {0.5: float(MAX_SHARES)}},
        config=FillModelConfig(participation_cap=1),
    )
    assert result.fills == []
    assert result.skip_reason == "not_marketable"


# -- the config and the consumed ledger are inputs too --------------------------------
#
# Sizes were validated and these were not, so a NaN reached the arithmetic and the two
# ports failed DIFFERENTLY on it: CPython's max(0.0, nan) is 0.0, so this port returned a
# clean no-fill, while TypeScript's Math.max(0, NaN) is NaN and it threw an AssertionError
# out of availableAt. A NaN or -Infinity in the ledger diverged the other way, into a
# ValueError or an OverflowError (Opus L4 pass 5 F5).
CAP_ERROR = "Fill model participation cap must be finite and in (0, 1]"
STALENESS_ERROR = "Fill model staleness budget must be finite and >= 0"
CONSUMED_ERROR = "Fill model consumed sizes must be finite and >= 0"

MARKETABLE = Book(ts_recv=1_000, asks=[BookLevel(price=0.5, size=100)])


def _buy_100(**kwargs: Any) -> Any:
    return apply_fill_model(
        SimOrder(side="buy", price=0.6, remaining=100), MARKETABLE, "sxbet",
        kwargs.pop("now_ms", 2_000), **kwargs,
    )


@pytest.mark.parametrize("cap", [math.nan, math.inf, -math.inf, 0, -0.25, 1.000001])
def test_an_out_of_domain_participation_cap_raises(cap: float) -> None:
    with pytest.raises(ValueError, match=f"^{re.escape(CAP_ERROR)}$") as error:
        _buy_100(config=FillModelConfig(participation_cap=cap))
    assert type(error.value).__name__ == "FillModelInputError"


def test_the_documented_participation_cap_domain_is_accepted() -> None:
    """Exactly the range `loadPaperEngineConfig` already enforces on the env var."""
    for cap in [1, 0.25, 0.000001]:
        _buy_100(config=FillModelConfig(participation_cap=cap))


@pytest.mark.parametrize("staleness", [math.nan, math.inf, -math.inf, -1])
def test_an_out_of_domain_staleness_budget_raises(staleness: float) -> None:
    with pytest.raises(ValueError, match=f"^{re.escape(STALENESS_ERROR)}$") as error:
        _buy_100(config=FillModelConfig(staleness_ms=staleness))
    assert type(error.value).__name__ == "FillModelInputError"


def test_a_zero_staleness_budget_leaves_only_a_book_received_now_fresh() -> None:
    budget = FillModelConfig(participation_cap=1, staleness_ms=0)
    assert _buy_100(config=budget, now_ms=1_000).filled_size == 100
    assert _buy_100(config=budget, now_ms=1_001).skip_reason == "stale_book"


@pytest.mark.parametrize("size", [math.nan, math.inf, -math.inf, -1, -0.000001])
def test_a_nonsense_consumed_ledger_size_raises(size: float) -> None:
    with pytest.raises(ValueError, match=f"^{re.escape(CONSUMED_ERROR)}$") as error:
        _buy_100(consumed={"ask": {0.5: size}})
    assert type(error.value).__name__ == "FillModelInputError"


def test_the_ledger_side_the_order_does_not_consume_is_validated_too() -> None:
    """A buy reads the asks, but the bid lots it hands back must be a ledger too."""
    with pytest.raises(ValueError, match=f"^{re.escape(CONSUMED_ERROR)}$") as error:
        _buy_100(consumed={"bid": {0.4: math.nan}})
    assert type(error.value).__name__ == "FillModelInputError"


# -- the guards must survive an optimized interpreter ---------------------------------


#: priorFills.fees was the one caller input left unvalidated: NaN carried straight through
#: to order_fee.total as NaN in BOTH ports, and -Infinity silently became 0 (Opus L4
#: review 7, UNVERIFIED). It reaches the same arithmetic as the sizes do.
PRIOR_FEE_ERROR = "Fill model prior fill fees must be finite and >= 0"


@pytest.mark.parametrize("fees", [float("nan"), float("inf"), float("-inf"), -0.01])
def test_nonsense_prior_fill_fees_raise(fees: float) -> None:
    with pytest.raises(ValueError, match=f"^{re.escape(PRIOR_FEE_ERROR)}$") as error:
        apply_fill_model(
            SimOrder(side="buy", price=0.6, remaining=100, tif="GTC"),
            Book(ts_recv=1_000, asks=[BookLevel(price=0.5, size=100)]),
            "sxbet", 2_000, config=FillModelConfig(participation_cap=1),
            prior_fills=PriorFills(size=1.0, fees=fees),
        )
    assert type(error.value).__name__ == "FillModelInputError"


@pytest.mark.parametrize("fees", [0.0, 0.01, 1_000_000.0])
def test_finite_non_negative_prior_fill_fees_are_accepted(fees: float) -> None:
    """Zero fees on real prior fills are ordinary: `sxbet` charges nothing at all."""
    result = apply_fill_model(
        SimOrder(side="buy", price=0.6, remaining=100, tif="GTC"),
        Book(ts_recv=1_000, asks=[BookLevel(price=0.5, size=100)]),
        "sxbet", 2_000, config=FillModelConfig(participation_cap=1),
        prior_fills=PriorFills(size=1.0, fees=fees),
    )
    assert math.isfinite(result.order_fee.total)


def _under_dash_o(body: str) -> str:
    """Run `body` under `python -O`, which strips every `assert`, and report the
    exception type it raised (or that it raised none)."""
    script = (
        "try:\n"
        + "".join(f"    {line}\n" for line in body.strip().splitlines())
        + "except Exception as exc:\n"
        "    print(type(exc).__name__)\n"
        "else:\n"
        "    print('no raise')\n"
    )
    out = subprocess.run(
        [sys.executable, "-O", "-c", script], capture_output=True, text=True, check=True
    )
    return out.stdout.strip()


def test_the_grid_overflow_guard_does_not_depend_on_assert() -> None:
    """`-O` and PYTHONOPTIMIZE strip `assert`, so a guard written as one is not a guard:
    under an optimized interpreter it vanished, and the port returned a nonsense fill
    where TypeScript still threw (Opus L4 pass 5 F4). The guard's own comment promises it
    catches internal grid overflow "even if a later change bypasses the entry bound",
    which an assert cannot honour. TypeScript raises FillModelInputError here too now,
    so both ports fail with the same error class as well as the same message — pinned on
    the Node side by `packages/fill-model/test/fill.test.ts`."""
    assert _under_dash_o(
        "from predictefy.backtest import fill_model as m\n"
        "m._assert_safe_micro_shares(2**53)"
    ) == "FillModelInputError"


def test_an_out_of_domain_remaining_still_raises_under_an_optimized_interpreter() -> None:
    """The entry bound is an `if`, never an assert, so it holds under -O as well."""
    assert _under_dash_o(
        "from predictefy.backtest.fill_model import Book, BookLevel, SimOrder\n"
        "from predictefy.backtest.fill_model import apply_fill_model\n"
        "apply_fill_model(SimOrder(side='buy', price=0.6, remaining=-1e300),\n"
        "                 Book(ts_recv=1000, asks=[BookLevel(price=0.5, size=100)]),\n"
        "                 'sxbet', 2000)"
    ) == "FillModelInputError"


def sorted_ledger(ledger: Any) -> list[tuple[str, float, float]]:
    """`consumed` order is not meaningful (README rule 5). Both shapes — the model's
    nested dicts and the vector's object of arrays — flatten to the same sorted
    `side price size` triples."""
    triples: list[tuple[str, float, float]] = []
    for side, levels in ledger.items():
        pairs = levels.items() if isinstance(levels, dict) else levels
        triples.extend((str(side), float(price), float(size)) for price, size in pairs)
    return sorted(triples)


def ledger_from(pairs: Any) -> dict[str, dict[float, float]]:
    """The vector's `consumed` as the model takes it: side -> level price -> size."""
    return {side: dict(map(tuple, levels)) for side, levels in pairs.items()}


def test_the_two_vector_copies_are_identical() -> None:
    """A drifting copy would let one implementation change without the other noticing."""
    if not REPO_VECTORS.is_dir():
        pytest.skip("not running inside the monorepo; only the packaged copy exists")
    repo_files = sorted(p.relative_to(REPO_VECTORS) for p in REPO_VECTORS.rglob("*") if p.is_file())
    local_files = sorted(
        p.relative_to(LOCAL_VECTORS) for p in LOCAL_VECTORS.rglob("*") if p.is_file()
    )
    assert repo_files == local_files
    for rel in repo_files:
        assert (REPO_VECTORS / rel).read_bytes() == (LOCAL_VECTORS / rel).read_bytes(), rel


def test_the_vector_set_is_contiguous_from_001() -> None:
    """A gap means a vector was deleted rather than superseded."""
    assert [v["id"] for _, v in VECTORS] == [f"{n:03d}" for n in range(1, len(VECTORS) + 1)]
    assert len(VECTORS) == 38


def test_each_file_is_named_after_the_id_it_carries() -> None:
    for name, vector in VECTORS:
        assert name.startswith(f"{vector['id']}-")


def test_the_set_covers_every_rule_the_model_implements() -> None:
    assert sorted({v["rule"] for _, v in VECTORS}) == [1, 2, 3, 4, 5]


def test_matching_is_priced_on_a_free_venue_and_fees_on_charging_ones() -> None:
    # 2026-10-18: matching fixtures use fee-free sxbet after PRED introduced fees.
    # Fee arithmetic must not obscure a matching assertion. Rule 4's vectors name the venue
    # whose schedule they pin.
    for _, vector in VECTORS:
        if vector["rule"] != 4:
            assert vector["input"]["venue"] == "sxbet"
    assert [v["input"]["venue"] for _, v in VECTORS if v["rule"] == 4] == [
        "kalshi",
        "opinion",
        "myriad",
        "opinion",
        "limitless",
        "limitless",
        "opinion",
        "opinion",
        "limitless",
        "gemini",
        "opinion",
        "kalshi",
        "xo",
    ]


@pytest.mark.parametrize("name,vector", VECTORS, ids=[name for name, _ in VECTORS])
def test_vector(name: str, vector: dict[str, Any]) -> None:
    data = vector["input"]
    expected = vector["expected"]
    order = SimOrder(**data["order"])
    book = Book(
        ts_recv=data["book"]["tsRecv"],
        bids=[BookLevel(**level) for level in data["book"]["bids"]],
        asks=[BookLevel(**level) for level in data["book"]["asks"]],
    )
    # An ABSENT `config` is deliberate: those vectors prove the model's own defaults
    # (0.25 participation, 30_000 ms staleness). Never substitute your own (README rule 1).
    config = None
    if "config" in data:
        config = FillModelConfig(
            participation_cap=data["config"].get("participationCap", 0.25),
            staleness_ms=data["config"].get("stalenessMs", 30_000),
            allow_unmodeled_fees=data["config"].get("allowUnmodeledFees", False),
        )
    # An absent `consumed` means an EMPTY map, not "ignore rule 3" (README rule 2).
    consumed = ledger_from(data["consumed"]) if "consumed" in data else None
    # An absent `priorFills` is an order on its FIRST look, which has filled nothing
    # anywhere — not "ignore rule 4's order level".
    prior = (
        PriorFills(**data["priorFills"])
        if "priorFills" in data
        else None
    )

    result = apply_fill_model(
        order,
        book,
        data["venue"],
        data["nowMs"],
        consumed=consumed,
        config=config,
        prior_fills=prior,
    )

    # Every vector enforces atomic rejection independently of its expected fields.
    if result.disposition == "rejected":
        assert result.fills == []
        assert result.filled_size == 0
        assert result.consumed == (consumed or {})
    # Any emitted fill means time in force accepted the evaluation.
    if result.fills:
        assert result.disposition != "rejected"

    assert len(result.fills) == len(expected["fills"]), f"{name}: fill count"
    for got, want in zip(result.fills, expected["fills"]):
        # `fills` are ordered: the walk order is part of the contract (README rule 4).
        assert got.price == want["price"]
        assert got.size == want["size"]
        assert got.fee_model == want["feeModel"]
        assert got.liquidity == want["liquidity"]
        assert got.rule == want["rule"]
        assert got.book_ts == want["bookTs"]
        assert abs(got.fee - want["fee"]) <= FEE_TOLERANCE, f"{name}: fee"

    assert result.filled_size == expected["filledSize"]
    assert result.remaining == expected["remaining"]
    assert result.disposition == expected["disposition"]
    assert result.skip_reason == expected.get("skipReason")
    assert sorted_ledger(result.consumed) == sorted_ledger(expected["consumed"])
    assert result.duplicate_levels_dropped == expected["duplicateLevelsDropped"]

    # Rule 4's ORDER-level total. Dollars carry the same 1e-9 tolerance as a fill's fee;
    # the label carries the honesty claim and must match exactly.
    want_order = expected["orderFee"]
    assert abs(result.order_fee.per_fill_fee - want_order["perFillFee"]) <= FEE_TOLERANCE
    assert abs(result.order_fee.order_minimum - want_order["orderMinimum"]) <= FEE_TOLERANCE
    assert abs(result.order_fee.fixed_fee - want_order["fixedFee"]) <= FEE_TOLERANCE
    assert result.order_fee.order_level_due == want_order["orderLevelDue"]
    assert abs(result.order_fee.total - want_order["total"]) <= FEE_TOLERANCE
    assert result.order_fee.fee_model == want_order["feeModel"]
    # What the charge is paid in, and how well it is evidenced — both labels, both exact.
    assert result.order_fee.denomination == want_order["denomination"]
    assert result.order_fee.evidence == want_order["evidence"]


def test_the_staleness_bound_is_strict_at_the_millisecond() -> None:
    """009 and 011 are the same input 1 ms apart; a port writing `>=` passes 009 only."""
    by_id = {v["id"]: v for _, v in VECTORS}
    stale, fresh = by_id["009"], by_id["011"]
    assert stale["input"]["nowMs"] - fresh["input"]["nowMs"] == 1
    assert stale["expected"]["skipReason"] == "stale_book"
    assert fresh["expected"]["filledSize"] > 0


def test_the_consumed_ledger_is_keyed_by_the_level_price() -> None:
    """007 fills at 0.50 and consumes 0.48 — keying by the FILL price double-spends."""
    by_id = {v["id"]: v for _, v in VECTORS}
    cross = by_id["007"]
    assert cross["expected"]["fills"][0]["price"] == 0.5
    assert cross["expected"]["consumed"] == {"ask": [[0.48, 60]]}


# -- Beyond the vectors: two behaviours the engine leans on ----------------------


@pytest.mark.parametrize("deeper", [False, True])
def test_fok_requires_whole_micro_shares_after_the_cap(deeper: bool) -> None:
    """Half a micro-share is not liquidity; a deeper lot must cover the missing unit."""
    asks = [BookLevel(price=0.5, size=3_999.999998)]
    if deeper:  # Only this lot can complete the order.
        asks.append(BookLevel(price=0.55, size=100))
    result = apply_fill_model(
        SimOrder(side="buy", price=0.6, remaining=1_000, tif="FOK"),
        Book(ts_recv=1_000, asks=asks),
        "sxbet",
        1_000,
    )
    assert result.disposition == ("filled" if deeper else "rejected")
    assert result.remaining == (0 if deeper else 1_000)
    assert result.filled_size == (1_000 if deeper else 0)
    assert [fill.size for fill in result.fills] == ([999.999999, 0.000001] if deeper else [])
    assert result.consumed == ({"ask": {0.5: 999.999999, 0.55: 0.000001}} if deeper else {})


@pytest.mark.parametrize("resting", [False, True])
def test_fractional_micro_share_liquidity_never_fills(resting: bool) -> None:
    result = apply_fill_model(
        SimOrder(side="buy", price=0.6, remaining=0.000001, tif="FOK", resting=resting),
        Book(ts_recv=1_000, asks=[BookLevel(price=0.5, size=0.000003)]),
        "sxbet", 2_000, config=FillModelConfig(participation_cap=0.25),
    )
    assert result.disposition == "rejected"
    assert result.fills == []
    assert result.filled_size == 0
    assert result.remaining == 0.000001
    assert result.consumed == {}


#: Codex L4 pass 4 F1's ten-level shape, inside the model domain. The float walk
#: accumulated 890255261.7963915 — one micro-share past the order — so the FOK settled
#: with remaining -0.000001. Vector 028 pins the same case.
OVERSHOOT_ASKS = [
    BookLevel(price=0.05, size=435_242_938.603287),
    BookLevel(price=0.1, size=401_708_327.391071),
    BookLevel(price=0.15, size=435_437_677.852935),
    BookLevel(price=0.2, size=477_607_401.709555),
    BookLevel(price=0.25, size=447_938_328.628147),
    BookLevel(price=0.3, size=408_670_942.787648),
    BookLevel(price=0.35, size=405_895_448.975612),
    BookLevel(price=0.4, size=224_735_441.766928),
    BookLevel(price=0.45, size=276_687_748.759096),
    BookLevel(price=0.5, size=367_682_849.114729),
]


def test_large_capped_fok_does_not_exceed_its_grid_size() -> None:
    """Codex L4 pass 4 F1: float accumulation must not invent a micro-share."""
    remaining = 890_255_261.796391
    result = apply_fill_model(
        SimOrder(side="buy", price=0.6, remaining=remaining, tif="FOK"),
        Book(ts_recv=1_000, asks=OVERSHOOT_ASKS),
        "sxbet",
        2_000,
        config=FillModelConfig(participation_cap=0.25),
    )
    assert result.remaining == 0
    assert result.filled_size == remaining
    assert result.disposition == "filled"
    assert len(result.fills) == 10
    assert sum(round(fill.size * 1_000_000) for fill in result.fills) == 890_255_261_796_391


def test_reported_order_is_refused_outright_as_outside_the_domain() -> None:
    """The report ran 2.9e9 shares against 5.7e9-share lots. Past 2**33 shares a double
    cannot hold two sizes one micro-share apart, so the returned floats could not carry
    the plan at all — that is a caller error, not a fill."""
    with pytest.raises(ValueError, match=f"^{re.escape(MODEL_SHARE_ERROR)}$") as error:
        apply_fill_model(
            SimOrder(side="buy", price=0.6, remaining=2_938_217_651.926451, tif="FOK"),
            Book(
                ts_recv=1_000,
                asks=[
                    BookLevel(price=0.1, size=5_667_932_164.622471),
                    BookLevel(price=0.2, size=3_614_498_156.122863),
                    BookLevel(price=0.3, size=6_466_791_721.293703),
                ],
            ),
            "sxbet", 2_000, config=FillModelConfig(participation_cap=0.25),
        )
    assert type(error.value).__name__ == "FillModelInputError"


def test_large_integral_order_is_not_rounded_up_by_a_micro_share() -> None:
    remaining = 999_999_998.000003
    result = apply_fill_model(
        SimOrder(side="buy", price=0.6, remaining=remaining, tif="FOK"),
        Book(ts_recv=1_000, asks=[BookLevel(price=0.5, size=remaining)]),
        "sxbet", 2_000, config=FillModelConfig(participation_cap=1),
    )
    assert result.disposition == "filled"
    assert result.filled_size == remaining
    assert result.remaining == 0


def test_large_consumed_ledger_gains_exactly_the_next_micro_share() -> None:
    book = Book(ts_recv=1_000, asks=[BookLevel(price=0.5, size=999_999_998.000004)])
    config = FillModelConfig(participation_cap=0.75)
    first = apply_fill_model(
        SimOrder(side="buy", price=0.6, remaining=MAX_SHARES, tif="IOC"),
        book, "sxbet", 2_000, config=config,
    )
    assert first.consumed == {"ask": {0.5: 749_999_998.500003}}
    result = apply_fill_model(
        SimOrder(side="buy", price=0.6, remaining=0.000001, tif="IOC"),
        book, "sxbet", 2_000, config=config, consumed=first.consumed,
    )
    assert result.filled_size == 0.000001
    assert result.consumed == {"ask": {0.5: 749_999_998.500004}}
    assert first.consumed == {"ask": {0.5: 749_999_998.500003}}


# Opus L4 review 7 F2. A caller's own size need not be a multiple of a micro-share — a
# strategy sizing by dollars asks for 1000 / 0.37 shares — and numeric(20,6) is the finest
# quantity that exists, so the model has to resolve it onto its grid. Resolving to the
# NEAREST micro-share resolved it UPWARD half the time, and the model then planned, filled
# and consumed up to half a micro-share MORE than the order asked for. The grid is a FLOOR
# for a caller's own quantity: the model may decline to fill a fraction it cannot price,
# never invent one.
SHARE_GRID_ERROR = "Fill model share sizes must be zero or at least one micro-share"
#: $1000 at 37 cents: 2702.702702702703 shares, twelve decimals deep.
DOLLAR_SIZED = 1000 / 0.37
DEEP_ASK = [BookLevel(price=0.37, size=1_000_000)]


def test_a_dollar_sized_order_floors_instead_of_over_filling() -> None:
    result = apply_fill_model(
        SimOrder(side="buy", price=0.4, remaining=DOLLAR_SIZED, tif="GTC"),
        Book(ts_recv=1_000, asks=DEEP_ASK),
        "sxbet", 2_000, config=FillModelConfig(participation_cap=1),
    )
    assert result.filled_size == 2702.702702
    assert result.filled_size <= DOLLAR_SIZED
    assert result.disposition == "filled"
    assert result.remaining == 0
    # The lot gives up exactly what the fills took, never the rounded-up quantity.
    assert result.consumed == {"ask": {0.37: 2702.702702}}


def test_a_resting_cross_floors_onto_the_same_grid_as_a_walk() -> None:
    """_plan_resting_cross reads the order's own quantity separately from the walk."""
    result = apply_fill_model(
        SimOrder(side="buy", price=0.4, remaining=DOLLAR_SIZED, tif="GTC", resting=True),
        Book(ts_recv=1_000, asks=DEEP_ASK),
        "sxbet", 2_000, config=FillModelConfig(participation_cap=1),
    )
    # The maker still earns its OWN limit price.
    assert [(f.price, f.size) for f in result.fills] == [(0.4, 2702.702702)]
    assert result.filled_size <= DOLLAR_SIZED


def test_an_off_grid_fok_is_judged_on_what_it_can_actually_fill() -> None:
    """The ladder holds EXACTLY the floored quantity. Rounding the order up left it one
    micro-share short of its own inflated total, so the FOK rejected outright."""
    result = apply_fill_model(
        SimOrder(side="buy", price=0.4, remaining=DOLLAR_SIZED, tif="FOK"),
        Book(ts_recv=1_000, asks=[BookLevel(price=0.37, size=2702.702702)]),
        "sxbet", 2_000, config=FillModelConfig(participation_cap=1),
    )
    assert result.disposition == "filled"
    assert result.filled_size == 2702.702702


def test_a_fractional_size_takes_its_whole_micro_shares_and_no_more() -> None:
    """1.5 micro-shares rounded to 2 and spent more cash than `_place` reserved."""
    result = apply_fill_model(
        SimOrder(side="buy", price=0.4, remaining=0.0000015, tif="GTC"),
        Book(ts_recv=1_000, asks=DEEP_ASK),
        "sxbet", 2_000, config=FillModelConfig(participation_cap=1),
    )
    assert result.filled_size == 0.000001
    # The residue is below the storage grain, so it is not a remainder either.
    assert result.remaining == 0
    assert result.disposition == "filled"


@pytest.mark.parametrize("remaining", [0.000001, 0.1, 0.7, 2.9, 1.000001, 999_999_998.000003])
def test_an_on_grid_order_size_does_not_move(remaining: float) -> None:
    """The floor must be exact, not a float product: (2.9 - 2) * 1e6 is 899999.9999999999,
    and flooring THAT would lose a micro-share of an ordinary order."""
    result = apply_fill_model(
        SimOrder(side="buy", price=0.4, remaining=remaining, tif="GTC"),
        Book(ts_recv=1_000, asks=[BookLevel(price=0.37, size=999_999_999)]),
        "sxbet", 2_000, config=FillModelConfig(participation_cap=1),
    )
    assert result.filled_size == remaining
    assert result.remaining == 0


@pytest.mark.parametrize("remaining", [0.0000005, 0.0000001, 5e-9])
def test_a_sub_micro_share_order_is_refused_not_rounded_up(remaining: float) -> None:
    """Below one micro-share the floor is zero: the order could never fill and would never
    say why, so it is a caller error. Rounding it up DOUBLED a 5e-7 order."""
    with pytest.raises(ValueError, match=f"^{re.escape(SHARE_GRID_ERROR)}$") as error:
        apply_fill_model(
            SimOrder(side="buy", price=0.4, remaining=remaining, tif="GTC"),
            Book(ts_recv=1_000, asks=DEEP_ASK),
            "sxbet", 2_000, config=FillModelConfig(participation_cap=1),
        )
    assert type(error.value).__name__ == "FillModelInputError"


def test_sub_micro_share_prior_fills_are_refused_with_the_same_error() -> None:
    with pytest.raises(ValueError, match=f"^{re.escape(SHARE_GRID_ERROR)}$"):
        apply_fill_model(
            SimOrder(side="buy", price=0.4, remaining=1, tif="GTC"),
            Book(ts_recv=1_000, asks=DEEP_ASK),
            "sxbet", 2_000, config=FillModelConfig(participation_cap=1),
            prior_fills=PriorFills(size=0.0000005, fees=0.0),
        )


def test_zero_and_one_micro_share_stay_on_either_side_of_the_floor() -> None:
    """Zero stays valid — a completed order is re-evaluated with it — and one whole
    micro-share is the smallest quantity that can fill."""
    empty = apply_fill_model(
        SimOrder(side="buy", price=0.4, remaining=0, tif="GTC"),
        Book(ts_recv=1_000, asks=DEEP_ASK),
        "sxbet", 2_000, config=FillModelConfig(participation_cap=1),
    )
    assert empty.disposition == "filled"
    smallest = apply_fill_model(
        SimOrder(side="buy", price=0.4, remaining=0.000001, tif="GTC"),
        Book(ts_recv=1_000, asks=DEEP_ASK),
        "sxbet", 2_000, config=FillModelConfig(participation_cap=1),
    )
    assert smallest.filled_size == 0.000001


def test_never_fills_more_than_asked_across_randomized_off_grid_sizes() -> None:
    rng = random.Random(0x517E)
    off_grid = 0
    for _ in range(2_000):
        # Dollar-sized quantities: a cash amount divided by a price is off the grid far
        # more often than it is on it, which is how ordinary strategies size.
        remaining = (1 + math.floor(rng.random() * 100_000_000)) / 100 / ((1 + rng.random()) / 4)
        if round(remaining * 1_000_000) / 1_000_000 != remaining:
            off_grid += 1
        result = apply_fill_model(
            SimOrder(side="buy", price=0.4, remaining=remaining, tif="GTC"),
            Book(ts_recv=1_000, asks=[BookLevel(price=0.37, size=999_999_999)]),
            "sxbet", 2_000, config=FillModelConfig(participation_cap=1),
        )
        # The invariant, in the same doubles the caller reads back.
        assert result.filled_size <= remaining
        assert result.filled_size + result.remaining <= remaining
        for taken in result.consumed.get("ask", {}).values():
            assert taken <= remaining
    # The draw is only meaningful if it actually produces off-grid sizes.
    assert off_grid > 1_000


def test_rejection_is_atomic_across_randomized_grid_boundaries() -> None:
    rng = random.Random(0x4F4B)
    rejected = 0
    filled = 0
    for i in range(600):
        side = "buy" if i % 2 == 0 else "sell"
        # Half the draws sit OFF the grid. A caller's size need not be a micro-share
        # multiple, and a suite that only ever draws multiples structurally cannot see an
        # order fill more than it asked for (Opus L4 review 7 F2).
        on_grid = rng.randint(1, 8_000_000_000_000) / 1_000_000
        remaining = on_grid if i % 2 == 0 else on_grid + rng.randint(0, 999_999) / 1e12
        cap = [0.25, 0.5, 1][i % 3]
        capacity = remaining + rng.randint(-4, 4) / 4_000_000
        levels = [BookLevel(price=0.5, size=capacity / cap)]
        consumed = {"ask": {0.7: 10.0}, "bid": {0.3: 20.0}}
        before = {s: dict(lots) for s, lots in consumed.items()}
        result = apply_fill_model(
            SimOrder(
                side=side,
                price=0.6 if side == "buy" else 0.4,
                remaining=remaining,
                tif=["FOK", "IOC", "GTC"][(i // 3) % 3],
                resting=i % 4 < 2,
            ),
            Book(
                ts_recv=1_000,
                bids=levels if side == "sell" else [],
                asks=levels if side == "buy" else [],
            ),
            "sxbet",
            1_000,
            consumed=consumed,
            config=FillModelConfig(participation_cap=cap),
        )
        # Rejection rolls back the whole evaluation, including both ledger sides.
        if result.disposition == "rejected":
            rejected += 1
            assert result.fills == []
            assert result.filled_size == 0
            assert result.consumed == before
        # A fill is executable only when time in force accepted the evaluation.
        if result.fills:
            filled += 1
            assert result.disposition != "rejected"
        assert consumed == before
        # The order's own quantity is FLOORED onto the grid, so the remainder is measured
        # from the floor and the fills can never come to more than the order asked for.
        assert result.remaining == (
            floor_grid(remaining) - math.floor(result.filled_size * 1_000_000 + 0.5)
        ) / 1_000_000
        assert result.filled_size <= remaining
    assert rejected > 0
    assert filled > 0


def test_integer_share_conservation_across_randomized_supported_walks() -> None:
    seed = 0x4F46

    def draw() -> float:
        nonlocal seed
        seed = (seed * 1_664_525 + 1_013_904_223) & 0xFFFFFFFF
        return seed / 2**32

    rejected = 0
    filled = 0
    for i in range(1_500):
        # Half the draws sit OFF the grid, for the same reason as the suite above.
        on_grid = (1 + math.floor(draw() * 999_999_999_000_000)) / 1_000_000
        remaining = (
            on_grid
            if i % 2 == 0
            else min(on_grid + math.floor(draw() * 1_000_000) / 1e12, fill_model.MAX_MODEL_SHARES)
        )
        side = "buy" if i % 2 == 0 else "sell"
        cap = [0.25, 0.5, 1][i % 3]
        # Individual lots and order totals both span the complete supported domain.
        max_level = fill_model.MAX_MODEL_SHARES
        levels = [
            BookLevel(
                price=(j + 1 if side == "buy" else 9 - j) / 10,
                size=(1 + math.floor(draw() * max_level * 1_000_000)) / 1_000_000,
            )
            for j in range(6)
        ]
        book_side = "ask" if side == "buy" else "bid"
        consumed = {book_side: {levels[0].price: levels[0].size / 2}}
        before = {s: dict(lots) for s, lots in consumed.items()}
        result = apply_fill_model(
            SimOrder(
                side=side, price=0.6 if side == "buy" else 0.4, remaining=remaining,
                tif=["FOK", "IOC", "GTC"][(i // 3) % 3], resting=i % 5 == 0,
            ),
            Book(
                ts_recv=1_000,
                bids=levels if side == "sell" else [],
                asks=levels if side == "buy" else [],
            ),
            "limitless", 2_000, consumed=consumed,
            config=FillModelConfig(participation_cap=cap, allow_unmodeled_fees=True),
        )
        # Two independent reads of the same quantity: `scaled` is the integer the
        # planner worked in, `grid` is the six-decimal text a caller or a vector would
        # serialize. Inside the bound they must never disagree — that is why the bound is
        # where it is — so conservation holds on both at once.
        def scaled(size: float) -> int:
            return round(size * 1_000_000)

        def grid(size: float) -> int:
            return int(f"{size:.6f}".replace(".", ""))

        # The order's quantity as the model resolves it: the largest grid multiple that is
        # not MORE than the size (review 7 F2). `scaled` and `grid` still cross-check each
        # other, on the fills — which are always on the grid — and on an on-grid draw.
        order_micro = floor_grid(remaining)
        filled_micro = sum(grid(f.size) for f in result.fills)
        if i % 2 == 0:
            assert scaled(remaining) == order_micro
        assert result.filled_size <= remaining
        assert result.remaining >= 0
        assert result.filled_size == filled_micro / 1_000_000
        assert scaled(result.filled_size) == filled_micro
        assert filled_micro <= order_micro
        assert result.remaining == (order_micro - filled_micro) / 1_000_000
        assert scaled(result.remaining) + filled_micro == order_micro
        for fill in result.fills:
            assert scaled(fill.size) == grid(fill.size)
            # A published result travels as JSON; the share floats must survive it.
            assert json.loads(json.dumps(fill.size)) == fill.size
            assert fill.fee == fee_for_fill(
                "limitless", fill.price, fill.size, side, fill.liquidity
            ).fee
        assert json.loads(json.dumps([result.filled_size, result.remaining])) == [
            result.filled_size,
            result.remaining,
        ]
        # A rejected plan must leave both the result and caller's ledger untouched.
        if result.disposition == "rejected":
            rejected += 1
            assert result.fills == []
            assert result.filled_size == 0
            assert result.consumed == before
        if result.fills:  # Keep the random sample non-vacuous.
            filled += 1
        assert consumed == before
    assert rejected > 0
    assert filled > 0


@pytest.mark.parametrize("tif", ["FOK", "IOC", "GTC"])
def test_no_fills_return_a_grid_remainder(tif: str) -> None:
    """The remainder is the order's own quantity resolved onto the grid, and the grid is a
    FLOOR: 1.0000006 comes back as 1, not as the 1.000001 a nearest-rounding model reported
    — a remainder larger than the order asked for (Opus L4 review 7 F2)."""
    result = apply_fill_model(
        SimOrder(side="buy", price=0.6, remaining=1.0000006, tif=tif),
        Book(ts_recv=1_000),
        "sxbet",
        1_000,
    )
    assert result.remaining == 1
    assert result.remaining <= 1.0000006


def test_stale_book_returns_a_grid_remainder() -> None:
    result = apply_fill_model(
        SimOrder(side="buy", price=0.6, remaining=1.0000006, tif="FOK"),
        Book(ts_recv=1_000, asks=[BookLevel(price=0.5, size=100)]),
        "sxbet",
        31_001,
    )
    assert result.disposition == "open"
    # The grid is a floor here too (Opus L4 review 7 F2).
    assert result.remaining == 1
    assert result.remaining <= 1.0000006


def test_limitless_bracket_order_evidence_stays_estimated() -> None:
    assert fee_for_fill("limitless", 0.54, 100, "buy").evidence == "estimated"
    result = apply_fill_model(
        SimOrder(side="buy", price=0.6, remaining=100),
        Book(ts_recv=1_000, asks=[BookLevel(price=0.54, size=100)]),
        "limitless",
        1_000,
        config=FillModelConfig(participation_cap=1),
    )
    assert result.order_fee.evidence == "estimated"
    assert result.order_fee.denomination == "outcome_token"
    assert result.order_fee.total == 3
    with pytest.raises(FrozenInstanceError):
        result.order_fee.evidence = "verified"


@pytest.mark.parametrize("limit,prices,evidence", [
    (0.6, [0.5, 0.54], "estimated"),
    (0.6, [0.54, 0.55], "estimated"),
    (0.59, [0.5, 0.55], "verified"),
])
def test_order_evidence_uses_actual_fill_prices(limit, prices, evidence) -> None:
    result = apply_fill_model(
        SimOrder(side="buy", price=limit, remaining=100),
        Book(ts_recv=1_000, asks=[BookLevel(price=p, size=50) for p in prices]),
        "limitless",
        1_000,
        config=FillModelConfig(participation_cap=1),
    )
    assert len(result.fills) == 2
    assert result.order_fee.evidence == evidence


@pytest.mark.parametrize("evidence,price,expected", [
    ("verified", 0.5, "verified"),
    ("verified", 0.54, "estimated"),
    ("estimated", 0.5, "estimated"),
    ("estimated", 0.54, "estimated"),
    ("unverified", 0.5, "unverified"),
    ("unverified", 0.54, "unverified"),
    (None, 0.5, "unverified"),
    (None, 0.54, "unverified"),
])
def test_order_evidence_includes_prior_fills(evidence, price, expected) -> None:
    # Omission exercises callers that did not persist evidence.
    prior = (
        PriorFills(size=10, fees=0.3)
        if evidence is None
        else PriorFills(size=10, fees=0.3, evidence=evidence)
    )
    result = apply_fill_model(
        SimOrder(side="buy", price=0.6, remaining=100),
        Book(ts_recv=1_000, asks=[BookLevel(price=price, size=100)]),
        "limitless",
        1_000,
        config=FillModelConfig(participation_cap=1),
        prior_fills=prior,
    )
    assert result.order_fee.evidence == expected


@pytest.mark.parametrize("had_taker_fill,due,total", [
    (True, True, 0.25), (None, True, 0.25), (False, False, 0.0),
])
def test_zero_prior_fees_do_not_prove_a_maker_only_order(had_taker_fill, due, total) -> None:
    result = apply_fill_model(
        SimOrder(side="buy", price=0.5, remaining=100, resting=True),
        Book(ts_recv=1_000, asks=[BookLevel(price=0.4, size=1_000)]),
        "opinion",
        1_000,
        config=FillModelConfig(participation_cap=1),
        prior_fills=PriorFills(
            size=10, fees=0.0, evidence="verified", had_taker_fill=had_taker_fill
        ),
    )
    assert result.disposition == "filled"
    assert (result.order_fee.order_level_due, result.order_fee.total) == (due, total)


@pytest.mark.parametrize("side,price,shares,fee", [
    # Proceeds 0.503 less a $0.0044 trade fee credit $0.49; a buy debits $0.51 instead.
    ("sell", 0.503, 1, 0.013), ("buy", 0.503, 1, 0.007),
    ("sell", 0.5, 100, 0.44), ("sell", 0.55, 1, 0.01), ("sell", 1, 1, 0.0),
    ("sell", 5e-324, 1, 0.01),
])
def test_kalshi_maker_rounds_the_balance_change_by_side(side, price, shares, fee) -> None:
    assert fee_for_fill("kalshi", price, shares, side, "maker").fee == pytest.approx(fee, abs=1e-11)


def test_unverified_current_order_evidence_dominates_prior() -> None:
    prior = PriorFills(size=10, fees=0, evidence="verified")
    result = apply_fill_model(
        SimOrder(side="sell", price=0.4, remaining=100),
        Book(ts_recv=1_000, bids=[BookLevel(price=0.5, size=100)]),
        "limitless",
        1_000,
        config=FillModelConfig(participation_cap=1, allow_unmodeled_fees=True),
        prior_fills=prior,
    )
    assert result.order_fee.evidence == "unverified"


@pytest.mark.parametrize("evidence,expected", [
    ("verified", "verified"), ("estimated", "estimated"),
    ("unverified", "unverified"), (None, "unverified"),
])
def test_order_evidence_survives_no_fill_evaluations(evidence, expected) -> None:
    # Omission exercises callers that did not persist evidence.
    prior = (
        PriorFills(size=10, fees=0.3)
        if evidence is None
        else PriorFills(size=10, fees=0.3, evidence=evidence)
    )
    for now_ms in [1_000, 31_001]:
        result = apply_fill_model(
            SimOrder(side="buy", price=0.6, remaining=100, tif="IOC"),
            Book(ts_recv=1_000, asks=[BookLevel(price=0.7, size=100)]),
            "limitless",
            now_ms,
            prior_fills=prior,
        )
        assert result.fills == []
        assert result.order_fee.evidence == expected


def test_order_evidence_ignores_zero_prior_fills() -> None:
    prior = PriorFills(evidence="unverified")
    result = apply_fill_model(
        SimOrder(side="buy", price=0.6, remaining=100),
        Book(ts_recv=1_000, asks=[BookLevel(price=0.54, size=100)]),
        "limitless",
        1_000,
        config=FillModelConfig(participation_cap=1),
        prior_fills=prior,
    )
    assert result.order_fee.evidence == "estimated"


@pytest.mark.parametrize("price,evidence", [(0.6, "verified"), (0.59, "estimated")])
def test_order_evidence_probes_limit_only_without_fills(price, evidence) -> None:
    result = apply_fill_model(
        SimOrder(side="buy", price=price, remaining=100), Book(ts_recv=1_000), "limitless", 1_000
    )
    assert result.order_fee.evidence == evidence


def test_an_empty_ladder_skips_with_no_displayed_size() -> None:
    """The one skip reason no vector covers: nothing quoted on the side we need."""
    order = SimOrder(side="buy", price=0.6, remaining=100, tif="GTC", resting=False)
    result = apply_fill_model(order, Book(ts_recv=1_000, bids=[], asks=[]), "sxbet", 1_000)
    assert result.skip_reason == "no_displayed_size"
    assert (result.filled_size, result.disposition) == (0, "open")


def test_the_ledger_carries_across_orders_on_one_book() -> None:
    """One displayed lot cannot fill two orders — the engine passes `consumed` forward."""
    book = Book(ts_recv=1_000, bids=[], asks=[BookLevel(price=0.5, size=100)])
    config = FillModelConfig(participation_cap=1.0)
    first = apply_fill_model(
        SimOrder(side="buy", price=0.6, remaining=80, tif="GTC", resting=False),
        book,
        "sxbet",
        1_000,
        config=config,
    )
    second = apply_fill_model(
        SimOrder(side="buy", price=0.6, remaining=80, tif="GTC", resting=False),
        book,
        "sxbet",
        1_000,
        consumed=first.consumed,
        config=config,
    )
    assert first.filled_size == 80
    assert second.filled_size == 20  # only what the lot still held
    assert second.consumed == {"ask": {0.5: 100}}
