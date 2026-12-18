const { collectStorageUsage } = require("./storage-usage");

let canceled = false;
let started = false;
process.on("message", (message) => {
  if (message.type === "cancel") canceled = true;
  if (message.type !== "start" || started) return;
  started = true;
  const finish = (result) => {
    if (process.connected) process.send({ type: "result", ...result }, () => {
      if (process.connected) process.disconnect();
    });
  };
  collectStorageUsage(message.paths, {
    checkCanceled() { if (canceled) throw new Error("Storage usage refresh canceled."); },
  }).then(
    (result) => finish({ success: true, result }),
    (error) => finish({ success: false, error: error.message, code: error.code }),
  );
});
process.send({ type: "ready" });
