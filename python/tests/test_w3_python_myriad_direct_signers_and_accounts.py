"""Regression and boundary tests for W3 signers, MyriadDirectAdapter, and account readers."""
from __future__ import annotations

import base64, hmac, json, pickle, struct
from typing import Any

import httpx
import pytest

import predictefy as sdk
import predictefy.direct as direct
from predictefy._rain_account_indexer import (
    MULTICALL3_ADDRESS, _EVENT_TOPICS, encode_aggregate3,
)
from predictefy.accounts import (
    GeminiAccountClient, MyriadAccountClient, PascalAccountClient, RainAccountClient,
)
from predictefy.direct import (
    MYRIAD_BNB_CHAIN_ID, MYRIAD_EXCHANGE_ADDRESS, MYRIAD_USD1_ADDRESS, MYRIAD_USDT_ADDRESS,
    DirectOrder, MarketExecutionSpecPayload, MyriadDirectAdapter, VenueResponse,
    build_myriad_hmac_headers, myriad_order_digest,
)
from predictefy.direct import _polymarket_signing as signing
from predictefy.errors import (
    AuthenticationError, NetworkError, NotSupportedError, PredictefyError,
    RateLimitError, ServerError, ValidationError,
)
from predictefy.signers import (
    PASCAL_CANCEL_PERMIT_LENGTH, PASCAL_OFFCHAIN_FIELDS_DIGEST_HEX, PASCAL_PLACE_PERMIT_LENGTH,
    RAIN_ARBITRUM_CHAIN_ID, XO_CHAIN_ID, XO_EXCHANGE, XO_SMART_ACCOUNT_VALIDATOR,
    _XO_ORDER_TYPEHASH, _b58_decode, _b58_encode, _eip712_domain_separator,
    encode_pascal_cancel_permit, encode_pascal_place_permit, sign_pascal_permit,
    sign_rain_transaction, sign_xo_smart_account_order,
)

KEY_BYTES = bytes(range(1, 33))
KEY_HEX = "0x" + KEY_BYTES.hex()
NOW_MS = 1_786_380_000_000
SOL_OWNER = "11111111111111111111111111111111"
SMART_ACCOUNT = "0x1111111111111111111111111111111111111111"
CUSTOM_VALIDATOR = "0x2222222222222222222222222222222222222222"
RAIN_POOL = "0x769949c6b3ecb459e6ef3d001b1e728855cebd7a"
EVM_USER = "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01"


def _json_resp(status: int, payload: Any) -> httpx.Response:
    return httpx.Response(status, json=payload)


def test_w3_public_exports_and_direct_all() -> None:
    expected_root = {
        "encode_pascal_place_permit", "encode_pascal_cancel_permit", "sign_pascal_permit",
        "sign_xo_smart_account_order", "sign_rain_transaction",
        "PascalAccountClient", "RainAccountClient", "GeminiAccountClient", "MyriadAccountClient",
    }
    assert expected_root <= set(sdk.__all__)
    for name in expected_root:
        assert hasattr(sdk, name)
    assert "MyriadDirectAdapter" in direct.__all__
    assert direct.MyriadDirectAdapter is MyriadDirectAdapter


def test_pascal_place_and_cancel_permit_binary_layout_and_ed25519_signing() -> None:
    ed_mod = pytest.importorskip("cryptography.hazmat.primitives.asymmetric.ed25519")
    from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

    priv = ed_mod.Ed25519PrivateKey.from_private_bytes(KEY_BYTES)
    signer_b58 = _b58_encode(priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw))
    place_bytes = encode_pascal_place_permit({
        "recvWindowMs": 5000, "clientTsMs": NOW_MS, "owner": signer_b58, "signer": signer_b58,
        "size": 25, "priceMicros": 550_000, "clientOrderId": 987654321, "expiresAtMs": 0,
        "symbol": "BTC-100K-DEC", "side": "BID", "orderType": "LIMIT", "tif": "GTC",
        "postOnly": True, "reduceOnly": False, "allowMissingReplace": False, "replaceWithOpenSize": False,
    })
    assert len(place_bytes) == PASCAL_PLACE_PERMIT_LENGTH
    assert place_bytes[:4] == bytes([1, 1, 3, 0])
    assert struct.unpack_from("<IQ", place_bytes, 4) == (5000, NOW_MS)
    assert struct.unpack_from("<QQQQQ", place_bytes, 80) == (25, 550_000, 987654321, (1 << 64) - 1, 0)
    assert place_bytes[152:164] == b"BTC-100K-DEC"
    assert place_bytes[188:220] == bytes.fromhex(PASCAL_OFFCHAIN_FIELDS_DIGEST_HEX)
    assert list(place_bytes[221:225]) == [0, 0, 0, 1]

    envelope = {"client_ts_ms": str(NOW_MS), "recv_window_ms": "5000", "owner": signer_b58, "signer": signer_b58, "signature": None}
    place_artifact = {
        "venue": "pascal", "buildVersion": 1, "permitVersion": 1, "deploymentId": 3, "commandType": 1,
        "permit": base64.b64encode(place_bytes).decode("ascii"), "message": place_bytes.hex(), "envelope": envelope,
        "request": {
            "client_order_id": "987654321", "symbol": "BTC-100K-DEC", "side": "BID", "price": "0.550000",
            "size": "25", "tif": "GTC", "post_only": True, "reduce_only": False,
            "allow_missing_replace": False, "replace_with_open_size": False, "auth": envelope,
        },
    }
    sig_b58 = sign_pascal_permit(place_artifact, KEY_BYTES)
    raw_sig = _b58_decode(sig_b58, "sig")
    assert len(raw_sig) == 64
    priv.public_key().verify(raw_sig, place_bytes)
    assert sig_b58 == sign_pascal_permit(place_bytes, KEY_BYTES)

    cancel_bytes = encode_pascal_cancel_permit({
        "recvWindowMs": 5000, "clientTsMs": NOW_MS, "owner": signer_b58, "signer": signer_b58,
        "cancelBy": "CLIENT_ORDER_ID", "id": 987654321,
    })
    assert len(cancel_bytes) == PASCAL_CANCEL_PERMIT_LENGTH and cancel_bytes[:4] == bytes([1, 2, 3, 0])
    assert cancel_bytes[80] == 0 and struct.unpack_from("<Q", cancel_bytes, 88) == (987654321,)
    cancel_artifact = {
        "venue": "pascal", "buildVersion": 1, "permitVersion": 1, "deploymentId": 3, "commandType": 2,
        "permit": base64.b64encode(cancel_bytes).decode("ascii"), "message": cancel_bytes.hex(),
        "envelope": envelope, "request": {"client_order_id": "987654321", "auth": envelope},
    }
    priv.public_key().verify(_b58_decode(sign_pascal_permit(cancel_artifact, KEY_HEX), "sig"), cancel_bytes)

    tampered = bytearray(place_bytes)
    tampered[80] ^= 1
    with pytest.raises(ValueError, match="do not match"):
        sign_pascal_permit({**place_artifact, "permit": base64.b64encode(bytes(tampered)).decode(), "message": bytes(tampered).hex()}, KEY_BYTES)
    with pytest.raises(ValueError, match="does not match"):
        sign_pascal_permit(place_artifact, bytes(range(32, 64)))
    for bad in (None, "", b"", 123, {**place_artifact, "buildVersion": 2}, {**place_artifact, "venue": "other"}):
        with pytest.raises(ValueError):
            sign_pascal_permit(bad, KEY_BYTES)  # type: ignore[arg-type]


def _xo_unsigned(smart_account: str = SMART_ACCOUNT) -> dict[str, Any]:
    return {
        "venue": "xo",
        "domain": {"name": "XO Market CLOB", "version": "1", "chainId": XO_CHAIN_ID, "verifyingContract": XO_EXCHANGE},
        "types": {"Order": [
            {"name": "salt", "type": "uint256"}, {"name": "maker", "type": "address"},
            {"name": "signer", "type": "address"}, {"name": "beneficiary", "type": "address"},
            {"name": "tokenId", "type": "uint256"}, {"name": "makerAmount", "type": "uint256"},
            {"name": "takerAmount", "type": "uint256"}, {"name": "expiration", "type": "uint256"},
            {"name": "nonce", "type": "uint128"}, {"name": "identifier", "type": "bytes16"},
            {"name": "metadata", "type": "bytes32"}, {"name": "side", "type": "uint8"},
            {"name": "signatureType", "type": "uint8"},
        ]},
        "primaryType": "Order",
        "message": {
            "salt": "424242", "maker": smart_account, "signer": smart_account,
            "beneficiary": "0x" + "00" * 20, "tokenId": "1001", "makerAmount": "500000",
            "takerAmount": "1000000", "expiration": "0", "nonce": "0",
            "identifier": "0x" + "00" * 16, "metadata": "0x" + "00" * 32, "side": 0, "signatureType": 3,
        },
    }


def test_xo_smart_account_order_matches_onchain_pins_and_eth_account() -> None:
    account = pytest.importorskip("eth_account").Account
    from eth_account.messages import encode_typed_data

    assert "0x" + _eip712_domain_separator("XO Market CLOB", "1", XO_CHAIN_ID, XO_EXCHANGE).hex() == (
        "0x377cb2cbb6c9bcc7400f72694c6fc43a929de4faf9ee0ce851a8c2cdd02260ae"
    )
    assert "0x" + _XO_ORDER_TYPEHASH.hex() == "0x17df2a5febe57967a2c9c03de6869c37c67cff602ecbe4f734aad39de2b172ef"

    unsigned = _xo_unsigned()
    wrapped = sign_xo_smart_account_order(unsigned, KEY_HEX)
    assert len(wrapped) == 174 and wrapped.startswith("0x01" + XO_SMART_ACCOUNT_VALIDATOR[2:].lower())
    raw_ecdsa = bytes.fromhex(wrapped[44:])
    assert len(raw_ecdsa) == 65 and raw_ecdsa[-1] in (27, 28)

    order_msg = encode_typed_data(
        domain_data=unsigned["domain"], message_types=unsigned["types"],
        message_data={**unsigned["message"], "salt": 424242, "tokenId": 1001, "makerAmount": 500000, "takerAmount": 1000000, "expiration": 0, "nonce": 0, "identifier": bytes(16), "metadata": bytes(32)},
    )
    order_hash = "0x" + sdk.native_signer.keccak256(b"\x19\x01" + order_msg.header + order_msg.body).hex()
    kernel_msg = encode_typed_data(
        domain_data={"name": "Kernel", "version": "0.3.1", "chainId": XO_CHAIN_ID, "verifyingContract": SMART_ACCOUNT},
        message_types={"Kernel": [{"name": "hash", "type": "bytes32"}]},
        message_data={"hash": bytes.fromhex(order_hash[2:])},
    )
    assert account.recover_message(kernel_msg, signature=raw_ecdsa).lower() == account.from_key(KEY_HEX).address.lower()

    wrapped_custom = sign_xo_smart_account_order(unsigned, KEY_HEX, CUSTOM_VALIDATOR)
    assert wrapped_custom.startswith("0x01" + CUSTOM_VALIDATOR[2:].lower()) and wrapped_custom[44:] == wrapped[44:]

    for mutate in (
        lambda u: {**u, "message": {**u["message"], "signatureType": 0}},
        lambda u: {**u, "message": {**u["message"], "beneficiary": CUSTOM_VALIDATOR}},
        lambda u: {**u, "domain": {**u["domain"], "chainId": 1}},
        lambda u: {**u, "domain": {**u["domain"], "verifyingContract": CUSTOM_VALIDATOR}},
        lambda u: {**u, "structHash": "0x" + "00" * 32},
    ):
        with pytest.raises(ValueError):
            sign_xo_smart_account_order(mutate(unsigned), KEY_HEX)
    with pytest.raises(ValueError):
        sign_xo_smart_account_order(unsigned, KEY_HEX, "not-an-address")


def test_rain_transaction_signing_matches_eth_account_byte_for_byte() -> None:
    account = pytest.importorskip("eth_account").Account
    eoa, checksum_pool = account.from_key(KEY_HEX).address, signing.address(RAIN_POOL)
    flat_tx = {
        "to": RAIN_POOL,
        "data": "0xdeadbeef0000000000000000000000000000000000000000000000000000000000000001",
        "value": 0, "nonce": 7, "gasPrice": 100_000_000, "gasLimit": 250_000,
    }
    signed_hex = sign_rain_transaction(flat_tx, KEY_HEX)
    expected = account.sign_transaction(
        {"to": checksum_pool, "data": flat_tx["data"], "value": 0, "nonce": 7, "gasPrice": 100_000_000, "gas": 250_000, "chainId": RAIN_ARBITRUM_CHAIN_ID},
        KEY_HEX,
    )
    assert signed_hex == "0x" + bytes(expected.raw_transaction).hex()
    assert account.recover_transaction(signed_hex).lower() == eoa.lower()

    nested = {"venue": "rain", "chainId": RAIN_ARBITRUM_CHAIN_ID, "owner": eoa, "tx": {"to": RAIN_POOL, "data": flat_tx["data"], "value": "0"}, "nonce": 7, "gasPrice": "100000000", "gas": "250000"}
    assert sign_rain_transaction(nested, KEY_BYTES) == signed_hex

    for bad in (
        None, {**flat_tx, "chainId": 1}, {**flat_tx, "type": 2}, {**flat_tx, "to": "0x" + "00" * 20},
        {**flat_tx, "data": "0x123"}, {**flat_tx, "gasPrice": 0}, {**flat_tx, "gasLimit": True}, {**nested, "owner": CUSTOM_VALIDATOR},
    ):
        with pytest.raises(ValueError):
            sign_rain_transaction(bad, KEY_HEX)  # type: ignore[arg-type]


def _myriad_adapter(transport: httpx.BaseTransport | None = None, rpc_transport: httpx.BaseTransport | None = None) -> MyriadDirectAdapter:
    return MyriadDirectAdapter(
        private_key_hex=KEY_HEX, api_key="myriad-test-key", api_secret="myriad-test-secret",
        now_ms=lambda: NOW_MS, transport=transport, rpc_transport=rpc_transport,
    )


def test_myriad_direct_orderbook_balances_and_hmac_submit_cancel() -> None:
    account = pytest.importorskip("eth_account").Account
    seen_rpc: list[dict[str, Any]] = []
    placed_hash_box: list[str] = []

    def api_handler(request: httpx.Request) -> httpx.Response:
        if request.method == "GET" and request.url.path == "/markets/42/orderbook":
            assert dict(request.url.params) == {"network_id": "56", "outcome": "0"}
            return _json_resp(200, {"data": {
                "bids": [[str(45 * 10**16), str(10 * 10**18)], [str(52 * 10**16), str(5 * 10**18)]],
                "asks": [{"price": str(60 * 10**16), "amount": str(8 * 10**18)}, {"price": str(55 * 10**16), "size": str(3 * 10**18)}],
            }})
        if request.method == "POST" and request.url.path == "/orders":
            raw_body = request.content.decode("utf-8")
            exp = build_myriad_hmac_headers(api_key="myriad-test-key", api_secret="myriad-test-secret", method="POST", path_with_query="/orders", timestamp_seconds=NOW_MS // 1000, raw_body=raw_body)
            assert request.headers["x-api-signature"] == exp["x-api-signature"]
            body = json.loads(raw_body)
            assert body["network_id"] == MYRIAD_BNB_CHAIN_ID
            order_hash = "0x" + myriad_order_digest(body["order"]).hex()
            placed_hash_box.append(order_hash)
            return _json_resp(200, {"data": {"orderHash": order_hash, "status": "open"}})
        if request.method == "DELETE" and request.url.path.startswith("/orders/"):
            order_hash = request.url.path.split("/")[-1]
            exp = build_myriad_hmac_headers(api_key="myriad-test-key", api_secret="myriad-test-secret", method="DELETE", path_with_query=f"/orders/{order_hash}", timestamp_seconds=NOW_MS // 1000, raw_body=request.content.decode("utf-8"))
            assert request.headers["x-api-signature"] == exp["x-api-signature"]
            return _json_resp(200, {"data": {"orderHash": order_hash, "status": "cancelled"}})
        return _json_resp(404, {"error": "not found"})

    def rpc_handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        seen_rpc.append(body)
        if body["method"] == "eth_chainId":
            return _json_resp(200, {"jsonrpc": "2.0", "id": 1, "result": "0x38"})
        to_addr = body["params"][0]["to"].lower()
        if to_addr == MYRIAD_USDT_ADDRESS.lower():
            return _json_resp(200, {"jsonrpc": "2.0", "id": 1, "result": hex(125 * 10**18)})
        if to_addr == MYRIAD_USD1_ADDRESS.lower():
            return _json_resp(200, {"jsonrpc": "2.0", "id": 1, "result": hex(42_500_000_000_000_000_000)})
        return _json_resp(200, {"jsonrpc": "2.0", "id": 1, "error": {"message": "unknown"}})

    adapter = _myriad_adapter(httpx.MockTransport(api_handler), httpx.MockTransport(rpc_handler))
    try:
        assert adapter.address.lower() == account.from_key(KEY_HEX).address.lower()
        book = adapter.fetch_orderbook("myriad:ob:56:42", "myriad:ob:56:42:0")
        assert book["bids"] == [{"price": 0.52, "size": 5.0}, {"price": 0.45, "size": 10.0}]
        assert book["asks"] == [{"price": 0.55, "size": 3.0}, {"price": 0.60, "size": 8.0}]
        balances = adapter.fetch_balances()
        assert [(b["currency"], b["total"]) for b in balances] == [("USDT", 125.0), ("USD1", 42.5)]
        assert len(seen_rpc) == 3
        order = DirectOrder("cid-1", "myriad:ob:56:42", "myriad:ob:56:42:0", "buy", 0.52, 10)
        spec = MarketExecutionSpecPayload(1, "myriad", "myriad:ob:56:42", "myriad:ob:56:42:0", MYRIAD_EXCHANGE_ADDRESS, "0.01", "1", 0, False, 0, NOW_MS, NOW_MS + 60_000, 1)
        placed = adapter.submit_order(order, spec, salt=77)
        assert placed.accepted is True and placed.venue_order_id == placed_hash_box[0]
        assert adapter.cancel_order(placed.venue_order_id) is True
        with pytest.raises(TypeError):
            pickle.dumps(adapter)
    finally:
        adapter.close()
    with pytest.raises(RuntimeError):
        adapter.fetch_orderbook(42, 0)


def test_myriad_direct_fail_closed_boundaries() -> None:
    with pytest.raises(ValueError) as exc:
        MyriadDirectAdapter(private_key_hex="bad-secret-key", api_key="k", api_secret="s")
    assert "bad-secret-key" not in str(exc.value)
    with pytest.raises(ValueError):
        MyriadDirectAdapter(private_key_hex=KEY_HEX, api_key="k", api_secret="s", origin="http://evil.example")

    bad_chain = httpx.MockTransport(lambda req: _json_resp(200, {"jsonrpc": "2.0", "id": 1, "result": "0x1"}))
    bad_http = httpx.MockTransport(lambda req: httpx.Response(302, headers={"location": "https://evil.example"}))
    adapter = _myriad_adapter(bad_http, bad_chain)
    try:
        with pytest.raises(ValidationError):
            adapter.fetch_balances()
        with pytest.raises(NetworkError):
            adapter.fetch_orderbook(42, 0)
        with pytest.raises(ValueError):
            adapter.parse_order(VenueResponse(500, b"{}"))
        with pytest.raises(ValueError):
            adapter.sign_cancel("not-a-hash")
    finally:
        adapter.close()


def test_pascal_account_client_all_four_reads_and_errors() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == f"/api/v1/accounts/{SOL_OWNER}":
            return _json_resp(200, {"status": "success", "server_time_ms": str(NOW_MS), "data": {
                "collateral_usd": "250.50",
                "positions": [
                    {"symbol": "MKT-B", "size": "-5", "average_entry_price": "0.4", "mark_price": "0.35", "unrealized_pnl_usd": "0.25", "realized_pnl_usd": "0"},
                    {"symbol": "MKT-A", "size": "10", "average_entry_price": "0.5", "mark_price": "0.6", "unrealized_pnl_usd": "1.0", "realized_pnl_usd": "0.5"},
                ],
                "orders": [{"id": "1001", "symbol": "MKT-A", "side": "BID", "type": "LIMIT", "price": "0.45", "size_original": "10", "size_filled": "2", "size_remaining": "8", "place_ts_ms": str(NOW_MS), "update_ts_ms": str(NOW_MS)}],
            }})
        if request.url.path == f"/api/v1/accounts/{SOL_OWNER}/fills":
            return _json_resp(200, {"status": "success", "server_time_ms": str(NOW_MS), "data": {
                "items": [{"trade_id": "55", "order_id": "1001", "symbol": "MKT-A", "side": "ASK", "fill_price": "0.55", "fill_size": "2", "fee_usd": "0.02", "trade_ts_ms": str(NOW_MS)}],
                "next_cursor": "cur-2",
            }})
        return _json_resp(503, {"status": "error"})

    client = PascalAccountClient(transport=httpx.MockTransport(handler))
    bal = client.fetch_balances(SOL_OWNER)
    assert bal["rows"][0]["currency"] == "USDC" and bal["rows"][0]["available"] == 250.5
    p1 = client.fetch_positions(SOL_OWNER, limit=1)
    assert len(p1["rows"]) == 1 and p1["rows"][0]["marketId"] == "MKT-A" and p1["nextCursor"] is not None
    p2 = client.fetch_positions(SOL_OWNER, limit=1, cursor=p1["nextCursor"])
    assert p2["rows"][0]["marketId"] == "MKT-B" and p2["rows"][0]["side"] == "short" and p2["nextCursor"] is None
    assert client.fetch_open_orders(SOL_OWNER)["rows"][0]["remainingSize"] == 8
    fills = client.fetch_fills(SOL_OWNER)
    assert fills["rows"][0]["fillId"] == "55" and fills["nextCursor"] == "cur-2"

    with pytest.raises(ValidationError):
        client.fetch_fills(SOL_OWNER, cursor="cur-2")
    with pytest.raises(ValidationError):
        client.fetch_balances("bad!address")
    fw = PascalAccountClient(transport=httpx.MockTransport(lambda req: _json_resp(200, {"status": "success", "data": {"force_withdraw_initiated": True}})))
    with pytest.raises(PredictefyError) as exc:
        fw.fetch_balances(SOL_OWNER)
    assert exc.value.code == "FORCE_WITHDRAW_INITIATED"


def _encode_aggregate3_reply(items: list[tuple[bool, int]]) -> str:
    """ABI-encode Multicall3.aggregate3((bool success, bytes returnData)[]) return payload."""
    tuples: list[bytes] = []
    for ok, word in items:
        tuples.append(
            (1 if ok else 0).to_bytes(32, "big")
            + (64).to_bytes(32, "big")
            + (32).to_bytes(32, "big")
            + word.to_bytes(32, "big")
        )
    off = len(tuples) * 32
    offsets = []
    for tup in tuples:
        offsets.append(off.to_bytes(32, "big"))
        off += len(tup)
    body = (32).to_bytes(32, "big") + len(tuples).to_bytes(32, "big") + b"".join(offsets) + b"".join(tuples)
    return "0x" + body.hex()


def _rain_log(
    event_name: str,
    pool_addr: str,
    words: list[int],
    indexed_addrs: list[str],
    *,
    block: int = 100,
    log_index: int = 0,
    tx_hash: str | None = None,
) -> dict[str, Any]:
    return {
        "address": pool_addr,
        "topics": [_EVENT_TOPICS[event_name]] + ["0x" + ("0" * 24) + a[2:].lower() for a in indexed_addrs],
        "data": "0x" + b"".join(w.to_bytes(32, "big") for w in words).hex(),
        "blockNumber": hex(block),
        "logIndex": hex(log_index),
        "transactionHash": tx_hash or ("0x" + f"{block:032x}{log_index:032x}"),
        "removed": False,
    }


def test_rain_account_client_all_four_reads_and_errors() -> None:
    pool_v2_addr = "0x769949c6b3ecb459e6ef3d001b1e728855cebd7a"
    pool_v1_addr = "0x3333333333333333333333333333333333333333"
    other_addr = "0x4444444444444444444444444444444444444444"
    seen_paths: list[str] = []

    pool_v2 = {
        "_id": "pool-v2-1",
        "contractAddress": pool_v2_addr,
        "question": "Will BTC hit 100k?",
        "subPools": [
            {
                "subPoolIndex": 1,
                "question": "Yes",
                "options": [
                    {"choiceIndex": 1, "optionName": "Yes"},
                    {"choiceIndex": 2, "optionName": "No"},
                ],
            }
        ],
        "token": {"tokenDecimals": 6},
    }
    pool_v1 = {
        "_id": "pool-v1-1",
        "contractAddress": pool_v1_addr,
        "options": [{"choiceIndex": 1, "optionName": "Yes"}],
        "token": {"tokenDecimals": 6},
    }

    def api_handler(request: httpx.Request) -> httpx.Response:
        seen_paths.append(request.url.path)
        assert not request.url.path.startswith("/users/"), f"Unexpected unverified route: {request.url.path}"
        if request.url.path == "/pools/public-pools":
            live_only = request.url.params.get("status") == "Live"
            pools = [pool_v2, pool_v1] if live_only else [pool_v2]
            return _json_resp(200, {"statusCode": 200, "data": {"pools": pools, "count": len(pools), "pages": 1}})
        return _json_resp(404, {"error": "not found"})

    def rpc_handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        method = body["method"]
        if method == "eth_chainId":
            return _json_resp(200, {"jsonrpc": "2.0", "id": 1, "result": hex(RAIN_ARBITRUM_CHAIN_ID)})
        if method == "eth_blockNumber":
            return _json_resp(200, {"jsonrpc": "2.0", "id": 1, "result": hex(500_000)})
        if method == "eth_call":
            target = body["params"][0]["to"].lower()
            if target == MULTICALL3_ADDRESS.lower():
                # 3 holdings x 3 getters = 9 words:
                # V2 yes: 12.5 shares, 2.0 in escrow, 0 funds -> held=12.5 (no double-count)
                # V2 no: 0 shares -> skipped
                # V1 yes: 4.0 votes, 1.5 votesInEscrow, 0 amountInEscrow -> held=5.5
                return _json_resp(200, {"jsonrpc": "2.0", "id": 1, "result": _encode_aggregate3_reply([
                    (True, 12_500_000), (True, 2_000_000), (True, 0),
                    (True, 0), (True, 0), (True, 0),
                    (True, 4_000_000), (True, 1_500_000), (True, 0),
                ])})
            val = 50_000_000 if target.endswith("fcbb9") else 25_500_000
            return _json_resp(200, {"jsonrpc": "2.0", "id": 1, "result": hex(val)})
        if method == "eth_getLogs":
            topics = body["params"][0]["topics"]
            first_topics = set(topics[0])
            if _EVENT_TOPICS["PlaceBuyOrder"] in first_topics:
                # Open order #9 placed for 10.0 @ 0.40, partially filled 3.0; order #10 placed then canceled.
                logs = [
                    _rain_log("PlaceBuyOrder", pool_v2_addr, [1, 40 * 10**16, 10_000_000, 9], [EVM_USER], block=499_900, log_index=1),
                    _rain_log("ExecuteBuyOrder", pool_v2_addr, [1, 40 * 10**16, 7_500_000, 3_000_000, 9], [EVM_USER, other_addr], block=499_910, log_index=2),
                    _rain_log("PlaceSellOrder", pool_v2_addr, [1, 60 * 10**16, 5_000_000, 10], [EVM_USER], block=499_915, log_index=0),
                    _rain_log("CancelSellOrder", pool_v2_addr, [1, 5_000_000, 60 * 10**16, 10], [EVM_USER], block=499_920, log_index=0),
                ]
                return _json_resp(200, {"jsonrpc": "2.0", "id": 1, "result": logs})
            if len(topics) == 2:
                # Maker logs: EnterOption + Claim
                logs = [
                    _rain_log("EnterOption", pool_v2_addr, [1, 1_200_000, 3_000_000], [EVM_USER], block=499_905, log_index=1, tx_hash="0x" + "aa" * 32),
                    _rain_log("Claim", pool_v2_addr, [1, 0, 5_000_000, 5_000_000], [EVM_USER], block=499_950, log_index=0, tx_hash="0x" + "cc" * 32),
                ]
                return _json_resp(200, {"jsonrpc": "2.0", "id": 1, "result": logs})
            # Taker logs: ExecuteSellOrder where other_addr is maker (sell) -> EVM_USER as taker is buy
            logs = [
                _rain_log("ExecuteSellOrder", pool_v2_addr, [1, 45 * 10**16, 2_000_000, 900_000, 44], [other_addr, EVM_USER], block=499_930, log_index=3, tx_hash="0x" + "bb" * 32),
            ]
            return _json_resp(200, {"jsonrpc": "2.0", "id": 1, "result": logs})
        return _json_resp(500, {"error": "unexpected"})

    client = RainAccountClient(
        transport=httpx.MockTransport(api_handler),
        rpc_transport=httpx.MockTransport(rpc_handler),
        lookback_blocks=1000,
        log_block_span=1000,
    )
    assert [(r["currency"], r["total"]) for r in client.fetch_balances(EVM_USER)["rows"]] == [("USDT", 50.0), ("USDC", 25.5)]

    pos = client.fetch_positions(EVM_USER, limit=1)
    assert len(pos["rows"]) == 1 and pos["nextCursor"] is not None
    assert pos["rows"][0]["canonicalMarketId"] == "rain:v2:pool-v2-1"
    assert pos["rows"][0]["outcomeId"] == "rain:v2:pool-v2-1:1"
    assert pos["rows"][0]["side"] == "yes" and pos["rows"][0]["size"] == 12.5
    pos2 = client.fetch_positions(EVM_USER, limit=1, cursor=pos["nextCursor"])
    assert len(pos2["rows"]) == 1 and pos2["nextCursor"] is None
    assert pos2["rows"][0]["canonicalMarketId"] == "rain:v1:pool-v1-1" and pos2["rows"][0]["size"] == 5.5

    ords = client.fetch_open_orders(EVM_USER)
    assert len(ords["rows"]) == 1
    assert ords["rows"][0]["orderId"] == "rain:pool-v2-1:buy:9"
    assert ords["rows"][0]["limitPrice"] == 0.4 and ords["rows"][0]["originalSize"] == 10.0
    assert ords["rows"][0]["filledSize"] == 3.0 and ords["rows"][0]["remainingSize"] == 7.0

    fills = client.fetch_fills(EVM_USER)
    assert [f["txHash"] for f in fills["rows"]] == ["0x" + "cc" * 32, "0x" + "bb" * 32, "0x" + "aa" * 32]
    assert fills["rows"][0]["side"] is None and fills["rows"][0]["size"] is None
    assert fills["rows"][1]["side"] == "buy" and fills["rows"][1]["price"] == 0.45 and fills["rows"][1]["orderId"] == "44"
    assert fills["rows"][2]["side"] == "buy" and fills["rows"][2]["price"] is None and fills["rows"][2]["size"] == 3.0
    assert all(p == "/pools/public-pools" for p in seen_paths)

    with pytest.raises(ValidationError):
        client.fetch_positions("not-evm")
    with pytest.raises(ServerError):
        RainAccountClient(transport=httpx.MockTransport(lambda req: _json_resp(500, {}))).fetch_fills(EVM_USER)
    # Multicall revert must fail closed
    revert_rpc = httpx.MockTransport(lambda req: _json_resp(
        200, {"jsonrpc": "2.0", "id": 1, "result": hex(500_000) if json.loads(req.content)["method"] == "eth_blockNumber" else _encode_aggregate3_reply([(False, 0)] * 9)}
    ))
    with pytest.raises(NetworkError):
        RainAccountClient(transport=httpx.MockTransport(api_handler), rpc_transport=revert_rpc).fetch_positions(EVM_USER)


def test_gemini_account_client_transient_hmac_and_honest_balances() -> None:
    secret, seen_paths, seen_nonces = "super-secret-gemini-hmac", [], []

    def handler(request: httpx.Request) -> httpx.Response:
        seen_paths.append(request.url.path)
        assert request.method == "POST" and request.content == b""
        payload_b64 = request.headers["x-gemini-payload"]
        assert request.headers["x-gemini-signature"] == hmac.digest(secret.encode(), payload_b64.encode("ascii"), "sha384").hex()
        decoded = json.loads(base64.b64decode(payload_b64).decode())
        seen_nonces.append(decoded["nonce"])
        assert decoded["request"] == request.url.path and decoded["account"] == "primary"
        if request.url.path == "/v1/prediction-markets/positions":
            return _json_resp(200, {"positions": [
                {
                    "instrumentId": "inst-1",
                    "symbol": "GEMI-BTC",
                    "outcome": "yes",
                    "totalQuantity": "15.5",
                    "avgPrice": "0.52",
                    "unrealizedPnl": "1.20",
                    "realizedPl": "2.50",
                    "isLive": True,
                    "contractMetadata": {"eventTicker": "EVT-BTC"},
                },
                {
                    "instrumentId": "inst-2",
                    "symbol": "GEMI-ETH",
                    "outcome": "no",
                    "totalQuantity": "4",
                    "avgPrice": "0.40",
                    "realizedPl": "-1.60",
                    "resolutionSide": "yes",
                    "isLive": False,
                },
            ]})
        if request.url.path == "/v1/prediction-markets/orders/active":
            return _json_resp(200, {"orders": [{"orderId": 77, "symbol": "GEMI-BTC", "side": "buy", "outcome": "yes", "quantity": "10", "filledQuantity": "4", "price": "0.50", "status": "open", "createdAt": "2026-12-30T12:00:00Z"}]})
        if request.url.path == "/v1/prediction-markets/orders/history":
            return _json_resp(200, {"orders": [
                {"orderId": 78, "symbol": "GEMI-BTC", "side": "sell", "outcome": "no", "quantity": "5", "filledQuantity": "5", "price": "0.48", "avgExecutionPrice": "0.46", "status": "filled", "createdAt": "2026-12-30T11:00:00Z"},
                {"orderId": 80, "symbol": "GEMI-BTC", "side": "buy", "outcome": "yes", "quantity": "3", "filledQuantity": "3", "price": "0.55", "status": "filled", "createdAt": "2026-12-30T10:30:00Z"},
                {"orderId": 79, "symbol": "GEMI-BTC", "side": "buy", "outcome": "yes", "quantity": "5", "filledQuantity": "0", "price": "0.30", "status": "cancelled", "createdAt": "2026-12-30T10:00:00Z"},
            ]})
        return _json_resp(401, {"error": "unauthorized"})

    client = GeminiAccountClient(transport=httpx.MockTransport(handler), now_ms=lambda: NOW_MS)
    assert secret not in repr(vars(client))
    with pytest.raises(NotSupportedError):
        client.fetch_balances(api_key="gem-key", api_secret=secret, account="primary")
    pos = client.fetch_positions(api_key="gem-key", api_secret=secret, account="primary")["rows"]
    assert len(pos) == 2
    assert pos[0]["positionId"] == "inst-1" and pos[0]["size"] == 15.5
    assert pos[0]["avgEntryPrice"] == 0.52 and pos[0]["realizedPnl"] == 2.5 and pos[0]["status"] == "open"
    assert pos[0]["outcomeId"] == "GEMI:EVT-BTC:GEMI-BTC:yes" and pos[0]["markPrice"] is None
    assert pos[1]["status"] == "resolved" and pos[1]["realizedPnl"] == -1.6

    assert client.fetch_open_orders(api_key="gem-key", api_secret=secret, account="primary")["rows"][0]["remainingSize"] == 6.0
    fills = client.fetch_fills(api_key="gem-key", api_secret=secret, account="primary")["rows"]
    assert len(fills) == 2
    assert fills[0]["orderId"] == "78" and fills[0]["price"] == 0.46
    assert fills[0]["fillId"] is None and fills[0]["filledAt"] is None and fills[0]["fee"] is None
    # When avgExecutionPrice is absent, price stays None instead of fabricating from limit price.
    assert fills[1]["orderId"] == "80" and fills[1]["price"] is None and fills[1]["fillId"] is None and fills[1]["filledAt"] is None
    assert seen_paths == ["/v1/prediction-markets/positions", "/v1/prediction-markets/orders/active", "/v1/prediction-markets/orders/history"]
    # Default nonce_mode is incremental: strictly increasing even at identical clock ms.
    assert seen_nonces == [NOW_MS, NOW_MS + 1, NOW_MS + 2]

    # Explicit timestamp mode still uses seconds.
    ts_nonces: list[int] = []
    def ts_handler(request: httpx.Request) -> httpx.Response:
        ts_nonces.append(json.loads(base64.b64decode(request.headers["x-gemini-payload"]).decode())["nonce"])
        return _json_resp(200, {"positions": []})
    ts_client = GeminiAccountClient(transport=httpx.MockTransport(ts_handler), now_ms=lambda: NOW_MS, nonce_mode="timestamp")
    ts_client.fetch_positions(api_key="gem-key", api_secret=secret)
    ts_client.fetch_positions(api_key="gem-key", api_secret=secret)
    assert ts_nonces == [NOW_MS // 1000, NOW_MS // 1000]

    def boom(request: httpx.Request) -> httpx.Response:
        raise RuntimeError(f"leaked {secret}")

    with pytest.raises(NetworkError) as caught:
        GeminiAccountClient(transport=httpx.MockTransport(boom), now_ms=lambda: NOW_MS).fetch_positions(api_key="gem-key", api_secret=secret)
    assert secret not in str(caught.value)
    with pytest.raises(AuthenticationError):
        GeminiAccountClient(transport=httpx.MockTransport(lambda req: _json_resp(401, {})), now_ms=lambda: NOW_MS).fetch_positions(api_key="gem-key", api_secret=secret)
    with pytest.raises(ValidationError):
        client.fetch_positions(api_key="", api_secret=secret)


def test_myriad_account_client_all_four_reads_and_fail_closed() -> None:
    def api_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/portfolio"):
            assert request.headers["x-api-key"] == "m-key" and "x-api-signature" in request.headers
            return _json_resp(200, {"data": [{"marketId": "42", "networkId": 56, "tradingModel": "ob", "outcomeId": 0, "shares": "12.5", "avgPrice": "0.45", "profit": "1.2", "status": "open"}], "pagination": {"hasNext": True}})
        if request.url.path == "/orders":
            return _json_resp(200, {"data": [{"orderHash": "0x" + "11" * 32, "status": "open", "networkId": 56, "filledAmount": str(2 * 10**18), "createdAt": "2026-12-30T08:00:00Z", "order": {"trader": EVM_USER, "marketId": "42", "outcomeId": "0", "side": 0, "amount": str(10 * 10**18), "price": str(55 * 10**16)}}], "pagination": {"hasNext": False}})
        if request.url.path.endswith("/events"):
            return _json_resp(200, {"data": [
                {"action": "claim", "marketId": "42", "networkId": 56, "txId": "0x" + "cc" * 32, "shares": "5", "timestamp": 1786380000},
                {"action": "buy", "marketId": "42", "networkId": 56, "tradingModel": "ob", "outcomeId": 0, "txId": "0x" + "bb" * 32, "shares": "4", "timestamp": 1786380001},
                {"action": "buy", "marketId": "42", "networkId": 56, "tradingModel": "ob", "outcomeId": 0, "txId": "0x" + "bb" * 32, "shares": "6", "timestamp": 1786380001},
            ], "pagination": {"hasNext": False}})
        return _json_resp(429, {"error": "rate_limited"})

    def rpc_handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        if body["method"] == "eth_chainId":
            return _json_resp(200, {"jsonrpc": "2.0", "id": 1, "result": "0x38"})
        amt = 10 * 10**18 if body["params"][0]["to"].lower() == MYRIAD_USDT_ADDRESS.lower() else 5 * 10**18
        return _json_resp(200, {"jsonrpc": "2.0", "id": 1, "result": hex(amt)})

    client = MyriadAccountClient(transport=httpx.MockTransport(api_handler), rpc_transport=httpx.MockTransport(rpc_handler), now_ms=lambda: NOW_MS)
    assert [(r["currency"], r["total"]) for r in client.fetch_balances(EVM_USER)["rows"]] == [("USDT", 10.0), ("USD1", 5.0)]
    pos = client.fetch_positions(EVM_USER, api_key="m-key", api_secret="m-secret")
    assert pos["rows"][0]["canonicalMarketId"] == "myriad:ob:56:42" and pos["nextCursor"] is not None
    ords = client.fetch_open_orders(EVM_USER)
    assert ords["rows"][0]["limitPrice"] == 0.55 and ords["rows"][0]["remainingSize"] == 8.0
    fills = client.fetch_fills(EVM_USER)
    assert len(fills["rows"]) == 2 and fills["rows"][0]["fillId"] != fills["rows"][1]["fillId"]
    assert fills["rows"][0]["price"] is None and fills["rows"][0]["fee"] is None

    mismatch = MyriadAccountClient(transport=httpx.MockTransport(lambda req: _json_resp(200, {"data": [{"orderHash": "0x" + "11" * 32, "status": "open", "filledAmount": "0", "createdAt": "2026-12-30T08:00:00Z", "order": {"trader": CUSTOM_VALIDATOR, "marketId": "42", "outcomeId": "0", "side": 0, "amount": "1", "price": "1"}}]})))
    with pytest.raises(ValidationError):
        mismatch.fetch_open_orders(EVM_USER)
    with pytest.raises(ValidationError):
        client.fetch_positions(EVM_USER, api_secret="orphan-secret")
    with pytest.raises(RateLimitError):
        MyriadAccountClient(transport=httpx.MockTransport(lambda req: _json_resp(429, {}))).fetch_fills(EVM_USER)



def test_p1_01_myriad_requires_18_collateral_decimals() -> None:
    for bad_decimals in (0, 6, 17, 20, 36, True, "18"):
        with pytest.raises(ValueError):
            MyriadDirectAdapter(
                private_key_hex=KEY_HEX, api_key="k", api_secret="s",
                collateral_decimals=bad_decimals,  # type: ignore[arg-type]
                now_ms=lambda: NOW_MS,
            )
    adapter = MyriadDirectAdapter(
        private_key_hex=KEY_HEX, api_key="k", api_secret="s",
        collateral_decimals=18, now_ms=lambda: NOW_MS,
    )
    try:
        order = DirectOrder("cid-18", "myriad:ob:56:42", "myriad:ob:56:42:0", "buy", 0.50, 7)
        spec = MarketExecutionSpecPayload(1, "myriad", "myriad:ob:56:42", "myriad:ob:56:42:0", MYRIAD_EXCHANGE_ADDRESS, "0.01", "1", 0, False, 0, NOW_MS, NOW_MS + 60_000, 1)
        req = adapter.sign_order(order, spec, salt=5)
        assert req.body is not None
        assert json.loads(req.body)["order"]["amount"] == str(7 * 10**18)
    finally:
        adapter.close()


def test_p1_02_myriad_submit_order_rejects_unrelated_order_hash() -> None:
    unrelated_hash = "0x" + "fe" * 32
    order = DirectOrder("cid-hash", "myriad:ob:56:42", "myriad:ob:56:42:0", "buy", 0.50, 5)
    spec = MarketExecutionSpecPayload(1, "myriad", "myriad:ob:56:42", "myriad:ob:56:42:0", MYRIAD_EXCHANGE_ADDRESS, "0.01", "1", 0, False, 0, NOW_MS, NOW_MS + 60_000, 1)

    bad_transport = httpx.MockTransport(lambda req: _json_resp(200, {"data": {"orderHash": unrelated_hash, "status": "open"}}))
    adapter = _myriad_adapter(transport=bad_transport)
    try:
        with pytest.raises(ValueError):
            adapter.submit_order(order, spec, salt=101)
    finally:
        adapter.close()


def test_p1_03_myriad_cancel_reloads_and_verifies_after_eviction_and_restart() -> None:
    stored_orders: dict[str, dict[str, Any]] = {}
    calls: list[tuple[str, str]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append((request.method, request.url.path))
        if request.method == "POST" and request.url.path == "/orders":
            body = json.loads(request.content.decode("utf-8"))
            oh = "0x" + myriad_order_digest(body["order"]).hex()
            stored_orders[oh.lower()] = {"order": body["order"], "signature": body["signature"]}
            return _json_resp(200, {"data": {"orderHash": oh, "status": "open"}})
        if request.method == "GET" and request.url.path.startswith("/orders/"):
            oh = request.url.path.split("/")[-1]
            exp = build_myriad_hmac_headers(
                api_key="myriad-test-key", api_secret="myriad-test-secret",
                method="GET", path_with_query=request.url.path,
                timestamp_seconds=NOW_MS // 1000, raw_body=None,
            )
            assert request.headers["x-api-signature"] == exp["x-api-signature"]
            saved = stored_orders[oh.lower()]
            return _json_resp(200, {"data": {"orderHash": oh, "networkId": MYRIAD_BNB_CHAIN_ID, "status": "open", "order": saved["order"], "signature": saved["signature"]}})
        if request.method == "DELETE" and request.url.path.startswith("/orders/"):
            oh = request.url.path.split("/")[-1]
            body = json.loads(request.content.decode("utf-8"))
            assert ("0x" + myriad_order_digest(body["order"]).hex()).lower() == oh.lower()
            assert body["signature"].lower() == stored_orders[oh.lower()]["signature"].lower()
            return _json_resp(200, {"data": {"orderHash": oh, "status": "cancelled"}})
        return _json_resp(404, {"error": "not found"})

    spec = MarketExecutionSpecPayload(1, "myriad", "myriad:ob:56:42", "myriad:ob:56:42:0", MYRIAD_EXCHANGE_ADDRESS, "0.01", "1", 0, False, 0, NOW_MS, NOW_MS + 60_000, 1)
    adapter = MyriadDirectAdapter(
        private_key_hex=KEY_HEX, api_key="myriad-test-key", api_secret="myriad-test-secret",
        max_cached_orders=1, now_ms=lambda: NOW_MS, transport=httpx.MockTransport(handler),
    )
    try:
        res1 = adapter.submit_order(DirectOrder("c1", "myriad:ob:56:42", "myriad:ob:56:42:0", "buy", 0.50, 5), spec, salt=11)
        res2 = adapter.submit_order(DirectOrder("c2", "myriad:ob:56:42", "myriad:ob:56:42:0", "buy", 0.51, 6), spec, salt=12)
        assert res1.venue_order_id and res2.venue_order_id
        # Order 1 was evicted by max_cached_orders=1 -> must reload via GET /orders/{hash} then DELETE.
        assert adapter.cancel_order(res1.venue_order_id) is True
        assert ("GET", f"/orders/{res1.venue_order_id}") in calls
        assert ("DELETE", f"/orders/{res1.venue_order_id}") in calls
    finally:
        adapter.close()

    # Fresh adapter instance (process restart, empty cache) can cancel order 2 via reload.
    restarted = MyriadDirectAdapter(
        private_key_hex=KEY_HEX, api_key="myriad-test-key", api_secret="myriad-test-secret",
        now_ms=lambda: NOW_MS, transport=httpx.MockTransport(handler),
    )
    try:
        assert restarted.cancel_order(res2.venue_order_id) is True
    finally:
        restarted.close()

    # Tampered reload payload (different amount -> digest mismatch) must fail closed BEFORE DELETE.
    delete_called: list[bool] = []
    def tampered_handler(request: httpx.Request) -> httpx.Response:
        if request.method == "DELETE":
            delete_called.append(True)
        saved = stored_orders[res1.venue_order_id.lower()]
        bad_order = {**saved["order"], "amount": str(999 * 10**18)}
        return _json_resp(200, {"data": {"orderHash": res1.venue_order_id, "networkId": 56, "order": bad_order, "signature": saved["signature"]}})

    tampered_adapter = _myriad_adapter(transport=httpx.MockTransport(tampered_handler))
    try:
        with pytest.raises(ValueError):
            tampered_adapter.cancel_order(res1.venue_order_id)
        assert not delete_called
    finally:
        tampered_adapter.close()


def test_p1_08_myriad_fills_preserve_tx_counts_and_dedup_overlap_across_pages() -> None:
    shared_tx = "0x" + "dd" * 32
    ev1 = {"action": "buy", "marketId": "42", "networkId": 56, "tradingModel": "ob", "outcomeId": 0, "txId": shared_tx, "shares": "4", "timestamp": 1786380010}
    ev2 = {"action": "buy", "marketId": "42", "networkId": 56, "tradingModel": "ob", "outcomeId": 0, "txId": shared_tx, "shares": "6", "timestamp": 1786380010}
    ev3 = {"action": "sell", "marketId": "42", "networkId": 56, "tradingModel": "ob", "outcomeId": 0, "txId": "0x" + "ee" * 32, "shares": "2", "timestamp": 1786380005}

    # Case A: Same txId split across page 1 and page 2 -> must produce distinct fillIds.
    def cross_page_handler(request: httpx.Request) -> httpx.Response:
        page = int(request.url.params["page"])
        if page == 1:
            return _json_resp(200, {"data": [ev1], "pagination": {"hasNext": True, "total": 2}})
        return _json_resp(200, {"data": [ev2], "pagination": {"hasNext": False, "total": 2}})

    client_a = MyriadAccountClient(transport=httpx.MockTransport(cross_page_handler), now_ms=lambda: NOW_MS)
    p1 = client_a.fetch_fills(EVM_USER, limit=1)
    assert len(p1["rows"]) == 1 and p1["rows"][0]["fillId"] == shared_tx and p1["nextCursor"] is not None
    p2 = client_a.fetch_fills(EVM_USER, limit=1, cursor=p1["nextCursor"])
    assert len(p2["rows"]) == 1 and p2["rows"][0]["fillId"] != shared_tx and p2["rows"][0]["fillId"].endswith(":2")

    # Case B: Overlapping page when total grows by 1 between page 1 and page 2.
    def total_shift_handler(request: httpx.Request) -> httpx.Response:
        page = int(request.url.params["page"])
        if page == 1:
            return _json_resp(200, {"data": [ev1, ev2], "pagination": {"hasNext": True, "total": 3}})
        # New event shifted ev2 into page 2 slot 0; total grew 3 -> 4 so overlap=1 skips ev2.
        return _json_resp(200, {"data": [ev2, ev3], "pagination": {"hasNext": False, "total": 4}})

    client_b = MyriadAccountClient(transport=httpx.MockTransport(total_shift_handler), now_ms=lambda: NOW_MS)
    bp1 = client_b.fetch_fills(EVM_USER, limit=2)
    bp2 = client_b.fetch_fills(EVM_USER, limit=2, cursor=bp1["nextCursor"])
    assert [r["fillId"] for r in bp2["rows"]] == ["0x" + "ee" * 32]

    # Case C: Overlapping page without pagination.total falls back to boundary fingerprint.
    def boundary_handler(request: httpx.Request) -> httpx.Response:
        page = int(request.url.params["page"])
        if page == 1:
            return _json_resp(200, {"data": [ev1, ev2], "pagination": {"hasNext": True}})
        return _json_resp(200, {"data": [ev2, ev3], "pagination": {"hasNext": False}})

    client_c = MyriadAccountClient(transport=httpx.MockTransport(boundary_handler), now_ms=lambda: NOW_MS)
    cp1 = client_c.fetch_fills(EVM_USER, limit=2)
    cp2 = client_c.fetch_fills(EVM_USER, limit=2, cursor=cp1["nextCursor"])
    assert [r["fillId"] for r in cp2["rows"]] == ["0x" + "ee" * 32]


def test_p1_09_rain_signing_forbids_top_level_overwrite_of_nested_tx() -> None:
    account = pytest.importorskip("eth_account").Account
    eoa = account.from_key(KEY_HEX).address
    calldata = "0xdeadbeef0000000000000000000000000000000000000000000000000000000000000001"
    base_nested = {
        "venue": "rain", "chainId": RAIN_ARBITRUM_CHAIN_ID, "owner": eoa,
        "tx": {"to": RAIN_POOL, "data": calldata, "value": "0"},
        "nonce": 7, "gasPrice": "100000000", "gasLimit": "250000",
    }
    baseline = sign_rain_transaction(base_nested, KEY_HEX)
    # Matching top-level to/data/value is allowed and yields identical bytes.
    assert sign_rain_transaction({**base_nested, "to": RAIN_POOL.upper().replace("0X", "0x"), "data": calldata, "value": 0}, KEY_HEX) == baseline

    # Any conflicting top-level to/data/value MUST fail closed.
    for bad in (
        {**base_nested, "to": CUSTOM_VALIDATOR},
        {**base_nested, "data": "0x12345678"},
        {**base_nested, "value": "1"},
        {**base_nested, "tx": {"to": RAIN_POOL, "data": calldata}},  # missing value in nested tx
        {**base_nested, "transaction": base_nested["tx"]},  # both tx and transaction
    ):
        with pytest.raises(ValueError):
            sign_rain_transaction(bad, KEY_HEX)


def test_p1_10_xo_signing_verifies_every_order_field_against_message() -> None:
    unsigned = _xo_unsigned()
    with_order = {**unsigned, "order": dict(unsigned["message"])}
    assert sign_xo_smart_account_order(with_order, KEY_HEX) == sign_xo_smart_account_order(unsigned, KEY_HEX)

    mutations = {
        "salt": "999999",
        "maker": CUSTOM_VALIDATOR,
        "signer": CUSTOM_VALIDATOR,
        "beneficiary": SMART_ACCOUNT,
        "tokenId": "2002",
        "makerAmount": "600000",
        "takerAmount": "2000000",
        "expiration": "12345",
        "nonce": "1",
        "identifier": "0x" + "11" * 16,
        "metadata": "0x" + "22" * 32,
        "side": 1,
        "signatureType": 0,
    }
    for field, wrong_val in mutations.items():
        bad_order = {**unsigned["message"], field: wrong_val}
        with pytest.raises(ValueError, match=field):
            sign_xo_smart_account_order({**unsigned, "order": bad_order}, KEY_HEX)

    missing_field = dict(unsigned["message"])
    missing_field.pop("tokenId")
    with pytest.raises(ValueError, match="missing required"):
        sign_xo_smart_account_order({**unsigned, "order": missing_field}, KEY_HEX)


def test_p1_11_and_12_pascal_envelope_isolation_and_payload_bytes_kwarg() -> None:
    ed_mod = pytest.importorskip("cryptography.hazmat.primitives.asymmetric.ed25519")
    from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

    priv = ed_mod.Ed25519PrivateKey.from_private_bytes(KEY_BYTES)
    signer_b58 = _b58_encode(priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw))
    place_bytes = encode_pascal_place_permit({
        "recvWindowMs": 5000, "clientTsMs": NOW_MS, "owner": signer_b58, "signer": signer_b58,
        "size": 25, "priceMicros": 550_000, "clientOrderId": 987654321, "expiresAtMs": 0,
        "symbol": "BTC-100K-DEC", "side": "BID", "orderType": "LIMIT", "tif": "GTC",
        "postOnly": True, "reduceOnly": False, "allowMissingReplace": False, "replaceWithOpenSize": False,
    })
    # P1 #12: Backwards-compatible payload_bytes= keyword AND unsigned= keyword both work.
    sig_pos = sign_pascal_permit(place_bytes, KEY_BYTES)
    assert sign_pascal_permit(payload_bytes=place_bytes, ed25519_private_key=KEY_BYTES) == sig_pos
    assert sign_pascal_permit(unsigned=place_bytes, ed25519_private_key=KEY_BYTES) == sig_pos
    with pytest.raises(ValueError):
        sign_pascal_permit(payload_bytes=place_bytes, unsigned=place_bytes, ed25519_private_key=KEY_BYTES)

    # P1 #11: Conflicting size in envelope MUST NOT override request.size, even if permit encodes 999.
    tampered_bytes = encode_pascal_place_permit({
        "recvWindowMs": 5000, "clientTsMs": NOW_MS, "owner": signer_b58, "signer": signer_b58,
        "size": 999, "priceMicros": 550_000, "clientOrderId": 987654321, "expiresAtMs": 0,
        "symbol": "BTC-100K-DEC", "side": "BID", "orderType": "LIMIT", "tif": "GTC",
        "postOnly": True, "reduceOnly": False, "allowMissingReplace": False, "replaceWithOpenSize": False,
    })
    clean_env = {"client_ts_ms": str(NOW_MS), "recv_window_ms": "5000", "owner": signer_b58, "signer": signer_b58, "signature": None}
    poisoned_env = {**clean_env, "size": "999"}
    base_req = {
        "client_order_id": "987654321", "symbol": "BTC-100K-DEC", "side": "BID", "price": "0.550000",
        "size": "25", "tif": "GTC", "post_only": True, "reduce_only": False,
        "allow_missing_replace": False, "replace_with_open_size": False, "auth": clean_env,
    }
    poisoned_artifact = {
        "venue": "pascal", "buildVersion": 1, "permitVersion": 1, "deploymentId": 3, "commandType": 1,
        "permit": base64.b64encode(tampered_bytes).decode("ascii"), "message": tampered_bytes.hex(),
        "envelope": poisoned_env, "request": base_req,
    }
    with pytest.raises(ValueError, match="only authentication fields"):
        sign_pascal_permit(poisoned_artifact, KEY_BYTES)

    # Extra non-auth field in request.auth or auth field leaked to top-level request also rejected.
    valid_artifact = {
        "venue": "pascal", "buildVersion": 1, "permitVersion": 1, "deploymentId": 3, "commandType": 1,
        "permit": base64.b64encode(place_bytes).decode("ascii"), "message": place_bytes.hex(),
        "envelope": clean_env, "request": base_req,
    }
    assert sign_pascal_permit(unsigned=valid_artifact, ed25519_private_key=KEY_BYTES) == sig_pos
    with pytest.raises(ValueError, match="only authentication fields"):
        sign_pascal_permit({**valid_artifact, "request": {**base_req, "auth": {**clean_env, "size": "999"}}}, KEY_BYTES)
    with pytest.raises(ValueError, match="request.auth only"):
        sign_pascal_permit({**valid_artifact, "request": {**base_req, "signer": signer_b58}}, KEY_BYTES)


def test_r2_p1_01_rain_v2_six_field_placement_events_with_option_side() -> None:
    pool_bin_addr = "0x769949c6b3ecb459e6ef3d001b1e728855cebd7a"
    pool_multi_addr = "0x5555555555555555555555555555555555555555"
    other_addr = "0x4444444444444444444444444444444444444444"
    pool_bin = {
        "_id": "pool-v2-bin", "contractAddress": pool_bin_addr, "question": "Will ETH hit 5k?",
        "subPools": [{"subPoolIndex": 1, "question": "Yes", "options": [{"choiceIndex": 1, "optionName": "Yes"}, {"choiceIndex": 2, "optionName": "No"}]}],
        "token": {"tokenDecimals": 6},
    }
    pool_multi = {
        "_id": "pool-v2-multi", "contractAddress": pool_multi_addr, "question": "Winner?",
        "subPools": [
            {"subPoolIndex": 1, "question": "Alice", "options": [{"choiceIndex": 1, "optionName": "Yes"}, {"choiceIndex": 2, "optionName": "No"}]},
            {"subPoolIndex": 2, "question": "Bob", "options": [{"choiceIndex": 1, "optionName": "Yes"}, {"choiceIndex": 2, "optionName": "No"}]},
        ],
        "token": {"tokenDecimals": 6},
    }
    expected_v2_buy = "0x" + sdk.native_signer.keccak256(b"PlaceBuyOrder(uint256,uint8,uint256,uint256,uint256,address)").hex()
    expected_v2_sell = "0x" + sdk.native_signer.keccak256(b"PlaceSellOrder(uint256,uint8,uint256,uint256,uint256,address)").hex()
    assert _EVENT_TOPICS["PlaceBuyOrderV2"] == expected_v2_buy
    assert _EVENT_TOPICS["PlaceSellOrderV2"] == expected_v2_sell

    seen_topic0: list[set[str]] = []

    def api_handler(request: httpx.Request) -> httpx.Response:
        return _json_resp(200, {"statusCode": 200, "data": {"pools": [pool_bin, pool_multi], "count": 2, "pages": 1}})

    def rpc_handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        if body["method"] == "eth_blockNumber":
            return _json_resp(200, {"jsonrpc": "2.0", "id": 1, "result": hex(600_000)})
        if body["method"] == "eth_getLogs":
            topic0 = set(body["params"][0]["topics"][0])
            seen_topic0.append(topic0)
            assert {expected_v2_buy, expected_v2_sell, _EVENT_TOPICS["PlaceBuyOrder"], _EVENT_TOPICS["PlaceSellOrder"]} <= topic0
            logs = [
                # V2 binary YES buy (option=1, optionSide=1, price=0.35, amount=10.0, id=101), partially filled 2.5
                _rain_log("PlaceBuyOrderV2", pool_bin_addr, [1, 1, 35 * 10**16, 10_000_000, 101], [EVM_USER], block=599_900, log_index=1),
                _rain_log("ExecuteBuyOrder", pool_bin_addr, [1, 35 * 10**16, 7_142_857, 2_500_000, 101], [EVM_USER, other_addr], block=599_910, log_index=1),
                # V2 binary NO sell (option=1, optionSide=2, price=0.62, amount=4.0, id=102)
                _rain_log("PlaceSellOrderV2", pool_bin_addr, [1, 2, 62 * 10**16, 4_000_000, 102], [EVM_USER], block=599_915, log_index=2),
                # V2 binary buy placed then canceled (id=103)
                _rain_log("PlaceBuyOrderV2", pool_bin_addr, [1, 2, 40 * 10**16, 5_000_000, 103], [EVM_USER], block=599_920, log_index=0),
                _rain_log("CancelBuyOrder", pool_bin_addr, [1, 5_000_000, 40 * 10**16, 103], [EVM_USER], block=599_925, log_index=0),
                # V2 multi-subpool YES buy on option 2 -> rain:v2:pool-v2-multi:2; NO sell on option 2 -> outcomeId None
                _rain_log("PlaceBuyOrderV2", pool_multi_addr, [2, 1, 50 * 10**16, 6_000_000, 201], [EVM_USER], block=599_930, log_index=0),
                _rain_log("PlaceSellOrderV2", pool_multi_addr, [2, 2, 55 * 10**16, 3_000_000, 202], [EVM_USER], block=599_935, log_index=0),
            ]
            return _json_resp(200, {"jsonrpc": "2.0", "id": 1, "result": logs})
        return _json_resp(500, {"error": "unexpected"})

    client = RainAccountClient(
        transport=httpx.MockTransport(api_handler), rpc_transport=httpx.MockTransport(rpc_handler),
        lookback_blocks=1000, log_block_span=1000,
    )
    rows = client.fetch_open_orders(EVM_USER)["rows"]
    assert seen_topic0
    by_id = {r["orderId"]: r for r in rows}
    assert set(by_id) == {
        "rain:pool-v2-bin:buy:101", "rain:pool-v2-bin:sell:102",
        "rain:pool-v2-multi:buy:201", "rain:pool-v2-multi:sell:202",
    }
    assert by_id["rain:pool-v2-bin:buy:101"]["outcomeId"] == "rain:v2:pool-v2-bin:1"
    assert by_id["rain:pool-v2-bin:buy:101"]["filledSize"] == 2.5 and by_id["rain:pool-v2-bin:buy:101"]["remainingSize"] == 7.5
    assert by_id["rain:pool-v2-bin:buy:101"]["raw"]["optionSide"] == 1
    assert by_id["rain:pool-v2-bin:sell:102"]["outcomeId"] == "rain:v2:pool-v2-bin:2"
    assert by_id["rain:pool-v2-bin:sell:102"]["raw"]["optionSide"] == 2
    assert by_id["rain:pool-v2-multi:buy:201"]["outcomeId"] == "rain:v2:pool-v2-multi:2"
    assert by_id["rain:pool-v2-multi:sell:202"]["outcomeId"] is None

    # Invalid V2 optionSide (0, 3, or out-of-uint8 256) must fail closed.
    for bad_side in (0, 3, 256):
        bad_rpc = httpx.MockTransport(lambda req, s=bad_side: _json_resp(
            200,
            {"jsonrpc": "2.0", "id": 1, "result": hex(600_000) if json.loads(req.content)["method"] == "eth_blockNumber" else [
                _rain_log("PlaceBuyOrderV2", pool_bin_addr, [1, s, 50 * 10**16, 1_000_000, 999], [EVM_USER], block=599_990, log_index=0)
            ]},
        ))
        bad_client = RainAccountClient(
            transport=httpx.MockTransport(api_handler), rpc_transport=bad_rpc,
            lookback_blocks=1000, log_block_span=1000,
        )
        with pytest.raises(ValidationError, match="optionSide"):
            bad_client.fetch_open_orders(EVM_USER)


def test_r2_p1_02_pascal_rejects_noncanonical_and_conflicting_price_fields() -> None:
    ed_mod = pytest.importorskip("cryptography.hazmat.primitives.asymmetric.ed25519")
    from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

    priv = ed_mod.Ed25519PrivateKey.from_private_bytes(KEY_BYTES)
    signer_b58 = _b58_encode(priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw))
    base_params = {
        "recvWindowMs": 5000, "clientTsMs": NOW_MS, "owner": signer_b58, "signer": signer_b58,
        "size": 25, "priceMicros": 900_000, "clientOrderId": 987654321, "expiresAtMs": 0,
        "symbol": "BTC-100K-DEC", "side": "BID", "orderType": "LIMIT", "tif": "GTC",
        "postOnly": True, "reduceOnly": False, "allowMissingReplace": False, "replaceWithOpenSize": False,
    }
    permit_90 = encode_pascal_place_permit(base_params)
    env = {"client_ts_ms": str(NOW_MS), "recv_window_ms": "5000", "owner": signer_b58, "signer": signer_b58, "signature": None}
    base_req = {
        "client_order_id": "987654321", "symbol": "BTC-100K-DEC", "side": "BID", "price": "0.100000",
        "size": "25", "tif": "GTC", "post_only": True, "reduce_only": False,
        "allow_missing_replace": False, "replace_with_open_size": False, "auth": env,
    }
    # Artifact displaying price=0.100000 while smuggling priceMicros=900000 matching permit bytes MUST be refused.
    for extra in ({"priceMicros": "900000"}, {"price_micros": "900000"}, {"clientOrderId": "111"}, {"unknownField": "x"}):
        smuggled = {
            "venue": "pascal", "buildVersion": 1, "permitVersion": 1, "deploymentId": 3, "commandType": 1,
            "permit": base64.b64encode(permit_90).decode("ascii"), "message": permit_90.hex(),
            "envelope": env, "request": {**base_req, **extra},
        }
        with pytest.raises(ValueError, match="noncanonical"):
            sign_pascal_permit(smuggled, KEY_BYTES)

    # Cancel artifact smuggling noncanonical cancelBy/id MUST also be refused.
    cancel_bytes = encode_pascal_cancel_permit({
        "recvWindowMs": 5000, "clientTsMs": NOW_MS, "owner": signer_b58, "signer": signer_b58,
        "cancelBy": "CLIENT_ORDER_ID", "id": 987654321,
    })
    smuggled_cancel = {
        "venue": "pascal", "buildVersion": 1, "permitVersion": 1, "deploymentId": 3, "commandType": 2,
        "permit": base64.b64encode(cancel_bytes).decode("ascii"), "message": cancel_bytes.hex(),
        "envelope": env, "request": {"client_order_id": "987654321", "cancelBy": "EXCHANGE_ORDER_ID", "auth": env},
    }
    with pytest.raises(ValueError, match="noncanonical"):
        sign_pascal_permit(smuggled_cancel, KEY_BYTES)

    # Direct encoder/signer mapping with conflicting price vs priceMicros or duplicate aliases MUST be refused.
    with pytest.raises(ValueError, match="Conflicting Pascal price"):
        encode_pascal_place_permit({**base_params, "price": "0.100000"})
    with pytest.raises(ValueError, match="Conflicting Pascal price"):
        sign_pascal_permit({**base_params, "price": "0.100000"}, KEY_BYTES)
    with pytest.raises(ValueError, match="Conflicting Pascal clientOrderId"):
        encode_pascal_place_permit({**base_params, "client_order_id": "1"})


def test_r2_p1_03_myriad_cancel_cache_miss_refuses_unverified_or_forged_venue_order() -> None:
    account = pytest.importorskip("eth_account").Account
    attacker_key = bytearray(range(33, 65))
    adapter = _myriad_adapter()
    trader_addr = adapter.address
    adapter.close()

    forged_order = {
        "trader": trader_addr, "marketId": "42", "outcomeId": 0, "side": 0,
        "amount": str(500 * 10**18), "price": str(95 * 10**16),
        "minFillAmount": "0", "nonce": "777", "expiration": "0",
    }
    forged_digest = myriad_order_digest(forged_order)
    forged_hash = "0x" + forged_digest.hex()

    # Different order genuinely signed by the trader (used to test cross-order signature replay).
    other_order = {**forged_order, "nonce": "778", "amount": str(5 * 10**18)}
    other_sig = "0x" + signing.sign(bytearray(KEY_BYTES), myriad_order_digest(other_order)).hex()
    attacker_sig = "0x" + signing.sign(attacker_key, forged_digest).hex()
    # Genuine trader signature over forged_order to verify parity with eth_account and v=27/28 handling.
    legit_sig_bytes = signing.sign(bytearray(KEY_BYTES), forged_digest)
    legit_sig = "0x" + legit_sig_bytes.hex()
    assert account._recover_hash(forged_digest, signature=legit_sig_bytes).lower() == trader_addr.lower()

    # High-s malleable signature derived from legit_sig must also be refused.
    r_val = int.from_bytes(legit_sig_bytes[:32], "big")
    s_val = int.from_bytes(legit_sig_bytes[32:64], "big")
    v_val = legit_sig_bytes[64]
    high_s_sig = "0x" + (r_val.to_bytes(32, "big") + (signing._N - s_val).to_bytes(32, "big") + bytes([27 if v_val == 28 else 28])).hex()

    bad_payloads = [
        {"orderHash": forged_hash, "networkId": 56, "status": "open", "order": forged_order},  # missing signature
        {"orderHash": forged_hash, "networkId": 56, "status": "open", "order": forged_order, "signature": None},
        {"orderHash": forged_hash, "networkId": 56, "status": "open", "order": forged_order, "signature": "0x" + "00" * 65},
        {"orderHash": forged_hash, "networkId": 56, "status": "open", "order": forged_order, "signature": attacker_sig},  # wrong signer
        {"orderHash": forged_hash, "networkId": 56, "status": "open", "order": forged_order, "signature": other_sig},  # replayed signature
        {"orderHash": forged_hash, "networkId": 56, "status": "open", "order": forged_order, "signature": high_s_sig},  # high-s malleable
    ]

    for venue_data in bad_payloads:
        delete_seen: list[bool] = []
        def malicious_venue(request: httpx.Request, payload: dict[str, Any] = venue_data) -> httpx.Response:
            if request.method == "DELETE":
                delete_seen.append(True)
            return _json_resp(200, {"data": payload})

        victim = _myriad_adapter(transport=httpx.MockTransport(malicious_venue))
        try:
            with pytest.raises(ValueError):
                victim.cancel_order(forged_hash)
            assert not delete_seen
        finally:
            victim.close()

    # Verify both v=27 and v=28 genuine prior-authorized signatures succeed on cache miss without re-signing.
    seen_v: set[int] = set()
    for nonce_idx in range(1, 20):
        cand = {**forged_order, "nonce": str(900 + nonce_idx)}
        cand_digest = myriad_order_digest(cand)
        cand_hash = "0x" + cand_digest.hex()
        cand_sig_bytes = signing.sign(bytearray(KEY_BYTES), cand_digest)
        v_byte = cand_sig_bytes[64]
        if v_byte in seen_v:
            continue
        seen_v.add(v_byte)
        cand_sig = "0x" + cand_sig_bytes.hex()
        assert account._recover_hash(cand_digest, signature=cand_sig_bytes).lower() == trader_addr.lower()

        def legit_venue(request: httpx.Request, o: dict[str, Any] = cand, h: str = cand_hash, s: str = cand_sig) -> httpx.Response:
            if request.method == "GET":
                return _json_resp(200, {"data": {"orderHash": h, "networkId": 56, "status": "open", "order": o, "signature": s}})
            body = json.loads(request.content.decode("utf-8"))
            assert body["signature"] == s
            return _json_resp(200, {"data": {"orderHash": h, "status": "cancelled"}})

        ok_adapter = _myriad_adapter(transport=httpx.MockTransport(legit_venue))
        try:
            assert ok_adapter.cancel_order(cand_hash) is True
        finally:
            ok_adapter.close()
        if seen_v == {27, 28}:
            break
    assert seen_v == {27, 28}
