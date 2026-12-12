export class TelegramError extends Error {
  code: number;
  retryAfter: number;
  constructor(code: number, retryAfter = 0) {
    super('telegram_request_failed');
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export async function telegram(env, method: string, data) {
  let result;
  try {
    const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
      redirect: 'error', signal: AbortSignal.timeout(8500)
    });
    result = await response.json();
  } catch {
    throw new TelegramError(0);
  }
  if (!result.ok) throw new TelegramError(Number(result.error_code) || 0, Number(result.parameters?.retry_after) || 0);
  return result.result;
}

export const escape = (text: string) => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
export const button = (text: string, callback_data: string) => ({ text, callback_data });
export const size = (text: string) => [...text.replace(/\s/gu, '')].length;
export const clip = (text: string, maximum: number) => Array.from(text).slice(0, maximum).join('');

export async function send(env, chat: string, text: string, options = {}) {
  return telegram(env, 'sendMessage', { chat_id: chat, text, link_preview_options: { is_disabled: true }, ...options });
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
