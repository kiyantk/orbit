const path = require("node:path");
const { fork } = require("node:child_process");

class DatabaseCheckpointService {
  constructor({ dbPath, maintenance, forkProcess = fork, intervalMs = 30000,
    operationTimeoutMs = 5000, startupTimeoutMs = operationTimeoutMs, restartDelayMs = 5000, activateWAL = false, journalMode = null,
    writeThreshold = 1000, writeIntervalMs = 5000,
    growthThresholdBytes = 64 * 1024 * 1024, incompleteLimit = 3,
    stalledMs = 60000, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
    onChange = () => {} }) {
    this.dbPath = path.resolve(dbPath);
    this.maintenance = maintenance;
    this.forkProcess = forkProcess;
    Object.assign(this, { intervalMs, operationTimeoutMs, startupTimeoutMs, restartDelayMs, activateWAL, journalMode, writeThreshold, writeIntervalMs,
      growthThresholdBytes, incompleteLimit, stalledMs, now, setTimer, clearTimer, onChange });
    this.worker = null;
    this.ready = false;
    this.stopped = false;
    this.startPromise = null;
    this.inFlight = null;
    this.pending = null;
    this.nextId = 0;
    this.timer = null;
    this.restartTimer = null;
    this.incompleteTicks = 0;
    this.growthTicks = 0;
    this.lastProgressAt = now();
    this.lastResetAt = now();
    this.last = null;
    this.error = null;
    this.stopPromise = null;
    this.startupInfo = null;
    this.pendingWrites = 0;
    this.lastAttemptAt = null;
    this.timerAt = null;
  }

  getState() {
    return { ready: this.ready, managed: this.maintenance.managedCheckpoints,
      refreshing: !!this.inFlight, error: this.error, last: this.last,
      incompleteTicks: this.incompleteTicks, lastProgressAt: this.lastProgressAt,
      growthTicks: this.growthTicks, lastResetAt: this.lastResetAt,
      startupInfo: this.startupInfo, pendingWrites: this.pendingWrites, lastAttemptAt: this.lastAttemptAt,
      lastGap: this.maintenance.lastGap };
  }

  setCoordinator(coordinator) {
    if (coordinator.maintenance !== this.maintenance) throw new Error("Checkpoint admission must match the indexing coordinator.");
    this.coordinator = coordinator;
  }

  withGap(task) {
    return this.coordinator ? this.coordinator.withMaintenanceGap(task) : this.maintenance.withGap(task);
  }

  publish() {
    try { this.onChange(this.getState()); }
    catch (error) { console.warn("Checkpoint diagnostics listener failed:", error); }
  }

  start() {
    if (this.stopped) return Promise.reject(new Error("Checkpoint owner is stopped."));
    if (this.startPromise) return this.startPromise;
    this.startPromise = new Promise((resolve, reject) => {
      const worker = this.forkProcess(path.join(__dirname, "database-checkpoint-worker.js"), [], {
        stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      });
      this.worker = worker;
      let startupError;
      let stderr = "";
      let ready = false;
      let rollbackInfo;
      const timeout = this.setTimer(() => {
        startupError = new Error("Checkpoint owner startup timed out.");
        worker.kill();
      }, this.startupTimeoutMs);
      worker.stderr?.on("data", data => { stderr = (stderr + data.toString()).slice(-2048); });
      worker.on("error", error => { startupError = error; });
      worker.on("message", message => {
        if (message.type === "rollback-ready") {
          rollbackInfo = this.startupInfo = message.info;
          this.stopped = true;
        } else if (message.type === "ready" && !this.stopped) {
          this.clearTimer(timeout);
          ready = this.ready = true;
          this.startupInfo = { ...this.startupInfo, ...message.info };
          this.error = null;
          this.maintenance.setManagedCheckpoints(true);
          this.schedule();
          this.publish();
          resolve(this.startupInfo);
        } else if (message.type === "failure" && !ready) {
          startupError = Object.assign(new Error(message.error), { code: message.code, startupInfo: message.startupInfo });
        } else if ((message.type === "result" || message.type === "failure") && message.id === this.pending?.id) {
          const pending = this.pending;
          this.pending = null;
          this.clearTimer(pending.timer);
          if (message.type === "result") pending.resolve(message.result);
          else pending.reject(Object.assign(new Error(message.error), { code: message.code }));
        }
      });
      // Closure, rather than a message or kill request, proves native work and
      // its locks have ended before a maintenance gap may release admission.
      this.workerClosed = new Promise(closed => worker.once("close", () => {
        this.clearTimer(timeout);
        this.clearTimer(this.timer);
        this.timer = null;
        this.ready = false;
        this.worker = null;
        this.startPromise = null;
        this.maintenance.setManagedCheckpoints(false);
        const error = startupError || new Error(stderr || "Checkpoint owner exited.");
        if (this.pending) {
          this.clearTimer(this.pending.timer);
          this.pending.reject(this.pending.failure || error);
          this.pending = null;
        }
        if (!ready) { if (rollbackInfo) resolve(rollbackInfo); else reject(error); }
        if (!this.stopped) {
          this.error = error.message;
          this.restartTimer = this.setTimer(() => {
            this.restartTimer = null;
            this.start().catch(() => {});
          }, this.restartDelayMs);
        }
        this.publish();
        closed();
      }));
      // Replacement owners verify the established mode; only controlled first
      // startup may convert it, before any application connection opens.
      worker.send({ type: "start", dbPath: this.dbPath, activateWAL: this.activateWAL && !this.startupInfo,
        journalMode: this.journalMode }, error => {
        if (error) { startupError = error; worker.kill(); }
      });
    });
    return this.startPromise;
  }

  schedule(delayMs = this.intervalMs) {
    this.clearTimer(this.timer);
    if (this.stopped || !this.ready) return;
    this.timerAt = this.now() + delayMs;
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.timerAt = null;
      // A write-triggered timer must not inherit the writer's still-active
      // permit: maintenance would otherwise try to drain its own caller.
      this.maintenance.detached(() => this.request()).catch(() => {});
    }, delayMs);
  }

  // Writers can coalesce a wakeup without performing a main-thread checkpoint.
  wake() { if (!this.inFlight && this.ready) this.schedule(0); }

  noteWrites(changes) {
    if (!Number.isSafeInteger(changes) || changes < 0 || this.stopped) return;
    this.pendingWrites = Math.min(1_000_000, this.pendingWrites + changes);
    if (!this.ready || this.inFlight || this.pendingWrites < this.writeThreshold) return;
    const delay = this.lastAttemptAt === null ? 0 : Math.max(0, this.lastAttemptAt + this.writeIntervalMs - this.now());
    if (this.timerAt === null || this.now() + delay < this.timerAt) this.schedule(delay);
  }

  perform(mode) {
    if (!this.ready || !this.worker) return Promise.reject(new Error("Checkpoint owner is unavailable."));
    const worker = this.worker;
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const pending = { id, resolve, reject, timer: null };
      this.pending = pending;
      pending.timer = this.setTimer(() => {
        pending.failure = new Error("Checkpoint operation timed out.");
        worker.kill(); // The close handler settles the operation.
      }, this.operationTimeoutMs);
      worker.send({ type: "checkpoint", id, mode }, error => {
        if (error && this.pending === pending) { pending.failure = error; worker.kill(); }
      });
    });
  }

  request({ forceGap = false, truncate = false } = {}) {
    if (this.stopped) return Promise.reject(new Error("Checkpoint owner is stopped."));
    if (this.inFlight) return this.inFlight;
    this.clearTimer(this.timer);
    this.timer = null;
    this.timerAt = null;
    this.pendingWrites = 0;
    this.lastAttemptAt = this.now();
    this.inFlight = (async () => {
      try {
        await this.start();
        let result = await this.perform("PASSIVE");
        const complete = result.log >= 0 && result.checkpointed >= result.log;
        if (this.last && result.log < this.last.log) {
          this.lastResetAt = this.now();
          this.growthTicks = 0;
        } else if (this.last && result.log > this.last.log && result.walSize > this.last.walSize) {
          this.growthTicks++;
        }
        const progress = complete || (this.last && result.checkpointed > this.last.checkpointed);
        if (progress) this.lastProgressAt = this.now();
        this.incompleteTicks = complete ? 0 : this.incompleteTicks + 1;
        // Full passive progress does not prove WAL reset/reuse: overlapping
        // readers can permit copying every page while preventing a reset.
        const stalled = result.walSize >= this.growthThresholdBytes && (
          (this.incompleteTicks >= this.incompleteLimit && this.now() - this.lastProgressAt >= this.stalledMs) ||
          (this.growthTicks >= this.incompleteLimit && this.now() - this.lastResetAt >= this.stalledMs));
        this.last = result;
        if (forceGap || stalled) {
          result = await this.withGap(() => this.perform(truncate ? "TRUNCATE" : "RESTART"));
          this.last = result;
          if (!result.busy && result.log >= 0 && result.checkpointed >= result.log) {
            this.incompleteTicks = 0;
            this.growthTicks = 0;
            this.lastProgressAt = this.now();
            this.lastResetAt = this.now();
          } else throw new Error("Checkpoint reset is still blocked by a reader outside the maintenance gap.");
        }
        this.error = null;
        if (this.ready) this.maintenance.setManagedCheckpoints(true);
        return result;
      } catch (error) {
        this.error = error.message;
        // A live but failing owner is also degraded: ordinary writes must
        // regain automatic checkpoints instead of growing an unchecked WAL.
        this.maintenance.setManagedCheckpoints(false);
        throw error;
      } finally {
        this.inFlight = null;
        this.schedule();
        this.noteWrites(0);
        this.publish();
      }
    })();
    return this.inFlight;
  }

  quiesce() {
    this.stopped = true;
    this.clearTimer(this.timer);
    this.clearTimer(this.restartTimer);
    this.timer = this.restartTimer = null;
    return this.inFlight?.catch(() => {}) ?? Promise.resolve();
  }

  stop({ finalCheckpoint = false } = {}) {
    if (this.stopPromise) return this.stopPromise;
    const drained = this.quiesce();
    this.stopPromise = (async () => {
      try {
        await drained;
        if (finalCheckpoint && this.ready) {
          try {
            this.last = await this.withGap(() => this.perform("TRUNCATE"));
            if (this.last.busy) this.error = "Final checkpoint was busy; WAL retained for recovery.";
          } catch (error) { this.error = error.message; }
        }
        if (this.worker) {
          const worker = this.worker;
          const kill = this.setTimer(() => worker.kill(), this.operationTimeoutMs);
          try {
            worker.send({ type: "stop" }, error => { if (error) worker.kill(); });
            await this.workerClosed;
          } finally { this.clearTimer(kill); }
        }
      } finally {
        this.maintenance.setManagedCheckpoints(false);
        this.publish();
      }
    })();
    return this.stopPromise;
  }
}

module.exports = { DatabaseCheckpointService };
