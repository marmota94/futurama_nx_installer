// The SD card package: the release .nro, every file of the disc under game/, and an empty saves/ folder,
// as one streamed ZIP. Each disc file the manifest lists is hashed while it is copied and the archive stops
// with an error if its SHA-256 differs from the manifest's.

import { planZip, zipChunks } from './zip.js';
import { Sha256 } from './sha256.js';

export const ROOT = 'switch/futurama_nx/';
export const ZIP_NAME = 'futurama_nx.zip';
const SLICE = 1024 * 1024;

// Yields blob[offset, offset + size) in 1 MiB slices, reading the next slice while the current one is
// processed. Every slice is a fresh buffer, so a consumer may transfer it.
export async function* blobSlices(blob, offset, size, label) {
  const read = (p) => {
    const end = Math.min(p + SLICE, size);
    return blob.slice(offset + p, offset + end).arrayBuffer().then((b) => {
      if (b.byteLength !== end - p) throw new Error(`${label}: short read (did the file change, or is the image truncated?)`);
      return new Uint8Array(b);
    });
  };
  let p = 0;
  let next = size > 0 ? read(0) : null;
  while (p < size) {
    const cur = await next;
    p += cur.length;
    next = p < size ? read(p) : null;
    yield cur;
  }
}

// check: the result of checkDisc(). nro: a Blob of the release .nro (already checked against the
// manifest). Returns { plan, size, chunks(hooks) }; hooks.onProgress(bytesDone, entryName) is called for
// every chunk.
export function createPackage({ check, nro, nroName = 'futurama_nx.nro', when }) {
  const expected = new Map(check.build.files.map((f) => [f.path.toLowerCase(), f.sha256]));
  const entries = [
    { name: ROOT + nroName, size: nro.size, data: () => blobSlices(nro, 0, nro.size, nroName) },
    ...check.files.map((f) => ({
      name: ROOT + 'game/' + f.path,
      size: f.size,
      path: f.path,
      sha256: expected.get(f.path.toLowerCase()),
      data: () => blobSlices(f.blob, f.offset, f.size, f.path),
    })),
    { name: ROOT + 'saves/', directory: true },
  ];
  const plan = planZip(entries, when);
  return {
    plan,
    size: plan.size,
    async *chunks(hooks = {}) {
      let done = 0;
      let sha = null;
      let current = '';
      const zip = zipChunks(plan, {
        onEntryStart(e) {
          current = e.path ?? e.name.slice(ROOT.length);
        },
        onData(e, chunk) {
          if (e.sha256) (sha ??= new Sha256()).update(chunk);
        },
        onEntryEnd(e) {
          if (!e.sha256) return;
          const got = (sha ?? new Sha256()).hex();
          sha = null;
          if (got !== e.sha256) {
            throw new Error(`${e.path}: its contents differ from the supported ${check.build.edition} disc `
              + `(SHA-256 ${got}, expected ${e.sha256}). This copy is damaged; dump or extract it again.`);
          }
        },
      });
      for await (const chunk of zip) {
        done += chunk.length;
        hooks.onProgress?.(done, current);
        yield chunk;
      }
    },
  };
}
