import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "tailcat-browser",
    compatibilityDate: "2026-12-01",
    entrypoint: "worker/src/index.js",
    env: {
      ASSETS: bindings.assets(),
    },
  },
});
