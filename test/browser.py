#!/usr/bin/env python3
"""End-to-end test of the page in Chromium (Playwright): choose a synthetic disc image or folder, check it,
create the package through the worker and the service worker, and verify the downloaded ZIP.

  pip install playwright && python -m playwright install chromium firefox
  python test/browser.py [--browser chromium|firefox] [--headed] [--disc <real disc folder>]

--disc also runs the maintainer's own disc folder against the real release/manifest.json.
"""

import argparse
import hashlib
import json
import shutil
import subprocess
import sys
import tempfile
import threading
import zipfile
from pathlib import Path

from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from serve import make_server  # noqa: E402

SITE_FILES = ["index.html", "app.js", "worker.js", "sw.js", "style.css", "icon.png", "lib"]
PREFIX = "switch/futurama_nx/"


def copy_site(dst: Path, release_from: Path) -> None:
    dst.mkdir(parents=True)
    for name in SITE_FILES:
        src = ROOT / name
        if src.is_dir():
            shutil.copytree(src, dst / name)
        else:
            shutil.copy2(src, dst / name)
    shutil.copytree(release_from, dst / "release")


def serve(folder: Path):
    httpd = make_server(folder, 0, quiet=True)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd, f"http://localhost:{httpd.server_address[1]}/"


def verify_zip(path: Path, expected: list, nro_sha: str) -> None:
    with zipfile.ZipFile(path) as z:
        assert z.testzip() is None
        names = z.namelist()
        assert names[0] == PREFIX + "futurama_nx.nro", names[0]
        assert hashlib.sha256(z.read(names[0])).hexdigest() == nro_sha
        assert PREFIX + "saves/" in names
        for e in expected:
            name = PREFIX + "game/" + e["path"]
            info = z.getinfo(name)
            assert info.file_size == e["size"], name
            if e["size"] < (64 << 20):
                assert hashlib.sha256(z.read(name)).hexdigest() == e["sha256"], name


def create_and_download(page, out: Path, timeout_ms: int) -> Path:
    expect(page.locator("#create")).to_be_enabled(timeout=30000)
    with page.expect_download(timeout=timeout_ms) as dl:
        page.click("#create")
    d = dl.value
    assert d.suggested_filename == "futurama_nx.zip", d.suggested_filename
    d.save_as(out)
    assert d.failure() is None, d.failure()
    expect(page.locator("#status")).to_contain_text("Done", timeout=timeout_ms)
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--headed", action="store_true")
    ap.add_argument("--browser", choices=["chromium", "firefox"], default="chromium")
    ap.add_argument("--disc", type=Path, help="also test this real disc folder with the real release")
    args = ap.parse_args()

    tmp = Path(tempfile.mkdtemp(prefix="futurama-nx-browser-"))
    try:
        fixture = tmp / "fixture"
        subprocess.run(["node", str(ROOT / "test" / "make_fixture.mjs"), str(fixture)], check=True, stdout=subprocess.DEVNULL)
        manifest = json.loads((fixture / "release" / "manifest.json").read_text())
        expected = json.loads((fixture / "expected.json").read_text())
        site = tmp / "site"
        copy_site(site, fixture / "release")
        httpd, url = serve(site)

        with sync_playwright() as p:
            browser = getattr(p, args.browser).launch(headless=not args.headed)
            ctx = browser.new_context(accept_downloads=True)
            page = ctx.new_page()
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.goto(url)
            expect(page.locator("#version")).to_have_text("version 9.9.9")

            # 1. A disc image.
            page.set_input_files("#pick-image", str(fixture / "game.iso"))
            expect(page.locator("#check")).to_contain_text("Futurama, Test (synthetic), supported.")
            z = create_and_download(page, tmp / "from-image.zip", 60000)
            verify_zip(z, expected, manifest["nro"]["sha256"])
            print("ok: disc image -> zip")

            # 2. The extracted folder (its parent, to exercise the one-level-down search).
            page.set_input_files("#pick-folder", str(fixture))
            expect(page.locator("#check")).to_contain_text("supported.")
            z = create_and_download(page, tmp / "from-folder.zip", 60000)
            verify_zip(z, expected, manifest["nro"]["sha256"])
            print("ok: folder -> zip")

            # 3. Not an Xbox image.
            junk = tmp / "junk.iso"
            junk.write_bytes(b"\x00" * 200000)
            page.set_input_files("#pick-image", str(junk))
            expect(page.locator("#check")).to_have_text("This is not an Xbox disc image (no XDVDFS volume descriptor found).")
            expect(page.locator("#create")).to_be_disabled()
            print("ok: not an Xbox image")

            # 4. A release .nro that is not the manifest's.
            (site / "release" / "futurama_nx.nro").write_bytes(b"not the release")
            page.set_input_files("#pick-image", str(fixture / "game.iso"))
            expect(page.locator("#create")).to_be_enabled()
            page.click("#create")
            expect(page.locator("#status")).to_contain_text("release/futurama_nx.nro is not the one the manifest names")
            shutil.copy2(fixture / "release" / "futurama_nx.nro", site / "release" / "futurama_nx.nro")
            print("ok: wrong release refused")

            # 5. An unsupported default.xbe.
            m = json.loads((site / "release" / "manifest.json").read_text())
            m["builds"][0]["xbe_sha256"] = "0" * 64
            (site / "release" / "manifest.json").write_text(json.dumps(m))
            page.reload()
            page.set_input_files("#pick-image", str(fixture / "game.iso"))
            expect(page.locator("#check")).to_contain_text("This default.xbe is not one this release supports. Its SHA-256: ")
            print("ok: unsupported default.xbe")

            assert not errors, errors

            # 6. Optional: the maintainer's own disc with the real release.
            if args.disc:
                real = tmp / "real-site"
                copy_site(real, ROOT / "release")
                httpd2, url2 = serve(real)
                page2 = ctx.new_page()
                page2.goto(url2)
                page2.set_input_files("#pick-folder", str(args.disc))
                expect(page2.locator("#check")).to_contain_text("supported.", timeout=60000)
                print("check:", page2.locator("#check").inner_text().replace("\n", " | "))
                z = create_and_download(page2, tmp / "real.zip", 30 * 60 * 1000)
                real_manifest = json.loads((ROOT / "release" / "manifest.json").read_text())
                verify_zip(z, real_manifest["builds"][0]["files"], real_manifest["nro"]["sha256"])
                print("status:", page2.locator("#status").inner_text())
                print("ok: real disc -> zip")
                httpd2.shutdown()
            browser.close()
        httpd.shutdown()
        print("PASS")
        return 0
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
