const path = require('node:path');
const { Worker } = require('node:worker_threads');

// One worker per export, one in-flight request. Neither workers nor pixel
// payloads accumulate as the number of tiles grows.
class TileWorkerClient {
  constructor(options) {
    this.worker = new Worker(path.join(__dirname, 'editor-tile-worker.js'), { workerData: options });
    this.sequence = 0;
    this.exited = new Promise(resolve => {
      this.worker.once('exit', code => {
        this.closed = true;
        this.settle(new Error(this.timedOut ? 'Tile operation timed out.' : `Tile worker stopped (${code}).`));
        resolve();
      });
    });
    this.worker.on('error', error => this.settle(error));
    this.worker.on('message', message => {
      if (message.id !== this.pending?.id) return;
      this.settle(message.success ? null : new Error(message.error), message.data);
    });
  }
  settle(error, value) {
    const pending = this.pending;
    if (!pending) return;
    this.pending = null;
    clearTimeout(pending.timer);
    if (error) pending.reject(error); else pending.resolve(value);
  }
  request(operation, data = {}) {
    if (this.closed || this.pending || (this.closing && operation !== 'close')) return Promise.reject(new Error('Tile worker is closed or busy.'));
    const id = ++this.sequence;
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.timedOut = true; this.worker.terminate(); }, 120000);
      this.pending = { id, resolve, reject, timer };
    });
    this.pending.promise = promise;
    try {
      if (data.bytes) {
        // Own this transfer: do not detach the caller's IPC/test buffer.
        const bytes = new Uint8Array(data.bytes);
        this.worker.postMessage({ id, operation, ...data, bytes }, [bytes.buffer]);
      } else this.worker.postMessage({ id, operation, ...data });
    } catch (error) { this.settle(error); }
    return promise;
  }
  close(cancel = false) {
    if (this.closing) return this.closing;
    this.closing = (async () => {
      if (cancel && !this.closed) this.worker.postMessage({ operation: 'cancel' });
      await this.pending?.promise?.catch(() => {});
      if (!this.closed) {
        try { await this.request('close'); }
        catch { await this.worker.terminate(); }
      }
      await this.exited;
    })();
    return this.closing;
  }
}
module.exports = { TileWorkerClient };
