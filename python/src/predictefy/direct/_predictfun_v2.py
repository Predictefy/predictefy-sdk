"""Predict.fun's `PREDICT` protocol: market routing, order hash, request bodies, replies and approvals.

Checked on 2026-12-27 against https://dev.predict.fun/predict/migration and the pages it links to. This
module only builds and reads data. `PredictfunDirectAdapter` signs orders and talks to the venue.
"""
from __future__ import annotations

import re
from collections.abc import Mapping
from dataclasses import dataclass
from fractions import Fraction
from typing import Any, Literal
from urllib.parse import urlencode

from ..native_signer import keccak256
from . import _polymarket_signing as signing
from ._adapter import check, receipt, required_id
from ._ctf_receipt import _REJECTED_ORDER, _predictfun_refused, _uint_str, read_predictfun_cancel
from .market_spec import MAX_SAFE_INTEGER, _is_uint
from .session import ActiveLease, VenueResponse
from .wal import DirectOrder, WalState, _collateral, _valid_id

Protocol = Literal["LEGACY", "PREDICT"]
TimeInForce = Literal["GTD", "IOC", "FOK"]
SelfTradePrevention = Literal["CANCEL_MAKER", "CANCEL_TAKER", "CANCEL_BOTH"]

PREDICT_CHAIN_ID = 56
PREDICT_EXCHANGE = "0x00000000009b45227835cf7dFfe6385d4EE937CC"
PREDICT_GATEWAY = "0x00000000002617C0f2EFfe3a27B1C482f9c41090"
LEGACY_CTF_MIGRATOR = "0x0000000000De75f7289c96C33009A79015e24fe1"
PREDICT_USDT = "0x55d398326f99059fF775485246999027B3197955"

_WEI = 10**18
_MIN_LIFETIME_S, _MAX_LIFETIME_S = 120, 30 * 86_400
_TAKING_LIFETIME_S = 300  # The venue's own SDK gives IOC and FOK orders 5 minutes.
_CLOCK_MARGIN_S = 60  # Keeps the default 30-day expiry valid when the local clock runs ahead.
_MAX_FEE_RATE = Fraction(1, 10)  # The Exchange refuses a fee above a tenth of what a fill moves.
_NO_BUILDER = "0x" + "00" * 32
_BYTES32_RE = re.compile(r"\A0x[0-9a-fA-F]{64}\Z")
_ORDER_FIELDS = (
    ("salt", "uint256"), ("maker", "address"), ("positionId", "uint256"), ("makerAmount", "uint256"),
    ("takerAmount", "uint256"), ("side", "uint8"), ("expiration", "uint256"), ("builder", "bytes32"),
)
_ORDER_KEYS = frozenset(name for name, _ in _ORDER_FIELDS)
_ORDER_TYPEHASH = keccak256(("Order(" + ",".join(f"{t} {n}" for n, t in _ORDER_FIELDS) + ")").encode())
_DOMAIN_SEPARATOR = keccak256(
    keccak256(b"EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)")
    + keccak256(b"predict.fun Exchange") + keccak256(b"1")
    + signing._word(PREDICT_CHAIN_ID) + signing._word(int(PREDICT_EXCHANGE, 16))
)


@dataclass(frozen=True, slots=True)
class PredictOrderOptions:
    """Settings for orders on `PREDICT` markets. Orders on `LEGACY` markets ignore them.

    `order.price` stays a hard limit for every time in force, so there is no slippage setting: the signed
    amounts never accept a worse price than the order names.
    """

    time_in_force: TimeInForce = "GTD"
    self_trade_prevention: SelfTradePrevention = "CANCEL_MAKER"
    is_post_only: bool = False  # GTD only.
    skip_reserved_balance_checks: bool = False  # IOC and FOK only.
    builder: str | None = None  # A 32-byte 0x tag that is signed into the order.

    def __post_init__(self) -> None:
        if type(self.time_in_force) is not str or self.time_in_force not in ("GTD", "IOC", "FOK"):
            raise ValueError("time_in_force must be GTD, IOC or FOK")
        if type(self.self_trade_prevention) is not str or self.self_trade_prevention not in ("CANCEL_MAKER", "CANCEL_TAKER", "CANCEL_BOTH"):
            raise ValueError("self_trade_prevention must be CANCEL_MAKER, CANCEL_TAKER or CANCEL_BOTH")
        if type(self.is_post_only) is not bool or (self.is_post_only and self.time_in_force != "GTD"):
            raise ValueError("is_post_only must be a bool, and only a GTD order can set it")
        if type(self.skip_reserved_balance_checks) is not bool or (self.skip_reserved_balance_checks and self.time_in_force == "GTD"):
            raise ValueError("skip_reserved_balance_checks must be a bool, and only an IOC or FOK order can set it")
        if self.builder is not None and (type(self.builder) is not str or not _BYTES32_RE.fullmatch(self.builder)):
            raise ValueError("builder must be 32 bytes as 0x-prefixed hex")


@dataclass(frozen=True, slots=True)
class PredictfunOutcome:
    name: str
    index_set: int  # 1 is the market's first outcome and 2 is its second.
    position_id: str
    legacy_id: str  # The venue's deprecated `onChainId`.


@dataclass(frozen=True, slots=True)
class PredictfunMarket:
    """The protocol of a market right now. `outcomes` and `decimal_precision` are set for `PREDICT` only."""

    market_id: str
    protocol: Protocol
    outcomes: tuple[PredictfunOutcome, ...] = ()
    decimal_precision: int = 0
    trading_status: str | None = None

    def position_id(self, outcome_id: str) -> str:
        """Confirm that an outcome ID is a current position ID, and return it unchanged.

        The signed market spec authorizes the ID, and this market reply is not signed. So the reply can only
        refuse an ID. It never replaces a deprecated ID with the position ID that it lists beside it.
        """
        found = [o.position_id for o in self.outcomes if outcome_id in (o.position_id, o.legacy_id)]
        if found != [outcome_id]:
            raise ValueError(
                "outcome_id is not a current position id of this Predict.fun market. A market gets new outcome ids "
                "when it moves to the PREDICT protocol, so read them again with read_market() and get a new market "
                "spec for the current id"
            )
        return outcome_id


@dataclass(frozen=True, slots=True)
class PredictFeeEstimate:
    """What the venue can charge an order. Amounts are USDT in wei, where 10**18 is 1 USDT."""

    collateral: int  # What a bid spends or an ask receives, before fees.
    maker_fee: int
    taker_fee: int
    max_fee: int
    required_collateral: int  # What a bid must hold: its spend plus `max_fee`. Zero for an ask.
    maker_fee_bps: int
    taker_fee_bps: int


# Market reads

def _data(response: VenueResponse) -> dict[str, Any]:
    reply = receipt(response)
    data = reply.get("data")
    check(reply.get("success") is True and type(data) is dict)
    return data  # type: ignore[return-value]


def path_id(value: Any) -> str:
    """Accept one URL path segment, and refuse the segments that would change the path."""
    segment = required_id(value)
    check(segment not in (".", ".."))
    return segment


def read_category_slug(response: VenueResponse, market_id: str) -> tuple[dict[str, Any], str]:
    market = _data(response)
    check(type(market.get("id")) in (int, str) and str(market["id"]) == market_id)
    return market, path_id(market.get("categorySlug"))


def read_protocol(response: VenueResponse, slug: str) -> Protocol:
    category = _data(response)
    protocol = category.get("protocol")
    check(category.get("slug") == slug and type(protocol) is str and protocol in ("LEGACY", "PREDICT"))
    return protocol  # type: ignore[return-value]


def _position(value: Any) -> str:
    position = _uint_str(value)
    check(position != "0")
    return position


def read_predict_market(market_id: str, market: Mapping[str, Any]) -> PredictfunMarket:
    rows, precision, outcomes = market.get("outcomes"), market.get("decimalPrecision"), []
    raw_status = market.get("tradingStatus")
    check(type(rows) is list and rows and type(precision) is int and 0 <= precision <= 18)
    check(raw_status is None or (type(raw_status) is str and bool(raw_status.strip()) and raw_status == raw_status.strip()))
    for row in rows:  # type: ignore[union-attr]
        check(type(row) is dict and type(row.get("indexSet")) is int and row["indexSet"] > 0)
        position = _position(row.get("positionId"))
        legacy = position if row.get("onChainId") is None else _position(row["onChainId"])
        outcomes.append(PredictfunOutcome(required_id(row.get("name")), row["indexSet"], position, legacy))
    check(len({o.position_id for o in outcomes}) == len({o.index_set for o in outcomes}) == len(outcomes))
    return PredictfunMarket(market_id, "PREDICT", tuple(outcomes), precision, raw_status)  # type: ignore[arg-type]


def check_trading_status(market: PredictfunMarket, options: PredictOrderOptions) -> None:
    """Refuse orders when the Predict market is closed or accepts only post-only GTD quotes."""
    check(type(market) is PredictfunMarket and type(options) is PredictOrderOptions)
    if market.trading_status in (None, "OPEN"):
        return
    if market.trading_status == "MATCHING_NOT_ENABLED":
        if options.time_in_force == "GTD" and options.is_post_only:
            return
        raise ValueError("Predict market accepts only post-only GTD orders while matching is disabled")
    raise ValueError("Predict market is not trading")


def check_order_minimums(side: str, maker_amount: int, taker_amount: int, options: PredictOrderOptions) -> None:
    """Enforce Predict protocol minimums: 1 USDT bid, 1 share GTD ask, 0.01 share IOC/FOK ask."""
    check(
        type(side) is str and side in ("buy", "sell")
        and type(maker_amount) is int and maker_amount > 0
        and type(taker_amount) is int and taker_amount > 0
        and type(options) is PredictOrderOptions
    )
    if side == "buy":
        if maker_amount < _WEI:
            raise ValueError("Predict.fun bids must be at least 1 USDT")
        return
    min_shares = _WEI if options.time_in_force == "GTD" else _WEI // 100
    if maker_amount < min_shares:
        raise ValueError("Predict.fun asks must meet the venue minimum size")


# Orders

def predict_struct_hash(order: Mapping[str, Any]) -> bytes:
    check(isinstance(order, Mapping) and set(order) == _ORDER_KEYS)
    maker, builder = int(signing.address(order["maker"]), 16), order["builder"]
    numbers = {name: int(_uint_str(order[name])) for name in ("salt", "positionId", "makerAmount", "takerAmount")}
    check(maker != 0 and numbers["salt"] < 1 << 63 and all(numbers[name] > 0 for name in ("positionId", "makerAmount", "takerAmount")))
    check(type(order["side"]) is int and order["side"] in (0, 1) and _is_uint(order["expiration"]) and order["expiration"] > 0)
    check(type(builder) is str and _BYTES32_RE.fullmatch(builder))
    words = {**numbers, "maker": maker, "side": order["side"], "expiration": order["expiration"], "builder": int(builder, 16)}
    return keccak256(_ORDER_TYPEHASH + b"".join(signing._word(words[name]) for name, _ in _ORDER_FIELDS))


def predict_order_digest(order: Mapping[str, Any]) -> bytes:
    """Compute the hash that a wallet signs for the Predict `Exchange` on BNB Mainnet."""
    return keccak256(b"\x19\x01" + _DOMAIN_SEPARATOR + predict_struct_hash(order))


def order_expiration(own: int | None, options: PredictOrderOptions, now_s: int) -> int:
    if own is None:
        return now_s + (_MAX_LIFETIME_S - _CLOCK_MARGIN_S if options.time_in_force == "GTD" else _TAKING_LIFETIME_S)
    if not _MIN_LIFETIME_S <= own - now_s <= _MAX_LIFETIME_S:
        raise ValueError("Orders on PREDICT markets must expire between 2 minutes and 30 days from now")
    return own


def order_price(price: Fraction, options: PredictOrderOptions, market: PredictfunMarket) -> str:
    if options.time_in_force == "GTD" and (price * 10**market.decimal_precision).denominator != 1:
        raise ValueError(f"This Predict.fun market accepts at most {market.decimal_precision} decimals in the price")
    wei = price * _WEI
    check(wei.denominator == 1)
    return str(int(wei))


def order_terms(
    *, salt: int, maker: str, position_id: str, maker_amount: int, taker_amount: int, side: str, expiration: int,
    options: PredictOrderOptions,
) -> dict[str, Any]:
    return {
        "salt": str(salt), "maker": maker, "positionId": position_id, "makerAmount": str(maker_amount),
        "takerAmount": str(taker_amount), "side": 0 if side == "buy" else 1, "expiration": expiration,
        "builder": (options.builder or _NO_BUILDER).lower(),
    }


def order_body(terms: Mapping[str, Any], signed: Mapping[str, str], price: str, options: PredictOrderOptions) -> dict[str, Any]:
    """Build the unwrapped `POST /v2/orders` body. The venue refuses an option of another time in force, even `false`."""
    check(type(options) is PredictOrderOptions)
    builder = None if terms["builder"] == _NO_BUILDER else terms["builder"]
    body: dict[str, Any] = {
        "order": {**terms, "builder": builder, "signature": signed["signature"], "hash": signed["digest"]},
        "price": price, "timeInForce": options.time_in_force, "selfTradePrevention": options.self_trade_prevention,
    }
    if options.time_in_force == "GTD":
        body["isPostOnly"] = options.is_post_only
    else:
        body["slippageBps"] = 0
        body["isMinAmountOut"] = False
        if options.skip_reserved_balance_checks:
            body["reservedBalancePolicy"] = "SKIP_RESERVED_BALANCE_CHECKS"
    return body


def is_predict_order_id(value: str) -> bool:
    """Recognize an ID by its size: the venue says a Predict ID is too large for a JavaScript number."""
    return value.isascii() and value.isdigit() and len(value) <= 20 and MAX_SAFE_INTEGER < int(value) < 1 << 64


def read_predict_order(reply: dict[str, Any], refused: bool) -> dict[str, Any]:
    """Return the fields for `parse_ctf_submit_receipt`, which compares the hash with the signed order."""
    if _predictfun_refused(reply, refused):
        return _REJECTED_ORDER
    data = reply.get("data")
    check(type(data) is dict and reply.get("success") is True and not reply.get("error"))
    assert type(data) is dict
    order_id, order_hash = data.get("orderId"), data.get("orderHash")
    # The ID stays the venue's own string, because it does not fit in a JavaScript number.
    check(type(order_id) is str and 0 < int(_uint_str(order_id)) < 1 << 64)
    check(type(order_hash) is str and data.get("code") in (None, "OK"))
    return {"success": True, "orderId": order_id, "digest": order_hash}


def read_any_predictfun_cancel(reply: dict[str, Any], refused: bool, venue_order_id: str) -> bool | None:
    """Read a removal reply of either protocol. Predict adds `pending` to the lists that legacy sends."""
    has_pending = "pending" in reply and reply["pending"] is not None
    if has_pending:
        pending = reply["pending"]
        check(type(pending) is list and all(type(item) is str and _valid_id(item, 512) for item in pending))
        if venue_order_id in pending:
            raise ValueError("Predict.fun accepted the removal but has not confirmed it, so the order can still match")
    result = read_predictfun_cancel(reply, refused, venue_order_id)
    if result is None and has_pending:
        raise ValueError("Invalid venue data")
    return result


# Fees

def fee_estimate_path(position_id: str, side: str, price: str, shares: int, options: PredictOrderOptions) -> str:
    check(type(options) is PredictOrderOptions)
    query = {"positionId": position_id, "side": "BID" if side == "buy" else "ASK", "price": price, "shares": str(shares), "timeInForce": options.time_in_force}
    if options.time_in_force == "GTD":
        query["isPostOnly"] = "true" if options.is_post_only else "false"
    return "/v2/orders/fee-estimate?" + urlencode(query)


def read_fee_estimate(
    response: VenueResponse, side: str, price: str, shares: int, *, is_post_only: bool = False,
) -> PredictFeeEstimate:
    check(type(is_post_only) is bool)
    data = _data(response)
    amounts = [int(_uint_str(data.get(k))) for k in ("collateral", "makerFee", "takerFee", "maxFee", "requiredCollateral")]
    rates = [data.get(k) for k in ("makerFeeBps", "takerFeeBps")]
    check(all(_is_uint(rate) and rate <= 10_000 for rate in rates))
    collateral, maker_fee, taker_fee, max_fee, required = amounts
    check(collateral == int(price) * shares // _WEI)
    if side == "buy":
        check(required == collateral + max_fee and max_fee >= (maker_fee if is_post_only else taker_fee))
    else:
        check(required == max_fee == 0)
    return PredictFeeEstimate(*amounts, *rates)  # type: ignore[arg-type]


def check_collateral_limits(
    order: DirectOrder, fee: Fraction, lease: ActiveLease, state: WalState, fee_rates: Mapping[str, Fraction],
) -> None:
    """Refuse an order that is over the lease's limits once USDT fees count. Amounts are in USD.

    DirectSession checks the same limits without fees. `fee_rates` holds the highest fee of each known order as
    a share of its spend. Other buys, such as those from before a restart, count at the Exchange's own maximum.
    """
    if any(order_id == order.id and lease_id != lease.lease_id for lease_id, order_id in state.reservations):
        raise ValueError("This order belongs to another lease than the one the adapter was given")
    required = _collateral(order, lease.venue) + fee
    if lease.max_per_order_usd is not None and required > Fraction(str(lease.max_per_order_usd)):
        raise ValueError("Per-order cap exceeded by the order and its USDT fee")
    used = required + state.closed_notional_by_lease.get(lease.lease_id, Fraction(0))
    for key, record in (*state.reservations.items(), *state.closed.items()):
        if key[0] != lease.lease_id or key[1] == order.id or (held := record.order) is None:
            continue
        if key in state.reservations:
            amount = _collateral(held, record.venue)
            used += amount
        else:  # The closed notional above already holds these fills, so only their fee is missing.
            fills = state.seen_fills.get(key, {}).values()
            amount = sum((_collateral(held, record.venue, fill) for fill, _ in fills), Fraction(0))
        if held.side == "buy":
            used += amount * fee_rates.get(held.id, _MAX_FEE_RATE)
    if used > Fraction(str(lease.exposure_slice)):
        raise ValueError("Lease cap exceeded by the lease's orders and their USDT fees")


# Approvals. These return unsigned transactions. Nothing here sends one.

def _call(to: str, signature: str, *words: int) -> dict[str, Any]:
    data = keccak256(signature.encode())[:4] + b"".join(signing._word(word) for word in words)
    return {"chainId": PREDICT_CHAIN_ID, "to": to, "data": "0x" + data.hex(), "value": 0}


def predict_usdt_approval(operation: Literal["buy", "sell", "split", "merge", "convert", "redeem"]) -> dict[str, Any] | None:
    """Return the USDT approval that an operation needs on every `PREDICT` market, or None.

    The approval is for the maximum amount, as in the venue's own SDK, so one transaction is enough. Only
    `buy` (for the Exchange) and `split` (for the Gateway) need one.
    """
    check(type(operation) is str and operation in ("buy", "sell", "split", "merge", "convert", "redeem"))
    spender = {"buy": PREDICT_EXCHANGE, "split": PREDICT_GATEWAY}.get(operation)
    return None if spender is None else _call(PREDICT_USDT, "approve(address,uint256)", int(spender, 16), (1 << 256) - 1)


def legacy_ctf_migrator_approval(conditional_tokens: str) -> dict[str, Any]:
    """Return the approval that opts a wallet in to moving its legacy positions to the `PREDICT` protocol.

    This is optional and must be your own decision. It lets the venue's migrator move every position that
    the wallet holds on `conditional_tokens`, the legacy contract that holds the position. Without it you
    keep the legacy position and redeem it on the legacy contracts after the market resolves.
    """
    to = signing.address(conditional_tokens)
    check(int(to, 16) != 0)
    return _call(to, "setApprovalForAll(address,bool)", int(LEGACY_CTF_MIGRATOR, 16), 1)
