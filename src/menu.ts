import { all, one, roleOf, run, setSession, takeSession } from './storage.ts';
import { id } from './security.ts';
import { providers, quotaLabel, storedCredential } from './models.ts';
import { formButton } from './intake.ts';
import { adminInput, adminMenu, isAdminInput, isAdminRoute } from './admin.ts';
import { configure, defaultZone, groupAccess, redact, zoneFormatter } from './summaries.ts';
import { button, clip, send } from './telegram.ts';
import { pageNumber, paginate, prompt, screen } from './ui.ts';
import { workersAiEnabled } from './workers-ai.ts';
import { resetSummaryPrompt, saveSummaryPrompt, summaryPrompt } from './prompts.ts';

const keyFor = ({ env, actor }, credential: string) => one(env, 'SELECT * FROM credentials WHERE id=? AND owner=?', credential, actor);
const pageSize = 6;
const keyLabel = info => clip(redact(info.label), 28);

async function home(context) {
  const { env, actor } = context;
  const key = await one(env, 'SELECT * FROM credentials WHERE owner=? ORDER BY preferred DESC,rowid LIMIT 1', actor);
  const balance = key ? `${providers[key.provider].label} · ${await quotaLabel(env, key)}` : '尚未添加';
  const role = await roleOf(env, actor);
  const rows = [[button(clip(`我的 API 余额 · ${balance}`, 75), 'keys')], [button('贡献 API Key', 'pool'), button('群聊定时总结', 'groups')], [button('提示词设置', 'prompt')]];
  if (role !== 'user') rows.push([button('管理员', 'ad')]);
  return screen(context, 'AI 总结机器人\n回复一条消息并发送 /sum，生成摘要。', rows);
}

async function credentialList(context, route: string, value: string) {
  const page = pageNumber(value);
  const list = await all(context.env, 'SELECT * FROM credentials WHERE owner=? ORDER BY preferred DESC,rowid LIMIT ? OFFSET ?', context.actor, pageSize + 1, page * pageSize);
  const isPool = route === 'pool';
  const rows = await Promise.all(list.slice(0, pageSize).map(async row => {
    const info = await storedCredential(context.env, row);
    const title = `${providers[row.provider].label}${info.label ? ` · ${keyLabel(info)}` : ''}${isPool ? (row.sharing ? ' · 贡献中' : '') : (row.preferred ? ' · 默认' : '')}`;
    return [button(title, `${isPool ? 'share' : 'key'}:${row.id}`)];
  }));
  rows.push([button('添加 API Key', 'add')]);
  if (isPool) rows.unshift([button('共享贡献 API', 'shared'), button('贡献墙', 'wall')]);
  return screen(context, isPool ? '贡献 API Key\n在本页管理自己的贡献，或查看所有共享来源。' : '我的 API 余额\n点击凭据查看供应商余额和机器人内的用量。', paginate(rows, page, route, list.length > pageSize), 'home');
}

async function credentialDetails(context, row) {
  const { env } = context;
  const info = await storedCredential(env, row);
  const [balance, use] = await Promise.all([quotaLabel(env, row), one(env, 'SELECT * FROM usage_totals WHERE credential=?', row.id)]);
  const rows = [];
  if (!row.preferred) rows.push([button('设为默认 API', `default:${row.id}`)]);
  rows.push([button('设置贡献', `share:${row.id}`), button('移除 API Key', `del:${row.id}`)]);
  return screen(context, `${providers[row.provider].label}${info.label ? ` · ${keyLabel(info)}` : ''}\n模型 ${redact(info.model)}\n${balance}\n机器人内用量：${use?.requests ?? 0} 次 / ${use?.tokens ?? 0} Token`, rows, 'keys');
}

async function shareDetails(context, row) {
  const reset = row.reset_hours ? `每 ${row.reset_hours} 小时` : '北京时间次日 00:00';
  return screen(context, `贡献 API Key · ${providers[row.provider].label}\n状态：${row.sharing ? '共享中' : '已暂停'}\n限额：${row.cap} ${row.unit === 'tokens' ? 'Token' : '次'}\n重置：${reset}\n贡献墙：${row.github || '未署名'}`, [
    [button(row.sharing ? '暂停贡献' : '开启贡献', `${row.sharing ? 'stop' : 'startshare'}:${row.id}`)],
    [button('设置限额和重置', `budget:${row.id}`)], [button('设置 GitHub 用户名', `github:${row.id}`)]
  ], 'pool');
}

async function wall(context, value: string) {
  const page = pageNumber(value);
  const list = await all(context.env, 'SELECT DISTINCT lower(github) AS github FROM credentials WHERE sharing=1 AND github IS NOT NULL ORDER BY github LIMIT ? OFFSET ?', pageSize + 1, page * pageSize);
  const rows = list.slice(0, pageSize).map(row => [{ text: `@${row.github}`, url: `https://github.com/${row.github}` }]);
  return screen(context, list.length ? '贡献墙' : '贡献墙暂无公开署名。', paginate(rows, page, 'wall', list.length > pageSize), 'pool');
}

async function sharedPool(context) {
  const list = await all(context.env, 'SELECT provider,count(*) AS total FROM credentials WHERE sharing=1 GROUP BY provider ORDER BY provider');
  const sources = list.filter(row => Object.hasOwn(providers, row.provider)).map(row => `${providers[row.provider].label} · ${row.total} 把已开启共享`);
  if (workersAiEnabled(context.env)) sources.unshift('Workers AI · 内置免费份额');
  const summary = sources.length ? sources.join('\n') : '暂无已启用的共享来源。';
  return screen(context, `共享贡献 API\n\n${summary}\n\n没有自有 Key 时，机器人会按群聊权限和剩余额度自动选用。`, [], 'pool');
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
  const text = rows.length ? '我管理的群聊 · 选择要设置的群' : '此页暂无可管理的群。将机器人设为群管理员后，在群中发送 /setup 完成接入。';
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
  const time = row?.mode === 'daily' ? `每天 ${row.setting}` : `每 ${row?.setting ?? 120} 分钟`;
  const zone = row?.zone ?? defaultZone;
  return screen(context, `${group.title}\n定时总结：${row?.active ? '已开启' : '未开启'}\n时间：${time} · ${zone}\n自有 API：${credential}\n允许低密度时使用贡献 API：${row?.use_pool ? '是' : '否'}`, [
    [button('设置间隔', `gi:${key}`), button('设置每日时间', `gd:${key}`)],
    [button('设置时区', `gz:${key}`), button('绑定我的 API', `gk:${key}`)],
    [button(row?.use_pool ? '关闭贡献 API' : '允许贡献 API', `${row?.use_pool ? 'gp0' : 'gp1'}:${key}`)],
    [button(row?.active ? '暂停总结' : '开启总结', `${row?.active ? 'ge0' : 'geq'}:${key}`)]
  ], 'groups');
}

async function groupMenu(context, action: string, key: string) {
  const { env, actor, to } = context;
  const group = await groupAccess(env, key, to);
  if (!group) return screen(context, '你和机器人都需要保有此群管理员权限。', [], 'groups');
  if (action === 'g') return groupPage(context, key, group);
  if (action === 'gi' || action === 'gd' || action === 'gz') {
    const messages = { gi: '发送总结间隔分钟数，例如 120。范围 5–1440。', gd: '发送每日总结时间，格式 HH:MM，例如 21:30。', gz: '发送 IANA 时区，例如 Asia/Shanghai 或 Asia/Tokyo。' };
    return prompt(context, action, { key }, messages[action], `g:${key}`);
  }
  if (action === 'gk') {
    const own = await all(env, 'SELECT * FROM credentials WHERE owner=? ORDER BY preferred DESC, rowid', actor);
    const ticket = id().slice(0, 12);
    const rows = await Promise.all(own.map(async row => {
      const info = await storedCredential(env, row);
      return [button(`${providers[row.provider].label}${info.label ? ` · ${keyLabel(info)}` : ''}`, `gkv:${ticket}.${row.id}`)];
    }));
    if (!rows.length) return screen(context, '请先添加自己的 API Key。', [[button('添加 API Key', 'add')]], `g:${key}`);
    await setSession(env, actor, 'select-group-key', { key, ticket });
    return screen(context, '选择授权给此群定时总结的自有 API。', rows, `g:${key}`);
  }
  if (action === 'geq') return screen(context, '开启定时总结后，群聊正文会暂存，并发送给选定的模型服务商用于总结。', [[button('确认开启', `ge1:${key}`)]], `g:${key}`);
  const schedule = await one(env, 'SELECT * FROM schedules WHERE chat=?', key);
  const changes = action === 'ge1' || action === 'ge0' ? { active: Number(action === 'ge1') } : { use_pool: Number(action === 'gp1') };
  if (schedule?.credential && schedule.owner !== actor && action !== 'ge0') return screen(context, '此任务绑定了另一位管理员的 API。请绑定自己的 API 后再修改，也可以直接暂停。', [], `g:${key}`);
  if (changes.active === 1 && ((!schedule?.credential || schedule.owner !== actor) && !schedule?.use_pool)) {
    return screen(context, '请先绑定你的 API，或允许低密度时使用贡献 API。', [], `g:${key}`);
  }
  if (changes.active === 1 && !schedule?.active) {
    const policy = await one(env, 'SELECT pool_disabled,present,blocked FROM chats WHERE id=?', key);
    if (!policy?.present || policy.blocked || ((!schedule.credential || schedule.owner !== actor) && policy.pool_disabled)) return screen(context, '此群需要绑定你的自有 API 才能开启。', [], `g:${key}`);
    await send(env, group.id, '本群已开启定时总结。后续收到的群聊文字会加密暂存，并在生成摘要时交给所选模型服务商处理。群管理员可在私聊菜单暂停。');
  }
  if (Object.entries(changes).some(([field, setting]) => schedule?.[field] !== setting)) await configure(env, key, action === 'ge0' ? (schedule?.owner ?? actor) : actor, changes);
  return groupPage(context, key, group);
}

const groupRoutes = new Set(['g', 'gi', 'gd', 'gz', 'gk', 'geq', 'ge1', 'ge0', 'gp1', 'gp0']);
const keyRoutes = new Set(['key', 'default', 'del', 'delok', 'share', 'startshare', 'stop', 'budget', 'github']);

export async function menu(context, data: string) {
  const [action, value = ''] = data.split(':');
  const { env, actor } = context;
  if (action !== 'gkv') await run(env, 'DELETE FROM sessions WHERE owner=?', actor);
  if (action === 'home') return home(context);
  if (action === 'keys' || action === 'pool') return credentialList(context, action, value);
  if (action === 'wall') return wall(context, value);
  if (action === 'shared') return sharedPool(context);
  if (action === 'prompt') return promptPage(context);
  if (action === 'promptedit') return prompt(context, 'summary-prompt', null, '发送新的摘要提示词（最多 1800 字符）。', 'prompt');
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
    if (!session || session.view !== 'select-group-key' || session.data?.ticket !== ticket || !row) return screen(context, '选择已失效，请重新进入群设置。', [], 'groups');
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
  if (action === 'budget') return prompt(context, 'budget', { key: value }, '发送「单位 上限 重置小时数」，例如「次数 10 0」或「Token 20000 6」。0 表示北京时间次日零点重置。', `share:${value}`);
  if (action === 'github') return prompt(context, 'github', { key: value }, '发送希望在贡献墙公开显示的 GitHub 用户名。发送「取消署名」隐藏账号。', `share:${value}`);
  if (action === 'startshare' || action === 'stop') {
    const sharing = Number(action === 'startshare');
    await run(env, 'UPDATE credentials SET sharing=?,version=version+1 WHERE owner=? AND id=? AND sharing<>?', sharing, actor, value, sharing);
    const fresh = await keyFor(context, value);
    return fresh ? shareDetails(context, fresh) : credentialList(context, 'pool', '0');
  }
  return shareDetails(context, row);
}

export async function handleInput(context, text: string, fallback?: () => Promise<unknown>) {
  const { env, actor, to } = context;
  const session = await takeSession(env, actor);
  if (!session) return fallback ? fallback() : menu(context, 'home');
  if (isAdminInput(session.view)) return adminInput(context, session, text);
  if (session.view === 'summary-prompt') {
    const value = text.trim();
    if (!value || [...value].length > 1800) return prompt(context, 'summary-prompt', null, '请输入 1–1800 字符的摘要提示词。', 'prompt');
    await saveSummaryPrompt(env, actor, value);
    return promptPage(context, '提示词已加密保存。');
  }
  const key = session.data?.key;
  if (session.view === 'budget' || session.view === 'github') {
    const row = await keyFor(context, key);
    if (!row) return screen(context, 'API Key 已移除。', [], 'pool');
    if (session.view === 'budget') {
      const match = text.trim().match(/^(次数|token)\s+([1-9]\d{0,8})\s+(\d{1,3})$/i);
      if (!match || Number(match[3]) > 720) return prompt(context, 'budget', { key }, '格式不正确。示例「次数 10 0」，小时范围 0–720。', `share:${key}`);
      const unit = match[1] === '次数' ? 'requests' : 'tokens';
      await run(env, 'UPDATE credentials SET unit=?,cap=?,anchor=CASE WHEN reset_hours<>? THEN ? ELSE anchor END,reset_hours=?,version=version+1 WHERE id=? AND owner=?', unit, Number(match[2]), Number(match[3]), Date.now(), Number(match[3]), key, actor);
    } else {
      const name = text.trim().replace(/^@/, '');
      if (name !== '取消署名' && !/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i.test(name)) return prompt(context, 'github', { key }, '请输入有效的 GitHub 用户名，或发送「取消署名」。', `share:${key}`);
      const info = await storedCredential(env, row);
      if (name === info.key) return prompt(context, 'github', { key }, '请只提交公开的 GitHub 用户名。', `share:${key}`);
      await run(env, 'UPDATE credentials SET github=? WHERE id=? AND owner=?', name === '取消署名' ? null : name, key, actor);
    }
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
    if (session.view === 'gi' && /^\d{1,4}$/.test(value) && Number(value) >= 5 && Number(value) <= 1440) changes = { mode: 'interval', setting: String(Number(value)) };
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
