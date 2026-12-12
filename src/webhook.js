import { makeJob } from "./source.js";

async function secretsMatch(supplied, expected) {
  if (!supplied || supplied.length !== expected.length) return false;
  const encoder = new TextEncoder();
  const [first, second] = await Promise.all([supplied, expected].map((value) =>
    crypto.subtle.digest("SHA-256", encoder.encode(value)).then((bytes) => new Uint8Array(bytes)),
  ));
  let diff = 0;
  for (let index = 0; index < first.length; index++) diff |= first[index] ^ second[index];
  return diff === 0;
}

export async function handleWebhook(request, env) {
  const url = new URL(request.url);
  const { pathname } = url;
  if (request.method === "GET" && pathname === "/health") {
    const configured = Boolean(env.TG_BOT_TOKEN && env.TG_WEBHOOK_SECRET && env.BOT_USERNAME);
    return Response.json({ configured }, { status: configured ? 200 : 503 });
  }
  if (pathname !== "/telegram") return new Response(null, { status: 404 });
  if (request.method !== "POST") return new Response(null, { status: 405 });
  if (!env.TG_BOT_TOKEN || !env.TG_WEBHOOK_SECRET || !env.BOT_USERNAME) {
    return new Response(null, { status: 503 });
  }
  const supplied = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
  if (!(await secretsMatch(supplied, env.TG_WEBHOOK_SECRET))) {
    return new Response(null, { status: 403 });
  }

  const update = await request.json().catch(() => null);
  if (!update || typeof update !== "object") return new Response(null, { status: 400 });
  const job = makeJob(update, env);
  if (!job) return new Response(null, { status: 204 });

  try {
    const result = await env.SUMMARIES.createBatch({
      instances: [{ id: `telegram-${update.update_id}`, params: job }],
    });
    if (result.errors.some((entry) => entry.code !== 10405)) {
      return new Response(null, { status: 503 });
    }
    return new Response(null, { status: 204 });
  } catch {
    return new Response(null, { status: 503 });
  }
}
