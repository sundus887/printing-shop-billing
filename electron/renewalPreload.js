const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('renewal', {
  getStatus: () => ipcRenderer.invoke('renewal:getStatus'),
  getMachineId: () => ipcRenderer.invoke('renewal:getMachineId'),
  copyMachineId: () => ipcRenderer.invoke('renewal:copyMachineId'),
  renew: (key) => ipcRenderer.invoke('renewal:renew', String(key || '')),
});