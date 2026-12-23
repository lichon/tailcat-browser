#!/usr/bin/env node
// End-to-end check: local DERP relay, real `tailcat serve` target, the
// app server, and headless Chrome. Verifies the JS tailcat client (ping +
// browsing over DERP WebSocket), service worker static cache, target-origin
// URL rewriting and redirect rewriting.
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const t0 = Date.now();
const cleanupFns = [];
let passed = 0;

function ok(msg) {
  passed++;
  console.log(`ok ${passed} ${msg} (${Date.now() - t0}ms)`);
}

function fail(msg) {
  console.error(`FAIL ${msg}`);
  cleanup();
  process.exit(1);
}

function cleanup() {
  for (const fn of cleanupFns.reverse()) {
    try { fn(); } catch {}
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function wsAccept(key) {
  return crypto.createHash("sha1")
    .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
    .digest("base64");
}

function wsFrame(opcode, payload, fin = true) {
  const len = payload.length;
  const b0 = (fin ? 0x80 : 0) | opcode;
  let head;
  if (len < 126) {
    head = Buffer.from([b0, len]);
  } else if (len < 65536) {
    head = Buffer.alloc(4);
    head[0] = b0;
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = b0;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([head, payload]);
}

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

async function waitFor(read, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await read();
    if (v) return v;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
}

function findChrome() {
  const candidates = [
    process.env.CHROME_BIN,
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  ];
  for (const c of candidates) if (c && fs.existsSync(c)) return c;
  for (const name of ["google-chrome", "chromium", "chromium-browser", "chrome", "msedge"]) {
    const r = spawnSync(process.platform === "win32" ? "where" : "which", [name], { encoding: "utf8" });
    if (r.status === 0) return r.stdout.split(/\r?\n/)[0].trim();
  }
  return null;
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

function spawnCmd(cmd, args) {
  const needShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(cmd);
  return spawn(cmd, args, { cwd: root, stdio: ["ignore", "pipe", "pipe"], shell: needShell });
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

function ensureLocalDerp() {
  const exe = path.join(root, ".build", process.platform === "win32" ? "localderp.exe" : "localderp");
  if (fs.existsSync(exe)) return exe;
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  const env = { ...process.env, GOSUMDB: "sum.golang.org" };
  const r = spawnSync("go", ["build", "-o", exe, "./scripts/e2e/localderp"], { cwd: root, env, stdio: "inherit" });
  if (r.status !== 0) throw new Error("building localderp failed");
  return exe;
}

try {
  // Build the app dist first.
  const build = spawnSync(process.execPath, ["scripts/build.mjs"], { cwd: root, stdio: "inherit" });
  if (build.status !== 0) throw new Error("build failed");

  const localderpExe = ensureLocalDerp();
  const localderp = spawnCmd(localderpExe, []);
  cleanupFns.push(() => killChild(localderp));
  let derpOut = "";
  localderp.stdout.on("data", (d) => { derpOut += d; });
  localderp.stderr.on("data", () => {});
  const derpPorts = await waitFor(async () => {
    const line = derpOut.split(/\r?\n/).find((l) => l.trim().startsWith("{"));
    if (!line) return null;
    try { return JSON.parse(line); } catch { return null; }
  }, 5000, "localderp startup").catch((err) => fail(err.message));

  // Target HTTP server (the service behind the tailcat server).
  const targetPort = await freePort();
  const stats = { html: 0, appjs: 0, plain: 0, nostore: 0, echo: 0, flaky: 0, flakyRange: null };
  const flakyBody = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz".repeat(300));
  const target = http.createServer((req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${targetPort}`);
    if (url.pathname === "/") {
      stats.html++;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`<!doctype html><html><head><title>Target Page</title>` +
        `<script src="http://127.0.0.1:${targetPort}/app.js"></script></head>` +
        `<body><h1 id="hello">Hello from target</h1>` +
        `<a href="http://127.0.0.1:${targetPort}/next">next</a></body></html>`);
      return;
    }
    if (url.pathname === "/app.js") {
      stats.appjs++;
      res.setHeader("Content-Type", "text/javascript");
      res.setHeader("Cache-Control", "public, max-age=3600");
      res.end(`window.__targetPort = ${targetPort}; window.__fromTarget = true; window.__absInJs = "http://127.0.0.1:${targetPort}/next";`);
      return;
    }
    if (url.pathname === "/plain.js") {
      stats.plain++;
      res.setHeader("Content-Type", "text/javascript");
      res.end(`window.__plainLoaded = true;`);
      return;
    }
    if (url.pathname === "/nostore.js") {
      stats.nostore++;
      res.setHeader("Content-Type", "text/javascript");
      res.setHeader("Cache-Control", "no-store");
      res.end(`window.__noStoreLoaded = true;`);
      return;
    }
    if (url.pathname === "/next") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end("<html><head><title>Next Page</title></head><body>next page</body></html>");
      return;
    }
    if (url.pathname === "/redirect") {
      res.statusCode = 302;
      res.setHeader("Location", `http://127.0.0.1:${targetPort}/next`);
      res.end();
      return;
    }
    if (url.pathname === "/flaky.txt") {
      stats.flaky++;
      if (req.headers.range) stats.flakyRange = req.headers.range;
      const start = Number(/^bytes=(\d+)-$/.exec(req.headers.range || "")?.[1] ?? 0);
      if (stats.flaky === 1 && !req.headers.range) {
        res.writeHead(200, {
          "Content-Type": "text/plain",
          "Content-Length": flakyBody.length,
          "Accept-Ranges": "bytes",
        });
        res.flushHeaders();
        res.write(flakyBody.subarray(0, 6000));
        setTimeout(() => res.destroy(), 100);
        return;
      }
      const slice = flakyBody.subarray(start);
      const headers = {
        "Content-Type": "text/plain",
        "Content-Length": slice.length,
        "Accept-Ranges": "bytes",
      };
      if (req.headers.range) {
        res.writeHead(206, {
          ...headers,
          "Content-Range": `bytes ${start}-${flakyBody.length - 1}/${flakyBody.length}`,
        });
      } else {
        res.writeHead(200, headers);
      }
      res.end(slice);
      return;
    }
    if (url.pathname === "/set-cookie") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Set-Cookie", [
        "sid=abc123; Path=/; Max-Age=3600; HttpOnly",
        "theme=dark; Path=/; Max-Age=3600",
        "scoped=api; Path=/api; Max-Age=3600",
        "other=no; Path=/other; Max-Age=3600",
        "order=root; Path=/; Max-Age=3600",
        "order=deep; Path=/api/echo; Max-Age=3600",
        "sec=yes; Path=/; Max-Age=3600; Secure",
        "dropped=1; Path=/; Domain=example.com; Max-Age=3600",
        "dead=1; Path=/; Max-Age=0",
      ]);
      res.end("<!doctype html><html><head><title>Cookies</title></head><body>set</body></html>");
      return;
    }
    if (url.pathname === "/nested/set-cookie") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Set-Cookie", "def=1; Max-Age=3600");
      res.end("ok");
      return;
    }
    if (url.pathname === "/api/echo" || url.pathname === "/nested/echo" || url.pathname === "/echo") {
      stats.echo++;
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ method: req.method, path: url.pathname, body, cookie: req.headers.cookie || "" }));
      });
      return;
    }
    res.statusCode = 404;
    res.end("not found");
  });
  await new Promise((resolve, reject) => {
    target.listen(targetPort, "127.0.0.1", resolve);
    target.on("error", reject);
  });
  cleanupFns.push(() => target.close());

  // Minimal WebSocket echo/cookie server on the target.
  target.on("upgrade", (req, socket) => {
    const url = new URL(req.url, `http://127.0.0.1:${targetPort}`);
    const key = req.headers["sec-websocket-key"];
    if (!url.pathname.startsWith("/ws/") || !key) {
      socket.destroy();
      return;
    }
    const requestedProto = String(req.headers["sec-websocket-protocol"] || "")
      .split(",")[0].trim();
    const accept = url.pathname === "/ws/bad-accept" ? "bogus-accept" : wsAccept(key);
    let response = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n`;
    if (requestedProto) response += `Sec-WebSocket-Protocol: ${requestedProto}\r\n`;
    response += "\r\n";
    socket.write(response);
    const sendFrame = (opcode, payload, fin = true) => {
      if (!socket.destroyed) socket.write(wsFrame(opcode, payload, fin));
    };
    let serverClosed = false;
    if (url.pathname === "/ws/cookie") {
      sendFrame(1, Buffer.from(JSON.stringify({ cookie: req.headers.cookie || "" })));
    }
    if (url.pathname === "/ws/push") {
      sendFrame(1, Buffer.from("first"));
      sendFrame(1, Buffer.from("frag-"), false);
      sendFrame(0, Buffer.from("ment"));
      sendFrame(9, Buffer.from("pp"));
    }
    if (url.pathname === "/ws/close") {
      const payload = Buffer.alloc(2 + Buffer.byteLength("server-bye"));
      payload.writeUInt16BE(4001, 0);
      payload.write("server-bye", 2);
      serverClosed = true;
      sendFrame(8, payload);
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
        let payload = Buffer.from(buf.subarray(off, off + len));
        if (masked) {
          const mask = buf.subarray(maskOff, maskOff + 4);
          for (let i = 0; i < len; i++) payload[i] ^= mask[i & 3];
        }
        buf = buf.subarray(off + len);
        if (opcode === 8) {
          if (!serverClosed) sendFrame(8, payload);
          socket.end();
          return;
        }
        if (opcode === 9) {
          sendFrame(10, payload);
          continue;
        }
        if (opcode === 10) {
          if (url.pathname === "/ws/push") {
            sendFrame(1, Buffer.from(JSON.stringify({ pong: payload.toString() })));
          }
          continue;
        }
        if ((opcode === 1 || opcode === 2) && url.pathname === "/ws/echo") {
          sendFrame(opcode, payload);
        }
      }
    });
    socket.on("error", () => {});
  });

  // Real tailcat server forwarding to the target HTTP server.
  const mapURL = `http://127.0.0.1:${derpPorts.httpPort}/server-map.json`;
  const clientMapURL = `http://127.0.0.1:${derpPorts.httpPort}/client-map.json`;
  const tailcat = spawnCmd(findTailcat(), [
    "serve", "--key=new", "--full-address", `--derpmap-url=${mapURL}`, String(targetPort),
  ]);
  cleanupFns.push(() => killChild(tailcat));
  let tailcatErr = "";
  tailcat.stderr.on("data", (d) => { tailcatErr += d; });
  const tailcatAddr = await waitFor(() => {
    const m = /address: (tc\S+)/.exec(tailcatErr);
    return m ? m[1] : null;
  }, 8000, "tailcat serve address").catch((err) => fail(err.message));
  const tailcat2 = spawnCmd(findTailcat(), [
    "serve", "--key=new", "--full-address", `--derpmap-url=${mapURL}`, String(targetPort),
  ]);
  cleanupFns.push(() => killChild(tailcat2));
  let tailcat2Err = "";
  tailcat2.stderr.on("data", (d) => { tailcat2Err += d; });
  const tailcat2Addr = await waitFor(() => {
    const m = /address: (tc\S+)/.exec(tailcat2Err);
    return m ? m[1] : null;
  }, 8000, "second tailcat serve address").catch((err) => fail(err.message));
  ok(`tailcat servers ready (${tailcatAddr.slice(0, 18)}… and ${tailcat2Addr.slice(0, 18)}…)`);

  // App server.
  const appPort = await freePort();
  const app = spawnCmd(process.execPath, ["scripts/serve.mjs", "--port", String(appPort)]);
  cleanupFns.push(() => killChild(app));
  await waitFor(async () => {
    try {
      const r = await fetch(`http://127.0.0.1:${appPort}/llms.txt`);
      return r.ok;
    } catch { return false; }
  }, 5000, "app server").catch((err) => fail(err.message));
  ok(`app server at http://127.0.0.1:${appPort}`);

  // Headless Chrome via CDP.
  const chromePath = findChrome();
  if (!chromePath) fail("Chrome/Edge not found");
  const dbgPort = await freePort();
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-e2e-chrome-"));
  cleanupFns.push(() => {
    try { fs.rmSync(userDir, { recursive: true, force: true }); } catch {}
  });
  const chrome = spawn(chromePath, [
    `--remote-debugging-port=${dbgPort}`,
    `--user-data-dir=${userDir}`,
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--ignore-certificate-errors",
    "--allow-insecure-localhost",
    "about:blank",
  ], { stdio: "ignore" });
  cleanupFns.push(() => killChild(chrome));

  const page = await waitFor(async () => {
    try {
      const r = await fetch(`http://127.0.0.1:${dbgPort}/json/list`);
      const list = await r.json();
      return list.find((p) => p.type === "page" && p.webSocketDebuggerUrl);
    } catch { return null; }
  }, 5000, "Chrome CDP").catch((err) => fail(err.message));

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error("CDP websocket failed"));
  });
  cleanupFns.push(() => { try { ws.close(); } catch {} });
  let msgId = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++msgId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  await send("Page.enable");
  await send("Runtime.enable");
  async function evalJS(expression) {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) {
      throw new Error("eval failed: " + (r.exceptionDetails.exception?.description || JSON.stringify(r.exceptionDetails)));
    }
    return r.result.value;
  }
  function evalInFrame(body) {
    return evalJS(`(() => {
      const f = document.getElementById("browser-frame");
      const w = f && f.contentWindow;
      if (!w) return null;
      try {
        return w.eval("(function(){" + ${JSON.stringify(body)} + "}).call(window)");
      } catch (err) {
        return Promise.reject(err);
      }
    })()`);
  }

  // Load search page and submit the address (pings, then navigates to ?tc=).
  const searchURL = `http://127.0.0.1:${appPort}/?derp=${encodeURIComponent(clientMapURL)}`;
  await send("Page.navigate", { url: searchURL });
  await waitFor(() => evalJS("window.tcDemo && window.tcDemo.ready"), 5000, "page ready");
  await evalJS(`(() => {
    document.getElementById("tc-input").value = ${JSON.stringify(`${tailcatAddr}:${targetPort}`)};
    document.getElementById("ping-btn").click();
    return true;
  })()`);
  const pingResult = await waitFor(async () => {
    const st = await evalJS("window.tcDemo && window.tcDemo.pingState").catch(() => null);
    if (st === "error") {
      const err = await evalJS("window.tcDemo.pingError").catch(() => "");
      throw new Error("ping failed: " + err);
    }
    if (st !== "ok") return null;
    return evalJS("JSON.stringify(window.tcDemo.pingResult)");
  }, 8000, "ping result").catch((err) => fail(err.message));
  const pingObj = JSON.parse(pingResult);
  if (typeof pingObj.latencyMs !== "number") fail("ping latency missing");
  ok(`JS tailcat ping: ${Number(pingObj.latencyMs).toFixed(1)} ms`);

  await evalJS(`(() => {
    document.getElementById("search-form").requestSubmit();
    return true;
  })()`);

  // Wait for navigation to ?tc= and the iframe to finish loading.
  await waitFor(async () => {
    const st = await evalJS("window.tcDemo && window.tcDemo.browseState").catch(() => null);
    if (st === "error") {
      const err = await evalJS("window.tcDemo.browseError").catch(() => "");
      throw new Error("browse failed: " + err);
    }
    return st === "ok";
  }, 15000, "browse state ok").catch((err) => fail(err.message));
  await waitFor(() => evalInFrame("return window.__fromTarget === true;").catch(() => false), 8000, "target script execution")
    .catch((err) => fail(err.message));
  const info = JSON.parse(await evalJS(`(() => {
    const f = document.getElementById("browser-frame");
    const d = f.contentDocument;
    return JSON.stringify({
      title: d.title,
      h1: d.querySelector("#hello")?.textContent,
      scriptSrc: d.querySelector("script[src]")?.getAttribute("src"),
      linkHref: d.querySelector("a")?.href,
      targetPort: f.contentWindow.__targetPort,
      absInJs: f.contentWindow.__absInJs,
      outerTitle: document.title,
      targetOriginInAttrs: [...d.querySelectorAll("[src],[href],[action]")].some((el) =>
        ["src", "href", "action"].some((a) => (el.getAttribute(a) || "").includes(${JSON.stringify(`http://127.0.0.1:${targetPort}`)}))),
    });
  })()`));
  if (info.title !== "Target Page") fail(`iframe title: ${info.title}`);
  if (info.outerTitle !== "Target Page") fail(`outer title not synced: ${info.outerTitle}`);
  if (info.h1 !== "Hello from target") fail(`iframe h1: ${info.h1}`);
  if (info.targetPort !== targetPort) fail(`target script did not run: ${info.targetPort}`);
  if (!info.absInJs || !info.absInJs.startsWith(info.scriptSrc.slice(0, info.scriptSrc.indexOf("/app.js")))) fail(`target origin not rewritten in JS: ${info.absInJs}`);
  if (info.targetOriginInAttrs) fail("target origin not rewritten in HTML attributes");
  if (!info.scriptSrc.startsWith(searchURL.slice(0, searchURL.indexOf("/?derp=")))) fail(`script src not rewritten: ${info.scriptSrc}`);
  ok("iframe loaded through tunnel; target-origin URLs rewritten to app origin");

  // Static cache hits and headers.
  const before = { ...stats };
  const cache1 = await evalInFrame(`return fetch("/app.js").then(async r => r.headers.get("x-tailcat-cache") + ":" + r.status);`);
  if (cache1 !== "HIT:200") fail(`second /app.js fetch not cached: ${cache1}`);
  if (stats.appjs !== before.appjs) fail("cached /app.js still hit target");
  ok("cached static script served with X-Tailcat-Cache HIT");

  const plain1 = await evalInFrame(`return fetch("/plain.js").then(r => r.headers.get("x-tailcat-cache") + ":" + r.headers.get("cache-control"));`);
  if (!plain1.startsWith("MISS:") || !/max-age=3600/.test(plain1)) fail(`default cache header missing: ${plain1}`);
  const statsAfterPlain1 = stats.plain;
  const plain2 = await evalInFrame(`return fetch("/plain.js").then(r => r.headers.get("x-tailcat-cache"));`);
  if (plain2 !== "HIT") fail(`no-header static not cached: ${plain2}`);
  if (stats.plain !== statsAfterPlain1) fail("cached /plain.js still hit target");
  ok("static without cache headers gets default cache header and is cached");

  const ns1 = await evalInFrame(`return fetch("/nostore.js").then(r => r.headers.get("x-tailcat-cache"));`);
  await evalInFrame(`return fetch("/nostore.js").then(r => r.status);`);
  if (ns1 === "HIT") fail("no-store resource was cached");
  const ns2 = await evalInFrame(`return fetch("/nostore.js", {cache:"no-store"}).then(r => r.status);`);
  if (ns2 !== 200) fail("no-store resource failed");
  ok("no-store static resource bypasses cache");

  // Redirect Location rewriting.
  const redirectRes = await evalInFrame(`return fetch("/redirect").then(async r => JSON.stringify({url: r.url, text: await r.text()}));`);
  const redir = JSON.parse(redirectRes);
  if (!redir.url.endsWith("/next")) fail(`redirect not rewritten/followed: ${redir.url}`);
  if (!redir.text.includes("next page")) fail("redirect target body missing");
  ok("absolute target-origin redirect rewritten and followed through the SW");

  // Tunnel drop mid-response: SW retries with a Range request and resumes.
  const flakyText = await evalInFrame(`return fetch("/flaky.txt").then(r => r.text());`);
  if (flakyText !== flakyBody.toString()) fail(`flaky range resume mismatch (len ${flakyText?.length})`);
  if (stats.flaky !== 2) fail(`flaky request attempts: ${stats.flaky}`);
  if (!/^bytes=\d+-$/.test(stats.flakyRange || "")) fail(`range resume header: ${stats.flakyRange}`);
  ok(`tunnel drop mid-response retried with Range resume (${stats.flakyRange})`);

  // Runtime shim: absolute target-origin fetch and POST body.
  const absRes = await evalInFrame(`return fetch(${JSON.stringify(`http://127.0.0.1:${targetPort}/api/echo`)}, {method:"POST", body:"hello-abs"}).then(r => r.text());`);
  if (!absRes.includes('"body":"hello-abs"')) fail(`shim absolute fetch failed: ${absRes}`);
  ok("shim rewrites absolute target-origin fetch and preserves POST body");

  // Cookie jar: browser rules for Set-Cookie / Cookie headers per target.
  await evalInFrame(`return fetch("/set-cookie").then(r => r.status);`);
  const cookieHeader = JSON.parse(await evalInFrame(`return fetch("/api/echo").then(r => r.text());`)).cookie;
  const sent = cookieHeader.split("; ");
  for (const pair of ["sid=abc123", "theme=dark", "scoped=api", "sec=yes"]) {
    if (!sent.includes(pair)) fail(`cookie header missing ${pair}: ${cookieHeader}`);
  }
  for (const pair of ["other=no", "dropped=1", "dead=1", "def=1"]) {
    if (cookieHeader.includes(pair)) fail(`cookie header unexpectedly has ${pair}: ${cookieHeader}`);
  }
  if (cookieHeader.indexOf("order=deep") < 0 ||
    cookieHeader.indexOf("order=deep") > cookieHeader.indexOf("order=root")) {
    fail(`cookie path ordering wrong: ${cookieHeader}`);
  }
  await evalInFrame(`return fetch("/nested/set-cookie").then(r => r.status);`);
  const nestedEcho = JSON.parse(await evalInFrame(`return fetch("/nested/echo").then(r => r.text());`));
  if (!nestedEcho.cookie.includes("def=1")) fail(`default path cookie not sent under /nested: ${nestedEcho.cookie}`);
  const apiEcho = JSON.parse(await evalInFrame(`return fetch("/api/echo").then(r => r.text());`));
  if (apiEcho.cookie.includes("def=1")) fail(`default path cookie leaked to /api: ${apiEcho.cookie}`);
  ok("Set-Cookie stored per browser rules and sent with Cookie header");

  // Storage and cache keys use the parsed address (server public key:port), not the raw tc address.
  const cookieKeys = JSON.parse(await evalJS(`JSON.stringify(Object.keys(localStorage).filter(k => k.startsWith("tailcat-cookies:")))`));
  if (cookieKeys.length !== 1 || !cookieKeys[0].endsWith(`:${targetPort}`) ||
    cookieKeys[0].length > 80 || cookieKeys[0].includes(tailcatAddr)) {
    fail(`cookie storage key not compact: ${JSON.stringify(cookieKeys)}`);
  }
  const cacheURLs = JSON.parse(await evalInFrame(`return caches.open("tailcat-static-v1").then(c => c.keys()).then(rs => JSON.stringify(rs.map(r => r.url)))`));
  if (!cacheURLs.length || cacheURLs.some((u) => u.includes(tailcatAddr))) {
    fail(`static cache keys not compact: ${JSON.stringify(cacheURLs)}`);
  }
  ok(`target keys parsed from tc address (${cookieKeys[0].slice(0, 32)}…, ${cookieKeys[0].length} chars)`);

  // document.cookie operates on the target jar (hidden HttpOnly, deletion works).
  const docCookie = await evalInFrame(`document.cookie = "js=1; Path=/"; return document.cookie;`);
  if (docCookie.includes("sid=abc123")) fail(`HttpOnly cookie visible in document.cookie: ${docCookie}`);
  if (!docCookie.includes("theme=dark") || !docCookie.includes("js=1")) fail(`document.cookie missing entries: ${docCookie}`);
  const jsEcho = JSON.parse(await evalInFrame(`return fetch("/api/echo").then(r => r.text());`));
  if (!jsEcho.cookie.includes("js=1")) fail(`document.cookie value not sent to target: ${jsEcho.cookie}`);
  const docDeleted = await evalInFrame(`document.cookie = "js=1; Path=/; Max-Age=0"; return document.cookie;`);
  if (docDeleted.includes("js=1")) fail(`document.cookie deletion failed: ${docDeleted}`);
  ok("document.cookie reads/writes the per-target jar and honors HttpOnly");

  // WebSocket: shim tunnels ws:// through the tailcat TCP connection.
  const wsResult = JSON.parse(await evalInFrame(`
    return new Promise((resolve, reject) => {
      const ws = new WebSocket("ws://127.0.0.1:${targetPort}/ws/echo", "chat");
      const out = {};
      ws.binaryType = "arraybuffer";
      let got = 0;
      const timer = setTimeout(() => reject(new Error("ws timeout " + JSON.stringify(out))), 8000);
      ws.onopen = () => {
        out.protocol = ws.protocol;
        out.readyState = ws.readyState;
        ws.send("hello-ws");
        ws.send(new Uint8Array([1, 2, 3]));
      };
      ws.onmessage = (ev) => {
        if (typeof ev.data === "string") out.text = ev.data;
        else out.bytes = Array.from(new Uint8Array(ev.data));
        if (++got === 2) ws.close(1000, "bye");
      };
      ws.onclose = (ev) => {
        clearTimeout(timer);
        out.close = { code: ev.code, reason: ev.reason };
        resolve(JSON.stringify(out));
      };
      ws.onerror = () => { out.error = true; };
    });
  `));
  if (wsResult.error) fail("ws error event");
  if (wsResult.protocol !== "chat") fail(`ws protocol: ${wsResult.protocol}`);
  if (wsResult.text !== "hello-ws") fail(`ws text echo: ${wsResult.text}`);
  if (JSON.stringify(wsResult.bytes) !== "[1,2,3]") fail(`ws binary echo: ${JSON.stringify(wsResult.bytes)}`);
  if (wsResult.close?.code !== 1000 || wsResult.close?.reason !== "bye") {
    fail(`ws close: ${JSON.stringify(wsResult.close)}`);
  }
  const wsCookie = JSON.parse(await evalInFrame(`
    return new Promise((resolve, reject) => {
      const ws = new WebSocket("ws://" + location.host + "/ws/cookie");
      const timer = setTimeout(() => reject(new Error("ws cookie timeout")), 8000);
      ws.onmessage = (ev) => { const msg = JSON.parse(ev.data); ws.close(1000, "done"); resolve(JSON.stringify(msg)); };
      ws.onclose = () => {};
      ws.onerror = () => reject(new Error("ws cookie error"));
      setTimeout(() => reject(new Error("ws cookie no message")), 5000);
    });
  `));
  if (!/sid=abc123/.test(wsCookie.cookie)) fail(`ws handshake cookie header: ${wsCookie.cookie}`);
  ok("WebSocket over tunnel echoes text/binary, selects protocol, closes cleanly and sends target cookies");

  // Default binaryType blob, server-initiated messages, fragmentation, ping/pong and server close.
  const wsBlob = JSON.parse(await evalInFrame(`
    return new Promise((resolve, reject) => {
      const ws = new WebSocket("ws://127.0.0.1:${targetPort}/ws/echo");
      const timer = setTimeout(() => reject(new Error("ws blob timeout")), 8000);
      ws.onopen = () => ws.send(new Uint8Array([9, 8, 7]));
      ws.onmessage = (ev) => {
        const isBlob = typeof Blob !== "undefined" && ev.data instanceof Blob;
        const binaryType = ws.binaryType;
        const read = isBlob ? ev.data.arrayBuffer() : Promise.resolve(ev.data);
        read.then((raw) => {
          clearTimeout(timer);
          ws.close(1000, "blob");
          resolve(JSON.stringify({ isBlob, binaryType, bytes: [...new Uint8Array(raw)] }));
        });
      };
      ws.onerror = () => reject(new Error("ws blob error"));
    });
  `));
  if (!wsBlob.isBlob || wsBlob.binaryType !== "blob") fail(`ws default binaryType blob: ${JSON.stringify(wsBlob)}`);
  if (JSON.stringify(wsBlob.bytes) !== "[9,8,7]") fail(`ws blob bytes: ${JSON.stringify(wsBlob.bytes)}`);
  const wsPush = JSON.parse(await evalInFrame(`
    return new Promise((resolve, reject) => {
      const ws = new WebSocket("ws://127.0.0.1:${targetPort}/ws/push");
      const out = { messages: [] };
      const timer = setTimeout(() => reject(new Error("ws push timeout " + JSON.stringify(out))), 8000);
      ws.onmessage = (ev) => {
        out.messages.push(ev.data);
        if (out.messages.length === 3) ws.close(1000, "push-done");
      };
      ws.onclose = (ev) => {
        clearTimeout(timer);
        out.close = { code: ev.code, reason: ev.reason };
        resolve(JSON.stringify(out));
      };
      ws.onerror = () => reject(new Error("ws push error " + JSON.stringify(out)));
    });
  `));
  if (JSON.stringify(wsPush.messages) !== JSON.stringify(["first", "frag-ment", '{"pong":"pp"}'])) {
    fail(`ws server push/fragments/pong: ${JSON.stringify(wsPush.messages)}`);
  }
  if (wsPush.close?.code !== 1000 || wsPush.close?.reason !== "push-done") {
    fail(`ws push close: ${JSON.stringify(wsPush.close)}`);
  }
  const wsServerClose = JSON.parse(await evalInFrame(`
    return new Promise((resolve, reject) => {
      const ws = new WebSocket("ws://127.0.0.1:${targetPort}/ws/close");
      const timer = setTimeout(() => reject(new Error("ws server close timeout")), 8000);
      ws.onerror = () => {};
      ws.onclose = (ev) => {
        clearTimeout(timer);
        resolve(JSON.stringify({ code: ev.code, reason: ev.reason, wasClean: ev.wasClean }));
      };
    });
  `));
  if (wsServerClose.code !== 4001 || wsServerClose.reason !== "server-bye" || !wsServerClose.wasClean) {
    fail(`ws server-initiated close: ${JSON.stringify(wsServerClose)}`);
  }
  ok("WebSocket handles Blob binaryType, server push, fragmented frames, ping/pong and server-initiated close");

  const wsBadAccept = JSON.parse(await evalInFrame(`
    return new Promise((resolve, reject) => {
      const ws = new WebSocket("ws://127.0.0.1:${targetPort}/ws/bad-accept");
      const out = { error: false };
      const timer = setTimeout(() => reject(new Error("ws bad-accept timeout")), 8000);
      ws.onerror = () => { out.error = true; };
      ws.onclose = (ev) => {
        clearTimeout(timer);
        out.close = { code: ev.code, wasClean: ev.wasClean };
        resolve(JSON.stringify(out));
      };
    });
  `));
  if (!wsBadAccept.error || wsBadAccept.close?.code !== 1006 || wsBadAccept.close?.wasClean) {
    fail(`ws bad accept handshake: ${JSON.stringify(wsBadAccept)}`);
  }
  ok("WebSocket rejects a mismatched Sec-WebSocket-Accept with error and close 1006");

  // A different target gets its own jar; app-origin browser cookies are never forwarded.
  await evalJS(`document.cookie = "app=leak; Path=/"`);
  const target2URL = `http://127.0.0.1:${appPort}/?tc=${encodeURIComponent(`${tailcat2Addr}:${targetPort}`)}` +
    `&derp=${encodeURIComponent(clientMapURL)}`;
  await send("Page.navigate", { url: target2URL });
  await waitFor(async () => {
    const st = await evalJS("window.tcDemo && window.tcDemo.browseState").catch(() => null);
    if (st === "error") throw new Error("browse failed: " + await evalJS("window.tcDemo.browseError").catch(() => ""));
    return st === "ok";
  }, 15000, "second target browse").catch((err) => fail(err.message));
  const target2Echo = JSON.parse(await evalInFrame(`return fetch("/api/echo").then(r => r.text());`));
  if (target2Echo.cookie !== "") fail(`second target inherited cookies: ${target2Echo.cookie}`);
  ok("second target has an isolated cookie jar and app-origin cookies are not forwarded");

  const errors = await waitFor(async () => {
    const v = await evalJS("JSON.stringify(window.tcDemo.errors)").catch(() => "[]");
    const arr = JSON.parse(v);
    return arr.length ? arr : [];
  }, 300, "collecting errors").catch(() => []);
  if (errors.length) fail(`page errors: ${JSON.stringify(errors)}`);

  ok("e2e passed");
  cleanup();
  process.exit(0);
} catch (err) {
  fail(err?.stack || String(err));
}
