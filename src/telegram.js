export class TelegramError extends Error {
  constructor(method, code, retryAfter, detail) {
    super(`Telegram ${method} (${code})${detail ? ": " + detail : ""}`);
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export async function telegram(token, method, payload = {}) {
  const botToken = token?.trim();
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(botToken ?? "")) {
    throw new TelegramError(method, "invalid token format");
  }
  const response = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  }).catch((error) => {
    const message = String(error?.message ?? "connection failed");
    const detail = message.replaceAll(botToken, "[redacted]").replace(/https?:\/\/[^\s"\x27]+/g, "[URL]").slice(0, 160);
    throw new TelegramError(method, "network", undefined, detail);
  });

  const envelope = await response.json().catch(() => null);
  if (!response.ok || !envelope?.ok) {
    throw new TelegramError(method, envelope?.error_code ?? response.status, envelope?.parameters?.retry_after);
  }
  return envelope.result;
}

export function sendReply(token, job, text) {
  return telegram(token, "sendMessage", {
    chat_id: job.chatId,
    message_thread_id: job.threadId,
    reply_parameters: { message_id: job.messageId, allow_sending_without_reply: true },
    link_preview_options: { is_disabled: true },
    text,
  });
}
