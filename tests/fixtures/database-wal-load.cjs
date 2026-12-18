const { parentPort, workerData } = require("node:worker_threads");
const Database = require("better-sqlite3");
const { openWorkerDatabase } = require("../../services/database/worker-database");
const { createWorkerIndexingControl } = require("../../services/shared/worker-indexing-control");
const db = openWorkerDatabase(() => new Database(workerData.dbPath, { fileMustExist: true, timeout: 0 }));
let stopped = false;
let paused = false;
let batches = 0;
const control = createWorkerIndexingControl(parentPort, { isBusy: () => false, onChange() {}, onResume() {} });
const update = db.prepare("UPDATE embeddings SET embedding = randomblob(65536) WHERE id = ?");
const tick = setInterval(() => {
  if (stopped || paused || control.suspended) return;
  try {
    db.transaction(() => { for (let id = 1; id <= 4; id++) update.run((batches * 4 + id) % 2048 + 1); })();
    batches++;
  } catch (error) { if (!/^SQLITE_(BUSY|LOCKED)/.test(error.code || "")) throw error; }
}, 10);
parentPort.on("message", message => {
  if (message.type === "pause") paused = true;
  if (message.type === "resume") paused = false;
  if (message.type === "stats") parentPort.postMessage({ type: "stats", batches, paused });
  if (message.type === "stop") {
    stopped = true; clearInterval(tick); db.close(); parentPort.close();
  }
});
parentPort.postMessage({ type: "ready" });
