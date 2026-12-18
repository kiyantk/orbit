const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawnSync, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { Worker } = require('node:worker_threads');
const { test } = require('node:test');
const sharp = require('sharp');
const { createThumbnailEngine } = require('../services/thumbnails/thumbnail-engine');

async function directory(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-thumbnail-runtime-'));
  t.after(async () => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('orbit-thumbnail-runtime-'));
    await fs.rm(root, { recursive: true, force: true });
  });
  return root;
}

test('engine works repeatedly in a decoder worker without Electron or database APIs', async t => {
  const root = await directory(t);
  const worker = new Worker(`
    const {parentPort,workerData}=require('node:worker_threads');
    const {createThumbnailEngine}=require(workerData.module);
    const engine=createThumbnailEngine({python:{isAvailable:async()=>false,close:async()=>{}}});
    (async()=>{
      const results=[];
      for(let i=0;i<3;i++) results.push(await engine.generate({filePath:workerData.source,stagingDirectory:workerData.root}));
      await engine.close();parentPort.postMessage(results);
    })().catch(error=>{throw error});
  `, { eval: true, workerData: { module: path.resolve(__dirname, '../services/thumbnails/thumbnail-engine'), root,
    source: path.join(__dirname, 'fixtures/thumbnails/orientation-5.heic') } });
  t.after(() => worker.terminate());
  const results = await new Promise((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', code => { if (code) reject(new Error(`Worker exited ${code}`)); });
  });
  assert.ok(results.every(result => result.ok && result.method === 'heic-embedded'));
  assert.equal(new Set(results.map(result => result.jobDirectory)).size, 3);
});

test('real bundled FFmpeg creates the legacy 10%-duration frame and a 64px overview', async t => {
  const probe = spawnSync('ffprobe', ['-version'], { windowsHide: true, timeout: 5000 });
  if (probe.error || probe.status !== 0) return t.skip('Existing video path requires ffprobe, which is not available in this environment');
  const root = await directory(t);
  const video = path.join(root, 'video with spaces é.mp4');
  const executable = require('ffmpeg-static');
  await promisify(execFile)(executable, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
    'color=c=red:s=64x96:r=10', '-t', '1', '-c:v', 'mpeg4', video], { windowsHide: true, timeout: 10_000 });
  const engine = createThumbnailEngine({ python: { isAvailable: async () => false, close: async () => {} }, ffmpegPath: executable });
  t.after(() => engine.close());
  const result = await engine.generate({ filePath: video, stagingDirectory: root });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.method, 'video');
  assert.deepEqual([result.width, result.height], [200, 300]);
  const overview = await sharp(await fs.readFile(result.overviewPath)).metadata();
  assert.deepEqual([overview.width, overview.height], [43, 64]);
});
