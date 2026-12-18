# tailcat JS client + localhost proxy + static cache

Plan written after researching tailcat v0.8.0, `tailscale.com/derp`,
`wireguard-go`, and the current browser/worker code.

## Goals (updated after clarification)

1. **Cache GET static resources in the proxy (browser cache)** — in `web/sw.js`
   use Cache Storage for GET static assets; honor response cache headers
   (default TTL when absent), cache miss → tunnel fetch. Browser-side only.
2. **Implement tailcat directly in JS over WebSocket** — drop the Go js/wasm
   client; talk DERP over browser WebSocket + WireGuard + minimal IPv6/TCP in
   the page. Pure-JS crypto via noble; only fall back to a tiny wasm crypto
   module if pure-JS crypto proves unusable.
3. **Rewrite target-origin URLs in the iframe** — content referencing
   `http://127.0.0.1:<port>` is rewritten to the app origin so the Service
   Worker intercepts it and fetches through tailcat. No Node localhost proxy;
   Cloudflare Worker deploy stays.

## Research findings (protocol we must implement)

- **Address (`tc…`)**: `"tc"` + unpadded base64url(CBOR map), field names from
  `tailcat/wire.go`:
  - `p` ServerPublic (32-byte raw X25519 node key)
  - `k` optional ServerDiscoPublic (32 bytes)
  - `q` optional WireGuard PSK (32 bytes, or 16 bytes when `y` hybrid)
  - `y` optional Hybrid bool (ML-KEM-768 handshake; experimental, off by default)
  - `i` RegionID; `r` embedded region(s) (`N` nodes: `n/i/h/t/4/6/s/d/x`).
- **DERP over WebSocket**: `wss://<HostName>:<DERPPort || 443>/<Endpoint || /derp>`
  with subprotocol `"derp"`; binary frames carry the DERP byte stream.
  - Server → client `FrameServerKey` (0x01): `DERP🔑` + 32B server pubkey.
  - Client → server `FrameClientInfo` (0x02): 32B node pubkey + 24B nonce +
    NaCl box (XSalsa20-Poly1305, `crypto_box`) of JSON
    `{"version":2,"CanAckPings":true,"AppName":"tailcat-browser"}`.
  - `FrameSendPacket` (0x04): 32B dst node key + payload.
  - `FrameRecvPacket` (0x05, v2): 32B src node key + payload.
  - `FrameKeepAlive` (0x06) ignore; `FramePing` (0x12) → reply `FramePong`
    (0x13) echoing 8 bytes; ignore `FrameServerInfo`/Health; handle close.
  - Custom `Endpoint`/`Path`/`URI` path and `InsecureForTests` node support.
- **Meow handshake**: raw DERP payload `"meow"` + `0x01` + 32B client node
  pubkey + 32B client disco pubkey sent to server node key; server replies
  `"meow"` + `0x02`. Resend every 1s, 10s timeout for ping / 60s for dial.
- **WireGuard** (standard Noise IKpsk2, optionally hybrid KEM):
  - Initiation 148B (type 1, sender index, ephemeral, encrypted static,
    encrypted TAI64N timestamp, MAC1/MAC2); BLAKE2s-256 initial
    chain/hash; HMAC-BLAKE2s KDF1/2/3; ChaCha20-Poly1305; MAC1 = keyed
    BLAKE2s-128 with key `BLAKE2s256("mac1----" || serverStatic)`; PSK mixed
    via KDF3 (zero PSK if address has none).
  - Response 92B (type 2) consumes handshake, derives send/recv transport keys
    with KDF2.
  - Transport (type 4): LE receiver index, LE 64-bit counter, ChaCha20-Poly1305
    (12B nonce = 4 zero + 8B counter). Raw WG packets ride inside DERP packets.
  - Rekey proactively (~100s) for long-lived WebSockets; retry handshake.
  - `y` hybrid addresses use `Noise_IKhfs+psk2_25519+MLKEM768_…`; default
    `tailcat serve` does not set it. Plan: reject with a clear error in v1
    (optional follow-up: ML-KEM-768 via @noble/post-quantum).
- **Tunnel IPs**: `tcAddrForKey(pubkey)` = `fd7a:115c:a1e0::/48` with the first
  10 bytes of the raw node pubkey in bytes 6..15. Client src addr derives from
  client ephemeral node key, server dst addr from address `p`. IPv6 MTU 1280.
- **TCP**: gVisor netstack on the server. Minimal client TCP in JS: no window
  scale/timestamps/SACK (we don't offer them), SYN with MSS ~1200, 3-way
  handshake, ordered send/ack with retransmit timer + peer window, receive
  reassembly/FIN/RST, half-close, ephemeral ports multiplexed over one WG
  session. Wrap as a Node `Duplex`-like conn or push/read queue.
- **Crypto**: Node 26 has `blake2s256`, HMAC-BLAKE2s, ChaCha20-Poly1305 built
  in; lacks keyed BLAKE2s-128 and XSalsa20-Poly1305 and raw X25519 EC API.
  Add `@noble/hashes`, `@noble/ciphers`, `@noble/curves` (pure JS, audited) or
  `tweetnacl` + `@noble/hashes`; pin small deps in package.json. `ws` (already
  in lockfile transitively) for WebSocket client/server TLS control in tests.

## Architecture (browser-side, Cloudflare-compatible)

```
browser app page (self origin, bundled JS, no Go wasm)
  ├─ JS tailcat client (web/tailcat/*, bundled by esbuild)
  │    DERP WebSocket ↔ WireGuard (noise) ↔ IPv6/TCP ↔ target
  ├─ tunnelPing / tunnelDial shared per {addr, derp}
  ├─ tunnelFetch HTTP/1.1 over dialed conn (existing logic in app.js)
  └─ service worker web/sw.js (scope /)
       ├─ Cache Storage: GET static → hit? serve : tunnelFetch then maybe store
       ├─ response header cache policy (Cache-Control/Expires, default TTL)
       ├─ rewrite target-origin URLs (`http://127.0.0.1:<port>`) in HTML/CSS
       ├─ strip framing/CSP/cookies; inject shim
       └─ shim: rewrite target-origin fetch/XHR/beacon/EventSource, DOM attr
          rewriting helper; report title/favicon when needed
  iframe src = same-origin mirrored path (works on Workers + localhost)
```

New modules under `web/tailcat/`:
- `cbor.js` — minimal CBOR decoder (maps, byte/text strings, uint, arrays, bool, null).
- `addr.js` — parse/validate `tc` address; resolve DERP region from embedded
  region or fetched map; legacy no-disco key accepted; custom Endpoint path.
- `crypto.js` — noble wrappers: X25519, BLAKE2s-128/256 keyed, HMAC-BLAKE2s KDF,
  ChaCha20-Poly1305, NaCl box (XSalsa20-Poly1305), TAI64N.
- `derp.js` — DERP WebSocket client (subprotocol `derp`, endpoint path,
  optional injectable WS factory, frames, ping/pong/keepalive).
- `wireguard.js` — handshake initiator + transport + rekey + MAC1 + cookies.
- `tcp.js` — minimal IPv6/TCP client stack + connection mux.
- `client.js` — `TailcatClient` pool: `ping()`, `dial(port)` → conn;
  shared DERP/WG session; reconnect/drop on failure.

Existing files changed:
- `web/app.js`: import tailcat client from bundle; remove wasm boot, DERP WS
  wrapper/probe stubs; keep HTTP-over-tunnel (using JS dial), service worker
  bridge, page metadata, UI. Pass target identity/origin to SW via message.
- `web/sw.js`: Cache Storage for static GETs with cache header policy; rewrite
  target origin URLs in HTML/CSS; inject shim with target-origin rewriting
  for fetch/XHR/beacon/EventSource/DOM; strip headers as today.
- `web/index.html`: remove `wasm_exec.js`.
- `scripts/build.mjs`: esbuild bundle `web/app.js` → `dist/app.js`, copy
  static files; no Go build/wasm/gzip.
- `scripts/serve.mjs` + `worker/src/index.js`: drop `/main.wasm` serving;
  keep static assets, basic auth, `/__derp/sw.js`.
- Remove `wasm/`, `go.mod`, `go.sum`. Keep Cloudflare deploy files.
- Docs: README + `web/llms.txt` updated.

## Tasks

- [x] Research tailcat/derp/wireguard protocol and browser constraints.
- [x] Add build/runtime deps (`esbuild`, `@noble/hashes`, `@noble/ciphers`, `@noble/curves`).
- [x] `web/tailcat/cbor.js` + `addr.js`.
- [x] `web/tailcat/crypto.js`.
- [x] `web/tailcat/derp.js`.
- [x] `web/tailcat/wireguard.js`.
- [x] `web/tailcat/tcp.js`.
- [x] `web/tailcat/client.js` (meow ping, shared DERP/WG, dial).
- [x] Switch `web/app.js` to JS tailcat client; remove wasm boot/wrappers.
- [x] `web/sw.js`: browser Cache Storage for static GETs + URL rewriting/shim.
- [x] Update `web/index.html`, build script, serve/worker routes; remove Go wasm.
- [x] Update README/llms.txt.
- [x] E2E scripts (`scripts/e2e/browser.mjs` + restored `scripts/e2e/localderp`):
  local DERP + real `tailcat serve`; ping; browse HTTP target; static cache
  hit + target hit count; target-origin URL rewrite; headless Chrome checks.
- [x] Run e2e, sanity checks, document review here.

## Review

Implemented browser-side pure-JS tailcat (no wasm):
- `web/tailcat/` modules: CBOR/address parsing, noble crypto wrappers, DERP
  WebSocket client, WireGuard IKpsk2 initiator+responder/transport/rekey/MAC1
  cookie, minimal IPv6/TCP stack, shared client pool (`tailcatPing`/
  `tailcatDial`).
- `web/app.js` imports the client; wasm boot, WebSocket DERP-path wrapper and
  netcheck probe stubs removed. HTTP-over-tunnel keeps existing parser and
  now stops at redirects for the SW path so `Location` can be rewritten.
- `web/sw.js`: Cache Storage for static GETs honoring Cache-Control/Expires
  (`no-store`/`private`/`no-cache` skipped, default `public, max-age=3600`
  when headers absent; `X-Tailcat-Cache: HIT/MISS`); rewrites target origin
  `http://127.0.0.1:<port>` to the app origin in HTML/CSS/JS, `Location`/
  `Content-Location` headers, plus injected shim for dynamic fetch/XHR/
  beacon/EventSource/URL attributes/history.
- Build: esbuild bundles `web/app.js` (+ noble crypto) to `dist/app.js`
  (~186 KB) in ~0.1s; no Go/wasm build. Removed `wasm/main.go`;
  `scripts/serve.mjs` and `worker/src/index.js` no longer serve `/main.wasm`.
- Verified protocol during development against real `tailcat serve` v0.8.0:
  meow ping, WireGuard handshake, 200 KB download, chunked response, 100 KB
  POST, and 5 concurrent tunneled TCP connections all passed.

`pnpm test:e2e` output:

```
built dist in 0.1s: app.js 186 KB
ok 1 tailcat server ready (…) (396ms)
ok 2 app server at http://127.0.0.1:54888 (501ms)
ok 3 JS tailcat ping: 0.9 ms (944ms)
ok 4 iframe loaded through tunnel; target-origin URLs rewritten to app origin (1076ms)
ok 5 cached static script served with X-Tailcat-Cache HIT (1079ms)
ok 6 static without cache headers gets default cache header and is cached (1087ms)
ok 7 no-store static resource bypasses cache (1098ms)
ok 8 absolute target-origin redirect rewritten and followed through the SW (1104ms)
ok 9 shim rewrites absolute target-origin fetch and preserves POST body (1108ms)
ok 10 e2e passed (1108ms)
```

Notes:
- Pure-JS crypto via `@noble/*` worked, so the tiny-wasm-for-crypto fallback
  was not needed.
- Crypto bug fixed during bring-up: WireGuard `KDF1` is nested
  `HMAC(HMAC(key,input), 0x01)` (not `HMAC(key, input||0x01)`).
- Hybrid ML-KEM-768 addresses (`y`) are rejected with a clear error.
- `go.mod`/`go.sum` kept only for the Go `localderp` e2e helper.


## Follow-ups

- [ ] Basic auth leak (https://github.com/lichon/tailcat-browser/issues/1):
  strip `WWW-Authenticate` in the SW and add per-target credentials stored
  outside the browser's app-origin HTTP auth cache.

## Notes / fallbacks
- Crypto in pure JS via noble; if a browser-only crypto gap blocks us, compile a
  tiny wasm module for crypto only (last resort, not full tailcat).
- Hybrid ML-KEM-768 `tc` addresses: reject with clear error in v1 (experimental,
  off by default in tailcat serve).
