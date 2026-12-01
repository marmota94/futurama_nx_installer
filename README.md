# futurama_nx web installer

A static web page that turns your own copy of **Futurama (Xbox, 2003)** into a ready-to-copy SD card package
for [futurama_nx](https://github.com/marmota94/futurama_nx), the Nintendo Switch homebrew port. Everything
runs in the browser. Nothing is uploaded, and this repository contains no file from the game.

futurama_nx reads the disc's files unchanged and carries its shaders inside the `.nro`, so the installer does
no conversion: it checks your copy, puts the files where the port expects them and adds the released `.nro`.
It is modelled on [pokersmash-nx-installer](https://github.com/ChanseyIsTheBest/pokersmash-nx-installer).

## Using it

1. **Choose your game:** an Xbox disc image (`.iso`, a full Redump-style image or a trimmed XISO) or the
   folder you extracted the disc to (or the folder just above it).
2. **Check:** the page hashes `default.xbe` and compares it with the supported builds in
   `release/manifest.json`, then checks that every file of that build is present with the right size.
3. **Create the package:** `futurama_nx.zip` (about 1.9 GB for the PAL disc) is written straight to your
   downloads while it is created. Every disc file is also checked against the manifest's SHA-256 as it is
   copied; a damaged file stops the download with an error that names it.
4. **Copy it to the Switch:** extract the ZIP to the SD card's root, merging it with the `switch/` folder:

   ```
   sdmc:/switch/futurama_nx/
   ├── futurama_nx.nro
   ├── game/        default.xbe, SysPAL.img, FutPAL00.img ..., video/, SaveGameIcons/ ... (the disc, unchanged)
   └── saves/
   ```

   Start futurama_nx from the Homebrew Menu (or sphaira) **with title takeover**: hold R while starting a
   game. The Album applet does not give the port enough memory. A sphaira forwarder also works.

   **Updates:** replace only `futurama_nx.nro`. `game/` and `saves/` stay.

No file of the PAL disc is larger than 4 GB (the largest, `FutPAL00.img`, is 603 MB), so FAT32 cards work.

**Browsers:** Chrome, Edge and Firefox on desktop. The page needs a service worker to stream the download,
so it does not work in private windows that block them. Firefox for Android cannot open folders; use a
disc image there.

## How it works

| File | Role |
|---|---|
| `index.html`, `style.css`, `app.js` | The page: choose, check, start the package, progress and log. |
| `lib/xdvdfs.js` | XDVDFS (XISO) reader. Mirrors the port's `base/src/core/fs/Xdvdfs.cpp`: partitions at 0, 0x18300000 (XGD1), 0xFD90000, 0x2080000; binary entry trees; padding and bad entries skipped. |
| `lib/disc.js` | Builds the file list from an image or a folder, finds `default.xbe` and checks the build. |
| `lib/zip.js` | Streaming ZIP writer: STORE, CRC-32 while streaming, data descriptors, ZIP64 when a size or offset reaches 4 GiB. The total size is known up front. |
| `lib/package.js` | The package layout and the per-file SHA-256 check. |
| `lib/crc32.js`, `lib/sha256.js` | CRC-32 (slicing-by-8) and an incremental SHA-256 (WebCrypto cannot hash a stream). |
| `worker.js` | Module Web Worker: checks `release/futurama_nx.nro` against the manifest, then produces the ZIP one chunk per request. |
| `sw.js` | Service worker: answers `download/<id>/futurama_nx.zip` (loaded in a hidden iframe) with a `ReadableStream` that pulls chunks from the worker over a `MessagePort`. |

Files are read with `File.slice()`, never whole, and a disc image's free space is never read. The page pings
the service worker every 10 s during a download so the browser does not stop it.

## Development

```sh
python serve.py 8193 .            # then open http://localhost:8193/ (service workers need localhost or HTTPS)
npm test                          # node --test: XDVDFS and ZIP tests, including a 4 GiB ZIP64 archive (SKIP_BIG=1 skips it)
python test/browser.py            # end to end in Chromium (pip install playwright; python -m playwright install chromium firefox)
python test/browser.py --browser firefox
node test/full_node.mjs <your disc folder or image>         # package your own disc in Node and compare with the manifest
python test/browser.py --disc <your disc folder>            # the same through the real page
```

The synthetic tests build their own XDVDFS images (`test/fixture.mjs`); no game data is needed. GitHub
Actions runs them on every push and deploys `main` to GitHub Pages
(Settings → Pages → Source: GitHub Actions).

## Releasing

The Pages workflow ships the latest [futurama_nx release](https://github.com/marmota94/futurama_nx/releases):
it downloads that release's `futurama_nx.nro` and runs `tools/make_release.py` on it before testing and
deploying. A new port release is picked up within the hour (an hourly check redeploys only when the version
changed), or at once when futurama_nx sends a `futurama_nx-release` `repository_dispatch` event. The
`release/` folder in this repository is only the copy used for local development.

To update the local copy by hand:

1. Build the port (`build/nx/futurama_nx.nro` in a futurama_nx checkout next to this one).
2. `python tools/make_release.py [--port ../futurama_nx] [--version x.y.z]` copies the `.nro` to `release/`
   and writes its size, SHA-256 and the port version into `release/manifest.json`.
3. Only when a new disc build is supported: `python tools/make_manifest.py <disc folder>` adds that build
   (edition, `default.xbe` hash, and the path, size and SHA-256 of every file). It writes names, sizes and
   hashes only, never file contents.
4. Commit `release/` and push to `main`.

`python tools/make_release.py --check` verifies the `.nro` against the manifest (CI runs it).

## Legal

Futurama and the Futurama game belong to their owners. This project is not affiliated with them. It ships no
part of the game; you need your own copy. futurama_nx is built on
[hiburn8/futurama-the-game-the-recomp](https://github.com/hiburn8/futurama-the-game-the-recomp), a C++
decompilation released under CC0. The installer's code is under the MIT license (`LICENSE`).
