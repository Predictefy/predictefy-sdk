"""Rain Arbitrum account indexer: catalog discovery, Multicall3 holdings, and log replay."""
from __future__ import annotations

import base64, json, math, re
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from decimal import Decimal
from typing import Any

from .errors import NetworkError, ValidationError
from .native_signer import keccak256

MULTICALL3_ADDRESS = "0xca11bde05977b3631167028862be2a173976ca11"
HOLDINGS_PER_BATCH = 84
DEFAULT_LOOKBACK_BLOCKS, DEFAULT_LOG_BLOCK_SPAN, DEFAULT_LOG_PAGE_CAP = 2_419_200, 250_000, 10
DEFAULT_MARKET_PAGE_SIZE, DEFAULT_MARKET_PAGE_CAP = 100, 1
DEFAULT_POSITION_MARKET_CAP, DEFAULT_POSITION_OPTION_CAP = 25, 20
_TOKEN_DECIMALS, _PRICE_DECIMALS, _PRICE_SCALE, _MAX_SAFE_INT = 6, 18, 10**18, (1 << 53) - 1

_EVM_RE = re.compile(r"\A0x[0-9a-fA-F]{40}\Z")
_TX_HASH_RE = re.compile(r"\A0x[0-9a-fA-F]{64}\Z")
_UINT_HEX_RE = re.compile(r"\A0x[0-9a-fA-F]+\Z")
_HEX_DATA_RE = re.compile(r"\A0x[0-9a-fA-F]*\Z")
_TOPIC_HEX_RE = re.compile(r"\A0x[0-9a-fA-F]{64}\Z")

_AGGREGATE3_SELECTOR = keccak256(b"aggregate3((address,bool,bytes)[])")[:4]
_V1_GETTERS = (
    ("userVotes", keccak256(b"userVotes(uint256,address)")[:4]),
    ("userVotesInEscrow", keccak256(b"userVotesInEscrow(uint256,address)")[:4]),
    ("userAmountInEscrow", keccak256(b"userAmountInEscrow(uint256,address)")[:4]),
)
_V2_GETTERS = (
    ("userOptionPerSideShares", keccak256(b"userOptionPerSideShares(uint256,uint8,address)")[:4]),
    ("userSharesPerSideInEscrow", keccak256(b"userSharesPerSideInEscrow(uint256,uint8,address)")[:4]),
    ("userFundsPerSideInEscrow", keccak256(b"userFundsPerSideInEscrow(uint256,uint8,address)")[:4]),
)
_EVENT_SPECS: dict[str, tuple[str, tuple[str, ...], tuple[str, ...]]] = {
    "PlaceBuyOrder": ("PlaceBuyOrder(uint256,uint256,uint256,uint256,address)", ("orderOption", "orderPrice", "orderAmount", "orderID"), ("maker",)),
    "PlaceSellOrder": ("PlaceSellOrder(uint256,uint256,uint256,uint256,address)", ("orderOption", "orderPrice", "orderAmount", "orderID"), ("maker",)),
    "PlaceBuyOrderV2": ("PlaceBuyOrder(uint256,uint8,uint256,uint256,uint256,address)", ("orderOption", "optionSide", "orderPrice", "orderAmount", "orderID"), ("maker",)),
    "PlaceSellOrderV2": ("PlaceSellOrder(uint256,uint8,uint256,uint256,uint256,address)", ("orderOption", "optionSide", "orderPrice", "orderAmount", "orderID"), ("maker",)),
    "CancelBuyOrder": ("CancelBuyOrder(uint256,uint256,uint256,uint256,address)", ("orderOption", "orderAmount", "orderPrice", "orderID"), ("orderCreator",)),
    "CancelSellOrder": ("CancelSellOrder(uint256,uint256,uint256,uint256,address)", ("orderOption", "orderAmount", "orderPrice", "orderID"), ("orderCreator",)),
    "EnterOption": ("EnterOption(uint256,uint256,uint256,address)", ("option", "baseAmount", "optionAmount"), ("wallet",)),
    "ExecuteBuyOrder": ("ExecuteBuyOrder(uint256,uint256,uint256,uint256,uint256,address,address)", ("orderOption", "orderPrice", "optionAmount", "baseAmount", "orderID"), ("maker", "taker")),
    "ExecuteSellOrder": ("ExecuteSellOrder(uint256,uint256,uint256,uint256,uint256,address,address)", ("orderOption", "orderPrice", "optionAmount", "baseAmount", "orderID"), ("maker", "taker")),
    "Claim": ("Claim(address,uint256,uint256,uint256,uint256)", ("winnerOption", "liquidityReward", "reward", "totalReward"), ("wallet",)),
}
_EVENT_TOPICS: dict[str, str] = {n: "0x" + keccak256(sig.encode("ascii")).hex() for n, (sig, _, _) in _EVENT_SPECS.items()}
_TOPIC_TO_EVENT: dict[str, tuple[str, tuple[str, ...], tuple[str, ...]]] = {
    _EVENT_TOPICS[n]: (n, df, inf) for n, (_, df, inf) in _EVENT_SPECS.items()
}


@dataclass(frozen=True)
class RainIndexerBounds:
    lookback_blocks: int = DEFAULT_LOOKBACK_BLOCKS
    log_block_span: int = DEFAULT_LOG_BLOCK_SPAN
    log_page_cap: int = DEFAULT_LOG_PAGE_CAP
    market_page_size: int = DEFAULT_MARKET_PAGE_SIZE
    market_page_cap: int = DEFAULT_MARKET_PAGE_CAP
    position_market_cap: int = DEFAULT_POSITION_MARKET_CAP
    position_option_cap: int = DEFAULT_POSITION_OPTION_CAP


def validate_bounds(bounds: RainIndexerBounds) -> RainIndexerBounds:
    for name, val, maximum in (
        ("lookback_blocks", bounds.lookback_blocks, 20_000_000),
        ("log_block_span", bounds.log_block_span, 2_000_000),
        ("log_page_cap", bounds.log_page_cap, 100),
        ("market_page_size", bounds.market_page_size, 100),
        ("market_page_cap", bounds.market_page_cap, 10),
        ("position_market_cap", bounds.position_market_cap, 100),
        ("position_option_cap", bounds.position_option_cap, 100),
    ):
        if type(val) is not int or not 1 <= val <= maximum:
            raise ValidationError(status=400, code="VALIDATION_ERROR", message=f"Invalid Rain {name} bound", retryable=False, exchange="rain")
    return bounds


def _bad(msg: str) -> ValidationError:
    return ValidationError(status=502, code="VENUE_INVALID_RESPONSE", message=msg, retryable=False, exchange="rain")

def _err(msg: str) -> ValidationError:
    return ValidationError(status=400, code="VALIDATION_ERROR", message=msg, retryable=False, exchange="rain")

def _u256_bytes(value: int) -> bytes:
    return value.to_bytes(32, "big")

def _addr_bytes(addr: str) -> bytes:
    return (b"\x00" * 12) + bytes.fromhex(addr[2:])

def _wallet_topic(wallet: str) -> str:
    return "0x" + ("0" * 24) + wallet[2:].lower()

def _scaled(value: int, decimals: int) -> float:
    parsed = float(Decimal(value) / (Decimal(10) ** decimals))
    if not math.isfinite(parsed):
        raise _bad("Rain account value is out of range")
    return 0.0 if parsed == 0 else parsed

def _pool_generation(pool: Mapping[str, Any]) -> str:
    return "v2" if isinstance(pool.get("subPools"), list) and len(pool["subPools"]) > 0 else "v1"

def _size_decimals(pool: Mapping[str, Any]) -> int:
    token = pool.get("token")
    return int(token["tokenDecimals"]) if isinstance(token, Mapping) and token.get("tokenDecimals") is not None else _TOKEN_DECIMALS

def _canonical_market_id(pool: Mapping[str, Any]) -> str:
    return f"rain:{_pool_generation(pool)}:{pool['_id']}"

def _outcome_id(pool: Mapping[str, Any], option: int) -> str:
    if not 1 <= option <= _MAX_SAFE_INT:
        raise _bad("Invalid Rain option index")
    return f"rain:{_pool_generation(pool)}:{pool['_id']}:{option}"


def _valid_pool(pool: Any) -> bool:
    if not isinstance(pool, Mapping): return False
    pid, addr = pool.get("_id"), pool.get("contractAddress")
    if type(pid) is not str or not pid or type(addr) is not str or not _EVM_RE.fullmatch(addr): return False
    token = pool.get("token")
    if token is not None:
        if not isinstance(token, Mapping): return False
        dec = token.get("tokenDecimals")
        if dec is not None and (type(dec) is not int or not 0 <= dec <= 18): return False
    opts, subs = pool.get("options"), pool.get("subPools")
    valid_opts = isinstance(opts, list) and len(opts) > 0 and all(isinstance(o, Mapping) and type(o.get("optionName")) is str and type(o.get("choiceIndex")) is int and o["choiceIndex"] >= 1 for o in opts)
    valid_subs = isinstance(subs, list) and len(subs) > 0 and all(isinstance(s, Mapping) and type(s.get("question")) is str and type(s.get("subPoolIndex")) is int and s["subPoolIndex"] >= 1 for s in subs)
    return valid_subs or valid_opts


def _is_single_subpool_binary(pool: Mapping[str, Any]) -> bool:
    subs = pool.get("subPools")
    if not isinstance(subs, list) or len(subs) != 1 or not isinstance(subs[0], Mapping): return False
    sub = subs[0]
    if sub.get("subPoolIndex") != 1: return False
    raw_q = sub.get("question")
    if type(raw_q) is not str or not raw_q.strip(): return False
    pool_q = pool.get("question") or pool.get("title")
    q_low = raw_q.strip().lower()
    if q_low != "yes" and (type(pool_q) is not str or q_low != pool_q.strip().lower()): return False
    opts = sub.get("options")
    if not isinstance(opts, list) or len(opts) != 2: return False
    return {str(o.get("optionName", "")).strip().lower() for o in opts if isinstance(o, Mapping)} == {"yes", "no"}


def _catalog_page(catalog_get: Callable[[dict[str, Any]], Any], offset: int, page_size: int, live: bool) -> tuple[list[Mapping[str, Any]], int | None, int | None]:
    params: dict[str, Any] = {"limit": page_size, "offset": offset}
    if live: params["status"] = "Live"
    payload = catalog_get(params)
    if not isinstance(payload, Mapping): raise _bad("Malformed Rain catalog response")
    status_code, data = payload.get("statusCode"), payload.get("data")
    if (status_code is not None and status_code != 200) or not isinstance(data, Mapping): raise _bad("Malformed Rain catalog response")
    pools, count, pages = data.get("pools"), data.get("count"), data.get("pages")
    if not isinstance(pools, list): raise _bad("Malformed Rain catalog response")
    if count is not None and (type(count) is not int or count < offset + len(pools)): raise _bad("Malformed Rain catalog totals")
    if pages is not None and (type(pages) is not int or pages < 0 or (pages == 0 and len(pools) > 0)): raise _bad("Malformed Rain catalog totals")
    seen_ids: set[str] = set()
    for pool in pools:
        if not _valid_pool(pool): raise _bad("Malformed Rain catalog market")
        pid = pool["_id"]
        if not pid.strip() or pid in seen_ids: raise _bad("Malformed or repeated Rain catalog market")
        seen_ids.add(pid)
    return pools, count, pages


def fetch_markets(catalog_get: Callable[[dict[str, Any]], Any], bounds: RainIndexerBounds, *, include_ended: bool) -> list[Mapping[str, Any]]:
    pools: dict[str, Mapping[str, Any]] = {}
    for live in ((True, False) if include_ended else (True,)):
        seen: set[str] = set()
        count: int | None = None
        pages: int | None = None
        for page_idx in range(bounds.market_page_cap):
            page_pools, p_count, p_pages = _catalog_page(catalog_get, page_idx * bounds.market_page_size, bounds.market_page_size, live)
            if count is None: count = p_count
            if pages is None: pages = p_pages
            end = page_idx * bounds.market_page_size + len(page_pools)
            more_pages = pages is not None and pages > page_idx + 1
            more_rows = count is not None and count > end
            if (
                (p_count is not None and p_count != count) or (p_pages is not None and p_pages != pages)
                or (count is not None and end > count) or (count is not None and pages is not None and more_rows != more_pages)
                or (len(page_pools) < bounds.market_page_size and (more_rows or more_pages))
                or (len(page_pools) == 0 and pages is not None and pages >= page_idx + 1 and page_idx > 0)
            ):
                raise _bad("Incomplete Rain account catalog")
            for pool in page_pools:
                addr = pool["contractAddress"].lower()
                if addr in seen: raise _bad("Repeated Rain account market")
                seen.add(addr)
                pools[addr] = pool
            if len(page_pools) < bounds.market_page_size or ((count is not None or pages is not None) and not more_pages and not more_rows):
                break
    return list(pools.values())


def encode_aggregate3(calls: list[tuple[str, bytes]]) -> str:
    """ABI-encode Multicall3.aggregate3((address target, bool allowFailure, bytes callData)[])."""
    encoded_tuples = [
        _addr_bytes(target) + _u256_bytes(1) + _u256_bytes(96) + _u256_bytes(len(cd)) + cd + (b"\x00" * ((-len(cd)) % 32))
        for target, cd in calls
    ]
    offset, offsets = len(encoded_tuples) * 32, []
    for tup in encoded_tuples:
        offsets.append(_u256_bytes(offset))
        offset += len(tup)
    body = _u256_bytes(32) + _u256_bytes(len(encoded_tuples)) + b"".join(offsets) + b"".join(encoded_tuples)
    return "0x" + (_AGGREGATE3_SELECTOR + body).hex()


def decode_aggregate3(reply: Any, expected_count: int) -> list[int]:
    """Decode Multicall3.aggregate3 return data into uint256 results, failing closed on revert."""
    if type(reply) is not str or not _HEX_DATA_RE.fullmatch(reply) or len(reply) % 2 != 0: raise _bad("Malformed Rain position read")
    raw = bytes.fromhex(reply[2:])
    if len(raw) < 64: raise _bad("Malformed Rain position read")

    def read_u256(pos: int) -> int:
        if pos < 0 or pos + 32 > len(raw): raise _bad("Malformed Rain position read")
        return int.from_bytes(raw[pos : pos + 32], "big")

    arr_off = read_u256(0)
    count = read_u256(arr_off)
    if count != expected_count: raise _bad("Malformed Rain position read")
    elem_base, results = arr_off + 32, []
    for idx in range(count):
        tuple_pos = elem_base + read_u256(elem_base + idx * 32)
        success_word = read_u256(tuple_pos)
        if success_word not in (0, 1): raise _bad("Malformed Rain position read")
        if success_word == 0:
            raise NetworkError(status=502, code="VENUE_RPC_ERROR", message="Rain market rejected a position read", retryable=True, exchange="rain")
        bytes_pos = tuple_pos + read_u256(tuple_pos + 32)
        if read_u256(bytes_pos) != 32 or bytes_pos + 64 > len(raw): raise _bad("Malformed Rain position read")
        results.append(int.from_bytes(raw[bytes_pos + 32 : bytes_pos + 64], "big"))
    return results


def _decode_offset(cursor: str | None) -> int:
    if cursor is None: return 0
    if type(cursor) is not str or not cursor or len(cursor) > 4096: raise _err("Invalid Rain account cursor")
    try:
        raw = base64.urlsafe_b64decode((cursor + "=" * (-len(cursor) % 4)).encode("ascii"))
        if base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=") != cursor: raise ValueError
        data = json.loads(raw.decode("utf-8"))
        if isinstance(data, dict) and type(data.get("offset")) is int and data["offset"] >= 0: return data["offset"]
    except Exception:
        pass
    raise _err("Invalid Rain account cursor")


def _paginate(rows: list[dict[str, Any]], limit: int, cursor: str | None, as_of: str) -> dict[str, Any]:
    offset = _decode_offset(cursor)
    selected = rows[offset : offset + limit]
    next_offset = offset + len(selected)
    next_cur = base64.urlsafe_b64encode(json.dumps({"offset": next_offset}, separators=(",", ":")).encode()).decode("ascii").rstrip("=") if next_offset < len(rows) else None
    return {"rows": selected, "nextCursor": next_cur, "asOf": as_of}


def index_rain_positions(
    account_id: str, *, limit: int, cursor: str | None, bounds: RainIndexerBounds,
    catalog_get: Callable[[dict[str, Any]], Any], rpc_call: Callable[[str, list[Any]], Any], as_of: str,
) -> dict[str, Any]:
    markets = fetch_markets(catalog_get, bounds, include_ended=False)[: bounds.position_market_cap]
    holdings: list[dict[str, Any]] = []
    for market in markets:
        subs = market.get("subPools")
        outcomes = [(s["subPoolIndex"], s["question"]) for s in subs] if isinstance(subs, list) and subs else [(o["choiceIndex"], o["optionName"]) for o in market.get("options", ())]
        if len(outcomes) > bounds.position_option_cap:
            raise NetworkError(status=502, code="VENUE_LIMIT_EXCEEDED", message="Rain position option cap exceeded", retryable=False, exchange="rain")
        target, gen = market["contractAddress"], _pool_generation(market)
        if gen == "v1":
            for choice_idx, opt_name in outcomes:
                label = opt_name.strip().lower()
                side = "yes" if label == "yes" else ("no" if label == "no" else "long")
                calls = [(target, sel + _u256_bytes(choice_idx) + _addr_bytes(account_id)) for _, sel in _V1_GETTERS]
                holdings.append({"market": market, "positionId": f"{target}:{choice_idx}", "outcomeId": f"rain:v1:{market['_id']}:{choice_idx}", "side": side, "getters": [n for n, _ in _V1_GETTERS], "calls": calls, "v2": False})
        else:
            binary = _is_single_subpool_binary(market)
            for choice_idx, _ in outcomes:
                for side_name, side_idx in (("yes", 1), ("no", 2)):
                    oid = f"rain:v2:{market['_id']}:{side_idx}" if binary else (f"rain:v2:{market['_id']}:{choice_idx}" if side_name == "yes" else None)
                    calls = [(target, sel + _u256_bytes(choice_idx) + _u256_bytes(side_idx) + _addr_bytes(account_id)) for _, sel in _V2_GETTERS]
                    holdings.append({"market": market, "positionId": f"{target}:{choice_idx}:{side_name}", "outcomeId": oid, "side": "long" if (side_name == "yes" and not binary) else side_name, "getters": [n for n, _ in _V2_GETTERS], "calls": calls, "v2": True})

    rows: list[dict[str, Any]] = []
    if holdings:
        block = rpc_call("eth_blockNumber", [])
        if type(block) is not str or not _UINT_HEX_RE.fullmatch(block): raise _bad("Malformed Rain block number")
        for start in range(0, len(holdings), HOLDINGS_PER_BATCH):
            batch = holdings[start : start + HOLDINGS_PER_BATCH]
            flat_calls = [call for item in batch for call in item["calls"]]
            words = decode_aggregate3(rpc_call("eth_call", [{"to": MULTICALL3_ADDRESS, "data": encode_aggregate3(flat_calls)}, block]), len(flat_calls))
            pos = 0
            for item in batch:
                n_calls = len(item["calls"])
                atoms = words[pos : pos + n_calls]
                pos += n_calls
                held = atoms[0] if item["v2"] else (atoms[0] + atoms[1])
                if held == 0: continue
                market = item["market"]
                rows.append({
                    "venue": "rain", "accountId": account_id, "positionId": item["positionId"],
                    "marketId": market["_id"], "canonicalMarketId": _canonical_market_id(market),
                    "outcomeId": item["outcomeId"], "side": item["side"],
                    "size": _scaled(held, _size_decimals(market)),
                    "avgEntryPrice": None, "markPrice": None, "unrealizedPnl": None, "realizedPnl": None,
                    "status": "open", "asOf": as_of, "raw": {f"{g}Atoms": str(v) for g, v in zip(item["getters"], atoms)},
                })
    return _paginate(rows, limit, cursor, as_of)


def _decode_log(entry: Any) -> dict[str, Any] | None:
    if not isinstance(entry, Mapping): raise _bad("Malformed Rain account log")
    removed = entry.get("removed")
    if removed is not None and type(removed) is not bool: raise _bad("Malformed Rain account log")
    if removed is True: return None
    addr, data, topics = entry.get("address"), entry.get("data"), entry.get("topics")
    blk, lidx, txh = entry.get("blockNumber"), entry.get("logIndex"), entry.get("transactionHash")
    if (
        type(addr) is not str or not _EVM_RE.fullmatch(addr)
        or type(data) is not str or not _HEX_DATA_RE.fullmatch(data) or len(data) % 2 != 0
        or not isinstance(topics, list) or not topics or not all(type(t) is str and bool(_TOPIC_HEX_RE.fullmatch(t)) for t in topics)
        or type(blk) is not str or not _UINT_HEX_RE.fullmatch(blk)
        or type(lidx) is not str or not _UINT_HEX_RE.fullmatch(lidx)
        or type(txh) is not str or not _TX_HASH_RE.fullmatch(txh)
    ):
        raise _bad("Malformed Rain account log")
    spec = _TOPIC_TO_EVENT.get(topics[0].lower())
    if spec is None: raise _bad("Malformed Rain account event")
    event_name, data_fields, indexed_fields = spec
    raw_data = bytes.fromhex(data[2:])
    if len(topics) != 1 + len(indexed_fields) or len(raw_data) != 32 * len(data_fields):
        raise _bad("Malformed Rain account event")
    args: dict[str, Any] = {f: int.from_bytes(raw_data[i * 32 : (i + 1) * 32], "big") for i, f in enumerate(data_fields)}
    for i, field in enumerate(indexed_fields):
        topic_bytes = bytes.fromhex(topics[1 + i][2:])
        if topic_bytes[:12] != b"\x00" * 12: raise _bad("Malformed Rain account event")
        args[field] = "0x" + topic_bytes[12:].hex()
    return {"eventName": event_name, "args": args, "address": addr.lower(), "blockNumber": int(blk, 16), "logIndex": int(lidx, 16), "txHash": txh.lower()}


def _scan_logs(rpc_call: Callable[[str, list[Any]], Any], bounds: RainIndexerBounds, markets: list[Mapping[str, Any]], topics: list[Any]) -> list[dict[str, Any]]:
    if not markets: return []
    latest_hex = rpc_call("eth_blockNumber", [])
    if type(latest_hex) is not str or not _UINT_HEX_RE.fullmatch(latest_hex): raise _bad("Malformed Rain block number")
    to_block, remaining, addresses, decoded = int(latest_hex, 16), bounds.lookback_blocks, [m["contractAddress"] for m in markets], []
    for _ in range(bounds.log_page_cap):
        if remaining <= 0: break
        page_size = min(remaining, bounds.log_block_span)
        from_block = (to_block - page_size + 1) if to_block >= page_size else 0
        raw_logs = rpc_call("eth_getLogs", [{"address": addresses, "fromBlock": hex(from_block), "toBlock": hex(to_block), "topics": topics}])
        if not isinstance(raw_logs, list): raise _bad("Malformed Rain log page")
        for entry in raw_logs:
            log = _decode_log(entry)
            if log is not None: decoded.append(log)
        remaining -= page_size
        if from_block == 0: break
        to_block = from_block - 1
    return decoded


def index_rain_open_orders(
    account_id: str, *, limit: int, cursor: str | None, bounds: RainIndexerBounds,
    catalog_get: Callable[[dict[str, Any]], Any], rpc_call: Callable[[str, list[Any]], Any], as_of: str,
) -> dict[str, Any]:
    markets = fetch_markets(catalog_get, bounds, include_ended=False)
    by_addr = {m["contractAddress"].lower(): m for m in markets}
    names = (
        "PlaceBuyOrder", "PlaceSellOrder", "PlaceBuyOrderV2", "PlaceSellOrderV2",
        "CancelBuyOrder", "CancelSellOrder", "ExecuteBuyOrder", "ExecuteSellOrder",
    )
    logs = _scan_logs(rpc_call, bounds, markets, [[_EVENT_TOPICS[n] for n in names], _wallet_topic(account_id)])
    logs.sort(key=lambda lg: (lg["blockNumber"], lg["logIndex"]))

    orders: dict[str, dict[str, Any]] = {}
    for log in logs:
        market = by_addr.get(log["address"])
        if market is None: raise _bad("Rain log references an unknown market")
        ev, args = log["eventName"], log["args"]
        side, oid = ("buy" if "Buy" in ev else "sell"), args["orderID"]
        key = f"{log['address']}:{side}:{oid}"
        if ev in ("PlaceBuyOrder", "PlaceSellOrder", "PlaceBuyOrderV2", "PlaceSellOrderV2"):
            price_atoms, amount_atoms = args["orderPrice"], args["orderAmount"]
            if not (0 <= price_atoms <= _PRICE_SCALE) or amount_atoms == 0: raise _bad("Invalid Rain open order price or size")
            option_side = args.get("optionSide")
            if option_side is not None and option_side not in (1, 2): raise _bad("Invalid Rain open order optionSide")
            base_outcome = _outcome_id(market, args["orderOption"])
            if option_side is None:
                outcome_id: str | None = base_outcome
            elif _is_single_subpool_binary(market):
                outcome_id = _outcome_id(market, option_side)
            else:
                outcome_id = base_outcome if option_side == 1 else None
            dec = _size_decimals(market)
            raw_order: dict[str, Any] = {"orderAmountAtoms": str(amount_atoms), "orderPriceAtoms": str(price_atoms)}
            if option_side is not None:
                raw_order["optionSide"] = option_side
            orders[key] = {
                "decimals": dec, "originalAtoms": amount_atoms, "remainingAtoms": amount_atoms,
                "row": {
                    "venue": "rain", "accountId": account_id, "orderId": f"rain:{market['_id']}:{side}:{oid}",
                    "marketId": market["_id"], "canonicalMarketId": _canonical_market_id(market),
                    "outcomeId": outcome_id, "side": side, "orderType": "limit",
                    "limitPrice": _scaled(price_atoms, _PRICE_DECIMALS), "originalSize": _scaled(amount_atoms, dec),
                    "filledSize": 0.0, "remainingSize": _scaled(amount_atoms, dec), "status": "open",
                    "createdAt": None, "updatedAt": None,
                    "raw": raw_order,
                },
            }
        elif ev in ("CancelBuyOrder", "CancelSellOrder"):
            orders.pop(key, None)
        elif key in orders:
            existing = orders[key]
            filled_atoms = args["baseAmount"] if side == "buy" else args["optionAmount"]
            existing["remainingAtoms"] = 0 if filled_atoms >= existing["remainingAtoms"] else (existing["remainingAtoms"] - filled_atoms)
            if existing["remainingAtoms"] == 0: orders.pop(key, None)

    rows = [
        {**e["row"], "filledSize": _scaled(e["originalAtoms"] - e["remainingAtoms"], e["decimals"]), "remainingSize": _scaled(e["remainingAtoms"], e["decimals"])}
        for e in orders.values()
    ]
    return _paginate(rows, limit, cursor, as_of)


def index_rain_fills(
    account_id: str, *, limit: int, cursor: str | None, bounds: RainIndexerBounds,
    catalog_get: Callable[[dict[str, Any]], Any], rpc_call: Callable[[str, list[Any]], Any], as_of: str,
) -> dict[str, Any]:
    markets = fetch_markets(catalog_get, bounds, include_ended=True)
    by_addr = {m["contractAddress"].lower(): m for m in markets}
    maker_logs = _scan_logs(rpc_call, bounds, markets, [[_EVENT_TOPICS[n] for n in ("EnterOption", "ExecuteBuyOrder", "ExecuteSellOrder", "Claim")], _wallet_topic(account_id)])
    taker_logs = _scan_logs(rpc_call, bounds, markets, [[_EVENT_TOPICS[n] for n in ("ExecuteBuyOrder", "ExecuteSellOrder")], None, _wallet_topic(account_id)])
    dedup = {f"{lg['txHash']}:{lg['logIndex']}": lg for lg in (*maker_logs, *taker_logs)}
    ordered = sorted(dedup.values(), key=lambda lg: (lg["blockNumber"], lg["logIndex"]), reverse=True)

    rows, acct_low = [], account_id.lower()
    for lg in ordered:
        market = by_addr.get(lg["address"])
        if market is None: raise _bad("Rain log references an unknown market")
        ev, args = lg["eventName"], lg["args"]
        is_exec = ev in ("ExecuteBuyOrder", "ExecuteSellOrder")
        option = args["orderOption"] if is_exec else (args["winnerOption"] if ev == "Claim" else args["option"])
        side: str | None = "buy" if ev == "EnterOption" else None
        if is_exec:
            maker_side = "buy" if ev == "ExecuteBuyOrder" else "sell"
            side = maker_side if args["maker"].lower() == acct_low else ("sell" if maker_side == "buy" else "buy")
        size_atoms, price_atoms = (None if ev == "Claim" else args["optionAmount"]), (args["orderPrice"] if is_exec else None)
        if (price_atoms is not None and not (0 <= price_atoms <= _PRICE_SCALE)) or size_atoms == 0:
            raise _bad("Invalid Rain fill price or size")
        raw_entry: dict[str, Any] = {"event": ev, "blockNumber": str(lg["blockNumber"])}
        if ev == "Claim": raw_entry["totalRewardAtoms"] = str(args["totalReward"])
        rows.append({
            "venue": "rain", "accountId": account_id, "fillId": f"{lg['txHash']}:{lg['logIndex']}",
            "orderId": str(args["orderID"]) if is_exec else None, "marketId": market["_id"],
            "canonicalMarketId": _canonical_market_id(market), "outcomeId": _outcome_id(market, option), "side": side,
            "price": None if price_atoms is None else _scaled(price_atoms, _PRICE_DECIMALS),
            "size": None if size_atoms is None else _scaled(size_atoms, _size_decimals(market)),
            "fee": None, "filledAt": None, "txHash": lg["txHash"], "raw": raw_entry,
        })
    return _paginate(rows, limit, cursor, as_of)
