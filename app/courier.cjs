'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { constants } = require('node:fs');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { DATA_PORT, RELAY_POOL } = require('./engine.cjs');
const { WooseoLink, PEER_NAME } = require('./wooseo-link.cjs');

function peerAddress(input) {
  const value = String(input || '').trim();
  const match = value.match(/^\[([^\]]+)\](?::([0-9]+))?$|^([0-9.]+):([0-9]+)$/);
  const ip = match ? (match[1] || match[3]) : value;
  const port = Number(match?.[2] || match?.[4] || DATA_PORT);
  const family = net.isIP(ip);
  if (!family || /%/.test(ip) || ip === '0.0.0.0' || ip === '::' || port < 1 || port > 65535) {
    throw new Error('상대 기기의 IP 주소를 확인해 주세요. 포트는 1부터 65535까지 입력할 수 있습니다.');
  }
  return { url: 'tcp://' + (family === 6 ? '[' + ip + ']' : ip) + ':' + port, cidr: ip + (family === 6 ? '/128' : '/32') };
}

function channel(kind, from, to) {
  return 'cp-' + kind + '-' + createHash('sha256').update(from + '/' + to).digest('hex').slice(0, 24);
}

function transport(mode, input, bind) {
  let addresses, allowedNetworks = [], listeners = [bind];
  if (mode === 'direct') {
    const remote = peerAddress(input);
    addresses = [remote.url]; allowedNetworks = [remote.cidr];
  } else if (mode === 'wooseo') {
    addresses = [input]; allowedNetworks = ['127.0.0.1/32'];
    listeners = ['tcp://127.0.0.1:' + bind.slice(bind.lastIndexOf(':') + 1)];
  } else if (mode === 'internet') {
    addresses = ['dynamic']; listeners.push(RELAY_POOL);
  } else if (mode === 'relay') {
    let url;
    try { url = new URL(String(input).trim()); } catch {}
    if (!url || url.protocol !== 'relay:' || !url.hostname || url.username || url.password ||
        url.hash || !['/', ''].includes(url.pathname) || Array.from(url.searchParams).length !== 1 ||
        !/^[A-Z2-7]{7}(-[A-Z2-7]{7}){7}$/.test(url.searchParams.get('id') || '')) {
      throw new Error('릴레이 운영자가 제공한 relay:// 주소와 릴레이 ID 전체를 입력해 주세요.');
    }
    addresses = [url.href]; listeners = [url.href];
  } else throw new Error('연결 방식을 선택해 주세요.');
  return { addresses, allowedNetworks, options: {
    listenAddresses: listeners, globalAnnounceEnabled: mode === 'internet', relaysEnabled: mode === 'internet' || mode === 'relay'
  } };
}

function overlaps(a, b) {
  const parts = [a, b].map(p => path.resolve(p).normalize('NFC').toLowerCase());
  return parts[0] === parts[1] || [0, 1].some(i => parts[1 - i].startsWith(parts[i].replace(/[\\/]$/, '') + path.sep));
}

function portableName(value) {
  const name = path.basename(value).normalize('NFC');
  if (!name || Buffer.byteLength(name) > 240 || /[\x00-\x1f<>:"/\\|?*]|[. ]$/.test(name) ||
      /^(con|prn|aux|nul|clock\$|com[1-9¹²³]|lpt[1-9¹²³])(\.|$)|^\.st(folder|ignore|versions)$|^\.syncthing\./i.test(name)) {
    throw new Error('두 운영체제에서 쓸 수 있는 파일 이름으로 바꾼 뒤 다시 선택해 주세요.');
  }
  return name;
}

function folder(config, id, label, directory, type, deviceIDs) {
  const receive = type === 'receiveonly';
  return {
    ...structuredClone(config.defaults.folder), id, label, path: directory, type,
    devices: deviceIDs.map(deviceID => ({ deviceID })), paused: false, ignorePerms: true,
    fsWatcherEnabled: false, rescanIntervalS: 3600,
    versioning: receive ? { ...config.defaults.folder.versioning, type: 'simple', params: { keep: '5' } } : config.defaults.folder.versioning
  };
}

function getPeer(config, self) { return config.devices.find(device => device.deviceID !== self); }

function announcedRelay(listeners) {
  const raw = listeners.flatMap(item => item.wanAddresses || []).find(address => address.startsWith('relay://'));
  if (!raw) return '';
  const url = new URL(raw);
  return url.searchParams.has('id') ? 'relay://' + url.host + '/?id=' + url.searchParams.get('id') : '';
}

class Courier {
  constructor(engine, { privateDir, receiveDir, linkEndpoint }) {
    this.engine = engine;
    this.link = new WooseoLink(engine, linkEndpoint);
    this.privateDir = privateDir;
    this.receiveDir = receiveDir;
    this.writes = Promise.resolve();
  }

  write(action) {
    const next = this.writes.then(action);
    this.writes = next.catch(() => {});
    return next;
  }

  async context() {
    const config = await this.engine.call('GET', 'config');
    const peer = getPeer(config, this.engine.id);
    return { config, peer, ids: peer ? this.ids(peer.deviceID) : null };
  }

  ids(peerID) {
    return {
      out: channel('files', this.engine.id, peerID), inbox: channel('files', peerID, this.engine.id),
      publish: channel('sync', this.engine.id, peerID) + '-', pull: channel('sync', peerID, this.engine.id) + '-'
    };
  }

  paths(peerID) {
    const group = createHash('sha256').update(peerID).digest('hex').slice(0, 16);
    return { spool: path.join(this.privateDir, 'outgoing', group), received: path.join(this.receiveDir, group) };
  }

  async invitation() {
    return this.write(async () => {
      const { config, peer } = await this.context();
      const existing = await this.engine.call('GET', 'system/status');
      let relay = announcedRelay(Object.values(existing.connectionServiceStatus || {}));
      if (peer && !relay) throw new Error('현재 연결에서 릴레이를 사용할 수 없습니다. 인터넷 자동 방식을 선택하거나 승인을 해제한 뒤 초대를 만드세요.');
      if (!peer) {
        const options = { listenAddresses: [RELAY_POOL], relaysEnabled: true, globalAnnounceEnabled: false };
        await this.engine.call('PATCH', 'config/options', options);
        try {
          for (let attempt = 0; !relay && attempt < 90; attempt++) {
            await sleep(900);
            const health = await this.engine.call('GET', 'system/status');
            relay = announcedRelay(Object.values(health.connectionServiceStatus || {}));
          }
          if (!relay) throw new Error('공용 릴레이에 접속할 수 없습니다. 허용된 전용 릴레이 주소를 확인해 주세요.');
          await this.engine.call('PATCH', 'config/options', transport('relay', relay, this.engine.bind).options);
        } catch (error) {
          await this.engine.call('PATCH', 'config/options', {
            listenAddresses: config.options.listenAddresses, relaysEnabled: config.options.relaysEnabled,
            globalAnnounceEnabled: config.options.globalAnnounceEnabled
          });
          throw error;
        }
      }
      return { relay, text: 'CP1|' + this.engine.id + '|' + relay };
    });
  }

  async resumeLink() {
    const { peer } = await this.context();
    if (peer?.name !== PEER_NAME) return;
    const address = await this.link.prepare(peer.deviceID);
    if (peer.addresses[0] !== address) await this.engine.call('PATCH', 'config/devices/' + peer.deviceID, { addresses: [address] });
    this.link.start();
  }

  async pair(id, rawAddress, mode = 'direct') {
    return this.write(async () => {
      const input = String(id || '').trim().toUpperCase().replace(/[\s-]/g, '');
      if (!/^[A-Z2-7]{56}$/.test(input)) throw new Error('상대 화면에 표시된 기기 ID 전체를 입력해 주세요.');
      const checked = await this.engine.call('GET', 'svc/deviceid?id=' + input);
      if (!checked?.id || checked.id === this.engine.id) throw new Error('다른 기기의 ID를 확인해 주세요.');
      const peerID = checked.id;
      const { config, peer } = await this.context();
      if (peer && peer.deviceID !== peerID) throw new Error('현재 기기의 승인을 해제한 뒤 새 기기를 등록해 주세요.');
      const address = mode === 'wooseo' ? await this.link.prepare(peerID) : rawAddress;
      const network = transport(mode, address, this.engine.bind);
      const ids = this.ids(peerID);
      const dirs = this.paths(peerID);
      const outbox = path.join(dirs.spool, 'files');
      const inbox = path.join(dirs.received, 'Files');
      await Promise.all([fs.mkdir(outbox, { recursive: true, mode: 0o700 }), fs.mkdir(inbox, { recursive: true, mode: 0o700 })]);
      const remote = { ...(peer || config.defaults.device), deviceID: peerID, name: mode === 'wooseo' ? PEER_NAME : 'Courier Pair',
        addresses: network.addresses, allowedNetworks: network.allowedNetworks, autoAcceptFolders: false, introducer: false };
      Object.assign(config.options, network.options);
      config.devices = config.devices.filter(item => item.deviceID === this.engine.id).concat(remote);
      const deviceIDs = [this.engine.id, peerID];
      if (!config.folders.some(f => f.id === ids.out)) {
        config.folders.push(folder(config, ids.out, 'Files', outbox, 'sendonly', deviceIDs),
          folder(config, ids.inbox, 'Files', inbox, 'receiveonly', deviceIDs));
      }
      await this.engine.call('PUT', 'config', config);
      if (mode === 'wooseo') this.link.start();
      else this.link.stop();
    });
  }

  async unpair() {
    return this.write(async () => {
      const { config } = await this.context();
      config.devices = config.devices.filter(d => d.deviceID === this.engine.id);
      config.folders = [];
      this.link.stop();
      Object.assign(config.options, { listenAddresses: [this.engine.bind], relaysEnabled: false, globalAnnounceEnabled: false });
      await this.engine.call('PUT', 'config', config);
    });
  }

  async sendFiles(files) {
    return this.write(async () => {
      const { peer, ids, config } = await this.context();
      if (!peer) throw new Error('먼저 상대 기기를 승인해 주세요.');
      if (!Array.isArray(files) || !files.length) return;
      const { spool } = this.paths(peer.deviceID);
      const stage = await fs.mkdtemp(path.join(spool, 'stage-'));
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '');
      const batch = stamp + '-' + randomUUID().slice(0, 8);
      try {
        const names = new Set();
        for (const source of files) {
          const before = await fs.lstat(source);
          if (!before.isFile()) throw new Error('일반 파일만 보낼 수 있습니다.');
          const name = portableName(source);
          const extension = path.extname(name);
          let unique = name;
          for (let i = 2; names.has(unique.toLowerCase()); i++) {
            unique = path.basename(name, extension) + ' (' + i + ')' + extension;
          }
          names.add(unique.toLowerCase());
          await fs.copyFile(source, path.join(stage, unique), constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
          const after = await fs.stat(source);
          if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino) {
            throw new Error('복사하는 중에 원본 파일이 바뀌었습니다. 저장을 마친 뒤 다시 보내 주세요.');
          }
        }
        const outbox = config.folders.find(f => f.id === ids.out).path;
        await fs.rename(stage, path.join(outbox, batch));
      } finally {
        await fs.rm(stage, { recursive: true, force: true });
      }
      await this.engine.call('POST', 'db/scan?folder=' + ids.out);
      return { batch, count: files.length };
    });
  }

  async publish(source, minutes) {
    return this.write(async () => {
      const { config, peer, ids } = await this.context();
      if (!peer) throw new Error('먼저 상대 기기를 승인해 주세요.');
      if (![1, 5, 15, 30, 60].includes(minutes)) throw new Error('목록에서 확인 주기를 선택해 주세요.');
      const directory = await fs.realpath(source);
      const [privateRoot, receiveRoot] = await Promise.all([fs.realpath(this.privateDir), fs.realpath(this.receiveDir)]);
      if (!(await fs.stat(directory)).isDirectory() || directory === path.parse(directory).root ||
          overlaps(directory, privateRoot) || overlaps(directory, receiveRoot)) {
        throw new Error('앱 데이터와 받은 파일 폴더가 들어 있지 않은 전용 원본 폴더를 선택해 주세요.');
      }
      let share = config.folders.find(f => f.id.startsWith(ids.publish));
      if (share && share.path !== directory) throw new Error('다른 원본을 공유하려면 현재 공유를 먼저 중지해 주세요.');
      if (!share) {
        share = folder(config, ids.publish + randomUUID().replaceAll('-', ''), path.basename(directory), directory,
          'sendonly', [this.engine.id, peer.deviceID]);
        config.folders.push(share);
      }
      share.rescanIntervalS = minutes * 60;
      await this.engine.call('PUT', 'config', config);
    });
  }

  async pending(peerID, prefix) {
    const offers = await this.engine.call('GET', 'cluster/pending/folders?device=' + peerID);
    return Object.entries(offers || {}).filter(([id, data]) => id.startsWith(prefix) &&
      /^[a-f0-9]{32}$/.test(id.slice(prefix.length)) && data.offeredBy?.[peerID])
      .map(([id, data]) => ({ id, name: String(data.offeredBy[peerID].label || '공유 폴더').slice(0, 200) }));
  }

  async accept(id) {
    return this.write(async () => {
      const { config, peer, ids } = await this.context();
      if (!peer || config.folders.some(f => f.id.startsWith(ids.pull))) throw new Error('현재 폴더 수신 상태를 확인해 주세요.');
      const offer = (await this.pending(peer.deviceID, ids.pull)).find(item => item.id === id);
      if (!offer) throw new Error('상대 기기에 활성화된 폴더 공유를 확인해 주세요.');
      // Use a generated local path; the remote label is only display text.
      const directory = path.join(this.paths(peer.deviceID).received, 'Sync-' + id.slice(-12));
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      config.folders.push(folder(config, id, offer.name, directory, 'receiveonly', [this.engine.id, peer.deviceID]));
      await this.engine.call('PUT', 'config', config);
    });
  }

  async stopFolder(direction) {
    return this.write(async () => {
      const { config, ids } = await this.context();
      const prefix = direction === 'publish' ? ids?.publish : direction === 'pull' ? ids?.pull : null;
      if (!prefix) throw new Error('공유 중인 폴더를 확인해 주세요.');
      config.folders = config.folders.filter(f => !f.id.startsWith(prefix));
      await this.engine.call('PUT', 'config', config);
    });
  }

  async status() {
    const { config, peer, ids } = await this.context();
    const health = await this.engine.call('GET', 'system/status');
    const listeners = Object.values(health.connectionServiceStatus || {});
    const relayAddress = announcedRelay(listeners);
    const addresses = Object.values(os.networkInterfaces()).flat().filter(n => n && !n.internal &&
      (n.family === 'IPv4' || (n.family === 'IPv6' && !n.address.startsWith('fe80:')))).map(n => n.address);
    const result = { id: this.engine.id, addresses, port: this.engine.dataPort,
      listenError: listeners.length > 0 && listeners.every(l => l.error), relayAddress, peer: null };
    if (!peer) return result;
    const connection = (await this.engine.call('GET', 'system/connections')).connections[peer.deviceID];
    const transportUp = connection?.connected === true;
    const [completion, inbox, offers] = await Promise.all([
      this.engine.call('GET', 'db/completion?folder=' + ids.out + '&device=' + peer.deviceID),
      this.engine.call('GET', 'db/status?folder=' + ids.inbox), this.pending(peer.deviceID, ids.pull)
    ]);
    const connected = transportUp && completion.remoteState === 'valid';
    const publish = config.folders.find(f => f.id.startsWith(ids.publish));
    const pull = config.folders.find(f => f.id.startsWith(ids.pull));
    const receiving = pull ? await this.engine.call('GET', 'db/status?folder=' + pull.id) : null;
    return { ...result, peer: {
      id: peer.deviceID, mode: peer.name === PEER_NAME ? 'wooseo' : peer.addresses[0] === 'dynamic' ? 'internet' : peer.addresses[0].startsWith('relay://') ? 'relay' : 'direct',
      address: peer.addresses[0].replace(/^tcp:\/\//, ''), connected, viaRelay: /relay/i.test(connection?.type || ''),
      outgoing: { percent: completion.completion, bytes: completion.globalBytes, items: completion.globalItems,
        need: completion.needItems, valid: connected && completion.remoteState === 'valid' },
      inbox: { files: inbox.localFiles, needed: inbox.needFiles, errors: inbox.errors || inbox.pullErrors || 0 },
      inboxPath: config.folders.find(f => f.id === ids.inbox).path,
      publish: publish ? { name: publish.label, path: publish.path, minutes: publish.rescanIntervalS / 60 } : null,
      pull: pull ? { name: pull.label, path: pull.path, files: receiving.localFiles, needed: receiving.needFiles,
        errors: receiving.errors || receiving.pullErrors || 0 } : null, offers
    } };
  }
}
module.exports = { Courier, channel, peerAddress, portableName, overlaps };
