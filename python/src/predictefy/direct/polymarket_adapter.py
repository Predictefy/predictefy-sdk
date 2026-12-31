"""Direct Polymarket CLOB V2 orders and L2 authentication."""
from __future__ import annotations

import base64
import hmac
import json
import re
from collections.abc import Callable
from fractions import Fraction
from typing import Any, Literal

from ..errors import PolymarketMaxPusdApprovalRequiredError
from ..native_signer import (
    _DOMAIN,
    _EXCHANGES,
    _wipe,
    encode_packed_order_record,
    polymarket_deposit_wallet_inner_digest,
    polymarket_deposit_wallet_signature_suffix,
    polymarket_order_to_packed_record_input,
)
from . import _polymarket_signing as signing
from ._adapter import (
    CachedSigner,
    _invalid_number,
    _unique,
    check,
    check_min_order_size,
    price_units,
    protected,
    quantity,
    receipt,
    required_id,
    wire,
)
from .market_spec import MAX_SAFE_INTEGER, MarketExecutionSpecPayload, _is_uint
from .session import OrderResult, VenueRequest, VenueResponse
from .wal import DirectOrder, Fill, _valid_id

_ZERO_HASH = "0x" + "00" * 32
_CONTRACTS = {domain: contract for contract, domain in _EXCHANGES.items()}

# Max-pUSD approval detection. Based on packages/venues/src/polymarket-funding.ts, which explains
# each pattern. This copy is stricter, because a match here also releases the order's reservation.
_UINT256_MAX = 2**256 - 1
_APPROVAL_CODES = frozenset((
    "max_pusd_approval", "max-pusd-approval", "max_pusd_allowance", "max-pusd-allowance",
    "max_pusd_approval_required", "max-pusd-approval-required",
    "polymarket_max_pusd_approval_required", "unlimited_pusd_approval", "infinite_pusd_approval",
))
_MAX_AMOUNTS = frozenset(("max-pusd", "max_pusd", "maxpusd"))
# These name no token, so they count only when the payload itself names pUSD.
_TOKENLESS_CODES = frozenset(("max_allowance_required", "max_approval_required", "max_uint256_approval"))
_TOKENLESS_AMOUNTS = frozenset((
    "max", "unlimited", "infinite", "infinity", "maxuint256", "max_uint256", "uint256.max",
    "uint256_max", str(_UINT256_MAX), hex(_UINT256_MAX),
))
_PUSD_NAMES = frozenset(("pusd", PolymarketMaxPusdApprovalRequiredError.token_address.lower()))
_TOKEN_KEYS = frozenset((
    "token", "tokensymbol", "tokenname", "tokenaddress", "asset", "assetsymbol", "assetaddress", "symbol",
    "currency", "collateral", "collateraltoken", "collateralsymbol", "collateraladdress",
))
_CODE_FIELDS = ("code", "errorCode", "error_code", "requirement")
_APPROVAL_FIELDS = (
    "approvalRequirement", "approval_requirement", "allowanceMode", "allowance_mode",
    "approvalMode", "approval_mode", "requiredAllowance", "required_allowance",
)
_TEXT_FIELDS = ("errorMsg", "error_msg", "error_message", "error", "message", "detail", "reason")
_MAX_TEXT = 4096  # Longer text is not a clear refusal, and the bound keeps the patterns cheap.
# Hex counts only as all 64 "f" digits or a visible abbreviation ("0xffff...ffff"), because a plain
# "0xffffffff" is a finite 32-bit amount. _SENTENCE takes the last dot of a closing "...", so two dots
# at the end of a sentence are that same abbreviation. "unbounded" follows the "max" rules below.
_UNLIMITED = re.compile(
    r"\b(?:unlimited|infinite|max ?uint(?:256)?|uint256 ?max)\b|type\(uint256\)\.max"
    r"|uint256\.max|\b2 ?(?:\^|\*\*) ?256\b|\b0x(?:f{64}|f{4,}(?:\.\.\.|\u2026)f*)(?!\w)|\b0xf{4,}\.\.\Z"
    r"|\b115792089237316195423570985008687907853269984665640564039457584007913129639935\b", re.ASCII)
# "max" or "maximum" never counts alone, because venues also use it for caps ("Maximum pUSD
# allowance exceeded"). One clause must demand the maximum approval in one of these closed forms.
# No other word may stand between "max" and the approval, so a new adjective never matches.
_MAX_DEMANDS = (
    # "max pUSD approval is required"
    re.compile(
        r"\bmax(?:imum)?(?: ?p ?usd)?(?: token| wallet)? (?:approvals?|allowance)(?: (?:for|of"
        r"|on) p ?usd)?(?: (?:is|are|still|now))* (?:required|needed|necessary|missing)\b", re.ASCII),
    # "max pUSD approval must be granted"
    re.compile(
        r"\bmax(?:imum)?(?: ?p ?usd)?(?: token| wallet)? approvals?(?: (?:for|of"
        r"|on) p ?usd)? must be (?:set|granted|given|approved)\b", re.ASCII),
    # "trading is disabled until max pUSD approval is set"
    re.compile(
        r"\b(?:until|unless|before)(?: (?:an?|the|your))* max(?:imum)?(?: ?p ?usd)?(?: token"
        r"| wallet)? approvals?(?: is)? (?:set|granted|given|approved)\b", re.ASCII),
    # "requires max allowance on pUSD", "cannot trade without max pUSD approval"
    re.compile(
        r"\b(?:requires?|needs?|without)(?: (?:an?|the|your"
        r"|explicit))* max(?:imum)?(?: ?p ?usd)?(?: token| wallet)? (?:approvals?|allowance)\b", re.ASCII),
    # "grant the maximum pUSD approval"
    re.compile(
        r"\b(?:set|grant|give|provide)(?: (?:an?|the|your"
        r"|explicit))* max(?:imum)?(?: ?p ?usd)?(?: token| wallet)? approvals?\b", re.ASCII),
    # "approve max pUSD"
    re.compile(
        r"\bapprove(?: the)? max(?:imum)? ?p ?usd(?= ?(?:$|[^\w ]| (?:before|to|or|and|so|first"
        r"|until)\b))", re.ASCII),
    # "pUSD approval must be set to the maximum"
    re.compile(
        r"\b(?:approvals?|allowance)(?: \w+){0,4} (?:must|should|(?:needs?|has|have) to) be (?:(?:set"
        r"|raised|increased) to )?(?:the )?max(?:imum)?(?: ?p ?usd)?(?: (?:amount|value|approval"
        r"|allowance))?(?= ?(?:$|[^\w ]| (?:before|to|or|and|so|first|until)\b))", re.ASCII),
    # "set pUSD allowance to the maximum"
    re.compile(
        r"\b(?:set|raise|increase|approve|grant)(?: \w+){0,4} (?:approvals?"
        r"|allowance) to (?:the )?max(?:imum)?(?: ?p ?usd)?(?: (?:amount|value|approval"
        r"|allowance))?(?= ?(?:$|[^\w ]| (?:before|to|or|and|so|first|until)\b))", re.ASCII),
)
# A clause that compares or limits an amount is a cap message, whatever words surround "maximum".
# "limit order" is an order type, not a cap.
_CAP = re.compile(
    r"\b(?:exceed\w*|above|over|past|beyond|below|under|within|than|reach(?:ed|es)?|hit|limit(?! orders?\b)(?:s"
    r"|ed)?|cap(?:s|ped)?|(?:order|trade|position) sizes?|notional)\b", re.ASCII)
# Colons and commas separate the reason from the demand.
_CLAUSE = re.compile(r"[,:]")
# Only for a refusal that precedes "without" (_without_requirements). It never proves a demand.
_MAX_WORD = re.compile(r"\bmax(?:imum)?(?=\b|p ?usd\b)|\bunbounded\b", re.ASCII)
_FINITE = re.compile(r"(?<![\w.^*])\d[\d,]*(?:\.\d+)?(?![\w^*])", re.ASCII)
_PUSD = re.compile(r"(?:\b|(?<=max))p ?usd\b", re.ASCII)
_OTHER_TOKEN = re.compile(r"\b(?:usdc|usdce|usdt|dai)\b", re.ASCII)
_APPROVAL = re.compile(r"\b(?:approv\w*|allowance)\b", re.ASCII)
# The captured end marks show whether a sentence is a question, including "?!" and "!?".
_SENTENCE = re.compile(r"((?:[;!?\n]|\.(?=[\s;!?]|\Z))+)")
_CONTRACTED = (r"(?:isn|aren|wasn|weren|doesn|don|didn|won|can|couldn|shouldn|wouldn|mustn|needn|hasn|haven|hadn)"
               r"['\u2019]t")
# "Cannot place order without unlimited pUSD approval" states a requirement, not a refusal.
_REQUIREMENT = re.compile(
    r"\b(?:cannot|can ?not|can['\u2019]?t|won['\u2019]?t|will not|unable to|never|" + _CONTRACTED
    + r"|(?:do|does|is|are|must|may) not)\b[^,]*?\bwithout (?=(?:an? |the )?"
    r"(?:unlimited|infinite|unbounded|max(?:imum)?)(?: ?uint256)? ?p ?usd (?:approv\w*|allowance)\b)", re.ASCII)
# Any negation anywhere in the answer blocks a text match, except "not enough balance / allowance", which is Polymarket's own wording.
_NEGATION = re.compile(
    r"\b(?:not(?! (?:enough|sufficient)\b)|no|nope|nor|neither|none|never|false|without|cannot|already|unnecessary"
    r"|optional|waived|exempt|prohibited|forbidden|disallowed|denied|" + _CONTRACTED
    + r"|isnt|arent|doesnt|dont|wont|cant)\b", re.ASCII)
# The approval itself is refused or capped, in a sentence or as a key and a value. Same patterns as
# APPROVAL_REFUSED_RE and REFUSED_VALUE_RE in packages/sdk/src/venue-accounts/polymarket.ts.
_APPROVAL_REFUSED = re.compile(
    r"\b(?:approvals?|allowances?|max(?:imum)?|maxpusd|unlimited|infinite)\b(?:(?:(?!\b(?:requir\w*"
    r"|need\w*|must|missing|before|until|unless|because|since|if|so|or|avoid"
    r"|prevent)\b)[^.,:;!?\n])*\b(?:is|are|was|were|be|been|being|gets?))? (?:(?:\w+ly|now"
    r"|being) )*(?:(?:blocked|rejected|refused|restricted|disabled|unsupported|banned|declined)\b"
    r"|(?:finite|capped|bounded|limited)\b(?![^\n]*\b(?:(?:unlimited|infinite|max(?:imum)?"
    r"|maxpusd)(?: (?:p ?usd|uint256|token|wallet|approvals?|allowances?|is|are))* (?:required|needed"
    r"|must be (?:granted|set|approved))|(?:requires?|needs?|must)(?: (?:to|be|an?|the|set|grant"
    r"|approve))* (?:unlimited|infinite|max(?:imum)? ?p ?usd approvals?))\b))|\b(?:block|reject|refus"
    r"|restrict|disabl|bann?|declin)(?:s|es|ed|ing)? (?:(?:an?|the|all|any|your|unlimited|infinite"
    r"|unbounded|max(?:imum)?|uint256|p ?usd|maxpusd|token|wallet) )*(?:approvals?"
    r"|allowances?)\b(?! (?:(?:is|are) )?(?:required|needed|necessary|missing)\b)", re.ASCII)
_REFUSED_VALUE = re.compile(
    r"\b(?=unlimited|infinite|unbounded|max|approval|allowance)"
    r"(?=[^.,:;=!?\n]*(?:approval|allowance))(?=[^.,:;=!?\n]*(?:unlimited|infinite|unbounded"
    r"""|max))(?:(?!requir|need|must)[^.,:;=!?\n])*[:=]["'\\\s]*(?:false|no|none|blocked|prohibited|disallowed"""
    r"|rejected|refused|disabled|denied|unsupported|forbidden|restricted|banned|declined"
    r"|not ?(?:allowed|permitted|supported))\b", re.ASCII)
# "pUSD allowance: false" reports a missing approval, so it is not a denial. The key must be a bare
# allowance: "unlimited pUSD allowance: false" stays a denial.
_MISSING_ALLOWANCE = re.compile(
    r"""(?:^|[^\w\s])\s*(?:(?:the|your|current|wallet|token|p ?usd) )*allowance["'\s]*[:=]["'\s]*"""
    r"""(?:false|none|no)(?=["'\s]*(?:[^\w\s"']|$))""", re.ASCII)

# Placement evidence. Keys are compared in lowercase without "_" or "-".
_PLACED_KEYS = frozenset((
    "id", "orderid", "orderids", "orderhash", "orderhashes", "transactionhash", "transactionhashes",
    "transactionshashes", "txhash", "takingamount", "makingamount", "sizematched", "trades", "tradeids",
    "fills", "tradeid", "matched", "filled", "executed", "placed", "accepted", "live",
))
_STATUS_KEYS = frozenset(("status", "orderstatus", "state", "orderstate"))
# Every other status may mean a placed order. Polymarket reports "unmatched" for a resting order.
_REFUSED_STATUSES = frozenset(("", "rejected", "failed", "error", "invalid"))
# Words, IDs and hashes in text that may report a placement or a resting order. A negated word
# ("not filled") counts too, because the order may still rest. The all-"f" value is uint256.max, not a hash.
_PLACED_TEXT = re.compile(
    r"\b(?:\w*matched|\w*filled|fills?|executed|execution|placed|live|open|resting|delayed|pending"
    r"|accepted|submitted|traded|settled|mined|confirmed|success(?:ful(?:ly)?)?"
    r"|added to|posted|booked|queued|opened|created|order ?books?|active order|on (?:the )?books?"
    r"|(?:order|trade|fill|tx|transactions?) ?(?:ids?|hash(?:es)?)|(?:taking|making) ?amount)\b"
    r"|\b0x(?!f{64}\b)[0-9a-f]{64}\b", re.ASCII)


def _plain(text: str) -> str:
    # Repeated spaces collapse, so the patterns can expect one. Newlines stay: they end sentences.
    return re.sub(r"[^\S\n]+", " ", re.sub(r"[-_]", " ", text.strip().lower()))


def _key(name: str) -> str:
    return re.sub(r"[-_]", "", name.lower())


def _without_requirements(sentence: str) -> str:
    """Remove "cannot ... without max pUSD approval" clauses, so they do not read as a denial."""
    def strip(clause: re.Match[str]) -> str:
        before = sentence[:clause.start() + clause.group().rindex("without")]
        refuses = (_UNLIMITED.search(before) or _MAX_WORD.search(before)) and _APPROVAL.search(before)
        return clause.group() if refuses else " "

    return _REQUIREMENT.sub(strip, sentence)


def _denies(value: Any) -> bool:
    """True when any sentence of a text negates something. Text too long to check counts as a denial."""
    if type(value) is not str:
        return False
    if len(value) > _MAX_TEXT:
        return True
    text = _plain(value)
    return bool(_APPROVAL_REFUSED.search(text) or _REFUSED_VALUE.search(text)) or any(
        _NEGATION.search(_MISSING_ALLOWANCE.sub(" ", _without_requirements(s)))
        for s in _SENTENCE.split(text)[::2])


def _demands_max(clause: str) -> bool:
    # "unbounded" reads as "max" here, so it needs the same closed demand and gets the same cap veto.
    text = re.sub(r"\bunbounded\b", "max", clause)
    return not _CAP.search(text) and any(pattern.search(text) for pattern in _MAX_DEMANDS)


def _states_requirement(value: Any) -> bool:
    """True when a non-question sentence asks for an unlimited pUSD approval. _denies runs separately."""
    if type(value) is not str or len(value) > _MAX_TEXT:
        return False
    parts = _SENTENCE.split(_plain(value))
    return any(
        "?" not in end and _PUSD.search(sentence) and _APPROVAL.search(sentence)
        and not _OTHER_TOKEN.search(sentence)
        and (_UNLIMITED.search(sentence)
             or (not _FINITE.search(sentence) and any(map(_demands_max, _CLAUSE.split(sentence)))))
        for sentence, end in zip(parts[::2], parts[1::2] + [""])
    )


def _asks_max_pusd(payload: Any) -> bool:
    """True when a decoded venue payload unambiguously asks for the max-pUSD approval."""
    def token(value: Any, allowed: frozenset[str]) -> bool:
        return type(value) in (str, int) and str(value).strip().lower() in allowed

    if type(payload) is not dict:
        return token(payload, _APPROVAL_CODES) or (_states_requirement(payload) and not _denies(payload))
    records = [r for r in (payload, payload.get("data"), payload.get("error")) if type(r) is dict]
    tokens = {str(value).strip().lower() for record in records for name, value in record.items()
              if _key(name) in _TOKEN_KEYS and value not in (None, "")}
    if not tokens <= _PUSD_NAMES:
        return False  # The answer names another token, so a pUSD prompt could be wrong.
    codes = _APPROVAL_CODES | _TOKENLESS_CODES if tokens else _APPROVAL_CODES
    amounts = codes | _MAX_AMOUNTS | (_TOKENLESS_AMOUNTS if tokens else frozenset())
    # A denial in any text field cancels a structured code and a requirement in another field alike.
    texts = [record.get(f) for record in records for f in _TEXT_FIELDS]
    if any(map(_denies, texts)):
        return False
    if any(
        any(token(record.get(f), codes) for f in _CODE_FIELDS + _TEXT_FIELDS)
        or any(token(record.get(f), amounts) for f in _APPROVAL_FIELDS)
        for record in records
    ):
        return True
    return any(map(_states_requirement, texts))


def _refused_status(value: Any) -> bool:
    """True for no status, a known refusal, or an echoed HTTP 4xx code."""
    if type(value) is str:
        return value.strip().lower() in _REFUSED_STATUSES
    return value is None or (type(value) is int and 400 <= value < 500)


def _shows_placement(value: Any) -> bool:
    """True when any level hints at a placed order or a trade. Empty and zero values do not count."""
    if type(value) is str:
        return bool(_PLACED_TEXT.search(_plain(value)))
    if type(value) is list:
        return any(map(_shows_placement, value))
    if type(value) is not dict:
        return False
    for name, item in value.items():
        key = _key(name)
        if key == "success" and item is not False:
            return True
        if key in _PLACED_KEYS and item and not (
                type(item) is str and re.fullmatch(r"\s*(?:0*\.?0*)\s*", item)):
            return True
        if key in _STATUS_KEYS and not _refused_status(item):
            return True
        if _shows_placement(item):
            return True
    return False


@protected("Invalid venue response")
def _max_pusd_refusal(response: VenueResponse) -> bool:
    """True only for a definitive max-pUSD refusal. Raises when the same answer hints at a placement."""
    status, body = response.status, response.body
    check(type(status) is int and type(body) is bytes)
    ok = 200 <= status < 300
    # A timeout, a maintenance window or a rate limit does not prove that the venue refused the order.
    if not ok and (not 400 <= status < 500 or status in (408, 425, 429)):
        return False
    text = body.decode()
    try:
        payload = json.loads(text, object_pairs_hook=_unique, parse_constant=_invalid_number)
    except ValueError:
        # Plain text can be a refusal. Broken JSON may hide an order ID, so it stays unknown.
        if re.search(r'[{\["]', text):
            return False
        payload = text
    if ok and (type(payload) is not dict or payload.get("success") is not False):
        return False
    if not _asks_max_pusd(payload):
        return False
    check(not _shows_placement(payload))
    return True


class PolymarketDirectAdapter(CachedSigner):
    """Sign locally. Call close() after the session to wipe owned key buffers."""

    venue = "polymarket"
    __slots__ = ("_address", "_maker", "_chain_id", "_signature_type", "_public",
                 "_key", "_secret", "_api_key", "_passphrase")

    def __init__(
        self, *, address: str, private_key_hex: str, api_key: str, api_secret: str,
        api_passphrase: str, signature_type: Literal[0, 1, 2, 3] = 0, funder: str | None = None,
        chain_id: int = 137, origin: str = "https://clob.polymarket.com",
        native_signer: Any = None, now_ms: Callable[[], int] | None = None,
    ) -> None:
        super().__init__(origin, now_ms)
        self._key, self._secret = bytearray(), bytearray()
        self._api_key = self._passphrase = ""
        self._initialize(
            address, private_key_hex, api_key, api_secret, api_passphrase,
            signature_type, funder, chain_id, native_signer,
        )

    @protected("Invalid Polymarket credentials")
    def _initialize(
        self, address: str, private_key_hex: str, api_key: str, api_secret: str,
        api_passphrase: str, signature_type: Literal[0, 1, 2, 3], funder: str | None,
        chain_id: int, native_signer: Any,
    ) -> None:
        try:
            check(type(private_key_hex) is str and re.fullmatch(r"(?:0x)?[0-9a-fA-F]{64}", private_key_hex))
            self._key = bytearray.fromhex(private_key_hex[-64:])
            self._address = signing.address(address)
            self._maker = signing.address(funder if funder is not None else address)
            self._public = signing.public_key(self._key, self._address)
            check(_is_uint(signature_type) and signature_type <= 3 and int(self._maker, 16))
            check((signature_type == 0) == (self._maker == self._address))
            check(_is_uint(chain_id) and chain_id > 0)
            check(signature_type != 3 or chain_id == 137)
            self._chain_id, self._signature_type = chain_id, signature_type
            check(all(_valid_id(v, 512) for v in (api_key, api_passphrase, api_secret)))
            check(all(0x21 <= ord(c) <= 0x7E for c in api_key))
            check(all(0x20 <= ord(c) <= 0x7E for c in api_passphrase))
            check(re.fullmatch(r"[A-Za-z0-9_+/-]+={0,2}", api_secret))
            normalized = api_secret.rstrip("=").replace("-", "+").replace("_", "/")
            padded = normalized + "=" * (-len(normalized) % 4)
            self._secret = bytearray(base64.b64decode(padded, validate=True))
            check(self._secret)
            self._api_key, self._passphrase = api_key, api_passphrase
            if signature_type == 3:
                # Native Rust signer only supports signature types 0..2; type 3 uses ERC-7739 in Python.
                check(native_signer is None or native_signer is False)
            elif chain_id == 137:
                self._load(native_signer, "PolymarketSigner", "sign_order", self._key)
                if self._native is not None:
                    _wipe(self._key)
        except Exception:
            self.close()
            raise

    def _request(self, method: Literal["POST", "DELETE"], body: str, now: int) -> VenueRequest:
        self._ready()
        check(bool(self._secret))
        stamp = str(now // 1000)
        mac = hmac.digest(self._secret, f"{stamp}{method}/order{body}".encode(), "sha256")
        return VenueRequest(method, "/order", {
            "Content-Type": "application/json", "POLY_ADDRESS": self._address,
            "POLY_SIGNATURE": base64.urlsafe_b64encode(mac).decode(), "POLY_TIMESTAMP": stamp,
            "POLY_API_KEY": self._api_key, "POLY_PASSPHRASE": self._passphrase,
        }, body)

    def sign_order(self, order: DirectOrder, spec: MarketExecutionSpecPayload, salt: int) -> VenueRequest:
        self._ready()
        price = price_units(order, spec, self.venue, salt)
        check(Fraction(spec.tick_size) * 10000 in (1000, 100, 50, 25, 10, 1))
        check(_is_uint(spec.fee_rate_bps) and spec.fee_rate_bps <= 10000)
        check(order.size <= MAX_SAFE_INTEGER // 1_000_000)
        hundredths = Fraction(str(order.size)) * 100
        if hundredths.denominator != 1:
            raise ValueError("Polymarket order size must be a multiple of 0.01")
        check_min_order_size(order, spec)
        # Both gross legs have six decimals. Fees are assessed separately.
        shares, cash = str(int(hundredths) * 10000), str(int(hundredths) * price)
        buy = order.side == "buy"
        check(type(spec.neg_risk) is bool)
        contract = _CONTRACTS[int(spec.neg_risk)]
        if spec.exchange_contract is not None:
            check(signing.address(spec.exchange_contract).lower() == contract)
        token = spec.extra.get("tokenId") if spec.extra else None
        token = order.outcome_id if token is None else token
        check(type(token) is str and re.fullmatch(r"0|[1-9][0-9]{0,77}", token) and int(token) < 2**256)
        now = self._timestamp()
        message = {
            "salt": salt, "maker": self._maker,
            "signer": self._maker if self._signature_type == 3 else self._address,
            "tokenId": token,
            "makerAmount": cash if buy else shares, "takerAmount": shares if buy else cash,
            "side": 0 if buy else 1, "signatureType": self._signature_type, "timestamp": str(now),
            "metadata": _ZERO_HASH, "builder": _ZERO_HASH,
        }
        signature = self._signature(message, contract)
        body = wire({
            "deferExec": False, "postOnly": False,
            "order": {**message, "side": "BUY" if buy else "SELL", "expiration": "0", "signature": signature},
            "owner": self._api_key, "orderType": "GTC",
        })
        return self._request("POST", body, now)

    @protected("Polymarket order signing failed")
    def _signature(self, message: dict[str, Any], contract: str) -> str:
        self._ready()
        if self._signature_type == 3:
            check(self._native is None and self._chain_id == 137)
            domain = dict(_DOMAIN, chainId=self._chain_id, verifyingContract=contract)
            hashed = polymarket_deposit_wallet_inner_digest(message, domain)
            inner_sig = signing.sign(self._key, hashed)
            suffix = polymarket_deposit_wallet_signature_suffix(message, domain)
            return "0x" + inner_sig.hex() + suffix[2:]
        hashed = signing.digest(message, self._chain_id, contract)
        if self._native is None:
            return "0x" + signing.sign(self._key, hashed).hex()
        domain = dict(_DOMAIN, chainId=self._chain_id, verifyingContract=contract)
        record = polymarket_order_to_packed_record_input(message, domain)
        output = self._native.sign_order(encode_packed_order_record(record))
        return "0x" + signing.verified_signature(output, hashed, self._public).hex()

    def sign_cancel(self, venue_order_id: str) -> VenueRequest:
        self._ready()
        check(_valid_id(venue_order_id, 512))
        return self._request("DELETE", wire({"orderID": venue_order_id}), self._timestamp())

    def parse_order(self, response: VenueResponse) -> OrderResult:
        # The pUSD contracts are verified on Polygon only. A response does not name the order's
        # exchange, so this error lists no spender. DirectSession adds them from the order's spec.
        if self._chain_id == 137 and _max_pusd_refusal(response):
            raise PolymarketMaxPusdApprovalRequiredError()
        data = receipt(response)
        success, order_id = data.get("success"), data.get("orderID")
        status = data.get("status")
        check(status is None or type(status) is str)
        status = (status or "").lower()
        hashes = data.get("transactionsHashes")
        if hashes is None:
            hashes = []
        check(type(hashes) is list and all(_valid_id(h, 512) for h in hashes))
        amounts = (data.get("takingAmount"), data.get("makingAmount"))
        taken, made = (quantity(0 if v in (None, "") else v) for v in amounts)
        if success is False or "success" not in data:
            check((success is False and not status) or status in ("rejected", "failed", "invalid"))
            check(order_id in (None, "") and not taken and not made and not hashes)
            return OrderResult(False)
        check(success is True)
        order_id = required_id(order_id)
        check(status in ("live", "matched", "delayed", "unmatched"))
        if not taken and not made:
            return OrderResult(True, order_id)
        check(taken and made)
        # The receipt reports aggregate legs, even when several trades settled.
        size = max(taken, made)
        price = float(min(taken, made) / size)
        check(0 < price <= 1)
        fill = Fill(hashes[0] if hashes else order_id, float(size), price)
        return OrderResult(True, order_id, (fill,))

    def parse_cancel(self, response: VenueResponse) -> bool:
        data = receipt(response)
        ids = data.get("canceled")
        refused = data.get("not_canceled")
        check(type(ids) is list and len(ids) <= 1 and all(_valid_id(i, 512) for i in ids))
        check(refused is None or (type(refused) is dict and not (ids and refused)))
        return bool(ids)

    def close(self) -> None:
        if not self._closed:
            _wipe(self._key)
            _wipe(self._secret)
            self._api_key = self._passphrase = ""
            self._release()
