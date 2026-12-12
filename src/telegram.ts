export class TelegramError extends Error {
  code: number;
  retryAfter: number;
  kind: string;
  constructor(code: number, retryAfter = 0, kind = 'response') {
    super('telegram_request_failed');
    this.code = code;
    this.retryAfter = retryAfter;
    this.kind = kind;
  }
}

export async function telegram(env, method: string, data, timeout = 15000) {
  const token = env.BOT_TOKEN?.trim();
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(token ?? '')) throw new TelegramError(0, 0, 'credential-format');
  let response;
  try {
    response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
      redirect: 'error', signal: AbortSignal.timeout(timeout)
    });
  } catch (error) {
    throw new TelegramError(0, 0, error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'timeout' : 'network');
  }
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.ok) {
    throw new TelegramError(Number(result?.error_code) || response.status, Number(result?.parameters?.retry_after) || 0, result ? 'response' : 'invalid-response');
  }
  return result.result;
}

export const escape = (text: string) => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
export const button = (text: string, callback_data: string) => ({ text, callback_data });
export const size = (text: string) => [...text.replace(/\s/gu, '')].length;
export const clip = (text: string, maximum: number) => Array.from(text).slice(0, maximum).join('');

export async function send(env, chat: string, text: string, options = {}, timeout = 15000) {
  return telegram(env, 'sendMessage', { chat_id: chat, text, link_preview_options: { is_disabled: true }, ...options }, timeout);
}

export async function adminOf(env, chat: string, user: string) {
  try {
    const member = await telegram(env, 'getChatMember', { chat_id: chat, user_id: Number(user) });
    return member.status === 'creator' || member.status === 'administrator';
  } catch (error) {
    if (error instanceof TelegramError && [400, 403].includes(error.code)) return false;
    throw error;
  }
}

export function botId(env) {
  return env.BOT_TOKEN.split(':')[0];
}

export function replyOptions(message) {
  return {
    reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
    ...(message.is_topic_message && message.message_thread_id ? { message_thread_id: message.message_thread_id } : {})
  };
}
