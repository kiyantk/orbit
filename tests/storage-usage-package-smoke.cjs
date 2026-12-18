// Pass a focused app.asar fixture; optional second argument selects a packaged
// Electron executable. This avoids rebuilding the entire app for this path test.
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs/promises");
const os = require("node:os");
if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process");
  assert.ok(process.argv[2], "Pass an app.asar containing the storage modules");
  const runtime = process.argv[3] ? path.resolve(process.argv[3]) : require("electron");
  const result = spawnSync(runtime, [__filename, path.resolve(process.argv[2])], {
    encoding: "utf8", windowsHide: true, timeout: 10000,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, cwd: os.tmpdir(),
  });
  process.stdout.write(result.stdout || ""); process.stderr.write(result.stderr || "");
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}
(async () => {
  const root = path.resolve(process.argv[2]);
  const { StorageUsageService } = require(path.join(root, "services/storage/storage-usage-service.js"));
  const Database = require("node:module").createRequire(path.join(root, "package.json"))("better-sqlite3");
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-storage-package-"));
  const dbPath = path.join(directory, "library.db");
  const thumbsPath = path.join(directory, "thumbnails");
  const service = new StorageUsageService({ dbPath, thumbsPath,
    resourcesPath: path.join(directory, "absent-resources") });
  try {
    const db = new Database(dbPath);
    try { db.exec("CREATE TABLE files (id INTEGER PRIMARY KEY); INSERT INTO files VALUES (1)"); }
    finally { db.close(); }
    await fs.mkdir(thumbsPath);
    await fs.writeFile(path.join(thumbsPath, "thumb.jpg"), Buffer.alloc(19));
    const data = await service.refresh();
    assert.equal(data.thumbSize, 19);
    assert.equal(data.appStorageUsed, data.dbSize + 19);
    assert.equal(data.tables.files.rows, 1);
    assert.ok(data.tables.files.bytes > 0);
    console.log(JSON.stringify({ archiveWorker: true, changedWorkingDirectory: true, data }));
  } finally {
    await service.stop();
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("orbit-storage-package-"));
    await fs.rm(directory, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
