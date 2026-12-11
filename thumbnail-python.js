const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');

const MAX_OUTPUT = 64 * 1024;
function pythonError(message) { return Object.assign(new Error(message), { code: 'python-unavailable' }); }

function getPythonHelperPath(root = __dirname) {
  return path.join(root, 'thumbnail-python.py').replace(/([\\/])app\.asar([\\/])/i, '$1app.asar.unpacked$2');
}

// Generic WindowsApps python aliases can launch Store UI. Package-specific paths
// returned by the installed Python launcher refer to an actual installed package.
function isStorePlaceholder(filename) {
  return /[\\/]Microsoft[\\/]WindowsApps[\\/](?:python(?:3(?:\.\d+)?)?|py)\.exe$/i.test(filename);
}

function runCommand(executable, args, { spawnProcess, env, timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    let child;
    let output = '';
    let bytes = 0;
    let done = false;
    const timer = setTimeout(() => finish(pythonError('Python discovery timed out')), timeoutMs);
    const finish = (error, result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (error) { child?.kill(); reject(error); }
      else resolve(result);
    };
    const abort = () => finish(pythonError('Python discovery cancelled'));
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
    try {
      child = spawnProcess(executable, args, { shell: false, windowsHide: true, env, stdio: ['ignore', 'pipe', 'pipe'] });
      child.once('error', error => finish(error));
      child.stdout.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > MAX_OUTPUT) return finish(pythonError('Python discovery output exceeded limit'));
        output += chunk.toString('utf8');
      });
      child.stderr.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > MAX_OUTPUT) finish(pythonError('Python discovery output exceeded limit'));
      });
      child.once('close', code => finish(code === 0 ? null : pythonError('Python probe failed'), output));
    } catch (error) { finish(error); }
  });
}

async function findPythonCandidates({ env, spawnProcess, timeoutMs, platform, signal }) {
  const directories = (env.PATH || env.Path || '').split(platform === 'win32' ? ';' : ':').filter(Boolean);
  const candidates = [];
  const add = async filename => {
    if (!path.isAbsolute(filename) || isStorePlaceholder(filename)) return;
    try {
      const stat = await fs.lstat(filename);
      const installedAlias = platform === 'win32' && /[\\/]WindowsApps[\\/]PythonSoftwareFoundation\.Python\.\d[^\\/]*[\\/]python\.exe$/i.test(filename);
      if (stat.isFile() || (stat.isSymbolicLink() && installedAlias)) candidates.push(path.resolve(filename));
    } catch {}
  };
  for (const directory of directories) {
    if (signal?.aborted) return [];
    for (const name of platform === 'win32' ? ['python.exe', 'python3.exe'] : ['python3', 'python']) {
      await add(path.join(directory.replace(/^"|"$/g, ''), name));
    }
  }
  if (platform === 'win32') {
    if (env.LOCALAPPDATA) {
      const aliases = path.join(env.LOCALAPPDATA, 'Microsoft', 'WindowsApps');
      try {
        for (const entry of await fs.readdir(aliases)) {
          if (/^PythonSoftwareFoundation\.Python\.\d[\w.]*_/i.test(entry)) await add(path.join(aliases, entry, 'python.exe'));
        }
      } catch { /* No installed Store Python package aliases. */ }
    }
    const launchers = [...directories.map(directory => path.join(directory.replace(/^"|"$/g, ''), 'py.exe')),
      path.join(env.SystemRoot || 'C:\\Windows', 'py.exe')];
    for (const launcher of [...new Set(launchers)]) {
      if (signal?.aborted) return [];
      if (!path.isAbsolute(launcher) || isStorePlaceholder(launcher)) continue;
      try {
        await fs.access(launcher);
        // Listing interpreters does not request installation or run a version selector.
        const output = await runCommand(launcher, ['--list-paths'], { spawnProcess, env, timeoutMs, signal });
        for (const line of output.split(/\r?\n/)) {
          const match = line.match(/([A-Za-z]:[\\/].*?python(?:[\d.]*)?\.exe)\s*$/i);
          if (match) await add(match[1]);
        }
        break;
      } catch { /* Python is optional; try another installed launcher. */ }
    }
  }
  return [...new Set(candidates)];
}

class PythonThumbnailer {
  constructor({ helperPath = getPythonHelperPath(), spawnProcess = spawn, env = process.env,
    platform = process.platform, discoverCandidates = findPythonCandidates,
    probeTimeoutMs = 3000, discoveryTimeoutMs = 8000, jobTimeoutMs = 30_000, maxQueued = 4 } = {}) {
    this.helperPath = helperPath;
    this.spawnProcess = spawnProcess;
    this.env = { ...env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' };
    delete this.env.PYLAUNCHER_ALLOW_INSTALL;
    delete this.env.PYLAUNCHER_ALWAYS_INSTALL;
    this.platform = platform;
    this.discoverCandidates = discoverCandidates;
    this.probeTimeoutMs = probeTimeoutMs;
    this.discoveryTimeoutMs = discoveryTimeoutMs;
    this.jobTimeoutMs = jobTimeoutMs;
    this.maxQueued = maxQueued;
    this.discovery = null;
    this.session = null;
    this.disabled = false;
    this.closed = false;
    this.queued = 0;
    this.sequence = 0;
    this.tail = Promise.resolve();
  }

  async _discover() {
    const controller = new AbortController();
    this.discoveryController = controller;
    const expired = new Promise(resolve => controller.signal.addEventListener('abort', () => resolve(null), { once: true }));
    const timer = setTimeout(() => controller.abort(), this.discoveryTimeoutMs);
    const work = (async () => {
      const candidates = await this.discoverCandidates({ env: this.env, spawnProcess: this.spawnProcess,
        timeoutMs: this.probeTimeoutMs, platform: this.platform, signal: controller.signal });
      for (const executable of candidates.slice(0, 8)) {
        if (this.closed || controller.signal.aborted) break;
        if (!path.isAbsolute(executable) || isStorePlaceholder(executable)) continue;
        try {
          const output = await runCommand(executable, ['-u', this.helperPath, '--probe'], {
            spawnProcess: this.spawnProcess, env: this.env, timeoutMs: this.probeTimeoutMs, signal: controller.signal,
          });
          const result = JSON.parse(output.trim());
          if (result.type === 'ready' && result.protocol === 1 && result.ok === true && typeof result.executable === 'string') return executable;
        } catch { /* Missing packages and incompatible environments disable this candidate. */ }
      }
      return null;
    })();
    try { return await Promise.race([work, expired]); }
    finally { clearTimeout(timer); controller.abort(); }
  }

  async isAvailable() {
    if (this.closed || this.disabled) return false;
    this.discovery ??= this._discover().catch(() => null);
    return Boolean(await this.discovery) && !this.closed && !this.disabled;
  }

  async _getSession() {
    if (!await this.isAvailable()) throw pythonError('No usable Python/Pillow/pillow-heif environment');
    if (this.session) return this.session.ready;
    const executable = await this.discovery;
    if (this.closed || this.disabled) throw pythonError('Python thumbnailer closed');
    let child;
    try {
      child = this.spawnProcess(executable, ['-u', this.helperPath, '--serve'], {
        shell: false, windowsHide: true, env: this.env, stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) { this.disabled = true; throw error; }
    const session = { child, pending: null, dead: false, buffer: '', decoder: new StringDecoder('utf8') };
    this.session = session;
    session.ready = new Promise((resolve, reject) => {
      let initialized = false;
      const timer = setTimeout(() => fail(pythonError('Python helper startup timed out')), this.probeTimeoutMs);
      const fail = error => {
        if (session.dead) return;
        session.dead = true;
        clearTimeout(timer);
        clearTimeout(session.pending?.timer);
        session.pending?.reject(error);
        reject(error);
        if (this.session === session) this.session = null;
        this.disabled = true;
        child.kill();
      };
      session.fail = fail;
      child.once('error', fail);
      child.once('close', () => fail(pythonError('Python helper exited')));
      child.stdin.on('error', fail);
      child.stderr.resume();
      child.stdout.on('data', chunk => {
        if (session.dead) return;
        session.buffer += session.decoder.write(chunk);
        if (Buffer.byteLength(session.buffer) > MAX_OUTPUT) return fail(pythonError('Python helper output exceeded limit'));
        let newline;
        while ((newline = session.buffer.indexOf('\n')) >= 0) {
          const line = session.buffer.slice(0, newline);
          session.buffer = session.buffer.slice(newline + 1);
          try {
            const response = JSON.parse(line);
            if (!initialized) {
              if (response.type !== 'ready' || response.protocol !== 1 || response.ok !== true) throw pythonError('Invalid Python helper handshake');
              initialized = true;
              clearTimeout(timer);
              resolve(session);
            } else {
              const pending = session.pending;
              if (response.type !== 'result' || !pending || response.id !== pending.id || typeof response.ok !== 'boolean') throw pythonError('Invalid Python helper response');
              if (response.ok && (!response.result || response.result.output !== pending.output ||
                  !Number.isInteger(response.result.width) || !Number.isInteger(response.result.height) ||
                  response.result.width <= 0 || response.result.height <= 0 ||
                  response.result.width > pending.size || response.result.height > pending.size)) throw pythonError('Invalid Python thumbnail dimensions/path');
              session.pending = null;
              clearTimeout(pending.timer);
              if (response.ok) pending.resolve(response.result);
              else pending.reject(pythonError(String(response.error || 'Python conversion failed')));
            }
          } catch (error) { fail(error); return; }
        }
      });
    });
    return session.ready;
  }

  convert(source, output, size = 200) {
    if (this.closed || this.queued >= this.maxQueued) return Promise.reject(pythonError('Python thumbnail queue unavailable'));
    this.queued++;
    const task = this.tail.catch(() => {}).then(async () => {
      const session = await this._getSession();
      if (this.closed || session.dead) throw pythonError('Python thumbnailer closed');
      return new Promise((resolve, reject) => {
        const id = ++this.sequence;
        const request = JSON.stringify({ id, operation: 'thumbnail', source, output, size }) + '\n';
        if (Buffer.byteLength(request) > MAX_OUTPUT) return reject(pythonError('Python request exceeded limit'));
        const timer = setTimeout(() => session.fail(pythonError('Python conversion timed out')), this.jobTimeoutMs);
        session.pending = { id, timer, resolve, reject, output, size };
        session.child.stdin.write(request, error => { if (error) session.fail(error); });
      });
    });
    this.tail = task;
    return task.finally(() => { this.queued--; });
  }

  async close() {
    this.closed = true;
    this.discoveryController?.abort();
    this.session?.fail(pythonError('Python thumbnailer closed'));
    await this.tail.catch(() => {});
  }
}

module.exports = { PythonThumbnailer, getPythonHelperPath, isStorePlaceholder, findPythonCandidates };
