"""Docstring contract: the scopes the SDK documents must match the server's (#7130)."""

from pathlib import Path

from predictefy.client import ExecClient, PaperClient

README = Path(__file__).resolve().parents[1] / "README.md"


def _doc(obj: object) -> str:
    # Collapse line wrapping so a re-wrapped sentence still matches.
    return " ".join((obj.__doc__ or "").split())


def test_list_venues_accepts_a_read_key() -> None:
    doc = _doc(ExecClient.list_venues)
    assert "``read`` or ``trade`` scope" in doc
    assert "(``trade`` scope)" not in doc


def test_real_money_execution_stays_trade_only() -> None:
    assert "needs the ``trade`` scope" in _doc(ExecClient)


def test_paper_trading_takes_read_or_trade_with_a_personal_key() -> None:
    doc = _doc(PaperClient)
    assert "``read`` or ``trade`` scope" in doc
    assert "personal" in doc


def _section(heading: str) -> str:
    # One "## " section of the README, with line wrapping collapsed.
    body = README.read_text(encoding="utf-8").split(f"\n## {heading}", 1)[1]
    return " ".join(body.split("\n## ", 1)[0].split())


def test_readme_execution_scopes() -> None:
    text = _section("Execution")
    assert "`exec.list_venues()` works with a key that has the `read` or `trade` scope" in text
    assert "Every other execution route needs the `trade` scope" in text
    assert "Every execution route needs" not in text


def test_readme_paper_trading_scopes() -> None:
    text = _section("Paper trading")
    assert "personal API key with the `read` or `trade` scope" in text
    assert "needs an API key with the `trade` scope" not in text
