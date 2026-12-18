const { parentPort, workerData } = require("node:worker_threads");
const packagedRequire = workerData.moduleRoot
  ? require("node:module").createRequire(require("node:path").join(workerData.moduleRoot, "package.json")) : require;
const Database = packagedRequire("better-sqlite3");
const { openWorkerDatabase } = workerData.moduleRoot
  ? packagedRequire(require("node:path").join(workerData.moduleRoot, "services/database/worker-database")) : require("../../services/database/worker-database");
const db = openWorkerDatabase(() => new Database(workerData.dbPath, { timeout: 0 }));
let reads;
parentPort.on("message", message => {
  try {
    let result;
    if (message.type === "reads") {
      reads = setInterval(() => db.prepare("SELECT sum(rev) AS n FROM files").get(), 1);
    } else if (message.type === "hold") {
      db.transaction(() => {
        db.prepare("SELECT sum(rev) FROM files").get();
        parentPort.postMessage({ type: "held" });
        Atomics.wait(new Int32Array(workerData.hold), 0, 0);
      })();
    } else if (message.type === "policy") {
      result = { auto: db.pragma("wal_autocheckpoint", { simple: true }),
        synchronous: db.pragma("synchronous", { simple: true }) };
    } else if (message.type === "native") {
      db.function("held_native", () => {
        parentPort.postMessage({ type: "held" });
        Atomics.wait(new Int32Array(workerData.hold), 0, 0);
        return 1;
      });
      db.prepare("SELECT held_native()").get();
    } else if (message.type === "write") {
      db.transaction(() => db.prepare("UPDATE files SET rev = rev + 1 WHERE id = 1").run())();
    } else if (message.type === "bulkWrite") {
      db.transaction(() => {
        const update = db.prepare("UPDATE files SET rev = rev + 1 WHERE id = 1");
        for (let index = 0; index < 2000; index++) update.run();
      })();
    } else if (message.type === "stop") {
      clearInterval(reads);
      db.close();
      parentPort.close();
    }
    parentPort.postMessage({ id: message.id, result });
  } catch (error) { parentPort.postMessage({ id: message.id, error: error.message }); }
});
parentPort.postMessage({ type: "ready" });
