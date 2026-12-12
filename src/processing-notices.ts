import { id, openSeal, seal } from './security.ts';
import { all, changed, run } from './storage.ts';
import { replyOptions, send, telegram } from './telegram.ts';

const minute = 60000;
type Notice = { id: string; chat: string; message: number };

export async function startProcessingNotice(env, request): Promise<Notice | null> {
  const chat = String(request.chat.id);
  const sent = await send(env, chat, '正在处理中…', replyOptions(request), 3000);
  if (!Number.isSafeInteger(sent?.message_id) || sent.message_id <= 0) return null;
  const notice = { id: id(), chat, message: sent.message_id };
  const now = Date.now();
  try {
    const sealed = await seal(env, 'processing-notice', notice.id, { chat, message: notice.message });
    await run(env, 'INSERT INTO processing_notices VALUES(?,?,?,?)', notice.id, sealed, now + 16 * minute, now + 47 * 60 * minute);
  } catch {
    // The active request can still remove the notice when recording its fallback fails.
  }
  return notice;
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
