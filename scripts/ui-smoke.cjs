'use strict';

const { _electron: electron } = require('playwright-core');
const { strict: assert } = require('node:assert');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { freePort } = require('../app/engine.cjs');

async function main() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'courier-ui-'));
  const apps = [];
  const executablePath = process.argv[2];
  const snapshots = process.env.COURIER_QA_SCREENSHOTS;
  if (snapshots) await fs.mkdir(snapshots, { recursive: true });
  async function snap(page, name) {
    if (snapshots) await page.screenshot({ path: path.join(snapshots, name + '.png') });
  }
  async function launch(name) {
    const directory = path.join(root, name);
    const profile = path.join(directory, 'profile');
    await fs.mkdir(profile, { recursive: true });
    const port = await freePort();
    const instance = await electron.launch({ executablePath,
      args: executablePath ? ['--user-data-dir=' + profile] : ['--user-data-dir=' + profile, '.'],
      env: { ...process.env, COURIER_PAIR_TEST_ROOT: directory, COURIER_PAIR_TEST_PORT: String(port) }, timeout: 45000 });
    apps.push(instance);
    const page = await instance.firstWindow();
    await page.locator('#local-id').filter({ hasText: /^[A-Z2-7-]{63}$/ }).waitFor({ timeout: 45000 });
    return { instance, page, id: await page.locator('#local-id').textContent(), port };
  }
  async function approve(me, peer) {
    await me.page.getByLabel('직접 IP', { exact: true }).check();
    await me.page.locator('#address').fill('127.0.0.1:' + peer.port);
    await me.page.locator('#peer-id').fill(peer.id);
    await me.page.locator('#pair-submit').click();
    await me.page.locator('#unpair').waitFor();
  }
  try {
    const a = await launch('mac-or-windows-a');
    await snap(a.page, 'pair');
    assert.equal(await a.page.locator('h1').textContent(), '기기 연결');
    assert.equal(await a.page.evaluate(() => typeof window.require), 'undefined');
    if (executablePath) {
      assert.equal(await a.page.locator('#conn').textContent(), '연결할 기기 없음');
      console.log('Packaged app launched with bundled engine and isolated profile.');
      return;
    }
    const b = await launch('mac-or-windows-b');
    const viaInvite = process.env.COURIER_QA_USE_INVITE === '1';
    if (viaInvite) {
      await a.instance.evaluate(({ clipboard }) => { clipboard.writeText = value => { globalThis.testInvite = value; }; });
      await a.page.locator('#invite').click();
      await a.page.locator('#message').filter({ hasText: '초대를 복사했습니다' }).waitFor({ timeout: 100000 });
      const invite = await a.instance.evaluate(() => globalThis.testInvite);
      await b.page.locator('#peer-id').fill(invite);
      assert.equal(await b.page.locator('#peer-id').inputValue(), a.id);
      await b.page.locator('#pair-submit').click();
      await b.page.locator('#unpair').waitFor();
      await a.page.locator('#peer-id').fill(b.id);
      await a.page.locator('#pair-submit').click();
    } else {
      await approve(a, b);
      await approve(b, a);
    }
    await a.page.locator('#conn').filter({ hasText: viaInvite ? '릴레이 연결됨' : '직접 연결됨' }).waitFor({ timeout: 90000 });
    await a.page.getByRole('button', { name: '파일 전송' }).click();
    const file = path.join(root, 'hello.txt');
    await fs.writeFile(file, 'native picker and encrypted transport');
    await a.instance.evaluate(({ dialog }, filename) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filename] });
    }, file);
    await a.page.locator('#send').click();
    await b.page.getByRole('button', { name: '파일 전송' }).click();
    await b.page.locator('#inbox-count').filter({ hasText: '저장된 파일 1개' }).waitFor({ timeout: 45000 });
    const inbox = await b.page.locator('#inbox-label').textContent();
    const entries = await fs.readdir(inbox, { withFileTypes: true });
    const group = entries.find(entry => entry.isDirectory() && !entry.name.startsWith('.')).name;
    assert.equal(await fs.readFile(path.join(inbox, group, 'hello.txt'), 'utf8'), 'native picker and encrypted transport');
    await a.page.locator('#delivery').filter({ hasText: '수신 완료' }).waitFor({ timeout: 45000 });
    await snap(a.page, 'files');
    const shared = path.join(root, 'Documents');
    await fs.mkdir(shared);
    await fs.writeFile(path.join(shared, 'note.txt'), 'approved folder');
    await a.instance.evaluate(({ dialog }, selected) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selected] });
    }, shared);
    await a.page.getByRole('button', { name: '폴더 동기화' }).click();
    await a.page.getByLabel('1분', { exact: true }).check();
    await a.page.locator('#publish').click();
    await b.page.getByRole('button', { name: '폴더 동기화' }).click();
    await b.page.getByRole('button', { name: 'Documents 받기' }).click({ timeout: 45000 });
    await b.page.locator('#pull-label').filter({ hasText: '저장된 파일 1개' }).waitFor({ timeout: 45000 });
    await snap(b.page, 'sync');
    console.log('Two native windows approved identities, sent a file, and accepted a folder; received bytes matched. Connection: ' + (viaInvite ? 'relay invitation' : 'direct'));
  } finally {
    for (const instance of apps.reverse()) {
      const child = instance.process();
      const exited = new Promise(resolve => child.once('exit', resolve));
      await instance.evaluate(({ app }) => { setTimeout(() => app.quit(), 5); }).catch(() => {});
      await Promise.race([exited, sleep(3000)]);
      if (child.exitCode === null && child.signalCode === null) await instance.close().catch(() => {});
    }
    await fs.rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 500 });
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
