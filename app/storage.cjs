'use strict';
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const { DOMParser } = require('@xmldom/xmldom');
const run = promisify(execFile);

async function macVolume(directory) {
  const { stdout } = await run('/usr/sbin/diskutil', ['info', '-plist', directory], { timeout: 8000 });
  const document = new DOMParser().parseFromString(stdout, 'application/xml');
  const values = {};
  for (const key of Array.from(document.getElementsByTagName('key'))) {
    let value = key.nextSibling;
    while (value && value.nodeType !== 1) value = value.nextSibling;
    if (value) values[key.textContent] = value.textContent;
  }
  if (!values.MountPoint || !values.VolumeUUID) throw new Error('드라이브의 고유 ID를 확인할 수 없습니다.');
  return { mount: values.MountPoint, uuid: values.VolumeUUID };
}

class Storage {
  constructor(profile, fallback) {
    this.file = path.join(profile, 'receive-location.json');
    this.fallback = fallback;
    this.location = { directory: fallback };
    this.verifiedDevice = null;
  }
  async load() {
    try { this.location = JSON.parse(await fs.readFile(this.file, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (typeof this.location.directory !== 'string' || !path.isAbsolute(this.location.directory)) throw new Error('저장 위치 설정을 읽을 수 없습니다.');
  }
  async choose(selected) {
    const real = await fs.realpath(selected);
    if (!(await fs.stat(real)).isDirectory()) throw new Error('파일을 받을 폴더를 선택해 주세요.');
    const directory = path.basename(real) === 'Courier Pair' ? real : path.join(real, 'Courier Pair');
    const next = { directory };
    if (process.platform === 'darwin' && real.startsWith('/Volumes/')) {
      const mount = path.join('/Volumes', real.split('/')[2]);
      const volume = await macVolume(mount);
      if (volume.mount !== mount) throw new Error('외장하드가 마운트된 위치를 선택해 주세요.');
      next.volume = volume;
    }
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await fs.access(directory, fs.constants.W_OK);
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const temporary = this.file + '.tmp';
    await fs.writeFile(temporary, JSON.stringify(next), { mode: 0o600 });
    await fs.rename(temporary, this.file);
    this.location = next;
    this.verifiedDevice = null;
  }
  async available() {
    const volume = this.location.volume;
    if (!volume) return true;
    try {
      const stat = await fs.stat(volume.mount);
      if (this.verifiedDevice !== stat.dev) {
        const actual = await macVolume(volume.mount);
        if (actual.uuid !== volume.uuid || actual.mount !== volume.mount) return false;
        this.verifiedDevice = stat.dev;
      }
      return (await fs.stat(this.location.directory)).dev === stat.dev;
    } catch { this.verifiedDevice = null; return false; }
  }
}
module.exports = { Storage, macVolume };
