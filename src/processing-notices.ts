import { id, openSeal, seal } from './security.ts';
import { all, changed, one, run } from './storage.ts';
import { replyOptions, send, telegram } from './telegram.ts';

const minute = 60000;
export type Notice = { id: string; chat: string; message: number };

export async function startProcessingNotice(env, request, text = '正在处理中…', options = replyOptions(request)): Promise<Notice | null> {
  const chat = String(request.chat.id);
  const sent = await send(env, chat, text, options, 3000);
  if (!Number.isSafeInteger(sent?.message_id) || sent.message_id <= 0) return null;
  const notice = { id: id(), chat, message: sent.message_id };
  try {
    await queueNoticeCleanup(env, notice, 16 * minute);
  } catch {
    // The active request can still remove the notice when recording its fallback fails.
  }
  return notice;
}

async function queueNoticeCleanup(env, notice: Notice, delay: number) {
  const now = Date.now();
  const { id, ...target } = notice;
  const sealed = await seal(env, 'processing-notice', id, target);
  await run(env, 'INSERT INTO processing_notices VALUES(?,?,?,?)', id, sealed, now + delay, now + 47 * 60 * minute);
}

export async function deleteCommandMessage(env, message) {
  if (!Number.isSafeInteger(message.message_id) || message.message_id <= 0) return;
  const chat = String(message.chat.id);
  try {
    await telegram(env, 'deleteMessage', { chat_id: chat, message_id: message.message_id }, 3000);
  } catch (error) {
    if (error?.code === 429) await queueNoticeCleanup(env, { id: id(), chat, message: message.message_id }, Math.max(60, error.retryAfter) * 1000);
  }
}

export async function processingNotice(env, identifier: string): Promise<Notice | null> {
  const row = await one(env, 'SELECT sealed FROM processing_notices WHERE id=?', identifier);
  return row ? { id: identifier, ...await openSeal(env, 'processing-notice', identifier, row.sealed) } : null;
}

export async function activateProcessingNotice(env, notice: Notice) {
  await telegram(env, 'editMessageText', { chat_id: notice.chat, message_id: notice.message, text: '正在处理中…' }, 3000);
}

export async function finishProcessingNotice(env, notice: Notice) {
  try {
    await telegram(env, 'deleteMessage', { chat_id: notice.chat, message_id: notice.message }, 3000);
  } catch (error) {
    if (![400, 403].includes(error?.code)) {
      const delay = Math.max(minute, (error?.retryAfter || 0) * 1000);
      await run(env, 'UPDATE processing_notices SET next_attempt=? WHERE id=?', Date.now() + delay, notice.id);
      return;
    }
  }
  await run(env, 'DELETE FROM processing_notices WHERE id=?', notice.id);
}

export async function recoverProcessingNotices(env, now: number) {
  const rows = await all(env, 'SELECT id,sealed FROM processing_notices WHERE next_attempt<=? AND expires>? ORDER BY next_attempt LIMIT 4', now, now);
  await Promise.allSettled(rows.map(async row => {
    const result = await run(env, 'UPDATE processing_notices SET next_attempt=? WHERE id=? AND next_attempt<=?', now + minute, row.id, now);
    if (!changed(result)) return;
    const target = await openSeal(env, 'processing-notice', row.id, row.sealed);
    await finishProcessingNotice(env, { id: row.id, ...target });
  }));
}
