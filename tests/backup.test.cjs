// Native modules must use the same Node ABI as the desktop application.
if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process");
  const result = spawnSync(require("electron"), ["--test", __filename], {
    stdio: "inherit", windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { fork } = require("node:child_process");
const Database = require("better-sqlite3");
const AdmZip = require("adm-zip");
const { BackupService } = require("../services/backup/backup-service");
const { registerBackupHandlers } = require("../services/backup/backup-ipc");
const { MANUAL_PERSON_TABLE } = require("../services/facial-recognition/facial-recognition-schema");

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fixture(t, mode = "DELETE", options = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-backup-test-"));
  const dbPath = path.join(directory, "orbit-index.db");
  const configPath = path.join(directory, "config.json");
  const tempRoot = path.join(directory, "temporary");
  await fs.mkdir(tempRoot);
  await fs.writeFile(configPath, JSON.stringify({ username: "Backup test", theme: "glacier" }));
  const db = new Database(dbPath, { timeout: 0 });
  db.pragma(`journal_mode = ${mode}`);
  db.pragma("wal_autocheckpoint = 0"); // Fixture only; production policy is unchanged.
  db.exec(`
    CREATE TABLE files (id INTEGER PRIMARY KEY, media_id INTEGER UNIQUE, payload BLOB);
    CREATE TABLE tags (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE memories (id INTEGER PRIMARY KEY, title TEXT);
    CREATE TABLE ${MANUAL_PERSON_TABLE} (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE commits (id INTEGER PRIMARY KEY);
    CREATE TABLE revision (value INTEGER);
    INSERT INTO revision VALUES (0);
    INSERT INTO tags VALUES (7, 'User tag');
    INSERT INTO memories VALUES (8, 'User memory');
    INSERT INTO ${MANUAL_PERSON_TABLE} VALUES (9, 'Manual person');
  `);
  if (mode === "WAL") db.pragma("wal_checkpoint(TRUNCATE)");
  const add = db.prepare("INSERT INTO files VALUES (?, ?, randomblob(8192))");
  db.transaction(() => { for (let id = 1; id <= 256; id++) add.run(id, id + 1000); })();
  const service = new BackupService({ dbPath, configPath, tempRoot, ...options });
  const connections = [db];
  t.after(async () => {
    await service.stop();
    for (const connection of connections) if (connection.open) connection.close();
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("orbit-backup-test-"));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const assertClean = async () => {
    assert.deepEqual(await fs.readdir(tempRoot), []);
    assert.ok(!(await fs.readdir(directory)).some((name) => name.startsWith(".orbit-backup-")));
  };
  const restore = async (archivePath) => {
    const zip = new AdmZip(archivePath);
    assert.deepEqual(zip.getEntries().map((entry) => entry.entryName).sort(),
      ["config.json", "orbit-index.db"]);
    assert.equal(JSON.parse(zip.readAsText("config.json")).username, "Backup test");
    const restoredPath = path.join(directory, `restored-${connections.length}.db`);
    await fs.writeFile(restoredPath, zip.readFile("orbit-index.db"));
    const restored = new Database(restoredPath, { readonly: true, fileMustExist: true });
    connections.push(restored);
    assert.equal(restored.pragma("integrity_check", { simple: true }), "ok");
    assert.equal(restored.pragma("journal_mode", { simple: true }), "delete");
    return restored;
  };
  return { directory, dbPath, configPath, tempRoot, db, service, assertClean, restore };
}

test("the Electron-loaded SQLite runtime includes the WAL-reset fix", (t) => {
  const db = new Database(":memory:");
  try {
    const runtime = db.prepare("SELECT sqlite_version() AS version, sqlite_source_id() AS sourceId").get();
    const [major, minor, patch] = runtime.version.split(".").map(Number);
    assert.ok(major > 3 || (major === 3 && (minor > 51 || (minor === 51 && patch >= 3))),
      `SQLite ${runtime.version} must include the WAL-reset fix`);
    assert.match(runtime.sourceId, /^\d{4}-\d{2}-\d{2} .* [a-f0-9]{64}$/);
    t.diagnostic(JSON.stringify({ driver: require("better-sqlite3/package.json").version,
      electron: process.versions.electron, ...runtime }));
  } finally { db.close(); }
});

for (const mode of ["DELETE", "WAL"]) {
  test(`${mode}: preview includes logical pages and the archive restores independently`, async (t) => {
    const f = await fixture(t, mode);
    const sourceSize = (await fs.stat(f.dbPath)).size;
    const expectedSize = f.db.pragma("page_count", { simple: true }) *
      f.db.pragma("page_size", { simple: true });
    const preview = await f.service.preview();
    assert.equal(preview.dbSize, expectedSize);
    assert.equal(preview.totalSize, expectedSize + (await fs.stat(f.configPath)).size);
    if (mode === "WAL") assert.ok(preview.dbSize > sourceSize, "must include WAL-only pages");
    const destination = path.join(f.directory, "backup é with spaces.zip");
    await fs.writeFile(destination, "Previous backup");
    assert.deepEqual(await f.service.create(destination), { filePath: destination });
    const restored = await f.restore(destination);
    assert.equal(restored.prepare("SELECT COUNT(*) AS n FROM files").get().n, 256);
    assert.deepEqual(restored.prepare("SELECT id, media_id FROM files WHERE id = 1").get(),
      { id: 1, media_id: 1001 });
    assert.equal(restored.prepare("SELECT name FROM tags WHERE id = 7").get().name, "User tag");
    assert.equal(restored.prepare("SELECT title FROM memories WHERE id = 8").get().title, "User memory");
    assert.equal(restored.prepare(`SELECT name FROM ${MANUAL_PERSON_TABLE} WHERE id = 9`).get().name, "Manual person");
    assert.equal(f.db.pragma("journal_mode", { simple: true }), mode.toLowerCase());
    await f.assertClean();
  });

  test(`${mode}: concurrent writes produce a consistent snapshot while the event loop runs`, async (t) => {
    const f = await fixture(t, mode);
    const commit = f.db.transaction(() => {
      f.db.prepare("INSERT INTO commits DEFAULT VALUES").run();
      f.db.prepare("UPDATE revision SET value = value + 1").run();
    });
    let writes = 0;
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 2);
    const writing = (async () => {
      for (let index = 0; index < 100; index++) {
        try { commit(); writes++; }
        catch (error) { if (error.code !== "SQLITE_BUSY") throw error; }
        await wait(2);
      }
    })();
    const destination = path.join(f.directory, "concurrent.zip");
    try { await f.service.create(destination); }
    finally { clearInterval(timer); await writing; }
    assert.ok(writes > 0);
    assert.ok(ticks > 0, "real worker work must leave the parent event loop running");
    const restored = await f.restore(destination);
    const revision = restored.prepare("SELECT value FROM revision").get().value;
    assert.equal(revision, restored.prepare("SELECT COUNT(*) AS n FROM commits").get().n);
    assert.ok(revision <= writes);
    await f.assertClean();
  });
}

test("a fresh profile can back up config without creating a source database", async (t) => {
  const f = await fixture(t);
  f.db.close();
  await fs.rm(f.dbPath);
  const preview = await f.service.preview();
  assert.equal(preview.dbSize, 0);
  const destination = path.join(f.directory, "config-only.zip");
  await f.service.create(destination);
  assert.deepEqual(new AdmZip(destination).getEntries().map((entry) => entry.entryName), ["config.json"]);
  await assert.rejects(fs.stat(f.dbPath), { code: "ENOENT" });
  await f.assertClean();
});

test("missing optional config is excluded; corrupt databases fail without replacing an old backup", async (t) => {
  const f = await fixture(t);
  await fs.rm(f.configPath);
  assert.equal((await f.service.preview()).configSize, 0);
  const destination = path.join(f.directory, "existing.zip");
  await f.service.create(destination);
  assert.deepEqual(new AdmZip(destination).getEntries().map((entry) => entry.entryName), ["orbit-index.db"]);
  const previous = await fs.readFile(destination);
  f.db.close();
  await fs.writeFile(f.dbPath, "This is not a SQLite database");
  await assert.rejects(f.service.create(destination), /not a database/);
  assert.deepEqual(await fs.readFile(destination), previous);
  await f.assertClean();
});

test("destination and source errors remove snapshots and never replace library/config files", async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.service.create(path.join(f.directory, "missing", "backup.zip")), /ENOENT/);
  for (const filename of [f.dbPath, f.configPath, `${f.dbPath}-wal`, `${f.dbPath}-shm`]) {
    await assert.rejects(f.service.create(filename), /application data file/);
  }
  await assert.rejects(f.service.create("relative.zip"), /absolute/);
  // An existing directory is an error, rather than a missing optional config.
  await fs.rm(f.configPath);
  await fs.mkdir(f.configPath);
  await assert.rejects(f.service.create(path.join(f.directory, "bad-config.zip")));
  await f.assertClean();
});

test("worker startup failure cleans up its temporary directory", async (t) => {
  const forkProcess = (filename, args, options) =>
    fork(path.join(os.tmpdir(), "orbit-nonexistent-backup-worker.cjs"), args, options);
  const f = await fixture(t, "DELETE", { forkProcess });
  await assert.rejects(f.service.create(path.join(f.directory, "crash.zip")), /Cannot find module/);
  await f.assertClean();
});

test("shutdown during temporary-directory creation cleans up and rejects new work", async (t) => {
  const f = await fixture(t);
  const operation = assert.rejects(f.service.create(path.join(f.directory, "stopped.zip")), /shutting down/);
  await Promise.resolve(); // Let the queued task enter asynchronous mkdtemp.
  await f.service.stop();
  await operation;
  await assert.rejects(f.service.preview(), /shutting down/);
  await f.assertClean();
});

test("simultaneous backups are serialized and a later request survives a prior failure", async (t) => {
  let active = 0;
  let maximum = 0;
  const forkProcess = (...args) => {
    const worker = fork(...args);
    maximum = Math.max(maximum, ++active);
    worker.once("close", () => { active--; });
    return worker;
  };
  const f = await fixture(t, "DELETE", { forkProcess });
  const failed = assert.rejects(f.service.create(path.join(f.directory, "missing", "failed.zip")));
  const destinations = ["first.zip", "second.zip"].map((name) => path.join(f.directory, name));
  await Promise.all([failed, ...destinations.map((destination) => f.service.create(destination))]);
  assert.equal(maximum, 1);
  for (const destination of destinations) await f.restore(destination);
  await f.assertClean();
});

test("shutdown cancels a real SQLite reader and queued backups without replacing an old archive", async (t) => {
  let online;
  const started = new Promise((resolve) => { online = resolve; });
  const forkProcess = (...args) => {
    const worker = fork(...args);
    worker.on("message", (message) => { if (message.type === "ready") online(); });
    return worker;
  };
  const f = await fixture(t, "DELETE", { forkProcess, shutdownGraceMs: 20 });
  const destination = path.join(f.directory, "retained.zip");
  await fs.writeFile(destination, "Previous backup");
  f.db.exec("BEGIN EXCLUSIVE");
  try {
    const active = assert.rejects(f.service.create(destination), /shutting down/);
    const queued = assert.rejects(f.service.create(path.join(f.directory, "queued.zip")), /shutting down/);
    await started;
    await wait(30);
    await f.service.stop();
    await Promise.all([active, queued]);
  } finally { f.db.exec("ROLLBACK"); }
  assert.equal(await fs.readFile(destination, "utf8"), "Previous backup");
  await assert.rejects(fs.stat(path.join(f.directory, "queued.zip")), { code: "ENOENT" });
  await f.assertClean();
});

for (const reason of ["shutdown", "timeout"]) {
  test(`${reason}: an unresponsive worker is terminated before snapshot cleanup`, async (t) => {
    let online;
    const started = new Promise((resolve) => { online = resolve; });
    const forkProcess = (filename, args, options) => {
      const worker = fork("-e", ["process.on('message', () => {});"], options);
      worker.once("spawn", online);
      return worker;
    };
    const f = await fixture(t, "DELETE", { forkProcess,
      timeoutMs: reason === "timeout" ? 100 : 10000, shutdownGraceMs: 20 });
    const rejected = assert.rejects(f.service.create(path.join(f.directory, "canceled.zip")),
      reason === "timeout" ? /timed out/ : /shutting down/);
    await started;
    if (reason === "shutdown") await f.service.stop();
    await rejected;
    await f.assertClean();
  });
}

test("backup IPC preserves preview/success/cancellation contracts and validates filenames", async (t) => {
  t.mock.method(console, "error", () => {});
  const handlers = new Map();
  const window = {};
  let destination = { canceled: true };
  let chosenOptions;
  let requested = 0;
  let selectedPath;
  const service = {
    preview: async () => ({ configSize: 1, dbSize: 2, totalSize: 3 }),
    create: async (filePath) => { selectedPath = filePath; return { filePath }; },
  };
  registerBackupHandlers({ handle: (name, handler) => handlers.set(name, handler) }, {
    getService: () => { requested++; return service; }, getMainWindow: () => window,
    dialog: { showSaveDialog: async (parent, options) => {
      assert.equal(parent, window); chosenOptions = options; return destination;
    } },
  });
  const preview = await handlers.get("get-backup-preview")();
  assert.deepEqual({ ...preview, defaultFilename: "date.zip" },
    { success: true, configSize: 1, dbSize: 2, totalSize: 3, defaultFilename: "date.zip" });
  assert.match(preview.defaultFilename, /^orbit-backup-\d{4}-\d{2}-\d{2}\.zip$/);
  const create = handlers.get("create-backup");
  assert.deepEqual(await create(null, "  custom  "), { success: false, canceled: true });
  assert.equal(chosenOptions.defaultPath, "custom.zip");
  assert.equal(requested, 1, "canceling the save dialog must not start a backup");
  destination = { canceled: false, filePath: path.join(os.tmpdir(), "chosen.zip") };
  assert.deepEqual(await create(null, "existing.ZIP"), { success: true, filePath: destination.filePath });
  assert.equal(chosenOptions.defaultPath, "existing.ZIP");
  assert.equal(selectedPath, destination.filePath);
  assert.deepEqual(await create(null, {}), { success: false, error: "The backup filename must be text." });
  service.create = async () => { throw new Error("Snapshot failed"); };
  assert.deepEqual(await create(null, ""), { success: false, error: "Snapshot failed" });
  assert.equal(chosenOptions.defaultPath, "orbit-backup.zip");
  service.preview = async () => { throw new Error("Preview failed"); };
  assert.deepEqual(await handlers.get("get-backup-preview")(), { success: false, error: "Preview failed" });
});
