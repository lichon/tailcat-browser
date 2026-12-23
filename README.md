# tailcat browser

A browser-in-the-browser that opens a service on a [tailcat](https://github.com/tailscale/tailcat) endpoint through DERP. All requests from the embedded browser are hijacked by a service worker and sent through the tailcat tunnel. The tailcat client is implemented directly in JavaScript (DERP over WebSocket, WireGuard, user-space TCP), with no WebAssembly.

## Run

```bash
pnpm build     # bundle app.js (esbuild) + copy static files into dist/
pnpm start     # http://127.0.0.1:8080
```

`pnpm dev` builds and starts the server in one step. The server prints its URL on startup; pass `--port` / `--host` to override the defaults (`127.0.0.1:8080`).

`pnpm dev:ws` starts a local WebSocket-only DERP relay (`scripts/localderp.mjs`), a WebSocket test target (`/ws/echo`, `/ws/cookie`, `/ws/ticker` + a browser test page), `tailcat serve`, and the dev server, then opens the target through the dev web app (`--no-open` skips the browser).

### Cloudflare Workers deploy

```bash
pnpm deploy    # build dist/, then pnpm dlx cf@1.1.0 deploy dist
```

`cloudflare.config.ts` defines the `tailcat-browser` assets-only Worker from `dist/`. There is no worker script: everything (including the service worker at `/sw.js`) is served as a static asset. `cf` is fetched on demand by `pnpm dlx`, so the repo has no Cloudflare toolchain (and no `workerd` binary) installed.

Open the page with a target:

```
http://127.0.0.1:8080/?tc=<tailcat address>:<port>
```

`tc` is the `tc…` address printed by `tailcat serve` followed by the port to reach on that endpoint, e.g. `?tc=tcpGFwWC…:8080` (omit the port to default to 8080). The target `http://127.0.0.1:<port>/` is then shown in a full-window iframe. Without a `tc` param, the page shows a centered search-style input where the same `tc…:port` value can be entered; submitting navigates the same tab to `?tc=…` and opens the browser. A **Ping** button on the right side of the input pings the address through its DERP relay and shows the latency.

A settings gear sits at the top-left. Its popup configures the **DERP map URL** only (default `https://tailcat.dev/derpmap.json`, saved in `localStorage`; `?derp=` overrides it, with a missing scheme defaulting to `https://`, e.g. `?derp=derp.example/derpmap.json?x=1`). The map is fetched directly, so a custom map must send CORS headers.

Get a test endpoint:

```bash
tailcat serve --key=new
# 🐈 Server listening with new address: tcpGFwWC…
```

When using a custom DERP map, point the server at the same map so its region resolves:

```bash
tailcat serve --key=new --derpmap-url=https://derp.example/derpmap.json
```

### Custom endpoint path in derpmap.json

Tailcat's Go client always dials `/derp`, but a relay may live at another path. A DERP map node can set `Endpoint` (aliases: `Path`, `URI`) and the JS client connects there instead:

```json
{
  "Regions": {
    "1": {
      "RegionID": 1,
      "RegionCode": "myrelay",
      "Nodes": [
        {
          "Name": "1a",
          "RegionID": 1,
          "HostName": "relay.derp.example",
          "DERPPort": 443,
          "Endpoint": "/api/derp"
        }
      ]
    }
  }
}
```

A missing leading slash is added; an empty or absent `Endpoint` keeps `/derp`.

### Legacy addresses (tailcat ≤ v0.2.0)

Addresses from tailcat v0.2.0 and earlier have no separate disco key (`ServerDiscoPublic`). The JS client only needs the server's WireGuard public key and DERP region for browser traffic, so those addresses work (as do addresses without a pre-shared key). For full features, run an updated server and use its newly printed address.

### Hybrid addresses

Experimental hybrid post-quantum (ML-KEM-768) addresses (`y` flag in the CBOR address) are rejected with a clear error; run `tailcat serve` without `--hybrid`.

### Dev server endpoint

- `/llms.txt` — LLM-friendly project summary.

## How it works

- `web/tailcat/` is the pure-JS tailcat client:
  - `cbor.js` + `addr.js` decode the `tc…` address (CBOR: server public key, optional disco key/PSK, DERP region ID or embedded region) and resolve the DERP node (including custom `Endpoint` paths).
  - `crypto.js` wraps `@noble/hashes`, `@noble/ciphers` and `@noble/curves` for X25519, BLAKE2s, HMAC-BLAKE2s KDFs, ChaCha20-Poly1305 and NaCl box (XSalsa20-Poly1305).
  - `derp.js` speaks the DERP protocol over a browser WebSocket (subprotocol `derp`, `FrameServerKey` → `FrameClientInfo` sealed with NaCl box → packet frames, ping/pong, keepalive).
  - `wireguard.js` implements the WireGuard Noise IKpsk2 handshake (initiator and responder), MAC1/cookie handling, transport encryption and rekeying.
  - `tcp.js` is a minimal user-space IPv6/TCP client (SYN handshake, ordered stream, retransmission, peer flow control, FIN/RST) using tailcat addresses derived from node keys (`fd7a:115c:a1e0::/48`).
  - `client.js` exposes `tailcatPing` and `tailcatDial`, sharing one DERP/WireGuard session per endpoint + DERP map.
- `web/sw.js` is a service worker scoped to `/`. It intercepts every request from the embedded browser iframe (whose URI path mirrors the target path, like an nginx reverse proxy), asks the page to perform the HTTP request over the tunnel with the origin replaced by `http://127.0.0.1:<port>`, and returns the response.
  - **Static cache**: GET responses for static resources (CSS, JS, images, fonts, wasm, media) are stored in the browser Cache Storage. It honors response `Cache-Control`/`Expires` (`no-store`, `private`, `no-cache` are not cached); static responses without cache headers get a default `Cache-Control: public, max-age=3600`. Cache hits are served without tunnel traffic and marked `X-Tailcat-Cache: HIT` (misses `MISS`). The cache is scoped per tailcat endpoint.
  - **Target-origin rewriting**: `http://127.0.0.1:<port>` URLs in HTML/CSS/JS responses and `Location` headers are rewritten to the app origin so the service worker intercepts and tunnels them. The injected page shim also rewrites dynamic absolute target-origin `fetch`/`XMLHttpRequest`/beacon/EventSource calls, URL element attributes and history calls.
  - **WebSocket**: the injected shim replaces `WebSocket` for target/app-origin `ws://`/`wss://` URLs with a browser-API-compatible client that performs the HTTP Upgrade through the tailcat TCP tunnel and RFC 6455 framing (masked client frames, text/binary, subprotocols, ping/pong, fragmentation, close, tunnel cookies); external WebSocket URLs use the native browser client.
  - It strips framing headers (`X-Frame-Options`, CSP), `Set-Cookie`, `WWW-Authenticate`, and hop-by-hop headers, and injects the shim into HTML responses. Stripping `WWW-Authenticate` prevents the browser from caching Basic credentials under the app origin.
  - **Cookies**: `Set-Cookie` from the target is stored in a per-target `localStorage` jar (`tailcat-cookies:<server public key>:<port>`, parsed from the `tc` address, since a service-worker response cannot set browser cookies). Cookies are matched with browser rules (domain/host-only, path, expiry, `Secure`, `HttpOnly`; header ordered by longest path then earliest creation) and the jar is isolated per tailcat target. The injected shim routes `document.cookie` in the proxied page to the same jar, and app-origin browser cookies are never forwarded to the target.
- `web/app.js` handles the `?tc=` route, the search screen, history, settings, `tailcatPing`/`tailcatDial` bridge, HTTP-over-tunnel client (chunked/content-length bodies, redirects, request bodies), WebSocket-over-tunnel bridge, cookie jar, and page title/favicon syncing.
  - **Basic auth**: a 401 on a tunneled document opens a per-target sign-in dialog. Credentials are stored in `localStorage` under `tailcat-auth:<server public key>:<port>` and attached as `Authorization: Basic …` only to tunneled HTTP and WebSocket requests for that target's origin. Browser-supplied Basic credentials are never forwarded.
- `scripts/build.mjs` bundles `web/app.js` (including the `web/tailcat/` modules and noble crypto) into `dist/app.js` and `web/sw.js` into `dist/sw.js` with esbuild, and copies the static files. No Go toolchain or wasm build is needed.
- `scripts/serve.mjs` serves `dist/`.
- `web/` is plain HTML/CSS/JS source; `web/tailcat/` uses ES modules bundled at build time.
- Browsers have no UDP, so tailcat can only use DERP relays there; direct paths are never established. WebRTC media from proxied pages cannot traverse this HTTP proxy.

## Layout

| Path | Purpose |
| --- | --- |
| `web/` | Page, styles, service worker, and app logic |
| `web/tailcat/` | Pure-JS tailcat client (CBOR, DERP, WireGuard, TCP) |
| `scripts/build.mjs` | Bundles `web/app.js` and copies static files into `dist/` |
| `scripts/serve.mjs` | Static server |
| `scripts/localderp.mjs` | Local WS-only DERP relay (no TLS; map endpoints + minimal STUN) for `pnpm dev:ws` |
| `scripts/dev-ws.mjs` / `scripts/dev-ws-page.html` | WebSocket test target playground (`pnpm dev:ws`) |
