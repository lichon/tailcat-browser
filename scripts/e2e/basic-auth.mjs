#!/usr/bin/env node
// E2E: Basic auth credentials are never cached under the app origin and are
// attached only to tunneled requests for the matching per-target credential.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startLocalDerp } from "../localderp.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const dist = path.join(root, "dist");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = [];
const cleanups = [];
let failed = false;

function check(name, cond, detail = "") {
  checks.push({ name, ok: !!cond, detail });
  console.log(`${cond ? "ok" : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
  if (!cond) failed = true;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = http.createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

function waitFor(read, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  return (async () => {
    while (Date.now() < deadline) {
      const v = await read();
      if (v) return v;
      await sleep(40);
    }
    throw new Error(`timed out waiting for ${what}`);
  })();
}

function cleanup() {
  for (const fn of cleanups.reverse()) {
    try { fn(); } catch {}
  }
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

function findTailcat() {
  const dirs = (process.env.PATH || "").split(path.delimiter);
  const exts = process.platform === "win32"
    ? (process.env.PATHEXT || ".EXE;.CMD;.BAT").split(";")
    : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, "tailcat" + ext);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return "tailcat";
}

function spawnCmd(cmd, argv, env) {
  const needShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(cmd);
  return spawn(cmd, argv, {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
    shell: needShell,
    env: env ? { ...process.env, ...env } : process.env,
  });
}

function findChrome() {
  const candidates = process.platform === "win32"
    ? [
      "C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
      "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    ]
    : process.platform === "darwin"
      ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
      : ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) throw new Error("Chrome/Edge not found");
  return found;
}

function startTarget(port, requireAuth, log) {
  const expected = "Basic " + Buffer.from("user:pass").toString("base64");
  const server = http.createServer((req, res) => {
    log.push({ path: req.url, authorization: req.headers.authorization || "" });
    const auth = req.headers.authorization || "";
    if (requireAuth && auth !== expected) {
      res.writeHead(401, {
        "Content-Type": "text/plain",
        "WWW-Authenticate": 'Basic realm="tailcat-test"',
        "Cache-Control": "no-store",
      });
      res.end("auth required");
      return;
    }
    if (req.url === "/") {
      res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
      res.end("<!doctype html><title>protected</title><h1>secret page</h1>");
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not found");
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

async function main() {
  const build = spawnSync(process.execPath, ["scripts/build.mjs"], { cwd: root, stdio: "inherit" });
  if (build.status !== 0) throw new Error("build failed");

  const derp = await startLocalDerp();
  cleanups.push(() => derp.close());

  const [target1Port, target2Port, appPort] = await Promise.all([freePort(), freePort(), freePort()]);
  const target1Log = [];
  const target2Log = [];
  const appLog = [];
  const target1 = await startTarget(target1Port, true, target1Log);
  const target2 = await startTarget(target2Port, true, target2Log);
  cleanups.push(() => target1.close());
  cleanups.push(() => target2.close());

  // Minimal static app server that records Authorization headers reaching it.
  const STATIC = {
    "/": ["index.html", "text/html; charset=utf-8"],
    "/index.html": ["index.html", "text/html; charset=utf-8"],
    "/app.js": ["app.js", "text/javascript; charset=utf-8"],
    "/style.css": ["style.css", "text/css; charset=utf-8"],
    "/sw.js": ["sw.js", "text/javascript; charset=utf-8"],
    "/llms.txt": ["llms.txt", "text/plain; charset=utf-8"],
  };
  const appServer = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    appLog.push({ path: url.pathname, authorization: req.headers.authorization || "" });
    const entry = STATIC[url.pathname];
    if (!entry) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found");
      return;
    }
    res.writeHead(200, { "Content-Type": entry[1], "Cache-Control": "no-store" });
    if (req.method === "HEAD") res.end();
    else fs.createReadStream(path.join(dist, entry[0])).pipe(res);
  });
  await new Promise((resolve, reject) => {
    appServer.once("error", reject);
    appServer.listen(appPort, "127.0.0.1", resolve);
  });
  cleanups.push(() => appServer.close());

  const tailcat = spawnCmd(findTailcat(), [
    "serve", "--key=new", `--derpmap-url=${derp.serverMapURL}`, `${target1Port},${target2Port}`,
  ], { TS_DEBUG_USE_DERP_HTTP: "1" });
  cleanups.push(() => killChild(tailcat));
  let tailcatErr = "";
  tailcat.stderr.on("data", (d) => { tailcatErr += d; });
  const addr = await waitFor(() => (/address: (tc\S+)/.exec(tailcatErr) || [])[1], 8000, "tailcat serve address");

  const dbgPort = await freePort();
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-auth-e2e-"));
  const chrome = spawn(findChrome(), [
    `--remote-debugging-port=${dbgPort}`,
    `--user-data-dir=${userDir}`,
    "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    "--ignore-certificate-errors", "--allow-insecure-localhost",
    "about:blank",
  ], { stdio: "ignore" });
  cleanups.push(() => {
    killChild(chrome);
    fs.rmSync(userDir, { recursive: true, force: true });
  });

  let page;
  await waitFor(async () => {
    try {
      const list = await (await fetch(`http://127.0.0.1:${dbgPort}/json/list`)).json();
      page = list.find((p) => p.type === "page" && p.webSocketDebuggerUrl);
      return page;
    } catch {
      return null;
    }
  }, 5000, "chrome devtools");

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
    }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const i = ++id;
    pending.set(i, { resolve, reject });
    ws.send(JSON.stringify({ id: i, method, params }));
  });
  await send("Page.enable");
  await send("Runtime.enable");
  const evalJS = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) {
      throw new Error("eval error: " + (r.exceptionDetails.exception?.description || JSON.stringify(r.exceptionDetails)));
    }
    return r.result.value;
  };

  const appBase = `http://127.0.0.1:${appPort}`;
  const url1 = `${appBase}/?tc=${encodeURIComponent(`${addr}:${target1Port}`)}` +
    `&derp=${encodeURIComponent(derp.clientMapURL)}`;
  await send("Page.navigate", { url: url1 });

  await waitFor(() => evalJS(`!!document.getElementById("auth-dialog")?.open`), 8000, "auth dialog");
  check("401 shows the per-target auth dialog", true, `target ${target1Port}`);
  const dialogTarget = await evalJS(`document.getElementById("auth-target").textContent`);
  check("dialog names the target address", dialogTarget === `127.0.0.1:${target1Port}`, dialogTarget);

  const wwwAuth = await evalJS(`(async () => {
    const res = await document.getElementById("browser-frame").contentWindow.fetch("/");
    return { status: res.status, www: res.headers.get("www-authenticate") };
  })()`);
  check("WWW-Authenticate is stripped from proxied responses", wwwAuth.status === 401 && wwwAuth.www === null,
    `status ${wwwAuth.status}, header ${JSON.stringify(wwwAuth.www)}`);

  const challengeReq = target1Log.find((r) => r.path === "/");
  check("unauthenticated target request carries no Authorization", challengeReq && !challengeReq.authorization);

  await evalJS(`(() => {
    document.getElementById("auth-username").value = "user";
    document.getElementById("auth-password").value = "pass";
    document.getElementById("auth-form").requestSubmit();
  })()`);
  const body1 = await waitFor(async () => {
    const text = await evalJS(`document.getElementById("browser-frame").contentDocument?.body?.innerText || ""`);
    return text.includes("secret page") ? text : null;
  }, 8000, "authenticated target page");
  check("submitting credentials loads the protected page", body1.includes("secret page"));
  check("auth dialog closed after submit", !(await evalJS(`document.getElementById("auth-dialog").open`)));

  const stored = JSON.parse(await evalJS(`JSON.stringify(Object.entries(localStorage))`));
  const authKeys = stored.filter(([k]) => k.startsWith("tailcat-auth:"));
  check("credentials are stored under a per-target key", authKeys.length === 1 && authKeys[0][0].endsWith(`:${target1Port}`),
    authKeys[0]?.[0]);
  check("no app-origin cookies were set", (await evalJS(`document.cookie`)) === "");

  const authedReq = target1Log.filter((r) => r.path === "/").at(-1);
  check("tunneled request carries the per-target Authorization header",
    authedReq?.authorization === "Basic " + Buffer.from("user:pass").toString("base64"));

  const appHasAuth = appLog.some((r) => r.authorization);
  check("app server never receives Authorization (page/app.js/sw.js)", !appHasAuth,
    appLog.map((r) => r.path).join(","));

  // Second target must not receive the first target's credentials.
  const url2 = `${appBase}/?tc=${encodeURIComponent(`${addr}:${target2Port}`)}` +
    `&derp=${encodeURIComponent(derp.clientMapURL)}`;
  await send("Page.navigate", { url: url2 });
  await waitFor(() => evalJS(`!!document.getElementById("auth-dialog")?.open`), 8000, "second target auth dialog");
  check("second target prompts instead of reusing credentials", true);
  const firstToTarget2 = target2Log.find((r) => r.path === "/");
  check("second target receives no Authorization header", firstToTarget2 && !firstToTarget2.authorization,
    JSON.stringify(firstToTarget2?.authorization || ""));

  const stored2 = JSON.parse(await evalJS(`JSON.stringify(Object.entries(localStorage).filter(([k]) => k.startsWith("tailcat-auth:")))`));
  check("credentials remain keyed to the first target only",
    stored2.length === 1 && stored2[0][0].endsWith(`:${target1Port}`), stored2.map(([k]) => k).join(","));

  check("app server still saw no Authorization header", !appLog.some((r) => r.authorization));
}

try {
  await main();
} catch (err) {
  failed = true;
  console.error("FAIL", err?.stack || err);
} finally {
  cleanup();
  console.log(`${checks.filter((c) => c.ok).length}/${checks.length} checks passed`);
  process.exit(failed ? 1 : 0);
}
