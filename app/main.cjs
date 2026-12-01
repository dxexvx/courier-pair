'use strict';

const { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, session, shell } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { Engine, DATA_PORT } = require('./engine.cjs');
const { Courier } = require('./courier.cjs');
const { WindowsStartup, FLAG } = require('./windows-startup.cjs');
const { Storage } = require('./storage.cjs');

const testRoot = !app.isPackaged && process.env.COURIER_PAIR_TEST_ROOT;
if (testRoot) app.setPath('userData', path.join(testRoot, 'profile'));
const page = path.join(__dirname, 'index.html');
let window, engine, courier, storage, startup, startupError, monitor, quitting = false;
let lifecycle = Promise.resolve(), prepared;

function ready() {
  const next = lifecycle.then(async () => {
    await prepared;
    if (quitting) throw new Error('앱을 종료하는 중입니다.');
    if (!await storage.available()) {
      courier.link.stop();
      await engine.stop();
      throw new Error('지정한 수신 드라이브를 연결해 주세요. 연결되면 자동으로 이어집니다.');
    }
    if (!engine.child || engine.child.exitCode !== null || engine.child.signalCode !== null) {
      courier.link.stop();
      await engine.stop();
      await engine.start();
      try { await courier.resumeLink(); } catch (err) { await engine.stop(); throw err; }
    }
  });
  lifecycle = next.catch(() => {});
  return next;
}

function createWindow() {
  window = new BrowserWindow({
    title: 'Courier Pair', width: 1020, height: 770, minWidth: 720, minHeight: 580,
    backgroundColor: '#f8f9f7', show: false, autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), nodeIntegration: false,
      sandbox: true, contextIsolation: true, webviewTag: false }
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.once('ready-to-show', () => {
    if (startup && process.argv.includes(FLAG)) { window.showInactive(); window.minimize(); }
    else window.show();
  });
  window.loadFile(page);
}

async function select(title, properties) {
  const result = await dialog.showOpenDialog(window, { title, properties });
  return result.canceled ? [] : result.filePaths;
}

async function showDirectory(directory) {
  if (!directory || await shell.openPath(directory)) throw new Error('저장 폴더를 열 수 없습니다.');
}

const commands = {
  status: async () => ({ ...await courier.status(), receiveRoot: storage.location.directory,
    windowsStartup: startup ? startup.enabled() : null, startupError }),
  chooseStorage: async () => {
    if ((await courier.context()).peer) throw new Error('기기 승인을 해제하고 저장 위치를 변경해 주세요. 이전 위치의 파일은 보관됩니다.');
    const selected = (await select('받은 파일과 동기화 폴더의 저장 위치', ['openDirectory', 'createDirectory']))[0];
    if (!selected) return;
    await storage.choose(selected);
    courier.receiveDir = storage.location.directory;
  },
  setStartup: async (_event, enabled) => {
    if (!startup) throw new Error('Windows 실행본에서 조정할 수 있습니다.');
    await startup.set(enabled);
    startupError = undefined;
  },
  pair: (_event, id, address, mode) => courier.pair(id, address, mode),
  copyID: () => clipboard.writeText(engine.id),
  copyInvitation: async () => {
    const invite = await courier.invitation();
    clipboard.writeText(invite.text);
    return invite.relay;
  },
  copyRelay: async () => {
    const { relayAddress } = await courier.status();
    if (!relayAddress) throw new Error('릴레이 연결을 준비하고 있습니다.');
    clipboard.writeText(relayAddress);
  },
  unpair: async () => {
    const decision = await dialog.showMessageBox(window, {
      type: 'question', message: '이 기기의 연결 승인을 해제할까요?',
      detail: '진행 중인 전송과 폴더 공유가 멈춥니다. 이미 받은 파일은 보관됩니다.',
      buttons: ['취소', '승인 해제'], defaultId: 0, cancelId: 0
    });
    if (decision.response === 1) await courier.unpair();
  },
  send: async () => {
    const files = await select('보낼 파일 선택', ['openFile', 'multiSelections']);
    return files.length ? courier.sendFiles(files) : null;
  },
  publish: async (_event, minutes) => {
    const state = await courier.status();
    const selected = state.peer?.publish?.path || (await select('주기적으로 보낼 원본 폴더', ['openDirectory']))[0];
    if (selected) await courier.publish(selected, minutes);
  },
  accept: (_event, id) => courier.accept(id),
  stopFolder: (_event, direction) => courier.stopFolder(direction),
  openFolder: async (_event, kind) => {
    const { peer } = await courier.status();
    await showDirectory(kind === 'inbox' ? peer?.inboxPath : kind === 'pull' ? peer?.pull?.path : undefined);
  }
};

async function setup() {
  const profile = app.getPath('userData');
  if (process.platform === 'win32' && app.isPackaged) {
    app.setAppUserModelId('io.github.dxexvx.courierpair');
    startup = new WindowsStartup(app);
    try { await startup.initialize(); }
    catch { startupError = '자동 시작 설정을 확인할 수 없습니다. Windows 설정에서 시작 프로그램을 확인해 주세요.'; }
  }
  const executable = process.platform === 'win32' ? 'syncthing.exe' : 'syncthing';
  const binary = app.isPackaged ? path.join(process.resourcesPath, 'engine', executable)
    : path.join(__dirname, '..', 'vendor', process.platform + '-' + process.arch, executable);
  engine = new Engine({ binary, home: path.join(profile, 'engine'),
    dataPort: testRoot ? Number(process.env.COURIER_PAIR_TEST_PORT || DATA_PORT) : DATA_PORT,
    listenIP: testRoot ? '127.0.0.1' : '' });
  storage = new Storage(profile, testRoot ? path.join(testRoot, 'received') : path.join(app.getPath('downloads'), 'Courier Pair'));
  prepared = storage.load().then(() => { courier = new Courier(engine, { privateDir: profile, receiveDir: storage.location.directory }); });
  ready().catch(() => {});
  monitor = setInterval(() => { if (storage.location.volume && !quitting) ready().catch(() => {}); }, 5000);
  for (const [name, operation] of Object.entries(commands)) {
    ipcMain.handle('courier:' + name, async (event, ...args) => {
      if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame ||
          event.senderFrame.url !== pathToFileURL(page).href) throw new Error('허용되지 않은 화면입니다.');
      try {
        await ready();
        return { value: await operation(event, ...args) };
      }
      catch (err) {
        const errors = { ENOSPC: '저장 공간이 부족합니다.', EACCES: '파일이나 폴더에 접근할 권한이 없습니다.',
          EPERM: '선택한 폴더에 접근할 권한이 없습니다.', ENOENT: '파일 또는 폴더를 찾을 수 없습니다.',
          ECONNREFUSED: '전송 엔진과 연결이 끊겼습니다. 앱을 다시 열어 주세요.' };
        return { error: errors[err.code] || (/[가-힣]/.test(err.message) ? err.message : '요청을 처리하지 못했습니다. 연결과 파일 상태를 확인해 주세요.') };
      }
    });
  }
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, done) => done(false));
  if (process.platform === 'darwin') {
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }
    ]));
  } else Menu.setApplicationMenu(null);
  createWindow();
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (window?.isMinimized()) window.restore(); window?.focus(); });
  app.whenReady().then(setup);
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', event => {
    if (quitting || !engine) return;
    event.preventDefault();
    quitting = true;
    clearInterval(monitor);
    lifecycle.then(() => courier?.writes).then(() => { courier?.link.stop(); return engine.stop(); }).finally(() => app.quit());
  });
}
