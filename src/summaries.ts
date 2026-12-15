import { openSeal, seal, utf8, id } from './security.ts';
import { all, changed, chatTag, identifyChat, identityOf, one, run, stmt } from './storage.ts';
import { adminOf, botAdminStatus, botReadsGroupMessages, clip, escape, replyOptions, send, size } from './telegram.ts';
import { isSummaryRetryable, modelMessage, summarize } from './models.ts';
import { readMaterial, type Material } from './sources.ts';
import { finishProcessingNotice, startProcessingNotice } from './processing-notices.ts';
import { botPolicy, groupPolicy, scheduleInterval, type BotPolicy } from './policy.ts';
import { retryMarkup } from './summary-retries.ts';

const minute = 60000;
const hour = 60 * minute;
export const defaultZone = 'Asia/Shanghai';
const formatters = new Map();

export function zoneFormatter(zone: string) {
  if (!formatters.has(zone)) {
    const formatter = new Intl.DateTimeFormat('en-GB', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    if (formatters.size >= 64) formatters.clear();
    formatters.set(zone, formatter);
  }
  return formatters.get(zone);
}

function wallTime(time: number, zone: string) {
  const parts = Object.fromEntries(zoneFormatter(zone).formatToParts(time).map(part => [part.type, Number(part.value)]));
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
}

export function nextDue(mode: string, setting: string, zone: string, after: number) {
  if (mode === 'interval') return after + Number(setting) * minute;
  const [hours, minutes] = setting.split(':').map(Number);
  const localDay = Math.floor(wallTime(after, zone) / (24 * hour)) * 24 * hour;
  for (let day = 0; day < 4; day++) {
    const target = localDay + day * 24 * hour + hours * hour + minutes * minute;
    const offsets = new Set([-24, 0, 24].map(h => wallTime(target + h * hour, zone) - (target + h * hour)));
    const matches = [...offsets].map(offset => target - offset).filter(time => wallTime(time, zone) === target).sort((a, b) => a - b);
    if (matches.length) {
      if (matches[0] > after) return matches[0];
      continue;
    }
    // A spring-forward gap runs at the first valid minute after the requested time.
    const centers = [...offsets].map(offset => target - offset);
    let first = null;
    for (let time = Math.min(...centers); time <= Math.max(...centers) + 2 * hour; time += minute) {
      if (wallTime(time, zone) >= target) {
        first = time;
        break;
      }
    }
    if (first !== null && first > after) return first;
  }
  throw new Error('invalid_schedule');
}

const sensitive = /(?:\b(?:sk-(?:proj-|or-v1-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{15,}|github_pat_[A-Za-z0-9_]{15,})\b|\b\d{6,15}:[A-Za-z0-9_-]{25,}\b)/g;
export const redact = (text: string) => text.replace(sensitive, '[凭据已隐去]');

export async function capture(env, message) {
  const config = botPolicy(env);
  if (!config.enabled || (!config.groupSummary && !config.schedules)) return;
  if (message.from?.is_bot || typeof message.date !== 'number') return;
  const text = clip(redact(String(message.text ?? message.caption ?? '')).trim(), 4096);
  if (!text) return;
  const chat = await chatTag(env, message.chat.id);
  let status = await one(env, 'SELECT blocked,present FROM chats WHERE id=?', chat);
  if (!status) {
    await identifyChat(env, message.chat);
    status = { blocked: 0, present: 1 };
  }
  if (status.blocked || !status.present) return;
  const at = message.date * 1000;
  const schedule = config.schedules ? await one(env, 'SELECT collect_from FROM schedules WHERE chat=? AND active=1', chat) : null;
  const sealed = schedule && at >= schedule.collect_from ? await seal(env, 'group-message', `${chat}:${message.message_id}`, text) : null;
  await run(env, `INSERT INTO chat_events(chat,message,at,chars,sealed)
    SELECT ?,?,?,?,CASE WHEN EXISTS(SELECT 1 FROM schedules WHERE chat=? AND active=1 AND collect_from<=?) THEN ? ELSE NULL END
    FROM chats WHERE id=? AND blocked=0 AND present=1
    ON CONFLICT(chat,message) DO UPDATE SET chars=excluded.chars,sealed=excluded.sealed
    WHERE excluded.sealed IS NOT NULL AND chat_events.sealed IS NOT NULL`, chat, message.message_id, at, size(text), chat, at, sealed, chat);
}

export async function dense(env, chat: string, since: number, until: number, supplied = 0, config?: BotPolicy) {
  config ??= (await groupPolicy(env, chat)).effective;
  if (!config.densityProtection) return false;
  const stats = await one(env, 'SELECT count(*) AS messages,coalesce(sum(chars),0) AS chars FROM chat_events WHERE chat=? AND at>=? AND at<?', chat, since, until);
  const windows = Math.max(1, (until - since) / (config.densityWindow * minute));
  return stats.messages >= windows * config.densityMessages || stats.chars >= windows * config.densityChars || supplied >= config.densityChars;
}

const densityBlock = '本群已触发高密度保护，本次只允许自有 API 总结。';

type SharingCheck = { supplied?: number; now?: number; sameGroupQuote?: boolean; inspect?: boolean };

export async function groupSharingStatus(env, chat: string, to: string, group, {
  supplied = 0, now = Date.now(), sameGroupQuote = false, inspect = false
}: SharingCheck = {}) {
  const { effective: config, overrides } = await groupPolicy(env, chat);
  const active = group.present && !group.blocked;
  const [role, highDensity] = active ? await Promise.all([
    botAdminStatus(env, to),
    dense(env, chat, now - config.densityWindow * minute, now + 1000, supplied, config)
  ]) : [null, false] as const;

  const mediaPolicyBlock = config.groupMedia ? null
    : overrides.groupMedia === 0 ? '本群规则关闭了共享内容解析。' : '管理员已全局关闭群聊共享内容解析。';
  let poolBlock: string | null = null;
  let memberMode = false;
  if (group.blocked) poolBlock = '该群已被机器人管理员禁用。';
  else if (!group.present) poolBlock = '机器人当前不在该群。';
  else if (!config.enabled || !config.groupSummary) poolBlock = '群聊手动摘要已暂停。';
  else if (group.member_api_mode === 'personal') poolBlock = '本群手动总结已设置为仅使用自有 API。';
  else if (group.pool_disabled) poolBlock = '本群的贡献 API 已关闭。';
  else if (!config.groupPool) poolBlock = overrides.groupPool === 0 ? '本群规则关闭了群聊贡献 API。' : '管理员已全局关闭群聊贡献 API。';
  else if (role === 'unverified') poolBlock = '暂时无法向 Telegram 核实机器人管理员身份，请稍后重试。';
  else if (highDensity) poolBlock = densityBlock;
  else if (role !== 'admin') {
    if (role === 'member' && config.memberQuoteMedia && (sameGroupQuote || inspect)) {
      if (mediaPolicyBlock) poolBlock = mediaPolicyBlock;
      else {
        const fullRead = await botReadsGroupMessages(env);
        if (fullRead === null) poolBlock = '暂时无法核实 Telegram 的群消息读取权限。';
        else if (!fullRead) poolBlock = 'Telegram 群消息隐私模式已开启，无法完整统计群聊密度。';
        else if (!group.full_read_since) poolBlock = '请在关闭 Telegram 群消息隐私模式后，将机器人移出再邀请进群。';
        else if (group.full_read_since > now - config.densityWindow * minute) poolBlock = `机器人重新入群后须累计 ${config.densityWindow} 分钟的密度统计时段。`;
        else memberMode = true;
      }
    } else {
      poolBlock = '机器人缺少本群的管理员身份。';
    }
  }

  const mediaBlock = poolBlock ?? mediaPolicyBlock;
  return { config, role, highDensity, poolBlock, mediaBlock, memberMode };
}

export function renderSingle(text: string, maxOutput = 500, foldAfter = 25) {
  const limited = clip(redact(text), maxOutput);
  const safe = escape(limited);
  return foldAfter > 0 && size(limited) > foldAfter ? `<blockquote expandable>${safe}</blockquote>` : safe;
}

export function summaryReplyOptions(message, command = false) {
  if (!command) return replyOptions(message);
  const original = message.reply_to_message;
  const target = original?.chat?.id === message.chat.id ? original.message_id : null;
  return replyOptions(message, target ?? null);
}

type ManualSummaryState = {
  command?: boolean;
  hasNotice?: boolean;
  retried?: boolean;
  active?: () => Promise<boolean>;
  onNotice?: (noticeId: string) => Promise<unknown>;
};

export async function manualSummary(env, owner: string, message, source: Material | null, chat?: string, {
  command = false, hasNotice = false, retried = false, active, onNotice
}: ManualSummaryState = {}) {
  const to = String(message.chat.id);
  const reply = summaryReplyOptions(message, command);
  const config = botPolicy(env);
  if (!config.enabled) return send(env, to, '管理员已暂停机器人服务。', reply);
  if (!(chat ? config.groupSummary : config.privateSummary)) return send(env, to, `管理员已暂停${chat ? '群聊' : '私聊'}手动摘要。`, reply);
  if (!source) return send(env, to, '请回复或引用要总结的消息并发送 /sum，也可以在私聊发送原文、公开链接或附件。', reply);
  const tooShort = `内容不足 ${config.minText} 字，无法总结。`;
  if (!source.article && !source.attachment && source.text && ['文字', '引用片段'].includes(source.type) && size(source.text) < config.minText) {
    return send(env, to, [tooShort, ...source.notes].join('\n'), reply);
  }
  const now = Date.now();
  let notice: Awaited<ReturnType<typeof startProcessingNotice>> = null;
  let answer: string;
  let options: typeof reply & { parse_mode?: 'HTML' } = reply;
  let notes: string[] = [];
  let poolBlock: string | null = null;
  let retryable = false;
  let partial = false;
  try {
    const policy = chat ? await one(env, 'SELECT blocked,present,pool_disabled,full_read_since,member_api_mode FROM chats WHERE id=?', chat) : null;
    if (chat && (!policy?.present || policy.blocked)) return;
    if (config.notice && !hasNotice) notice = await startProcessingNotice(env, message, '正在处理中…', reply).catch(() => null);
    if (notice && onNotice) await onNotice(notice.id).catch(() => {});
    const original = message.reply_to_message;
    const sameGroupQuote = Boolean(source.attachment && source.attachment.kind !== 'text' && !message.external_reply &&
      original?.chat?.id === message.chat.id && !original.has_protected_content && !original.chat.has_protected_content);
    const sharing = chat ? await groupSharingStatus(env, chat, to, policy, { supplied: size(source.text), now, sameGroupQuote }) : null;
    poolBlock = sharing ? sharing.poolBlock : config.privatePool ? null : '管理员已关闭私聊使用贡献 API。';
    const protectedMedia = message.has_protected_content || message.chat.has_protected_content ||
      original?.has_protected_content || original?.chat?.has_protected_content;
    const material = await readMaterial(env, source, sharing ? sharing.mediaBlock : poolBlock, chat, protectedMedia ? undefined : owner);
    const { text } = material;
    retryable = material.retryable;
    notes = material.notes;
    if (!text.trim()) {
      answer = notes.join('\n') || '这条消息没有可读取的内容，请转发完整正文或附件。';
    } else if (size(text) < config.minText && ['文字', '引用片段', '文件'].includes(source.type)) {
      answer = [tooShort, ...notes].join('\n');
    } else {
      const groupConfig = sharing?.config ?? config;
      if (chat && !poolBlock && await dense(env, chat, now - groupConfig.densityWindow * minute, now + 1000, size(text), groupConfig)) {
        poolBlock = densityBlock;
      }
      const allowPool = !poolBlock && !material.personalCredential;
      const output = await summarize(env, { owner, credential: material.personalCredential ?? 'auto', allowPool, chat, text: redact(text), kind: 'single' });
      const suffix = notes.length ? `\n\n${notes.map(escape).join('\n')}` : '';
      answer = `${renderSingle(output, config.maxOutput, config.foldAfter)}${suffix}`;
      options = { ...reply, parse_mode: 'HTML' };
      partial = retryable;
    }
  } catch (error) {
    retryable ||= isSummaryRetryable(error);
    const lines = notes.length ? notes : error?.code === 'own_key' && poolBlock ? [poolBlock] : [];
    answer = [modelMessage(error), ...lines].join('\n');
  }
  try {
    if (active && !await active()) return;
    const retry = retryable && !retried ? await retryMarkup(env, owner, message, source, command).catch(() => ({})) : {};
    return await send(env, to, answer + (partial && 'reply_markup' in retry ? '\n\n部分内容暂未读取，可重试。' : ''), { ...options, ...retry });
  } finally {
    if (notice) await finishProcessingNotice(env, notice).catch(() => {});
  }
}

export async function groupAccess(env, group: string, user: string) {
  const row = await one(env, 'SELECT * FROM chats WHERE id=? AND blocked=0 AND present=1', group);
  if (!row) return null;
  const identity = await openSeal(env, 'chat', group, row.identity);
  const [userAdmin, botRole] = await Promise.all([adminOf(env, identity.id, user), botAdminStatus(env, identity.id)]);
  return userAdmin && botRole === 'admin' ? identity : null;
}

export async function configure(env, group: string, owner: string, changes) {
  const previous = await one(env, 'SELECT * FROM schedules WHERE chat=?', group);
  const current = { mode: 'interval', setting: '120', zone: defaultZone, credential: null, use_pool: 0, active: 0, ...previous, ...changes };
  if (previous && previous.owner !== owner && !Object.hasOwn(changes, 'credential')) current.credential = null;
  const now = Math.floor(Date.now() / 1000) * 1000;
  const start = previous?.active && current.active ? previous.window_start : now;
  const collect = previous?.active && current.active ? previous.collect_from : now;
  const interval = current.mode === 'interval' ? scheduleInterval(Number(current.setting), botPolicy(env)) : null;
  const due = nextDue(current.mode, interval === null ? current.setting : String(interval), current.zone, now);
  const statements = [stmt(env, `INSERT INTO schedules(chat,owner,mode,setting,zone,credential,use_pool,active,collect_from,window_start,next_due,applied_interval)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(chat) DO UPDATE SET owner=excluded.owner,mode=excluded.mode,setting=excluded.setting,
    zone=excluded.zone,credential=excluded.credential,use_pool=excluded.use_pool,active=excluded.active,collect_from=excluded.collect_from,
    window_start=excluded.window_start,next_due=excluded.next_due,applied_interval=excluded.applied_interval,lease=NULL,lease_until=NULL,version=schedules.version+1 WHERE schedules.version=?`, group, owner, current.mode, current.setting,
    current.zone, current.credential, current.use_pool, current.active, collect, start, due, interval, previous?.version ?? -1)];
  if (!current.active) statements.push(stmt(env, 'UPDATE chat_events SET sealed=NULL WHERE chat=? AND sealed IS NOT NULL AND EXISTS(SELECT 1 FROM schedules WHERE chat=? AND active=0)', group, group));
  const [result] = await env.DB.batch(statements);
  if (!changed(result)) throw new Error('schedule_changed');
  return current;
}

const sections = [['topics', '主要话题'], ['resources', '资源分享'], ['technical', '技术讨论'], ['misc', '零散信息'], ['timeline', '时间线']];
export function renderGroup(text: string, start: number, end: number, zone: string, truncated: boolean, sectionChars = 300) {
  const formatter = zoneFormatter(zone);
  const title = `群聊总结 · ${escape(formatter.format(start))} — ${escape(formatter.format(end))}`;
  const note = truncated ? '\n本期消息量较大，摘要基于处理上限内的消息。' : '';
  try {
    const json = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/gi, ''));
    return [title + note, ...sections.map(([key, label]) => {
      const value = typeof json[key] === 'string' ? clip(redact(json[key]).trim(), sectionChars) : '';
      return `<b>${label}</b>\n<blockquote expandable>${escape(value || '本期暂无')}</blockquote>`;
    })].join('\n\n');
  } catch {
    return `${title}${note}\n<blockquote expandable>${escape(clip(redact(text), Math.min(1600, sectionChars * 5 + 100)))}</blockquote>`;
  }
}

async function snapshot(env, job) {
  const config = botPolicy(env);
  const rows = await all(env, 'SELECT message,at,sealed FROM chat_events WHERE chat=? AND at>=? AND at<? AND sealed IS NOT NULL ORDER BY at,message LIMIT ?', job.chat, job.window_start, job.next_due, config.scheduleMessages + 1);
  const formatter = zoneFormatter(job.zone);
  const lines = [];
  let bytes = 0;
  for (const row of rows.slice(0, config.scheduleMessages)) {
    const text = await openSeal(env, 'group-message', `${job.chat}:${row.message}`, row.sealed);
    const line = `[${formatter.format(row.at)}] ${text}`;
    bytes += utf8(line).byteLength + 1;
    if (bytes > config.scheduleKb * 1000) break;
    lines.push(line);
  }
  return { text: lines.join('\n'), truncated: lines.length < rows.length };
}

async function advance(env, job, now: number) {
  const interval = job.mode === 'interval' ? scheduleInterval(Number(job.setting), botPolicy(env)) : null;
  const due = nextDue(job.mode, interval === null ? job.setting : String(interval), job.zone, Math.max(now, job.next_due));
  await env.DB.batch([
    stmt(env, `UPDATE chat_events SET sealed=NULL WHERE chat=? AND at<? AND EXISTS(SELECT 1 FROM schedules WHERE chat=? AND lease=? AND active=1)`, job.chat, job.next_due, job.chat, job.lease),
    stmt(env, 'UPDATE schedules SET window_start=?,next_due=?,applied_interval=?,lease=NULL,lease_until=NULL WHERE chat=? AND lease=?', job.next_due, due, interval, job.chat, job.lease)
  ]);
}

async function performDue(env, chat: string, now: number) {
  const lease = id();
  const job = await one(env, `UPDATE schedules SET lease=?,lease_until=? WHERE chat=? AND active=1 AND next_due<=? AND lease IS NULL
    AND EXISTS(SELECT 1 FROM chats WHERE id=? AND blocked=0 AND present=1) RETURNING *`, lease, now + 3 * minute, chat, now, chat);
  if (!job) return;
  let owner;
  const config = botPolicy(env);
  try {
    owner = await identityOf(env, 'person', job.owner);
    const group = owner && await groupAccess(env, job.chat, owner.id);
    if (!group) {
      const paused = await run(env, 'UPDATE schedules SET active=0,lease=NULL,lease_until=NULL,version=version+1 WHERE chat=? AND lease=?', job.chat, lease);
      if (changed(paused)) await run(env, 'UPDATE chat_events SET sealed=NULL WHERE chat=? AND NOT EXISTS(SELECT 1 FROM schedules WHERE chat=? AND active=1)', job.chat, job.chat);
      if (owner) await send(env, owner.id, '群聊定时总结已暂停：配置者或机器人缺少管理员权限。').catch(() => {});
      return;
    }
    const data = await snapshot(env, job);
    if (data.text) {
      const { effective: rules } = await groupPolicy(env, job.chat);
      const highDensity = await dense(env, job.chat, job.window_start, job.next_due, size(data.text), rules) ||
        await dense(env, job.chat, job.next_due - rules.densityWindow * minute, job.next_due, 0, rules);
      const output = await summarize(env, { owner: job.owner, credential: job.credential, allowPool: Boolean(job.use_pool) && !highDensity, chat: job.chat, text: data.text, kind: 'group' });
      const current = await one(env, 'SELECT 1 AS allowed FROM schedules JOIN chats ON chats.id=schedules.chat WHERE chat=? AND lease=? AND active=1 AND blocked=0 AND present=1', job.chat, lease);
      if (current) await send(env, group.id, renderGroup(output, job.window_start, job.next_due, job.zone, data.truncated, config.sectionChars), { parse_mode: 'HTML' });
    }
  } catch (error) {
    if (owner) await send(env, owner.id, `本期群聊定时总结未发送。${modelMessage(error)}`).catch(() => {});
  } finally {
    await advance(env, job, now);
  }
}

export async function runSchedules(env, now: number) {
  const config = botPolicy(env);
  if (!config.enabled || !config.schedules) return;
  const expired = await all(env, 'SELECT * FROM schedules WHERE lease_until<=? AND lease IS NOT NULL LIMIT 12', now);
  await Promise.allSettled(expired.map(job => advance(env, job, now)));
  await run(env, `WITH effective AS (SELECT chat,min(max(CAST(setting AS INTEGER),?),?) AS minutes FROM schedules
    WHERE mode='interval' AND active=1 AND lease IS NULL)
    UPDATE schedules AS jobs SET next_due=CASE WHEN COALESCE(jobs.applied_interval,CAST(jobs.setting AS INTEGER))=effective.minutes THEN jobs.next_due ELSE jobs.window_start+effective.minutes*60000 END,
    applied_interval=effective.minutes,version=jobs.version+1 FROM effective
    WHERE jobs.chat=effective.chat AND jobs.applied_interval IS NOT effective.minutes`, config.scheduleMin, config.scheduleMax);
  const due = await all(env, 'SELECT schedules.chat FROM schedules JOIN chats ON chats.id=schedules.chat WHERE active=1 AND next_due<=? AND lease IS NULL AND present=1 AND blocked=0 ORDER BY next_due LIMIT 4', now);
  await Promise.allSettled(due.map(job => performDue(env, job.chat, now)));
}
