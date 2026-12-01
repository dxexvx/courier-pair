'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const { createReadStream } = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { Engine, freePort } = require('../app/engine.cjs');
const { Courier, peerAddress, portableName } = require('../app/courier.cjs');

async function waitFor(name, read, timeout = 45000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await sleep(350);
  }
  throw new Error('Timed out waiting for ' + name);
}

async function sha(filename) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}

async function hasFile(filename) {
  try { return (await fs.stat(filename)).isFile(); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

test('manual addresses and filenames work on both desktop platforms', () => {
  assert.equal(peerAddress('192.0.2.1').url, 'tcp://192.0.2.1:22084');
  assert.equal(peerAddress('[2001:db8::1]:1234').cidr, '2001:db8::1/128');
  for (const invalid of ['host.invalid', '192.0.2.1:0', '192.0.2.1:99999']) assert.throws(() => peerAddress(invalid));
  for (const invalid of ['AUX.txt', '.stignore', 'bad:name.txt', 'trailing.']) assert.throws(() => portableName(invalid));
});

test('mutual approval, interrupted large transfer, reverse delivery and scheduled sync', { timeout: 270000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'courier-pair-test-'));
  const binary = path.resolve('vendor', process.platform + '-' + process.arch, process.platform === 'win32' ? 'syncthing.exe' : 'syncthing');
  const nodes = [];
  t.after(async () => {
    await Promise.all(nodes.map(node => node.engine.stop()));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  });
  async function node(name) {
    const privateDir = path.join(root, name, 'profile');
    const engine = new Engine({ binary, home: path.join(privateDir, 'engine'), dataPort: await freePort(), listenIP: '127.0.0.1' });
    const transfer = new Courier(engine, { privateDir, receiveDir: path.join(root, name, 'received') });
    const result = { engine, transfer, address: '127.0.0.1:' + engine.dataPort };
    nodes.push(result);
    await engine.start();
    return result;
  }
  const a = await node('a'), b = await node('b');
  const idB = b.engine.id;
  const options = await a.engine.call('GET', 'config/options');
  for (const key of ['globalAnnounceEnabled', 'localAnnounceEnabled', 'relaysEnabled', 'natEnabled', 'crashReportingEnabled']) assert.equal(options[key], false);
  assert.equal((await a.transfer.status()).peer, null);
  await a.transfer.pair(idB, b.address);
  await waitFor('one-sided request rejected by remote', async () => {
    const pending = await b.engine.call('GET', 'cluster/pending/devices');
    return !!pending[a.engine.id];
  });
  assert.equal((await b.transfer.status()).peer, null);
  assert.equal((await a.transfer.status()).peer.connected, false);
  await b.transfer.pair(a.engine.id, a.address);
  await waitFor('mutual TLS connection', async () => (await a.transfer.status()).peer.connected);
  t.diagnostic('Single-sided registration refused; mutually approved direct TCP connection established.');
  await assert.rejects(a.transfer.publish(root, 1));

  const source = path.join(root, 'Payload.bin');
  const block = randomBytes(1024 * 1024);
  const handle = await fs.open(source, 'wx');
  try { for (let i = 0; i < 128; i++) { block.writeUInt32LE(i, 0); await handle.writeFile(block); } }
  finally { await handle.close(); }
  const expected = await sha(source);
  await a.engine.call('PATCH', 'config/options', { maxSendKbps: 8192, limitBandwidthInLan: true });
  const before = (await b.engine.call('GET', 'system/connections')).connections[a.engine.id].inBytesTotal;
  const delivery = await a.transfer.sendFiles([source]);
  const inbox = (await b.transfer.status()).peer.inboxPath;
  const target = path.join(inbox, delivery.batch, 'Payload.bin');
  await waitFor('large transfer in flight', async () => {
    const c = (await b.engine.call('GET', 'system/connections')).connections[a.engine.id];
    return c && c.inBytesTotal - before > 2 * 1024 * 1024 && !(await hasFile(target));
  });
  await b.engine.stop();
  await a.engine.call('PATCH', 'config/options', { maxSendKbps: 0 });
  await b.engine.start();
  assert.equal(b.engine.id, idB);
  await waitFor('resumed file atomically visible', () => hasFile(target), 60000);
  assert.equal(await sha(target), expected);
  t.diagnostic('128 MiB file matched SHA-256 after disconnect and profile restart.');
  const zero = path.join(root, '빈 파일.txt');
  await fs.writeFile(zero, '');
  const reverse = await b.transfer.sendFiles([zero]);
  const targetA = path.join((await a.transfer.status()).peer.inboxPath, reverse.batch, '빈 파일.txt');
  await waitFor('reverse zero-byte file', () => hasFile(targetA));
  assert.equal((await fs.stat(targetA)).size, 0);

  const shared = path.join(root, 'Project');
  await fs.mkdir(shared);
  const doc = path.join(shared, 'notes.txt');
  await fs.writeFile(doc, 'first revision');
  await a.transfer.publish(shared, 1);
  const offer = await waitFor('folder offered', async () => (await b.transfer.status()).peer.offers[0]);
  assert.equal((await b.transfer.status()).peer.pull, null);
  await b.transfer.accept(offer.id);
  const pull = (await b.transfer.status()).peer.pull.path;
  const copy = path.join(pull, 'notes.txt');
  await waitFor('initial folder content', () => hasFile(copy));
  await fs.writeFile(doc, 'second revision by periodic rescan');
  await waitFor('timer-only source update', async () => (await fs.readFile(copy, 'utf8')) === 'second revision by periodic rescan', 110000).catch(async error => {
    for (const node of [a, b]) {
      const db = await node.engine.call('GET', 'db/status?folder=' + offer.id);
      const remote = await node.engine.call('GET', 'system/connections');
      t.diagnostic(JSON.stringify({ state: db.state, bytes: db.localBytes, global: db.globalBytes,
        need: db.needBytes, errors: db.errors, connected: Object.values(remote.connections).some(c => c.connected) }));
    }
    throw error;
  });
  const history = await fs.readdir(path.join(pull, '.stversions'));
  assert.ok(history.some(name => name.startsWith('notes~')));
  t.diagnostic('One-minute scheduled source scan delivered update; previous contents retained in version history.');
  await b.transfer.stopFolder('pull');
  assert.equal(await fs.readFile(copy, 'utf8'), 'second revision by periodic rescan');
  await a.transfer.unpair();
  await waitFor('revocation', async () => !(await b.transfer.status()).peer.connected);
  assert.equal((await a.transfer.status()).peer, null);
  assert.equal(await sha(target), expected);
});
