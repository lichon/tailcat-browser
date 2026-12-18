// tailcat browser: browse a service on the far end of a tailcat tunnel.
// Query param ?tc=<tailcat address>:<port> picks the target; the gear
// popup configures the DERP map URL.

const $ = (id) => document.getElementById(id);

const DEFAULT_DERP = "https://tailcat.dev/derpmap.json";
const WASM_VERSION = "__WASM_VERSION__";
const STORAGE_KEY = "tailcat-browser-config";
const HISTORY_KEY = "tailcat-browser-history";
const HISTORY_LIMIT = 20;
const DEFAULT_TITLE = "tailcat browser";
const PREFIX = "/__derp/";
const params = new URLSearchParams(location.search);
const verbose = params.has("verbose");
const DEFAULT_ICON = $("page-icon").getAttribute("href");

// A derpmap.json node may override the DERP URL path with "Endpoint"
// (e.g. "/api/derp"). tailcat's Go client always dials /derp, so the
// map is fetched before use and the browser WebSocket URL is rewritten
// for nodes that set an endpoint path.
const endpointByHost = new Map();
const NativeWebSocket = globalThis.WebSocket;

function endpointPath(node) {
  for (const p of [node.Endpoint, node.Path, node.URI]) {
    if (typeof p === "string" && p.trim()) {
      const path = p.trim();
      return path.startsWith("/") ? path : "/" + path;
    }
  }
  return null;
}

function registerEndpoints(dm) {
  endpointByHost.clear();
  for (const region of Object.values(dm?.Regions || {})) {
    for (const node of region?.Nodes || []) {
      const path = endpointPath(node || {});
      if (!path || !node.HostName) continue;
      const port = node.DERPPort && node.DERPPort !== 443 ? `:${node.DERPPort}` : "";
      try {
        const host = new URL(`https://${node.HostName}${port}`).host.toLowerCase();
        endpointByHost.set(host, path);
      } catch {}
    }
  }
}

function rewriteWebSocketURL(url) {
  try {
    const u = new URL(String(url));
    if (u.pathname !== "/derp") return url;
    const path = endpointByHost.get(u.host.toLowerCase());
    if (!path) return url;
    u.pathname = path;
    return u.toString();
  } catch {
    return url;
  }
}

function TailcatWebSocket(url, protocols) {
  const rewritten = rewriteWebSocketURL(url);
  if (protocols === undefined || protocols === null) {
    return new NativeWebSocket(rewritten);
  }
  return new NativeWebSocket(rewritten, protocols);
}
TailcatWebSocket.prototype = NativeWebSocket.prototype;
for (const k of ["CONNECTING", "OPEN", "CLOSING", "CLOSED"]) {
  Object.defineProperty(TailcatWebSocket, k, { value: NativeWebSocket[k] });
}
globalThis.WebSocket = TailcatWebSocket;

// The wasm client's netcheck probes /derp/probe (and /derp/latency-check)
// for DERP region latency. Browsers already know their relay through the
// DERP map, so keep those probe requests off the network.
const NativeFetch = globalThis.fetch.bind(globalThis);

function isDerpProbeRequest(input) {
  try {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const path = new URL(raw, location.href).pathname;
    return path.endsWith("/derp/probe") || path.endsWith("/derp/latency-check");
  } catch {
    return false;
  }
}

globalThis.fetch = function (input, init) {
  if (isDerpProbeRequest(input)) {
    return Promise.resolve(new Response(null, { status: 404 }));
  }
  return NativeFetch(input, init);
};

window.tcDemo = {
  ready: false,
  state: "loading",
  tc: null,
  addr: null,
  port: null,
  targetURL: null,
  browseState: "idle",
  browseURL: null,
  browseError: null,
  pingState: "idle",
  pingResult: null,
  pingError: null,
  errors: [],
};
window.addEventListener("error", (e) => window.tcDemo.errors.push(String(e.message)));
window.addEventListener("unhandledrejection", (e) => window.tcDemo.errors.push(String(e.reason)));

let resolveReady;
const readyPromise = new Promise((resolve) => { resolveReady = resolve; });

// --- Config ---

function loadSavedConfig() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
  } catch {
    return {};
  }
}

function saveConfig(derp) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ derp }));
  } catch {}
}

function normalizeDerpURL(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return raw;
  return `https://${raw.replace(/^\/\//, "")}`;
}

const saved = loadSavedConfig();
const derpParam = params.get("derp");
let derpURL = derpParam ? normalizeDerpURL(derpParam) : saved.derp || DEFAULT_DERP;
$("derp-url").value = derpURL;

// --- Browse history ---

function loadHistory() {
  try {
    const raw = JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]");
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((entry) => entry && typeof entry.tc === "string" && entry.tc)
      .map((entry) => ({
        tc: entry.tc,
        title: typeof entry.title === "string" && entry.title.trim() ? entry.title.trim() : entry.tc,
        updatedAt: Number(entry.updatedAt) || 0,
      }))
      .slice(0, HISTORY_LIMIT);
  } catch {
    return [];
  }
}

let historyEntries = loadHistory();

function saveHistory() {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(historyEntries));
  } catch {}
}

function closeHistory() {
  const el = $("search-history");
  el.replaceChildren();
  el.hidden = true;
}

function removeHistory(tcRaw) {
  historyEntries = historyEntries.filter((entry) => entry.tc !== tcRaw);
  saveHistory();
}

function rememberHistory(tcRaw, title) {
  const cleanTitle = String(title || "").trim() || tcRaw;
  historyEntries = [
    { tc: tcRaw, title: cleanTitle, updatedAt: Date.now() },
    ...historyEntries.filter((entry) => entry.tc !== tcRaw),
  ].slice(0, HISTORY_LIMIT);
  saveHistory();
  renderHistory();
}

function renderHistory() {
  const el = $("search-history");
  if ($("search-screen").hidden) {
    closeHistory();
    return;
  }
  const query = $("tc-input").value.trim().toLowerCase();
  const items = historyEntries.filter((entry) =>
    !query || entry.tc.toLowerCase().includes(query) || entry.title.toLowerCase().includes(query),
  );
  if (!items.length) {
    closeHistory();
    return;
  }
  el.replaceChildren();
  for (const entry of items) {
    const row = document.createElement("div");
    row.className = "history-item";
    row.setAttribute("role", "option");

    const go = document.createElement("button");
    go.type = "button";
    go.className = "history-go";
    const title = document.createElement("span");
    title.className = "history-title";
    title.textContent = entry.title;
    const addr = document.createElement("span");
    addr.className = "history-addr";
    addr.textContent = entry.tc;
    go.append(title, addr);
    go.addEventListener("click", () => {
      $("tc-input").value = entry.tc;
      closeHistory();
      $("search-form").requestSubmit();
    });

    const del = document.createElement("button");
    del.type = "button";
    del.className = "history-del";
    del.setAttribute("aria-label", `Remove ${entry.tc}`);
    del.title = "Remove from history";
    del.textContent = "×";
    del.addEventListener("click", (e) => {
      e.stopPropagation();
      removeHistory(entry.tc);
      renderHistory();
      $("tc-input").focus();
    });

    row.append(go, del);
    el.append(row);
  }
  el.hidden = false;
}

function currentDerp() {
  return derpURL;
}

function validDerpURL(derp) {
  try {
    const u = new URL(derp);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

const mapCache = new Map();

function loadDERPMap(mapURL) {
  if (!mapCache.has(mapURL)) {
    const p = fetch(mapURL).then((resp) => {
      if (!resp.ok) throw new Error(`DERP map: ${resp.status}`);
      return resp.json();
    }).catch((err) => {
      mapCache.delete(mapURL);
      throw err;
    });
    mapCache.set(mapURL, p);
  }
  return mapCache.get(mapURL);
}

// --- Target (?tc=<address>:<port>) ---

let tcState = null;

function parseTC(raw) {
  const v = String(raw || "").trim();
  const match = /^(tc[^/:?#]+)(?::(\d*))?([/?#].*)?$/.exec(v);
  if (!match) return null;
  const addr = match[1];
  const portText = match[2] ?? "";
  const port = portText === "" ? 8080 : Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const path = match[3] || "";
  return {
    raw: `${addr}:${port}${path}`,
    addr,
    port,
    targetURL: `http://127.0.0.1:${port}${path}`,
  };
}

// --- HTTP over the tailcat tunnel ---

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function concatBytes(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

function concatAll(parts) {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const part of parts) {
    out.set(part, off);
    off += part.length;
  }
  return out;
}

function indexOfBytes(haystack, needle) {
  outer: for (let i = 0; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

class TunnelReader {
  constructor(conn) {
    this.conn = conn;
    this.buf = new Uint8Array(0);
    this.eof = false;
  }

  async fill() {
    if (this.eof) return false;
    const chunk = await this.conn.read();
    if (chunk === null) {
      this.eof = true;
      return false;
    }
    this.buf = concatBytes(this.buf, chunk);
    return true;
  }

  async readExactly(n) {
    while (this.buf.length < n) {
      if (!(await this.fill())) throw new Error("tunnel connection closed");
    }
    const out = this.buf.slice(0, n);
    this.buf = this.buf.slice(n);
    return out;
  }

  async readUntil(needle) {
    while (true) {
      const idx = indexOfBytes(this.buf, needle);
      if (idx >= 0) {
        const end = idx + needle.length;
        const out = this.buf.slice(0, end);
        this.buf = this.buf.slice(end);
        return out;
      }
      if (!(await this.fill())) throw new Error("tunnel connection closed");
    }
  }
}

async function readLine(reader) {
  const raw = await reader.readUntil(new Uint8Array([13, 10]));
  return textDecoder.decode(raw.slice(0, -2));
}

async function readResponseOverTunnel(conn) {
  const reader = new TunnelReader(conn);
  const head = textDecoder.decode(await reader.readUntil(new Uint8Array([13, 10, 13, 10])));
  const lines = head.split("\r\n");
  const match = /^HTTP\/1\.[01] (\d{3})(?: (.*))?$/.exec(lines[0]);
  if (!match) throw new Error(`unexpected HTTP response: ${lines[0]}`);
  const headers = new Map();
  for (const line of lines.slice(1)) {
    const idx = line.indexOf(":");
    if (idx > 0) headers.set(line.slice(0, idx).trim().toLowerCase(), line.slice(idx + 1).trim());
  }
  let body;
  if ((headers.get("transfer-encoding") || "").toLowerCase().includes("chunked")) {
    const parts = [];
    while (true) {
      const line = await readLine(reader);
      const size = parseInt(line.split(";")[0].trim(), 16);
      if (!Number.isFinite(size)) throw new Error(`bad chunk size: ${line}`);
      if (size === 0) {
        while ((await readLine(reader)) !== "") {}
        break;
      }
      parts.push(await reader.readExactly(size));
      await reader.readExactly(2);
    }
    body = concatAll(parts);
  } else {
    const contentLength = headers.get("content-length");
    if (contentLength !== undefined && /^\d+$/.test(contentLength)) {
      body = await reader.readExactly(Number(contentLength));
    } else {
      while (await reader.fill()) {}
      body = reader.buf;
    }
  }
  return { status: Number(match[1]), statusText: match[2] || "", headers, body };
}

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

async function httpRequestOverTunnel({ derpMapURL, derpMap, addr, url, method = "GET", headers = [], body = null }) {
  let currentURL = String(url);
  let currentMethod = method;
  let currentBody = body;
  for (let redirects = 0; ; redirects++) {
    const u = new URL(currentURL);
    const port = Number(u.port) || (u.protocol === "https:" ? 443 : 80);
    const conn = await tailcatDial({ addr, derpMapURL, derpMap, port, verbose });
    let res;
    try {
      let head = `${currentMethod} ${u.pathname}${u.search} HTTP/1.1\r\nHost: ${u.host}\r\n` +
        `Origin: ${u.origin}\r\nConnection: close\r\nAccept-Encoding: identity\r\n`;
      for (const [name, value] of headers) {
        const lower = name.toLowerCase();
        if (["host", "connection", "accept-encoding", "content-length", "origin"].includes(lower)) continue;
        head += `${name}: ${value}\r\n`;
      }
      const hasBody = currentBody && currentBody.length > 0;
      if (hasBody) head += `Content-Length: ${currentBody.length}\r\n`;
      head += "\r\n";
      await conn.write(textEncoder.encode(head));
      if (hasBody) await conn.write(currentBody);
      res = await readResponseOverTunnel(conn);
    } finally {
      conn.close();
    }
    const location = res.headers.get("location");
    if (REDIRECT_STATUS.has(res.status) && location) {
      if (redirects >= 5) throw new Error("too many redirects");
      currentURL = new URL(location, currentURL).toString();
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentMethod === "POST")) {
        currentMethod = "GET";
        currentBody = null;
      }
      continue;
    }
    return {
      status: res.status,
      statusText: res.statusText,
      headers: [...res.headers],
      body: res.body,
      url: currentURL,
    };
  }
}

// --- Service worker bridge ---

async function ensureBrowserServiceWorker() {
  if (!("serviceWorker" in navigator)) throw new Error("Service workers are not available");
  for (const existing of await navigator.serviceWorker.getRegistrations()) {
    if (new URL(existing.scope).pathname !== "/") {
      await existing.unregister().catch(() => {});
    }
  }
  const reg = await navigator.serviceWorker.register(PREFIX + "sw.js", { scope: "/" });
  const worker = reg.active || reg.waiting || reg.installing;
  if (worker && worker.state !== "activated") {
    await new Promise((resolve, reject) => {
      worker.addEventListener("statechange", () => {
        if (worker.state === "activated") resolve();
        else if (worker.state === "redundant") reject(new Error("service worker failed to activate"));
      });
    });
  }
  if (!navigator.serviceWorker.controller) {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 1000);
      navigator.serviceWorker.addEventListener("controllerchange", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
    });
  }
  (reg.active || worker)?.postMessage({ type: "page-ready" });
}

async function tunnelFetch(request) {
  await readyPromise;
  if (!tcState) throw new Error("no target; use ?tc=<address>:<port>");
  const derp = currentDerp();
  if (!validDerpURL(derp)) throw new Error("invalid DERP map URL");
  const mapURL = derp;
  const dm = await loadDERPMap(mapURL).catch(() => null);
  if (dm) registerEndpoints(dm);
  const target = new URL(tcState.targetURL);
  const reqURL = new URL(request.url, location.href);
  const url = reqURL.origin === location.origin
    ? target.origin + reqURL.pathname + reqURL.search
    : reqURL.toString();
  const res = await httpRequestOverTunnel({
    derpMapURL: mapURL,
    derpMap: dm,
    addr: tcState.addr,
    url,
    method: request.method,
    headers: request.headers || [],
    body: request.body || null,
  });
  return {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
    body: res.body,
    url: res.url,
  };
}

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.addEventListener("message", (event) => {
    const msg = event.data;
    if (!msg || msg.type !== "tunnel-fetch") return;
    const port = event.ports[0];
    if (!port) return;
    tunnelFetch(msg.request).then(
      (res) => port.postMessage(res),
      (err) => port.postMessage({ error: err?.message || String(err) }),
    );
  });
}

// --- Search / browse UI ---

let toastTimer = 0;

function showToast(message, kind) {
  const el = $("toast");
  clearTimeout(toastTimer);
  if (!message) {
    el.hidden = true;
    el.textContent = "";
    return;
  }
  el.textContent = message;
  el.className = `toast toast-${kind || "ok"}`;
  el.hidden = false;
  toastTimer = setTimeout(() => {
    el.hidden = true;
    el.textContent = "";
  }, 4000);
}

let metadataSeq = 0;
let metadataTimer = 0;
let lastIconKey = "";

function resetPageMetadata() {
  metadataSeq++;
  clearTimeout(metadataTimer);
  lastIconKey = "";
  document.title = DEFAULT_TITLE;
  $("page-icon").href = DEFAULT_ICON;
}

function targetURLFromProxied(href) {
  try {
    const u = new URL(href, location.href);
    if (u.origin === location.origin && tcState) {
      const target = new URL(tcState.targetURL);
      return target.origin + u.pathname + u.search;
    }
    return u.href;
  } catch {
    return null;
  }
}

function readBlobAsDataURL(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error || new Error("icon read failed"));
    reader.readAsDataURL(blob);
  });
}

async function applyPageMetadata() {
  if ($("browser-frame").hidden || !tcState) return;
  const seq = ++metadataSeq;
  const doc = $("browser-frame").contentDocument;
  if (!doc) return;
  const title = (doc.title || "").trim();
  document.title = title || tcState.raw;
  rememberHistory(tcState.raw, title || tcState.raw);

  const link = doc.querySelector('link[rel~="icon" i]') || doc.querySelector('link[rel="shortcut icon" i]');
  if (!link) {
    lastIconKey = "";
    if (seq === metadataSeq) $("page-icon").href = DEFAULT_ICON;
    return;
  }
  const rawHref = link.getAttribute("href") || "";
  const iconKey = `${link.href || ""}\u0000${rawHref}`;
  if (iconKey === lastIconKey) return;

  let iconHref = DEFAULT_ICON;
  if (rawHref.startsWith("data:")) {
    iconHref = rawHref;
  } else if (link.href) {
    const targetURL = targetURLFromProxied(link.href);
    try {
      if (targetURL && new URL(targetURL).origin === new URL(tcState.targetURL).origin) {
        const res = await tunnelFetch({ url: targetURL, method: "GET", headers: [] });
        if (res && res.status >= 200 && res.status < 300 && res.body && res.body.length) {
          const headers = res.headers || [];
          const contentType = (headers.find(([name]) => name.toLowerCase() === "content-type") || [])[1] || "image/x-icon";
          iconHref = await readBlobAsDataURL(new Blob([res.body], { type: contentType }));
        }
      }
    } catch {}
  }
  if (seq === metadataSeq) {
    lastIconKey = iconKey;
    $("page-icon").href = iconHref;
  }
}

function showSearch(error) {
  tcState = null;
  $("search-screen").hidden = false;
  $("settings-btn").hidden = false;
  $("browser-frame").hidden = true;
  $("loading").hidden = true;
  $("browser-frame").src = "about:blank";
  resetPageMetadata();
  closeHistory();
  window.tcDemo.state = "search";
  window.tcDemo.tc = null;
  window.tcDemo.addr = null;
  window.tcDemo.port = null;
  window.tcDemo.targetURL = null;
  window.tcDemo.browseState = "idle";
  window.tcDemo.browseURL = null;
  window.tcDemo.browseError = null;
  showToast(error, "error");
  renderHistory();
  $("tc-input").focus();
}

async function pingAddress(tc) {
  const derp = currentDerp();
  if (!validDerpURL(derp)) throw new Error("Enter a valid DERP map URL in settings.");
  await readyPromise;
  if (typeof tailcatPing !== "function") throw new Error("WebAssembly not ready");
  const dm = await loadDERPMap(derp).catch(() => null);
  if (dm) registerEndpoints(dm);
  return tailcatPing({ addr: tc.addr, derpMapURL: derp, derpMap: dm, verbose });
}

function pingMessage(res) {
  const label = res.regionHost || (res.regionID ? `region ${res.regionID}` : "");
  return `Ping ${Number(res.latencyMs).toFixed(1)} ms${label ? ` · ${label}` : ""}`;
}

function beginPingDemo() {
  window.tcDemo.pingState = "loading";
  window.tcDemo.pingResult = null;
  window.tcDemo.pingError = null;
}

async function pingTarget() {
  const tc = parseTC($("tc-input").value);
  if (!tc) {
    showToast("Enter a tailcat address (optional port, default 8080), e.g. tcpGFwWC…:8080", "error");
    return;
  }
  showToast("Pinging…");
  $("ping-btn").disabled = true;
  beginPingDemo();
  try {
    const res = await pingAddress(tc);
    showToast(pingMessage(res), "ok");
    window.tcDemo.pingState = "ok";
    window.tcDemo.pingResult = res;
  } catch (err) {
    const message = err?.message || String(err);
    showToast(message, "error");
    window.tcDemo.pingState = "error";
    window.tcDemo.pingError = message;
  } finally {
    $("ping-btn").disabled = false;
  }
}

async function startBrowse(tc) {
  tcState = tc;
  $("settings-btn").hidden = true;
  setPopup(false);
  closeHistory();
  window.tcDemo.tc = tc.raw;
  window.tcDemo.addr = tc.addr;
  window.tcDemo.port = tc.port;
  window.tcDemo.targetURL = tc.targetURL;
  window.tcDemo.state = "browsing";
  window.tcDemo.browseState = "loading";
  window.tcDemo.browseURL = tc.targetURL;
  window.tcDemo.browseError = null;
  $("search-screen").hidden = true;
  $("browser-frame").hidden = false;
  $("loading").hidden = false;
  try {
    await ensureBrowserServiceWorker();
  } catch (err) {
    finishBrowseError(err?.message || String(err));
    return;
  }
  const target = new URL(tc.targetURL);
  $("browser-frame").src = target.pathname + target.search + target.hash;
}

function finishBrowseError(message) {
  $("loading").hidden = true;
  $("browser-frame").hidden = true;
  $("search-screen").hidden = false;
  $("settings-btn").hidden = false;
  resetPageMetadata();
  closeHistory();
  $("tc-input").value = tcState ? tcState.raw : "";
  updateSearchIcon();
  window.tcDemo.browseState = "error";
  window.tcDemo.browseError = message;
  window.tcDemo.state = "search";
  showToast(message, "error");
}

$("ping-btn").addEventListener("click", pingTarget);

function updateSearchIcon() {
  const filled = $("tc-input").value.length > 0;
  $("search-icon-magnify").toggleAttribute("hidden", filled);
  $("search-icon-clear").toggleAttribute("hidden", !filled);
  $("search-icon-btn").setAttribute("aria-label", filled ? "Clear input" : "Focus input");
}

$("search-icon-btn").addEventListener("click", () => {
  if ($("tc-input").value) {
    $("tc-input").value = "";
    showToast("");
    renderHistory();
    updateSearchIcon();
  }
  $("tc-input").focus();
});

$("tc-input").addEventListener("input", () => {
  showToast("");
  renderHistory();
  updateSearchIcon();
});

$("tc-input").addEventListener("focus", renderHistory);

$("search-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const tc = parseTC($("tc-input").value);
  if (!tc) {
    showToast("Enter a tailcat address (optional port, default 8080), e.g. tcpGFwWC…:8080", "error");
    return;
  }
  closeHistory();
  showToast("Pinging…");
  $("browse-btn").disabled = true;
  $("ping-btn").disabled = true;
  beginPingDemo();
  try {
    const res = await pingAddress(tc);
    showToast(pingMessage(res), "ok");
    window.tcDemo.pingState = "ok";
    window.tcDemo.pingResult = res;
    const u = new URL(location.href);
    u.searchParams.set("tc", tc.raw);
    location.assign(u.toString());
  } catch (err) {
    const message = err?.message || String(err);
    showToast(message, "error");
    window.tcDemo.pingState = "error";
    window.tcDemo.pingError = message;
    $("browse-btn").disabled = false;
    $("ping-btn").disabled = false;
  }
});

$("browser-frame").addEventListener("load", () => {
  if ($("browser-frame").hidden || !tcState) return;
  if (window.tcDemo.browseState === "loading") {
    $("loading").hidden = true;
    window.tcDemo.browseState = "ok";
    window.tcDemo.state = "browsing";
  }
  $("settings-btn").hidden = true;
  clearTimeout(metadataTimer);
  applyPageMetadata();
  metadataTimer = setTimeout(() => {
    if (!$("browser-frame").hidden && tcState) applyPageMetadata();
  }, 3000);
});

// --- Settings popup ---

function setPopup(open) {
  $("settings-popup").hidden = !open;
  $("settings-btn").setAttribute("aria-expanded", String(open));
}

$("settings-btn").addEventListener("click", (e) => {
  e.stopPropagation();
  setPopup($("settings-popup").hidden);
});

document.addEventListener("click", (e) => {
  if (!$("search-history").hidden && !$("search-history").contains(e.target) && e.target !== $("tc-input")) {
    closeHistory();
  }
  if ($("settings-popup").hidden) return;
  if ($("settings-popup").contains(e.target) || $("settings-btn").contains(e.target)) return;
  setPopup(false);
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    setPopup(false);
    closeHistory();
  }
});

$("derp-url").addEventListener("input", () => {
  derpURL = $("derp-url").value.trim();
});

$("derp-url").addEventListener("change", () => {
  derpURL = $("derp-url").value.trim();
  if (validDerpURL(derpURL)) saveConfig(derpURL);
});

// iOS WebKit clears inputs with autocomplete="off" when restoring a
// page from history, sometimes a frame or two after pageshow.
function restoreAfterHistoryNav() {
  if ($("derp-url").value !== derpURL) $("derp-url").value = derpURL;
  if (!$("search-screen").hidden) {
    $("browse-btn").disabled = false;
    $("ping-btn").disabled = false;
  }
}

window.addEventListener("pageshow", (event) => {
  restoreAfterHistoryNav();
  if (!event.persisted) return;
  let frames = 0;
  const recheck = () => {
    restoreAfterHistoryNav();
    if (++frames < 30) requestAnimationFrame(recheck);
  };
  requestAnimationFrame(recheck);
});

// --- Boot the wasm module ---

async function boot() {
  const ready = new Promise((resolve) => { globalThis.onTailcatReady = resolve; });
  const go = new Go();
  const wasmURL = "main.wasm" + (WASM_VERSION.startsWith("__") ? "" : `?v=${WASM_VERSION}`);
  const { instance } = await WebAssembly.instantiateStreaming(fetch(wasmURL), go.importObject);
  go.run(instance);
  await ready;
  window.tcDemo.ready = true;
  resolveReady();
}

boot().catch((err) => {
  window.tcDemo.errors.push(String(err));
  window.tcDemo.state = "error";
  resolveReady();
  if (!$("search-screen").hidden) showToast("Failed to load WebAssembly.", "error");
});

// --- Initial route ---

const initialTC = parseTC(params.get("tc") || "");
if (initialTC) {
  startBrowse(initialTC);
} else {
  const rawTC = params.get("tc");
  $("tc-input").value = rawTC || "";
  updateSearchIcon();
  showSearch(rawTC ? "Invalid tc parameter. Use tc=<address>:<port>." : "");
}
