// Pass a fresh win-unpacked directory, or a focused app.asar and executable.
// No installed profile is opened; every database here is synthetic.
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs/promises");
const os = require("node:os");
if (!process.versions.electron) {
  assert.ok(process.argv[2], "Pass win-unpacked, or fixture app.asar and packaged Electron executable");
  const root = process.argv[3] ? path.resolve(process.argv[2]) : path.resolve(process.argv[2], "resources/app.asar");
  const runtime = process.argv[3] ? path.resolve(process.argv[3]) : path.resolve(process.argv[2], "Orbit.exe");
  const result = require("node:child_process").spawnSync(runtime,
    [__filename, root], { encoding: "utf8", windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, cwd: os.tmpdir(), timeout: 10000 });
  process.stdout.write(result.stdout || ""); process.stderr.write(result.stderr || "");
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}
(async () => {
  const root = path.resolve(process.argv[2]);
  for (const filename of ["main.js", "services/database/worker-database.js", "services/database/database-policy.js", "services/database/database-checkpoint-service.js"]) {
    assert.equal(await fs.readFile(path.join(root, filename), "utf8"),
      await fs.readFile(path.join(__dirname, "..", filename), "utf8"), `Package must contain current ${filename}`);
  }
  const { DatabaseMaintenance } = require(path.join(root, "services/database/database-maintenance"));
  const { DatabaseCheckpointService } = require(path.join(root, "services/database/database-checkpoint-service"));
  const { BackgroundIndexingCoordinator } = require(path.join(root, "services/shared/background-indexing"));
  const { ProgressSnapshotService } = require(path.join(root, "services/progress/progress-snapshot-service"));
  const { StorageUsageService } = require(path.join(root, "services/storage/storage-usage-service"));
  const Database = require("node:module").createRequire(path.join(root, "package.json"))("better-sqlite3");
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-wal-package-"));
  const dbPath = path.join(directory, "library.db");
  const maintenance = new DatabaseMaintenance();
  const db = maintenance.registerConnection(new Database(dbPath));
  const service = new DatabaseCheckpointService({ dbPath, maintenance });
  new BackgroundIndexingCoordinator({ maintenance }).register(service, { maintenanceOwner: true });
  const progress = new ProgressSnapshotService({ dbPath, maintenance });
  const storage = new StorageUsageService({ dbPath, maintenance,
    thumbsPath: path.join(directory, "thumbnails"), resourcesPath: path.join(directory, "resources") });
  let worker, exited;
  try {
    db.pragma("journal_mode = WAL");
    db.exec("CREATE TABLE files(id INTEGER PRIMARY KEY, rev INTEGER, file_type TEXT); INSERT INTO files VALUES (1, 0, 'image'); CREATE TABLE embeddings(file_id INTEGER)");
    await service.start();
    const options = maintenance.workerOptions();
    worker = new (require("node:worker_threads").Worker)(path.join(__dirname, "fixtures/database-wal-peer.cjs"), {
      workerData: { ...options.workerData, moduleRoot: root, dbPath, hold: new SharedArrayBuffer(4) },
    });
    exited = require("node:events").once(worker, "exit");
    maintenance.trackWorker(worker, options.slot);
    await require("node:events").once(worker, "message");
    const policy = require("node:events").once(worker, "message");
    worker.postMessage({ id: 1, type: "policy" });
    assert.deepEqual((await policy)[0].result, { auto: 0, synchronous: 2 });
    db.prepare("UPDATE files SET rev = 1").run();
    const reset = await service.request({ forceGap: true });
    assert.equal(reset.busy, 0);
    assert.equal((await progress.read("embedding")).total, 1);
    const usage = await storage.refresh();
    assert.equal(usage.dbSize, usage.dbFileSize + usage.walSize + usage.shmSize);
    assert.equal(usage.appStorageUsed, usage.dbSize);
    for (const filename of ["services/database/database-policy.js", "services/database/database-write-observer.js", "services/embedding/embedding-worker.js",
      "services/location/location-worker.js", "services/ocr/ocr-worker.js", "services/facial-recognition/facial-recognition-worker.js"]) await fs.access(path.join(root, filename));
    worker.postMessage({ type: "stop" }); await exited;
    await service.stop({ finalCheckpoint: true });
    assert.equal(service.last.walSize, 0);
    assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
    console.log(JSON.stringify({ archiveCheckpointProcess: true, archiveWorkerThread: true,
      archiveProgressProcess: true, changedWorkingDirectory: true, finalWalBytes: service.last.walSize,
      sqlite: db.prepare("SELECT sqlite_version() AS version").get().version }));
  } finally {
    await service.stop(); await progress.stop(); await storage.stop();
    if (worker && worker.threadId !== -1) { worker.postMessage({ type: "stop" }); await exited; }
    if (db.open) db.close();
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("orbit-wal-package-"));
    await fs.rm(directory, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
