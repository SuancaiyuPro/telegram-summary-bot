import html from "./index.html";
import javascript from "../../.wrangler/instant-view-setup.txt";

const PAGE = "/instant-view/setup";
const SCRIPT = PAGE + ".js";
const HEADERS = {
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'unsafe-inline'; connect-src wss://*.web.telegram.org; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-robots-tag": "noindex, nofollow",
};

export function serveInstantViewSetup(request, env) {
  const { pathname } = new URL(request.url);
  if (pathname !== PAGE && pathname !== SCRIPT) return undefined;
  if (request.method !== "GET") return new Response(null, { status: 405, headers: HEADERS });
  if (env.TG_INSTANT_VIEW) return new Response(null, { status: 404, headers: HEADERS });
  const headers = {
    ...HEADERS,
    "content-type": pathname === PAGE ? "text/html; charset=utf-8" : "text/javascript; charset=utf-8",
  };
  return new Response(pathname === PAGE ? html : javascript, { headers });
}
