import { tag } from './security.ts';
import { one, run } from './storage.ts';
import { telegram, TelegramError } from './telegram.ts';

export const updates = ['message', 'edited_message', 'callback_query', 'my_chat_member', 'chat_member'];
const statusKey = 'webhook-status-v2';
const leaseKey = 'webhook-lease-v2';

async function writeStatus(env, value: string) {
  await run(env, `INSERT INTO runtime_state VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value`, statusKey, value);
}

export async function verifyWebhook(env, now: number) {
  if (env.SYNC_TELEGRAM_WEBHOOK !== '1' || !env.BOT_TOKEN || !env.WEBHOOK_SECRET) return;
  const origin = URL.parse(env.PUBLIC_ORIGIN ?? '');
  if (origin?.origin !== env.PUBLIC_ORIGIN || origin?.protocol !== 'https:') return;
  if (!/^[1-9]\d{0,15}$/.test(env.SUPER_ADMIN_ID ?? '')) return;
  await tag(env, 'health', 'ready');
  const target = `${origin.origin}/telegram`;
  const claim = String(now);
  if ((await webhookStatus(env)).webhookReady) return;
  const lease = await one(env, `INSERT INTO runtime_state VALUES(?,?)
    ON CONFLICT(name) DO UPDATE SET value=excluded.value
    WHERE CAST(runtime_state.value AS INTEGER) <= ? RETURNING name`, leaseKey, claim, now - 2 * 60000);
  if (!lease) return;

  let stage = 'read-existing';
  try {
    const current = await telegram(env, 'getWebhookInfo', {});
    if (current.url && current.url !== target) return writeStatus(env, 'endpoint-mismatch');
    stage = 'check-identity';
    const bot = await telegram(env, 'getMe', {});
    if (bot.username?.toLowerCase() !== env.BOT_USERNAME?.toLowerCase()) return writeStatus(env, 'bot-mismatch');
    stage = 'register';
    const configured = await telegram(env, 'setWebhook', { url: target, secret_token: env.WEBHOOK_SECRET,
      drop_pending_updates: false, allowed_updates: updates, ...(current.max_connections ? { max_connections: current.max_connections } : {}) });
    if (configured !== true) return writeStatus(env, 'registration-unconfirmed');
    stage = 'verify-registration';
    const check = await telegram(env, 'getWebhookInfo', {});
    const complete = check.url === target && updates.every(update => check.allowed_updates?.includes(update));
    return writeStatus(env, complete ? 'verified' : 'subscription-unconfirmed');
  } catch (error) {
    const code = error instanceof TelegramError ? error.code : 0;
    const suffix = [400, 401, 403, 404, 429, 500, 502, 503, 504, 530].includes(code) ? String(code) :
      (error instanceof TelegramError ? error.kind : 'unavailable');
    return writeStatus(env, `${stage}-${suffix}`);
  }
}

export async function webhookStatus(env) {
  const current = await one(env, 'SELECT value FROM runtime_state WHERE name=?', statusKey);
  if (!current) {
    const previous = await one(env, "SELECT 1 AS verified FROM runtime_state WHERE name='webhook-v1' AND value='verified'");
    if (previous) return { webhookReady: true };
  }
  if (current?.value === 'verified') return { webhookReady: true };
  const diagnostic = /^(?:endpoint-mismatch|bot-mismatch|registration-unconfirmed|subscription-unconfirmed|(?:read-existing|check-identity|register|verify-registration)-(?:400|401|403|404|429|500|502|503|504|530|timeout|network|credential-format|invalid-response|response|unavailable))$/;
  return current && diagnostic.test(current.value) ? { webhookReady: false, webhookStatus: current.value } : { webhookReady: false };
}
