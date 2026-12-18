// Focused check of the built renderer and production IPC with a disposable
// profile. Windows remain hidden; no installed library is opened.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const assert = require("node:assert/strict");
const Module = require("node:module");
const testMaintenance = process.argv.includes("--maintenance");

if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process");
  const root = path.resolve(process.argv[2] || ".");
  const screenshots = process.argv[3] && process.argv[3] !== "--maintenance" ? path.resolve(process.argv[3]) : "";
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-storage-ui-"));
  try {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = spawnSync(require("electron"), [__filename, root, temporary, screenshots,
      ...(testMaintenance ? ["--maintenance"] : [])], {
      env, stdio: "inherit", windowsHide: true, timeout: 35000,
    });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally {
    assert.equal(path.dirname(temporary), path.resolve(os.tmpdir()));
    assert.ok(path.basename(temporary).startsWith("orbit-storage-ui-"));
    fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
} else {
  const electron = require("electron");
  const { app, BrowserWindow, ipcMain } = electron;
  const root = path.resolve(process.argv[2]);
  const temporary = path.resolve(process.argv[3]);
  const screenshots = process.argv[4];
  const resources = path.join(temporary, "resources");
  const savedResources = path.join(temporary, "resources-saved");
  let manualCalls = 0;
  const errors = [];
  let verifyShutdown;
  app.disableHardwareAcceleration();
  process.on("unhandledRejection", error => { errors.push(error.message); console.error("Smoke startup rejection:", error); });
  app.setPath("userData", temporary);
  app.getAppPath = () => root;
  if (root.endsWith(".asar")) Object.defineProperty(process, "resourcesPath", { value: path.dirname(root) });
  Object.defineProperty(app, "isPackaged", { value: true });
  const watchdog = setTimeout(() => { console.error("Storage UI smoke timed out"); app.exit(1); }, 30000);
  const waitFor = async (check, label) => {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`Timed out: ${label}`);
  };

  async function run() {
    let loopbackPort;
    await new Promise((resolve, reject) => {
      const server = require("node:net").createServer();
      server.once("error", reject);
      server.listen(0, () => { loopbackPort = server.address().port; server.close(resolve); });
    });
    fs.mkdirSync(path.join(temporary, "data/thumbnails"), { recursive: true });
    fs.mkdirSync(resources);
    fs.writeFileSync(path.join(resources, "fixture.bin"), Buffer.alloc(31));
    fs.writeFileSync(path.join(temporary, "data/thumbnails/fixture.bin"), Buffer.alloc(17));
    fs.writeFileSync(path.join(temporary, "data/config.json"), JSON.stringify({
      theme: "cosmic", welcomePopupSeen: true, indexedFolders: [],
    }));
    class HiddenWindow extends BrowserWindow {
      constructor(options) {
        super({ ...options, show: false,
          webPreferences: { ...options.webPreferences, backgroundThrottling: false } });
        this.webContents.on("preload-error", (_event, _file, error) => errors.push(error.message));
        this.webContents.on("console-message", (_event, _level, message) => {
          if (/Uncaught|Unhandled|Cannot find module|Unable to load/i.test(message)) errors.push(message);
        });
      }
      show() {}
      maximize() {} // Native maximize can reveal a window even with show:false.
    }
    Object.defineProperty(HiddenWindow, "name", { value: "BrowserWindow" });
    const originalLoad = Module._load;
    const originalHandle = ipcMain.handle;
    ipcMain.handle = function (channel, handler) {
      return originalHandle.call(this, channel, (...args) => {
        if (channel === "get-storage-usage") manualCalls++;
        return handler(...args);
      });
    };
    Module._load = function (request, parent, ...args) {
      if (request === "electron") return { ...electron, BrowserWindow: HiddenWindow };
      return originalLoad.call(this, request, parent, ...args);
    };
    const originalExtension = Module._extensions[".js"];
    const mainPath = path.join(root, "main.js");
    // Test-only exports expose admission to this trusted harness without adding
    // a production IPC channel or changing the renderer's privileges.
    Module._extensions[".js"] = (module, filename) => {
      if (filename !== mainPath) return originalExtension(module, filename);
      // A disposable profile can run beside an installed Orbit instance. Its
      // empty-library UI checks use IPC, so give its file server a private port.
      const source = fs.readFileSync(filename, "utf8")
        .replace("const serverPort = 54055;", `const serverPort = ${loopbackPort};`);
      const exports = testMaintenance
        ? "\nmodule.exports = { databaseMaintenance, getCheckpointService, getDatabase: () => db };" : "";
      module._compile(source + exports, filename);
    };
    let controls;
    try { controls = require(mainPath); }
    finally { Module._load = originalLoad; ipcMain.handle = originalHandle; Module._extensions[".js"] = originalExtension; }
    let window;
    try { await waitFor(() => {
      window = BrowserWindow.getAllWindows().find((item) => !item.isDestroyed() && /index\.html/.test(item.webContents.getURL()));
      return window && !window.webContents.isLoading();
    }, "built renderer"); } catch (error) {
      console.error("Smoke startup state:", { databaseOpen: controls?.getDatabase?.()?.open,
        transaction: controls?.getDatabase?.()?.inTransaction,
        windows: BrowserWindow.getAllWindows().map(item => ({ url: item.webContents.getURL(), loading: item.webContents.isLoading() })) });
      throw error;
    }
    window.setSize(1400, 1000);
    assert.equal(BrowserWindow.getAllWindows().filter((item) => item.isVisible()).length, 0);
    const evaluate = (script) => window.webContents.executeJavaScript(script);
    const ipc = (channel) => evaluate(`window.electron.ipcRenderer.invoke(${JSON.stringify(channel)})`);
    await waitFor(() => evaluate('Boolean(document.querySelector(".side-bar"))'), "React shell");
    const primed = await ipc("get-storage-usage");
    assert.ok(primed.dbSize > 0);
    const inspect = new (require("better-sqlite3"))(path.join(temporary, "data/orbit-index.db"), { readonly: true, fileMustExist: true });
    try { assert.equal(inspect.pragma("journal_mode", { simple: true }), "wal", "W3 must verify WAL before renderer startup"); }
    finally { inspect.close(); }
    await evaluate('[...document.querySelectorAll(".side-bar-btn")].find(button => button.textContent.trim() === "Settings").click()');
    await waitFor(() => evaluate('Boolean(document.querySelector(".settings-view"))'), "Settings");
    await evaluate('[...document.querySelectorAll(".settings-list-item")].find(item => item.textContent.trim() === "Storage").click()');
    await waitFor(() => evaluate('Boolean(document.querySelector(".storage-legend") && document.querySelector("time"))'), "cached storage chart");
    assert.equal(manualCalls, 1, "opening Settings must read cache without collecting again");
    await evaluate(`window.__storageSmoke = { ticks: 0, last: performance.now(), maxGapMs: 0 };
      window.__storageTimer = setInterval(() => { const s = window.__storageSmoke; const now = performance.now();
        s.maxGapMs = Math.max(s.maxGapMs, now - s.last); s.last = now; s.ticks++; }, 10);
      document.querySelector('[aria-label="Refresh storage usage"]').click();`);
    await waitFor(() => evaluate('document.querySelector(".storage-usage-refresh").disabled'), "refresh progress");
    assert.equal(await evaluate('[...document.querySelectorAll(".settings-content button")].filter(button => !button.classList.contains("storage-usage-refresh")).every(button => !button.disabled)'), true);
    await waitFor(() => evaluate('!document.querySelector(".storage-usage-refresh").disabled'), "refresh completion");
    const heartbeat = await evaluate('clearInterval(window.__storageTimer); window.__storageSmoke');
    assert.ok(heartbeat.ticks > 0);
    assert.equal(manualCalls, 2);
    const beforeFailure = await evaluate('({chart: document.querySelector(".storage-legend").textContent, updatedAt: document.querySelector("time").dateTime})');
    assert.equal(path.dirname(resources), temporary);
    assert.equal(path.dirname(savedResources), temporary);
    fs.renameSync(resources, savedResources);
    fs.writeFileSync(resources, "not a directory");
    await evaluate('document.querySelector(".storage-usage-refresh").click()');
    await waitFor(() => evaluate('Boolean(document.querySelector(".storage-usage-error")) && !document.querySelector(".storage-usage-refresh").disabled'), "inline failure");
    assert.deepEqual(await evaluate('({chart: document.querySelector(".storage-legend").textContent, updatedAt: document.querySelector("time").dateTime})'), beforeFailure);
    const themes = [];
    for (const theme of ["cosmic", "midnight", "glacier"]) {
      const styles = await evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(theme)};
        document.querySelector('.storage-usage-refresh').focus();
        ({ statusColor: getComputedStyle(document.querySelector('.storage-usage-status')).color,
          errorColor: getComputedStyle(document.querySelector('.storage-usage-error')).color,
          focused: document.activeElement.getAttribute('aria-label') === 'Refresh storage usage' });`);
      assert.equal(styles.focused, true);
      assert.notEqual(styles.statusColor, styles.errorColor);
      themes.push({ theme, ...styles });
      if (screenshots) {
        await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
        fs.mkdirSync(screenshots, { recursive: true });
        fs.writeFileSync(path.join(screenshots, `${theme}.png`), (await window.webContents.capturePage()).toPNG());
      }
    }
    fs.unlinkSync(resources);
    fs.renameSync(savedResources, resources);
    await evaluate('document.querySelector(".storage-usage-refresh").click()');
    await waitFor(() => evaluate('!document.querySelector(".storage-usage-error") && !document.querySelector(".storage-usage-refresh").disabled'), "retry recovery");
    assert.deepEqual(errors, []);
    assert.equal(BrowserWindow.getAllWindows().filter((item) => item.isVisible()).length, 0);
    let maintenance;
    if (testMaintenance) {
      const gate = controls.databaseMaintenance;
      const db = controls.getDatabase();
      const owner = controls.getCheckpointService();
      await owner.start();
      assert.equal(owner.ready, true);
      assert.equal(db.pragma("wal_autocheckpoint", { simple: true }), 0);
      let release;
      const hold = new Promise(resolve => { release = resolve; });
      const gap = gate.withGap(() => hold);
      await waitFor(() => gate.workersClosed, "main admission gap");
      let saved = false;
      const tag = evaluate("window.electron.ipcRenderer.invoke('tags:save', {name:'Synthetic W2 tag', description:'', color:'#123456', media_ids:[]})")
        .then(result => { saved = true; return result; });
      const status = ipc("location:get-status");
      await ipc("get-settings");
      assert.equal(saved, false, "Tag writes must queue while settings remain usable");
      release(); await gap;
      assert.equal((await tag).success, true);
      assert.equal((await status).total, 0);
      assert.equal(db.prepare("SELECT name FROM tags WHERE name = ?").get("Synthetic W2 tag").name, "Synthetic W2 tag");
      const reset = await owner.request({ forceGap: true });
      assert.equal(reset.busy, 0);
      maintenance = { queuedTagSave: true, progressReader: true, reset: true, gapMs: gate.lastGap.durationMs };
      verifyShutdown = () => {
        assert.equal(db.open, false);
        assert.equal(owner.worker, null);
        assert.equal(owner.last.walSize, 0);
        console.log(JSON.stringify({ mainShutdown: true, primaryClosed: true, checkpointClosed: true, finalWalBytes: 0 }));
      };
    }
    console.log(JSON.stringify({ builtRenderer: true, visibleWindows: BrowserWindow.getAllWindows().filter((item) => item.isVisible()).length,
      defaultJournalMode: "wal", cachedMount: true, manualCalls, retainedAfterFailure: true, retry: true, heartbeat, themes, maintenance }));
  }
  app.whenReady().then(run).then(() => finish(0), (error) => { console.error(error); finish(1); });
  function finish(code) {
    clearTimeout(watchdog);
    app.once("will-quit", () => {
      try { if (!code) verifyShutdown?.(); }
      catch (error) { console.error(error); code = 1; }
      app.exit(code);
    });
    for (const window of BrowserWindow.getAllWindows()) window.destroy();
    setTimeout(() => app.exit(code), 3000).unref();
    app.quit();
  }
}
