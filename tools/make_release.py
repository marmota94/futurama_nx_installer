#!/usr/bin/env python3
"""Put a futurama_nx build into release/ and rewrite release/manifest.json.

  python tools/make_release.py [--port ../futurama_nx] [--nro <file>] [--version 0.1.0]
  python tools/make_release.py --check

Copies the port's build/nx/futurama_nx.nro to release/futurama_nx.nro and records its size and SHA-256
and the port version (read from the port's CMakeLists.txt unless --version is given). The supported
builds in the manifest are kept: tools/make_manifest.py makes those.

--check only verifies that release/futurama_nx.nro matches the manifest (CI runs it).
"""

import argparse
import hashlib
import json
import re
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RELEASE = ROOT / "release"
MANIFEST = RELEASE / "manifest.json"
NRO_NAME = "futurama_nx.nro"


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def port_version(port: Path) -> str:
    text = (port / "CMakeLists.txt").read_text(encoding="utf-8")
    m = re.search(r"project\(\s*futurama_nx\s+VERSION\s+([0-9][0-9.]*)", text)
    if not m:
        raise SystemExit(f"error: no project(futurama_nx VERSION ...) in {port / 'CMakeLists.txt'}: pass --version")
    return m.group(1)


def check() -> int:
    manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
    nro = RELEASE / manifest["nro"]["name"]
    errors = []
    if not nro.is_file():
        errors.append(f"{nro} is missing")
    elif nro.stat().st_size != manifest["nro"]["size"] or sha256(nro) != manifest["nro"]["sha256"]:
        errors.append(f"{nro} is not the one the manifest names")
    if not re.fullmatch(r"\d+\.\d+\.\d+", manifest.get("version", "")):
        errors.append("manifest version is not x.y.z")
    for b in manifest.get("builds", []):
        if not re.fullmatch(r"[0-9a-f]{64}", b.get("xbe_sha256", "")):
            errors.append(f"{b.get('edition')}: bad xbe_sha256")
        names = [f["path"].lower() for f in b.get("files", [])]
        if "default.xbe" not in names:
            errors.append(f"{b.get('edition')}: default.xbe is not in its file list")
        if len(set(names)) != len(names):
            errors.append(f"{b.get('edition')}: a file is listed twice")
    for e in errors:
        print(f"error: {e}", file=sys.stderr)
    if not errors:
        print(f"release {manifest['version']}: {nro.name} ok, {len(manifest.get('builds', []))} supported build(s)")
    return 1 if errors else 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--port", type=Path, default=ROOT.parent / "futurama_nx", help="the futurama_nx checkout")
    ap.add_argument("--nro", type=Path, help="the .nro to release (default: <port>/build/nx/futurama_nx.nro)")
    ap.add_argument("--version", help="the release version (default: from <port>/CMakeLists.txt)")
    ap.add_argument("--check", action="store_true", help="only verify release/ against the manifest")
    args = ap.parse_args()
    if args.check:
        return check()

    src = args.nro or args.port / "build" / "nx" / NRO_NAME
    if not src.is_file():
        print(f"error: {src} not found (build the port first)", file=sys.stderr)
        return 1
    version = args.version or port_version(args.port)
    RELEASE.mkdir(exist_ok=True)
    dst = RELEASE / NRO_NAME
    shutil.copyfile(src, dst)

    manifest = json.loads(MANIFEST.read_text(encoding="utf-8")) if MANIFEST.exists() else {}
    manifest = {
        "version": version,
        "nro": {"name": NRO_NAME, "size": dst.stat().st_size, "sha256": sha256(dst)},
        "builds": manifest.get("builds", []),
    }
    MANIFEST.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8", newline="\n")
    print(f"release {version}: {dst} ({manifest['nro']['size']} bytes, {manifest['nro']['sha256']})")
    if not manifest["builds"]:
        print("warning: no supported builds yet; run tools/make_manifest.py <disc folder>", file=sys.stderr)
    return check()


if __name__ == "__main__":
    sys.exit(main())
