const path = require('node:path');
const fs = require('node:fs/promises');

function createVisualAssetHandler(dataDir, { concurrency = 32, maxPending = 16384, readFile = (...args) => fs.readFile(...args) } = {}) {
  if (!Number.isInteger(concurrency) || concurrency < 1 || !Number.isInteger(maxPending) || maxPending < 0) {
    throw new TypeError('Invalid visual asset read limits');
  }
  let active = 0;
  const pending = new Set();
  const failure = code => Object.assign(new Error(code), { code });
  const start = job => {
    pending.delete(job);
    job.signal?.removeEventListener('abort', job.abort);
    active++;
    Promise.resolve().then(() => readFile(job.filename, job.signal ? { signal: job.signal } : undefined))
      .then(job.resolve, job.reject).finally(() => {
        active--;
        const next = pending.values().next().value;
        if (next) start(next);
      });
  };
  const read = (filename, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(failure('ASSET_ABORTED'));
    const job = { filename, signal, resolve, reject };
    job.abort = () => { pending.delete(job); reject(failure('ASSET_ABORTED')); };
    if (active < concurrency) start(job);
    else if (pending.size >= maxPending) reject(failure('ASSET_QUEUE_FULL'));
    else {
      pending.add(job);
      signal?.addEventListener('abort', job.abort, { once: true });
    }
  });
  return async request => {
    const headers = { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' };
    try {
      const url = new URL(request.url);
      const filename = url.pathname.replace(/^\/+/, '');
      const faces = url.hostname === 'faces';
      if ((!faces && url.hostname !== 'thumbs') ||
          !(faces ? /^\d+\.jpg$/ : /^\d+_thumb(?:_64)?\.jpg$/).test(filename)) {
        return new Response('Not Found', { status: 404, headers });
      }
      const buffer = await read(path.join(dataDir, faces ? 'face-crops' : 'thumbnails', filename), request.signal);
      // Generation URLs change when a thumbnail is replaced. Let Chromium reuse
      // their decoded images when virtualized cells mount again during scrolling.
      if (!faces && url.searchParams.get('v')) headers['Cache-Control'] = 'private, max-age=31536000, immutable';
      return new Response(buffer, { headers });
    } catch (error) {
      if (error.code === 'ASSET_QUEUE_FULL') {
        return new Response('Busy', { status: 503, headers: { ...headers, 'Retry-After': '1' } });
      }
      if (error.code === 'ASSET_ABORTED' || error.name === 'AbortError') {
        return new Response('Cancelled', { status: 499, headers });
      }
      // A pending thumbnail must remain retryable even with a generation URL.
      return new Response('Not Found', { status: 404, headers });
    }
  };
}

module.exports = { createVisualAssetHandler };
