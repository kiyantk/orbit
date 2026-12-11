// Read-only, bounded queue inspection. Never opens source media or changes the
// library; reports IDs/counts and local cache sizes without source filenames.
if (!process.versions.electron) {
  const { spawnSync } = require('node:child_process');
  const result = spawnSync(require('electron'), [__filename, ...process.argv.slice(2)], {
    stdio: 'inherit', windowsHide: true, timeout: 15_000,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}
const path = require('node:path');
const fs = require('node:fs');
const Database = require('better-sqlite3');
const filename = path.resolve(process.argv[2]);
const db = new Database(filename, { readonly: true, fileMustExist: true, timeout: 0 });
try {
  db.pragma('query_only = ON');
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'thumbnail_%'").all().map(row => row.name));
  const counts = tables.has('thumbnail_counts') ? db.prepare('SELECT * FROM thumbnail_counts').all() : [];
  const last = tables.has('thumbnail_jobs') ? db.prepare(`SELECT file_id, state, base_ready, overview_ready, attempts,
    retry_at, updated_at FROM thumbnail_jobs ORDER BY file_id DESC LIMIT 8`).all() : [];
  const active = tables.has('thumbnail_jobs') ? db.prepare(`SELECT file_id, state, attempts, retry_at, updated_at, error
    FROM thumbnail_jobs WHERE state = 'processing' ORDER BY file_id LIMIT 16`).all() : [];
  const backfill = tables.has('thumbnail_backfill')
    ? db.prepare('SELECT cursor, pipeline_version, generation FROM thumbnail_backfill WHERE id = 1').get() : null;
  const next = db.prepare(`SELECT id, file_type FROM files WHERE id > ? AND file_type IN ('image', 'video')
    ORDER BY id LIMIT 64`).all(backfill?.cursor ?? last[0]?.file_id ?? 0);
  const cacheSize = (id, suffix) => {
    try { return fs.statSync(path.join(path.dirname(filename), 'thumbnails', `${id}${suffix}.jpg`)).size; }
    catch (error) { return error.code; }
  };
  console.log(JSON.stringify({
    readAt: new Date().toISOString(),
    counts, last, active, backfill,
    total: tables.has('thumbnail_library_totals') ? db.prepare('SELECT total FROM thumbnail_library_totals').get()?.total : null,
    paused: tables.has('thumbnail_settings') ? db.prepare("SELECT value FROM thumbnail_settings WHERE key = 'paused'").get()?.value : null,
    sourceBackoffs: tables.has('thumbnail_sources') ? db.prepare('SELECT retry_at, failures, served_at FROM thumbnail_sources ORDER BY retry_at DESC LIMIT 8').all() : [],
    next: next.slice(0, 4).map(row => ({ ...row, baseBytes: cacheSize(row.id, '_thumb'), overviewBytes: cacheSize(row.id, '_thumb_64') })),
  }, null, 2));
} finally { db.close(); }
