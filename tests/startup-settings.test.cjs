const assert = require("node:assert/strict");
const { test } = require("node:test");
const { registerStartupSettingsHandlers } = require("../services/shared/startup-settings");

function fixture(platform = "win32", isPackaged = true) {
  const handlers = new Map();
  const writes = [];
  const reads = [];
  let state = { openAtLogin: false };
  const app = {
    isPackaged,
    getLoginItemSettings(options) { reads.push(options); return state; },
    setLoginItemSettings(options) { writes.push(options); state = { openAtLogin: options.openAtLogin }; },
  };
  registerStartupSettingsHandlers({ app, ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    platform, execPath: "C:\\Program Files\\Orbit\\Orbit.exe" });
  return { app, reads, writes, setState: (next) => { state = next; },
    get: () => handlers.get("get-startup-settings")(),
    set: (enabled) => handlers.get("set-open-on-startup")(null, enabled) };
}

test("defaults off without registering and uses the installed NSIS executable for enable/disable", () => {
  const f = fixture();
  assert.deepEqual(f.get(), { supported: true, openOnStartup: false });
  assert.equal(f.writes.length, 0);
  for (const enabled of [true, false]) {
    assert.deepEqual(f.set(enabled), { success: true, supported: true, openOnStartup: enabled });
    assert.deepEqual(f.writes.at(-1), { path: "C:\\Program Files\\Orbit\\Orbit.exe", args: [], openAtLogin: enabled, enabled });
    assert.deepEqual(f.reads.at(-1), { path: "C:\\Program Files\\Orbit\\Orbit.exe", args: [] });
  }
});

test("reflects startup disabled by Windows and rejects non-boolean IPC input", () => {
  const f = fixture();
  f.setState({ openAtLogin: true, executableWillLaunchAtLogin: false });
  assert.equal(f.get().openOnStartup, false);
  for (const input of [undefined, null, "true", 1, {}]) assert.equal(f.set(input).success, false);
  assert.equal(f.writes.length, 0);
});

test("does not register development builds or unsupported platforms", () => {
  for (const [platform, packaged] of [["linux", true], ["win32", false], ["darwin", false]]) {
    const f = fixture(platform, packaged);
    assert.equal(f.get().supported, false);
    assert.equal(f.set(true).success, false);
    assert.equal(f.writes.length, 0);
    assert.equal(f.reads.length, 0);
  }
});

test("macOS uses its native login-item API", () => {
  const f = fixture("darwin");
  assert.equal(f.set(true).openOnStartup, true);
  assert.deepEqual(f.writes, [{ openAtLogin: true }]);
  assert.deepEqual(f.reads, [{}]);
});

test("reports OS failures and changes that do not take effect", () => {
  const f = fixture();
  f.app.setLoginItemSettings = () => { throw new Error("Access denied"); };
  assert.deepEqual(f.set(true), { success: false, error: "Access denied" });
  f.app.setLoginItemSettings = () => {};
  assert.equal(f.set(true).success, false);
  f.app.getLoginItemSettings = () => { throw new Error("Unavailable"); };
  assert.deepEqual(f.get(), { supported: false, openOnStartup: false, error: "Unavailable" });
});
