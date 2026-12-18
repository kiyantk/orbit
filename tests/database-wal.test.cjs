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
const { test } = require("node:test");
const { once, EventEmitter } = require("node:events");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { Worker } = require("node:worker_threads");
const Database = require("better-sqlite3");
const { DatabaseMaintenance } = require("../services/database/database-maintenance");
const { DatabaseCheckpointService } = require("../services/database/database-checkpoint-service");
const { BackgroundIndexer, BackgroundIndexingCoordinator } = require("../services/shared/background-indexing");
const { StorageUsageService } = require("../services/storage/storage-usage-service");
const { BackupService } = require("../services/backup/backup-service");
const { ProgressSnapshotService } = require("../services/progress/progress-snapshot-service");
const { verifySqliteRuntime, inspectLibraryStorage, openWalLibrary } = require("../services/database/database-policy");
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
async function until(check) {
  const deadline = Date.now() + 3000;
  while (!check()) { if (Date.now() > deadline) throw new Error("Condition timed out"); await wait(5); }
}

async function fixture(t, options = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-wal-test-"));
  const dbPath = path.join(directory, "library.db");
  const maintenance = new DatabaseMaintenance({ drainTimeoutMs: 1000 });
  const db = maintenance.registerConnection(new Database(dbPath, { timeout: 0 }));
  db.pragma(`journal_mode = ${options.mode || "WAL"}`); // Only disposable test data.
  db.exec(`CREATE TABLE files (id INTEGER PRIMARY KEY, media_id INTEGER, path TEXT, file_type TEXT,
    latitude REAL, longitude REAL, rev INTEGER DEFAULT 0, payload BLOB);
    CREATE TABLE embeddings (file_id INTEGER, embedding BLOB);`);
  db.transaction(() => {
    const insert = db.prepare("INSERT INTO files(id, media_id, path, file_type, payload) VALUES (?, ?, ?, 'image', zeroblob(4096))");
    for (let id = 1; id <= 256; id++) insert.run(id, id + 1000, `/synthetic/${id}.jpg`);
  })();
  const service = new DatabaseCheckpointService({ dbPath, maintenance, restartDelayMs: 20, ...options });
  const coordinator = new BackgroundIndexingCoordinator({ maintenance });
  coordinator.register(service, { maintenanceOwner: true });
  const peers = [];
  const extras = [];
  const children = [];
  t.after(async () => {
    await service.stop();
    for (const peer of peers) {
      Atomics.store(peer.hold, 0, 1); Atomics.notify(peer.hold, 0);
      if (peer.worker.threadId !== -1) { peer.worker.postMessage({ type: "stop" }); await peer.exited; }
    }
    for (const child of children) await child.stop();
    for (const extra of extras) if (extra.open) extra.close();
    if (db.open) db.close();
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("orbit-wal-test-"));
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const peer = async () => {
    const options = maintenance.workerOptions();
    const hold = new Int32Array(new SharedArrayBuffer(4));
    const worker = new Worker(path.join(__dirname, "fixtures/database-wal-peer.cjs"), {
      workerData: { ...options.workerData, hold: hold.buffer, dbPath },
    });
    maintenance.trackWorker(worker, options.slot);
    let id = 0;
    const requests = new Map();
    const ready = deferred();
    worker.on("message", message => {
      if (message.type === "ready") ready.resolve();
      const request = requests.get(message.id);
      if (request) {
        requests.delete(message.id);
        if (message.error) request.reject(new Error(message.error)); else request.resolve(message.result);
      }
    });
    const result = { worker, slot: options.slot, hold, ready: ready.promise,
      exited: once(worker, "exit"),
      ask(type) {
        return new Promise((resolve, reject) => {
          requests.set(++id, { resolve, reject }); worker.postMessage({ id, type });
        });
      } };
    peers.push(result);
    return result;
  };
  const write = (count = 32) => db.transaction(() => {
    const update = db.prepare("UPDATE files SET rev = rev + 1, payload = randomblob(4096) WHERE id = ?");
    for (let id = 1; id <= count; id++) update.run(id);
  })();
  return { directory, dbPath, db, maintenance, service, peer, extras, children, write };
}

test("W2 refuses to activate or convert a DELETE database", async t => {
  const f = await fixture(t, { mode: "DELETE" });
  await assert.rejects(f.service.start(), /existing WAL/);
  assert.equal(f.db.pragma("journal_mode", { simple: true }), "delete");
  assert.equal(f.maintenance.managedCheckpoints, false);
  assert.equal(f.db.pragma("wal_autocheckpoint", { simple: true }), 1000);
});

test("real passive partial progress, external pin, bounded reset failure and WAL reuse", async t => {
  const f = await fixture(t);
  await f.service.start();
  await f.service.request({ forceGap: true, truncate: true });
  const external = new Database(f.dbPath, { readonly: true, timeout: 0 });
  f.extras.push(external);
  external.exec("BEGIN"); external.prepare("SELECT sum(rev) FROM files").get();
  f.write();
  const partial = await f.service.request();
  assert.equal(partial.busy, 0);
  assert.ok(partial.log > partial.checkpointed);
  assert.ok(partial.walSize > 0 && partial.shmSize > 0);
  const started = Date.now();
  await assert.rejects(f.service.request({ forceGap: true }), /outside the maintenance gap/);
  assert.ok(Date.now() - started < 1000);
  assert.equal(f.maintenance.closed, false);
  assert.equal(f.db.pragma("wal_autocheckpoint", { simple: true }), 1000);
  external.exec("COMMIT");
  const reset = await f.service.request({ forceGap: true });
  assert.equal(reset.busy, 0);
  assert.equal(reset.log, reset.checkpointed);
  assert.ok(reset.walSize > 0, "RESTART permits allocation reuse");
  f.write(1);
  const reused = await f.service.request();
  assert.ok(reused.log < partial.log);
  const truncated = await f.service.request({ forceGap: true, truncate: true });
  assert.equal(truncated.walSize, 0);
  assert.equal(f.db.pragma("integrity_check", { simple: true }), "ok");
});

test("owned held transaction drains; direct writes queue while the main loop keeps ticking", async t => {
  const f = await fixture(t);
  await f.service.start();
  await f.service.request({ forceGap: true, truncate: true });
  const peer = await f.peer(); await peer.ready;
  const held = once(peer.worker, "message");
  const transaction = peer.ask("hold");
  assert.equal((await held)[0].type, "held");
  assert.equal(Atomics.load(peer.slot, 1), 1);
  f.write();
  let ticks = 0, maxGap = 0, last = performance.now();
  const heartbeat = setInterval(() => {
    const now = performance.now(); maxGap = Math.max(maxGap, now - last); last = now; ticks++;
  }, 2);
  const refresh = f.service.request({ forceGap: true });
  await until(() => f.maintenance.workersClosed);
  let saved = false;
  const save = f.maintenance.run(() => {
    assert.equal(f.maintenance.closed, false);
    f.db.prepare("UPDATE files SET rev = rev + 1 WHERE id = 256").run(); saved = true;
  });
  await wait(25);
  assert.equal(saved, false);
  Atomics.store(peer.hold, 0, 1); Atomics.notify(peer.hold, 0);
  await Promise.all([transaction, refresh, save]);
  clearInterval(heartbeat);
  assert.ok(saved && ticks > 3);
  assert.ok(maxGap < 150, `Main-loop gap: ${maxGap}`);
  t.diagnostic(JSON.stringify({ rows: 256, payloadBytes: 256 * 4096,
    maintenanceGapMs: f.maintenance.lastGap.durationMs, heartbeatMaxMs: maxGap }));
});

test("sustained readers, several connections, late startup and checkpoint policy recovery", async t => {
  const f = await fixture(t);
  await f.service.start();
  const peers = await Promise.all([f.peer(), f.peer(), f.peer()]);
  await Promise.all(peers.map(peer => peer.ready));
  await Promise.all(peers.map(peer => peer.ask("reads")));
  assert.deepEqual(await peers[0].ask("policy"), { auto: 0, synchronous: 2 });
  for (let batch = 0; batch < 3; batch++) {
    await f.maintenance.run(() => f.write(8));
    await f.service.request({ forceGap: true });
  }
  const hold = deferred();
  const gap = f.maintenance.withGap(() => hold.promise);
  await until(() => f.maintenance.workersClosed);
  const late = await f.peer();
  let ready = false; late.ready.then(() => { ready = true; });
  await wait(25); assert.equal(ready, false);
  hold.resolve(); await gap; await late.ready;
  assert.deepEqual(await late.ask("policy"), { auto: 0, synchronous: 2 });
  f.maintenance.setManagedCheckpoints(false);
  assert.deepEqual(await late.ask("policy"), { auto: 1000, synchronous: 2 });
  assert.equal(f.db.pragma("synchronous", { simple: true }), 2);
});

test("drain ordering, reentrant writes and detached children cannot deadlock the writer barrier", async () => {
  const maintenance = new DatabaseMaintenance({ drainTimeoutMs: 200 });
  const coordinator = new BackgroundIndexingCoordinator({ maintenance });
  const release = deferred();
  const service = { setIndexingActive() {}, suspendIndexing: () => release.promise, resumeIndexing() {} };
  coordinator.register(service);
  let written = false;
  const write = maintenance.run(() => coordinator.withWriterBarrier(() => maintenance.run(() => { written = true; })));
  const gap = maintenance.withGap(() => assert.ok(written));
  release.resolve(); await Promise.all([write, gap]);
  const child = deferred();
  let background;
  await maintenance.run(() => { background = maintenance.run(() => child.promise); });
  assert.equal(maintenance.active.size, 1, "A child outliving its caller stays admitted");
  const secondGap = maintenance.withGap(() => assert.equal(maintenance.active.size, 0));
  child.resolve(); await Promise.all([background, secondGap]);
});

test("drain deadline, task failure and shutdown release queued admission safely", async () => {
  const maintenance = new DatabaseMaintenance({ drainTimeoutMs: 15 });
  const release = deferred();
  const active = maintenance.run(() => release.promise);
  const gap = maintenance.withGap(() => assert.fail("An active task must drain first"));
  let queued = false;
  const write = maintenance.run(() => { queued = true; });
  await assert.rejects(gap, /drain timed out/);
  await write; assert.ok(queued && !maintenance.closed);
  release.resolve(); await active;
  await assert.rejects(maintenance.withGap(() => { throw new Error("disk I/O failure"); }), /disk I\/O/);
  assert.equal(maintenance.closed, false);
  await assert.rejects(maintenance.run(() => maintenance.withGap(() => {})), /own database permit/);
  const finish = deferred();
  const lastGap = maintenance.withGap(() => finish.promise);
  const blocked = maintenance.run(() => {});
  maintenance.stopAdmission();
  await assert.rejects(blocked, /shutting down/);
  finish.resolve(); await lastGap;
});

test("owner crash restores automatic checkpoints and supervises a replacement", async t => {
  const f = await fixture(t);
  await f.service.start();
  const previous = f.service.worker;
  previous.kill();
  await f.service.workerClosed;
  assert.equal(f.maintenance.managedCheckpoints, false);
  assert.equal(f.db.pragma("wal_autocheckpoint", { simple: true }), 1000);
  await until(() => f.service.ready && f.service.worker !== previous);
  assert.equal(f.maintenance.managedCheckpoints, true);
  await f.service.request({ forceGap: true });
  await f.service.stop({ finalCheckpoint: true });
  assert.equal(f.service.worker, null);
  assert.equal(f.service.last.walSize, 0);
});

test("storage, backup and progress readers wait outside a gap and retain their contracts", async t => {
  const f = await fixture(t);
  const storage = new StorageUsageService({ dbPath: f.dbPath,
    thumbsPath: path.join(f.directory, "absent-thumbs"), resourcesPath: path.join(f.directory, "absent-resources"),
    maintenance: f.maintenance });
  const backup = new BackupService({ dbPath: f.dbPath, configPath: path.join(f.directory, "absent-config"),
    maintenance: f.maintenance });
  const progress = new ProgressSnapshotService({ dbPath: f.dbPath, maintenance: f.maintenance });
  f.children.push(storage, backup, progress);
  const hold = deferred();
  const gap = f.maintenance.withGap(() => hold.promise);
  let completed = 0;
  const loads = [storage.refresh(), backup.preview(), progress.read("embedding")]
    .map(promise => promise.then(result => { completed++; return result; }));
  await wait(20); assert.equal(completed, 0);
  hold.resolve(); await gap;
  const [usage, preview, snapshot] = await Promise.all(loads);
  assert.equal(usage.tables.files.rows, 256);
  assert.ok(preview.dbSize > 0);
  assert.equal(snapshot.total, 256);
  assert.equal(snapshot.done, 0);
  assert.equal(f.maintenance.active.size, 0, "Reader leases last until confirmed child closure");
});

test("stop awaits the captured worker and never terminates an active native call", async () => {
  const service = new BackgroundIndexer();
  const worker = new EventEmitter();
  worker.postMessage = () => {};
  let terminated = false;
  worker.terminate = () => { terminated = true; queueMicrotask(() => worker.emit("exit", 0)); return Promise.resolve(); };
  service._worker = worker;
  service.workerOptions();
  Atomics.store(service._workerSlot, 1, 1);
  const stopping = service.stopWorker({ graceMs: 0, drainMs: 200 });
  await wait(10);
  assert.equal(terminated, false);
  service._worker = null; // Captured reference remains valid.
  Atomics.store(service._workerSlot, 1, 0);
  await stopping;
  assert.equal(terminated, true);
});

function controlledOwner() {
  let now = 0, next = 0;
  const timers = new Map();
  const children = [];
  const commands = [];
  const maintenance = new DatabaseMaintenance({ now: () => now });
  const behavior = { failure: null, hang: null, closeOnKill: true, fullGrowing: false, frames: 0 };
  const clock = {
    now: () => now,
    setTimer(callback, ms) { const id = ++next; timers.set(id, { callback, due: now + ms }); return id; },
    clearTimer(id) { timers.delete(id); },
    async advance(ms) {
      now += ms;
      for (let turn = 0; turn < 20; turn++) {
        const due = [...timers].filter(([, timer]) => timer.due <= now);
        if (!due.length) return;
        for (const [id, timer] of due) { timers.delete(id); timer.callback(); }
        await new Promise(resolve => setImmediate(resolve));
      }
      assert.fail("Unbounded timer loop");
    },
  };
  const forkProcess = () => {
    const child = new EventEmitter(); children.push(child);
    child.kill = () => { child.killed = true; if (behavior.closeOnKill) queueMicrotask(() => child.emit("close", 1)); };
    child.send = (message, callback) => {
      commands.push(message);
      queueMicrotask(() => {
        callback?.();
        if (message.type === "start") child.emit("message", { type: "ready" });
        if (message.type === "stop") child.emit("close", 0);
        if (message.type !== "checkpoint" || behavior.hang === message.mode) return;
        if (behavior.failure) {
          child.emit("message", { type: "failure", id: message.id, error: behavior.failure, code: "SQLITE_IOERR" });
          behavior.failure = null;
        } else {
          if (behavior.fullGrowing) behavior.frames += 10;
          child.emit("message", { type: "result", id: message.id, result: {
          busy: 0, log: 10, checkpointed: message.mode === "PASSIVE" ? 0 : 10,
          walSize: 1024, shmSize: 32768, durationMs: 1, mode: message.mode,
          ...(behavior.fullGrowing ? { log: behavior.frames, checkpointed: behavior.frames,
            walSize: behavior.frames * 4096 } : {}),
        } }); }
      });
    };
    return child;
  };
  const service = new DatabaseCheckpointService({ dbPath: path.resolve("synthetic-not-opened.db"), maintenance,
    ...clock, forkProcess, operationTimeoutMs: 5, growthThresholdBytes: 1 });
  return { service, maintenance, behavior, commands, clock, timers, children };
}

test("controlled cadence coalesces ticks/wakeups, escalates stalled progress and recovers from I/O errors", async () => {
  const f = controlledOwner();
  try {
    await f.service.start();
    for (let tick = 0; tick < 3; tick++) await f.clock.advance(30000);
    assert.deepEqual(f.commands.filter(command => command.type === "checkpoint").map(command => command.mode),
      ["PASSIVE", "PASSIVE", "PASSIVE", "RESTART"]);
    assert.equal(f.service.incompleteTicks, 0);
    const first = f.service.request();
    assert.equal(first, f.service.request());
    f.service.wake(); f.service.wake();
    await first;
    assert.equal(f.commands.filter(command => command.mode === "PASSIVE").length, 4);
    f.behavior.failure = "simulated disk I/O error";
    await assert.rejects(f.service.request(), /disk I\/O/);
    assert.equal(f.maintenance.managedCheckpoints, false);
    await f.service.request();
    assert.equal(f.maintenance.managedCheckpoints, true);
    const previous = f.commands.length;
    await f.service.quiesce();
    await f.clock.advance(60000);
    assert.equal(f.commands.length, previous);
    await assert.rejects(f.service.request(), /stopped/);
  } finally { await f.service.stop(); }
  assert.equal(f.timers.size, 0);
});

test("a reset deadline keeps admission closed until the checkpoint process has actually closed", async () => {
  const f = controlledOwner();
  try {
    await f.service.start();
    f.behavior.hang = "RESTART";
    f.behavior.closeOnKill = false;
    const request = f.service.request({ forceGap: true });
    const rejected = assert.rejects(request, /operation timed out/);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.maintenance.closed, true);
    await f.clock.advance(5);
    assert.equal(f.children[0].killed, true);
    assert.equal(f.maintenance.closed, true, "Sending kill is not an exit acknowledgment");
    f.children[0].emit("close", 1);
    await rejected;
    assert.equal(f.maintenance.closed, false);
    assert.equal(f.maintenance.managedCheckpoints, false);
  } finally { await f.service.stop(); }
  assert.equal(f.timers.size, 0);
});

test("full passive progress still escalates sustained WAL growth without observed reuse", async () => {
  const f = controlledOwner();
  f.behavior.fullGrowing = true;
  try {
    await f.service.start();
    for (let tick = 0; tick < 4; tick++) await f.clock.advance(30000);
    assert.equal(f.commands.filter(command => command.mode === "RESTART").length, 1);
    assert.equal(f.service.growthTicks, 0);
    assert.equal(f.service.incompleteTicks, 0);
  } finally { await f.service.stop(); }
});

test("real native-call shutdown waits for quiescence even when a concurrent gap releases", async t => {
  const f = await fixture(t);
  const peer = await f.peer(); await peer.ready;
  const held = once(peer.worker, "message");
  peer.worker.postMessage({ type: "native" });
  assert.equal((await held)[0].type, "held");
  const service = new BackgroundIndexer();
  service._worker = peer.worker;
  service._workerSlot = peer.slot;
  const gap = f.maintenance.withGap(() => {});
  const stopping = service.stopWorker({ graceMs: 0, drainMs: 500 });
  await wait(20);
  assert.equal(Atomics.load(peer.slot, 1), 1);
  assert.notEqual(peer.worker.threadId, -1);
  Atomics.store(peer.hold, 0, 1); Atomics.notify(peer.hold, 0);
  await Promise.all([gap, stopping]);
  assert.equal(peer.worker.threadId, -1);
  assert.equal(service._worker, null);
});

test("shared write queue retains each admitted job's context through a maintenance drain", async () => {
  const maintenance = new DatabaseMaintenance({ drainTimeoutMs: 200 });
  const queue = require("p-limit")(1);
  const write = task => maintenance.run(() => queue(maintenance.bind(task)));
  const hold = deferred();
  const first = write(() => hold.promise);
  let written = false;
  const second = write(() => maintenance.run(() => { written = true; }));
  const gap = maintenance.withGap(() => assert.equal(written, true));
  hold.resolve();
  await Promise.all([first, second, gap]);
  assert.equal(maintenance.active.size, 0);
});

test("an unbounded native call is reported instead of forcibly terminating its host thread", async () => {
  const service = new BackgroundIndexer();
  const worker = new EventEmitter();
  worker.postMessage = () => {};
  worker.terminate = () => assert.fail("An active native call must never be terminated");
  service._worker = worker;
  service.workerOptions();
  Atomics.store(service._workerSlot, 1, 1);
  await assert.rejects(service.stopWorker({ graceMs: 0, drainMs: 5 }), /forced termination was withheld/);
  worker.emit("exit", 0);
});

test("write-triggered wake timers drain the writer without inheriting its active permit", async () => {
  const f = controlledOwner();
  try {
    await f.service.start();
    f.service.incompleteLimit = 1;
    f.service.stalledMs = 0;
    let attempt;
    await f.maintenance.run(async () => {
      f.service.wake();
      await f.clock.advance(0);
      assert.equal(f.maintenance.closed, true);
      attempt = f.service.inFlight;
    });
    await attempt;
    assert.equal(f.service.error, null);
    assert.equal(f.commands.filter(command => command.mode === "RESTART").length, 1);
  } finally { await f.service.stop(); }
});

test("W3: runtime/storage guards reject unsafe conversion and retain rollback state", async t => {
  const sourceId = "2026-03-13 10:38:09 " + "7".repeat(64);
  const fake = version => ({ prepare: () => ({ get: () => ({ version, sourceId }) }) });
  assert.throws(() => verifySqliteRuntime(fake("3.50.4")), /requires SQLite/);
  assert.throws(() => verifySqliteRuntime(fake("3.51.2")), /requires SQLite/);
  assert.equal(verifySqliteRuntime(fake("3.51.3")).version, "3.51.3");
  const windows = { platform: "win32", realpath: () => "C:\\profile", execute: () => "3\r\n" };
  assert.equal(inspectLibraryStorage("C:/profile/index.db", windows).supported, true);
  assert.equal(inspectLibraryStorage("C:/profile/index.db", { ...windows, execute: () => "4" }).supported, false);
  assert.equal(inspectLibraryStorage("C:/profile/index.db", { ...windows, realpath: () => "\\\\server\\profile" }).supported, false);
  assert.equal(inspectLibraryStorage("/tmp/library.db", { platform: "linux", realpath: path => path,
    statfs: () => ({ type: 0x6969 }) }).supported, false);
  const f = await fixture(t, { mode: "DELETE" });
  assert.throws(() => openWalLibrary({ dbPath: f.dbPath, DatabaseClass: Database,
    inspectStorage: () => ({ supported: false, reason: "Synthetic remote drive" }) }), error => {
      assert.equal(error.startupInfo.safeFallback, true); return /remote drive/.test(error.message);
    });
  assert.equal(f.db.pragma("journal_mode", { simple: true }), "delete");
  f.db.exec("BEGIN IMMEDIATE");
  try {
    assert.throws(() => openWalLibrary({ dbPath: f.dbPath, DatabaseClass: Database,
      inspectStorage: () => ({ supported: true }) }), error => error.startupInfo?.safeFallback === true);
  } finally { f.db.exec("ROLLBACK"); }
  assert.equal(f.db.pragma("journal_mode", { simple: true }), "delete");
});

test("W3: substantial main and worker writes wake one rate-limited checkpoint", async t => {
  const f = controlledOwner();
  try {
    await f.service.start();
    f.service.noteWrites(999); await f.clock.advance(0);
    assert.equal(f.commands.filter(command => command.type === "checkpoint").length, 0);
    f.service.noteWrites(1); f.service.noteWrites(4000); await f.clock.advance(0);
    assert.equal(f.commands.filter(command => command.type === "checkpoint").length, 1);
    f.service.noteWrites(2000); await f.clock.advance(4999);
    assert.equal(f.commands.filter(command => command.type === "checkpoint").length, 1);
    await f.clock.advance(1);
    assert.equal(f.commands.filter(command => command.type === "checkpoint").length, 2);
  } finally { await f.service.stop(); }
  const real = await fixture(t, { writeThreshold: 100, writeIntervalMs: 20 });
  await real.service.start();
  const peer = await real.peer(); await peer.ready;
  await peer.ask("bulkWrite");
  await until(() => real.service.last !== null);
  assert.equal(real.service.last.mode, "PASSIVE");
  const previous = real.service.lastAttemptAt;
  real.db.prepare("UPDATE files SET rev = rev + 1").run();
  await until(() => real.service.lastAttemptAt > previous);
  assert.equal(real.db.pragma("wal_autocheckpoint", { simple: true }), 0);
});

test("W3: owner activates a local library before primary/workers and reports its actual runtime", async t => {
  const f = await fixture(t, { mode: "DELETE" });
  f.db.close();
  const owner = new DatabaseCheckpointService({ dbPath: f.dbPath, maintenance: f.maintenance,
    activateWAL: true, startupTimeoutMs: 15000 });
  f.children.push(owner);
  const info = await owner.start();
  assert.equal(info.mode, "wal");
  assert.equal(info.priorMode, "delete");
  assert.equal(info.storage.supported, true);
  assert.equal(info.runtime.version, "3.51.3");
  const primary = f.maintenance.registerConnection(new Database(f.dbPath, { fileMustExist: true }));
  f.extras.push(primary);
  assert.equal(primary.pragma("journal_mode", { simple: true }), "wal");
  assert.equal(primary.pragma("synchronous", { simple: true }), 2);
  assert.equal(primary.pragma("wal_autocheckpoint", { simple: true }), 0);
});

test("W3: crash/reopen and independent snapshot restore preserve user data and identifier links", async t => {
  const f = await fixture(t);
  f.db.close();
  const child = require("node:child_process").fork(path.join(__dirname, "fixtures/database-wal-crash.cjs"), [], {
    stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  const closed = once(child, "close");
  try {
    const committed = once(child, "message"); child.send({ dbPath: f.dbPath });
    assert.equal((await committed)[0].committed, true);
  } finally { child.kill(); await closed; }
  assert.ok((await fs.stat(`${f.dbPath}-wal`)).size > 0);
  const maintenance = new DatabaseMaintenance();
  const owner = new DatabaseCheckpointService({ dbPath: f.dbPath, maintenance,
    activateWAL: true, startupTimeoutMs: 15000 });
  f.children.push(owner);
  await owner.start();
  const reopened = maintenance.registerConnection(new Database(f.dbPath, { fileMustExist: true }));
  f.extras.push(reopened);
  const check = db => {
    assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
    assert.equal(db.prepare("SELECT rev FROM files WHERE id = 1").get().rev, 17);
    assert.deepEqual(db.prepare("SELECT name, media_ids FROM tags WHERE id = 7").get(),
      { name: "Committed tag", media_ids: "[1001]" });
    assert.equal(db.prepare("SELECT title FROM memories WHERE id = 8").get().title, "Committed memory");
    assert.equal(db.prepare("SELECT name FROM manual_people WHERE id = 9").get().name, "Manual person");
    assert.equal(db.prepare("SELECT file_id FROM manual_person_items WHERE person_id = 9").get().file_id, 1);
    assert.equal(db.prepare("SELECT media_id FROM files WHERE id = 1").get().media_id, 1001);
  };
  check(reopened);
  const backup = new BackupService({ dbPath: f.dbPath, configPath: path.join(f.directory, "absent.json"), maintenance });
  f.children.push(backup);
  const archive = path.join(f.directory, "recovery.zip"); await backup.create(archive);
  const bytes = new (require("adm-zip"))(archive).readFile("library.db");
  const restoredPath = path.join(f.directory, "restored.db"); await fs.writeFile(restoredPath, bytes);
  const restored = new Database(restoredPath, { readonly: true, fileMustExist: true });
  f.extras.push(restored);
  assert.equal(restored.pragma("journal_mode", { simple: true }), "delete");
  check(restored);
  await owner.stop({ finalCheckpoint: true });
  assert.equal(owner.last.walSize, 0);
});

test("W3: explicit rollback verifies DELETE after all other connections close", async t => {
  const f = await fixture(t);
  f.db.prepare("UPDATE files SET rev = 9 WHERE id = 1").run();
  f.db.close();
  const rollback = new DatabaseCheckpointService({ dbPath: f.dbPath, maintenance: f.maintenance,
    journalMode: "delete", startupTimeoutMs: 15000 });
  f.children.push(rollback);
  const info = await rollback.start();
  assert.equal(info.mode, "delete");
  assert.equal(rollback.worker, null, "Conversion worker closes before the primary reopens");
  assert.equal(rollback.ready, false);
  assert.equal(f.maintenance.managedCheckpoints, false);
  const primary = new Database(f.dbPath, { fileMustExist: true });
  f.extras.push(primary);
  assert.equal(primary.pragma("journal_mode", { simple: true }), "delete");
  assert.equal(primary.prepare("SELECT rev FROM files WHERE id = 1").get().rev, 9);
  assert.equal(primary.pragma("integrity_check", { simple: true }), "ok");
});

test("W3: a worker rejects unexpected journal mode without migrating the library", async t => {
  const f = await fixture(t);
  const options = f.maintenance.workerOptions();
  options.workerData.dbPath = f.dbPath;
  options.workerData.hold = new SharedArrayBuffer(4);
  options.workerData.libraryJournalMode = "delete";
  const worker = new Worker(path.join(__dirname, "fixtures/database-wal-peer.cjs"), options);
  f.maintenance.trackWorker(worker, options.slot);
  let failure;
  worker.on("error", error => { failure = error; });
  const code = await new Promise(resolve => worker.once("exit", resolve));
  assert.equal(code, 1);
  assert.match(failure.message, /journal mode changed/);
  assert.equal(f.maintenance.workers.size, 0);
  assert.equal(f.db.pragma("journal_mode", { simple: true }), "wal");
  assert.equal(f.db.pragma("integrity_check", { simple: true }), "ok");
});
