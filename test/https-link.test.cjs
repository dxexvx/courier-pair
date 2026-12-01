'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomBytes } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
const { WebSocket } = require('ws');
const { Engine, freePort } = require('../app/engine.cjs');
const { deviceHash } = require('../app/link-identity.cjs');
const { Courier } = require('../app/courier.cjs');
const { createRelay } = require('../relay/server.cjs');

async function until(check, description) {
  for (let i = 0; i < 120; i++) {
    const value = await check();
    if (value) return value;
    await sleep(500);
  }
  throw new Error(description);
}

test('dedicated relay requires mutual proof, resumes and delivers a shared folder', { timeout: 200000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'courier-link-'));
  const nodes = [];
  let relay;
  t.after(async () => {
    for (const node of nodes) node.transfer?.link.stop();
    await Promise.all(nodes.map(node => node.engine.stop()));
    await relay?.close();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 500 });
  });
  const binary = path.resolve('vendor', process.platform + '-' + process.arch, process.platform === 'win32' ? 'syncthing.exe' : 'syncthing');
  for (const name of ['mac', 'sender']) {
    const profile = path.join(root, name);
    const engine = new Engine({ binary, home: path.join(profile, 'engine'), dataPort: await freePort(), listenIP: '127.0.0.1' });
    nodes.push({ engine, profile });
    await engine.start();
  }
  const [a, b] = nodes;
  relay = createRelay(deviceHash(a.engine.id));
  await new Promise(resolve => relay.server.listen(0, '127.0.0.1', resolve));
  const linkEndpoint = 'ws://127.0.0.1:' + relay.server.address().port + '/v1/link';
  const unauthorized = new WebSocket(linkEndpoint);
  unauthorized.once('message', () => unauthorized.send('{}'));
  assert.equal(await new Promise(resolve => unauthorized.once('close', resolve)), 1008);
  for (const item of nodes) item.transfer = new Courier(item.engine, {
    privateDir: item.profile, receiveDir: path.join(item.profile, 'archive'), linkEndpoint
  });
  await b.transfer.pair(a.engine.id, '', 'wooseo');
  assert.equal((await b.transfer.status()).peer.connected, false);
  await a.transfer.pair(b.engine.id, '', 'wooseo');
  await until(async () => (await b.transfer.status()).peer.connected, 'Two approved peers could not connect through relay');
  assert.equal((await a.transfer.status()).peer.mode, 'wooseo');
  for (const item of nodes) {
    const c = await item.engine.call('GET', 'config');
    assert.deepEqual(c.options.listenAddresses, ['tcp://127.0.0.1:' + item.engine.dataPort]);
    assert.equal(c.options.relaysEnabled || c.options.globalAnnounceEnabled, false);
  }
  const shared = path.join(root, 'messages');
  await fs.mkdir(shared);
  const raw = randomBytes(3 * 1024 * 1024);
  await fs.writeFile(path.join(shared, 'message.msg'), raw);
  await b.transfer.publish(shared, 1);
  const offer = await until(async () => (await a.transfer.status()).peer.offers[0], 'Shared folder offer did not arrive');
  await a.transfer.accept(offer.id);
  const dest = path.join((await a.transfer.status()).peer.pull.path, 'message.msg');
  await until(() => fs.access(dest).then(() => true, () => false), 'File not received');
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  assert.equal(digest(await fs.readFile(dest)), digest(raw));
  b.transfer.link.stop();
  await b.engine.stop();
  await b.engine.start();
  await b.transfer.resumeLink();
  await until(async () => (await b.transfer.status()).peer.connected, 'Restarted peer failed to reconnect');
  await b.transfer.unpair();
  await until(async () => !(await a.transfer.status()).peer.connected, 'Revoked peer stayed connected');
  t.diagnostic('Invalid proof rejected; file hash, loopback-only transport, restart and revocation verified.');
});
