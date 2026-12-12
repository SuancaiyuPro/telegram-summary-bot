import { button, send, telegram, TelegramError } from './telegram.ts';
import { setSession } from './storage.ts';

export const nav = (back: string) => [button('返回上一级', back), button('返回主页', 'home')];
export const editButtons = (undo: string, edit: string) => [button('撤销', undo), button('重新编辑', edit)];

export async function screen(context, text: string, rows = [], back?: string) {
  const { env, to, messageId } = context;
  const reply_markup = { inline_keyboard: back ? [...rows, nav(back)] : rows };
  if (messageId) {
    try {
      return await telegram(env, 'editMessageText', { chat_id: to, message_id: messageId, text, reply_markup, link_preview_options: { is_disabled: true } });
    } catch (error) {
      if (!(error instanceof TelegramError) || error.code !== 400) throw error;
    }
  }
  return send(env, to, text, { reply_markup });
}

export async function prompt(context, flow: string, data, text: string, back: string) {
  await setSession(context.env, context.actor, flow, data);
  return screen(context, text, [], back);
}

export function paginate(rows, page: number, route: string, more: boolean) {
  const buttons = [];
  if (page > 0) buttons.push(button('上一页', `${route}:${page - 1}`));
  if (more) buttons.push(button('下一页', `${route}:${page + 1}`));
  return buttons.length ? [...rows, buttons] : rows;
}

export function pageNumber(value: string) {
  return /^\d{1,5}$/.test(value ?? '') ? Number(value) : 0;
}
