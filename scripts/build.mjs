#!/usr/bin/env node
// Builds dist/: the js/wasm binary, wasm_exec.js, the static page,
// and a pre-gzipped main.wasm.gz for the Node server to serve.
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
const web = path.join(root, "web");

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { cwd: root, stdio: "inherit", ...opts });
  if (r.error) throw r.error;
  if (r.status !== 0) process.exit(r.status ?? 1);
}

const goEnv = { ...process.env, GOOS: "js", GOARCH: "wasm" };
// A GOSUMDB=off inherited from the shell blocks verification of the
// newer Go toolchain that tailcat's go.mod requires.
if (goEnv.GOSUMDB === "off") goEnv.GOSUMDB = "sum.golang.org";

const t0 = Date.now();
fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(dist, { recursive: true });

run("go", ["build", "-trimpath", "-ldflags=-s -w", "-o", path.join(dist, "main.wasm"), "./wasm"], { env: goEnv });

const goroot = spawnSync("go", ["env", "GOROOT"], { encoding: "utf8", env: goEnv }).stdout.trim();
const wasmExec = path.join(goroot, "lib", "wasm", "wasm_exec.js");
if (!fs.existsSync(wasmExec)) {
  console.error(`wasm_exec.js not found at ${wasmExec}`);
  process.exit(1);
}
fs.copyFileSync(wasmExec, path.join(dist, "wasm_exec.js"));

const wasm = fs.readFileSync(path.join(dist, "main.wasm"));
const wasmVersion = crypto.createHash("sha256").update(wasm).digest("hex").slice(0, 12);

for (const name of ["index.html", "app.js", "style.css", "sw.js", "llms.txt"]) {
  let data = fs.readFileSync(path.join(web, name));
  if (name === "app.js") {
    data = Buffer.from(data.toString("utf8").replaceAll("__WASM_VERSION__", wasmVersion));
  }
  fs.writeFileSync(path.join(dist, name), data);
}
const gz = zlib.gzipSync(wasm, { level: zlib.constants.Z_BEST_COMPRESSION });
fs.writeFileSync(path.join(dist, "main.wasm.gz"), gz);
// Cloudflare Workers Assets cap a single file at 25 MiB; the Worker serves
// /main.wasm from the pre-gzipped asset instead of uploading the raw wasm.
fs.writeFileSync(path.join(dist, ".assetsignore"), "main.wasm\n");

const mb = (n) => (n / (1 << 20)).toFixed(1) + " MB";
console.log(`built dist in ${((Date.now() - t0) / 1000).toFixed(1)}s: main.wasm ${mb(wasm.length)}, gzip ${mb(gz.length)}`);
