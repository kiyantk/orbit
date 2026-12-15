const { AsyncLocalStorage } = require("node:async_hooks");
const { observeDatabaseWrites } = require("./database-write-observer");

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// Main-process admission is asynchronous. Worker slots acknowledge quiescence
// atomically at SQLite call/transaction boundaries, independently of inference.
class DatabaseMaintenance {
  constructor({ drainTimeoutMs = 5000, now = Date.now } = {}) {
    this.drainTimeoutMs = drainTimeoutMs;
    this.now = now;
    this.context = new AsyncLocalStorage();
    this.active = new Set();
    this.workers = new Set();
    this.closed = false;
    this.workersClosed = false;
    this.stopped = false;
    this.waiters = [];
    this.gap = null;
    this.managedCheckpoints = false;
    this.connections = new Set();
    this.lastGap = null;
    this.libraryJournalMode = null;
    this.checkpointOwner = null;
  }

  async run(task) {
    const admitted = this.context.getStore()?.active;
    if (!admitted && this.stopped) throw new Error("Database admission is shutting down.");
    while (!admitted && this.closed) {
      await new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
      if (this.stopped) throw new Error("Database admission is shutting down.");
    }
    // Track nested work too: a fire-and-forget child can outlive its caller.
    const lease = { active: true };
    this.active.add(lease);
    try { return await this.context.run(lease, task); }
    finally { lease.active = false; this.active.delete(lease); }
  }

  // Use for long batch drivers: each batch must acquire its own permit rather
  // than inheriting an IPC permit across an entire source scan.
  detached(task) { return this.context.run(null, task); }

  // Shared queues can invoke a callback from the preceding job's async context.
  // Keep the permit belonging to the job that actually owns the queue slot.
  bind(task) {
    const lease = this.context.getStore();
    return (...args) => this.context.run(lease, () => task(...args));
  }

  workerOptions() {
    if (this.stopped) throw new Error("Database admission is shutting down.");
    const slot = new Int32Array(new SharedArrayBuffer(16));
    Atomics.store(slot, 0, this.workersClosed ? 1 : 0);
    Atomics.store(slot, 2, this.managedCheckpoints ? 0 : 1000);
    this.workers.add(slot);
    return { slot, workerData: { databaseMaintenance: slot.buffer, libraryJournalMode: this.libraryJournalMode } };
  }

  trackWorker(worker, slot) {
    const onWrite = message => { if (message.type === "database-writes") this.noteWrites(message.changes); };
    worker.on("message", onWrite);
    worker.once("exit", () => { this.workers.delete(slot); worker.removeListener("message", onWrite); });
  }

  registerConnection(db) {
    this.connections.add(db);
    db.pragma("synchronous = FULL");
    db.pragma(`wal_autocheckpoint = ${this.managedCheckpoints ? 0 : 1000}`);
    return observeDatabaseWrites(db, changes => this.noteWrites(changes));
  }

  noteWrites(changes) { this.checkpointOwner?.noteWrites(changes); }

  // Called only after readiness, or immediately after the owner's confirmed
  // exit. Workers apply the current policy before their next SQLite operation.
  setManagedCheckpoints(managed) {
    this.managedCheckpoints = managed;
    for (const slot of this.workers) Atomics.store(slot, 2, managed ? 0 : 1000);
    for (const db of this.connections) {
      if (db.open) db.pragma(`wal_autocheckpoint = ${managed ? 0 : 1000}`);
    }
  }

  async waitUntil(check, deadline) {
    while (!check()) {
      if (this.now() >= deadline) throw new Error("Database maintenance drain timed out.");
      await delay(5);
    }
  }

  withGap(task, { timeoutMs = this.drainTimeoutMs } = {}) {
    if (this.context.getStore()?.active) {
      return Promise.reject(new Error("Maintenance cannot drain its own database permit."));
    }
    if (this.gap) return this.gap;
    this.closed = true;
    const started = this.now();
    this.gap = (async () => {
      try {
        // Let admitted main tasks finish BEFORE closing worker admission. They
        // may be awaiting a writer suspension or a worker RPC needed to drain.
        const deadline = this.now() + timeoutMs;
        await this.waitUntil(() => this.active.size === 0, deadline);
        this.workersClosed = true;
        for (const slot of this.workers) Atomics.store(slot, 0, 1);
        await this.waitUntil(() => [...this.workers].every(slot => Atomics.load(slot, 1) === 0), deadline);
        return await task();
      } finally {
        for (const slot of this.workers) {
          Atomics.store(slot, 0, 0);
          Atomics.notify(slot, 0);
        }
        this.closed = false;
        this.workersClosed = false;
        this.lastGap = { durationMs: this.now() - started };
        this.gap = null;
        for (const waiter of this.waiters.splice(0)) waiter.resolve();
      }
    })();
    return this.gap;
  }

  stopAdmission() {
    this.stopped = true;
    for (const waiter of this.waiters.splice(0)) waiter.reject(new Error("Database admission is shutting down."));
  }
}

module.exports = { DatabaseMaintenance };
