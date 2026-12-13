import { id, openSeal, seal, tag } from './security.ts';
import { changed, one, stmt } from './storage.ts';
import { button } from './telegram.ts';

const retryTtl = 15 * 60000;
export const isRetryCallback = (value: unknown) => typeof value === 'string' && value.startsWith('retry:');

export async function retryMarkup(env, owner: string, message, source, command: boolean) {
  const ticket = id();
  const chat = await tag(env, 'retry-chat', message.chat.id);
  const original = message.reply_to_message;
  const request = {
    chat: { id: message.chat.id, type: message.chat.type, has_protected_content: message.chat.has_protected_content },
    message_id: message.message_id, from: { id: message.from.id }, has_protected_content: message.has_protected_content,
    is_topic_message: message.is_topic_message, message_thread_id: message.message_thread_id,
    ...(message.external_reply ? { external_reply: true } : {}),
    ...(original?.chat ? { reply_to_message: {
      message_id: original.message_id, has_protected_content: original.has_protected_content,
      chat: { id: original.chat.id, has_protected_content: original.chat.has_protected_content }
    } } : {})
  };
  const payload = await seal(env, 'summary-retry', ticket, { message: request, source, command });
  await stmt(env, 'INSERT INTO summary_retries VALUES(?,?,?,?,?)', ticket, owner, chat, payload, Date.now() + retryTtl).run();
  return { reply_markup: { inline_keyboard: [[button('重试', `retry:${ticket}`)]] } };
}

export async function enqueueRetry(env, query, identifier: number) {
  const ticket = query.data.slice('retry:'.length);
  if (!/^[a-f0-9]{32}$/.test(ticket) || !query.from?.id || query.from.is_bot || !query.message?.chat?.id) return null;
  const [owner, chat] = await Promise.all([tag(env, 'person', query.from.id), tag(env, 'retry-chat', query.message.chat.id)]);
  const now = Date.now();
  const grant = await one(env, 'SELECT sealed FROM summary_retries WHERE id=? AND owner=? AND chat=? AND expires>?', ticket, owner, chat, now);
  if (!grant) return null;
  const retry = await openSeal(env, 'summary-retry', ticket, grant.sealed);
  const payload = await seal(env, 'update', String(identifier), { retry_summary: retry });
  const [inserted] = await env.DB.batch([
    stmt(env, "INSERT OR IGNORE INTO inbox(id,sealed,created,state) SELECT ?,?,?,'preparing' FROM summary_retries WHERE id=? AND owner=? AND chat=? AND expires>?",
      identifier, payload, now, ticket, owner, chat, now),
    stmt(env, 'DELETE FROM summary_retries WHERE id=? AND owner=? AND chat=? AND changes()=1', ticket, owner, chat)
  ]);
  return changed(inserted) ? retry : null;
}
