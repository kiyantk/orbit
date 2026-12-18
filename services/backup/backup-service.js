const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { randomUUID } = require("crypto");
const { fork } = require("child_process");

class BackupService {
  constructor({ dbPath, configPath, tempRoot = os.tmpdir(), forkProcess = fork,
    timeoutMs = 15 * 60 * 1000, shutdownGraceMs = 2000, maintenance }) {
    this.maintenance = maintenance;
    this.dbPath = path.resolve(dbPath);
    this.configPath = path.resolve(configPath);
    this.tempRoot = path.resolve(tempRoot);
    this.forkProcess = forkProcess;
    this.timeoutMs = timeoutMs;
    this.shutdownGraceMs = shutdownGraceMs;
    this.tasks = new Set();
    this.queue = Promise.resolve();
    this.stopped = false;
    this.stopPromise = null;
  }

  preview() {
    return this.run("preview");
  }

  create(filePath) {
    if (typeof filePath !== "string" || !path.isAbsolute(filePath)) {
      return Promise.reject(new Error("Choose an absolute backup destination."));
    }
    const destination = path.resolve(filePath);
    const normalize = (filename) => process.platform === "win32"
      ? filename.toLowerCase() : filename;
    const protectedPaths = [this.dbPath, this.configPath,
      `${this.dbPath}-wal`, `${this.dbPath}-shm`, `${this.dbPath}-journal`];
    if (protectedPaths.some((filename) => normalize(filename) === normalize(destination))) {
      return Promise.reject(new Error("The backup cannot replace an application data file."));
    }
    return this.run("create", destination);
  }

  async run(operation, filePath) {
    if (this.stopped) throw new Error("Backup service is shutting down.");
    const task = { cancelReason: null, cancel: null };
    this.tasks.add(task);
    // Archive compression can use substantial memory; keep it to one worker.
    task.done = this.queue.then(() => this.maintenance
      ? this.maintenance.run(() => this.runTask(task, operation, filePath))
      : this.runTask(task, operation, filePath));
    this.queue = task.done.catch(() => {});
    try {
      return await task.done;
    } finally {
      this.tasks.delete(task);
    }
  }

  async runTask(task, operation, filePath) {
    if (task.cancelReason) throw task.cancelReason;
    let tempDirectory;
    let stagingPath;
    try {
      if (operation === "create") {
        tempDirectory = await fs.mkdtemp(path.join(this.tempRoot, "orbit-backup-"));
        stagingPath = path.join(path.dirname(filePath), `.orbit-backup-${randomUUID()}.tmp`);
      }
      if (task.cancelReason) throw task.cancelReason;

      return await new Promise((resolve, reject) => {
        // Isolate native SQLite calls: terminating a thread inside the addon
        // can abort its host process. Killing this read-only child cannot abort
        // Electron, and the OS releases its handles before cleanup.
        const worker = this.forkProcess(path.join(__dirname, "backup-worker.js"), [], {
          stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true,
          env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        });
        let result;
        let failure;
        let terminationTimer;
        task.cancel = (error) => {
          if (task.cancelReason) return;
          task.cancelReason = error;
          try { worker.send({ type: "cancel" }, () => {}); } catch {}
          terminationTimer = setTimeout(() => {
            worker.kill();
          }, this.shutdownGraceMs);
        };
        const timeout = setTimeout(() => {
          task.cancel(new Error("The backup operation timed out. Please try again."));
        }, this.timeoutMs);

        let stderr = "";
        worker.stderr?.on("data", (data) => { stderr = (stderr + data.toString()).slice(-8192); });
        worker.on("message", (message) => {
          if (message.type === "ready") {
            if (!task.cancelReason) worker.send({
              type: "start", operation, dbPath: this.dbPath, configPath: this.configPath,
              filePath, tempDirectory, stagingPath,
            }, (error) => {
              if (error) { failure = error; worker.kill(); }
            });
            return;
          }
          if (message.type !== "result") return;
          if (message.success) result = message.result;
          else failure = Object.assign(new Error(message.error || "Backup process failed."), {
            code: message.code,
          });
        });
        worker.once("error", (error) => { failure = error; });
        worker.once("close", (code) => {
          clearTimeout(timeout);
          clearTimeout(terminationTimer);
          task.cancel = null;
          // Wait for close, not just a result message: SQLite handles must be closed
          // before removing snapshots, especially on Windows.
          if (task.cancelReason || failure || code !== 0 || !result) {
            reject(task.cancelReason || failure || new Error(`Backup process exited (${code}). ${stderr.trim()}`));
          } else resolve(result);
        });
      });
    } finally {
      // These paths are created by this service, never supplied by the renderer.
      try {
        if (stagingPath) await fs.rm(stagingPath, { force: true });
      } finally {
        if (tempDirectory) {
          if (path.dirname(tempDirectory) !== this.tempRoot ||
              !path.basename(tempDirectory).startsWith("orbit-backup-")) {
            throw new Error("Unexpected backup temporary directory.");
          }
          await fs.rm(tempDirectory, { recursive: true, force: true });
        }
      }
    }
  }

  stop() {
    if (this.stopPromise) return this.stopPromise;
    this.stopped = true;
    const error = new Error("Backup canceled because Orbit is shutting down.");
    for (const task of this.tasks) {
      if (task.cancel) task.cancel(error);
      else task.cancelReason = error;
    }
    this.stopPromise = Promise.allSettled([...this.tasks].map((task) => task.done));
    return this.stopPromise;
  }
}

module.exports = { BackupService };
