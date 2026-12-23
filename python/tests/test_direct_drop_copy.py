"""Unit tests for sync and async DropCopyBatcher (#118 Wave 2)."""
from __future__ import annotations

import asyncio
import math
import threading
from typing import Any

import pytest

from predictefy.direct.drop_copy import (
    DROP_COPY_MAX_BATCH_BYTES,
    DROP_COPY_MAX_BATCH_SIZE,
    DROP_COPY_MAX_EVENT_PAYLOAD_BYTES,
    DROP_COPY_PATH,
    MAX_EPOCH_MS,
    AsyncDropCopyBatcher,
    DropCopyBackpressureError,
    DropCopyBatcher,
    DropCopyClosedError,
    _raise_for_httpx,
)
from predictefy.errors import (
    FeatureDisabledError,
    NotSupportedError,
    PredictefyError,
    RateLimitError,
    ServerError,
    ValidationError,
)

LEASE_1 = "11111111-1111-4111-8111-111111111111"
LEASE_2 = "22222222-2222-4222-8222-222222222222"
SERVER_TIME_MS = 1_700_000_000_123


def _ok_resp(
    accepted: int = 1,
    duplicates: int = 0,
    rejected: int = 0,
    server_time_ms: int = SERVER_TIME_MS,
) -> dict[str, Any]:
    return {
        "success": True,
        "data": {
            "accepted": accepted,
            "duplicates": duplicates,
            "rejected": rejected,
            "serverTimeMs": server_time_ms,
        },
    }


def _ack_body(body: dict[str, Any]) -> dict[str, Any]:
    return _ok_resp(accepted=len(body["events"]))


def _order(client_order_id: str, sequence: int = 1, **overrides: Any) -> dict[str, Any]:
    ev: dict[str, Any] = {
        "venue": "venue-a",
        "accountRef": "acct-1",
        "marketId": "mkt-1",
        "outcomeId": "out-yes",
        "clientOrderId": client_order_id,
        "venueOrderId": None,
        "eventId": f"ev-{client_order_id}-{sequence}",
        "orderStatus": "submitted",
        "settlementStatus": None,
        "filledSize": "0",
        "remainingSize": "10.5",
        "sourceTimestamp": "2024-05-01T12:00:00.123Z",
        "receivedAt": 1_700_000_000_000,
        "sequence": sequence,
        "rawStatus": "OPEN",
    }
    ev.update(overrides)
    return ev


def _fill(fill_id: str, sequence: int = 2, **overrides: Any) -> dict[str, Any]:
    ev = _order(
        fill_id,
        sequence=sequence,
        venueOrderId=f"vo-{fill_id}",
        orderStatus="filled",
        settlementStatus="matched",
        filledSize="3.00",
        remainingSize="0",
        eventKind="fill",
        tradeId=f"tr-{fill_id}",
        price="0.50",
        notional="1.50",
        settlementGroupId="sg-1",
        metadata={"tag": "live", "attempt": 1},
        raw={"code": "FILLED", "nested": {"ok": True}},
    )
    ev.update(overrides)
    return ev


def test_exact_server_envelope_all_fields_and_deterministic_ids() -> None:
    calls: list[tuple[str, str, dict[str, str], dict[str, Any]]] = []

    def transport(method: str, path: str, headers: dict[str, str], body: dict[str, Any]) -> dict[str, Any]:
        calls.append((method, path, headers, body))
        return _ack_body(body)

    batcher = DropCopyBatcher(transport=transport, lease_id=LEASE_1.upper(), max_batch_size=2)
    mutable_meta = {"tag": "live", "attempt": 1}
    fill_ev = _fill("b", metadata=mutable_meta)
    padded_order = _order("a", accountRef="  acct-1  ")
    batcher.enqueue(padded_order)
    batcher.enqueue(fill_ev)
    mutable_meta["tag"] = "mutated"
    fill_ev["clientOrderId"] = "mutated"
    batcher.enqueue(_order("c"))
    batcher.flush()

    assert len(calls) == 2
    method0, path0, h0, b0 = calls[0]
    assert method0 == "POST" and path0 == DROP_COPY_PATH
    assert set(b0.keys()) == {"leaseId", "batchId", "events"}
    assert b0["leaseId"] == LEASE_1
    assert b0["batchId"].startswith("dcb_") and len(b0["batchId"]) == 36
    assert h0["Idempotency-Key"].startswith("dc_") and len(h0["Idempotency-Key"]) == 35
    assert "leaseId" not in b0["events"][0]
    assert "leaseId" not in b0["events"][1]
    assert b0["events"][0] == _order("a")
    assert b0["events"][1] == _fill("b")

    assert calls[1][3]["leaseId"] == LEASE_1
    assert calls[1][3]["events"] == [_order("c")]
    assert calls[1][3]["batchId"] != b0["batchId"]
    assert calls[1][2]["Idempotency-Key"] != h0["Idempotency-Key"]
    assert batcher.stats().sent == 3 and batcher.stats().queued == 0 and batcher.stats().in_flight == 0

    replay: list[tuple[str, str]] = []

    def replay_transport(_m: str, _p: str, h: dict[str, str], b: dict[str, Any]) -> dict[str, Any]:
        replay.append((b["batchId"], h["Idempotency-Key"]))
        return _ack_body(b)

    b2 = DropCopyBatcher(transport=replay_transport, lease_id=LEASE_1, max_batch_size=2)
    b2.enqueue(_order("a"))
    b2.enqueue(_fill("b"))
    b2.flush()
    assert replay == [(b0["batchId"], h0["Idempotency-Key"])]


def test_lease_id_grouping_and_mismatch_validation() -> None:
    # Per-event lease_id groups contiguous matching events and never mixes leases in one batch.
    seen: list[tuple[str, list[str]]] = []

    def transport(_m: str, _p: str, _h: dict[str, str], body: dict[str, Any]) -> dict[str, Any]:
        seen.append((body["leaseId"], [e["clientOrderId"] for e in body["events"]]))
        return _ack_body(body)

    b = DropCopyBatcher(transport=transport, max_batch_size=5)
    b.enqueue(_order("a1"), lease_id=LEASE_1)
    b.enqueue(_order("a2"), lease_id=LEASE_1.upper())
    b.enqueue(_order("b1"), lease_id=LEASE_2)
    b.enqueue(_order("a3"), lease_id=LEASE_1)
    b.flush()

    assert seen == [
        (LEASE_1, ["a1", "a2"]),
        (LEASE_2, ["b1"]),
        (LEASE_1, ["a3"]),
    ]

    # Fixed batcher lease_id rejects a different lease_id.
    fixed = DropCopyBatcher(transport=transport, lease_id=LEASE_1)
    with pytest.raises(ValidationError):
        fixed.enqueue(_order("wrong"), lease_id=LEASE_2)
    # Missing lease_id when batcher has no default raises ValidationError.
    with pytest.raises(ValidationError):
        b.enqueue(_order("no-lease"))
    # Invalid UUID lease_id raises ValidationError.
    with pytest.raises(ValidationError):
        DropCopyBatcher(transport=transport, lease_id="lease-1")
    with pytest.raises(ValidationError):
        b.enqueue(_order("bad-lease"), lease_id="not-a-uuid")


def test_batch_byte_limit_splits_large_batches() -> None:
    seen_counts: list[int] = []

    def transport(_m: str, _p: str, _h: dict[str, str], body: dict[str, Any]) -> dict[str, Any]:
        import json

        raw_bytes = len(json.dumps(body, separators=(",", ":"), ensure_ascii=False).encode("utf-8"))
        assert raw_bytes <= DROP_COPY_MAX_BATCH_BYTES
        seen_counts.append(len(body["events"]))
        return _ack_body(body)

    big_meta = {"blob": "x" * 10_000}
    b = DropCopyBatcher(transport=transport, lease_id=LEASE_1, max_batch_size=200)
    for i in range(120):
        b.enqueue(_order(f"o-{i}", sequence=i, metadata=big_meta))
    b.flush()
    assert len(seen_counts) >= 2
    assert sum(seen_counts) == 120


def test_preserves_idempotency_key_and_batch_id_across_retries_and_respects_retry_after() -> None:
    seen: list[tuple[str, str, dict[str, Any]]] = []
    sleeps: list[float] = []
    errors = [
        ConnectionError("offline"),
        ServerError(status=503, code="UNAVAILABLE", message="down", retryable=True),
        RateLimitError(status=429, code="RATE_LIMITED", message="slow down", retryable=True, retry_after_ms=1500),
    ]

    def transport(_m: str, _p: str, headers: dict[str, str], body: dict[str, Any]) -> dict[str, Any]:
        key = headers["Idempotency-Key"]
        headers["Idempotency-Key"] = "corrupted-by-transport"
        seen.append((key, body["batchId"], body))
        if errors:
            raise errors.pop(0)
        return _ack_body(body)

    batcher = DropCopyBatcher(transport=transport, lease_id=LEASE_1, max_retries=3, sleep=sleeps.append)
    batcher.enqueue(_fill("f1"))
    batcher.close()

    assert len(seen) == 4
    keys = [k for k, _, _ in seen]
    batch_ids = [bid for _, bid, _ in seen]
    assert all(k == keys[0] for k in keys)
    assert all(bid == batch_ids[0] for bid in batch_ids)
    assert all(b["events"] == [_fill("f1")] for _, _, b in seen)
    assert sleeps[2] >= 1.5
    stats = batcher.stats()
    assert stats.sent == 1 and stats.retries == 3 and stats.dropped == 0 and stats.duplicates == 0


def test_non_retryable_5xx_rejected_immediately_without_retries() -> None:
    httpx = pytest.importorskip("httpx")
    # Direct error classes with retryable=False on >=500 must NOT retry.
    errors: list[PredictefyError] = [
        ServerError(status=500, code="INTERNAL", message="fatal", retryable=False),
        ServerError(status=502, code="BAD_GW", message="permanent", retryable=False),
        ServerError(status=503, code="DARK", message="disabled", retryable=False),
        FeatureDisabledError(status=503, code="ARBITRAGE_UNAVAILABLE", message="off", retryable=False),
        NotSupportedError(status=501, code="NOT_SUPPORTED", message="unsupported", retryable=False),
    ]
    rejected: list[tuple[str, int]] = []
    calls = [0]

    def transport(_m: str, _p: str, _h: dict[str, str], _b: dict[str, Any]) -> dict[str, Any]:
        calls[0] += 1
        raise errors.pop(0)

    b = DropCopyBatcher(
        transport=transport,
        lease_id=LEASE_1,
        max_batch_size=1,
        max_retries=5,
        sleep=lambda _s: pytest.fail("must not sleep on retryable=False 5xx"),
        on_reject=lambda ev, status: rejected.append((ev["clientOrderId"], status)),
    )
    for cid in ("e500", "e502", "e503", "efeat", "e501"):
        b.enqueue(_order(cid))
    b.flush()

    assert calls[0] == 5
    assert rejected == [("e500", 500), ("e502", 502), ("e503", 503), ("efeat", 503), ("e501", 501)]
    stats = b.stats()
    assert stats.rejected == 5 and stats.retries == 0 and stats.dropped == 0 and stats.sent == 0

    # End-to-end httpx 503 with server-declared retryable:false also skips retries.
    http_calls = [0]
    http_rejected: list[int] = []

    def handler(_req: httpx.Request) -> httpx.Response:
        http_calls[0] += 1
        return httpx.Response(
            503,
            json={"success": False, "error": {"code": "PERMANENT_503", "message": "stop", "retryable": False}},
        )

    bh = DropCopyBatcher(
        base_url="https://exec.example.test",
        lease_id=LEASE_1,
        max_retries=4,
        sleep=lambda _s: pytest.fail("must not sleep on HTTP 503 retryable=false"),
        on_reject=lambda _ev, status: http_rejected.append(status),
    )
    bh._client = httpx.Client(transport=httpx.MockTransport(handler))
    bh.enqueue(_order("http-503"))
    bh.close()
    assert http_calls[0] == 1 and http_rejected == [503]
    assert bh.stats().rejected == 1 and bh.stats().retries == 0 and bh.stats().dropped == 0


def test_partial_and_full_rejected_200_response_accounting_sync_and_async() -> None:
    # Sync partial rejection: 3 events -> accepted=1, duplicates=1, rejected=1.
    sync_rejected: list[tuple[str, int]] = []
    b = DropCopyBatcher(
        transport=lambda _m, _p, _h, _b: _ok_resp(accepted=1, duplicates=1, rejected=1),
        lease_id=LEASE_1,
        max_batch_size=3,
        max_retries=2,
        on_reject=lambda ev, status: sync_rejected.append((ev["clientOrderId"], status)),
    )
    for cid in ("a", "b", "c"):
        b.enqueue(_order(cid))
    b.flush()
    assert b.stats().sent == 2
    assert b.stats().duplicates == 1
    assert b.stats().rejected == 1
    assert b.stats().retries == 0
    # Aggregate count lacks per-event indices, so every candidate event in the batch is notified.
    assert sync_rejected == [("a", 200), ("b", 200), ("c", 200)]

    # Sync complete rejection: 2 events -> accepted=0, duplicates=0, rejected=2.
    full_rejected: list[tuple[str, int]] = []
    bf = DropCopyBatcher(
        transport=lambda _m, _p, _h, _b: _ok_resp(accepted=0, duplicates=0, rejected=2),
        lease_id=LEASE_1,
        max_batch_size=2,
        on_reject=lambda ev, status: full_rejected.append((ev["clientOrderId"], status)),
    )
    bf.enqueue(_order("x"))
    bf.enqueue(_order("y"))
    bf.flush()
    assert bf.stats().sent == 0 and bf.stats().rejected == 2 and bf.stats().duplicates == 0
    assert full_rejected == [("x", 200), ("y", 200)]

    # Sync pure duplicates/accepted: on_reject is never invoked.
    clean_rejected: list[tuple[str, int]] = []
    bc = DropCopyBatcher(
        transport=lambda _m, _p, _h, _b: _ok_resp(accepted=1, duplicates=1, rejected=0),
        lease_id=LEASE_1,
        max_batch_size=2,
        on_reject=lambda ev, status: clean_rejected.append((ev["clientOrderId"], status)),
    )
    bc.enqueue(_order("ok1"))
    bc.enqueue(_order("dup1"))
    bc.flush()
    assert bc.stats().sent == 2 and bc.stats().duplicates == 1 and bc.stats().rejected == 0
    assert clean_rejected == []

    # Async partial rejection.
    async def async_scenario() -> None:
        a_rejected: list[tuple[str, int]] = []

        async def transport(_m: str, _p: str, _h: dict[str, str], _b: dict[str, Any]) -> dict[str, Any]:
            return _ok_resp(accepted=1, duplicates=0, rejected=1)

        ba = AsyncDropCopyBatcher(
            transport=transport,
            lease_id=LEASE_1,
            max_batch_size=2,
            on_reject=lambda ev, status: a_rejected.append((ev["clientOrderId"], status)),
        )
        ba.enqueue(_order("a1"))
        ba.enqueue(_order("a2"))
        await ba.flush()
        assert ba.stats().sent == 1 and ba.stats().rejected == 1 and ba.stats().duplicates == 0
        assert a_rejected == [("a1", 200), ("a2", 200)]

    asyncio.run(async_scenario())


def test_malformed_2xx_responses_rejected_not_sent() -> None:
    httpx = pytest.importorskip("httpx")
    secret = "pk_live_test_secret_2xx_value"

    # Direct helper checks.
    resp_success_false = httpx.Response(
        200,
        json={"success": False, "error": {"code": "BATCH_REJECTED", "message": f"bad {secret}", "retryable": True}},
    )
    with pytest.raises(PredictefyError) as exc_info:
        _raise_for_httpx(resp_success_false, secret)
    assert exc_info.value.status == 200
    assert exc_info.value.code == "BATCH_REJECTED"
    assert exc_info.value.retryable is False
    assert secret not in exc_info.value.message

    resp_ok_false = httpx.Response(200, json={"ok": False})
    with pytest.raises(PredictefyError) as ok_exc:
        _raise_for_httpx(resp_ok_false, secret)
    assert ok_exc.value.code == "DROP_COPY_REJECTED"
    assert ok_exc.value.retryable is False

    # Every malformed 2xx body fails closed (rejected, zero retries, zero sent).
    bad_responses = [
        httpx.Response(200, json={"success": False, "error": {"code": "BAD_BATCH", "message": f"no {secret}"}}),
        httpx.Response(200, json={"ok": False}),
        httpx.Response(204),
        httpx.Response(200, content=b""),
        httpx.Response(200, text="ok"),
        httpx.Response(200, json=[]),
        httpx.Response(200, json={"success": True}),
        httpx.Response(200, json={"success": True, "data": "bad"}),
        httpx.Response(200, json={"success": True, "data": {"accepted": True, "duplicates": 0, "rejected": 0, "serverTimeMs": 1}}),
        httpx.Response(200, json={"success": True, "data": {"accepted": -1, "duplicates": 0, "rejected": 2, "serverTimeMs": 1}}),
        httpx.Response(200, json={"success": True, "data": {"accepted": 1, "duplicates": 0, "rejected": 0}}),
        httpx.Response(200, json={"success": True, "data": {"accepted": 2, "duplicates": 0, "rejected": 0, "serverTimeMs": 1}}),
        httpx.Response(200, json=_ok_resp(accepted=1)),
    ]
    rejected: list[tuple[str, int]] = []
    b = DropCopyBatcher(
        base_url="https://exec.example.test",
        api_key=secret,
        lease_id=LEASE_1,
        max_batch_size=1,
        max_retries=2,
        on_reject=lambda item, status: rejected.append((item["clientOrderId"], status)),
    )
    b._client = httpx.Client(transport=httpx.MockTransport(lambda _req: bad_responses.pop(0)))
    names = [f"m{i}" for i in range(12)] + ["good"]
    for cid in names:
        b.enqueue(_order(cid))
    b.close()
    assert rejected == [(f"m{i}", 200 if i != 2 else 204) for i in range(12)]
    stats = b.stats()
    assert stats.rejected == 12 and stats.sent == 1 and stats.retries == 0

    # Custom transport returning None or malformed dict also rejects instead of counting as sent.
    t_rejected: list[str] = []
    t_resps: list[Any] = [None, {}, {"success": True}, "ok"]
    bt = DropCopyBatcher(
        transport=lambda *_args: t_resps.pop(0),
        lease_id=LEASE_1,
        max_batch_size=1,
        max_retries=2,
        on_reject=lambda item, _status: t_rejected.append(item["clientOrderId"]),
    )
    for i in range(4):
        bt.enqueue(_order(f"t{i}"))
    bt.flush()
    assert t_rejected == ["t0", "t1", "t2", "t3"]
    assert bt.stats().rejected == 4 and bt.stats().sent == 0 and bt.stats().retries == 0

    # Async malformed 200 body rejected.
    async def async_scenario() -> None:
        async_resps = [
            httpx.Response(200, json={"success": True}),
            httpx.Response(200, text="not-json"),
            httpx.Response(200, json=_ok_resp(accepted=0, duplicates=0, rejected=1)),
        ]
        async_rejected: list[tuple[str, int]] = []
        ba = AsyncDropCopyBatcher(
            base_url="https://exec.example.test",
            lease_id=LEASE_1,
            max_batch_size=1,
            max_retries=2,
            on_reject=lambda item, status: async_rejected.append((item["clientOrderId"], status)),
        )
        ba._client = httpx.AsyncClient(transport=httpx.MockTransport(lambda _req: async_resps.pop(0)))
        for cid in ("a-no-data", "a-text", "a-rej"):
            ba.enqueue(_order(cid))
        await ba.close()
        assert async_rejected == [("a-no-data", 200), ("a-text", 200), ("a-rej", 200)]
        assert ba.stats().rejected == 3 and ba.stats().sent == 0 and ba.stats().retries == 0

    asyncio.run(async_scenario())


def test_per_batch_observer_dispatch_before_next_batch_sync_and_async() -> None:
    # Sync: on_reject for batch 1 fires BEFORE batch 2 is sent, and on_drop for batch 2 fires BEFORE batch 3.
    timeline: list[str] = []

    def sync_transport(_m: str, _p: str, _h: dict[str, str], body: dict[str, Any]) -> dict[str, Any]:
        cid = body["events"][0]["clientOrderId"]
        timeline.append(f"send:{cid}")
        if cid == "b1":
            raise ValidationError(status=400, code="BAD", message="bad")
        if cid == "b2":
            raise ServerError(status=503, code="TMP", message="tmp", retryable=True)
        return _ack_body(body)

    b = DropCopyBatcher(
        transport=sync_transport,
        lease_id=LEASE_1,
        max_batch_size=1,
        max_retries=0,
        on_reject=lambda ev, status: timeline.append(f"reject:{ev['clientOrderId']}:{status}"),
        on_drop=lambda ev, reason: timeline.append(f"drop:{ev['clientOrderId']}:{reason}"),
    )
    for cid in ("b1", "b2", "b3"):
        b.enqueue(_order(cid))
    b.flush()
    assert timeline == [
        "send:b1",
        "reject:b1:400",
        "send:b2",
        "drop:b2:retry_exhausted",
        "send:b3",
    ]

    # Async: same per-batch dispatch outside _flush_lock.
    async def async_scenario() -> None:
        a_timeline: list[str] = []

        async def async_transport(_m: str, _p: str, _h: dict[str, str], body: dict[str, Any]) -> dict[str, Any]:
            cid = body["events"][0]["clientOrderId"]
            a_timeline.append(f"send:{cid}")
            if cid == "b1":
                raise ValidationError(status=400, code="BAD", message="bad")
            if cid == "b2":
                raise ServerError(status=503, code="TMP", message="tmp", retryable=True)
            return _ack_body(body)

        ba = AsyncDropCopyBatcher(
            transport=async_transport,
            lease_id=LEASE_1,
            max_batch_size=1,
            max_retries=0,
            on_reject=lambda ev, status: a_timeline.append(
                f"reject:{ev['clientOrderId']}:{status}:locked={ba._flush_lock.locked()}"
            ),
            on_drop=lambda ev, reason: a_timeline.append(
                f"drop:{ev['clientOrderId']}:{reason}:locked={ba._flush_lock.locked()}"
            ),
        )
        for cid in ("b1", "b2", "b3"):
            ba.enqueue(_order(cid))
        await ba.flush()
        assert a_timeline == [
            "send:b1",
            "reject:b1:400:locked=False",
            "send:b2",
            "drop:b2:retry_exhausted:locked=False",
            "send:b3",
        ]

    asyncio.run(async_scenario())


def test_backpressure_fail_closed_and_close_rejects_new_events() -> None:
    sent: list[dict[str, Any]] = []

    def transport(_m: str, _p: str, _h: dict[str, str], body: dict[str, Any]) -> dict[str, Any]:
        sent.extend(body["events"])
        return _ack_body(body)

    batcher = DropCopyBatcher(transport=transport, lease_id=LEASE_1, max_queue_size=2)
    batcher.enqueue(_order("1"))
    batcher.enqueue(_order("2"))
    with pytest.raises(DropCopyBackpressureError):
        batcher.enqueue(_order("3"))
    assert batcher.stats().queued == 2

    batcher.close()
    assert len(sent) == 2
    with pytest.raises(DropCopyClosedError):
        batcher.enqueue(_order("after-close"))


def test_permanent_rejection_retry_exhaustion_and_reentrant_observer() -> None:
    rejected: list[tuple[dict[str, Any], int]] = []
    dropped: list[tuple[dict[str, Any], str]] = []
    batcher_ref: list[DropCopyBatcher] = []
    outcomes: list[Optional[PredictefyError]] = [
        ValidationError(status=400, code="BAD", message="bad"),
        RateLimitError(status=429, code="QUOTA", message="quota", retryable=False),
        ServerError(status=502, code="BAD_GW", message="err", retryable=True),
        ServerError(status=502, code="BAD_GW", message="err", retryable=True),
        None,
    ]

    def transport(_m: str, _p: str, _h: dict[str, str], body: dict[str, Any]) -> dict[str, Any]:
        out = outcomes.pop(0)
        if out is not None:
            raise out
        return _ack_body(body)

    def on_reject(item: dict[str, Any], status: int) -> None:
        _ = batcher_ref[0].stats()
        rejected.append((item, status))
        raise RuntimeError("observer failure")

    def on_drop(item: dict[str, Any], reason: str) -> None:
        _ = batcher_ref[0].stats()
        dropped.append((item, reason))

    batcher = DropCopyBatcher(
        transport=transport,
        lease_id=LEASE_1,
        max_batch_size=1,
        max_retries=1,
        sleep=lambda _s: None,
        on_reject=on_reject,
        on_drop=on_drop,
    )
    batcher_ref.append(batcher)
    for cid in ("bad", "quota", "exhaust", "ok"):
        batcher.enqueue(_order(cid))
    batcher.flush()

    assert rejected == [(_order("bad"), 400), (_order("quota"), 429)]
    assert dropped == [(_order("exhaust"), "retry_exhausted")]
    stats = batcher.stats()
    assert stats.rejected == 2 and stats.dropped == 1 and stats.retries == 1 and stats.sent == 1


def test_config_limits_and_adversarial_event_inputs() -> None:
    for bad_size in (0, DROP_COPY_MAX_BATCH_SIZE + 1, True, 1.5, -1):
        with pytest.raises(ValidationError):
            DropCopyBatcher(transport=lambda *_: _ok_resp(), max_batch_size=bad_size)  # type: ignore[arg-type]
    with pytest.raises(ValidationError):
        DropCopyBatcher()

    batcher = DropCopyBatcher(transport=lambda *_: _ok_resp(), lease_id=LEASE_1)
    bad_events: list[Any] = [
        None,
        [],
        "str",
        {**_order("a"), "leaseId": LEASE_1},  # leaseId is envelope-only, forbidden in events
        {**_order("a"), "extra": "nope"},
        {**_order("a"), "__proto__": {}},
        {**_order("a"), "venue": "UPPER"},
        {**_order("a"), "venue": ""},
        {**_order("a"), "accountRef": " "},
        {**_order("a"), "marketId": "a\x00b"},
        {**_order("a"), "outcomeId": "a\ud800b"},
        {**_order("a"), "eventId": "a\nb"},
        {**_order("a"), "clientOrderId": None, "venueOrderId": None},
        {**_order("a"), "orderStatus": "unknown"},
        {k: v for k, v in _order("a").items() if k != "settlementStatus"},
        {**_order("a"), "settlementStatus": "invalid"},
        {k: v for k, v in _order("a").items() if k != "rawStatus"},
        {**_order("a"), "filledSize": math.inf},
        {**_order("a"), "filledSize": math.nan},
        {**_order("a"), "filledSize": -1},
        {**_order("a"), "filledSize": True},
        {**_order("a"), "filledSize": "1e-2"},
        {**_order("a"), "filledSize": "1000000000001"},
        {**_order("a"), "filledSize": "0." + "1" * 19},
        {**_order("a"), "remainingSize": "100000000000000"},
        {**_order("a"), "sourceTimestamp": 0},
        {**_order("a"), "sourceTimestamp": MAX_EPOCH_MS + 1},
        {**_order("a"), "sourceTimestamp": 1_700_000_000_000.0},
        {**_order("a"), "sourceTimestamp": "2023-02-29T12:00:00Z"},
        {**_order("a"), "sourceTimestamp": "2024-05-01T12:00:00+24:00"},
        {**_order("a"), "sourceTimestamp": "2024-05-01 12:00:00Z"},
        {**_order("a"), "receivedAt": "1970-01-01T00:00:00Z"},
        {**_order("a"), "sequence": -1},
        {**_order("a"), "sequence": 2**31},
        {**_order("a"), "sequence": True},
        {**_order("a"), "eventKind": None},
        {**_order("a"), "eventKind": "fill"},  # missing tradeId, venueOrderId, bad status, zero fill
        {**_fill("f"), "tradeId": None},
        {**_fill("f"), "venueOrderId": None},
        {**_fill("f"), "orderStatus": "acked"},
        {**_fill("f"), "filledSize": "0"},
        {**_fill("f"), "price": "-0.1"},
        {**_fill("f"), "notional": math.nan},
        {**_order("a"), "metadata": None},
        {**_order("a"), "metadata": {"a": {"b": {"c": {"d": {"e": 1}}}}}},  # depth > 4
        {**_order("a"), "metadata": {"bad": float("inf")}},
        {**_order("a"), "metadata": {"__proto__": 1}},
        {**_order("a"), "metadata": {"nul": "x\x00y"}},
        {**_order("a"), "metadata": {"blob": "x" * DROP_COPY_MAX_EVENT_PAYLOAD_BYTES}},
        {**_order("a"), "raw": ["not", "an", "object"]},
        {**_order("a"), "metadata": {"pem": "-----BEGIN " + "PRIVATE KEY-----"}},
    ]
    for ev in bad_events:
        with pytest.raises(ValidationError):
            batcher.enqueue(ev)

    # Secret key name must never be echoed in the error message.
    with pytest.raises(ValidationError) as sec_err:
        batcher.enqueue({**_order("a"), "apiKey": "pk_secret"})
    assert "apiKey" not in sec_err.value.message
    assert "pk_secret" not in sec_err.value.message
    with pytest.raises(ValidationError) as nested_sec_err:
        batcher.enqueue({**_order("a"), "metadata": {"clientId": "secret-id"}})
    assert "clientId" not in nested_sec_err.value.message
    assert batcher.stats().queued == 0

    # Valid boundary cases accepted cleanly.
    batcher.enqueue(_order("leap", sourceTimestamp="2024-02-29T12:00:00.123456789+05:30"))
    batcher.enqueue(_order("max-epoch", receivedAt=MAX_EPOCH_MS, filledSize=1e12, remainingSize=1e-18))
    batcher.enqueue(_order("vo-only", clientOrderId=None, venueOrderId="vo-1"))
    assert batcher.stats().queued == 3


def test_async_drop_copy_batcher_retries_and_backpressure() -> None:
    async def scenario() -> None:
        calls: list[tuple[str, str, dict[str, Any]]] = []
        sleeps: list[float] = []
        fail_once = [True]

        async def transport(_m: str, path: str, headers: dict[str, str], body: dict[str, Any]) -> dict[str, Any]:
            assert path == DROP_COPY_PATH
            calls.append((headers["Idempotency-Key"], body["batchId"], body))
            if fail_once[0]:
                fail_once[0] = False
                raise ServerError(status=503, code="TMP", message="tmp", retryable=True)
            return _ack_body(body)

        batcher = AsyncDropCopyBatcher(
            transport=transport,
            lease_id=LEASE_1,
            max_batch_size=2,
            max_queue_size=2,
            max_retries=2,
            sleep=lambda s: _async_record(sleeps, s),
        )
        batcher.enqueue(_order("a"))
        batcher.enqueue(_fill("b"))
        with pytest.raises(DropCopyBackpressureError):
            batcher.enqueue(_order("c"))
        await batcher.close()
        assert len(calls) == 2 and calls[0][0] == calls[1][0] and calls[0][1] == calls[1][1]
        assert len(sleeps) == 1
        assert batcher.stats().sent == 2 and batcher.stats().retries == 1

    asyncio.run(scenario())


async def _async_record(target: list[float], value: float) -> None:
    target.append(value)


def test_httpx_error_redacts_api_key() -> None:
    httpx = pytest.importorskip("httpx")
    secret = "pk_live_test_super_secret_token_value"

    def handler(req: httpx.Request) -> httpx.Response:
        assert req.headers["Authorization"] == f"Bearer {secret}"
        assert req.headers["Idempotency-Key"].startswith("dc_")
        return httpx.Response(
            400,
            json={"success": False, "error": {"code": "INVALID_EVENT", "message": f"bad {secret}"}},
        )

    observed: list[int] = []
    batcher = DropCopyBatcher(
        base_url="https://exec.example.test",
        api_key=secret,
        lease_id=LEASE_1,
        on_reject=lambda _item, status: observed.append(status),
    )
    batcher._client = httpx.Client(transport=httpx.MockTransport(handler))
    batcher.enqueue(_order("x"))
    batcher.close()
    assert observed == [400]
    assert batcher.stats().rejected == 1


def test_sync_base_exception_requeues_or_drops_when_closed() -> None:
    sent_order: list[str] = []
    sent_keys: list[tuple[str, str]] = []
    raised = [False]
    batcher_ref: list[DropCopyBatcher] = []

    def send_transport(_m: str, _p: str, headers: dict[str, str], body: dict[str, Any]) -> dict[str, Any]:
        if not raised[0]:
            raised[0] = True
            sent_keys.append((headers["Idempotency-Key"], body["batchId"]))
            batcher_ref[0].enqueue(_order("later"))
            raise KeyboardInterrupt("stop")
        sent_keys.append((headers["Idempotency-Key"], body["batchId"]))
        sent_order.extend(ev["clientOrderId"] for ev in body["events"])
        return _ack_body(body)

    b = DropCopyBatcher(transport=send_transport, lease_id=LEASE_1, max_batch_size=2, max_retries=1, sleep=lambda _s: None)
    batcher_ref.append(b)
    b.enqueue(_order("first"))
    b.enqueue(_order("second"))
    with pytest.raises(KeyboardInterrupt):
        b.flush()
    assert b.stats().queued == 3 and b.stats().in_flight == 0 and b.stats().sent == 0
    b.flush()
    assert sent_order == ["first", "second", "later"]
    assert sent_keys[0] == sent_keys[1]

    sleep_raised = [False]
    delivered: list[str] = []

    def flaky(_m: str, _p: str, _h: dict[str, str], body: dict[str, Any]) -> dict[str, Any]:
        if not sleep_raised[0]:
            raise ServerError(status=503, code="TMP", message="tmp", retryable=True)
        delivered.extend(ev["clientOrderId"] for ev in body["events"])
        return _ack_body(body)

    def bad_sleep(_delay: float) -> None:
        if not sleep_raised[0]:
            sleep_raised[0] = True
            raise KeyboardInterrupt("cancel sleep")

    b_sleep = DropCopyBatcher(transport=flaky, lease_id=LEASE_1, max_retries=2, sleep=bad_sleep)
    b_sleep.enqueue(_order("retry-me"))
    with pytest.raises(KeyboardInterrupt):
        b_sleep.flush()
    assert b_sleep.stats().queued == 1 and b_sleep.stats().in_flight == 0 and b_sleep.stats().retries == 1
    b_sleep.flush()
    assert delivered == ["retry-me"]

    sleep_err = [False]
    delivered2: list[str] = []

    def err_sleep(_delay: float) -> None:
        if not sleep_err[0]:
            sleep_err[0] = True
            raise RuntimeError("sleep boom")

    def flaky2(_m: str, _p: str, _h: dict[str, str], body: dict[str, Any]) -> dict[str, Any]:
        if not sleep_err[0]:
            raise ServerError(status=503, code="TMP", message="tmp", retryable=True)
        delivered2.extend(ev["clientOrderId"] for ev in body["events"])
        return _ack_body(body)

    b_sleep_err = DropCopyBatcher(transport=flaky2, lease_id=LEASE_1, max_retries=2, sleep=err_sleep)
    b_sleep_err.enqueue(_order("keep-me"))
    with pytest.raises(RuntimeError, match="sleep boom"):
        b_sleep_err.flush()
    assert b_sleep_err.stats().queued == 1 and b_sleep_err.stats().in_flight == 0
    b_sleep_err.flush()
    assert delivered2 == ["keep-me"]

    drops: list[tuple[str, str]] = []
    closed_ref: list[DropCopyBatcher] = []

    def on_drop(item: dict[str, Any], reason: str) -> None:
        closed_ref[0].close()
        drops.append((item["clientOrderId"], reason))

    def interrupt_transport(_m: str, _p: str, _h: dict[str, str], _b: dict[str, Any]) -> dict[str, Any]:
        raise KeyboardInterrupt("shutdown")

    b_closed = DropCopyBatcher(transport=interrupt_transport, lease_id=LEASE_1, on_drop=on_drop)
    closed_ref.append(b_closed)
    b_closed.enqueue(_order("closing"))
    with pytest.raises(KeyboardInterrupt):
        b_closed.close()
    assert drops == [("closing", "closed")]
    assert b_closed.stats().dropped == 1 and b_closed.stats().queued == 0 and b_closed.stats().in_flight == 0


def test_async_cancellation_requeues_or_drops_when_closed() -> None:
    async def scenario() -> None:
        send_started = asyncio.Event()
        sent_order: list[str] = []
        sent_keys: list[tuple[str, str]] = []
        attempt = [0]

        async def transport(_m: str, _p: str, headers: dict[str, str], body: dict[str, Any]) -> dict[str, Any]:
            attempt[0] += 1
            sent_keys.append((headers["Idempotency-Key"], body["batchId"]))
            if attempt[0] == 1:
                send_started.set()
                await asyncio.sleep(10)
            sent_order.extend(ev["clientOrderId"] for ev in body["events"])
            return _ack_body(body)

        b = AsyncDropCopyBatcher(transport=transport, lease_id=LEASE_1, max_batch_size=2, max_retries=2)
        b.enqueue(_order("a"))
        b.enqueue(_order("b"))
        task = asyncio.create_task(b.flush())
        await send_started.wait()
        b.enqueue(_order("c"))
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert b.stats().queued == 3 and b.stats().in_flight == 0
        await b.flush()
        assert sent_order == ["a", "b", "c"]
        assert sent_keys[0] == sent_keys[1]

        in_sleep = asyncio.Event()
        retried = [0]
        delivered: list[str] = []

        async def flaky(_m: str, _p: str, _h: dict[str, str], body: dict[str, Any]) -> dict[str, Any]:
            retried[0] += 1
            if retried[0] == 1:
                raise ServerError(status=503, code="TMP", message="tmp", retryable=True)
            delivered.extend(ev["clientOrderId"] for ev in body["events"])
            return _ack_body(body)

        async def wait_sleep(_delay: float) -> None:
            in_sleep.set()
            await asyncio.sleep(10)

        b_sleep = AsyncDropCopyBatcher(transport=flaky, lease_id=LEASE_1, max_retries=2, sleep=wait_sleep)
        b_sleep.enqueue(_order("s1"))
        task2 = asyncio.create_task(b_sleep.flush())
        await in_sleep.wait()
        task2.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task2
        assert b_sleep.stats().queued == 1 and b_sleep.stats().in_flight == 0 and b_sleep.stats().retries == 1
        await b_sleep.flush()
        assert delivered == ["s1"]

        close_started = asyncio.Event()
        drops: list[tuple[str, str]] = []

        async def slow_transport(_m: str, _p: str, _h: dict[str, str], _b: dict[str, Any]) -> dict[str, Any]:
            close_started.set()
            await asyncio.sleep(10)
            return _ok_resp()

        b_close = AsyncDropCopyBatcher(
            transport=slow_transport,
            lease_id=LEASE_1,
            on_drop=lambda item, reason: drops.append((item["clientOrderId"], reason)),
        )
        b_close.enqueue(_order("drop-on-close"))
        task3 = asyncio.create_task(b_close.close())
        await close_started.wait()
        task3.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task3
        assert drops == [("drop-on-close", "closed")]
        assert b_close.stats().dropped == 1 and b_close.stats().queued == 0 and b_close.stats().in_flight == 0

    asyncio.run(scenario())


def test_retry_after_capped_and_clamped_safely() -> None:
    for bad_backoff in (-0.1, math.nan, math.inf, -math.inf, True, "5", 301.0):
        with pytest.raises(ValidationError):
            DropCopyBatcher(transport=lambda *_: _ok_resp(), max_backoff_s=bad_backoff)  # type: ignore[arg-type]

    sleeps: list[float] = []
    errors = [
        RateLimitError(status=429, code="RL", message="m", retryable=True, retry_after_ms=999_999_999),
        RateLimitError(status=429, code="RL", message="m", retryable=True, retry_after_ms=10**400),
        RateLimitError(status=429, code="RL", message="m", retryable=True, retry_after_ms=math.inf),  # type: ignore[arg-type]
        RateLimitError(status=429, code="RL", message="m", retryable=True, retry_after_ms=math.nan),  # type: ignore[arg-type]
        RateLimitError(status=429, code="RL", message="m", retryable=True, retry_after_ms=-5000),
    ]

    def transport(_m: str, _p: str, _h: dict[str, str], body: dict[str, Any]) -> dict[str, Any]:
        if errors:
            raise errors.pop(0)
        return _ack_body(body)

    b = DropCopyBatcher(transport=transport, lease_id=LEASE_1, max_retries=5, max_backoff_s=1.25, sleep=sleeps.append)
    b.enqueue(_order("rl"))
    b.flush()
    assert len(sleeps) == 5
    assert sleeps[0] == 1.25
    assert sleeps[1] == 1.25
    assert all(math.isfinite(s) and 0.0 <= s <= 1.25 for s in sleeps)
    assert b.stats().sent == 1


def test_httpx_retry_after_header_capped_and_clamped() -> None:
    httpx = pytest.importorskip("httpx")
    headers_seq = ["999999", "1e308", "inf", "nan", "-10"]
    sleeps: list[float] = []

    def handler(_req: httpx.Request) -> httpx.Response:
        if headers_seq:
            return httpx.Response(429, headers={"Retry-After": headers_seq.pop(0)})
        return httpx.Response(200, json=_ok_resp(accepted=1))

    b = DropCopyBatcher(
        base_url="https://exec.example.test",
        lease_id=LEASE_1,
        max_retries=5,
        max_backoff_s=0.75,
        sleep=sleeps.append,
    )
    b._client = httpx.Client(transport=httpx.MockTransport(handler))
    b.enqueue(_order("hdr"))
    b.close()
    assert len(sleeps) == 5
    assert sleeps[0] == 0.75
    assert sleeps[1] == 0.75
    assert all(math.isfinite(s) and 0.0 <= s <= 0.75 for s in sleeps)
    assert b.stats().sent == 1


def test_observers_run_outside_flush_lock_without_deadlock() -> None:
    ref1: list[DropCopyBatcher] = []
    seen1: list[int] = []

    def on_reject_close(_item: dict[str, Any], status: int) -> None:
        seen1.append(status)
        ref1[0].close()

    def raise_bad(*_args: Any) -> dict[str, Any]:
        raise ValidationError(status=400, code="BAD", message="bad")

    b1 = DropCopyBatcher(transport=raise_bad, lease_id=LEASE_1, on_reject=on_reject_close)
    ref1.append(b1)
    b1.enqueue(_order("bad1"))
    b1.flush()
    assert seen1 == [400]
    with pytest.raises(DropCopyClosedError):
        b1.enqueue(_order("after"))

    ref2: list[DropCopyBatcher] = []
    calls2: list[str] = []

    def transport2(_m: str, _p: str, _h: dict[str, str], body: dict[str, Any]) -> dict[str, Any]:
        cid = body["events"][0]["clientOrderId"]
        calls2.append(cid)
        if cid == "bad2":
            raise ValidationError(status=400, code="BAD", message="bad")
        return _ack_body(body)

    def on_reject_flush(_item: dict[str, Any], _status: int) -> None:
        ref2[0].enqueue(_order("followup"))
        ref2[0].flush()

    b2 = DropCopyBatcher(transport=transport2, lease_id=LEASE_1, max_batch_size=1, on_reject=on_reject_flush)
    ref2.append(b2)
    b2.enqueue(_order("bad2"))
    b2.flush()
    assert calls2 == ["bad2", "followup"]
    assert b2.stats().rejected == 1 and b2.stats().sent == 1

    ref3: list[DropCopyBatcher] = []
    drops3: list[str] = []

    def on_drop_close(_item: dict[str, Any], reason: str) -> None:
        drops3.append(reason)
        ref3[0].close()

    def raise_tmp(*_args: Any) -> dict[str, Any]:
        raise ServerError(status=503, code="TMP", message="tmp", retryable=True)

    b3 = DropCopyBatcher(transport=raise_tmp, lease_id=LEASE_1, max_retries=0, on_drop=on_drop_close)
    ref3.append(b3)
    b3.enqueue(_order("drop1"))
    b3.flush()
    assert drops3 == ["retry_exhausted"]

    async def async_scenario() -> None:
        lock_states: list[bool] = []

        async def fail_transport(*_: Any) -> dict[str, Any]:
            raise ValidationError(status=400, code="BAD", message="bad")

        ba = AsyncDropCopyBatcher(
            transport=fail_transport,
            lease_id=LEASE_1,
            on_reject=lambda _item, _status: lock_states.append(ba._flush_lock.locked()),
        )
        ba.enqueue(_order("a-bad"))
        await ba.flush()
        assert lock_states == [False]

    asyncio.run(async_scenario())


def test_sync_interrupted_partial_batch_preserves_boundary_key_and_capacity() -> None:
    calls: list[tuple[str, str, list[str]]] = []
    interrupt_count = [0]

    def transport(_m: str, _p: str, headers: dict[str, str], body: dict[str, Any]) -> dict[str, Any]:
        key = headers["Idempotency-Key"]
        cids = [ev["clientOrderId"] for ev in body["events"]]
        calls.append((key, body["batchId"], cids))
        if interrupt_count[0] < 2:
            interrupt_count[0] += 1
            raise KeyboardInterrupt(f"interrupt-{interrupt_count[0]}")
        return _ack_body(body)

    b = DropCopyBatcher(transport=transport, lease_id=LEASE_1, max_batch_size=2, max_queue_size=2, max_retries=1, sleep=lambda _s: None)
    b.enqueue(_order("a"))
    with pytest.raises(KeyboardInterrupt, match="interrupt-1"):
        b.flush()
    assert b.stats().queued == 1 and b.stats().in_flight == 0

    b.enqueue(_order("b"))
    assert b.stats().queued == 2
    with pytest.raises(DropCopyBackpressureError):
        b.enqueue(_order("c"))

    with pytest.raises(KeyboardInterrupt, match="interrupt-2"):
        b.flush()
    assert b.stats().queued == 2 and b.stats().in_flight == 0
    with pytest.raises(DropCopyBackpressureError):
        b.enqueue(_order("c"))

    b.close()
    assert len(calls) == 4
    assert calls[0][2] == ["a"]
    assert calls[1] == calls[0]
    assert calls[2] == calls[0]
    assert calls[3][2] == ["b"]
    assert calls[3][0] != calls[0][0]
    assert calls[3][1] != calls[0][1]
    assert b.stats().queued == 0 and b.stats().in_flight == 0 and b.stats().sent == 2


def test_async_interrupted_partial_batch_preserves_boundary_key_and_capacity() -> None:
    async def scenario() -> None:
        calls: list[tuple[str, str, list[str]]] = []
        send_started = asyncio.Event()
        first = [True]

        async def transport(_m: str, _p: str, headers: dict[str, str], body: dict[str, Any]) -> dict[str, Any]:
            key = headers["Idempotency-Key"]
            cids = [ev["clientOrderId"] for ev in body["events"]]
            calls.append((key, body["batchId"], cids))
            if first[0]:
                first[0] = False
                send_started.set()
                await asyncio.sleep(10)
            return _ack_body(body)

        b = AsyncDropCopyBatcher(transport=transport, lease_id=LEASE_1, max_batch_size=2, max_queue_size=2, max_retries=1)
        b.enqueue(_order("a"))
        task = asyncio.create_task(b.flush())
        await send_started.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

        assert b.stats().queued == 1 and b.stats().in_flight == 0
        b.enqueue(_order("b"))
        assert b.stats().queued == 2
        with pytest.raises(DropCopyBackpressureError):
            b.enqueue(_order("c"))

        await b.close()
        assert len(calls) == 3
        assert calls[0][2] == ["a"]
        assert calls[1] == calls[0]
        assert calls[2][2] == ["b"]
        assert calls[2][0] != calls[0][0]
        assert calls[2][1] != calls[0][1]
        assert b.stats().queued == 0 and b.stats().in_flight == 0 and b.stats().sent == 2

    asyncio.run(scenario())


def test_capacity_includes_in_flight_sync_and_async() -> None:
    started = threading.Event()
    release = threading.Event()
    errors: list[BaseException] = []

    def sync_transport(_m: str, _p: str, _h: dict[str, str], _b: dict[str, Any]) -> dict[str, Any]:
        started.set()
        release.wait(timeout=2.0)
        raise KeyboardInterrupt("stop")

    b = DropCopyBatcher(transport=sync_transport, lease_id=LEASE_1, max_batch_size=2, max_queue_size=2)
    b.enqueue(_order("a"))
    b.enqueue(_order("b"))

    def run_flush() -> None:
        try:
            b.flush()
        except BaseException as exc:
            errors.append(exc)

    t = threading.Thread(target=run_flush)
    t.start()
    assert started.wait(timeout=2.0)
    assert b.stats().in_flight == 2 and b.stats().queued == 0
    with pytest.raises(DropCopyBackpressureError):
        b.enqueue(_order("c"))
    release.set()
    t.join()
    assert len(errors) == 1 and isinstance(errors[0], KeyboardInterrupt)
    assert b.stats().queued == 2 and b.stats().in_flight == 0

    started2 = threading.Event()
    release2 = threading.Event()

    def sync_partial(_m: str, _p: str, _h: dict[str, str], body: dict[str, Any]) -> dict[str, Any]:
        started2.set()
        release2.wait(timeout=2.0)
        return _ack_body(body)

    b2 = DropCopyBatcher(transport=sync_partial, lease_id=LEASE_1, max_batch_size=1, max_queue_size=2)
    b2.enqueue(_order("p1"))
    t2 = threading.Thread(target=b2.flush)
    t2.start()
    assert started2.wait(timeout=2.0)
    b2.enqueue(_order("p2"))
    with pytest.raises(DropCopyBackpressureError):
        b2.enqueue(_order("p3"))
    release2.set()
    t2.join()
    assert b2.stats().sent == 2

    async def async_scenario() -> None:
        send_started = asyncio.Event()

        async def async_transport(_m: str, _p: str, _h: dict[str, str], _b: dict[str, Any]) -> dict[str, Any]:
            send_started.set()
            await asyncio.sleep(10)
            return _ok_resp()

        ba = AsyncDropCopyBatcher(transport=async_transport, lease_id=LEASE_1, max_batch_size=2, max_queue_size=2)
        ba.enqueue(_order("a"))
        ba.enqueue(_order("b"))
        task = asyncio.create_task(ba.flush())
        await send_started.wait()
        assert ba.stats().in_flight == 2 and ba.stats().queued == 0
        with pytest.raises(DropCopyBackpressureError):
            ba.enqueue(_order("c"))
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert ba.stats().queued == 2 and ba.stats().in_flight == 0

    asyncio.run(async_scenario())


def test_transport_event_mutation_does_not_affect_retry_payload() -> None:
    expected = [_fill("f1")]

    sync_seen: list[tuple[str, str, list[dict[str, Any]]]] = []

    def sync_transport(_m: str, _p: str, headers: dict[str, str], body: dict[str, Any]) -> dict[str, Any]:
        import copy

        sync_seen.append((headers["Idempotency-Key"], body["batchId"], copy.deepcopy(body["events"])))
        if len(sync_seen) == 1:
            body["events"][0]["clientOrderId"] = "corrupted"
            body["events"][0]["price"] = "999.99"
            body["events"][0]["metadata"]["tag"] = "tampered"
            body["events"].append(_order("injected"))
            raise ServerError(status=503, code="TMP", message="tmp", retryable=True)
        return _ack_body(body)

    b = DropCopyBatcher(transport=sync_transport, lease_id=LEASE_1, max_retries=1, sleep=lambda _s: None)
    b.enqueue(_fill("f1"))
    b.flush()
    assert len(sync_seen) == 2
    assert sync_seen[0][0] == sync_seen[1][0] and sync_seen[0][1] == sync_seen[1][1]
    assert sync_seen[1][2] == expected
    assert b.stats().sent == 1 and b.stats().retries == 1

    async def async_scenario() -> None:
        async_seen: list[tuple[str, str, list[dict[str, Any]]]] = []

        async def async_transport(_m: str, _p: str, headers: dict[str, str], body: dict[str, Any]) -> dict[str, Any]:
            import copy

            async_seen.append((headers["Idempotency-Key"], body["batchId"], copy.deepcopy(body["events"])))
            if len(async_seen) == 1:
                body["events"][0]["clientOrderId"] = "corrupted"
                body["events"][0]["raw"]["nested"]["ok"] = False
                body["events"].append(_order("injected"))
                raise ServerError(status=503, code="TMP", message="tmp", retryable=True)
            return _ack_body(body)

        ba = AsyncDropCopyBatcher(transport=async_transport, lease_id=LEASE_1, max_retries=1, sleep=lambda _s: _async_record([], _s))
        ba.enqueue(_fill("f1"))
        await ba.flush()
        assert len(async_seen) == 2
        assert async_seen[0][0] == async_seen[1][0] and async_seen[0][1] == async_seen[1][1]
        assert async_seen[1][2] == expected
        assert ba.stats().sent == 1 and ba.stats().retries == 1

    asyncio.run(async_scenario())
