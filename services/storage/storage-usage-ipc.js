function registerStorageUsageHandlers(ipcMain, { getService }) {
  // Reading cached state must never start collection or reset its deadline.
  ipcMain.handle("get-storage-usage-state", () => getService().getState());
  ipcMain.handle("get-storage-usage", async () => {
    try { return await getService().refresh(); }
    catch (error) {
      console.error("Error getting storage usage:", error);
      // Preserve the manual response contract; detailed errors live in state.
      return null;
    }
  });
}

module.exports = { registerStorageUsageHandlers };
