"""Every SDK source file must parse on Python 3.10, the oldest version in `requires-python`.

Pull requests run only the newest Python. There, `ast.parse(feature_version=(3, 10))` still accepts
f-strings and `*` forms that Python 3.10 refuses, so this file checks those two itself.
"""
from __future__ import annotations

import ast
import io
import sys
import tokenize
from pathlib import Path

import pytest

SRC = Path(__file__).resolve().parents[1] / "src"
FILES = sorted(SRC.rglob("*.py"))


def _in_parentheses(source: str) -> bool:
    """Tell `(a, *b)` from `(a), *b` and `(a), *(b)`: only the first keeps balanced brackets without its ends."""
    if not (source.startswith("(") and source.endswith(")")):
        return False
    try:
        ast.parse(f"[{source[1:-1]}\n]")
    except SyntaxError:
        return False
    return True


def _check_stars(tree: ast.AST, source: str) -> None:
    """Refuse `a[*b]` and `*args: *T`, which need Python 3.11."""
    for node in ast.walk(tree):
        if isinstance(node, ast.Subscript) and isinstance(node.slice, ast.Tuple):
            starred = any(isinstance(item, ast.Starred) for item in node.slice.elts)
            # The parenthesized `a[(*b,)]` is valid on 3.10.
            if starred and not _in_parentheses(ast.get_source_segment(source, node.slice) or ""):
                raise SyntaxError(f"line {node.lineno}: a star in an index needs Python 3.11")
        if isinstance(node, ast.arg) and isinstance(node.annotation, ast.Starred):
            raise SyntaxError(f"line {node.lineno}: a star annotation needs Python 3.11")


def _check_fstrings(source: str) -> None:
    """Refuse a backslash, comment, line break or reused quote inside f-string braces (Python 3.12)."""
    if sys.version_info < (3, 12):
        return  # ast.parse refuses these itself.
    quotes: list[str] = []  # The quote of each open f-string, outermost first.
    last = None
    for token in tokenize.generate_tokens(io.StringIO(source).readline):
        kind = tokenize.tok_name[token.type]
        # An f-string's own text and closing quote are not inside its braces, only inside outer ones.
        outer = quotes[:-1] if kind in ("FSTRING_MIDDLE", "FSTRING_END") else quotes
        if outer:
            continued = last is not None and last.type != tokenize.NL and last.end[0] != token.start[0]
            if (
                continued or "\\" in token.string or token.type == tokenize.COMMENT
                or any(quote in token.string for quote in outer)
                or (token.type == tokenize.NL and any(len(quote) == 1 for quote in outer))
            ):
                raise SyntaxError(f"line {token.start[0]}: this f-string needs Python 3.12")
        if kind == "FSTRING_START":
            quotes.append(token.string.lstrip("rRfF"))
        elif kind == "FSTRING_END":
            quotes.pop()
        last = token


def check_python_310(source: str, filename: str = "<sample>") -> None:
    tree = ast.parse(source, filename=filename, feature_version=(3, 10))
    _check_stars(tree, source)
    _check_fstrings(source)


def test_source_files_were_found() -> None:
    assert SRC / "predictefy" / "direct" / "sxbet_adapter.py" in FILES


@pytest.mark.parametrize("path", FILES, ids=lambda path: str(path.relative_to(SRC)))
def test_source_file_parses_on_python_310(path: Path) -> None:
    check_python_310(path.read_text(encoding="utf-8"), str(path))


@pytest.mark.parametrize("source", [
    "f\"{b'a\\0' + c}\"",
    "f\"{d[\"a\"]}\"",
    "f\"{f\"{a}\"}\"",
    "f\"{f'{a}\\n'}\"",
    "f\"{a\n}\"",
    "f'''{a # note\n}'''",
    "f'''{a + \\\n b}'''",
    "f'{x:{d['a']}}'",
    "a[*b]",
    "a[b, *c]",
    "a[(b), *c]",
    "a[(b), *(c)]",
    "a[*b, (c)]",
    "a[(b, c), *d]",
    "é[(b), *c]",
    "def f(*args: *T): ...",
    "try: ...\nexcept* E: ...",
    "type X = int",
    "def f[T](a: T): ...",
    "class A[T]: ...",
])
def test_guard_refuses_newer_syntax(source: str) -> None:
    with pytest.raises(SyntaxError):
        check_python_310(source)


@pytest.mark.parametrize("source", [
    "f\"{d['a']}\\n{b!r:>{width}}\"",
    "f'''{\n a\n}\\t{d[\"b\"]}'''",
    "f\"{f'{a}'}\" '\\0' f'{{}}'",
    "rf'\\d{a}'",
    "a[(*b,)]",
    "a[(b, *c)]",
    "a[((b), *c)]",
    "a[((b), *(c))]",
    "a[(\n    *b,  # note\n)]",
    "a[b, c]",
    "a[()]",
    "[*a, *b]",
    "match a:\n    case 1: ...",
    "with (open(a) as b, open(c) as d): ...",
])
def test_guard_accepts_python_310_syntax(source: str) -> None:
    check_python_310(source)
