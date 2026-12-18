const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const Database = require('better-sqlite3');
const pLimit = require('p-limit');
const sharp = require('sharp');
sharp.cache(false);
const { BackgroundIndexingCoordinator } = require('../services/shared/background-indexing');
const { ThumbnailService } = require('../services/thumbnails/thumbnail-service');
const { ensureThumbnailSchema, ensureThumbnailJob } = require('../services/thumbnails/thumbnail-schema');
const { createThumbnailEngine } = require('../services/thumbnails/thumbnail-engine');
const vm = require('node:vm');

const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

async function fixture(t, options = {}) {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'orbit-thumbnail-service-'));
  const db = new Database(path.join(directory, 'library.db'), { timeout: 0 });
  const connections = [db];
  db.exec(`CREATE TABLE files (id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT UNIQUE,
    size INTEGER, modified INTEGER, folder_path TEXT, file_type TEXT, thumbnail_path TEXT)`);
  ensureThumbnailSchema(db);
  const engine = createThumbnailEngine({ python: { isAvailable: async () => false, close: async () => {} } });
  const requests = [];
  const pool = {
    generate(job) {
      const request = { job, ...deferred(), completed: false };
      requests.push(request);
      return request.promise;
    },
    async close() {
      for (const request of requests) if (!request.completed) {
        request.completed = true;
        request.resolve({ ok: false, code: 'worker-stopped', error: 'Stopped for restart' });
      }
    },
  };
  const coordinator = new BackgroundIndexingCoordinator();
  const dbWriteLimit = pLimit(1);
  const notifications = [];
  let time = Date.now();
  const makeService = (overrides = {}) => new ThumbnailService({ db, dataDir: directory, coordinator, dbWriteLimit,
    pool, autoSchedule: false, onReady: files => notifications.push(...files), now: () => time,
    retryDelays: [1, 2], ...options, ...overrides });
  const service = makeService();
  const services = [service];
  const add = async ({ name = `photo-${Date.now()}-${Math.random()}.jpg`, fileType = 'image', durable = true, source = true } = {}) => {
    const filename = path.join(directory, name);
    if (source) await sharp({ create: { width: 300, height: 200, channels: 3, background: 'red' } }).jpeg().toFile(filename);
    const stat = source ? fs.statSync(filename) : { size: 100, mtimeMs: Date.now() };
    let id;
    await dbWriteLimit(() => db.transaction(() => {
      id = Number(db.prepare('INSERT INTO files(path,size,modified,folder_path,file_type) VALUES (?,?,?,?,?)')
        .run(filename, stat.size, Math.floor(stat.mtimeMs / 1000), directory, fileType).lastInsertRowid);
      if (durable) ensureThumbnailJob(db, db.prepare('SELECT * FROM files WHERE id = ?').get(id));
    })());
    return id;
  };
  const complete = async (index, override) => {
    const request = requests[index];
    assert.ok(request && !request.completed, `request ${index} should be pending`);
    let result = override || await engine.generate(request.job);
    if (result.ok && !request.job.overviewOnly) {
      const stat = fs.statSync(request.job.filePath);
      result.source = { size: stat.size, mtime: stat.mtimeMs };
    }
    request.completed = true;
    request.resolve(result);
    await tick();
    return result;
  };
  const job = id => db.prepare('SELECT * FROM thumbnail_jobs WHERE file_id = ?').get(id);
  const restart = async () => {
    await services.at(-1).stop();
    const next = makeService(); services.push(next); await next.start(); return next;
  };
  t.after(async () => {
    for (const item of services) await item.stop();
    await engine.close();
    for (const connection of connections) if (connection.open) connection.close();
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('orbit-thumbnail-service-'));
    await fsp.rm(directory, { recursive: true, force: true });
  });
  await service.start();
  return { directory, db, service, coordinator, dbWriteLimit, add, complete, requests, notifications,
    job, restart, advance: ms => { time += ms; }, makeService, connections };
}

test('committed jobs decode during a scan without delaying its file transactions', async t => {
  const f = await fixture(t);
  const gate = deferred();
  let id;
  const scanning = f.coordinator.run(async () => {
    id = await f.add();
    await f.service.runOnce();
    assert.equal(f.requests.length, 1);
    assert.equal(f.job(id).state, 'processing');
    // The scan can keep inserting while the decoder is still in flight.
    await f.add({ fileType: 'document', durable: false });
    await gate.promise;
  });
  await tick();
  while (!f.requests.length) await tick();
  await f.complete(0);
  await f.service.runOnce();
  assert.equal(f.job(id).state, 'ready');
  assert.equal(f.coordinator.active, true);
  assert.equal(f.notifications.length, 1);
  gate.resolve();
  await scanning;
  assert.equal(f.service.getStatus().total, 1, 'nonmedia files are excluded');
});

test('the actual indexing batch atomically inserts jobs, skips decoding and preserves duplicate file identities', async t => {
  const f = await fixture(t);
  const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  f.db.exec('DROP TABLE files');
  f.db.exec(source.match(/CREATE TABLE IF NOT EXISTS files \([\s\S]*?\n    \)/)[0]);
  ensureThumbnailSchema(f.db);
  const indexing = source.slice(source.indexOf('async function indexFilesRecursively('));
  const insert = f.db.prepare(indexing.match(/const insertStmt = [^\n]*db.prepare\(`([\s\S]*?)`\)/)[1]);
  const batchCode = source.slice(source.indexOf('async function insertBatch('), source.indexOf('databaseIpc.handle("check-folders"'));
  const batch = vm.runInNewContext(batchCode + '\ninsertBatch', {
    db: f.db, dbWriteLimit: f.dbWriteLimit, startThumbnailService: () => f.service,
    databaseMaintenance: new (require('../services/database/database-maintenance').DatabaseMaintenance)(),
    thumbnailService: f.service, ensureThumbnailJob: (db, file) => {
      if (file.path.endsWith('rollback.jpg')) throw new Error('simulated queue insertion failure');
      ensureThumbnailJob(db, file);
    }, path, console: { error() {} },
  });
  const metadata = Object.fromEntries(f.db.prepare('PRAGMA table_info(files)').all().map(row => [row.name, null]));
  metadata.file_type = 'image';
  const row = { fullPath: path.join(f.directory, 'batch.HEIC'), fileName: 'batch.HEIC',
    stats: { size: 100, birthtimeMs: Date.now(), mtimeMs: Date.now() }, metadata };
  await batch([row], insert, f.directory);
  assert.equal(f.requests.length, 0, 'file commit never waits for a conversion');
  const token = f.job(row.id).token;
  f.db.prepare("UPDATE files SET thumbnail_path = 'preserved' WHERE id = ?").run(row.id);
  await batch([row], insert, f.directory);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM files').get().n, 1);
  assert.equal(f.job(row.id).token, token);
  assert.equal(f.db.prepare('SELECT thumbnail_path FROM files WHERE id = ?').get(row.id).thumbnail_path, 'preserved');
  await assert.rejects(batch([{ ...row, fullPath: path.join(f.directory, 'rollback.jpg') }], insert, f.directory), /queue insertion failure/);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM files').get().n, 1);
  assert.equal(f.service.getStatus().total, 1, 'a failed transaction leaves no orphan job');
});

test('zero-timeout SQLITE_BUSY retains unpublished outputs and never advances ready progress', async t => {
  const f = await fixture(t);
  const id = await f.add();
  await f.service.runOnce();
  const output = await f.complete(0);
  const blocker = new Database(f.db.name, { timeout: 0 });
  f.connections.push(blocker);
  blocker.exec('BEGIN IMMEDIATE');
  await f.service.runOnce();
  assert.match(f.service.error, /SQLITE_BUSY/);
  assert.equal(f.job(id).state, 'processing');
  assert.equal(f.service.getStatus().done, 0);
  assert.equal(f.service.results.length, 1);
  assert.ok(fs.existsSync(output.basePath));
  assert.deepEqual(f.notifications, []);
  blocker.exec('ROLLBACK');
  await f.service.runOnce();
  assert.equal(f.job(id).state, 'ready');
  assert.equal(f.service.results.length, 0);
  assert.equal(f.service.getStatus().done, 1);
  assert.ok(fs.existsSync(f.service.overviewPath(id)));
});

test('late results cannot resurrect a deleted file or replace a superseded source', async t => {
  const f = await fixture(t);
  const removed = await f.add();
  const changed = await f.add();
  await f.service.runOnce();
  await f.service.write(() => f.db.transaction(() => {
    f.db.prepare('DELETE FROM files WHERE id = ?').run(removed);
    f.db.prepare('UPDATE files SET size = size + 1 WHERE id = ?').run(changed);
  })());
  await f.complete(0);
  await f.complete(1);
  await f.service.runOnce();
  assert.equal(f.job(removed), undefined);
  assert.equal(fs.existsSync(f.service.basePath(removed)), false);
  assert.equal(fs.existsSync(f.service.basePath(changed)), false);
  assert.deepEqual(f.notifications, []);
  assert.equal(f.service.results.length, 0);
});

test('reset invalidates in-flight generations even if a file ID is reused', async t => {
  const f = await fixture(t);
  const id = await f.add();
  await f.service.runOnce();
  const oldToken = f.job(id).token;
  await f.service.reset();
  await f.complete(0);
  await f.service.runOnce();
  assert.notEqual(f.job(id).token, oldToken);
  assert.equal(fs.existsSync(f.service.basePath(id)), false);
  assert.deepEqual(f.notifications, []);
});

test('actual source changes after decoding requeue a fresh revision', async t => {
  const f = await fixture(t);
  const id = await f.add();
  await f.service.runOnce();
  await f.complete(0);
  await fsp.appendFile(f.requests[0].job.filePath, 'new revision');
  await f.service.runOnce();
  assert.equal(f.job(id).state, 'pending');
  assert.match(f.job(id).error, /changed/);
  assert.equal(f.job(id).source_size, fs.statSync(f.requests[0].job.filePath).size);
  assert.equal(fs.existsSync(f.service.basePath(id)), false);
  f.advance(1001);
  await f.service.runOnce();
  await f.complete(1);
  await f.service.runOnce();
  assert.equal(f.job(id).state, 'ready');
});

test('startup requeues interrupted decoding and persists a user pause', async t => {
  const f = await fixture(t);
  const id = await f.add();
  await f.service.runOnce();
  const token = f.job(id).token;
  await f.service.setPaused(true);
  const next = await f.restart();
  assert.equal(next.getStatus().paused, true);
  assert.equal(f.job(id).state, 'pending');
  assert.notEqual(f.job(id).token, token);
  await next.runOnce();
  assert.equal(f.requests.length, 1);
  await next.setPaused(false);
  await next.runOnce();
  await f.complete(1);
  await next.runOnce();
  assert.equal(f.job(id).state, 'ready');
});

test('interrupted publication completes from its manifest after the base rename', async t => {
  const f = await fixture(t);
  const id = await f.add();
  await f.service.runOnce();
  const output = await f.complete(0);
  f.db.prepare('UPDATE thumbnail_jobs SET publication = ? WHERE file_id = ?').run(JSON.stringify(output), id);
  fs.renameSync(output.basePath, f.service.basePath(id));
  const next = await f.restart();
  assert.equal(next.results.length, 1);
  await next.runOnce();
  assert.equal(f.job(id).state, 'ready');
  assert.equal(f.job(id).publication, null);
  assert.ok(fs.existsSync(next.overviewPath(id)));
  assert.equal(f.requests.length, 1, 'no repeat source decode');
});

test('a busy ready commit after renames retries publication without losing results', async t => {
  const f = await fixture(t);
  const id = await f.add();
  await f.service.runOnce();
  await f.complete(0);
  // A real zero-timeout competing connection takes the write lock immediately
  // after the publication manifest commits, before the final ready transaction.
  const blocker = new Database(f.db.name, { timeout: 0 });
  f.connections.push(blocker);
  const prepare = f.db.prepare.bind(f.db);
  let blocked = false;
  f.db.prepare = sql => {
    if (!blocked && sql.includes('SET state = ?, base_ready = 1')) {
      blocked = true;
      blocker.exec('BEGIN IMMEDIATE');
    }
    return prepare(sql);
  };
  await f.service.runOnce();
  assert.equal(blocked, true);
  assert.equal(f.job(id).state, 'processing');
  assert.ok(f.job(id).publication);
  assert.ok(fs.existsSync(f.service.basePath(id)));
  assert.equal(f.service.results.length, 1);
  assert.deepEqual(f.notifications, []);
  blocker.exec('ROLLBACK');
  f.db.prepare = prepare;
  await f.service.runOnce();
  assert.equal(f.job(id).state, 'ready');
});

test('unavailable sources use persisted source backoff and explicit retry restores work', async t => {
  const f = await fixture(t);
  const ids = await Promise.all([f.add({ source: false }), f.add({ source: false }), f.add({ source: false })]);
  await f.service.runOnce();
  await f.complete(0, { ok: false, code: 'source-unavailable', error: 'Drive disconnected' });
  await f.complete(1, { ok: false, code: 'source-unavailable', error: 'Drive disconnected' });
  f.advance(1001);
  await f.service.runOnce();
  // The last leased job is deferred without asking a decoder to read the drive.
  await tick(); await f.service.runOnce();
  assert.equal(f.requests.length, 2);
  assert.ok(ids.every(id => f.job(id).state === 'deferred'));
  await f.service.runOnce();
  assert.equal(f.requests.length, 2);
  assert.equal(f.service.getStatus().unavailable, 3);
  assert.equal(f.service.getStatus().total, 3);
  await f.service.retryFailed();
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM thumbnail_sources WHERE retry_at > 0').get().n, 0);
  assert.ok(ids.every(id => f.job(id).state === 'pending'));
  for (const id of ids) await sharp({ create: { width: 30, height: 20, channels: 3, background: 'blue' } })
    .jpeg().toFile(f.job(id).path);
  await f.service.runOnce();
  await f.complete(2); await f.complete(3);
  f.advance(1001); await f.service.runOnce();
  await f.complete(4); await f.service.runOnce();
  assert.ok(ids.every(id => f.job(id).state === 'ready'), 'reconnected media automatically becomes ready');
});

test('overview-only migration preserves valid base bytes while source is disconnected', async t => {
  const f = await fixture(t);
  const id = await f.add({ durable: false });
  const filename = f.db.prepare('SELECT path FROM files WHERE id = ?').get(id).path;
  const original = await fsp.readFile(filename);
  await fsp.writeFile(f.service.basePath(id), original);
  await fsp.unlink(filename);
  await f.service.runOnce();
  assert.equal(f.requests[0].job.overviewOnly, true);
  await f.complete(0);
  await f.service.runOnce();
  assert.equal(f.job(id).state, 'ready');
  assert.deepEqual(await fsp.readFile(f.service.basePath(id)), original);
  assert.ok(fs.existsSync(f.service.overviewPath(id)));
});

test('partial base success retries only the overview and failures are bounded', async t => {
  const f = await fixture(t);
  const id = await f.add();
  await f.service.runOnce();
  const request = f.requests[0];
  const result = await createPartialResult(request.job);
  await f.complete(0, result);
  await f.service.runOnce();
  assert.equal(f.job(id).base_ready, 1);
  assert.equal(f.job(id).overview_ready, 0);
  f.advance(30_001);
  await f.service.runOnce();
  assert.equal(f.requests[1].job.overviewOnly, true);
  await f.complete(1);
  await f.service.runOnce();
  assert.equal(f.job(id).state, 'ready');
  async function createPartialResult(job) {
    const engine = createThumbnailEngine();
    try { return { ...await engine.generate({ ...job, includeOverview: false }), overviewError: 'Derivative failed' }; }
    finally { await engine.close(); }
  }
});

test('unsupported formats are terminal and failed decodes stop after three attempts', async t => {
  const f = await fixture(t);
  const unsupported = await f.add({ name: 'unsupported.svg', source: false });
  const corrupt = await f.add({ name: 'corrupt.jpg', source: false });
  await f.service.runOnce();
  assert.equal(f.job(unsupported).state, 'unsupported');
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await f.service.runOnce();
    await f.complete(attempt, { ok: false, code: 'decode-failed', error: 'Corrupt pixels' });
    await f.service.runOnce();
    f.advance(600_001);
  }
  assert.equal(f.job(corrupt).state, 'failed');
  await f.service.runOnce();
  assert.equal(f.requests.length, 3);
  await f.service.retryFailed();
  assert.equal(f.job(corrupt).state, 'pending');
  assert.equal(f.job(unsupported).state, 'unsupported');
});

test('bounded backfill, leases, output retention and validated priorities keep a fair queue', async t => {
  const f = await fixture(t, { pageSize: 3, batchSize: 4 });
  const ids = [];
  for (let i = 0; i < 12; i++) ids.push(await f.add());
  assert.equal(f.service.getStatus().total, 12, 'transactional counters include every committed job');
  f.service.prioritize(['1', -1, 0, ids.at(-1), ids.at(-2), ...Array(200).fill(null)]);
  await f.service.runOnce();
  assert.equal(f.service.backfillCursor, ids[2]);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM thumbnail_jobs WHERE state = 'processing'").get().n, 4);
  const claimed = [...f.service.inflight.values(), ...f.service.leased].map(job => job.file_id);
  assert.ok(claimed.includes(ids[0]), 'background work receives part of each lease');
  assert.ok(claimed.includes(ids.at(-1)), 'priority IDs receive part of each lease');
  assert.equal(f.service.inflight.size, 2);
  assert.ok(f.service.leased.length + f.service.inflight.size + f.service.results.length <= 4);
  assert.equal(f.service.priorities.has('1'), false);
});

test('slow conversions reserve worker capacity for images beyond the oldest expensive jobs', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 10; i++) await f.add({ name: `slow-${i}.heic`, source: false });
  const image = await f.add();
  await f.service.runOnce();
  assert.equal(f.service.inflight.size, 2);
  assert.ok([...f.service.inflight.values()].some(job => job.file_id === image));
  assert.equal([...f.service.inflight.values()].filter(job => job.kind === 'heic').length, 1);
});

test('cleanup retains base, overview and active job staging while removing only orphan caches', async t => {
  const f = await fixture(t);
  const id = await f.add();
  await f.service.runOnce();
  const output = await f.complete(0);
  await fsp.writeFile(f.service.basePath(999), 'orphan');
  await fsp.writeFile(f.service.overviewPath(999), 'orphan');
  await fsp.writeFile(f.service.basePath(id), 'previous base');
  await fsp.writeFile(f.service.overviewPath(id), 'previous overview');
  const cleanup = await f.service.cleanup();
  assert.equal(cleanup.removed, 2);
  assert.ok(fs.existsSync(output.basePath));
  assert.ok(fs.existsSync(f.service.basePath(id)));
  assert.ok(fs.existsSync(f.service.overviewPath(id)));
  await f.service.runOnce();
  assert.equal(f.job(id).state, 'ready');
});

test('real persistent decoder workers publish ordinary images and HEIF during an active scan', async t => {
  const { ThumbnailWorkerPool } = require('../services/thumbnails/thumbnail-worker-pool');
  const pool = new ThumbnailWorkerPool();
  const f = await fixture(t, { pool });
  const image = await f.add();
  const heif = await f.add({ name: 'primary.HEIF' });
  const heifPath = f.db.prepare('SELECT path FROM files WHERE id = ?').get(heif).path;
  await fsp.copyFile(path.join(__dirname, 'fixtures/thumbnails/orientation-5.heic'), heifPath);
  const stat = fs.statSync(heifPath);
  f.db.prepare('UPDATE files SET size = ?, modified = ? WHERE id = ?').run(stat.size, Math.floor(stat.mtimeMs / 1000), heif);
  await f.coordinator.run(async () => {
    await f.service.runOnce();
    const deadline = Date.now() + 15_000;
    while (f.service.inflight.size && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(f.service.inflight.size, 0);
    await f.service.runOnce();
    assert.ok([image, heif].every(id => f.job(id).state === 'ready'));
    assert.ok(pool.slots.length <= 2);
  });
});

test('decoder crashes and deadlines release capacity and leave recoverable durable jobs', async t => {
  const { ThumbnailWorkerPool } = require('../services/thumbnails/thumbnail-worker-pool');
  const pool = new ThumbnailWorkerPool({ timeoutMs: 1 });
  const f = await fixture(t, { pool });
  const id = await f.add();
  await f.service.runOnce();
  const deadline = Date.now() + 5000;
  while (f.service.inflight.size && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(f.service.inflight.size, 0);
  await f.service.runOnce();
  assert.equal(f.job(id).state, 'pending');
  assert.match(f.job(id).error, /worker exited/i);
  assert.equal(pool.slots.length, 0);
  assert.equal(f.notifications.length, 0);
});

test('visible readiness snapshots accept bounded file IDs and recover already-published thumbnails', async t => {
  const f = await fixture(t);
  const id = await f.add();
  await f.service.runOnce(); await f.complete(0); await f.service.runOnce();
  assert.deepEqual(f.service.getReadiness([id, id, '1', 0, -1, null, 'C:/arbitrary.jpg']), [{
    id, thumbnail_path: f.service.basePath(id), revision: f.job(id).token, overviewReady: true,
  }]);
  assert.deepEqual(f.service.getReadiness({ path: 'C:/arbitrary.jpg' }), []);
  const handlers = new Map();
  const mainSource = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const registration = mainSource.match(/databaseIpc\.handle\("thumbnail-readiness",[\s\S]*?\n\}\)\);/)[0];
  vm.runInNewContext(registration, {
    databaseIpc: { handle: (name, handler) => handlers.set(name, handler) },
    startThumbnailService: () => ({ getReadiness: ids => f.service.getReadiness(ids) }),
  });
  const response = handlers.get('thumbnail-readiness')(null, [id]);
  assert.equal(response.success, true);
  assert.deepEqual(response.files, f.service.getReadiness([id]));
  const original = f.db.prepare('SELECT size, modified, path FROM files WHERE id = ?').get(id);
  for (const column of ['size', 'modified', 'path']) {
    f.db.prepare(`UPDATE files SET ${column} = ? WHERE id = ?`).run(column === 'path' ? 'other.jpg' : original[column] + 1, id);
    assert.deepEqual(f.service.getReadiness([id]), [], `${column} mismatch must not publish stale readiness`);
    f.db.prepare(`UPDATE files SET ${column} = ? WHERE id = ?`).run(original[column], id);
  }
  assert.deepEqual(f.service.getReadiness([...Array(128).fill(-1), id]), [], 'ID requests remain capped at 128');
  await f.service.write(() => f.db.prepare('DELETE FROM files WHERE id = ?').run(id));
  assert.deepEqual(f.service.getReadiness([id]), []);
});

test('existing-library migration checks bounded pages across a large backlog and preserves valid cache bytes', async t => {
  const f = await fixture(t, { pageSize: 64 });
  const id = await f.add({ durable: false });
  const source = f.db.prepare('SELECT path FROM files WHERE id = ?').get(id).path;
  const base = await fsp.readFile(source);
  await fsp.writeFile(f.service.basePath(id), base);
  await fsp.writeFile(f.service.overviewPath(id), base);
  f.db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 10000)
    INSERT INTO files(path,size,modified,folder_path,file_type) SELECT ? || i || '.jpg', 10, 0, ?, 'image' FROM n`)
    .run(path.join(f.directory, 'backlog-'), f.directory);
  assert.equal(f.service.getStatus().total, 10001, 'actual library size is available before cache verification');
  assert.equal(f.service.getStatus().untracked, 10001);
  await f.service.runOnce();
  assert.equal(f.service.getStatus().total, 10001);
  assert.equal(f.service.getStatus().untracked, 10001 - 64);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM thumbnail_jobs').get().n, 64);
  assert.equal(f.service.getStatus().done, 1);
  assert.equal(f.requests.length, 2);
  await f.service.runOnce();
  assert.equal(f.service.getStatus().total, 10001);
  assert.equal(f.service.getStatus().untracked, 10001 - 128);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM thumbnail_jobs').get().n, 128);
  assert.deepEqual(await fsp.readFile(f.service.basePath(id)), base);
  assert.deepEqual(await fsp.readFile(f.service.overviewPath(id)), base);
  assert.equal(f.service.results.length, 0);
  assert.ok(f.service.leased.length + f.service.inflight.size <= f.service.batchSize);
});

test('library totals migrate existing media and stay transactional across file changes and restart', async t => {
  const f = await fixture(t);
  const image = await f.add({ durable: false });
  await f.add({ durable: false, fileType: 'video' });
  await f.add({ durable: false, fileType: 'document' });
  // Model an existing library from before the denominator migration.
  f.db.exec(`DROP TRIGGER thumbnail_library_insert; DROP TRIGGER thumbnail_library_delete;
    DROP TRIGGER thumbnail_library_type_changed; DROP TABLE thumbnail_library_totals;`);
  ensureThumbnailSchema(f.db);
  ensureThumbnailSchema(f.db);
  assert.equal(f.service.getStatus().total, 2);
  assert.equal(f.service.getStatus().done, 0);
  assert.equal(f.service.getStatus().state, 'generating');
  assert.equal(f.service.getStatus().untracked, 2);
  const inserted = await f.add();
  assert.equal(f.service.getStatus().total, 3);
  await f.service.write(() => {
    f.db.prepare("INSERT OR IGNORE INTO files(id, path, file_type) VALUES (?, 'duplicate', 'image')").run(inserted);
    f.db.prepare("UPDATE files SET file_type = 'document' WHERE id = ?").run(image);
  });
  assert.equal(f.service.getStatus().total, 2);
  await f.service.write(() => f.db.prepare("UPDATE files SET file_type = 'image' WHERE id = ?").run(image));
  assert.equal(f.service.getStatus().total, 3);
  assert.throws(f.db.transaction(() => {
    f.db.prepare("INSERT INTO files(path, file_type) VALUES ('rolled back', 'image')").run();
    throw new Error('transaction rollback');
  }), /transaction rollback/);
  assert.equal(f.service.getStatus().total, 3);
  await f.service.write(() => f.db.prepare('DELETE FROM files WHERE id = ?').run(inserted));
  assert.equal(f.service.getStatus().total, 2);
  const next = await f.restart();
  assert.equal(next.getStatus().total, 2);
  assert.equal(next.getStatus().done, 0);
});

test('media that becomes ineligible leaves both the library total and ready count', async t => {
  const f = await fixture(t);
  const id = await f.add();
  await f.service.runOnce(); await f.complete(0); await f.service.runOnce();
  assert.equal(f.service.getStatus().done, 1);
  await f.service.write(() => f.db.prepare("UPDATE files SET file_type = 'document' WHERE id = ?").run(id));
  assert.equal(f.service.getStatus().total, 0);
  assert.equal(f.service.getStatus().done, 0);
  assert.equal(f.job(id), undefined);
});

async function cachePair(f, id) {
  const source = f.db.prepare('SELECT path FROM files WHERE id = ?').get(id).path;
  const bytes = await fsp.readFile(source);
  await fsp.writeFile(f.service.basePath(id), bytes);
  await fsp.writeFile(f.service.overviewPath(id), bytes);
  return bytes;
}

test('startup resumes committed cache-check pages without reopening the ready prefix', async t => {
  const f = await fixture(t, { pageSize: 2 });
  const ids = [];
  for (let i = 0; i < 4; i++) {
    const id = await f.add({ durable: false });
    ids.push(id);
    await cachePair(f, id);
  }
  await f.service.runOnce();
  assert.equal(f.service.getStatus().done, 2);
  const next = await f.restart();
  assert.equal(next.backfillCursor, ids[1]);
  const checked = [];
  const validImage = next.validImage.bind(next);
  next.validImage = filename => { checked.push(filename); return validImage(filename); };
  await next.runOnce();
  assert.deepEqual(checked, ids.slice(2).flatMap(id => [next.basePath(id), next.overviewPath(id)]));
  assert.equal(next.getStatus().done, 4);
  await next.runOnce();
  assert.equal(next.backfillComplete, true);
  const completed = await f.restart();
  completed.validImage = () => { assert.fail('completed files must not be rechecked on startup'); };
  await completed.runOnce();
  assert.equal(completed.backfillComplete, true);
  const added = await f.add({ durable: false });
  await cachePair(f, added);
  const withNewFile = await f.restart();
  await withNewFile.runOnce();
  assert.equal(f.job(added).state, 'ready', 'files after the checkpoint are still reconciled');
  assert.equal(withNewFile.getStatus().done, 5);
});

test('checkpoint migration trusts only a contiguous current ready prefix and preserves gaps', async t => {
  const f = await fixture(t, { pageSize: 1 });
  const first = await f.add();
  const gap = await f.add({ durable: false });
  const priority = await f.add();
  for (const id of [first, gap, priority]) await cachePair(f, id);
  for (const id of [first, priority]) {
    f.db.prepare("UPDATE thumbnail_jobs SET state = 'ready', base_ready = 1, overview_ready = 1 WHERE file_id = ?").run(id);
    f.db.prepare('UPDATE files SET thumbnail_path = ? WHERE id = ?').run(f.service.basePath(id), id);
  }
  f.db.prepare('DELETE FROM thumbnail_backfill').run();
  ensureThumbnailSchema(f.db);
  ensureThumbnailSchema(f.db);
  const next = await f.restart();
  assert.equal(next.backfillCursor, first, 'a later priority completion cannot move past an untracked file');
  await next.runOnce();
  assert.equal(f.job(gap).state, 'ready');
  assert.equal(next.getStatus().done, 3);
  f.db.prepare('DELETE FROM thumbnail_backfill').run();
  ensureThumbnailSchema(f.db);
  const allReady = await f.restart();
  assert.equal(allReady.backfillCursor, priority);
  allReady.validImage = () => { assert.fail('the upgrade must preserve an entirely ready library'); };
  await allReady.runOnce();
  assert.equal(allReady.backfillComplete, true);
});

test('busy cache adoption cannot advance its durable checkpoint or skip a page after restart', async t => {
  const f = await fixture(t, { pageSize: 2 });
  const ids = [await f.add({ durable: false }), await f.add({ durable: false })];
  for (const id of ids) await cachePair(f, id);
  const blocker = new Database(f.db.name, { timeout: 0 });
  f.connections.push(blocker);
  blocker.exec('BEGIN IMMEDIATE');
  await f.service.runOnce();
  assert.match(f.service.error, /SQLITE_BUSY/);
  assert.equal(f.service.getStatus().done, 0);
  assert.equal(f.db.prepare('SELECT cursor FROM thumbnail_backfill WHERE id = 1').get().cursor, 0);
  blocker.exec('ROLLBACK');
  const next = await f.restart();
  await next.runOnce();
  assert.equal(next.getStatus().done, 2);
  assert.equal(f.db.prepare('SELECT cursor FROM thumbnail_backfill WHERE id = 1').get().cursor, ids[1]);
});

test('explicit verification persists its rewind and discovers broken ready caches after restart', async t => {
  const f = await fixture(t, { pageSize: 1 });
  const first = await f.add({ durable: false });
  const second = await f.add({ durable: false });
  const bytes = await cachePair(f, first);
  await cachePair(f, second);
  await f.service.runOnce(); await f.service.runOnce();
  await fsp.unlink(f.service.overviewPath(first));
  await f.service.setPaused(true);
  assert.equal((await f.service.requestRepair()).success, true);
  const next = await f.restart();
  assert.equal(next.backfillCursor, 0);
  await next.runOnce();
  assert.equal(f.job(first).state, 'ready', 'verification remains queued while paused');
  assert.equal(next.getStatus().paused, true);
  assert.equal(f.requests.length, 0);
  await next.setPaused(false);
  await next.runOnce();
  assert.equal(f.job(first).state, 'processing');
  assert.equal(f.job(first).base_ready, 1);
  assert.equal(f.job(first).overview_ready, 0);
  assert.deepEqual(await fsp.readFile(next.basePath(first)), bytes);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].job.overviewOnly, true);
});

test('a verification request during cache checks prevents the older page from overwriting its checkpoint', async t => {
  const f = await fixture(t, { pageSize: 1 });
  const first = await f.add({ durable: false });
  const second = await f.add({ durable: false });
  await cachePair(f, first); await cachePair(f, second);
  await f.service.runOnce();
  const checking = deferred();
  const release = deferred();
  const validImage = f.service.validImage.bind(f.service);
  f.service.validImage = async filename => {
    checking.resolve();
    await release.promise;
    return validImage(filename);
  };
  const cycle = f.service.runOnce();
  await checking.promise;
  await f.service.requestRepair();
  release.resolve();
  await cycle;
  assert.equal(f.db.prepare('SELECT cursor FROM thumbnail_backfill WHERE id = 1').get().cursor, 0);
  assert.equal(f.job(second), undefined, 'the superseded page cannot commit');
  const next = await f.restart();
  await next.runOnce();
  assert.equal(next.backfillCursor, first);
});

test('media added behind a completed checkpoint rewinds transactionally without requiring a restart', async t => {
  const f = await fixture(t);
  const document = await f.add({ durable: false, fileType: 'document' });
  const image = await f.add({ durable: false });
  await cachePair(f, document); await cachePair(f, image);
  await f.service.runOnce(); await f.service.runOnce();
  assert.equal(f.service.backfillComplete, true);
  await f.service.write(() => f.db.prepare("UPDATE files SET file_type = 'image' WHERE id = ?").run(document));
  await f.service.runOnce();
  assert.equal(f.job(document).state, 'ready');
  await f.service.runOnce();
  const original = f.db.prepare('SELECT * FROM files WHERE id = ?').get(document);
  await f.service.write(() => f.db.transaction(() => {
    f.db.prepare('DELETE FROM files WHERE id = ?').run(document);
    f.db.prepare(`INSERT INTO files(id, path, size, modified, folder_path, file_type)
      VALUES (@id, @path, @size, @modified, @folder_path, @file_type)`).run(original);
  })());
  await f.service.runOnce();
  assert.equal(f.job(document).state, 'ready', 'a reused lower ID must not be left untracked');
  const cursor = f.db.prepare('SELECT cursor FROM thumbnail_backfill WHERE id = 1').get().cursor;
  assert.throws(f.db.transaction(() => {
    f.db.prepare("UPDATE files SET file_type = 'document' WHERE id = ?").run(document);
    f.db.prepare("UPDATE files SET file_type = 'image' WHERE id = ?").run(document);
    throw new Error('rollback rewind');
  }), /rollback rewind/);
  assert.equal(f.db.prepare('SELECT cursor FROM thumbnail_backfill WHERE id = 1').get().cursor, cursor);
});

test('a pipeline version change rechecks completed caches while preserving valid base bytes', async t => {
  const f = await fixture(t);
  const id = await f.add({ durable: false });
  const bytes = await cachePair(f, id);
  await f.service.runOnce(); await f.service.runOnce();
  await fsp.writeFile(f.service.overviewPath(id), 'damaged JPEG');
  f.db.prepare('UPDATE thumbnail_backfill SET pipeline_version = 0 WHERE id = 1').run();
  ensureThumbnailSchema(f.db);
  const next = await f.restart();
  await next.runOnce();
  assert.equal(f.job(id).state, 'processing');
  assert.equal(f.job(id).base_ready, 1);
  assert.equal(f.job(id).overview_ready, 0);
  assert.equal(f.requests[0].job.overviewOnly, true);
  assert.deepEqual(await fsp.readFile(next.basePath(id)), bytes);
});

for (const mode of ['eligibility change', 'insert']) {
  test(`a concurrent ${mode} cannot leave media behind an in-progress cache page`, async t => {
    const f = await fixture(t);
    const document = await f.add({ durable: false, fileType: 'document' });
    const image = await f.add({ durable: false });
    await cachePair(f, document); await cachePair(f, image);
    const checking = deferred();
    const release = deferred();
    const validImage = f.service.validImage.bind(f.service);
    f.service.validImage = async filename => {
      checking.resolve();
      await release.promise;
      return validImage(filename);
    };
    const cycle = f.service.runOnce();
    await checking.promise;
    await f.service.write(() => f.db.transaction(() => {
      if (mode === 'eligibility change') {
        f.db.prepare("UPDATE files SET file_type = 'image' WHERE id = ?").run(document);
      } else {
        const row = f.db.prepare('SELECT * FROM files WHERE id = ?').get(document);
        f.db.prepare('DELETE FROM files WHERE id = ?').run(document);
        f.db.prepare(`INSERT INTO files(id, path, size, modified, folder_path, file_type)
          VALUES (@id, @path, @size, @modified, @folder_path, 'image')`).run(row);
      }
    })());
    release.resolve();
    await cycle;
    assert.equal(f.db.prepare('SELECT cursor FROM thumbnail_backfill WHERE id = 1').get().cursor, 0);
    const next = await f.restart();
    await next.runOnce();
    assert.equal(f.job(document).state, 'ready');
    assert.equal(f.job(image).state, 'ready');
  });
}

test('Pause stops cache checks across restart and Resume continues from the committed cursor', async t => {
  const f = await fixture(t, { pageSize: 1 });
  const ids = [];
  for (let i = 0; i < 3; i++) {
    const id = await f.add({ durable: false });
    ids.push(id);
    await cachePair(f, id);
  }
  await f.service.runOnce();
  await f.service.setPaused(true);
  const checked = [];
  const observe = service => {
    const validImage = service.validImage.bind(service);
    service.validImage = filename => { checked.push(filename); return validImage(filename); };
  };
  observe(f.service);
  await f.service.runOnce(); await f.service.runOnce();
  assert.deepEqual(checked, []);
  assert.equal(f.service.getStatus().done, 1);
  const next = await f.restart();
  observe(next);
  await next.runOnce();
  assert.equal(next.getStatus().paused, true);
  assert.equal(next.backfillCursor, ids[0]);
  assert.deepEqual(checked, []);
  await next.setPaused(false);
  await next.runOnce();
  assert.deepEqual(checked, [next.basePath(ids[1]), next.overviewPath(ids[1])]);
  assert.equal(next.getStatus().done, 2);
  assert.equal(next.backfillCursor, ids[1]);
  assert.equal(f.requests.length, 0, 'cached-only work needs no source decode');
});

for (const pauseDuring of ['base', 'overview']) {
  test(`Pause during a ${pauseDuring} check leaves the unfinished page recoverable`, async t => {
    const f = await fixture(t);
    const ids = [];
    for (let i = 0; i < 3; i++) {
      const id = await f.add({ durable: false });
      ids.push(id);
      await cachePair(f, id);
    }
    const checking = deferred();
    const release = deferred();
    const checked = [];
    const validImage = f.service.validImage.bind(f.service);
    const interrupted = pauseDuring === 'base' ? f.service.basePath(ids[1]) : f.service.overviewPath(ids[0]);
    f.service.validImage = async filename => {
      checked.push(filename);
      if (filename === interrupted) {
        checking.resolve();
        await release.promise;
      }
      return validImage(filename);
    };
    const cycle = f.service.runOnce();
    await checking.promise;
    await f.service.setPaused(true);
    const beforePause = [...checked];
    release.resolve();
    await cycle;
    await f.service.runOnce();
    assert.deepEqual(checked, beforePause, 'no next JPEG is opened after Pause');
    assert.equal(f.service.getStatus().done, 0);
    assert.equal(f.service.backfillCursor, 0);
    assert.equal(f.db.prepare('SELECT cursor FROM thumbnail_backfill WHERE id = 1').get().cursor, 0);
    assert.ok(ids.every(id => !f.job(id)));
    assert.deepEqual(f.notifications, []);
    await f.service.setPaused(false);
    await f.service.runOnce();
    assert.equal(f.service.getStatus().done, 3);
    assert.equal(f.service.backfillCursor, ids[2]);
    assert.ok(ids.every(id => f.job(id).state === 'ready'));
  });
}

test('Pause while a checked page waits for writer ownership prevents adoption and cursor advancement', async t => {
  const f = await fixture(t);
  const id = await f.add({ durable: false });
  await cachePair(f, id);
  const waiting = deferred();
  const release = deferred();
  const withWriterBarrier = f.coordinator.withWriterBarrier.bind(f.coordinator);
  let intercepted = false;
  f.coordinator.withWriterBarrier = task => {
    if (intercepted) return withWriterBarrier(task);
    intercepted = true;
    return withWriterBarrier(async () => {
      waiting.resolve();
      await release.promise;
      return task();
    });
  };
  const cycle = f.service.runOnce();
  await waiting.promise;
  await f.service.setPaused(true);
  release.resolve();
  await cycle;
  assert.equal(f.job(id), undefined);
  assert.equal(f.service.backfillCursor, 0);
  assert.equal(f.db.prepare('SELECT cursor FROM thumbnail_backfill WHERE id = 1').get().cursor, 0);
  assert.deepEqual(f.notifications, []);
  assert.equal(f.coordinator._writerRuns, 0);
  await f.service.setPaused(false);
  await f.service.runOnce();
  assert.equal(f.job(id).state, 'ready');
});

test('Pause still publishes completed decoder results while leaving cached verification queued', async t => {
  const f = await fixture(t);
  const decoding = await f.add();
  await f.service.runOnce();
  const cached = await f.add({ durable: false });
  await cachePair(f, cached);
  await f.service.setPaused(true);
  await f.complete(0);
  await f.service.runOnce();
  assert.equal(f.job(decoding).state, 'ready', 'completed decoding must retain its normal safe publication');
  assert.equal(f.job(cached), undefined, 'the cache audit stays queued while paused');
  assert.equal(f.service.getStatus().paused, true);
  assert.equal(f.service.getStatus().done, 1);
  assert.equal(f.requests.length, 1);
  await f.service.setPaused(false);
  await f.service.runOnce();
  assert.equal(f.job(cached).state, 'ready');
  assert.equal(f.service.getStatus().done, 2);
});
