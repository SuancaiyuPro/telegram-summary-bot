const { BOT_TOKEN, WEBHOOK_SECRET, PUBLIC_ORIGIN } = process.env;
const operation = process.argv[2];
const origin = URL.parse(PUBLIC_ORIGIN ?? '');

if (!/^[0-9]+:[A-Za-z0-9_-]+$/.test(BOT_TOKEN ?? '') || !['--set', '--status'].includes(operation) ||
    (operation === '--set' && (!/^[A-Za-z0-9_-]{32,256}$/.test(WEBHOOK_SECRET ?? '') || origin?.protocol !== 'https:' || origin.origin !== PUBLIC_ORIGIN))) {
  console.error('Provide scoped runtime secrets and run npm run webhook -- --status or --set.');
  process.exit(1);
}

try {
  const method = operation === '--set' ? 'setWebhook' : 'getWebhookInfo';
  const request = operation === '--set' ? {
    url: `${origin.origin}/telegram`, secret_token: WEBHOOK_SECRET, drop_pending_updates: false,
    allowed_updates: ['message', 'edited_message', 'callback_query', 'my_chat_member', 'chat_member']
  } : {};
  const result = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request),
    redirect: 'error', signal: AbortSignal.timeout(10000)
  }).then(response => response.json());
  if (!result.ok) throw new Error('telegram_request_failed');
  if (operation === '--set') console.log('Webhook registered.');
  else console.log(JSON.stringify({ configured: Boolean(result.result?.url), originMatches: origin ? result.result?.url === `${origin.origin}/telegram` : undefined, pendingUpdates: result.result?.pending_update_count, lastErrorAt: result.result?.last_error_date ?? null }));
} catch {
  console.error('Telegram webhook request failed.');
  process.exitCode = 1;
}
