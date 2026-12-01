// Builds futurama_nx.zip and hands it, one chunk per request, to the service worker that streams it to the
// browser's downloads (sw.js). The page talks to this worker; the bytes go worker -> service worker over a
// MessagePort and never pass through the page.
//
// page -> worker: { type: 'prepare', manifest, check }   check: the result of checkDisc()
//                 { type: 'stream', port }                port: this end of the channel to sw.js
// worker -> page: { type: 'ready', size } | { type: 'progress', done, total, file } | { type: 'finished' }
//                 { type: 'error', message }
// port:           sw.js sends { type: 'pull' } or { type: 'cancel' }; this worker answers each pull with
//                 { chunk } (transferred), { done: true } or { error }.

import { createPackage } from './lib/package.js';
import { sha256Hex } from './lib/disc.js';

let pkg = null;

self.onmessage = async ({ data }) => {
  try {
    if (data.type === 'prepare') {
      pkg = await prepare(data.manifest, data.check);
      self.postMessage({ type: 'ready', size: pkg.size });
    } else if (data.type === 'stream') {
      if (!pkg) throw new Error('Nothing to stream: prepare first.');
      serve(pkg, data.port);
      pkg = null;
    }
  } catch (err) {
    self.postMessage({ type: 'error', message: err?.message || String(err) });
  }
};

async function prepare(manifest, check) {
  const url = new URL('release/' + manifest.nro.name, self.location.href);
  let res;
  try {
    res = await fetch(url, { cache: 'no-cache' });
  } catch (err) {
    throw new Error(`Could not download release/${manifest.nro.name}: ${err.message}`);
  }
  if (!res.ok) throw new Error(`Could not download release/${manifest.nro.name} (HTTP ${res.status}).`);
  const nro = await res.blob();
  const sha = await sha256Hex(await nro.arrayBuffer());
  if (nro.size !== manifest.nro.size || sha !== manifest.nro.sha256) {
    throw new Error(`release/${manifest.nro.name} is not the one the manifest names `
      + `(SHA-256 ${sha}, expected ${manifest.nro.sha256}). Reload the page; if it persists, the site is being updated.`);
  }
  return createPackage({ check, nro, nroName: manifest.nro.name });
}

function serve(pkg, port) {
  let last = 0;
  const it = pkg.chunks({
    onProgress(done, file) {
      const now = Date.now();
      if (now - last < 100 && done < pkg.size) return;
      last = now;
      self.postMessage({ type: 'progress', done, total: pkg.size, file });
    },
  });
  let busy = false;
  let ended = false;
  const fail = (err) => {
    ended = true;
    const message = err?.message || String(err);
    port.postMessage({ error: message });
    self.postMessage({ type: 'error', message });
  };
  port.onmessage = async ({ data }) => {
    if (ended) return;
    if (data?.type === 'cancel') {
      ended = true;
      it.return().catch(() => {});
      self.postMessage({ type: 'error', message: 'The download was cancelled.' });
      return;
    }
    if (data?.type !== 'pull' || busy) return;
    busy = true;
    try {
      const { value, done } = await it.next();
      if (done) {
        ended = true;
        port.postMessage({ done: true });
        self.postMessage({ type: 'finished' });
      } else {
        const whole = value.byteOffset === 0 && value.byteLength === value.buffer.byteLength;
        const chunk = whole ? value : value.slice();
        port.postMessage({ chunk }, [chunk.buffer]);
      }
    } catch (err) {
      fail(err);
    } finally {
      busy = false;
    }
  };
}
