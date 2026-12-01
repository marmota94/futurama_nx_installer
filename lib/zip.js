// Streaming ZIP writer: STORE only (no compression), CRC-32 computed while the data passes, a data
// descriptor after every file (general purpose bit 3) and ZIP64 records wherever a size or an offset
// reaches 0xFFFFFFFF. Every size is known before the first byte is written, so the archive's total length
// is too (planZip), and the download can announce it.

import { crc32 } from './crc32.js';

const SIG_LOCAL = 0x04034b50;
const SIG_DESCRIPTOR = 0x08074b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_EOCD64 = 0x06064b50;
const SIG_LOCATOR64 = 0x07064b50;
export const MAX32 = 0xffffffff;
const MAX16 = 0xffff;
const FLAG_DESCRIPTOR = 0x0008;
const FLAG_UTF8 = 0x0800;
const MADE_BY_UNIX = 3 << 8;

const enc = new TextEncoder();

function setU64(dv, at, v) {
  dv.setBigUint64(at, BigInt(v), true);
}

// MS-DOS date and time of a Date (local time, 2-second resolution).
export function dosDateTime(d) {
  const year = Math.min(Math.max(d.getFullYear(), 1980), 2107);
  return {
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
  };
}

// entries: [{ name, size, directory?, data?() }] where data() returns an (async) iterable of Uint8Array
// holding exactly `size` bytes. Directory names end with '/'. Returns the plan zipChunks() writes.
export function planZip(entries, when = new Date()) {
  const { date, time } = dosDateTime(when);
  const out = [];
  let pos = 0;
  const seen = new Set();
  for (const e of entries) {
    const directory = !!e.directory;
    if (directory !== e.name.endsWith('/')) throw new Error(`ZIP: "${e.name}": only directory names end with '/'`);
    if (seen.has(e.name)) throw new Error(`ZIP: "${e.name}" appears twice`);
    seen.add(e.name);
    const nameBytes = enc.encode(e.name);
    if (nameBytes.length > MAX16) throw new Error(`ZIP: name too long: ${e.name}`);
    const size = directory ? 0 : e.size;
    if (!Number.isSafeInteger(size) || size < 0) throw new Error(`ZIP: bad size for ${e.name}`);
    const zip64 = size >= MAX32;
    const p = {
      ...e, directory, size, nameBytes, zip64, offset: pos, date, time,
      flags: (directory ? 0 : FLAG_DESCRIPTOR) | (/^[\x20-\x7e]*$/.test(e.name) ? 0 : FLAG_UTF8),
    };
    p.localLength = 30 + nameBytes.length + (zip64 ? 20 : 0);
    p.descriptorLength = directory ? 0 : zip64 ? 24 : 16;
    pos += p.localLength + size + p.descriptorLength;
    out.push(p);
  }
  const cdOffset = pos;
  for (const p of out) pos += 46 + p.nameBytes.length + centralExtraLength(p);
  const cdSize = pos - cdOffset;
  const zip64End = out.length >= MAX16 || cdOffset >= MAX32 || cdSize >= MAX32;
  pos += (zip64End ? 56 + 20 : 0) + 22;
  return { entries: out, cdOffset, cdSize, zip64End, size: pos };
}

function centralExtraLength(p) {
  const n = (p.zip64 ? 2 : 0) + (p.offset >= MAX32 ? 1 : 0);
  return n ? 4 + 8 * n : 0;
}

export function localHeader(p) {
  const out = new Uint8Array(p.localLength);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, SIG_LOCAL, true);
  dv.setUint16(4, p.zip64 ? 45 : 20, true);
  dv.setUint16(6, p.flags, true);
  dv.setUint16(8, 0, true);                          // STORE
  dv.setUint16(10, p.time, true);
  dv.setUint16(12, p.date, true);
  // CRC and sizes: zero here, they follow the data in the descriptor (bit 3). A ZIP64 entry marks its
  // sizes as 0xFFFFFFFF and carries a ZIP64 extra field, also zero.
  dv.setUint32(18, p.zip64 ? MAX32 : 0, true);
  dv.setUint32(22, p.zip64 ? MAX32 : 0, true);
  dv.setUint16(26, p.nameBytes.length, true);
  dv.setUint16(28, p.zip64 ? 20 : 0, true);
  out.set(p.nameBytes, 30);
  if (p.zip64) {
    const x = 30 + p.nameBytes.length;
    dv.setUint16(x, 0x0001, true);
    dv.setUint16(x + 2, 16, true);
  }
  return out;
}

export function dataDescriptor(p, crc) {
  const out = new Uint8Array(p.descriptorLength);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, SIG_DESCRIPTOR, true);
  dv.setUint32(4, crc >>> 0, true);
  if (p.zip64) {
    setU64(dv, 8, p.size);
    setU64(dv, 16, p.size);
  } else {
    dv.setUint32(8, p.size, true);
    dv.setUint32(12, p.size, true);
  }
  return out;
}

export function centralHeader(p, crc) {
  const bigOffset = p.offset >= MAX32;
  const extraLength = centralExtraLength(p);
  const out = new Uint8Array(46 + p.nameBytes.length + extraLength);
  const dv = new DataView(out.buffer);
  const version = extraLength ? 45 : 20;
  dv.setUint32(0, SIG_CENTRAL, true);
  dv.setUint16(4, MADE_BY_UNIX | version, true);
  dv.setUint16(6, version, true);
  dv.setUint16(8, p.flags, true);
  dv.setUint16(10, 0, true);
  dv.setUint16(12, p.time, true);
  dv.setUint16(14, p.date, true);
  dv.setUint32(16, crc >>> 0, true);
  dv.setUint32(20, p.zip64 ? MAX32 : p.size, true);
  dv.setUint32(24, p.zip64 ? MAX32 : p.size, true);
  dv.setUint16(28, p.nameBytes.length, true);
  dv.setUint16(30, extraLength, true);
  // External attributes: Unix mode in the high half, the MS-DOS directory bit in the low byte.
  dv.setUint32(38, p.directory ? ((0o40755 << 16) | 0x10) >>> 0 : (0o100644 << 16) >>> 0, true);
  dv.setUint32(42, bigOffset ? MAX32 : p.offset, true);
  out.set(p.nameBytes, 46);
  if (extraLength) {
    let x = 46 + p.nameBytes.length;
    dv.setUint16(x, 0x0001, true);
    dv.setUint16(x + 2, extraLength - 4, true);
    x += 4;
    if (p.zip64) { setU64(dv, x, p.size); setU64(dv, x + 8, p.size); x += 16; }
    if (bigOffset) setU64(dv, x, p.offset);
  }
  return out;
}

export function endRecords(plan) {
  const { entries, cdOffset, cdSize, zip64End } = plan;
  const count = entries.length;
  const out = new Uint8Array((zip64End ? 56 + 20 : 0) + 22);
  const dv = new DataView(out.buffer);
  let p = 0;
  if (zip64End) {
    dv.setUint32(0, SIG_EOCD64, true);
    setU64(dv, 4, 44);                                // size of the rest of this record
    dv.setUint16(12, MADE_BY_UNIX | 45, true);
    dv.setUint16(14, 45, true);
    setU64(dv, 24, count);
    setU64(dv, 32, count);
    setU64(dv, 40, cdSize);
    setU64(dv, 48, cdOffset);
    dv.setUint32(56, SIG_LOCATOR64, true);
    setU64(dv, 64, cdOffset + cdSize);                // where the ZIP64 end record is
    dv.setUint32(72, 1, true);                        // total number of disks
    p = 76;
  }
  dv.setUint32(p, SIG_EOCD, true);
  dv.setUint16(p + 8, Math.min(count, MAX16), true);
  dv.setUint16(p + 10, Math.min(count, MAX16), true);
  dv.setUint32(p + 12, Math.min(cdSize, MAX32), true);
  dv.setUint32(p + 16, Math.min(cdOffset, MAX32), true);
  return out;
}

// Yields the archive as Uint8Array chunks, exactly plan.size bytes in all. The data chunks are the ones
// the entries' data() iterables yield, passed on unchanged. hooks.onData(entry, chunk) sees each of them
// before it is yielded; it may throw to stop the archive (e.g. on a hash mismatch). hooks.onEntryStart(entry)
// runs before an entry's local header, hooks.onEntryEnd(entry) after its last byte.
export async function* zipChunks(plan, hooks = {}) {
  let pos = 0;
  const crcs = [];
  for (const p of plan.entries) {
    if (pos !== p.offset) throw new Error('ZIP: internal error, offsets differ from the plan');
    hooks.onEntryStart?.(p);
    yield localHeader(p);
    let crc = 0;
    let got = 0;
    if (!p.directory && p.size > 0) {
      for await (const chunk of p.data()) {
        got += chunk.length;
        if (got > p.size) throw new Error(`${p.name}: more data than its ${p.size} bytes (did the file change?)`);
        crc = crc32(chunk, crc);
        hooks.onData?.(p, chunk);
        yield chunk;
      }
    }
    if (got !== p.size) throw new Error(`${p.name}: read ${got} bytes, expected ${p.size} (did the file change?)`);
    hooks.onEntryEnd?.(p);
    if (!p.directory) yield dataDescriptor(p, crc);
    crcs.push(crc);
    pos += p.localLength + p.size + p.descriptorLength;
  }
  const central = plan.entries.map((p, i) => centralHeader(p, crcs[i]));
  const end = endRecords(plan);
  const tail = new Uint8Array(plan.cdSize + end.length);
  let at = 0;
  for (const c of central) { tail.set(c, at); at += c.length; }
  tail.set(end, at);
  yield tail;
}
