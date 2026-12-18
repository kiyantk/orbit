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
const { BackgroundIndexingCoordinator } = require("../services/shared/background-indexing");
const { OCR_INDEX_TABLE } = require("../services/ocr/ocr-schema");
const { FACE_SCAN_TABLE, FACE_PIPELINE_VERSION, FACE_EMBEDDING_VERSION } = require("../services/facial-recognition/facial-recognition-schema");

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
    const filename = path.resolve(__dirname, `../services/${name}/${name}-service.js`);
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

test("thumbnail write batches drain all four real SQLite writers without reporting a file scan", { timeout: 5000 }, async t => {
  const f = fixture(t);
  const { ThumbnailService } = require('../services/thumbnails/thumbnail-service');
  const { ensureThumbnailSchema } = require('../services/thumbnails/thumbnail-schema');
  f.db.exec('ALTER TABLE files ADD COLUMN size INTEGER; ALTER TABLE files ADD COLUMN modified INTEGER;');
  ensureThumbnailSchema(f.db);
  const service = new ThumbnailService({ db: f.db, dataDir: path.dirname(f.db.name),
    coordinator: f.coordinator, dbWriteLimit: require('p-limit')(1), autoSchedule: false });
  t.after(() => service.stop());
  await f.start();
  for (const worker of f.workers) worker.clock.run();
  await tick();
  let entered = false;
  const writing = service.write(() => {
    entered = true;
    assert.equal(f.coordinator.active, false);
    assert.ok(f.services.every(item => item._suspended));
    assert.ok(f.services.every(item => !item.getStatus().suspended));
    f.db.exec('BEGIN IMMEDIATE');
    try {
      f.db.prepare("INSERT INTO thumbnail_settings VALUES ('test', 'written')").run();
      for (const worker of f.workers) worker.clock.run();
    } finally { f.db.exec('COMMIT'); }
  });
  await tick();
  assert.equal(entered, false);
  for (const worker of f.workers.filter(item => item.children.length)) {
    assert.equal(entered, false);
    worker.finishImage(); await tick();
  }
  await writing;
  await tick();
  assert.equal(entered, true);
  assert.ok(f.services.every(item => !item._suspended));
  assert.deepEqual(f.errors, []);
});

test("overlapping thumbnail ownership and scans retain drains, late registrations, restarts and user pauses", { timeout: 5000 }, async t => {
  const f = fixture(t);
  f.services[2].setInitialPaused(true);
  await f.start();
  const thumbGate = deferred();
  const firstScanGate = deferred();
  const secondScanGate = deferred();
  const thumb = f.coordinator.withWriterBarrier(() => thumbGate.promise);
  await tick();
  assert.equal(f.coordinator.active, false);
  assert.ok(f.services.every(item => !item.getStatus().suspended));
  const scan1 = f.coordinator.run(() => firstScanGate.promise);
  const scan2 = f.coordinator.run(() => secondScanGate.promise);
  await tick();
  const late = f.makeService('ocr');
  late.start();
  f.workers[2].crash();
  f.serviceClock.run();
  assert.ok(f.services.every(item => item.getStatus().suspended));
  firstScanGate.resolve(); await scan1;
  secondScanGate.resolve(); await scan2;
  assert.equal(f.coordinator.active, false);
  assert.ok(f.services.every(item => item._suspended));
  assert.ok(!late._worker);
  thumbGate.resolve(); await thumb; await tick();
  assert.ok(f.services.every(item => !item._suspended));
  assert.equal(f.services[2].getStatus().paused, true);
  assert.ok(late._worker);
  assert.deepEqual(f.errors, []);
});

test("failed thumbnail batches release ownership and late drain acknowledgements are awaited", { timeout: 5000 }, async t => {
  const f = fixture(t);
  const firstDrain = deferred();
  const lateDrain = deferred();
  const stub = drain => ({ suspendIndexing: () => drain.promise, resumeIndexing() {} });
  f.coordinator.register(stub(firstDrain));
  let entered = false;
  const writing = f.coordinator.withWriterBarrier(() => {
    entered = true;
    throw new Error('thumbnail write failed');
  });
  f.coordinator.register(stub(lateDrain));
  firstDrain.resolve(); await tick();
  assert.equal(entered, false);
  lateDrain.resolve();
  await assert.rejects(writing, /thumbnail write failed/);
  assert.equal(f.coordinator.active, false);
  assert.ok(f.services.every(item => !item._suspended));
  assert.deepEqual(f.errors, []);
});

function addPerson(f, { fileId = 1, axis = 0, personId: existingPersonId } = {}) {
  const embedding = new Float32Array(512);
  embedding[axis] = 1;
  const faceId = Number(f.db.prepare(`
    INSERT INTO faces (file_id, box_left, box_top, box_width, box_height, landmarks,
      detector_confidence, recognition_quality, embedding, embedding_version)
    VALUES (?, 0.1, 0.1, 0.2, 0.2, ?, 1, 1, ?, ?)
  `).run(fileId, Buffer.alloc(40), Buffer.from(embedding.buffer), FACE_EMBEDDING_VERSION).lastInsertRowid);
  const personId = existingPersonId ?? Number(f.db.prepare("INSERT INTO people (cover_face_id) VALUES (?)").run(faceId).lastInsertRowid);
  f.db.prepare("INSERT INTO face_person_assignments (face_id, person_id) VALUES (?, ?)").run(faceId, personId);
  return personId;
}

test("adds optional birthdates to existing people tables without resetting their data", async (t) => {
  const f = fixture(t);
  f.db.exec(`
    CREATE TABLE people (
      id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, cover_face_id INTEGER,
      created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0,
      hidden INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE manual_people (
      id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, avatar_face_id INTEGER,
      created_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE face_index_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO people (id, name) VALUES (7, 'Alex');
    INSERT INTO manual_people (id, name) VALUES (8, 'Alex');
  `);
  f.db.prepare("INSERT INTO face_index_metadata VALUES ('pipeline_version', ?)").run(FACE_PIPELINE_VERSION);
  await f.start();
  assert.deepEqual(f.db.prepare("SELECT id, name, birth_date FROM people").all(), [{ id: 7, name: "Alex", birth_date: null }]);
  assert.deepEqual(f.db.prepare("SELECT id, name, birth_date FROM manual_people").all(), [{ id: 8, name: "Alex", birth_date: null }]);
  assert.deepEqual(f.errors, []);
});

test("saves a person's birthdate and returns it after regrouping", async (t) => {
  const f = fixture(t);
  f.db.exec("ALTER TABLE files ADD COLUMN width INTEGER; ALTER TABLE files ADD COLUMN height INTEGER;");
  await f.start();
  const service = f.services[3];
  const personId = addPerson(f);
  await service.managePerson("edit", personId, { name: " Alex ", birthDate: "1992-02-29" });
  assert.deepEqual(f.db.prepare("SELECT name, birth_date FROM people WHERE id = ?").get(personId), { name: "Alex", birth_date: "1992-02-29" });
  assert.deepEqual(f.db.prepare("SELECT name, birth_date FROM manual_people").get(), { name: "Alex", birth_date: "1992-02-29" });
  let page = await service.listPeoplePage();
  assert.equal(page.data[0].birthDate, "1992-02-29");
  await service.recluster();
  page = await service.listPeoplePage();
  assert.equal(page.total, 1);
  assert.equal(page.data[0].name, "Alex");
  assert.equal(page.data[0].birthDate, "1992-02-29");
  assert.deepEqual(f.errors, []);
});

test("supports birthdates without names and clearing a saved birthdate", async (t) => {
  const f = fixture(t);
  await f.start();
  const service = f.services[3];
  const personId = addPerson(f);
  await service.managePerson("edit", personId, { name: "", birthDate: "2000-01-02" });
  assert.deepEqual(f.db.prepare("SELECT name, birth_date FROM people WHERE id = ?").get(personId), { name: null, birth_date: "2000-01-02" });
  await service.managePerson("rename", personId, "Jamie");
  assert.equal(f.db.prepare("SELECT birth_date FROM people WHERE id = ?").get(personId).birth_date, "2000-01-02");
  await service.managePerson("edit", personId, { name: "Jamie", birthDate: null });
  assert.equal(f.db.prepare("SELECT birth_date FROM people WHERE id = ?").get(personId).birth_date, null);
  assert.equal(f.db.prepare("SELECT birth_date FROM manual_people").get().birth_date, null);
});

test("rejects invalid birthdates without changing the saved person", async (t) => {
  const f = fixture(t);
  await f.start();
  const service = f.services[3];
  const personId = addPerson(f);
  await service.managePerson("edit", personId, { name: "Alex", birthDate: "1992-02-29" });
  for (const birthDate of ["2023-02-29", "2000-02-30", "1990-13-01", "not-a-date", "12/31/2000", "0000-01-01", "2020-2-2"]) {
    await assert.rejects(service.managePerson("edit", personId, { name: "Wrong", birthDate }), /valid birthdate/);
  }
  await assert.rejects(service.managePerson("edit", personId, { name: "x".repeat(129), birthDate: null }), /128 characters/);
  assert.deepEqual(f.db.prepare("SELECT name, birth_date FROM people WHERE id = ?").get(personId), { name: "Alex", birth_date: "1992-02-29" });
  assert.deepEqual(f.db.prepare("SELECT name, birth_date FROM manual_people").get(), { name: "Alex", birth_date: "1992-02-29" });
});

for (const targetBirthDate of ["1990-04-15", null]) {
  test(`merging preserves ${targetBirthDate ? "the destination's" : "the source's fallback"} birthdate`, async (t) => {
    const f = fixture(t);
    await f.start();
    const service = f.services[3];
    const sourceId = addPerson(f, { fileId: 1, axis: 0 });
    const targetId = addPerson(f, { fileId: 2, axis: 1 });
    await service.managePerson("edit", sourceId, { name: "Source", birthDate: "1991-05-16" });
    await service.managePerson("edit", targetId, { name: "Destination", birthDate: targetBirthDate });
    await service.decidePeopleBulk("merge", [sourceId], targetId);
    const expectedBirthDate = targetBirthDate || "1991-05-16";
    assert.equal(f.db.prepare("SELECT birth_date FROM people WHERE id = ?").get(targetId).birth_date, expectedBirthDate);
    assert.equal(f.db.prepare("SELECT birth_date FROM manual_people").get().birth_date, expectedBirthDate);
    await service.recluster();
    assert.equal(f.db.prepare("SELECT birth_date FROM people").get().birth_date, expectedBirthDate);
  });
}

test("People metadata uses the People view's minimum distinct-photo count", async (t) => {
  const f = fixture(t);
  f.db.exec("ALTER TABLE files ADD COLUMN width INTEGER; ALTER TABLE files ADD COLUMN height INTEGER;");
  await f.start();
  const service = f.services[3];
  const atMinimum = addPerson(f);
  const belowMinimum = addPerson(f);
  await service.managePerson("edit", atMinimum, { name: "Alex", birthDate: "1990-01-02" });
  await service.managePerson("edit", belowMinimum, { name: "Below", birthDate: null });
  for (let fileId = 3; fileId <= 201; fileId++) {
    f.db.prepare("INSERT INTO files (id, path, file_type) VALUES (?, ?, 'image')").run(fileId, `photo-${fileId}.jpg`);
    addPerson(f, { fileId, personId: atMinimum });
    if (fileId <= 200) addPerson(f, { fileId, personId: belowMinimum });
  }
  // Extra faces in one image must not make a person pass the photo threshold
  // or make them appear more than once in the metadata list.
  for (let i = 0; i < 3; i++) {
    addPerson(f, { personId: atMinimum });
    addPerson(f, { personId: belowMinimum });
  }
  const [metadata, peoplePage] = await Promise.all([
    service.listFilePeople({ fileId: 1, minimumPhotos: 200 }),
    service.listPeoplePage({ minimumPhotos: 200 }),
  ]);
  assert.deepEqual(metadata.data.map((person) => person.id), peoplePage.data.map((person) => person.id));
  assert.equal(metadata.total, 1);
  assert.equal(metadata.data[0].name, "Alex");
  assert.equal(metadata.data[0].birthDate, "1990-01-02");
  assert.equal(metadata.data[0].itemCount, 200);
  assert.equal((await service.listFilePeople({ fileId: 1, minimumPhotos: 201 })).total, 0);
  assert.deepEqual(f.errors, []);
});

test("People metadata includes manual media links and follows hidden-person settings", async (t) => {
  const f = fixture(t);
  await f.start();
  const service = f.services[3];
  const personId = addPerson(f, { fileId: 2 });
  const saved = await service.managePerson("edit", personId, { name: "Alex", birthDate: "1990-01-02" });
  await service.managePersonItems("add-without-faces", personId, [1]);
  // A manual link and a detected face in the same file still count as one image.
  f.db.prepare("INSERT INTO manual_person_items (manual_person_id, file_id) VALUES (?, ?)").run(saved.manualPersonId, 2);
  const metadata = await service.listFilePeople({ fileId: 1, minimumPhotos: 2 });
  assert.equal(metadata.total, 1);
  assert.equal(metadata.data[0].id, personId);
  assert.equal(metadata.data[0].itemCount, 2);
  assert.equal((await service.listFilePeople({ fileId: 1, minimumPhotos: 3 })).total, 0);
  await service.managePerson("hide", personId);
  assert.equal((await service.listFilePeople({ fileId: 1 })).total, 0);
  assert.equal((await service.listFilePeople({ fileId: 1, includeHidden: true })).total, 1);
});

test("People metadata returns every matching person for the full-list popup", async (t) => {
  const f = fixture(t);
  await f.start();
  const service = f.services[3];
  for (let index = 0; index < 12; index++) addPerson(f);
  const metadata = await service.listFilePeople({ fileId: 1 });
  assert.equal(metadata.total, 12);
  assert.equal(new Set(metadata.data.map((person) => person.id)).size, 12);
  for (const fileId of [0, -1, 999, "invalid"]) {
    assert.equal((await service.listFilePeople({ fileId })).total, 0);
  }
});
