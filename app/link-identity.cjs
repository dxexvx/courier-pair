'use strict';

const { createHash, X509Certificate } = require('node:crypto');

function deviceHash(id) {
  const compact = id.replaceAll('-', '');
  if (!/^[A-Z2-7]{56}$/.test(compact)) throw new Error('기기 ID를 확인해 주세요.');
  const values = compact.match(/.{14}/g).map(group => group.slice(0, 13)).join('');
  const bytes = [];
  let word = 0, bits = 0;
  for (const ch of values) {
    word = (word << 5) | 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(ch);
    bits += 5;
    if (bits >= 8) { bits -= 8; bytes.push((word >>> bits) & 255); }
  }
  return Buffer.from(bytes).toString('hex');
}

function certificateInfo(input) {
  const cert = new X509Certificate(input);
  return { cert, hash: createHash('sha256').update(cert.raw).digest('hex') };
}

function signedMessage(nonce, self, peer) {
  if (![nonce, self, peer].every(v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)) || self === peer) throw new Error('Invalid link identity');
  return Buffer.from(['Courier Pair live link v1', nonce, self, peer].join('\n'));
}

function algorithm(key) {
  if (key.asymmetricKeyType === 'ed25519') return null;
  if (['ec', 'rsa'].includes(key.asymmetricKeyType)) return 'sha256';
  throw new Error('Unsupported certificate key');
}

module.exports = { deviceHash, certificateInfo, signedMessage, algorithm };
