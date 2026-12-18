// Run with Node and an electron-builder win-unpacked directory. No installed
// application data is opened; every source/cache/database is disposable.
const path = require('node:path');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { spawnSync, execFile } = require('node:child_process');
const { promisify } = require('node:util');

if (!process.versions.electron) {
  const packed = process.argv[2] && path.resolve(process.argv[2]);
  assert.ok(packed, 'Pass the win-unpacked directory');
  const result = spawnSync(path.join(packed, 'Orbit.exe'), [__filename, packed], {
    encoding: 'utf8', windowsHide: true, timeout: 90_000, maxBuffer: 1024 * 1024,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  process.stdout.write(result.stdout || ''); process.stderr.write(result.stderr || '');
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}

async function run() {
  const packed = path.resolve(process.argv[2]);
  const archive = path.join(packed, 'resources', 'app.asar');
  const requirePacked = createRequire(path.join(archive, 'package.json'));
  const moduleAt = name => requirePacked(path.join(archive, name));
  const { ThumbnailWorkerPool } = moduleAt('services/thumbnails/thumbnail-worker-pool');
  const { ThumbnailService } = moduleAt('services/thumbnails/thumbnail-service');
  const { ensureThumbnailSchema, ensureThumbnailJob } = moduleAt('services/thumbnails/thumbnail-schema');
  const { BackgroundIndexingCoordinator } = moduleAt('services/shared/background-indexing');
  const { PythonThumbnailer, getPythonHelperPath } = moduleAt('services/thumbnails/thumbnail-python');
  const { createThumbnailEngine } = moduleAt('services/thumbnails/thumbnail-engine');
  const sharp = requirePacked('sharp');
  const Database = requirePacked('better-sqlite3');
  assert.equal(requirePacked('libheif-js/package.json').version, '1.19.8');
  assert.ok(fs.existsSync(path.join(archive, 'services/thumbnails/thumbnail-worker.js')));
  assert.ok(fs.existsSync(getPythonHelperPath(path.join(archive, 'services/thumbnails'))));
  assert.match(getPythonHelperPath(path.join(archive, 'services/thumbnails')), /app\.asar\.unpacked/);
  for (const name of ['IMG_1034.HEIC', 'IMG_1039.HEIC', 'IMG_5802.HEIC', 'heic-benchmark.local',
    'src/components/HeicPopup.js', 'tests', 'node_modules/heif2jpeg', 'THUMBNAIL_SERVICE_PLAN.md']) {
    assert.equal(fs.existsSync(path.join(archive, name)), false, `${name} must not ship`);
  }
  const assetManifest = JSON.parse(fs.readFileSync(path.join(archive, 'build/asset-manifest.json'), 'utf8'));
  const sourceManifest = JSON.parse(fs.readFileSync(path.join(__dirname, '../build/asset-manifest.json'), 'utf8'));
  assert.equal(assetManifest.files['main.js'], sourceManifest.files['main.js'], 'package contains the current renderer');
  assert.ok(fs.readFileSync(path.join(archive, 'build/index.html'), 'utf8')
    .includes(path.basename(assetManifest.files['main.js'])), 'compiled renderer entry must ship');
  const ffmpegPath = requirePacked('ffmpeg-static').replace(/([\\/])app\.asar([\\/])/i, '$1app.asar.unpacked$2');
  assert.ok(fs.existsSync(ffmpegPath));
  await promisify(execFile)(ffmpegPath, ['-version'], { windowsHide: true, timeout: 5000 });
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'orbit-thumbnail-package-'));
  let service, db, absentWorker, engine;
  try {
    const source = path.join(directory, 'image é.jpg');
    await sharp({ create: { width: 300, height: 200, channels: 3, background: 'blue' } }).jpeg().toFile(source);
    const heif = path.join(directory, 'portrait é.HEIF');
    await fsp.copyFile(path.join(__dirname, 'fixtures/thumbnails/orientation-5.heic'), heif);
    db = new Database(path.join(directory, 'library.db'), { timeout: 0 });
    db.exec(`CREATE TABLE files (id INTEGER PRIMARY KEY, path TEXT, size INTEGER, modified INTEGER,
      folder_path TEXT, file_type TEXT, thumbnail_path TEXT)`);
    ensureThumbnailSchema(db);
    db.transaction(() => {
      for (const [index, filename] of [source, heif].entries()) {
        const stat = fs.statSync(filename);
        db.prepare("INSERT INTO files VALUES (?, ?, ?, ?, ?, 'image', NULL)")
          .run(index + 1, filename, stat.size, Math.floor(stat.mtimeMs / 1000), directory);
        ensureThumbnailJob(db, db.prepare('SELECT * FROM files WHERE id = ?').get(index + 1));
      }
    })();
    const coordinator = new BackgroundIndexingCoordinator();
    const serviceOptions = { db, dataDir: directory, coordinator, dbWriteLimit: requirePacked('p-limit')(1),
      ffmpegPath, autoSchedule: false };
    service = new ThumbnailService({ ...serviceOptions, pool: new ThumbnailWorkerPool({ ffmpegPath, timeoutMs: 15_000 }) });
    await service.start();
    await coordinator.run(async () => {
      const deadline = Date.now() + 20_000;
      while (service.getStatus().done < 2 && Date.now() < deadline) {
        await service.runOnce(); await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.equal(service.getStatus().done, 2, JSON.stringify(service.getStatus()));
    });
    assert.deepEqual((await sharp(await fsp.readFile(service.basePath(2))).metadata()).orientation, undefined);
    assert.ok(fs.existsSync(service.overviewPath(2)));
    await service.setPaused(true); await service.stop();
    service = new ThumbnailService(serviceOptions); await service.start();
    assert.equal(service.getStatus().paused, true);
    assert.equal(service.getStatus().done, 2);

    // Real archive worker, with all discovery locations absent: full WASM is
    // exercised rather than relying on this machine's installed Python.
    const { Worker } = require('node:worker_threads');
    absentWorker = new Worker(path.join(archive, 'services/thumbnails/thumbnail-worker.js'), {
      workerData: { ffmpegPath }, env: { ...process.env, PATH: '', Path: '', LOCALAPPDATA: '', SystemRoot: directory },
    });
    const output = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Packaged decoder deadline exceeded')), 15_000);
      absentWorker.once('message', message => { clearTimeout(timer); resolve(message.result); });
      absentWorker.once('error', error => { clearTimeout(timer); reject(error); });
      absentWorker.postMessage({ type: 'generate', requestId: 1, job: {
        filePath: path.join(__dirname, 'fixtures/thumbnails/no-preview.heic'),
        stagingDirectory: path.join(directory, 'absent-python'),
      } });
    });
    assert.equal(output.ok, true, output.error);
    assert.equal(output.method, 'heic-full');
    await absentWorker.terminate(); absentWorker = null;

    const python = new PythonThumbnailer({ helperPath: getPythonHelperPath(path.join(archive, 'services/thumbnails')) });
    engine = createThumbnailEngine({ python, ffmpegPath });
    const pythonAvailable = await python.isAvailable();
    if (pythonAvailable) {
      const converted = await engine.generate({ filePath: path.join(__dirname, 'fixtures/thumbnails/no-preview.heic'),
        stagingDirectory: path.join(directory, 'real-python') });
      assert.equal(converted.ok, true, converted.error);
      assert.equal(converted.method, 'heic-python');
    }
    const video = path.join(directory, 'video é.mp4');
    await promisify(execFile)(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
      'color=c=red:s=64x96:r=10', '-t', '1', '-c:v', 'mpeg4', video], { windowsHide: true, timeout: 10_000 });
    const videoResult = await engine.generate({ filePath: video, stagingDirectory: path.join(directory, 'video-output') });
    assert.equal(videoResult.ok, true, videoResult.error);
    assert.equal(videoResult.method, 'video');
    assert.ok(fs.existsSync(videoResult.overviewPath));
    console.log(JSON.stringify({ packaged: true, ready: 2, sqliteTimeout: 0, workers: 'archive',
      noPython: output.method, optionalPython: pythonAvailable ? 'passed' : 'absent', ffmpeg: 'unpacked',
      video: 'passed', helper: 'unpacked', renderer: 'current', investigationArtifacts: 'absent' }));
  } finally {
    await absentWorker?.terminate(); await engine?.close(); await service?.stop(); db?.close();
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('orbit-thumbnail-package-'));
    await fsp.rm(directory, { recursive: true, force: true });
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
