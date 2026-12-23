// Service worker scoped to the whole origin. It hijacks requests made by
// the in-page browser iframe (whose URI path mirrors the target path, like
// an nginx reverse proxy) and forwards them to the page, which sends the
// HTTP request through the tailcat tunnel.
//
// Static GET responses are cached in Cache Storage (the browser cache),
// honoring response cache headers (with a default TTL when absent).
// Responses referencing the target origin (http://127.0.0.1:<port>) are
// rewritten to this origin so the service worker intercepts them too.

import { targetKeyFromAddr } from "./tailcat/addr.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const SKIP_HEADERS = new Set([
  "connection",
  "content-encoding",
  "content-length",
  "content-security-policy",
  "keep-alive",
  "set-cookie",
  "transfer-encoding",
  "upgrade",
  "www-authenticate",
  "x-frame-options",
]);

const CACHE_NAME = "tailcat-static-v1";
const DEFAULT_STATIC_TTL = 3600;
const EXPIRES_HEADER = "x-tailcat-cache-expires";
const STATIC_TYPE_PATTERNS = [
  /^text\/css\b/i,
  /^text\/javascript\b/i,
  /^application\/javascript\b/i,
  /^application\/x-javascript\b/i,
  /^application\/wasm\b/i,
  /^image\//i,
  /^font\//i,
  /^application\/font/i,
  /^audio\//i,
  /^video\//i,
  /^application\/manifest\+json\b/i,
];

const proxiedClients = new Set();
let pageClientId = null;
let targetState = { key: null, origin: null };

self.addEventListener("message", (event) => {
  const data = event.data;
  if (data?.type === "page-ready") {
    if (event.source?.id) pageClientId = event.source.id;
    if (typeof data.target === "string" && data.target) targetState.key = data.target;
    if (typeof data.origin === "string" && data.origin) targetState.origin = data.origin;
  }
});

async function pageClient() {
  const all = await clients.matchAll({ type: "window", includeUncontrolled: true });
  if (pageClientId) {
    const known = all.find((c) => c.id === pageClientId);
    if (known) return known;
  }
  return all.find((c) => c.frameType === "top-level") ||
    all.find((c) => !proxiedClients.has(c.id)) ||
    all[0] || null;
}

function parseTCParam(raw) {
  const match = /^(tc[^/:?#]+)(?::(\d*))?([/?#].*)?$/.exec(String(raw || "").trim());
  if (!match) return null;
  const portText = match[2] ?? "";
  const port = portText === "" ? 8080 : Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { key: targetKeyFromAddr(match[1], port), origin: `http://127.0.0.1:${port}` };
}

let lastClientURL = null;
let lastClientTarget = null;

async function currentTarget() {
  const client = await pageClient();
  if (client?.url) {
    if (client.url === lastClientURL) return lastClientTarget;
    lastClientURL = client.url;
    lastClientTarget = null;
    try {
      const u = new URL(client.url);
      lastClientTarget = parseTCParam(u.searchParams.get("tc"));
    } catch {}
    if (lastClientTarget) {
      targetState = lastClientTarget;
      return targetState;
    }
  }
  if (targetState.key && targetState.origin) return targetState;
  return null;
}

async function fetchViaPage(payload) {
  const client = await pageClient();
  if (!client) return { error: "demo page is not open" };
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    // Exceeds the tunnel dial budget (60s meow + 15s keys + 15s TCP dial).
    const timer = setTimeout(() => resolve({ error: "timed out waiting for the tunnel" }), 120_000);
    port1.onmessage = (e) => {
      clearTimeout(timer);
      resolve(e.data);
    };
    port1.start();
    client.postMessage({ type: "tunnel-fetch", request: payload }, [port2]);
  });
}

const MAX_TUNNEL_ATTEMPTS = 4;
const RETRYABLE_ERROR = /remote close|connection closed|closed|reset|eof|broken pipe/i;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function concatBytes(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function responseHeader(headers, name) {
  for (const [key, value] of headers || []) {
    if (String(key).toLowerCase() === name) return value;
  }
  return null;
}

async function fetchResilient(req, payload) {
  const canResume = req.method === "GET" && !req.headers.has("range");
  let accumulated = null;
  let base = null;
  let lastError = "no response";
  let rangeUnsupported = false;

  for (let attempt = 0; attempt < MAX_TUNNEL_ATTEMPTS; attempt++) {
    if (attempt > 0) await sleep(Math.min(800, 100 * 2 ** (attempt - 1)));
    let requestPayload = payload;
    let sentRange = false;
    if (canResume && accumulated?.length > 0 && !rangeUnsupported) {
      const extra = [["range", `bytes=${accumulated.length}-`]];
      const validator = responseHeader(base?.headers, "etag") ||
        responseHeader(base?.headers, "last-modified");
      if (validator) extra.push(["if-range", validator]);
      requestPayload = { ...payload, headers: [...payload.headers, ...extra] };
      sentRange = true;
    }

    const res = await fetchViaPage(requestPayload);
    if (!res || (res.error && res.status == null)) {
      lastError = res?.error || "no response";
      if (!RETRYABLE_ERROR.test(lastError)) return { error: lastError };
      continue;
    }

    const incoming = res.body ? new Uint8Array(res.body) : new Uint8Array(0);
    if (sentRange && res.status === 416) {
      rangeUnsupported = true;
      accumulated = null;
      base = null;
      lastError = "range not satisfiable";
      continue;
    }
    if (sentRange && res.status === 206) {
      const match = /^bytes (\d+)-/.exec(responseHeader(res.headers, "content-range") || "");
      if (!match || Number(match[1]) !== accumulated.length) {
        rangeUnsupported = true;
        accumulated = null;
        base = null;
        lastError = "unexpected content-range";
        continue;
      }
      accumulated = concatBytes(accumulated, incoming);
    } else {
      if (sentRange) rangeUnsupported = true;
      base = {
        status: res.status,
        statusText: res.statusText || "",
        headers: res.headers || [],
        url: res.url,
      };
      accumulated = incoming;
    }

    if (res.complete !== false) {
      return {
        status: base.status,
        statusText: base.statusText,
        headers: base.headers,
        url: base.url,
        body: accumulated,
        complete: true,
      };
    }

    lastError = res.error || "tunnel connection closed";
    if (accumulated.length === 0) {
      base = null;
      accumulated = null;
    }
  }
  return { error: lastError };
}

function shimScript(finalURL, targetKey) {
  return `(() => {
  const TARGET = new URL(${JSON.stringify(finalURL)});
  const TARGET_KEY = ${JSON.stringify(targetKey || "")};
  const SELF_ORIGIN = location.origin;
  function rewrite(input) {
    if (input == null) return input;
    let raw = null;
    if (typeof input === "string") raw = input;
    else if (typeof URL !== "undefined" && input instanceof URL) raw = input.href;
    else if (typeof Request !== "undefined" && input instanceof Request) raw = input.url;
    if (raw == null) return input;
    let u;
    try { u = new URL(raw, document.baseURI); } catch { return input; }
    if (u.origin === TARGET.origin) return SELF_ORIGIN + u.pathname + u.search + u.hash;
    return input;
  }
  const nativeFetch = window.fetch;
  window.fetch = function (input, init) {
    const rewritten = rewrite(input);
    if (rewritten === input) return nativeFetch.call(this, input, init);
    if (typeof Request !== "undefined" && input instanceof Request) {
      return nativeFetch.call(this, new Request(rewritten, input), init);
    }
    return nativeFetch.call(this, rewritten, init);
  };
  const nativeOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    return nativeOpen.call(this, method, rewrite(url), ...rest);
  };
  if (navigator.sendBeacon) {
    const nativeBeacon = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = function (url, data) {
      return nativeBeacon(rewrite(url), data);
    };
  }
  if (window.EventSource) {
    const NativeEventSource = window.EventSource;
    window.EventSource = function (url, config) {
      return new NativeEventSource(rewrite(url), config);
    };
    window.EventSource.prototype = NativeEventSource.prototype;
  }
  const NativeWebSocket = window.WebSocket;
  function parseWSProtocols(value) {
    if (value === undefined || value === null) return [];
    let list;
    if (typeof value === "string") list = [value];
    else if (typeof value === "object" && typeof value[Symbol.iterator] === "function") list = Array.from(value);
    else throw new TypeError("WebSocket protocols must be a string or array");
    const out = [];
    for (const p of list) {
      if (typeof p !== "string" || !/^[!#$%&'*+.^_0-9A-Za-z|~\\x60-]+$/.test(p)) {
        throw new DOMException("Invalid WebSocket subprotocol", "SyntaxError");
      }
      if (out.includes(p)) throw new DOMException("Duplicate WebSocket subprotocol", "SyntaxError");
      out.push(p);
    }
    return out;
  }
  class TailcatWebSocket extends EventTarget {
    constructor(url, protocols) {
      super();
      const rawUrl = String(url);
      let u;
      try { u = new URL(rawUrl); } catch { throw new DOMException("Invalid WebSocket URL", "SyntaxError"); }
      if (u.protocol !== "ws:" && u.protocol !== "wss:") {
        throw new DOMException("Invalid WebSocket scheme", "SyntaxError");
      }
      const protoList = parseWSProtocols(protocols);
      this.url = rawUrl;
      this.readyState = 0;
      this.protocol = "";
      this.extensions = "";
      this.binaryType = "blob";
      this.bufferedAmount = 0;
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this.onclose = null;
      this._handle = null;
      this._closeCode = undefined;
      this._closeReason = undefined;
      const proxy = u.host === TARGET.host || u.host === location.host;
      if (!proxy) {
        return protocols === undefined
          ? new NativeWebSocket(rawUrl)
          : new NativeWebSocket(rawUrl, protocols);
      }
      const api = (() => {
        try {
          const top = window.top;
          return top && top.__tailcatWS ? top.__tailcatWS : null;
        } catch {
          return null;
        }
      })();
      if (!api || !TARGET_KEY) {
        queueMicrotask(() => this._fail(new Error("tunnel WebSocket unavailable")));
        return;
      }
      const targetURL = TARGET.origin + u.pathname + u.search;
      Promise.resolve(api.open({
        targetKey: TARGET_KEY,
        url: targetURL,
        protocols: protoList,
        onopen: (protocol, handle) => {
          if (this.readyState !== 0) {
            try { handle.close(this._closeCode, this._closeReason); } catch {}
            return;
          }
          this._handle = handle;
          this.protocol = protocol || "";
          this.readyState = 1;
          this._emit("open", new Event("open"));
        },
        onmessage: (data, binary) => {
          if (this.readyState === 3) return;
          let msgData = data;
          if (binary) {
            const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
            const copy = new Uint8Array(bytes.length);
            copy.set(bytes);
            msgData = this.binaryType === "arraybuffer" ? copy.buffer : new Blob([copy]);
          }
          this._emit("message", new MessageEvent("message", { data: msgData, origin: TARGET.origin }));
        },
        onclose: (code, reason, wasClean) => {
          if (this.readyState === 3) return;
          this.readyState = 3;
          this._emit("close", new CloseEvent("close", { code, reason, wasClean }));
        },
        onerror: () => {
          this._emit("error", new Event("error"));
        },
      })).then((handle) => {
        if (!this._handle) this._handle = handle;
      }).catch((err) => {
        this._fail(err);
      });
    }
    _emit(type, ev) {
      const handler = this["on" + type];
      if (typeof handler === "function") {
        try { handler.call(this, ev); } catch (err) { setTimeout(() => { throw err; }, 0); }
      }
      this.dispatchEvent(ev);
    }
    _fail() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this._emit("error", new Event("error"));
      this._emit("close", new CloseEvent("close", { code: 1006, reason: "", wasClean: false }));
    }
    send(data) {
      if (this.readyState === 0) throw new DOMException("WebSocket is not open", "InvalidStateError");
      if (this.readyState !== 1 || !this._handle) return;
      if (typeof data === "string") {
        this._handle.sendText(data);
      } else if (typeof Blob !== "undefined" && data instanceof Blob) {
        const handle = this._handle;
        data.arrayBuffer().then((ab) => {
          if (this._handle === handle && this.readyState === 1) handle.sendBinary(new Uint8Array(ab));
        }).catch(() => this._emit("error", new Event("error")));
      } else {
        let bytes;
        if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
        else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        else throw new TypeError("Unsupported WebSocket send data");
        this._handle.sendBinary(bytes);
      }
    }
    close(code, reason) {
      const c = code === undefined ? undefined : Number(code);
      const r = reason === undefined ? "" : String(reason);
      if (c !== undefined && (!Number.isInteger(c) || (c !== 1000 && !(c >= 3000 && c <= 4999)))) {
        throw new DOMException("Invalid close code", "InvalidAccessError");
      }
      if (new TextEncoder().encode(r).length > 123) {
        throw new DOMException("Close reason too long", "SyntaxError");
      }
      this._closeCode = c;
      this._closeReason = r;
      if (this.readyState >= 2) return;
      this.readyState = 2;
      if (this._handle) {
        try { this._handle.close(c, r); } catch {}
      }
    }
  }
  for (const [k, v] of [["CONNECTING", 0], ["OPEN", 1], ["CLOSING", 2], ["CLOSED", 3]]) {
    TailcatWebSocket[k] = v;
    TailcatWebSocket.prototype[k] = v;
  }
  window.WebSocket = TailcatWebSocket;
  const URL_ATTRS = new Set(["src", "href", "srcset", "action", "poster", "data"]);
  const nativeSetAttribute = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name, value) {
    if (URL_ATTRS.has(String(name).toLowerCase()) && typeof value === "string") {
      value = rewrite(value);
    }
    return nativeSetAttribute.call(this, name, value);
  };
  for (const [proto, prop] of [[HTMLImageElement, "src"], [HTMLScriptElement, "src"], [HTMLLinkElement, "href"], [HTMLAnchorElement, "href"], [HTMLFormElement, "action"]]) {
    const desc = Object.getOwnPropertyDescriptor(proto.prototype, prop);
    if (!desc || !desc.set) continue;
    Object.defineProperty(proto.prototype, prop, {
      get: desc.get,
      set(value) { desc.set.call(this, typeof value === "string" ? rewrite(value) : value); },
      configurable: true,
      enumerable: desc.enumerable,
    });
  }
  const nativePush = history.pushState;
  history.pushState = function (state, title, url) {
    return nativePush.call(this, state, title, typeof url === "string" ? rewrite(url) : url);
  };
  const nativeReplace = history.replaceState;
  history.replaceState = function (state, title, url) {
    return nativeReplace.call(this, state, title, typeof url === "string" ? rewrite(url) : url);
  };
  function cookieHref() {
    return TARGET.origin + location.pathname + location.search;
  }
  function cookieAPI() {
    try {
      const top = window.top;
      return top && top.__tailcatCookies ? top.__tailcatCookies : null;
    } catch {
      return null;
    }
  }
  try {
    const nativeCookie = Object.getOwnPropertyDescriptor(Document.prototype, "cookie");
    Object.defineProperty(Document.prototype, "cookie", {
      configurable: true,
      enumerable: nativeCookie ? nativeCookie.enumerable : true,
      get() {
        const api = cookieAPI();
        return api && TARGET_KEY ? api.get(TARGET_KEY, cookieHref()) : "";
      },
      set(value) {
        const api = cookieAPI();
        if (api && TARGET_KEY) api.set(TARGET_KEY, cookieHref(), String(value));
      },
    });
  } catch {}
})();`;
}

function rewriteText(text, targetOrigin, selfOrigin) {
  if (!targetOrigin || targetOrigin === selfOrigin) return text;
  let out = text.split(targetOrigin).join(selfOrigin);
  const escapedTarget = targetOrigin.replaceAll("/", "\\/");
  const escapedSelf = selfOrigin.replaceAll("/", "\\/");
  if (escapedTarget !== targetOrigin) out = out.split(escapedTarget).join(escapedSelf);
  const encTarget = encodeURIComponent(targetOrigin);
  const encSelf = encodeURIComponent(selfOrigin);
  if (encTarget !== targetOrigin) out = out.split(encTarget).join(encSelf);
  return out;
}

function rewriteHTML(html, finalURL, targetOrigin, selfOrigin, targetKey) {
  let out = rewriteText(html, targetOrigin, selfOrigin);
  const headTags = `<script>${shimScript(finalURL, targetKey)}</script>`;
  if (/<head(\s[^>]*)?>/i.test(out)) {
    return out.replace(/<head(\s[^>]*)?>/i, (m) => m + headTags);
  }
  return headTags + out;
}

// Responses synthesized from the tunnel live under the app origin, so their
// paths can collide with the app's own assets (e.g. /app.js, /style.css).
// Never let the browser HTTP cache store them under the app origin; static
// caching is handled explicitly via Cache Storage.
function browserSafeHeaders(headers) {
  const out = new Headers(headers);
  out.set("cache-control", "no-store");
  out.delete("expires");
  return out;
}

function errorResponse(message, status = 502) {
  const html = `<!doctype html><meta charset="utf-8"><title>tunnel error: ${escapeHTML(message)}</title>` +
    `<body style="font-family:system-ui;padding:1.5rem;color:#a12525">` +
    `<h1 style="font-size:1.1rem">Tunnel request failed</h1><p>${escapeHTML(message)}</p>`;
  return new Response(html, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function escapeHTML(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[c]);
}

function isStaticContentType(contentType) {
  return STATIC_TYPE_PATTERNS.some((re) => re.test(contentType || ""));
}

function parseCacheControl(value) {
  const out = new Map();
  for (const part of String(value || "").split(",")) {
    const [rawName, ...rest] = part.trim().split("=");
    if (!rawName) continue;
    out.set(rawName.trim().toLowerCase(), rest.join("=").trim().replace(/^"|"$/g, ""));
  }
  return out;
}

function cacheDecision(status, headers) {
  if (status !== 200) return null;
  const contentType = headers.get("content-type") || "";
  if (!isStaticContentType(contentType)) return null;
  if (headers.has("set-cookie")) return null;
  const cc = parseCacheControl(headers.get("cache-control"));
  if (cc.has("no-store") || cc.has("private") || cc.has("no-cache")) return null;
  const vary = (headers.get("vary") || "").trim();
  if (vary === "*" || vary.split(",").some((v) => v.trim() === "*")) return null;
  let ttl = null;
  for (const key of ["s-maxage", "max-age"]) {
    if (cc.has(key)) {
      const n = Number(cc.get(key));
      if (Number.isFinite(n)) ttl = n;
      break;
    }
  }
  if (ttl === null && headers.has("expires")) {
    const exp = Date.parse(headers.get("expires"));
    if (Number.isFinite(exp)) ttl = (exp - Date.now()) / 1000;
  }
  if (ttl === null) ttl = DEFAULT_STATIC_TTL;
  if (!(ttl > 0)) return null;
  return { ttlSeconds: ttl };
}

function cacheKeyRequest(targetKey, requestURL) {
  const u = new URL(requestURL);
  const keyURL = new URL(
    `/__tailcat_cache/${encodeURIComponent(targetKey)}${u.pathname}${u.search}`,
    self.location.origin,
  );
  return new Request(keyURL, { method: "GET" });
}

async function cacheLookup(target, request) {
  if (!target) return null;
  let cache;
  try {
    cache = await caches.open(CACHE_NAME);
  } catch {
    return null;
  }
  const key = cacheKeyRequest(target.key, request.url);
  const cached = await cache.match(key);
  if (!cached) return null;
  const expires = Number(cached.headers.get(EXPIRES_HEADER) || 0);
  if (!expires || Date.now() > expires) {
    await cache.delete(key).catch(() => {});
    return null;
  }
  const headers = browserSafeHeaders(cached.headers);
  headers.delete(EXPIRES_HEADER);
  headers.set("X-Tailcat-Cache", "HIT");
  const body = await cached.arrayBuffer();
  return new Response(body, {
    status: cached.status,
    statusText: cached.statusText,
    headers,
  });
}

async function cacheStore(target, request, { status, statusText, headers, payload, decision }) {
  if (!target || !decision) return null;
  let cache;
  try {
    cache = await caches.open(CACHE_NAME);
  } catch {
    return null;
  }
  const storedHeaders = new Headers(headers);
  storedHeaders.delete("x-tailcat-cache");
  if (!storedHeaders.has("cache-control") && !storedHeaders.has("expires")) {
    storedHeaders.set("cache-control", `public, max-age=${Math.floor(decision.ttlSeconds)}`);
  }
  storedHeaders.set(EXPIRES_HEADER, String(Date.now() + decision.ttlSeconds * 1000));
  const key = cacheKeyRequest(target.key, request.url);
  try {
    await cache.put(key, new Response(payload.slice(), { status, statusText, headers: storedHeaders }));
  } catch {
    return null;
  }
  return storedHeaders;
}

async function handle(req) {
  const target = await currentTarget();
  const cacheableRequest = req.method === "GET" &&
    !req.headers.has("range") &&
    req.destination !== "document" &&
    req.destination !== "iframe";

  if (cacheableRequest) {
    const hit = await cacheLookup(target, req);
    if (hit) return hit;
  }

  const body = req.method === "GET" || req.method === "HEAD"
    ? null
    : new Uint8Array(await req.arrayBuffer());
  const res = await fetchResilient(req, {
    url: req.url,
    method: req.method,
    headers: [...req.headers],
    body,
    destination: req.destination,
    followRedirects: false,
  });
  if (!res || res.error) return errorResponse(res?.error || "no response");

  let targetOrigin = target?.origin || null;
  try {
    if (res.url) targetOrigin = new URL(res.url).origin;
  } catch {}
  const selfOrigin = self.location.origin;

  const headers = new Headers();
  for (const [name, value] of res.headers || []) {
    const lower = name.toLowerCase();
    if (SKIP_HEADERS.has(lower)) continue;
    if (lower === "location" || lower === "content-location") {
      headers.set(name, rewriteText(value, targetOrigin, selfOrigin));
    } else {
      headers.set(name, value);
    }
  }
  let payload = res.body ? new Uint8Array(res.body) : new Uint8Array(0);
  const contentType = headers.get("content-type") || "";
  const lowerType = contentType.toLowerCase();
  if (lowerType.includes("text/html")) {
    const html = rewriteHTML(decoder.decode(payload), res.url || req.url, targetOrigin, selfOrigin, target?.key);
    payload = encoder.encode(html);
    headers.set("cache-control", "no-store");
  } else if (lowerType.startsWith("text/css")) {
    const css = rewriteText(decoder.decode(payload), targetOrigin, selfOrigin);
    payload = encoder.encode(css);
  } else if (lowerType.includes("javascript") || lowerType.includes("ecmascript")) {
    const js = rewriteText(decoder.decode(payload), targetOrigin, selfOrigin);
    payload = encoder.encode(js);
  }

  const decision = cacheableRequest ? cacheDecision(res.status, headers) : null;
  if (decision) {
    const storedHeaders = await cacheStore(target, req, {
      status: res.status,
      statusText: res.statusText || "",
      headers,
      payload,
      decision,
    });
    if (storedHeaders) {
      // Return the stored representation (with default cache header added).
      const outHeaders = browserSafeHeaders(storedHeaders);
      outHeaders.delete(EXPIRES_HEADER);
      outHeaders.set("X-Tailcat-Cache", "MISS");
      return new Response(payload, {
        status: res.status,
        statusText: res.statusText || "",
        headers: outHeaders,
      });
    }
  }
  if (cacheableRequest && isStaticContentType(contentType)) {
    headers.set("X-Tailcat-Cache", "MISS");
  }
  return new Response(payload, {
    status: res.status,
    statusText: res.statusText || "",
    headers: browserSafeHeaders(headers),
  });
}

async function isProxiedClient(clientId) {
  if (!clientId) return false;
  if (proxiedClients.has(clientId)) return true;
  try {
    const client = await clients.get(clientId);
    if (client && client.frameType === "nested") {
      proxiedClients.add(clientId);
      return true;
    }
  } catch {}
  return false;
}

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (event.request.destination === "iframe") {
    if (event.resultingClientId) proxiedClients.add(event.resultingClientId);
    event.respondWith(handle(event.request));
    return;
  }
  event.respondWith((async () => {
    if (event.clientId && await isProxiedClient(event.clientId)) {
      return handle(event.request);
    }
    return fetch(event.request);
  })());
});
