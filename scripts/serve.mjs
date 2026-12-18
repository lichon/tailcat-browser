#!/usr/bin/env node
// Serves dist/
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const host = flag("--host", process.env.HOST || "127.0.0.1");
const port = Number(flag("--port", process.env.PORT || 8080));
const dist = path.resolve(root, flag("--dist", "dist"));

const STATIC = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
  "/llms.txt": ["llms.txt", "text/plain; charset=utf-8"],
  "/wasm_exec.js": ["wasm_exec.js", "text/javascript; charset=utf-8"],
};

if (!fs.existsSync(path.join(dist, "main.wasm"))) {
  console.error(`${dist}/main.wasm is missing; run "npm run build" first.`);
  process.exit(1);
}

const wasmSizes = {
  plain: fs.statSync(path.join(dist, "main.wasm")).size,
  gz: fs.existsSync(path.join(dist, "main.wasm.gz"))
    ? fs.statSync(path.join(dist, "main.wasm.gz")).size
    : 0,
};

function sendFile(res, file, headers) {
  res.writeHead(200, headers);
  fs.createReadStream(file).on("error", () => res.destroy()).pipe(res);
}

const server = http.createServer((req, res) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { Allow: "GET, HEAD", "Content-Type": "text/plain" });
    res.end("method not allowed\n");
    return;
  }
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

  if (url.pathname === "/__derp/sw.js") {
    sendFile(res, path.join(dist, "sw.js"), {
      "Content-Type": "text/javascript; charset=utf-8",
      "Cache-Control": "no-store",
      "Service-Worker-Allowed": "/",
    });
    return;
  }

  const entry = STATIC[url.pathname];
  if (entry) {
    sendFile(res, path.join(dist, entry[0]), {
      "Content-Type": entry[1],
      "Cache-Control": "no-store",
    });
    return;
  }

  if (url.pathname === "/main.wasm") {
    const useGz = wasmSizes.gz > 0 && /\bgzip\b/.test(req.headers["accept-encoding"] || "");
    const name = useGz ? "main.wasm.gz" : "main.wasm";
    const headers = {
      "Content-Type": "application/wasm",
      Vary: "Accept-Encoding",
      "Cache-Control": "public, max-age=31536000, immutable",
      "X-Uncompressed-Size": String(wasmSizes.plain),
      "X-Compressed-Size": String(useGz ? wasmSizes.gz : wasmSizes.plain),
    };
    if (useGz) headers["Content-Encoding"] = "gzip";
    sendFile(res, path.join(dist, name), headers);
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("not found\n");
});

server.listen(port, host, () => {
  const addr = server.address();
  console.log(`listening http://${host}:${addr.port}`);
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => server.close(() => process.exit(0)));
}
