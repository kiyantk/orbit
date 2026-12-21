// Real GPU tests of the exact gl-react shader/uniforms, without CPU substitutes.
// Uses only synthetic pixels, hidden windows and isolated Electron userData.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
if (!process.versions.electron) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-adjustments-'));
  try {
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
    const result = require('node:child_process').spawnSync(require('electron'), [__filename, temporary, ...process.argv.slice(2)], {
      env, encoding: 'utf8', windowsHide: true, timeout: 90000, maxBuffer: 1024*1024,
    });
    process.stdout.write(result.stdout || ''); process.stderr.write(result.stderr || '');
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally {
    assert.equal(path.dirname(temporary), path.resolve(os.tmpdir()));
    assert.ok(path.basename(temporary).startsWith('orbit-adjustments-'));
    fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
} else {
  const { app, BrowserWindow } = require('electron');
  app.setPath('userData', process.argv[2]);
  const root = path.resolve(__dirname, '..');
  // Transpile only these ES modules using CRA's already installed Babel. No
  // application route, development-only API or second rendering algorithm.
  const Module = require('node:module'), original = Module._extensions['.js'];
  const prefix = path.join(root, 'src', 'photoEditor') + path.sep;
  Module._extensions['.js'] = (module, filename) => {
    if (!filename.startsWith(prefix)) return original(module, filename);
    const code = require('@babel/core').transformFileSync(filename, {
      babelrc: false, configFile: false, plugins: ['@babel/plugin-transform-modules-commonjs'],
    }).code;
    module._compile(code, filename);
  };
  let editor, defaults;
  try { editor = require('../src/photoEditor/shaders'); defaults = require('../src/photoEditor/state').DEFAULTS; }
  finally { Module._extensions['.js'] = original; }
  const shader = require('gl-react').Shaders.get(editor.shaders.edit);
  const fixture = path.join(__dirname, 'fixtures/photo-editor/unaffected-controls.json');
  const baselineStates = [{}, { exposure: 1 }, { exposure: -1 }, { brightness: 60 }, { brightness: -60 },
    { contrast: 60 }, { contrast: -60 }, { saturation: 60 }, { saturation: -60 },
    { sharpness: 75 }, { vignette: 70 }, { grain: 40 }];
  const chart = [];
  for (let y=0;y<8;y++) for (let x=0;x<32;x++) chart.push((x*43+y*17)%256, (x*7+y*31)%256, (x*19+y*53)%256, y===7?x*8:255);
  const ramp = Array.from({length:256},(_,x)=>[x,x,x,255]).flat();
  const channel = (pixels, x, c=0) => pixels[x*4+c];
  const linear = v => { const c=v/255; return c<=.04045?c/12.92:((c+.055)/1.055)**2.4; };
  const luminance = p => .2126*linear(p[0])+.7152*linear(p[1])+.0722*linear(p[2]);
  // Independent perceptual measurements of GPU output, not a CPU version of
  // the adjustment algorithms. Quantized RGB gets a small comparison tolerance.
  const oklab = p => {
    const r=linear(p[0]),g=linear(p[1]),b=linear(p[2]);
    const l=Math.cbrt(.4122214708*r+.5363325363*g+.0514459929*b);
    const m=Math.cbrt(.2119034982*r+.6806995451*g+.1073969566*b);
    const s=Math.cbrt(.0883024619*r+.2817188376*g+.6299787005*b);
    const a=1.9779984951*l-2.428592205*m+.4505937099*s,bb=.0259040371*l+.7827717662*m-.808675766*s;
    return {lightness:.2104542553*l+.793617785*m-.0040720468*s,chroma:Math.hypot(a,bb),hue:Math.atan2(bb,a)};
  };
  async function run() {
    const window = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
    await window.loadURL('data:text/html,<meta charset="utf-8"><title>Orbit GPU adjustment tests</title>');
    await window.webContents.executeJavaScript(`(() => {
      const canvas=document.createElement('canvas');
      const gl=canvas.getContext('webgl',{alpha:true,premultipliedAlpha:false,preserveDrawingBuffer:false});
      if(!gl) throw new Error('WebGL is unavailable');
      const compile=(type,source)=>{const s=gl.createShader(type);gl.shaderSource(s,source);gl.compileShader(s);
        if(!gl.getShaderParameter(s,gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));return s;};
      const program=gl.createProgram();
      const vertex=compile(gl.VERTEX_SHADER,${JSON.stringify(shader.vert)}), fragment=compile(gl.FRAGMENT_SHADER,${JSON.stringify(shader.frag)});
      gl.attachShader(program,vertex);gl.attachShader(program,fragment);gl.linkProgram(program);
      if(!gl.getProgramParameter(program,gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
      gl.useProgram(program);gl.disable(gl.DITHER);gl.disable(gl.BLEND);
      const buffer=gl.createBuffer();gl.bindBuffer(gl.ARRAY_BUFFER,buffer);
      gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-1,-1,1,-1,-1,1,1,1]),gl.STATIC_DRAW);
      const position=gl.getAttribLocation(program,'_p');gl.enableVertexAttribArray(position);gl.vertexAttribPointer(position,2,gl.FLOAT,false,0,0);
      const texture=gl.createTexture();gl.activeTexture(gl.TEXTURE0);gl.bindTexture(gl.TEXTURE_2D,texture);
      for(const key of [gl.TEXTURE_WRAP_S,gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D,key,gl.CLAMP_TO_EDGE);
      for(const key of [gl.TEXTURE_MIN_FILTER,gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D,key,gl.LINEAR);
      window.drawEditor=({width,height,pixels,values})=>{
        canvas.width=width;canvas.height=height;gl.viewport(0,0,width,height);
        gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,width,height,0,gl.RGBA,gl.UNSIGNED_BYTE,new Uint8Array(pixels));
        for(const [key,value] of Object.entries(values)) {
          const location=gl.getUniformLocation(program,key);if(location===null) continue;
          if(key==='image') gl.uniform1i(location,0);
          else if(Array.isArray(value)) gl['uniform'+value.length+'fv'](location,value);
          else gl.uniform1f(location,value);
        }
        gl.drawArrays(gl.TRIANGLE_STRIP,0,4);
        const output=new Uint8Array(width*height*4);gl.readPixels(0,0,width,height,gl.RGBA,gl.UNSIGNED_BYTE,output);
        const error=gl.getError();if(error!==gl.NO_ERROR) throw new Error('WebGL error '+error);
        return Array.from(output);
      };
      window.disposeEditor=()=>{gl.deleteTexture(texture);gl.deleteBuffer(buffer);gl.deleteProgram(program);gl.deleteShader(vertex);gl.deleteShader(fragment);gl.getExtension('WEBGL_lose_context')?.loseContext();};
    })()`);
    const draw = (state={}, pixels=ramp, width=256, height=1, before=false) => {
      const values = editor.uniforms({url:'test',width,height,textureWidth:width,textureHeight:height}, {...defaults,...state}, {width,height}, before);
      return window.webContents.executeJavaScript(`window.drawEditor(${JSON.stringify({pixels,width,height,values})})`);
    };
    try {
      if (process.argv.includes('--record-baseline')) {
        const references=[];
        for (const state of baselineStates) references.push({state,rgba:Buffer.from(await draw(state,chart,32,8)).toString('base64')});
        fs.writeFileSync(fixture,JSON.stringify({description:'Pre-calibration GPU references for controls intentionally left unchanged. Synthetic 32x8 chart; deterministic controls use one-byte tolerance, driver-dependent grain uses noise statistics.',references},null,2)+'\n');
        console.log('Recorded unaffected-control references.'); return;
      }
      let referenceError=0;
      const references=JSON.parse(fs.readFileSync(fixture,'utf8')).references;
      const identity=Buffer.from(references.find(r=>!Object.keys(r.state).length).rgba,'base64');
      for(const {state,rgba} of references) {
        const result=await draw(state,chart,32,8), expected=Buffer.from(rgba,'base64');
        if(state.grain) {
          // The existing sine-hash grain can vary between GPU drivers. Keep
          // its strength/distribution reference portable instead of requiring
          // identical random samples from different hardware/compiler math.
          const stats=pixels=>{
            let sum=0,squares=0,count=0;
            for(let i=0;i<pixels.length;i++) if(i%4!==3) {const delta=pixels[i]-identity[i];sum+=delta;squares+=delta*delta;count++;}
            return {mean:sum/count,rms:Math.sqrt(squares/count)};
          };
          const a=stats(result),b=stats(expected);
          assert.ok(Math.abs(a.mean-b.mean)<.5 && Math.abs(a.rms-b.rms)<.5,'grain strength/distribution remains unchanged');
          continue;
        }
        for(let i=0;i<result.length;i++) referenceError=Math.max(referenceError,Math.abs(result[i]-expected[i]));
      }
      assert.ok(referenceError<=1,`Unchanged controls differ by ${referenceError} bytes`);
      assert.deepEqual(await draw(),ramp,'zero defaults preserve every grey and alpha');
      for(const key of ['whites','blacks','highlights','shadows','warmth','tint','vibrance']) {
        const base=await draw({},chart,32,8),nearZero=await draw({[key]:1},chart,32,8);
        for(let i=0;i<base.length;i+=4) {
          const a=oklab(base.slice(i,i+3)),b=oklab(nearZero.slice(i,i+3));
          const distance=Math.hypot(a.lightness-b.lightness,a.chroma*Math.cos(a.hue)-b.chroma*Math.cos(b.hue),a.chroma*Math.sin(a.hue)-b.chroma*Math.sin(b.hue));
          assert.ok(distance<.012,`${key} starts smoothly near zero: ${base.slice(i,i+3)} -> ${nearZero.slice(i,i+3)}, perceptual distance ${distance}`);
        }
      }
      // Tonal order must survive single controls and difficult combinations.
      const tonal=['whites','blacks','highlights','shadows'];
      const examples={};
      for(const key of tonal) for(const amount of [-100,-50,1,50,100]) {
        const result=await draw({[key]:amount});
        for(let x=0;x<256;x++) {
          assert.ok(Math.abs(channel(result,x)-channel(result,x,1))<=1 && Math.abs(channel(result,x)-channel(result,x,2))<=1,`${key}: neutral grey`);
          assert.equal(channel(result,x,3),255,`${key}: alpha`);
          if(x) assert.ok(channel(result,x)>=channel(result,x-1),`${key} ${amount}: tone reversal at ${x}`);
        }
        if(Math.abs(amount)===100) examples[key+amount]=[0,32,64,128,192,224,255].map(x=>channel(result,x));
      }
      for(const shadows of [-100,100]) for(const highlights of [-100,100]) for(const blacks of [-100,100]) for(const whites of [-100,100]) {
        const result=await draw({shadows,highlights,blacks,whites});
        for(let x=1;x<256;x++) assert.ok(channel(result,x)>=channel(result,x-1),'combined controls reverse tonal order');
      }
      const shadow=await draw({shadows:100}), highlight=await draw({highlights:-100});
      assert.ok(channel(shadow,64)>100 && channel(shadow,128)<145,'shadows lift dark detail without a large midtone shift');
      assert.equal(channel(shadow,224),224,'shadows protect highlights');
      assert.ok(channel(highlight,192)<155 && channel(highlight,128)>110,'highlights lower bright detail without a large midtone shift');
      assert.equal(channel(highlight,32),32,'highlights protect shadows');
      assert.equal(channel(shadow,0),0);assert.equal(channel(highlight,255),255);
      const whiteUp=await draw({whites:100}),whiteDown=await draw({whites:-100}),blackUp=await draw({blacks:100}),blackDown=await draw({blacks:-100});
      assert.ok(channel(whiteUp,224)>=254 && channel(whiteDown,255)<205,'whites move the white endpoint');
      assert.ok(channel(blackUp,0)>35 && channel(blackDown,24)<=1,'blacks lift or deepen the black endpoint');
      assert.ok(channel(whiteUp,128)<145 && channel(blackDown,128)>115,'endpoint controls protect midtones');
      const grey=[128,128,128,173];
      const warmth=await draw({warmth:100},grey,1,1),cool=await draw({warmth:-100},grey,1,1);
      const magenta=await draw({tint:100},grey,1,1),green=await draw({tint:-100},grey,1,1);
      assert.ok(warmth[0]-warmth[2]>65 && cool[2]-cool[0]>65,'warmth/coolness have useful endpoints');
      assert.ok(magenta[0]-magenta[1]>40 && magenta[2]-magenta[1]>20 && green[1]-green[0]>30,'tint has useful magenta/green endpoints');
      for(const result of [warmth,cool,magenta,green]) {
        assert.ok(Math.abs(luminance(result)-luminance(grey))<.015,'white adaptation preserves luminance');
        assert.equal(result[3],grey[3]);
      }
      const neutral=await draw({vibrance:100});
      assert.deepEqual(neutral,ramp,'vibrance preserves neutral greys including black/white');
      const muted=[110,140,155,255],vivid=[0,0,255,255];
      const boosted=await draw({vibrance:100},muted,1,1),reduced=await draw({vibrance:-100},muted,1,1);
      const spread=p=>Math.max(...p.slice(0,3))-Math.min(...p.slice(0,3));
      assert.ok(spread(boosted)>spread(muted)*1.5 && spread(reduced)<spread(muted)*.75,'vibrance has useful positive/negative range');
      assert.deepEqual(await draw({vibrance:100},vivid,1,1),vivid,'vibrance protects already-vivid blue');
      for(const rgb of [[110,140,155],[155,125,110],[120,150,110],[130,115,155],[255,255,0],[0,255,255],[225,90,35],[35,80,225]]) {
        const base=oklab(rgb),result=oklab(await draw({vibrance:100},[...rgb,255],1,1));
        assert.ok(Math.abs(result.lightness-base.lightness)<.008,'vibrance preserves perceptual lightness');
        const angle=Math.abs(Math.atan2(Math.sin(result.hue-base.hue),Math.cos(result.hue-base.hue)));
        assert.ok(angle<.08,'vibrance preserves perceptual hue');
        assert.ok(result.chroma>=base.chroma-.003,'positive vibrance does not desaturate vivid colours');
      }
      for(const value of [-100,100]) {
        const result=await draw({warmth:value,tint:-value,vibrance:value,whites:50,blacks:-50},chart,32,8);
        for(let i=3;i<chart.length;i+=4) assert.equal(result[i],chart[i],'combined colour controls preserve alpha');
      }
      assert.deepEqual(await draw({shadows:100,highlights:-100,whites:-70,blacks:70,warmth:100,tint:-100,vibrance:100},chart,32,8,true),await draw({},chart,32,8),'Before bypasses every colour adjustment');
      console.log(JSON.stringify({adjustments:'passed',referenceMaxError:referenceError,tonalExamples:examples,warmth,cool,magenta,green,vibrance:{muted,boosted,reduced}}));
    } finally { await window.webContents.executeJavaScript('window.disposeEditor()'); window.destroy(); }
  }
  app.whenReady().then(run).then(()=>app.exit(0),error=>{console.error(error);app.exit(1);});
}
