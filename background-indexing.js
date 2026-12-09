/** Coordinate background writers with foreground file indexing. */
class BackgroundIndexer {
  constructor() {
    this._suspended = false;
    this._startDeferred = false;
    this._suspendRequest = null;
    this._nextSuspendRequestId = 1;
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
}

class BackgroundIndexingCoordinator {
  constructor() {
    this._services = new Set();
    this._activeRuns = 0;
    this._suspending = null;
  }

  get active() {
    return this._activeRuns > 0;
  }

  // Register before starting a service so startup timers and downloads cannot
  // introduce a new writer while file indexing is already in progress.
  register(service) {
    this._services.add(service);
    if (this.active) service.suspendIndexing();
  }

  async run(task) {
    this._activeRuns++;
    try {
      if (this._activeRuns === 1) {
        this._suspending = Promise.all(
          [...this._services].map((service) => service.suspendIndexing()),
        );
      }
      await this._suspending;
      return await task();
    } finally {
      if (--this._activeRuns === 0) {
        this._suspending = null;
        for (const service of this._services) service.resumeIndexing();
      }
    }
  }
}

module.exports = { BackgroundIndexer, BackgroundIndexingCoordinator };
