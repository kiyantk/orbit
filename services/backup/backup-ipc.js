function registerBackupHandlers(ipcMain, { getService, dialog, getMainWindow }) {
  ipcMain.handle("get-backup-preview", async () => {
    try {
      const sizes = await getService().preview();
      const now = new Date();
      const pad = (value) => String(value).padStart(2, "0");
      const defaultFilename = `orbit-backup-${now.getFullYear()}-${pad(
        now.getMonth() + 1,
      )}-${pad(now.getDate())}.zip`;
      return { success: true, ...sizes, defaultFilename };
    } catch (error) {
      console.error("get-backup-preview error:", error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle("create-backup", async (event, filename) => {
    try {
      if (filename != null && typeof filename !== "string") {
        throw new Error("The backup filename must be text.");
      }
      const safeFilename = (filename || "orbit-backup.zip").trim() || "orbit-backup.zip";
      const finalFilename = safeFilename.toLowerCase().endsWith(".zip")
        ? safeFilename : `${safeFilename}.zip`;
      const result = await dialog.showSaveDialog(getMainWindow(), {
        title: "Save Backup",
        defaultPath: finalFilename,
        filters: [{ name: "Zip Archives", extensions: ["zip"] }],
      });
      if (result.canceled || !result.filePath) return { success: false, canceled: true };
      const backup = await getService().create(result.filePath);
      return { success: true, filePath: backup.filePath };
    } catch (error) {
      console.error("create-backup error:", error);
      return { success: false, error: error.message };
    }
  });
}

module.exports = { registerBackupHandlers };
