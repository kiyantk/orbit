/** Acknowledge a temporary pause only after the current database writer drains. */
function createWorkerIndexingControl(parentPort, { isBusy, onChange, onResume }) {
  let suspended = false;
  const requests = new Set();

  const notifyIdle = () => {
    if (!suspended || isBusy()) return;
    for (const requestId of requests) {
      parentPort.postMessage({ type: "indexing-suspended", requestId });
    }
    requests.clear();
  };

  parentPort.on("message", (message) => {
    if (message.type === "suspend-indexing") {
      suspended = true;
      requests.add(message.requestId);
      onChange();
      notifyIdle();
    } else if (message.type === "resume-indexing") {
      suspended = false;
      requests.clear();
      onChange();
      onResume();
    }
  });

  return { get suspended() { return suspended; }, notifyIdle };
}

module.exports = { createWorkerIndexingControl };
