// Pure-JS primitives used by the tailcat client: X25519, BLAKE2s,
// HMAC-BLAKE2s KDFs, ChaCha20-Poly1305, NaCl box and TAI64N.
import { blake2s } from "@noble/hashes/blake2.js";
import { hmac } from "@noble/hashes/hmac.js";
import { chacha20poly1305, xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { secretbox, hsalsa } from "@noble/ciphers/salsa.js";
import { x25519 } from "@noble/curves/ed25519.js";

const te = new TextEncoder();

export const NOISE_CONSTRUCTION = "Noise_IKpsk2_25519_ChaChaPoly_BLAKE2s";
export const WG_IDENTIFIER = "WireGuard v1 zx2c4 Jason@zx2c4.com";

export const ZERO_NONCE = new Uint8Array(12);

export function concat(...parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export function bytesEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export function randomBytes(n) {
  const out = new Uint8Array(n);
  crypto.getRandomValues(out);
  return out;
}

export function randomUint32() {
  return new DataView(randomBytes(4).buffer).getUint32(0, false) >>> 0;
}

export function blake2s256(...parts) {
  const h = blake2s.create({ dkLen: 32 });
  for (const p of parts) h.update(p);
  return h.digest();
}

export function blake2s128(key, ...parts) {
  const h = blake2s.create({ dkLen: 16, key });
  for (const p of parts) h.update(p);
  return h.digest();
}

export function hmacBlake2s(key, ...parts) {
  const h = hmac.create(blake2s, key);
  for (const p of parts) h.update(p);
  return h.digest();
}

// HMAC-based KDFs from WireGuard's noise-helpers.go.
export function kdf1(key, input) {
  const prk = hmacBlake2s(key, input);
  return hmacBlake2s(prk, new Uint8Array([1]));
}

export function kdf2(key, input) {
  const prk = hmacBlake2s(key, input);
  const t0 = hmacBlake2s(prk, new Uint8Array([1]));
  const t1 = hmacBlake2s(prk, t0, new Uint8Array([2]));
  return [t0, t1];
}

export function kdf3(key, input) {
  const prk = hmacBlake2s(key, input);
  const t0 = hmacBlake2s(prk, new Uint8Array([1]));
  const t1 = hmacBlake2s(prk, t0, new Uint8Array([2]));
  const t2 = hmacBlake2s(prk, t1, new Uint8Array([3]));
  return [t0, t1, t2];
}

export function mixHash(h, data) {
  return blake2s256(h, data);
}

export function mixKey(chainKey, data) {
  return kdf1(chainKey, data);
}

export function initialChainKey(construction = NOISE_CONSTRUCTION) {
  return blake2s256(te.encode(construction));
}

export function initialHash(chainKey) {
  return blake2s256(chainKey, te.encode(WG_IDENTIFIER));
}

export function aeadSeal(key, nonce, aad, plaintext) {
  return chacha20poly1305(key, nonce, aad || new Uint8Array(0)).encrypt(plaintext);
}

export function aeadOpen(key, nonce, aad, ciphertext) {
  return chacha20poly1305(key, nonce, aad || new Uint8Array(0)).decrypt(ciphertext);
}

export function xaeadOpen(key, nonce, aad, ciphertext) {
  return xchacha20poly1305(key, nonce, aad || new Uint8Array(0)).decrypt(ciphertext);
}

export function x25519GenerateKeyPair() {
  const privateKey = x25519.utils.randomSecretKey();
  const publicKey = x25519.getPublicKey(privateKey);
  return { privateKey, publicKey };
}

export function x25519SharedSecret(privateKey, publicKey) {
  return x25519.getSharedSecret(privateKey, publicKey);
}

// NaCl crypto_box shared-key derivation: HSalsa20(scalarmult(sk, pk), 0^16).
function boxSharedKey(privateKey, publicKey) {
  const shared = x25519.getSharedSecret(privateKey, publicKey);
  const sigma = new Uint32Array([0x61707865, 0x3320646e, 0x79622d32, 0x6b206574]);
  const keyWords = new Uint32Array(8);
  const dv = new DataView(shared.buffer, shared.byteOffset, shared.byteLength);
  for (let i = 0; i < 8; i++) keyWords[i] = dv.getUint32(i * 4, true);
  const zeros = new Uint32Array(4);
  const outWords = new Uint32Array(8);
  hsalsa(sigma, keyWords, zeros, outWords);
  const out = new Uint8Array(32);
  const odv = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) odv.setUint32(i * 4, outWords[i], true);
  return out;
}

// NaCl crypto_box (XSalsa20-Poly1305), ciphertext = 24-byte nonce + box.
export function boxSeal(privateKey, publicKey, plaintext) {
  const nonce = randomBytes(24);
  const key = boxSharedKey(privateKey, publicKey);
  const sealed = secretbox(key, nonce).seal(plaintext);
  return concat(nonce, sealed);
}

const TAI64N_BASE = 0x400000000000000an;

export function tai64nNow() {
  const nowMs = Date.now();
  const secs = TAI64N_BASE + BigInt(Math.floor(nowMs / 1000));
  const nano = Math.floor((nowMs % 1000) * 1e6) & 0xff000000;
  const out = new Uint8Array(12);
  const dv = new DataView(out.buffer);
  dv.setBigUint64(0, secs, false);
  dv.setUint32(8, nano >>> 0, false);
  return out;
}
