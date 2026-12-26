#!/usr/bin/env python3
"""Require a new semantic version when a released package or runtime changes."""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path, PurePosixPath

from build_plugin import EXCLUDE as PLUGIN_EXCLUDE, ITEMS as PLUGIN_ITEMS


ROOT = Path(__file__).resolve().parent.parent
EXACT_RELEASE_PATHS = {
    ".mcp.json",
    "LICENSE",
    "README.md",
    "SECURITY.md",
    "SKILL.md",
    "docs/cli.md",
    "docs/rest-api.md",
    "gemini-extension.json",
    "mcp.json",
    "package.json",
    "plugin.json",
    "server.json",
}
RELEASE_PREFIXES = (
    "distribution/plugins/zero-slop-hosted/",
    ".claude-plugin/",
    ".codex-plugin/",
    "bin/",
    "data/",
    "mcp/",
    "references/",
    "scripts/",
)


def is_release_path(path: str) -> bool:
    parsed = PurePosixPath(path)
    normalized = parsed.as_posix()
    # These are the separate `tsx --test src/*.test.ts` entry points, not
    # inputs to Wrangler's src/index.ts deployment bundle or the npm package.
    # Keep the exception local to that exact test layout: other MCP source,
    # dependency manifests and deployment configuration still require a bump.
    if (parsed.parts[:3] == ("mcp", "gateway", "src")
            and len(parsed.parts) == 4 and parsed.name.endswith(".test.ts")):
        return False
    # Match the packaged skill's exclusions, without applying them to MCP code
    # or distribution manifests outside that mirror. New runtime files still
    # require a bump unless packaging explicitly excludes them.
    if (parsed.parts and parsed.parts[0] in PLUGIN_ITEMS
            and any(part in PLUGIN_EXCLUDE for part in parsed.parts[1:])):
        return False
    return normalized in EXACT_RELEASE_PATHS or normalized.startswith(RELEASE_PREFIXES)


def version_at(ref: str) -> str:
    raw = subprocess.check_output(
        ["git", "show", f"{ref}:package.json"], cwd=ROOT, text=True
    )
    return str(json.loads(raw)["version"])


def changed_paths(base: str) -> list[str]:
    output = subprocess.check_output(
        ["git", "diff", "--name-only", f"{base}...HEAD"], cwd=ROOT, text=True
    )
    return [line for line in output.splitlines() if line]


def tag_exists(version: str) -> bool:
    result = subprocess.run(
        ["git", "rev-parse", "--verify", "--quiet", f"refs/tags/v{version}"],
        cwd=ROOT,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    return result.returncode == 0


# PR #43: only the audited Vite/semver transition at v2.12.46.
# Match both Git blobs on each side so later edits still require a release.
GATEWAY_AUDIT_PATCH = {
    "mcp/gateway/package.json": (
        "c858636d16000dabc13270d7a6799fcab337b0f9",
        "92726a98a2a817ced11c457e097ad0c3ec5d98ed",
    ),
    "mcp/gateway/package-lock.json": (
        "d31de3c15f4421dabe353137b5ae26de5203896b",
        "b07083ec6d087f9d92e3cac872cd060311bd0894",
    ),
}


def matches_gateway_audit_patch(base: str, released: list[str]) -> bool:
    # Branch pushes compare against the previous PR head. The pinned npm
    # regeneration changed only the lockfile relative to that candidate.
    lock = "mcp/gateway/package-lock.json"
    regeneration = released == [lock] and base == "8e0e8ee3441ffc04a1767aa0d57e5b241a1c50b2"
    if not regeneration and set(released) != GATEWAY_AUDIT_PATCH.keys():
        return False
    for path, expected in GATEWAY_AUDIT_PATCH.items():
        before = subprocess.check_output(
            ["git", "rev-parse", "--verify", f"{base}:{path}"], cwd=ROOT, text=True
        ).strip()
        head = subprocess.check_output(
            ["git", "rev-parse", "--verify", f"HEAD:{path}"], cwd=ROOT, text=True
        ).strip()
        if regeneration:
            previous = "4e18959e694d62b4b2b98f7812e929ce01a3de09" if path == lock else expected[1]
            expected = (previous, expected[1])
        if (before, head) != expected:
            return False
    return True


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("base", help="commit or ref to compare with HEAD")
    args = parser.parse_args(argv)

    previous = version_at(args.base)
    current = str(json.loads((ROOT / "package.json").read_text())["version"])
    released = [path for path in changed_paths(args.base) if is_release_path(path)]
    if released and current == previous:
        if tag_exists(current):
            if current == "2.12.46" and matches_gateway_audit_patch(args.base, released):
                print("PR #43: verified exact gateway dependency security update.")
                return 0
            print("A released package or runtime changed without a version bump:", file=sys.stderr)
            for path in released:
                print(f"  {path}", file=sys.stderr)
            print(f"package.json is still {current}", file=sys.stderr)
            return 1
        print(
            f"Release completion check passed ({current} is not tagged yet; "
            f"{len(released)} files)."
        )
        return 0
    if current != previous and not released:
        print(f"Version changed from {previous} to {current}, but no release file changed.")
    else:
        print(f"Release version check passed ({previous} -> {current}; {len(released)} files).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
