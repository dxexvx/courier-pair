'use strict';
const { contextBridge, ipcRenderer } = require('electron');

function invoke(name, ...args) { return ipcRenderer.invoke('courier:' + name, ...args); }
contextBridge.exposeInMainWorld('courier', {
  status: () => invoke('status'), pair: (id, address, mode) => invoke('pair', id, address, mode),
  chooseStorage: () => invoke('chooseStorage'),
  copyRelay: () => invoke('copyRelay'),
  copyInvitation: () => invoke('copyInvitation'),
  copyID: () => invoke('copyID'), unpair: () => invoke('unpair'), send: () => invoke('send'),
  setStartup: enabled => invoke('setStartup', enabled),
  publish: minutes => invoke('publish', minutes), accept: id => invoke('accept', id),
  stopFolder: direction => invoke('stopFolder', direction), openFolder: kind => invoke('openFolder', kind)
});
