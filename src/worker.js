// Cloudflare Worker entry point.
// Static files in public/ are served automatically by Workers Static Assets.
// Only requests that don't match a file reach this code.
import { onRequestPost as fill } from "./fill.js";
import { onRequestPost as unlock } from "./unlock.js";
import { onRequestPost as job } from "./job.js";

// Durable Object class for the background queue and daily page cap.
export { Guard } from "./guard.js";

const routes = { "/api/fill": fill, "/api/job": job, "/api/unlock": unlock };

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    const handler = routes[pathname];
    if (handler) {
      if (request.method !== "POST") {
        return new Response(JSON.stringify({ error: "Use POST." }), {
          status: 405,
          headers: { "content-type": "application/json", allow: "POST" },
        });
      }
      return handler({ request, env, ctx });
    }
    if (pathname.startsWith("/api/")) {
      return new Response(JSON.stringify({ error: "Not found." }), { status: 404, headers: { "content-type": "application/json" } });
    }
    return env.ASSETS.fetch(request);
  },
};
