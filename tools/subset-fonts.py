#!/usr/bin/env python3
"""
NIGHTLINES — Single-Process WOFF2 Font Subsetter with SHA-256 Content Caching.

Replaces 4x repeated subprocess invocations of `pyftsubset` / `python3 -m fontTools.subset`
inside `build.mjs` with one Python process and content-addressed caching under
`.arena/fonts/.cache.json`.

Usage (from build.mjs via stdin JSON):
    python3 tools/subset-fonts.py < manifest.json

Manifest JSON shape:
    {
      "cacheFile": ".arena/fonts/.cache.json",
      "jobs": [
        { "key": "F_JBM_R", "src": "src/ui/vendor/JetBrainsMono-Regular.woff2",
          "out": ".arena/fonts/JetBrainsMono-Regular.woff2", "unicodes": "U+0020,..." }
      ]
    }
"""

from __future__ import annotations

import hashlib
import json
import os
import sys
from pathlib import Path

from fontTools.subset import main as fonttools_subset_main


CACHE_SCHEMA = "nightlines-font-subset-v1"


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def load_cache(cache_path: Path) -> dict[str, dict[str, str]]:
    if not cache_path.is_file():
        return {}
    try:
        data = json.loads(cache_path.read_text(encoding="utf-8"))
        if isinstance(data, dict) and data.get("schema") == CACHE_SCHEMA and isinstance(data.get("entries"), dict):
            return data["entries"]
    except Exception:
        pass
    return {}


def save_cache(cache_path: Path, entries: dict[str, dict[str, str]]) -> None:
    cache_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = cache_path.with_suffix(".tmp")
    tmp.write_text(
        json.dumps({"schema": CACHE_SCHEMA, "entries": entries}, indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )
    os.replace(tmp, cache_path)


def run_jobs(manifest: dict) -> list[dict]:
    cache_path = Path(manifest.get("cacheFile", ".arena/fonts/.cache.json"))
    entries = load_cache(cache_path)
    results = []
    cache_dirty = False

    for job in manifest.get("jobs", []):
        key = str(job["key"])
        src = Path(job["src"])
        out = Path(job["out"])
        unicodes = str(job["unicodes"])

        if not src.is_file():
            raise FileNotFoundError(f"Source font not found: {src}")

        out.parent.mkdir(parents=True, exist_ok=True)
        src_hash = sha256_file(src)
        sig = hashlib.sha256(
            f"{CACHE_SCHEMA}|{src_hash}|{unicodes}|woff2|layout=*|desub|no-hint".encode("utf-8")
        ).hexdigest()

        prev = entries.get(key)
        cached_hit = False
        if prev and prev.get("sig") == sig and out.is_file():
            if sha256_file(out) == prev.get("outHash"):
                cached_hit = True

        if not cached_hit:
            args = [
                str(src),
                "--flavor=woff2",
                "--layout-features=*",
                f"--unicodes={unicodes}",
                "--desubroutinize",
                "--no-hinting",
                f"--output-file={out}",
            ]
            # Suppress noisy fontTools warnings on stdout so stdout stays pure JSON
            saved_stdout = sys.stdout
            sys.stdout = sys.stderr
            try:
                fonttools_subset_main(args)
            finally:
                sys.stdout = saved_stdout
            entries[key] = {"sig": sig, "outHash": sha256_file(out)}
            cache_dirty = True

        results.append(
            {
                "key": key,
                "file": src.name,
                "out": str(out),
                "bytes": out.stat().st_size,
                "cached": cached_hit,
            }
        )

    if cache_dirty or not cache_path.is_file():
        save_cache(cache_path, entries)
    return results


def main() -> int:
    raw = sys.stdin.read()
    if not raw.strip():
        sys.stderr.write("subset-fonts.py expects a JSON manifest on stdin.\n")
        return 2
    manifest = json.loads(raw)
    results = run_jobs(manifest)
    sys.stdout.write(json.dumps({"ok": True, "results": results}) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
