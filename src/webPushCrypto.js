const crypto = require('node:crypto');

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const CEK_INFO = Buffer.from('Content-Encoding: aes128gcm\0', 'ascii');
const NONCE_INFO = Buffer.from('Content-Encoding: nonce\0', 'ascii');
const KEY_INFO_PREFIX = Buffer.from('WebPush: info\0', 'ascii');
const HEADER_LEN = 16 + 4 + 1 + 65;

const validatorEcdh = crypto.createECDH('prime256v1');
validatorEcdh.generateKeys();

function decodeBase64Url(value) {
  if (typeof value !== 'string' || value.length === 0 || !BASE64URL_RE.test(value)) {
    return null;
  }
  const buf = Buffer.from(value, 'base64url');
  if (buf.toString('base64url') !== value) {
    return null;
  }
  return buf;
}

function isValidP256dh(value) {
  const buf = decodeBase64Url(value);
  if (!buf || buf.length !== 65 || buf[0] !== 0x04) {
    return false;
  }
  try {
    validatorEcdh.computeSecret(buf);
    return true;
  } catch {
    return false;
  }
}

function isValidAuthSecret(value) {
  const buf = decodeBase64Url(value);
  return Boolean(buf && buf.length === 16);
}

function xorNonceSeq(nonce, seq) {
  const out = Buffer.from(nonce);
  let n = BigInt(seq);
  for (let i = out.length - 1; i >= 0 && n > 0n; i -= 1) {
    out[i] ^= Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
}

/**
 * Encrypts a UTF-8 Buffer or string using RFC 8291 (Web Push Encryption) + RFC 8188 (`aes128gcm`).
 */
function encryptAes128Gcm({
  plaintext,
  p256dh,
  auth,
  salt = null,
  localPrivateKey = null,
  recordSize = 4096,
}) {
  const uaPub = decodeBase64Url(p256dh);
  const authBytes = decodeBase64Url(auth);
  if (!uaPub || uaPub.length !== 65 || uaPub[0] !== 0x04) {
    throw new Error('Invalid p256dh public key');
  }
  if (!authBytes || authBytes.length !== 16) {
    throw new Error('Invalid auth secret');
  }
  if (!Number.isInteger(recordSize) || recordSize < 18) {
    throw new Error('Invalid recordSize');
  }

  const plainBuf = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(String(plaintext), 'utf8');
  const saltBytes = salt ? Buffer.from(salt) : crypto.randomBytes(16);
  if (saltBytes.length !== 16) {
    throw new Error('Salt must be 16 bytes');
  }

  const asEcdh = crypto.createECDH('prime256v1');
  if (localPrivateKey) {
    const privBuf = Buffer.isBuffer(localPrivateKey)
      ? localPrivateKey
      : Buffer.from(localPrivateKey, 'base64url');
    asEcdh.setPrivateKey(privBuf);
  } else {
    asEcdh.generateKeys();
  }
  const asPub = asEcdh.getPublicKey(null, 'uncompressed');
  const ecdhSecret = asEcdh.computeSecret(uaPub);

  const keyInfo = Buffer.concat([KEY_INFO_PREFIX, uaPub, asPub]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', ecdhSecret, authBytes, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, saltBytes, CEK_INFO, 16));
  const baseNonce = Buffer.from(crypto.hkdfSync('sha256', ikm, saltBytes, NONCE_INFO, 12));

  const header = Buffer.alloc(HEADER_LEN);
  saltBytes.copy(header, 0);
  header.writeUInt32BE(recordSize, 16);
  header.writeUInt8(asPub.length, 20);
  asPub.copy(header, 21);

  const maxPlainChunk = recordSize - 17;
  const chunks = [header];
  let offset = 0;
  let seq = 0;
  do {
    const end = Math.min(plainBuf.length, offset + maxPlainChunk);
    const isLast = end >= plainBuf.length;
    const slice = plainBuf.subarray(offset, end);
    const padded = Buffer.concat([slice, Buffer.from([isLast ? 0x02 : 0x01])]);
    const iv = xorNonceSeq(baseNonce, seq);
    const cipher = crypto.createCipheriv('aes-128-gcm', cek, iv);
    const encrypted = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);
    chunks.push(encrypted);
    offset = end;
    seq += 1;
  } while (offset < plainBuf.length);

  return Buffer.concat(chunks);
}

function decryptAes128Gcm({ body, privateKey, auth }) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  if (buf.length < 21) {
    throw new Error('Ciphertext too short');
  }
  const saltBytes = buf.subarray(0, 16);
  const recordSize = buf.readUInt32BE(16);
  const keyIdLen = buf.readUInt8(20);
  const headerLen = 21 + keyIdLen;
  if (keyIdLen !== 65 || buf.length <= headerLen + 16) {
    throw new Error('Invalid RFC 8188 header');
  }
  const asPub = buf.subarray(21, headerLen);

  const uaEcdh = crypto.createECDH('prime256v1');
  const privBuf = Buffer.isBuffer(privateKey) ? privateKey : Buffer.from(privateKey, 'base64url');
  uaEcdh.setPrivateKey(privBuf);
  const uaPub = uaEcdh.getPublicKey(null, 'uncompressed');
  const authBytes = Buffer.isBuffer(auth) ? auth : decodeBase64Url(auth);
  if (!authBytes || authBytes.length !== 16) {
    throw new Error('Invalid auth secret');
  }

  const ecdhSecret = uaEcdh.computeSecret(asPub);
  const keyInfo = Buffer.concat([KEY_INFO_PREFIX, uaPub, asPub]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', ecdhSecret, authBytes, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, saltBytes, CEK_INFO, 16));
  const baseNonce = Buffer.from(crypto.hkdfSync('sha256', ikm, saltBytes, NONCE_INFO, 12));

  const plainParts = [];
  let pos = headerLen;
  let seq = 0;
  let sawFinal = false;
  while (pos < buf.length) {
    const end = Math.min(buf.length, pos + recordSize);
    const record = buf.subarray(pos, end);
    if (record.length < 17) {
      throw new Error('Truncated aes128gcm record');
    }
    const ciphertext = record.subarray(0, record.length - 16);
    const authTag = record.subarray(record.length - 16);
    const iv = xorNonceSeq(baseNonce, seq);
    const decipher = crypto.createDecipheriv('aes-128-gcm', cek, iv);
    decipher.setAuthTag(authTag);
    const padded = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

    let delimIdx = padded.length - 1;
    while (delimIdx >= 0 && padded[delimIdx] === 0) {
      delimIdx -= 1;
    }
    if (delimIdx < 0) {
      throw new Error('Missing record padding delimiter');
    }
    const delim = padded[delimIdx];
    const isLast = end >= buf.length;
    if ((isLast && delim !== 0x02) || (!isLast && delim !== 0x01)) {
      throw new Error(`Unexpected record delimiter ${delim}`);
    }
    sawFinal = delim === 0x02;
    plainParts.push(padded.subarray(0, delimIdx));
    pos = end;
    seq += 1;
  }

  if (!sawFinal) {
    throw new Error('Missing final record delimiter');
  }
  return Buffer.concat(plainParts);
}

module.exports = {
  isValidP256dh,
  isValidAuthSecret,
  encryptAes128Gcm,
  decryptAes128Gcm,
};
