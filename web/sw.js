// Service worker scoped to the whole origin. It hijacks requests made by
// the in-page browser iframe (whose URI path mirrors the target path, like
// an nginx reverse proxy) and forwards them to the demo page, which sends
// the HTTP request through the tailcat DERP tunnel.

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
  "x-frame-options",
]);

const proxiedClients = new Set();
let pageClientId = null;

self.addEventListener("message", (event) => {
  if (event.data?.type === "page-ready" && event.source?.id) {
    pageClientId = event.source.id;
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

async function fetchViaPage(payload) {
  const client = await pageClient();
  if (!client) return { error: "demo page is not open" };
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    const timer = setTimeout(() => resolve({ error: "timed out waiting for the tunnel" }), 30_000);
    port1.onmessage = (e) => {
      clearTimeout(timer);
      resolve(e.data);
    };
    port1.start();
    client.postMessage({ type: "tunnel-fetch", request: payload }, [port2]);
  });
}

function shimScript(finalURL) {
  return `(() => {
  const TARGET = new URL(${JSON.stringify(finalURL)});
  function rewrite(input) {
    if (input == null) return input;
    let raw = null;
    if (typeof input === "string") raw = input;
    else if (typeof URL !== "undefined" && input instanceof URL) raw = input.href;
    else if (typeof Request !== "undefined" && input instanceof Request) raw = input.url;
    if (raw == null) return input;
    let u;
    try { u = new URL(raw, document.baseURI); } catch { return input; }
    if (u.origin === TARGET.origin) return u.pathname + u.search + u.hash;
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
})();`;
}

function rewriteHTML(html, finalURL) {
  const headTags = `<script>${shimScript(finalURL)}</script>`;
  if (/<head(\s[^>]*)?>/i.test(html)) {
    return html.replace(/<head(\s[^>]*)?>/i, (m) => m + headTags);
  }
  return headTags + html;
}

function errorResponse(message, status = 502) {
  const html = `<!doctype html><meta charset="utf-8"><title>tunnel error</title>` +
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

async function handle(req) {
  const body = req.method === "GET" || req.method === "HEAD"
    ? null
    : new Uint8Array(await req.arrayBuffer());
  const res = await fetchViaPage({
    url: req.url,
    method: req.method,
    headers: [...req.headers],
    body,
  });
  if (!res || res.error) return errorResponse(res?.error || "no response");

  const headers = new Headers();
  for (const [name, value] of res.headers || []) {
    if (!SKIP_HEADERS.has(name.toLowerCase())) headers.set(name, value);
  }
  let payload = res.body ? new Uint8Array(res.body) : new Uint8Array(0);
  const contentType = headers.get("content-type") || "";
  if (contentType.toLowerCase().includes("text/html")) {
    const html = rewriteHTML(decoder.decode(payload), res.url || req.url);
    payload = encoder.encode(html);
  }
  return new Response(payload, {
    status: res.status,
    statusText: res.statusText || "",
    headers,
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
