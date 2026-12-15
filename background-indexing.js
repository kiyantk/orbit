/** Coordinate background writers with foreground file indexing. */
class BackgroundIndexer {
  constructor() {
    this._suspended = false;
    this._indexingSuspended = false;
    this._startDeferred = false;
    this._suspendRequest = null;
    this._nextSuspendRequestId = 1;
  }

  setDatabaseMaintenance(maintenance) { this._databaseMaintenance = maintenance; }

  workerOptions() {
    const options = this._databaseMaintenance?.workerOptions() ?? {
      slot: new Int32Array(new SharedArrayBuffer(16)),
    };
    if (!options.workerData) {
      Atomics.store(options.slot, 2, 1000);
      options.workerData = { databaseMaintenance: options.slot.buffer };
    }
    this._workerSlot = options.slot;
    return { workerData: options.workerData };
  }

  trackDatabaseWorker(worker) {
    this._databaseMaintenance?.trackWorker(worker, this._workerSlot);
  }

  stopWorker({ graceMs = 2000, drainMs = 5000 } = {}) {
    if (this._stopPromise) return this._stopPromise;
    this._stopped = true;
    clearTimeout(this._restartTimer);
    const worker = this._worker;
    const slot = this._workerSlot;
    if (!worker) return Promise.resolve();
    this._stopPromise = new Promise((resolve, reject) => {
      let grace;
      let polling;
      const cleanup = () => { clearTimeout(grace); clearTimeout(polling); };
      worker.once("exit", () => {
        cleanup();
        if (this._worker === worker) this._worker = null;
        resolve();
      });
      grace = setTimeout(() => {
        // Never terminate a thread in an active SQLite native call (W1).
        // Block new calls first, then await the captured worker's actual exit.
        if (slot) Atomics.store(slot, 3, 1);
        const deadline = Date.now() + drainMs;
        const terminateWhenIdle = () => {
          if (!slot || Atomics.load(slot, 1) === 0) {
            try { Promise.resolve(worker.terminate()).catch(reject); }
            catch (error) { reject(error); }
          } else if (Date.now() >= deadline) {
            reject(new Error("Worker still has an active SQLite call; forced termination was withheld."));
          } else polling = setTimeout(terminateWhenIdle, 5);
        };
        terminateWhenIdle();
      }, graceMs);
      try { worker.postMessage({ type: "stop" }); }
      catch (error) { cleanup(); reject(error); }
    });
    return this._stopPromise;
  }

  start() {
    if (this._worker || this._stopped) return;
    if (this._suspended) {
      this._startDeferred = true;
      return;
    }
    this._spawnWorker();
  }

  suspendIndexing() {
    if (this._suspended) {
      return this._suspendRequest?.promise ?? Promise.resolve();
    }
    this._suspended = true;
    const worker = this._worker;
    if (!worker) return Promise.resolve();

    const requestId = this._nextSuspendRequestId++;
    let resolveRequest;
    let rejectRequest;
    const promise = new Promise((resolve, reject) => {
      resolveRequest = resolve;
      rejectRequest = reject;
    });
    const finish = (error) => {
      worker.removeListener("message", onMessage);
      worker.removeListener("exit", onExit);
      this._suspendRequest = null;
      if (error) rejectRequest(error);
      else resolveRequest();
    };
    const onMessage = (message) => {
      if (message.type === "indexing-suspended" && message.requestId === requestId) finish();
    };
    const onExit = () => finish();
    this._suspendRequest = { promise, finish };
    worker.on("message", onMessage);
    worker.once("exit", onExit);
    try {
      worker.postMessage({ type: "suspend-indexing", requestId });
    } catch (error) {
      finish(error);
    }
    return promise;
  }

  resumeIndexing() {
    if (!this._suspended) return;
    this._suspended = false;
    this._suspendRequest?.finish();
    this._worker?.postMessage({ type: "resume-indexing" });
    if (this._startDeferred) {
      this._startDeferred = false;
      this.start();
    }
  }

  setIndexingActive(active) {
    this._indexingSuspended = active;
  }
}

class BackgroundIndexingCoordinator {
  constructor({ maintenance } = {}) {
    this.maintenance = maintenance;
    this._services = new Set();
    this._activeRuns = 0;
    this._writerRuns = 0;
    this._suspensions = new Map();
  }

  get active() {
    return this._activeRuns > 0;
  }

  // Register before starting a service so startup timers and downloads cannot
  // introduce a new writer while file indexing is already in progress.
  register(service, { maintenanceOwner = false } = {}) {
    if (maintenanceOwner) {
      if (this._maintenanceOwner && this._maintenanceOwner !== service) {
        throw new Error("A database checkpoint owner is already registered.");
      }
      this._maintenanceOwner = service;
      this.maintenance.checkpointOwner = service;
      service.setCoordinator(this);
      return;
    }
    this._services.add(service);
    service.setDatabaseMaintenance?.(this.maintenance);
    service.setIndexingActive?.(this.active);
    if (this._writerRuns) this._suspend(service);
  }

  _suspend(service) {
    let promise;
    try { promise = Promise.resolve(service.suspendIndexing()); }
    catch (error) { promise = Promise.reject(error); }
    // Registration is synchronous; the next drain observes any rejection.
    promise.catch(() => {});
    this._suspensions.set(service, promise);
  }

  run(task) {
    return this._run(task, true);
  }

  withWriterBarrier(task) {
    return this._run(task, false);
  }

  // PASSIVE maintenance may coexist with indexing. Strong checkpoints enter
  // the same admission flow used by its writer batches, without waiting for
  // the complete source scan or taking a queue slot needed by a draining task.
  withMaintenanceGap(task) {
    if (!this.maintenance) return Promise.reject(new Error("Database maintenance is not configured."));
    return this.maintenance.withGap(task);
  }

  async _run(task, indexing) {
    this._writerRuns++;
    if (indexing && ++this._activeRuns === 1) {
      for (const service of this._services) service.setIndexingActive?.(true);
    }
    try {
      if (this._writerRuns === 1) {
        for (const service of this._services) this._suspend(service);
      }
      // Include services registered while the original writers were draining.
      let size;
      do {
        size = this._suspensions.size;
        await Promise.all(this._suspensions.values());
      } while (size !== this._suspensions.size);
      return await task();
    } finally {
      if (indexing && --this._activeRuns === 0) {
        for (const service of this._services) service.setIndexingActive?.(false);
      }
      if (--this._writerRuns === 0) {
        this._suspensions.clear();
        for (const service of this._services) service.resumeIndexing();
      }
    }
  }
}

module.exports = { BackgroundIndexer, BackgroundIndexingCoordinator };
