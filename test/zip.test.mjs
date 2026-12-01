// node --test test/zip.test.mjs
// Writes archives with lib/zip.js and lib/package.js, checks them with Python's zipfile (and Info-ZIP's
// `unzip -t` when it is installed), and checks the ZIP64 records. The large test writes a file of
// 4 GiB + a bit made of one repeated zero chunk; set SKIP_BIG=1 to leave it out.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { planZip, zipChunks, MAX32 } from '../lib/zip.js';
import { createPackage, ROOT } from '../lib/package.js';
import { sourceFromImage, checkDisc, sha256Hex } from '../lib/disc.js';
import { readCentralDirectory } from './zipread.mjs';
import { makeXiso, sampleDisc, flatten, bytes } from './fixture.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'futurama-nx-zip-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const PY_LIST = `
import hashlib, json, sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as z:
    bad = z.testzip()
    out = {"bad": bad, "entries": []}
    for i in z.infolist():
        e = {"name": i.filename, "size": i.file_size, "dir": i.is_dir()}
        if i.file_size < (64 << 20):
            e["sha256"] = hashlib.sha256(z.read(i)).hexdigest()
        out["entries"].append(e)
print(json.dumps(out))
`;

const python = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');

function pyList(file) {
  const r = spawnSync(python, ['-c', PY_LIST, file], { encoding: 'utf8', maxBuffer: 1 << 26 });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

function zipfileT(file) {
  const r = spawnSync(python, ['-m', 'zipfile', '-t', file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr + r.stdout);
}

function unzipT(file) {
  const r = spawnSync('unzip', ['-tqq', file], { encoding: 'utf8' });
  if (r.error?.code === 'ENOENT') return false;
  assert.equal(r.status, 0, `unzip -t: ${r.stdout}${r.stderr}`);
  return true;
}

async function writeZip(file, chunks) {
  const fd = fs.openSync(file, 'w');
  let n = 0;
  try {
    for await (const c of chunks) { fs.writeSync(fd, c); n += c.length; }
  } finally {
    fs.closeSync(fd);
  }
  return n;
}

function fileReader(file) {
  const fd = fs.openSync(file, 'r');
  return {
    size: fs.fstatSync(fd).size,
    read: async (off, len) => {
      const b = Buffer.alloc(len);
      fs.readSync(fd, b, 0, len, off);
      return new Uint8Array(b.buffer, b.byteOffset, len);
    },
    close: () => fs.closeSync(fd),
  };
}

function* inChunks(data, n) {
  for (let i = 0; i < data.length; i += n) yield data.subarray(i, i + n);
}

test('small archive: names, sizes, bytes, directory, UTF-8 name, empty file', async () => {
  const files = [
    { name: 'a.txt', data: new TextEncoder().encode('hello\n') },
    { name: 'dir/empty.bin', data: new Uint8Array(0) },
    { name: 'dir/random.bin', data: bytes(3 * 1024 * 1024 + 17, 5) },
    { name: 'dir/señal.txt', data: bytes(100, 6) },
  ];
  const entries = [
    ...files.map((f) => ({ name: f.name, size: f.data.length, data: () => inChunks(f.data, 65536) })),
    { name: 'saves/', directory: true },
  ];
  const plan = planZip(entries);
  const file = path.join(tmp, 'small.zip');
  assert.equal(await writeZip(file, zipChunks(plan)), plan.size);
  assert.equal(fs.statSync(file).size, plan.size);
  zipfileT(file);
  unzipT(file);
  const listed = pyList(file);
  assert.equal(listed.bad, null);
  for (const f of files) {
    const e = listed.entries.find((x) => x.name === f.name);
    assert.ok(e, f.name);
    assert.equal(e.size, f.data.length);
    assert.equal(e.sha256, await sha256Hex(f.data));
  }
  assert.ok(listed.entries.find((x) => x.name === 'saves/').dir);

  const r = fileReader(file);
  const cd = await readCentralDirectory(r.read, r.size);
  r.close();
  assert.equal(cd.zip64End, null);
  assert.ok(cd.entries.every((e) => e.method === 0 && !e.zip64Extra));
  assert.ok(cd.entries.filter((e) => !e.name.endsWith('/')).every((e) => e.flags & 0x0008));
  assert.equal(cd.entries.find((e) => e.name === 'dir/señal.txt').flags & 0x0800, 0x0800);
});

test('a data source that lies about its size stops the archive', async () => {
  const plan = planZip([{ name: 'x', size: 10, data: () => inChunks(new Uint8Array(9), 4) }]);
  await assert.rejects(writeZip(path.join(tmp, 'bad.zip'), zipChunks(plan)), /read 9 bytes, expected 10/);
  const plan2 = planZip([{ name: 'x', size: 10, data: () => inChunks(new Uint8Array(11), 4) }]);
  await assert.rejects(writeZip(path.join(tmp, 'bad2.zip'), zipChunks(plan2)), /more data/);
});

test('package from a synthetic disc image: layout, hashes, a damaged file', async () => {
  const tree = sampleDisc();
  const files = flatten(tree);
  const entries = [];
  for (const f of files) entries.push({ path: f.path, size: f.data.length, sha256: await sha256Hex(f.data) });
  const manifest = { builds: [{ edition: 'Test disc', xbe_sha256: await sha256Hex(tree['default.xbe']), files: entries }] };
  const xiso = makeXiso(tree);
  const check = await checkDisc(await sourceFromImage(new Blob([xiso]), 'x.iso'), manifest);
  const nro = new Blob([bytes(70000, 99)]);
  const pkg = createPackage({ check, nro });
  const file = path.join(tmp, 'package.zip');
  let progress = 0;
  assert.equal(await writeZip(file, pkg.chunks({ onProgress: (d) => { progress = d; } })), pkg.size);
  assert.equal(progress, pkg.size);
  zipfileT(file);
  unzipT(file);
  const listed = pyList(file);
  const names = listed.entries.map((e) => e.name);
  assert.equal(names[0], ROOT + 'futurama_nx.nro');
  assert.equal(names[names.length - 1], ROOT + 'saves/');
  for (const f of files) {
    const e = listed.entries.find((x) => x.name === ROOT + 'game/' + f.path);
    assert.ok(e, f.path);
    assert.equal(e.sha256, await sha256Hex(f.data));
  }

  // A file with the right size but other contents: the archive stops with a clear error.
  const damaged = xiso.slice();
  const sys = check.files.find((f) => f.path === 'SysPAL.img');
  damaged[sys.offset + 100] ^= 1;
  const check2 = await checkDisc(await sourceFromImage(new Blob([damaged]), 'x.iso'), manifest);
  const pkg2 = createPackage({ check: check2, nro });
  await assert.rejects(writeZip(path.join(tmp, 'damaged.zip'), pkg2.chunks()), /SysPAL\.img: its contents differ from the supported Test disc/);
});

test('ZIP64: a file over 4 GiB, and offsets past 4 GiB', { skip: process.env.SKIP_BIG === '1' }, async () => {
  const big = MAX32 + 1 + 12345;                     // 4 GiB + 12345 bytes
  const zero = new Uint8Array(4 * 1024 * 1024);
  const zeros = function* () {
    for (let left = big; left > 0; left -= zero.length) yield left >= zero.length ? zero : zero.subarray(0, left);
  };
  const tail = bytes(5000, 42);
  const plan = planZip([
    { name: 'small-before.bin', size: 3, data: () => [new Uint8Array([1, 2, 3])] },
    { name: 'big.bin', size: big, data: zeros },
    { name: 'after.bin', size: tail.length, data: () => [tail] },
    { name: 'saves/', directory: true },
  ]);
  assert.ok(plan.zip64End);
  const file = path.join(tmp, 'big.zip');
  try {
    assert.equal(await writeZip(file, zipChunks(plan)), plan.size);
    zipfileT(file);
    unzipT(file);

    const r = fileReader(file);
    const cd = await readCentralDirectory(r.read, r.size);
    r.close();
    assert.ok(cd.zip64End, 'ZIP64 end of central directory record');
    assert.equal(cd.zip64End.count, 4);
    assert.ok(cd.cdOffset > MAX32);
    const byName = Object.fromEntries(cd.entries.map((e) => [e.name, e]));
    assert.equal(byName['big.bin'].size, big);
    assert.equal(byName['big.bin'].compSize, big);
    assert.ok(byName['big.bin'].zip64Extra);
    assert.ok(!byName['small-before.bin'].zip64Extra);
    assert.ok(byName['after.bin'].localOffset > MAX32 && byName['after.bin'].zip64Extra);
    assert.equal(byName['after.bin'].size, tail.length);

    const listed = pyList(file);
    assert.equal(listed.bad, null);
    assert.equal(listed.entries.find((e) => e.name === 'after.bin').sha256, await sha256Hex(tail));
    assert.equal(listed.entries.find((e) => e.name === 'big.bin').size, big);
  } finally {
    fs.rmSync(file, { force: true });
  }
});
