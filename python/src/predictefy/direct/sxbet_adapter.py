"""Direct SX Bet V3 EIP-712 order signing and wire adapter (#118 Wave 3)."""
from __future__ import annotations

import hashlib
import importlib
import math
import re
from collections import OrderedDict
from collections.abc import Callable, Mapping
from decimal import Decimal
from fractions import Fraction
from typing import Any, Literal

from ..native_signer import ABI_VERSION, RECORD_LEN, _SECP256K1_N, _wipe, keccak256
from . import _polymarket_signing as signing
from ._adapter import CachedSigner, check, protected, receipt, required_id, wire
from .market_spec import MAX_SAFE_INTEGER, MarketExecutionSpecPayload, _is_uint
from .session import OrderResult, VenueRequest, VenueResponse
from .wal import DirectOrder, Fill, _valid_id

SXBET_V3_CHAIN_ID = 4162
SXBET_V3_DOMAIN_NAME, SXBET_V3_DOMAIN_VERSION = "OBv3 Escrow", "1"
SXBET_V3_ESCROW = "0x890482680C3a0116aBB003B17e7D694D13a6c1eB"
SXBET_V3_BASE_TOKEN = "0x6629Ce1Cf35Cc1329ebB4F63202F3f197b3F050B"
SXBET_V3_ENDPOINT = "/orders-v3"
SXBET_V3_DECIMALS, SXBET_V3_USDC_SCALE = 6, 10**6
SXBET_V3_ODDS_DECIMALS, SXBET_V3_ODDS_SCALE = 20, 10**20
SXBET_V3_MAX_EXPIRY_SECONDS = 2 * 365 * 24 * 60 * 60

_MAX_U64, _MAX_PENDING = (1 << 64) - 1, 4096
_N = int.from_bytes(_SECP256K1_N, "big")
_BYTES32_RE = re.compile(r"\A0x[0-9a-fA-F]{64}\Z")
_KEY_HEX_RE = re.compile(r"\A(?:0x)?[0-9a-fA-F]{64}\Z")
_SIG65_RE = re.compile(r"\A0x[0-9a-fA-F]{130}\Z")
_DECIMAL_RE = re.compile(r"\A[0-9]+(?:\.[0-9]+)?\Z")
_UINT_STR_RE = re.compile(r"\A[0-9]{1,78}\Z")
_COMMAND_ID_RE = re.compile(r"\A[A-Za-z0-9_-]{1,128}\Z")
_SCI_RE = re.compile(r"\A([0-9]+)(?:\.([0-9]+))?[eE]([+-]?[0-9]+)\Z")
_OUTCOME_ID_RE = re.compile(r"\A(0x[0-9a-fA-F]{64})#([01])\Z")

_TIF_VALUES = frozenset(("GTC", "IOC", "FOK"))
_ROW_FAIL, _ROW_CANCEL = frozenset(("FAILED", "REJECTED")), frozenset(("CANCELLED", "CANCELED"))
# SX Bet documents only SUBMITTED and FAILED: https://docs.sx.bet/api-reference/post-orders-v3
_ROW_ALL = _ROW_FAIL | _ROW_CANCEL | frozenset(("SUBMITTED", "SUCCESS", "ACCEPTED", "PENDING", "RESTED", "FILLED"))
_OUTCOME_FILLED = frozenset(("FULLY_FILLED", "PARTIAL_FILL_DONE"))
_OUTCOME_FILL_REQ = _OUTCOME_FILLED | frozenset(("PARTIAL_FILL_RESTED",))
# TIMEOUT means SX Bet timed out waiting for the matching outcome; it stays excluded so
# parse_order fails closed and DirectSession keeps the WAL intent pending for reconciliation.
_OUTCOME_ALL = _OUTCOME_FILL_REQ | _ROW_CANCEL | frozenset(("RESTED", "PENDING", "OPEN", "ACTIVE"))
_PENDING_CANCEL_REASONS = frozenset(("CANCEL_PENDING", "CANCEL_AFTER_MATCH"))
_ERROR_KEYS, _FILL_PRICE_KEYS = ("error", "errors", "reason", "message"), ("avgPrice", "avgExecutionPrice", "fillPrice")
_CANCEL_BUCKETS = ("cancelled", "notCancelled", "unconfirmed")
_DEFAULT_LADDER_STEP = 125  # The venue's odds step of 0.125%, as in the TypeScript SDK.

_DOMAIN_TYPE = keccak256(b"EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)")
_ORDER_TYPE = keccak256(
    b"Order(bytes32 marketHash,address baseToken,uint256 totalBetSize,uint256 percentageOdds,"
    b"uint256 salt,uint256 expiry,address maker,bool isMakerBettingOutcomeOne)"
)
_DOMAIN_PREFIX = _DOMAIN_TYPE + keccak256(b"OBv3 Escrow") + keccak256(b"1")


def _bytes32(value: Any) -> str:
    check(type(value) is str and bool(_BYTES32_RE.fullmatch(value)))
    assert type(value) is str
    return value


def _plain_num_str(value: int | float) -> str:
    """Format an exact int or finite float without consulting caller Decimal context."""
    if type(value) is int:
        check(value >= 0)
        return str(value)
    check(type(value) is float and math.isfinite(value) and value >= 0.0)
    text = repr(value)
    if _DECIMAL_RE.fullmatch(text):
        return text
    match = _SCI_RE.fullmatch(text)
    check(match is not None)
    assert match is not None
    whole, frac, exp_s = match.group(1), match.group(2) or "", int(match.group(3))
    check(-324 <= exp_s <= 308)
    digits, point = whole + frac, len(whole) + exp_s
    if point <= 0:
        return "0." + ("0" * (-point)) + digits
    return digits + ("0" * (point - len(digits))) if point >= len(digits) else f"{digits[:point]}.{digits[point:]}"


def _parse_scaled_uint(value: Any, decimals: int) -> int:
    """Parse a non-negative plain decimal into integer fixed-point units (no Decimal division)."""
    if type(value) is int:
        check(0 <= value <= MAX_SAFE_INTEGER)
        return value * (10**decimals)
    if type(value) is Decimal:
        check(value.is_finite() and 0 <= value <= MAX_SAFE_INTEGER)
        if value == 0:
            return 0
        check(value.adjusted() >= -decimals and len(value.as_tuple().digits) <= 512)
        value = format(value, "f")
    check(type(value) is str and len(value) <= 512 and bool(_DECIMAL_RE.fullmatch(value)))
    whole, _, frac = value.partition(".")
    frac = frac.rstrip("0")
    check(len(frac) <= decimals)
    return int(whole) * (10**decimals) + (int(frac.ljust(decimals, "0")) if frac else 0)


def _parse_base_units(value: Any) -> int:
    if type(value) is int:
        check(0 <= value < 1 << 256)
        return value
    check(type(value) is str and bool(_UINT_STR_RE.fullmatch(value)))
    parsed = int(value)
    check(0 <= parsed < 1 << 256)
    return parsed


def _sxbet_digest(message: dict[str, Any], chain_id: int, contract: str) -> bytes:
    domain = keccak256(_DOMAIN_PREFIX + signing._word(chain_id) + signing._word(int(contract, 16)))
    fields = (
        bytes.fromhex(message["marketHash"][2:]) + signing._word(int(message["baseToken"], 16))
        + signing._word(int(message["totalBetSize"])) + signing._word(int(message["percentageOdds"]))
        + bytes.fromhex(message["salt"][2:]) + signing._word(message["expiry"])
        + signing._word(int(message["maker"], 16)) + signing._word(1 if message["isMakerBettingOutcomeOne"] else 0)
    )
    return keccak256(b"\x19\x01" + domain + keccak256(_ORDER_TYPE + fields))


def _derive_keypair(key: bytearray, expected_address: str | None) -> tuple[str, signing.Point]:
    scalar = int.from_bytes(key, "big")
    check(0 < scalar < _N)
    x, y = signing._multiply(scalar)
    derived = signing.address("0x" + keccak256(signing._word(x) + signing._word(y))[-20:].hex())
    if expected_address is not None:
        checked = signing.address(expected_address)
        check(checked.lower() == derived.lower())
        return checked, (x, y)
    return derived, (x, y)


def _no_errors(container: Mapping[str, Any], keys: tuple[str, ...] = _ERROR_KEYS) -> None:
    for bad_key in keys:
        check(container.get(bad_key) in (None, "", [], {}))


def _envelope(response: VenueResponse, *, allow_failure: bool = False) -> tuple[str, dict[str, Any]]:
    data = receipt(response)
    _no_errors(data)
    status = data.get("status")
    check(type(status) is str and status in (("success", "failure") if allow_failure else ("success",)))
    inner = data.get("data")
    check(type(inner) is dict)
    assert type(status) is str and type(inner) is dict
    _no_errors(inner)
    return status, inner


def _extract_price(
    containers: tuple[tuple[Mapping[str, Any], bool], ...], *, allow_plain_price: bool, side: str | None,
) -> Fraction:
    prices: list[Fraction] = []
    for c, allow_odds in containers:
        # The venue documents blendedOdds: the odds that this order paid for its own side. averageOdds is
        # the older name, and a reply that uses both names is unclear.
        check(not allow_odds or "blendedOdds" not in c or "averageOdds" not in c)
        for key in ("blendedOdds", "averageOdds", "percentageOdds"):
            if allow_odds and c.get(key) not in (None, ""):
                check(side in ("buy", "sell"))
                odds = _parse_base_units(c[key])
                check(0 < odds < SXBET_V3_ODDS_SCALE)
                prices.append(Fraction(SXBET_V3_ODDS_SCALE - odds if side == "sell" else odds, SXBET_V3_ODDS_SCALE))
        for key in _FILL_PRICE_KEYS:
            if c.get(key) not in (None, ""):
                check(side != "sell")  # A decimal price does not say which outcome it is for.
                scaled = _parse_scaled_uint(c[key], SXBET_V3_ODDS_DECIMALS)
                check(0 < scaled <= SXBET_V3_ODDS_SCALE)
                prices.append(Fraction(scaled, SXBET_V3_ODDS_SCALE))
    if allow_plain_price and not prices and containers[0][0].get("price") not in (None, ""):
        check(side != "sell")
        scaled = _parse_scaled_uint(containers[0][0]["price"], SXBET_V3_ODDS_DECIMALS)
        check(0 < scaled <= SXBET_V3_ODDS_SCALE)
        prices.append(Fraction(scaled, SXBET_V3_ODDS_SCALE))
    check(bool(prices) and all(p == prices[0] for p in prices[1:]))
    return prices[0]


def _validate_command_id(raw: Any, api_key: str) -> None:
    check(type(raw) is str and bool(_COMMAND_ID_RE.fullmatch(raw)) and (not api_key or api_key not in raw))


def _ladder_step(raw: object) -> int:
    """Read an odds step from 1 to 1000 with the same rules as `directSxbetLadderStep` in the TypeScript SDK."""
    step = 0
    if type(raw) is int:
        step = raw
    elif type(raw) is float and raw.is_integer():
        step = int(raw)
    elif type(raw) is str and re.fullmatch(r"[0-9]+", raw):
        digits = raw.lstrip("0")
        check(len(digits) <= 4)  # Longer than 1000, and Python refuses to parse very long numbers.
        step = int(digits or "0")
    check(1 <= step <= 1000)
    return step


class SxbetDirectAdapter(CachedSigner):
    """Sign SX Bet V3 EIP-712 orders locally. Call close() to wipe key buffers."""

    venue = "sxbet"
    needs_order_ids = True  # DirectSession passes its own IDs, so a fill always meets its own order's limits.
    __slots__ = (
        "_address", "_public", "_key", "_api_key", "_chain_id", "_verifying_contract",
        "_base_token", "_time_in_force", "_expiry_seconds", "_pending_orders", "_pending_cancels",
    )

    def __init__(
        self, *, private_key_hex: str, api_key: str, address: str | None = None,
        chain_id: int = SXBET_V3_CHAIN_ID, verifying_contract: str = SXBET_V3_ESCROW,
        base_token: str = SXBET_V3_BASE_TOKEN, time_in_force: Literal["GTC", "IOC", "FOK"] = "GTC",
        expiry_seconds: int = 3600, origin: str = "https://api.sx.bet",
        native_signer: Any = None, now_ms: Callable[[], int] | None = None,
    ) -> None:
        super().__init__(origin, now_ms)
        self._key, self._api_key, self._address = bytearray(), bytearray(), ""
        self._public: signing.Point | None = None
        self._chain_id, self._expiry_seconds, self._time_in_force = SXBET_V3_CHAIN_ID, 3600, "GTC"
        self._verifying_contract, self._base_token = SXBET_V3_ESCROW, SXBET_V3_BASE_TOKEN
        self._pending_orders: OrderedDict[str, DirectOrder] = OrderedDict()
        self._pending_cancels: OrderedDict[str, str] = OrderedDict()
        self._init(private_key_hex, api_key, address, chain_id, verifying_contract, base_token,
                   time_in_force, expiry_seconds, native_signer)

    @protected("Invalid SX Bet credentials")
    def _init(
        self, private_key_hex: str, api_key: str, address: str | None, chain_id: int,
        verifying_contract: str, base_token: str, time_in_force: str, expiry_seconds: int, native_signer: Any,
    ) -> None:
        try:
            check(type(private_key_hex) is str and bool(_KEY_HEX_RE.fullmatch(private_key_hex)))
            self._key = bytearray.fromhex(private_key_hex[-64:])
            check(
                type(api_key) is str
                and _valid_id(api_key, 512)
                and all(0x21 <= ord(c) <= 0x7E for c in api_key)
            )
            self._api_key = bytearray(api_key.encode("utf-8"))
            self._address, self._public = _derive_keypair(self._key, address)
            check(type(chain_id) is int and 0 < chain_id <= _MAX_U64)
            self._chain_id, self._time_in_force, self._expiry_seconds = chain_id, time_in_force, expiry_seconds
            self._verifying_contract, self._base_token = signing.address(verifying_contract), signing.address(base_token)
            check(int(self._verifying_contract, 16) != 0 and int(self._base_token, 16) != 0)
            check(type(time_in_force) is str and time_in_force in _TIF_VALUES)
            check(type(expiry_seconds) is int and 1 <= expiry_seconds <= SXBET_V3_MAX_EXPIRY_SECONDS)
            self._load_native(native_signer, "0x" + private_key_hex[-64:].lower())
            if self._native is not None:
                _wipe(self._key)
        except Exception:
            self.close()
            raise

    def _load_native(self, signer: Any, key_hex: str) -> None:
        if signer is None:
            try:
                module = importlib.import_module("predictefy_exec_core")
            except (ImportError, OSError):
                return
            abi, rlen = getattr(module, "ABI_VERSION", None), getattr(module, "RECORD_LEN", None)
            if type(abi) is not int or abi != ABI_VERSION or type(rlen) is not int or rlen != RECORD_LEN:
                return
            signer = getattr(module, "SxbetSigner", False)
        if signer is not False:
            self._owned = callable(signer)
            self._native = signer(key_hex) if self._owned else signer
            check(self._native is not None and callable(getattr(self._native, "sign_order", None)))

    @protected("SX Bet order signing failed")
    def _signature(self, message: dict[str, Any]) -> str:
        self._ready()
        signer, public = self._native, self._public
        check(public is not None and (signer is not None or bool(self._key)))
        assert public is not None
        hashed = _sxbet_digest(message, self._chain_id, self._verifying_contract)
        if signer is None:
            sig = signing.sign(self._key, hashed)
            check(not self._closed)
            return "0x" + sig.hex()
        domain = {"name": SXBET_V3_DOMAIN_NAME, "version": SXBET_V3_DOMAIN_VERSION,
                  "chainId": self._chain_id, "verifyingContract": self._verifying_contract}
        output = signer.sign_order(message, domain)
        check(not self._closed and isinstance(output, Mapping) and set(output.keys()) == {"digest", "signature"})
        raw_digest, raw_sig = _bytes32(output["digest"]), output["signature"]
        check(type(raw_sig) is str and bool(_SIG65_RE.fullmatch(raw_sig)) and raw_digest.lower() == "0x" + hashed.hex())
        return "0x" + signing.verified_signature(hashed + bytes.fromhex(raw_sig[2:]), hashed, public).hex()

    @protected("SX Bet request signing failed")
    def _headers(self) -> dict[str, str]:
        self._ready()
        check(bool(self._api_key))
        api_key = self._api_key.decode("utf-8")
        check(not self._closed)
        return {"Content-Type": "application/json", "x-sx-api-key": api_key}

    def sign_order(self, order: DirectOrder, spec: MarketExecutionSpecPayload, salt: int) -> VenueRequest:
        self._ready()
        check(type(order) is DirectOrder and type(spec) is MarketExecutionSpecPayload)
        check(all(_valid_id(v, 512) for v in (order.id, order.market_id, order.outcome_id)))
        check(order.side in ("buy", "sell") and _is_uint(salt) and type(spec.version) is int and spec.version == 1 and spec.venue == self.venue)
        check(type(order.price) in (int, float) and math.isfinite(order.price) and 0 < order.price < 1)
        check(type(order.size) in (int, float) and math.isfinite(order.size) and 0 < order.size <= MAX_SAFE_INTEGER)
        check((spec.extra is None or isinstance(spec.extra, Mapping)) and spec.market_id == order.market_id and spec.outcome_id == order.outcome_id)
        match = _OUTCOME_ID_RE.fullmatch(order.outcome_id)
        check(_bytes32(order.market_id) and match is not None and match.group(1).lower() == order.market_id.lower())
        assert match is not None
        index = int(match.group(2))
        if spec.exchange_contract is not None:
            check(signing.address(spec.exchange_contract).lower() == self._verifying_contract.lower())
        if spec.extra:
            if (mh := spec.extra.get("marketHash")) is not None:
                check(_bytes32(mh).lower() == order.market_id.lower())
            if (bt := spec.extra.get("baseToken")) is not None:
                check(type(bt) is str and signing.address(bt).lower() == self._base_token.lower())
        check(_is_uint(spec.fee_rate_bps) and spec.fee_rate_bps <= 10000 and type(spec.neg_risk) is bool and _is_uint(spec.taker_delay_ms))
        tick_odds, req_odds = _parse_scaled_uint(spec.tick_size, SXBET_V3_ODDS_DECIMALS), _parse_scaled_uint(_plain_num_str(order.price), SXBET_V3_ODDS_DECIMALS)
        check(0 < tick_odds < SXBET_V3_ODDS_SCALE and 0 < req_odds < SXBET_V3_ODDS_SCALE and req_odds % tick_odds == 0)
        maker_odds = req_odds if order.side == "buy" else SXBET_V3_ODDS_SCALE - req_odds
        check(0 < maker_odds < SXBET_V3_ODDS_SCALE)
        step = _ladder_step((spec.extra or {}).get("oddsLadderStepSize", _DEFAULT_LADDER_STEP))
        # Only an order that can rest on the book must sit on the odds ladder.
        check(self._time_in_force != "GTC" or maker_odds % (step * 10**15) == 0)
        min_units, total_bet_size = _parse_scaled_uint(spec.min_order_size, SXBET_V3_DECIMALS), _parse_scaled_uint(_plain_num_str(order.size), SXBET_V3_DECIMALS)
        check(min_units > 0 and total_bet_size >= min_units)
        if spec.extra and "orderSizeMinimumBaseUnits" in spec.extra:
            check(total_bet_size >= _parse_base_units(spec.extra["orderSizeMinimumBaseUnits"]))
        now = self._timestamp()
        expiry = (now // 1000) + self._expiry_seconds
        check(0 < expiry <= _MAX_U64 and expiry * 1000 > now + spec.taker_delay_ms + 2000)
        message: dict[str, Any] = {
            "marketHash": order.market_id, "baseToken": self._base_token, "totalBetSize": str(total_bet_size),
            "percentageOdds": str(maker_odds), "salt": f"0x{salt:064x}", "expiry": expiry,
            "maker": self._address, "isMakerBettingOutcomeOne": (index == 0) if order.side == "buy" else (index != 0),
        }
        signature = self._signature(message)
        # Python 3.10 and 3.11 refuse a backslash inside f-string braces, so hash first.
        digest = hashlib.sha256(b"predictefy:sxbet:v3\0" + order.id.encode("utf-8")).hexdigest()
        cid = f"predictefy_{digest[:48]}"
        body = wire({"orders": [{**message, "timeInForce": self._time_in_force, "orderSignature": signature, "clientOrderId": cid}], "waitForOutcome": True})
        headers = self._headers()
        check(not self._closed)
        self._pending_orders[cid] = order
        if len(self._pending_orders) > _MAX_PENDING:
            self._pending_orders.popitem(last=False)
        return VenueRequest("POST", SXBET_V3_ENDPOINT, headers, body)

    def _release_unsent_order(self, order: DirectOrder, salt: int) -> bool:
        if type(order) is not DirectOrder or not _valid_id(order.id, 512) or not _is_uint(salt):
            return False
        digest = hashlib.sha256(b"predictefy:sxbet:v3\0" + order.id.encode("utf-8")).hexdigest()
        cid = f"predictefy_{digest[:48]}"
        if self._pending_orders.get(cid) != order:
            return False
        del self._pending_orders[cid]
        return True

    def sign_cancel(self, venue_order_id: str) -> VenueRequest:
        self._ready()
        _bytes32(venue_order_id)
        headers = self._headers()
        check(not self._closed)
        self._pending_cancels[venue_order_id.lower()] = venue_order_id
        if len(self._pending_cancels) > _MAX_PENDING:
            self._pending_cancels.popitem(last=False)
        return VenueRequest("DELETE", SXBET_V3_ENDPOINT, headers, wire({"orders": [{"orderId": venue_order_id}]}))

    def _resolve_client_order_id(
        self, row: Mapping[str, Any], own_id: str | None,
    ) -> tuple[str | None, DirectOrder | None]:
        client_id = row.get("clientOrderId")
        if own_id is not None:
            own_cid = next((cid for cid, order in self._pending_orders.items() if order.id == own_id), None)
            check(own_cid is not None and client_id in (None, own_cid))
            client_id = own_cid
        if client_id is None:
            return None, None
        check(type(client_id) is str and _valid_id(client_id, 128))
        if self._pending_orders:
            check(client_id in self._pending_orders)
        return client_id, self._pending_orders.get(client_id)

    def parse_order(
        self, response: VenueResponse, expected_order_id: str | None = None, expected_client_order_id: str | None = None,
    ) -> OrderResult:
        top_status, inner = _envelope(response, allow_failure=True)
        rows = inner.get("orders")
        check(type(rows) is list and len(rows) == 1 and type(rows[0]) is dict)
        assert type(rows) is list
        row = rows[0]
        row_status, outcome = row.get("status"), row.get("outcome")
        check((row_status is None or (type(row_status) is str and row_status in _ROW_ALL)) and (outcome is None or type(outcome) is dict))
        outcome_state = outcome.get("state") if outcome is not None else None
        check(outcome_state is None or (type(outcome_state) is str and outcome_state in _OUTCOME_ALL | _ROW_FAIL))
        client_id, order = self._resolve_client_order_id(row, expected_client_order_id)
        if top_status == "failure" or row_status in _ROW_FAIL:
            check((row_status is None or row_status in _ROW_FAIL) and (outcome_state is None or outcome_state in _ROW_FAIL | _ROW_CANCEL))
            # The venue sends its commandId and the signed order's hash with a failed order too. An ID in
            # any other form can belong to a live order. DUPLICATE means that the first one was submitted.
            if top_status == "success" and row.get("commandId") not in (None, ""):
                _bytes32(row.get("orderId"))
            else:
                check(row.get("orderId") in (None, ""))
            check(type(row.get("failureReason", "")) is str and row.get("failureReason") != "DUPLICATE")
            check(row.get("fills") in (None, []))
            check(outcome is None or (outcome.get("fillAmount") in (None, "", "0", 0) and outcome.get("fills") in (None, [])))
            if client_id is not None:
                self._pending_orders.pop(client_id, None)
            return OrderResult(False)
        _no_errors(row)
        if outcome is not None:
            _no_errors(outcome)
        check(outcome_state is None or outcome_state in _OUTCOME_ALL)
        if outcome_state is not None:
            check(row_status not in _ROW_CANCEL or outcome_state in _ROW_CANCEL)
            check(row_status != "RESTED" or outcome_state in ("RESTED", "PARTIAL_FILL_RESTED"))
            check(row_status != "FILLED" or outcome_state in _OUTCOME_FILLED)
        order_id = _bytes32(row.get("orderId"))
        check(row.get("id") is None or (type(row["id"]) is str and row["id"].lower() == order_id.lower()))
        check(expected_order_id is None or order_id.lower() == _bytes32(expected_order_id).lower())
        fills = self._parse_fills(order_id, row, row_status, outcome, outcome_state, order)
        if client_id is not None:
            self._pending_orders.pop(client_id, None)
        return OrderResult(bool(fills) if (outcome_state in _ROW_CANCEL or row_status in _ROW_CANCEL) else True, order_id, fills)

    def _parse_fills(
        self, order_id: str, row: Mapping[str, Any], row_status: str | None,
        outcome: Mapping[str, Any] | None, outcome_state: str | None, order: DirectOrder | None,
    ) -> tuple[Fill, ...]:
        side = order.side if order is not None else None
        raw_amount = outcome.get("fillAmount") if outcome is not None else None
        fill_units = 0 if raw_amount in (None, "") else _parse_base_units(raw_amount)
        has_row_fills, has_out_fills = row.get("fills") is not None, outcome is not None and outcome.get("fills") is not None
        check(not (has_row_fills and has_out_fills))
        raw_fills = outcome["fills"] if (outcome is not None and has_out_fills) else (row["fills"] if has_row_fills else None)
        fills: list[Fill] = []
        prices: list[Fraction] = []
        seen_fids: set[str] = set()
        if raw_fills is not None:
            check(type(raw_fills) is list)
            total_units = 0
            for idx, entry in enumerate(raw_fills):
                check(type(entry) is dict)
                _no_errors(entry)
                raw_fill_id = entry.get("fillId")
                raw_alt_id = entry.get("id")
                fill_id = None if raw_fill_id is None else required_id(raw_fill_id)
                alt_id = None if raw_alt_id is None else required_id(raw_alt_id)
                check(fill_id is None or alt_id is None or fill_id == alt_id)
                fid = fill_id if fill_id is not None else (alt_id if alt_id is not None else f"{order_id}:{idx}")
                check(fid not in seen_fids)
                seen_fids.add(fid)
                qty = _parse_base_units(entry["fillAmount"]) if entry.get("fillAmount") not in (None, "") else _parse_scaled_uint(
                    entry.get("size") if entry.get("size") is not None else entry.get("quantity"), SXBET_V3_DECIMALS,
                )
                check(qty > 0)
                total_units += qty
                prices.append(_extract_price(((entry, True),), allow_plain_price=True, side=side))
                fills.append(Fill(fid, float(Fraction(qty, SXBET_V3_USDC_SCALE)), float(prices[-1])))
            check(raw_amount in (None, "") or total_units == fill_units)
            fill_units = total_units
        elif fill_units > 0:
            assert outcome is not None
            prices.append(_extract_price(((outcome, True), (row, False)), allow_plain_price=False, side=side))
            fill_id = _bytes32(outcome["fillHash"]) if "fillHash" in outcome else order_id
            fills.append(Fill(fill_id, float(Fraction(fill_units, SXBET_V3_USDC_SCALE)), float(prices[-1])))
        if order is not None:
            limit, size = Fraction(str(order.price)), _parse_scaled_uint(_plain_num_str(order.size), SXBET_V3_DECIMALS)
            check(all(price <= limit if side == "buy" else price >= limit for price in prices))
            check(fill_units == size if outcome_state == "FULLY_FILLED" else fill_units <= size)
            check(fill_units < size or outcome_state not in ("PARTIAL_FILL_DONE", "PARTIAL_FILL_RESTED"))
        is_pure_rested = outcome_state == "RESTED" or (row_status == "RESTED" and outcome_state is None)
        check(not is_pure_rested or (not fills and fill_units == 0))
        check(bool(fills) or not (outcome_state in _OUTCOME_FILL_REQ or row_status == "FILLED"))
        return tuple(fills)

    def parse_cancel(self, response: VenueResponse, expected_order_id: str | None = None) -> bool:
        _, inner = _envelope(response)
        seen: dict[str, tuple[str, Mapping[str, Any]]] = {}
        for bucket in _CANCEL_BUCKETS:
            check(type(inner.get(bucket)) is list)
            for item in inner[bucket]:
                check(type(item) is dict)
                key = _bytes32(item.get("orderId")).lower()
                check(key not in seen)
                seen[key] = (bucket, item)
        target = _bytes32(expected_order_id).lower() if expected_order_id is not None else next(iter(seen), "")
        check(len(seen) == 1 and target in seen and (expected_order_id is not None or not self._pending_cancels or target in self._pending_cancels))
        bucket, item = seen[target]
        api_key = self._api_key.decode("utf-8") if self._api_key else ""
        check(bucket != "unconfirmed")
        if bucket == "cancelled":
            _no_errors(item)
            _validate_command_id(item.get("commandId"), api_key)
            self._pending_cancels.pop(target, None)
            return True
        _no_errors(item, ("error", "errors", "message"))
        reason = item.get("reason")
        check((reason is None or type(reason) is str) and reason not in _PENDING_CANCEL_REASONS)
        if item.get("commandId") is not None:
            _validate_command_id(item["commandId"], api_key)
        self._pending_cancels.pop(target, None)
        return False

    def close(self) -> None:
        if not self._closed:
            _wipe(self._key)
            _wipe(self._api_key)
            self._public = None
            self._pending_orders.clear()
            self._pending_cancels.clear()
            self._release()
