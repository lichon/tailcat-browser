// tailcat browser: browse a service on the far end of a tailcat tunnel.
// Query param ?tc=<tailcat address>:<port> picks the target; the gear
// popup configures the DERP map URL.
import { tailcatPing, tailcatDial, tailcatWarm } from "./tailcat/client.js";
import { targetKeyFromAddr } from "./tailcat/addr.js";
import { sha1 } from "@noble/hashes/legacy.js";

const $ = (id) => document.getElementById(id);

const DEFAULT_DERP = "https://tailcat.dev/derpmap.json";
const STORAGE_KEY = "tailcat-browser-config";
const HISTORY_KEY = "tailcat-browser-history";
const HISTORY_LIMIT = 20;
const DEFAULT_TITLE = "tailcat browser";
const params = new URLSearchParams(location.search);
const verbose = params.has("verbose");
const DEFAULT_ICON = $("page-icon").getAttribute("href");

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

// --- Tunnel cookie jar (Set-Cookie cannot set browser cookies from a SW response) ---
// Cookies are partitioned per target (parsed server public key:port) and matched
// with the browser cookie rules (RFC 6265): domain/host-only, path, expiry,
// Secure and HttpOnly flags, and longest-path/earliest-creation header ordering.

const COOKIE_KEY_PREFIX = "tailcat-cookies:";
const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "[::1]"];

function targetKeyOf(tc) {
  if (!tc) return "";
  if (!tc.storageKey) tc.storageKey = targetKeyFromAddr(tc.addr, tc.port);
  return tc.storageKey;
}

function cookieStorageKey(targetKey) {
  return COOKIE_KEY_PREFIX + targetKey;
}

function isSecureURL(u) {
  return u.protocol === "https:" || LOOPBACK_HOSTS.includes(u.hostname.toLowerCase());
}

function isIPHost(host) {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(":");
}

function domainMatches(host, domain) {
  if (host === domain) return true;
  return !isIPHost(host) && host.endsWith("." + domain);
}

function pathMatches(pathname, cookiePath) {
  if (pathname === cookiePath) return true;
  if (!pathname.startsWith(cookiePath)) return false;
  return cookiePath.endsWith("/") || pathname[cookiePath.length] === "/";
}

function defaultCookiePath(pathname) {
  if (!pathname || pathname[0] !== "/") return "/";
  const last = pathname.lastIndexOf("/");
  return last <= 0 ? "/" : pathname.slice(0, last);
}

function loadCookieJar(targetKey) {
  try {
    const raw = JSON.parse(localStorage.getItem(cookieStorageKey(targetKey)) || "[]");
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((c) => c && typeof c.name === "string" && typeof c.value === "string")
      .map((c, i) => ({
        name: c.name,
        value: c.value,
        domain: typeof c.domain === "string" && c.domain ? c.domain.toLowerCase() : "127.0.0.1",
        hostOnly: c.hostOnly !== false,
        path: typeof c.path === "string" && c.path.startsWith("/") ? c.path : "/",
        expires: Number.isFinite(c.expires) ? c.expires : null,
        secure: !!c.secure,
        httpOnly: !!c.httpOnly,
        created: Number.isFinite(c.created) ? c.created : i,
      }));
  } catch {
    return [];
  }
}

function saveCookieJar(targetKey, jar) {
  try {
    localStorage.setItem(cookieStorageKey(targetKey), JSON.stringify(jar));
  } catch {}
}

function parseSetCookie(raw, { host, pathname, secureContext }) {
  const parts = String(raw).split(";");
  const first = parts[0];
  const eq = first.indexOf("=");
  if (eq <= 0) return null;
  const name = first.slice(0, eq).trim();
  if (!name) return null;
  const cookie = {
    name,
    value: first.slice(eq + 1).trim(),
    domain: host,
    hostOnly: true,
    path: null,
    expires: null,
    secure: false,
    httpOnly: false,
  };
  for (const part of parts.slice(1)) {
    const i = part.indexOf("=");
    const attr = (i < 0 ? part : part.slice(0, i)).trim().toLowerCase();
    const val = i < 0 ? "" : part.slice(i + 1).trim();
    if (attr === "path") {
      if (val.startsWith("/")) cookie.path = val;
    } else if (attr === "domain") {
      const domain = val.replace(/^\.+/, "").toLowerCase();
      if (!domain) continue;
      if (!domainMatches(host, domain)) return null;
      if (isIPHost(host) && host !== domain) return null;
      cookie.domain = domain;
      cookie.hostOnly = false;
    } else if (attr === "max-age") {
      if (/^-?\d+$/.test(val)) {
        const n = Number(val);
        if (Number.isFinite(n)) cookie.expires = Date.now() + n * 1000;
      }
    } else if (attr === "expires") {
      if (cookie.expires === null) {
        const t = Date.parse(val);
        if (Number.isFinite(t)) cookie.expires = t;
      }
    } else if (attr === "secure") cookie.secure = true;
    else if (attr === "httponly") cookie.httpOnly = true;
  }
  if (!cookie.path) cookie.path = defaultCookiePath(pathname);
  if (cookie.secure && !secureContext) return null;
  if (name.startsWith("__Secure-") && (!cookie.secure || !secureContext)) return null;
  if (name.startsWith("__Host-") &&
    (!cookie.secure || !secureContext || !cookie.hostOnly || cookie.path !== "/")) return null;
  return cookie;
}

function matchingCookies(targetKey, href) {
  const u = new URL(href);
  const host = u.hostname.toLowerCase();
  const pathname = u.pathname || "/";
  const secureContext = isSecureURL(u);
  const now = Date.now();
  return loadCookieJar(targetKey)
    .filter((c) => c.expires === null || c.expires > now)
    .filter((c) => (c.hostOnly ? host === c.domain : domainMatches(host, c.domain)))
    .filter((c) => pathMatches(pathname, c.path))
    .filter((c) => !c.secure || secureContext)
    .sort((a, b) => b.path.length - a.path.length || a.created - b.created);
}

function upsertCookie(targetKey, cookie) {
  const now = Date.now();
  const jar = loadCookieJar(targetKey).filter((c) => c.expires === null || c.expires > now);
  const idx = jar.findIndex((c) =>
    c.name === cookie.name && c.domain === cookie.domain && c.path === cookie.path);
  if (cookie.expires !== null && cookie.expires <= now) {
    if (idx >= 0) jar.splice(idx, 1);
  } else {
    const entry = {
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain,
      hostOnly: cookie.hostOnly,
      path: cookie.path,
      expires: cookie.expires,
      secure: cookie.secure,
      httpOnly: cookie.httpOnly,
      created: idx >= 0 ? jar[idx].created : now,
    };
    if (idx >= 0) jar[idx] = entry;
    else jar.push(entry);
  }
  saveCookieJar(targetKey, jar);
}

function storeTunnelCookies(targetKey, url, raws) {
  if (!raws || !raws.length) return;
  const u = new URL(url);
  const ctx = {
    host: u.hostname.toLowerCase(),
    pathname: u.pathname || "/",
    secureContext: isSecureURL(u),
  };
  for (const raw of raws) {
    const cookie = parseSetCookie(raw, ctx);
    if (cookie) upsertCookie(targetKey, cookie);
  }
}

function tunnelCookieHeader(targetKey, url) {
  return matchingCookies(targetKey, url).map((c) => `${c.name}=${c.value}`).join("; ");
}

// --- Per-target Basic auth credentials ---
// Stored per tunnel target (server public key:port). Only attached to
// tunneled requests for that target's origin; app-origin credentials are never
// forwarded and WWW-Authenticate is stripped by the service worker so the
// browser never caches Basic credentials under the app origin.

const AUTH_KEY_PREFIX = "tailcat-auth:";

function loadCredentials(targetKey) {
  if (!targetKey) return null;
  try {
    const raw = JSON.parse(localStorage.getItem(AUTH_KEY_PREFIX + targetKey) || "null");
    if (!raw || typeof raw.username !== "string" || typeof raw.password !== "string") return null;
    return { username: raw.username, password: raw.password };
  } catch {
    return null;
  }
}

function saveCredentials(targetKey, creds) {
  if (!targetKey) return;
  try {
    if (!creds) localStorage.removeItem(AUTH_KEY_PREFIX + targetKey);
    else localStorage.setItem(AUTH_KEY_PREFIX + targetKey, JSON.stringify(creds));
  } catch {}
}

function basicAuthHeader({ username, password }) {
  const bytes = textEncoder.encode(`${username}:${password}`);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return `Basic ${btoa(bin)}`;
}

// Same-origin API used by the injected iframe shim for document.cookie.
window.__tailcatCookies = {
  get(targetKey, href) {
    try {
      return matchingCookies(targetKey, href)
        .filter((c) => !c.httpOnly)
        .map((c) => `${c.name}=${c.value}`)
        .join("; ");
    } catch {
      return "";
    }
  },
  set(targetKey, href, raw) {
    try {
      const u = new URL(href);
      const cookie = parseSetCookie(raw, {
        host: u.hostname.toLowerCase(),
        pathname: u.pathname || "/",
        secureContext: isSecureURL(u),
      });
      if (!cookie) return;
      cookie.httpOnly = false;
      upsertCookie(targetKey, cookie);
    } catch {}
  },
};

async function readResponseOverTunnel(conn) {
  const reader = new TunnelReader(conn);
  const head = textDecoder.decode(await reader.readUntil(new Uint8Array([13, 10, 13, 10])));
  const lines = head.split("\r\n");
  const match = /^HTTP\/1\.[01] (\d{3})(?: (.*))?$/.exec(lines[0]);
  if (!match) throw new Error(`unexpected HTTP response: ${lines[0]}`);
  const headers = new Map();
  const setCookies = [];
  for (const line of lines.slice(1)) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const name = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (name === "set-cookie") setCookies.push(value);
    headers.set(name, value);
  }
  const result = { status: Number(match[1]), statusText: match[2] || "", headers, setCookies, complete: true };
  const parts = [];
  let pendingChunk = 0;
  try {
    if ((headers.get("transfer-encoding") || "").toLowerCase().includes("chunked")) {
      while (true) {
        const line = await readLine(reader);
        const size = parseInt(line.split(";")[0].trim(), 16);
        if (!Number.isFinite(size)) throw new Error(`bad chunk size: ${line}`);
        if (size === 0) {
          while ((await readLine(reader)) !== "") {}
          break;
        }
        pendingChunk = size;
        parts.push(await reader.readExactly(size));
        pendingChunk = 0;
        await reader.readExactly(2);
      }
      result.body = concatAll(parts);
    } else {
      const contentLength = headers.get("content-length");
      if (contentLength !== undefined && /^\d+$/.test(contentLength)) {
        pendingChunk = Number(contentLength);
        parts.push(await reader.readExactly(pendingChunk));
        pendingChunk = 0;
        result.body = parts[0];
      } else {
        while (await reader.fill()) {}
        result.body = reader.buf;
      }
    }
  } catch (err) {
    // Keep bytes received so far so the service worker can resume with Range.
    if (pendingChunk > 0 && reader.buf.length) parts.push(reader.buf.subarray(0, pendingChunk));
    result.body = concatAll(parts);
    result.complete = false;
    result.error = err?.message || String(err);
  }
  return result;
}

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

async function httpRequestOverTunnel({ derpMapURL, derpMap, addr, targetKey, url, method = "GET", headers = [], body = null, followRedirects = true }) {
  let currentURL = String(url);
  let currentMethod = method;
  let currentBody = body;
  const targetOrigin = tcState ? new URL(tcState.targetURL).origin : null;
  for (let redirects = 0; ; redirects++) {
    const u = new URL(currentURL);
    const port = Number(u.port) || (u.protocol === "https:" ? 443 : 80);
    const conn = await tailcatDial({ addr, derpMapURL, derpMap, port, verbose });
    const creds = targetKey && u.origin === targetOrigin ? loadCredentials(targetKey) : null;
    let res;
    try {
      let head = `${currentMethod} ${u.pathname}${u.search} HTTP/1.1\r\nHost: ${u.host}\r\n` +
        `Origin: ${u.origin}\r\nConnection: close\r\nAccept-Encoding: identity\r\n`;
      for (const [name, value] of headers) {
        const lower = name.toLowerCase();
        if (["host", "connection", "accept-encoding", "content-length", "origin", "cookie"].includes(lower)) continue;
        // Never forward browser-cached Basic credentials; the per-target
        // credential (if any) replaces them below.
        if (lower === "authorization" && (/^basic\b/i.test(String(value).trim()) || creds)) continue;
        head += `${name}: ${value}\r\n`;
      }
      if (creds) head += `Authorization: ${basicAuthHeader(creds)}\r\n`;
      const cookieHeader = tunnelCookieHeader(targetKey, currentURL);
      if (cookieHeader) head += `Cookie: ${cookieHeader}\r\n`;
      const hasBody = currentBody && currentBody.length > 0;
      if (hasBody) head += `Content-Length: ${currentBody.length}\r\n`;
      head += "\r\n";
      if (verbose) console.log(`[tailcat http] -> ${currentMethod} ${currentURL}\n${head.trimEnd()}`);
      await conn.write(textEncoder.encode(head));
      if (hasBody) await conn.write(currentBody);
      res = await readResponseOverTunnel(conn);
      storeTunnelCookies(targetKey, currentURL, res.setCookies);
      if (verbose) {
        const resHeaders = [...res.headers, ...res.setCookies.map((v) => ["set-cookie", v])];
        console.log(`[tailcat http] <- ${res.status} ${res.statusText}`, resHeaders);
      }
    } finally {
      conn.close();
    }
    const location = res.headers.get("location");
    if (followRedirects && REDIRECT_STATUS.has(res.status) && location) {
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
      headers: [...res.headers, ...res.setCookies.map((v) => ["set-cookie", v])],
      body: res.body,
      url: currentURL,
      complete: res.complete,
      error: res.error,
    };
  }
}

// --- WebSocket over the tailcat tunnel (shimmed in the proxied iframe) ---

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function bytesToBase64(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function wsBytes(data) {
  if (data instanceof Uint8Array) return data.slice();
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
  }
  return new Uint8Array(data).slice();
}

function encodeWSClientFrame(opcode, payload) {
  const len = payload.length;
  const headerLen = 2 + (len < 126 ? 0 : len < 65536 ? 2 : 8) + 4;
  const out = new Uint8Array(headerLen + len);
  out[0] = 0x80 | opcode;
  let off = 1;
  if (len < 126) {
    out[off++] = 0x80 | len;
  } else if (len < 65536) {
    out[off++] = 0x80 | 126;
    out[off++] = (len >> 8) & 0xff;
    out[off++] = len & 0xff;
  } else {
    out[off++] = 0x80 | 127;
    const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
    dv.setUint32(off, Math.floor(len / 0x100000000), false);
    dv.setUint32(off + 4, len >>> 0, false);
    off += 8;
  }
  const mask = crypto.getRandomValues(new Uint8Array(4));
  out.set(mask, off);
  off += 4;
  for (let i = 0; i < len; i++) out[off + i] = payload[i] ^ mask[i & 3];
  return out;
}

async function openTunnelWebSocket({
  targetKey,
  url,
  protocols = [],
  onopen,
  onmessage,
  onclose,
  onerror,
}) {
  await readyPromise;
  if (!tcState) throw new Error("no target; use ?tc=<address>:<port>");
  const derp = currentDerp();
  if (!validDerpURL(derp)) throw new Error("invalid DERP map URL");
  const dm = await loadDERPMap(derp).catch(() => null);
  const u = new URL(url);
  const port = Number(u.port) || (u.protocol === "https:" ? 443 : 80);
  const conn = await tailcatDial({
    addr: tcState.addr,
    derpMapURL: derp,
    derpMap: dm,
    port,
    verbose,
  });

  let selectedProtocol = "";
  const reader = new TunnelReader(conn);
  try {
    const key = bytesToBase64(crypto.getRandomValues(new Uint8Array(16)));
    const cookieHeader = tunnelCookieHeader(targetKey, u.href);
    let req = `GET ${u.pathname}${u.search} HTTP/1.1\r\nHost: ${u.host}\r\n` +
      `Upgrade: websocket\r\nConnection: Upgrade\r\n` +
      `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n` +
      `Origin: ${u.origin}\r\n`;
    if (protocols.length) req += `Sec-WebSocket-Protocol: ${protocols.join(", ")}\r\n`;
    const wsCreds = targetKey && tcState && u.origin === new URL(tcState.targetURL).origin
      ? loadCredentials(targetKey)
      : null;
    if (wsCreds) req += `Authorization: ${basicAuthHeader(wsCreds)}\r\n`;
    if (cookieHeader) req += `Cookie: ${cookieHeader}\r\n`;
    req += "\r\n";
    if (verbose) console.log(`[tailcat ws] -> ${u.href}\n${req.trimEnd()}`);
    await conn.write(textEncoder.encode(req));

    const head = textDecoder.decode(await reader.readUntil(new Uint8Array([13, 10, 13, 10])));
    const lines = head.split("\r\n");
    const match = /^HTTP\/1\.[01] (\d{3})(?: (.*))?$/.exec(lines[0]);
    if (!match) throw new Error(`unexpected WebSocket handshake response: ${lines[0]}`);
    if (Number(match[1]) !== 101) throw new Error(`WebSocket handshake failed: HTTP ${match[1]}`);
    const headers = new Map();
    const setCookies = [];
    for (const line of lines.slice(1)) {
      const idx = line.indexOf(":");
      if (idx <= 0) continue;
      const name = line.slice(0, idx).trim().toLowerCase();
      const value = line.slice(idx + 1).trim();
      if (name === "set-cookie") setCookies.push(value);
      headers.set(name, value);
    }
    if ((headers.get("upgrade") || "").toLowerCase() !== "websocket") {
      throw new Error("WebSocket handshake missing Upgrade: websocket");
    }
    const expectedAccept = bytesToBase64(sha1(textEncoder.encode(key + WS_GUID)));
    if (headers.get("sec-websocket-accept") !== expectedAccept) {
      throw new Error("WebSocket handshake accept mismatch");
    }
    const protoHeader = headers.get("sec-websocket-protocol");
    if (protoHeader) {
      if (!protocols.includes(protoHeader)) throw new Error(`WebSocket protocol not requested: ${protoHeader}`);
      selectedProtocol = protoHeader;
    }
    storeTunnelCookies(targetKey, u.href, setCookies);
    if (verbose) console.log(`[tailcat ws] <- 101 ${u.href}`, headers);
  } catch (err) {
    try { conn.close(); } catch {}
    throw err;
  }

  let closed = false;
  let closeFrameSent = false;
  let closeReceived = false;
  let closeTimer = 0;
  let writeChain = Promise.resolve();
  let buf = reader.buf;
  reader.buf = new Uint8Array(0);
  let fragments = null;
  let fragmentOpcode = 0;

  const finish = (code, reason, wasClean) => {
    if (closed) return;
    closed = true;
    if (closeTimer) clearTimeout(closeTimer);
    try { conn.close(); } catch {}
    try { onclose?.(code, reason, wasClean); } catch {}
  };

  const fail = (err) => {
    if (closed) return;
    try { onerror?.(err?.message || String(err)); } catch {}
    finish(1006, "", false);
  };

  const enqueueFrame = (opcode, payload) => {
    const frame = encodeWSClientFrame(opcode, payload);
    writeChain = writeChain.then(() => conn.write(frame)).catch((err) => { fail(err); });
    return writeChain;
  };

  const sendCloseFrame = (code, reason) => {
    if (closeFrameSent) return;
    closeFrameSent = true;
    let payload;
    if (code === undefined || code === null) {
      payload = new Uint8Array(0);
    } else {
      const reasonBytes = textEncoder.encode(String(reason || ""));
      const n = Math.min(reasonBytes.length, 123);
      payload = new Uint8Array(2 + n);
      payload[0] = (code >> 8) & 0xff;
      payload[1] = code & 0xff;
      payload.set(reasonBytes.subarray(0, n), 2);
    }
    enqueueFrame(8, payload);
  };

  const deliverMessage = (opcode, payload) => {
    try {
      if (opcode === 1) onmessage?.(textDecoder.decode(payload), false);
      else onmessage?.(payload, true);
    } catch {}
  };

  const handleFrame = (fin, opcode, payload) => {
    if (opcode === 8) {
      closeReceived = true;
      let code = 1005;
      let reason = "";
      if (payload.length >= 2) {
        code = (payload[0] << 8) | payload[1];
        reason = textDecoder.decode(payload.subarray(2));
      }
      if (!closeFrameSent) {
        sendCloseFrame(code === 1005 ? undefined : code, reason);
        writeChain.then(() => finish(code, reason, true));
      } else {
        finish(code, reason, true);
      }
      return;
    }
    if (opcode === 9) {
      enqueueFrame(10, payload);
      return;
    }
    if (opcode === 10) return;
    if (opcode === 0) {
      if (!fragments) return fail(new Error("unexpected WebSocket continuation frame"));
      fragments.push(payload);
      if (fin) {
        const op = fragmentOpcode;
        const full = concatAll(fragments);
        fragments = null;
        fragmentOpcode = 0;
        deliverMessage(op, full);
      }
      return;
    }
    if (opcode === 1 || opcode === 2) {
      if (fragments) return fail(new Error("unexpected WebSocket data frame during fragmentation"));
      if (fin) deliverMessage(opcode, payload);
      else { fragments = [payload]; fragmentOpcode = opcode; }
      return;
    }
    fail(new Error(`unsupported WebSocket opcode ${opcode}`));
  };

  const processFrames = () => {
    while (!closed && !closeReceived) {
      if (buf.length < 2) return;
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = !!(b0 & 0x80);
      const opcode = b0 & 0x0f;
      const masked = !!(b1 & 0x80);
      let len = b1 & 0x7f;
      let off = 2;
      if (b0 & 0x70) return fail(new Error("WebSocket RSV bits set"));
      if (len === 126) {
        if (buf.length < 4) return;
        len = (buf[2] << 8) | buf[3];
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        const big = dv.getBigUint64(2, false);
        if (big > BigInt(Number.MAX_SAFE_INTEGER)) return fail(new Error("WebSocket frame too large"));
        len = Number(big);
        off = 10;
      }
      let mask = null;
      if (masked) {
        if (buf.length < off + 4) return;
        mask = buf.slice(off, off + 4);
        off += 4;
      }
      if (buf.length < off + len) return;
      const payload = buf.slice(off, off + len);
      buf = buf.slice(off + len);
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      handleFrame(fin, opcode, payload);
    }
  };

  const handle = {
    protocol: selectedProtocol,
    sendText(text) {
      if (!closed) enqueueFrame(1, textEncoder.encode(String(text)));
    },
    sendBinary(bytes) {
      if (!closed) enqueueFrame(2, wsBytes(bytes));
    },
    close(code, reason) {
      if (closed || closeFrameSent) return;
      sendCloseFrame(code, reason);
      closeTimer = setTimeout(() => finish(1006, "", false), 5000);
    },
  };

  try { onopen?.(selectedProtocol, handle); } catch {}
  processFrames();
  (async () => {
    try {
      while (!closed) {
        const chunk = await conn.read();
        if (closed) break;
        if (chunk === null) {
          fail(new Error("WebSocket connection closed"));
          break;
        }
        buf = concatBytes(buf, chunk);
        processFrames();
      }
    } catch (err) {
      fail(err);
    }
  })();
  return handle;
}

window.__tailcatWS = {
  open(opts) {
    return openTunnelWebSocket(opts);
  },
};

// --- Service worker bridge ---

async function ensureBrowserServiceWorker() {
  if (!("serviceWorker" in navigator)) throw new Error("Service workers are not available");
  for (const existing of await navigator.serviceWorker.getRegistrations()) {
    if (new URL(existing.scope).pathname !== "/") {
      await existing.unregister().catch(() => {});
    }
  }
  const reg = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
  const targetInfo = tcState ? {
    target: targetKeyOf(tcState),
    origin: new URL(tcState.targetURL).origin,
  } : { target: null, origin: null };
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
  (reg.active || worker)?.postMessage({ type: "page-ready", ...targetInfo });
}

async function tunnelFetch(request) {
  await readyPromise;
  if (!tcState) throw new Error("no target; use ?tc=<address>:<port>");
  const derp = currentDerp();
  if (!validDerpURL(derp)) throw new Error("invalid DERP map URL");
  const mapURL = derp;
  const dm = await loadDERPMap(mapURL).catch(() => null);
  const target = new URL(tcState.targetURL);
  const reqURL = new URL(request.url, location.href);
  const url = reqURL.origin === location.origin
    ? target.origin + reqURL.pathname + reqURL.search
    : reqURL.toString();
  const res = await httpRequestOverTunnel({
    derpMapURL: mapURL,
    derpMap: dm,
    addr: tcState.addr,
    targetKey: targetKeyOf(tcState),
    url,
    method: request.method,
    headers: request.headers || [],
    body: request.body || null,
    followRedirects: request.followRedirects !== false,
  });
  if (res.status === 401 && (request.destination === "iframe" || request.destination === "document")) {
    promptForCredentials();
  }
  return {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
    body: res.body,
    url: res.url,
    complete: res.complete,
    error: res.error,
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

function warmTailcat(tc) {
  const derp = currentDerp();
  if (!validDerpURL(derp)) return;
  loadDERPMap(derp)
    .then((derpMap) => tailcatWarm({ addr: tc.addr, derpMapURL: derp, derpMap, verbose }))
    .catch((err) => { if (verbose) console.log("[tailcat] warm failed", err?.message || String(err)); });
}

async function pingAddress(tc) {
  const derp = currentDerp();
  if (!validDerpURL(derp)) throw new Error("Enter a valid DERP map URL in settings.");
  await readyPromise;
  const dm = await loadDERPMap(derp).catch(() => null);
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
  warmTailcat(tc);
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

// --- Per-target Basic auth dialog ---

function promptForCredentials() {
  const dialog = $("auth-dialog");
  if (!tcState || dialog.open) return;
  const creds = loadCredentials(targetKeyOf(tcState));
  $("auth-target").textContent = `127.0.0.1:${tcState.port}`;
  $("auth-username").value = creds ? creds.username : "";
  $("auth-password").value = "";
  dialog.showModal();
  if (creds) $("auth-password").focus();
  else $("auth-username").focus();
}

$("auth-form").addEventListener("submit", (e) => {
  e.preventDefault();
  if (!tcState) return;
  saveCredentials(targetKeyOf(tcState), {
    username: $("auth-username").value,
    password: $("auth-password").value,
  });
  $("auth-dialog").close();
  try {
    $("browser-frame").contentWindow.location.reload();
  } catch {
    const target = new URL(tcState.targetURL);
    $("browser-frame").src = target.pathname + target.search + target.hash;
  }
});

$("auth-cancel").addEventListener("click", () => {
  $("auth-dialog").close();
});

$("auth-dialog").addEventListener("close", () => {
  $("auth-password").value = "";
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

// --- Boot ---

function boot() {
  window.tcDemo.ready = true;
  resolveReady();
  const derp = currentDerp();
  if (validDerpURL(derp)) loadDERPMap(derp).catch(() => {});
}

boot();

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
