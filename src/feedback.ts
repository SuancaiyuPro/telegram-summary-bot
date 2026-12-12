import { id, openSeal, seal } from './security.ts';
import { changed, claimRuntimeTask, one, run, telegramId } from './storage.ts';
import { redact } from './summaries.ts';
import { button, send, TelegramError } from './telegram.ts';
import { prompt, screen } from './ui.ts';

const maxChars = 1500;
const cooldown = 10 * 60000;
const credentialPattern = /\b(?:AIza[a-z0-9_-]{35}|Bearer[ \t]+[a-z0-9_.+/=-]{12,})\b|(?:^|[\s"'?&])(?:api[ _-]?key|token|secret|password)\s*["']?\s*[:=]\s*["']?[a-z0-9_.+/=-]{8,}/i;

export const isFeedbackView = (view?: string) => view === 'feedback-text' || view === 'feedback-confirm';

export function openFeedback(context) {
  return prompt(context, 'feedback-text', null,
    `Bug 反馈\n请用一条文字描述遇到的问题，可附上操作步骤和报错。最多 ${maxChars} 字符。\n确认后，反馈正文和编号会发送给机器人超级管理员。请先去除 API Key、密码和令牌。`, 'home');
}

export async function hasFeedbackDraft(env, actor: string) {
  return Boolean(await one(env, "SELECT 1 FROM sessions WHERE owner=? AND expires>? AND view IN ('feedback-text','feedback-confirm')", actor, Date.now()));
}

export async function previewFeedback(context, text: string) {
  const { env, actor } = context;
  const body = text.trim();
  if (!body || body.length > maxChars) return screen(context, `请输入 1–${maxChars} 个字符。`, [], 'home');
  if (redact(body) !== body || credentialPattern.test(body) ||
      [env.BOT_TOKEN, env.WEBHOOK_SECRET].some(secret => secret && body.includes(secret))) {
    return screen(context, '反馈里可能含有凭据。请移除后重新发送。', [], 'home');
  }
  const ticket = id().slice(0, 12);
  const sealed = await seal(env, 'session', actor, { body, ticket });
  const now = Date.now();
  const saved = await run(env, "UPDATE sessions SET view='feedback-confirm',sealed=?,expires=? WHERE owner=? AND expires>? AND view IN ('feedback-text','feedback-confirm')",
    sealed, now + 20 * 60000, actor, now);
  if (!changed(saved)) return screen(context, '反馈草稿已关闭。', [[button('填写反馈', 'feedback')]], 'home');
  return screen(context, `发送给超级管理员？\n\n${body}`, [
    [button('确认发送反馈', `fbsend:${ticket}`), button('重新填写', 'feedback')]
  ], 'home');
}

export async function submitFeedback(context, ticket: string) {
  const { env, actor } = context;
  const now = Date.now();
  const draft = await one(env, "SELECT sealed FROM sessions WHERE owner=? AND view='feedback-confirm' AND expires>?", actor, now);
  const data = draft && await openSeal(env, 'session', actor, draft.sealed);
  if (!/^[a-f0-9]{12}$/.test(ticket) || data?.ticket !== ticket) return screen(context, '反馈草稿已失效。', [[button('填写反馈', 'feedback')]], 'home');
  const recipient = telegramId(env.SUPER_ADMIN_ID);
  if (!recipient || recipient.startsWith('-')) return screen(context, '反馈暂时不可用。', [], 'home');
  const consumed = await run(env, "DELETE FROM sessions WHERE owner=? AND view='feedback-confirm' AND sealed=? AND expires>?", actor, draft.sealed, now);
  if (!changed(consumed)) return screen(context, '这份反馈已处理或已更新。', [], 'home');
  if (!await claimRuntimeTask(env, `feedback:${actor}`, now, cooldown)) return screen(context, '每个账号 10 分钟内可提交一条反馈。', [], 'home');

  const prefix = `Bug 反馈 · ${ticket}\n\n`;
  try {
    await send(env, recipient, prefix + data.body, {
      entities: [{ type: 'blockquote', offset: prefix.length, length: data.body.length }]
    }, 8000);
  } catch (error) {
    const status = error instanceof TelegramError && error.code === 0 ? '暂时无法确认反馈是否送达。' : '反馈暂时未能送达。';
    return screen(context, `${status}\n反馈编号 ${ticket}`, [], 'home');
  }
  return screen(context, `反馈已发送给超级管理员。\n反馈编号 ${ticket}`, [], 'home');
}
