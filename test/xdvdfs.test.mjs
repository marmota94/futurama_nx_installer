// node --test test/xdvdfs.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readXdvdfs, NotXdvdfsError } from '../lib/xdvdfs.js';
import { sourceFromImage, sourceFromFolder, checkDisc, sha256Hex, CheckError } from '../lib/disc.js';
import { makeXiso, sampleDisc, flatten, bytes } from './fixture.mjs';

const tree = sampleDisc();
const expected = flatten(tree);
const xiso = makeXiso(tree);

const sortByPath = (a) => a.slice().sort((x, y) => (x.path < y.path ? -1 : 1));

function readerFor(image, base = 0) {
  // An image with `base` zero bytes in front of `image`, without allocating them.
  const size = base + image.length;
  const read = async (off, len) => {
    const out = new Uint8Array(len);
    const from = Math.max(off, base);
    const to = Math.min(off + len, size);
    if (to > from) out.set(image.subarray(from - base, to - base), from - off);
    return out;
  };
  return { read, size };
}

async function checkListing(base) {
  const { read, size } = readerFor(xiso, base);
  const x = await readXdvdfs(read, size);
  assert.equal(x.partitionOffset, base);
  assert.deepEqual(sortByPath(x.files).map((f) => [f.path, f.size]), sortByPath(expected).map((f) => [f.path, f.data.length]));
  assert.deepEqual(x.dirs.slice().sort(), ['SaveGameIcons', 'names', 'video', 'video/deeper', 'xbox']);
  for (const f of x.files) {
    const want = expected.find((e) => e.path === f.path).data;
    assert.deepEqual(await read(f.offset, f.size), want, f.path);
  }
}

test('trimmed XISO: every file, path, size and byte', () => checkListing(0));
test('full XGD1 image (partition at 0x18300000)', () => checkListing(0x18300000));
test('full XGD3 image (partition at 0x2080000)', () => checkListing(0x2080000));

test('names of every length, 1 to 255, across many sectors of one table', async () => {
  const { read, size } = readerFor(xiso);
  const x = await readXdvdfs(read, size);
  const lengths = x.files.filter((f) => f.path.startsWith('names/')).map((f) => f.path.length - 6).sort((a, b) => a - b);
  assert.deepEqual(lengths, Array.from({ length: 255 }, (_, i) => i + 1));
});

test('not an Xbox image', async () => {
  const { read, size } = readerFor(bytes(0x20000, 3));
  await assert.rejects(readXdvdfs(read, size), NotXdvdfsError);
  const tiny = readerFor(new Uint8Array(100));
  await assert.rejects(readXdvdfs(tiny.read, tiny.size), NotXdvdfsError);
});

test('magic must be at both ends of the volume descriptor', async () => {
  const broken = xiso.slice();
  broken[32 * 2048 + 2047] ^= 0xff;
  const { read, size } = readerFor(broken);
  await assert.rejects(readXdvdfs(read, size), NotXdvdfsError);
});

test('truncated image', async () => {
  const { read, size } = readerFor(xiso.subarray(0, xiso.length - 2048));
  await assert.rejects(readXdvdfs(read, size), /truncated/);
});

test('loops in an entry tree or between directories end', async () => {
  const looped = xiso.slice();
  const dv = new DataView(looped.buffer);
  const root = dv.getUint32(32 * 2048 + 20, true) * 2048;
  const left = dv.getUint16(root, true) * 4;
  dv.setUint16(root + left, left / 4, true);        // the root's left child links to itself
  // Every subdirectory entry of the root points back at the root table.
  for (let off = 0; off < 2048; off += 4) {
    if (looped[root + off + 12] === 0x10) dv.setUint32(root + off + 4, root / 2048, true);
  }
  const { read, size } = readerFor(looped);
  const x = await readXdvdfs(read, size);
  assert.ok(x.files.length > 0 && x.files.length < expected.length);
  assert.ok(x.files.every((f) => !f.path.includes('/')));
});

// ---------- lib/disc.js ----------

async function manifestFor(files, edition = 'Test disc') {
  const entries = [];
  for (const f of files) entries.push({ path: f.path, size: f.data.length, sha256: await sha256Hex(f.data) });
  const xbe = files.find((f) => f.path === 'default.xbe').data;
  return { version: '0.0.0', builds: [{ edition, xbe_sha256: await sha256Hex(xbe), files: entries }] };
}

test('check a disc image: supported', async () => {
  const manifest = await manifestFor(expected);
  const source = await sourceFromImage(new Blob([xiso]), 'game.iso');
  assert.equal(source.kind, 'image');
  const r = await checkDisc(source, manifest);
  assert.equal(r.build.edition, 'Test disc');
  assert.equal(r.files.length, expected.length);
  assert.deepEqual(r.extras, []);
  const f = r.files.find((x) => x.path === 'SysPAL.img');
  assert.deepEqual(new Uint8Array(await f.blob.slice(f.offset, f.offset + f.size).arrayBuffer()), tree['SysPAL.img']);
});

test('check: unsupported default.xbe, missing files, wrong sizes, extras', async () => {
  const manifest = await manifestFor(expected);
  const source = await sourceFromImage(new Blob([xiso]), 'game.iso');

  const other = structuredClone(manifest);
  other.builds[0].xbe_sha256 = '0'.repeat(64);
  await assert.rejects(checkDisc(source, other), (e) => e instanceof CheckError
    && e.message === `This default.xbe is not one this release supports. Its SHA-256: ${manifest.builds[0].xbe_sha256}`);

  const missing = { ...source, files: source.files.filter((f) => f.path !== 'FutPAL01.img' && f.path !== 'video/Intro-PAL.xmv') };
  await assert.rejects(checkDisc(missing, manifest), { message: 'Files are missing: FutPAL01.img, video/Intro-PAL.xmv' });

  const resized = { ...source, files: source.files.map((f) => (f.path === 'SysPAL.img' ? { ...f, size: 4 } : f)) };
  await assert.rejects(checkDisc(resized, manifest), /wrong size.*SysPAL\.img \(4 bytes, expected 5000\)/);

  const fewer = structuredClone(manifest);
  fewer.builds[0].files = fewer.builds[0].files.filter((f) => f.path !== 'xbox/dsstdfx.bin');
  assert.deepEqual((await checkDisc(source, fewer)).extras, ['xbox/dsstdfx.bin']);

  const upper = { ...source, files: source.files.map((f) => ({ ...f, path: f.path.toUpperCase() })) };
  assert.equal((await checkDisc(upper, manifest)).build.edition, 'Test disc');   // names match in any case
});

test('check: an image with no default.xbe', async () => {
  const noXbe = makeXiso({ 'readme.txt': bytes(10) });
  const source = await sourceFromImage(new Blob([noXbe]), 'x.iso');
  await assert.rejects(checkDisc(source, { builds: [] }), /no default\.xbe/);
});

test('folders: the disc folder, its parent, junk files, two discs', async () => {
  const blob = (n) => new Blob([new Uint8Array(n)]);
  const disc = [
    { path: 'Futurama/default.xbe', blob: blob(3) },
    { path: 'Futurama/video/a.xmv', blob: blob(5) },
    { path: 'Futurama/desktop.ini', blob: blob(1) },
  ];
  const direct = sourceFromFolder(disc);
  assert.deepEqual(direct.files.map((f) => [f.path, f.size]), [['default.xbe', 3], ['video/a.xmv', 5]]);

  const parent = sourceFromFolder([...disc.map((d) => ({ ...d, path: 'Games/' + d.path })), { path: 'Games/notes.txt', blob: blob(1) }]);
  assert.equal(parent.label, 'Games/Futurama/');
  assert.deepEqual(parent.files.map((f) => f.path), ['default.xbe', 'video/a.xmv']);

  assert.throws(() => sourceFromFolder([{ path: 'X/readme.txt', blob: blob(1) }]), /no default\.xbe/);
  assert.throws(() => sourceFromFolder([
    { path: 'G/A/default.xbe', blob: blob(1) }, { path: 'G/B/DEFAULT.XBE', blob: blob(1) },
  ]), /more than one game \(G\/A\/, G\/B\/\)/);
});
