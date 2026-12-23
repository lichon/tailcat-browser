#!/usr/bin/env node
// Dev playground for WebSocket over the tunnel: local DERP relay, a WebSocket
// test target, a real `tailcat serve` in front of it, and the dev web app,
// opened at ?tc=<address>:<port>&derp=<client map>.
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pageHTML = fs.readFileSync(path.join(root, "scripts/dev-ws-page.html"));
const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const noOpen = args.includes("--no-open");
const appPortWanted = Number(flag("--port", process.env.PORT || 8080));
const cleanupFns = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const s = http.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
    s.on("error", reject);
  });
}

async function portIsFree(port) {
  return new Promise((resolve) => {
    const s = http.createServer();
    s.once("error", () => resolve(false));
    s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
  });
}

async function waitFor(read, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await read();
    if (v) return v;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
}

function findTailcat() {
  const pathDirs = (process.env.PATH || "").split(path.delimiter);
  const exts = process.platform === "win32"
    ? (process.env.PATHEXT || ".EXE;.CMD;.BAT").split(";")
    : [""];
  for (const dir of pathDirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, "tailcat" + ext);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return "tailcat";
}

function spawnCmd(cmd, argv) {
  const needShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(cmd);
  return spawn(cmd, argv, { cwd: root, stdio: ["ignore", "pipe", "pipe"], shell: needShell });
}

function killChild(child) {
  if (!child || child.exitCode !== null) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      child.kill("SIGKILL");
    }
  } catch {}
}

function cleanup() {
  for (const fn of cleanupFns.reverse()) {
    try { fn(); } catch {}
  }
}

function ensureLocalDerp() {
  const exe = path.join(root, ".build", process.platform === "win32" ? "localderp.exe" : "localderp");
  if (fs.existsSync(exe)) return exe;
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  const env = { ...process.env, GOSUMDB: "sum.golang.org" };
  const r = spawnSync("go", ["build", "-o", exe, "./scripts/e2e/localderp"], { cwd: root, env, stdio: "inherit" });
  if (r.status !== 0) throw new Error("building localderp failed");
  return exe;
}

function wsAccept(key) {
  return crypto.createHash("sha1")
    .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
    .digest("base64");
}

function wsFrame(opcode, payload) {
  const len = payload.length;
  let head;
  if (len < 126) {
    head = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x80 | opcode;
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | opcode;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([head, payload]);
}

function openBrowser(url) {
  try {
    if (process.platform === "win32") {
      spawn("cmd.exe", ["/c", "start", "", url], { detached: true, stdio: "ignore" }).unref();
    } else if (process.platform === "darwin") {
      spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
    }
  } catch (err) {
    console.error(`could not open browser: ${err.message}`);
  }
}

try {
  const build = spawnSync(process.execPath, ["scripts/build.mjs"], { cwd: root, stdio: "inherit" });
  if (build.status !== 0) throw new Error("build failed");

  // DERP relay.
  const localderp = spawnCmd(ensureLocalDerp(), []);
  cleanupFns.push(() => killChild(localderp));
  let derpOut = "";
  localderp.stdout.on("data", (d) => { derpOut += d; });
  localderp.stderr.on("data", () => {});
  const derpPorts = await waitFor(async () => {
    const line = derpOut.split(/\r?\n/).find((l) => l.trim().startsWith("{"));
    if (!line) return null;
    try { return JSON.parse(line); } catch { return null; }
  }, 5000, "localderp startup");

  // WebSocket test target server.
  const targetPort = await freePort();
  const target = http.createServer((req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${targetPort}`);
    if (url.pathname === "/") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Set-Cookie": "devws=hello; Path=/; Max-Age=3600",
      });
      res.end(pageHTML);
      return;
    }
    if (url.pathname === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not found\n");
  });
  target.on("upgrade", (req, socket) => {
    const url = new URL(req.url, `http://127.0.0.1:${targetPort}`);
    const key = req.headers["sec-websocket-key"];
    if (!key || !["/ws/echo", "/ws/cookie", "/ws/ticker"].includes(url.pathname)) {
      socket.destroy();
      return;
    }
    const requestedProto = String(req.headers["sec-websocket-protocol"] || "")
      .split(",")[0].trim();
    let response = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${wsAccept(key)}\r\n`;
    if (requestedProto) response += `Sec-WebSocket-Protocol: ${requestedProto}\r\n`;
    response += "\r\n";
    socket.write(response);
    const sendFrame = (opcode, payload) => {
      if (!socket.destroyed) socket.write(wsFrame(opcode, payload));
    };
    const sendTextJSON = (value) => sendFrame(1, Buffer.from(JSON.stringify(value)));
    let ticker = 0;
    let tickTimer = 0;
    if (url.pathname === "/ws/cookie") {
      sendTextJSON({
        cookie: req.headers.cookie || "",
        protocol: requestedProto,
        path: url.pathname,
      });
    }
    if (url.pathname === "/ws/ticker") {
      let n = 0;
      tickTimer = setInterval(() => sendTextJSON({ tick: ++n }), 1000);
    }
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (true) {
        if (buf.length < 2) return;
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        const maskOff = off;
        if (masked) {
          if (buf.length < off + 4) return;
          off += 4;
        }
        if (buf.length < off + len) return;
        const payload = Buffer.from(buf.subarray(off, off + len));
        if (masked) {
          const mask = buf.subarray(maskOff, maskOff + 4);
          for (let i = 0; i < len; i++) payload[i] ^= mask[i & 3];
        }
        buf = buf.subarray(off + len);
        if (opcode === 8) {
          sendFrame(8, payload);
          socket.end();
          return;
        }
        if (opcode === 9) {
          sendFrame(10, payload);
          continue;
        }
        if (opcode === 10) continue;
        if ((opcode === 1 || opcode === 2) && url.pathname === "/ws/echo") {
          sendFrame(opcode, payload);
        }
      }
    });
    const stopTicker = () => { if (tickTimer) clearInterval(tickTimer); };
    socket.on("close", stopTicker);
    socket.on("error", () => {});
  });
  await new Promise((resolve, reject) => {
    target.listen(targetPort, "127.0.0.1", resolve);
    target.on("error", reject);
  });
  cleanupFns.push(() => target.close());

  // Real tailcat server forwarding to the target.
  const mapURL = `http://127.0.0.1:${derpPorts.httpPort}/server-map.json`;
  const clientMapURL = `http://127.0.0.1:${derpPorts.httpPort}/client-map.json`;
  // No --full-address: the browser resolves region 1 from the client DERP map
  // (plain ws:// relay), since it cannot accept the relay's self-signed TLS cert.
  const tailcat = spawnCmd(findTailcat(), [
    "serve", "--key=new", `--derpmap-url=${mapURL}`, String(targetPort),
  ]);
  cleanupFns.push(() => killChild(tailcat));
  let tailcatErr = "";
  tailcat.stderr.on("data", (d) => { tailcatErr += d; });
  const tailcatAddr = await waitFor(() => {
    const m = /address: (tc\S+)/.exec(tailcatErr);
    return m ? m[1] : null;
  }, 8000, "tailcat serve address");

  // Dev web app server.
  const appPort = (await portIsFree(appPortWanted)) ? appPortWanted : await freePort();
  const app = spawnCmd(process.execPath, ["scripts/serve.mjs", "--port", String(appPort)]);
  cleanupFns.push(() => killChild(app));
  await waitFor(async () => {
    try {
      const r = await fetch(`http://127.0.0.1:${appPort}/llms.txt`);
      return r.ok;
    } catch { return false; }
  }, 5000, "app server");

  const appURL = `http://127.0.0.1:${appPort}/?tc=${encodeURIComponent(`${tailcatAddr}:${targetPort}`)}` +
    `&derp=${encodeURIComponent(clientMapURL)}`;
  console.log(`target ws server http://127.0.0.1:${targetPort} (ws endpoints /ws/echo, /ws/cookie, /ws/ticker)`);
  console.log(`dev web app        http://127.0.0.1:${appPort}`);
  console.log(`open               ${appURL}`);
  if (!noOpen) openBrowser(appURL);

  const shutdown = () => {
    cleanup();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  await new Promise(() => {});
} catch (err) {
  console.error(`FAIL ${err.message}`);
  cleanup();
  process.exit(1);
}
