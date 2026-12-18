const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const sharp = require('sharp');
const { test } = require('node:test');
const { PythonThumbnailer, getPythonHelperPath, isStorePlaceholder } = require('../services/thumbnails/thumbnail-python');
const { createThumbnailEngine } = require('../services/thumbnails/thumbnail-engine');

function fakePython(mode = 'normal') {
  const invocations = [];
  const spawnProcess = (executable, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new EventEmitter();
    child.killed = false;
    child.kill = () => { child.killed = true; queueMicrotask(() => child.emit('close', 1)); };
    invocations.push({ executable, args, options, child });
    const probe = args.includes('--probe');
    const send = object => child.stdout.write(JSON.stringify(object) + '\n');
    child.stdin.write = (line, callback) => {
      const request = JSON.parse(line);
      queueMicrotask(() => {
        if (mode === 'timeout') return;
        if (mode === 'crash') return child.emit('close', 1);
        if (mode === 'malformed') return child.stdout.write('bad json\n');
        if (mode === 'oversized') return child.stdout.write('x'.repeat(65537));
        send({ type: 'result', id: mode === 'wrong-id' ? request.id + 1 : request.id,
          ok: mode !== 'conversion-error', error: 'decode failed',
          result: { output: mode === 'wrong-output' ? 'unexpected.jpg' : request.output, width: 150, height: 200 } });
      });
      callback?.();
    };
    queueMicrotask(() => {
      if (mode === 'probe-timeout' || (!probe && mode === 'startup-timeout')) return;
      if (mode === 'missing-packages') {
        send({ type: 'ready', protocol: 1, ok: false, error: 'No module named PIL' });
        child.emit('close', 1);
        return;
      }
      send({ type: 'ready', protocol: 1, ok: true, executable });
      if (probe) child.emit('close', 0);
    });
    return child;
  };
  return { invocations, spawnProcess };
}
function helper(t, mode, overrides = {}) {
  const fake = fakePython(mode);
  const instance = new PythonThumbnailer({ spawnProcess: fake.spawnProcess,
    discoverCandidates: async () => [path.resolve('installed-python.exe')],
    probeTimeoutMs: 40, discoveryTimeoutMs: 100, jobTimeoutMs: 40, ...overrides });
  t.after(() => instance.close());
  return { ...fake, instance };
}

test('probes packages once and reuses a hidden persistent interpreter for serial jobs', async t => {
  const f = helper(t, 'normal');
  assert.equal(await f.instance.isAvailable(), true);
  assert.equal(await f.instance.isAvailable(), true);
  const source = path.resolve('input with spaces é.HEIC');
  const output = path.resolve('output with spaces ü.jpg');
  const results = await Promise.all([f.instance.convert(source, output), f.instance.convert(source, output)]);
  assert.ok(results.every(result => result.output === output));
  assert.equal(f.invocations.length, 2, 'one probe and one persistent process');
  for (const call of f.invocations) {
    assert.equal(call.options.windowsHide, true);
    assert.equal(call.options.shell, false);
    assert.equal(call.options.env.PYTHONIOENCODING, 'utf-8');
    assert.ok(!call.args.some(argument => /pip|install/.test(argument)));
  }
});

test('missing packages are cached as unavailable without starting a worker', async t => {
  const f = helper(t, 'missing-packages');
  assert.equal(await f.instance.isAvailable(), false);
  assert.equal(await f.instance.isAvailable(), false);
  await assert.rejects(f.instance.convert(path.resolve('in.heic'), path.resolve('out.jpg')));
  assert.equal(f.invocations.length, 1);
});

for (const mode of ['timeout', 'startup-timeout', 'crash', 'malformed', 'oversized', 'wrong-id', 'wrong-output']) {
  test(`Python ${mode} rejects the job and disables the broken helper`, async t => {
    const f = helper(t, mode);
    await assert.rejects(f.instance.convert(path.resolve('in.heic'), path.resolve('out.jpg')));
    assert.equal(await f.instance.isAvailable(), false);
    assert.ok(f.invocations.at(-1).child.killed);
  });
}

test('a structured per-file conversion failure does not disable a healthy interpreter', async t => {
  const f = helper(t, 'conversion-error');
  await assert.rejects(f.instance.convert(path.resolve('in.heic'), path.resolve('out.jpg')), /decode failed/);
  assert.equal(await f.instance.isAvailable(), true);
});

test('discovery and queue capacity are bounded, and shutdown cancels discovery', async t => {
  const f = helper(t, 'probe-timeout', { maxQueued: 1 });
  const task = f.instance.convert(path.resolve('in.heic'), path.resolve('out.jpg'));
  await assert.rejects(f.instance.convert(path.resolve('in.heic'), path.resolve('out.jpg')), /queue unavailable/);
  await assert.rejects(task);
  assert.equal(await f.instance.isAvailable(), false);
  const never = helper(t, 'normal', { discoverCandidates: () => new Promise(() => {}), discoveryTimeoutMs: 20 });
  assert.equal(await never.instance.isAvailable(), false);
  const closed = helper(t, 'normal', { discoverCandidates: () => new Promise(() => {}) });
  const pending = closed.instance.isAvailable();
  await closed.instance.close();
  assert.equal(await pending, false);
});

test('generic Store execution aliases are skipped; unpacked helper paths are resolved', async t => {
  const f = helper(t, 'normal', { discoverCandidates: async () => ['C:\\Users\\person\\AppData\\Local\\Microsoft\\WindowsApps\\python.exe', path.resolve('actual-python.exe')] });
  assert.equal(await f.instance.isAvailable(), true);
  assert.equal(f.invocations.length, 1);
  assert.ok(f.invocations[0].executable.endsWith('actual-python.exe'));
  assert.equal(isStorePlaceholder('C:\\Users\\person\\AppData\\Local\\Microsoft\\WindowsApps\\python.exe'), true);
  assert.equal(isStorePlaceholder('C:\\Users\\person\\AppData\\Local\\Microsoft\\WindowsApps\\PythonSoftwareFoundation.Python.3.11_example\\python.exe'), false);
  assert.equal(getPythonHelperPath(path.join('C:', 'app', 'resources', 'app.asar')), path.join('C:', 'app', 'resources', 'app.asar.unpacked', 'thumbnail-python.py'));
});

test('shutdown between availability and process creation cannot launch an orphan helper', async t => {
  const f = helper(t, 'normal');
  f.instance.discovery = Promise.resolve(path.resolve('installed-python.exe'));
  f.instance.isAvailable = async () => { f.instance.closed = true; return true; };
  await assert.rejects(f.instance.convert(path.resolve('in.heic'), path.resolve('out.jpg')), /closed/);
  assert.equal(f.invocations.length, 0);
});

test('real optional Python converts primary/oriented HEICs with Unicode paths through the engine', {
  skip: process.env.ORBIT_TEST_REAL_PYTHON !== '1' ? 'Set ORBIT_TEST_REAL_PYTHON=1 on a machine with Pillow/pillow-heif to run this integration test' : false,
}, async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-python-thumbnail-test-'));
  const python = new PythonThumbnailer();
  const engine = createThumbnailEngine({ python, heicDecoder: {
    decodeEmbedded: async () => { throw new Error('force Python path'); },
    decodeFull: async () => assert.fail('Python should handle these fixtures'),
  } });
  t.after(async () => {
    await engine.close();
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('orbit-python-thumbnail-test-'));
    await fs.rm(directory, { recursive: true, force: true });
  });
  assert.equal(await python.isAvailable(), true, 'explicit real-Python integration needs usable packages');
  for (const name of ['orientation-5', 'second-primary', 'no-preview']) {
    const source = path.join(directory, name + ' spaces é.HEIF');
    await fs.copyFile(path.join(__dirname, 'fixtures/thumbnails', name + '.heic'), source);
    const result = await engine.generate({ filePath: source, stagingDirectory: directory });
    assert.equal(result.ok, true, name + ': ' + JSON.stringify(result));
    assert.equal(result.method, 'heic-python', result.error || JSON.stringify(result.attempts));
    assert.deepEqual([result.width, result.height], [150, 200]);
    const pixels = await sharp(await fs.readFile(result.basePath)).raw().toBuffer();
    const at = (x, y) => Array.from(pixels.subarray((y * 150 + x) * 3, (y * 150 + x) * 3 + 3));
    assert.ok(at(120, 40)[1] > 170, 'primary image top-right must remain green');
    assert.ok(at(20, 160)[2] > 170, 'mirroring/rotation must preserve the blue bottom-left');
  }
});
