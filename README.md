# tailcat-web

A browser-in-the-browser that opens a service on a [tailcat](https://github.com/tailscale/tailcat) endpoint through DERP. All requests from the embedded browser are hijacked by a service worker and sent through the tailcat tunnel.

## Run

```bash
pnpm build     # go build (js/wasm) + static files + gzip into dist/
pnpm start     # http://127.0.0.1:8080
```

`pnpm dev` builds and starts the server in one step. The server prints its URL on startup; pass `--port` / `--host` to override the defaults (`127.0.0.1:8080`).

### Cloudflare Workers deploy

```bash
pnpm deploy    # build dist/, then wrangler deploy
```

`wrangler.toml` deploys the `tailcat-web` Worker with Workers Assets from `dist/`. Workers Assets cap a file at 25 MiB, so `scripts/build.mjs` writes `.assetsignore` excluding the raw `main.wasm`; the Worker serves `/main.wasm` by inflating the pre-gzipped `main.wasm.gz` asset with `DecompressionStream` (Cloudflare strips a Worker-set `Content-Encoding`). `worker/src/index.js` also implements `/api/derpmap` and `/__derp/sw.js` like the local server.

Open the page with a target:

```
http://127.0.0.1:8080/?tc=<tailcat address>:<port>
```

`tc` is the `tc…` address printed by `tailcat serve` followed by the port to reach on that endpoint, e.g. `?tc=tcpGFwWC…:8080` (omit the port to default to 80). The target `http://127.0.0.1:<port>/` is then shown in a full-window iframe. Without a `tc` param, the page shows a centered search-style input where the same `tc…:port` value can be entered; submitting navigates the same tab to `?tc=…` and opens the browser.

A settings gear sits at the top-left. Its popup configures the **DERP map URL** only (default `https://tailcat.dev/derpmap.json`, saved in `localStorage`; `?derp=` still overrides it).

Get a test endpoint:

```bash
tailcat serve --key=new
# 🐈 Server listening with new address: tcpGFwWC…
```

When using a custom DERP map, point the server at the same map so its region resolves:

```bash
tailcat serve --key=new --derpmap-url=https://example.com/derpmap.json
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
          "HostName": "relay.example.com",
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

### Dev server endpoints

- `/hello` — `200` `text/plain` body `ok`.
- `/ws/rpc` — WebSocket JSON-RPC 2.0 endpoint (method `get` with `{"path":"/","body":null}` returns `"ok"`), used by the e2e check.
- `/api/derpmap?url=…` — same-origin DERP map proxy (forwards `Tailcat-Mode: client`), so configured maps need no CORS headers.

## How it works

- `wasm/main.go` builds the tailcat Go library for `js/wasm` and exposes `tailcatPing({ addr, derpMapURL, verbose })` plus `tailcatDial({ addr, derpMapURL, port, verbose })` for TCP streams through the tunnel. `tailcatDial` keeps one shared `tailcat.Client` (and DERP connection) per endpoint + DERP map, so tunneled HTTP requests reuse it; a failed dial drops the client so the next request reconnects.
- `web/sw.js` is a service worker scoped to `/__derp/`. It intercepts every request from the embedded browser iframe, asks the page to perform the HTTP request over the tunnel, and returns the response. It strips framing headers (`X-Frame-Options`, CSP) and rewrites HTML with a `<base>` tag, root-relative URLs, and an injected shim that routes root-relative `fetch`/`XMLHttpRequest` calls through the proxy.
- `web/app.js` handles the `?tc=` route, the search screen, the settings popup, the general HTTP-over-tunnel client (chunked and content-length bodies, redirects, request bodies), and the service worker message bridge.
- `web/app.js` wraps the browser `WebSocket` constructor so a map node's `Endpoint` path replaces tailcat's `/derp`.
- `scripts/serve.mjs` serves `dist/`, `/api/derpmap`, `/hello`, and `/ws/rpc`.
- `web/` is plain HTML/CSS/JS; no frontend build step.
- Browsers have no UDP, so tailcat can only use DERP relays there; direct paths are never established. WebRTC media from proxied pages cannot traverse this HTTP proxy.

## Test

```bash
pnpm test:e2e
```

Runs fully locally: starts a local DERP relay (`scripts/e2e/localderp`, WebSocket DERP at `/derp` and `/api/derp` over a self-signed cert), a real `tailcat serve` endpoint fixed to its region forwarding two ports, the demo server, a second tunneled HTML target, and headless Chrome over CDP. It checks the centered search screen and top-left settings icon with the official default DERP map, browsing via `tc…:port` in the input and directly via `?tc=`, full-window iframe sizing, stripped `X-Frame-Options` and rewrites for root-relative CSS/fetches, `Origin` removal, DERP connection reuse for an iframe API request, the settings popup (DERP map input only, no ping button) and a map change using the `Endpoint: "/api/derp"` path, a legacy v0.2.0 address ping, and an invalid address error. Needs Go, the `tailcat` CLI on `PATH` (or `TAILCAT_BIN`), and Chrome/Chromium (or `CHROME_BIN`).

## Layout

| Path | Purpose |
| --- | --- |
| `wasm/main.go` | js/wasm entrypoint: `tailcatPing`, `tailcatDial` |
| `web/` | Page, styles, service worker, and browser logic |
| `scripts/build.mjs` | Builds `dist/` (wasm, `wasm_exec.js`, page, gzip) |
| `scripts/serve.mjs` | Static server, DERP map proxy, `/hello`, `/ws/rpc` |
| `scripts/e2e/ping.mjs` | Headless-browser e2e check |
| `scripts/e2e/localderp/main.go` | Local DERP relay and maps used by the e2e check |
