// Tailscale DERP protocol over WebSocket.
import { boxSeal, bytesEqual } from "./crypto.js";

const DERPMAGIC = new Uint8Array([0x44, 0x45, 0x52, 0x50, 0xf0, 0x9f, 0x94, 0x91]);
const te = new TextEncoder();
const td = new TextDecoder();

const FRAME_SERVER_KEY = 0x01;
const FRAME_CLIENT_INFO = 0x02;
const FRAME_SERVER_INFO = 0x03;
const FRAME_SEND_PACKET = 0x04;
const FRAME_RECV_PACKET = 0x05;
const FRAME_KEEP_ALIVE = 0x06;
const FRAME_NOTE_PREFERRED = 0x07;
const FRAME_PEER_GONE = 0x08;
const FRAME_PEER_PRESENT = 0x09;
const FRAME_FORWARD_PACKET = 0x0a;
const FRAME_PING = 0x12;
const FRAME_PONG = 0x13;
const FRAME_HEALTH = 0x14;
const FRAME_RESTARTING = 0x15;

function concat(a, b) {
  if (!a.length) return b;
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

function encodeFrame(type, payload) {
  const out = new Uint8Array(5 + payload.length);
  out[0] = type;
  new DataView(out.buffer).setUint32(1, payload.length, false);
  out.set(payload, 5);
  return out;
}

function defaultWSFactory(url, protocols) {
  return new WebSocket(url, protocols);
}

export class DerpClient {
  constructor({ url, privateKey, publicKey, onPacket, onClose, log, wsFactory }) {
    this.url = url;
    this.privateKey = privateKey;
    this.publicKey = publicKey;
    this.onPacket = onPacket || (() => {});
    this.onClose = onClose || (() => {});
    this.log = log || (() => {});
    this.wsFactory = wsFactory || defaultWSFactory;
    this.ws = null;
    this.serverKey = null;
    this.buf = new Uint8Array(0);
    this.closed = false;
    this.connected = false;
    this._connectResolve = null;
    this._connectReject = null;
    this._closeNotified = false;
  }

  connect() {
    if (this.connected) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this._connectResolve = resolve;
      this._connectReject = reject;
      let ws;
      try {
        ws = this.wsFactory(this.url, "derp");
      } catch (err) {
        reject(err);
        return;
      }
      this.ws = ws;
      try { ws.binaryType = "arraybuffer"; } catch {}
      ws.addEventListener("open", () => this.log("derp ws open", this.url));
      ws.addEventListener("message", (ev) => this._onMessage(ev.data));
      ws.addEventListener("error", (ev) => {
        this.log("derp ws error", ev?.message || "");
        this._failConnect(new Error("DERP WebSocket error"));
      });
      ws.addEventListener("close", (ev) => {
        this.log("derp ws close", ev?.code, ev?.reason || "");
        this.closed = true;
        this.connected = false;
        this._failConnect(new Error(`DERP WebSocket closed (${ev?.code ?? "?"})`));
        this._notifyClose();
      });
    });
  }

  _failConnect(err) {
    if (this._connectReject) {
      const rej = this._connectReject;
      this._connectReject = null;
      this._connectResolve = null;
      rej(err);
    }
  }

  _notifyClose() {
    if (this._closeNotified) return;
    this._closeNotified = true;
    try { this.onClose(); } catch {}
  }

  _onMessage(data) {
    let bytes;
    if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
    else if (data instanceof Uint8Array) bytes = data;
    else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    else if (typeof Blob !== "undefined" && data instanceof Blob) {
      data.arrayBuffer().then((ab) => this._onMessage(ab));
      return;
    } else return;
    this.buf = concat(this.buf, bytes);
    this._parseFrames();
  }

  _parseFrames() {
    while (this.buf.length >= 5) {
      const type = this.buf[0];
      const len = new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength).getUint32(1, false);
      if (this.buf.length < 5 + len) return;
      const payload = this.buf.slice(5, 5 + len);
      this.buf = this.buf.slice(5 + len);
      this._handleFrame(type, payload);
    }
  }

  _handleFrame(type, payload) {
    switch (type) {
      case FRAME_SERVER_KEY: {
        if (payload.length < 40 || !bytesEqual(payload.subarray(0, 8), DERPMAGIC)) {
          this._failConnect(new Error("invalid DERP server greeting"));
          this.close();
          return;
        }
        this.serverKey = payload.slice(8, 40);
        this._sendClientInfo();
        return;
      }
      case FRAME_SERVER_INFO:
        return;
      case FRAME_KEEP_ALIVE:
        return;
      case FRAME_SEND_PACKET:
      case FRAME_FORWARD_PACKET:
        return;
      case FRAME_RECV_PACKET: {
        if (payload.length <= 32) return;
        const src = payload.slice(0, 32);
        const pkt = payload.slice(32);
        this.onPacket(src, pkt);
        return;
      }
      case FRAME_PEER_GONE:
      case FRAME_PEER_PRESENT:
      case FRAME_NOTE_PREFERRED:
        return;
      case FRAME_PING:
        this._writeFrame(FRAME_PONG, payload);
        return;
      case FRAME_PONG:
        return;
      case FRAME_HEALTH:
        this.log("derp health:", td.decode(payload));
        return;
      case FRAME_RESTARTING:
        this.log("derp server restarting");
        return;
      default:
        this.log("derp unknown frame", type, payload.length);
        return;
    }
  }

  _sendClientInfo() {
    const info = JSON.stringify({ version: 2, CanAckPings: true, AppName: "tailcat-browser" });
    const boxed = boxSeal(this.privateKey, this.serverKey, te.encode(info));
    const out = new Uint8Array(32 + boxed.length);
    out.set(this.publicKey, 0);
    out.set(boxed, 32);
    this._writeFrame(FRAME_CLIENT_INFO, out);
    if (!this.connected) {
      this.connected = true;
      if (this._connectResolve) {
        const res = this._connectResolve;
        this._connectResolve = null;
        this._connectReject = null;
        res();
      }
    }
  }

  _writeFrame(type, payload) {
    if (!this.ws || this.closed) return;
    try {
      this.ws.send(encodeFrame(type, payload));
    } catch (err) {
      this.log("derp send error", err?.message || err);
    }
  }

  sendPacket(dstKey, payload) {
    if (!this.connected || this.closed) return false;
    if (payload.length > 64 * 1024) return false;
    const out = new Uint8Array(32 + payload.length);
    out.set(dstKey, 0);
    out.set(payload, 32);
    this._writeFrame(FRAME_SEND_PACKET, out);
    return true;
  }

  close() {
    this.closed = true;
    this.connected = false;
    if (this.ws) {
      try { this.ws.close(); } catch {}
    }
    this._failConnect(new Error("DERP client closed"));
    this._notifyClose();
  }
}
