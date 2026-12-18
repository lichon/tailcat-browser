# tailcat browser

A browser-in-the-browser that opens a service on a [tailcat](https://github.com/tailscale/tailcat) endpoint through DERP. All requests from the embedded browser are hijacked by a service worker and sent through the tailcat tunnel.

## Run

```bash
pnpm build     # go build (js/wasm) + static files + gzip into dist/
pnpm start     # http://127.0.0.1:8080
```

`pnpm dev` builds and starts the server in one step. The server prints its URL on startup; pass `--port` / `--host` to override the defaults (`127.0.0.1:8080`).

### Cloudflare Workers deploy

```bash
pnpm deploy    # build dist/, then cf deploy
```

`cloudflare.config.ts` defines the `tailcat-browser` Worker with Workers Assets from `dist/` (via the `wrangler.config.ts` `assetsDirectory` setting for cf's Wrangler bundler). Workers Assets cap a file at 25 MiB, so `scripts/build.mjs` writes `.assetsignore` excluding the raw `main.wasm`; the Worker serves `/main.wasm` by inflating the pre-gzipped `main.wasm.gz` asset with `DecompressionStream` (Cloudflare strips a Worker-set `Content-Encoding`). `worker/src/index.js` also implements `/__derp/sw.js` like the local server.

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

Tailcat's Go client always dials `/derp`, but a relay may live at another path. A DERP map node can set `Endpoint` (aliases: `Path`, `URI`) and the demo connects there instead:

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

The page fetches the map before using it and rewrites the browser WebSocket URL for that node's host/port from `/derp` to `/api/derp`. A missing leading slash is added; an empty or absent `Endpoint` keeps `/derp`.

### Legacy addresses (tailcat ≤ v0.2.0)

Addresses from tailcat v0.2.0 and earlier have no separate disco key (`ServerDiscoPublic`); upstream tailcat v0.8 rejects them with `legacy tailcat address lacks a separate disco key`. Those versions used the raw bytes of the node public key as the disco public key, so the demo detects the missing key, derives it the same way, and re-encodes the address before pinging (`wasm/main.go`). Such addresses also carry no pre-shared key, which current tailcat clients still accept. For full features, run an updated server and use its newly printed address.

### Dev server endpoint

- `/llms.txt` — LLM-friendly project summary.

## How it works

- `wasm/main.go` builds the tailcat Go library for `js/wasm` and exposes `tailcatPing({ addr, derpMapURL, verbose })` plus `tailcatDial({ addr, derpMapURL, port, verbose })` for TCP streams through the tunnel. `tailcatDial` keeps one shared `tailcat.Client` (and DERP connection) per endpoint + DERP map, so tunneled HTTP requests reuse it; a failed dial drops the client so the next request reconnects.
- `web/sw.js` is a service worker scoped to `/`. It intercepts every request from the embedded browser iframe (whose URI path mirrors the user-entered target path, like an nginx reverse proxy), asks the page to perform the HTTP request over the tunnel with the origin replaced by `http://127.0.0.1:<port>`, and returns the response. It strips framing headers (`X-Frame-Options`, CSP) and injects a shim that rewrites absolute target-origin `fetch`/`XMLHttpRequest` calls to same-origin paths.
- `web/app.js` handles the `?tc=` route, the search screen, the settings popup, the general HTTP-over-tunnel client (chunked and content-length bodies, redirects, request bodies), and the service worker message bridge.
- `web/app.js` wraps the browser `WebSocket` constructor so a map node's `Endpoint` path replaces tailcat's `/derp`.
- `scripts/serve.mjs` serves `dist/`.
- `web/` is plain HTML/CSS/JS; no frontend build step.
- Browsers have no UDP, so tailcat can only use DERP relays there; direct paths are never established. WebRTC media from proxied pages cannot traverse this HTTP proxy.

## Layout

| Path | Purpose |
| --- | --- |
| `wasm/main.go` | js/wasm entrypoint: `tailcatPing`, `tailcatDial` |
| `web/` | Page, styles, service worker, and browser logic |
| `scripts/build.mjs` | Builds `dist/` (wasm, `wasm_exec.js`, page, gzip) |
| `scripts/serve.mjs` | Static server and DERP map proxy |
