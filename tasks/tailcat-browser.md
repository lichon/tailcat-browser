# tailcat browser demo

A browser demo that pings a tailcat endpoint through DERP, with the DERP map URL configurable.

- [x] Go js/wasm build exposing `tailcatPing({ addr, derpMapURL, verbose })`
- [x] Static page: DERP map URL + tailcat endpoint address inputs, Ping button, latency result
- [x] Node static server with same-origin `/api/derpmap` proxy (so any DERP map works without CORS)
- [x] Build script (wasm + wasm_exec.js + page + gzip)
- [x] e2e: real `tailcat serve` endpoint, ping from headless Chrome through the real DERP map
- [x] README
- [x] Support a derpmap.json node `Endpoint` path (e.g. `/api/derp`), with e2e proof
- [x] Support legacy tailcat ≤ v0.2.0 addresses without a separate disco key

## Review

`pnpm test:e2e` builds and passes 5/5 in ~4-5s (whole command incl. incremental build ~10s):

```
ok 1 tailcat endpoint listening (tcpGFwWCBHMseP…) (470ms)
ok 2 demo server at http://127.0.0.1:54388 (617ms)
ok 3 pinged endpoint: pong in 907.0ms via DERP(sfo) (4209ms)
ok 4 result panel renders pong and via (4210ms)
ok 5 invalid address shows an error (4216ms)
5 passed in 4.2s
```

Notes:

- `wasm/main.go` exposes `tailcatPing`, which parses the `tc…` address, resolves its region
  through the configured DERP map, runs `tailcat.Client.Ping` (meow/meowed over DERP) and returns
  latency plus the region to label. Addresses with an embedded region report the relay hostname
  instead of looking up the map.
- `scripts/serve.mjs` serves `dist/` (gzip for `main.wasm` with the size headers the page uses for
  load progress) and proxies `/api/derpmap?url=…` with the `Tailcat-Mode: client` header, so any
  DERP map works without CORS.
- Build script sets `GOSUMDB=sum.golang.org` when the shell exports `GOSUMDB=off`, otherwise Go
  1.27.4 (required by tailcat v0.8.0) fails toolchain verification. First build ~24s; incremental
  ~4-5s (gzip of the 33 MB wasm dominates).
- e2e launches real `tailcat serve --key=new`, the Node server on an ephemeral port, and headless
  Chrome over CDP with no npm dependencies. Verified visually with a headless screenshot.

## Follow-up: endpoint path in derpmap.json

- `web/app.js` wraps `WebSocket` before the wasm boots: a map node may set `Endpoint`/`Path`/`URI`
  (e.g. `/api/derp`); the map is fetched before pinging and the node's `host:port` maps to the path,
  replacing tailcat's hardcoded `/derp` for the browser WebSocket URL.
- `tcDemo.seq` counts ping attempts so the e2e can wait for a fresh result without racing stale state.
- e2e is now fully local (no internet): `scripts/e2e/localderp/main.go` runs a real Tailscale
  `derpserver` with STUN + WebSocket support at `/derp` and `/api/derp` over a self-signed cert, and
  serves maps where the browser map sets `Endpoint: "/api/derp"`. It pings once on the default path,
  checks the invalid-address error, then pings on `/api/derp` and asserts the relay's `/stats` saw
  the hit.
- `pnpm test:e2e`: build ~3.9s + 6/6 checks in ~2.1s (whole command ~6.6s):

```
ok 1 tailcat endpoint listening (tcpGFwWCA0cX9S…) (1211ms)
ok 2 demo server at http://127.0.0.1:55431 (1303ms)
ok 3 pinged endpoint: pong in 12.5ms via DERP(local) (2024ms)
ok 4 result panel renders pong and via (2025ms)
ok 5 invalid address shows an error (2033ms)
ok 6 pinged via /api/derp: pong in 5.8ms via DERP(local) (2102ms)
6 passed in 2.1s
```

## Follow-up: legacy addresses

- `wasm/main.go` now handles addresses whose `ServerDiscoPublic` is zero: it derives the
  v0.2.0 disco public key by reinterpreting the 32 raw bytes of the server's node public key
  (`key.DiscoPublicFromRaw32` on `ServerPublic.Raw32()`), injects it into the parsed `ConnInfo`, and
  re-encodes the address via `ConnInfo.Addr()` before handing it to `tailcat.Client`. Addresses
  without a PSK are already accepted upstream.
- e2e gained a legacy scenario (crafts CBOR `{"p":…, "i":…}` with no `k`/`q`, verifies with
  `tailcat parse` that it has no disco key, then pings and gets `DERP(local)`): 7/7 checks.
- Also verified against a real tailcat **v0.2.0** server binary (downloaded release, run against the
  local DERP relay): its address `tcomFwWCBglN…` pings successfully in the demo (`pong in 20.0 ms
  via DERP(local)`), and the v0.2 server logs the meow/peer registration.

```
pnpm test:e2e (7/7, ~2.4s):
ok 1 tailcat endpoint listening
ok 2 demo server at …
ok 3 pinged endpoint: pong in 12.3ms via DERP(local)
ok 4 result panel renders pong and via
ok 5 invalid address shows an error
ok 6 pinged via /api/derp: pong in 5.5ms via DERP(local)
ok 7 pinged legacy address: pong in 5.2ms via DERP(local)
7 passed in 2.4s
```

## Follow-up: pong styling

- Checked the user's live tab at `http://127.0.0.1:8080/` through the almosterm MCP (list_tabs,
  snapshot, navigate, click): the ping worked (`Pong 73.8 ms via DERP(cf-bili)`) but the result
  rendered as a narrow inline box overlapping the button, because `<output class="result">` stayed
  `display: inline`; margins were ignored and the flex `.pong` split the inline box.
- `web/style.css`: `.result` is now `display: block; width: 100%` with a `.result[hidden] { display:
  none; }` rule so the hidden attribute still hides it before the first ping.
- Rebuilt `dist/`, reloaded the 8080 tab through MCP and clicked Ping again (snapshot shows the pong),
  and verified visually with a headless Chrome screenshot: full-width green panel with
  `Pong  20.1 ms  via DERP(local)`.

## Follow-up: /ws/rpc and JSON-RPC over DERP

- `scripts/serve.mjs`: added a dependency-free RFC6455 WebSocket server at `GET /ws/rpc` (masked
  client frames, 7/16/64-bit lengths, ping/pong, close, fragmentation) with JSON-RPC 2.0 handling:
  `get` with `params: {"path":"/","body":null}` returns `{"jsonrpc":"2.0","id":…,"result":"ok"}`;
  `-32601` unknown method, `-32602` invalid params, `-32600` invalid request, `-32700` parse error;
  batches supported; notifications get no reply; plain HTTP GET returns 426.
- `wasm/main.go`: added `tailcatDial({addr, derpMapURL, port, verbose})` (returns conn with
  read/write/closeWrite/close) and factored legacy-address handling into `parseClientAddr` used by
  both ping and dial.
- `web/app.js`: added a minimal WebSocket client over the tunneled TCP conn (HTTP upgrade +
  Sec-WebSocket-Accept check + masked client frames + server frame reader), `rpcOverTunnel` sends
  the `get` request, validates the JSON-RPC response and `result === "ok"`. Added the secondary
  **Test JSON-RPC over DERP** button (target port = page's port / `?rpcport=` / 8080), a separate
  result panel showing the request/response JSON, and `rpc*` fields on `window.tcDemo`.
- e2e: dev server `/ws/rpc` direct check; tailcat server now forwards the demo port
  (`tailcat serve <port>`) so the page button reaches `/ws/rpc` through the tunnel. Result: 9/9
  checks in ~3.1s (build ~5.8s). Verified visually with a screenshot of the RPC result panel.

## Follow-up: /hello and HTTP test button

- `scripts/serve.mjs`: `GET /hello` returns `200`, `Content-Type: text/plain`, body exactly `ok`
  (`Content-Length: 2`, `Cache-Control: no-store`); HEAD works without a body.
- `web/app.js`: `httpGetOverTunnel` dials through `tailcatDial`, writes
  `GET /hello HTTP/1.1` with `Connection: close`, reads the status line/headers/body over the
  tunneled conn (honoring `Content-Length`), validates `200` + `ok`. Added the secondary
  **Test /hello over DERP** button, its own result panel, `http*` fields on `window.tcDemo`, and
  `?hello=1` auto-run. `rpcPort()` renamed to `tunnelPort()` since both tunnel tests share it.
- e2e: direct `fetch /hello` check and a button-driven GET over the local DERP tunnel. 11/11 checks
  in ~3.0s (build ~4.4s). Screenshot verified the three buttons and the HTTP result panel
  (`HTTP  ok  GET /hello · 200 · port 8132 · …` with request/response preview).

## Follow-up: browser-in-browser with request hijacking

- `web/sw.js`: service worker registered at `/__derp/sw.js` (scope `/__derp/`) intercepts
  every iframe request, forwards it over a `MessageChannel` to the demo page, and returns the
  proxied response. HTML responses get a `<base href="/__derp/…">` and root-relative URLs are
  rewritten to stay under the proxy prefix.
- `web/app.js`: generalized `httpGetOverTunnel` into `httpRequestOverTunnel` (chunked and
  content-length bodies, redirect following, arbitrary methods/headers/body). Added the
  **Browse over DERP** button, embedded browser panel (address bar, Go, Close, iframe), and the
  SW message handler that dials `tailcatDial` for each intercepted request.
- `web/index.html` / `web/style.css`: Browse button and the browser card with iframe + toolbar;
  `scripts/serve.mjs` serves `/__derp/sw.js`; `scripts/build.mjs` copies `sw.js` into `dist/`.
- `scripts/e2e/localderp`: `/stats` now reports `/derp` hits too. New e2e scenario clicks
  Browse, waits for the iframe to render `ok` from `/hello`, asserts the iframe path is under
  `/__derp/`, and verifies a new DERP relay connection was made.
- `pnpm test:e2e` passes 12/12 in ~4.7s:

```
ok 12 browser-in-browser loaded /hello over DERP (hijacked /__derp/, relay hits 5 -> 6) (4725ms)
12 passed in 4.7s
```

## Follow-up: proxied HTML apps (TailRemote on 17581)

- Browsing `http://127.0.0.1:17581/` (TailRemote) failed because its response sends
  `X-Frame-Options: DENY`, which blocked the iframe, and its inline/JS `fetch('/api/...')`
  calls resolved against the demo origin root instead of the tunneled target.
- `web/sw.js`: strips `x-frame-options`; HTML responses also get an injected bootstrap script
  that patches `fetch` and `XMLHttpRequest.open` to rewrite root-relative/proxy-origin URLs to
  `/__derp/<target-origin>/…`, so dynamic API calls stay on the tunnel.
- e2e now runs a second local target (`tailcat serve <targetPort> <demoPort>`) serving an HTML
  page with `X-Frame-Options: DENY`, a root-relative stylesheet, and an inline root-relative
  `fetch`; scenario 8 asserts the page renders, CSS applies, and relay hits increase: 13/13
  pass in ~3.2s.
- Verified live in headless Chrome against the running TailRemote app on 17581 through a local
  DERP relay + `tailcat serve 17581 8080`: iframe title `TailRemote`, viewer UI renders, no
  page errors. (WebRTC video streams themselves still can't be carried over the HTTP/DERP
  proxy; the UI and HTTP API work.)

## Follow-up: reuse the DERP connection for tunneled HTTP

- `wasm/main.go`: `tailcatDial` now caches one `tailcat.Client` per normalized address + DERP
  map URL (`dialClient` with a `ready` flag) instead of creating and closing a client (and
  DERP WebSocket) for every dial. First dial runs `pingUntil`; later dials go straight to
  `DialTCPPort`. A ping or dial failure drops the cached client so the next request reconnects;
  closing a JS conn only closes its TCP stream, not the shared client.
- e2e scenarios 7 and 8 now assert the relay `/derp` hit count does not increase during the
  browser-in-browser requests (proving connection reuse); `/hello` dropped to ~6ms. 13/13 pass.

## Follow-up: minimal UI (settings popup + search screen + ?tc= route)

- Removed all test/debug UI (ping form, result panels, RPC/hello/browse buttons, hints, footer).
- `web/index.html` / `web/style.css`: top-left settings gear with popup (DERP map URL input,
  Ping button, inline status); centered Google-like input screen when there is no `?tc=`;
  full-window iframe when browsing; `/__derp/sw.js` unchanged.
- `web/app.js`: rewritten around the `?tc=<tailcat address>:<port>` route (target
  `http://127.0.0.1:<port>/`). Submitting the centered input updates the URL via
  `history.replaceState` and opens the iframe. Settings persist the DERP map URL in
  `localStorage` (official default `https://tailcat.dev/derpmap.json`, `?derp=` override).
  Popup Ping calls `tailcatPing` for the current `tc` address, shows latency/region or error.
  Removed unused JSON-RPC/WebSocket-over-tunnel client code.
- E2E rewritten (11 checks, ~3.5s): default/settings/search layout, browse via input and via
  direct `?tc=` param, full-window iframe, HTML rewriting/origin stripping, DERP connection
  reuse, popup ping via `/api/derp`, legacy address ping, invalid address error.

## Follow-up: remove the settings ping button

- `web/index.html` / `web/style.css`: settings popup now contains only the DERP map URL input
  (removed Ping button, status line, and popup styles/JS for pinging).
- `web/app.js`: removed `runPing`, status rendering, and ping-related `tcDemo` fields; wasm
  `tailcatPing` remains available for direct use.
- E2E updated (11/11, ~3.4s): popup asserts no buttons and persisted DERP map change driving a
  tunneled fetch through `/api/derp`; legacy/invalid `tailcatPing` checks call the wasm global.

## Follow-up: search submit navigates same tab

- `web/app.js`: search form submit now does `location.assign(?tc=…)` so the browser navigates the
  current tab to the new URL (no new tab); initial route on load starts the browser. E2E asserts
  the CDP page count is unchanged and URL/target load succeed (11/11, ~3.7s).

## Follow-up: tc without a port defaults to 80

- `web/app.js`: `parseTC` treats a missing (or empty) port as 80; normalized `tc` becomes
  `<addr>:80` and target is `http://127.0.0.1:80/`. Placeholder/error text mention optional port.
- E2E scenario checks `?tc=<addr>` yields port 80 and the expected target URL: 12/12 pass.

## Follow-up: Cloudflare Workers deploy

- Added `wrangler.toml` (worker `tailcat-browser`, Workers Assets from
  `dist/`), `worker/src/index.js` (static assets plus `/main.wasm` from the gzipped asset via
  `DecompressionStream`, `/api/derpmap`, `/hello`, `/__derp/sw.js`, `/ws/rpc`), a `deploy`
  script, and a `dist/.assetsignore` excluding raw `main.wasm` (33.5 MB > 25 MiB asset cap).
- First deploy served `main.wasm.gz` with `Content-Encoding: gzip`, but Cloudflare strips a
  Worker-set `Content-Encoding`, so browsers got gzip bytes as wasm (`CompileError`). Switched
  to inflating the gzip asset in the Worker; Cloudflare then re-compresses with zstd/br for
  clients automatically.
- Deployed via `pnpm exec wrangler deploy`. Verified live: `/`, `/hello`,
  `/api/derpmap`, `/ws/rpc`, wasm boots in headless Chrome, and the deployed page browsed a
  local target through a real `tailcat serve` + `tailcat.dev` DERP in the full-window iframe.

## Follow-up: remove /hello and /ws/rpc endpoints

- Removed `/hello` and `/ws/rpc` (and the WebSocket/JSON-RPC server code) from both
  `scripts/serve.mjs` and `worker/src/index.js`; e2e dropped the direct server checks.

## Follow-up: tunneled Origin header
- `web/app.js`: tunneled HTTP requests now send `Origin: <request URL origin>` (e.g. `http://127.0.0.1:<port>`) instead of stripping the browser Origin.
- e2e asserts the tunneled target receives its own origin; README updated.

## Follow-up: iOS back navigation restores DERP map

- On iOS WebKit (Safari/Chrome), history back from a connected page restores the search
  screen from the back/forward cache and clears `#derp-url` (it has `autocomplete="off"`),
  sometimes a frame after `pageshow`; the cached page also keeps Ping/Browse disabled from
  the submit that navigated away.
- `web/app.js` now keeps the DERP map URL in a JS variable (`derpURL`) as the source of truth
  and re-syncs the input (and re-enables the search buttons) on `pageshow`, re-checking each
  frame for ~500ms after a cached restore.
- Verified in headless Chrome: clearing the input and firing a persisted `pageshow` restores
  the URL and re-enables both buttons, including when the clear happens after the event.

## Follow-up: per-target cookie jar with browser cookie rules

- `web/app.js`: replaced the ad-hoc cookie jar with a per-target jar
  (`localStorage` key `tailcat-cookies:<addr>:<port>`) following RFC 6265 rules:
  - `Set-Cookie` parsing honors `Domain` (domain-match / host-only, IP hosts exact,
    invalid domains rejected), `Path` (including the RFC default path), `Max-Age`
    (takes precedence over `Expires`), `Expires`, `Secure`, `HttpOnly`, and
    `__Secure-`/`__Host-` prefixes; replacement keyed by name+domain+path with
    creation time preserved, expired cookies pruned/deleted.
  - `Cookie` header includes only matching, unexpired cookies on the right
    path/domain/secure context, ordered longest path first then earliest creation;
    the browser-supplied `Cookie` header (app origin) is dropped so app cookies
    never leak to a target.
  - Exposed `window.__tailcatCookies` for the same-origin iframe shim.
- `web/sw.js`: injected shim redirects `document.cookie` reads/writes in proxied
  pages to the per-target jar (hiding HttpOnly cookies; JS-set cookies are
  stored non-HttpOnly), using the target key passed from the SW target state.
- `web/tailcat/addr.js` / `scripts/e2e/localderp`: plain-HTTP test relay nodes use
  a dedicated `InsecureWS` map field for the `ws://` scheme so TLS server-map
  nodes keep `wss://`; e2e rebuild note: delete `.build/localderp.exe` if the Go
  helper changes.
- E2E (`pnpm test:e2e`): 14/14 in ~2.3s, adding Set-Cookie rule checks, path
  default/ordering, HttpOnly hiding and deletion via `document.cookie`, and a
  second tailcat target confirming isolated jars and no app-origin cookie leak.

## Follow-up: compact target keys parsed from the tc address

- `web/tailcat/addr.js`: added `encodeBase64URL` and `targetKeyFromAddr`
  (CBOR-parses the `tc…` address and uses `base64url(serverPublic):port`,
  falling back to the raw address if parsing fails).
- `web/app.js` / `web/sw.js`: cookie jar keys (and `document.cookie` shim key),
  SW static cache keys, and page-ready target identity all use the compact
  parsed key instead of the full `tc…` address string (e.g. ~60 chars vs ~250).
- `scripts/build.mjs` now bundles `web/sw.js` with esbuild into `dist/sw.js` so
  the service worker shares `tailcat/addr.js` parsing.
- E2E adds checks that cookie and static-cache keys are compact and exclude the
  raw address: 15/15 in ~1.6s.

## Follow-up: WebSocket over the tailcat tunnel

- `web/sw.js`: the injected iframe shim replaces `WebSocket` for URLs whose host is
  the target (`127.0.0.1:<targetPort>`) or the app origin (`location.host`); external
  URLs fall through to the native client. The shim provides a compatible class
  (EventTarget, `readyState`, `protocol`, `binaryType`, `send`/`close`, handlers,
  static/prototype constants) and delegates connections to `top.__tailcatWS`.
- `web/app.js`: `openTunnelWebSocket` dials the target port via `tailcatDial`, sends
  the HTTP/1.1 Upgrade (including tunnel cookie jar cookies, `Origin`, requested
  subprotocols), validates `Sec-WebSocket-Accept` with SHA-1, stores handshake
  `Set-Cookie`s, then relays RFC 6455 frames: masked client frames, text/binary,
  ping/pong, fragmented messages, close handshake/timeout, and JS `document.cookie`/
  protocol/binaryType semantics in the shim.
- E2E target gains a minimal Node WebSocket echo/cookie server; checks target-origin
  and app-origin URLs, `chat` subprotocol selection, text + binary echo, clean close
  (`1000`/`bye`), and handshake cookies: 16/16 in ~1.8s.

## Follow-up: WebSocket dev test target

- `scripts/dev-ws.mjs` (`pnpm dev:ws`) starts the local DERP relay, an
  in-process WebSocket test target (test page + `/ws/echo`, `/ws/cookie`,
  `/ws/ticker`), a `tailcat serve` (short address, so the browser resolves the
  plain `ws://` `client-map.json` relay instead of the embedded TLS node), and
  the dev server, then opens `/?tc=…&derp=…` in the browser (`--no-open` skips).
- `scripts/dev-ws-page.html` is the tunneled test UI: connect/disconnect,
  subprotocol/binaryType controls, text/binary send, cookie check, event log.
- Verified in the dev web app: echo text + binary, `chat` subprotocol, clean
  close (`1000`/`bye`), cookie jar handshake (`devws=hello; clientjs=1`), and
  server-pushed ticker messages.
- E2E (`scripts/e2e/browser.mjs`) now also checks default `Blob` binaryType,
  server push + fragmented frames + ping/pong, server-initiated close
  (`4001`/`server-bye`), and a mismatched `Sec-WebSocket-Accept` failing with
  error + close `1006`: 18/18 in ~1.7s.

## Follow-up: per-target Basic auth (issue #1)

- `web/sw.js`: added `www-authenticate` to stripped response headers so the
  browser never prompts or caches Basic credentials under the app origin; the
  request destination is passed to the page for auth prompting.
- `web/app.js`: per-target credential store `tailcat-auth:<server public key>:<port>`
  in `localStorage`; a 401 on a tunneled document opens a sign-in dialog
  (`#auth-dialog`), saves the credentials, and reloads the frame. `Authorization:
  Basic …` is injected only for tunneled HTTP/WebSocket requests matching that
  target's origin; browser-supplied Basic headers are dropped.
- `web/index.html` / `web/style.css`: sign-in dialog UI matching the app's light/dark style.
- `scripts/e2e/basic-auth.mjs` (`pnpm test:e2e`): real local DERP + `tailcat serve` + headless Chrome:
  14/14 checks in ~1.7s covering stripped `WWW-Authenticate`, dialog prompt, stored per-target key,
  Basic header reaching the target, app server never seeing Authorization, and a second target
  not receiving the first target's credentials.
