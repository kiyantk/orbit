const { spawnSync } = require('node:child_process');
const path = require('node:path');
const result = spawnSync(require('electron'), ['--test', path.join(__dirname, '../tests/photo-editor.test.cjs')], {
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', windowsHide: true,
});
if (result.error) throw result.error;
process.stdout.write(result.stdout || ''); process.stderr.write(result.stderr || '');
process.exit(result.status ?? 1);
