const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const sharp = require('sharp');
const { EditorService, publishCopy } = require('../services/photo-editor/editor-service');
const { MAX_CHUNK } = require('../services/photo-editor/editor-contract');
const heicDecode = require('heic-decode');
const {planTile,sourcePoint}=require('../src/photoEditor/tileGeometry');
const {publishReplacement,inspectDestination}=require('../services/photo-editor/export-file');
sharp.cache(false);

async function setup(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-editor-test-'));
  const service = new EditorService();
  t.after(async () => { await service.stop(); await fs.rm(directory, { recursive: true, force: true }); });
  const source = path.join(directory, 'original.jpg');
  const original = await sharp({ create: { width: 120, height: 80, channels: 3, background: '#908060' } }).jpeg().withMetadata({ orientation: 6 }).toBuffer();
  await fs.writeFile(source, original);
  return { directory, service, source, original };
}
const options = { width: 80, height: 120, format: 'png', quality: 95 };

test('exclusive publication preserves sources, existing destinations, aliases and concurrent collisions', async t => {
  const { directory, source, original } = await setup(t);
  await assert.rejects(publishCopy(source, source), { code: 'EEXIST' });
  const alias = path.join(directory, 'hardlink.jpg'); await fs.link(source, alias);
  await assert.rejects(publishCopy(source, alias), { code: 'EEXIST' });
  const destination = path.join(directory, 'copy.jpg');
  const results = await Promise.allSettled([publishCopy(source, destination), publishCopy(source, destination)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'EEXIST');
  assert.deepEqual(await fs.readFile(source), original);
  assert.deepEqual(await fs.readFile(alias), original);
  assert.deepEqual(await fs.readFile(destination), original);
  const partial = path.join(directory, 'partial.jpg');
  await assert.rejects(publishCopy(path.join(directory, 'missing'), partial));
  await assert.rejects(fs.stat(partial), { code: 'ENOENT' });
});

test('full-size orientation-normalized preparation, lossless export and metadata never change original bytes', async t => {
  const { directory, service, source, original } = await setup(t);
  const session = await service.open(1, source);
  assert.equal(session.width, 80); assert.equal(session.height, 120);
  assert.throws(() => service.get(2, session.token), /Invalid editor session/);
  const master = await fs.readFile(service.asset(session.token, 'master.png'));
  const destination = path.join(directory, 'edited.png');
  const job = await service.begin(1, session.token, { ...options, directory: directory, id: 'untrusted' }, async () => destination);
  assert.notEqual(job.jobId, 'untrusted');
  for (let offset = 0; offset < master.length; offset += 127) {
    await service.chunk(1, { token: session.token, jobId: job.jobId, bytes: master.subarray(offset, offset + 127) });
  }
  await service.finish(1, { token: session.token, jobId: job.jobId });
  const meta = await sharp(destination).metadata();
  assert.equal(meta.width, 80); assert.equal(meta.height, 120); assert.equal(meta.orientation, 1);
  assert.ok(meta.icc);
  assert.deepEqual(await sharp(destination).raw().toBuffer(), await sharp(master).raw().toBuffer());
  assert.deepEqual(await fs.readFile(source), original);
  const sessionDirectory = path.dirname(service.asset(session.token, 'master.png'));
  await service.close(1, session.token);
  await assert.rejects(fs.stat(sessionDirectory), { code: 'ENOENT' });
});

test('cancellation, bad image data, invalid IPC and destination race leave existing files intact', async t => {
  const { directory, service, source, original } = await setup(t);
  const session = await service.open(1, source);
  const destination = path.join(directory, 'copy.png');
  const begin = () => service.begin(1, session.token, options, async () => destination);
  await assert.rejects(service.begin(1, session.token, { ...options, width: 40000000 }, async () => destination));
  let job = await begin();
  await assert.rejects(service.chunk(2, { token: session.token, jobId: job.jobId, bytes: new Uint8Array(1) }));
  await assert.rejects(service.chunk(1, { token: session.token, jobId: job.jobId, bytes: new Uint8Array(MAX_CHUNK+1) }));
  await service.cancel(1, session.token);
  await assert.rejects(fs.stat(destination), { code: 'ENOENT' });
  job = await begin();
  await service.chunk(1, { token: session.token, jobId: job.jobId, bytes: Buffer.from('not an image') });
  await assert.rejects(service.finish(1, { token: session.token, jobId: job.jobId }));
  await assert.rejects(fs.stat(destination), { code: 'ENOENT' });
  job = await begin();
  const master = await fs.readFile(service.asset(session.token, 'master.png'));
  await service.chunk(1, { token: session.token, jobId: job.jobId, bytes: master });
  await fs.writeFile(destination, 'existing file', { flag: 'wx' });
  await assert.rejects(service.finish(1, { token: session.token, jobId: job.jobId }), /Nothing was overwritten/);
  assert.equal(await fs.readFile(destination, 'utf8'), 'existing file');
  assert.deepEqual(await fs.readFile(source), original);
});

test('HEIC full decoder reuses existing orientation handling', async t => {
  const { service } = await setup(t);
  const source = path.join(__dirname, 'fixtures/thumbnails/orientation-5.heic');
  const original = await fs.readFile(source);
  const session = await service.open(1, source);
  const metadata = await sharp(service.asset(session.token, 'master.png')).metadata();
  assert.equal(metadata.width, session.width); assert.equal(metadata.height, session.height);
  assert.deepEqual(await fs.readFile(source), original);
});

test('real DNG conversion uses full-size TIFF without dcraw numeric-option failures', async t => {
  const {service,directory}=await setup(t);
  const source=path.join(directory,'synthetic.dng'),original=require('./fixtures/photo-editor/synthetic-dng.cjs')();
  await fs.writeFile(source,original);
  const session=await service.open(1,source);
  assert.deepEqual([session.width,session.height],[64,48]);
  const master=service.asset(session.token,'master.png');
  const result=await sharp(master).metadata();assert.equal(result.format,'png');assert.ok(result.icc);
  const destination=path.join(directory,'raw-copy.png');
  const job=await service.begin(1,session.token,{width:64,height:48,format:'png',quality:95},async()=>destination);
  await service.chunk(1,{token:session.token,jobId:job.jobId,bytes:await fs.readFile(master)});
  await service.finish(1,{token:session.token,jobId:job.jobId});
  assert.deepEqual(await sharp(destination).raw().toBuffer(),await sharp(master).raw().toBuffer());
  assert.deepEqual(await fs.readFile(source),original);
});

test('native-confirmed replacement succeeds; original aliases, failed exports and destination changes remain protected', async t => {
  const {service,directory,source,original}=await setup(t),session=await service.open(1,source);
  const destination=path.join(directory,'replace.png'),old=Buffer.from('previous copy');
  await fs.writeFile(destination,old);
  const choose=filePath=>async()=>({filePath,replaceExisting:true});
  const alias=path.join(directory,'source-alias.jpg');await fs.link(source,alias);
  for(const file of [source,alias,process.platform==='win32'?source.toUpperCase():source]) {
    await assert.rejects(service.begin(1,session.token,options,choose(file)),/original/i);
  }
  await assert.rejects(service.begin(1,session.token,{...options,replaceExisting:true},async()=>destination),/Confirm replacement/);
  let job=await service.begin(1,session.token,options,choose(destination));
  await service.cancel(1,session.token);assert.deepEqual(await fs.readFile(destination),old);
  job=await service.begin(1,session.token,options,choose(destination));
  await service.chunk(1,{token:session.token,jobId:job.jobId,bytes:Buffer.from('invalid')});
  await assert.rejects(service.finish(1,{token:session.token,jobId:job.jobId}));assert.deepEqual(await fs.readFile(destination),old);
  const master=await fs.readFile(service.asset(session.token,'master.png'));
  job=await service.begin(1,session.token,options,choose(destination));
  await service.chunk(1,{token:session.token,jobId:job.jobId,bytes:master});
  await fs.writeFile(destination,'changed after dialog');
  await assert.rejects(service.finish(1,{token:session.token,jobId:job.jobId}),/destination changed/);
  assert.equal(await fs.readFile(destination,'utf8'),'changed after dialog');
  job=await service.begin(1,session.token,options,choose(destination));
  await service.chunk(1,{token:session.token,jobId:job.jobId,bytes:master});
  await service.finish(1,{token:session.token,jobId:job.jobId});
  assert.deepEqual(await sharp(destination).raw().toBuffer(),await sharp(master).raw().toBuffer());
  assert.deepEqual(await fs.readFile(source),original);assert.deepEqual(await fs.readFile(alias),original);
  assert.equal((await fs.readdir(directory)).some(name=>name.startsWith('.orbit-editor-')),false);
});

test('replacement publication failure preserves old bytes and removes only owned staging files', async t => {
  const {directory,source,original}=await setup(t),destination=path.join(directory,'existing.png');
  await fs.writeFile(destination,'keep existing bytes');
  const originalIdentity=await fs.stat(source,{bigint:true});
  const inspect=()=>inspectDestination(source,originalIdentity,destination),expected=await inspect();
  const rename=t.mock.method(fs,'rename',async()=>{throw new Error('test disk failure');});
  try { await assert.rejects(publishReplacement(source,destination,expected,inspect),/test disk failure/); }
  finally { rename.mock.restore(); }
  assert.equal(await fs.readFile(destination,'utf8'),'keep existing bytes');
  assert.deepEqual(await fs.readFile(source),original);
  assert.equal((await fs.readdir(directory)).some(name=>name.startsWith('.orbit-editor-')),false);
});

test('save-dialog IPC starts in Pictures and only main grants confirmed replacement', async () => {
  const {registerEditorHandlers}=require('../services/photo-editor/editor-ipc');
  const handlers=new Map(),sender={id:9,mainFrame:{}};let selected,dialogOptions;
  registerEditorHandlers({ipcMain:{handle:(name,fn)=>handlers.set(name,fn)},service:{
    begin:async(owner,token,options,choose)=>{selected=await choose(path.resolve('source/photo.heic'),'jpeg');return {};},
  },getWindow:()=>({webContents:sender}),getPicturesPath:()=>path.resolve('Photos'),dialog:{showSaveDialog:async(_window,options)=>{
    dialogOptions=options;return {canceled:false,filePath:path.resolve('Photos/copy.jpg')};
  }}});
  const result=await handlers.get('photo-editor:begin')({sender,senderFrame:sender.mainFrame},{token:'test'});
  assert.equal(result.success,true);
  assert.equal(dialogOptions.defaultPath,path.resolve('Photos/photo-edited.jpg'));
  assert.ok(dialogOptions.properties.includes('showOverwriteConfirmation'));
  assert.deepEqual(selected,{filePath:path.resolve('Photos/copy.jpg'),replaceExisting:true});
});

test('cancelling the native save dialog leaves no export job or destination', async t => {
  const {service,source,original}=await setup(t),session=await service.open(1,source);
  assert.deepEqual(await service.begin(1,session.token,options,async()=>null),{canceled:true});
  assert.equal(service.get(1,session.token).job,null);
  assert.deepEqual(await fs.readFile(source),original);
});

test('all EXIF orientations normalize once; full-size TIFF converts and JPEG copy retains descriptive metadata', async t => {
  const { directory, service } = await setup(t);
  for (let orientation = 1; orientation <= 8; orientation++) {
    const source = path.join(directory, `orientation-${orientation}.jpg`);
    const original = await sharp({ create: { width: 32, height: 24, channels: 3, background: '#706050' } }).jpeg().withMetadata({ orientation }).toBuffer();
    await fs.writeFile(source, original);
    const session = await service.open(1, source);
    assert.equal(session.width, orientation >= 5 ? 24 : 32);
    assert.equal(session.height, orientation >= 5 ? 32 : 24);
    const expected = await sharp(original).rotate().removeAlpha().raw().toBuffer();
    assert.deepEqual(await sharp(service.asset(session.token, 'master.png')).removeAlpha().raw().toBuffer(), expected);
    await service.close(1, session.token);
    assert.deepEqual(await fs.readFile(source), original);
  }
  const source = path.join(directory, 'source.tiff');
  await sharp({ create: { width: 40, height: 30, channels: 3, background: '#706050' } }).tiff().toFile(source);
  // Sharp doesn't write TIFF EXIF; create fixture tags before recording original bytes.
  const tool = new (require('exiftool-vendored').ExifTool)();
  try { await tool.write(source, { Artist: 'Fixture artist', Copyright: 'Fixture copyright' }, { writeArgs: ['-overwrite_original'] }); }
  finally { await tool.end(); }
  const original = await fs.readFile(source);
  const session = await service.open(1, source);
  const destination = path.join(directory, 'copy.jpg');
  const job = await service.begin(1, session.token, { width: 40, height: 30, format: 'jpeg', quality: 95 }, async () => destination);
  await service.chunk(1, { token: session.token, jobId: job.jobId, bytes: await fs.readFile(service.asset(session.token, 'master.png')) });
  await service.finish(1, { token: session.token, jobId: job.jobId });
  const metadata = await sharp(destination).metadata();
  assert.equal(metadata.format, 'jpeg'); assert.equal(metadata.width, 40); assert.equal(metadata.height, 30);
  assert.ok(metadata.exif.includes(Buffer.from('Fixture artist'))); assert.ok(metadata.icc);
  assert.deepEqual(await fs.readFile(source), original);
});

test('closing during preparation cancels the worker and removes session files', async t => {
  const { service, source, original } = await setup(t);
  const pending = service.open(1, source);
  // Observe rejection immediately so cancellation does not create an unhandled promise.
  const failure = assert.rejects(pending, /cancelled|closed/i);
  while (!service.sessions.size) await new Promise(resolve => setImmediate(resolve));
  const session = [...service.sessions.values()][0];
  await service.close(1, session.token);
  await failure;
  assert.equal(service.sessions.size, 0);
  await assert.rejects(fs.stat(session.directory), { code: 'ENOENT' });
  assert.deepEqual(await fs.readFile(source), original);
});

test('HEIC neutral source matches the viewer JPEG for PQ, HLG and P3 without another tone curve', async t => {
  const {service}=await setup(t);
  for(const name of ['pq10','hlg10','p3-sdr']) {
    const source=path.join(__dirname,'fixtures/photo-editor',name+'.heic');
    const original=await fs.readFile(source);
    // Independent reference: the exact pre-editor PreviewPanel conversion.
    const decoded=await heicDecode({buffer:original});
    const viewer=await sharp(decoded.data,{raw:{width:decoded.width,height:decoded.height,channels:4}}).jpeg({quality:80}).toBuffer();
    const s=await service.open(1,source);
    assert.deepEqual([s.width,s.height],[decoded.width,decoded.height]);
    assert.equal(s.viewerSource,true);
    assert.equal(s.alpha,false);
    const directory=path.dirname(service.asset(s.token,'master.png'));
    assert.deepEqual(await fs.readFile(path.join(directory,'viewer.jpg')),viewer);
    assert.deepEqual(await sharp(service.asset(s.token,'master.png')).raw().toBuffer(),await sharp(viewer).raw().toBuffer());
    assert.deepEqual(await fs.readFile(source),original);
    await service.close(1,s.token);
  }
});

test('editor reuses an existing full-size viewer response rather than decoding the HEIC again', async t => {
  const source=path.join(__dirname,'fixtures/photo-editor/pq10.heic');
  const viewer=await sharp({create:{width:64,height:32,channels:3,background:'#2070b0'}}).jpeg({quality:80}).toBuffer();
  let requests=0;
  const service=new EditorService({viewerHeic:async path=>{assert.equal(path,source);requests++;return viewer;}});
  t.after(()=>service.stop());
  const s=await service.open(1,source);
  assert.equal(requests,1);
  assert.deepEqual(await sharp(service.asset(s.token,'master.png')).raw().toBuffer(),await sharp(viewer).raw().toBuffer());
});

test('tile planner covers rotated/straightened crop with bounded source halos', () => {
  const source={width:8064,height:6048};
  const g={turn:1,angle:13,flipX:true,flipY:false,crop:{x:.13,y:.07,width:.6,height:.8}};
  const {outputDimensions}=require('../src/photoEditor/tileGeometry');
  const size=outputDimensions(source,g);
  for(let index=0;index<Math.ceil(size.width/1024)*Math.ceil(size.height/1024);index++) {
    const tile=planTile(source,g,size,index),r=tile.region;
    assert.ok(r.width<=2056 && r.height<=2056);
    for(const [x,y] of [[.5,.5],[tile.width-.5,.5],[.5,tile.height-.5]]) {
      const p=sourcePoint(source,g,(tile.left+x)/size.width,(tile.top+y)/size.height);
      assert.ok(p[0]>=r.left && p[0]<=r.left+r.width && p[1]>=r.top && p[1]<=r.top+r.height);
    }
  }
});

test('48MP P3 HEIC prepares full resolution with a reduced preview and bounded source tiles', async t => {
  const {service}=await setup(t);
  const source=path.join(__dirname,'fixtures/photo-editor/p3-48mp.heic'),original=await fs.readFile(source);
  const s=await service.open(1,source);
  assert.deepEqual([s.width,s.height],[8064,6048]);
  assert.deepEqual([s.previewWidth,s.previewHeight],[2048,1536]);
  const raw=await fs.stat(path.join(path.dirname(service.asset(s.token,'master.png')),'master.rgba'));
  assert.equal(raw.size,8064*6048*4);
  assert.deepEqual(await fs.readFile(source),original);
});

test('tiled IPC enforces ordering, bounded payloads, complete assembly and cancellation', async t => {
  const {service,source,directory,original}=await setup(t);
  const s=await service.open(1,source),geometry={turn:0,angle:0,flipX:false,flipY:false,crop:{x:0,y:0,width:1,height:1}};
  const destination=path.join(directory,'tiled.png');
  const opts={...options,geometry,tileEdge:32};
  const job=await service.begin(1,s.token,opts,async()=>destination);
  const tileWorker=service.get(1,s.token).job.tileWorker, threadId=tileWorker.worker.threadId;
  await assert.rejects(service.finish(1,{token:s.token,jobId:job.jobId}),/incomplete/);
  await assert.rejects(service.nextTile(2,{token:s.token,jobId:job.jobId,index:0}));
  for(let index=0;index<job.total;index++) {
    await assert.rejects(service.nextTile(1,{token:s.token,jobId:job.jobId,index:index+1}));
    const tile=await service.nextTile(1,{token:s.token,jobId:job.jobId,index});
    await assert.rejects(service.putTile(1,{token:s.token,jobId:job.jobId,index,bytes:new Uint8Array(1)}));
    const output=Buffer.alloc(tile.width*tile.height*4),r=tile.region;
    for(let y=0;y<tile.height;y++) for(let x=0;x<tile.width;x++) {
      const p=((tile.top+y-r.top)*r.width+tile.left+x-r.left)*4;
      output.set(tile.bytes.subarray(p,p+4),(y*tile.width+x)*4);
    }
    await service.putTile(1,{token:s.token,jobId:job.jobId,index,bytes:output});
    assert.equal(service.get(1,s.token).job.tileWorker,tileWorker,'reuse one worker for the whole export');
    assert.equal(tileWorker.worker.threadId,threadId);
  }
  await service.finish(1,{token:s.token,jobId:job.jobId});
  assert.equal(tileWorker.worker.threadId,-1,'worker exits before encoding completes');
  assert.deepEqual(await sharp(destination).raw().toBuffer(),await sharp(service.asset(s.token,'master.png')).ensureAlpha().raw().toBuffer());
  const next=await service.begin(1,s.token,opts,async()=>path.join(directory,'cancel.png'));
  const cancelledWorker=service.get(1,s.token).job.tileWorker;
  await service.nextTile(1,{token:s.token,jobId:next.jobId,index:0});
  await service.cancel(1,s.token);
  assert.equal(cancelledWorker.worker.threadId,-1,'cancellation closes worker and file handles');
  await assert.rejects(fs.stat(path.join(path.dirname(service.asset(s.token,'master.png')),'assembly.tiff')),{code:'ENOENT'});
  assert.deepEqual(await fs.readFile(source),original);
});

test('strided region reads cross bounded windows; cancellation and tile-worker failure clean up and allow retry', async t => {
  const { readRegion }=require('../services/photo-editor/tile-storage');
  const {service,source,directory,original}=await setup(t);
  const pixels=Buffer.from(Array.from({length:37*23*4},(_,i)=>(i*31)%251)), raw=path.join(directory,'test.rgba');
  await fs.writeFile(raw,pixels);
  const region={left:5,top:3,width:11,height:17};
  const data=await readRegion(raw,{width:37,height:23},region,Buffer.alloc(500));
  const expected=Buffer.concat(Array.from({length:region.height},(_,y)=>pixels.subarray(((region.top+y)*37+region.left)*4,((region.top+y)*37+region.left+region.width)*4)));
  assert.deepEqual(data,expected);
  let checks=0;
  await assert.rejects(readRegion(raw,{width:37,height:23},region,Buffer.alloc(500),()=>{if(++checks>2) throw new Error('test cancel');}),/test cancel/);
  const s=await service.open(1,source), opts={...options,tileEdge:32,geometry:{turn:0,angle:0,flipX:false,flipY:false,crop:{x:0,y:0,width:1,height:1}}};
  let job=await service.begin(1,s.token,opts,async()=>path.join(directory,'cancel.png'));
  let worker=service.get(1,s.token).job.tileWorker;
  const read=service.nextTile(1,{token:s.token,jobId:job.jobId,index:0});
  // Attach before cancelling so rejection cannot become unhandled.
  const failed=assert.rejects(read,/cancelled/i);
  await service.cancel(1,s.token); await failed;
  assert.equal(worker.worker.threadId,-1);
  job=await service.begin(1,s.token,opts,async()=>path.join(directory,'failed.png'));
  worker=service.get(1,s.token).job.tileWorker;
  const stopped=worker.worker.terminate();
  const request=service.nextTile(1,{token:s.token,jobId:job.jobId,index:0});
  await assert.rejects(request,/stopped|closed/); await stopped;
  await service.cancel(1,s.token);
  assert.equal(service.get(1,s.token).job,null);
  for(const name of ['assembly.tiff','encoded']) await assert.rejects(fs.stat(path.join(path.dirname(service.asset(s.token,'master.png')),name)),{code:'ENOENT'});
  assert.deepEqual(await fs.readFile(source),original);
  await assert.rejects(fs.stat(path.join(directory,'failed.png')),{code:'ENOENT'});
  await service.begin(1,s.token,opts,async()=>path.join(directory,'retry.png'));
  await service.cancel(1,s.token);
});
