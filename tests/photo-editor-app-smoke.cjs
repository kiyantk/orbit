// Real WebGL, isolated fixtures/userData, hidden windows. --dev uses the normal
// CRA development server at localhost:3107 (including React performance tracks).
// Optional first argument: unpacked application archive/directory.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const Module = require('node:module');
if (!process.versions.electron) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-editor-smoke-'));
  try {
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
    const result = require('node:child_process').spawnSync(require('electron'), [__filename, path.resolve(process.argv[2] || '.'), temporary,...process.argv.slice(3)], {
      env, encoding: 'utf8', windowsHide: true, timeout: 240000, maxBuffer: 4 * 1024 * 1024,
    });
    process.stdout.write(result.stdout || ''); process.stderr.write(result.stderr || '');
    if (result.error) throw result.error;
    if(result.status===0 && !result.stdout?.includes('"editor":')) throw new Error('Electron exited before the editor smoke assertions completed.');
    process.exitCode = result.status ?? 1;
  } finally {
    assert.equal(path.dirname(temporary), path.resolve(os.tmpdir()));
    assert.ok(path.basename(temporary).startsWith('orbit-editor-smoke-'));
    fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
} else {
  const electron = require('electron');
  const { app, BrowserWindow } = electron;
  const root = path.resolve(process.argv[2]), temporary = path.resolve(process.argv[3]);
  const requireApp = Module.createRequire(path.join(root, 'package.json'));
  const sharp = requireApp('sharp');
  app.setPath('userData', temporary);
  app.getAppPath = () => root;
  Object.defineProperty(app, 'isPackaged', { value: true });
  const large=process.argv.includes('--48mp'), perf=process.argv.includes('--24mp');
  const development=process.argv.includes('--dev');
  const refresh=process.argv.includes('--refresh');
  const heic=process.argv.includes('--heic') || perf;
  const timer = setTimeout(() => { console.error('Editor smoke timed out'); app.exit(1); }, 230000);
  let destination = path.join(temporary, 'copy.png');
  let tileEdge=1024;
  let heicDecodeJobs=0;
  let sessionDirectory;
  let editorOpenJobs=0;
  const errors = [];
  process.on('unhandledRejection',error=>{console.error('Unhandled main error:',error);finish(1);});
  process.on('uncaughtException',error=>{console.error('Uncaught main error:',error);finish(1);});
  async function waitFor(check, name) {
    const until = Date.now()+((large||perf||development)?120000:30000);
    while (Date.now()<until) { if (await check()) return; await new Promise(resolve=>setTimeout(resolve,100)); }
    throw new Error('Timed out: '+name);
  }
  async function run() {
    // Keep this synthetic app isolated from a running Orbit instance and from
    // Windows socket reuse delays. Renderer URLs stay the real app URLs; only
    // this Electron test session redirects them to its ephemeral media server.
    const http=require('node:http'),listen=http.Server.prototype.listen;
    http.Server.prototype.listen=function(port,...args) {
      if(port===54055) {
        this.once('listening',()=>{
          const isolatedPort=this.address().port;
          electron.session.defaultSession.webRequest.onBeforeRequest({urls:['http://localhost:54055/*']},(request,callback)=>{
            callback(isolatedPort===54055?{}:{redirectURL:request.url.replace('localhost:54055',`localhost:${isolatedPort}`)});
          });
        });
        port=0;
      }
      return listen.call(this,port,...args);
    };
    const source = path.join(temporary, 'photos'); fs.mkdirSync(source);
    fs.mkdirSync(path.join(temporary,'data'));
    fs.writeFileSync(path.join(temporary,'data/config.json'), JSON.stringify({ welcomePopupSeen:true,indexedFolders:[source],explorerDateScroll:false }));
    const width=perf?5712:heic?64:large?8064:2304, height=perf?4284:heic?32:large?6048:1536;
    let input=heic?null:Buffer.alloc(width*height*3);
    if(input) for(let y=0;y<height;y++) for(let x=0;x<width;x++) { const i=(y*width+x)*3; input[i]=30+(x%96)*2; input[i+1]=20+(y%64)*3; input[i+2]=100; }
    const original=heic ? fs.readFileSync(path.join(__dirname,'fixtures/photo-editor',perf?'p3-24mp.heic':'pq10.heic')) : await sharp(input,{raw:{width,height,channels:3}}).png().toBuffer();
    const sourceFile=path.join(source,heic?'image.heic':'image.png'); fs.writeFileSync(sourceFile,original);
    const originalLoad=Module._load;
    class HiddenWindow extends BrowserWindow {
      constructor(options) {
        super({...options,show:false,webPreferences:{...options.webPreferences,backgroundThrottling:false}});
        this.webContents.on('console-message',(_event,_level,message)=>{
          if(/Uncaught|Unhandled|compile error|shader error|Cannot find module/i.test(message)) { errors.push(message); console.error(message); }
        });
      }
      show() {}
      loadFile(filename,...args) {
        return development && path.basename(filename)==='index.html' ? this.loadURL('http://localhost:3107') : super.loadFile(filename,...args);
      }
    }
    Object.defineProperty(HiddenWindow,'name',{value:'BrowserWindow'});
    const ipcMain=new Proxy(electron.ipcMain,{get(target,key){
      if(key==='handle') return (channel,handler)=>target.handle(channel,channel==='photo-editor:begin'
        ? (event,data)=>handler(event,{...data,tileEdge:Math.min(tileEdge,data.tileEdge)}) : handler);
      const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;
    }});
    Module._load=function(request,parent,...args) {
      if(request==='electron') return {...electron,ipcMain,BrowserWindow:HiddenWindow,dialog:{...electron.dialog,
        showSaveDialog:async()=>({canceled:false,filePath:destination}),
        showMessageBox:async options=>{throw new Error(`Unexpected application dialog: ${options.message} ${options.detail||''}`);},
      }};
      if(String(request).endsWith('photo-editor/editor-service') || String(request).endsWith('photo-editor\\editor-service')) {
        const service=originalLoad.call(this,request,parent,...args);
        return {...service,EditorService:class extends service.EditorService {
          async open(...values) { editorOpenJobs++;const result=await super.open(...values);sessionDirectory=this.sessions.get(result.token).directory;return result; }
        }};
      }
      if(request==='worker_threads' || request==='node:worker_threads') {
        const threads=originalLoad.call(this,request,parent,...args);
        return {...threads,Worker:class extends threads.Worker {
          constructor(filename,options) { if(path.basename(String(filename))==='heic-worker.js') heicDecodeJobs++; super(filename,options); }
        }};
      }
      return originalLoad.call(this,request,parent,...args);
    };
    try { requireApp(path.join(root,'main.js')); } finally { Module._load=originalLoad; }
    let window;
    await waitFor(()=>{window=BrowserWindow.getAllWindows().find(w=>/index\.html|localhost:3107/.test(w.webContents.getURL()));return window&&!window.webContents.isLoading();},'renderer');
    const evaluate=script=>window.webContents.executeJavaScript(script);
    const ipc=(channel,value)=>evaluate(`window.electron.ipcRenderer.invoke(${JSON.stringify(channel)},${JSON.stringify(value)})`);
    const click=label=>evaluate(`[...document.querySelectorAll('.photo-editor button')].find(b=>b.textContent===${JSON.stringify(label)}).click()`);
    await waitFor(()=>evaluate('Boolean(window.electron?.photoEditor && document.querySelector(".side-bar"))'),'application');
    assert.equal((await ipc('index-files',[source])).success,true);
    const loaded=new Promise(resolve=>window.webContents.once('did-finish-load',resolve)); window.webContents.reload(); await loaded;
    await waitFor(()=>evaluate('Boolean(document.querySelector(".thumb-img"))'),'thumbnail');
    await evaluate('document.querySelector(".thumb-img").parentElement.click()');
    await waitFor(()=>evaluate('Boolean(document.querySelector(".normal-image"))'),'selection');
    await evaluate('document.querySelector(".normal-image").click()');
    await waitFor(()=>evaluate('Boolean(document.querySelector(".fullscreen-edit"))'),'fullscreen edit button');
    if(heic && !perf) {
      await waitFor(()=>evaluate('document.querySelector(".fullscreen-image")?.naturalWidth>0'),'viewer HEIC conversion');
      const url=await evaluate('document.querySelector(".fullscreen-image").src');
      const viewer=Buffer.from(await evaluate(`fetch(${JSON.stringify(url)}).then(r=>r.arrayBuffer()).then(b=>Array.from(new Uint8Array(b)))`));
      input=await sharp(viewer).removeAlpha().raw().toBuffer();
      assert.equal(await evaluate('getComputedStyle(document.querySelector(".fullscreen-image")).filter'),'none');
    }
    if(perf || refresh) await evaluate(`(() => {
      // Capture one preview pixel synchronously before browser presentation
      // clears its framebuffer. Only four numbers are retained by this test.
      const getContext=HTMLCanvasElement.prototype.getContext;
      const seen=new WeakSet();
      HTMLCanvasElement.prototype.getContext=function(...args) {
        const gl=getContext.apply(this,args);
        if(gl && /^webgl|experimental-webgl$/.test(args[0]) && !seen.has(gl)) {
          seen.add(gl);const draw=gl.drawArrays.bind(gl),canvas=this;
          gl.drawArrays=(...values)=>{ draw(...values);
            if(canvas.closest('.editor-preview')) {
              const pixel=new Uint8Array(4);gl.readPixels(Math.floor(canvas.width/2),Math.floor(canvas.height/2),1,1,gl.RGBA,gl.UNSIGNED_BYTE,pixel);
              window.editorPreviewPixel=Array.from(pixel);
              window.editorPreviewFrames=(window.editorPreviewFrames||0)+1;
            }
          };
        }
        return gl;
      };
    })()`);
    await evaluate('document.querySelector(".fullscreen-edit").click()');
    await waitFor(()=>evaluate(`[...document.querySelectorAll('.photo-editor button')].some(b=>b.textContent==='Save copy'&&!b.disabled)`),'GL preview');
    const alert=await evaluate('document.querySelector(".photo-editor [role=alert]")?.textContent');
    assert.ok(!alert,alert);
    assert.equal(await evaluate('Boolean(document.querySelector(".editor-status .editor-save")) && !document.querySelector(".editor-status small")'),true);
    assert.equal(await evaluate(`(() => {
      const button=document.querySelector('.photo-editor .menubar-minimize-btn'),r=button.getBoundingClientRect();
      return document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)?.closest('.menu-bar')===button.closest('.menu-bar');
    })()`),true,'editor title bar remains visible and interactive');
    assert.equal(await evaluate('Boolean(document.querySelector(".editor-toolbar [data-icon=sliders]")) && Boolean(document.querySelector(".fullscreen-edit [data-icon=sliders]"))'),true);
    if(!large && !heic) {
      window.unmaximize();
      await waitFor(()=>!window.isMaximized(),'window restore for layout checks');
      for(const width of [788,1200]) {
        window.setContentSize(width,800);
        await waitFor(()=>evaluate(`innerWidth===${width}`),'editor window resize');
        await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        const layout=await evaluate(`(() => {
          const identity=document.querySelector('.editor-identity').getBoundingClientRect();
          const sidebar=document.querySelector('.editor-sidebar').getBoundingClientRect();
          const controls=document.querySelector('.editor-history-controls').getBoundingClientRect();
          const close=document.querySelector('.editor-close').getBoundingClientRect();
          return {identity:identity.width,sidebar:sidebar.width,inset:controls.left-sidebar.right,controlsHeight:controls.height,close:close.right,closeWidth:close.width,closeHeight:close.height,closeSpace:document.querySelector('.editor-close-section').getBoundingClientRect().height-24,overflow:document.querySelector('.editor-toolbar').scrollWidth-innerWidth};
        })()`);
        assert.equal(layout.identity,280);assert.equal(layout.sidebar,280);assert.equal(layout.inset,12);
        assert.ok(Math.abs(layout.closeWidth-layout.closeHeight)<.1,'editor close button is square');
        assert.ok(Math.abs(layout.closeHeight-layout.closeSpace)<.1,'editor close button fills available toolbar height');
        if(width===1200) assert.ok(Math.abs(layout.closeHeight-layout.controlsHeight)<.1,'close button matches the controls height');
        assert.ok(layout.close<=width-11.9 && layout.overflow<=1,`toolbar stays within ${width}px: ${JSON.stringify(layout)}`);
      }
      assert.equal(await evaluate(`getComputedStyle(document.querySelector('.editor-aspect')).fontSize==='13px' && getComputedStyle(document.querySelector('.editor-aspect select')).fontSize==='13px'`),true,'Crop label and select use sidebar font size');
      assert.equal(await evaluate(`Boolean(document.querySelector('[aria-label="Rotate left"] [data-icon="rotate-left"]')) && Boolean(document.querySelector('[aria-label="Rotate right"] [data-icon="rotate-right"]'))`),true,'quarter-turn buttons use Font Awesome');
      for(const theme of ['cosmic','midnight','glacier']) {
        const result=await evaluate(`(() => {
          document.documentElement.dataset.theme=${JSON.stringify(theme)};
          const app=document.querySelector('.App'),reference=document.createElement('div');reference.className='action-panel';reference.style.visibility='hidden';
          app.appendChild(reference);
          const properties=['backgroundImage','borderTopWidth','borderTopColor','borderRadius','backdropFilter','boxShadow'];
          const a=getComputedStyle(reference),b=getComputedStyle(document.querySelector('.editor-preview-info'));
          const glass=properties.every(key=>a[key]===b[key]);reference.remove();
          const button=document.createElement('button');button.className='settings-save-btn';button.style.visibility='hidden';app.appendChild(button);
          const c=getComputedStyle(button),d=getComputedStyle(document.querySelector('.editor-save'));
          const save=['backgroundColor','fontSize','paddingLeft','paddingRight','borderTopWidth','borderRadius'].every(key=>c[key]===d[key]);button.remove();
          return {glass,save};
        })()`);
        assert.deepEqual(result,{glass:true,save:true},`shared glass and save-button styles in ${theme}`);
      }
      await evaluate('document.documentElement.dataset.theme="cosmic"');
      await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
      if(process.argv.includes('--screenshots')) fs.writeFileSync(path.join(os.tmpdir(),'orbit-editor-layout-review.png'),(await window.webContents.capturePage()).toPNG());
      await evaluate(`document.querySelector('.editor-preview-image').dispatchEvent(new WheelEvent('wheel',{bubbles:true,deltaY:-100}))`);
      await waitFor(()=>evaluate('document.querySelector(".editor-preview-image").style.transform.includes("scale(1.1)")'),'preview zoom');
      await evaluate(`(() => {
        const image=document.querySelector('.editor-preview-image');image.setPointerCapture=()=>{};
        image.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,button:0,pointerId:1,clientX:0,clientY:0}));
        image.dispatchEvent(new PointerEvent('pointermove',{bubbles:true,pointerId:1,clientX:100000,clientY:-100000}));
        image.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,pointerId:1}));delete image.setPointerCapture;
      })()`);
      await evaluate('new Promise(resolve=>requestAnimationFrame(resolve))');
      const overlap=await evaluate(`(() => {
        const a=document.querySelector('.editor-preview-image').getBoundingClientRect(),b=document.querySelector('.editor-preview').getBoundingClientRect();
        return {x:Math.min(a.right,b.right)-Math.max(a.left,b.left),y:Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top),minX:Math.min(a.width,b.width)*.25,minY:Math.min(a.height,b.height)*.25};
      })()`);
      assert.ok(overlap.x>=overlap.minX-1 && overlap.y>=overlap.minY-1,'extreme pan leaves a recoverable image area');
      const transform=await evaluate('document.querySelector(".editor-preview-image").style.transform');
      await click('Before');assert.equal(await evaluate('document.querySelector(".editor-preview-image").style.transform'),transform);
      await click('Before');
      await evaluate(`[...document.querySelectorAll('.editor-preview-info button')].find(button=>button.textContent==='Fit').click()`);
    }
    if(refresh) {
      assert.equal(development,true,'--refresh requires --dev');
      const component=path.join(root,'src/components/photo-editor/PhotoEditor.js');
      const probe='\n// Orbit temporary Fast Refresh smoke probe\nwindow.__orbitRefreshProbe=(window.__orbitRefreshProbe||0)+1;\n';
      const directory=sessionDirectory, opens=editorOpenJobs;
      await evaluate(`(() => {
        const name=Object.keys(window).find(key=>key.startsWith('webpackHotUpdate')&&typeof window[key]==='function');
        if(!name) throw new Error('Webpack hot-update callback is unavailable.');
        const update=window[name];window.editorHotUpdates=0;
        window[name]=(...args)=>{window.editorHotUpdates++;window.editorHotFrame=window.editorPreviewFrames||0;return update(...args);};
      })()`);
      await evaluate(`(() => {const input=document.querySelector('#editor-contrast');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'35');input.dispatchEvent(new Event('input',{bubbles:true}));})()`);
      await evaluate(`(() => {const input=document.querySelector('.editor-toolbar select');input.value='png';input.dispatchEvent(new Event('change',{bubbles:true}));})()`);
      let updates=await evaluate('window.editorHotUpdates');
      try {
        fs.appendFileSync(component,probe);
        await waitFor(()=>evaluate(`window.editorHotUpdates>${updates} && window.__orbitRefreshProbe>0`),'actual webpack hot update');
        await waitFor(()=>evaluate(`(window.editorPreviewFrames||0)>window.editorHotFrame && !document.querySelector('.photo-editor [role=alert]')`),'preview after real Fast Refresh');
        assert.equal(editorOpenJobs,opens,'Fast Refresh retains the prepared source');
        assert.equal(sessionDirectory,directory);assert.ok(fs.existsSync(path.join(directory,'master.png')));
        assert.equal(await evaluate('document.querySelector("#editor-contrast").value'),'35');
        assert.equal(await evaluate('document.querySelector(".editor-toolbar select").value'),'png');
      } finally {
        updates=await evaluate('window.editorHotUpdates');
        // Remove only this probe, preserving any concurrent workspace edits.
        fs.writeFileSync(component,fs.readFileSync(component,'utf8').replace(probe,''));
      }
      await waitFor(()=>evaluate(`window.editorHotUpdates>${updates}`),'source restoration hot update');
      await waitFor(()=>evaluate(`(window.editorPreviewFrames||0)>window.editorHotFrame && !document.querySelector('.photo-editor [role=alert]')`),'preview after restoring source');
      assert.equal(editorOpenJobs,opens);assert.equal(sessionDirectory,directory);
      await click('Reset all');
      console.log(JSON.stringify({fastRefresh:'passed',editorOpenJobs,adjustmentsPreserved:true,previewRepainted:true}));
    }
    await evaluate('document.querySelector("#editor-angle").focus()');
    await waitFor(()=>evaluate('Boolean(document.querySelector(".editor-straighten-grid"))'),'straighten alignment grid');
    await evaluate('document.querySelector("#editor-angle").blur()');
    await waitFor(()=>evaluate('!document.querySelector(".editor-straighten-grid")'),'grid hides after interaction');
    await evaluate(`(() => {const s=document.querySelector('.editor-aspect select');s.value='freeform';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    await waitFor(()=>evaluate('document.querySelector(".editor-preview-image").style.cursor==="crosshair"'),'freeform option');
    await evaluate(`(() => {const s=document.querySelector('.editor-aspect select');s.value='';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    if(perf) {
      const adjustments={contrast:35,shadows:65,highlights:-60,whites:25,blacks:-25,warmth:40,tint:-20,vibrance:75};
      for(const [name,value] of Object.entries(adjustments)) await evaluate(`(() => { const input=document.querySelector('#editor-${name}');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(String(value))});input.dispatchEvent(new Event('input',{bubbles:true})); })()`);
      await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
      const preview=await evaluate('window.editorPreviewPixel');
      assert.equal(preview?.length,4,'actual preview pixel captured');
      // Measure the application without retaining full-size fixture/readback
      // arrays in the harness. All three saves use the real renderer and IPC.
      const rss=()=>app.getAppMetrics().reduce((sum,p)=>sum+(p.memory?.workingSetSize||0),0)/1024;
      const baselineMiB=rss(); let peakMiB=baselineMiB;
      const sample=setInterval(()=>{peakMiB=Math.max(peakMiB,rss());},100);
      const measurements=[]; let previewExportMaxError=0;
      await evaluate(`(() => {
        window.editorMeasureMax=0;
        const measure=performance.measure.bind(performance);
        performance.measure=(...args)=>{ const detail=args[1]?.detail;
          if(detail) window.editorMeasureMax=Math.max(window.editorMeasureMax,JSON.stringify(detail).length);
          return measure(...args); };
      })()`);
      try {
        for(let n=0;n<3;n++) {
          destination=path.join(temporary,`performance-${n}.jpg`);
          const started=Date.now(); await click('Save copy');
          await waitFor(()=>evaluate(`document.querySelector('.editor-status').textContent.includes('Saved copy:') && document.querySelector('.editor-status').textContent.includes('performance-${n}.jpg')`),'24MP export');
          measurements.push({milliseconds:Date.now()-started,workingSetMiB:Math.round(rss())});
          const meta=await sharp(destination).metadata(); assert.deepEqual([meta.width,meta.height],[width,height]);
          const pixel=await sharp(destination).extract({left:width/2,top:height/2,width:1,height:1}).removeAlpha().raw().toBuffer();
          for(let c=0;c<3;c++) {
            previewExportMaxError=Math.max(previewExportMaxError,Math.abs(pixel[c]-preview[c]));
            assert.ok(Math.abs(pixel[c]-preview[c])<=3,`preview/export channel ${c}: ${preview[c]} vs ${pixel[c]}`);
          }
          assert.equal(await evaluate('Boolean(document.querySelector(".photo-editor [role=alert]"))'),false);
        }
      } finally { clearInterval(sample); }
      const maxMeasureBytes=await evaluate('window.editorMeasureMax');
      assert.ok(maxMeasureBytes<256*1024,`React performance detail grew to ${maxMeasureBytes} bytes`);
      assert.ok(peakMiB<2500,`Application working sets grew to ${peakMiB} MiB`);
      assert.ok(measurements.every(m=>m.milliseconds<30000),'24MP export took over 30 seconds');
      assert.equal(heicDecodeJobs,1); assert.deepEqual(fs.readFileSync(sourceFile),original); assert.deepEqual(errors,[]);
      await evaluate('document.querySelector(".editor-close").click()');
      await waitFor(()=>evaluate('!document.querySelector(".photo-editor")'),'resource cleanup');
      assert.ok(sessionDirectory,'captured editor-owned session path');
      await waitFor(()=>!fs.existsSync(sessionDirectory),'session file cleanup');
      console.log(JSON.stringify({editor:'24MP repeat export passed',development,export:`${width}x${height} JPEG`,adjustments,previewExportMaxError,baselineMiB:Math.round(baselineMiB),peakMiB:Math.round(peakMiB),measurements,maxMeasureBytes,heicDecodeJobs,originalUnchanged:true}));
      return;
    }
    await evaluate(`(() => { const select=document.querySelector('.editor-toolbar select');select.value='png';select.dispatchEvent(new Event('change',{bubbles:true})); })()`);
    // Export has to exercise the exact GLSL graph and readback, not a CPU mock.
    await click('Save copy');
    await waitFor(()=>evaluate('document.querySelector(".editor-status").textContent.includes("Saved copy:")'),'full-size GPU export');
    const exported=await sharp(destination).removeAlpha().raw().toBuffer();
    assert.equal((await sharp(destination).metadata()).format,'png');
    assert.equal(exported.length,input.length);
    let maxError=0; for(let i=0;i<input.length;i++) maxError=Math.max(maxError,Math.abs(exported[i]-input[i]));
    assert.ok(maxError<=3,`identity pixel error ${maxError}`);
    const safeDestination=destination;destination=sourceFile;
    await click('Save copy');
    await waitFor(()=>evaluate('document.querySelector(".editor-status [role=alert]")?.textContent.includes("original")'),'protected original error');
    const alignment=await evaluate(`(() => {
      const box=document.querySelector('.editor-status-messages').getBoundingClientRect(),alert=document.querySelector('.editor-status [role=alert]').getBoundingClientRect();
      return {difference:Math.abs((box.top+box.bottom-alert.top-alert.bottom)/2),emptyStatus:Boolean(document.querySelector('.editor-status [role=status]'))};
    })()`);
    assert.ok(alignment.difference<=1 && !alignment.emptyStatus,'standalone error is vertically centered');
    destination=safeDestination;
    // The mocked native save dialog accepts replacement of an existing copy.
    await click('Save copy');
    await waitFor(()=>evaluate('document.querySelector(".editor-status").textContent.includes("Saved copy:")'),'confirmed replacement');
    assert.equal(await evaluate('Boolean(document.querySelector(".photo-editor [role=alert]"))'),false);
    assert.deepEqual(await sharp(destination).removeAlpha().raw().toBuffer(),exported);
    if(large || heic) {
      assert.deepEqual(fs.readFileSync(sourceFile),original);
      const metadata=await sharp(destination).metadata();
      assert.deepEqual([metadata.width,metadata.height],[width,height]);
      if(heic) assert.equal(heicDecodeJobs,1,'PreviewPanel and editor share one full-resolution HEIC conversion');
      assert.deepEqual(errors,[]);
      console.log(JSON.stringify({editor:heic?'HEIC viewer parity passed':'48MP passed',heicDecodeJobs,export:`${width}x${height}`,pixels:width*height,shaderIdentityMaxError:maxError,tiles:Math.ceil(width/1024)*Math.ceil(height/1024),originalUnchanged:true,confirmedReplacement:true}));
      return;
    }
    await evaluate(`(() => { const input=document.querySelector('#editor-exposure'); input.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}));
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'1'); input.dispatchEvent(new Event('input',{bubbles:true})); input.dispatchEvent(new KeyboardEvent('keyup',{key:'ArrowRight',bubbles:true})); })()`);
    // Change pixels and replace the same file through native confirmation.
    await click('Save copy');
    await waitFor(()=>evaluate('document.querySelector(".editor-status").textContent.includes("Saved copy:")'),'exposure replacement');
    const exposed=await sharp(destination).removeAlpha().raw().toBuffer();
    const channel=v=>{const c=v/255; const l=c<=.04045?c/12.92:((c+.055)/1.055)**2.4;return Math.round(255*(l*2<=.0031308?l*2*12.92:1.055*(l*2)**(1/2.4)-.055));};
    for(let c=0;c<3;c++) assert.ok(Math.abs(exposed[c]-channel(input[c]))<=3,'one exposure stop doubles linear light');
    await click('Reset all');
    await evaluate(`(() => { const input=document.querySelector('#editor-contrast');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'100');input.dispatchEvent(new Event('input',{bubbles:true})); })()`);
    destination=path.join(temporary,'contrast.png'); await click('Save copy');
    await waitFor(()=>evaluate('document.querySelector(".editor-status").textContent.includes("contrast.png")'),'contrast export');
    const contrasted=await sharp(destination).removeAlpha().raw().toBuffer();
    // Independent perceptual constraints: dark channels fall, bright channels
    // rise substantially, without flattening into hard clipping.
    assert.ok(contrasted[0]<input[0]/3 && contrasted[1]<input[1]/3,'stronger shadows');
    assert.ok(contrasted[90*3]>input[90*3]+30 && contrasted[90*3]<255,'stronger highlights without clipping');
    await click('Reset all');
    // Crop ratio and quarter rotation, then reset, comparison and viewer return.
    await evaluate(`(() => { const s=document.querySelector('.editor-aspect select');s.value='1';s.dispatchEvent(new Event('change',{bubbles:true})); })()`);
    destination=path.join(temporary,'cropped.png');
    await click('Save copy');
    await waitFor(()=>fs.existsSync(destination),'cropped export');
    await waitFor(()=>evaluate('document.querySelector(".editor-status").textContent.includes("cropped.png")'),'crop complete');
    const crop=await sharp(destination).metadata(); assert.equal(crop.width,height); assert.equal(crop.height,height);
    await evaluate(`document.querySelector('[aria-label="Rotate right"]').click()`);
    destination=path.join(temporary,'rotated.png');
    await click('Save copy');
    await waitFor(()=>evaluate('document.querySelector(".editor-status").textContent.includes("rotated.png")'),'rotation export');
    const rotated=await sharp(destination).removeAlpha().raw().toBuffer();
    const expected=await sharp(original).rotate(90).removeAlpha().raw().toBuffer();
    let rotationError=0; for(let i=0;i<expected.length;i++) rotationError=Math.max(rotationError,Math.abs(expected[i]-rotated[i]));
    assert.ok(rotationError<=3,`rotation pixel error ${rotationError}`);
    await click('Flip horizontal');
    destination=path.join(temporary,'flipped.png');
    await click('Save copy');
    await waitFor(()=>evaluate('document.querySelector(".editor-status").textContent.includes("flipped.png")'),'flip export');
    const flipped=await sharp(destination).removeAlpha().raw().toBuffer();
    const expectedFlip=await sharp(await sharp(original).rotate(90).png().toBuffer()).flop().removeAlpha().raw().toBuffer();
    let flipError=0; for(let i=0;i<expectedFlip.length;i++) flipError=Math.max(flipError,Math.abs(expectedFlip[i]-flipped[i]));
    assert.ok(flipError<=3,`horizontal flip after rotation error ${flipError}`);
    // Changing tile boundaries must not change geometry, sharpness, grain or vignette.
    for(const [name,value] of Object.entries({angle:7.2,sharpness:70,grain:35,vignette:40,warmth:20,tint:-5,contrast:15,whites:40,blacks:-35,shadows:65,highlights:-60,vibrance:80})) {
      await evaluate(`(() => { const input=document.querySelector('#editor-${name}'); input.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}));
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(String(value))});input.dispatchEvent(new Event('input',{bubbles:true}));input.dispatchEvent(new KeyboardEvent('keyup',{key:'ArrowRight',bubbles:true})); })()`);
    }
    destination=path.join(temporary,'detail-1024.png'); await click('Save copy');
    await waitFor(()=>evaluate('document.querySelector(".editor-status").textContent.includes("detail-1024.png")'),'detail tiles');
    const detail=await sharp(destination).raw().toBuffer();
    tileEdge=512; destination=path.join(temporary,'detail-512.png'); await click('Save copy');
    await waitFor(()=>evaluate('document.querySelector(".editor-status").textContent.includes("detail-512.png")'),'shifted tile boundaries');
    const detailSmall=await sharp(destination).raw().toBuffer();
    let seamDifference=0; for(let i=0;i<detail.length;i++) seamDifference+=Math.abs(detail[i]-detailSmall[i]);
    assert.ok(seamDifference/detail.length<.05,`tile size mean pixel difference ${seamDifference/detail.length}`);
    await click('Before');
    assert.equal(await evaluate('document.querySelector(".editor-preview-info").textContent.includes("Before")'),true);
    await click('Reset all');
    await evaluate('document.querySelector(".editor-close").click()');
    await waitFor(()=>evaluate('Boolean(document.querySelector(".photo-editor .welcome-popup"))'),'discard guard');
    for(const width of [788,1200]) {
      window.setContentSize(width,800);
      await waitFor(()=>evaluate(`innerWidth===${width}`),'popup viewport resize');
      const sizing=await evaluate(`(() => {const popup=document.querySelector('.photo-editor .welcome-popup');return {width:popup.style.width,maxWidth:popup.style.maxWidth,actual:popup.getBoundingClientRect().width};})()`);
      assert.equal(sizing.width,'50%');assert.equal(sizing.maxWidth,'460px');
      assert.ok(Math.abs(sizing.actual-Math.min(width*.5,460))<1,'editor popup retains 50% width with a 460px cap');
    }
    for(const theme of ['cosmic','midnight','glacier']) {
      const matches=await evaluate(`(() => {
        document.documentElement.dataset.theme=${JSON.stringify(theme)};
        const actual=document.querySelector('.photo-editor .welcome-popup-overlay'),reference=actual.cloneNode(true);
        document.querySelector('.App').appendChild(reference);
        const properties=['textAlign','fontSize','fontFamily','paddingTop','paddingRight','paddingBottom','paddingLeft','borderTopWidth','borderRadius','backgroundColor','display','justifyContent','alignItems'];
        const selectors=['.welcome-popup h2','.welcome-popup-content','.popup-bottom-bar','.settings-cancel-btn','.settings-save-btn'];
        const matches=selectors.every(selector=>{
          const a=getComputedStyle(actual.querySelector(selector)),b=getComputedStyle(reference.querySelector(selector));
          return properties.every(key=>a[key]===b[key]);
        });reference.remove();return matches;
      })()`);
      assert.equal(matches,true,`discard popup matches shared popup styling in ${theme}`);
    }
    await evaluate('document.documentElement.dataset.theme="cosmic"');
    await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    if(process.argv.includes('--screenshots')) fs.writeFileSync(path.join(os.tmpdir(),'orbit-editor-discard-review.png'),(await window.webContents.capturePage()).toPNG());
    await click('Discard edits');
    await waitFor(()=>evaluate('!document.querySelector(".photo-editor")'),'editor closes');
    assert.equal(await evaluate('Boolean(document.querySelector(".fullscreen-image"))'),true);
    assert.deepEqual(fs.readFileSync(sourceFile),original);
    assert.deepEqual(errors,[]);
    console.log(JSON.stringify({editor:'passed',shaderIdentityMaxError:maxError,export:`${width}x${height} PNG`,exposure:'linear-light +1 EV',crop:`${height}x${height}`,rotationError,tileSizeMeanError:seamDifference/detail.length,confirmedReplacement:true,originalUnchanged:true,visibleWindows:0}));
  }
  app.whenReady().then(run).then(()=>finish(0),error=>{console.error(error);finish(1);});
  function finish(code) {
    clearTimeout(timer); app.once('will-quit',()=>app.exit(code));
    for(const window of BrowserWindow.getAllWindows()) window.destroy();
    setTimeout(()=>app.exit(code),5000).unref(); app.quit();
  }
}
