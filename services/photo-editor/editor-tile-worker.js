const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs/promises');
const path = require('node:path');
const { readRegion, writeTile, PIXEL_OFFSET, READ_WINDOW_BYTES } = require('./tile-storage');
const BAND_BYTES = 32 * 1024 * 1024;
let cancelled = false, busy = false, band, bandTop = -1, bandHeight = 0;
const check = () => { if (cancelled) throw new Error('Export cancelled.'); };
const opened = (async () => {
  const source = await fs.open(path.join(workerData.directory, 'master.rgba'), 'r');
  try {
    const output = await fs.open(path.join(workerData.directory, 'assembly.tiff'), 'r+');
    return { source, output, window: Buffer.allocUnsafe(Math.min(READ_WINDOW_BYTES, workerData.sourceSize.width*workerData.sourceSize.height*4)) };
  } catch (error) { await source.close(); throw error; }
})();
opened.catch(() => {}); // Requests receive initialization errors through the protocol.

parentPort.on('message', async message => {
  if (message.operation === 'cancel') { cancelled = true; return; }
  const { id, operation, region, tile, bytes } = message;
  if (busy) { parentPort.postMessage({ id, success: false, error: 'Concurrent tile requests are not allowed.' }); return; }
  busy = true;
  try {
    const io = await opened;
    if (operation === 'close') {
      if (!cancelled && bandTop !== -1) throw new Error('Incomplete output band.');
      await io.output.sync();
      await Promise.all([io.source.close(), io.output.close()]);
      band = null;
      parentPort.postMessage({ id, success: true, data: {} }); parentPort.close();
    } else if (operation === 'read-tile') {
      check();
      const data = await readRegion(io.source, workerData.sourceSize, region, io.window, check);
      check();
      parentPort.postMessage({ id, success: true, data: { bytes: new Uint8Array(data.buffer) } }, [data.buffer]);
    } else if (operation === 'write-tile') {
      check();
      const width = workerData.output.width, required = width*tile.height*4;
      if (required <= BAND_BYTES) {
        if (tile.left === 0) {
          if (bandTop !== -1) throw new Error('Previous output band is incomplete.');
          if (!band || band.length < required) band = Buffer.allocUnsafe(required);
          bandTop = tile.top; bandHeight = tile.height;
        }
        if (bandTop !== tile.top || bandHeight !== tile.height) throw new Error('Invalid output band order.');
        for (let row=0; row<tile.height; row++) band.set(bytes.subarray(row*tile.width*4,(row+1)*tile.width*4), (row*width+tile.left)*4);
        if (tile.left+tile.width === width) {
          let offset = 0;
          while (offset < required) {
            check();
            offset += (await io.output.write(band, offset, required-offset, PIXEL_OFFSET+tile.top*width*4+offset)).bytesWritten;
          }
          bandTop = -1;
        }
      } else await writeTile(io.output, workerData.output, tile, bytes, check);
      parentPort.postMessage({ id, success: true, data: {} });
    } else throw new Error('Unknown tile operation.');
  } catch (error) { parentPort.postMessage({ id, success: false, error: error.message }); }
  finally { busy = false; }
});
