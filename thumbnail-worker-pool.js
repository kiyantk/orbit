const path = require('node:path');
const { Worker } = require('node:worker_threads');

class ThumbnailWorkerPool {
  constructor({ size = 2, ffmpegPath, timeoutMs = 120_000 } = {}) {
    this.size = size;
    this.ffmpegPath = ffmpegPath;
    this.timeoutMs = timeoutMs;
    this.slots = [];
    this.nextId = 1;
    this.closed = false;
  }

  generate(job) {
    if (this.closed) return Promise.reject(new Error('Thumbnail workers stopped'));
    let slot = this.slots.find(item => !item.pending);
    if (!slot) {
      if (this.slots.length >= this.size) return Promise.reject(new Error('Thumbnail pool capacity exceeded'));
      const worker = new Worker(path.join(__dirname, 'thumbnail-worker.js'), { workerData: { ffmpegPath: this.ffmpegPath } });
      slot = { worker, pending: null };
      this.slots.push(slot);
      const fail = error => {
        const pending = slot.pending;
        slot.pending = null;
        clearTimeout(pending?.timer);
        pending?.reject(error);
        this.slots = this.slots.filter(item => item !== slot);
      };
      worker.on('error', fail);
      worker.on('exit', code => fail(new Error(`Thumbnail worker exited (${code})`)));
      worker.on('message', message => {
        if (message.requestId !== slot.pending?.id) return;
        const pending = slot.pending;
        slot.pending = null;
        clearTimeout(pending.timer);
        pending.resolve(message.result);
      });
    }
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        // Stop dispatching to this slot until termination releases its resources.
        slot.worker.postMessage({ type: 'stop' });
        slot.worker.terminate();
      }, this.timeoutMs);
      slot.pending = { id, timer, resolve, reject };
      slot.worker.postMessage({ type: 'generate', requestId: id, job });
    });
  }

  async close() {
    this.closed = true;
    await Promise.all(this.slots.map(({ worker }) => new Promise(resolve => {
      const timer = setTimeout(() => worker.terminate(), 2000);
      worker.once('exit', () => { clearTimeout(timer); resolve(); });
      worker.postMessage({ type: 'stop' });
    })));
  }
}

module.exports = { ThumbnailWorkerPool };
