const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
sharp.cache(false); // Do not retain source GIF/TIFF file handles during fixture cleanup.
const { test } = require('node:test');
const { createThumbnailEngine, createLegacyThumbnailGenerator, getThumbnailType } = require('../services/thumbnails/thumbnail-engine');
const fixture = name => path.join(__dirname, 'fixtures/thumbnails', name + '.heic');
const absentPython = { isAvailable: async () => false, close: async () => {} };

async function setup(t, options = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-thumbnail-test-'));
  const engine = createThumbnailEngine({ python: absentPython, ...options });
  t.after(async () => {
    await engine.close();
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('orbit-thumbnail-test-'));
    await fs.rm(directory, { recursive: true, force: true });
  });
  return { directory, engine, generate: filePath => engine.generate({ filePath, stagingDirectory: directory }) };
}

test('image and RAW thumbnails preserve EXIF rotation, sizing and generate a derivative', async t => {
  const jpeg = await sharp({ create: { width: 320, height: 240, channels: 3, background: '#e02020' } }).jpeg().withMetadata({ orientation: 6 }).toBuffer();
  let extracted = 0;
  const f = await setup(t, { extractRaw: buffer => { extracted++; assert.equal(buffer.toString(), 'raw input'); return jpeg; } });
  for (const name of ['picture.JPG', 'picture.DNG']) {
    const source = path.join(f.directory, name);
    await fs.writeFile(source, name.endsWith('DNG') ? 'raw input' : jpeg);
    const result = await f.generate(source);
    assert.equal(result.ok, true, result.error);
    assert.deepEqual([result.width, result.height], [150, 200]);
    const overview = await sharp(result.overviewPath).metadata();
    assert.deepEqual([overview.width, overview.height], [48, 64]);
    assert.ok(result.basePath.startsWith(result.jobDirectory + path.sep));
    assert.deepEqual(await fs.readFile(source), name.endsWith('DNG') ? Buffer.from('raw input') : jpeg);
  }
  assert.equal(extracted, 1);
});

test('ordinary image formats and extension classification retain existing coverage', async t => {
  const f = await setup(t);
  for (const extension of ['png', 'gif', 'tiff', 'webp']) {
    const source = path.join(f.directory, `image.${extension}`);
    await sharp({ create: { width: 30, height: 20, channels: 3, background: 'blue' } }).toFormat(extension).toFile(source);
    const result = await f.generate(source);
    assert.equal(result.ok, true, result.error);
    assert.deepEqual([result.width, result.height], [30, 20], 'small images must not be enlarged');
  }
  for (const extension of ['.jpg', '.bmp', '.tif']) assert.equal(getThumbnailType('test' + extension), 'image');
  for (const extension of ['.mp4', '.wmv', '.3gp']) assert.equal(getThumbnailType('test' + extension), 'video');
  for (const extension of ['.cr2', '.rwl', '.iiq']) assert.equal(getThumbnailType('test' + extension), 'raw');
  assert.equal(getThumbnailType('test.HEIF'), 'heic');
  assert.equal(getThumbnailType('test.pdf'), null);
});

test('embedded HEIC path never probes Python or decodes the full image', async t => {
  const f = await setup(t, { python: { isAvailable() { assert.fail('Python must not be needed'); }, close: async () => {} } });
  const result = await f.generate(fixture('orientation-5'));
  assert.equal(result.ok, true, result.error);
  assert.equal(result.method, 'heic-embedded');
  assert.deepEqual(result.attempts, []);
  assert.deepEqual([result.width, result.height], [150, 200]);
});

test('missing/small previews reach full WASM when Python is absent', async t => {
  const f = await setup(t);
  for (const name of ['no-preview', 'small-preview']) {
    const result = await f.generate(fixture(name));
    assert.equal(result.ok, true, result.error);
    assert.equal(result.method, 'heic-full');
    assert.equal(result.attempts[0].method, 'heic-embedded');
  }
});

test('working Python wins over full decoding and failed/invalid Python output falls back', async t => {
  let fail = false;
  let invalid = false;
  let calls = 0;
  const python = { isAvailable: async () => true, close: async () => {}, convert: async (source, output) => {
    calls++;
    if (fail) { await fs.writeFile(output, 'partial output'); throw new Error('helper crashed'); }
    await sharp({ create: { width: 150, height: 200, channels: 3, background: 'red' } }).jpeg().toFile(output);
    return { output: invalid ? 'unexpected path' : output, width: 150, height: 200 };
  } };
  const f = await setup(t, { python });
  assert.equal((await f.generate(fixture('no-preview'))).method, 'heic-python');
  fail = true;
  const failed = await f.generate(fixture('no-preview'));
  assert.equal(failed.method, 'heic-full');
  assert.equal(failed.attempts[1].method, 'heic-python');
  fail = false; invalid = true;
  assert.equal((await f.generate(fixture('no-preview'))).method, 'heic-full');
  assert.equal(calls, 3);
});

test('overview-only repair uses cached image while source is offline', async t => {
  const f = await setup(t);
  const cached = path.join(f.directory, 'cached.jpg');
  await sharp({ create: { width: 150, height: 200, channels: 3, background: 'green' } }).jpeg().toFile(cached);
  const before = await fs.readFile(cached);
  const result = await f.engine.generate({ filePath: path.join(f.directory, 'unavailable.HEIC'), stagingDirectory: f.directory, overviewOnly: true, existingBasePath: cached });
  assert.equal(result.method, 'overview-only');
  assert.equal(result.basePath, null);
  assert.deepEqual(await fs.readFile(cached), before);
  const overview = await sharp(result.overviewPath).metadata();
  assert.deepEqual([overview.width, overview.height], [48, 64]);
});

test('video frame extraction keeps legacy sizing and overview derives from that frame', async t => {
  const f = await setup(t, { captureVideoFrame: async ({ filePath, outputPath }) => {
    assert.ok(filePath.endsWith('.MOV'));
    await sharp({ create: { width: 200, height: 320, channels: 3, background: 'blue' } }).jpeg().toFile(outputPath);
  } });
  const result = await f.generate(path.join(f.directory, 'video.MOV'));
  assert.equal(result.method, 'video');
  assert.deepEqual([result.width, result.height], [200, 320]);
  const overview = await sharp(result.overviewPath).metadata();
  assert.deepEqual([overview.width, overview.height], [40, 64]);
});

test('corrupt/unavailable/unsupported jobs are structured failures, not partial successes', async t => {
  const f = await setup(t);
  assert.equal((await f.generate(path.join(f.directory, 'missing.jpg'))).ok, false);
  assert.equal((await f.generate(path.join(f.directory, 'missing.heic'))).code, 'source-unavailable');
  assert.equal((await f.generate(path.join(f.directory, 'document.pdf'))).code, 'unsupported');
  const corrupt = path.join(f.directory, 'corrupt.heic');
  await fs.writeFile(corrupt, Buffer.alloc(100));
  assert.equal((await f.generate(corrupt)).ok, false);
  assert.deepEqual((await fs.readdir(f.directory)).filter(name => name.startsWith('thumbnail-')), []);
  assert.equal((await f.engine.generate({ filePath: 'relative.jpg', stagingDirectory: f.directory })).code, 'invalid-job');
});

test('parallel jobs get distinct staging paths and never publish stable cache names', async t => {
  const f = await setup(t);
  const results = await Promise.all([f.generate(fixture('embedded')), f.generate(fixture('embedded'))]);
  assert.ok(results.every(result => result.ok));
  assert.notEqual(results[0].jobDirectory, results[1].jobDirectory);
  assert.deepEqual((await fs.readdir(f.directory)).sort(), results.map(result => path.basename(result.jobDirectory)).sort());
});

test('legacy adapter still skips HEIC and publishes only supported legacy thumbnails', async t => {
  const f = await setup(t);
  const generate = createLegacyThumbnailGenerator({ dataDirectory: f.directory, engine: f.engine });
  assert.equal(await generate(fixture('embedded'), 1), null);
  assert.equal(await generate(path.join(f.directory, 'unsupported.pdf'), 2), null);
  const source = path.join(f.directory, 'ordinary.png');
  await sharp({ create: { width: 300, height: 400, channels: 3, background: 'yellow' } }).png().toFile(source);
  const destination = await generate(source, 3);
  assert.equal(destination, path.join(f.directory, 'thumbnails/3_thumb.jpg'));
  assert.deepEqual(await fs.readdir(path.join(f.directory, 'thumbnail-staging')), []);
});

test('engine rejects new work after shutdown', async t => {
  const f = await setup(t);
  await f.engine.close();
  assert.equal((await f.generate(fixture('embedded'))).code, 'engine-closed');
});

test('shutdown cancels an in-flight video job and removes its staging files', async t => {
  let started;
  const pending = new Promise(resolve => { started = resolve; });
  const f = await setup(t, { captureVideoFrame: ({ signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
    started();
  }) });
  const job = f.generate(path.join(f.directory, 'video.mp4'));
  await pending;
  await f.engine.close();
  assert.equal((await job).ok, false);
  assert.deepEqual(await fs.readdir(f.directory), []);
});
