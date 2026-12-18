const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { test } = require('node:test');
const { createVisualAssetHandler } = require('../services/thumbnails/thumbnail-protocol');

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
