const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("ledgerDesktop", {
  isElectron: true,
  openExternal: (url) => ipcRenderer.invoke("ledger:open-external", url),
});
