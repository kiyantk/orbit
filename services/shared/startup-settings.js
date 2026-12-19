function registerStartupSettingsHandlers({ app, ipcMain, platform = process.platform, execPath = process.execPath }) {
  const reason = !["win32", "darwin"].includes(platform)
    ? "Open on startup is available on Windows and macOS."
    : !app.isPackaged
      ? "Open on startup is available in the installed app."
      : null;
  // NSIS installs the real executable at a stable path; no Squirrel stub is needed.
  const options = platform === "win32" ? { path: execPath, args: [] } : {};
  const read = () => {
    if (reason) return { supported: false, openOnStartup: false, reason };
    const state = app.getLoginItemSettings(options);
    return {
      supported: true,
      openOnStartup: state.openAtLogin === true && state.executableWillLaunchAtLogin !== false,
    };
  };

  ipcMain.handle("get-startup-settings", () => {
    try { return read(); }
    catch (error) { return { supported: false, openOnStartup: false, error: error.message }; }
  });
  ipcMain.handle("set-open-on-startup", (_event, enabled) => {
    try {
      if (typeof enabled !== "boolean") throw new Error("Open on startup must be a boolean.");
      if (reason) throw new Error(reason);
      app.setLoginItemSettings({ ...options, openAtLogin: enabled, ...(platform === "win32" ? { enabled } : {}) });
      const state = read();
      if (state.openOnStartup !== enabled) throw new Error("The system did not apply the startup setting. Check your system login settings.");
      return { success: true, ...state };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });
}

module.exports = { registerStartupSettingsHandlers };
