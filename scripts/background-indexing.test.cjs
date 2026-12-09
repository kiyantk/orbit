// Use Electron's Node runtime to match the installed better-sqlite3 ABI.
if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process");
  const result = spawnSync(require("electron"), ["--test", __filename], {
    stdio: "inherit",
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const { createRequire } = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");
const Database = require("better-sqlite3");
const { BackgroundIndexingCoordinator } = require("../background-indexing");
const { OCR_INDEX_TABLE } = require("../ocr-schema");
const { FACE_SCAN_TABLE } = require("../facial-recognition-schema");

const tick = () => new Promise((resolve) => setImmediate(resolve));
const deferred = () => {
  let resolve;
  const promise = new Promise((finish) => { resolve = finish; });
  return { promise, resolve };
};

function clock() {
  let nextId = 1;
  const timers = new Map();
  return {
    setTimeout(callback) { const id = nextId++; timers.set(id, callback); return id; },
    clearTimeout(id) { timers.delete(id); },
    run() {
      const callbacks = [...timers.values()];
      timers.clear();
      for (const callback of callbacks) callback();
    },
  };
}

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-indexing-test-"));
  const dbPath = path.join(directory, "index.db");
  const db = new Database(dbPath, { timeout: 0 });
  const databases = [db];
  db.exec(`CREATE TABLE files (
    id INTEGER PRIMARY KEY, path TEXT, file_type TEXT, latitude REAL, longitude REAL
  )`);
  const addFile = (id) => {
    const filePath = path.join(directory, `${id}.jpg`);
    fs.writeFileSync(filePath, "");
    db.prepare("INSERT INTO files VALUES (?, ?, 'image', 52, 4)").run(id, filePath);
  };
  addFile(1);
  addFile(2);
  const coordinator = new BackgroundIndexingCoordinator();
  const workers = [];
  const serviceClock = clock();
  const errors = [];
  const silentConsole = { log() {}, info() {}, warn() {}, error: (...args) => errors.push(args) };

  // Run the real services, worker scripts, and SQL. Replace only thread
  // transport, timers, geocoding data, and expensive inference child processes.
  class Worker extends EventEmitter {
    constructor(filename) {
      super();
      this.filename = filename;
      this.clock = clock();
      this.children = [];
      this.databases = [];
      this.port = new EventEmitter();
      this.port.postMessage = (message) => this.emit("message", message);
      const workerDatabases = this.databases;
      const requireWorker = createRequire(filename);
      const context = {
        require: (name) => {
          if (name === "worker_threads") return { parentPort: this.port };
          if (name === "better-sqlite3") return function openDatabase(file) {
            const connection = new Database(file, { timeout: 0 });
            databases.push(connection);
            workerDatabases.push(connection);
            return connection;
          };
          if (name === "./geocoder") return { OfflineGeocoder: class {
            reverseGeocodeOne() { return { id: 1, country: "NL", localName: "Amsterdam" }; }
            close() {}
          } };
          if (name === "child_process") return { fork: () => {
            const child = new EventEmitter();
            child.messages = [];
            child.send = (message) => child.messages.push(message);
            this.children.push(child);
            return child;
          } };
          return requireWorker(name);
        },
        __dirname: path.dirname(filename), Buffer, console: silentConsole,
        setTimeout: this.clock.setTimeout, clearTimeout: this.clock.clearTimeout,
      };
      vm.runInNewContext(fs.readFileSync(filename, "utf8"), context, { filename });
      workers.push(this);
    }
    postMessage(message) {
      queueMicrotask(() => { if (!this.closed) this.port.emit("message", message); });
    }
    finishImage() {
      const child = this.children[0];
      const request = child?.messages.at(-1);
      if (!request || !["embed", "ocr", "detect"].includes(request.type)) return;
      child.emit("message", {
        type: request.type === "embed" ? "embedResult" : "result",
        fileId: request.fileId, embedding: [1, 0], boxes: [], faces: [],
      });
    }
    crash() {
      this.closed = true;
      for (const connection of this.databases) connection.close();
      this.emit("exit", 1);
    }
  }

  const makeService = (name) => {
    const filename = path.resolve(__dirname, `../${name}-service.js`);
    const requireService = createRequire(filename);
    const serviceModule = { exports: {} };
    vm.runInNewContext(fs.readFileSync(filename, "utf8"), {
      module: serviceModule, __dirname: path.dirname(filename), console: silentConsole,
      setTimeout: serviceClock.setTimeout, clearTimeout: serviceClock.clearTimeout,
      require: (name) => name === "worker_threads" ? { Worker } : requireService(name),
    }, { filename });
    const Service = serviceModule.exports;
    const service = name === "embedding"
      ? new Service(db, directory, () => null, directory)
      : name === "location"
        ? new Service(db, directory, directory, () => null)
        : new Service(db, () => null, directory);
    coordinator.register(service);
    return service;
  };
  const services = ["embedding", "location", "ocr", "facial-recognition"].map(makeService);
  const start = async () => {
    for (const service of services) service.start();
    await tick();
    for (const worker of workers) {
      for (const child of worker.children) child.emit("message", { type: "ready" });
    }
  };
  t.after(() => {
    for (const connection of databases.reverse()) if (connection.open) connection.close();
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("orbit-indexing-test-"));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { db, addFile, coordinator, workers, services, makeService, start, serviceClock, errors };
}

test("waits for all four background writers, blocks new jobs, then resumes", { timeout: 5000 }, async (t) => {
  const f = fixture(t);
  await f.start();
  for (const worker of f.workers) worker.clock.run();
  await tick();
  let entered = false;
  const run = f.coordinator.run(() => {
    entered = true;
    assert.ok(f.services.every((service) => service.getStatus().suspended));
    // Keep an actual SQLite writer lock while background timers fire. Any
    // background write would fail with SQLITE_BUSY (worker timeout is zero).
    f.db.exec("BEGIN IMMEDIATE");
    try {
      f.addFile(3);
      for (const worker of f.workers) worker.clock.run();
    } finally {
      f.db.exec("COMMIT");
    }
  });
  await tick();
  assert.equal(entered, false);
  for (const worker of f.workers.filter((worker) => worker.children.length)) {
    assert.equal(entered, false, "file indexing must wait for every in-flight image");
    worker.finishImage();
    await tick();
  }
  await run;
  await tick();
  assert.equal(entered, true);
  assert.ok(f.services.every((service) => !service.getStatus().suspended));
  for (const worker of f.workers) worker.clock.run();
  for (const worker of f.workers) worker.finishImage();
  await tick();
  for (const table of ["embeddings", OCR_INDEX_TABLE, FACE_SCAN_TABLE]) {
    assert.equal(f.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count, 2);
  }
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM locations").get().count, 3);
  assert.deepEqual(f.errors, []);
});

test("preserves user pauses and accepts pause changes during file indexing", { timeout: 5000 }, async (t) => {
  const f = fixture(t);
  const [embedding, , ocr] = f.services;
  ocr.setInitialPaused(true);
  await f.start();
  const gate = deferred();
  const run = f.coordinator.run(() => gate.promise);
  await tick();
  assert.equal(ocr.getStatus().paused, true);
  embedding.pause();
  ocr.resume();
  await tick();
  for (const worker of f.workers) worker.clock.run();
  assert.ok(f.workers.every((worker) => worker.children.every((child) =>
    child.messages.every((message) => message.type === "init"),
  )));
  gate.resolve();
  await run;
  await tick();
  for (const worker of f.workers) worker.clock.run();
  assert.equal(embedding.getStatus().paused, true);
  assert.equal(ocr.getStatus().paused, false);
  assert.ok(f.workers[0].children[0].messages.every((message) => message.type === "init"));
  assert.equal(f.workers[2].children[0].messages.at(-1).type, "ocr");
  assert.deepEqual(f.errors, []);
});

test("defers workers requested during indexing and leaves unused models unloaded", { timeout: 5000 }, async (t) => {
  const f = fixture(t);
  const gate = deferred();
  const run = f.coordinator.run(() => gate.promise);
  await tick();
  const lateService = f.makeService("ocr");
  lateService.setInitialPaused(true);
  lateService.start(); // An on-demand search request while indexing files.
  assert.equal(f.workers.length, 0);
  gate.resolve();
  await run;
  await tick();
  assert.equal(f.workers.length, 1);
  assert.equal(lateService.getStatus().paused, true);
  assert.ok(f.services.every((service) => !service._worker));
  assert.deepEqual(f.errors, []);
});

test("releases every temporary pause when file indexing fails", { timeout: 5000 }, async (t) => {
  const f = fixture(t);
  f.services[2].setInitialPaused(true);
  await f.start();
  await assert.rejects(f.coordinator.run(() => {
    throw new Error("scan failed");
  }), /scan failed/);
  await tick();
  assert.equal(f.coordinator.active, false);
  assert.ok(f.services.every((service) => !service.getStatus().suspended));
  assert.equal(f.services[2].getStatus().paused, true);
  assert.equal(f.services[0].getStatus().paused, false);
  assert.deepEqual(f.errors, []);
});

test("keeps background work suspended until overlapping scans both finish", { timeout: 5000 }, async (t) => {
  const f = fixture(t);
  await f.start();
  const first = deferred();
  const second = deferred();
  const firstRun = f.coordinator.run(() => first.promise);
  const secondRun = f.coordinator.run(() => second.promise);
  await tick();
  first.resolve();
  await firstRun;
  assert.equal(f.coordinator.active, true);
  assert.ok(f.services.every((service) => service.getStatus().suspended));
  second.resolve();
  await secondRun;
  assert.equal(f.coordinator.active, false);
  assert.ok(f.services.every((service) => !service.getStatus().suspended));
  assert.deepEqual(f.errors, []);
});

test("worker exits release the wait and restarts stay deferred until the scan finishes", { timeout: 5000 }, async (t) => {
  const f = fixture(t);
  await f.start();
  for (const worker of f.workers) worker.clock.run();
  await tick();
  const gate = deferred();
  let entered = false;
  const run = f.coordinator.run(() => { entered = true; return gate.promise; });
  await tick();
  f.workers[2].crash();
  f.workers[0].finishImage();
  f.workers[3].finishImage();
  await tick();
  assert.equal(entered, true);
  f.serviceClock.run();
  assert.equal(f.workers.length, 4);
  gate.resolve();
  await run;
  await tick();
  assert.equal(f.workers.length, 5);
  assert.ok(f.services[2]._worker);
  assert.deepEqual(f.errors, []);
});
