// Explicit paths work with Electron's Node 20 runtime on Windows (no shell glob).
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const tests = fs.readdirSync(path.join(__dirname, '../tests')).filter(name => /^thumbnail-.*\.test\.cjs$/.test(name))
  .sort().map(name => path.join(__dirname, '../tests', name));
const result = spawnSync(process.versions.electron ? process.execPath : require('electron'), ['--test', '--test-reporter=tap', ...tests], {
  encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true,
});
if (result.error) throw result.error;
process.stdout.write(result.stdout || '');
process.stderr.write(result.stderr || '');
// Require a complete, successful TAP summary as well as a successful exit status.
const failed = /^not ok \d+|^# fail [1-9]\d*/m.test(result.stdout || '');
const completed = /^# tests \d+/m.test(result.stdout || '');
process.exit(result.status || (failed || !completed ? 1 : 0));
