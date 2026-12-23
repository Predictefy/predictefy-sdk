"""Offline EIP-712 parity, native lifecycle, and fail-closed R1-R3 tests for HyperliquidDirectAdapter."""
from __future__ import annotations

import json
import pickle
import sys
import threading
from dataclasses import replace
from types import SimpleNamespace
from typing import Any

import pytest

from predictefy.direct import (
    ActiveLease,
    DirectOrder,
    DirectSession,
    DirectWal,
    HyperliquidDirectAdapter,
    MarketExecutionSpecPayload,
    OrderResult,
    VenueResponse,
)
from predictefy.direct import _hyperliquid_signing as hl
from predictefy.direct import _polymarket_signing as signing
from predictefy.direct.drop_copy import DropCopyBatcher
from predictefy.direct.hyperliquid_adapter import (
    HYPERLIQUID_MAINNET_ORIGIN,
    HYPERLIQUID_OUTCOME_ASSET_BASE,
    HYPERLIQUID_TESTNET_ORIGIN,
    derive_hyperliquid_cloid,
    hyperliquid_action_hash,
    hyperliquid_l1_digest,
    outcome_asset_id,
)
from predictefy.native_signer import ABI_VERSION, RECORD_LEN

# Golden vectors from crates/exec-core-py/ci/hyperliquid_smoke.py.
PRIV_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"
OWNER = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"
VAULT_MIXED = "0x1234567890AbcdEF1234567890aBcdef12345678"
CLOID_UPPER = "0xAABBCCDDEEFF00112233445566778899"
CLOID_1 = "0xf846881798ca76d23ea0e1863af94ec2"
TS_MS = 1_700_000_000_001
SECP_N = hl.SECP_N

ASSET_YES = HYPERLIQUID_OUTCOME_ASSET_BASE
ORDER_BUY = DirectOrder("hl-order-1", "hl-mkt-1", str(ASSET_YES), "buy", 0.45, 10)
ORDER_SELL = DirectOrder("hl-order-2", "hl-mkt-1", str(ASSET_YES), "sell", 0.55, 10)
SPEC = MarketExecutionSpecPayload(
    1, "hyperliquid", "hl-mkt-1", str(ASSET_YES), None,
    "0.01", "1", 0, False, 0, TS_MS, TS_MS + 60_000, 1,
    extra={"asset": ASSET_YES},
)


class SpoofInt(int):
    pass


class SpoofStr(str):
    pass


def resp(body: object, status: int = 200) -> VenueResponse:
    return VenueResponse(status, json.dumps(body).encode("utf-8"))


def make_adapter(**kwargs: Any) -> HyperliquidDirectAdapter:
    opts: dict[str, Any] = dict(
        private_key_hex=PRIV_KEY,
        is_mainnet=True,
        native_signer=False,
        now_ms=lambda: TS_MS,
    )
    opts.update(kwargs)
    return HyperliquidDirectAdapter(**opts)


class FakeNativeSigner:
    def __init__(self, key_buf: Any) -> None:
        raw = bytes(key_buf)
        if len(raw) != 32:
            raw = bytes.fromhex(key_buf[-64:])
        self._key = bytearray(raw)
        scalar = int.from_bytes(self._key, "big")
        x, y = signing._multiply(scalar)
        from predictefy.native_signer import keccak256
        self.address = "0x" + keccak256(signing._word(x) + signing._word(y))[-20:].hex()
        self.calls: list[tuple[Any, ...]] = []
        self.closed = 0
        self.mutate_fn: Any = None
        self.on_sign: Any = None

    def sign_l1_action(
        self, action: dict[str, Any], chain: str, nonce: int,
        vault_address: str | None = None, expires_after: int | None = None,
    ) -> dict[str, Any]:
        self.calls.append((action, chain, nonce, vault_address, expires_after))
        if self.on_sign is not None:
            self.on_sign()
        conn_id = hyperliquid_action_hash(action, nonce, vault_address, expires_after)
        digest = hyperliquid_l1_digest(chain == "Mainnet", conn_id)
        sig = signing.sign(self._key, digest)
        out: dict[str, Any] = {
            "connection_id": "0x" + conn_id.hex(),
            "digest": "0x" + digest.hex(),
            "r": "0x" + sig[:32].hex(),
            "s": "0x" + sig[32:64].hex(),
            "v": sig[64],
        }
        if self.mutate_fn is not None:
            out = self.mutate_fn(out)
        return out

    def close(self) -> None:
        self.closed += 1
        for i in range(len(self._key)):
            self._key[i] = 0


def test_golden_vectors_match_exec_core() -> None:
    key = bytearray.fromhex(PRIV_KEY[2:])
    vectors = [
        (
            {"type": "order", "orders": [{"a": 100_000_000, "b": True, "p": "0.45", "s": "10", "r": False, "t": {"limit": {"tif": "Gtc"}}}], "grouping": "na"},
            True, 1_700_000_000_001, None, None,
            "0xa1898069764f13e306a3f912ccd5bf36f1e682bb7bb3e0582097526f79eac03a",
            "0xb217daa13d3ca82e301008b04a7311adc7173d67f680f49850fa29390fb590f7",
            "0x6569e510ab27a228f85affafc902cfbfe43e30e2ce09ddf4192a693e8b5a9f3f",
            27,
        ),
        (
            {"type": "order", "orders": [{"a": 100_000_001, "b": False, "p": "0.625", "s": "25.5", "r": True, "t": {"limit": {"tif": "Alo"}}}], "grouping": "na"},
            False, 1_700_000_000_002, VAULT_MIXED, 1_700_000_060_000,
            "0xee17c24e832c2b30a39bb1ec5d30617c8d9709bf1e01a15bcbb1161ccfae45e4",
            "0x8c9a1181e52edfa76181872da3a58f708d5c450339e327450dc068998553e45c",
            "0x7aaa30efad0188ee7706b964c36b6b2fd68690233bb7def5dfdbaf5e4369475a",
            27,
        ),
        (
            {"type": "order", "orders": [{"a": 100_000_070, "b": True, "p": "1", "s": "0.12345678", "r": False, "t": {"limit": {"tif": "Ioc"}}, "c": CLOID_UPPER}], "grouping": "na"},
            True, 1_700_000_000_003, None, 1_700_000_099_999,
            "0xf0f5b5202f25fe46ab5586d763cdd8b1f37e00389cca1677d872c90b2e5e534f",
            "0xae9a557010b9c5cd3cdffd00d6e5f3a0b808038b5c3efb92150003d65d0abf87",
            "0x2e1e375278391aa07e5d2785357db4ea0aa5c3fa6105e0fe2f2a2bc42ecd40e7",
            28,
        ),
        (
            {"type": "cancel", "cancels": [{"a": 100_000_000, "o": 987_654_321}]},
            True, 1_700_000_000_007, None, None,
            "0x24a55b8b1aa02224d9443c14f9d21cac72d41adf63c6163252980eec96d74ade",
            "0x1639209ad298a8492a70e7ac472c91ec2bf9f1e6a16880e01ac3f48535cf1342",
            "0x3b4b960df0cccd139fcc00d12f7c9c39f12ab10ca8e6f68082fefa3ca2ce9028",
            28,
        ),
        (
            {"type": "cancelByCloid", "cancels": [{"asset": 100_000_000, "cloid": CLOID_UPPER}]},
            True, 1_700_000_000_008, None, None,
            "0xbd12aee38deaee413ff36b114c8031521a74a35dd729d306ae1d82632c751475",
            "0x8dc38df9f01fe6924372e876b0bde61eff9dc619cc3a1a7f5a0cc67cbb286d2b",
            "0x55529e6bc481f446dee52c82446e30a43847db5b2f37c774d579e2e3a0f53845",
            28,
        ),
        (
            {"type": "modify", "oid": 123_456, "order": {"a": 100_000_000, "b": True, "p": "0.51", "s": "15", "r": False, "t": {"limit": {"tif": "Gtc"}}, "c": CLOID_1}},
            True, 1_700_000_000_009, VAULT_MIXED, 1_700_000_100_000,
            "0x631c9e9dced5090194e5ab2c72fc5492cd2cd2e7e71d7f3c8d0e8ba0e26cb04f",
            "0x852878992e7fa7912bc420615c404ee3e74048a78acbe403f1fa8642d93fbb4d",
            "0x62d66e48cca1ff0459ccbfec02c9dee98e5c134e33b8151148da5227b2a3c488",
            27,
        ),
    ]
    for action, is_mainnet, nonce, vault, expires, want_conn, want_r, want_s, want_v in vectors:
        conn = hyperliquid_action_hash(action, nonce, vault, expires)
        assert "0x" + conn.hex() == want_conn
        sig = signing.sign(key, hyperliquid_l1_digest(is_mainnet, conn))
        assert "0x" + sig[:32].hex() == want_r
        assert "0x" + sig[32:64].hex() == want_s
        assert sig[64] == want_v
    assert outcome_asset_id(7, 1) == 100_000_071
    assert derive_hyperliquid_cloid(OWNER, "k1").startswith("0x")
    assert len(derive_hyperliquid_cloid(OWNER, "k1")) == 34


def test_mainnet_testnet_domain_selection_and_origin() -> None:
    main = make_adapter(is_mainnet=True)
    test = make_adapter(is_mainnet=False)
    assert main.origin == HYPERLIQUID_MAINNET_ORIGIN
    assert test.origin == HYPERLIQUID_TESTNET_ORIGIN
    r_main = json.loads(main.sign_order(ORDER_BUY, SPEC, 1).body or "")
    r_test = json.loads(test.sign_order(ORDER_BUY, SPEC, 1).body or "")
    assert r_main["action"] == r_test["action"]
    assert r_main["signature"] != r_test["signature"]
    main.close()
    test.close()
    for bad in (1, 0, "true", None):
        with pytest.raises(ValueError):
            make_adapter(is_mainnet=bad)


def test_native_autodiscovery_abi_validation_and_ownership(monkeypatch: pytest.MonkeyPatch) -> None:
    created: list[FakeNativeSigner] = []

    def factory(key_buf: Any) -> FakeNativeSigner:
        inst = FakeNativeSigner(key_buf)
        created.append(inst)
        return inst

    fake_mod = SimpleNamespace(ABI_VERSION=ABI_VERSION, RECORD_LEN=RECORD_LEN, HyperliquidSigner=factory)
    monkeypatch.setitem(sys.modules, "predictefy_exec_core", fake_mod)
    adapter = HyperliquidDirectAdapter(private_key_hex=PRIV_KEY, is_mainnet=True, now_ms=lambda: TS_MS)
    assert len(created) == 1
    assert adapter._key == bytearray(len(adapter._key))
    req = adapter.sign_order(ORDER_BUY, SPEC, 1)
    assert created[0].calls[0][1] == "Mainnet"
    py_adapter = make_adapter()
    py_req = py_adapter.sign_order(ORDER_BUY, SPEC, 1)
    assert json.loads(req.body or "") == json.loads(py_req.body or "")
    adapter.close()
    adapter.close()
    assert created[0].closed == 1
    assert adapter.is_closed
    py_adapter.close()

    # ABI mismatch falls back cleanly to pure Python without calling factory
    bad_mod = SimpleNamespace(ABI_VERSION=ABI_VERSION + 1, RECORD_LEN=RECORD_LEN, HyperliquidSigner=factory)
    monkeypatch.setitem(sys.modules, "predictefy_exec_core", bad_mod)
    fb = HyperliquidDirectAdapter(private_key_hex=PRIV_KEY, is_mainnet=False, now_ms=lambda: TS_MS)
    assert len(created) == 1
    assert fb._native is None
    fb.sign_order(ORDER_BUY, SPEC, 1)
    fb.close()

    # Bool ABI_VERSION spoof also rejected
    bool_mod = SimpleNamespace(ABI_VERSION=True, RECORD_LEN=RECORD_LEN, HyperliquidSigner=factory)
    monkeypatch.setitem(sys.modules, "predictefy_exec_core", bool_mod)
    fb2 = HyperliquidDirectAdapter(private_key_hex=PRIV_KEY, now_ms=lambda: TS_MS)
    assert fb2._native is None
    fb2.close()


def test_native_signer_tamper_and_mid_call_close_race() -> None:
    def bad_sig(out: dict[str, Any]) -> dict[str, Any]:
        return {**out, "s": f"0x{SECP_N - int(out['s'][2:], 16):064x}", "v": 28 if out["v"] == 27 else 27}

    signer = FakeNativeSigner(bytes.fromhex(PRIV_KEY[2:]))
    signer.mutate_fn = bad_sig
    adapter = make_adapter(native_signer=signer)
    with pytest.raises(ValueError):
        adapter.sign_order(ORDER_BUY, SPEC, 1)
    assert not adapter._orders_by_cloid
    adapter.close()
    assert signer.closed == 0  # Borrowed instance is not closed by adapter

    # Mid-call close during signing raises RuntimeError and leaves maps empty
    signer2 = FakeNativeSigner(bytes.fromhex(PRIV_KEY[2:]))
    adapter2 = make_adapter(native_signer=signer2)
    signer2.on_sign = adapter2.close
    with pytest.raises(RuntimeError, match="closed"):
        adapter2.sign_order(ORDER_BUY, SPEC, 1)
    assert not adapter2._orders_by_cloid
    with pytest.raises(RuntimeError, match="closed"):
        adapter2.sign_cancel("123", asset=ASSET_YES)
    assert not adapter2._pending_cancels

    # Mid-call close during clock callback also raises RuntimeError
    holder: list[HyperliquidDirectAdapter] = []

    def closing_clock() -> int:
        holder[0].close()
        return TS_MS

    adapter3 = make_adapter(now_ms=closing_clock)
    holder.append(adapter3)
    with pytest.raises(RuntimeError, match="closed"):
        adapter3.sign_order(ORDER_BUY, SPEC, 1)
    assert not adapter3._orders_by_cloid

    # Pickle forbidden & secret redaction
    with pytest.raises(TypeError):
        pickle.dumps(make_adapter())
    with pytest.raises(ValueError) as exc_info:
        make_adapter(private_key_hex="0x" + "zz" * 32)
    assert PRIV_KEY not in str(exc_info.value) and "zz" * 8 not in str(exc_info.value)


def test_preserve_partial_gtc_mapping_and_full_fill_lifecycle() -> None:
    adapter = make_adapter(time_in_force="Gtc")
    cloid = derive_hyperliquid_cloid(OWNER, ORDER_BUY.id)
    adapter.sign_order(ORDER_BUY, SPEC, 1)
    partial1 = resp({"status": "ok", "response": {"type": "order", "data": {"statuses": [{"filled": {"oid": 5001, "totalSz": "4", "avgPx": "0.44", "fills": [{"tid": 1, "sz": "4", "px": "0.44"}]}}]}}})
    res1 = adapter.parse_order(partial1)
    assert res1.accepted and res1.venue_order_id == "5001" and len(res1.fills) == 1
    assert res1.fills[0].size == 4.0 and res1.fills[0].price == 0.44
    # Mapping preserved across live partial GTC fill
    assert cloid.lower() in adapter._orders_by_cloid
    assert adapter._cloid_by_oid[5001] == cloid.lower()

    # Second partial fill arrives, still preserved
    partial2 = resp({"status": "ok", "response": {"type": "order", "data": {"statuses": [{"filled": {"oid": 5001, "totalSz": "3", "avgPx": "0.45", "fills": [{"tid": 2, "sz": "3", "px": "0.45"}]}}]}}})
    res2 = adapter.parse_order(partial2, expected_cloid=cloid)
    assert res2.accepted and res2.fills[0].size == 3.0
    assert 5001 in adapter._cloid_by_oid

    # Final fill closes and removes mapping
    final = resp({"status": "ok", "response": {"type": "order", "data": {"statuses": [{"filled": {"oid": 5001, "totalSz": "3", "avgPx": "0.45", "fills": [{"tid": 3, "sz": "3", "px": "0.45"}]}}]}}})
    res3 = adapter.parse_order(final, expected_cloid=cloid)
    assert res3.accepted and res3.fills[0].size == 3.0
    assert cloid.lower() not in adapter._orders_by_cloid
    assert 5001 not in adapter._cloid_by_oid


def test_cancel_conflict_capacity_and_multi_cancel_explicit_id() -> None:
    adapter = make_adapter(max_active_orders=2)
    c1 = derive_hyperliquid_cloid(OWNER, ORDER_BUY.id)
    c2 = derive_hyperliquid_cloid(OWNER, ORDER_SELL.id)
    adapter.sign_order(ORDER_BUY, SPEC, 1)
    adapter.parse_order(resp({"status": "ok", "response": {"type": "order", "data": {"statuses": [{"resting": {"oid": 101}}]}}}))
    adapter.sign_order(ORDER_SELL, SPEC, 2)
    adapter.parse_order(resp({"status": "ok", "response": {"type": "order", "data": {"statuses": [{"resting": {"oid": 102}}]}}}))

    # Capacity fail-closed: NEVER silently evicts active (oid, cloid) mappings
    order3 = DirectOrder("hl-order-3", "hl-mkt-1", str(ASSET_YES), "buy", 0.40, 5)
    with pytest.raises(ValueError):
        adapter.sign_order(order3, SPEC, 3)
    assert 101 in adapter._cloid_by_oid and 102 in adapter._cloid_by_oid

    # Conflicting (oid, cloid) pairs and wrong asset rejected on cancel
    with pytest.raises(ValueError):
        adapter.sign_cancel("101", cloid=c2)
    with pytest.raises(ValueError):
        adapter.sign_cancel("102", cloid=c1)
    with pytest.raises(ValueError):
        adapter.sign_cancel("101", asset=ASSET_YES + 1)

    # Queue two concurrent cancels
    adapter.sign_cancel("101")
    adapter.sign_cancel("102")
    with pytest.raises(ValueError):
        adapter.sign_cancel("103", asset=ASSET_YES)

    # ID-less cancel responses MUST fail closed while multiple cancels are in flight
    idless_ok = resp({"status": "ok", "response": {"type": "cancel", "data": {"statuses": ["success"]}}})
    idless_err = resp({"status": "ok", "response": {"type": "cancel", "data": {"statuses": [{"error": "already canceled"}]}}})
    idless_action_err = resp({"status": "err", "response": "bad nonce"})
    for bad_cancel in (idless_ok, idless_err, idless_action_err):
        with pytest.raises(ValueError):
            adapter.parse_cancel(bad_cancel)
    assert len(adapter._pending_cancels) == 2
    assert 101 in adapter._cloid_by_oid and 102 in adapter._cloid_by_oid

    # Rejected cancel with explicit oid releases pending cancel but preserves active order mapping
    rej_101 = resp({"status": "ok", "response": {"type": "cancel", "data": {"statuses": [{"oid": 101, "error": "too late"}]}}})
    assert adapter.parse_cancel(rej_101) is False
    assert 101 in adapter._cloid_by_oid and c1.lower() in adapter._orders_by_cloid

    # Confirmed cancel with explicit oid releases ONLY order 102
    ok_102 = resp({"status": "ok", "response": {"type": "cancel", "data": {"statuses": [{"oid": 102, "canceled": True}]}}})
    assert adapter.parse_cancel(ok_102) is True
    assert 102 not in adapter._cloid_by_oid and c2.lower() not in adapter._orders_by_cloid
    assert 101 in adapter._cloid_by_oid and c1.lower() in adapter._orders_by_cloid


def test_contradictory_statuses_fill_bounds_and_no_fabricated_prices() -> None:
    adapter = make_adapter()
    req = adapter.sign_order(ORDER_BUY, SPEC, 1)
    sig_dict = json.loads(req.body or "")["signature"]
    cloid = derive_hyperliquid_cloid(OWNER, ORDER_BUY.id)

    bad_payloads = [
        {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"resting": {"oid": 7, "totalSz": "2"}}]}}},
        {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"resting": {"oid": 7, "fills": [{"sz": "1", "px": "0.45"}]}}]}}},
        {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"resting": {"oid": 7}, "filled": {"oid": 7, "totalSz": "1", "avgPx": "0.45"}}]}}},
        {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"error": "rejected", "canceled": True}]}}},
        {"status": "err", "response": "rejected", "canceled": True},
        {"status": "err", "response": "request timeout"},
        {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"error": "connection reset"}]}}},
        {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"filled": {"oid": 7, "totalSz": "0", "avgPx": "0.45"}}]}}},
        {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"filled": {"oid": 7, "totalSz": "11", "avgPx": "0.45"}}]}}},
        {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"filled": {"oid": 7, "totalSz": "5"}}]}}},  # No fabricated price
        {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"filled": {"oid": 7, "totalSz": "5", "avgPx": "0.46"}}]}}},  # Buy above limit
        {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"filled": {"oid": 7, "totalSz": "5", "avgPx": "0.44", "fills": [{"sz": "3", "px": "0.40", "tid": 1}, {"sz": "2", "px": "0.46", "tid": 2}]}}]}}},  # Individual fill > limit
        {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"filled": {"oid": 7, "totalSz": "5", "avgPx": "0.42", "fills": [{"sz": "3", "px": "0.44", "tid": 1}, {"sz": "2", "px": "0.44", "tid": 2}]}}]}}},  # avgPx != wavg
        {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"filled": {"oid": 7, "totalSz": "5", "avgPx": "0.44", "fills": [{"sz": "3", "px": "0.44", "tid": 1}, {"sz": "2", "tid": 2}]}}]}}},  # Missing fill px
        {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"filled": {"oid": 7, "totalSz": "5", "avgPx": "0.44", "canceled": True}}]}}},
        # Echoed identity mismatches on resting/filled/error
        {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"resting": {"oid": 7, "cloid": CLOID_UPPER}}]}}},
        {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"resting": {"oid": 7, "asset": ASSET_YES + 1}}]}}},
        {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"resting": {"oid": 7, "side": "sell"}}]}}},
        {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"error": "no", "cloid": CLOID_UPPER}]}}},
        {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"error": "no", "asset": ASSET_YES + 1}]}}},
        {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"error": "no", "b": False}]}}},
        {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"error": "no", "signature": {**sig_dict, "v": 28 if sig_dict["v"] == 27 else 27}}]}}},
        {"status": "err", "response": "bad", "cloid": CLOID_UPPER},
        {"status": "ok", "response": {"type": "cancel", "data": {"statuses": [{"resting": {"oid": 7}}]}}},
        {"status": "ok", "response": {"type": "order", "data": {"statuses": []}}},
        {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"resting": {"oid": 7}}, {"resting": {"oid": 8}}]}}},
    ]
    for payload in bad_payloads:
        with pytest.raises(ValueError):
            adapter.parse_order(resp(payload))
    # Original in-flight order remains intact after all rejected parses
    assert cloid.lower() in adapter._orders_by_cloid

    # Sell limit check: fill below sell limit rejected
    sell_adapter = make_adapter()
    sell_adapter.sign_order(ORDER_SELL, SPEC, 1)
    with pytest.raises(ValueError):
        sell_adapter.parse_order(resp({"status": "ok", "response": {"type": "order", "data": {"statuses": [{"filled": {"oid": 9, "totalSz": "2", "avgPx": "0.54"}}]}}}))


def test_direct_session_roundtrip_and_adversarial_inputs(tmp_path: Any) -> None:
    class StubTransport:
        def __init__(self) -> None:
            self.replies = [
                resp({"status": "ok", "response": {"type": "order", "data": {"statuses": [{"resting": {"oid": 42}}]}}}),
                resp({"status": "ok", "response": {"type": "cancel", "data": {"statuses": ["success"]}}}),
            ]

        def send(self, origin: str, request: Any) -> VenueResponse:
            assert origin == HYPERLIQUID_MAINNET_ORIGIN
            return self.replies.pop(0)

        def close(self) -> None:
            pass

    class StubSpecs:
        def get(self, venue: str, market_id: str, outcome_id: str) -> MarketExecutionSpecPayload:
            return SPEC

    reports: list[dict[str, object]] = []

    def report(_m: str, _u: str, _h: object, body: dict[str, object]) -> dict[str, object]:
        reports.append(body)
        return {"success": True, "data": {"accepted": len(body["events"]), "duplicates": 0, "rejected": 0, "serverTimeMs": TS_MS}}  # type: ignore[arg-type]

    wal_path = tmp_path / "hl.wal"
    lease = ActiveLease("11111111-1111-4111-8111-111111111111", 1, "hyperliquid", "acct-1", TS_MS + 60_000, 100.0, True)
    wal = DirectWal(str(wal_path))
    batcher = DropCopyBatcher(transport=report)
    adapter = make_adapter()
    with DirectSession(
        lease=lease, wal=wal, market_specs=StubSpecs(), drop_copies=batcher,
        adapter=adapter, transport=StubTransport(), now_ms=lambda: TS_MS,
    ) as session:
        placed = session.place_order(ORDER_BUY)
        assert placed == OrderResult(True, "42", ())
        assert session.cancel_order("42") is True
    adapter.close()
    assert PRIV_KEY[2:] not in wal_path.read_text() + json.dumps(reports)

    # Adversarial boundary inputs (null, bad types, SpoofInt/SpoofStr, extreme floats, blank IDs)
    adv = make_adapter()
    for bad_order in (
        replace(ORDER_BUY, id=""),
        replace(ORDER_BUY, price=float("nan")),
        replace(ORDER_BUY, price=float("inf")),
        replace(ORDER_BUY, price=1.01),
        replace(ORDER_BUY, size=0),
        replace(ORDER_BUY, size=10**18),
    ):
        with pytest.raises(ValueError):
            adv.sign_order(bad_order, SPEC, 1)
    with pytest.raises(ValueError):
        adv.sign_order(ORDER_BUY, replace(SPEC, extra={"asset": SpoofInt(ASSET_YES)}), 1)
    with pytest.raises(ValueError):
        adv.sign_cancel(SpoofStr("42"), asset=ASSET_YES)
    with pytest.raises(ValueError):
        adv.parse_order(VenueResponse(200, b'{"status":"ok","status":"err"}'))
    with pytest.raises(ValueError):
        adv.parse_order(resp({"status": "ok"}, status=500))
    adv.close()


def test_p1_validate_before_binding_oid() -> None:
    adapter = make_adapter()
    cloid = derive_hyperliquid_cloid(OWNER, ORDER_BUY.id)
    adapter.sign_order(ORDER_BUY, SPEC, 1)
    bad_receipts = [
        {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"resting": {"oid": 7001, "totalSz": "2"}}]}}},
        {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"resting": {"oid": 7002, "fills": [{"sz": "1", "px": "0.45"}]}}]}}},
        {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"filled": {"oid": 7003, "totalSz": "5"}}]}}},
        {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"filled": {"oid": 7004, "totalSz": "5", "avgPx": "0.99"}}]}}},
        {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"filled": {"oid": 7005, "totalSz": "5", "avgPx": "0.45", "fills": [{"tid": 1, "sz": "5", "px": "0.45", "asset": ASSET_YES + 1}]}}]}}},
    ]
    for payload in bad_receipts:
        with pytest.raises(ValueError):
            adapter.parse_order(resp(payload))
        tracked = adapter._orders_by_cloid[cloid.lower()]
        assert tracked.oid is None and not tracked.accepted and not adapter._cloid_by_oid
    res = adapter.parse_order(resp({"status": "ok", "response": {"type": "order", "data": {"statuses": [{"resting": {"oid": 7099}}]}}}))
    assert res == OrderResult(True, "7099", ())
    assert adapter._orders_by_cloid[cloid.lower()].oid == 7099
    assert adapter._cloid_by_oid[7099] == cloid.lower()
    adapter.close()


def test_p1_persistent_per_order_fill_id_dedup() -> None:
    adapter = make_adapter(time_in_force="Gtc")
    cloid = derive_hyperliquid_cloid(OWNER, ORDER_BUY.id)
    adapter.sign_order(ORDER_BUY, SPEC, 1)
    fill1 = resp({"status": "ok", "response": {"type": "order", "data": {"statuses": [{"filled": {"oid": 8001, "totalSz": "5", "avgPx": "0.45", "fills": [{"tid": 77, "sz": "5", "px": "0.45"}]}}]}}})
    assert adapter.parse_order(fill1).accepted
    # Replay same 5-unit fill ID must fail closed without double-counting or removing tracking
    with pytest.raises(ValueError):
        adapter.parse_order(fill1, expected_cloid=cloid)
    tracked = adapter._orders_by_cloid[cloid.lower()]
    assert tracked.filled_size == 5 and 8001 in adapter._cloid_by_oid and "77" in tracked.seen_fill_ids
    # Bound check fails closed without evicting seen IDs
    saved_ids = set(tracked.seen_fill_ids)
    tracked.seen_fill_ids.update(f"cap-{i}" for i in range(hl.MAX_SEEN_FILLS - len(tracked.seen_fill_ids)))
    with pytest.raises(ValueError):
        adapter.parse_order(resp({"status": "ok", "response": {"type": "order", "data": {"statuses": [{"filled": {"oid": 8001, "totalSz": "5", "avgPx": "0.45", "fills": [{"tid": 78, "sz": "5", "px": "0.45"}]}}]}}}), expected_cloid=cloid)
    tracked.seen_fill_ids = saved_ids
    # Distinct fill ID closes the remaining 5 units and clears tracking
    fill2 = resp({"status": "ok", "response": {"type": "order", "data": {"statuses": [{"filled": {"oid": 8001, "totalSz": "5", "avgPx": "0.45", "fills": [{"fillId": "fill-78", "sz": "5", "px": "0.45"}]}}]}}})
    assert adapter.parse_order(fill2, expected_cloid=cloid).accepted
    assert cloid.lower() not in adapter._orders_by_cloid and 8001 not in adapter._cloid_by_oid

    # ID-less fill replay also blocked across receipts
    adapter.sign_order(ORDER_BUY, SPEC, 2)
    idless = resp({"status": "ok", "response": {"type": "order", "data": {"statuses": [{"filled": {"oid": 8002, "totalSz": "5", "avgPx": "0.45", "fills": [{"sz": "5", "px": "0.45"}]}}]}}})
    assert adapter.parse_order(idless).accepted
    with pytest.raises(ValueError):
        adapter.parse_order(idless, expected_cloid=cloid)
    assert adapter._orders_by_cloid[cloid.lower()].filled_size == 5
    adapter.close()


def test_p1_per_fill_identity_validation() -> None:
    adapter = make_adapter(time_in_force="Gtc")
    cloid = derive_hyperliquid_cloid(OWNER, ORDER_BUY.id)
    adapter.sign_order(ORDER_BUY, SPEC, 1)
    bad_fills: list[dict[str, Any]] = [
        {"tid": 1, "sz": "5", "px": "0.45", "oid": 9999},
        {"tid": 1, "sz": "5", "px": "0.45", "orderId": 9999},
        {"tid": 1, "sz": "5", "px": "0.45", "cloid": CLOID_UPPER},
        {"tid": 1, "sz": "5", "px": "0.45", "clientOrderId": CLOID_UPPER},
        {"tid": 1, "sz": "5", "px": "0.45", "asset": ASSET_YES + 1},
        {"tid": 1, "sz": "5", "px": "0.45", "a": ASSET_YES + 1},
        {"tid": 1, "sz": "5", "px": "0.45", "coin": ASSET_YES + 1},
        {"tid": 1, "sz": "5", "px": "0.45", "coin": f"@{ASSET_YES + 1}"},
        {"tid": 1, "sz": "5", "px": "0.45", "coin": "ETH"},
        {"tid": 1, "sz": "5", "px": "0.45", "side": "sell"},
        {"tid": 1, "sz": "5", "px": "0.45", "side": "A"},
        {"tid": 1, "sz": "5", "px": "0.45", "isBuy": False},
        {"tid": 1, "sz": "5", "px": "0.45", "b": False},
        {"tid": 1, "fillId": "2", "sz": "5", "px": "0.45"},
    ]
    for entry in bad_fills:
        payload = {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"filled": {"oid": 8100, "totalSz": "5", "avgPx": "0.45", "fills": [entry]}}]}}}
        with pytest.raises(ValueError):
            adapter.parse_order(resp(payload))
        assert adapter._orders_by_cloid[cloid.lower()].oid is None
    # Matching per-fill identity echoes succeed
    good = {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"filled": {"oid": 8100, "totalSz": "5", "avgPx": "0.45", "fills": [{"tid": 10, "oid": 8100, "cloid": cloid, "asset": ASSET_YES, "coin": f"@{ASSET_YES}", "side": "B", "isBuy": True, "sz": "5", "px": "0.45"}]}}]}}}
    assert adapter.parse_order(resp(good)).accepted
    adapter.close()

    # Spec with explicit symbol coin matches only that symbol
    coin_adapter = make_adapter(time_in_force="Gtc")
    coin_spec = replace(SPEC, extra={"asset": ASSET_YES, "coin": "BTC"})
    coin_adapter.sign_order(ORDER_BUY, coin_spec, 1)
    with pytest.raises(ValueError):
        coin_adapter.parse_order(resp({"status": "ok", "response": {"type": "order", "data": {"statuses": [{"filled": {"oid": 8101, "totalSz": "5", "avgPx": "0.45", "fills": [{"tid": 11, "coin": "ETH", "sz": "5", "px": "0.45"}]}}]}}}))
    assert coin_adapter.parse_order(resp({"status": "ok", "response": {"type": "order", "data": {"statuses": [{"filled": {"oid": 8101, "totalSz": "5", "avgPx": "0.45", "fills": [{"tid": 12, "coin": "BTC", "sz": "5", "px": "0.45"}]}}]}}})).accepted
    coin_adapter.close()


def test_p1_protect_accepted_resting_order_from_delayed_rejection() -> None:
    adapter = make_adapter()
    cloid = derive_hyperliquid_cloid(OWNER, ORDER_BUY.id)
    adapter.sign_order(ORDER_BUY, SPEC, 1)
    assert adapter.parse_order(resp({"status": "ok", "response": {"type": "order", "data": {"statuses": [{"resting": {"oid": 8200}}]}}})).accepted
    delayed = [
        {"status": "err", "response": "rejected", "oid": 8200},
        {"status": "err", "response": {"error": "rejected", "cloid": cloid}},
        {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"error": "rejected", "oid": 8200}]}}},
        {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"error": "rejected", "cloid": cloid}]}}},
    ]
    for payload in delayed:
        with pytest.raises(ValueError):
            adapter.parse_order(resp(payload))
        assert cloid.lower() in adapter._orders_by_cloid and adapter._cloid_by_oid[8200] == cloid.lower()
    adapter.close()


def test_p1_fail_closed_on_empty_and_ambiguous_errors() -> None:
    adapter = make_adapter()
    cloid = derive_hyperliquid_cloid(OWNER, ORDER_BUY.id)
    adapter.sign_order(ORDER_BUY, SPEC, 1)
    ambiguous: list[dict[str, Any]] = [
        {"status": "err", "response": {}},
        {"status": "err", "response": {"cloid": cloid}},
        {"status": "err", "response": {"error": ""}},
        {"status": "err", "response": {"error": "   "}},
        {"status": "err", "response": {"message": "timeout"}},
        {"status": "err", "response": {"error": "timed out"}},
        {"status": "err", "response": {"reason": "network failure"}},
        {"status": "err", "response": {"error": "502 Bad Gateway"}},
        {"status": "err", "response": {"error": "HTTP 503"}},
        {"status": "err", "response": {"error": "504"}},
        {"status": "err", "response": {"error": "service unavailable"}},
        {"status": "err", "response": {"error": "unknown error"}},
        {"status": "err", "response": {"error": "rate limit exceeded"}},
        {"status": "err", "response": {"errors": []}},
        {"status": "err", "response": {"errors": ["insufficient margin", "503"]}},
        {"status": "err", "response": "rate-limit hit"},
        {"status": "err", "response": "bad nonce", "message": "timeout"},
        {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"error": ""}]}}},
        {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"error": {}}]}}},
        {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"error": "502"}]}}},
        {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"error": "unavailable"}]}}},
        {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"error": "unknown"}]}}},
        {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"error": "rate limit"}]}}},
        {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"error": "x" * 600 + " timeout"}]}}},
    ]
    for payload in ambiguous:
        with pytest.raises(ValueError):
            adapter.parse_order(resp(payload))
        assert cloid.lower() in adapter._orders_by_cloid
    # Definitive error object clears tracking
    assert adapter.parse_order(resp({"status": "err", "response": {"error": "Insufficient margin", "cloid": cloid}})) == OrderResult(False)
    assert cloid.lower() not in adapter._orders_by_cloid

    # Cancel errors also fail closed on empty / ambiguous objects
    adapter.sign_cancel("8300", asset=ASSET_YES)
    for bad in ({"status": "err", "response": {}}, {"status": "err", "response": {"error": "503"}}):
        with pytest.raises(ValueError):
            adapter.parse_cancel(resp(bad))
        assert "oid:8300" in adapter._pending_cancels
    adapter.close()


def test_p1_contradictory_cancel_flags() -> None:
    adapter = make_adapter()
    cloid = derive_hyperliquid_cloid(OWNER, ORDER_BUY.id)
    adapter.sign_order(ORDER_BUY, SPEC, 1)
    assert adapter.parse_order(resp({"status": "ok", "response": {"type": "order", "data": {"statuses": [{"resting": {"oid": 8400}}]}}})).accepted
    adapter.sign_cancel("8400")
    contradictory: list[dict[str, Any]] = [
        {"status": "ok", "response": {"type": "cancel", "data": {"statuses": [{"oid": 8400, "canceled": False, "status": "canceled"}]}}},
        {"status": "ok", "response": {"type": "cancel", "data": {"statuses": [{"oid": 8400, "cancelled": False, "status": "canceled"}]}}},
        {"status": "ok", "response": {"type": "cancel", "data": {"statuses": [{"oid": 8400, "ok": False, "status": "canceled"}]}}},
        {"status": "ok", "response": {"type": "cancel", "data": {"statuses": [{"oid": 8400, "success": False, "status": "canceled"}]}}},
        {"status": "ok", "response": {"type": "cancel", "data": {"statuses": [{"oid": 8400, "canceled": "true", "status": "canceled"}]}}},
        {"status": "ok", "response": {"type": "cancel", "data": {"statuses": [{"oid": 8400, "canceled": 1, "status": "canceled"}]}}},
        {"status": "ok", "response": {"type": "cancel", "data": {"statuses": [{"oid": 8400, "canceled": None, "status": "canceled"}]}}},
        {"status": "ok", "response": {"type": "cancel", "data": {"statuses": [{"oid": 8400, "canceled": True, "ok": False}]}}},
        {"status": "ok", "response": {"type": "cancel", "data": {"statuses": [{"oid": 8400, "canceled": True, "status": "rejected"}]}}},
        {"status": "ok", "canceled": False, "response": {"type": "cancel", "data": {"statuses": ["success"]}}},
        {"status": "ok", "ok": "yes", "response": {"type": "cancel", "data": {"statuses": ["success"]}}},
        {"status": "ok", "response": {"type": "cancel", "data": {"statuses": [{"oid": 8400, "error": "too late", "cancelled": True}]}}},
        {"status": "ok", "response": {"type": "cancel", "data": {"statuses": [{"oid": 8400, "error": "too late", "canceled": None}]}}},
        {"status": "ok", "response": {"type": "cancel", "data": {"statuses": [{"oid": 8400, "error": "too late", "success": True}]}}},
    ]
    for payload in contradictory:
        with pytest.raises(ValueError):
            adapter.parse_cancel(resp(payload))
        assert "oid:8400" in adapter._pending_cancels
        assert 8400 in adapter._cloid_by_oid and cloid.lower() in adapter._orders_by_cloid
    assert adapter.parse_cancel(resp({"status": "ok", "response": {"type": "cancel", "data": {"statuses": [{"oid": 8400, "status": "canceled"}]}}})) is True
    assert "oid:8400" not in adapter._pending_cancels and 8400 not in adapter._cloid_by_oid
    adapter.close()


def test_p1_atomic_cloid_reservation_before_signing() -> None:
    # 1. Reentrant same-cloid and over-capacity sign_order rejected without releasing outer slot
    cloid = derive_hyperliquid_cloid(OWNER, ORDER_BUY.id)
    signer = FakeNativeSigner(bytes.fromhex(PRIV_KEY[2:]))
    reentrant_errors: list[str] = []
    adapter = make_adapter(max_active_orders=1, native_signer=signer)

    def reenter() -> None:
        for order in (ORDER_BUY, ORDER_SELL):
            try:
                adapter.sign_order(order, SPEC, 2)
            except ValueError:
                reentrant_errors.append(order.id)
        try:
            adapter.parse_order(resp({"status": "ok", "response": {"type": "order", "data": {"statuses": [{"resting": {"oid": 9001}}]}}}), expected_cloid=cloid)
        except ValueError:
            reentrant_errors.append("parse_during_sign")

    signer.on_sign = reenter
    adapter.sign_order(ORDER_BUY, SPEC, 1)
    assert reentrant_errors == [ORDER_BUY.id, ORDER_SELL.id, "parse_during_sign"]
    assert cloid.lower() in adapter._orders_by_cloid and bool(adapter._orders_by_cloid[cloid.lower()].sig_bytes)
    adapter.close()

    # 2. Failed pre-network signing releases the reserved slot so retry works
    fail_signer = FakeNativeSigner(bytes.fromhex(PRIV_KEY[2:]))
    fail_once = {"flag": True}

    def maybe_fail() -> None:
        if fail_once["flag"]:
            fail_once["flag"] = False
            raise ValueError("signer boom")

    fail_signer.on_sign = maybe_fail
    retry_adapter = make_adapter(native_signer=fail_signer)
    with pytest.raises(ValueError):
        retry_adapter.sign_order(ORDER_BUY, SPEC, 1)
    assert not retry_adapter._orders_by_cloid
    retry_adapter.sign_order(ORDER_BUY, SPEC, 2)
    assert cloid.lower() in retry_adapter._orders_by_cloid
    retry_adapter.close()

    # 3. Concurrent threads with same cloid: only one wins without deadlock
    entered, release = threading.Event(), threading.Event()
    conc_signer = FakeNativeSigner(bytes.fromhex(PRIV_KEY[2:]))

    def pause_sign() -> None:
        entered.set()
        release.wait(timeout=2)

    conc_signer.on_sign = pause_sign
    conc = make_adapter(native_signer=conc_signer)
    outcomes: list[str] = []

    def worker(salt: int) -> None:
        try:
            conc.sign_order(ORDER_BUY, SPEC, salt)
            outcomes.append("ok")
        except ValueError:
            outcomes.append("err")

    t1 = threading.Thread(target=worker, args=(1,))
    t2 = threading.Thread(target=worker, args=(2,))
    t1.start()
    assert entered.wait(timeout=2)
    t2.start()
    t2.join(timeout=2)
    release.set()
    t1.join(timeout=2)
    assert sorted(outcomes) == ["err", "ok"]
    assert len(conc._orders_by_cloid) == 1
    conc.close()


def test_p1_aggregate_receipt_replay_preserves_tracking() -> None:
    adapter = make_adapter(time_in_force="Gtc")
    cloid = derive_hyperliquid_cloid(OWNER, ORDER_BUY.id)
    adapter.sign_order(ORDER_BUY, SPEC, 1)
    agg = resp({"status": "ok", "response": {"type": "order", "data": {"statuses": [{"filled": {"oid": 8001, "totalSz": "5", "avgPx": "0.45"}}]}}})
    res1 = adapter.parse_order(agg)
    assert res1.accepted and res1.venue_order_id == "8001" and len(res1.fills) == 1
    assert res1.fills[0].fill_id == "agg:8001:500000000:45000000"
    assert res1.fills[0].size == 5.0 and res1.fills[0].price == 0.45

    # Exact replay must not double-count or drop tracking (5 units remain open)
    res2 = adapter.parse_order(agg, expected_cloid=cloid)
    assert res2 == OrderResult(True, "8001", ())
    # Equivalent decimal formatting maps to the same stable key
    agg_fmt = resp({"status": "ok", "response": {"type": "order", "data": {"statuses": [{"filled": {"oid": 8001, "totalSz": "5.00", "avgPx": "0.4500"}}]}}})
    res3 = adapter.parse_order(agg_fmt, expected_cloid=cloid)
    assert res3 == OrderResult(True, "8001", ())
    tracked = adapter._orders_by_cloid[cloid.lower()]
    assert tracked.filled_size == 5 and tracked.order_size - tracked.filled_size == 5
    assert 8001 in adapter._cloid_by_oid and "agg:8001:500000000:45000000" in tracked.seen_fill_ids

    # Replay of a >50% aggregate fill also succeeds as a no-op duplicate
    adapter.sign_order(ORDER_SELL, SPEC, 2)
    cloid_sell = derive_hyperliquid_cloid(OWNER, ORDER_SELL.id)
    agg_big = resp({"status": "ok", "response": {"type": "order", "data": {"statuses": [{"filled": {"oid": 8002, "totalSz": "6", "avgPx": "0.55"}}]}}})
    assert adapter.parse_order(agg_big, expected_cloid=cloid_sell).fills[0].size == 6.0
    assert adapter.parse_order(agg_big, expected_cloid=cloid_sell) == OrderResult(True, "8002", ())
    tracked_sell = adapter._orders_by_cloid[cloid_sell.lower()]
    assert tracked_sell.filled_size == 6 and tracked_sell.order_size - tracked_sell.filled_size == 4
    adapter.close()


def test_p1_differing_aggregate_receipt_fails_closed() -> None:
    adapter = make_adapter(time_in_force="Gtc")
    cloid = derive_hyperliquid_cloid(OWNER, ORDER_BUY.id)
    adapter.sign_order(ORDER_BUY, SPEC, 1)
    first = resp({"status": "ok", "response": {"type": "order", "data": {"statuses": [{"filled": {"oid": 8001, "totalSz": "5", "avgPx": "0.45"}}]}}})
    assert adapter.parse_order(first).accepted

    differing = [
        {"oid": 8001, "totalSz": "3", "avgPx": "0.45"},
        {"oid": 8001, "totalSz": "8", "avgPx": "0.45"},
        {"oid": 8001, "totalSz": "5", "avgPx": "0.44"},
    ]
    for sub in differing:
        payload = resp({"status": "ok", "response": {"type": "order", "data": {"statuses": [{"filled": sub}]}}})
        with pytest.raises(ValueError, match="Ambiguous aggregate fill"):
            adapter.parse_order(payload, expected_cloid=cloid)
        tracked = adapter._orders_by_cloid[cloid.lower()]
        assert tracked.filled_size == 5 and 8001 in adapter._cloid_by_oid

    # Aggregate receipt without fills after a per-fill receipt also fails closed
    adapter.sign_order(ORDER_SELL, SPEC, 2)
    cloid_sell = derive_hyperliquid_cloid(OWNER, ORDER_SELL.id)
    per_fill = resp({"status": "ok", "response": {"type": "order", "data": {"statuses": [{"filled": {"oid": 8003, "totalSz": "5", "avgPx": "0.55", "fills": [{"tid": 1, "sz": "5", "px": "0.55"}]}}]}}})
    assert adapter.parse_order(per_fill, expected_cloid=cloid_sell).accepted
    after_per_fill = resp({"status": "ok", "response": {"type": "order", "data": {"statuses": [{"filled": {"oid": 8003, "totalSz": "5", "avgPx": "0.55"}}]}}})
    with pytest.raises(ValueError, match="Ambiguous aggregate fill"):
        adapter.parse_order(after_per_fill, expected_cloid=cloid_sell)
    assert adapter._orders_by_cloid[cloid_sell.lower()].filled_size == 5
    adapter.close()
