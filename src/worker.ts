import { equalText, openSeal, readJson, seal, tag } from './security.ts';
import { all, chatTag, identifyChat, one, rememberPerson, run, stmt } from './storage.ts';
import { adminOf, botAdminStatus, botReadsGroupMessages, replyOptions, send, telegram } from './telegram.ts';
import { capture, manualSummary, runSchedules } from './summaries.ts';
import { intake } from './intake.ts';
import { handleInput, menu } from './menu.ts';
import { screen } from './ui.ts';
import { runBroadcasts } from './broadcasts.ts';
import { verifyWebhook, webhookStatus } from './setup-webhook.ts';
import { commandsReady, syncBotCommands } from './bot-commands.ts';
import { verifyWorkersAi, workersAiEnabled, workersAiReady } from './workers-ai.ts';
import { summarySource } from './sources.ts';
import { recoverProcessingNotices } from './processing-notices.ts';
import { botPolicy, withPolicy } from './policy.ts';
import { hasFeedbackDraft, isFeedbackView, previewFeedback } from './feedback.ts';

const minute = 60000;
const day = 24 * 60 * minute;
const groupTypes = new Set(['group', 'supergroup']);
const legacyRuntime = new WeakMap();
const isSummary = (command: string) => command === 'sum' || command === 'summary';

function runtimeEnv(env) {
  if (env.BOT_TOKEN && env.BOT_TOKEN.trim() === env.BOT_TOKEN && env.WEBHOOK_SECRET) return env;
  if (!legacyRuntime.has(env)) {
    legacyRuntime.set(env, { ...env, BOT_TOKEN: (env.BOT_TOKEN || env.TG_BOT_TOKEN)?.trim(), WEBHOOK_SECRET: env.WEBHOOK_SECRET || env.TG_WEBHOOK_SECRET });
  }
  return legacyRuntime.get(env);
}

function commandOf(env, text: string) {
  const match = text?.match(/^\/([a-zA-Z]+)(?:@([a-zA-Z0-9_]+))?(?:\s|$)/);
  if (!match || (match[2] && match[2].toLowerCase() !== env.BOT_USERNAME?.replace(/^@/, '').toLowerCase())) return '';
  return match[1].toLowerCase();
}

async function privateMessage(env, message) {
  if (!message.from || message.from.is_bot) return;
  const actor = await rememberPerson(env, message.from, true);
  const context = { env, actor, to: String(message.chat.id) };
  const command = commandOf(env, message.text);
  const { imageMb } = botPolicy(env);
  if (['start', 'menu', 'cancel'].includes(command)) return menu(context, 'home');
  if (await hasFeedbackDraft(env, actor)) {
    if (typeof message.text === 'string' && !message.forward_origin) return previewFeedback(context, message.text);
    return screen(context, '请直接输入反馈文字。', [], 'home');
  }
  if (isSummary(command) || message.forward_origin) {
    return manualSummary(env, actor, message, summarySource(message, Boolean(message.forward_origin), imageMb));
  }
  const source = summarySource(message, true, imageMb);
  const summarizeHere = () => manualSummary(env, actor, message, source);
  if (typeof message.text === 'string' && !message.text.startsWith('/')) return handleInput(context, message.text, summarizeHere);
  if (!message.text && (source.attachment || source.text || source.notes.length)) return summarizeHere();
  return menu(context, 'home');
}

async function callback(env, query) {
  const chat = query.message?.chat;
  if (!query.from || query.from.is_bot || chat?.type !== 'private' || chat.id !== query.from.id || typeof query.data !== 'string' || query.data.length > 64) return;
  const actor = await rememberPerson(env, query.from, true);
  const context = { env, actor, to: String(chat.id), messageId: query.message?.message_id };
  try {
    return await menu(context, query.data);
  } catch {
    return screen(context, '操作暂时无法完成，请重试。', [], 'home').catch(() => {});
  }
}

async function groupMessage(env, message) {
  const group = await chatTag(env, message.chat.id);
  const status = await one(env, 'SELECT present,blocked FROM chats WHERE id=?', group);
  if (status?.blocked || status?.present === 0 || !message.from || message.from.is_bot) return;
  const command = commandOf(env, message.text);
  const to = String(message.chat.id);
  const reply = replyOptions(message);
  const user = String(message.from.id);
  if (command === 'setup') {
    const limits = botPolicy(env);
    if (!limits.enabled || !limits.schedules) return send(env, to, '管理员已暂停群聊定时摘要。', reply);
    const [allowed, role] = await Promise.all([adminOf(env, to, user), botAdminStatus(env, to)]);
    if (role === 'unverified') return send(env, to, '暂时无法向 Telegram 核实机器人管理员身份，请稍后重试 /setup。', reply);
    if (!allowed || role !== 'admin') return send(env, to, '接入定时总结需要你和机器人都拥有群管理员权限。', reply);
    await identifyChat(env, message.chat, true);
    await refreshManagers(env, group, to);
    return send(env, to, '群聊已接入。请在机器人私聊发送 /menu，选择「群聊管理」继续设置。', reply);
  }
  if (isSummary(command)) {
    if (!status) await identifyChat(env, message.chat);
    const actor = await rememberPerson(env, message.from);
    return manualSummary(env, actor, message, summarySource(message, false, botPolicy(env).imageMb), group);
  }
}

async function refreshManagers(env, group: string, to: string) {
  const members = await telegram(env, 'getChatAdministrators', { chat_id: to });
  const admins = await Promise.all(members.filter(member => !member.user.is_bot).map(member => tag(env, 'person', member.user.id)));
  await env.DB.batch([stmt(env, 'DELETE FROM managed_chats WHERE chat=?', group),
    ...admins.map(actor => stmt(env, 'INSERT OR IGNORE INTO managed_chats VALUES(?,?)', actor, group))]);
}

async function membership(env, update) {
  if (!groupTypes.has(update.chat?.type)) return;
  const isPresent = member => ['creator', 'administrator', 'member'].includes(member?.status) ||
    (member?.status === 'restricted' && member.is_member === true);
  const present = isPresent(update.new_chat_member);
  const group = await identifyChat(env, update.chat, present);
  if (Number.isSafeInteger(update.date) && (!present || !isPresent(update.old_chat_member))) {
    const at = update.date * 1000;
    const fullRead = present && await botReadsGroupMessages(env);
    await run(env, 'UPDATE chats SET full_read_since=?,read_membership_at=? WHERE id=? AND read_membership_at<=? AND present=?',
      fullRead ? at : null, at, group, at, Number(present));
  }
  if (update.new_chat_member?.status !== 'administrator') {
    await env.DB.batch([
      stmt(env, 'DELETE FROM managed_chats WHERE chat=?', group),
      stmt(env, 'UPDATE schedules SET active=0,lease=NULL,lease_until=NULL,version=version+1 WHERE chat=?', group),
      stmt(env, 'UPDATE chat_events SET sealed=NULL WHERE chat=? AND sealed IS NOT NULL', group)
    ]);
  } else {
    await refreshManagers(env, group, String(update.chat.id));
  }
}

async function memberChanged(env, update) {
  const member = update.new_chat_member;
  if (!groupTypes.has(update.chat?.type) || !member?.user || member.user.is_bot) return;
  const group = await chatTag(env, update.chat.id);
  if (!await one(env, 'SELECT id FROM chats WHERE id=? AND present=1', group)) return;
  const oldAdmin = ['creator', 'administrator'].includes(update.old_chat_member?.status);
  const newAdmin = ['creator', 'administrator'].includes(member.status);
  if (oldAdmin === newAdmin) return;
  const person = await tag(env, 'person', member.user.id);
  if (newAdmin) {
    await run(env, 'INSERT OR IGNORE INTO managed_chats VALUES(?,?)', person, group);
    return;
  }
  await env.DB.batch([
    stmt(env, 'DELETE FROM managed_chats WHERE person=? AND chat=?', person, group),
    stmt(env, 'UPDATE schedules SET active=0,lease=NULL,lease_until=NULL,version=version+1 WHERE chat=? AND owner=? AND active=1', group, person),
    stmt(env, 'UPDATE chat_events SET sealed=NULL WHERE chat=? AND sealed IS NOT NULL AND EXISTS(SELECT 1 FROM schedules WHERE chat=? AND owner=? AND active=0)', group, group, person)
  ]);
}

async function processInbox(env, identifier: number, state = 'pending') {
  const row = await one(env, "UPDATE inbox SET state='running' WHERE id=? AND state=? RETURNING sealed", identifier, state);
  if (!row) return;
  try {
    const update = await openSeal(env, 'update', String(identifier), row.sealed);
    if (update.my_chat_member) await membership(env, update.my_chat_member);
    else if (update.chat_member) await memberChanged(env, update.chat_member);
    else if (update.callback_query) await callback(env, update.callback_query);
    else if (update.message?.chat?.type === 'private') await privateMessage(env, update.message);
    else if (update.message) await groupMessage(env, update.message);
  } catch {
    // Telegram may have accepted an outgoing request before a timeout. Keep a receipt to avoid sending twice.
  } finally {
    await run(env, "UPDATE inbox SET state='done',sealed=NULL WHERE id=?", identifier);
  }
}

async function webhook(request: Request, env, context) {
  if (request.method !== 'POST') return new Response(null, { status: 405 });
  const presented = request.headers.get('X-Telegram-Bot-Api-Secret-Token');
  if (!env.WEBHOOK_SECRET || !presented || !await equalText(presented, env.WEBHOOK_SECRET)) return new Response(null, { status: 403 });
  const update = await readJson(request, 256_000);
  if (!update || !Number.isSafeInteger(update.update_id)) return new Response(null, { status: 400 });
  env = await withPolicy(env);
  if (env.SYNC_TELEGRAM_WEBHOOK === '1') context.waitUntil(verifyWebhook(env, Date.now()).catch(() => {}));
  const message = update.message ?? update.edited_message;
  const group = groupTypes.has(message?.chat?.type);
  const command = commandOf(env, message?.text);
  const groupCommand = group && !update.edited_message && (command === 'setup' || isSummary(command));
  if (group && !groupCommand) await capture(env, message);
  if (groupCommand || update.callback_query || update.my_chat_member || update.chat_member || update.message?.chat?.type === 'private') {
    if (update.callback_query?.id) {
      context.waitUntil(telegram(env, 'answerCallbackQuery', { callback_query_id: update.callback_query.id }).catch(() => {}));
    }
    const identifier = update.update_id;
    const privateChat = update.message?.chat?.type === 'private';
    const direct = privateChat && !command && !message.text?.startsWith('/');
    const imageMb = botPolicy(env).imageMb;
    const source = isSummary(command) ? summarySource(message, false, imageMb)
      : (direct || (privateChat && message.forward_origin)) ? summarySource(message, true, imageMb) : null;
    let deferred = Boolean(source?.attachment || source?.article?.url);
    if (deferred && privateChat && message.from?.id) {
      const owner = await tag(env, 'person', message.from.id);
      const session = await one(env, 'SELECT view FROM sessions WHERE owner=? AND expires>?', owner, Date.now());
      if (session && (isFeedbackView(session.view) || (direct && !message.forward_origin && typeof message.text === 'string'))) deferred = false;
    }
    await run(env, 'INSERT OR IGNORE INTO inbox(id,sealed,created,state) VALUES(?,?,?,?)', identifier, await seal(env, 'update', String(identifier), update), Date.now(), deferred ? 'deferred' : 'pending');
    if (!deferred) context.waitUntil(processInbox(env, identifier).catch(() => {}));
  }
  return new Response('ok', { headers: { 'Cache-Control': 'no-store' } });
}

async function scheduled(env, now: number) {
  const [pending, deferred] = await Promise.all([
    all(env, "SELECT id FROM inbox WHERE state='pending' AND created>? ORDER BY id LIMIT 6", now - 20 * minute),
    all(env, "SELECT id FROM inbox WHERE state='deferred' AND created>? ORDER BY id LIMIT 2", now - 20 * minute)
  ]);
  await Promise.allSettled([
    ...pending.map(row => processInbox(env, row.id)), ...deferred.map(row => processInbox(env, row.id, 'deferred')), runSchedules(env, now), runBroadcasts(env, now),
    verifyWebhook(env, now),
    syncBotCommands(env, now),
    verifyWorkersAi(env, now),
    recoverProcessingNotices(env, now),
    env.DB.batch([
      stmt(env, 'DELETE FROM forms WHERE expires<=?', now),
      stmt(env, 'DELETE FROM sessions WHERE expires<=?', now),
      stmt(env, "DELETE FROM runtime_state WHERE name GLOB 'feedback:*' AND CAST(value AS INTEGER)<?", now - day),
      stmt(env, 'DELETE FROM changes WHERE expires<=?', now),
      stmt(env, 'DELETE FROM usage_windows WHERE expires<?', now - day),
      stmt(env, 'DELETE FROM workers_ai_usage WHERE day<?', now - 2 * day),
      stmt(env, 'DELETE FROM processing_notices WHERE expires<=?', now),
      stmt(env, 'DELETE FROM chat_events WHERE at<?', now - 2 * day),
      stmt(env, "UPDATE inbox SET sealed=NULL,state='done' WHERE sealed IS NOT NULL AND created<?", now - 20 * minute),
      stmt(env, 'DELETE FROM inbox WHERE created<?', now - 2 * day)
    ])
  ]);
}

export default {
  async fetch(request: Request, bindings, context) {
    const env = runtimeEnv(bindings);
    const path = new URL(request.url).pathname;
    try {
      if (path === '/health' && request.method === 'GET') {
        if (!env.DB || !env.BOT_TOKEN || !env.WEBHOOK_SECRET || !/^[1-9]\d{0,15}$/.test(env.SUPER_ADMIN_ID ?? '') || !env.PUBLIC_ORIGIN) return new Response('unavailable', { status: 503 });
        await Promise.all([one(env, 'SELECT id FROM people LIMIT 1'), tag(env, 'health', 'ready')]);
        const [webhook, telegramCommandsReady, freePoolReady] = await Promise.all([
          env.SYNC_TELEGRAM_WEBHOOK === '1' ? webhookStatus(env) : {},
          env.SYNC_BOT_COMMANDS === '1' ? commandsReady(env) : undefined,
          workersAiEnabled(env) ? workersAiReady(env) : undefined
        ]);
        return Response.json({ ok: true, ...webhook, telegramCommandsReady, workersAiReady: freePoolReady }, { headers: { 'Cache-Control': 'no-store' } });
      }
      if (path === '/telegram') return await webhook(request, env, context);
      if (['/key', '/key.js', '/key.css'].includes(path)) return await intake(request, env, path);
      return new Response(null, { status: 404 });
    } catch {
      return new Response('unavailable', { status: 503, headers: { 'Cache-Control': 'no-store' } });
    }
  },
  scheduled(controller, bindings, context) {
    context.waitUntil(withPolicy(runtimeEnv(bindings)).then(env => scheduled(env, controller.scheduledTime)).catch(() => {}));
  }
};
