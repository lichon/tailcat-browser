# Assets-only deploy (no Worker script, no workerd)

## Why

There is no server-side API. `worker/src/index.js` existed only to serve
`/__derp/sw.js` with `Service-Worker-Allowed: /` so the service worker could
live under `/__derp/` while keeping root scope.

Serving the service worker at `/sw.js` gives root scope natively, so the
header — and the worker — are unnecessary.

That also unlocked `cf deploy dist` (assets-only), which never spawns the
delegated Wrangler build. Wrangler + `workerd` (~214 MB of binaries) were only
installed for that build and for `cf`'s own miniflare dependency.

## Changes

- `web/app.js`: register the service worker at `/sw.js`; dropped the
  `PREFIX = "/__derp/"` helper (it was only used for the SW URL).
- `scripts/serve.mjs`: `/sw.js` is a plain static route; removed the
  `/__derp/sw.js` handler and the `Service-Worker-Allowed` header.
- `cloudflare.config.ts`: assets-only worker, plain object config (no
  `cf/config` import, so `cf` need not be installed locally).
- Removed `worker/`, `wrangler.config.ts`, `.wrangler/` ignore entry.
- `package.json`: dropped `wrangler` and `cf`; `deploy` is
  `node scripts/build.mjs && pnpm dlx cf@1.1.0 deploy dist`.
- `README.md`, `web/llms.txt`: updated deploy notes and endpoint list.

`node_modules` went from 385 MB to 15 MB (no `workerd`, no `miniflare`).

## Verification

- `pnpm install` → no `workerd` / `wrangler` / `cf` in `node_modules` or
  `pnpm-lock.yaml`.
- `node scripts/build.mjs` → dist has `app.js`, `sw.js`, `index.html`,
  `style.css`, `llms.txt`.
- `pnpm dlx cf@1.1.0 deploy dist --dry-run` → "Preparing an assets-only
  deployment from dist", 5 files read, no bindings, exits 0.
- `node scripts/serve.mjs --port 8099`: `/sw.js` 200 `text/javascript;
  charset=utf-8`, `Cache-Control: no-store`; `/__derp/sw.js` 404.
- Chrome: `navigator.serviceWorker.register("/sw.js", { scope: "/" })` on the
  page activates and claims the client with scope `/` (no
  `Service-Worker-Allowed` needed).
- Restarted the dev server on 8080 with the new `serve.mjs`.
