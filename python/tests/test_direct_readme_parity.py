"""Parity checks between predictefy.direct adapters and sdks/python/README.md."""
from __future__ import annotations

import ast
from pathlib import Path
import re

SDK_ROOT = Path(__file__).resolve().parents[1]
DIRECT_DIR = SDK_ROOT / "src" / "predictefy" / "direct"
README_PATH = SDK_ROOT / "README.md"

# Fragmented patterns keep this test file itself free of public-repo audit tokens.
BANNED_PATTERNS = {
    "private_repo_ref": re.compile(r"predictefy" + r"-core", re.I),
    "gcp_region": re.compile(r"\bus-" + r"west1\b", re.I),
    "internal_ip": re.compile(r"\b10\.138\." + r"\d+\.\d+\b"),
    "private_key_block": re.compile(r"-{5}BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-{5}"),
    "github_pat": re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b"),
    "stripe_live_secret": re.compile(r"\bsk_" + r"live_[A-Za-z0-9]{16,}\b"),
    "aws_key_literal": re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
    "jwt_literal": re.compile(r"\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\b"),
    "real_pk_live_key": re.compile(r"\bpk_" + r"live_(?!(?:YOUR_KEY|SUPERSECRETAPIKEY|trade_scoped_key|never_log_this|abc123|test|example|placeholder|xxx|x\b))[A-Za-z0-9_-]{16,}\b"),
    "internal_rollout_label": re.compile(r"\b(?:(?:Phase|Stage)\s+[0-9]+[A-Z]?|(?:Wave|WAVE)\s+[A-Z0-9]+|wave\s+[0-9]+[A-Za-z]?|Post-M\d+|Milestone\s+M?\d+|board\s+#\d+)\b"),
}


def _discover_direct_adapters() -> dict[str, str]:
    found: dict[str, str] = {}
    for path in sorted(DIRECT_DIR.glob("*.py")):
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for node in tree.body:
            if (
                isinstance(node, ast.ClassDef)
                and not node.name.startswith("_")
                and node.name.endswith("DirectAdapter")
                and not any(isinstance(b, ast.Name) and b.id == "Protocol" for b in node.bases)
            ):
                found[node.name] = path.stem
    return found


def _reexported_names() -> set[str]:
    tree = ast.parse((DIRECT_DIR / "__init__.py").read_text(encoding="utf-8"))
    for node in tree.body:
        if isinstance(node, ast.Assign) and isinstance(node.value, (ast.List, ast.Tuple)) and any(
            isinstance(t, ast.Name) and t.id == "__all__" for t in node.targets
        ):
            return {e.value for e in node.value.elts if isinstance(e, ast.Constant) and isinstance(e.value, str)}
    return set()


def _direct_section(readme: str) -> str:
    marker = "## Direct venue orders\n"
    assert marker in readme, "Missing '## Direct venue orders' section in sdks/python/README.md"
    return readme.split(marker, 1)[1].split("\n## ", 1)[0]


def test_readme_documents_all_direct_adapters_and_import_paths() -> None:
    adapters = _discover_direct_adapters()
    assert len(adapters) >= 9, f"Expected >= 9 Direct adapters, found {sorted(adapters)}"
    reexported = _reexported_names()
    section = _direct_section(README_PATH.read_text(encoding="utf-8"))

    for cls_name, module_stem in sorted(adapters.items()):
        assert cls_name in section, f"Missing Direct adapter {cls_name} in sdks/python/README.md"
        expected_import = "predictefy.direct" if cls_name in reexported else f"predictefy.direct.{module_stem}"
        assert expected_import in section, f"Missing import path {expected_import} for {cls_name}"

    assert "predictefy-exec-core" in section and "predictefy_exec_core" in section
    assert "native_signer=False" in section
    assert "\u2014" not in section


def test_readme_has_no_banned_secrets_or_internal_labels() -> None:
    text = README_PATH.read_text(encoding="utf-8")
    hits = [name for name, pattern in BANNED_PATTERNS.items() if pattern.search(text)]
    assert not hits, f"Banned pattern(s) found in sdks/python/README.md: {hits}"
