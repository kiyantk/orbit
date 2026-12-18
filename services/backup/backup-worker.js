const fs = require("fs/promises");
const path = require("path");
const Database = require("better-sqlite3");
const AdmZip = require("adm-zip");

let canceled = false;

function checkCanceled() {
  if (canceled) throw new Error("Backup canceled.");
}

async function optionalStat(filename) {
  try { return await fs.stat(filename); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function collect(workerData) {
  const { operation, dbPath, configPath, tempDirectory, stagingPath, filePath } = workerData;
  if (operation !== "preview" && operation !== "create") {
    throw new Error("Unknown backup operation.");
  }
  const configStat = await optionalStat(configPath);
  const databaseStat = await optionalStat(dbPath);
  checkCanceled();
  let source;
  let snapshotPath;
  let dbSize = 0;
  try {
    if (databaseStat) {
      source = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 100 });
      // Logical size includes pages still in WAL and estimates the uncompressed
      // standalone snapshot, rather than measuring just the live main file.
      dbSize = source.pragma("page_count", { simple: true }) *
        source.pragma("page_size", { simple: true });
      if (operation === "create") {
        snapshotPath = path.join(tempDirectory, path.basename(dbPath));
        await source.backup(snapshotPath, {
          progress() { checkCanceled(); return 128; },
        });
      }
    }
  } finally {
    source?.close();
  }
  checkCanceled();
  const configSize = configStat?.size ?? 0;
  if (operation === "preview") return { configSize, dbSize, totalSize: configSize + dbSize };

  if (snapshotPath) {
    const snapshot = new Database(snapshotPath, { fileMustExist: true });
    try {
      // Only the disposable snapshot changes mode. The archive must be usable
      // on its own, without any transient snapshot -wal/-shm files.
      if (snapshot.pragma("journal_mode = DELETE", { simple: true }) !== "delete") {
        throw new Error("Unable to finish the standalone database snapshot.");
      }
    } finally {
      snapshot.close();
    }
  }
  const zip = new AdmZip();
  if (configStat) zip.addFile(path.basename(configPath), await fs.readFile(configPath));
  if (snapshotPath) zip.addLocalFile(snapshotPath);
  checkCanceled();
  // Compression and file I/O remain in this worker. Publish on the destination
  // filesystem only after the archive is complete, retaining an older backup
  // if snapshotting/compression/writing fails.
  await fs.writeFile(stagingPath, zip.toBuffer(), { flag: "wx" });
  checkCanceled();
  await fs.rename(stagingPath, filePath);
  return { filePath };
}

let started = false;
process.on("message", (message) => {
  if (message.type === "cancel") canceled = true;
  if (message.type !== "start" || started) return;
  started = true;
  const finish = (result) => {
    if (process.connected) process.send({ type: "result", ...result }, () => {
      if (process.connected) process.disconnect();
    });
  };
  collect(message).then(
    (result) => finish({ success: true, result }),
    (error) => finish({ success: false, error: error.message, code: error.code }),
  );
});
process.send({ type: "ready" });
