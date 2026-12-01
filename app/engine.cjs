'use strict';

const { spawn, spawnSync } = require('node:child_process');
const { randomBytes, X509Certificate } = require('node:crypto');
const fs = require('node:fs/promises');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { DOMParser, XMLSerializer } = require('@xmldom/xmldom');

const DATA_PORT = 22084;
const RELAY_POOL = 'dynamic+https://relays.syncthing.net/endpoint';

async function freePort() {
  const socket = net.createServer();
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.listen(0, '127.0.0.1', resolve);
  });
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  return port;
}

function engineEnv() {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^(ST[A-Z_]|all_proxy$|https?_proxy$)/i.test(name)) delete env[name];
  }
  // Running from the GUI, Syncthing's service process is managed by this app.
  env.STMONITORED = 'yes';
  return env;
}

// Electron and standalone Node use different TLS implementations. Authenticate
// the private loopback service by its exact on-disk leaf before HTTP can write
// the API key. Returning a socket before verification would defeat this check.
function controlAgent(port, fingerprint) {
  const agent = new https.Agent({ keepAlive: true, maxSockets: 8 });
  agent.createConnection = (_options, ready) => {
    const socket = tls.connect({ host: '127.0.0.1', port, minVersion: 'TLSv1.2', rejectUnauthorized: false });
    const fail = error => { socket.destroy(); ready(error); };
    socket.once('error', fail);
    socket.setTimeout(5000, () => socket.destroy(new Error('관리 연결 인증 시간이 초과되었습니다.')));
    socket.once('secureConnect', () => {
      const leaf = socket.getPeerCertificate();
      socket.removeListener('error', fail);
      if (leaf.fingerprint256 !== fingerprint || !(Date.parse(leaf.valid_from) <= Date.now() && Date.now() <= Date.parse(leaf.valid_to))) {
        fail(new Error('관리 연결 인증서가 이 기기의 인증서와 일치하지 않습니다.'));
        return;
      }
      socket.setTimeout(0);
      ready(null, socket);
    });
  };
  return agent;
}

function field(parent, tag, value) {
  let node = Array.from(parent.childNodes).find(child => child.nodeName === tag);
  if (!node) {
    node = parent.ownerDocument.createElement(tag);
    parent.appendChild(node);
  }
  if (value !== undefined) node.textContent = String(value);
  return node.textContent;
}

async function profile(binary, home, port, bind) {
  const filename = path.join(home, 'config.xml');
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  let xml;
  try { xml = await fs.readFile(filename, 'utf8'); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const generation = spawnSync(binary, ['generate', '--home=' + home, '--no-port-probing',
      '--gui-user=courier', '--gui-password=-'], {
      cwd: home, env: engineEnv(), input: randomBytes(32).toString('hex') + '\n',
      stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true, timeout: 20000
    });
    if (generation.status !== 0) throw new Error('기기 인증서를 만들 수 없습니다. 앱의 저장 공간을 확인해 주세요.');
    xml = await fs.readFile(filename, 'utf8');
  }
  const document = new DOMParser().parseFromString(xml, 'application/xml');
  const root = document.documentElement;
  const gui = root.getElementsByTagName('gui')[0];
  const options = root.getElementsByTagName('options')[0];
  if (!gui || !options || !field(gui, 'user') || !field(gui, 'password') || !field(gui, 'apikey')) {
    throw new Error('기기의 인증 설정을 읽을 수 없습니다.');
  }
  gui.setAttribute('tls', 'true');
  field(gui, 'address', '127.0.0.1:' + port);
  field(gui, 'metricsWithoutAuth', false);
  const listeners = Array.from(options.getElementsByTagName('listenAddress'));
  const paired = Array.from(root.childNodes).filter(node => node.nodeName === 'device').length > 1;
  const internet = paired && field(options, 'globalAnnounceEnabled') === 'true';
  const relay = paired && listeners.map(el => el.textContent).find(address => address.startsWith('relay://'));
  for (const el of listeners) options.removeChild(el);
  const wooseo = Array.from(root.childNodes).some(node => node.nodeName === 'device' && node.getAttribute('name') === require('./wooseo-link.cjs').PEER_NAME);
  const localBind = 'tcp://127.0.0.1:' + bind.slice(bind.lastIndexOf(':') + 1);
  const fixed = {
    listenAddress: wooseo ? localBind : relay || bind, globalAnnounceEnabled: internet, localAnnounceEnabled: false,
    relaysEnabled: Boolean(internet || relay), natEnabled: false, startBrowser: false, crashReportingEnabled: false,
    urAccepted: -1, autoUpgradeIntervalH: 0, reconnectionIntervalS: 5,
    stunKeepaliveStartS: 0, stunKeepaliveMinS: 0
  };
  for (const [tag, value] of Object.entries(fixed)) field(options, tag, value);
  if (internet) {
    const pool = document.createElement('listenAddress');
    pool.textContent = RELAY_POOL;
    options.appendChild(pool);
  }
  const temporary = filename + '.' + randomBytes(8).toString('hex') + '.tmp';
  try {
    await fs.writeFile(temporary, new XMLSerializer().serializeToString(document), { flag: 'wx', mode: 0o600 });
    await fs.rename(temporary, filename);
  } finally {
    await fs.rm(temporary, { force: true });
  }
  return field(gui, 'apikey');
}

class Engine {
  constructor({ binary, home, dataPort = DATA_PORT, listenIP = '0.0.0.0' }) {
    this.binary = binary;
    this.home = home;
    this.dataPort = dataPort;
    this.listenIP = listenIP;
  }

  async start() {
    this.port = await freePort();
    const host = this.listenIP.includes(':') ? '[' + this.listenIP + ']' : this.listenIP;
    this.bind = 'tcp://' + host + ':' + this.dataPort;
    this.apiKey = await profile(this.binary, this.home, this.port, this.bind);
    this.certificate = undefined;
    const child = spawn(this.binary, ['serve', '--home=' + this.home, '--no-restart', '--no-upgrade',
      '--no-browser', '--log-file=-'], { cwd: this.home, env: engineEnv(), stdio: 'ignore', windowsHide: true });
    this.child = child;
    let ended = false;
    this.exit = new Promise(resolve => {
      const done = () => { ended = true; resolve(); };
      child.once('exit', done);
      child.once('error', done);
    });
    try {
      for (let tries = 0; tries < 150 && !ended; tries++) {
        try {
          if (!this.certificate) {
            this.certificate = await fs.readFile(path.join(this.home, 'https-cert.pem'));
            this.fingerprint = new X509Certificate(this.certificate).fingerprint256;
            this.agent = controlAgent(this.port, this.fingerprint);
          }
          const status = await this.call('GET', 'system/status');
          if (status.myID) { this.id = status.myID; return this; }
        } catch { await sleep(150); }
      }
      throw new Error('전송 엔진을 시작하지 못했습니다. 앱을 다시 열고 데이터 폴더와 포트를 확인해 주세요.');
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  async call(method, endpoint, data) {
    try { return await this.request(method, endpoint, data); }
    catch (error) {
      if (method !== 'GET' || !['ECONNRESET','EPIPE'].includes(error.code)) throw error;
      await sleep(100);
      return this.request(method, endpoint, data);
    }
  }

  request(method, endpoint, data) {
    const body = data === undefined ? undefined : Buffer.from(JSON.stringify(data));
    return new Promise((resolve, reject) => {
      const request = https.request({
        host: '127.0.0.1', port: this.port, path: '/rest/' + endpoint, method,
        agent: this.agent,
        headers: { 'X-API-Key': this.apiKey, ...(body && { 'Content-Type': 'application/json', 'Content-Length': body.length }) }
      }, response => {
        const parts = [];
        let size = 0;
        response.on('error', reject);
        response.on('data', part => {
          size += part.length;
          if (size > 8 * 1024 * 1024) response.destroy(new Error('엔진 응답이 너무 큽니다.'));
          else parts.push(part);
        });
        response.on('end', () => {
          if (response.statusCode < 200 || response.statusCode >= 300) {
            reject(new Error('전송 엔진이 요청을 처리하지 못했습니다 (HTTP ' + response.statusCode + ').'));
            return;
          }
          try {
            const payload = Buffer.concat(parts).toString('utf8').trim();
            resolve(payload ? JSON.parse(payload) : null);
          } catch { reject(new Error('전송 엔진의 응답을 읽을 수 없습니다.')); }
        });
      });
      request.on('error', reject);
      request.setTimeout(15000, () => request.destroy(new Error('전송 엔진 응답 시간이 초과되었습니다.')));
      request.end(body);
    });
  }

  async stop() {
    const child = this.child;
    if (!child) return;
    this.child = undefined;
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      if (this.id && this.certificate) {
        await Promise.race([this.call('POST', 'system/shutdown').catch(() => {}), sleep(1000, null, { ref: false })]);
        await Promise.race([this.exit, sleep(1800, null, { ref: false })]);
      }
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await Promise.race([this.exit, sleep(2500, null, { ref: false })]);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    this.agent?.destroy();
    this.apiKey = undefined;
    this.id = undefined;
  }
}

module.exports = { Engine, freePort, DATA_PORT, RELAY_POOL };
