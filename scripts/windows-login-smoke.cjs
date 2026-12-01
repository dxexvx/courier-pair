'use strict';
// For a disposable Windows runner. Verify the actual per-user Run entry,
// launch its executable/arguments, and check the previous profile is reopened.
const { _electron: electron } = require('playwright-core');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { Engine, freePort } = require('../app/engine.cjs');
const { Courier } = require('../app/courier.cjs');
const { ENTRY, FLAG } = require('../app/windows-startup.cjs');

async function main() {
  if (process.platform !== 'win32' || process.env.RUNNER_ENVIRONMENT !== 'github-hosted') throw new Error('Requires a disposable GitHub-hosted Windows runner.');
  const executable = path.resolve(process.argv[2]);
  const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
  function entry() {
    try {
      const out = execFileSync('reg.exe', ['query', key, '/v', ENTRY], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      return out.match(/REG_SZ\s+(.+)/)?.[1].trim();
    } catch { return undefined; }
  }
  assert.equal(entry(), undefined, 'A pre-existing startup entry must be preserved.');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'courier-login-'));
  const profile = path.join(root, 'data');
  const testDownload = path.join(root, 'external-target');
  await fs.mkdir(testDownload);
  let app, peer;
  async function launch(args = []) {
    app = await electron.launch({ executablePath: executable, args, env: { ...process.env, APPDATA: profile } });
    const page = await app.firstWindow();
    await page.locator('#local-id').filter({ hasText: /^[A-Z2-7-]{63}$/ }).waitFor({ timeout: 45000, state: 'attached' });
    return page;
  }
  async function close() {
    if (!app) return;
    const instance = app; app = null;
    const child = instance.process();
    const done = new Promise(resolve => child.once('exit', resolve));
    await instance.evaluate(({ app }) => { setTimeout(() => app.quit(), 1); });
    await Promise.race([done, sleep(4000)]);
    if (child.exitCode === null && child.signalCode === null) await instance.close().catch(() => {});
  }
  try {
    let page = await launch();
    const localID = await page.locator('#local-id').textContent();
    const cmd = entry();
    assert.ok(cmd);
    const match = cmd.match(/^"([^"]+)"\s+(--login-start)$/) || cmd.match(/^(.+\.exe)\s+(--login-start)$/i);
    assert.ok(match && path.resolve(match[1]).toLowerCase() === executable.toLowerCase() && match[2] === FLAG);
    assert.equal(await page.locator('#startup').isChecked(), true);
    await app.evaluate(({ dialog }, folder) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] }); }, testDownload);
    await page.locator('#choose-storage').click();
    await page.locator('#receive-root').filter({ hasText: 'external-target' }).waitFor();

    const privateDir = path.join(root, 'peer');
    peer = new Engine({ binary: path.resolve('vendor/win32-x64/syncthing.exe'), home: path.join(privateDir, 'engine'), dataPort: await freePort(), listenIP: '127.0.0.1' });
    await peer.start();
    const second = new Courier(peer, { privateDir, receiveDir: path.join(root, 'second-inbox') });
    await second.pair(localID, '127.0.0.1:22084');
    await page.getByLabel('직접 IP', { exact: true }).check();
    await page.locator('#address').fill('127.0.0.1:' + peer.dataPort);
    await page.locator('#peer-id').fill(peer.id);
    await page.locator('#pair-submit').click();
    await page.locator('#conn').filter({ hasText: '직접 연결됨' }).waitFor({ timeout: 60000 });
    await close();

    const fixture = path.join(root, 'after-login.msg');
    await fs.writeFile(fixture, 'queued while receiver was closed');
    const queued = await second.sendFiles([fixture]);
    page = await launch([match[2]]);
    assert.equal((await page.locator('#local-id').textContent()), localID);
    assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMinimized()), true);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].restore());
    await page.locator('#conn').filter({ hasText: '직접 연결됨' }).waitFor({ timeout: 60000 });
    await page.locator('#inbox-count').filter({ hasText: '저장된 파일 1개' }).waitFor({ timeout: 45000 });
    const inbox = await page.locator('#inbox-label').textContent();
    const deviceFolder = createHash('sha256').update(peer.id).digest('hex').slice(0, 16);
    const expectedInbox = path.join(testDownload, 'Courier Pair', deviceFolder, 'Files');
    const [shown, expected] = await Promise.all([inbox, expectedInbox].map(p => fs.stat(p, { bigint: true })));
    assert.deepEqual([shown.dev, shown.ino], [expected.dev, expected.ino]);
    assert.equal(await fs.readFile(path.join(expectedInbox, queued.batch, 'after-login.msg'), 'utf8'), 'queued while receiver was closed');
    await page.getByRole('button', { name: '기기 연결' }).click();
    await page.locator('#startup').uncheck();
    await page.locator('#message').filter({ hasText: '자동 시작을 껐습니다' }).waitFor();
    assert.equal(entry(), undefined);
    await close();
    page = await launch();
    await page.getByRole('button', { name: '기기 연결' }).click();
    assert.equal(await page.locator('#startup').isChecked(), false);
    assert.equal(entry(), undefined);
    console.log('HKCU entry verified. Its launch command reopened minimized, reconnected the same device, and received a queued .msg at the selected destination. Opt-out persisted.');
  } finally {
    await close().catch(() => {});
    if (entry()?.toLowerCase().includes(executable.toLowerCase())) execFileSync('reg.exe', ['delete', key, '/v', ENTRY, '/f']);
    await peer?.stop();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 500 });
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
