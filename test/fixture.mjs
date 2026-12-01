// Builds small synthetic XDVDFS (XISO) images for the tests. Not a general mastering tool: enough of the
// format to exercise the reader (balanced entry trees, sector padding, nested and empty directories).
//
// tree: { name: Uint8Array | tree }. Returns the trimmed XISO as a Uint8Array (volume descriptor at 0x10000).

const SECTOR = 2048;
const MAGIC = 'MICROSOFT*XBOX*MEDIA';

function sortNames(names) {
  // XDVDFS orders names case-insensitively (upper case).
  return names.slice().sort((a, b) => {
    const x = a.toUpperCase(), y = b.toUpperCase();
    return x < y ? -1 : x > y ? 1 : 0;
  });
}

function entryLength(name) {
  return (14 + name.length + 3) & ~3;
}

// Lays a directory's entries out as a balanced binary tree; returns { order, offsets, size }.
function layoutTable(names) {
  const sorted = sortNames(names);
  const order = [];
  const build = (lo, hi) => {
    if (lo > hi) return null;
    const mid = (lo + hi) >> 1;
    const node = { name: sorted[mid] };
    order.push(node);
    node.left = build(lo, mid - 1);
    node.right = build(mid + 1, hi);
    return node;
  };
  build(0, sorted.length - 1);
  let pos = 0;
  for (const node of order) {
    const len = entryLength(node.name);
    if ((pos % SECTOR) + len > SECTOR) pos = Math.ceil(pos / SECTOR) * SECTOR;   // never cross a sector
    node.offset = pos;
    pos += len;
  }
  return { order, size: Math.max(SECTOR, Math.ceil(pos / SECTOR) * SECTOR) };
}

export function makeXiso(tree) {
  // Pass 1: lay out every directory table and give it sectors, then give every file sectors.
  let next = 33;
  const dirs = [];
  const files = [];
  const visit = (node) => {
    const names = Object.keys(node);
    const dir = { node, table: layoutTable(names) };
    dirs.push(dir);
    dir.sector = next;
    next += dir.table.size / SECTOR;
    for (const name of names) if (!(node[name] instanceof Uint8Array)) dir[name] = visit(node[name]);
    return dir;
  };
  const root = visit(tree);
  for (const dir of dirs) {
    for (const name of Object.keys(dir.node)) {
      const data = dir.node[name];
      if (!(data instanceof Uint8Array)) continue;
      const f = { data, sector: data.length ? next : 0 };
      next += Math.ceil(data.length / SECTOR);
      files.push(f);
      dir['file:' + name] = f;
    }
  }
  const image = new Uint8Array(next * SECTOR);
  const dv = new DataView(image.buffer);

  // Volume descriptor.
  const vd = 32 * SECTOR;
  for (let i = 0; i < MAGIC.length; i++) {
    image[vd + i] = MAGIC.charCodeAt(i);
    image[vd + SECTOR - MAGIC.length + i] = MAGIC.charCodeAt(i);
  }
  dv.setUint32(vd + 20, root.sector, true);
  dv.setUint32(vd + 24, root.table.size, true);

  // Pass 2: the tables and the file data.
  for (const dir of dirs) {
    const at = dir.sector * SECTOR;
    image.fill(0xff, at, at + dir.table.size);
    for (const n of dir.table.order) {
      const p = at + n.offset;
      const value = dir.node[n.name];
      const isDir = !(value instanceof Uint8Array);
      const target = isDir ? dir[n.name] : dir['file:' + n.name];
      dv.setUint16(p, n.left ? n.left.offset / 4 : 0, true);
      dv.setUint16(p + 2, n.right ? n.right.offset / 4 : 0, true);
      dv.setUint32(p + 4, target.sector, true);
      dv.setUint32(p + 8, isDir ? target.table.size : value.length, true);
      image[p + 12] = isDir ? 0x10 : 0x20;
      image[p + 13] = n.name.length;
      for (let i = 0; i < n.name.length; i++) image[p + 14 + i] = n.name.charCodeAt(i);
      for (let i = 14 + n.name.length; i < entryLength(n.name); i++) image[p + i] = 0xff;
    }
  }
  for (const f of files) image.set(f.data, f.sector * SECTOR);
  return image;
}

// Deterministic pseudo-random bytes.
export function bytes(n, seed = 1) {
  const out = new Uint8Array(n);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < n; i++) {
    x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0;
    out[i] = x & 0xff;
  }
  return out;
}

// Flattens a tree to [{ path, data }] with '/'-separated paths.
export function flatten(tree, prefix = '') {
  const out = [];
  for (const [name, v] of Object.entries(tree)) {
    if (v instanceof Uint8Array) out.push({ path: prefix + name, data: v });
    else out.push(...flatten(v, prefix + name + '/'));
  }
  return out;
}

// A small disc shaped like Futurama's: default.xbe, Sys/Fut images, video/, an empty folder, and names/
// with one file per name length up to maxName (255, the format's limit; less where a folder copy must fit
// Windows' path length limit).
export function sampleDisc({ maxName = 255 } = {}) {
  const names = {};
  for (let len = 1; len <= maxName; len++) names['n'.repeat(len - 1) + String.fromCharCode(65 + (len % 26))] = bytes(len % 7, len);
  return {
    'default.xbe': bytes(3000, 7),
    'SysPAL.img': bytes(5000, 8),                     // spans three sectors
    'FutPAL00.img': bytes(4096, 9),                   // exactly two sectors
    'FutPAL01.img': bytes(1, 10),
    'empty.bin': new Uint8Array(0),
    video: { 'Intro-PAL.xmv': bytes(2500, 11), deeper: { 'x.bin': bytes(17, 12) } },
    xbox: { 'dsstdfx.bin': bytes(900, 13) },
    SaveGameIcons: {},
    names,
  };
}
