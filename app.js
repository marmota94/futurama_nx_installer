// The page: choose the game, check it against release/manifest.json, then start worker.js and the
// service worker (sw.js) that streams the package to the downloads.

import { sourceFromImage, sourceFromFolder, checkDisc, CheckError } from './lib/disc.js';
import { NotXdvdfsError } from './lib/xdvdfs.js';
import { ZIP_NAME } from './lib/package.js';

const $ = (id) => document.getElementById(id);
const ui = {
  version: $('version'), support: $('support'), check: $('check'), create: $('create'),
  progress: $('progress'), status: $('status'), log: $('log'),
  pickImage: $('pick-image'), pickFolder: $('pick-folder'), folderButton: $('folder-button'), folderHint: $('folder-hint'),
};

let manifest = null;
let registration = null;     // the service worker registration, once it is active
let checked = null;          // the result of checkDisc() for the chosen game
let running = false;

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let u = -1;
  do { n /= 1024; u++; } while (n >= 1024 && u < units.length - 1);
  return `${n.toFixed(n < 10 ? 2 : 1)} ${units[u]}`;
}

function log(line) {
  ui.log.hidden = false;
  ui.log.textContent += `${new Date().toLocaleTimeString()}  ${line}\n`;
  ui.log.scrollTop = ui.log.scrollHeight;
}

function setStatus(text, kind = '') {
  ui.status.textContent = text;
  ui.status.className = 'status ' + kind;
}

function setCheck(kind, text, list = []) {
  ui.check.className = 'notice ' + kind;
  ui.check.textContent = text;
  if (list.length) {
    const ul = document.createElement('ul');
    for (const item of list) {
      const li = document.createElement('li');
      li.textContent = item;
      ul.append(li);
    }
    ui.check.append(ul);
  }
}

function showSupportError(text) {
  ui.support.hidden = false;
  ui.support.textContent = text;
}

function updateCreate() {
  ui.create.disabled = !(checked && registration && !running);
}

// ---------- startup ----------

async function loadManifest() {
  const res = await fetch('release/manifest.json', { cache: 'no-cache' });
  if (!res.ok) throw new Error(`release/manifest.json: HTTP ${res.status}`);
  manifest = await res.json();
  ui.version.textContent = `version ${manifest.version}`;
}

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) {
    showSupportError('This browser cannot stream a download from a web page (no service workers here: '
      + 'a private window, or a page not served over HTTPS). Use Chrome, Edge or Firefox in a normal window.');
    return;
  }
  try {
    await navigator.serviceWorker.register('sw.js');
    registration = await navigator.serviceWorker.ready;
  } catch (err) {
    showSupportError(`The download helper (service worker) could not start: ${err.message}. `
      + 'Private windows and some privacy settings block it. Use a normal window of Chrome, Edge or Firefox.');
  }
  updateCreate();
}

function checkFolderSupport() {
  if (!('webkitdirectory' in document.createElement('input'))) {
    ui.folderButton.classList.add('disabled');
    ui.folderHint.textContent = 'This browser cannot open folders (Firefox for Android, for example): choose a disc image instead.';
  }
}

// ---------- step 1 and 2: choose and check ----------

async function runCheck(makeSource) {
  checked = null;
  updateCreate();
  setCheck('busy', 'Checking…');
  try {
    if (!manifest) throw new Error('The release manifest could not be loaded. Reload the page.');
    const source = await makeSource();
    const result = await checkDisc(source, manifest);
    checked = result;
    const total = result.files.reduce((s, f) => s + f.size, 0);
    const notes = [`${result.files.length} files, ${formatBytes(total)}, from ${source.label}`];
    if (result.extras.length) notes.push(`Not in the supported file list, copied too: ${result.extras.join(', ')}`);
    setCheck('ok', `${result.build.edition}, supported.`, notes);
  } catch (err) {
    let text = err?.message || String(err);
    if (!(err instanceof CheckError) && !(err instanceof NotXdvdfsError)) text = `Could not read the game: ${text}`;
    setCheck('error', text);
  }
  updateCreate();
}

ui.pickImage.addEventListener('change', () => {
  const file = ui.pickImage.files[0];
  ui.pickImage.value = '';
  if (file) runCheck(() => sourceFromImage(file));
});

ui.pickFolder.addEventListener('change', () => {
  const files = [...ui.pickFolder.files];
  ui.pickFolder.value = '';
  if (!files.length) return;
  runCheck(async () => sourceFromFolder(files.map((f) => ({ path: f.webkitRelativePath || f.name, blob: f }))));
});

// ---------- step 3: create the package ----------

function randomId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
}

// Hands one end of a channel to the service worker for download/<id>/; resolves once it has it.
function registerDownload(id, size, port) {
  return new Promise((resolve, reject) => {
    const ack = new MessageChannel();
    const timer = setTimeout(() => reject(new Error('The download helper (service worker) did not answer. Reload the page and try again.')), 5000);
    ack.port1.onmessage = () => { clearTimeout(timer); ack.port1.close(); resolve(); };
    registration.active.postMessage({ type: 'download', id, size }, [port, ack.port2]);
  });
}

async function createPackage() {
  running = true;
  updateCreate();
  ui.log.textContent = '';
  ui.progress.hidden = false;
  ui.progress.value = 0;
  setStatus('Preparing…');
  document.querySelectorAll('iframe.download').forEach((f) => f.remove());

  const worker = new Worker('worker.js', { type: 'module' });
  let ping = null;
  let watchdog = null;
  let started = false;
  const t0 = performance.now();
  const finish = (ok, text) => {
    if (!running) return;
    clearInterval(ping);
    clearTimeout(watchdog);
    setStatus(text, ok ? 'ok' : 'error');
    log(text);
    setTimeout(() => worker.terminate(), 1000);
    running = false;
    updateCreate();
  };

  worker.onerror = (ev) => finish(false, `The packaging worker failed: ${ev.message || 'unknown error'}.`);
  worker.onmessage = async ({ data }) => {
    if (data.type === 'ready') {
      log(`Release ${manifest.nro.name} ${manifest.version} checked.`);
      log(`${checked.build.edition}: ${checked.files.length} files. The package will be ${formatBytes(data.size)}.`);
      try {
        const id = randomId();
        const channel = new MessageChannel();
        await registerDownload(id, data.size, channel.port2);
        worker.postMessage({ type: 'stream', port: channel.port1 }, [channel.port1]);
        const frame = document.createElement('iframe');
        frame.className = 'download';
        frame.hidden = true;
        frame.src = `download/${id}/${ZIP_NAME}`;
        document.body.append(frame);
        // Messages keep the service worker alive while it streams a long download.
        ping = setInterval(() => registration.active?.postMessage({ type: 'ping' }), 10000);
        watchdog = setTimeout(() => {
          if (!started) finish(false, 'The download did not start. Reload the page (a normal reload) and try again.');
        }, 20000);
        setStatus('Creating the package. Your browser saves it as it goes: keep this tab open.');
      } catch (err) {
        finish(false, err.message);
      }
    } else if (data.type === 'progress') {
      if (!started) log('Download started.');
      started = true;
      ui.progress.value = data.done / data.total;
      const secs = (performance.now() - t0) / 1000;
      setStatus(`${formatBytes(data.done)} of ${formatBytes(data.total)}  (${Math.floor((data.done / data.total) * 100)}%, ${formatBytes(data.done / secs)}/s)  ${data.file}`);
    } else if (data.type === 'finished') {
      ui.progress.value = 1;
      const secs = Math.round((performance.now() - t0) / 1000);
      finish(true, `Done in ${secs} s. Your browser saved ${ZIP_NAME}. Continue with step 4.`);
    } else if (data.type === 'error') {
      finish(false, data.message);
    }
  };
  log('Checking the release…');
  worker.postMessage({ type: 'prepare', manifest, check: { build: checked.build, files: checked.files, extras: checked.extras } });
}

ui.create.addEventListener('click', () => {
  if (checked && registration && !running) createPackage();
});

window.addEventListener('beforeunload', (ev) => {
  if (running) ev.preventDefault();
});

checkFolderSupport();
loadManifest().catch((err) => showSupportError(`Could not load the release manifest: ${err.message}`));
registerServiceWorker();
