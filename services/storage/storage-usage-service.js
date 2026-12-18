const path = require("path");
const { fork } = require("child_process");

class StorageUsageService {
  constructor({ dbPath, thumbsPath, resourcesPath, forkProcess = fork,
    timeoutMs = 15 * 60 * 1000, shutdownGraceMs = 1000,
    startupDelayMs = 30 * 1000, refreshIntervalMs = 60 * 60 * 1000,
    now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, onChange = () => {}, maintenance }) {
    this.maintenance = maintenance;
    this.paths = Object.fromEntries(Object.entries({ dbPath, thumbsPath, resourcesPath })
      .map(([key, value]) => [key, path.resolve(value)]));
    this.forkProcess = forkProcess;
    this.timeoutMs = timeoutMs;
    this.shutdownGraceMs = shutdownGraceMs;
    this.startupDelayMs = startupDelayMs;
    this.refreshIntervalMs = refreshIntervalMs;
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.onChange = onChange;
    this.snapshot = null;
    this.warnings = [];
    this.timings = null;
    this.lastError = null;
    this.refreshing = false;
    this.updatedAt = null;
    this.lastAttemptAt = null;
    this.revision = 0;
    this.started = false;
    this.nextDueAt = null;
    this.timer = null;
    this.inFlight = null;
    this.cancelActive = null;
    this.stopped = false;
    this.stopPromise = null;
  }

  getState() {
    return {
      data: this.snapshot, refreshing: this.refreshing, updatedAt: this.updatedAt,
      lastAttemptAt: this.lastAttemptAt, error: this.lastError,
      warnings: [...this.warnings], revision: this.revision,
    };
  }

  publish() {
    this.revision++;
    try { this.onChange(this.getState()); }
    catch (error) { console.warn("Unable to publish storage usage state:", error); }
  }

  start() {
    if (this.started || this.stopped) return;
    this.started = true;
    if (this.nextDueAt === null && !this.inFlight) {
      this.nextDueAt = this.now() + this.startupDelayMs;
    }
    this.armTimer();
  }

  clearSchedule() {
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
  }

  armTimer() {
    this.clearSchedule();
    if (!this.started || this.stopped || this.inFlight || this.nextDueAt === null) return;
    this.timer = this.setTimer(() => {
      this.timer = null;
      // Recheck the deadline in case the wall clock moved backwards.
      if (this.now() < this.nextDueAt) this.armTimer();
      else this.refresh().catch(() => {}); // Failure is retained in public state.
    }, Math.max(0, this.nextDueAt - this.now()));
  }

  handleResume() {
    if (!this.started || this.stopped || this.inFlight) return;
    if (this.nextDueAt !== null && this.now() >= this.nextDueAt) {
      this.refresh().catch(() => {});
    } else this.armTimer();
  }

  refresh() {
    if (this.stopped) return Promise.reject(new Error("Storage usage service is shutting down."));
    if (this.inFlight) return this.inFlight;
    this.clearSchedule();
    this.nextDueAt = null;
    this.refreshing = true;
    this.lastAttemptAt = this.now();
    this.lastError = null;
    this.inFlight = this.load().then((result) => {
      if (this.stopped) throw new Error("Storage usage refresh canceled during shutdown.");
      this.snapshot = result.data;
      this.warnings = result.warnings;
      this.timings = result.timings;
      this.lastError = null;
      this.updatedAt = this.now();
      return this.snapshot;
    }, (error) => {
      if (!this.stopped) this.lastError = error.message;
      throw error;
    }).finally(() => {
      this.inFlight = null;
      this.refreshing = false;
      if (!this.stopped) {
        // Both failure and success get one next deadline. A manual attempt
        // also satisfies any pending startup/hourly refresh.
        this.nextDueAt = this.now() + this.refreshIntervalMs;
        this.armTimer();
        this.publish();
      }
    });
    this.publish();
    return this.inFlight;
  }

  load() {
    if (this.maintenance) return this.maintenance.run(() => {
      if (this.stopped) throw new Error("Storage usage service is shutting down.");
      return this.loadWorker();
    });
    return this.loadWorker();
  }

  loadWorker() {
    return new Promise((resolve, reject) => {
      // Use W1's process isolation: a forced stop during native SQLite work
      // must not terminate a thread inside Electron's own process.
      const worker = this.forkProcess(path.join(__dirname, "storage-usage-worker.js"), [], {
        stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      });
      let result;
      let failure;
      let canceled;
      let terminationTimer;
      let stderr = "";
      const cancel = (error) => {
        if (canceled) return;
        canceled = error;
        try { worker.send({ type: "cancel" }, () => {}); } catch {}
        terminationTimer = this.setTimer(() => worker.kill(), this.shutdownGraceMs);
      };
      this.cancelActive = cancel;
      const timer = this.setTimer(() => {
        cancel(new Error("Storage usage refresh timed out."));
      }, this.timeoutMs);
      worker.stderr?.on("data", (data) => { stderr = (stderr + data.toString()).slice(-8192); });
      worker.on("message", (message) => {
        if (message.type === "ready") {
          if (!canceled) worker.send({ type: "start", paths: this.paths }, (error) => {
            if (error) { failure = error; worker.kill(); }
          });
        } else if (message.type === "result") {
          if (message.success) result = message.result;
          else failure = Object.assign(new Error(message.error || "Storage usage process failed."), {
            code: message.code,
          });
        }
      });
      worker.once("error", (error) => { failure = error; });
      worker.once("close", (code) => {
        this.clearTimer(timer);
        if (terminationTimer !== undefined) this.clearTimer(terminationTimer);
        this.cancelActive = null;
        if (canceled || failure || code !== 0 || !result) {
          reject(canceled || failure || new Error(`Storage usage process exited (${code}). ${stderr.trim()}`));
        } else resolve(result);
      });
    });
  }

  stop() {
    if (this.stopped) return this.stopPromise;
    this.stopped = true;
    this.clearSchedule();
    this.nextDueAt = null;
    this.refreshing = false;
    this.revision++;
    this.cancelActive?.(new Error("Storage usage refresh canceled during shutdown."));
    this.stopPromise = this.inFlight?.catch(() => {}) ?? Promise.resolve();
    return this.stopPromise;
  }
}

module.exports = { StorageUsageService };
