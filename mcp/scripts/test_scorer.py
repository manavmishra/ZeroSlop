#!/usr/bin/env python3
"""Parity and safety checks for the vendored scorer Worker bundle."""

from __future__ import annotations

import hashlib
import importlib.util
import json
import sys
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
SCORER = ROOT / "mcp" / "scorer" / "src"
VENDORED = {
    "scripts/slopscore.py": "engine/slopscore.py",
    "scripts/register.py": "engine/register.py",
    "scripts/rerank.py": "engine/rerank.py",
    "scripts/safeio.py": "engine/safeio.py",
    "scripts/text_hygiene.py": "engine/text_hygiene.py",
    "data/patterns.json": "data/patterns.json",
    "data/learned.json": "data/learned.json",
}


def digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes().replace(b"\r\n", b"\n")).hexdigest()


def load_core():
    sys.path.insert(0, str(SCORER))
    spec = importlib.util.spec_from_file_location("scorer_core", SCORER / "scorer_core.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def main() -> int:
    manifest = json.loads((SCORER / "scorer-manifest.json").read_text())
    assert set(manifest) == {"version", *VENDORED}, "unexpected scorer manifest surface"
    for source, target in VENDORED.items():
        expected = manifest[source]
        assert digest(ROOT / source) == expected, f"stale scorer copy: {source}"
        assert digest(SCORER / target) == expected, f"modified vendored scorer: {target}"

    hygiene_spec = importlib.util.spec_from_file_location("vendored_text_hygiene", SCORER / "engine/text_hygiene.py")
    assert hygiene_spec and hygiene_spec.loader
    hygiene = importlib.util.module_from_spec(hygiene_spec)
    hygiene_spec.loader.exec_module(hygiene)
    for case in json.loads((ROOT / "tests/fixtures/text-hygiene.json").read_text()):
        result = hygiene.clean_text_hygiene(case["input"])
        assert result["text"] == case["expected"], case["name"]
        assert hygiene.reverse_text_hygiene(result["text"], result["edits"]) == case["input"], case["name"]
        assert result["statisticalWatermark"]["status"] == "not_verified"

    core = load_core()
    sloppy = (
        "In today's rapidly evolving landscape, it is important to note that "
        "this innovative solution seamlessly empowers teams to unlock value."
    )
    clean = "The importer now maps CSV headers automatically."
    before = core.report(sloppy, "general")
    after = core.report(clean, "general")
    assert before["score"] > after["score"]
    assert before["flags"]
    punctuation = core.report("Maya owns pricing — Omar owns the review. Keep --dry-run enabled.", "professional")["punctuation"]
    assert punctuation["dashes"] == 2, "the public dash field is a count, not a density"
    assert all(isinstance(value, int) and value >= 0 for value in punctuation.values())
    fenced = core.report("Run the command below.\n\n```sh\necho --dry-run\n```", "professional")
    assert fenced["punctuation"]["dashes"] == 0, "fenced code is outside prose punctuation counts"

    ranked = core.rank(sloppy, {"source": sloppy, "clean": clean}, "general")
    assert ranked["name"] == "clean"
    assert ranked["preserved"]
    assert not ranked["invented"]
    assert core.health()["scorerVersion"] == manifest["version"]
    print("scorer parity and boundary checks passed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
