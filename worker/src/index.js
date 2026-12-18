// Cloudflare Worker for tailcat-browser. Serves the static page from ./dist
// (Workers Assets) and implements /__derp/sw.js.

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const method = request.method;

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
