const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs/promises');
const { createThumbnailEngine } = require('./thumbnail-engine');
// Persistent workers must not retain Windows handles to removable source files.
require('sharp').cache(false);

const engine = createThumbnailEngine({ ffmpegPath: workerData.ffmpegPath });
let busy = false;
parentPort.on('message', async message => {
  if (message.type === 'stop') {
    await engine.close();
    parentPort.close();
    return;
  }
  if (message.type !== 'generate' || busy) return;
  busy = true;
  const { requestId, job } = message;
  let result;
  try {
    let before;
    if (!job.overviewOnly) {
      before = await fs.stat(job.filePath);
      if (job.source_size != null && (before.size !== job.source_size || before.mtimeMs !== job.source_mtime)) {
        result = { ok: false, code: 'source-changed', error: 'Source changed before decoding',
          source: { size: before.size, mtime: before.mtimeMs } };
      }
    }
    if (!result) {
      result = await engine.generate(job);
      if (before) {
        const after = await fs.stat(job.filePath);
        result.source = { size: after.size, mtime: after.mtimeMs };
        if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
          result.ok = false;
          result.code = 'source-changed';
          result.error = 'Source changed during decoding';
        }
      }
    }
  } catch (error) {
    result = { ok: false, code: ['ENOENT', 'ENODEV', 'ENOTCONN', 'EHOSTUNREACH', 'EACCES', 'EPERM'].includes(error.code)
      ? 'source-unavailable' : 'decode-failed', error: String(error.message).slice(0, 1000) };
  }
  busy = false;
  parentPort.postMessage({ requestId, result });
});
