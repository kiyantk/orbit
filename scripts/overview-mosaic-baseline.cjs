// Standalone production-profiling bundle and hidden Electron fixture. Does not
// launch main.js, access the user's library, or change application behavior.
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const repo = path.resolve(__dirname, '..');
const cases = ['mobile', 'wide', 'full'].flatMap(mode => [0.1, 0.3].map(scale => ({
  name: `${mode}-${Math.round(scale * 100)}`, mode, scale, width: 1600, height: 800, count: 40000,
})));

if (process.versions.electron) {
  runElectron().catch(error => { console.error(error); require('electron').app.exit(1); });
} else {
  runParent().catch(error => { console.error(error); process.exitCode = 1; });
}

async function runParent() {
  const args = process.argv.slice(2);
  const caseIndex = args.indexOf('--case');
  const repeatIndex = args.indexOf('--repeat');
  const loadingIndex = args.indexOf('--loading');
  const readsIndex = args.indexOf('--read-concurrency');
  const readConcurrency = readsIndex < 0 ? 32 : Number(args[readsIndex + 1]);
  assert.ok(Number.isInteger(readConcurrency) && readConcurrency >= 1 && readConcurrency <= 128,
    '--read-concurrency must be 1 through 128');
  const imageLoading = loadingIndex < 0 ? 'eager' : args[loadingIndex + 1];
  assert.ok(['eager', 'lazy'].includes(imageLoading), '--loading must be eager or lazy');
  const requestedCases = caseIndex < 0 ? null : args[caseIndex + 1].split(',');
  if (requestedCases) assert.ok(requestedCases.every(name => cases.some(item => item.name === name)), 'Unknown case');
  const selected = (requestedCases ? cases.filter(item => requestedCases.includes(item.name)) : cases)
    .map(item => ({ ...item, imageLoading }));
  if (args.includes('--final-checks')) {
    assert.equal(caseIndex, -1, '--final-checks runs the complete matrix');
    const wide = selected.find(item => item.name === 'wide-10');
    wide.endurance = true;
    selected.push(
      { ...wide, name: 'wide-10-lazy', imageLoading: 'lazy', endurance: false },
      { ...wide, name: 'wide-10-1299', width: 1299, endurance: false },
      { ...wide, name: 'wide-10-1300', width: 1300, endurance: false },
      { ...wide, name: 'wide-20', scale: 0.2, endurance: false },
    );
  }
  const repeat = repeatIndex < 0 ? 1 : Number(args[repeatIndex + 1]);
  assert.ok(selected.length, 'Use --case mobile-10, mobile-30, wide-10, wide-30, full-10, or full-30');
  assert.ok(Number.isInteger(repeat) && repeat >= 1 && repeat <= 5, '--repeat must be 1 through 5');
  const temporary = await fsp.mkdtemp(path.join(os.tmpdir(), 'orbit-mosaic-baseline-'));
  try {
    process.env.NODE_ENV = 'production';
    const webpack = require('webpack');
    const compiler = webpack({
      mode: 'production', target: 'web', devtool: false,
      entry: path.join(repo, 'tests/performance/mosaic-baseline.jsx'),
      output: { path: temporary, filename: 'baseline.js' },
      resolve: { alias: { 'react-dom/client$': require.resolve('react-dom/profiling') } },
      module: { rules: [{ test: /\.[jt]sx?$/, exclude: /node_modules/,
        use: { loader: require.resolve('babel-loader'), options: {
          babelrc: false, configFile: false,
          presets: [require.resolve('babel-preset-react-app')],
          plugins: [path.join(repo, 'tests/performance/mosaic-instrumentation.cjs')],
        } },
      }] },
    });
    await new Promise((resolve, reject) => compiler.run((error, stats) => {
      compiler.close(closeError => {
        if (error || closeError) return reject(error || closeError);
        if (stats.hasErrors()) return reject(new Error(stats.toString({ all: false, errors: true })));
        resolve();
      });
    }));
    await fsp.writeFile(path.join(temporary, 'index.html'), '<!doctype html><meta charset="utf-8">' +
      '<style>html,body{margin:0;background:#17171b;--color-surface-base:#222;--color-surface-sunken:#111}</style>' +
      '<div id="root"></div><script src="baseline.js"></script>');
    // Generate all thumbnail files before starting measurement. No inference,
    // original-media decoding, background generation, or database is involved.
    console.log('Preparing 40,000 synthetic cached thumbnail pairs in a temporary directory...');
    const sharp = require('sharp');
    const buffers = await Promise.all(Array.from({ length: 16 }, async (_, variant) => {
      const pixels = Buffer.alloc(64 * 64 * 3);
      for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) {
        const offset = (y * 64 + x) * 3;
        pixels[offset] = (x * 3 + variant * 17) % 256;
        pixels[offset + 1] = (y * 3 + variant * 11) % 256;
        pixels[offset + 2] = ((x + y) * 2 + variant * 7) % 256;
      }
      return sharp(pixels, { raw: { width: 64, height: 64, channels: 3 } }).jpeg({ quality: 70 }).toBuffer();
    }));
    const baseBuffers = await Promise.all(buffers.map(buffer => sharp(buffer).resize(200, 200).jpeg({ quality: 80 }).toBuffer()));
    const thumbDir = path.join(temporary, 'thumbnails');
    await fsp.mkdir(thumbDir);
    for (let start = 1; start <= 40000; start += 64) {
      await Promise.all(Array.from({ length: Math.min(64, 40001 - start) }, (_, offset) => {
        const id = start + offset;
        return Promise.all([
          fsp.writeFile(path.join(thumbDir, `${id}_thumb_64.jpg`), buffers[id % buffers.length]),
          fsp.writeFile(path.join(thumbDir, `${id}_thumb.jpg`), baseBuffers[id % baseBuffers.length]),
        ]);
      }));
    }
    const fixture = { selected, repeat, readConcurrency, thumbnailBytes: buffers.map(buffer => buffer.length),
      baseThumbnailBytes: baseBuffers.map(buffer => buffer.length) };
    await fsp.writeFile(path.join(temporary, 'fixture.json'), JSON.stringify(fixture));
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(require('electron'), [__filename, '--electron-fixture', temporary], {
      env, stdio: 'inherit', windowsHide: true,
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { child.kill(); reject(new Error('Baseline exceeded 15 minutes')); }, 900000);
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', code => {
        clearTimeout(timer);
        if (code !== 0) reject(new Error(`Electron baseline exited with ${code}`)); else resolve();
      });
    });
    const report = await fsp.readFile(path.join(temporary, 'report.json'));
    assert.equal(JSON.parse(report).results.length, selected.length * repeat, 'The entire requested matrix must complete');
    const output = path.join(repo, '.overview-mosaic-baseline');
    await fsp.mkdir(output, { recursive: true });
    const destination = path.join(output, `baseline-${Date.now()}.json`);
    await fsp.writeFile(destination, report);
    console.log(`Full report: ${destination}`);
  } finally {
    // Resolve and validate the exact temporary target before recursive removal.
    const resolved = path.resolve(temporary);
    assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('orbit-mosaic-baseline-'));
    await fsp.rm(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

async function runElectron() {
  const { app, BrowserWindow, ipcMain, protocol, session } = require('electron');
  const { createVisualAssetHandler } = require('../services/thumbnails/thumbnail-protocol');
  const temporary = path.resolve(process.argv[process.argv.indexOf('--electron-fixture') + 1]);
  assert.equal(path.dirname(temporary), path.resolve(os.tmpdir()));
  assert.ok(path.basename(temporary).startsWith('orbit-mosaic-baseline-'));
  app.setPath('userData', path.join(temporary, 'user-data'));
  // Keep the process alive between destroying one case and creating the next.
  app.on('window-all-closed', () => {});
  app.commandLine.appendSwitch('disable-renderer-backgrounding');
  app.commandLine.appendSwitch('disable-background-timer-throttling');
  protocol.registerSchemesAsPrivileged([{ scheme: 'orbit', privileges: {
    standard: true, secure: true, supportFetchAPI: true, stream: true,
  } }]);
  await app.whenReady();
  const fixture = JSON.parse(await fsp.readFile(path.join(temporary, 'fixture.json'), 'utf8'));
  const report = { createdAt: new Date().toISOString(), electron: process.versions.electron,
    chrome: process.versions.chrome, platform: process.platform, arch: process.arch,
    cpu: os.cpus()[0]?.model, logicalCpus: os.cpus().length,
    bundle: 'React production profiling with test-only render/subscription counters',
    fixture: { count: 40000, variants: 16, thumbnailBytes: fixture.thumbnailBytes,
      readConcurrency: fixture.readConcurrency || 32,
      baseThumbnailBytes: fixture.baseThumbnailBytes,
      generationDuringMeasurement: false, readiness: 'cold per case; existing files; synthetic IPC replies',
      scroll: 'programmatic RAF; hidden offscreen window at 60fps; GPU composition with bitmap readback',
      missingSamples: 'img.complete/naturalWidth every 250ms; not a paint/decode-completion measurement' },
    results: [],
  };
  let bucket, phaseBuckets = new Map();
  let inFlight = 0;
  const newBucket = () => ({ requests: 0, versioned: 0, unversioned: 0, baseRequests: 0,
    errors: 0, bytes: 0, durations: [], ids: new Set(), urls: new Set(),
    priorityCalls: 0, priorityIds: 0, readinessCalls: 0, readinessIds: 0,
    activeReads: 0, peakConcurrentReads: 0 });
  const summarize = (value = bucket) => {
    const { durations, ids, urls, ...rest } = value;
    durations.sort((a, b) => a - b);
    return { ...rest, uniqueIds: ids.size, uniqueUrls: urls.size,
      readResponseMsP95: Math.round((durations[Math.floor(durations.length * 0.95)] || 0) * 100) / 100 };
  };
  ipcMain.handle('baseline-phase', (_event, name) => {
    bucket = newBucket(); phaseBuckets.set(name, bucket);
  });
  ipcMain.handle('baseline-phase-result', () => summarize());
  ipcMain.handle('baseline-memory', event => {
    const pid = event.sender.getOSProcessId();
    return app.getAppMetrics().filter(item => item.pid === pid || item.type === 'GPU')
      .map(item => ({ type: item.type, pid: item.pid, ...item.memory }));
  });
  ipcMain.handle('thumbnail-prioritize', (_event, ids) => {
    bucket.priorityCalls++;
    bucket.priorityIds += ids.length;
    return { success: true, files: ids.slice(0, 128).map(id => ({
      id, thumbnail_path: `synthetic/${id}_thumb.jpg`, revision: 'baseline-r1', overviewReady: true,
    })) };
  });
  ipcMain.handle('thumbnail-readiness', (_event, ids) => {
    bucket.readinessCalls++; bucket.readinessIds += ids.length;
    return { success: true, files: ids.slice(0, 128).map(id => ({
      id, thumbnail_path: `synthetic/${id}_thumb.jpg`, revision: 'baseline-r1', overviewReady: true,
    })) };
  });
  const handler = createVisualAssetHandler(temporary, { concurrency: fixture.readConcurrency || 32 });
  // Capture the error that the production handler intentionally turns into a
  // retryable 404, without changing its behavior or adding production logging.
  let fileErrors;
  const originalReadFile = fsp.readFile;
  fsp.readFile = async function(filename, ...args) {
    const tracked = typeof filename === 'string' && filename.startsWith(path.join(temporary, 'thumbnails') + path.sep)
      ? fileErrors : null;
    if (tracked) { tracked.activeReads++; tracked.peakReads = Math.max(tracked.peakReads, tracked.activeReads); }
    try { return await originalReadFile.call(this, filename, ...args); }
    catch (error) {
      if (tracked) {
        tracked.count++;
        tracked.byError[error.code] = (tracked.byError[error.code] || 0) + 1;
        if (tracked.sample.length < 8) tracked.sample.push({ code: error.code, filename: path.basename(filename) });
      }
      throw error;
    } finally {
      if (tracked) tracked.activeReads--;
    }
  };
  let succeeded = false;
  try {
    for (let repetition = 1; repetition <= fixture.repeat; repetition++) {
      for (const config of fixture.selected) {
        bucket = newBucket();
        phaseBuckets = new Map();
        fileErrors = { count: 0, byError: {}, sample: [], activeReads: 0, peakReads: 0 };
        const isolated = session.fromPartition(`mosaic-baseline-${repetition}-${config.name}`);
        const networkErrors = [];
        isolated.webRequest.onErrorOccurred({ urls: ['orbit://*/*'] }, details => {
          networkErrors.push({ error: details.error, url: details.url });
        });
        await isolated.protocol.handle('orbit', async request => {
          const current = bucket, started = performance.now();
          const url = new URL(request.url);
          current.requests++;
          inFlight++; current.activeReads++;
          current.peakConcurrentReads = Math.max(current.peakConcurrentReads, current.activeReads);
          current[url.searchParams.has('v') ? 'versioned' : 'unversioned']++;
          if (!url.pathname.includes('_64')) current.baseRequests++;
          current.ids.add(url.pathname); current.urls.add(request.url);
          try {
            const response = await handler(request);
            // Read the handler's Response body to count bytes, then pass the same
            // JPEG to Chromium. This instrumentation adds a small copy per read.
            const bytes = await response.arrayBuffer();
            current.bytes += bytes.byteLength;
            if (response.status !== 200) current.errors++;
            return new Response(bytes, { status: response.status, headers: response.headers });
          } finally {
            current.durations.push(performance.now() - started);
            current.activeReads--; inFlight--;
          }
        });
        const window = new BrowserWindow({ show: false, width: config.width, height: config.height,
          webPreferences: { preload: path.join(repo, 'preload.js'), session: isolated,
            contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, offscreen: true } });
        window.webContents.setFrameRate(60);
        const errors = [];
        window.webContents.on('preload-error', (_event, _file, error) => errors.push(String(error)));
        window.webContents.on('console-message', (_event, level, message) => {
          if (level >= 3) errors.push(message);
        });
        try {
          await window.loadFile(path.join(temporary, 'index.html'));
          const result = await window.webContents.executeJavaScript(`window.runMosaicBaseline(${JSON.stringify(config)})`);
          const deadline = Date.now() + 10000;
          while (inFlight && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
          assert.equal(inFlight, 0, 'All instrumented file reads must finish');
          // A read belongs to the phase where it started, even if it completes
          // in a later phase. Refresh summaries after draining outstanding reads.
          for (const phase of result.phases) phase.protocol = summarize(phaseBuckets.get(phase.name));
          assert.deepEqual(errors, [], 'No renderer/preload errors');
          for (const sample of fileErrors.sample) {
            sample.existsAfterRun = await fsp.stat(path.join(temporary, 'thumbnails', sample.filename))
              .then(stat => stat.isFile(), () => false);
          }
          assert.ok(fileErrors.sample.every(sample => sample.existsAfterRun), 'No sampled fixture file is missing');
          // Browser cancellation/resource errors are measured outcomes, not
          // missing fixture files. Preserve counts and a bounded error sample.
          const errorCounts = {};
          for (const { error } of networkErrors) errorCounts[error] = (errorCounts[error] || 0) + 1;
          report.results.push({ repetition, ...result, fileErrors, networkErrors: {
            count: networkErrors.length, byError: errorCounts, sample: networkErrors.slice(0, 8),
          } });
          console.log(JSON.stringify({ case: config.name, repetition, fileErrors: fileErrors.byError, phases: result.phases.map(phase => ({
            name: phase.name, frameP95: phase.frameIntervalMs.p95, commitP95: phase.commitMs.p95,
            tileRenders: phase.tileRenders, requests: phase.protocol.requests,
            blankP95: phase.sampledMissingPercent.p95, imageErrors: phase.errors,
          })) }));
          await fsp.writeFile(path.join(temporary, 'report.json'), JSON.stringify(report, null, 2));
        } finally {
          window.destroy();
          isolated.protocol.unhandle('orbit');
        }
      }
    }
    succeeded = true;
  } finally {
    fsp.readFile = originalReadFile;
    if (succeeded) app.quit();
  }
}
