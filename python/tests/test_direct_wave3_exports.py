"""Export smoke test for all 9 Wave 1-3 Python Direct adapters (#118)."""
from __future__ import annotations

import predictefy.direct as direct
from predictefy.direct import (
    GeminiDirectAdapter,
    HyperliquidDirectAdapter,
    KalshiDirectAdapter,
    LimitlessDirectAdapter,
    OpinionDirectAdapter,
    PolymarketDirectAdapter,
    PolymarketUsDirectAdapter,
    PredictfunDirectAdapter,
    SxbetDirectAdapter,
)
from predictefy.direct.ctf_venues import (
    LimitlessDirectAdapter as CtfLimitlessDirectAdapter,
    OpinionDirectAdapter as CtfOpinionDirectAdapter,
    PredictfunDirectAdapter as CtfPredictfunDirectAdapter,
)
from predictefy.direct.gemini_adapter import (
    GeminiDirectAdapter as SourceGeminiDirectAdapter,
)
from predictefy.direct.hyperliquid_adapter import (
    HyperliquidDirectAdapter as SourceHyperliquidDirectAdapter,
)
from predictefy.direct.kalshi_adapter import (
    KalshiDirectAdapter as SourceKalshiDirectAdapter,
)
from predictefy.direct.polymarket_adapter import (
    PolymarketDirectAdapter as SourcePolymarketDirectAdapter,
)
from predictefy.direct.polymarket_us_adapter import (
    PolymarketUsDirectAdapter as SourcePolymarketUsDirectAdapter,
)
from predictefy.direct.sxbet_adapter import (
    SxbetDirectAdapter as SourceSxbetDirectAdapter,
)

EXPECTED_ADAPTERS: dict[str, tuple[type[object], type[object]]] = {
    "PolymarketDirectAdapter": (PolymarketDirectAdapter, SourcePolymarketDirectAdapter),
    "KalshiDirectAdapter": (KalshiDirectAdapter, SourceKalshiDirectAdapter),
    "PolymarketUsDirectAdapter": (
        PolymarketUsDirectAdapter,
        SourcePolymarketUsDirectAdapter,
    ),
    "GeminiDirectAdapter": (GeminiDirectAdapter, SourceGeminiDirectAdapter),
    "SxbetDirectAdapter": (SxbetDirectAdapter, SourceSxbetDirectAdapter),
    "HyperliquidDirectAdapter": (
        HyperliquidDirectAdapter,
        SourceHyperliquidDirectAdapter,
    ),
    "LimitlessDirectAdapter": (LimitlessDirectAdapter, CtfLimitlessDirectAdapter),
    "OpinionDirectAdapter": (OpinionDirectAdapter, CtfOpinionDirectAdapter),
    "PredictfunDirectAdapter": (PredictfunDirectAdapter, CtfPredictfunDirectAdapter),
}


def test_wave1_to_3_direct_adapters_exported() -> None:
    assert len(EXPECTED_ADAPTERS) == 9
    assert len(direct.__all__) == len(set(direct.__all__))
    for name, (exported, canonical) in EXPECTED_ADAPTERS.items():
        assert name in direct.__all__
        assert getattr(direct, name) is exported
        assert exported is canonical


def test_direct_all_entries_resolve() -> None:
    for name in direct.__all__:
        assert hasattr(direct, name), f"Missing export listed in __all__: {name}"
