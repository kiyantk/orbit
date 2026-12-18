if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process");
  const result = spawnSync(require("electron"), ["--test", ...process.argv.slice(2), __filename], {
    stdio: "inherit", windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const syncFs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { fork } = require("node:child_process");
const { performance } = require("node:perf_hooks");
const { EventEmitter } = require("node:events");
const { test } = require("node:test");
const Database = require("better-sqlite3");
const { StorageUsageService } = require("../services/storage/storage-usage-service");
const { collectStorageUsage } = require("../services/storage/storage-usage");
const { BackgroundIndexingCoordinator } = require("../services/shared/background-indexing");
const { BackgroundIndexer } = require("../services/shared/background-indexing");
const { DatabaseMaintenance } = require("../services/database/database-maintenance");
const { DatabaseCheckpointService } = require("../services/database/database-checkpoint-service");
const { Worker } = require("node:worker_threads");
const { once } = require("node:events");
const { registerStorageUsageHandlers } = require("../services/storage/storage-usage-ipc");
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fixture(t, options = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-storage-test-"));
  const paths = { dbPath: path.join(directory, "orbit-index.db"),
    thumbsPath: path.join(directory, "thumbnails"), resourcesPath: path.join(directory, "resources") };
  await fs.mkdir(path.join(paths.thumbsPath, "nested"), { recursive: true });
  await fs.mkdir(paths.resourcesPath);
  await fs.writeFile(path.join(paths.thumbsPath, "nested", "thumb.jpg"), Buffer.alloc(17));
  await fs.writeFile(path.join(paths.resourcesPath, "model.bin"), Buffer.alloc(31));
  const db = new Database(paths.dbPath);
  db.exec(`
    CREATE TABLE files (id INTEGER PRIMARY KEY, media_id INTEGER, path TEXT);
    INSERT INTO files VALUES (1, 101, '/original-media/never-scan.jpg');
    CREATE INDEX file_paths ON files(path);
    CREATE TABLE tags (name TEXT); INSERT INTO tags VALUES ('TaggedA');
    CREATE TABLE embeddings (id INTEGER PRIMARY KEY, embedding BLOB);
    CREATE TABLE locations (file_id INTEGER); INSERT INTO locations VALUES (1);
    CREATE TABLE location_index_metadata (value TEXT); INSERT INTO location_index_metadata VALUES ('v1');
    CREATE TABLE ocr_index (text TEXT); INSERT INTO ocr_index VALUES ('Hello');
    CREATE TABLE ocr_index_metadata (value TEXT); INSERT INTO ocr_index_metadata VALUES ('v2');
    CREATE VIRTUAL TABLE ocr_index_fts USING fts5(text);
    INSERT INTO ocr_index_fts VALUES ('Searchable words');
    CREATE TABLE faces (id INTEGER); INSERT INTO faces VALUES (10);
    CREATE TABLE manual_people (name TEXT); INSERT INTO manual_people VALUES ('User assignment');
    CREATE TABLE unrelated_data (payload BLOB); INSERT INTO unrelated_data VALUES (zeroblob(8192));
  `);
  const service = new StorageUsageService({ ...paths, ...options });
  t.after(async () => {
    await service.stop();
    if (db.open) db.close();
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("orbit-storage-test-"));
    await fs.rm(directory, { recursive: true, force: true });
  });
  return { directory, paths, db, service };
}

test("real child collection preserves totals, feature groups and coalesces requests", async (t) => {
  let children = 0;
  const f = await fixture(t, { forkProcess: (...args) => { children++; return fork(...args); } });
  const pending = f.service.refresh();
  assert.equal(f.service.refresh(), pending);
  const result = await pending;
  assert.equal(children, 1);
  assert.equal(result.thumbSize, 17);
  assert.equal(result.resourcesSize, 31);
  assert.equal(result.dbSize, (await fs.stat(f.paths.dbPath)).size);
  assert.equal(result.appStorageUsed, result.dbSize + 48);
  assert.deepEqual(Object.keys(result).sort(), ["appStorageUsed", "dbFileSize", "dbSize", "resourcesSize", "shmSize", "tables", "thumbSize", "walSize"]);
  assert.equal(result.dbFileSize, result.dbSize);
  assert.equal(result.walSize + result.shmSize, 0);
  assert.deepEqual(Object.fromEntries(Object.entries(result.tables).map(([key, value]) => [key, value.rows])), {
    files: 1, memories: 0, tags: 1, locations: 1, embeddings: 0,
    text_recognition: 1, facial_recognition: 1, removed_files: 0,
  });
  const stats = f.db.prepare("SELECT name, SUM(payload) AS bytes FROM dbstat WHERE aggregate=TRUE GROUP BY name").all();
  const bytes = (matches) => stats.filter(({ name }) => matches(name)).reduce((sum, row) => sum + row.bytes, 0);
  assert.equal(result.tables.files.bytes, bytes((name) => name === "files"));
  assert.equal(result.tables.locations.bytes, bytes((name) => ["locations", "location_index_metadata"].includes(name)));
  assert.equal(result.tables.text_recognition.bytes, bytes((name) =>
    ["ocr_index", "ocr_index_metadata"].includes(name) || name.startsWith("ocr_index_fts_")));
  assert.equal(result.tables.facial_recognition.bytes, bytes((name) => ["faces", "manual_people"].includes(name)));
  assert.equal(f.db.pragma("journal_mode", { simple: true }), "delete");
});

test("absent database/directories stay absent and symlinked storage is not traversed", async (t) => {
  const f = await fixture(t);
  await fs.symlink(f.paths.resourcesPath, path.join(f.paths.thumbsPath, "linked"), "junction");
  assert.equal((await f.service.refresh()).thumbSize, 17);
  f.db.close();
  await fs.rm(f.paths.dbPath);
  // Rename owned roots rather than recursively deleting them during the test.
  await fs.rename(f.paths.thumbsPath, `${f.paths.thumbsPath}-saved`);
  await fs.rename(f.paths.resourcesPath, `${f.paths.resourcesPath}-saved`);
  const result = await f.service.refresh();
  assert.equal(result.appStorageUsed, 0);
  assert.ok(Object.values(result.tables).every(({ rows, bytes }) => rows === 0 && bytes === 0));
  await assert.rejects(fs.stat(f.paths.dbPath), { code: "ENOENT" });
});

test("W3: physical WAL/SHM bytes are counted once without forcing a checkpoint", async t => {
  const f = await fixture(t);
  f.db.pragma("journal_mode = WAL");
  f.db.pragma("wal_autocheckpoint = 0");
  f.db.prepare("INSERT INTO embeddings VALUES (1, zeroblob(1048576))").run();
  const before = (await fs.stat(`${f.paths.dbPath}-wal`)).size;
  const usage = await f.service.refresh();
  assert.equal(usage.dbFileSize, (await fs.stat(f.paths.dbPath)).size);
  assert.equal(usage.walSize, before);
  assert.equal((await fs.stat(`${f.paths.dbPath}-wal`)).size, before, "Displaying usage must not reset/truncate WAL");
  assert.equal(usage.shmSize, (await fs.stat(`${f.paths.dbPath}-shm`)).size);
  assert.equal(usage.dbSize, usage.dbFileSize + usage.walSize + usage.shmSize);
  assert.equal(usage.appStorageUsed, usage.dbSize + usage.thumbSize + usage.resourcesSize);
  f.db.pragma("wal_checkpoint(RESTART)");
  assert.equal((await f.service.refresh()).walSize, before, "Checkpointed retained allocation still occupies disk");
  f.db.pragma("wal_checkpoint(TRUNCATE)");
  const truncated = await f.service.refresh();
  assert.equal(truncated.walSize, 0);
  assert.equal(truncated.dbSize, truncated.dbFileSize + truncated.shmSize);
});

test("a disappearing file and unavailable dbstat preserve useful totals and counts", async (t) => {
  const f = await fixture(t);
  const lstat = fs.lstat.bind(fs);
  const vanished = path.join(f.paths.thumbsPath, "vanishing.jpg");
  await fs.writeFile(vanished, "removed during traversal");
  t.mock.method(fs, "lstat", async (filename) => {
    if (filename === vanished) await fs.rm(filename, { force: true });
    return lstat(filename);
  });
  function WithoutDbstat(filename, options) {
    const db = new Database(filename, options);
    return { close: () => db.close(), prepare(sql) {
      if (sql.includes("FROM dbstat")) throw new Error("no such table: dbstat");
      return db.prepare(sql);
    } };
  }
  const result = await collectStorageUsage(f.paths, { DatabaseClass: WithoutDbstat });
  assert.equal(result.data.thumbSize, 17);
  assert.equal(result.data.tables.files.rows, 1);
  assert.equal(result.data.tables.files.bytes, 0);
  assert.match(result.warnings[0], /dbstat/);
});

test("real errors retain the last snapshot and allow a subsequent refresh", async (t) => {
  const f = await fixture(t);
  const snapshot = await f.service.refresh();
  const saved = `${f.paths.thumbsPath}-saved`;
  await fs.rename(f.paths.thumbsPath, saved);
  await fs.writeFile(f.paths.thumbsPath, "not a directory");
  await assert.rejects(f.service.refresh(), /ENOTDIR/);
  assert.equal(f.service.snapshot, snapshot);
  assert.match(f.service.lastError, /ENOTDIR/);
  await fs.rm(f.paths.thumbsPath);
  await fs.rename(saved, f.paths.thumbsPath);
  assert.deepEqual(await f.service.refresh(), snapshot);
  f.db.close();
  await fs.writeFile(f.paths.dbPath, "corrupt database");
  await assert.rejects(f.service.refresh(), /not a database/);
  assert.deepEqual(f.service.snapshot, snapshot);
});

test("locked reads have bounded retries; worker failure and shutdown settle pending requests", async (t) => {
  const f = await fixture(t, { shutdownGraceMs: 20 });
  f.db.exec("BEGIN EXCLUSIVE");
  try { await assert.rejects(f.service.refresh(), { code: "SQLITE_BUSY" }); }
  finally { f.db.exec("ROLLBACK"); }
  const realFork = f.service.forkProcess;
  f.service.forkProcess = (filename, args, options) => fork("-e", ["process.exit(1)"], options);
  await assert.rejects(f.service.refresh(), /process exited/);
  f.service.forkProcess = realFork;
  await f.service.refresh();
  const pending = assert.rejects(f.service.refresh(), /shutdown/);
  await f.service.stop();
  await pending;
  await assert.rejects(f.service.refresh(), /shutting down/);
});

// Small, bounded performance check for the changed path only. This reproduces
// the old synchronous traversal/count/dbstat workload without launching Orbit.
function legacyWork(f) {
  const walk = (directory) => {
    let size = 0;
    for (const name of syncFs.readdirSync(directory)) {
      const filename = path.join(directory, name);
      const stat = syncFs.statSync(filename);
      size += stat.isDirectory() ? walk(filename) : stat.size;
    }
    return size;
  };
  walk(f.paths.thumbsPath); walk(f.paths.resourcesPath);
  for (const table of ["files", "memories", "tags", "locations", "embeddings", "ocr_index", "faces", "removed_files"]) {
    try { f.db.prepare(`SELECT COUNT(*) FROM ${table}`).get(); } catch {}
  }
  f.db.prepare("SELECT name, SUM(payload) FROM dbstat WHERE aggregate=TRUE GROUP BY name").all();
}

async function sample(work, write) {
  let previous = performance.now();
  let maxGapMs = 0;
  let ticks = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    maxGapMs = Math.max(maxGapMs, now - previous);
    previous = now;
    ticks++;
    write?.();
  }, 5);
  try { await wait(15); await work(); await wait(15); }
  finally { clearInterval(timer); }
  return { maxGapMs, ticks };
}

test("focused large-library measurements compare idle, legacy and real child reads/writes", async (t) => {
  const f = await fixture(t);
  const insert = f.db.prepare("INSERT INTO embeddings VALUES (?, zeroblob(65536))");
  f.db.transaction(() => { for (let id = 1; id <= 2048; id++) insert.run(id); })();
  f.db.prepare("INSERT INTO unrelated_data VALUES (zeroblob(33554432))").run();
  f.db.transaction(() => {
    const insertFile = f.db.prepare("INSERT INTO files VALUES (?, ?, ?)");
    for (let id = 2; id <= 2048; id++) insertFile.run(id, id + 1000, `/synthetic/${id}.jpg`);
  })();
  for (let offset = 0; offset < 512; offset += 8) await Promise.all(
    Array.from({ length: 8 }, (_, index) => fs.writeFile(
      path.join(f.paths.thumbsPath, `${offset + index}.jpg`), Buffer.alloc(128),
    )),
  );
  const idle = await sample(() => wait(50));
  const legacy = await sample(() => legacyWork(f));
  const child = await sample(() => f.service.refresh());
  const coordinator = new BackgroundIndexingCoordinator();
  const update = f.db.prepare("UPDATE tags SET name = CASE name WHEN 'TaggedA' THEN 'TaggedB' ELSE 'TaggedA' END");
  const writeMs = { direct: [], coordinated: [] };
  let writing = false;
  let writeFailure;
  const withWrites = await sample(() => f.service.refresh(), () => {
    if (writing) return;
    writing = true;
    const kind = writeMs.direct.length <= writeMs.coordinated.length ? "direct" : "coordinated";
    const before = performance.now();
    const work = () => update.run();
    try {
      const done = kind === "direct" ? work() : coordinator.run(work);
      Promise.resolve(done).then(() => { writeMs[kind].push(performance.now() - before); },
        (error) => { writeFailure = error; }).finally(() => { writing = false; });
    } catch (error) { writeFailure = error; writing = false; }
  });
  await wait(0);
  assert.ifError(writeFailure);
  assert.ok(child.ticks > 3 && withWrites.ticks > 3);
  assert.ok(writeMs.direct.length && writeMs.coordinated.length);
  const maxWriteMs = Object.fromEntries(Object.entries(writeMs).map(([key, values]) => [key, Math.max(...values)]));
  t.diagnostic(JSON.stringify({ databaseBytes: (await fs.stat(f.paths.dbPath)).size, cachedFiles: 513,
    idle, legacy, child, withWrites, maxWriteMs, collection: f.service.timings,
    rollbackContentionGate: withWrites.maxGapMs > 50 || Math.max(...Object.values(maxWriteMs)) > 50
      ? "carry measured contention to W2/W3" : "passed on this fixture; retain large-library WAL gate" }));

  const maintenance = new DatabaseMaintenance();
  const owner = new DatabaseCheckpointService({ dbPath: f.paths.dbPath, maintenance,
    activateWAL: true, startupTimeoutMs: 15000 });
  const walCoordinator = new BackgroundIndexingCoordinator({ maintenance });
  walCoordinator.register(owner, { maintenanceOwner: true });
  class SyntheticIndexer extends BackgroundIndexer {
    _spawnWorker() {
      const options = this.workerOptions();
      options.workerData.dbPath = f.paths.dbPath;
      this._worker = new Worker(path.join(__dirname, "fixtures/database-wal-load.cjs"), options);
      this.trackDatabaseWorker(this._worker);
    }
    stop() { return this.stopWorker(); }
  }
  const indexer = new SyntheticIndexer();
  walCoordinator.register(indexer);
  try {
    await owner.start();
    const primary = maintenance.registerConnection(f.db);
    maintenance.libraryJournalMode = "wal";
    f.service.maintenance = maintenance;
    await owner.request({ forceGap: true, truncate: true });
    indexer.start();
    assert.equal((await once(indexer._worker, "message"))[0].type, "ready");
    const walWrites = { direct: [], coordinated: [] };
    const browse = primary.prepare("SELECT id, media_id, path FROM files LIMIT 128");
    const saveTag = primary.prepare("UPDATE tags SET name = CASE name WHEN 'TaggedA' THEN 'TaggedB' ELSE 'TaggedA' END");
    let pending = false;
    let failure;
    const write = () => {
      if (pending) return;
      pending = true;
      const kind = walWrites.direct.length <= walWrites.coordinated.length ? "direct" : "coordinated";
      const before = performance.now();
      const work = () => { browse.all(); saveTag.run(); };
      maintenance.run(() => kind === "direct" ? work() : walCoordinator.run(work)).then(() => {
        walWrites[kind].push(performance.now() - before);
      }, error => { failure = error; }).finally(() => { pending = false; });
    };
    const walIdle = await sample(() => wait(150), write);
    while (pending) await wait(5);
    const walRefresh = await sample(async () => {
      for (let round = 0; round < 3; round++) await f.service.refresh();
    }, write);
    while (pending) await wait(5);
    assert.ifError(failure);
    assert.ok(walWrites.direct.length >= 5 && walWrites.coordinated.length >= 5);
    const maxWalWriteMs = Object.fromEntries(Object.entries(walWrites).map(([key, values]) => [key, Math.max(...values)]));
    const stats = new Promise(resolve => {
      const onStats = message => {
        if (message.type === "stats") { indexer._worker.removeListener("message", onStats); resolve(message); }
      };
      indexer._worker.on("message", onStats);
    });
    indexer._worker.postMessage({ type: "stats" });
    const load = await stats;
    assert.ok(load.batches > 0);
    await indexer.stop();
    await owner.inFlight;
    const reset = await owner.request({ forceGap: true });
    const physical = await f.service.refresh();
    saveTag.run();
    const reused = await owner.request();
    assert.ok(reused.log < reset.log, "A subsequent write reuses the reset WAL");
    assert.equal(primary.pragma("wal_autocheckpoint", { simple: true }), 0);
    assert.equal(primary.pragma("synchronous", { simple: true }), 2);
    assert.equal(primary.pragma("integrity_check", { simple: true }), "ok");
    const report = { mode: "WAL", databaseBytes: physical.dbFileSize, walBytesBeforeReset: reset.walSize,
      shmBytes: physical.shmSize, cachedFiles: 513, fileRows: 2048, embeddingRows: 2048,
      syntheticIndexBatches: load.batches, idle: walIdle, refreshing: walRefresh,
      maxWriteMs: maxWalWriteMs, writeSamples: Object.fromEntries(Object.entries(walWrites).map(([key, value]) => [key, value.length])),
      reset, reuse: reused, collection: f.service.timings, runtime: owner.startupInfo.runtime };
    t.diagnostic(JSON.stringify(report));
    if (process.env.ORBIT_STORAGE_REPORT) {
      const target = path.resolve(process.env.ORBIT_STORAGE_REPORT);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, JSON.stringify(report, null, 2));
    }
    assert.ok(walRefresh.maxGapMs < Math.max(50, walIdle.maxGapMs + 20), "Storage collection must not add a sustained main-loop stall");
    assert.ok(Math.max(...Object.values(maxWalWriteMs)) < 50, "WAL reads must not reproduce the rollback-mode write stall");
  } finally { await indexer.stop(); await owner.stop({ finalCheckpoint: true }); }
});

const flush = () => new Promise((resolve) => setImmediate(resolve));
const HOUR = 60 * 60 * 1000;
const DATA = { appStorageUsed: 10, dbSize: 4, thumbSize: 3, resourcesSize: 3,
  tables: { files: { rows: 1, bytes: 2 } } };

function controlledClock() {
  let time = 1_000_000;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => time,
    setTimer(callback, delay) {
      const id = nextId++;
      timers.set(id, { callback, due: time + delay });
      return id;
    },
    clearTimer: (id) => timers.delete(id),
    jump(ms) { time += ms; },
    get pending() { return timers.size; },
    async advance(ms) {
      const target = time + ms;
      for (;;) {
        const next = [...timers].filter(([, timer]) => timer.due <= target)
          .sort((a, b) => a[1].due - b[1].due)[0];
        if (!next) break;
        const [id, timer] = next;
        time = timer.due;
        timers.delete(id);
        timer.callback();
        await flush();
      }
      time = target;
      await flush();
    },
  };
}

function schedulerFixture(t, options = {}) {
  const clock = controlledClock();
  const children = [];
  const changes = [];
  const service = new StorageUsageService({
    dbPath: path.join(__dirname, "unused.db"), thumbsPath: __dirname, resourcesPath: __dirname,
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    onChange: (state) => changes.push(state),
    forkProcess() {
      const child = new EventEmitter();
      child.closed = false;
      child.send = (message, callback) => {
        if (message.type === "start") child.started = true;
        if (message.type === "cancel") child.canceled = true;
        callback?.();
      };
      child.close = (code) => {
        if (!child.closed) { child.closed = true; child.emit("close", code); }
      };
      child.kill = () => { child.killed = true; child.close(1); };
      child.succeed = (data = DATA, warnings = []) => {
        child.emit("message", { type: "result", success: true, result: { data, warnings, timings: {} } });
        child.close(0);
      };
      child.fail = (error) => {
        child.emit("message", { type: "result", success: false, error });
        child.close(0);
      };
      children.push(child);
      queueMicrotask(() => child.emit("message", { type: "ready" }));
      return child;
    }, ...options,
  });
  t.after(async () => {
    const stopping = service.stop();
    for (const child of children) child.close(1);
    await stopping;
    assert.equal(clock.pending, 0, "shutdown must clear schedule and task timers");
  });
  return { service, clock, children, changes };
}

test("Step 2: cache reads are immediate and startup/hourly attempts have one owner", async (t) => {
  const f = schedulerFixture(t);
  assert.deepEqual(f.service.getState(), { data: null, refreshing: false, updatedAt: null,
    lastAttemptAt: null, error: null, warnings: [], revision: 0 });
  f.service.start();
  f.service.start(); // Renderer reloads or repeated lifecycle calls cannot duplicate it.
  for (let index = 0; index < 3; index++) f.service.getState();
  assert.equal(f.clock.pending, 1);
  await f.clock.advance(29_999);
  assert.equal(f.children.length, 0);
  await f.clock.advance(1);
  assert.equal(f.children.length, 1);
  assert.equal(f.service.getState().refreshing, true);
  const pending = f.service.refresh();
  assert.equal(f.service.refresh(), pending, "manual refresh shares the automatic attempt");
  const attemptedAt = f.clock.now();
  await f.clock.advance(250);
  f.children[0].succeed();
  assert.equal(await pending, DATA);
  const state = f.service.getState();
  assert.equal(state.updatedAt, f.clock.now());
  assert.equal(state.lastAttemptAt, attemptedAt);
  assert.deepEqual(f.changes.map(({ revision, refreshing }) => [revision, refreshing]), [[1, true], [2, false]]);
  await f.clock.advance(HOUR - 1);
  assert.equal(f.children.length, 1);
  await f.clock.advance(1);
  assert.equal(f.children.length, 2);
});

test("Step 2: early manual attempts replace startup deadlines before and after start", async (t) => {
  for (const startFirst of [true, false]) {
    const f = schedulerFixture(t);
    if (startFirst) f.service.start();
    await f.clock.advance(1000);
    const pending = f.service.refresh();
    f.children[0].succeed();
    await pending;
    if (!startFirst) f.service.start();
    const due = f.service.nextDueAt;
    await f.clock.advance(30_000);
    assert.equal(f.children.length, 1, "the superseded startup timer must not collect again");
    f.service.getState();
    f.service.start();
    assert.equal(f.service.nextDueAt, due, "reads/reloads must not reset the deadline");
    await f.clock.advance(due - f.clock.now());
    assert.equal(f.children.length, 2);
  }
});

test("Step 2: hourly failure retains successful data/freshness and recovers on the next hour", async (t) => {
  const f = schedulerFixture(t);
  f.service.start();
  const first = f.service.refresh();
  f.children[0].succeed(DATA, ["estimate warning"]);
  await first;
  const updatedAt = f.service.getState().updatedAt;
  await f.clock.advance(HOUR);
  f.children[1].fail("Storage temporarily unavailable");
  await flush();
  const failed = f.service.getState();
  assert.equal(failed.data, DATA);
  assert.equal(failed.updatedAt, updatedAt);
  assert.equal(failed.lastAttemptAt, f.clock.now());
  assert.equal(failed.refreshing, false);
  assert.equal(failed.error, "Storage temporarily unavailable");
  assert.deepEqual(failed.warnings, ["estimate warning"]);
  failed.warnings.push("must not mutate cached warnings");
  assert.deepEqual(f.service.getState().warnings, ["estimate warning"]);
  await f.clock.advance(HOUR - 1);
  assert.equal(f.children.length, 2);
  await f.clock.advance(1);
  f.children[2].succeed({ ...DATA, appStorageUsed: 11, thumbSize: 4 });
  await flush();
  assert.equal(f.service.getState().data.appStorageUsed, 11);
  assert.equal(f.service.getState().error, null);
  assert.equal(f.service.getState().updatedAt, f.clock.now());
  assert.deepEqual(f.changes.map((state) => state.revision), [1, 2, 3, 4, 5, 6]);
});

test("Step 2: overdue resume coalesces catch-up and preserves future deadlines", async (t) => {
  const f = schedulerFixture(t);
  f.service.start();
  const first = f.service.refresh();
  f.children[0].succeed();
  await first;
  await f.clock.advance(1000);
  const due = f.service.nextDueAt;
  f.service.handleResume();
  assert.equal(f.service.nextDueAt, due);
  assert.equal(f.children.length, 1);
  f.clock.jump(3 * HOUR); // Simulate sleep without firing the old timer.
  f.service.handleResume();
  f.service.handleResume();
  assert.equal(f.children.length, 2);
  f.children[1].succeed();
  await flush();
  await f.clock.advance(0);
  assert.equal(f.children.length, 2, "no missed-hour catch-up burst");
  await f.clock.advance(HOUR);
  assert.equal(f.children.length, 3);
});

test("Step 2: process error/exit/deadline clear busy state and leave a later attempt possible", async (t) => {
  const f = schedulerFixture(t, { timeoutMs: 100, shutdownGraceMs: 10 });
  f.service.start();
  const first = f.service.refresh();
  f.children[0].succeed();
  await first;
  for (const mode of ["error", "exit"]) {
    const pending = assert.rejects(f.service.refresh(), /crashed|exited/);
    const child = f.children.at(-1);
    if (mode === "error") child.emit("error", new Error("Child crashed"));
    child.close(1);
    await pending;
    assert.equal(f.service.getState().refreshing, false);
    assert.equal(f.service.getState().data, DATA);
    assert.equal(f.clock.pending, 1);
  }
  const timedOut = assert.rejects(f.service.refresh(), /timed out/);
  const child = f.children.at(-1);
  await flush();
  await f.clock.advance(100);
  assert.equal(child.canceled, true);
  assert.equal(child.closed, false, "wait for confirmed closure before settling");
  await f.clock.advance(10);
  await timedOut;
  assert.equal(child.killed, true);
  assert.equal(f.service.getState().refreshing, false);
  assert.match(f.service.getState().error, /timed out/);
  assert.equal(f.service.getState().data, DATA);
  await f.clock.advance(500);
  assert.equal(f.children.length, 4);
});

test("Step 2: shutdown clears timers and ignores late successful results", async (t) => {
  const f = schedulerFixture(t);
  f.service.start();
  const first = f.service.refresh();
  f.children[0].succeed();
  await first;
  const pending = assert.rejects(f.service.refresh(), /shutdown/);
  const changes = f.changes.length;
  const stopping = f.service.stop();
  assert.equal(f.service.stop(), stopping);
  const revision = f.service.getState().revision;
  f.children[1].succeed({ ...DATA, appStorageUsed: 999 });
  await Promise.all([pending, stopping]);
  assert.equal(f.service.getState().data, DATA);
  assert.equal(f.service.getState().refreshing, false);
  assert.equal(f.service.getState().revision, revision);
  assert.equal(f.changes.length, changes);
  assert.equal(f.clock.pending, 0);
  f.service.start();
  f.service.handleResume();
  await f.clock.advance(3 * HOUR);
  assert.equal(f.children.length, 2);
  await assert.rejects(f.service.refresh(), /shutting down/);
});

test("Step 2: cached-state IPC does not collect and manual IPC keeps the legacy payload", async (t) => {
  t.mock.method(console, "error", () => {});
  const f = schedulerFixture(t);
  const handlers = new Map();
  registerStorageUsageHandlers({ handle: (name, handler) => handlers.set(name, handler) },
    { getService: () => f.service });
  const state = handlers.get("get-storage-usage-state");
  const refresh = handlers.get("get-storage-usage");
  assert.equal(state().data, null);
  assert.equal(f.children.length, 0);
  const first = refresh();
  const overlapping = refresh();
  assert.equal(f.children.length, 1);
  assert.equal(state().refreshing, true);
  f.children[0].succeed();
  assert.deepEqual(await Promise.all([first, overlapping]), [DATA, DATA]);
  const revision = state().revision;
  assert.equal(state().data, DATA);
  assert.equal(state().revision, revision);
  assert.equal(f.children.length, 1);
  const failed = refresh();
  f.children[1].fail("Read failed");
  assert.equal(await failed, null);
  assert.equal(state().data, DATA);
  assert.equal(state().error, "Read failed");
});

test("Step 2: scheduled work uses the real collector and shares manual requests", async (t) => {
  const clock = controlledClock();
  const f = await fixture(t, { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  f.service.start();
  await clock.advance(30_000);
  const pending = f.service.refresh();
  assert.equal(f.service.refresh(), pending);
  const data = await pending;
  assert.equal(data.thumbSize, 17);
  assert.equal(f.service.getState().data, data);
  assert.equal(f.service.getState().updatedAt, clock.now());
  await clock.advance(HOUR);
  const next = await f.service.refresh();
  assert.deepEqual(next, data);
  assert.equal(f.service.getState().revision, 4);
  await f.service.stop();
  assert.equal(clock.pending, 0);
});
