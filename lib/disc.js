// The user's copy of the game, as a list of files relative to the disc root, and the check against the
// supported builds of release/manifest.json. Works on anything Blob-like (a browser File, or a Blob from
// Node's fs.openAsBlob), so the Node tests run the same code as the page.

import { readXdvdfs } from './xdvdfs.js';

// Files an operating system leaves in folders; they are not part of the disc.
const JUNK = new Set(['desktop.ini', 'thumbs.db', '.ds_store']);

export class CheckError extends Error {}

// A source: { kind, label, files: [{ path, size, blob, offset }] } with '/'-separated paths in the disc's
// own spelling; the bytes of a file are blob[offset, offset + size).
export async function sourceFromImage(blob, name = blob.name) {
  const read = async (offset, length) => {
    const b = new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer());
    if (b.length !== length) throw new Error(`Could not read ${name} (short read at byte ${offset}).`);
    return b;
  };
  const x = await readXdvdfs(read, blob.size);
  return {
    kind: 'image',
    label: `${name} (${x.partition})`,
    files: x.files.map((f) => ({ path: f.path, size: f.size, blob, offset: f.offset })),
  };
}

// items: [{ path, blob }] where path is relative to the folder the user chose, its first segment being
// that folder's name (as File.webkitRelativePath is). default.xbe is looked for in that folder and, when
// the user chose a parent folder, one level down.
export function sourceFromFolder(items) {
  const parts = items.map((it) => ({ ...it, segs: it.path.split(/[/\\]/) }));
  const isXbe = (s) => s.toLowerCase() === 'default.xbe';
  let roots = parts.filter((p) => p.segs.length === 2 && isXbe(p.segs[1])).map((p) => p.segs[0]);
  if (!roots.length) roots = parts.filter((p) => p.segs.length === 3 && isXbe(p.segs[2])).map((p) => p.segs.slice(0, 2).join('/'));
  if (!roots.length) {
    throw new CheckError('This folder has no default.xbe. Choose the folder that holds the disc\'s files (default.xbe, SysPAL.img, video, ...), or the folder just above it.');
  }
  if (roots.length > 1) {
    throw new CheckError(`This folder holds more than one game (${roots.map((r) => r + '/').join(', ')}). Choose one of them.`);
  }
  const prefix = roots[0] + '/';
  const files = [];
  for (const p of parts) {
    const rel = p.segs.join('/');
    if (!rel.startsWith(prefix) || JUNK.has(p.segs[p.segs.length - 1].toLowerCase())) continue;
    files.push({ path: rel.slice(prefix.length), size: p.blob.size, blob: p.blob, offset: 0 });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { kind: 'folder', label: prefix, files };
}

export async function sha256Hex(bytes) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
}

// Checks a source against the manifest. Returns { build, xbeSha256, files, extras } or throws CheckError
// with the message to show.
export async function checkDisc(source, manifest) {
  const byName = new Map(source.files.map((f) => [f.path.toLowerCase(), f]));
  const xbe = byName.get('default.xbe');
  if (!xbe) {
    throw new CheckError(source.kind === 'image'
      ? 'This Xbox disc image has no default.xbe at its root: it is not a game disc.'
      : 'No default.xbe found.');
  }
  const bytes = await xbe.blob.slice(xbe.offset, xbe.offset + xbe.size).arrayBuffer();
  const xbeSha256 = await sha256Hex(bytes);
  const build = manifest.builds.find((b) => b.xbe_sha256 === xbeSha256);
  if (!build) {
    throw new CheckError(`This default.xbe is not one this release supports. Its SHA-256: ${xbeSha256}`);
  }
  const missing = [];
  const wrongSize = [];
  const listed = new Set();
  for (const f of build.files) {
    const key = f.path.toLowerCase();
    listed.add(key);
    const have = byName.get(key);
    if (!have) missing.push(f.path);
    else if (have.size !== f.size) wrongSize.push(`${f.path} (${have.size} bytes, expected ${f.size})`);
  }
  if (missing.length) throw new CheckError(`Files are missing: ${missing.join(', ')}`);
  if (wrongSize.length) throw new CheckError(`Files have the wrong size (damaged or from another version): ${wrongSize.join(', ')}`);
  const extras = source.files.filter((f) => !listed.has(f.path.toLowerCase())).map((f) => f.path);
  return { build, xbeSha256, files: source.files, extras };
}
