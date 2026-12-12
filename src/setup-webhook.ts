import { tag } from './security.ts';
import { changed, one, run } from './storage.ts';
import { telegram } from './telegram.ts';

export const updates = ['message', 'edited_message', 'callback_query', 'my_chat_member', 'chat_member'];
const key = 'webhook-v1';

export async function verifyWebhook(env, now: number) {
  if (env.SYNC_TELEGRAM_WEBHOOK !== '1' || !env.BOT_TOKEN || !env.WEBHOOK_SECRET) return;
  const origin = URL.parse(env.PUBLIC_ORIGIN ?? '');
  if (origin?.origin !== env.PUBLIC_ORIGIN || origin?.protocol !== 'https:') return;
  if (!/^[1-9]\d{0,15}$/.test(env.SUPER_ADMIN_ID ?? '')) return;
  await tag(env, 'health', 'ready');
  const target = `${origin.origin}/telegram`;
  const claim = String(now);
  const result = await run(env, `INSERT INTO runtime_state VALUES(?,?)
    ON CONFLICT(name) DO UPDATE SET value=excluded.value
    WHERE runtime_state.value <> 'verified' AND CAST(runtime_state.value AS INTEGER) < ?`, key, claim, now - 2 * 60000);
  if (!changed(result)) return;

  const current = await telegram(env, 'getWebhookInfo', {});
  if (current.url && current.url !== target) return; // A different endpoint requires an explicit cutover.
  const bot = await telegram(env, 'getMe', {});
  if (bot.username?.toLowerCase() !== env.BOT_USERNAME?.toLowerCase()) return;
  const configured = await telegram(env, 'setWebhook', { url: target, secret_token: env.WEBHOOK_SECRET,
    drop_pending_updates: false, allowed_updates: updates, ...(current.max_connections ? { max_connections: current.max_connections } : {}) });
  if (configured !== true) return;
  const check = await telegram(env, 'getWebhookInfo', {});
  if (check.url !== target || !updates.every(update => check.allowed_updates?.includes(update))) return;
  await run(env, `UPDATE runtime_state SET value='verified' WHERE name=? AND value=?`, key, claim);
}

export async function webhookVerified(env) {
  return (await one(env, 'SELECT value FROM runtime_state WHERE name=?', key))?.value === 'verified';
}
