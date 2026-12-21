function registerEditorHandlers({ ipcMain, service, resolveSource, dialog, getWindow, getPicturesPath }) {
  const owners = new Set();
  const handle = (name, action) => ipcMain.handle(`photo-editor:${name}`, async (event, data = {}) => {
    try {
      const window = getWindow();
      if (!window || window.webContents !== event.sender || event.senderFrame !== event.sender.mainFrame) throw new Error('Editor access denied.');
      return { success: true, ...await action(event.sender, data) };
    } catch (error) { return { success: false, error: error.message }; }
  });
  handle('open', async (sender, { id }) => {
    if (!Number.isSafeInteger(id) || id < 1) throw new Error('Invalid image identifier.');
    if (!owners.has(sender.id)) {
      owners.add(sender.id);
      sender.once('destroyed', () => {
        owners.delete(sender.id);
        for (const s of service.sessions.values()) if (s.owner === sender.id) service.close(sender.id, s.token).catch(console.error);
      });
    }
    return service.open(sender.id, await resolveSource(id));
  });
  handle('begin', (sender, { token, ...options }) => service.begin(sender.id, token, options, async (source, format) => {
    const path = require('node:path');
    const extension = format === 'jpeg' ? 'jpg' : 'png';
    const result = await dialog.showSaveDialog(getWindow(), {
      title: 'Save edited copy',
      defaultPath: path.join(getPicturesPath(), `${path.parse(source).name}-edited.${extension}`),
      properties: ['showOverwriteConfirmation'],
      filters: [{ name: format === 'jpeg' ? 'JPEG image' : 'PNG image', extensions: [extension] }],
    });
    return result.canceled ? null : {filePath:result.filePath,replaceExisting:true};
  }));
  handle('chunk', (sender, data) => service.chunk(sender.id, data));
  handle('next-tile', (sender,data)=>service.nextTile(sender.id,data));
  handle('put-tile', (sender,data)=>service.putTile(sender.id,data));
  handle('finish', (sender, data) => service.finish(sender.id, data));
  handle('cancel', (sender, { token }) => service.cancel(sender.id, token));
  handle('close', async (sender, { token }) => {
    if (token) return service.close(sender.id, token);
    await Promise.all([...service.sessions.values()].filter(s => s.owner === sender.id).map(s => service.close(sender.id, s.token)));
  });
}
module.exports = { registerEditorHandlers };
