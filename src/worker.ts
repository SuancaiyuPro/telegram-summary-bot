import { equalText, openSeal, readJson, seal, tag } from './security.ts';
import { all, changed, chatTag, identifyChat, one, rememberPerson, run, stmt } from './storage.ts';
import { adminOf, botAdminStatus, botReadsGroupMessages, send, telegram } from './telegram.ts';
import { capture, manualSummary, runSchedules, summaryReplyOptions } from './summaries.ts';
import { intake } from './intake.ts';
import { handleInput, menu } from './menu.ts';
import { screen } from './ui.ts';
import { runBroadcasts } from './broadcasts.ts';
import { verifyWebhook, webhookStatus } from './setup-webhook.ts';
import { commandsReady, syncBotCommands } from './bot-commands.ts';
import { verifyWorkersAi, workersAiEnabled, workersAiReady } from './workers-ai.ts';
import { summarySource } from './sources.ts';
import { activateProcessingNotice, deleteCommandMessage, finishProcessingNotice, processingNotice, recoverProcessingNotices, startProcessingNotice } from './processing-notices.ts';
import { botPolicy, withPolicy } from './policy.ts';
import { hasFeedbackDraft, isFeedbackView, previewFeedback } from './feedback.ts';
import { enqueueRetry, isRetryCallback, retryMarkup } from './summary-retries.ts';

const minute = 60000;
const day = 24 * 60 * minute;
const groupTypes = new Set(['group', 'supergroup']);
const legacyRuntime = new WeakMap();
const isSummary = (command: string) => command === 'sum' || command === 'summary';
const menuCommands = ['start', 'menu', 'cancel'];
const queueSlots = 2;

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

function summaryCommandSource(env, message, direct = false) {
  const imageMb = botPolicy(env).imageMb;
  if (commandOf(env, message.caption) && !message.text) {
    const command = message.caption.match(/^\S+(?:[ \t\n]+|$)/)?.[0] ?? '';
    const caption_entities = (message.caption_entities ?? []).filter(e => e.offset >= command.length)
      .map(e => ({ ...e, offset: e.offset - command.length }));
    return summarySource({ ...message, caption: message.caption.slice(command.length), caption_entities }, true, imageMb);
  }
  return summarySource(message, direct, imageMb);
}

async function privateMessage(env, message, summaryState = {}) {
  if (!message.from || message.from.is_bot) return;
  const actor = await rememberPerson(env, message.from, true);
  const context = { env, actor, to: String(message.chat.id) };
  const command = commandOf(env, message.text ?? message.caption);
  const { imageMb } = botPolicy(env);
  if (menuCommands.includes(command)) return menu(context, 'home');
  if (await hasFeedbackDraft(env, actor)) {
    if (typeof message.text === 'string' && !message.forward_origin) return previewFeedback(context, message.text);
    return screen(context, '请直接输入反馈文字。', [], 'home');
  }
  if (isSummary(command) || message.forward_origin) {
    return manualSummary(env, actor, message, summaryCommandSource(env, message, Boolean(message.forward_origin)), undefined,
      { ...summaryState, command: isSummary(command) });
  }
  const source = summarySource(message, true, imageMb);
  const summarizeHere = () => manualSummary(env, actor, message, source, undefined, summaryState);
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

async function groupMessage(env, message, summaryState = {}) {
  const group = await chatTag(env, message.chat.id);
  const status = await one(env, 'SELECT present,blocked FROM chats WHERE id=?', group);
  if (status?.blocked || status?.present === 0 || !message.from || message.from.is_bot) return;
  const command = commandOf(env, message.text ?? message.caption);
  const to = String(message.chat.id);
  const reply = summaryReplyOptions(message, true);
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
    return manualSummary(env, actor, message, summaryCommandSource(env, message), group, { ...summaryState, command: true });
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

async function processInbox(env, row) {
  if (!row) return;
  const notice = row.notice_id ? await processingNotice(env, row.notice_id).catch(() => null) : null;
  try {
    if (notice) await activateProcessingNotice(env, notice).catch(() => {});
    const update = await openSeal(env, 'update', String(row.id), row.sealed);
    const summaryState = {
      hasNotice: Boolean(notice),
      ...(row.started ? {
        active: async () => Boolean(await one(env, "SELECT 1 FROM inbox WHERE id=? AND state='rich-running' AND started=?", row.id, row.started)),
        onNotice: (noticeId: string) => run(env, "UPDATE inbox SET notice_id=? WHERE id=? AND state='rich-running' AND started=?", noticeId, row.id, row.started)
      } : {})
    };
    if (update.retry_summary) {
      const { message, source, command } = update.retry_summary;
      const owner = await tag(env, 'person', message.from.id);
      const group = groupTypes.has(message.chat.type) ? await chatTag(env, message.chat.id) : undefined;
      await manualSummary(env, owner, message, source, group, { ...summaryState, command, retried: true });
    } else if (update.my_chat_member) await membership(env, update.my_chat_member);
    else if (update.chat_member) await memberChanged(env, update.chat_member);
    else if (update.callback_query) await callback(env, update.callback_query);
    else if (update.message?.chat?.type === 'private') await privateMessage(env, update.message, summaryState);
    else if (update.message) await groupMessage(env, update.message, summaryState);
  } catch {
    // Telegram may have accepted an outgoing request before a timeout. Keep a receipt to avoid sending twice.
  } finally {
    if (notice) await finishProcessingNotice(env, notice).catch(() => {});
    await run(env, "UPDATE inbox SET state='done',sealed=NULL WHERE id=? AND state IN ('running','rich-running')", row.id);
  }
}

async function processPending(env, identifier: number) {
  const row = await one(env, "UPDATE inbox SET state='running' WHERE id=? AND state='pending' RETURNING id,sealed,notice_id", identifier);
  if (row) await processInbox(env, row);
}

async function processRich(env) {
  const now = Date.now();
  const row = await one(env, `UPDATE inbox SET state='rich-running',started=? WHERE id=(
    SELECT id FROM inbox WHERE state IN ('deferred','preparing') AND created>? ORDER BY id LIMIT 1)
    AND state='deferred'
    AND (SELECT count(*) FROM inbox WHERE state='rich-running' AND started>?)<?
    RETURNING id,sealed,notice_id,started`, now, now - 20 * minute, now - 4 * minute, queueSlots);
  if (!row) return false;
  await processInbox(env, row);
  return true;
}

async function wakeRich(env) {
  if (!env.SUMMARY_DISPATCH) return Promise.allSettled(Array.from({ length: queueSlots }, () => processRich(env)));
  const jobs = Array.from({ length: queueSlots }, (_, slot) => env.SUMMARY_DISPATCH.getByName(String(slot)).fetch('https://dispatcher.internal/wake'));
  const results = await Promise.allSettled(jobs);
  if (results.every(item => item.status === 'rejected' || !item.value.ok)) {
    await Promise.allSettled(Array.from({ length: queueSlots }, () => processRich(env)));
  }
}

export class SummaryDispatcher {
  ctx;
  env;

  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch() {
    if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now());
    return new Response(null, { status: 204 });
  }

  async alarm() {
    const env = await withPolicy(runtimeEnv(this.env));
    const processed = await processRich(env);
    const pending = await one(env, "SELECT 1 FROM inbox WHERE state='deferred' AND created>? LIMIT 1", Date.now() - 20 * minute);
    if (pending && await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now() + (processed ? 0 : 2500));
  }
}

async function prepareRich(env, identifier: number, message, isCommand: boolean) {
  let notice = null;
  if (botPolicy(env).notice) {
    const ahead = await one(env, `SELECT count(*) AS total FROM inbox WHERE
      (state='rich-running' AND started>?) OR (state IN ('deferred','preparing') AND id<? AND created>?)`,
    Date.now() - 4 * minute, identifier, Date.now() - 20 * minute);
    if (ahead.total >= queueSlots) {
      notice = await startProcessingNotice(env, message, `排队中，前面还有 ${ahead.total} 个任务。`, summaryReplyOptions(message, isCommand)).catch(() => null);
    }
  }
  const result = await run(env, "UPDATE inbox SET state='deferred',notice_id=? WHERE id=? AND state='preparing'", notice?.id ?? null, identifier);
  if (!changed(result) && notice) await finishProcessingNotice(env, notice).catch(() => {});
  await wakeRich(env);
}

async function webhook(request: Request, env, context) {
  if (request.method !== 'POST') return new Response(null, { status: 405 });
  const presented = request.headers.get('X-Telegram-Bot-Api-Secret-Token');
  if (!env.WEBHOOK_SECRET || !presented || !await equalText(presented, env.WEBHOOK_SECRET)) return new Response(null, { status: 403 });
  const update = await readJson(request, 256_000);
  if (!update || !Number.isSafeInteger(update.update_id)) return new Response(null, { status: 400 });
  env = await withPolicy(env);
  if (env.SYNC_TELEGRAM_WEBHOOK === '1') context.waitUntil(verifyWebhook(env, Date.now()).catch(() => {}));
  if (isRetryCallback(update.callback_query?.data)) {
    const query = update.callback_query;
    const retry = await enqueueRetry(env, query, update.update_id);
    context.waitUntil(telegram(env, 'answerCallbackQuery', { callback_query_id: query.id,
      text: retry ? '已重新提交总结。' : '仅发起者可以在有效期内重试一次。' }).catch(() => {}));
    if (retry) {
      context.waitUntil(telegram(env, 'editMessageReplyMarkup', { chat_id: query.message.chat.id, message_id: query.message.message_id,
        reply_markup: { inline_keyboard: [] } }).catch(() => {}));
      context.waitUntil(prepareRich(env, update.update_id, retry.message, retry.command).catch(() => {}));
    }
    return new Response('ok', { headers: { 'Cache-Control': 'no-store' } });
  }
  const message = update.message ?? update.edited_message;
  const group = groupTypes.has(message?.chat?.type);
  const command = commandOf(env, message?.text ?? message?.caption);
  const groupCommand = group && !update.edited_message && (command === 'setup' || isSummary(command) || menuCommands.includes(command));
  if (group && !groupCommand) await capture(env, message);
  if (groupCommand || update.callback_query || update.my_chat_member || update.chat_member || update.message?.chat?.type === 'private') {
    if (update.callback_query?.id) {
      context.waitUntil(telegram(env, 'answerCallbackQuery', { callback_query_id: update.callback_query.id }).catch(() => {}));
    }
    const identifier = update.update_id;
    const privateChat = update.message?.chat?.type === 'private';
    const direct = privateChat && !command && !message.text?.startsWith('/');
    const imageMb = botPolicy(env).imageMb;
    const source = isSummary(command) ? summaryCommandSource(env, message)
      : (direct || (privateChat && message.forward_origin)) ? summarySource(message, true, imageMb) : null;
    let deferred = Boolean(source?.attachment || source?.article?.url);
    let feedback = false;
    if (privateChat && (deferred || isSummary(command)) && message.from?.id) {
      const owner = await tag(env, 'person', message.from.id);
      const session = await one(env, 'SELECT view FROM sessions WHERE owner=? AND expires>?', owner, Date.now());
      feedback = isFeedbackView(session?.view);
      if (session && (isFeedbackView(session.view) || (direct && !message.forward_origin && typeof message.text === 'string'))) deferred = false;
    }
    const inserted = await run(env, 'INSERT OR IGNORE INTO inbox(id,sealed,created,state) VALUES(?,?,?,?)', identifier, await seal(env, 'update', String(identifier), update), Date.now(), deferred ? 'preparing' : 'pending');
    if (changed(inserted)) {
      const remove = Boolean(message?.from?.id && !message.from.is_bot && !feedback &&
        (groupCommand || privateChat && (isSummary(command) || menuCommands.includes(command) || command === 'setup')));
      if (remove) context.waitUntil(deleteCommandMessage(env, message).catch(() => {}));
      const job = deferred ? prepareRich(env, identifier, message, remove) : processPending(env, identifier);
      context.waitUntil(job.catch(() => {}));
    }
  }
  return new Response('ok', { headers: { 'Cache-Control': 'no-store' } });
}

async function recoverTimedOutRich(env, now: number) {
  const rows = await all(env, "SELECT id FROM inbox WHERE state='rich-running' AND started<? ORDER BY started LIMIT 4", now - 4 * minute);
  await Promise.allSettled(rows.map(async ({ id }) => {
    const row = await one(env, "SELECT sealed,notice_id FROM inbox WHERE id=? AND state='rich-running' AND started<?", id, now - 4 * minute);
    if (!row) return;
    const taken = await run(env, "UPDATE inbox SET state='done',sealed=NULL WHERE id=? AND state='rich-running' AND started<?", id, now - 4 * minute);
    if (!changed(taken)) return;
    if (row.notice_id) {
      const notice = await processingNotice(env, row.notice_id).catch(() => null);
      if (notice) await finishProcessingNotice(env, notice).catch(() => {});
    }
    const update = await openSeal(env, 'update', String(id), row.sealed);
    const message = update.retry_summary?.message ?? update.message;
    if (!message?.from?.id || !message?.chat?.id) return;
    const group = groupTypes.has(message.chat.type);
    if (group && !await one(env, 'SELECT 1 FROM chats WHERE id=? AND present=1 AND blocked=0', await chatTag(env, message.chat.id))) return;
    const command = update.retry_summary?.command ?? isSummary(commandOf(env, message.text ?? message.caption));
    const source = update.retry_summary?.source ??
      (command ? summaryCommandSource(env, message) : summarySource(message, true, botPolicy(env).imageMb));
    if (!source) return;
    const owner = await tag(env, 'person', message.from.id);
    const retry = update.retry_summary ? {} : await retryMarkup(env, owner, message, source, command);
    await send(env, String(message.chat.id), '这次总结处理超时。', { ...summaryReplyOptions(message, command), ...retry }, 5000);
  }));
}

async function scheduled(env, now: number) {
  await run(env, "UPDATE inbox SET state='deferred' WHERE state='preparing' AND created<?", now - 10_000);
  await recoverTimedOutRich(env, now);
  const [pending, deferred] = await Promise.all([
    all(env, "SELECT id FROM inbox WHERE state='pending' AND created>? ORDER BY id LIMIT 6", now - 20 * minute),
    one(env, "SELECT 1 FROM inbox WHERE state='deferred' AND created>? LIMIT 1", now - 20 * minute)
  ]);
  await Promise.allSettled([
    ...pending.map(row => processPending(env, row.id)), deferred && wakeRich(env), runSchedules(env, now), runBroadcasts(env, now),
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
      stmt(env, 'DELETE FROM summary_retries WHERE expires<=?', now),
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
        await Promise.all([one(env, 'SELECT id FROM people LIMIT 1'), one(env, 'SELECT notice_id FROM inbox LIMIT 1'),
          one(env, 'SELECT id FROM summary_retries LIMIT 1'), tag(env, 'health', 'ready')]);
        const [webhook, telegramCommandsReady, freePoolReady] = await Promise.all([
          env.SYNC_TELEGRAM_WEBHOOK === '1' ? webhookStatus(env) : {},
          env.SYNC_BOT_COMMANDS === '1' ? commandsReady(env) : undefined,
          workersAiEnabled(env) ? workersAiReady(env) : undefined
        ]);
        return Response.json({ ok: true, ...webhook, telegramCommandsReady, workersAiReady: freePoolReady, summaryDispatcherReady: Boolean(env.SUMMARY_DISPATCH) }, { headers: { 'Cache-Control': 'no-store' } });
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
