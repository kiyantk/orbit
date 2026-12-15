const Database = require("better-sqlite3");
const fs = require("node:fs");
const { openWalLibrary, verifySqliteRuntime } = require("./database-policy");
let db;
let dbPath;
function size(file) {
  try { return fs.statSync(file).size; }
  catch (error) { if (error.code === "ENOENT") return 0; throw error; }
}
process.on("message", message => {
  try {
    if (message.type === "start") {
      dbPath = message.dbPath;
      let info;
      if (message.activateWAL || message.journalMode === "delete") {
        const opened = openWalLibrary({ dbPath, DatabaseClass: Database,
          journalMode: message.journalMode === "delete" ? "delete" : "wal" });
        db = opened.db;
        info = opened.info;
        if (info.mode === "delete") {
          db.close(); db = null;
          process.send({ type: "rollback-ready", info }, () => process.disconnect());
          return;
        }
      } else {
        db = new Database(dbPath, { fileMustExist: true, timeout: 0 });
        info = { runtime: verifySqliteRuntime(db) };
      }
      const mode = db.pragma("journal_mode", { simple: true });
      if (mode !== "wal") throw new Error("Checkpoint owner requires an existing WAL database.");
      db.pragma("synchronous = FULL");
      db.pragma("wal_autocheckpoint = 0");
      db.pragma("busy_timeout = 0");
      process.send({ type: "ready", info: { ...info, mode } });
    } else if (message.type === "checkpoint") {
      if (!["PASSIVE", "RESTART", "TRUNCATE"].includes(message.mode)) throw new Error("Invalid checkpoint mode.");
      const started = performance.now();
      const result = db.pragma(`wal_checkpoint(${message.mode})`)[0];
      process.send({ type: "result", id: message.id, result: { ...result,
        mode: message.mode, durationMs: performance.now() - started,
        walSize: size(`${dbPath}-wal`), shmSize: size(`${dbPath}-shm`) } });
    } else if (message.type === "stop") {
      db?.close(); db = null;
      process.disconnect();
    }
  } catch (error) {
    process.send?.({ type: "failure", id: message.id, error: error.message, code: error.code, startupInfo: error.startupInfo });
    if (message.type === "start") { db?.close(); db = null; process.disconnect(); }
  }
});
process.on("disconnect", () => { try { db?.close(); } finally { process.exit(0); } });
