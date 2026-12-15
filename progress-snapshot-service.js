const path = require("node:path");
const { fork } = require("node:child_process");

class ProgressSnapshotService {
  constructor({ dbPath, maintenance, timeoutMs = 15 * 60 * 1000 }) {
    Object.assign(this, { dbPath, maintenance, timeoutMs });
    this.jobs = new Set();
    this.stopped = false;
  }

  read(type, locationGeocoderVersion) {
    return this.maintenance.run(() => {
      if (this.stopped) throw new Error("Progress snapshots are shutting down.");
      return this.load(type, locationGeocoderVersion);
    });
  }

  load(type, locationGeocoderVersion) {
    const worker = fork(path.join(__dirname, "progress-snapshot-worker.js"), [], {
      stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    });
    const job = { worker };
    this.jobs.add(job);
    job.done = new Promise((resolve, reject) => {
      let result;
      let failure;
      const timeout = setTimeout(() => {
        failure = new Error("Progress snapshot timed out."); worker.kill();
      }, this.timeoutMs);
      worker.stderr?.on("data", () => {});
      worker.once("error", error => { failure = error; });
      worker.on("message", message => {
        if (message.success) result = message;
        else failure = new Error(message.error || "Unable to read progress snapshot.");
      });
      worker.once("close", () => {
        clearTimeout(timeout);
        this.jobs.delete(job);
        if (failure || !result) reject(failure || new Error("Progress reader exited without a result."));
        else resolve(result);
      });
      worker.send({ dbPath: this.dbPath, type, locationGeocoderVersion }, error => {
        if (error) { failure = error; worker.kill(); }
      });
    });
    return job.done;
  }

  stop() {
    this.stopped = true;
    for (const job of this.jobs) job.worker.kill();
    return Promise.allSettled([...this.jobs].map(job => job.done));
  }
}

module.exports = { ProgressSnapshotService };
