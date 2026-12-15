const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

function verifySqliteRuntime(db) {
  const runtime = db.prepare("SELECT sqlite_version() AS version, sqlite_source_id() AS sourceId").get();
  const parts = String(runtime.version).split(".").map(Number);
  const patched = parts.length === 3 && parts.every(Number.isInteger) &&
    (parts[0] > 3 || (parts[0] === 3 && (parts[1] > 51 || (parts[1] === 51 && parts[2] >= 3))));
  if (!patched || !/^\d{4}-\d{2}-\d{2} .+ [a-f0-9]{40,}/i.test(runtime.sourceId || "")) {
    const error = new Error(`Orbit requires SQLite 3.51.3 or later for WAL safety (loaded ${runtime.version}, ${runtime.sourceId}). Update the application before opening this library.`);
    error.code = "SQLITE_WAL_RUNTIME_UNSUPPORTED";
    throw error;
  }
  return runtime;
}

function storedJournalMode(dbPath) {
  let descriptor;
  try {
    descriptor = fs.openSync(dbPath, "r");
    const header = Buffer.alloc(20);
    const bytes = fs.readSync(descriptor, header, 0, header.length, 0);
    if (!bytes) return "rollback";
    if (bytes < 20 || header.toString("ascii", 0, 16) !== "SQLite format 3\0") return "unknown";
    if (header[18] === 2 && header[19] === 2) return "wal";
    return header[18] === 1 && header[19] === 1 ? "rollback" : "unknown";
  } catch (error) { if (error.code === "ENOENT") return "rollback"; throw error; }
  finally { if (descriptor !== undefined) fs.closeSync(descriptor); }
}

function inspectLibraryStorage(dbPath, { platform = process.platform,
  realpath = fs.realpathSync, statfs = fs.statfsSync, execute = execFileSync } = {}) {
  const directory = realpath(path.dirname(dbPath));
  if (platform === "win32") {
    const normalized = directory.replace(/^\\\\\?\\/, "");
    if (/^(?:\\\\|UNC\\)/i.test(normalized)) return { supported: false, reason: "Network library paths do not support SQLite WAL." };
    const drive = path.win32.parse(normalized).root.slice(0, 2);
    if (!/^[a-z]:$/i.test(drive)) return { supported: false, reason: "The library drive could not be verified as local." };
    try {
      const shell = path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe");
      const script = `$disk = Get-CimInstance Win32_LogicalDisk -Filter \"DeviceID='${drive}'\"; if ($null -eq $disk) { exit 1 }; [int]$disk.DriveType`;
      const driveType = Number(String(execute(shell, ["-NoProfile", "-NonInteractive", "-Command", script],
        { encoding: "utf8", windowsHide: true, timeout: 10000 })).trim());
      return { supported: [2, 3, 6].includes(driveType), driveType,
        reason: [2, 3, 6].includes(driveType) ? null : "The library is on a network or unsupported drive." };
    } catch { return { supported: false, reason: "The library drive could not be verified as local." }; }
  }
  if (platform === "darwin") {
    try {
      const output = String(execute("/bin/df", ["-P", directory], { encoding: "utf8", timeout: 5000 }));
      const device = output.trim().split("\n").at(-1).trim().split(/\s+/)[0];
      if (!/^\/dev\/disk[\w]+$/.test(device)) throw new Error("Not a local disk");
      const info = String(execute("/usr/sbin/diskutil", ["info", "-plist", device], { encoding: "utf8", timeout: 5000 }));
      const filesystem = info.match(/<key>FilesystemType<\/key>\s*<string>([^<]+)<\/string>/)?.[1];
      return { supported: ["apfs", "hfs", "exfat", "msdos"].includes(filesystem), filesystem,
        reason: ["apfs", "hfs", "exfat", "msdos"].includes(filesystem) ? null : "The library filesystem has not been verified for SQLite WAL." };
    } catch { return { supported: false, reason: "The library volume could not be verified as local." }; }
  }
  // Recognized local filesystem types. Unknown/FUSE/network filesystems retain
  // rollback mode; do not infer working shared-memory locks from a local path.
  try {
    const type = Number(statfs(directory).type) >>> 0;
    const local = new Set([0xef53, 0x58465342, 0x9123683e, 0x01021994, 0x794c7630, 0x2fc12fc1]);
    return { supported: local.has(type), filesystemType: type,
      reason: local.has(type) ? null : "The library filesystem has not been verified for SQLite WAL." };
  } catch { return { supported: false, reason: "The library filesystem could not be verified for SQLite WAL." }; }
}

function openWalLibrary({ dbPath, DatabaseClass, inspectStorage = inspectLibraryStorage, journalMode = "wal" }) {
  const probe = new DatabaseClass(":memory:");
  let runtime;
  try { runtime = verifySqliteRuntime(probe); } finally { probe.close(); }
  const priorHeader = storedJournalMode(dbPath);
  const storage = inspectStorage(dbPath);
  let db;
  try {
    const needsLocal = journalMode === "wal" || priorHeader === "wal";
    if (needsLocal && !storage.supported) throw Object.assign(new Error(storage.reason), { code: "WAL_STORAGE_UNSUPPORTED" });
    const stat = fs.lstatSync(dbPath, { throwIfNoEntry: false });
    if (needsLocal && stat?.isSymbolicLink()) throw Object.assign(new Error("A symlinked library database is not supported for WAL."), { code: "WAL_STORAGE_UNSUPPORTED" });
    db = new DatabaseClass(dbPath, { timeout: 100 });
    db.pragma("synchronous = FULL");
    const priorMode = db.pragma("journal_mode", { simple: true });
    if (!["wal", "delete"].includes(journalMode)) throw new Error("Invalid library journal policy.");
    const mode = db.pragma(`journal_mode = ${journalMode.toUpperCase()}`, { simple: true });
    if (mode !== journalMode) throw Object.assign(new Error(`Unable to set ${journalMode} mode (database remains in ${mode} mode).`), { code: "WAL_CONVERSION_FAILED" });
    return { db, info: { mode, priorMode, runtime, storage } };
  } catch (error) {
    let mode = priorHeader;
    try { if (db?.open) mode = db.pragma("journal_mode", { simple: true }); }
    finally { db?.close(); }
    error.startupInfo = { mode, runtime, storage, safeFallback: mode !== "wal" && mode !== "unknown" };
    throw error;
  }
}

module.exports = { verifySqliteRuntime, inspectLibraryStorage, storedJournalMode, openWalLibrary };
