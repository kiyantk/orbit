const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { test } = require('node:test');
const { createVisualAssetHandler } = require('../services/thumbnails/thumbnail-protocol');
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve, reject; const promise = new Promise((done, fail) => { resolve = done; reject = fail; }); return { promise, resolve, reject }; };

test('burst reads are bounded and drain without exhausting file handles', async () => {
  let active = 0, peak = 0, completed = 0;
  const handle = createVisualAssetHandler('synthetic', { concurrency: 4, maxPending: 64,
    readFile: async () => {
      active++; peak = Math.max(peak, active);
      assert.ok(active <= 4, 'reader would exhaust its file-handle budget');
      await tick(); active--; completed++;
      return Buffer.from('jpeg');
    },
  });
  const responses = await Promise.all(Array.from({ length: 60 }, (_, id) =>
    handle({ url: `orbit://thumbs/${id + 1}_thumb_64.jpg?v=revision` })));
  assert.equal(peak, 4);
  assert.equal(completed, 60);
  assert.ok(responses.every(response => response.status === 200));
});

test('bounded FIFO admission shares face capacity, drops cancelled work and recovers after read errors', async () => {
  const calls = [], gates = [];
  const handle = createVisualAssetHandler('synthetic', { concurrency: 2, maxPending: 2,
    readFile: filename => { calls.push(path.basename(filename)); const gate = deferred(); gates.push(gate); return gate.promise; },
  });
  const first = handle({ url: 'orbit://thumbs/1_thumb.jpg' });
  const second = handle({ url: 'orbit://thumbs/2_thumb_64.jpg' });
  const controller = new AbortController();
  const cancelled = handle({ url: 'orbit://thumbs/3_thumb.jpg', signal: controller.signal });
  const face = handle({ url: 'orbit://faces/4.jpg' });
  const busy = await handle({ url: 'orbit://thumbs/5_thumb.jpg?v=version' });
  assert.equal(busy.status, 503);
  assert.equal(busy.headers.get('Cache-Control'), 'no-store');
  assert.equal(busy.headers.get('Retry-After'), '1');
  controller.abort();
  assert.equal((await cancelled).status, 499);
  const last = handle({ url: 'orbit://thumbs/6_thumb.jpg' });
  await tick();
  assert.deepEqual(calls, ['1_thumb.jpg', '2_thumb_64.jpg']);
  gates[0].resolve(Buffer.from('first')); await first; await tick();
  assert.deepEqual(calls, ['1_thumb.jpg', '2_thumb_64.jpg', '4.jpg']);
  gates[1].reject(Object.assign(new Error('missing'), { code: 'ENOENT' }));
  assert.equal((await second).status, 404); await tick();
  assert.equal(calls.at(-1), '6_thumb.jpg');
  gates[2].resolve(Buffer.from('face')); gates[3].resolve(Buffer.from('last'));
  assert.equal((await face).status, 200);
  assert.equal((await last).status, 200);
});

test('pending protocol failures are not cached and a later version reads the published file', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-thumbnail-protocol-'));
  t.after(async () => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('orbit-thumbnail-protocol-'));
    await fs.rm(root, { recursive: true, force: true });
  });
  const handle = createVisualAssetHandler(root);
  let response = await handle({ url: 'orbit://thumbs/7_thumb.jpg' });
  assert.equal(response.status, 404);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  response = await handle({ url: 'orbit://thumbs/7_thumb.jpg?v=published' });
  assert.equal(response.status, 404);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  await fs.mkdir(path.join(root, 'thumbnails'));
  await fs.writeFile(path.join(root, 'thumbnails/7_thumb.jpg'), 'published jpeg');
  response = await handle({ url: 'orbit://thumbs/7_thumb.jpg?v=published' });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'published jpeg');
  assert.equal(response.headers.get('Cache-Control'), 'private, max-age=31536000, immutable');
  await fs.writeFile(path.join(root, 'thumbnails/7_thumb.jpg'), 'replacement jpeg');
  response = await handle({ url: 'orbit://thumbs/7_thumb.jpg?v=replacement' });
  assert.equal(await response.text(), 'replacement jpeg');
  assert.equal(response.headers.get('Cache-Control'), 'private, max-age=31536000, immutable');
  for (const suffix of ['', '?v=']) {
    response = await handle({ url: `orbit://thumbs/7_thumb.jpg${suffix}` });
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
  }
  await fs.mkdir(path.join(root, 'face-crops'));
  await fs.writeFile(path.join(root, 'face-crops/7.jpg'), 'face jpeg');
  response = await handle({ url: 'orbit://faces/7.jpg?v=face' });
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  for (const url of ['orbit://other/7_thumb.jpg', 'orbit://thumbs/%2e%2e/config.json', 'orbit://thumbs/config.json']) {
    assert.equal((await handle({ url })).status, 404);
  }
});
