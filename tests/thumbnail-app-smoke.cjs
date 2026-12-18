// Boots the production main process and built renderer with an isolated user
// directory. Windows stay hidden; no installed library/config is accessed.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const Module = require('node:module');

if (!process.versions.electron) {
  const { spawnSync } = require('node:child_process');
  const archive = path.resolve(process.argv[2] || '.');
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-thumbnail-app-'));
  try {
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
    const result = spawnSync(require('electron'), [__filename, archive, temporary,
      ...(process.argv.includes('--mosaic') ? ['--mosaic'] : [])], {
      env, stdio: 'inherit', windowsHide: true, timeout: 90_000,
    });
    process.stdout.write(result.stdout || ''); process.stderr.write(result.stderr || '');
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally {
    assert.equal(path.dirname(temporary), path.resolve(os.tmpdir()));
    assert.ok(path.basename(temporary).startsWith('orbit-thumbnail-app-'));
    fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
} else {
  const electron = require('electron');
  const { app, BrowserWindow } = electron;
  const archive = path.resolve(process.argv[2]);
  const temporary = path.resolve(process.argv[3]);
  const source = path.join(temporary, 'source é');
  const requirePacked = Module.createRequire(path.join(archive, 'package.json'));
  const sharp = requirePacked('sharp');
  app.disableHardwareAcceleration();
  app.setPath('userData', temporary);
  app.getAppPath = () => archive;
  Object.defineProperty(app, 'isPackaged', { value: true });
  const errors = [];
  const watchdog = setTimeout(() => { console.error('Application smoke deadline exceeded'); app.exit(1); }, 75_000);

  async function waitFor(check, description, timeout = 20_000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await check()) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error(`Timed out: ${description}`);
  }

  async function run() {
    // Avoid colliding with an already-running user's local media server.
    await new Promise((resolve, reject) => {
      const server = require('node:net').createServer();
      server.once('error', reject);
      server.listen(54055, '127.0.0.1', () => server.close(resolve));
    });
    fs.mkdirSync(source, { recursive: true });
    fs.mkdirSync(path.join(temporary, 'data'), { recursive: true });
    fs.writeFileSync(path.join(temporary, 'data/config.json'), JSON.stringify({
      theme: 'cosmic', welcomePopupSeen: true, indexedFolders: [source], explorerDateScroll: false,
    }));
    await sharp({ create: { width: 300, height: 200, channels: 3, background: 'red' } })
      .jpeg().toFile(path.join(source, 'sample.jpg'));
    fs.copyFileSync(path.join(__dirname, 'fixtures/thumbnails/orientation-5.heic'), path.join(source, 'portrait.HEIF'));
    const originalLoad = Module._load;
    class HiddenWindow extends BrowserWindow {
      constructor(options) {
        super({ ...options, show: false, ...(process.argv.includes('--mosaic') ? {
          webPreferences: { ...options.webPreferences, offscreen: true, backgroundThrottling: false },
        } : {}) });
        this.webContents.openDevTools = () => {};
        this.webContents.on('preload-error', (_event, _file, error) => console.error('Preload:', error));
        this.webContents.on('console-message', (_event, _level, message) => {
          if (/Uncaught|Unhandled|database is locked|SQLITE_BUSY|Cannot find module|Unable to load/i.test(message)) {
            errors.push(message); console.error('Renderer:', message);
          }
        });
      }
      show() {}
    }
    // Electron's getAllWindows filters by constructor.name.
    Object.defineProperty(HiddenWindow, 'name', { value: 'BrowserWindow' });
    Module._load = function(request, parent, ...args) {
      if (request === 'electron') return { ...electron, BrowserWindow: HiddenWindow };
      return originalLoad.call(this, request, parent, ...args);
    };
    try { requirePacked(path.join(archive, 'main.js')); }
    finally { Module._load = originalLoad; }
    let window;
    await waitFor(() => {
      window = BrowserWindow.getAllWindows().find(item => !item.isDestroyed() && /index\.html/.test(item.webContents.getURL()));
      return window && !window.webContents.isLoading();
    }, 'production renderer load');
    const evaluate = script => window.webContents.executeJavaScript(script);
    const ipc = (channel, value) => evaluate(`window.electron.ipcRenderer.invoke(${JSON.stringify(channel)}, ${JSON.stringify(value)})`);
    try { await waitFor(() => evaluate('Boolean(window.electron && document.querySelector(".side-bar"))'), 'React application'); }
    catch (error) {
      console.error(await evaluate('JSON.stringify({electron:!!window.electron, text:document.body.innerText.slice(0,1000), scripts:[...document.scripts].map(script=>script.src)})'));
      throw error;
    }
    await ipc('thumbnail-pause');
    const indexed = await ipc('index-files', [source]);
    assert.equal(indexed.success, true, indexed.error);
    assert.equal(await ipc('get-indexed-files-count'), 2);
    assert.equal((await ipc('thumbnail-status')).done, 0, 'scan completed with thumbnails paused');
    const loaded = new Promise(resolve => window.webContents.once('did-finish-load', resolve));
    window.webContents.reload(); await loaded;
    await waitFor(() => evaluate('document.querySelectorAll(".thumb-no-image").length === 2'), 'pending thumbnails');
    await ipc('thumbnail-resume');
    await waitFor(async () => (await ipc('thumbnail-status')).done === 2, 'automatic JPEG and HEIF generation');
    await waitFor(() => evaluate('document.querySelectorAll(".thumb-img").length === 2 && [...document.querySelectorAll(".thumb-img")].every(img => img.naturalWidth > 0)'), 'live Chromium thumbnail images');
    assert.equal(await evaluate('[...document.querySelectorAll(".thumb-img")].every(img => img.src.includes("?v="))'), true);

    if (process.argv.includes('--mosaic')) {
      const selector = '#explorer-grid-outer > div[style*="scroll-position"]';
      for (const mode of ['mobile', 'wide', 'full']) {
        const theme = { mobile: 'cosmic', wide: 'midnight', full: 'glacier' }[mode];
        await ipc('save-settings', { ...await ipc('get-settings'), mosaicLayout: mode, theme });
        const reloaded = new Promise(resolve => window.webContents.once('did-finish-load', resolve));
        window.webContents.reload(); await reloaded;
        await waitFor(() => evaluate('Boolean(document.querySelector(".explorer-view"))'), 'Explorer after settings reload');
        await evaluate(`(() => { for (let step = 0; step < 9; step++) window.dispatchEvent(
          new WheelEvent('wheel', { ctrlKey: true, deltaY: 1, cancelable: true })); })()`);
        await waitFor(() => evaluate(`(() => { const mosaic = document.querySelector(${JSON.stringify(selector)});
          return mosaic && mosaic.querySelectorAll('img').length === 2 &&
            [...mosaic.querySelectorAll('img')].every(image => image.complete && image.naturalWidth > 0 &&
              Math.max(image.naturalWidth, image.naturalHeight) === 64 && image.src.includes('?v=')); })()`), `${mode} mosaic images`);
        const geometry = await evaluate(`(() => {
          const mosaic = document.querySelector(${JSON.stringify(selector)});
          return { width: document.querySelector('.explorer-view').offsetWidth - 10,
            maxWidth: parseFloat(mosaic.firstChild.firstChild.style.maxWidth),
            overflow: mosaic.scrollWidth > mosaic.clientWidth };
        })()`);
        const expected = mode === 'mobile' ? Math.min(geometry.width, 400) : mode === 'wide'
          ? geometry.width < 1300 ? geometry.width * 0.9 : 1200 : geometry.width;
        assert.ok(Math.abs(geometry.maxWidth - expected) < 0.1, `${mode} persisted width`);
        assert.equal(await evaluate('document.documentElement.dataset.theme'), theme, `${theme} theme applied`);
        assert.equal(geometry.overflow, false, `${mode} fits the real Explorer viewport`);
        await evaluate(`document.querySelector(${JSON.stringify(selector)}).querySelector('img').parentElement.click()`);
        await waitFor(() => evaluate('Boolean(document.querySelector(".preview-panel-content img"))'), 'mosaic click selects preview');
      }
      window.unmaximize();
      window.setSize(1100, 800);
      const resizedWidth = window.getContentSize()[0];
      await waitFor(() => evaluate(`(() => {
        const mosaic = document.querySelector(${JSON.stringify(selector)});
        return window.innerWidth === ${resizedWidth} && mosaic && Math.abs(parseFloat(mosaic.firstChild.firstChild.style.maxWidth) -
          (document.querySelector('.explorer-view').offsetWidth - 10)) < 0.1 &&
          mosaic.scrollWidth <= mosaic.clientWidth;
      })()`), 'Full mosaic follows native window resizing');
      const beforeRepair = await evaluate(`document.querySelector(${JSON.stringify(selector)}).querySelector('img').src`);
      const id = Number(new URL(beforeRepair).pathname.match(/(\d+)_thumb/)[1]);
      const overviewFile = path.join(temporary, 'data', 'thumbnails', `${id}_thumb_64.jpg`);
      assert.equal(fs.existsSync(overviewFile), true);
      fs.unlinkSync(overviewFile);
      assert.equal((await ipc('fix-thumbnails')).success, true);
      await waitFor(() => evaluate(`(() => {
        const image = [...document.querySelectorAll(${JSON.stringify(selector + ' img')})]
          .find(image => image.src.includes('/${id}_thumb_64.jpg'));
        return image && image.complete && image.naturalWidth > 0 &&
          Math.max(image.naturalWidth, image.naturalHeight) === 64 && image.src !== ${JSON.stringify(beforeRepair)};
      })()`), 'live overview-only repair changes the displayed revision');
      assert.equal(fs.existsSync(overviewFile), true);
    }

    await evaluate('[...document.querySelectorAll(".side-bar-btn")].find(button => button.textContent.includes("Settings")).click()');
    await waitFor(() => evaluate('Boolean(document.querySelector(".settings-view"))'), 'Settings');
    await evaluate('[...document.querySelectorAll("*")].find(node => !node.children.length && node.textContent === "Media").click()');
    await waitFor(() => evaluate('Boolean(document.querySelector("section[aria-label=Thumbnails]"))'), 'Thumbnails panel');
    assert.equal(await evaluate('document.querySelector("section[aria-label=Thumbnails]").textContent.includes("2 / 2 images")'), true);
    assert.notEqual(await evaluate('getComputedStyle(document.querySelector("section[aria-label=Thumbnails] .smart-search-status-bar-fill")).backgroundColor'),
      'rgba(0, 0, 0, 0)', 'progress indicator is visible');
    await evaluate('[...document.querySelectorAll("section[aria-label=Thumbnails] button")].find(button => button.textContent === "Pause").click()');
    await waitFor(async () => (await ipc('thumbnail-status')).paused, 'persistent UI pause');
    await evaluate('[...document.querySelectorAll("section[aria-label=Thumbnails] button")].find(button => button.textContent === "Resume").click()');
    await waitFor(async () => !(await ipc('thumbnail-status')).paused, 'UI resume');

    fs.renameSync(source, source + '-offline');
    assert.equal((await ipc('check-folders', [source]))[source], false);
    const cached = await evaluate(`new Promise(resolve => { const image = new Image();
      image.onload = () => resolve(image.naturalWidth > 0); image.onerror = () => resolve(false);
      image.src = 'orbit://thumbs/1_thumb.jpg?v=offline'; })`);
    assert.equal(cached, true, 'cached thumbnail remains usable with disconnected source');
    fs.renameSync(source + '-offline', source);
    assert.equal((await ipc('check-folders', [source]))[source], true);
    assert.equal((await ipc('fix-thumbnails')).success, true);
    assert.equal((await ipc('cleanup-thumbnails')).removed, 0);
    assert.equal((await ipc('remove-folder-data', source)).success, true);
    assert.equal(await ipc('get-indexed-files-count'), 0);
    assert.equal((await ipc('thumbnail-status')).total, 0);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ application: 'production-main-and-renderer', visibleWindows: 0,
      indexed: 2, liveImages: 2, settings: 'passed', pauseResume: 'passed',
      disconnectedCache: 'passed', repairCleanupRemoval: 'passed',
      mosaicLayoutsAndLiveRepair: process.argv.includes('--mosaic') ? 'passed' : 'not-requested', unexpectedErrors: errors.length }));
  }

  app.whenReady().then(run).then(() => finish(0), error => { console.error(error); finish(1); });
  function finish(code) {
    clearTimeout(watchdog); process.exitCode = code;
    app.once('will-quit', () => app.exit(code));
    for (const window of BrowserWindow.getAllWindows()) window.destroy();
    setTimeout(() => app.exit(code), 5000).unref();
    app.quit();
  }
}
