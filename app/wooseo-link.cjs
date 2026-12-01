'use strict';

const { createPrivateKey, sign } = require('node:crypto');
const fs = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');
const { WebSocket, createWebSocketStream } = require('ws');
const { deviceHash, certificateInfo, signedMessage, algorithm } = require('./link-identity.cjs');

const ENDPOINT = 'wss://courier.devislife.com/v1/link';
const PEER_NAME = 'Courier Pair (Wooseo)';

class WooseoLink {
  constructor(engine, endpoint = ENDPOINT) {
    const url = new URL(endpoint);
    if (endpoint !== ENDPOINT && !(url.protocol === 'ws:' && url.hostname === '127.0.0.1')) throw new Error('허용된 중계 주소를 확인해 주세요.');
    this.engine = engine;
    this.endpoint = endpoint;
  }

  async prepare(peerID) {
    if (this.peerID === peerID) return this.address;
    this.stop();
    const material = await fs.readFile(path.join(this.engine.home, 'key.pem'));
    try { this.key = createPrivateKey(material); } finally { material.fill(0); }
    const { cert, hash } = certificateInfo(await fs.readFile(path.join(this.engine.home, 'cert.pem')));
    if (hash !== deviceHash(this.engine.id)) throw new Error('기기 인증서와 ID가 다릅니다.');
    this.cert = cert.raw.toString('base64');
    this.self = hash;
    this.peer = deviceHash(peerID);
    this.peerID = peerID;
    this.passive = hash < this.peer;
    this.address = 'dynamic';
    this.retryMs = 1000;
    if (!this.passive) {
      const listener = net.createServer({ pauseOnConnect: true }, socket => {
        socket.on('error', () => socket.destroy());
        if (!this.active || this.web) { socket.destroy(); return; }
        this.connect(socket);
      });
      this.listener = listener;
      try {
        await new Promise((resolve, reject) => { listener.once('error', reject); listener.listen(0, '127.0.0.1', resolve); });
      } catch (err) { this.stop(); throw err; }
      this.address = 'tcp://127.0.0.1:' + listener.address().port;
    }
    return this.address;
  }

  start() {
    this.active = true;
    if (this.passive && !this.web && !this.timer) this.connect();
  }

  connect(local) {
    const ws = new WebSocket(this.endpoint, { handshakeTimeout: 10000, perMessageDeflate: false, maxPayload: 1024 * 1024 });
    this.web = ws;
    this.socket = local;
    local?.once('close', () => ws.terminate());
    ws.on('error', () => ws.terminate());
    ws.once('close', () => {
      local?.destroy();
      if (this.web !== ws) return;
      this.web = this.socket = undefined;
      if (this.active && this.passive) {
        this.timer = setTimeout(() => { this.timer = undefined; if (this.active) this.connect(); }, this.retryMs);
        this.retryMs = Math.min(this.retryMs * 1.5, 10000);
      }
    });
    ws.once('message', (data, binary) => {
      try {
        if (binary || data.length > 150) throw new Error();
        const { nonce } = JSON.parse(data.toString());
        const proof = sign(algorithm(this.key), signedMessage(nonce, this.self, this.peer), this.key);
        ws.send(JSON.stringify({ peer: this.peer, cert: this.cert, signature: proof.toString('base64') }));
      } catch { ws.terminate(); return; }
      ws.once('message', (message, isBinary) => {
        if (isBinary || message.toString() !== 'paired' || this.web !== ws) { ws.terminate(); return; }
        this.retryMs = 1000;
        if (!local) {
          local = net.connect(this.engine.dataPort, '127.0.0.1');
          local.on('error', () => ws.terminate());
          local.once('close', () => ws.terminate());
          this.socket = local;
        }
        const link = createWebSocketStream(ws);
        link.on('error', () => local.destroy());
        local.pipe(link); link.pipe(local);
      });
    });
  }

  stop() {
    this.active = false;
    clearTimeout(this.timer); this.timer = undefined;
    this.listener?.close(); this.listener = undefined;
    const old = this.web;
    this.web = undefined;
    old?.terminate();
    this.socket?.destroy(); this.socket = undefined;
    this.key = this.peerID = undefined;
  }
}

module.exports = { WooseoLink, PEER_NAME, ENDPOINT };
