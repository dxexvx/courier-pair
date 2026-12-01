'use strict';

const { createServer } = require('node:http');
const { randomBytes, verify } = require('node:crypto');
const { WebSocketServer, createWebSocketStream } = require('ws');
const { certificateInfo, signedMessage, algorithm } = require('../app/link-identity.cjs');

function createRelay(owner, revision = 'local') {
  if (!/^[a-f0-9]{64}$/.test(owner)) throw new Error('Owner certificate SHA-256 required');
  let receiver;
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/health') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ service: 'courier-pair', protocol: 1, revision }));
    } else { res.writeHead(404); res.end(); }
  });
  server.headersTimeout = 10000;
  server.requestTimeout = 10000;
  server.maxConnections = 96;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024, perMessageDeflate: false });
  server.on('upgrade', (req, socket, head) => {
    if (req.url !== '/v1/link' || req.headers.origin || wss.clients.size >= 48) {
      socket.destroy(); return;
    }
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws));
  });

  wss.on('connection', ws => {
    const nonce = randomBytes(32).toString('hex');
    const timer = setTimeout(() => ws.terminate(), 6000);
    let partner;
    ws.alive = true;
    ws.on('pong', () => { ws.alive = true; });
    ws.on('error', () => ws.terminate());
    ws.on('close', () => {
      clearTimeout(timer);
      if (receiver?.ws === ws) receiver = undefined;
      partner?.terminate();
    });
    function earlyData() { ws.terminate(); }
    ws.once('message', (data, binary) => {
      clearTimeout(timer);
      try {
        if (binary || data.length > 8192) throw new Error();
        const { peer, cert, signature } = JSON.parse(data.toString());
        if (typeof cert !== 'string' || cert.length > 6400 || typeof signature !== 'string' || signature.length > 800) throw new Error();
        const identity = certificateInfo(Buffer.from(cert, 'base64'));
        const signed = signedMessage(nonce, identity.hash, peer);
        if (identity.hash !== owner && !(peer === owner && receiver?.peer === identity.hash)) throw new Error();
        if (!verify(algorithm(identity.cert.publicKey), signed, identity.cert.publicKey, Buffer.from(signature, 'base64'))) throw new Error();
        if (identity.hash === owner) {
          if (receiver) { ws.close(1013, 'busy'); return; }
          receiver = { ws, peer, attach(other) { partner = other; } };
          ws.once('message', earlyData);
          return;
        }
        if (receiver.used || receiver.ws.readyState !== 1) { ws.close(1013, 'busy'); return; }
        receiver.used = true;
        partner = receiver.ws;
        receiver.attach(ws);
        partner.removeAllListeners('message');
        partner.send('paired');
        ws.send('paired');
        const a = createWebSocketStream(ws), b = createWebSocketStream(partner);
        const closeBoth = () => { ws.terminate(); partner.terminate(); };
        a.on('error', closeBoth); b.on('error', closeBoth);
        a.pipe(b); b.pipe(a);
      } catch { ws.close(1008, 'pair approval required'); }
    });
    ws.send(JSON.stringify({ nonce }));
  });
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.alive) { ws.terminate(); continue; }
      ws.alive = false; ws.ping();
    }
  }, 25000);
  heartbeat.unref();
  server.on('close', () => clearInterval(heartbeat));
  return { server, close() { for (const ws of wss.clients) ws.terminate(); wss.close(); return new Promise(resolve => server.close(resolve)); } };
}

if (require.main === module) {
  const app = createRelay(process.env.COURIER_OWNER_SHA256, process.env.COURIER_SOURCE);
  app.server.listen(8123, '0.0.0.0');
  process.once('SIGTERM', () => app.close());
}
module.exports = { createRelay };
