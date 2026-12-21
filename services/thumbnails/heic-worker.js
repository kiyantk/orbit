const { workerData, parentPort } = require("worker_threads");
const { createHeicViewerJpeg } = require("../shared/heic-viewer-conversion");

(async () => {
  try {
    const outputBuffer = await createHeicViewerJpeg(workerData.filePath);
    // Node marks normal Buffer backing stores as non-transferable. Copy into a
    // standalone ArrayBuffer so it can be transferred once, rather than cloned
    // into the main process and copied again for the cache.
    const transferableBuffer = outputBuffer.buffer.slice(
      outputBuffer.byteOffset,
      outputBuffer.byteOffset + outputBuffer.byteLength,
    );
    parentPort.postMessage(
      {
        success: true,
        buffer: transferableBuffer,
        byteLength: transferableBuffer.byteLength,
      },
      [transferableBuffer],
    );
  } catch (err) {
    parentPort.postMessage({ success: false, error: err.message });
  }
})();
