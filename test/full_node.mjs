// Runs the installer's check and packaging on the maintainer's own disc, in Node, and compares the ZIP with
// release/manifest.json. Nothing from the disc leaves the machine.
//
//   node test/full_node.mjs <disc folder | disc image> [--out futurama_nx.zip] [--keep]
//
// Without --out the ZIP goes to the system's temporary folder and is deleted afterwards unless --keep.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sourceFromFolder, sourceFromImage, checkDisc, sha256Hex } from '../lib/disc.js';
import { createPackage, ROOT } from '../lib/package.js';
import { readCentralDirectory } from './zipread.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const site = path.resolve(here, '..');

function fail(msg) {
  console.error(`FAIL: ${msg}`);
  process.exit(1);
}

function walk(dir) {
  const out = [];
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) out.push(...walk(p));
    else if (d.isFile()) out.push(p);
  }
  return out;
}

const args = process.argv.slice(2);
const input = args.find((a) => !a.startsWith('--') && args[args.indexOf(a) - 1] !== '--out');
if (!input) fail('usage: node test/full_node.mjs <disc folder | disc image> [--out file.zip] [--keep]');
const outArg = args.includes('--out') ? args[args.indexOf('--out') + 1] : null;
const keep = args.includes('--keep') || !!outArg;
const out = path.resolve(outArg ?? path.join(os.tmpdir(), `futurama_nx-full-${process.pid}.zip`));

const manifest = JSON.parse(fs.readFileSync(path.join(site, 'release', 'manifest.json'), 'utf8'));
const t0 = Date.now();

let source;
if (fs.statSync(input).isDirectory()) {
  const base = path.resolve(input);
  const items = [];
  for (const p of walk(base)) {
    items.push({ path: path.basename(base) + '/' + path.relative(base, p).split(path.sep).join('/'), blob: await fs.openAsBlob(p) });
  }
  source = sourceFromFolder(items);
} else {
  source = await sourceFromImage(await fs.openAsBlob(input), path.basename(input));
}
console.log(`source: ${source.label}, ${source.files.length} files`);

const check = await checkDisc(source, manifest);
console.log(`check: ${check.build.edition}, default.xbe ${check.xbeSha256}`);
if (check.extras.length) console.log(`extras (copied, not in the manifest): ${check.extras.join(', ')}`);

const nroPath = path.join(site, 'release', manifest.nro.name);
const nroBytes = fs.readFileSync(nroPath);
if (nroBytes.length !== manifest.nro.size || await sha256Hex(nroBytes) !== manifest.nro.sha256) {
  fail(`release/${manifest.nro.name} is not the one the manifest names`);
}
const pkg = createPackage({ check, nro: new Blob([nroBytes]), nroName: manifest.nro.name });
console.log(`package: ${pkg.size} bytes -> ${out}`);

const fd = fs.openSync(out, 'w');
let written = 0;
let lastLog = 0;
try {
  for await (const chunk of pkg.chunks({
    onProgress(done, file) {
      if (Date.now() - lastLog > 2000) {
        lastLog = Date.now();
        console.log(`  ${(done / pkg.size * 100).toFixed(1)}%  ${file}`);
      }
    },
  })) {
    fs.writeSync(fd, chunk);
    written += chunk.length;
  }
} finally {
  fs.closeSync(fd);
}
const secs = (Date.now() - t0) / 1000;
console.log(`written: ${written} bytes in ${secs.toFixed(1)} s (${(written / secs / 1e6).toFixed(0)} MB/s)`);
if (written !== pkg.size || fs.statSync(out).size !== pkg.size) fail('size differs from the plan');

// Compare the archive's listing with the manifest.
const rfd = fs.openSync(out, 'r');
const read = async (off, len) => {
  const b = Buffer.alloc(len);
  fs.readSync(rfd, b, 0, len, off);
  return new Uint8Array(b.buffer, b.byteOffset, len);
};
const cd = await readCentralDirectory(read, pkg.size);
fs.closeSync(rfd);
const inZip = new Map(cd.entries.map((e) => [e.name, e]));
const problems = [];
const nroEntry = inZip.get(ROOT + manifest.nro.name);
if (!nroEntry || nroEntry.size !== manifest.nro.size) problems.push(`${manifest.nro.name} missing or wrong size`);
if (!inZip.has(ROOT + 'saves/')) problems.push('saves/ missing');
for (const f of check.build.files) {
  const e = cd.entries.find((x) => x.name.toLowerCase() === (ROOT + 'game/' + f.path).toLowerCase());
  if (!e) problems.push(`game/${f.path} missing`);
  else if (e.size !== f.size) problems.push(`game/${f.path}: ${e.size} bytes, manifest ${f.size}`);
}
const expectedCount = 1 + check.files.length + 1;
if (cd.entries.length !== expectedCount) problems.push(`${cd.entries.length} entries, expected ${expectedCount}`);
if (problems.length) fail(problems.join('\n  '));
console.log(`listing: ${cd.entries.length} entries match the manifest`);

const py = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-m', 'zipfile', '-t', out], { encoding: 'utf8' });
if (py.status !== 0) fail(`python -m zipfile -t: ${py.stdout}${py.stderr}`);
console.log('python -m zipfile -t: ok');

if (!keep) fs.rmSync(out);
console.log('PASS');
