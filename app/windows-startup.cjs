'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');

const ENTRY = 'CourierPair';
const FLAG = '--login-start';

class WindowsStartup {
  constructor(app) {
    this.app = app;
    this.file = path.join(app.getPath('userData'), 'windows-startup.json');
  }

  enabled() {
    const settings = this.app.getLoginItemSettings({ path: process.execPath, args: [FLAG] });
    // Electron's launchItems resolves each executable and its StartupApproved state.
    return settings.launchItems.some(item => item.scope === 'user' && item.name === ENTRY && item.enabled);
  }

  async set(enabled) {
    if (typeof enabled !== 'boolean') throw new Error('자동 시작 설정값을 확인해 주세요.');
    this.app.setLoginItemSettings({ name: ENTRY, path: process.execPath, args: [FLAG],
      openAtLogin: enabled, enabled });
    if (this.enabled() !== enabled) throw new Error('Windows 시작 프로그램에 설정을 저장하지 못했습니다. Windows 설정을 확인해 주세요.');
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const temporary = this.file + '.tmp';
    await fs.writeFile(temporary, JSON.stringify({ enabled, executable: process.execPath }), { mode: 0o600 });
    await fs.rename(temporary, this.file);
  }

  async initialize() {
    let saved;
    try { saved = JSON.parse(await fs.readFile(this.file, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    // Respect a toggle in Task Manager. Repoint an enabled entry if the app moved.
    if (!saved || (saved.enabled && saved.executable.toLowerCase() !== process.execPath.toLowerCase())) await this.set(true);
  }
}
module.exports = { WindowsStartup, ENTRY, FLAG };
