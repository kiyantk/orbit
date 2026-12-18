const { workerData, parentPort } = require("node:worker_threads");
const { verifySqliteRuntime } = require("./database-policy");

// Only worker threads wait synchronously. A transaction owns one slot across
// BEGIN/COMMIT and all its nested statements, so maintenance cannot pin a
// half-finished transaction. Idle connections and inference hold no slot.
function openWorkerDatabase(open, buffer = workerData?.databaseMaintenance) {
  const slot = buffer ? new Int32Array(buffer) : null;
  let depth = 0;
  let database;
  let checkpointPolicy;
  let pendingWrites = 0;
  const enter = task => {
    if (depth) return task();
    if (slot) {
      for (;;) {
        while (Atomics.load(slot, 0) || Atomics.load(slot, 3)) {
          if (Atomics.load(slot, 3)) Atomics.wait(slot, 3, 1);
          else Atomics.wait(slot, 0, 1);
        }
        Atomics.add(slot, 1, 1);
        if (!Atomics.load(slot, 0) && !Atomics.load(slot, 3)) break;
        Atomics.sub(slot, 1, 1);
      }
    }
    depth++;
    try {
      if (database?.open && !database.readonly) {
        const policy = slot ? Atomics.load(slot, 2) : 1000;
        if (policy !== checkpointPolicy) {
          database.pragma(`wal_autocheckpoint = ${policy}`);
          checkpointPolicy = policy;
        }
      }
      return task();
    } finally {
      depth--;
      if (slot) Atomics.sub(slot, 1, 1);
      if (!depth && pendingWrites >= 128 && parentPort) {
        parentPort.postMessage({ type: "database-writes", changes: Math.min(pendingWrites, 1_000_000) });
        pendingWrites = 0;
      }
    }
  };
  database = enter(open);
  try {
    enter(() => verifySqliteRuntime(database));
    if (workerData?.libraryJournalMode) {
      const actual = enter(() => database.pragma("journal_mode", { simple: true }));
      if (actual !== workerData.libraryJournalMode) throw new Error(`Library journal mode changed: expected ${workerData.libraryJournalMode}, received ${actual}.`);
    }
  } catch (error) { enter(() => database.close()); throw error; }
  if (!database.readonly) enter(() => database.pragma("synchronous = FULL"));
  const statements = new WeakMap();
  const wrapStatement = statement => {
    if (statements.has(statement)) return statements.get(statement);
    const proxy = new Proxy(statement, { get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      return (...args) => enter(() => {
        // Production library queries use get/all, never lazy iterators. An
        // iterator would outlive the admitted call and needs an explicit lease.
        if (key === "iterate") throw new Error("Use bounded get/all queries for the library database.");
        const result = value.apply(target, args);
        if (key === "run" && result.changes > 0) pendingWrites += result.changes;
        else if ((key === "get" || key === "all") && target.readonly === false) pendingWrites++;
        return result === target ? proxy : result;
      });
    } });
    statements.set(statement, proxy);
    return proxy;
  };
  return new Proxy(database, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (typeof value !== "function") return value;
    if (key === "transaction") return (...args) => {
      const transaction = value.apply(target, args);
      const wrapped = (...params) => enter(() => transaction(...params));
      for (const mode of ["default", "deferred", "immediate", "exclusive"]) {
        wrapped[mode] = (...params) => enter(() => transaction[mode](...params));
      }
      return wrapped;
    };
    return (...args) => enter(() => {
      const result = value.apply(target, args);
      return key === "prepare" ? wrapStatement(result) : result;
    });
  } });
}

function closeWorkerResources(parentPort, db, child) {
  db?.close();
  if (child) {
    const kill = setTimeout(() => { try { child.kill(); } catch {} }, 1000);
    kill.unref();
    child.once("exit", () => clearTimeout(kill));
    try { child.send({ type: "stop" }, () => {}); } catch {}
  }
  parentPort.close?.();
}

module.exports = { openWorkerDatabase, closeWorkerResources };
