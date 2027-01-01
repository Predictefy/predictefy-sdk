"""Local EVM venue signers: XO Kernel v0.3.1 EIP-712 orders and Rain Arbitrum EIP-155 txs."""

from __future__ import annotations

import re
from collections.abc import Mapping
from typing import Any

from ._signer_primitives import _raw_key, _typed_data
from .direct import _polymarket_signing as _secp
from .native_signer import keccak256

_EVM_ADDR_RE = re.compile(r"\A0x[0-9a-fA-F]{40}\Z")
_HEX_RE = re.compile(r"\A0x[0-9a-fA-F]*\Z")
_HEX16_RE = re.compile(r"\A0x[0-9a-fA-F]{32}\Z")
_HEX32_RE = re.compile(r"\A0x[0-9a-fA-F]{64}\Z")
_UINT_RE = re.compile(r"\A(?:0|[1-9][0-9]*)\Z")
_UINT64_MAX = (1 << 64) - 1
_UINT128_MAX = (1 << 128) - 1
_UINT256_MAX = (1 << 256) - 1

XO_CHAIN_ID = 3223
XO_EXCHANGE = "0x4bC5E872256D12E6017dfe466E04c867DC761B77"
XO_SMART_ACCOUNT_VALIDATOR = "0x845ADb2C711129d4f3966735eD98a9F09fC4cE57"
_ZERO_ADDRESS = "0x0000000000000000000000000000000000000000"
_XO_ORDER_FIELDS = (
    ("salt", "uint256"),
    ("maker", "address"),
    ("signer", "address"),
    ("beneficiary", "address"),
    ("tokenId", "uint256"),
    ("makerAmount", "uint256"),
    ("takerAmount", "uint256"),
    ("expiration", "uint256"),
    ("nonce", "uint128"),
    ("identifier", "bytes16"),
    ("metadata", "bytes32"),
    ("side", "uint8"),
    ("signatureType", "uint8"),
)
_EIP712_DOMAIN_TYPEHASH = keccak256(
    b"EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
)
_XO_ORDER_TYPEHASH = keccak256(
    ("Order(" + ",".join(f"{t} {n}" for n, t in _XO_ORDER_FIELDS) + ")").encode("ascii")
)
_KERNEL_TYPEHASH = keccak256(b"Kernel(bytes32 hash)")

RAIN_ARBITRUM_CHAIN_ID = 42161


def _check_evm_address(value: Any, label: str) -> str:
    if type(value) is not str or not _EVM_ADDR_RE.fullmatch(value):
        raise ValueError(f"{label} must be a 0x-prefixed 20-byte EVM address")
    return value


def _evm_uint(value: Any, label: str, max_value: int = _UINT256_MAX) -> int:
    if type(value) is bool:
        raise ValueError(f"{label} must be a non-negative integer")
    if type(value) is int:
        parsed = value
    elif type(value) is str:
        text = value.strip()
        if _UINT_RE.fullmatch(text):
            parsed = int(text, 10)
        elif text.startswith(("0x", "0X")) and len(text) > 2 and re.fullmatch(r"0[xX][0-9a-fA-F]+", text):
            parsed = int(text, 16)
        else:
            raise ValueError(f"{label} must be a non-negative integer")
    else:
        raise ValueError(f"{label} must be a non-negative integer")
    if not 0 <= parsed <= max_value:
        raise ValueError(f"{label} is out of range")
    return parsed


def _eip712_domain_separator(name: str, version: str, chain_id: int, verifying_contract: str) -> bytes:
    return keccak256(
        _EIP712_DOMAIN_TYPEHASH
        + keccak256(name.encode("utf-8"))
        + keccak256(version.encode("utf-8"))
        + chain_id.to_bytes(32, "big")
        + int(verifying_contract, 16).to_bytes(32, "big")
    )


def _xo_order_digest(message: Mapping[str, Any], domain: Mapping[str, Any]) -> bytes:
    domain_sep = _eip712_domain_separator(
        str(domain["name"]),
        str(domain["version"]),
        _evm_uint(domain["chainId"], "domain.chainId", _UINT64_MAX),
        _check_evm_address(domain["verifyingContract"], "domain.verifyingContract"),
    )
    identifier = message["identifier"]
    metadata = message["metadata"]
    if type(identifier) is not str or not _HEX16_RE.fullmatch(identifier):
        raise ValueError("XO message.identifier must be 16-byte 0x hex")
    if type(metadata) is not str or not _HEX32_RE.fullmatch(metadata):
        raise ValueError("XO message.metadata must be 32-byte 0x hex")
    side = _evm_uint(message["side"], "message.side", 1)
    sig_type = _evm_uint(message["signatureType"], "message.signatureType", 255)
    if sig_type != 3:
        raise ValueError("XO smart account orders require signatureType 3")
    encoded = b"".join(
        (
            _XO_ORDER_TYPEHASH,
            _evm_uint(message["salt"], "message.salt").to_bytes(32, "big"),
            int(_check_evm_address(message["maker"], "message.maker"), 16).to_bytes(32, "big"),
            int(_check_evm_address(message["signer"], "message.signer"), 16).to_bytes(32, "big"),
            int(_check_evm_address(message["beneficiary"], "message.beneficiary"), 16).to_bytes(32, "big"),
            _evm_uint(message["tokenId"], "message.tokenId").to_bytes(32, "big"),
            _evm_uint(message["makerAmount"], "message.makerAmount").to_bytes(32, "big"),
            _evm_uint(message["takerAmount"], "message.takerAmount").to_bytes(32, "big"),
            _evm_uint(message["expiration"], "message.expiration").to_bytes(32, "big"),
            _evm_uint(message["nonce"], "message.nonce", _UINT128_MAX).to_bytes(32, "big"),
            bytes.fromhex(identifier[2:]) + (b"\x00" * 16),
            bytes.fromhex(metadata[2:]),
            side.to_bytes(32, "big"),
            sig_type.to_bytes(32, "big"),
        )
    )
    return keccak256(b"\x19\x01" + domain_sep + keccak256(encoded))


def wrap_xo_kernel_signature(
    raw_65b_sig: bytes | str,
    validator_address: str = XO_SMART_ACCOUNT_VALIDATOR,
) -> str:
    """Wrap an already signed Kernel hash with XO's ZeroDev validator and normalized v."""
    validator = _check_evm_address(validator_address, "validator_address")[2:].lower()
    if isinstance(raw_65b_sig, str) and re.fullmatch(r"(?:0x)?[0-9a-fA-F]{130}", raw_65b_sig):
        raw_65b_sig = bytes.fromhex(raw_65b_sig.removeprefix("0x"))
    if not isinstance(raw_65b_sig, bytes) or len(raw_65b_sig) != 65:
        raise ValueError("Expected a 65-byte Kernel signature")
    v = raw_65b_sig[-1]
    if v not in (0, 1, 27, 28):
        raise ValueError("Kernel signature requires v of 0, 1, 27 or 28")
    if v < 2:
        v += 27
    return f"0x01{validator}{raw_65b_sig[:64].hex()}{v:02x}"


def sign_xo_smart_account_order(
    unsigned: Mapping[str, Any],
    eoa_private_key: bytes | str,
    validator_address: str = XO_SMART_ACCOUNT_VALIDATOR,
) -> str:
    """Sign an XO Market CLOB order for a ZeroDev Kernel v0.3.1 smart account.

    Validates the pinned XO EIP-712 domain, 13-field Order struct, and smart account
    maker/signer/beneficiary invariants, hashes the order and Kernel(bytes32 hash) wrapper
    locally, signs with the owner EOA key, and returns ``0x01 + validator + ecdsaSig``.
    """
    validator = _check_evm_address(validator_address, "validator_address")
    key_bytes = _raw_key(eoa_private_key)
    scalar = int.from_bytes(key_bytes, "big")
    if not 0 < scalar < _secp._N:
        raise ValueError("Invalid EVM private key")

    data = _typed_data(unsigned)
    for obj in (unsigned, data):
        venue = obj.get("venue")
        if venue is not None and venue != "xo":
            raise ValueError("Expected an XO unsigned order payload")
    if data["primaryType"] != "Order":
        raise ValueError("XO smart account order requires primaryType 'Order'")

    domain = data["domain"]
    if set(domain.keys()) != {"name", "version", "chainId", "verifyingContract"}:
        raise ValueError("XO domain must contain exactly the four canonical EIP-712 keys")
    if domain.get("name") != "XO Market CLOB" or domain.get("version") != "1":
        raise ValueError("XO domain name or version does not match the deployed exchange")
    if _evm_uint(domain.get("chainId"), "domain.chainId", _UINT64_MAX) != XO_CHAIN_ID:
        raise ValueError("XO domain chainId must be 3223")
    contract = _check_evm_address(domain.get("verifyingContract"), "domain.verifyingContract")
    if contract.lower() != XO_EXCHANGE.lower():
        raise ValueError("XO verifyingContract is not the pinned XO exchange")

    order_fields = data["types"].get("Order")
    if not isinstance(order_fields, list) or len(order_fields) != len(_XO_ORDER_FIELDS):
        raise ValueError("XO types.Order does not match the deployed 13-field struct")
    for field, (exp_name, exp_type) in zip(order_fields, _XO_ORDER_FIELDS):
        if (
            not isinstance(field, Mapping)
            or field.get("name") != exp_name
            or field.get("type") != exp_type
        ):
            raise ValueError("XO types.Order does not match the deployed 13-field struct")

    message = data["message"]
    expected_keys = {name for name, _ in _XO_ORDER_FIELDS}
    if set(message.keys()) != expected_keys:
        raise ValueError("XO message fields do not match the 13-field Order struct")
    smart_account = _check_evm_address(message["maker"], "message.maker")
    signer_addr = _check_evm_address(message["signer"], "message.signer")
    beneficiary = _check_evm_address(message["beneficiary"], "message.beneficiary")
    if smart_account.lower() != signer_addr.lower():
        raise ValueError("XO message.maker must equal message.signer")
    if beneficiary.lower() not in (_ZERO_ADDRESS, smart_account.lower()):
        raise ValueError("XO message.beneficiary must be zero or the smart account address")

    order_hash = _xo_order_digest(message, domain)
    raw_order = unsigned.get("order")
    if raw_order is not None:
        if not isinstance(raw_order, Mapping):
            raise ValueError("XO unsigned.order must be a mapping")
        if not expected_keys <= set(raw_order.keys()):
            raise ValueError("XO unsigned.order is missing required Order struct fields")
        for addr_field in ("maker", "signer", "beneficiary"):
            if _check_evm_address(raw_order[addr_field], f"order.{addr_field}").lower() != _check_evm_address(message[addr_field], f"message.{addr_field}").lower():
                raise ValueError(f"XO order.{addr_field} does not match message.{addr_field}")
        for u256_field in ("salt", "tokenId", "makerAmount", "takerAmount", "expiration"):
            if _evm_uint(raw_order[u256_field], f"order.{u256_field}") != _evm_uint(message[u256_field], f"message.{u256_field}"):
                raise ValueError(f"XO order.{u256_field} does not match message.{u256_field}")
        if _evm_uint(raw_order["nonce"], "order.nonce", _UINT128_MAX) != _evm_uint(message["nonce"], "message.nonce", _UINT128_MAX):
            raise ValueError("XO order.nonce does not match message.nonce")
        raw_ident, raw_meta = raw_order["identifier"], raw_order["metadata"]
        if type(raw_ident) is not str or not _HEX16_RE.fullmatch(raw_ident) or raw_ident.lower() != message["identifier"].lower():
            raise ValueError("XO order.identifier does not match message.identifier")
        if type(raw_meta) is not str or not _HEX32_RE.fullmatch(raw_meta) or raw_meta.lower() != message["metadata"].lower():
            raise ValueError("XO order.metadata does not match message.metadata")
        if _evm_uint(raw_order["side"], "order.side", 1) != _evm_uint(message["side"], "message.side", 1):
            raise ValueError("XO order.side does not match message.side")
        if _evm_uint(raw_order["signatureType"], "order.signatureType", 255) != _evm_uint(message["signatureType"], "message.signatureType", 255):
            raise ValueError("XO order.signatureType does not match message.signatureType")
        if _xo_order_digest(raw_order, domain) != order_hash:
            raise ValueError("XO order digest does not match message digest")
    struct_hash = unsigned.get("structHash")
    if struct_hash is not None:
        if type(struct_hash) is not str or struct_hash.lower() != "0x" + order_hash.hex():
            raise ValueError("XO unsigned.structHash does not match computed order digest")

    kernel_domain_sep = _eip712_domain_separator("Kernel", "0.3.1", XO_CHAIN_ID, smart_account)
    wrapped_digest = keccak256(b"\x19\x01" + kernel_domain_sep + keccak256(_KERNEL_TYPEHASH + order_hash))
    expected_wrapped = unsigned.get("wrappedDigest")
    if expected_wrapped is not None:
        if type(expected_wrapped) is not str or expected_wrapped.lower() != "0x" + wrapped_digest.hex():
            raise ValueError("XO unsigned.wrappedDigest does not match computed Kernel digest")

    raw_sig = _secp.sign(bytearray(key_bytes), wrapped_digest)
    return wrap_xo_kernel_signature(raw_sig, validator_address=validator)


def _rlp_length(length: int, offset: int) -> bytes:
    if length < 56:
        return bytes([length + offset])
    size_bytes = length.to_bytes((length.bit_length() + 7) // 8, "big")
    return bytes([offset + 55 + len(size_bytes)]) + size_bytes


def _rlp_encode(item: bytes | int | list[Any]) -> bytes:
    if type(item) is int:
        if item < 0:
            raise ValueError("RLP integer must be non-negative")
        raw = b"" if item == 0 else item.to_bytes((item.bit_length() + 7) // 8, "big")
        return _rlp_encode(raw)
    if type(item) is bytes:
        if len(item) == 1 and item[0] < 0x80:
            return item
        return _rlp_length(len(item), 0x80) + item
    if type(item) is list:
        payload = b"".join(_rlp_encode(elem) for elem in item)
        return _rlp_length(len(payload), 0xC0) + payload
    raise ValueError("Unsupported RLP element type")


def sign_rain_transaction(unsigned: Mapping[str, Any], eoa_private_key: bytes | str) -> str:
    """Sign a legacy EIP-155 Arbitrum (chainId 42161) Rain transaction locally.

    Accepts either a flat signable transaction mapping ``{to, data, value, nonce, gasPrice,
    gasLimit}`` or a server-built Rain unsigned envelope containing a nested ``tx`` mapping
    with caller-supplied gas/nonce fields. Returns the 0x-prefixed RLP-encoded signed tx.
    """
    if not isinstance(unsigned, Mapping):
        raise ValueError("Expected a Rain transaction mapping")
    key_bytes = _raw_key(eoa_private_key)
    scalar = int.from_bytes(key_bytes, "big")
    if not 0 < scalar < _secp._N:
        raise ValueError("Invalid EVM private key")
    pub = _secp._multiply(scalar)
    derived_addr = "0x" + keccak256(_secp._word(pub[0]) + _secp._word(pub[1]))[-20:].hex()

    venue = unsigned.get("venue")
    if venue is not None and venue != "rain":
        raise ValueError("Expected a Rain unsigned transaction payload")
    owner = unsigned.get("owner")
    if owner is not None:
        if _check_evm_address(owner, "owner").lower() != derived_addr.lower():
            raise ValueError("Rain transaction owner does not match the signing private key")

    has_tx = "tx" in unsigned and unsigned["tx"] is not None
    has_transaction = "transaction" in unsigned and unsigned["transaction"] is not None
    if has_tx and has_transaction:
        raise ValueError("Rain unsigned payload cannot specify both tx and transaction")
    nested_tx = unsigned["tx"] if has_tx else (unsigned["transaction"] if has_transaction else None)
    if nested_tx is not None:
        if not isinstance(nested_tx, Mapping):
            raise ValueError("Rain nested tx must be a mapping")
        tx: dict[str, Any] = dict(nested_tx)
        if nested_tx.get("to") is None or nested_tx.get("data") is None or nested_tx.get("value") is None:
            raise ValueError("Rain nested tx must specify to, data, and value")
        nested_to = _check_evm_address(nested_tx["to"], "tx.to")
        nested_data = nested_tx["data"]
        if type(nested_data) is not str or not _HEX_RE.fullmatch(nested_data) or len(nested_data) % 2 != 0:
            raise ValueError("Rain transaction data must be an even-length 0x hex string")
        nested_value = _evm_uint(nested_tx["value"], "tx.value")
        if "to" in unsigned and unsigned["to"] is not None:
            if _check_evm_address(unsigned["to"], "to").lower() != nested_to.lower():
                raise ValueError("Rain top-level to does not match nested tx.to")
        if "data" in unsigned and unsigned["data"] is not None:
            top_data = unsigned["data"]
            if type(top_data) is not str or not _HEX_RE.fullmatch(top_data) or len(top_data) % 2 != 0 or top_data.lower() != nested_data.lower():
                raise ValueError("Rain top-level data does not match nested tx.data")
        if "value" in unsigned and unsigned["value"] is not None:
            if _evm_uint(unsigned["value"], "value") != nested_value:
                raise ValueError("Rain top-level value does not match nested tx.value")
        for field in ("nonce", "gasPrice", "gasLimit", "gas", "chainId", "type"):
            if field in unsigned and unsigned[field] is not None:
                if field in nested_tx and nested_tx[field] is not None:
                    if _evm_uint(unsigned[field], field) != _evm_uint(nested_tx[field], f"tx.{field}"):
                        raise ValueError(f"Rain top-level {field} does not match nested tx.{field}")
                else:
                    tx[field] = unsigned[field]
    else:
        tx = {
            field: unsigned[field]
            for field in ("to", "data", "value", "nonce", "gasPrice", "gasLimit", "gas", "chainId", "type")
            if field in unsigned and unsigned[field] is not None
        }

    tx_type = tx.get("type")
    if tx_type is not None:
        if type(tx_type) is bool or tx_type != 0:
            raise ValueError("Rain transaction signing supports legacy EIP-155 type 0 only")
    chain_id_raw = tx.get("chainId", RAIN_ARBITRUM_CHAIN_ID)
    chain_id = _evm_uint(chain_id_raw, "chainId", _UINT64_MAX)
    if chain_id != RAIN_ARBITRUM_CHAIN_ID:
        raise ValueError("Rain transaction chainId must be Arbitrum 42161")

    to_addr = _check_evm_address(tx.get("to"), "tx.to")
    if to_addr.lower() == _ZERO_ADDRESS:
        raise ValueError("Rain transaction target must not be the zero address")
    raw_data = tx.get("data")
    if type(raw_data) is not str or not _HEX_RE.fullmatch(raw_data) or len(raw_data) % 2 != 0:
        raise ValueError("Rain transaction data must be an even-length 0x hex string")
    data_bytes = bytes.fromhex(raw_data[2:])
    value = _evm_uint(tx.get("value", 0), "tx.value")
    nonce = _evm_uint(tx.get("nonce"), "tx.nonce", _UINT64_MAX)
    gas_price = _evm_uint(tx.get("gasPrice"), "tx.gasPrice")
    if gas_price <= 0:
        raise ValueError("Rain transaction gasPrice must be positive")
    gas_limit_raw = tx.get("gasLimit")
    gas_alias_raw = tx.get("gas")
    if gas_limit_raw is not None and gas_alias_raw is not None:
        if _evm_uint(gas_limit_raw, "tx.gasLimit", _UINT64_MAX) != _evm_uint(gas_alias_raw, "tx.gas", _UINT64_MAX):
            raise ValueError("Rain transaction gasLimit and gas disagree")
    gas_limit = _evm_uint(gas_limit_raw if gas_limit_raw is not None else gas_alias_raw, "tx.gasLimit", _UINT64_MAX)
    if gas_limit <= 0:
        raise ValueError("Rain transaction gasLimit must be positive")

    to_bytes = bytes.fromhex(to_addr[2:])
    unsigned_rlp = _rlp_encode([nonce, gas_price, gas_limit, to_bytes, value, data_bytes, chain_id, 0, 0])
    sighash = keccak256(unsigned_rlp)
    sig = _secp.sign(bytearray(key_bytes), sighash)
    r = int.from_bytes(sig[:32], "big")
    s = int.from_bytes(sig[32:64], "big")
    recovery_id = sig[64] - 27
    eip155_v = chain_id * 2 + 35 + recovery_id
    signed_rlp = _rlp_encode([nonce, gas_price, gas_limit, to_bytes, value, data_bytes, eip155_v, r, s])
    return "0x" + signed_rlp.hex()
