const fs = require("fs/promises");
const path = require("path");
const { performance } = require("perf_hooks");
const Database = require("better-sqlite3");
const { LOCATION_METADATA_TABLE } = require("../location/location-schema");
const { OCR_INDEX_TABLE, OCR_METADATA_TABLE, OCR_FTS_TABLE } = require("../ocr/ocr-schema");
const faces = require("../facial-recognition/facial-recognition-schema");

// Match the existing Settings payload and payload-byte accounting. Index pages
// and other unassigned database space remain part of the UI's DB overhead.
const TABLE_GROUPS = [
  { key: "files", rowTable: "files", names: ["files"] },
  { key: "memories", rowTable: "memories", names: ["memories"] },
  { key: "tags", rowTable: "tags", names: ["tags"] },
  { key: "locations", rowTable: "locations", names: ["locations", LOCATION_METADATA_TABLE] },
  { key: "embeddings", rowTable: "embeddings", names: ["embeddings"] },
  { key: "text_recognition", rowTable: OCR_INDEX_TABLE,
    names: [OCR_INDEX_TABLE, OCR_METADATA_TABLE], prefix: `${OCR_FTS_TABLE}_` },
  { key: "facial_recognition", rowTable: faces.FACE_TABLE, names: [
    faces.FACE_METADATA_TABLE, faces.FACE_SCAN_TABLE, faces.FACE_TABLE, faces.PEOPLE_TABLE,
    faces.FACE_ASSIGNMENT_TABLE, faces.PERSON_REPRESENTATIVE_TABLE, faces.MANUAL_PERSON_TABLE,
    faces.MANUAL_PERSON_FACE_TABLE, faces.PERSON_EXCLUSION_TABLE, faces.FACE_SUGGESTION_TABLE,
    faces.IGNORED_FACE_TABLE, faces.HIDDEN_MANUAL_PERSON_TABLE,
  ] },
  { key: "removed_files", rowTable: "removed_files", names: ["removed_files"] },
];

const yieldTurn = () => new Promise((resolve) => setImmediate(resolve));
const busy = (error) => /^SQLITE_(BUSY|LOCKED)/.test(error.code || "");

async function optionalStat(filename) {
  try { return await fs.lstat(filename); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function directorySize(directory, checkCanceled) {
  let total = 0;
  const walk = async (current) => {
    // On Windows a junction can be reported as a directory by readdir's
    // Dirent. Check each directory itself before opening it, including roots.
    const stat = await optionalStat(current);
    if (!stat || stat.isSymbolicLink()) return;
    let handle;
    try { handle = await fs.opendir(current); }
    catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    let batch = [];
    const flush = async () => {
      total += (await Promise.all(batch.map(async (filename) => {
        const stat = await optionalStat(filename);
        return stat?.isFile() ? stat.size : 0;
      }))).reduce((sum, size) => sum + size, 0);
      batch = [];
    };
    // Streaming directory entries plus bounded metadata batches avoid a large
    // filename array or one pending promise per cached thumbnail.
    for await (const entry of handle) {
      checkCanceled();
      if (entry.isSymbolicLink()) continue;
      const filename = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await flush();
        await walk(filename);
      } else {
        batch.push(filename);
        if (batch.length === 8) await flush();
      }
    }
    await flush();
  };
  await walk(directory);
  return total;
}

async function collectStorageUsage(paths, { checkCanceled = () => {}, DatabaseClass = Database } = {}) {
  const started = performance.now();
  const timings = { countsMs: 0, dbstatMs: 0, maxReadMs: 0 };
  const warnings = [];
  let phaseStarted = performance.now();
  const thumbSize = await directorySize(paths.thumbsPath, checkCanceled);
  const resourcesSize = await directorySize(paths.resourcesPath, checkCanceled);
  timings.directoriesMs = performance.now() - phaseStarted;
  checkCanceled();
  const file = await optionalStat(paths.dbPath);
  let tables = Object.fromEntries(TABLE_GROUPS.map(({ key }) => [key, { rows: 0, bytes: 0 }]));
  const read = (query) => {
    const before = performance.now();
    try { return query(); }
    finally { timings.maxReadMs = Math.max(timings.maxReadMs, performance.now() - before); }
  };

  // Open only after traversal. Never keep a read transaction alive during
  // filesystem work, and close/release the connection before retry backoff.
  phaseStarted = performance.now();
  if (file) {
    for (let attempt = 0; ; attempt++) {
      let db;
      try {
        checkCanceled();
        db = new DatabaseClass(paths.dbPath, { readonly: true, fileMustExist: true, timeout: 25 });
        const inventory = new Set(read(() => db.prepare(
          "SELECT name FROM sqlite_schema WHERE type = 'table'",
        ).all()).map(({ name }) => name));
        const current = {};
        let before = performance.now();
        for (const group of TABLE_GROUPS) {
          checkCanceled();
          current[group.key] = { rows: inventory.has(group.rowTable)
            ? read(() => db.prepare(`SELECT COUNT(*) AS count FROM ${group.rowTable}`).get()).count : 0,
          bytes: 0 };
          await yieldTurn(); // Completed .get() releases its implicit read transaction.
        }
        timings.countsMs += performance.now() - before;
        const owners = new Map();
        for (const name of inventory) {
          const group = TABLE_GROUPS.find((candidate) => candidate.names.includes(name) ||
            (candidate.prefix && name.startsWith(candidate.prefix)));
          if (group) owners.set(name, group.key);
        }
        before = performance.now();
        if (owners.size) {
          try {
            checkCanceled();
            const names = [...owners.keys()];
            const rows = read(() => db.prepare(`
              SELECT name, SUM(payload) AS payload_bytes FROM dbstat
              WHERE aggregate = TRUE AND name IN (${names.map(() => "?").join(",")})
              GROUP BY name
            `).all(...names));
            for (const row of rows) current[owners.get(row.name)].bytes += row.payload_bytes ?? 0;
          } catch (error) {
            if (!/no such (?:table|module): (?:main\.)?dbstat\b/i.test(error.message)) throw error;
            warnings.push("Database table-size estimates are unavailable (dbstat is not installed).");
          }
        }
        timings.dbstatMs += performance.now() - before;
        tables = current;
        break;
      } catch (error) {
        if (!busy(error) || attempt >= 3) throw error;
      } finally { db?.close(); }
      await new Promise((resolve) => setTimeout(resolve, [50, 150, 500][attempt]));
    }
  }
  checkCanceled();
  timings.databaseMs = performance.now() - phaseStarted;
  // Sample physical files after the read connection closes. A retained WAL is
  // real storage even when all its pages have already been checkpointed.
  const [mainFile, wal, shm] = await Promise.all([
    optionalStat(paths.dbPath), optionalStat(`${paths.dbPath}-wal`), optionalStat(`${paths.dbPath}-shm`),
  ]);
  const dbFileSize = mainFile?.size ?? 0;
  const walSize = wal?.size ?? 0;
  const shmSize = shm?.size ?? 0;
  const dbSize = dbFileSize + walSize + shmSize;
  timings.totalMs = performance.now() - started;
  return {
    data: { appStorageUsed: dbSize + thumbSize + resourcesSize, dbSize, dbFileSize, walSize, shmSize,
      thumbSize, resourcesSize, tables },
    warnings, timings,
  };
}

module.exports = { collectStorageUsage, TABLE_GROUPS };
