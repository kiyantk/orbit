const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { Worker } = require('node:worker_threads');
const { EXTENSIONS, MAX_BYTES, MAX_CHUNK, dimensions } = require('./editor-contract');
const { validateGeometry,outputDimensions,planTile } = require('../../src/photoEditor/tileGeometry');
const { createAssembly } = require('./tile-storage');
const { TileWorkerClient } = require('./tile-worker-client');
const {publishCopy,publishReplacement,inspectDestination}=require('./export-file');

class EditorService {
  constructor({ viewerHeic } = {}) { this.sessions = new Map(); this.opening = new Set(); this.stopped = false; this.viewerHeic = viewerHeic; }
  run(session, operation, extra = {}) {
    if (session.closed || this.stopped) return Promise.reject(new Error('Editor session closed.'));
    const task = new Promise((resolve, reject) => {
      const worker = new Worker(path.join(__dirname, 'editor-worker.js'), { workerData: { operation, directory: session.directory, source: session.source, ...extra } });
      session.worker = worker;
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; worker.terminate(); }, 120000);
      let result;
      let failure;
      worker.once('message', message => { result = message; });
      worker.once('error', error => { failure = error; });
      worker.once('exit', code => {
        clearTimeout(timer); if (session.worker === worker) session.worker = null;
        if (result?.success && code === 0 && !timedOut && !failure) resolve(result.data);
        else reject(failure || new Error(timedOut ? 'Image operation timed out.' : result?.error || `Image operation stopped (${code}).`));
      });
    });
    session.workerDone = task;
    return task;
  }
  async open(owner, source) {
    if (this.stopped || this.opening.has(owner) || [...this.sessions.values()].some(s => s.owner === owner)) throw new Error('An editor session is already open.');
    if (!path.isAbsolute(source) || !EXTENSIONS.has(path.extname(source).toLowerCase())) throw new Error('Unsupported image.');
    this.opening.add(owner);
    const token = randomUUID();
    let directory;
    try { directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-editor-')); }
    finally { this.opening.delete(owner); }
    const session = { token, owner, source, directory, closed: false };
    this.sessions.set(token, session);
    try {
      session.sourceIdentity=await fs.stat(source,{bigint:true});
      session.realSource=await fs.realpath(source);
      if (this.viewerHeic && ['.heic', '.heif'].includes(path.extname(source).toLowerCase())) {
        const bytes = await this.viewerHeic(source);
        if (session.closed || this.stopped) throw new Error('Editor session closed.');
        if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_BYTES) throw new Error('Invalid viewer conversion.');
        await fs.writeFile(path.join(directory, 'viewer.jpg'), bytes, { flag: 'wx' });
      }
      const info = await this.run(session, 'prepare');
      if (session.closed) throw new Error('Editor session closed.');
      Object.assign(session, info);
      return { token, ...info };
    } catch (error) { await this.close(owner, token); throw error; }
  }
  get(owner, token) {
    const session = this.sessions.get(token);
    if (!session || session.owner !== owner || session.closed) throw new Error('Invalid editor session.');
    return session;
  }
  asset(token, name) {
    const session = this.sessions.get(token);
    return session && !session.closed && ['master.png', 'preview.png'].includes(name) ? path.join(session.directory, name) : null;
  }
  async begin(owner, token, options, chooseDestination) {
    const s = this.get(owner, token);
    if (s.job || s.worker) throw new Error('An image operation is already running.');
    dimensions(options.width, options.height);
    if (options.width * options.height > s.width * s.height || !['jpeg', 'png'].includes(options.format) || !Number.isInteger(options.quality) || options.quality < 1 || options.quality > 100) throw new Error('Invalid export options.');
    const job = { id: randomUUID(), width: options.width, height: options.height,
      format: options.format, quality: options.quality, bytes: 0, committed: false };
    if(options.geometry) {
      job.geometry=validateGeometry(options.geometry);
      const expected=outputDimensions(s,job.geometry);
      if(expected.width!==job.width || expected.height!==job.height || !Number.isInteger(options.tileEdge) || options.tileEdge<32 || options.tileEdge>1024) throw new Error('Invalid tiled export options.');
      job.tileEdge=options.tileEdge; job.tiled=true; job.nextIndex=0;
      job.total=Math.ceil(job.width/job.tileEdge)*Math.ceil(job.height/job.tileEdge);
    }
    s.job = job;
    try {
      const selection = await chooseDestination(s.source, options.format);
      if (s.closed || s.job !== job) throw new Error('Export cancelled.');
      if (!selection) { s.job = null; return { canceled: true }; }
      const destination=typeof selection==='string'?selection:selection.filePath;
      if(typeof destination!=='string' || !path.isAbsolute(destination)) throw new Error('Invalid export destination.');
      // Resolve parent junctions/symlinks once; do not follow a destination link.
      job.destination=path.join(await fs.realpath(path.dirname(destination)),path.basename(destination));
      job.previous=await inspectDestination(s.realSource,s.sourceIdentity,job.destination);
      // This flag comes only from the privileged native dialog callback. The
      // renderer's options cannot authorize replacing any file.
      if(job.previous && selection.replaceExisting!==true) throw new Error('That destination already exists. Confirm replacement in the save dialog.');
      job.handle = job.tiled ? await createAssembly(path.join(s.directory,'assembly.tiff'),job.width,job.height) : await fs.open(path.join(s.directory, 'render.png'), 'wx');
      if(job.tiled) job.tileWorker=new TileWorkerClient({directory:s.directory,sourceSize:{width:s.width,height:s.height},output:{width:job.width,height:job.height}});
      return { jobId: job.id, total:job.total };
    } catch (error) { if(s.job===job) await this.clearJob(s); throw error; }
  }
  async chunk(owner, { token, jobId, bytes }) {
    const s = this.get(owner, token); const job = s.job;
    if (!job || job.tiled || job.id !== jobId || !job.handle || job.writing || !(bytes instanceof Uint8Array) || bytes.byteLength < 1 || bytes.byteLength > MAX_CHUNK || job.bytes + bytes.byteLength > MAX_BYTES) throw new Error('Invalid image chunk.');
    job.writing = true;
    try { job.writePromise = job.handle.writeFile(bytes); await job.writePromise; job.bytes += bytes.byteLength; }
    finally { job.writing = false; }
  }
  async nextTile(owner,{token,jobId,index}) {
    const s=this.get(owner,token),job=s.job;
    if(!job?.tiled || job.id!==jobId || job.cancelled || job.finishing || job.tileTask || job.activeTile || index!==job.nextIndex) throw new Error('Invalid tile request.');
    const tile=planTile(s,job.geometry,job,index,job.tileEdge);
    job.tileTask=job.tileWorker.request('read-tile',{region:tile.region});
    try {
      const result=await job.tileTask;
      if(s.closed || job.cancelled || s.job!==job) throw new Error('Export cancelled.');
      job.activeTile=tile;
      return {...tile,bytes:result.bytes};
    } finally { job.tileTask=null; }
  }
  async putTile(owner,{token,jobId,index,bytes}) {
    const s=this.get(owner,token),job=s.job, tile=job?.activeTile;
    if(!job?.tiled || job.id!==jobId || job.cancelled || job.finishing || job.tileTask || !tile || tile.index!==index ||
      !(bytes instanceof Uint8Array) || bytes.byteLength!==tile.width*tile.height*4) throw new Error('Invalid rendered tile.');
    job.tileTask=job.tileWorker.request('write-tile',{tile,bytes});
    try {
      await job.tileTask;
      if(s.closed || job.cancelled || s.job!==job) throw new Error('Export cancelled.');
      job.activeTile=null; job.nextIndex++;
      return {};
    } finally { job.tileTask=null; }
  }
  async finish(owner, { token, jobId }) {
    const s = this.get(owner, token); const job = s.job;
    if (!job || job.id !== jobId || !job.handle || job.writing || job.finishing) throw new Error('Invalid export.');
    if(job.tiled && (job.tileTask || job.activeTile || job.nextIndex!==job.total)) throw new Error('Export tiles are incomplete.');
    job.finishing = this.finishJob(s, job);
    return job.finishing;
  }
  async finishJob(s, job) {
    try {
      await job.tileWorker?.close();
      if(job.cancelled || s.closed) throw new Error('Export cancelled.');
      await job.handle.close(); job.handle = null;
      await this.run(s, 'encode', { width: job.width, height: job.height, format: job.format, quality: job.quality, tiled:job.tiled });
      if (s.closed || s.job !== job || job.cancelled) throw new Error('Export cancelled.');
      // Publication is the commit boundary; cancel cannot remove a saved copy.
      job.committed = true;
      const inspect=()=>inspectDestination(s.realSource,s.sourceIdentity,job.destination);
      if(job.previous) await publishReplacement(path.join(s.directory,'encoded'),job.destination,job.previous,inspect);
      else { await inspect(); await publishCopy(path.join(s.directory, 'encoded'), job.destination); }
      return { filePath: job.destination };
    } catch (error) {
      if (error.code === 'EEXIST') throw new Error('That filename was created by another operation. Choose a new name. Nothing was overwritten.');
      throw error;
    } finally { await this.clearJob(s); }
  }
  async clearJob(s) {
    const job=s.job;
    if(job?.clearing) return job.clearing;
    const clear=async()=>{
      await job?.tileWorker?.close(true);
      await job?.writePromise?.catch(() => {});
      await job?.tileTask?.catch(() => {});
      await job?.handle?.close().catch(() => {});
      await Promise.all(['render.png', 'assembly.tiff', 'encoded'].map(name => fs.rm(path.join(s.directory, name), { force: true })));
      if(s.job===job) s.job=null;
    };
    const pending=clear(); if(job) job.clearing=pending;
    return pending;
  }
  async cancel(owner, token) {
    const s = this.get(owner, token);
    if (s.job?.committed) { await s.job.finishing; return { committing: true }; }
    if (s.job) s.job.cancelled = true;
    await s.job?.tileWorker?.close(true);
    s.worker?.postMessage('cancel');
    await s.workerDone?.catch(() => {});
    await s.job?.finishing?.catch(() => {});
    await this.clearJob(s);
    return {};
  }
  async close(owner, token) {
    const s = this.sessions.get(token);
    if (!s || s.owner !== owner) return;
    if (s.closing) return s.closing;
    s.closed = true;
    s.closing = (async () => {
      await s.job?.tileWorker?.close(true);
      s.worker?.postMessage('cancel');
      await s.workerDone?.catch(() => {});
      await s.job?.finishing?.catch(() => {});
      await this.clearJob(s);
      await fs.rm(s.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      this.sessions.delete(token);
    })();
    return s.closing;
  }
  async stop() { this.stopped = true; await Promise.all([...this.sessions.values()].map(s => this.close(s.owner, s.token))); }
}
module.exports = { EditorService, publishCopy };
