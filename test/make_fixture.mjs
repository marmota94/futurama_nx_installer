// Writes a synthetic game for the browser test: <out>/game.iso (a trimmed XISO), the same files extracted
// under <out>/Futurama/, a fake release .nro and a manifest naming both.
//
//   node test/make_fixture.mjs <out folder>

import fs from 'node:fs';
import path from 'node:path';
import { makeXiso, sampleDisc, flatten, bytes } from './fixture.mjs';
import { sha256Hex } from '../lib/disc.js';

const out = path.resolve(process.argv[2] ?? 'test-output');
const tree = sampleDisc({ maxName: 100 });   // the folder copy must fit Windows' 260-character paths
const files = flatten(tree);

fs.mkdirSync(path.join(out, 'release'), { recursive: true });
fs.writeFileSync(path.join(out, 'game.iso'), makeXiso(tree));
for (const f of files) {
  const p = path.join(out, 'Futurama', ...f.path.split('/'));
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, f.data);
}
fs.mkdirSync(path.join(out, 'Futurama', 'SaveGameIcons'), { recursive: true });

const nro = bytes(200000, 77);
fs.writeFileSync(path.join(out, 'release', 'futurama_nx.nro'), nro);
const entries = [];
for (const f of files) entries.push({ path: f.path, size: f.data.length, sha256: await sha256Hex(f.data) });
const manifest = {
  version: '9.9.9',
  nro: { name: 'futurama_nx.nro', size: nro.length, sha256: await sha256Hex(nro) },
  builds: [{ edition: 'Futurama, Test (synthetic)', xbe_sha256: await sha256Hex(tree['default.xbe']), files: entries }],
};
fs.writeFileSync(path.join(out, 'release', 'manifest.json'), JSON.stringify(manifest, null, 2));
fs.writeFileSync(path.join(out, 'expected.json'), JSON.stringify(entries));
console.log(out);
