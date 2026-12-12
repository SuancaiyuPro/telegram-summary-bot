import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { TelegramClient } from "@mtcute/web";
import { publicArticleUrl } from "../src/article.js";
import { createInstantViewClient, fetchInstantViewPage } from "../src/instant-view-client.js";
import { instantViewText } from "../src/instant-view-text.js";

const defaultArticle = "https://www.zhihu.com/question/1976423637591535699/answer/2113273511284324113";

function storeWorkerSecret(value) {
  const wrangler = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));
  return new Promise((resolve, reject) => {
    const command = spawn(process.execPath, [wrangler, "secret", "put", "TG_INSTANT_VIEW", "--name", "telegram-summary-bot"], {
      stdio: ["pipe", "inherit", "inherit"],
    });
    command.stdin.on("error", reject);
    command.once("error", reject);
    command.once("exit", (code) => code === 0 ? resolve() : reject(new Error("Cloudflare 没有确认保存会话。")));
    command.stdin.end(value);
  });
}

async function main() {
  if (process.argv.includes("--help")) {
    console.log("用法：npm run instant-view:authorize -- [公开的 HTTPS 文章链接]");
    console.log("请先在 @SummaryRobot_bot 私聊执行 /id，确认主账号 ID，然后用 npx wrangler login 登录 Cloudflare。");
    return;
  }
  if (!process.stdin.isTTY) throw new Error("请在本机交互式终端运行。");
  const article = publicArticleUrl(process.argv[2] ?? defaultArticle);
  if (!article) throw new Error("请输入公开的 HTTPS 文章链接。");

  let hidden = false;
  const output = new Writable({
    write(chunk, encoding, callback) {
      if (!hidden) process.stdout.write(chunk);
      callback();
    },
  });
  const input = createInterface({ input: process.stdin, output, terminal: true });
  input.on("SIGINT", () => input.close());
  async function ask(prompt, secret = false) {
    if (secret) process.stdout.write(prompt);
    hidden = secret;
    try {
      return (await input.question(secret ? "" : prompt)).trim();
    } finally {
      hidden = false;
      if (secret) process.stdout.write("\n");
    }
  }

  let client;
  let authorized = false;
  let stored = false;
  try {
    const ownerId = Number(await ask("你的主账号 ID（通过机器人私聊 /id 查看）："));
    const apiId = Number(await ask("闲置账号的 Telegram API ID："));
    const apiHash = await ask("闲置账号的 API Hash：", true);
    const phone = await ask("闲置账号手机号（含国家区号）：", true);
    if (!Number.isSafeInteger(ownerId) || ownerId <= 0 || !Number.isSafeInteger(apiId) || apiId <= 0 ||
        !/^[a-f\d]{32}$/i.test(apiHash) || !/^\+\d{7,15}$/.test(phone)) {
      throw new Error("请检查输入格式。");
    }
    const wasm = await readFile(fileURLToPath(import.meta.resolve("@mtcute/wasm/mtcute.wasm")));
    client = new TelegramClient({ client: createInstantViewClient(apiId, wasm, apiHash), disableUpdates: true });
    console.log("正在连接 Telegram。登录信息不会写入文件或输出到屏幕。");
    await client.start({
      phone,
      code: () => ask("Telegram 登录验证码：", true),
      password: () => ask("Telegram 两步验证密码：", true),
      abortSignal: AbortSignal.timeout(180_000),
    });
    authorized = true;
    const page = await fetchInstantViewPage(client, article.href, AbortSignal.timeout(10_000));
    const text = instantViewText(page);
    if (!text) {
      console.log("Telegram 没有为这篇文章返回足够的预览正文，未启用功能。");
      return;
    }
    console.log(`已读到 ${text.length} 个字符的预览正文。`);
    input.close();
    await storeWorkerSecret(JSON.stringify({ ownerId, apiId, session: await client.exportSession() }));
    stored = true;
    console.log("已设置 Worker Secret。请在主账号私聊中转发原文章链接，验证云端摘要。");
  } finally {
    input.close();
    if (authorized && !stored) {
      await client.call({ _: "auth.logOut" }, { timeout: 5_000 }).catch(() => {
        console.error("请在闲置账号的 Telegram 设置 → 设备中结束本次登录会话。");
      });
    }
    await client?.destroy();
  }
}

main().catch((error) => {
  const code = error.name === "Error" && /^[\p{Script=Han}，。\s]+$/u.test(error.message) ? error.message : error.name;
  console.error(`即时预览设置失败（${code}）。`);
  process.exitCode = 1;
});
