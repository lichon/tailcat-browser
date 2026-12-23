#!/usr/bin/env node
// Local DERP relay over WebSocket only (no TLS): serves a DERP map, a minimal
// STUN responder for netcheck, and relays DERP frames between WebSocket
// clients. The native tailcat CLI reaches it with TS_DEBUG_USE_DERP_HTTP=1
// (DERP-over-WebSocket fallback).
import crypto from "node:crypto";
import dgram from "node:dgram";
import http from "node:http";
import { pathToFileURL } from "node:url";
import { hsalsa, secretbox } from "@noble/ciphers/salsa.js";
import { x25519 } from "@noble/curves/ed25519.js";

const DERP_MAGIC = Buffer.from("DERP🔑", "utf8");
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const PROTOCOL_VERSION = 2;
const MAX_PACKET = 64 << 10;
const MAX_FRAME = 1 << 20;
const KEEPALIVE_MS = 30_000;

const FRAME_SERVER_KEY = 0x01;
const FRAME_CLIENT_INFO = 0x02;
const FRAME_SERVER_INFO = 0x03;
const FRAME_SEND_PACKET = 0x04;
const FRAME_RECV_PACKET = 0x05;
const FRAME_KEEP_ALIVE = 0x06;
const FRAME_NOTE_PREFERRED = 0x07;
const FRAME_PEER_GONE = 0x08;
const FRAME_PING = 0x12;
const FRAME_PONG = 0x13;

const PEER_GONE_DISCONNECTED = 0x00;
const PEER_GONE_NOT_HERE = 0x01;

const STUN_BINDING_REQUEST = 0x0001;
const STUN_BINDING_RESPONSE = 0x0101;
const STUN_MAGIC_COOKIE = 0x2112a442;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Tailcat-Mode, Content-Type",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
};

function generateKeyPair() {
  const privateKey = x25519.utils.randomSecretKey();
  return { privateKey, publicKey: x25519.getPublicKey(privateKey) };
}

function boxSharedKey(privateKey, publicKey) {
  const shared = x25519.getSharedSecret(privateKey, publicKey);
  const sigma = new Uint32Array([0x61707865, 0x3320646e, 0x79622d32, 0x6b206574]);
  const keyWords = new Uint32Array(8);
  const dv = new DataView(shared.buffer, shared.byteOffset, shared.byteLength);
  for (let i = 0; i < 8; i++) keyWords[i] = dv.getUint32(i * 4, true);
  const outWords = new Uint32Array(8);
  hsalsa(sigma, keyWords, new Uint32Array(4), outWords);
  const out = new Uint8Array(32);
  const odv = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) odv.setUint32(i * 4, outWords[i], true);
  return out;
}

function boxOpen(privateKey, publicKey, sealed) {
  if (sealed.length < 24 + 16) return null;
  try {
    const opened = secretbox(boxSharedKey(privateKey, publicKey), sealed.subarray(0, 24))
      .open(sealed.subarray(24));
    return Buffer.from(opened);
  } catch {
    return null;
  }
}

function boxSeal(privateKey, publicKey, plaintext) {
  const nonce = crypto.randomBytes(24);
  const sealed = secretbox(boxSharedKey(privateKey, publicKey), nonce).seal(plaintext);
  return Buffer.concat([nonce, Buffer.from(sealed)]);
}

function sendWsFrame(conn, opcode, payload) {
  if (conn.socket.destroyed) return;
  const len = payload.length;
  let head;
  if (len < 126) {
    head = Buffer.allocUnsafe(2);
    head[0] = 0x80 | opcode;
    head[1] = len;
  } else if (len < 65536) {
    head = Buffer.allocUnsafe(4);
    head[0] = 0x80 | opcode;
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.allocUnsafe(10);
    head[0] = 0x80 | opcode;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  conn.socket.write(Buffer.concat([head, payload]));
}

function sendDerpFrame(conn, type, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const header = Buffer.allocUnsafe(5);
  header[0] = type;
  header.writeUInt32BE(body.length, 1);
  sendWsFrame(conn, 0x2, Buffer.concat([header, body]));
}

function closeWs(conn, code = 1000, reason = "") {
  if (conn.closeSent) return;
  conn.closeSent = true;
  conn.closed = true;
  const body = Buffer.allocUnsafe(2 + Buffer.byteLength(reason));
  body.writeUInt16BE(code, 0);
  body.write(reason, 2);
  sendWsFrame(conn, 0x8, body);
  conn.socket.end();
}

function rejectUpgrade(socket, statusLine) {
  socket.end(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

// Minimal RFC 5389 binding response; netcheck only needs the XOR-MAPPED-ADDRESS.
function stunResponse(request, addr, port) {
  if (request.length < 20) return null;
  if (request.readUInt16BE(0) !== STUN_BINDING_REQUEST) return null;
  if (request.readUInt32BE(4) !== STUN_MAGIC_COOKIE) return null;
  const txId = request.subarray(8, 20);
  const ip = addr.split(".").map(Number);
  if (ip.length !== 4 || ip.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  const out = Buffer.allocUnsafe(32);
  out.writeUInt16BE(STUN_BINDING_RESPONSE, 0);
  out.writeUInt16BE(12, 2);
  out.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
  txId.copy(out, 8);
  out.writeUInt16BE(0x0020, 20);
  out.writeUInt16BE(8, 22);
  out[24] = 0;
  out[25] = 1;
  out.writeUInt16BE(port ^ 0x2112, 26);
  out[28] = ip[0] ^ 0x21;
  out[29] = ip[1] ^ 0x12;
  out[30] = ip[2] ^ 0xa4;
  out[31] = ip[3] ^ 0x42;
  return out;
}

function parseWsSubprotocol(header) {
  return String(header || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export async function startLocalDerp({ host = "127.0.0.1", port = 0, verbose = false } = {}) {
  const keyPair = generateKeyPair();
  const serverPublic = Buffer.from(keyPair.publicKey);
  const clients = new Map();
  const conns = new Set();
  const stats = { connections: 0, clients: 0, packetsRelayed: 0, packetsDropped: 0 };
  const log = verbose ? (...args) => console.error("[localderp]", ...args) : () => {};

  function createConnection(socket, head) {
    const conn = {
      socket,
      wsBuf: Buffer.alloc(0),
      derpBuf: Buffer.alloc(0),
      fragments: null,
      clientKey: null,
      clientKeyHex: null,
      receivedFrom: new Set(),
      keepAliveTimer: null,
      closed: false,
      closeSent: false,
      cleaned: false,
    };
    conns.add(conn);
    stats.connections++;

    socket.on("data", (chunk) => onSocketData(conn, chunk));
    socket.on("close", () => cleanupConnection(conn));
    socket.on("error", () => cleanupConnection(conn));

    sendDerpFrame(conn, FRAME_SERVER_KEY, Buffer.concat([DERP_MAGIC, serverPublic]));
    if (head && head.length) onSocketData(conn, head);
    return conn;
  }

  function cleanupConnection(conn) {
    if (conn.cleaned) return;
    conn.cleaned = true;
    conn.closed = true;
    conns.delete(conn);
    if (conn.keepAliveTimer) {
      clearInterval(conn.keepAliveTimer);
      conn.keepAliveTimer = null;
    }
    if (conn.clientKeyHex && clients.get(conn.clientKeyHex) === conn) {
      clients.delete(conn.clientKeyHex);
      stats.clients = clients.size;
      const gonePayload = Buffer.concat([conn.clientKey, Buffer.from([PEER_GONE_DISCONNECTED])]);
      for (const peer of clients.values()) {
        if (peer.receivedFrom.delete(conn.clientKeyHex)) {
          sendDerpFrame(peer, FRAME_PEER_GONE, gonePayload);
        }
      }
      log("client disconnected", conn.clientKeyHex.slice(0, 12));
    }
    if (!conn.socket.destroyed) conn.socket.destroy();
  }

  function onSocketData(conn, chunk) {
    if (conn.closed) return;
    conn.wsBuf = conn.wsBuf.length ? Buffer.concat([conn.wsBuf, chunk]) : Buffer.from(chunk);
    try {
      while (true) {
        const buf = conn.wsBuf;
        if (buf.length < 2) return;
        const b0 = buf[0];
        const b1 = buf[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          const big = buf.readBigUInt64BE(2);
          if (big > BigInt(MAX_FRAME)) throw new Error("ws frame too large");
          len = Number(big);
          off = 10;
        } else if (len > MAX_FRAME) {
          throw new Error("ws frame too large");
        }
        let mask = null;
        if (masked) {
          if (buf.length < off + 4) return;
          mask = buf.subarray(off, off + 4);
          off += 4;
        }
        if (buf.length < off + len) return;
        const payload = Buffer.from(buf.subarray(off, off + len));
        if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
        const rest = buf.subarray(off + len);
        conn.wsBuf = rest.length ? Buffer.from(rest) : Buffer.alloc(0);

        if (opcode >= 0x8) {
          if (opcode === 0x8) {
            closeWs(conn, 1000, "");
            return;
          }
          if (opcode === 0x9) sendWsFrame(conn, 0x0a, payload);
          continue;
        }
        if (opcode === 0x0) {
          if (!conn.fragments) throw new Error("unexpected continuation frame");
          conn.fragments.push(payload);
          if (fin) {
            const message = Buffer.concat(conn.fragments);
            conn.fragments = null;
            onWsMessage(conn, message);
          }
        } else if (opcode === 0x2) {
          if (conn.fragments) throw new Error("interleaved data frame");
          if (fin) onWsMessage(conn, payload);
          else conn.fragments = [payload];
        } else {
          throw new Error(`unsupported websocket opcode ${opcode}`);
        }
        if (conn.closed) return;
      }
    } catch (err) {
      log("websocket error", err?.message || err);
      closeWs(conn, 1002, String(err?.message || err));
    }
  }

  function onWsMessage(conn, message) {
    if (conn.closed) return;
    const buf = conn.derpBuf.length ? Buffer.concat([conn.derpBuf, message]) : message;
    let off = 0;
    try {
      while (buf.length - off >= 5) {
        const type = buf[off];
        const len = buf.readUInt32BE(off + 1);
        if (len > MAX_FRAME) throw new Error("derp frame too large");
        if (buf.length - off < 5 + len) break;
        const payload = buf.subarray(off + 5, off + 5 + len);
        off += 5 + len;
        handleDerpFrame(conn, type, payload);
        if (conn.closed) return;
      }
      const rest = buf.subarray(off);
      conn.derpBuf = rest.length ? Buffer.from(rest) : Buffer.alloc(0);
    } catch (err) {
      log("derp frame error", err?.message || err);
      closeWs(conn, 1002, String(err?.message || err));
    }
  }

  function handleDerpFrame(conn, type, payload) {
    if (!conn.clientKey) {
      if (type !== FRAME_CLIENT_INFO) throw new Error("expected client info");
      if (payload.length < 32 + 24 + 16) throw new Error("short client info");
      const clientKey = Buffer.from(payload.subarray(0, 32));
      const opened = boxOpen(keyPair.privateKey, clientKey, payload.subarray(32));
      if (!opened) throw new Error("cannot open client info");
      let info;
      try {
        info = JSON.parse(opened.toString("utf8"));
      } catch {
        throw new Error("invalid client info JSON");
      }
      conn.clientKey = clientKey;
      conn.clientKeyHex = clientKey.toString("hex");
      conn.info = info;
      log("client connected", conn.clientKeyHex.slice(0, 12), info?.AppName || "");
      const serverInfo = boxSeal(
        keyPair.privateKey,
        clientKey,
        Buffer.from(JSON.stringify({ version: PROTOCOL_VERSION })),
      );
      sendDerpFrame(conn, FRAME_SERVER_INFO, serverInfo);
      const prev = clients.get(conn.clientKeyHex);
      if (prev && prev !== conn) closeWs(prev, 1000, "duplicate key");
      clients.set(conn.clientKeyHex, conn);
      stats.clients = clients.size;
      conn.keepAliveTimer = setInterval(() => sendDerpFrame(conn, FRAME_KEEP_ALIVE, Buffer.alloc(0)), KEEPALIVE_MS);
      conn.keepAliveTimer.unref();
      return;
    }

    switch (type) {
      case FRAME_SEND_PACKET: {
        if (payload.length < 32) return;
        const dstKey = payload.subarray(0, 32);
        const data = payload.subarray(32);
        if (data.length > MAX_PACKET) return;
        const dst = clients.get(dstKey.toString("hex"));
        if (!dst) {
          stats.packetsDropped++;
          sendDerpFrame(conn, FRAME_PEER_GONE, Buffer.concat([Buffer.from(dstKey), Buffer.from([PEER_GONE_NOT_HERE])]));
          return;
        }
        if (dst === conn) return;
        dst.receivedFrom.add(conn.clientKeyHex);
        stats.packetsRelayed++;
        sendDerpFrame(dst, FRAME_RECV_PACKET, Buffer.concat([conn.clientKey, Buffer.from(data)]));
        return;
      }
      case FRAME_PING:
        if (payload.length >= 8) sendDerpFrame(conn, FRAME_PONG, payload.subarray(0, 8));
        return;
      case FRAME_PONG:
      case FRAME_KEEP_ALIVE:
      case FRAME_NOTE_PREFERRED:
        return;
      default:
        return;
    }
  }

  const map = {
    OmitDefaultRegions: true,
    Regions: {
      "1": {
        RegionID: 1,
        RegionCode: "local",
        RegionName: "Local test relay",
        Nodes: [
          {
            Name: "1a",
            RegionID: 1,
            HostName: host,
            IPv4: host,
            IPv6: "none",
            DERPPort: 0,
            STUNPort: 0,
            InsecureForTests: true,
            InsecureWS: true,
          },
        ],
      },
    },
  };

  const httpServer = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (req.method === "OPTIONS") {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }
    if (url.pathname === "/derp/probe" || url.pathname === "/derp/latency-check") {
      res.writeHead(200, CORS_HEADERS);
      res.end();
      return;
    }
    if (
      url.pathname === "/server-map.json" ||
      url.pathname === "/client-map.json" ||
      url.pathname === "/default-map.json" ||
      url.pathname === "/derpmap.json"
    ) {
      res.writeHead(200, { ...CORS_HEADERS, "Content-Type": "application/json" });
      res.end(JSON.stringify(map));
      return;
    }
    if (url.pathname === "/stats") {
      res.writeHead(200, { ...CORS_HEADERS, "Content-Type": "application/json" });
      res.end(JSON.stringify(stats));
      return;
    }
    if (url.pathname === "/derp" || url.pathname === "/api/derp") {
      res.writeHead(426, { ...CORS_HEADERS, "Content-Type": "text/plain" });
      res.end("DERP requires connection upgrade\n");
      return;
    }
    res.writeHead(404, { ...CORS_HEADERS, "Content-Type": "text/plain" });
    res.end("not found\n");
  });

  httpServer.on("upgrade", (req, socket, head) => {
    const upgrade = String(req.headers.upgrade || "").toLowerCase();
    if (upgrade !== "websocket") {
      rejectUpgrade(socket, "426 Upgrade Required");
      return;
    }
    const url = new URL(req.url, "http://localhost");
    if (url.pathname !== "/derp" && url.pathname !== "/api/derp") {
      rejectUpgrade(socket, "404 Not Found");
      return;
    }
    if (!parseWsSubprotocol(req.headers["sec-websocket-protocol"]).includes("derp")) {
      rejectUpgrade(socket, "400 Bad Request");
      return;
    }
    const key = req.headers["sec-websocket-key"];
    if (!key) {
      rejectUpgrade(socket, "400 Bad Request");
      return;
    }
    const accept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n` +
      "Sec-WebSocket-Protocol: derp\r\n\r\n",
    );
    socket.setNoDelay(true);
    createConnection(socket, head);
  });

  const udpServer = dgram.createSocket("udp4");
  udpServer.on("message", (msg, rinfo) => {
    const resp = stunResponse(msg, rinfo.address, rinfo.port);
    if (resp) udpServer.send(resp, rinfo.port, rinfo.address);
  });
  await new Promise((resolve, reject) => {
    udpServer.once("error", reject);
    udpServer.bind(0, host, resolve);
  });
  const stunPort = udpServer.address().port;
  map.Regions["1"].Nodes[0].STUNPort = stunPort;

  return new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, host, () => {
      const addr = httpServer.address();
      const httpPort = addr.port;
      map.Regions["1"].Nodes[0].DERPPort = httpPort;
      const base = `http://${host}:${httpPort}`;
      const close = () => new Promise((res) => {
        for (const conn of conns) cleanupConnection(conn);
        udpServer.close();
        httpServer.close(() => res());
      });
      resolve({
        host,
        httpPort,
        stunPort,
        serverMapURL: `${base}/server-map.json`,
        clientMapURL: `${base}/client-map.json`,
        stats,
        close,
      });
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const portIdx = process.argv.indexOf("--port");
  const port = portIdx >= 0 ? Number(process.argv[portIdx + 1]) : 0;
  const derp = await startLocalDerp({ port, verbose: process.argv.includes("--verbose") });
  console.log(JSON.stringify({
    httpPort: derp.httpPort,
    stunPort: derp.stunPort,
    serverMapURL: derp.serverMapURL,
    clientMapURL: derp.clientMapURL,
  }));
  const shutdown = () => {
    derp.close().then(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
