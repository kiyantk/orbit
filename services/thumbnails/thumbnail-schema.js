const crypto = require('node:crypto');
const { getThumbnailType } = require('./thumbnail-engine');

const PIPELINE_VERSION = 1;

// Called before background services start. No decoder has a database connection.
function ensureThumbnailSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS thumbnail_jobs (
      file_id INTEGER PRIMARY KEY, token TEXT NOT NULL, pipeline_version INTEGER NOT NULL,
      path TEXT NOT NULL, size INTEGER, modified INTEGER, source_key TEXT NOT NULL, kind TEXT NOT NULL,
      source_size INTEGER, source_mtime REAL,
      state TEXT NOT NULL, base_ready INTEGER NOT NULL DEFAULT 0,
      overview_ready INTEGER NOT NULL DEFAULT 0, reuse_cache INTEGER NOT NULL DEFAULT 1,
      attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0,
      error TEXT, publication TEXT, updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS thumbnail_jobs_queue ON thumbnail_jobs(state, retry_at, file_id);
    CREATE INDEX IF NOT EXISTS thumbnail_jobs_token ON thumbnail_jobs(token);
    CREATE INDEX IF NOT EXISTS thumbnail_jobs_source ON thumbnail_jobs(source_key, state, retry_at, file_id);
    CREATE INDEX IF NOT EXISTS thumbnail_jobs_kind ON thumbnail_jobs(source_key, kind, state, retry_at, file_id);
    CREATE TABLE IF NOT EXISTS thumbnail_sources (
      source_key TEXT PRIMARY KEY, retry_at INTEGER NOT NULL, failures INTEGER NOT NULL,
      served_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS thumbnail_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS thumbnail_counts (
      state TEXT PRIMARY KEY, total INTEGER NOT NULL DEFAULT 0,
      base_ready INTEGER NOT NULL DEFAULT 0, overview_ready INTEGER NOT NULL DEFAULT 0
    );
    CREATE TRIGGER IF NOT EXISTS thumbnail_count_insert AFTER INSERT ON thumbnail_jobs BEGIN
      INSERT INTO thumbnail_counts VALUES (NEW.state, 1, NEW.base_ready, NEW.overview_ready)
      ON CONFLICT(state) DO UPDATE SET total = total + 1,
        base_ready = base_ready + NEW.base_ready, overview_ready = overview_ready + NEW.overview_ready;
    END;
    CREATE TRIGGER IF NOT EXISTS thumbnail_count_delete AFTER DELETE ON thumbnail_jobs BEGIN
      UPDATE thumbnail_counts SET total = total - 1, base_ready = base_ready - OLD.base_ready,
        overview_ready = overview_ready - OLD.overview_ready WHERE state = OLD.state;
    END;
    CREATE TRIGGER IF NOT EXISTS thumbnail_count_update AFTER UPDATE OF state, base_ready, overview_ready ON thumbnail_jobs BEGIN
      UPDATE thumbnail_counts SET total = total - 1, base_ready = base_ready - OLD.base_ready,
        overview_ready = overview_ready - OLD.overview_ready WHERE state = OLD.state;
      INSERT INTO thumbnail_counts VALUES (NEW.state, 1, NEW.base_ready, NEW.overview_ready)
      ON CONFLICT(state) DO UPDATE SET total = total + 1,
        base_ready = base_ready + NEW.base_ready, overview_ready = overview_ready + NEW.overview_ready;
    END;
    CREATE TRIGGER IF NOT EXISTS thumbnail_file_deleted AFTER DELETE ON files BEGIN
      DELETE FROM thumbnail_jobs WHERE file_id = OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS thumbnail_source_changed AFTER UPDATE OF path, size, modified ON files
    WHEN NEW.path IS NOT OLD.path OR NEW.size IS NOT OLD.size OR NEW.modified IS NOT OLD.modified BEGIN
      UPDATE thumbnail_jobs SET token = lower(hex(randomblob(16))), path = NEW.path,
        size = NEW.size, modified = NEW.modified, source_size = NULL, source_mtime = NULL,
        state = 'pending', base_ready = 0, overview_ready = 0, reuse_cache = 0,
        attempts = 0, retry_at = 0, error = NULL, publication = NULL WHERE file_id = NEW.id;
    END;
  `);

  // Schema initialization runs before the background services start. Seed the
  // library denominator once, independently of the incremental job backfill;
  // subsequent file transactions maintain it without repeated library scans.
  db.transaction(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS thumbnail_library_totals (
      id INTEGER PRIMARY KEY CHECK (id = 1), total INTEGER NOT NULL
    )`);
    if (!db.prepare('SELECT 1 FROM thumbnail_library_totals WHERE id = 1').get()) {
      db.prepare(`INSERT INTO thumbnail_library_totals (id, total)
        SELECT 1, COUNT(*) FROM files WHERE file_type IN ('image', 'video')`).run();
    }
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS thumbnail_library_insert AFTER INSERT ON files
      WHEN NEW.file_type IN ('image', 'video') BEGIN
        UPDATE thumbnail_library_totals SET total = total + 1 WHERE id = 1;
      END;
      CREATE TRIGGER IF NOT EXISTS thumbnail_library_delete AFTER DELETE ON files
      WHEN OLD.file_type IN ('image', 'video') BEGIN
        UPDATE thumbnail_library_totals SET total = total - 1 WHERE id = 1;
      END;
      CREATE TRIGGER IF NOT EXISTS thumbnail_library_type_changed AFTER UPDATE OF file_type ON files
      WHEN NEW.file_type IS NOT OLD.file_type BEGIN
        UPDATE thumbnail_library_totals SET total = total
          + CASE WHEN NEW.file_type IN ('image', 'video') THEN 1 ELSE 0 END
          - CASE WHEN OLD.file_type IN ('image', 'video') THEN 1 ELSE 0 END WHERE id = 1;
        DELETE FROM thumbnail_jobs WHERE file_id = NEW.id
          AND (NEW.file_type IS NULL OR NEW.file_type NOT IN ('image', 'video'));
      END;
    `);

    db.exec(`CREATE TABLE IF NOT EXISTS thumbnail_backfill (
      id INTEGER PRIMARY KEY CHECK (id = 1), cursor INTEGER NOT NULL,
      pipeline_version INTEGER NOT NULL, generation INTEGER NOT NULL DEFAULT 0
    )`);
    if (!db.prepare('SELECT 1 FROM thumbnail_backfill WHERE id = 1').get()) {
      // Upgrade the existing service without reopening its already-ready prefix.
      // Stop at the first gap or unresolved job; priority work can exist beyond it.
      const { cursor } = db.prepare(`SELECT COALESCE(
        (SELECT f.id - 1 FROM files f LEFT JOIN thumbnail_jobs j ON j.file_id = f.id
          WHERE f.file_type IN ('image', 'video') AND (j.file_id IS NULL
            OR j.state <> 'ready' OR j.base_ready <> 1 OR j.overview_ready <> 1
            OR j.pipeline_version <> ? OR j.path IS NOT f.path
            OR j.size IS NOT f.size OR j.modified IS NOT f.modified)
          ORDER BY f.id LIMIT 1),
        (SELECT MAX(id) FROM files WHERE file_type IN ('image', 'video')), 0) AS cursor`)
        .get(PIPELINE_VERSION);
      db.prepare('INSERT INTO thumbnail_backfill (id, cursor, pipeline_version) VALUES (1, ?, ?)')
        .run(cursor, PIPELINE_VERSION);
    }
    db.prepare(`UPDATE thumbnail_backfill SET cursor = 0, pipeline_version = ?, generation = generation + 1
      WHERE id = 1 AND pipeline_version <> ?`).run(PIPELINE_VERSION, PIPELINE_VERSION);
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS thumbnail_backfill_insert AFTER INSERT ON files
      WHEN NEW.file_type IN ('image', 'video') BEGIN
        UPDATE thumbnail_backfill SET cursor = MIN(cursor, NEW.id - 1), generation = generation + 1
          WHERE id = 1;
      END;
      CREATE TRIGGER IF NOT EXISTS thumbnail_backfill_type_changed AFTER UPDATE OF file_type ON files
      WHEN NEW.file_type IN ('image', 'video')
        AND (OLD.file_type IS NULL OR OLD.file_type NOT IN ('image', 'video')) BEGIN
        UPDATE thumbnail_backfill SET cursor = MIN(cursor, NEW.id - 1), generation = generation + 1
          WHERE id = 1;
      END;
    `);
  })();
}

// Must run inside the same transaction as the file insert. A notification is
// only a latency hint; the durable queue also works after a missed wakeup.
function ensureThumbnailJob(db, file) {
  if (!['image', 'video'].includes(file.file_type)) return;
  const sourceKey = file.folder_path || require('node:path').dirname(file.path);
  db.prepare(`INSERT OR IGNORE INTO thumbnail_jobs
    (file_id, token, pipeline_version, path, size, modified, source_key, kind, state, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`).run(
    file.id, crypto.randomUUID(), PIPELINE_VERSION, file.path, file.size ?? null,
    file.modified ?? null, sourceKey, getThumbnailType(file.path) || 'unsupported', Date.now(),
  );
  db.prepare('INSERT OR IGNORE INTO thumbnail_sources (source_key, retry_at, failures) VALUES (?, 0, 0)').run(sourceKey);
}

module.exports = { PIPELINE_VERSION, ensureThumbnailSchema, ensureThumbnailJob };
