import { all, one, roleOf, run, setSession, takeSession } from './storage.ts';
import { id } from './security.ts';
import { noScheduledContribution, providers, quotaLabel, scheduledPoolAvailable, storedCredential } from './models.ts';
import { formButton } from './intake.ts';
import { adminInput, adminMenu, isAdminInput, isAdminRoute } from './admin.ts';
import { configure, defaultZone, groupAccess, redact, zoneFormatter } from './summaries.ts';
import { button, clip, send } from './telegram.ts';
import { pageNumber, paginate, prompt, screen } from './ui.ts';
import { workersAiEnabled } from './workers-ai.ts';
import { resetSummaryPrompt, saveSummaryPrompt, summaryPrompt } from './prompts.ts';
import { botPolicy, groupPolicy, scheduleInterval } from './policy.ts';
import { budgetInput, budgetKeepsSession, budgetMenu, contributionUsage, isBudgetInput, isBudgetRoute } from './contribution-menu.ts';
import { credentialDetails, credentialModelInput, credentialModelMenu, keyFor, keyLabel } from './credential-model-menu.ts';
import { isFeedbackView, openFeedback, submitFeedback } from './feedback.ts';
import { poolSelection, selectPoolSource } from './pool-selection.ts';

const pageSize = 6;

async function home(context) {
  const { env, actor } = context;
  const key = await one(env, 'SELECT * FROM credentials WHERE owner=? ORDER BY preferred DESC,rowid LIMIT 1', actor);
  const balance = key ? `${providers[key.provider].label} · ${await quotaLabel(env, key)}` : '尚未添加';
  const role = await roleOf(env, actor);
  const rows = [[button(clip(`我的 API 余额 · ${balance}`, 75), 'keys')], [button('贡献 API Key', 'pool'), button('群聊管理', 'groups')], [button('提示词设置', 'prompt'), button('Bug 反馈', 'feedback')]];
  if (role !== 'user') rows.push([button('管理员', 'ad')]);
  return screen(context, botPolicy(env).enabled ? 'AI 总结机器人\n回复一条消息并发送 /sum，生成摘要。' : 'AI 总结机器人\n管理员已暂停摘要服务。', rows);
}

async function credentialList(context, route: string, value: string) {
  const page = pageNumber(value);
  const isPool = route === 'pool';
  const list = await all(context.env, `SELECT * FROM credentials WHERE owner=? ${isPool ? "AND provider<>'custom'" : ''} ORDER BY preferred DESC,rowid LIMIT ? OFFSET ?`, context.actor, pageSize + 1, page * pageSize);
  const rows = await Promise.all(list.slice(0, pageSize).map(async row => {
    const info = await storedCredential(context.env, row);
    const title = `${providers[row.provider].label}${info.label ? ` · ${keyLabel(info)}` : ''}${isPool ? (row.sharing ? ' · 贡献中' : '') : (row.preferred ? ' · 默认' : '')}`;
    return [button(title, `${isPool ? 'share' : 'key'}:${row.id}`)];
  }));
  rows.push([button('添加 API Key', 'add')]);
  if (isPool) rows.unshift([button('共享贡献 API', 'shared'), button('贡献墙', 'wall')]);
  return screen(context, isPool ? '贡献 API Key\n在本页管理自己的贡献，或查看所有共享来源。' : '我的 API 余额\n点击凭据查看供应商余额和机器人内的用量。', paginate(rows, page, route, list.length > pageSize), 'home');
}

async function shareDetails(context, row) {
  const usage = await contributionUsage(context.env, row);
  return screen(context, `贡献 API Key · ${providers[row.provider].label}\n状态：${row.sharing ? '共享中' : '已暂停'}\n定时总结授权 · ${row.scheduled_sharing ? '已允许' : '未允许'}\n每个周期最多 ${usage.amount}\n本周期还可使用 ${usage.remaining}\n${usage.reset}\n贡献墙：${row.github || '未署名'}`, [
    [button(row.sharing ? '暂停贡献' : '开启贡献', `${row.sharing ? 'stop' : 'startshare'}:${row.id}`)],
    [button(row.scheduled_sharing ? '关闭群聊定时总结授权' : '允许群聊定时总结', `grantdue:${row.id}`)],
    [button('设置贡献额度', `budget:${row.id}`)], [button('设置 GitHub 用户名', `github:${row.id}`)]
  ], 'pool');
}

async function wall(context, value: string) {
  const page = pageNumber(value);
  const list = await all(context.env, "SELECT DISTINCT lower(github) AS github FROM credentials WHERE sharing=1 AND provider<>'custom' AND github IS NOT NULL ORDER BY github LIMIT ? OFFSET ?", pageSize + 1, page * pageSize);
  const rows = list.slice(0, pageSize).map(row => [{ text: `@${row.github}`, url: `https://github.com/${row.github}` }]);
  return screen(context, list.length ? '贡献墙' : '贡献墙暂无公开署名。', paginate(rows, page, 'wall', list.length > pageSize), 'pool');
}

async function sharedPool(context) {
  const list = await all(context.env, "SELECT provider,count(*) AS total FROM credentials WHERE sharing=1 AND provider<>'custom' GROUP BY provider ORDER BY provider");
  const sources = list.filter(row => Object.hasOwn(providers, row.provider)).map(row => `${providers[row.provider].label} · ${row.total} 把已开启共享`);
  if (workersAiEnabled(context.env)) sources.unshift('Workers AI · 内置免费份额');
  const config = botPolicy(context.env);
  const summary = !config.enabled ? '管理员已暂停贡献池调用。' : sources.length ? sources.join('\n') : '暂无已启用的共享来源。';
  return screen(context, `共享贡献 API\n\n${summary}\n\n自动选择时，已有自有 Key 会优先使用。`, [[button('选择私聊贡献 API', 'poolselect:private')]], 'pool');
}

async function promptPage(context, notice = '') {
  const { text, custom } = await summaryPrompt(context.env, context.actor);
  const rows = [[button('修改提示词', 'promptedit')]];
  if (custom) rows[0].push(button('恢复默认', 'promptreset'));
  const status = custom ? '当前使用自定义提示词' : '当前使用默认提示词';
  return screen(context, `${notice ? `${notice}\n\n` : ''}提示词设置 · ${status}\n适用于你发起的 /sum 和私聊转发总结。\n\n${redact(text)}`, rows, 'home');
}

async function groups(context, value: string) {
  const page = pageNumber(value);
  const { env, to, actor } = context;
  const list = await all(env, `SELECT chats.id FROM managed_chats JOIN chats ON chats.id=managed_chats.chat WHERE person=? AND present=1 AND blocked=0
    ORDER BY chats.id LIMIT ? OFFSET ?`, actor, pageSize + 1, page * pageSize);
  const allowed = await Promise.allSettled(list.slice(0, pageSize).map(async item => {
    const group = await groupAccess(env, item.id, to);
    return group && [button(clip(group.title, 35), `g:${item.id}`)];
  }));
  const rows = allowed.flatMap(result => result.status === 'fulfilled' && result.value ? [result.value] : []);
  const text = rows.length ? '群聊管理 · 选择要设置的群' : '群聊管理\n此页暂无可管理的群。将机器人设为群管理员后，在群中发送 /setup 完成接入。';
  return screen(context, text, paginate(rows, page, 'groups', list.length > pageSize), 'home');
}

async function groupPage(context, key: string, group) {
  const { env, actor } = context;
  const row = await one(env, 'SELECT * FROM schedules WHERE chat=?', key);
  let credential = '待选择';
  if (row?.owner === actor && row.credential) {
    const selected = await keyFor(context, row.credential);
    if (selected) {
      const info = await storedCredential(env, selected);
      credential = `${providers[selected.provider].label}${info.label ? ` · ${keyLabel(info)}` : ''}`;
    }
  } else if (row?.credential) credential = '由另一位群管理员绑定';
  const { effective: config } = await groupPolicy(env, key);
  const interval = scheduleInterval(Number(row?.setting ?? 120), config);
  const time = row?.mode === 'daily' ? `每天 ${row.setting}` : `每 ${interval} 分钟`;
  const zone = row?.zone ?? defaultZone;
  return screen(context, `${group.title}\n定时总结：${!config.enabled || !config.schedules ? '全局已暂停' : row?.active ? '已开启' : '未开启'}\n时间：${time} · ${zone}\n自有 API：${credential}\n本群允许使用贡献 API：${!config.groupPool ? '当前群聊规则已关闭' : row?.use_pool ? '是' : '否'}`, [
    [button('设置间隔', `gi:${key}`), button('设置每日时间', `gd:${key}`)],
    [button('设置时区', `gz:${key}`), button('本群 API 管理', `ga:${key}`)],
    [button(row?.active ? '暂停总结' : '开启总结', `${row?.active ? 'ge0' : 'geq'}:${key}`)]
  ], 'groups');
}

async function groupMenu(context, action: string, key: string) {
  const { env, actor, to } = context;
  const group = await groupAccess(env, key, to);
  if (!group) return screen(context, '你和机器人都需要保有此群管理员权限。', [], 'groups');
  const { effective: config } = await groupPolicy(env, key);
  if (action === 'g') return groupPage(context, key, group);
  if (action === 'ga') return screen(context, `${group.title} · 本群 API 管理`, [
    [button('定时总结', `gk:${key}`)],
    [button('群成员使用 API', `gm:${key}`)],
    [button('贡献 API', `poolselect:${key}`)]
  ], `g:${key}`);
  if (['gm', 'gm0', 'gm1', 'gm2'].includes(action)) {
    const modes = { gm0: 'auto', gm1: 'personal', gm2: 'shared' };
    if (action !== 'gm') await run(env, 'UPDATE chats SET member_api_mode=? WHERE id=? AND blocked=0 AND present=1', modes[action], key);
    const mode = (await one(env, 'SELECT member_api_mode FROM chats WHERE id=?', key))?.member_api_mode ?? 'auto';
    const labels = { auto: '自有优先，符合条件时使用贡献 API', personal: '仅使用成员自己的 API', shared: '优先使用贡献 API，受限时使用成员自己的 API' };
    return screen(context, `群成员使用 API\n当前 · ${labels[mode]}`, [
      [button('自动 · 自有优先', `gm0:${key}`)],
      [button('使用用户自己添加的 API', `gm1:${key}`)],
      [button('使用贡献 API', `gm2:${key}`)]
    ], `ga:${key}`);
  }
  if (action === 'gi' || action === 'gd' || action === 'gz') {
    const messages = { gi: `发送总结间隔的分钟数，例如 ${scheduleInterval(120, config)}。范围 ${config.scheduleMin}–${config.scheduleMax} 分钟。`, gd: '发送每日总结时间，格式 HH:MM，例如 21:30。', gz: '发送 IANA 时区，例如 Asia/Shanghai 或 Asia/Tokyo。' };
    return prompt(context, action, { key }, messages[action], `g:${key}`);
  }
  if (action === 'gk') {
    const own = await all(env, "SELECT * FROM credentials WHERE owner=? AND provider<>'custom' ORDER BY preferred DESC, rowid", actor);
    const schedule = await one(env, 'SELECT owner,credential,use_pool FROM schedules WHERE chat=?', key);
    const ticket = id().slice(0, 12);
    const rows = await Promise.all(own.map(async row => {
      const info = await storedCredential(env, row);
      return [button(`${providers[row.provider].label}${info.label ? ` · ${keyLabel(info)}` : ''}`, `gkv:${ticket}.${row.id}`)];
    }));
    if (!rows.length) rows.push([button('添加自有 API Key', 'add')]);
    rows.push([button(schedule?.use_pool ? '关闭定时贡献备用' : '允许定时贡献备用', `${schedule?.use_pool ? 'gp0' : 'gp1'}:${key}`)]);
    await setSession(env, actor, 'select-group-key', { key, ticket });
    const availability = schedule?.use_pool && !await scheduledPoolAvailable(env, key) ? `\n${noScheduledContribution}` : '';
    return screen(context, `定时总结 · 选择本群可使用的自有 API。\n贡献备用只使用贡献者已授权的 API。${availability}`, rows, `ga:${key}`);
  }
  if (action === 'geq') return screen(context, '开启定时总结后，群聊正文会暂存，并发送给选定的模型服务商用于总结。', [[button('确认开启', `ge1:${key}`)]], `g:${key}`);
  const schedule = await one(env, 'SELECT * FROM schedules WHERE chat=?', key);
  const changes = action === 'ge1' || action === 'ge0' ? { active: Number(action === 'ge1') } : { use_pool: Number(action === 'gp1') };
  if (changes.active === 1 && (!config.enabled || !config.schedules)) return screen(context, '管理员已暂停群聊定时摘要。', [], `g:${key}`);
  if (schedule?.credential && schedule.owner !== actor && action !== 'ge0') return screen(context, '此任务绑定了另一位管理员的 API。请绑定自己的 API 后再修改，也可以直接暂停。', [], `g:${key}`);
  if (changes.active === 1 && ((!schedule?.credential || schedule.owner !== actor) && !(schedule?.use_pool && config.groupPool))) {
    return screen(context, '请先绑定你的 API，或允许低密度时使用贡献 API。', [], `g:${key}`);
  }
  if (changes.active === 1 && !schedule?.credential && !await scheduledPoolAvailable(env, key)) {
    return screen(context, noScheduledContribution, [], `gk:${key}`);
  }
  if (changes.active === 1 && !schedule?.active) {
    const policy = await one(env, 'SELECT pool_disabled,present,blocked FROM chats WHERE id=?', key);
    if (!policy?.present || policy.blocked || ((!schedule.credential || schedule.owner !== actor) && policy.pool_disabled)) return screen(context, '此群需要绑定你的自有 API 才能开启。', [], `g:${key}`);
    await send(env, group.id, '本群已开启定时总结。后续收到的群聊文字会加密暂存，并在生成摘要时交给所选模型服务商处理。群管理员可在私聊菜单暂停。');
  }
  if (Object.entries(changes).some(([field, setting]) => schedule?.[field] !== setting)) await configure(env, key, action === 'ge0' ? (schedule?.owner ?? actor) : actor, changes);
  if (action === 'gp0' || action === 'gp1') return groupMenu(context, 'gk', key);
  return groupPage(context, key, group);
}

const groupRoutes = new Set(['g', 'ga', 'gm', 'gm0', 'gm1', 'gm2', 'gi', 'gd', 'gz', 'gk', 'geq', 'ge1', 'ge0', 'gp1', 'gp0']);
const keyRoutes = new Set(['key', 'default', 'del', 'delok', 'share', 'startshare', 'stop', 'github', 'grantdue', 'grantdue0', 'grantdue1']);

export async function menu(context, data: string) {
  const [action, value = ''] = data.split(':');
  const { env, actor } = context;
  if (action === 'fbsend') return submitFeedback(context, value);
  if (action === 'poolpick') return selectPoolSource(context, value);
  if (action !== 'gkv' && action !== 'modelpick' && !budgetKeepsSession(action)) await run(env, 'DELETE FROM sessions WHERE owner=?', actor);
  if (action === 'home') return home(context);
  if (action === 'feedback') return openFeedback(context);
  if (action === 'keys' || action === 'pool') return credentialList(context, action, value);
  if (action === 'wall') return wall(context, value);
  if (action === 'shared') return sharedPool(context);
  if (action === 'poolselect') return poolSelection(context, value || 'private');
  if (['models', 'modelinput', 'modelpick', 'keyheaders', 'keymedia', 'keyvision', 'keyvisionoff', 'keyaudio', 'keyaudiooff'].includes(action)) return credentialModelMenu(context, action, value);
  if (isBudgetRoute(action)) return budgetMenu(context, action, value);
  if (action === 'prompt') return promptPage(context);
  if (action === 'promptedit') return prompt(context, 'summary-prompt', null, `发送新的摘要提示词（最多 ${botPolicy(env).promptChars} 字符）。`, 'prompt');
  if (action === 'promptreset') {
    await resetSummaryPrompt(env, actor);
    return promptPage(context, '已恢复默认提示词。');
  }
  if (action === 'add') return screen(context, '添加 API Key\n请通过安全录入表单提交。', [[await formButton(env, actor)]], 'keys');
  if (action === 'groups') return groups(context, value);
  if (isAdminRoute(action)) return adminMenu(context, action, value);
  if (groupRoutes.has(action)) return groupMenu(context, action, value);
  if (action === 'gkv') {
    const [ticket, credential] = value.split('.');
    const session = await takeSession(env, actor);
    const row = credential && await keyFor(context, credential);
    if (!session || session.view !== 'select-group-key' || session.data?.ticket !== ticket || !row || row.provider === 'custom') return screen(context, '选择已失效，请重新进入群设置。', [], 'groups');
    const { key } = session.data;
    const group = await groupAccess(env, key, context.to);
    if (!group) return screen(context, '群设置权限已变化。', [], 'groups');
    await configure(env, key, actor, { credential });
    return groupPage(context, key, group);
  }
  if (!keyRoutes.has(action)) return home(context);
  const row = await keyFor(context, value);
  if (!row) return screen(context, '未找到此 API Key。', [], 'keys');
  if (action === 'key') return credentialDetails(context, row);
  if (action === 'default') {
    await run(env, 'UPDATE credentials SET preferred=CASE WHEN id=? THEN 1 ELSE 0 END WHERE owner=? AND EXISTS(SELECT 1 FROM credentials WHERE id=? AND owner=?)', value, actor, value, actor);
    return credentialDetails(context, { ...row, preferred: 1 });
  }
  if (action === 'del') return screen(context, '移除此 API Key？使用它的群定时总结需要重新设置 API。', [[button('确认移除', `delok:${value}`)]], 'keys');
  if (action === 'delok') {
    await run(env, 'DELETE FROM credentials WHERE id=? AND owner=?', value, actor);
    return credentialList(context, 'keys', '0');
  }
  if (row.provider === 'custom') return screen(context, '自定义中转站仅供个人手动摘要使用。', [], `key:${row.id}`);
  if (action === 'grantdue') return screen(context, `允许后，启用了贡献备用的群可以用这把 API 做定时总结，调用仍计入你的贡献额度。当前 · ${row.scheduled_sharing ? '已允许' : '未允许'}`, [
    [button(row.scheduled_sharing ? '确认关闭授权' : '确认允许', `grantdue${row.scheduled_sharing ? 0 : 1}:${row.id}`)]
  ], `share:${row.id}`);
  if (action === 'grantdue0' || action === 'grantdue1') {
    const enabled = Number(action === 'grantdue1');
    await run(env, 'UPDATE credentials SET scheduled_sharing=?,version=version+1 WHERE owner=? AND id=? AND scheduled_sharing<>?', enabled, actor, row.id, enabled);
    const current = await keyFor(context, row.id);
    return current ? shareDetails(context, current) : credentialList(context, 'pool', '0');
  }
  if (action === 'github') return prompt(context, 'github', { key: value }, '发送希望在贡献墙公开显示的 GitHub 用户名。发送「取消署名」隐藏账号。', `share:${value}`);
  if (action === 'startshare' || action === 'stop') {
    const sharing = Number(action === 'startshare');
    if (sharing && !(await storedCredential(env, row)).model) return screen(context, '请先为这把 API Key 选择模型。', [[button('模型列表', `models:${value}`)]], `share:${value}`);
    await run(env, 'UPDATE credentials SET sharing=?,version=version+1 WHERE owner=? AND id=? AND sharing<>? AND version=?', sharing, actor, value, sharing, row.version);
    const fresh = await keyFor(context, value);
    return fresh ? shareDetails(context, fresh) : credentialList(context, 'pool', '0');
  }
  return shareDetails(context, row);
}

export async function handleInput(context, text: string, fallback?: () => Promise<unknown>) {
  const { env, actor, to } = context;
  const session = await takeSession(env, actor);
  if (!session) return fallback ? fallback() : menu(context, 'home');
  if (isFeedbackView(session.view)) return openFeedback(context);
  if (isAdminInput(session.view)) return adminInput(context, session, text);
  if (isBudgetInput(session.view)) return budgetInput(context, session, text);
  if (session.view === 'credential-model-input' || session.view === 'credential-media-input') return credentialModelInput(context, session, text);
  if (session.view === 'summary-prompt') {
    const value = text.trim();
    const max = botPolicy(env).promptChars;
    if (!value || [...value].length > max) return prompt(context, 'summary-prompt', null, `请输入 1–${max} 字符的摘要提示词。`, 'prompt');
    await saveSummaryPrompt(env, actor, value);
    return promptPage(context, '提示词已加密保存。');
  }
  const key = session.data?.key;
  if (session.view === 'budget') return budgetMenu(context, 'budget', key);
  if (session.view === 'github') {
    const row = await keyFor(context, key);
    if (!row || row.provider === 'custom') return screen(context, '这把 API Key 无法设置共享。', [], 'pool');
    const name = text.trim().replace(/^@/, '');
    if (name !== '取消署名' && !/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i.test(name)) return prompt(context, 'github', { key }, '请输入有效的 GitHub 用户名，或发送「取消署名」。', `share:${key}`);
    const info = await storedCredential(env, row);
    if (name === info.key) return prompt(context, 'github', { key }, '请只提交公开的 GitHub 用户名。', `share:${key}`);
    await run(env, 'UPDATE credentials SET github=? WHERE id=? AND owner=?', name === '取消署名' ? null : name, key, actor);
    const fresh = await keyFor(context, key);
    return fresh ? shareDetails(context, fresh) : credentialList(context, 'pool', '0');
  }
  if (['gi', 'gd', 'gz'].includes(session.view)) {
    const group = await groupAccess(env, key, to);
    if (!group) return screen(context, '群设置权限已变化。', [], 'groups');
    const current = await one(env, 'SELECT owner,credential FROM schedules WHERE chat=?', key);
    if (current?.credential && current.owner !== actor) return screen(context, '请先绑定你自己的 API，再更改总结时间。', [], `g:${key}`);
    let value = text.trim();
    let changes;
    const config = botPolicy(env);
    if (session.view === 'gi' && /^\d{1,4}$/.test(value) && Number(value) >= config.scheduleMin && Number(value) <= config.scheduleMax) changes = { mode: 'interval', setting: String(Number(value)) };
    if (session.view === 'gd' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) changes = { mode: 'daily', setting: value };
    if (session.view === 'gz' && /^[a-z_+-]+(?:\/[a-z0-9_+-]+){0,2}$/i.test(value) && value.length < 64) {
      try {
        value = zoneFormatter(value).resolvedOptions().timeZone;
        changes = { zone: value };
      } catch {}
    }
    if (!changes) return prompt(context, session.view, { key }, '格式无效，请按提示重新输入。', `g:${key}`);
    await configure(env, key, actor, changes);
    return groupPage(context, key, group);
  }
  return menu(context, 'home');
}
