const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const sharp = require('sharp');
const { PIPELINE_VERSION, ensureThumbnailJob } = require('./thumbnail-schema');
const { getThumbnailType } = require('./thumbnail-engine');
const { ThumbnailWorkerPool } = require('./thumbnail-worker-pool');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const busy = error => /^SQLITE_(BUSY|LOCKED)/.test(error.code || '');
const tokenPattern = /^[a-f0-9-]{32,36}$/i;

class ThumbnailService {
  constructor({ db, dataDir, coordinator, dbWriteLimit, ffmpegPath, pool, maintenance,
    onStatus = () => {}, onReady = () => {}, batchSize = 8, pageSize = 64,
    autoSchedule = true, now = Date.now, retryDelays = [25, 100, 250] }) {
    this.db = db;
    this.coordinator = coordinator;
    this.dbWriteLimit = dbWriteLimit;
    this.admit = task => maintenance ? maintenance.run(task) : Promise.resolve().then(task);
    this.cacheDir = path.resolve(dataDir, 'thumbnails');
    this.stagingDir = path.resolve(dataDir, 'thumbnail-staging');
    this.pool = pool || new ThumbnailWorkerPool({ ffmpegPath });
    this.onStatus = onStatus;
    this.onReady = onReady;
    this.batchSize = Math.min(16, Math.max(2, batchSize));
    this.pageSize = pageSize;
    this.autoSchedule = autoSchedule;
    this.now = now;
    this.retryDelays = retryDelays;
    this.paused = db.prepare("SELECT value FROM thumbnail_settings WHERE key = 'paused'").get()?.value === 'true';
    this.stopped = false;
    this.initialized = false;
    const checkpoint = db.prepare('SELECT cursor, generation FROM thumbnail_backfill WHERE id = 1').get();
    this.backfillCursor = checkpoint.cursor;
    this.backfillComplete = false;
    this.repairGeneration = checkpoint.generation;
    this.leased = [];
    this.inflight = new Map();
    this.results = [];
    this.priorities = new Set();
    this.error = null;
    this.timer = null;
    this.pumping = null;
    this.startPromise = null;
    this.sourceProbes = new Map();
    this.retryPromise = null;
  }

  basePath(id) { return path.join(this.cacheDir, `${id}_thumb.jpg`); }
  overviewPath(id) { return path.join(this.cacheDir, `${id}_thumb_64.jpg`); }
  stagePath(token) {
    if (!tokenPattern.test(token)) throw new Error('Invalid thumbnail generation token');
    const target = path.resolve(this.stagingDir, token);
    if (path.dirname(target) !== this.stagingDir) throw new Error('Invalid staging path');
    return target;
  }

  // Acquire/drain the independent writers BEFORE joining the shared main queue.
  // Retries release both ownership and the queue, retaining all unpublished data.
  async write(task, beforeWrite) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.admit(() => this.coordinator.withWriterBarrier(async () => {
          const prepared = await beforeWrite?.();
          return this.dbWriteLimit(() => task(prepared));
        }));
      } catch (error) {
        if (!busy(error) || attempt >= this.retryDelays.length) throw error;
        await sleep(this.retryDelays[attempt]);
      }
    }
  }

  start() {
    if (!this.startPromise) {
      this.startPromise = this.admit(() => this.initialize());
      this.startPromise.then(() => this.wake()).catch(error => {
        this.startPromise = null;
        this.error = error.message;
        return this.admit(() => { this.onStatus(this.getStatus()); this.wake(5000); });
      }).catch(() => {});
    }
    return this.startPromise;
  }

  async initialize() {
    this.results = [];
    await fsp.mkdir(this.cacheDir, { recursive: true });
    await fsp.mkdir(this.stagingDir, { recursive: true });
    await this.write(() => this.db.transaction(() => {
      this.db.prepare(`UPDATE thumbnail_jobs SET state = 'pending', token = lower(hex(randomblob(16))),
        retry_at = 0 WHERE state = 'processing' AND publication IS NULL`).run();
    })());
    // At most one bounded batch can be processing. Durable publication manifests
    // distinguish interrupted publication from an uncompleted decode.
    const recovering = this.db.prepare("SELECT * FROM thumbnail_jobs WHERE state = 'processing' AND publication IS NOT NULL LIMIT ?").all(this.batchSize);
    for (const job of recovering) {
      try {
        this.results.push({ job, result: JSON.parse(job.publication), recovered: true, at: this.now() });
      } catch {
        await this.write(() => this.requeue(job, 'Invalid interrupted publication'));
      }
    }
    // Establish ownership before removing abandoned worker directories. Legacy
    // staging files from step B are also cleaned using their precise prefix.
    for await (const entry of await fsp.opendir(this.stagingDir)) {
      if (tokenPattern.test(entry.name) && !this.db.prepare(`SELECT 1 FROM thumbnail_jobs
          WHERE token = ? AND state = 'processing' AND publication IS NOT NULL`).get(entry.name)) await this.cleanStage(entry.name);
      else if (/^thumbnail-[a-zA-Z0-9]+$/.test(entry.name) && entry.isDirectory()) {
        const target = path.resolve(this.stagingDir, entry.name);
        if (path.dirname(target) === this.stagingDir) await fsp.rm(target, { recursive: true, force: true });
      }
    }
    this.initialized = true;
  }

  wake(delay = 0) {
    if (!this.autoSchedule || this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.runOnce(), delay);
  }

  runOnce() {
    if (this.pumping) return this.pumping;
    this.pumping = this.admit(() => this.cycle()).catch(error => {
      this.error = `${error.code || 'thumbnail-service'}: ${error.message}`;
    }).finally(async () => {
      this.pumping = null;
      if (!this.stopped) {
        await this.admit(() => this.onStatus(this.getStatus()));
        // Give the other services time to work between bounded write batches.
        this.wake(this.error ? 5000 : this.backfillComplete && !this.leased.length && !this.inflight.size && !this.results.length ? 3000 : 300);
      }
    });
    return this.pumping;
  }

  async cycle() {
    if (this.stopped) return;
    if (!this.results.length && !this.inflight.size && !this.leased.length) {
      // Also handles a restart with a smaller lease bound than its predecessor.
      const recovering = this.db.prepare("SELECT * FROM thumbnail_jobs WHERE state = 'processing' AND publication IS NOT NULL LIMIT ?").all(this.batchSize);
      for (const job of recovering) {
        try { this.results.push({ job, result: JSON.parse(job.publication), recovered: true, at: this.now() }); }
        catch { await this.write(() => this.requeue(job, 'Invalid interrupted publication')); }
      }
    }
    if (!this.initialized) await this.start();
    if (this.stopped) return;
    if (this.results.length && (this.results.length >= 4 ||
        (!this.inflight.size && !this.leased.length) || this.now() - this.results[0].at >= 1000)) await this.flush();
    this.syncBackfill();
    if (!this.paused && !this.backfillComplete) await this.backfillPage();
    if (!this.paused && !this.stopped) {
      // Do not lease more until this bounded batch has been consumed/published.
      if (!this.leased.length && !this.inflight.size && !this.results.length) await this.lease();
      this.dispatch();
    }
    this.error = null;
  }

  async validImage(filename) {
    try {
      const buffer = await fsp.readFile(filename);
      const image = sharp(buffer);
      const metadata = await image.metadata();
      if (metadata.format !== 'jpeg' || !metadata.width || !metadata.height) return false;
      await image.stats();
      return true;
    } catch { return false; }
  }

  syncBackfill() {
    const checkpoint = this.db.prepare('SELECT cursor, generation FROM thumbnail_backfill WHERE id = 1').get();
    if (checkpoint.generation !== this.repairGeneration) {
      this.backfillCursor = checkpoint.cursor;
      this.repairGeneration = checkpoint.generation;
      this.backfillComplete = false;
    }
  }

  async backfillPage() {
    if (this.paused || this.stopped) return;
    const generation = this.repairGeneration;
    const rows = this.db.prepare(`SELECT f.*, j.token AS job_token, j.state AS job_state,
      j.reuse_cache, j.pipeline_version FROM files f LEFT JOIN thumbnail_jobs j ON j.file_id = f.id
      WHERE f.id > ? AND f.file_type IN ('image', 'video') ORDER BY f.id LIMIT ?`).all(this.backfillCursor, this.pageSize);
    if (!rows.length) { this.backfillComplete = true; return; }
    const checked = [];
    for (const file of rows) {
      if (this.paused || this.stopped) return;
      if (file.job_state === 'processing' || file.reuse_cache === 0) continue;
      const base = await this.validImage(this.basePath(file.id));
      if (this.paused || this.stopped) return;
      const overview = base && await this.validImage(this.overviewPath(file.id));
      checked.push({ file, base: Number(base), overview: Number(overview), supported: !!getThumbnailType(file.path) });
    }
    // Let the current JPEG check finish, then leave the uncommitted page at its
    // saved cursor. Resume will retry it without skipping an unchecked output.
    if (this.paused || this.stopped) return;
    const adopted = await this.write(() => this.db.transaction(() => {
      // A repair request or a file inserted behind the cursor invalidates checks
      // that began before it. Never overwrite the newer durable checkpoint.
      if (this.paused || this.stopped ||
          this.db.prepare('SELECT generation FROM thumbnail_backfill WHERE id = 1').get().generation !== generation) return null;
      const ready = [];
      for (const { file, base, overview, supported } of checked) {
        const current = this.db.prepare('SELECT * FROM files WHERE id = ?').get(file.id);
        if (!current || current.path !== file.path || current.size !== file.size || current.modified !== file.modified) continue;
        ensureThumbnailJob(this.db, current);
        const job = this.db.prepare('SELECT * FROM thumbnail_jobs WHERE file_id = ?').get(file.id);
        if (job.state === 'processing' || (file.job_token && job.token !== file.job_token)) continue;
        const state = base && overview ? 'ready' : !supported && !base ? 'unsupported' :
          ['failed', 'deferred', 'unsupported'].includes(job.state) && job.pipeline_version === PIPELINE_VERSION ? job.state : 'pending';
        this.db.prepare(`UPDATE thumbnail_jobs SET state = ?, base_ready = ?, overview_ready = ?,
          pipeline_version = ?, updated_at = ? WHERE file_id = ?`).run(state, base, overview, PIPELINE_VERSION, this.now(), file.id);
        if (base) this.db.prepare('UPDATE files SET thumbnail_path = ? WHERE id = ?').run(this.basePath(file.id), file.id);
        else this.db.prepare('UPDATE files SET thumbnail_path = NULL WHERE id = ?').run(file.id);
        if (base && (!file.thumbnail_path || job.base_ready !== base || job.overview_ready !== overview)) {
          ready.push({ id: file.id, thumbnail_path: this.basePath(file.id), overviewReady: !!overview, revision: job.token });
        }
      }
      // Adoption and its checkpoint commit together. Busy writes/crashes leave
      // the entire page available for the next run rather than skipping it.
      this.db.prepare('UPDATE thumbnail_backfill SET cursor = ? WHERE id = 1').run(rows.at(-1).id);
      return ready;
    })());
    if (adopted?.length) this.onReady(adopted);
    this.syncBackfill();
    if (adopted && generation === this.repairGeneration) this.backfillCursor = rows.at(-1).id;
  }

  async lease() {
    if (!this.availableSources().length) return;
    const jobs = await this.write(() => this.db.transaction(() => {
      const eligible = `j.state IN ('pending', 'deferred') AND j.retry_at <= ?
        AND NOT EXISTS (SELECT 1 FROM thumbnail_sources s WHERE s.source_key = j.source_key AND s.retry_at > ?)`;
      const now = this.now();
      const selected = [];
      const ids = [...this.priorities];
      if (ids.length) selected.push(...this.db.prepare(`SELECT j.* FROM thumbnail_jobs j
        WHERE ${eligible} AND j.file_id IN (${ids.map(() => '?').join(',')}) ORDER BY j.file_id LIMIT ?`)
        .all(now, now, ...ids, Math.floor(this.batchSize / 2)));
      const selectedIds = new Set(selected.map(job => job.file_id));
      const candidates = [];
      // Separate indexed seeks keep a large unavailable source or a sort of the
      // whole pending library from blocking the main thread. Sort only this
      // small, bounded candidate set; source rotation prevents starvation.
      for (const { source_key } of this.availableSources()) {
        for (const state of ['pending', 'deferred']) {
          candidates.push(...this.db.prepare(`SELECT * FROM thumbnail_jobs
            WHERE source_key = ? AND state = ? AND retry_at <= ? ORDER BY retry_at, file_id LIMIT ?`)
            .all(source_key, state, now, this.batchSize));
          candidates.push(...this.db.prepare(`SELECT * FROM thumbnail_jobs
            WHERE source_key = ? AND kind = 'image' AND state = ? AND retry_at <= ? ORDER BY retry_at, file_id LIMIT 2`)
            .all(source_key, state, now));
        }
      }
      candidates.sort((a, b) => a.retry_at - b.retry_at || a.file_id - b.file_id);
      // Include regular images beyond the oldest expensive jobs, so a series
      // of slow videos/HEIC fallbacks cannot leave the second worker idle.
      let regularNeeded = Math.max(0, 2 - selected.filter(job => job.kind === 'image').length);
      for (const job of candidates) if (regularNeeded && job.kind === 'image' && !selectedIds.has(job.file_id) && selected.length < this.batchSize) {
        selected.push(job); selectedIds.add(job.file_id); regularNeeded--;
      }
      for (const job of candidates) if (!selectedIds.has(job.file_id) && selected.length < this.batchSize) {
        selected.push(job); selectedIds.add(job.file_id);
      }
      for (const job of selected) {
        job.token = crypto.randomUUID();
        job.state = 'processing';
        this.db.prepare(`UPDATE thumbnail_jobs SET state = 'processing', token = ?, publication = NULL,
          attempts = attempts + 1, updated_at = ? WHERE file_id = ?`).run(job.token, now, job.file_id);
        job.attempts++;
        this.db.prepare('UPDATE thumbnail_sources SET served_at = ? WHERE source_key = ?').run(now, job.source_key);
        this.priorities.delete(job.file_id);
      }
      return selected;
    })());
    this.leased.push(...jobs);
  }

  availableSources() {
    const now = this.now();
    return this.db.prepare(`SELECT s.source_key FROM thumbnail_sources s WHERE s.retry_at <= ? AND (
      EXISTS (SELECT 1 FROM thumbnail_jobs j WHERE j.source_key = s.source_key AND j.state = 'pending' AND j.retry_at <= ?)
      OR EXISTS (SELECT 1 FROM thumbnail_jobs j WHERE j.source_key = s.source_key AND j.state = 'deferred' AND j.retry_at <= ?))
      ORDER BY s.served_at, s.source_key LIMIT 8`).all(now, now, now);
  }

  dispatch() {
    while (this.inflight.size < 2 && this.leased.length && !this.paused && !this.stopped) {
      // Reserve capacity for regular images when a costly conversion is active.
      const expensive = job => ['heic', 'video', 'raw'].includes(getThumbnailType(job.path)) && !job.base_ready;
      const costlyActive = [...this.inflight.values()].some(expensive);
      const index = this.leased.findIndex(job => !costlyActive || !expensive(job));
      if (index < 0) break;
      const [job] = this.leased.splice(index, 1);
      const source = this.db.prepare('SELECT retry_at FROM thumbnail_sources WHERE source_key = ?').get(job.source_key);
      const work = source?.retry_at > this.now() && !job.base_ready
        ? Promise.resolve({ ok: false, code: 'source-unavailable', error: 'Waiting for source retry' })
        : this.pool.generate({ filePath: job.path, stagingDirectory: this.stagePath(job.token),
          existingBasePath: this.basePath(job.file_id), overviewOnly: !!job.base_ready,
          source_size: job.source_size, source_mtime: job.source_mtime });
      this.inflight.set(job.token, job);
      Promise.resolve(work).catch(error => ({ ok: false, code: 'worker-failed', error: error.message }))
        .then(result => {
          this.inflight.delete(job.token);
          this.results.push({ job, result, at: this.now() });
          this.wake(100);
        });
    }
  }

  currentJob(job) {
    return this.db.prepare(`SELECT j.* FROM thumbnail_jobs j JOIN files f ON f.id = j.file_id
      WHERE j.file_id = ? AND j.token = ? AND j.state = 'processing'
      AND f.path = j.path AND f.size IS j.size AND f.modified IS j.modified`).get(job.file_id, job.token);
  }

  requeue(job, error, source) {
    this.db.prepare(`UPDATE thumbnail_jobs SET state = 'pending', token = ?, publication = NULL,
      source_size = ?, source_mtime = ?, retry_at = ?, error = ?, updated_at = ?
      WHERE file_id = ? AND token = ?`).run(crypto.randomUUID(), source?.size ?? null,
      source?.mtime ?? null, this.now() + 1000, error, this.now(), job.file_id, job.token);
  }

  ownedOutput(job, result, filename) {
    const root = this.stagePath(job.token);
    if (!result.jobDirectory || path.dirname(path.resolve(result.jobDirectory)) !== root ||
        path.dirname(path.resolve(filename)) !== path.resolve(result.jobDirectory)) throw new Error('Invalid worker output path');
    return filename;
  }

  async prepareResult(entry) {
    const { job, result, recovered } = entry;
    const current = this.currentJob(job);
    if (!current) return { ...entry, stale: true };
    if (!result || typeof result.ok !== 'boolean') return { ...entry,
      result: { ok: false, code: 'invalid-output', error: 'Invalid decoder response' } };
    if (!result.ok) return entry;
    if ((!job.base_ready && !result.basePath) || (!result.basePath && !result.overviewPath)) {
      return { ...entry, result: { ok: false, code: 'invalid-output', error: 'Worker returned no base thumbnail' } };
    }
    for (const [field, stable] of [['basePath', this.basePath(job.file_id)], ['overviewPath', this.overviewPath(job.file_id)]]) {
      if (!result[field]) continue;
      try { this.ownedOutput(job, result, result[field]); }
      catch (error) { return { ...entry, result: { ok: false, code: 'invalid-output', error: error.message } }; }
      const exists = fs.existsSync(result[field]);
      if (!await this.validImage(exists ? result[field] : recovered || current.publication ? stable : result[field])) {
        return { ...entry, result: { ok: false, code: 'invalid-output', error: 'Invalid or missing generated JPEG' } };
      }
    }
    // An overview repair remains possible while its original drive is absent.
    if (!job.base_ready) {
      try {
        const stat = await this.sourceStat(job.path);
        if (!result.source || stat.size !== result.source.size || stat.mtimeMs !== result.source.mtime) {
          return { ...entry, result: { ok: false, code: 'source-changed', error: 'Source changed before publication',
            source: { size: stat.size, mtime: stat.mtimeMs } } };
        }
      } catch (error) {
        return { ...entry, result: { ok: false, code: 'source-unavailable', error: error.message } };
      }
    }
    return entry;
  }

  async sourceStat(filename) {
    let pending = this.sourceProbes.get(filename);
    if (!pending) {
      if (this.sourceProbes.size >= 16) throw new Error('Waiting for unavailable source probes');
      pending = fsp.stat(filename);
      this.sourceProbes.set(filename, pending);
      const finish = () => this.sourceProbes.delete(filename);
      pending.then(finish, finish);
    }
    // Filesystem calls on disconnected network drives may not return promptly.
    // Reuse outstanding probes and bound their number as well as our wait.
    let timer;
    try {
      return await Promise.race([pending, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Source revision check timed out')), 1500);
      })]);
    } finally { clearTimeout(timer); }
  }

  async flush() {
    const entries = this.results.slice(0, this.batchSize);
    const ready = await this.write(prepared => {
      // This transaction survives a crash before either rename or the ready
      // commit. Retried commits may find an output already at its stable name.
      this.db.transaction(() => {
        for (const { job, result, stale } of prepared) if (!stale && result.ok && this.currentJob(job)) {
          this.db.prepare('UPDATE thumbnail_jobs SET publication = ? WHERE file_id = ? AND token = ?')
            .run(JSON.stringify(result), job.file_id, job.token);
        }
      })();
      for (const entry of prepared) {
        const { job, result, stale } = entry;
        if (stale || !this.currentJob(job) || !result.ok) continue;
        for (const [field, stable] of [['basePath', this.basePath(job.file_id)], ['overviewPath', this.overviewPath(job.file_id)]]) {
          if (result[field] && fs.existsSync(result[field])) fs.renameSync(result[field], stable);
        }
      }
      const notifications = [];
      this.db.transaction(() => {
        for (const entry of prepared) {
          const { job, result, stale } = entry;
          if (stale || !this.currentJob(job)) continue;
          if (result.ok) {
            const overview = Number(!!result.overviewPath);
            const state = overview ? 'ready' : job.attempts >= 3 ? 'failed' : 'pending';
            this.db.prepare(`UPDATE thumbnail_jobs SET state = ?, base_ready = 1, overview_ready = ?,
              reuse_cache = 1, publication = NULL, retry_at = ?, error = ?, source_size = ?, source_mtime = ?,
              updated_at = ? WHERE file_id = ? AND token = ?`).run(state, overview,
              overview ? 0 : this.now() + 30_000, result.overviewError || null,
              result.source?.size ?? job.source_size, result.source?.mtime ?? job.source_mtime,
              this.now(), job.file_id, job.token);
            this.db.prepare('UPDATE files SET thumbnail_path = ? WHERE id = ?').run(this.basePath(job.file_id), job.file_id);
            if (!job.base_ready) this.db.prepare('UPDATE thumbnail_sources SET retry_at = 0, failures = 0 WHERE source_key = ?').run(job.source_key);
            notifications.push({ id: job.file_id, thumbnail_path: this.basePath(job.file_id),
              overviewReady: !!overview, revision: job.token });
          } else if (result.code === 'source-changed') {
            this.requeue(job, result.error, result.source);
          } else {
            const unavailable = result.code === 'source-unavailable';
            const state = unavailable ? 'deferred' : result.code === 'unsupported' ? 'unsupported' : job.attempts >= 3 ? 'failed' : 'pending';
            let retryAt = this.now() + 60_000 * Math.min(10, job.attempts);
            if (unavailable) {
              const prior = this.db.prepare('SELECT * FROM thumbnail_sources WHERE source_key = ?').get(job.source_key);
              const failures = (prior?.failures || 0) + (prior?.retry_at > this.now() ? 0 : 1);
              retryAt = this.now() + Math.min(30 * 60_000, 30_000 * 2 ** Math.min(failures - 1, 6));
              this.db.prepare(`INSERT INTO thumbnail_sources (source_key, retry_at, failures) VALUES (?, ?, ?)
                ON CONFLICT(source_key) DO UPDATE SET retry_at = excluded.retry_at, failures = excluded.failures`)
                .run(job.source_key, retryAt, failures);
            }
            this.db.prepare(`UPDATE thumbnail_jobs SET state = ?, retry_at = ?, error = ?, publication = NULL,
              updated_at = ? WHERE file_id = ? AND token = ?`).run(state, retryAt,
              String(result.error || result.code).slice(0, 1000), this.now(), job.file_id, job.token);
          }
        }
      })();
      return notifications;
    }, () => Promise.all(entries.map(entry => this.prepareResult(entry))));
    this.results.splice(0, entries.length);
    for (const { job } of entries) await this.cleanStage(job.token);
    if (ready.length) this.onReady(ready);
  }

  async cleanStage(token) {
    const target = this.stagePath(token);
    // Only the verified direct child belonging to this generation is removed.
    await fsp.rm(target, { recursive: true, force: true }).catch(() => {});
  }

  prioritize(ids) {
    if (!Array.isArray(ids)) return;
    for (const id of ids.slice(0, 128)) {
      if (!Number.isSafeInteger(id) || id <= 0) continue;
      if (this.priorities.size >= 128) this.priorities.delete(this.priorities.values().next().value);
      this.priorities.add(id);
    }
    this.wake();
  }

  getReadiness(ids) {
    if (!Array.isArray(ids)) return [];
    const valid = [...new Set(ids.slice(0, 128).filter(id => Number.isSafeInteger(id) && id > 0))];
    if (!valid.length) return [];
    return this.db.prepare(`SELECT f.id, f.thumbnail_path, j.token AS revision, j.overview_ready
      FROM thumbnail_jobs j JOIN files f ON f.id = j.file_id
      WHERE j.file_id IN (${valid.map(() => '?').join(',')}) AND j.base_ready = 1
      AND f.thumbnail_path IS NOT NULL AND f.path = j.path AND f.size IS j.size AND f.modified IS j.modified`)
      .all(...valid).map(({ overview_ready, ...file }) => ({ ...file, overviewReady: !!overview_ready }));
  }

  async setPaused(paused) {
    this.paused = !!paused;
    await this.write(() => this.db.prepare(`INSERT INTO thumbnail_settings VALUES ('paused', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(String(this.paused)));
    this.wake();
    return this.getStatus();
  }

  retryFailed() {
    this.retryPromise ??= this.retryPages().finally(() => { this.retryPromise = null; });
    return this.retryPromise;
  }

  async retryPages() {
    let cursor = 0;
    await this.write(() => this.db.prepare('UPDATE thumbnail_sources SET retry_at = 0, failures = 0').run());
    while (!this.stopped) {
      const rows = await this.admit(() => this.db.prepare(`SELECT file_id FROM thumbnail_jobs WHERE file_id > ?
        AND state IN ('failed', 'deferred') ORDER BY file_id LIMIT ?`).all(cursor, this.pageSize));
      if (!rows.length) break;
      await this.write(() => this.db.transaction(() => {
        const update = this.db.prepare(`UPDATE thumbnail_jobs SET state = 'pending', token = lower(hex(randomblob(16))),
          attempts = 0, retry_at = 0, error = NULL WHERE file_id = ? AND state IN ('failed', 'deferred')`);
        for (const { file_id } of rows) update.run(file_id);
      })());
      cursor = rows.at(-1).file_id;
      await sleep(20);
    }
    this.wake();
    return this.admit(() => this.getStatus());
  }

  async requestRepair() {
    await this.write(() => this.db.prepare(`UPDATE thumbnail_backfill
      SET cursor = 0, generation = generation + 1 WHERE id = 1`).run());
    await this.admit(() => this.syncBackfill());
    this.wake();
    return { success: true, message: 'Thumbnail verification and repairs queued.' };
  }

  async reset() {
    await this.write(() => this.db.transaction(() => {
      this.db.prepare('DELETE FROM thumbnail_jobs').run();
      this.db.prepare('DELETE FROM thumbnail_sources').run();
      this.db.prepare(`UPDATE thumbnail_backfill SET cursor = 0, generation = generation + 1 WHERE id = 1`).run();
    })());
    this.leased = [];
    await this.admit(() => this.syncBackfill());
    this.wake();
  }

  async cleanup() {
    await this.start();
    let removed = 0;
    let names = [];
    const clean = async () => {
      // Publication and orphan checks share the main queue. Staging is a
      // separate directory whose ownership is handled by recovery, never here.
      await this.dbWriteLimit(() => {
        for (const name of names) {
          const match = /^(\d+)_thumb(?:_64)?\.jpg$/.exec(name);
          if (!match || this.db.prepare('SELECT 1 FROM files WHERE id = ?').get(Number(match[1]))) continue;
          try { fs.unlinkSync(path.join(this.cacheDir, name)); removed++; }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
      });
      names = [];
    };
    for await (const entry of await fsp.opendir(this.cacheDir)) {
      if (entry.isFile()) names.push(entry.name);
      if (names.length >= this.pageSize) await clean();
    }
    if (names.length) await clean();
    return { success: true, removed, message: `Removed ${removed} thumbnail(s).` };
  }

  getStatus() {
    const counts = { pending: 0, processing: 0, ready: 0, deferred: 0, failed: 0, unsupported: 0 };
    let tracked = 0, baseReady = 0, overviewReady = 0;
    for (const row of this.db.prepare('SELECT * FROM thumbnail_counts').all()) {
      counts[row.state] = row.total;
      tracked += row.total;
      baseReady += row.base_ready;
      overviewReady += row.overview_ready;
    }
    const total = this.db.prepare('SELECT total FROM thumbnail_library_totals WHERE id = 1').get().total;
    const untracked = Math.max(0, total - tracked);
    return { state: this.error ? 'error' : this.paused ? 'paused' : counts.pending + counts.processing + untracked ? 'generating' : counts.deferred ? 'source-waiting' : 'ready',
      paused: this.paused, total, done: counts.ready, remaining: total - counts.ready,
      baseReady, overviewReady, ...counts, untracked, unavailable: counts.deferred,
      backfilling: !this.backfillComplete, inFlight: this.inflight.size, unpublished: this.results.length,
      error: this.error, percentage: total ? Math.round(counts.ready / total * 100) : 0 };
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.pool.close();
    await this.pumping;
    await this.retryPromise;
    // Uncommitted results/leases intentionally remain processing on disk; the
    // next start requeues them. Committed manifests retain their staging files.
  }
}

module.exports = { ThumbnailService };
