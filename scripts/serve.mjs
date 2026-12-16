#!/usr/bin/env node
// Serves dist/, proxies the configured DERP map at /api/derpmap?url=...,
// and exposes a JSON-RPC 2.0 endpoint over WebSocket at /ws/rpc.
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const host = flag("--host", process.env.HOST || "127.0.0.1");
const port = Number(flag("--port", process.env.PORT || 8080));
const dist = path.resolve(root, flag("--dist", "dist"));

const STATIC = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
  "/wasm_exec.js": ["wasm_exec.js", "text/javascript; charset=utf-8"],
  "/__derp/sw.js": ["sw.js", "text/javascript; charset=utf-8"],
};

if (!fs.existsSync(path.join(dist, "main.wasm"))) {
  console.error(`${dist}/main.wasm is missing; run "npm run build" first.`);
  process.exit(1);
}

const wasmSizes = {
  plain: fs.statSync(path.join(dist, "main.wasm")).size,
  gz: fs.existsSync(path.join(dist, "main.wasm.gz"))
    ? fs.statSync(path.join(dist, "main.wasm.gz")).size
    : 0,
};

function sendFile(res, file, headers) {
  res.writeHead(200, headers);
  fs.createReadStream(file).on("error", () => res.destroy()).pipe(res);
}

async function proxyDerpMap(req, res, url) {
  const raw = url.searchParams.get("url") || "";
  let target;
  try {
    target = new URL(raw);
    if (target.protocol !== "http:" && target.protocol !== "https:") throw new Error();
  } catch {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "invalid url query parameter" }));
    return;
  }
  try {
    const upstream = await fetch(target, {
      headers: { "Tailcat-Mode": "client", Accept: "application/json" },
      redirect: "follow",
      signal: AbortSignal.timeout(15_000),
    });
    const body = Buffer.from(await upstream.arrayBuffer());
    res.writeHead(upstream.status, {
      "Content-Type": upstream.headers.get("content-type") || "application/json",
      "Cache-Control": "no-store",
    });
    res.end(body);
  } catch (err) {
    res.writeHead(502, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: `fetching ${target.href}: ${err.message}` }));
  }
}

// --- /ws/rpc: JSON-RPC 2.0 over WebSocket ---

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const WS_MAX_MESSAGE = 1 << 20;
const BAD_UPGRADE = "HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";
const NOT_FOUND = "HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";

function rpcOne(msg) {
  const isObject = msg !== null && typeof msg === "object" && !Array.isArray(msg);
  const hasID = isObject && Object.hasOwn(msg, "id");
  const id = hasID ? msg.id : null;
  if (!isObject || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return { jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid Request" } };
  }
  if (!hasID) return null; // notification
  if (msg.method === "get") {
    const p = msg.params;
    const valid = p !== null && typeof p === "object" && !Array.isArray(p) &&
      typeof p.path === "string" && Object.hasOwn(p, "body");
    if (!valid) {
      return { jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Invalid params" } };
    }
    return { jsonrpc: "2.0", id: msg.id, result: "ok" };
  }
  return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } };
}

function rpcResponse(msg) {
  if (Array.isArray(msg)) {
    if (msg.length === 0) {
      return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
    }
    const out = msg.map(rpcOne).filter((r) => r !== null);
    return out.length ? out : null;
  }
  return rpcOne(msg);
}

function wsEncodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function handleWebSocket(socket, head) {
  let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
  let fragments = [];
  let messageOpcode = 0;

  const send = (opcode, payload) => {
    if (!socket.destroyed && socket.writable) socket.write(wsEncodeFrame(opcode, payload));
  };
  const sendJSON = (obj) => send(0x1, Buffer.from(JSON.stringify(obj)));
  const close = (code) => {
    const payload = Buffer.alloc(2);
    payload.writeUInt16BE(code, 0);
    send(0x8, payload);
    socket.end();
  };

  function onMessage(opcode, payload) {
    if (opcode !== 0x1) {
      close(1003);
      return;
    }
    let msg;
    try {
      msg = JSON.parse(payload.toString("utf8"));
    } catch {
      sendJSON({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    const reply = rpcResponse(msg);
    if (reply !== null && reply !== undefined) sendJSON(reply);
  }

  function drain() {
    while (buf.length >= 2) {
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
        if (big > BigInt(WS_MAX_MESSAGE)) return close(1009);
        len = Number(big);
        off = 10;
      }
      if (len > WS_MAX_MESSAGE) return close(1009);
      let mask = null;
      if (masked) {
        if (buf.length < off + 4) return;
        mask = buf.subarray(off, off + 4);
        off += 4;
      }
      if (buf.length < off + len) return;
      const payload = Buffer.from(buf.subarray(off, off + len));
      buf = buf.subarray(off + len);
      if (mask) {
        for (let i = 0; i < len; i++) payload[i] ^= mask[i & 3];
      }

      if (opcode === 0x8) return close(1000);
      if (opcode === 0x9) { send(0xa, payload); continue; }
      if (opcode === 0xa) continue;
      if (opcode === 0x0) {
        if (!messageOpcode) return close(1002);
        fragments.push(payload);
        if (fin) {
          const whole = Buffer.concat(fragments);
          const op = messageOpcode;
          fragments = [];
          messageOpcode = 0;
          onMessage(op, whole);
        }
        continue;
      }
      if (opcode === 0x1 || opcode === 0x2) {
        if (!fin) {
          messageOpcode = opcode;
          fragments = [payload];
          continue;
        }
        onMessage(opcode, payload);
        continue;
      }
      return close(1002);
    }
  }

  socket.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    drain();
  });
  socket.on("error", () => {});
  drain();
}

const server = http.createServer((req, res) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { Allow: "GET, HEAD", "Content-Type": "text/plain" });
    res.end("method not allowed\n");
    return;
  }
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

  if (url.pathname === "/api/derpmap") {
    proxyDerpMap(req, res, url);
    return;
  }

  if (url.pathname === "/hello") {
    res.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Length": "2",
      "Cache-Control": "no-store",
    });
    res.end(req.method === "HEAD" ? undefined : "ok");
    return;
  }

  if (url.pathname === "/ws/rpc") {
    res.writeHead(426, { "Content-Type": "text/plain", Upgrade: "websocket" });
    res.end("websocket upgrade required\n");
    return;
  }

  const entry = STATIC[url.pathname];
  if (entry) {
    sendFile(res, path.join(dist, entry[0]), {
      "Content-Type": entry[1],
      "Cache-Control": "no-store",
    });
    return;
  }

  if (url.pathname === "/main.wasm") {
    const useGz = wasmSizes.gz > 0 && /\bgzip\b/.test(req.headers["accept-encoding"] || "");
    const name = useGz ? "main.wasm.gz" : "main.wasm";
    const headers = {
      "Content-Type": "application/wasm",
      Vary: "Accept-Encoding",
      "Cache-Control": "no-cache",
      "X-Uncompressed-Size": String(wasmSizes.plain),
      "X-Compressed-Size": String(useGz ? wasmSizes.gz : wasmSizes.plain),
    };
    if (useGz) headers["Content-Encoding"] = "gzip";
    sendFile(res, path.join(dist, name), headers);
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("not found\n");
});

server.on("upgrade", (req, socket, head) => {
  socket.on("error", () => {});
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  } catch {
    socket.end(BAD_UPGRADE);
    return;
  }
  if (url.pathname !== "/ws/rpc") {
    socket.end(NOT_FOUND);
    return;
  }
  const key = req.headers["sec-websocket-key"];
  if (String(req.headers.upgrade || "").toLowerCase() !== "websocket" ||
      typeof key !== "string" || !key || req.headers["sec-websocket-version"] !== "13") {
    socket.end(BAD_UPGRADE);
    return;
  }
  const accept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
    "Upgrade: websocket\r\n" +
    "Connection: Upgrade\r\n" +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  handleWebSocket(socket, head);
});

server.listen(port, host, () => {
  const addr = server.address();
  console.log(`listening http://${host}:${addr.port}`);
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => server.close(() => process.exit(0)));
}
