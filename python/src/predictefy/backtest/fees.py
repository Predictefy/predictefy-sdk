"""Fill Model v1 rule 4 — the per-venue TAKER fee charged on one simulated fill.

A PORT, not a fork. The verified models live in `packages/arbitrage/src/fees.ts` and stay
the single source of truth; this file mirrors them line for line, and the fee grid in
`packages/fill-model/vectors/fees/fees-v1.json` (480 rows, replayed by both suites) is
what stops the two from drifting. If a venue's schedule moves, it moves THERE first, with
a new source pinned, and both ports follow.

HONESTY INVARIANT (arbitrage hard rule 2): a fee model exists only when verified against
the venue's official documentation, with the source and effective date pinned. Zero is a
CLAIM, never a default. `sxbet`'s zero is a published free schedule (`verified`), while
`rain`'s zero is an admission that no model exists (`unverified`). The label carries the
claim; collapsing the two is the single worst way to port this rule.

Not every published charge is per fill. A venue can also publish a MINIMUM fee per order
or a flat per-transaction charge, and summing per-fill fees drops both (Codex #1371 F1):
`per_order_fee` carries them and `fee_for_order` combines them,
`max(per_fill_fee, order_minimum) + fixed_fee`, once per order.

Verified sources (re-verify before adding venues or on venue fee announcements):
  kalshi     — https://kalshi.com/docs/kalshi-fee-schedule.pdf (eff. 2026-06-29):
               trade fee = 0.07 x C x P x (1-P) on general markets (designated markets'
               maker 0.0175 / index 0.035 overrides NOT modeled);
               PLUS https://docs.kalshi.com/getting_started/fee_rounding (read 2026-07-05):
               per fill, net = ceilToCent(cost + ceil4(rawFee)) - cost for NON-direct
               members (the default class). The doc's own example: 100 @ $0.45 => $1.74.
  polymarket — https://docs.polymarket.com/trading/fees (read 2026-07-05):
               (re-read live 2026-10-14: the sports rate is 0.05, not 0.03)
               (re-read live 2026-12-12: finance, tech and election politics are
               0.05, not 0.04; a valid venue-published per-market rate wins)
               "fee = C x feeRate x p x (1 - p)", TAKERS ONLY, per-category rate;
               fees rounded to 5 decimals — we CEIL to 5dp so nearest-rounding can never
               charge more than we model.
  gemini     — https://www.gemini.com/fees/predictions (eff. 2026-03-18; re-read
               2026-08-16): "Taker Fee = Taker Rate x C x P x (1 - P)", taker rate 0.07;
               "Fee Precision": rounded UP to the next cent — we CEIL to the cent.
               Contracts listed before 2026-03-18 keep the previous schedule,
               https://www.gemini.com/fees/predictions-2026-03-18 (read 2026-12-30):
               min(P, 1 - P) x C x 0.05 for takers and 0.01 for makers. Without a readable
               `eventCreatedAt` we charge the dearer of the two.
  pascal     — https://docs.pascal.trade/#fees (read 2026-08-22): fees are configured per
               market and MarketSpec publishes taker_fee_rate. Re-read 2026-12-26:
               fee = size x P x (1-P) x taker_fee_rate. We CEIL it to 5dp.
  predictstreet: https://docs.predictstreet.com/concepts/trading/fees (read
               2026-08-30): PS_QUADRATIC_V1 is fee = k x P x (1-P) x outcomeTokens,
               feeRateBps = k x 10,000, signed rate capped at 1000 bps.
  novig:       https://docs.novig.com/api/concepts/fees (eff. 2026-12-01,
               https://docs.novig.com/api-reference/changelog): straight TAKER
               fee = rate x P x (1 - P) x Contracts. Makers pay zero. Game lines
               use 0.03 pre-game and 0.06 live (OPEN_INGAME at match time).
               Leg pricing cannot know match-time liveness, so it always
               uses the worst-case 0.06 and ceils to 5dp (the ledger precision).
  predictfun — https://docs.predict.fun/the-basics/predict-fees-and-limits (read
               2026-07-05): EXACT "Raw Fee = 2% x min(Price, 1 - Price) x Shares", takers
               only; the optional 10% invite discount is ignored (worst case).
  pred:        https://pred-1.gitbook.io/pred-docs/trading/fees-on-pred
               (read 2026-12-31): makers pay 0%. The base taker fee is
               0.025 x C x P x (1-P) in USDC (250 bps). PRED rounds down to
               6 decimals, so amounts below 0.000001 become zero.
               Some older markets still deduct shares on buys. Valuing each
               at $1 on a win gives the arbitrage model's unrounded upper
               bound of 0.025 x C x (1-P) across both payment methods.
  sxbet      — https://docs.sx.bet/user-guides/trading/fees (read 2026-08-07): 0%
               maker/taker on single bets, betting gas covered.
  xo         — XO partner API docs (re-read 2026-08-18): taker fee is
               C x (base_fee/10,000) x P x (1-P); the exchange's on-chain getMaxFeeRate()
               returns 800 bps and this static path applies that cap — but ONLY for a
               caller that attests a real CLOB book, which a simulated fill cannot.
  limitless  — https://docs.limitless.exchange/user-guide/fees (read 2026-07-05): EXACT
               published CLOB taker-BUY table (3.00% up to $0.50 declining to 0.40% at
               $0.999); between points the LOWER-price (higher-fee) bracket applies. The
               fee is paid in OUTCOME TOKENS, each worth $1 at resolution when the leg
               wins, so the modeled dollar cost is pct x C x $1.
  myriad     — https://docs.myriad.markets/trading/order-book (read 2026-07-05): EXACT
               published CLOB tent "feeRate(p) = peak x min(p,1-p)/0.5", peak 1.5%, takers
               only — but only with a CLOB attestation; an unknown book kind takes the 2%
               AMM CEILING. The flat $0.0085 app fee is per ORDER (perOrderFee), not here.
  opinion:     https://docs.opinion.trade/trade-on-opinion.trade/fees (re-read
               2026-12-26): fee = trade value x topic_rate x p x (1-p) x discounts. The
               published 1% maximum at p=0.5 caps topic_rate at 0.04, which we charge. The
               venue applies its $0.25 minimum per matched fill, so `fee_for_fill` adds it to
               every taker fill (taker_fill_minimum). perOrderFee keeps it as an order floor.
  polymarket_us: https://docs.polymarket.us/fees.md (re-read live 2026-12-12): the CFTC
               DCM's own schedule, "Fee = Theta x C x p x (1-p)", rounded to the nearest
               CENT half-to-even (banker's). App/Web taker Theta is 0.11 at Tier 1
               (< $10,000 trailing 30d) down to 0.0695 at Tier 4; all API traders pay
               0.0695. The caller tier is unknown, so the Tier 1 ceiling 0.11 applies.
  hyperliquid— https://hyperliquid.gitbook.io/hyperliquid-docs/trading/fees (re-read
               2026-07-06): HIP-4 OUTCOME tokens charge fees ONLY on close/settle, with
               max fee-paying volume 1 x sz, so the ceiling is 0.0007 x contracts,
               price-independent.
  smarkets   — https://help.smarkets.com/hc/en-gb/articles/115003370169: commission =
               net winnings x 2% at SETTLEMENT on the winning side only (no per-trade fee).
"""

from __future__ import annotations

import calendar
import math
import re
import sys
from collections.abc import Mapping
from dataclasses import dataclass
from decimal import ROUND_CEILING, ROUND_HALF_EVEN, Decimal, Inexact, Rounded, localcontext
from numbers import Real
from typing import Literal, Optional, TypeGuard

#: How the fee on a fill was proven — mirrors `paper.fills.fee_model`.
FeeModel = Literal["verified", "per_market", "unverified"]
#: What the model charges. It values PRED and limitless taker-BUY fees in
#: OUTCOME TOKENS, each worth $1 at resolution when the leg wins, so the dollar number
#: this adapter reports is a win-branch valuation and not a cash commission. A caller
#: settling cash has to know the difference; everything else charges cash.
FeeDenomination = Literal["cash", "outcome_token"]
#: How good the evidence for the number is — one step finer than `FeeModel`. Deliberately
#: NOT called a basis: the arbitrage layer's `TakerFeeResult.basis` is a free-text rate
#: descriptor ('clob-tent', 'general-nondirect') and this is a three-value claim derived
#: FROM it. Two different things, two names.
#:   'verified'   the venue's EXACT published formula, applied as published;
#:   'estimated'  a published CEILING or worst-case bound, charged because the fill path
#:                cannot supply the evidence the exact model needs (an unpublished
#:                per-topic rate, a book-kind attestation, a market's category, match-time
#:                liveness) — defensible, and not the venue's own arithmetic;
#:   'unverified' no model at all; the fee is 0 and claims nothing.
#: It REFINES `FeeModel` rather than replacing it: 'unverified' means the same thing in
#: both, and 'verified'/'estimated' both write fee_model = 'verified' on the fill row.
FeeEvidence = Literal["verified", "estimated", "unverified"]

#: Which of the arbitrage layer's own rate descriptors are the venue's EXACT published
#: arithmetic, applied as published. Everything else — a ceiling, a worst case, a bracket,
#: and any descriptor nobody here has read — is a bound, and says so.
#:
#: Listing the exact ones rather than the bounds is the whole point: the first version
#: listed the bounds and called everything else exact, so a NEW venue descriptor was
#: published as the venue's own arithmetic by default (Codex round 3). Exactness is a
#: claim, and a claim has to be earned.
EXACT_RATE_BASES = frozenset(
    {
        "general-nondirect",  # kalshi: published formula and published rounding
        "taker",  # gemini: published rate, published rounding
        # gemini before 2026-03-18: also published. "taker_conservative" (undated) is a
        # bound, so it is not listed.
        "legacy_taker",
        # polymarket_us is not listed: its "taker-tier1-conservative" basis is a ceiling
        # over the caller's unknown tier (2026-12-12), so it is an estimate.
        "exact",  # predictfun: the venue's own published expression
        "taker-shares-base-rate",  # 2026-10-18: pred's published base-rate buy fee
        "single-bet-free",  # sxbet: a published zero
        "clob-tent",  # myriad WITH a CLOB attestation: the published tent
    }
)
#: The arbitrage descriptors for fees taken in outcome tokens. Naming them keeps the
#: denomination a fact read off the pinned sources, not a guess about the venue.
TOKEN_DENOMINATED_BASES = frozenset(
    {"buy-table-tokens", "taker-shares-base-rate"}
)


def fee_evidence_for(rate_basis: str, price: float) -> FeeEvidence:
    """How well evidenced a fee is, from the arbitrage layer's own rate descriptor and the
    price it was charged at.

    `price` matters only for a bracketed table: limitless publishes a flat rate at or below
    $0.50 and a rate at each point above it, and BETWEEN two points the model charges the
    dearer neighbouring bracket — defensible, and not the venue's number. The published
    points come straight from `LIMITLESS_BUY_TABLE` above, so this port needs no twin of
    it (the TypeScript fill model does, because the arbitrage package does not export it).
    """
    if rate_basis == "buy-table-tokens":
        flat_max = LIMITLESS_BUY_TABLE[0][0]
        published = price <= flat_max or any(price == point for point, _ in LIMITLESS_BUY_TABLE)
        return "verified" if published else "estimated"
    return "verified" if rate_basis in EXACT_RATE_BASES else "estimated"
#: Order side. Defined HERE rather than in `fill_model` because that module imports this
#: one, and a Literal alias is a runtime value: the reverse direction would be a real
#: import cycle. `fill_model` re-exports it, so `Side` keeps its old import path.
Side = Literal["buy", "sell"]
#: Which side of a fill supplied liquidity; re-exported by `fill_model` the same way.
Liquidity = Literal["maker", "taker"]

#: Polymarket per-category taker rates (official docs table, read 2026-07-05).
#: 2026-10-14 (Polymarket sports fee): re-read live at https://docs.polymarket.com/trading/fees;
#: sports is 0.05 (100 shares at 0.50 pay 1.25 USDC), matching the TypeScript twin in
#: packages/arbitrage/src/fees.ts.
#: 2026-12-12 (P0 fee audit): re-read live. Finance, tech and election politics are 0.05,
#: not 0.04, matching the TypeScript twin bit for bit.
POLYMARKET_CATEGORY_RATES: dict[str, float] = {
    "crypto": 0.07,
    "sports": 0.05,
    "finance": 0.05,
    "politics": 0.05,
    "economics": 0.05,
    "culture": 0.05,
    "weather": 0.05,
    "other": 0.05,
    "general": 0.05,
    "mentions": 0.04,
    "tech": 0.05,
    "geopolitics": 0,
}
#: Unknown category => the HIGHEST general rate: fee uncertainty must OVERSTATE cost.
POLYMARKET_CONSERVATIVE_RATE = 0.07
#: Upper bound for a venue-published Polymarket per-market rate; outside [0, this] the
#: category table applies instead.
POLYMARKET_MAX_PER_MARKET_RATE = 0.25

#: polymarket_us App/Web Tier 1 taker Theta (docs.polymarket.us/fees.md, 2026-12-12), the
#: highest published tier, so it never understates an unknown caller.
POLYMARKET_US_TAKER_RATE = 0.11
#: polymarket_us flat taker Theta for all API traders (same page). Documented only.
POLYMARKET_US_API_TAKER_RATE = 0.0695

KALSHI_GENERAL_RATE = 0.07
#: Opinion's published minimum fee, billed on every matched taker fill.
OPINION_MIN_FEE_USD = 0.25
#: Deliberate twin of execution's XO_MAX_FEE_RATE_BPS (on-chain getMaxFeeRate(), read
#: 2026-08-18 at block 9466183). If one copy moves, move all three.
XO_MAX_FEE_RATE_BPS = 800

#: limitless CLOB taker-BUY fee %, from the venue's published per-price table.
LIMITLESS_BUY_TABLE: tuple[tuple[float, float], ...] = (
    (0.5, 0.03),  # flat 3.00% for everything at or below $0.50
    (0.55, 0.0252),
    (0.6, 0.0213),
    (0.65, 0.018),
    (0.7, 0.0151),
    (0.75, 0.0126),
    (0.8, 0.0105),
    (0.85, 0.0085),
    (0.9, 0.0068),
    (0.95, 0.0053),
    (0.99, 0.0042),
    (0.999, 0.004),
)

#: Venues charging a commission at SETTLEMENT rather than per trade. They have a verified
#: model even though `taker_fee` returns None, which `has_verified_fees` must respect.
SETTLEMENT_COMMISSION_VENUES = frozenset({"smarkets"})


@dataclass(frozen=True, slots=True)
class FillFee:
    """The fee on one fill, plus everything it claims about itself."""

    #: Fee for this fill, in dollars — see `denomination` for what that means.
    fee: float
    #: Provenance label written to the fill row.
    fee_model: FeeModel
    #: What the fee is paid in.
    denomination: FeeDenomination = "cash"
    #: How well the number is evidenced.
    evidence: FeeEvidence = "unverified"


@dataclass(frozen=True, slots=True)
class OrderFee:
    """An ORDER's fee: its fills' fees, plus the charges a venue applies once to the whole
    order. The order-level parts are measured over what the order actually FILLED and fall
    due once, when the order ends — at completion, or at a cancel that had at least one
    fill. An order that never filled owes nothing."""

    #: Every fill of this ORDER so far, summed — including the ones charged against
    #: earlier books (`apply_fill_model`'s `prior_fills`).
    per_fill_fee: float
    #: The venue's published minimum fee per order, 0 when it publishes none.
    order_minimum: float
    #: The venue's flat per-transaction charge, 0 when it publishes none.
    fixed_fee: float
    #: Whether the two components above are owed YET. False while the order is still
    #: working: it has not finished filling, so the quantity the minimum is measured
    #: against is not final. False too when it ended without ever filling — those charges
    #: price a trade, not an attempt.
    order_level_due: bool
    #: The order's whole fee to date: max(per_fill_fee, order_minimum) + fixed_fee once
    #: due, otherwise just per_fill_fee. A caller that has already posted each fill's fee
    #: as it happened owes exactly `total - per_fill_fee` at the end.
    total: float
    #: Provenance of the whole charge — the label its fills carry.
    fee_model: FeeModel
    #: What the charge is paid in; every fill of one order shares it.
    denomination: FeeDenomination = "cash"
    #: How well the charge is evidenced; every fill of one order shares it.
    evidence: FeeEvidence = "unverified"


@dataclass(frozen=True, slots=True)
class PerOrderFee:
    """Charges that apply ONCE per order rather than per fill."""

    fixed: float = 0.0
    min_fee: float = 0.0


@dataclass(frozen=True, slots=True)
class FeeProvenance:
    """Everything a fee claims about itself, with the number left out."""

    fee_model: FeeModel
    denomination: FeeDenomination
    evidence: FeeEvidence


@dataclass(frozen=True, slots=True)
class TakerFeeResult:
    """A venue's verified taker fee for one leg. Returned only when a model EXISTS."""

    fee: float
    #: Always True when a result is returned — None means NO verified model.
    verified: bool
    #: Which rate applied ('general-nondirect', 'unknown-category-conservative', ...).
    basis: str


#: Enough digits to hold Theta x C x p x (1 - p) and Kalshi balance arithmetic exactly for
#: any finite float inputs (1 - 5e-324 alone has 324 digits, and 5e-324 * 5e-324 + 0.0001
#: needs 644 digits); the Inexact trap proves no intermediate ever rounded.
_EXACT_PREC = 1000
_CENT = Decimal("0.01")
_CENTICENT = Decimal("0.0001")
_FIVE_DP = Decimal("0.00001")
_KALSHI_GENERAL_RATE_DEC = Decimal(str(KALSHI_GENERAL_RATE))


def _to_exact_decimal(value: float) -> Decimal:
    """Convert a validated finite float to its exact shortest round-trip decimal.

    Normalizes -0.0 to +0.0 (matching TS `p + 0`) so zero fees never carry a negative sign.
    """
    return Decimal(str(float(value) + 0.0))


def _exact_ceil_quadratic(rate: float, c: float, p: float, quantum: Decimal) -> float:
    """The exact decimal `rate x c x p x (1 - p)`, rounded up to `quantum` in one step.

    Matches the TypeScript exact path (`ceilQuadraticFee`). A float product can land just
    above a whole step (0.02 x 20,000 x 0.95 x 0.05 is exactly $19, not $19.00001) or
    swallow a real sub-epsilon excess when using a float epsilon guard.
    """
    with localcontext() as ctx:
        ctx.prec = _EXACT_PREC
        ctx.traps[Inexact] = True
        ctx.traps[Rounded] = True
        dp = _to_exact_decimal(p)
        fee = _to_exact_decimal(rate) * _to_exact_decimal(c) * dp * (1 - dp)
        ctx.traps[Inexact] = False  # the one intended rounding: up to quantum
        ctx.traps[Rounded] = False
        result = float(fee.quantize(quantum, rounding=ROUND_CEILING))
        return 0.0 if result == 0 else result


def _exact_ceil_linear_min_cent(rate: float, c: float, p: float) -> float:
    """Exact decimal `rate x c x min(p, 1 - p)`, rounded up to the cent (TS `ceilLinearMinFee`)."""
    with localcontext() as ctx:
        ctx.prec = _EXACT_PREC
        ctx.traps[Inexact] = True
        ctx.traps[Rounded] = True
        dp = _to_exact_decimal(p)
        fee = _to_exact_decimal(rate) * _to_exact_decimal(c) * min(dp, 1 - dp)
        ctx.traps[Inexact] = False  # the one intended rounding: up to the cent
        ctx.traps[Rounded] = False
        result = float(fee.quantize(_CENT, rounding=ROUND_CEILING))
        return 0.0 if result == 0 else result


def _exact_ceil_5dp(rate: float, c: float, p: float) -> float:
    """Exact decimal `rate x c x p x (1 - p)`, rounded up to 5 decimals."""
    return _exact_ceil_quadratic(rate, c, p, _FIVE_DP)


def _exact_ceil_cent(rate: float, c: float, p: float) -> float:
    """Exact decimal `rate x c x p x (1 - p)`, rounded up to the cent."""
    return _exact_ceil_quadratic(rate, c, p, _CENT)


def _bankers_round_cent(rate: float, c: float, p: float) -> float:
    """Half-to-even to the cent of the exact decimal `rate x c x p x (1 - p)`.

    polymarket_us's published rule. Each float enters as the decimal it was written as
    (its shortest round-trip `str`, the same digits as JavaScript's `String`), the
    product is exact, and it is rounded straight to cents in ONE step, matching the
    TypeScript BigInt path bit-for-bit. An earlier version snapped to millicents first,
    and that double rounding turned $0.665225 into a false $0.665 tie and charged $0.66
    instead of $0.67 (Codex P1, understatement).
    """
    with localcontext() as ctx:
        ctx.prec = _EXACT_PREC
        ctx.traps[Inexact] = True
        ctx.traps[Rounded] = True
        dp = _to_exact_decimal(p)
        fee = _to_exact_decimal(rate) * _to_exact_decimal(c) * dp * (1 - dp)
        ctx.traps[Inexact] = False  # the one intended rounding: straight to the cent
        ctx.traps[Rounded] = False
        result = float(fee.quantize(_CENT, rounding=ROUND_HALF_EVEN))
        return 0.0 if result == 0 else result


def _limitless_buy_pct(p: float) -> float:
    """Between published points the LOWER-price bracket applies: the curve declines with
    price, so bracketing can only OVERSTATE -- never interpolate down."""
    pct = LIMITLESS_BUY_TABLE[0][1]  # <= 0.50 -> 3.00%
    for breakpoint_price, table_pct in LIMITLESS_BUY_TABLE:
        # STRICT >=: a price a float-hair below a breakpoint must stay in the dearer
        # lower-price bracket (an epsilon here understated).
        if p >= breakpoint_price:
            pct = table_pct
        else:
            break
    return pct


def _kalshi_net_fee(c: float, p: float) -> float:
    """Kalshi NON-direct-member net fee per fill (fee_rounding doc): the trade fee is
    ceiled to $0.0001, then the balance change is floored to the member's $0.01
    precision, so net = ceilToCent(cost + tradeFee) - cost. Direct members' $0.0001
    target charges less; modeling the default class never understates."""
    with localcontext() as ctx:
        ctx.prec = _EXACT_PREC
        ctx.traps[Inexact] = True
        ctx.traps[Rounded] = True
        dp = _to_exact_decimal(p)
        dc = _to_exact_decimal(c)
        position_cost = dc * dp
        raw_fee = _KALSHI_GENERAL_RATE_DEC * position_cost * (1 - dp)
        ctx.traps[Inexact] = False
        ctx.traps[Rounded] = False
        trade_fee = raw_fee.quantize(_CENTICENT, rounding=ROUND_CEILING)
        ctx.traps[Inexact] = True
        ctx.traps[Rounded] = True
        before_cent_ceil = position_cost + trade_fee
        ctx.traps[Inexact] = False
        ctx.traps[Rounded] = False
        total_debit = before_cent_ceil.quantize(_CENT, rounding=ROUND_CEILING)
        # Preserve the overflow rejection when the balance debit cannot fit in cents
        # (matching TypeScript `kalshiNetFee`).
        if c > sys.float_info.max / 100 and not math.isfinite(float(total_debit) * 100):
            return math.inf
        ctx.traps[Inexact] = True
        ctx.traps[Rounded] = True
        result = float(total_debit - position_cost)
        return 0.0 if result <= 0 else result


#: First UTC day of Gemini's current schedule; contracts listed earlier keep the legacy one.
_GEMINI_CURRENT_SCHEDULE_DAY = "2026-03-18"
#: [0-9], not \d, because Python's \d also matches non-ASCII digits and JavaScript's does not.
_UTC_INSTANT = re.compile(
    r"([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.[0-9]{1,9})?Z"
)


def _gemini_fee_schedule(source_metadata: object) -> Literal["legacy", "current", "unproven"]:
    """Which published schedule a market's `eventCreatedAt` selects, mirroring
    `resolveGeminiFeeSchedule` in packages/arbitrage/src/market-fee-schedule.ts. 'unproven'
    covers its 'absent' and 'unknown': neither proves a schedule, so the dearer one applies."""
    if not isinstance(source_metadata, Mapping):
        return "unproven"
    instant = source_metadata.get("eventCreatedAt")
    match = _UTC_INSTANT.fullmatch(instant) if isinstance(instant, str) else None
    if match is None:
        return "unproven"
    year, month, day, hour, minute, second = map(int, match.groups())
    if not 1 <= month <= 12 or not 1 <= day <= calendar.monthrange(year, month)[1]:
        return "unproven"
    if hour > 23 or minute > 59 or second > 59:
        return "unproven"
    # The switch is at midnight UTC and the format is fixed-width, so the day alone decides.
    return "legacy" if match.string[:10] < _GEMINI_CURRENT_SCHEDULE_DAY else "current"


def taker_fee(
    venue: str,
    price: float,
    contracts: float,
    *,
    category: Optional[str] = None,
    per_market_rate: Optional[float] = None,
    book_kind: Optional[Literal["clob", "amm"]] = None,
    source_metadata: object = None,
) -> Optional[TakerFeeResult]:
    """The taker fee for one leg on `venue`, or None when the venue has NO verified model.

    Args:
        price: contract price in [0, 1] dollars.
        contracts: number of contracts on the leg (> 0).
        category: venue market category when known (polymarket rates vary by category).
        per_market_rate: venue-published market rate for models that vary by market.
        book_kind: 'clob' attests a REAL order book (myriad, xo need this evidence).
        source_metadata: the market's stored venue metadata. Only gemini reads it here, for the
            `eventCreatedAt` that picks its schedule.
    """
    if not is_finite_number(price) or not 0 <= price <= 1:
        raise ValueError(f"taker_fee: price must be in [0, 1] dollars, got {price}")
    if not is_finite_number(contracts) or contracts <= 0:
        raise ValueError(f"taker_fee: contracts must be a finite number > 0, got {contracts}")

    p, c = price, contracts
    slug = venue.strip().lower()

    # kalshi-demo (sandbox) deliberately absent: it is paper data excluded from the
    # product surface, and the pinned schedule is the PRODUCTION exchange's.
    if slug == "kalshi":
        return TakerFeeResult(_kalshi_net_fee(c, p), True, "general-nondirect")
    if slug == "polymarket":
        # A valid venue-published per-market rate beats the category table (TS twin).
        market_rate = per_market_rate
        if is_finite_number(market_rate) and 0 <= market_rate <= POLYMARKET_MAX_PER_MARKET_RATE:
            return TakerFeeResult(
                _exact_ceil_5dp(market_rate, c, p), True, "venue_per_market_rate"
            )
        normalized = (category or "").strip().lower()
        rate = (
            POLYMARKET_CATEGORY_RATES.get(normalized, POLYMARKET_CONSERVATIVE_RATE)
            if normalized
            else POLYMARKET_CONSERVATIVE_RATE
        )
        basis = (
            normalized
            if normalized and normalized in POLYMARKET_CATEGORY_RATES
            else "unknown-category-conservative"
        )
        return TakerFeeResult(_exact_ceil_5dp(rate, c, p), True, basis)
    if slug == "gemini":
        # Same functional form and taker rate as kalshi, but the plain cent ceil (not
        # kalshi's centicent-then-balance model). A per-level ceil can only OVERSTATE.
        schedule = _gemini_fee_schedule(source_metadata)
        current = _exact_ceil_cent(0.07, c, p)
        if schedule == "current":
            return TakerFeeResult(current, True, "taker")
        legacy = _exact_ceil_linear_min_cent(0.05, c, p)
        if schedule == "legacy":
            return TakerFeeResult(legacy, True, "legacy_taker")
        # Neither curve is always dearer, so an undated market pays the higher of the two.
        return TakerFeeResult(max(legacy, current), True, "taker_conservative")
    if slug == "pascal":
        market_rate = per_market_rate
        if not is_finite_number(market_rate) or market_rate < 0 or market_rate > 0.5:
            return None
        return TakerFeeResult(_exact_ceil_5dp(market_rate, c, p), True, "venue_per_market_rate")
    if slug == "predictstreet":
        market_rate = per_market_rate
        if not is_finite_number(market_rate) or market_rate < 0 or market_rate > 0.1:
            return None
        return TakerFeeResult(_exact_ceil_5dp(market_rate, c, p), True, "venue_per_market_rate")
    if slug == "novig":
        # Use the live rate because this estimate cannot guarantee match-time liveness.
        return TakerFeeResult(
            _exact_ceil_5dp(0.06, c, p), True, "straight-in-game-worst-case"
        )
    if slug == "predictfun":
        # EXACT published formula (no-discount worst case): 2% x min(P, 1-P) x C.
        return TakerFeeResult(0.02 * min(p, 1 - p) * c, True, "exact")
    if slug == "pred":
        # 2026-10-18: mirror the arbitrage base-rate buy fee, valued in outcome shares.
        # Ignore per_market_rate, including zero, to keep the same conservative bound.
        return TakerFeeResult(0.025 * (1 - p) * c, True, "taker-shares-base-rate")
    if slug == "sxbet":
        # Real CLOB rows are single bets under the published zero + sponsored-gas schedule.
        return TakerFeeResult(0.0, True, "single-bet-free")
    if slug == "xo":
        # The static path cannot read the category rate, so the on-chain cap is the only
        # bound that cannot understate. Unknown/AMM books stay unverified.
        if book_kind == "clob":
            return TakerFeeResult(
                c * (XO_MAX_FEE_RATE_BPS / 10_000) * p * (1 - p), True, "conviction-curve-capped"
            )
        return None
    if slug == "limitless":
        # The fee is paid in OUTCOME TOKENS (~ pct x contracts), each worth $1 at
        # resolution when this leg WINS — so the honest worst-case dollar cost is
        # pct x C x $1, never pct x notional (a cash model understates the win branch).
        return TakerFeeResult(_limitless_buy_pct(p) * c, True, "buy-table-tokens")
    if slug == "myriad":
        # CLOB tent (EXACT, published) only with a real-book attestation; AMM markets
        # charge 0-2% on buys, so an unknown book kind takes the 2% AMM CEILING.
        if book_kind == "clob":
            return TakerFeeResult(0.015 * (min(p, 1 - p) / 0.5) * c * p, True, "clob-tent")
        return TakerFeeResult(0.02 * c * p, True, "amm-ceiling")
    if slug == "opinion":
        # trade value x topic_rate x p x (1 - p) at 0.04, the highest topic_rate the published
        # 1% maximum allows. The $0.25 minimum is taker_fill_minimum.
        return TakerFeeResult(0.04 * c * p * p * (1 - p), True, "ceiling")
    if slug == "polymarket_us":
        # CFTC DCM schedule at the Tier 1 ceiling Theta = 0.11 (caller tier unknown), with
        # the published banker's cent rounding. 2026-12-12: was the obsolete 0.06.
        return TakerFeeResult(
            # Theta x C x p x (1 - p) is multiplied in exact decimal so only one rounding happens.
            _bankers_round_cent(POLYMARKET_US_TAKER_RATE, c, p),
            True,
            "taker-tier1-conservative",
        )
    if slug == "hyperliquid":
        # HIP-4 outcome EXIT ceiling: worse base taker (spot 0.070%) x the $1/contract
        # max fee-paying volume. Opening pays ZERO, so the model is price-independent.
        return TakerFeeResult(0.0007 * c, True, "outcome-exit-ceiling")
    return None  # no verified model — the leg is NOT executable-claimable


def has_verified_fees(venue: str) -> bool:
    """True exactly when `venue` has a verified executable-CLOB or settlement model."""
    return (
        taker_fee(venue, 0.5, 1, book_kind="clob") is not None
        or venue.strip().lower() in SETTLEMENT_COMMISSION_VENUES
    )


def fee_model_kind(venue: str) -> FeeModel:
    """How a leg proves its fee model, without changing `has_verified_fees` semantics."""
    slug = venue.strip().lower()
    if slug in ("pascal", "predictstreet"):
        return "per_market"
    return "verified" if has_verified_fees(venue) else "unverified"


def taker_fill_minimum(venue: str) -> float:
    """The least a venue bills for ONE taker fill, 0 when it publishes no such minimum."""
    return OPINION_MIN_FEE_USD if venue.strip().lower() == "opinion" else 0.0


def per_order_fee(venue: str) -> Optional[PerOrderFee]:
    """Charges that apply ONCE per order — never per book level. None = neither applies.

    A caller that sums per-level fees must finish with
    ``max(sum, min_fee) + fixed`` (`fee_for_order` below does exactly that).
    """
    slug = venue.strip().lower()
    if slug == "myriad":
        return PerOrderFee(fixed=0.0085)  # flat per-transaction app fee (official docs)
    if slug == "opinion":
        # The venue bills this per fill (taker_fill_minimum). Once per order is only a floor.
        return PerOrderFee(min_fee=OPINION_MIN_FEE_USD)
    # predictstreet's PS_QUADRATIC_V1 is per fill; it has no separate per-order charge.
    return None


def is_finite_number(value: object) -> TypeGuard[float]:
    """JavaScript's `Number.isFinite`, so both ports refuse the same input: a real number,
    never a bool, a string or None, and not NaN or infinite."""
    if isinstance(value, bool) or not isinstance(value, Real):
        return False
    try:
        return math.isfinite(value)
    except OverflowError:  # an int too large for a float is infinite to JavaScript
        return False


def _validate_venue(venue: str) -> None:
    if not isinstance(venue, str) or not venue.strip():
        raise ValueError("Expected a venue slug")


#: Venues whose own fee page says makers pay nothing, mirroring `fees.ts` in
#: packages/fill-model, where each source is pinned (read live 2026-12-24).
_FREE_MAKER_VENUES = frozenset(
    {
        "polymarket",
        "polymarket_us",
        "novig",
        "predictfun",
        "pred",
        "sxbet",
        "limitless",
        "myriad",
        "opinion",
    }
)

def _decimal_ratio(value: float) -> tuple[int, int]:
    """Read validated finite quantities as exact decimal ratios, including scientific notation."""
    mantissa, _, exponent = str(float(value) + 0.0).partition("e")
    whole, _, fraction = mantissa.partition(".")
    coefficient = int(whole + fraction)
    places = len(fraction) - int(exponent or "0")
    if places >= 0:
        return coefficient, 10**places
    return coefficient * 10**-places, 1


def _ceil_ratio(numerator: int, denominator: int) -> int:
    """Round a ratio with a positive denominator up to a whole number, negative ratios included."""
    return -(-numerator // denominator)


def _quadratic_fee(price: float, shares: float, rate_bps: int) -> tuple[int, int, int, int]:
    """Exact notional, scale, and quadratic fee ratio before venue rounding."""
    c, c_scale = _decimal_ratio(shares)
    p, p_scale = _decimal_ratio(price)
    notional = c * p
    scale = c_scale * p_scale
    return notional, scale, rate_bps * notional * (p_scale - p), 10_000 * scale * p_scale


def _kalshi_balance_fee(
    price: float, shares: float, side: Side, taker_buy_fee: Optional[float] = None
) -> float:
    """Kalshi's non-direct balance change, before any order-level rounding rebates.

    https://docs.kalshi.com/getting_started/fee_rounding rounds the trade fee up to
    microdollars, then floors signed revenue less that fee to whole cents.
    """
    # kalshi.com/docs/kalshi-fee-schedule.pdf, listed maker and general taker rates.
    rate_bps = 175 if taker_buy_fee is None else 700
    notional, scale, n, d = _quadratic_fee(price, shares, rate_bps)
    cost = -notional if side == "sell" else notional
    # The shared taker model rounds a debit at $0.0001 precision. That gives the same
    # cent result for buys on that grid and for either side at whole-cent notionals.
    if taker_buy_fee is not None and (cost * (10_000 if side == "buy" else 100)) % scale == 0:
        return taker_buy_fee
    trade_micros = _ceil_ratio(n * 1_000_000, d)
    debit_cents = _ceil_ratio(cost * 1_000_000 + trade_micros * scale, scale * 10_000)
    try:
        debit_cents_float = float(debit_cents)
    except OverflowError as error:
        raise ValueError("Fill debit must be finite in cents") from error
    if not math.isfinite(debit_cents_float):
        raise ValueError("Fill debit must be finite in cents")
    # The denominator is 100 * scale, a power of ten. Convert once, even for subnormal prices.
    fee_units = debit_cents * scale - cost * 100
    result = float(f"{fee_units}e-{len(str(scale)) + 1}")
    return 0.0 if result == 0 else result


def _gemini_maker_fee(
    price: float, shares: float, source_metadata: object
) -> tuple[float, FeeEvidence]:
    """Gemini's maker fee, rounded up to the next cent, on the schedule the market's creation
    instant picks. Without a readable one the dearer schedule applies, which is only a bound."""
    # gemini.com/fees/predictions: 0.0175 x C x P x (1 - P), listed on or after 2026-03-18.
    _, _, n, d = _quadratic_fee(price, shares, 175)
    current = _ceil_ratio(n * 100, d) / 100
    schedule = _gemini_fee_schedule(source_metadata)
    if schedule == "current":
        return current, "verified"
    # gemini.com/fees/predictions-2026-03-18: 0.01 x C x min(P, 1 - P), listed earlier.
    c, c_scale = _decimal_ratio(shares)
    p, p_scale = _decimal_ratio(price)
    legacy = _ceil_ratio(c * min(p, p_scale - p), c_scale * p_scale) / 100
    if schedule == "legacy":
        return legacy, "verified"
    return max(legacy, current), "estimated"


def _maker_fee(
    venue: str, price: float, shares: float, side: Side, source_metadata: object = None
) -> Optional[tuple[float, FeeEvidence]]:
    """The published maker fee for one fill, or None when the venue publishes no maker
    schedule. Exact decimal arithmetic, so both ports round the same number."""
    if venue in _FREE_MAKER_VENUES:
        return 0.0, "verified"
    if venue == "gemini":
        return _gemini_maker_fee(price, shares, source_metadata)
    if venue == "kalshi":
        # kalshi-fee-schedule.pdf, "Maker Fees": 0.0175 on the listed series and 0 elsewhere.
        # A fill does not carry its series, so it pays the listed rate as a ceiling.
        return _kalshi_balance_fee(price, shares, side), "estimated"
    return None


def fee_for_fill(
    venue: str,
    price: float,
    shares: float,
    side: Side = "buy",
    liquidity: Liquidity = "taker",
    source_metadata: object = None,
) -> FillFee:
    """The fee charged for `shares` contracts filled at `price` on `venue` (rule 4).

    Zero is only ever returned as a CLAIM: either a venue whose published schedule really
    is free (`sxbet`, 'verified'), or a venue with no proven model on this path
    ('unverified'). The two are distinguished by the label, never collapsed.

    `side` defaults to 'buy', the answer this function gave before the argument existed.
    PRED and limitless use buy-only fee models.

    `liquidity` defaults to 'taker', the dearer side, so a caller can reserve the most an
    order could owe. A maker fill pays only what the venue publishes for makers.

    `source_metadata` is the market's stored venue metadata. Only gemini reads it here:
    `eventCreatedAt` picks the schedule in force at listing, and without a readable one the
    dearer schedule applies and the evidence is 'estimated'.
    """
    # Validate even when the venue or side has no published fee schedule.
    _validate_venue(venue)
    if side not in ("buy", "sell"):
        raise ValueError("Expected a buy or sell side")
    if not is_finite_number(price) or price < 0 or price > 1:
        raise ValueError("Fill price must be finite and in [0, 1]")
    if not is_finite_number(shares) or shares <= 0:
        raise ValueError("Filled shares must be finite and positive")
    if liquidity not in ("maker", "taker"):
        raise ValueError("Expected maker or taker liquidity")
    # limitless publishes a taker-BUY table only, valued in outcome tokens; its separate
    # sell curve is deliberately modelled nowhere in this codebase. Charging the buy curve
    # on a sell billed $3 against $1 of proceeds (Codex #1371 F2), so a sell is LABELLED
    # unverified rather than guessed.
    # The TypeScript fill model also leaves PRED sells unverified. Its buy bound
    # cannot price a cash sale.
    normalized = venue.strip().lower()
    # hyperliquid charges at close or settlement whichever side opened, so its exit ceiling
    # below covers a maker fill too.
    if liquidity == "maker" and normalized != "hyperliquid":
        maker = _maker_fee(normalized, price, shares, side, source_metadata)
        if maker is None:
            return UNPROVEN_FEE
        return FillFee(maker[0], "verified", "cash", maker[1])
    if normalized in ("limitless", "pred") and side == "sell":
        return UNPROVEN_FEE

    kind = fee_model_kind(venue)
    if kind == "unverified":
        return UNPROVEN_FEE

    # A simulated fill carries no market category, venue-published rate, or book-kind
    # attestation, so venues whose model needs that evidence (pascal, predictstreet, xo,
    # myriad's CLOB tent) get no result here. An unproven fee is LABELLED, not guessed.
    try:
        result = taker_fee(venue, price, shares, source_metadata=source_metadata)
    except OverflowError as error:  # CPython cannot ceil an infinite intermediate
        raise ValueError("Fill fee must be finite") from error
    if result is None:
        return UNPROVEN_FEE
    if not math.isfinite(result.fee):
        raise ValueError("Fill fee must be finite")
    fee = (
        _kalshi_balance_fee(price, shares, side, result.fee)
        if normalized == "kalshi"
        else result.fee
    )
    return FillFee(
        # Opinion's minimum applies here, before fills are summed. The floor is 0 elsewhere:
        # subtracting cost from a rounded balance can leave a tiny negative residue.
        max(taker_fill_minimum(venue), fee),
        kind,
        "outcome_token" if result.basis in TOKEN_DENOMINATED_BASES else "cash",
        fee_evidence_for(result.basis, price),
    )


#: A fee nothing proves: zero dollars, claiming nothing, in the denomination a caller
#: would settle in if there were anything to settle.
UNPROVEN_FEE = FillFee(0.0, "unverified", "cash", "unverified")


def fill_fee_model(
    venue: str,
    price: float,
    side: Side = "buy",
    liquidity: Liquidity = "taker",
    source_metadata: object = None,
) -> FeeProvenance:
    """The provenance label a fill on `venue` would carry, without a fill to price.

    Every venue model is linear in shares, and the cases that yield no verified result — a
    missing per-market rate, a missing book-kind attestation, a buy-only curve on a sell —
    depend on the venue and side alone. So a one-share probe answers for any size, which
    is what lets an evaluation that filled NOTHING still report how a fee here would have
    been proven.
    """
    charged = fee_for_fill(venue, price, 1, side, liquidity, source_metadata)
    return FeeProvenance(charged.fee_model, charged.denomination, charged.evidence)


def order_fee_from(
    venue: str, per_fill_fee: float, provenance: "FeeProvenance", order_level_due: bool
) -> OrderFee:
    """Combine an order's per-FILL fee total with the venue's per-ORDER components.

    Split out because the two callers arrive with different evidence: the fill model sums
    the fees of the fills it just produced, while `fee_for_order` prices an order nobody
    has sent yet. Neither may reimplement the combination rule.
    """
    _validate_venue(venue)
    if not is_finite_number(per_fill_fee) or per_fill_fee < 0:
        raise ValueError("Per-fill fee must be finite and >= 0")
    if not isinstance(order_level_due, bool):
        raise ValueError("Expected a boolean order_level_due flag")
    normalized_fee = 0.0 if per_fill_fee == 0 else float(per_fill_fee)
    components = per_order_fee(venue)
    order_minimum = components.min_fee if components else 0.0
    fixed_fee = components.fixed if components else 0.0
    total = (
        (max(normalized_fee, order_minimum) + fixed_fee) if order_level_due else normalized_fee
    )
    if not math.isfinite(total):
        raise ValueError("Order fee total must be finite")
    return OrderFee(
        per_fill_fee=normalized_fee,
        order_minimum=order_minimum,
        fixed_fee=fixed_fee,
        order_level_due=order_level_due,
        # The minimum is a FLOOR on the whole ORDER's per-fill fee (never per level, never
        # per evaluation), and the flat charge is added once on top: the arbitrage layer's
        # own rule. Neither is owed before the order ends.
        total=total,
        # The order-level components are cash charges. No venue today publishes both one of
        # those AND a token-denominated per-fill fee; one that did would need `total` split
        # by denomination rather than summed, and the fee tests fail the day that changes.
        fee_model=provenance.fee_model,
        denomination=provenance.denomination,
        evidence=provenance.evidence,
    )


def fee_for_order(
    venue: str,
    price: float,
    shares: float,
    side: Side = "buy",
    source_metadata: object = None,
) -> OrderFee:
    """The whole fee a COMPLETED order owes when it filled `shares` at one `price` on
    `venue`: the per-fill charge, floored by the venue's published minimum, plus its flat
    per-transaction charge.

    This prices a finished order, so the order-level parts are always due. An order still
    filling across several books is `apply_fill_model`'s job: it reports the same split in
    `FillModelResult.order_fee` and withholds those parts until the order ends.
    """
    charged = fee_for_fill(venue, price, shares, side, source_metadata=source_metadata)
    return order_fee_from(
        venue,
        charged.fee,
        FeeProvenance(charged.fee_model, charged.denomination, charged.evidence),
        True,
    )
