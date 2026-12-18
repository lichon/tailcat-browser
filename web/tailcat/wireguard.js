// WireGuard Noise_IKpsk2 initiator/responder and transport over a raw
// packet channel (DERP packets in our case).
import {
  ZERO_NONCE,
  aeadOpen,
  aeadSeal,
  blake2s128,
  blake2s256,
  bytesEqual,
  concat,
  initialChainKey,
  initialHash,
  kdf2,
  kdf3,
  mixHash,
  mixKey,
  randomBytes,
  randomUint32,
  tai64nNow,
  x25519GenerateKeyPair,
  x25519SharedSecret,
  xaeadOpen,
} from "./crypto.js";

const te = new TextEncoder();

const MSG_INITIATION = 1;
const MSG_RESPONSE = 2;
const MSG_COOKIE_REPLY = 3;
const MSG_TRANSPORT = 4;

const INITIATION_SIZE = 148;
const RESPONSE_SIZE = 92;
const COOKIE_REPLY_SIZE = 64;
const TRANSPORT_HEADER_SIZE = 16;

const HANDSHAKE_RETRY_MS = 3000;
const REKEY_AFTER_MS = 100_000;

const EMPTY = new Uint8Array(0);

function writeU32LE(dv, off, v) {
  dv.setUint32(off, v >>> 0, true);
}

function writeU64LE(dv, off, v) {
  dv.setBigUint64(off, BigInt(v), true);
}

function transportNonce(counter) {
  const nonce = new Uint8Array(12);
  new DataView(nonce.buffer).setBigUint64(4, BigInt(counter), true);
  return nonce;
}

class ReplayFilter {
  constructor() {
    this.max = -1;
    this.bitmap = new Uint32Array(64); // 2048 bits
  }
  check(counter) {
    if (counter < 0) return false;
    if (counter > this.max) {
      const diff = counter - Math.max(0, this.max + 1);
      if (diff >= 2048) this.bitmap.fill(0);
      else {
        for (let i = 0; i < diff && i < 2048; i++) {
          const idx = (counter - 1 - i) & 2047;
          this.bitmap[idx >>> 5] &= ~(1 << (idx & 31));
        }
      }
      this.max = counter;
      const idx = counter & 2047;
      this.bitmap[idx >>> 5] |= 1 << (idx & 31);
      return true;
    }
    if (this.max - counter >= 2048) return false;
    const idx = counter & 2047;
    if (this.bitmap[idx >>> 5] & (1 << (idx & 31))) return false;
    this.bitmap[idx >>> 5] |= 1 << (idx & 31);
    return true;
  }
}

export class WireguardTunnel {
  constructor({ privateKey, publicKey, peerPublicKey, presharedKey, sendPacket, onPayload, log }) {
    this.privateKey = privateKey;
    this.publicKey = publicKey;
    this.peerPublicKey = peerPublicKey;
    this.presharedKey = presharedKey || new Uint8Array(32);
    this.sendPacket = sendPacket;
    this.onPayload = onPayload || (() => {});
    this.log = log || (() => {});

    this.initialCK = initialChainKey();
    this.initialH = initialHash(this.initialCK);
    this.mac1Key = blake2s256(te.encode("mac1----"), peerPublicKey);
    this.mac1OurKey = blake2s256(te.encode("mac1----"), publicKey);
    this.cookieEncKey = blake2s256(te.encode("cookie--"), peerPublicKey);
    this.staticStatic = x25519SharedSecret(privateKey, peerPublicKey);

    this.current = null;
    this.previous = null;
    this.pending = null;
    this.waiters = [];
    this.cookie = null;
    this.lastTimestamp = new Uint8Array(12);
    this.readyWaiters = [];
    this.closed = false;
    this.rekeyTimer = null;
  }

  close() {
    this.closed = true;
    if (this.pending?.retryTimer) clearTimeout(this.pending.retryTimer);
    this.pending = null;
    this._rejectWaiters(new Error("wireguard tunnel closed"));
  }

  _rejectWaiters(err) {
    for (const w of this.readyWaiters.splice(0)) w.reject(err);
  }

  _resolveWaiters() {
    for (const w of this.readyWaiters.splice(0)) w.resolve();
  }

  _keypairReady() {
    return this.current && Date.now() - this.current.created < REKEY_AFTER_MS;
  }

  ensureKeys(timeoutMs = 15000) {
    if (this.closed) return Promise.reject(new Error("wireguard tunnel closed"));
    if (this._keypairReady()) return Promise.resolve();
    const promise = new Promise((resolve, reject) => {
      const waiter = {
        resolve: () => { clearTimeout(timer); resolve(); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      };
      const timer = setTimeout(() => {
        const idx = this.readyWaiters.indexOf(waiter);
        if (idx >= 0) this.readyWaiters.splice(idx, 1);
        reject(new Error("wireguard handshake timed out"));
      }, timeoutMs);
      this.readyWaiters.push(waiter);
    });
    this.initiate();
    return promise;
  }

  // Called periodically while a session is active to keep keys fresh.
  maybeRekey() {
    if (this.closed) return;
    if (!this.current) {
      this.initiate();
      return;
    }
    if (Date.now() - this.current.created > REKEY_AFTER_MS) this.initiate();
  }

  initiate() {
    if (this.closed) return;
    if (this.pending) return; // already retrying
    this._attempts = 0;
    this._sendInitiation();
  }

  _sendInitiation() {
    if (this.closed) return;
    const ephemeral = x25519GenerateKeyPair();
    const senderIndex = randomUint32() || 1;

    let hash = mixHash(this.initialH, this.peerPublicKey);
    let chainKey = mixKey(this.initialCK, ephemeral.publicKey);
    hash = mixHash(hash, ephemeral.publicKey);

    const ss1 = x25519SharedSecret(ephemeral.privateKey, this.peerPublicKey);
    let key;
    [chainKey, key] = kdf2(chainKey, ss1);
    const encStatic = aeadSeal(key, ZERO_NONCE, hash, this.publicKey);
    hash = mixHash(hash, encStatic);

    let key2;
    [chainKey, key2] = kdf2(chainKey, this.staticStatic);
    const encTs = aeadSeal(key2, ZERO_NONCE, hash, tai64nNow());
    hash = mixHash(hash, encTs);

    const msg = new Uint8Array(INITIATION_SIZE);
    const dv = new DataView(msg.buffer);
    writeU32LE(dv, 0, MSG_INITIATION);
    writeU32LE(dv, 4, senderIndex);
    msg.set(ephemeral.publicKey, 8);
    msg.set(encStatic, 40);
    msg.set(encTs, 88);
    const mac1 = blake2s128(this.mac1Key, msg.subarray(0, 116));
    msg.set(mac1, 116);
    if (this.cookie && this.cookie.expiresAt > Date.now()) {
      const mac2 = blake2s128(this.cookie.value, msg.subarray(0, 132));
      msg.set(mac2, 132);
    }
    const pending = {
      senderIndex,
      ephemeralPrivateKey: ephemeral.privateKey,
      ephemeralPublicKey: ephemeral.publicKey,
      hash,
      chainKey,
      lastMac1: mac1,
      retryTimer: null,
      attempts: (this._attempts || 0) + 1,
    };
    this._attempts = pending.attempts;
    this.pending = pending;
    pending.retryTimer = setTimeout(() => {
      if (this.pending !== pending || this.closed) return;
      this.pending = null;
      if (pending.attempts < 5) this._sendInitiation();
    }, HANDSHAKE_RETRY_MS);
    this.log("sending wg initiation index", senderIndex);
    this.sendPacket(msg);
  }

  _installKeypair(kp) {
    if (this.current) this.previous = this.current;
    this.current = kp;
    this._attempts = 0;
    if (this.pending?.retryTimer) clearTimeout(this.pending.retryTimer);
    this.pending = null;
    this._resolveWaiters();
  }

  handlePacket(pkt) {
    if (this.closed || pkt.length < 4) return;
    const dv = new DataView(pkt.buffer, pkt.byteOffset, pkt.byteLength);
    const type = dv.getUint32(0, true) & 0x7fffffff;
    if (type !== MSG_TRANSPORT) this.log("wg packet type", type, "len", pkt.length);
    switch (type) {
      case MSG_INITIATION:
        this._handleInitiation(pkt, dv);
        return;
      case MSG_RESPONSE:
        this._handleResponse(pkt, dv);
        return;
      case MSG_COOKIE_REPLY:
        this._handleCookieReply(pkt, dv);
        return;
      case MSG_TRANSPORT:
        this._handleTransport(pkt, dv);
        return;
      default:
        return;
    }
  }

  _handleInitiation(pkt, dv) {
    if (pkt.length !== INITIATION_SIZE) return;
    const sender = dv.getUint32(4, true);
    const peerEphemeral = pkt.slice(8, 40);
    const encStatic = pkt.slice(40, 88);
    const encTimestamp = pkt.slice(88, 116);
    const mac1 = pkt.slice(116, 132);
    const expectedMac1 = blake2s128(this.mac1OurKey, pkt.subarray(0, 116));
    if (!bytesEqual(mac1, expectedMac1)) return;

    let hash = mixHash(this.initialH, this.publicKey);
    let chainKey = mixKey(this.initialCK, peerEphemeral);
    hash = mixHash(hash, peerEphemeral);

    let ss;
    try {
      ss = x25519SharedSecret(this.privateKey, peerEphemeral);
    } catch {
      return;
    }
    let key;
    [chainKey, key] = kdf2(chainKey, ss);
    let peerStatic;
    try {
      peerStatic = aeadOpen(key, ZERO_NONCE, hash, encStatic);
    } catch {
      return;
    }
    if (!bytesEqual(peerStatic, this.peerPublicKey)) return;
    hash = mixHash(hash, encStatic);

    let key2;
    [chainKey, key2] = kdf2(chainKey, this.staticStatic);
    let timestamp;
    try {
      timestamp = aeadOpen(key2, ZERO_NONCE, hash, encTimestamp);
    } catch {
      return;
    }
    hash = mixHash(hash, encTimestamp);
    if (timestamp.length !== 12) return;
    // Reject replayed/older timestamps.
    let newer = false;
    for (let i = 0; i < 12; i++) {
      if (timestamp[i] > this.lastTimestamp[i]) { newer = true; break; }
      if (timestamp[i] < this.lastTimestamp[i]) return;
    }
    if (!newer) return;
    this.lastTimestamp = timestamp.slice();

    const ephemeral = x25519GenerateKeyPair();
    const localIndex = randomUint32() || 1;
    let h = mixHash(hash, ephemeral.publicKey);
    let ck = mixKey(chainKey, ephemeral.publicKey);
    const ss1 = x25519SharedSecret(ephemeral.privateKey, peerEphemeral);
    ck = mixKey(ck, ss1);
    const ss2 = x25519SharedSecret(ephemeral.privateKey, peerStatic);
    ck = mixKey(ck, ss2);
    const [ck3, tau, key3] = kdf3(ck, this.presharedKey);
    h = mixHash(h, tau);
    const encEmpty = aeadSeal(key3, ZERO_NONCE, h, EMPTY);
    h = mixHash(h, encEmpty);

    const msg = new Uint8Array(RESPONSE_SIZE);
    const mdv = new DataView(msg.buffer);
    writeU32LE(mdv, 0, MSG_RESPONSE);
    writeU32LE(mdv, 4, localIndex);
    writeU32LE(mdv, 8, sender);
    msg.set(ephemeral.publicKey, 12);
    msg.set(encEmpty, 44);
    const mac = blake2s128(this.mac1Key, msg.subarray(0, 60));
    msg.set(mac, 60);
    // mac2 zero

    const [recvKey, sendKey] = kdf2(ck3, EMPTY);
    this._installKeypair({
      sendKey,
      recvKey,
      localIndex,
      remoteIndex: sender,
      sendCounter: 0,
      recvReplay: new ReplayFilter(),
      created: Date.now(),
    });
    this.sendPacket(msg);
  }

  _handleResponse(pkt, dv) {
    if (pkt.length !== RESPONSE_SIZE) return;
    const pending = this.pending;
    if (!pending) return;
    const sender = dv.getUint32(4, true);
    const receiver = dv.getUint32(8, true);
    if (receiver !== pending.senderIndex) { this.log("wg response receiver mismatch", receiver, pending.senderIndex); return; }
    const peerEphemeral = pkt.slice(12, 44);
    const encEmpty = pkt.slice(44, 60);

    let hash = mixHash(pending.hash, peerEphemeral);
    let chainKey = mixKey(pending.chainKey, peerEphemeral);
    let ss1;
    try {
      ss1 = x25519SharedSecret(pending.ephemeralPrivateKey, peerEphemeral);
    } catch {
      return;
    }
    chainKey = mixKey(chainKey, ss1);
    let ss2;
    try {
      ss2 = x25519SharedSecret(this.privateKey, peerEphemeral);
    } catch {
      return;
    }
    chainKey = mixKey(chainKey, ss2);
    const [ck3, tau, key] = kdf3(chainKey, this.presharedKey);
    hash = mixHash(hash, tau);
    try {
      aeadOpen(key, ZERO_NONCE, hash, encEmpty);
    } catch (err) {
      this.log("wg response empty decrypt failed", err?.message || err);
      return;
    }
    hash = mixHash(hash, encEmpty);
    const [sendKey, recvKey] = kdf2(ck3, EMPTY);
    this._installKeypair({
      sendKey,
      recvKey,
      localIndex: pending.senderIndex,
      remoteIndex: sender,
      sendCounter: 0,
      recvReplay: new ReplayFilter(),
      created: Date.now(),
    });
  }

  _handleCookieReply(pkt, dv) {
    if (pkt.length !== COOKIE_REPLY_SIZE) return;
    const pending = this.pending;
    if (!pending) return;
    const nonce = pkt.slice(8, 32);
    const boxed = pkt.slice(32, 64);
    try {
      const cookie = xaeadOpen(this.cookieEncKey, nonce, pending.lastMac1, boxed);
      if (cookie.length === 16) {
        this.cookie = { value: cookie, expiresAt: Date.now() + 120_000 };
        // Retry immediately with MAC2.
        if (this.pending?.retryTimer) clearTimeout(this.pending.retryTimer);
        this.pending = null;
        this._sendInitiation();
      }
    } catch {}
  }

  _handleTransport(pkt, dv) {
    if (pkt.length < TRANSPORT_HEADER_SIZE + 16) return;
    const receiver = dv.getUint32(4, true);
    const counter = Number(dv.getBigUint64(8, true));
    const content = pkt.subarray(TRANSPORT_HEADER_SIZE);
    const nonce = transportNonce(counter);
    const tries = [];
    if (this.current && this.current.localIndex === receiver) tries.push(this.current);
    else if (this.previous && this.previous.localIndex === receiver) tries.push(this.previous);
    for (const kp of tries) {
      let plaintext;
      try {
        plaintext = aeadOpen(kp.recvKey, nonce, EMPTY, content);
      } catch {
        continue;
      }
      if (!kp.recvReplay.check(counter)) return;
      if (plaintext.length > 0) this.onPayload(plaintext);
      return;
    }
  }

  send(payload) {
    if (this.closed || !this.current) return false;
    const kp = this.current;
    const counter = kp.sendCounter++;
    const nonce = transportNonce(counter);
    const ciphertext = aeadSeal(kp.sendKey, nonce, EMPTY, payload);
    const out = new Uint8Array(TRANSPORT_HEADER_SIZE + ciphertext.length);
    const dv = new DataView(out.buffer);
    writeU32LE(dv, 0, MSG_TRANSPORT);
    writeU32LE(dv, 4, kp.remoteIndex);
    writeU64LE(dv, 8, counter);
    out.set(ciphertext, TRANSPORT_HEADER_SIZE);
    return this.sendPacket(out);
  }
}
