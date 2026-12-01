// Reader for the Xbox DVD file system (XDVDFS, "XISO"). It follows the port's own reader,
// futurama_nx base/src/core/fs/Xdvdfs.cpp: the same partition offsets, the same tree walk and the same
// treatment of padding and damaged entries (skipped, not fatal).
//
// A trimmed XISO holds only the game partition, so its volume descriptor is at byte 0x10000 (sector 32).
// A full (Redump-style) image starts with the video partition; the game partition then begins at
// 0x18300000 (XGD1, which Futurama uses), 0xFD90000 (XGD2) or 0x2080000 (XGD3).

export const SECTOR = 2048;
export const PARTITIONS = [
  { name: 'XISO', offset: 0 },
  { name: 'full image (XGD1)', offset: 0x18300000 },
  { name: 'full image (XGD2)', offset: 0xfd90000 },
  { name: 'full image (XGD3)', offset: 0x2080000 },
];
const MAGIC = 'MICROSOFT*XBOX*MEDIA';
const ATTR_DIRECTORY = 0x10;
const MAX_DEPTH = 64;

export class NotXdvdfsError extends Error {}

function hasMagic(b, at) {
  for (let i = 0; i < MAGIC.length; i++) if (b[at + i] !== MAGIC.charCodeAt(i)) return false;
  return true;
}

// read(offset, length) resolves to a Uint8Array of exactly that length (offsets are absolute in the image).
// Returns { partition, partitionOffset, files: [{ path, offset, size }], dirs: [path] }: '/'-separated paths
// in the disc's own spelling, absolute byte offsets, in the order of the directory tables.
export async function readXdvdfs(read, imageSize) {
  for (const p of PARTITIONS) {
    const vdAt = p.offset + 32 * SECTOR;
    if (vdAt + SECTOR > imageSize) continue;
    const vd = await read(vdAt, SECTOR);
    // The descriptor carries the magic at its start and again at its end (0x7EC).
    if (!hasMagic(vd, 0) || !hasMagic(vd, SECTOR - MAGIC.length)) continue;
    const dv = new DataView(vd.buffer, vd.byteOffset, vd.byteLength);
    const out = { partition: p.name, partitionOffset: p.offset, files: [], dirs: [] };
    await walk(read, imageSize, p.offset, dv.getUint32(20, true), dv.getUint32(24, true), '', 0, out, new Set());
    return out;
  }
  throw new NotXdvdfsError('This is not an Xbox disc image (no XDVDFS volume descriptor found).');
}

async function walk(read, imageSize, base, sector, size, prefix, depth, out, tables) {
  if (size === 0 || depth > MAX_DEPTH) return;
  const at = base + sector * SECTOR;
  if (tables.has(at)) return;                          // a directory that points back at a parent
  tables.add(at);
  if (at + size > imageSize) throw new Error(`The disc image is truncated: the directory "${prefix || '/'}" lies past its end.`);
  const t = await read(at, size);
  const dv = new DataView(t.buffer, t.byteOffset, t.byteLength);
  // The directory is a binary tree of entries at 4-byte offsets: left / right subtree links (in dwords).
  const stack = [0];
  const seen = new Set();
  const subdirs = [];
  const entries = [];
  while (stack.length) {
    const off = stack.pop();
    if (off + 14 > size || seen.has(off)) continue;
    seen.add(off);
    const left = dv.getUint16(off, true);
    const right = dv.getUint16(off + 2, true);
    if (left === 0xffff && right === 0xffff) continue;   // padding at the end of a sector
    const entrySector = dv.getUint32(off + 4, true);
    const entrySize = dv.getUint32(off + 8, true);
    const attrs = t[off + 12];
    const nameLen = t[off + 13];
    if (off + 14 + nameLen > size) continue;
    let name = '';
    for (let i = 0; i < nameLen; i++) name += String.fromCharCode(t[off + 14 + i]);
    // Right before left so the stack pops the left subtree first: entries come out in name order.
    if (right) stack.push(right * 4);
    if (left) stack.push(left * 4);
    if (!name || name === '.' || name === '..' || /[/\\\0]/.test(name)) continue;
    entries.push({ name, sector: entrySector, size: entrySize, directory: (attrs & ATTR_DIRECTORY) !== 0 });
  }
  for (const e of entries) {
    const path = prefix + e.name;
    if (e.directory) {
      out.dirs.push(path);
      subdirs.push(e);
    } else {
      const offset = base + e.sector * SECTOR;
      if (offset + e.size > imageSize) throw new Error(`The disc image is truncated: ${path} runs past its end.`);
      out.files.push({ path, offset, size: e.size });
    }
  }
  for (const d of subdirs) await walk(read, imageSize, base, d.sector, d.size, prefix + d.name + '/', depth + 1, out, tables);
}
