import { TelegramClient } from "@mtcute/web";
import wasm from "@mtcute/wasm/mtcute.wasm";
import QRCode from "qrcode";
import { createInstantViewClient, fetchInstantViewPage } from "../instant-view-client.js";
import { instantViewText } from "../instant-view-text.js";

const ARTICLE = "https://www.zhihu.com/question/1976423637591535699/answer/2113273511284324113";
const setup = document.querySelector("#setup");
const verification = document.querySelector("#verification");
const challenge = document.querySelector("#challenge");
const status = document.querySelector("#status");
const qr = document.querySelector("#qr");
const copy = document.querySelector("#copy");
const cancel = document.querySelector("#cancel");
let active;
let session;

function getInput(label, password, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    function cleanUp() {
      challenge.value = "";
      verification.hidden = true;
      verification.removeEventListener("submit", submit);
      signal.removeEventListener("abort", abort);
    }
    function submit(event) {
      event.preventDefault();
      const value = password ? challenge.value : challenge.value.trim();
      cleanUp();
      resolve(value);
    }
    function abort() {
      cleanUp();
      reject(signal.reason);
    }
    document.querySelector("#challenge-label").textContent = label;
    challenge.type = password ? "password" : "text";
    challenge.inputMode = password ? "text" : "numeric";
    challenge.autocomplete = password ? "current-password" : "one-time-code";
    verification.hidden = false;
    verification.addEventListener("submit", submit);
    signal.addEventListener("abort", abort, { once: true });
    challenge.focus();
  });
}

async function authorize(event) {
  event.preventDefault();
  if (active) return;
  const input = new FormData(setup);
  const ownerId = Number(input.get("owner"));
  const apiId = Number(input.get("apiId"));
  const apiHash = String(input.get("apiHash"));
  const phone = String(input.get("phone")).replace(/\s/g, "");
  const useQr = event.submitter?.value === "qr";
  if (!Number.isSafeInteger(ownerId) || ownerId < 1 || !Number.isSafeInteger(apiId) || apiId < 1 ||
      !/^[0-9a-f]{32}$/i.test(apiHash) || (!useQr && !/^\+\d{7,15}$/.test(phone))) {
    status.textContent = "请检查账号 ID、API 凭据和手机号格式。";
    return;
  }
  const controller = new AbortController();
  const signal = controller.signal;
  active = controller;
  const timer = setTimeout(() => controller.abort(), 180_000);
  setup.reset();
  setup.hidden = true;
  cancel.hidden = false;
  status.textContent = "正在连接 Telegram…";
  let client;
  let authenticated = false;
  try {
    client = new TelegramClient({ client: createInstantViewClient(apiId, wasm, apiHash, !useQr), disableUpdates: true });
    const password = () => getInput("两步验证密码", true, signal);
    if (useQr) {
      await client.signInQr({
        abortSignal: signal,
        password,
        onUrlUpdated(url) {
          qr.hidden = false;
          status.textContent = "用闲置账号打开 Telegram 的设置 → 设备 → 连接桌面设备，扫描二维码。";
          QRCode.toCanvas(qr, url, { width: 224 }, (error) => {
            if (error) controller.abort();
          });
        },
        onQrScanned() {
          qr.hidden = true;
          status.textContent = "已扫码，正在验证。";
        },
      });
    } else {
      await client.start({
        phone,
        abortSignal: signal,
        code: () => getInput("Telegram 验证码", false, signal),
        password,
        codeSentCallback() { status.textContent = "请查看闲置账号收到的 Telegram 登录消息。"; },
        invalidCodeCallback() { status.textContent = "Telegram 拒绝了刚才的输入，请核对后再试。"; },
      });
    }
    authenticated = true;
    qr.hidden = true;
    status.textContent = "授权成功，正在测试那篇知乎文章…";
    const text = instantViewText(await fetchInstantViewPage(client, ARTICLE, AbortSignal.timeout(10_000)));
    if (!text) {
      status.textContent = "Telegram 没有返回足够的预览正文。这次会话不会用于机器人。";
      return;
    }
    session = JSON.stringify({ ownerId, apiId, session: await client.exportSession() });
    status.textContent = `已读取 ${text.length} 个字符。复制密钥，保存为现有 Worker 的 TG_INSTANT_VIEW Secret。`;
    copy.hidden = false;
  } catch {
    status.textContent = signal.aborted ? "授权已结束。" : "无法完成授权或读取即时预览。请核对 Telegram 账号和连接。";
  } finally {
    clearTimeout(timer);
    qr.hidden = true;
    cancel.hidden = true;
    if (authenticated && !session) await client.call({ _: "auth.logOut" }, { timeout: 5_000 }).catch(() => {});
    await client?.destroy().catch(() => {});
    active = undefined;
    setup.hidden = Boolean(session);
  }
}

setup.addEventListener("submit", authorize);
cancel.addEventListener("click", () => active?.abort());
copy.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(session);
    status.textContent = "已复制。请直接粘贴到 Cloudflare Worker 的 Secret 值。";
  } catch {
    status.textContent = "浏览器未允许复制，请授权剪贴板访问后再试。";
  }
});
for (const button of setup.querySelectorAll("button")) button.disabled = false;
status.textContent = "请选择登录方式。";
