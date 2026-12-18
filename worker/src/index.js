// Cloudflare Worker for tailcat-browser. Serves the static page from ./dist
// (Workers Assets) and implements /main.wasm (from the pre-gzipped asset)
// and /__derp/sw.js.

async function serveWasm(request, env) {
  const asset = await env.ASSETS.fetch(
    new Request(new URL("/main.wasm.gz", request.url).toString(), { method: "GET" }),
  );
  if (!asset.ok) {
    return new Response("main.wasm is missing\n", {
      status: 500,
      headers: { "Content-Type": "text/plain" },
    });
  }
  // Cloudflare strips a Worker-set Content-Encoding, so inflate the
  // pre-gzipped asset here and let the edge handle transport encoding.
  const headers = new Headers();
  headers.set("Content-Type", "application/wasm");
  headers.set("Cache-Control", "public, max-age=31536000, immutable");
  if (request.method === "HEAD") return new Response(null, { status: 200, headers });
  const body = asset.body.pipeThrough(new DecompressionStream("gzip"));
  return new Response(body, { status: 200, headers });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const method = request.method;

    if (url.pathname === "/main.wasm") {
      if (method !== "GET" && method !== "HEAD") return methodNotAllowed();
      return serveWasm(request, env);
    }
    if (url.pathname === "/__derp/sw.js") {
      if (method !== "GET" && method !== "HEAD") return methodNotAllowed();
      const asset = await env.ASSETS.fetch(
        new Request(new URL("/sw.js", request.url).toString(), { method: "GET" }),
      );
      const headers = new Headers(asset.headers);
      headers.set("Content-Type", "text/javascript; charset=utf-8");
      headers.set("Cache-Control", "no-store");
      headers.set("Service-Worker-Allowed", "/");
      return new Response(method === "HEAD" ? null : asset.body, { status: asset.status, headers });
    }
    return new Response("not found\n", {
      status: 404,
      headers: { "Content-Type": "text/plain" },
    });
  },
};

function methodNotAllowed() {
  return new Response("method not allowed\n", {
    status: 405,
    headers: { Allow: "GET, HEAD", "Content-Type": "text/plain" },
  });
}
