#!/usr/bin/env node
// End-to-end check: a local DERP relay, a real `tailcat serve`
// endpoint, the demo server, and headless Chrome over CDP. Pings once
// through /derp, then once through a derpmap.json node configured with
// Endpoint "/api/derp", proving the relay was reached at that path.
import { spawn, spawnSync } from "node:child_process";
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

function waitFor(read, timeoutMs, what) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = () => {
      let value;
      try { value = read(); } catch (err) { return reject(err); }
      if (value) return resolve(value);
      if (Date.now() > deadline) return reject(new Error(`timed out waiting for ${what}`));
      setTimeout(tick, 50);
    };
    tick();
  });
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
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  for (const name of ["google-chrome", "chromium", "chromium-browser", "chrome", "msedge"]) {
    const r = spawnSync(process.platform === "win32" ? "where" : "which", [name], { encoding: "utf8" });
    if (r.status === 0) return r.stdout.split(/\r?\n/)[0].trim();
  }
  return null;
}


function cborUint(n) {
  if (!Number.isInteger(n) || n < 0) throw new Error(`bad uint: ${n}`);
  if (n < 24) return [n];
  if (n < 256) return [0x18, n];
  throw new Error(`region id too large: ${n}`);
}

// A tailcat v0.2.0-era address: CBOR {"p": node public key, "i": region}
// with no separate disco key ("k") and no pre-shared key ("q").
function legacyAddress(serverPublic, regionID) {
  const hex = String(serverPublic).replace(/^nodekey:/, "");
  const keyBytes = Buffer.from(hex, "hex");
  if (keyBytes.length !== 32) throw new Error(`bad node public key: ${serverPublic}`);
  const bytes = Buffer.from([
    0xa2,
    0x61, 0x70, 0x58, 0x20, ...keyBytes,
    0x61, 0x69, ...cborUint(regionID),
  ]);
  return "tc" + bytes.toString("base64url");
}

const chromeBin = findChrome();
if (!chromeBin) fail("no Chrome/Chromium binary found (set CHROME_BIN)");

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "tailcat-browser-e2e-"));
cleanupFns.push(() => fs.rmSync(profile, { recursive: true, force: true }));

// --- Local DERP relay ---
const goEnv = { ...process.env, GOSUMDB: process.env.GOSUMDB === "off" ? "sum.golang.org" : process.env.GOSUMDB };
const localDerpBin = path.join(root, ".build", process.platform === "win32" ? "localderp.exe" : "localderp");
const build = spawnSync("go", ["build", "-o", localDerpBin, "./scripts/e2e/localderp"], {
  cwd: root,
  env: goEnv,
  encoding: "utf8",
});
if (build.status !== 0) fail(`building localderp: ${build.stderr}`);

const localDerp = spawn(localDerpBin, [], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
cleanupFns.push(() => localDerp.kill());
let ldOut = "";
localDerp.stdout.on("data", (d) => { ldOut += d; });
localDerp.stderr.on("data", () => {});
const { httpPort } = JSON.parse(await waitFor(
  () => (ldOut.includes("\n") ? ldOut : null),
  5000,
  "local DERP relay",
).catch((err) => fail(err.message)));
const mapBase = `http://127.0.0.1:${httpPort}`;

async function localStats() {
  const resp = await fetch(`${mapBase}/stats`);
  return resp.json();
}

// --- Demo server ---
let srvOut = "";
const srv = spawn(process.execPath, [path.join(root, "scripts/serve.mjs"), "--port", "0"], {
  cwd: root,
  stdio: ["ignore", "pipe", "pipe"],
});
cleanupFns.push(() => srv.kill());
srv.stdout.on("data", (d) => { srvOut += d; });
srv.stderr.on("data", (d) => process.stderr.write(d));
const baseURL = await waitFor(
  () => srvOut.match(/listening (http:\/\/\S+)/)?.[1],
  5000,
  "demo server",
).catch((err) => fail(err.message));
const demoPort = Number(new URL(baseURL).port);
ok(`demo server at ${baseURL}`);
const llms = await fetch(`${baseURL}/llms.txt`);
if (!llms.ok) fail(`/llms.txt returned ${llms.status}`);
const llmsText = await llms.text();
if (!llmsText.startsWith("# tailcat-browser")) fail(`/llms.txt unexpected: ${llmsText.slice(0, 40)}`);
ok("/llms.txt served at root");
const appSource = await fetch(`${baseURL}/app.js`).then((r) => r.text());
if (!/const WASM_VERSION = "[0-9a-f]{12}"/.test(appSource) || !appSource.includes("?v=${WASM_VERSION}")) {
  fail("app.js missing versioned main.wasm URL");
}
const wasmHead = await fetch(`${baseURL}/main.wasm`, { method: "HEAD" });
if (!wasmHead.headers.get("cache-control")?.includes("immutable")) {
  fail(`main.wasm cache header unexpected: ${wasmHead.headers.get("cache-control")}`);
}
ok("main.wasm uses a versioned URL with immutable cache headers");

// --- Second tunneled target: an HTML app that denies framing and
// fetches root-relative URLs from inline script ---
const targetServer = http.createServer((req, res) => {
  if (req.url === "/") {
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "X-Frame-Options": "DENY",
      "X-Test-Header": "keep",
    });
    res.end(
      "<!doctype html><html><head><link rel=\"stylesheet\" href=\"/style.css\"></head>" +
      "<body><div id=\"out\">pending</div><div id=\"origin\">pending</div>" +
      "<script>fetch('/hello').then(r => r.text()).then(t => { " +
      "document.getElementById('out').textContent = t; });" +
      "fetch('/origin', { method: 'POST' }).then(r => r.text()).then(t => { " +
      "document.getElementById('origin').textContent = t; });</script></body></html>",
    );
    return;
  }
  if (req.url === "/origin") {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(req.headers.origin || "none");
    return;
  }
  if (req.url === "/hello") {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("tunneled-ok");
    return;
  }
  if (req.url === "/style.css") {
    res.writeHead(200, { "Content-Type": "text/css" });
    res.end("#out { color: rgb(1, 2, 3); }");
    return;
  }
  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("not found");
});
await new Promise((resolve) => targetServer.listen(0, "127.0.0.1", resolve));
const targetPort = targetServer.address().port;
cleanupFns.push(() => targetServer.close());

// --- Real tailcat endpoint fixed to the local relay's region 1,
// forwarding the demo server's port ---
const tailcatBin = process.env.TAILCAT_BIN || "tailcat";
const keyFile = path.join(profile, "e2e-key.private.json");
const genkey = spawnSync(tailcatBin, ["genkey", "--key=" + keyFile, "--region=1", "--force"], {
  cwd: root,
  encoding: "utf8",
});
if (genkey.status !== 0) fail(`tailcat genkey failed: ${genkey.stderr}`);

let tcErr = "";
const tc = spawn(tailcatBin, [
  "serve",
  "--key=" + keyFile,
  "--derpmap-url=" + mapBase + "/server-map.json",
  String(targetPort),
  String(demoPort),
], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
cleanupFns.push(() => tc.kill());
tc.stdout.on("data", () => {});
tc.stderr.on("data", (d) => { tcErr += d; });
tc.on("exit", (code) => {
  if (code !== null && code !== 0) {
    fail(`tailcat serve exited early (${code}): ${tcErr.trim()}`);
  }
});
const listenAddr = await waitFor(
  () => tcErr.match(/listening.*: (tc\S+)/)?.[1],
  10_000,
  "tailcat endpoint address",
).catch((err) => fail(`${err.message}\n${tcErr}`));
ok(`tailcat endpoint listening (${listenAddr.slice(0, 14)}…)`);

// --- Headless Chrome over CDP ---
const chrome = spawn(chromeBin, [
  "--headless=new",
  "--remote-debugging-port=0",
  `--user-data-dir=${profile}`,
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-gpu",
  "--disable-extensions",
  "--disable-background-networking",
  "--ignore-certificate-errors",
  "about:blank",
], { stdio: ["ignore", "ignore", "pipe"] });
cleanupFns.push(() => chrome.kill());
let chromeErr = "";
chrome.stderr.on("data", (d) => { chromeErr += d; });

const activePortFile = path.join(profile, "DevToolsActivePort");
const cdp = await waitFor(
  () => {
    if (!fs.existsSync(activePortFile)) return null;
    const [port, wsPath] = fs.readFileSync(activePortFile, "utf8").split(/\r?\n/).map((s) => s.trim());
    return port && wsPath ? { port, wsPath } : null;
  },
  10_000,
  "Chrome DevTools endpoint",
).catch((err) => fail(`${err.message}\n${chromeErr}`));

const ws = new WebSocket(`ws://127.0.0.1:${cdp.port}${cdp.wsPath}`);
await new Promise((resolve, reject) => {
  ws.addEventListener("open", resolve, { once: true });
  ws.addEventListener("error", () => reject(new Error("CDP websocket failed")), { once: true });
});
cleanupFns.push(() => ws.close());

let nextID = 0;
const pending = new Map();
ws.addEventListener("message", (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(msg.error.message));
    else resolve(msg.result);
  }
});

function send(method, params = {}, sessionId) {
  const id = ++nextID;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
}

const { targetId } = await send("Target.createTarget", { url: "about:blank" });
const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
await send("Runtime.enable", {}, sessionId);

async function evalJS(expression) {
  const r = await send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  }, sessionId);
  if (r.exceptionDetails) {
    throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  }
  return r.result.value;
}

function demoState() {
  return evalJS(`window.tcDemo ? JSON.stringify({
    ready: tcDemo.ready,
    state: tcDemo.state,
    tc: tcDemo.tc,
    addr: tcDemo.addr,
    port: tcDemo.port,
    targetURL: tcDemo.targetURL,
    browseState: tcDemo.browseState,
    browseURL: tcDemo.browseURL,
    browseError: tcDemo.browseError,
    pingState: tcDemo.pingState,
    pingResult: tcDemo.pingResult,
    pingError: tcDemo.pingError,
    errors: tcDemo.errors,
  }) : null`);
}

async function getDemo() {
  const raw = await demoState();
  return raw ? JSON.parse(raw) : null;
}

async function waitForDemo(pred, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const d = await getDemo();
      last = d;
      if (d && pred(d)) return d;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for ${what}${last ? ` (last: ${JSON.stringify(last)})` : ""}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- Scenario 1: search screen, settings icon, default DERP map ---
await send("Page.navigate", { url: `${baseURL}/` }, sessionId);
await waitForDemo((d) => d.ready && d.state === "search", 10_000, "demo ready on search screen");
const init = JSON.parse(await evalJS(`JSON.stringify({
  searchHidden: document.getElementById("search-screen").hidden,
  frameHidden: document.getElementById("browser-frame").hidden,
  popupHidden: document.getElementById("settings-popup").hidden,
  derp: document.getElementById("derp-url").value,
  settingsRect: document.getElementById("settings-btn").getBoundingClientRect().toJSON(),
  inputRect: document.getElementById("tc-input").getBoundingClientRect().toJSON(),
  w: innerWidth,
  h: innerHeight,
  errors: tcDemo.errors,
})`));
if (init.errors.length) fail(`page errors: ${init.errors.join("; ")}`);
if (init.searchHidden) fail("search screen not shown without tc param");
if (!init.frameHidden) fail("browser iframe visible without tc param");
if (!init.popupHidden) fail("settings popup visible by default");
if (init.derp !== "https://tailcat.dev/derpmap.json") fail(`default DERP map unexpected: ${init.derp}`);
if (init.settingsRect.left > 30 || init.settingsRect.top > 30) {
  fail(`settings icon not top-left: ${JSON.stringify(init.settingsRect)}`);
}
const inputCenterX = init.inputRect.left + init.inputRect.width / 2;
if (Math.abs(inputCenterX - init.w / 2) > 40) fail(`search input not centered: ${JSON.stringify(init.inputRect)}`);
ok("search screen: centered tc input, top-left settings icon, official default DERP map");

// --- Configure the local DERP map via the settings popup ---
await evalJS(`document.getElementById("settings-btn").click()`);
const popupOpen = JSON.parse(await evalJS(`JSON.stringify({
  hidden: document.getElementById("settings-popup").hidden,
  derp: document.getElementById("derp-url").value,
})`));
if (popupOpen.hidden) fail("settings popup did not open");
await evalJS(`(() => {
  const inp = document.getElementById("derp-url");
  inp.value = ${JSON.stringify(mapBase + "/default-map.json")};
  inp.dispatchEvent(new Event("change", { bubbles: true }));
  document.getElementById("settings-btn").click();
})()`);

// --- Search submit pings before redirecting; a failed ping stays on search ---
await evalJS(`(() => {
  document.getElementById("tc-input").value = "tcnotvalid";
  document.getElementById("search-form").requestSubmit();
})()`);
const failedPing = await waitForDemo(
  (d) => d.pingState === "error",
  10_000,
  "failed pre-browse ping",
);
if (!/addr/i.test(failedPing.pingError)) fail(`unexpected pre-browse ping error: ${failedPing.pingError}`);
const stayed = JSON.parse(await evalJS(`JSON.stringify({
  tcParam: new URL(location.href).searchParams.get("tc"),
  searchHidden: document.getElementById("search-screen").hidden,
  disabled: document.getElementById("browse-btn").disabled,
})`));
if (stayed.tcParam) fail(`redirected despite failed ping: ${stayed.tcParam}`);
if (stayed.searchHidden) fail("search screen hidden after failed ping");
if (stayed.disabled) fail("browse button still disabled after failed ping");
ok("search submit pings first and stays on search when the ping fails");

// --- Scenario 2: ?tc=<addr>:<port> via centered input browses full-window ---
const derpHitsBeforeBrowse = (await localStats()).derpHits;
const pagesBeforeSubmit = (await send("Target.getTargets")).targetInfos.filter((t) => t.type === "page").length;
await evalJS(`(() => {
  document.getElementById("tc-input").value = ${JSON.stringify(`${listenAddr}:${targetPort}`)};
  document.getElementById("search-form").requestSubmit();
})()`);
const browseDeadline = Date.now() + 9000;
let browsed = null;
while (Date.now() < browseDeadline) {
  try {
    const raw = await evalJS(`(() => {
      const f = document.getElementById("browser-frame");
      const doc = f.contentDocument;
      const out = doc && doc.getElementById("out");
      const originEl = doc && doc.getElementById("origin");
      return JSON.stringify({
        tc: tcDemo.tc,
        browseState: tcDemo.browseState,
        browseURL: tcDemo.browseURL,
        searchHidden: document.getElementById("search-screen").hidden,
        frameHidden: f.hidden,
        loadingHidden: document.getElementById("loading").hidden,
        out: out ? out.textContent : null,
        origin: originEl ? originEl.textContent : null,
        color: out && f.contentWindow ? f.contentWindow.getComputedStyle(out).color : null,
        rect: f.getBoundingClientRect().toJSON(),
        w: innerWidth,
        h: innerHeight,
        tcParam: new URL(location.href).searchParams.get("tc"),
        errors: tcDemo.errors,
      });
    })()`);
    const s = JSON.parse(raw);
    if (s.browseState === "ok" && s.out === "tunneled-ok" && s.color === "rgb(1, 2, 3)" && s.origin === `http://127.0.0.1:${targetPort}`) {
      browsed = s;
      break;
    }
  } catch {}
  await sleep(50);
}
if (!browsed) fail("timed out waiting for the tc browse target page");
if (browsed.errors.length) fail(`page errors after browse: ${browsed.errors.join("; ")}`);
if (!browsed.searchHidden) fail("search screen still visible while browsing");
if (browsed.frameHidden) fail("browser iframe hidden while browsing");
if (!browsed.loadingHidden) fail("loading overlay still visible");
if (Math.abs(browsed.rect.width - browsed.w) > 2 || Math.abs(browsed.rect.height - browsed.h) > 2) {
  fail(`iframe not full window: ${browsed.rect.width}x${browsed.rect.height} vs ${browsed.w}x${browsed.h}`);
}
if (browsed.tcParam !== `${listenAddr}:${targetPort}`) fail(`tc URL param not updated: ${browsed.tcParam}`);
const pagesAfterSubmit = (await send("Target.getTargets")).targetInfos.filter((t) => t.type === "page").length;
if (pagesAfterSubmit !== pagesBeforeSubmit) {
  fail(`search submit opened another tab (${pagesBeforeSubmit} -> ${pagesAfterSubmit} pages)`);
}
if (browsed.browseURL !== `http://127.0.0.1:${targetPort}/`) fail(`browse URL unexpected: ${browsed.browseURL}`);
const derpHitsAfterBrowse = (await localStats()).derpHits;
if (derpHitsAfterBrowse <= derpHitsBeforeBrowse) {
  fail(`browse did not open a DERP connection (${derpHitsBeforeBrowse} -> ${derpHitsAfterBrowse})`);
}
ok("search submit navigated the same tab to ?tc= and browsed target over DERP in a full-window iframe");

// --- Scenario 3: API request from the iframe reuses the DERP connection ---
const derpHitsBeforeApi = (await localStats()).derpHits;
const apiText = await evalJS(`document.getElementById("browser-frame").contentWindow.fetch("/hello").then((r) => r.text())`);
if (apiText !== "tunneled-ok") fail(`iframe fetch unexpected: ${JSON.stringify(apiText)}`);
const derpHitsAfterApi = (await localStats()).derpHits;
if (derpHitsAfterApi !== derpHitsBeforeApi) {
  fail(`iframe API request opened a new DERP connection (${derpHitsBeforeApi} -> ${derpHitsAfterApi})`);
}
ok("iframe API request reused the DERP connection");

// --- Scenario 4: settings popup configures DERP map (no ping button) ---
const popupState = JSON.parse(await evalJS(`(() => {
  if (document.getElementById("settings-popup").hidden) document.getElementById("settings-btn").click();
  const popup = document.getElementById("settings-popup");
  return JSON.stringify({
    hidden: popup.hidden,
    hasDerp: !!popup.querySelector("#derp-url"),
    hasPingButton: !!popup.querySelector("#ping-btn"),
    buttons: popup.querySelectorAll("button").length,
    derp: document.getElementById("derp-url").value,
  });
})()`));
if (popupState.hidden) fail("settings popup did not open");
if (!popupState.hasDerp) fail("settings popup missing DERP map URL input");
if (popupState.hasPingButton || popupState.buttons !== 0) {
  fail(`settings popup still has buttons: ${JSON.stringify(popupState)}`);
}
if (popupState.derp !== mapBase + "/default-map.json") {
  fail(`settings DERP map not configured: ${popupState.derp}`);
}

// Change the DERP map in the popup to one whose node has Endpoint: "/api/derp".
const apiDerpBefore = (await localStats()).apiDerp;
await evalJS(`(() => {
  const inp = document.getElementById("derp-url");
  inp.value = ${JSON.stringify(mapBase + "/client-map.json")};
  inp.dispatchEvent(new Event("change", { bubbles: true }));
})()`);
const savedDerp = await evalJS(`JSON.parse(localStorage.getItem("tailcat-browser-config") || "{}").derp`);
if (savedDerp !== mapBase + "/client-map.json") fail(`DERP map not saved to localStorage: ${savedDerp}`);
const apiTextAfterMap = await evalJS(`document.getElementById("browser-frame").contentWindow.fetch("/hello").then((r) => r.text())`);
if (apiTextAfterMap !== "tunneled-ok") fail(`iframe fetch after map change unexpected: ${JSON.stringify(apiTextAfterMap)}`);
if ((await localStats()).apiDerp <= apiDerpBefore) {
  fail("new DERP map endpoint path /api/derp was not used");
}
ok("settings popup has only the DERP map input (no ping button); map change persisted and used /api/derp");

// --- Scenario 5: tailcatPing legacy address and invalid address error ---
const defaultMapURL = mapBase + "/default-map.json";
const parsedRes = spawnSync(tailcatBin, ["parse", listenAddr], { encoding: "utf8" });
if (parsedRes.status !== 0) fail(`tailcat parse failed: ${parsedRes.stderr}`);
const parsed = JSON.parse(parsedRes.stdout);
const legacyAddr = legacyAddress(parsed.ServerPublic, parsed.RegionID);
const reparsed = spawnSync(tailcatBin, ["parse", legacyAddr], { encoding: "utf8" });
if (reparsed.status !== 0) fail(`tailcat parse legacy address failed: ${reparsed.stderr}`);
if (JSON.parse(reparsed.stdout).ServerDiscoPublic) fail("crafted legacy address has a disco key");

const legacyPing = JSON.parse(await evalJS(`tailcatPing({
  addr: ${JSON.stringify(legacyAddr)},
  derpMapURL: ${JSON.stringify(defaultMapURL)},
}).then((r) => JSON.stringify(r))`));
if (!(legacyPing.latencyMs > 0)) fail(`legacy tailcatPing unexpected: ${JSON.stringify(legacyPing)}`);
ok(`tailcatPing legacy address: ${legacyPing.latencyMs.toFixed(1)}ms`);

const badPing = await evalJS(`tailcatPing({
  addr: "tcnotvalid",
  derpMapURL: ${JSON.stringify(defaultMapURL)},
}).then(() => "ok", (e) => String((e && e.message) || e))`);
if (badPing === "ok") fail("invalid tailcat address unexpectedly succeeded");
if (!/addr/i.test(badPing)) fail(`invalid address error unexpected: ${badPing}`);
ok("invalid tailcat address rejected");

// --- Scenario 6: Ping button in the search box pings through DERP ---
await send("Page.navigate", {
  url: `${baseURL}/?derp=${encodeURIComponent(mapBase + "/default-map.json")}`,
}, sessionId);
await waitForDemo((d) => d.ready && d.state === "search", 10_000, "search screen for ping button");
const pingState = JSON.parse(await evalJS(`(() => {
  const box = document.querySelector(".search-box");
  const btn = document.getElementById("ping-btn");
  const input = document.getElementById("tc-input");
  input.value = ${JSON.stringify(listenAddr)};
  const btnRect = btn.getBoundingClientRect().toJSON();
  const boxRect = box.getBoundingClientRect().toJSON();
  const inputRect = input.getBoundingClientRect().toJSON();
  btn.click();
  return JSON.stringify({ btnRect, boxRect, inputRect });
})()`));
if (pingState.btnRect.left < pingState.inputRect.right - 1 ||
    pingState.btnRect.right > pingState.boxRect.right + 1) {
  fail(`ping button not on the right side of the input: ${JSON.stringify(pingState)}`);
}
const pinged = await waitForDemo((d) => d.pingState === "ok" || d.pingState === "error", 10_000, "ping button result");
if (pinged.pingState !== "ok") fail(`ping button failed: ${pinged.pingError}`);
if (!(pinged.pingResult.latencyMs > 0)) fail(`ping button latency unexpected: ${JSON.stringify(pinged.pingResult)}`);
const pingStatus = await evalJS(`JSON.stringify({
  toast: (() => {
    const el = document.getElementById("toast");
    return { hidden: el.hidden, text: el.textContent, rect: el.getBoundingClientRect().toJSON() };
  })(),
  disabled: document.getElementById("ping-btn").disabled,
  h: innerHeight,
})`).then(JSON.parse);
if (pingStatus.toast.hidden) fail(`ping toast not shown: ${JSON.stringify(pingStatus)}`);
if (!/Ping \d/.test(pingStatus.toast.text)) fail(`ping toast text unexpected: ${JSON.stringify(pingStatus)}`);
if (pingStatus.toast.rect.top < pingStatus.h / 2) {
  fail(`ping toast not at bottom: ${JSON.stringify(pingStatus)}`);
}
if (pingStatus.disabled) fail("ping button still disabled after ping");
ok(`ping button at input right side: ${pinged.pingResult.latencyMs.toFixed(1)}ms`);
if ((await localStats()).probeHits !== 0) fail("wasm client sent /derp/probe requests");
ok("wasm client sent no /derp/probe requests");

// --- Scenario 7: direct ?tc=<addr>:<port> URL param browses on load ---
await send("Page.navigate", {
  url: `${baseURL}/?derp=${encodeURIComponent(mapBase + "/default-map.json")}&tc=${encodeURIComponent(`${listenAddr}:${targetPort}`)}`,
}, sessionId);
const directDemo = await waitForDemo(
  (d) => d.ready && d.state === "browsing" && d.browseState === "ok",
  10_000,
  "direct tc param browse",
);
if (directDemo.tc !== `${listenAddr}:${targetPort}`) fail(`direct tc mismatch: ${directDemo.tc}`);
if (directDemo.errors.length) fail(`page errors on direct tc load: ${directDemo.errors.join("; ")}`);
const directOut = await evalJS(`document.getElementById("browser-frame").contentDocument.getElementById("out").textContent`);
if (directOut !== "tunneled-ok") fail(`direct tc browse body unexpected: ${JSON.stringify(directOut)}`);
ok("direct ?tc=<addr>:<port> URL param browsed target on load");

// --- Scenario 8: ?tc without a port defaults to 8080 ---
await send("Page.navigate", {
  url: `${baseURL}/?derp=${encodeURIComponent(mapBase + "/default-map.json")}&tc=${encodeURIComponent(listenAddr)}`,
}, sessionId);
const noPort = await waitForDemo((d) => d.ready && d.tc === `${listenAddr}:8080`, 10_000, "tc without port");
if (noPort.port !== 8080) fail(`expected default port 8080, got ${noPort.port}`);
if (noPort.targetURL !== "http://127.0.0.1:8080/") fail(`target URL unexpected: ${noPort.targetURL}`);
if (noPort.errors.length) fail(`page errors on no-port tc load: ${noPort.errors.join("; ")}`);
ok("tc param without a port defaults to port 8080");

const secs = ((Date.now() - t0) / 1000).toFixed(1);
console.log(`${passed} passed in ${secs}s`);
cleanup();
process.exit(0);
