// Activity hints, not accounting: rolled-back work may also request an early
// passive checkpoint. No extra SQL or filesystem work runs on a commit path.
function observeDatabaseWrites(database, onWrite) {
  const statements = new WeakMap();
  const statementProxy = statement => {
    if (statements.has(statement)) return statements.get(statement);
    const proxy = new Proxy(statement, { get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      return (...args) => {
        const result = value.apply(target, args);
        if (key === "run" && result.changes > 0) onWrite(result.changes);
        else if ((key === "get" || key === "all") && target.readonly === false) onWrite(1);
        return result === target ? proxy : result;
      };
    } });
    statements.set(statement, proxy);
    return proxy;
  };
  const proxy = new Proxy(database, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (typeof value !== "function") return value;
    return (...args) => {
      const result = value.apply(target, args);
      if (key === "prepare") return statementProxy(result);
      if (key === "exec") onWrite(1);
      return result === target ? proxy : result;
    };
  } });
  return proxy;
}

module.exports = { observeDatabaseWrites };
