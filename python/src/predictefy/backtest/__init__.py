"""Backtesting on Predictefy history — feed, Fill Model v1, fees, engine, report.

    from predictefy import Predictefy
    from predictefy.backtest import Backtest, ReplayFeed, Strategy

    client = Predictefy(api_key="pk_...")
    feed = ReplayFeed(client, "kalshi", "OUTCOME", "2026-01-01", "2026-01-08")
    result = Backtest(feed, MyStrategy(), venue="kalshi").run()
    print(result.report())

Imported separately from the client surface: a plain API user pays nothing for it.

Two properties this package exists to protect:

* **No look-ahead.** Events reach a strategy in ONE order, keyed by when each row
  first became knowable (a candle at its close, not its open), and an order placed
  while handling event N can fill no earlier than event N+1.
* **No invented liquidity.** Matching is Fill Model v1 — the same pessimistic rules
  the paper engine runs, ported from ``packages/fill-model`` and pinned to the same
  golden vectors (architecture record D4: one fill model, two implementations, one
  set of vectors).
"""

from __future__ import annotations

from .events import (
    DEGRADED_QUALITIES,
    RESOLUTION_MS,
    CandleEvent,
    Event,
    TobEvent,
    TradeEvent,
    availability_ts,
    parse_event,
    resolution_ms,
)
from .feed import KIND_ORDER, KIND_ROW, NdjsonFileFeed, ReplayFeed, merge_events
from .fees import (
    FeeEvidence,
    FeeDenomination,
    FeeModel,
    FeeProvenance,
    FillFee,
    OrderFee,
    fee_for_fill,
    fee_for_order,
)
from .fill_model import (
    MAX_MODEL_SHARES,
    MODEL_SHARE_STEP,
    Book,
    BookLevel,
    BookSide,
    Disposition,
    FillModelInputError,
    FillModelConfig,
    FillModelResult,
    FillRule,
    PriorFills,
    Liquidity,
    Side,
    SimFill,
    SimOrder,
    SkipReason,
    Tif,
    apply_fill_model,
    book_time_skip,
)
from .engine import Backtest, Fill, Order, OrderStatus
from .portfolio import ClosedTrade, EquitySample, Portfolio
from .report import SHARPE_CAVEAT, BacktestResult
from .strategy import Context, LookAheadError, Strategy

__all__ = [
    "MAX_MODEL_SHARES",
    "MODEL_SHARE_STEP",
    "FillModelInputError",
    # Events
    "TobEvent",
    "TradeEvent",
    "CandleEvent",
    "Event",
    "parse_event",
    "availability_ts",
    "resolution_ms",
    "RESOLUTION_MS",
    "DEGRADED_QUALITIES",
    # Feeds
    "ReplayFeed",
    "NdjsonFileFeed",
    "merge_events",
    "KIND_ROW",
    "KIND_ORDER",
    # Fill Model v1 (a port of packages/fill-model, pinned by the shared vectors)
    "apply_fill_model",
    "book_time_skip",
    "Book",
    "BookLevel",
    "SimOrder",
    "SimFill",
    "BookSide",
    "FillModelConfig",
    "FillModelResult",
    "PriorFills",
    "Side",
    "Tif",
    "Liquidity",
    "FillRule",
    "Disposition",
    "SkipReason",
    # Fees (rule 4). `fee_for_order` adds the charges that apply once per ORDER
    # (a published minimum, a flat per-transaction fee), which summing fills drops.
    "fee_for_fill",
    "fee_for_order",
    "FillFee",
    "OrderFee",
    "FeeModel",
    "FeeDenomination",
    "FeeEvidence",
    "FeeProvenance",
    # Engine
    "Backtest",
    "Strategy",
    "Context",
    "LookAheadError",
    "Order",
    "OrderStatus",
    "Fill",
    # Portfolio + report
    "Portfolio",
    "EquitySample",
    "ClosedTrade",
    "BacktestResult",
    "SHARPE_CAVEAT",
]
