// Reads a ZIP's end records and central directory (with ZIP64), for the tests. read(offset, length)
// resolves to a Uint8Array.

const MAX32 = 0xffffffff;
const MAX16 = 0xffff;

export async function readCentralDirectory(read, size) {
  const tailLen = Math.min(size, 22 + 0xffff);
  const tail = await read(size - tailLen, tailLen);
  const tdv = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  let e = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tdv.getUint32(i, true) === 0x06054b50) { e = i; break; }
  }
  if (e < 0) throw new Error('no end of central directory');
  const eocdAt = size - tailLen + e;
  let count = tdv.getUint16(e + 10, true);
  let cdSize = tdv.getUint32(e + 12, true);
  let cdOffset = tdv.getUint32(e + 16, true);
  let zip64End = null;
  if (count === MAX16 || cdSize === MAX32 || cdOffset === MAX32) {
    const loc = await read(eocdAt - 20, 20);
    const ldv = new DataView(loc.buffer, loc.byteOffset, 20);
    if (ldv.getUint32(0, true) !== 0x07064b50) throw new Error('no ZIP64 locator');
    const at = Number(ldv.getBigUint64(8, true));
    const z = await read(at, 56);
    const zdv = new DataView(z.buffer, z.byteOffset, 56);
    if (zdv.getUint32(0, true) !== 0x06064b50) throw new Error('no ZIP64 end record');
    count = Number(zdv.getBigUint64(32, true));
    cdSize = Number(zdv.getBigUint64(40, true));
    cdOffset = Number(zdv.getBigUint64(48, true));
    zip64End = { at, count, cdSize, cdOffset };
  }
  const cd = await read(cdOffset, cdSize);
  const dv = new DataView(cd.buffer, cd.byteOffset, cd.byteLength);
  const entries = [];
  let p = 0;
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('bad central header');
    const flags = dv.getUint16(p + 8, true);
    const method = dv.getUint16(p + 10, true);
    const crc = dv.getUint32(p + 16, true);
    let compSize = dv.getUint32(p + 20, true);
    let size_ = dv.getUint32(p + 24, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const externalAttrs = dv.getUint32(p + 38, true);
    let localOffset = dv.getUint32(p + 42, true);
    const name = new TextDecoder().decode(cd.subarray(p + 46, p + 46 + nameLen));
    let zip64Extra = false;
    for (let x = p + 46 + nameLen; x + 4 <= p + 46 + nameLen + extraLen;) {
      const id = dv.getUint16(x, true);
      const len = dv.getUint16(x + 2, true);
      if (id === 1) {
        zip64Extra = true;
        let q = x + 4;
        if (size_ === MAX32) { size_ = Number(dv.getBigUint64(q, true)); q += 8; }
        if (compSize === MAX32) { compSize = Number(dv.getBigUint64(q, true)); q += 8; }
        if (localOffset === MAX32) { localOffset = Number(dv.getBigUint64(q, true)); q += 8; }
      }
      x += 4 + len;
    }
    entries.push({ name, flags, method, crc, compSize, size: size_, externalAttrs, localOffset, zip64Extra });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return { entries, cdOffset, cdSize, zip64End };
}
