// Minimal userspace IPv6/TCP client over a WireGuard packet channel.
// Supports what the browser proxy needs: client-initiated connections,
// ordered byte streams, retransmission, peer flow control and half-close.

const MSS = 1200;
const MAX_WINDOW = 65535;
const MAX_IN_FLIGHT = 16 * MSS;
const INITIAL_RTO_MS = 600;
const MAX_RTO_MS = 5000;
const SYN_RETRY_MS = 1000;
const SYN_MAX_RETRIES = 10;

const FLAG_FIN = 0x01;
const FLAG_SYN = 0x02;
const FLAG_RST = 0x04;
const FLAG_PSH = 0x08;
const FLAG_ACK = 0x10;

function seqLt(a, b) {
  return ((a - b) | 0) < 0;
}

function seqLe(a, b) {
  return ((a - b) | 0) <= 0;
}

function seqGt(a, b) {
  return !seqLe(a, b);
}

function add32(a, b) {
  return (a + b) >>> 0;
}

function bytesEqual16(a, b) {
  if (!a || !b) return false;
  for (let i = 0; i < 16; i++) if (a[i] !== b[i]) return false;
  return true;
}

function checksum16(parts) {
  let sum = 0;
  for (const part of parts) {
    let i = 0;
    const len = part.length;
    for (; i + 1 < len; i += 2) sum += (part[i] << 8) | part[i + 1];
    if (i < len) sum += part[i] << 8;
  }
  while (sum > 0xffff) sum = (sum & 0xffff) + (sum >>> 16);
  return (~sum) & 0xffff;
}

export class TCPStack {
  constructor({ sendPacket, localAddr, remoteAddr, log }) {
    this.sendPacket = sendPacket;
    this.localAddr = localAddr;
    this.remoteAddr = remoteAddr;
    this.log = log || (() => {});
    this.conns = new Map();
    this.nextPort = 49152 + Math.floor(Math.random() * 16000);
    this.timer = null;
    this.closed = false;
  }

  _ensureTimer() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.closed) return;
      for (const conn of [...this.conns.values()]) conn.tick(Date.now());
      if (!this.conns.size && this.timer) {
        clearInterval(this.timer);
        this.timer = null;
      }
    }, 150);
  }

  close() {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const conn of [...this.conns.values()]) conn.fail(new Error("TCP stack closed"));
    this.conns.clear();
  }

  _allocPort() {
    for (let i = 0; i < 20000; i++) {
      const port = this.nextPort;
      this.nextPort = this.nextPort >= 65535 ? 49152 : this.nextPort + 1;
      if (!this.conns.has(port)) return port;
    }
    throw new Error("no free ephemeral ports");
  }

  dial(port, timeoutMs = 15000) {
    if (this.closed) return Promise.reject(new Error("TCP stack closed"));
    const localPort = this._allocPort();
    const conn = new TCPConn(this, localPort, port);
    this.conns.set(localPort, conn);
    this._ensureTimer();
    conn.start();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        conn.fail(new Error("TCP connect timed out"));
      }, timeoutMs);
      conn.onConnect = () => {
        clearTimeout(timer);
        resolve(conn);
      };
      conn.onConnectError = (err) => {
        clearTimeout(timer);
        reject(err);
      };
    });
  }

  handleIP(pkt) {
    if (this.closed || pkt.length < 60) return;
    if ((pkt[0] >> 4) !== 6) return;
    const nextHeader = pkt[6];
    if (nextHeader !== 6) return;
    const payloadLen = (pkt[4] << 8) | pkt[5];
    const tcpStart = 40;
    if (pkt.length < tcpStart + payloadLen) return;
    const tcpEnd = tcpStart + payloadLen;
    const src = pkt.subarray(8, 24);
    const dst = pkt.subarray(24, 40);
    if (!bytesEqual16(src, this.remoteAddr) || !bytesEqual16(dst, this.localAddr)) return;
    const srcPort = (pkt[tcpStart] << 8) | pkt[tcpStart + 1];
    const dstPort = (pkt[tcpStart + 2] << 8) | pkt[tcpStart + 3];
    const conn = this.conns.get(dstPort);
    if (!conn || conn.remotePort !== srcPort) return;
    conn.handleSegment(pkt, tcpStart, tcpEnd);
  }

  sendTCP(srcPort, dstPort, flags, seq, ack, window, data, options) {
    const opt = options || new Uint8Array(0);
    const tcpHeaderLen = 20 + opt.length;
    const tcpLen = tcpHeaderLen + (data ? data.length : 0);
    const pkt = new Uint8Array(40 + tcpLen);
    const dv = new DataView(pkt.buffer);
    pkt[0] = 0x60;
    dv.setUint16(4, tcpLen, false);
    pkt[6] = 6; // TCP
    pkt[7] = 64;
    pkt.set(this.localAddr, 8);
    pkt.set(this.remoteAddr, 24);
    const t = 40;
    dv.setUint16(t, srcPort, false);
    dv.setUint16(t + 2, dstPort, false);
    dv.setUint32(t + 4, seq >>> 0, false);
    dv.setUint32(t + 8, ack >>> 0, false);
    pkt[t + 12] = ((tcpHeaderLen / 4) << 4) & 0xf0;
    pkt[t + 13] = flags;
    dv.setUint16(t + 14, Math.min(window || 0, MAX_WINDOW), false);
    dv.setUint16(t + 16, 0, false);
    dv.setUint16(t + 18, 0, false);
    if (opt.length) pkt.set(opt, t + 20);
    if (data && data.length) pkt.set(data, t + tcpHeaderLen);
    // IPv6 pseudo-header + TCP segment checksum
    const pseudoLen = new Uint8Array(4);
    new DataView(pseudoLen.buffer).setUint32(0, tcpLen, false);
    const pseudoTail = new Uint8Array(4);
    pseudoTail[3] = 6;
    const sum = checksum16([
      this.localAddr,
      this.remoteAddr,
      pseudoLen,
      pseudoTail,
      pkt.subarray(t, t + tcpLen),
    ]);
    dv.setUint16(t + 16, sum, false);
    this.sendPacket(pkt);
  }
}

class TCPConn {
  constructor(stack, localPort, remotePort) {
    this.stack = stack;
    this.localPort = localPort;
    this.remotePort = remotePort;

    this.iss = (Math.random() * 0x100000000) >>> 0;
    this.sndUna = this.iss;
    this.sndNxt = this.iss;
    this.baseSeq = add32(this.iss, 1);
    this.peerWindow = 65535;
    this.peerMss = MSS;
    this.rcvNxt = 0;
    this.recvBuffered = 0;
    this.recvQueue = [];
    this.readWaiters = [];
    this.ooo = new Map();
    this.remoteFin = false;
    this.remoteFinSeq = null;
    this.localFinQueued = false;
    this.localFinSent = false;
    this.localFinSeq = null;

    this.state = "init";
    this.unacked = [];
    this.pending = [];
    this.pendingBytes = 0;
    this.writeWaiters = [];
    this.totalWritten = 0;

    this.rto = INITIAL_RTO_MS;
    this.lastSynSent = 0;
    this.synRetries = 0;
    this.lastProbe = 0;
    this.closed = false;
    this.failed = false;
    this.onConnect = null;
    this.onConnectError = null;
  }

  start() {
    this.state = "syn-sent";
    this.lastSynSent = Date.now();
    const options = new Uint8Array([2, 4, (MSS >> 8) & 0xff, MSS & 0xff]);
    this.stack.sendTCP(this.localPort, this.remotePort, FLAG_SYN, this.iss, 0, MAX_WINDOW, null, options);
    this.sndNxt = this.baseSeq;
  }

  tick(now) {
    if (this.closed || this.failed) return;
    if (this.state === "syn-sent") {
      if (now - this.lastSynSent >= SYN_RETRY_MS) {
        if (++this.synRetries > SYN_MAX_RETRIES) {
          this.fail(new Error("TCP connect timed out (SYN retries)"));
          return;
        }
        this.lastSynSent = now;
        const options = new Uint8Array([2, 4, (MSS >> 8) & 0xff, MSS & 0xff]);
        this.stack.sendTCP(this.localPort, this.remotePort, FLAG_SYN, this.iss, 0, MAX_WINDOW, null, options);
      }
      return;
    }
    if (this.unacked.length) {
      const seg = this.unacked[0];
      if (now - seg.sentAt >= this.rto) {
        if (++seg.retries > 10) {
          this.fail(new Error("TCP retransmission limit exceeded"));
          return;
        }
        seg.sentAt = now;
        this.rto = Math.min(this.rto * 2, MAX_RTO_MS);
        if (seg.fin) {
          this.stack.sendTCP(this.localPort, this.remotePort, FLAG_FIN | FLAG_ACK, seg.seq, this.rcvNxt, this.advertisedWindow(), null);
        } else {
          this.stack.sendTCP(this.localPort, this.remotePort, FLAG_ACK | FLAG_PSH, seg.seq, this.rcvNxt, this.advertisedWindow(), seg.data);
        }
      }
    }
    if (this.pendingBytes > 0 && this.peerWindow === 0 && now - this.lastProbe >= 1000) {
      this.lastProbe = now;
      this.sendAck();
    }
  }

  advertisedWindow() {
    return Math.max(0, MAX_WINDOW - this.recvBuffered - this.oooBytes());
  }

  oooBytes() {
    let n = 0;
    for (const data of this.ooo.values()) n += data.length;
    return n;
  }

  sendAck() {
    if (this.closed) return;
    this.stack.sendTCP(this.localPort, this.remotePort, FLAG_ACK, this.sndNxt, this.rcvNxt, this.advertisedWindow(), null);
  }

  handleSegment(pkt, tcpStart, tcpEnd) {
    if (this.closed || this.failed) return;
    const dv = new DataView(pkt.buffer, pkt.byteOffset, pkt.byteLength);
    const seq = dv.getUint32(tcpStart + 4, false);
    const ack = dv.getUint32(tcpStart + 8, false);
    const dataOff = (pkt[tcpStart + 12] >> 4) * 4;
    const flags = pkt[tcpStart + 13];
    const window = dv.getUint16(tcpStart + 14, false);
    if (dataOff < 20 || tcpStart + dataOff > tcpEnd) return;
    const data = pkt.subarray(tcpStart + dataOff, tcpEnd);

    if (flags & FLAG_RST) {
      this.fail(new Error("TCP connection reset"));
      return;
    }

    if (this.state === "syn-sent") {
      if ((flags & FLAG_SYN) && (flags & FLAG_ACK)) {
        if (ack !== this.baseSeq) return;
        this.state = "established";
        this.sndUna = this.baseSeq;
        this.sndNxt = this.baseSeq;
        this.rcvNxt = add32(seq, 1);
        this.peerWindow = window || MAX_WINDOW;
        this.parseMssOption(pkt, tcpStart + 20, tcpStart + dataOff);
        this.sendAck();
        const cb = this.onConnect;
        this.onConnect = null;
        this.onConnectError = null;
        if (cb) cb();
        this.pumpSend();
      }
      return;
    }

    if (flags & FLAG_ACK) {
      let acked = false;
      if (seqGt(ack, this.sndUna) && seqLe(ack, this.sndNxt)) {
        this.sndUna = ack;
        acked = true;
        while (this.unacked.length) {
          const seg = this.unacked[0];
          const end = add32(seg.seq, seg.fin ? 1 : seg.data ? seg.data.length : 0);
          if (seqLe(end, ack)) this.unacked.shift();
          else break;
        }
        this.rto = INITIAL_RTO_MS;
        this.resolveWriteWaiters();
        if (this.localFinSent && seqLe(add32(this.localFinSeq, 1), ack)) {
          this.localFinAcked = true;
        }
      }
      this.peerWindow = window;
      this.pumpSend();
    }

    let needAck = false;
    if (data.length > 0) {
      this.acceptData(seq, data);
      needAck = true;
    }

    if (flags & FLAG_FIN) {
      const finSeq = add32(seq, data.length);
      if (finSeq === this.rcvNxt) {
        this.rcvNxt = add32(this.rcvNxt, 1);
        this.remoteFin = true;
        this.remoteFinSeq = finSeq;
        needAck = true;
        this.wakeReadersIfEof();
      } else if (seqGt(finSeq, this.rcvNxt)) {
        this.oooFinSeq = finSeq;
      }
    }

    if (needAck) this.sendAck();
    this.pumpSend();
  }

  parseMssOption(pkt, start, end) {
    let i = start;
    while (i < end) {
      const kind = pkt[i];
      if (kind === 0) break;
      if (kind === 1) { i++; continue; }
      if (i + 1 >= end) break;
      const len = pkt[i + 1];
      if (len < 2 || i + len > end) break;
      if (kind === 2 && len === 4) {
        const mss = (pkt[i + 2] << 8) | pkt[i + 3];
        if (mss > 0) this.peerMss = Math.min(MSS, mss);
      }
      i += len;
    }
  }

  acceptData(seq, data) {
    if (seq === this.rcvNxt) {
      this.deliver(data);
      this.rcvNxt = add32(this.rcvNxt, data.length);
      this.drainOoo();
    } else if (seqGt(seq, this.rcvNxt)) {
      const offset = seq - this.rcvNxt;
      if (offset < this.advertisedWindow() && !this.ooo.has(seq)) {
        this.ooo.set(seq, data.slice());
      }
    }
  }

  drainOoo() {
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const [seq, data] of this.ooo) {
        if (seqLt(seq, this.rcvNxt)) {
          this.ooo.delete(seq);
          continue;
        }
        if (seq === this.rcvNxt) {
          this.ooo.delete(seq);
          this.deliver(data);
          this.rcvNxt = add32(this.rcvNxt, data.length);
          progressed = true;
        }
      }
      if (this.oooFinSeq !== null && this.oooFinSeq === this.rcvNxt && !this.remoteFin) {
        this.oooFinSeq = null;
        this.remoteFin = true;
        this.rcvNxt = add32(this.rcvNxt, 1);
        this.wakeReadersIfEof();
      }
    }
  }

  deliver(data) {
    if (!data.length) return;
    this.recvQueue.push(data);
    this.recvBuffered += data.length;
    this.flushReadWaiters();
  }

  flushReadWaiters() {
    while (this.readWaiters.length && this.recvQueue.length) {
      const waiter = this.readWaiters.shift();
      const chunk = this.recvQueue.shift();
      this.recvBuffered -= chunk.length;
      const before = this.advertisedWindow();
      waiter.resolve(chunk);
      if (before >= MSS * 2 && this.advertisedWindow() - before >= MSS * 2) {
        // window update handled below on next read
      }
    }
    if (this.recvBuffered < MAX_WINDOW / 2) this.sendAck();
  }

  wakeReadersIfEof() {
    if (!this.remoteFin) return;
    if (this.recvQueue.length || this.ooo.size) return;
    while (this.readWaiters.length) this.readWaiters.shift().resolve(null);
  }

  pumpSend() {
    if (this.state !== "established" && this.state !== "closing") return;
    if (this.closed || this.failed) return;
    while (this.pending.length) {
      const inFlight = add32(this.sndNxt, -this.sndUna) >>> 0;
      const windowLeft = Math.max(0, this.peerWindow - inFlight);
      const budget = Math.min(windowLeft, MAX_IN_FLIGHT - Math.min(inFlight, MAX_IN_FLIGHT));
      if (budget <= 0) break;
      const first = this.pending[0];
      const take = Math.min(budget, this.peerMss, first.length);
      if (take <= 0) break;
      const chunk = first.subarray(0, take);
      if (take === first.length) this.pending.shift();
      else this.pending[0] = first.subarray(take);
      this.pendingBytes -= take;
      const segSeq = this.sndNxt;
      this.sndNxt = add32(this.sndNxt, take);
      const copy = chunk.slice();
      const seg = { seq: segSeq, data: copy, sentAt: Date.now(), retries: 0, fin: false };
      this.unacked.push(seg);
      this.stack.sendTCP(this.localPort, this.remotePort, FLAG_ACK | FLAG_PSH, segSeq, this.rcvNxt, this.advertisedWindow(), copy);
    }
    if (this.localFinQueued && !this.localFinSent && this.pending.length === 0) {
      this.localFinSent = true;
      this.localFinSeq = this.sndNxt;
      this.sndNxt = add32(this.sndNxt, 1);
      const seg = { seq: this.localFinSeq, data: null, sentAt: Date.now(), retries: 0, fin: true };
      this.unacked.push(seg);
      this.stack.sendTCP(this.localPort, this.remotePort, FLAG_FIN | FLAG_ACK, this.localFinSeq, this.rcvNxt, this.advertisedWindow(), null);
      this.state = "closing";
    }
  }

  resolveWriteWaiters() {
    if (!this.writeWaiters.length) return;
    const keep = [];
    for (const w of this.writeWaiters) {
      if (seqLe(w.endSeq, this.sndUna)) w.resolve();
      else keep.push(w);
    }
    this.writeWaiters = keep;
  }

  read() {
    if (this.recvQueue.length) {
      const before = this.advertisedWindow();
      const chunk = this.recvQueue.shift();
      this.recvBuffered -= chunk.length;
      if (before < MSS * 2 && this.advertisedWindow() - before >= MSS * 2) this.sendAck();
      return Promise.resolve(chunk);
    }
    if (this.remoteFin && !this.ooo.size) return Promise.resolve(null);
    if (this.failed || this.closed) return Promise.resolve(null);
    return new Promise((resolve) => {
      this.readWaiters.push({ resolve });
    });
  }

  write(data) {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (this.closed || this.failed) return Promise.reject(new Error("connection closed"));
    if (this.localFinQueued) return Promise.reject(new Error("write after FIN"));
    const copy = bytes.slice();
    const start = this.baseSeq + this.totalWritten;
    this.totalWritten += copy.length;
    const endSeq = add32(start, copy.length) >>> 0;
    if (copy.length) {
      this.pending.push(copy);
      this.pendingBytes += copy.length;
    }
    const p = new Promise((resolve, reject) => {
      if (seqLe(endSeq, this.sndUna)) resolve();
      else this.writeWaiters.push({ endSeq, resolve, reject });
    });
    this.pumpSend();
    return p;
  }

  closeWrite() {
    this.localFinQueued = true;
    this.pumpSend();
    return Promise.resolve();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    const graceful = this.remoteFin && this.localFinSent;
    if (!graceful && (this.state === "established" || this.state === "closing")) {
      try {
        this.stack.sendTCP(this.localPort, this.remotePort, FLAG_RST | FLAG_ACK, this.sndNxt, this.rcvNxt, this.advertisedWindow(), null);
      } catch {}
    }
    this.cleanup();
    this.rejectAll(new Error("connection closed"));
  }

  fail(err) {
    if (this.failed || this.closed) return;
    this.failed = true;
    this.cleanup();
    if (this.onConnectError) {
      const cb = this.onConnectError;
      this.onConnect = null;
      this.onConnectError = null;
      cb(err);
    }
    this.rejectAll(err);
  }

  rejectAll(err) {
    for (const w of this.readWaiters.splice(0)) w.resolve(null);
    for (const w of this.writeWaiters.splice(0)) w.reject(err);
  }

  cleanup() {
    this.stack.conns.delete(this.localPort);
    this.unacked = [];
    this.pending = [];
    this.pendingBytes = 0;
  }
}
