#!/usr/bin/env python3
"""Add (or replace) a supported build in release/manifest.json from the maintainer's own disc.

  python tools/make_manifest.py <disc folder> [--edition "Futurama, PAL (Europe)"]

<disc folder> is the extracted disc: the folder that holds default.xbe. The script writes only file names,
sizes and SHA-256 hashes into the manifest, never file contents. A build with the same default.xbe hash is
replaced; other builds stay.
"""

import argparse
import hashlib
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
JUNK = {"desktop.ini", "thumbs.db", ".ds_store"}
EDITIONS = {
    "syspal.img": "Futurama, PAL (Europe)",
    "sysntsc.img": "Futurama, NTSC-U (North America)",
}


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while chunk := f.read(1 << 20):
            h.update(chunk)
    return h.hexdigest()


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("disc", type=Path, help="the extracted disc (the folder holding default.xbe)")
    ap.add_argument("--edition", help="the name shown to users (default: from SysPAL.img / SysNTSC.img)")
    ap.add_argument("--manifest", type=Path, default=ROOT / "release" / "manifest.json")
    args = ap.parse_args()

    disc = args.disc.resolve()
    files = sorted(
        (p for p in disc.rglob("*") if p.is_file() and p.name.lower() not in JUNK),
        key=lambda p: p.relative_to(disc).as_posix(),
    )
    by_name = {p.relative_to(disc).as_posix().lower(): p for p in files}
    if "default.xbe" not in by_name:
        print(f"error: {disc} has no default.xbe at its root", file=sys.stderr)
        return 1
    edition = args.edition or next((v for k, v in EDITIONS.items() if k in by_name), None)
    if not edition:
        print("error: no SysPAL.img or SysNTSC.img: pass --edition", file=sys.stderr)
        return 1

    entries = []
    for p in files:
        rel = p.relative_to(disc).as_posix()
        print(f"  {rel}", file=sys.stderr)
        entries.append({"path": rel, "size": p.stat().st_size, "sha256": sha256(p)})
    xbe_sha = next(e["sha256"] for e in entries if e["path"].lower() == "default.xbe")
    build = {"edition": edition, "xbe_sha256": xbe_sha, "files": entries}

    manifest = json.loads(args.manifest.read_text(encoding="utf-8")) if args.manifest.exists() else {}
    builds = [b for b in manifest.get("builds", []) if b.get("xbe_sha256") != xbe_sha]
    builds.append(build)
    builds.sort(key=lambda b: b["edition"])
    manifest["builds"] = builds
    args.manifest.parent.mkdir(parents=True, exist_ok=True)
    args.manifest.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8", newline="\n")
    total = sum(e["size"] for e in entries)
    print(f"{edition}: {len(entries)} files, {total} bytes, default.xbe {xbe_sha} -> {args.manifest}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
