// Streams futurama_nx.zip to the browser's downloads. The page registers a download (an id and a
// MessagePort to worker.js), then navigates a hidden iframe to download/<id>/futurama_nx.zip; this service
// worker answers that navigation with a ReadableStream that pulls one chunk at a time from the worker, so
// the archive is never held in memory. Every other request goes to the network as usual.
//
// A classic script (no imports), because Firefox only recently gained module service workers.

const ID = /^[0-9a-f]{32}$/;
const NAME = 'futurama_nx.zip';
const pending = new Map();   // id -> { port, size }

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (ev) => ev.waitUntil(self.clients.claim()));

self.addEventListener('message', (ev) => {
  const d = ev.data;
  // { type: 'ping' } needs no answer: receiving a message keeps this worker alive during a long download.
  if (d?.type !== 'download' || !ID.test(d.id) || ev.ports.length !== 2) return;
  const [port, reply] = ev.ports;
  pending.set(d.id, { port, size: d.size });
  reply.postMessage('ok');
  reply.close();
});

self.addEventListener('fetch', (ev) => {
  const url = new URL(ev.request.url);
  const base = new URL('download/', self.registration.scope);
  if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) return;
  const [id, name, ...rest] = url.pathname.slice(base.pathname.length).split('/');
  const job = pending.get(id);
  if (rest.length || name !== NAME || !job || ev.request.method !== 'GET') {
    ev.respondWith(new Response('This download has expired. Go back to the installer and create the package again.', {
      status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    }));
    return;
  }
  pending.delete(id);               // one download per registration
  ev.respondWith(stream(job));
});

function stream({ port, size }) {
  let finished = false;
  const body = new ReadableStream({
    pull(controller) {
      return new Promise((resolve) => {
        port.onmessage = ({ data }) => {
          if (data.chunk) {
            controller.enqueue(data.chunk);
          } else if (data.done) {
            finished = true;
            controller.close();
            port.close();
          } else {
            finished = true;
            controller.error(new Error(data.error || 'The package could not be created.'));
            port.close();
          }
          resolve();
        };
        port.postMessage({ type: 'pull' });
      });
    },
    cancel() {
      if (finished) return;
      port.postMessage({ type: 'cancel' });
      port.close();
    },
  }, { highWaterMark: 1 });
  return new Response(body, {
    headers: {
      'Content-Type': 'application/zip',
      'Content-Length': String(size),
      'Content-Disposition': `attachment; filename="${NAME}"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
