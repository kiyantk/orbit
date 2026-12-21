const { contextBridge, ipcRenderer } = require("electron");

// Set up contextBridge for ipcRenderer communications
const listenerWrappers = new Map();

const getChannelListeners = (channel) => {
  if (!listenerWrappers.has(channel)) {
    listenerWrappers.set(channel, new Map());
  }
  return listenerWrappers.get(channel);
};

contextBridge.exposeInMainWorld("electron", {
  photoEditor: {
    open: id => ipcRenderer.invoke("photo-editor:open", { id }),
    begin: data => ipcRenderer.invoke("photo-editor:begin", data),
    chunk: data => ipcRenderer.invoke("photo-editor:chunk", data),
    nextTile: data => ipcRenderer.invoke("photo-editor:next-tile", data),
    putTile: data => ipcRenderer.invoke("photo-editor:put-tile", data),
    finish: data => ipcRenderer.invoke("photo-editor:finish", data),
    cancel: token => ipcRenderer.invoke("photo-editor:cancel", { token }),
    close: token => ipcRenderer.invoke("photo-editor:close", { token }),
    confirmWindowClose: () => ipcRenderer.invoke("photo-editor:confirm-window-close"),
  },
  ipcRenderer: {
    invoke: (channel, data) => ipcRenderer.invoke(channel, data),
    send: (channel, data) => ipcRenderer.send(channel, data),
    on: (channel, callback) => {
      const channelListeners = getChannelListeners(channel);
      const existing = channelListeners.get(callback);
      if (existing) return existing.unsubscribe;

      const wrapper = (event, ...args) => callback(...args);
      const unsubscribe = () => {
        ipcRenderer.removeListener(channel, wrapper);
        if (channelListeners.get(callback)?.wrapper === wrapper) {
          channelListeners.delete(callback);
          if (channelListeners.size === 0) listenerWrappers.delete(channel);
        }
      };
      channelListeners.set(callback, { wrapper, unsubscribe });
      ipcRenderer.on(channel, wrapper);
      return unsubscribe;
    },
    removeAllListeners: (channel) => {
      listenerWrappers.delete(channel);
      ipcRenderer.removeAllListeners(channel);
    },
    removeListener: (channel, callback) => {
      const channelListeners = listenerWrappers.get(channel);
      channelListeners?.get(callback)?.unsubscribe();
    },
  },
});
