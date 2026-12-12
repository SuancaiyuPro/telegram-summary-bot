import { makeJob } from "./source.js";
import { telegram } from "./telegram.js";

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
  const setup = pathname === "/setup" && env.ENABLE_WEBHOOK_SETUP === "1";
  const diagnostic = pathname === "/diagnostics/telegram";
  if (request.method === "GET" && pathname === "/health") {
    const configured = Boolean(env.TG_BOT_TOKEN && env.TG_WEBHOOK_SECRET && env.BOT_USERNAME);
    return Response.json({ configured }, { status: configured ? 200 : 503 });
  }
  if (pathname !== "/telegram" && !setup && !diagnostic) return new Response(null, { status: 404 });
  if (request.method !== "POST") return new Response(null, { status: 405 });
  if (!env.TG_BOT_TOKEN || !env.TG_WEBHOOK_SECRET || !env.BOT_USERNAME) {
    return new Response(null, { status: 503 });
  }
  const supplied = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
  if (!(await secretsMatch(supplied, env.TG_WEBHOOK_SECRET))) {
    return new Response(null, { status: 403 });
  }
  if (setup) return configureWebhook(env, url);
  if (diagnostic) {
    try {
      const bot = await telegram(env.TG_BOT_TOKEN, "getMe");
      return Response.json({ reachable: true, username: bot.username });
    } catch (error) {
      return Response.json({ reachable: false, error: error instanceof Error ? error.message : "Unknown error" });
    }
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

async function configureWebhook(env, url) {
  const webhook = new URL("/telegram", url);
  if (webhook.protocol !== "https:") return new Response(null, { status: 400 });
  try {
    const bot = await telegram(env.TG_BOT_TOKEN, "getMe");
    if (bot.username?.toLowerCase() !== env.BOT_USERNAME.toLowerCase().replace(/^@/, "")) {
      return Response.json({ error: "Bot username does not match BOT_USERNAME" }, { status: 409 });
    }
    const info = await telegram(env.TG_BOT_TOKEN, "getWebhookInfo");
    if (info.url && info.url !== webhook.href) {
      return Response.json({ error: "The bot already uses another webhook" }, { status: 409 });
    }
    await telegram(env.TG_BOT_TOKEN, "setWebhook", {
      url: webhook.href,
      allowed_updates: ["message"],
      secret_token: env.TG_WEBHOOK_SECRET,
    });
    await telegram(env.TG_BOT_TOKEN, "setMyCommands", {
      commands: [
        { command: "summary", description: "总结所回复的消息" },
        { command: "help", description: "查看使用方法" },
        { command: "id", description: "查看用户和聊天 ID" },
      ],
    });
    const verified = await telegram(env.TG_BOT_TOKEN, "getWebhookInfo");
    if (verified.url !== webhook.href) return new Response(null, { status: 502 });
    return Response.json({ registered: true, username: bot.username, webhook: verified.url });
  } catch {
    return Response.json({ error: "Telegram setup failed. Check bot token and connectivity." }, { status: 502 });
  }
}
