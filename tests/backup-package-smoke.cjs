// Run with Node and a freshly built electron-builder win-unpacked directory.
// Every database and archive is disposable; no installed profile is opened.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createRequire } = require("node:module");

if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process");
  assert.ok(process.argv[2], "Pass a fresh win-unpacked directory");
  const packed = path.resolve(process.argv[2]);
  const result = spawnSync(path.join(packed, "Orbit.exe"), [__filename, packed], {
    encoding: "utf8", windowsHide: true, timeout: 90_000,
    cwd: path.dirname(packed),
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  process.stdout.write(result.stdout || "");
  process.stderr.write(result.stderr || "");
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}

async function run() {
  const archive = path.join(path.resolve(process.argv[2]), "resources", "app.asar");
  const requirePacked = createRequire(path.join(archive, "package.json"));
  const { BackupService } = requirePacked(path.join(archive, "services/backup/backup-service.js"));
  const Database = requirePacked("better-sqlite3");
  const AdmZip = requirePacked("adm-zip");
  for (const filename of ["services/backup/backup-worker.js", "services/backup/backup-ipc.js"]) await fs.access(path.join(archive, filename));
  for (const filename of ["STORAGE_USAGE_PLAN.md", "tests/backup.test.cjs", "tests/backup-package-smoke.cjs"]) {
    await assert.rejects(fs.access(path.join(archive, filename)));
  }
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-backup-package-"));
  const results = [];
  try {
    for (const mode of ["DELETE", "WAL"]) {
      const root = path.join(directory, mode);
      await fs.mkdir(root);
      const dbPath = path.join(root, "orbit-index.db");
      const configPath = path.join(root, "config.json");
      await fs.writeFile(configPath, JSON.stringify({ username: "Packaged backup" }));
      const db = new Database(dbPath);
      const service = new BackupService({ dbPath, configPath, tempRoot: root });
      let restored;
      try {
        const runtime = db.prepare("SELECT sqlite_version() AS version, sqlite_source_id() AS sourceId").get();
        assert.equal(runtime.version, "3.51.3", "package must load the rebuilt SQLite module");
        db.pragma(`journal_mode = ${mode}`);
        db.pragma("wal_autocheckpoint = 0");
        db.exec("CREATE TABLE user_data (id INTEGER PRIMARY KEY, name TEXT, payload BLOB)");
        if (mode === "WAL") db.pragma("wal_checkpoint(TRUNCATE)");
        db.prepare("INSERT INTO user_data VALUES (7, 'Latest committed tag', zeroblob(131072))").run();
        const preview = await service.preview();
        if (mode === "WAL") assert.ok(preview.dbSize > (await fs.stat(dbPath)).size);
        const destination = path.join(root, "backup é.zip");
        await service.create(destination);
        const zip = new AdmZip(destination);
        assert.deepEqual(zip.getEntries().map((entry) => entry.entryName).sort(), ["config.json", "orbit-index.db"]);
        const restoredPath = path.join(root, "restored.db");
        await fs.writeFile(restoredPath, zip.readFile("orbit-index.db"));
        restored = new Database(restoredPath, { readonly: true, fileMustExist: true });
        assert.equal(restored.prepare("SELECT name FROM user_data WHERE id = 7").get().name, "Latest committed tag");
        assert.equal(restored.pragma("integrity_check", { simple: true }), "ok");
        assert.equal(restored.pragma("journal_mode", { simple: true }), "delete");
        assert.equal(db.pragma("journal_mode", { simple: true }), mode.toLowerCase());
        assert.ok(!(await fs.readdir(root)).some((name) => /^(orbit-backup-|\.orbit-backup-)/.test(name)));
        results.push({ mode, ...runtime, restored: true });
      } finally {
        await service.stop();
        restored?.close();
        db.close();
      }
    }
    console.log(JSON.stringify({ packaged: true, driver: requirePacked("better-sqlite3/package.json").version,
      workers: "app.asar", results }));
  } finally {
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("orbit-backup-package-"));
    await fs.rm(directory, { recursive: true, force: true });
  }
}

run().catch((error) => { console.error(error); process.exitCode = 1; });
