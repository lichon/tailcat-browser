#!/usr/bin/env node
// Builds dist/: bundles web/app.js (with the pure-JS tailcat client) and
// copies the static page assets.
import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
const web = path.join(root, "web");

const t0 = Date.now();
fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(dist, { recursive: true });

await build({
  entryPoints: [path.join(web, "app.js")],
  bundle: true,
  format: "esm",
  target: ["es2022"],
  outfile: path.join(dist, "app.js"),
  logLevel: "warning",
});

await build({
  entryPoints: [path.join(web, "sw.js")],
  bundle: true,
  format: "iife",
  target: ["es2022"],
  outfile: path.join(dist, "sw.js"),
  logLevel: "warning",
});

for (const name of ["index.html", "style.css", "llms.txt"]) {
  fs.copyFileSync(path.join(web, name), path.join(dist, name));
}

const appSize = fs.statSync(path.join(dist, "app.js")).size;
console.log(`built dist in ${((Date.now() - t0) / 1000).toFixed(1)}s: app.js ${(appSize / 1024).toFixed(0)} KB`);
