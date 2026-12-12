import { id, openSeal, seal } from './security.ts';
import { all, changed, identityOf, one, run, stmt } from './storage.ts';
import { send, size, telegram, TelegramError } from './telegram.ts';
import { redact } from './summaries.ts';
import { botPolicy } from './policy.ts';

const hour = 3600000;
const period = 47 * hour;
const ready = "state IN ('pending','sending','edit_pending','editing')";

export async function createBroadcast(env, actor: string, target: string, text: string) {
  const identifier = id();
  const body = await seal(env, 'broadcast', identifier, redact(text));
  const jobs = [stmt(env, 'INSERT INTO broadcasts(id,actor,target,sealed,created) VALUES(?,?,?,?,?)', identifier, actor, target, body, Date.now())];
  if (target !== 'chats') jobs.push(stmt(env, "INSERT INTO deliveries(broadcast,kind,recipient) SELECT ?,'person',id FROM people WHERE started=1", identifier));
  if (target !== 'people') jobs.push(stmt(env, "INSERT INTO deliveries(broadcast,kind,recipient) SELECT ?,'chat',id FROM chats WHERE present=1 AND blocked=0", identifier));
  await env.DB.batch(jobs);
  return identifier;
}

export async function reviseBroadcast(env, actor: string, identifier: string, version: number, text: string) {
  const body = await seal(env, 'broadcast', identifier, redact(text));
  const [result] = await env.DB.batch([
    stmt(env, `UPDATE broadcasts SET sealed=?,reported=0,version=version+1 WHERE id=? AND actor=? AND version=? AND cancelled=0 AND created>=?
      AND NOT EXISTS(SELECT 1 FROM deliveries WHERE broadcast=? AND ${ready})`, body, identifier, actor, version, Date.now() - period, identifier),
    stmt(env, `UPDATE deliveries SET state='edit_pending',attempt=NULL WHERE broadcast=? AND message IS NOT NULL AND state IN ('sent','edit_failed') AND changes()=1`, identifier)
  ]);
  return changed(result);
}

export async function cancelBroadcast(env, actor: string, identifier: string) {
  const result = await run(env, 'UPDATE broadcasts SET cancelled=1 WHERE id=? AND actor=? AND cancelled=0 AND created>=?', identifier, actor, Date.now() - period);
  return changed(result);
}

async function deliver(env, row, now: number) {
  const editing = row.state === 'edit_pending';
  const running = editing ? 'editing' : 'sending';
  const claim = await run(env, `UPDATE deliveries SET state=?,attempt=? WHERE broadcast=? AND kind=? AND recipient=? AND state=?
    AND EXISTS(SELECT 1 FROM broadcasts WHERE id=? AND cancelled=0)`, running, now, row.broadcast, row.kind, row.recipient, row.state, row.broadcast);
  if (!changed(claim)) return;
  const update = (state, message = row.message, attempt = now) => run(env, `UPDATE deliveries SET state=?,message=?,attempt=?
    WHERE broadcast=? AND kind=? AND recipient=? AND state=?`, state, message, attempt, row.broadcast, row.kind, row.recipient, running);
  try {
    const broadcast = await one(env, 'SELECT * FROM broadcasts WHERE id=?', row.broadcast);
    if (broadcast.cancelled) return update(editing ? 'sent' : 'cancelled');
    if (row.kind === 'chat' && !await one(env, 'SELECT 1 FROM chats WHERE id=? AND blocked=0 AND present=1', row.recipient)) return update(editing ? 'edit_failed' : 'failed');
    const target = await identityOf(env, row.kind, row.recipient);
    if (!target) return update(editing ? 'edit_failed' : 'failed');
    const content = await openSeal(env, 'broadcast', broadcast.id, broadcast.sealed);
    const { foldAfter } = botPolicy(env);
    const type = foldAfter > 0 && size(content) > foldAfter ? 'expandable_blockquote' : 'blockquote';
    const entities = [{ type, offset: 0, length: content.length }];
    if (editing) {
      await telegram(env, 'editMessageText', { chat_id: target.id, message_id: row.message, text: content, entities, link_preview_options: { is_disabled: true } });
      return update('sent');
    }
    const result = await send(env, target.id, content, { entities });
    return update('sent', result.message_id);
  } catch (error) {
    if (error instanceof TelegramError && error.code === 429) return update(row.state, row.message, now + Math.max(60, error.retryAfter) * 1000);
    return update(editing ? 'edit_failed' : error instanceof TelegramError && error.code === 0 ? 'unknown' : 'failed');
  }
}

async function undoDelivery(env, row, now: number) {
  const claim = await run(env, "UPDATE deliveries SET state='deleting',attempt=? WHERE broadcast=? AND kind=? AND recipient=? AND state=?", now, row.broadcast, row.kind, row.recipient, row.state);
  if (!changed(claim)) return;
  let state = 'removed';
  let attempt = now;
  try {
    const target = await identityOf(env, row.kind, row.recipient);
    await telegram(env, 'deleteMessage', { chat_id: target.id, message_id: row.message });
  } catch (error) {
    state = 'remove_failed';
    if (error instanceof TelegramError && error.code === 429) {
      state = row.state;
      attempt += Math.max(60, error.retryAfter) * 1000;
    }
  }
  await run(env, "UPDATE deliveries SET state=?,attempt=? WHERE broadcast=? AND kind=? AND recipient=? AND state='deleting'", state, attempt, row.broadcast, row.kind, row.recipient);
}

async function report(env, broadcast) {
  const undo = Boolean(broadcast.cancelled);
  const rows = await all(env, 'SELECT state,count(*) AS total FROM deliveries WHERE broadcast=? GROUP BY state', broadcast.id);
  const totals = Object.fromEntries(rows.map(row => [row.state, row.total]));
  const field = undo ? 'undo_reported' : 'reported';
  const condition = undo ? "cancelled=1" : "cancelled=0";
  const claimed = await run(env, `UPDATE broadcasts SET ${field}=1 WHERE id=? AND ${field}=0 AND version=? AND ${condition}`, broadcast.id, broadcast.version);
  if (!changed(claimed)) return;
  const recipient = await identityOf(env, 'person', broadcast.actor);
  if (!recipient) return;
  const message = undo
    ? `公告撤销结束。已删除 ${totals.removed ?? 0} 条，已取消 ${totals.cancelled ?? 0} 条待发，未能确认撤回 ${((totals.remove_failed ?? 0) + (totals.unknown ?? 0))} 条。`
    : `公告处理完毕。成功 ${totals.sent ?? 0}，失败 ${(totals.failed ?? 0) + (totals.edit_failed ?? 0)}，发送结果未知 ${totals.unknown ?? 0}。`;
  const markup = undo ? {} : { reply_markup: { inline_keyboard: [[{ text: '撤销', callback_data: `bu:${broadcast.id}` }, { text: '重新编辑', callback_data: `be:${broadcast.id}` }]] } };
  try {
    await send(env, recipient.id, message, markup);
  } catch (error) {
    if (error instanceof TelegramError && error.code === 429) await run(env, `UPDATE broadcasts SET ${field}=0 WHERE id=? AND version=?`, broadcast.id, broadcast.version);
  }
}

export async function runBroadcasts(env, now: number) {
  const policy = botPolicy(env);
  await env.DB.batch([
    stmt(env, "UPDATE deliveries SET state='unknown' WHERE state='sending' AND attempt<?", now - 3 * 60000),
    stmt(env, "UPDATE deliveries SET state='edit_failed' WHERE state='editing' AND attempt<?", now - 3 * 60000),
    stmt(env, "UPDATE deliveries SET state='remove_failed' WHERE state='deleting' AND attempt<?", now - 3 * 60000),
    stmt(env, "UPDATE deliveries SET state='failed' WHERE state='pending' AND broadcast IN (SELECT id FROM broadcasts WHERE created<? AND cancelled=0)", now - period),
    stmt(env, "UPDATE deliveries SET state='edit_failed' WHERE state='edit_pending' AND broadcast IN (SELECT id FROM broadcasts WHERE created<? AND cancelled=0)", now - period),
    stmt(env, "UPDATE deliveries SET state=CASE WHEN message IS NULL THEN 'cancelled' ELSE 'sent' END,attempt=NULL WHERE state IN ('pending','edit_pending') AND broadcast IN (SELECT id FROM broadcasts WHERE cancelled=1)")
  ]);
  const pending = policy.enabled && policy.announcements ? await all(env, `SELECT d.* FROM deliveries d JOIN broadcasts b ON b.id=d.broadcast WHERE b.cancelled=0
    AND d.state IN ('pending','edit_pending') AND (d.attempt IS NULL OR d.attempt<=?) ORDER BY b.created LIMIT 8`, now) : [];
  await Promise.allSettled(pending.map(row => deliver(env, row, now)));
  const retract = await all(env, `SELECT d.* FROM deliveries d JOIN broadcasts b ON b.id=d.broadcast WHERE b.cancelled=1
    AND d.state IN ('sent','edit_failed') AND d.message IS NOT NULL AND (d.attempt IS NULL OR d.attempt<=?) ORDER BY b.created LIMIT 8`, now);
  await Promise.allSettled(retract.map(row => undoDelivery(env, row, now)));
  const reports = await all(env, `SELECT b.* FROM broadcasts b WHERE (b.cancelled=0 AND b.reported=0 AND NOT EXISTS(SELECT 1 FROM deliveries WHERE broadcast=b.id AND ${ready}))
    OR (b.cancelled=1 AND b.undo_reported=0 AND NOT EXISTS(SELECT 1 FROM deliveries WHERE broadcast=b.id AND state IN ('sent','sending','editing','edit_failed','deleting','pending','edit_pending'))) LIMIT 8`);
  await Promise.allSettled(reports.map(row => report(env, row)));
  await run(env, 'DELETE FROM broadcasts WHERE created<? AND (reported=1 OR undo_reported=1)', now - 49 * hour);
}
