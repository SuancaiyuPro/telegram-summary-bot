import { telegram } from "../src/telegram.js";

const { TG_BOT_TOKEN, TG_WEBHOOK_SECRET, WORKER_URL } = process.env;

async function main() {
  if (!TG_BOT_TOKEN || !/^[A-Za-z0-9_-]{24,256}$/.test(TG_WEBHOOK_SECRET ?? "")) {
    throw new Error("请在 .dev.vars 填写 TG_BOT_TOKEN 和至少 24 个字符的 TG_WEBHOOK_SECRET。");
  }
  const workerUrl = new URL(WORKER_URL ?? "");
  if (workerUrl.protocol !== "https:" || workerUrl.username || workerUrl.password) {
    throw new Error("WORKER_URL 必须是已部署的 HTTPS 地址。");
  }
  const health = await fetch(new URL("/health", workerUrl), {
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  if (!health?.ok) {
    throw new Error("Worker 未就绪，请检查 WORKER_URL 和 Worker 的三个变量。");
  }

  const bot = await telegram(TG_BOT_TOKEN, "getMe");
  if (process.argv.includes("--status")) {
    const info = await telegram(TG_BOT_TOKEN, "getWebhookInfo");
    console.log(`机器人：@${bot.username}\nWebhook：${info.url || "未绑定"}\n待处理更新：${info.pending_update_count}`);
    if (info.last_error_message) console.log(`Telegram 最近一次投递错误：${info.last_error_message}`);
    return;
  }

  const webhookUrl = new URL("/telegram", workerUrl).href;
  const probe = await fetch(webhookUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "X-Telegram-Bot-Api-Secret-Token": TG_WEBHOOK_SECRET,
    },
    body: "{}",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (probe.status !== 204) {
    throw new Error("Worker 没有通过 Webhook 验证，请检查两边的 TG_WEBHOOK_SECRET 是否一致。");
  }
  const existing = await telegram(TG_BOT_TOKEN, "getWebhookInfo");
  if (existing.url && existing.url !== webhookUrl) {
    throw new Error("这个机器人已经绑定其他 Webhook，请使用新机器人或先迁移已有 Webhook。");
  }
  await telegram(TG_BOT_TOKEN, "setWebhook", {
    url: webhookUrl,
    allowed_updates: ["message"],
    secret_token: TG_WEBHOOK_SECRET,
  });
  await telegram(TG_BOT_TOKEN, "setMyCommands", {
    commands: [
      { command: "summary", description: "总结所回复的消息" },
      { command: "help", description: "查看使用方法" },
      { command: "id", description: "查看用户和聊天 ID" },
    ],
  });
  console.log(`Webhook 已登记。请给 @${bot.username} 发 /start，再转发一条消息试试。`);
}

main().catch((error) => {
  console.error(error instanceof TypeError ? "地址或网络不可用，请检查 WORKER_URL。" : error.message);
  process.exitCode = 1;
});
