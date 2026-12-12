import { openSeal, seal, tag } from './security.ts';
import { all, changed, identityOf, one, roleOf, run, saveAdminChange, stmt, telegramId } from './storage.ts';
import { button, clip } from './telegram.ts';
import { cancelBroadcast, createBroadcast, reviseBroadcast } from './broadcasts.ts';
import { editButtons, pageNumber, paginate, prompt, screen } from './ui.ts';
import { backToPolicy, compatibleSchedule, isPolicyRoute, policyInput, policyMenu } from './policy-menu.ts';
import { botPolicy, isPolicyKey } from './policy.ts';
import { groupSharingStatus } from './summaries.ts';
import { groupPolicyInput, groupPolicyMenu, isGroupPolicyRoute, undoGroupRule } from './group-policy-menu.ts';

const pageSize = 8;
const expiry = 47 * 3600000;
const compactPerson = key => key.slice(0, 48);

async function personByPrefix(env, prefix: string) {
  if (!/^[a-f0-9]{48}$/.test(prefix)) return null;
  return one(env, 'SELECT * FROM people WHERE id>=? AND id<? ORDER BY id LIMIT 1', prefix, `${prefix}g`);
}

async function labelPerson(env, row) {
  const person = await openSeal(env, 'person', row.id, row.identity);
  return clip(person.username ? `@${person.username}` : person.name || person.id, 36);
}

async function changeRole(context, person, value: number) {
  const { env, actor } = context;
  if (await roleOf(env, actor) !== 'super' || await roleOf(env, person.id) === 'super') return screen(context, '仅超级管理员可修改普通管理员权限。', [], 'ad');
  if (person.admin === value) return screen(context, '该用户已经处于所选权限状态。', [], 'ar');
  const action = await saveAdminChange(env, actor, 'role', person.id, { admin: person.admin, version: person.version + 1 },
    stmt(env, 'UPDATE people SET admin=?,version=version+1 WHERE id=? AND version=?', value, person.id, person.version));
  if (!action) return screen(context, '权限已变化，请刷新。', [], 'ar');
  return screen(context, value ? '已添加管理员。' : '已移除管理员权限。', [editButtons(`au:${action}`, `ap:${compactPerson(person.id)}`)], 'ar');
}

async function changeGroup(context, group: string, field: string, value: number) {
  const { env, actor } = context;
  if (!['blocked', 'pool_disabled'].includes(field)) return;
  const row = await one(env, 'SELECT * FROM chats WHERE id=?', group);
  if (!row) return screen(context, '群聊已不存在。', [], 'ag');
  const sharing = field === 'pool_disabled';
  const edit = `${sharing ? 'agh' : 'ac'}:${group}`;
  if (row[field] === value) return adminMenu(context, sharing ? 'agh' : 'ac', group);
  const action = await saveAdminChange(env, actor, 'group', group, { blocked: row.blocked, pool_disabled: row.pool_disabled, version: row.version + 1 },
    stmt(env, `UPDATE chats SET ${field}=?,version=version+1 WHERE id=? AND version=?`, value, group, row.version));
  if (!action) return screen(context, '群聊状态已变化，请刷新。', [], edit);
  if (field === 'blocked' && value) await run(env, `UPDATE chat_events SET sealed=NULL WHERE chat=? AND EXISTS(SELECT 1 FROM chats WHERE id=? AND blocked=1)`, group, group);
  return screen(context, field === 'blocked' ? (value ? '群聊已拉黑。' : '群聊已解除拉黑。') : (value ? '已禁用群聊贡献 API。' : '已恢复群聊贡献 API。'),
    [editButtons(`au:${action}`, edit)], sharing ? `ac:${group}` : 'ag');
}

async function groupSharingCard(context, row, identity) {
  const state = await groupSharingStatus(context.env, row.id, identity.id, row, { inspect: true });
  const { config } = state;
  const roles = { admin: '已确认是群管理员', member: '普通成员', absent: '未确认在群内', unverified: 'Telegram 暂未核实' };
  const density = !config.densityProtection ? '保护已关闭'
    : row.blocked || !row.present ? '未检查' : state.highDensity ? '已触发高密度保护' : '低于门槛';
  const text = [
    `${identity.title} · 共享解析与贡献 API`,
    `机器人身份　${state.role ? roles[state.role] : '未检查'}`,
    `本群贡献权限　${row.pool_disabled ? '已禁用' : '已允许'}`,
    `最近 ${config.densityWindow} 分钟　${density}`,
    `共享附件解析　${state.mediaBlock ?? '权限检查已通过，实际解析取决于附件类型和 Workers AI 可用额度。'}`,
    `非管理员解析引用　${state.memberMode ? '本群引用附件可用' : config.memberQuoteMedia ? '已开启' : '已关闭'}`
  ].join('\n');
  return screen(context, text, [
    [button(row.pool_disabled ? '恢复本群贡献 API' : '禁用本群贡献 API', `azp:${row.id}`)],
    [button('刷新群权限诊断', `agh:${row.id}`), button('当前群聊规则', `gr:${row.id}`)]
  ], `ac:${row.id}`);
}

async function undoChange(context, identifier: string, role: string) {
  const { env, actor } = context;
  const action = await one(env, 'SELECT * FROM changes WHERE id=? AND actor=? AND expires>? AND undone=0', identifier, actor, Date.now());
  if (!action || (action.kind === 'role' && role !== 'super')) return screen(context, '该操作已撤销、过期或无权限。', [], 'ad');
  const old = await openSeal(env, 'change', identifier, action.sealed);
  let command;
  let back = 'ag';
  if (action.kind === 'role') {
    if (await roleOf(env, action.target) === 'super') return screen(context, '该用户的权限已变化。', [], 'ar');
    command = stmt(env, 'UPDATE people SET admin=?,version=version+1 WHERE id=? AND version=?', old.admin, action.target, old.version);
    back = 'ar';
  } else if (action.kind === 'policy' && isPolicyKey(action.target)) {
    const guard = compatibleSchedule(env, action.target, old.value);
    command = stmt(env, `UPDATE bot_policy SET value=?,version=version+1 WHERE key=? AND version=? AND ${guard.sql}`, old.value, action.target, old.version, ...guard.args);
    back = backToPolicy(action.target);
  } else if (action.kind === 'group-policy') {
    const undo = undoGroupRule(env, action.target, old);
    if (!undo) return screen(context, '无法撤销此群聊规则。', [], 'ag');
    ({ command, back } = undo);
  } else {
    command = stmt(env, 'UPDATE chats SET blocked=?,pool_disabled=?,version=version+1 WHERE id=? AND version=?', old.blocked, old.pool_disabled, action.target, old.version);
  }
  const [result] = await env.DB.batch([command, stmt(env, 'UPDATE changes SET undone=1,sealed=NULL WHERE id=? AND changes()=1', identifier)]);
  return screen(context, changed(result) ? '已撤销。' : '当前状态有变化，无法撤销这次操作。', [], back);
}

const adminRoutes = new Set(['ad', 'ar', 'al', 'as', 'ai', 'ap', 'ava', 'avr', 'ag', 'ac', 'agh', 'ab0', 'ab1', 'az0', 'az1', 'agp', 'azp', 'au', 'an', 'at', 'bu', 'be']);
export const isAdminRoute = route => adminRoutes.has(route) || isPolicyRoute(route) || isGroupPolicyRoute(route);

export async function adminMenu(context, action: string, value: string) {
  const { env, actor } = context;
  const role = await roleOf(env, actor);
  if (role === 'user') return screen(context, '需要机器人管理员权限。', [], 'home');
  if (action === 'ad') return screen(context, '管理员', [[button('全局开关与限制', 'limits')], [button('管理员管理', 'ar')], [button('公告发布', 'an')], [button('群聊管理', 'ag')]], 'home');
  if (isGroupPolicyRoute(action)) return groupPolicyMenu(context, action, value);
  if (isPolicyRoute(action)) return policyMenu(context, action, value);
  if (action === 'ar') return screen(context, '管理员管理', [
    ...(role === 'super' ? [[button('搜索用户名', 'as'), button('输入用户 ID', 'ai')]] : []), [button('当前管理员', 'al')]
  ], 'ad');
  if (action === 'al') {
    const page = pageNumber(value);
    const list = await all(env, 'SELECT * FROM people WHERE admin=1 ORDER BY id LIMIT ? OFFSET ?', pageSize + 1, page * pageSize);
    const rows = await Promise.all(list.slice(0, pageSize).map(async person => [button(await labelPerson(env, person), `ap:${compactPerson(person.id)}`)]));
    const root = env.SUPER_ADMIN_ID ? await identityOf(env, 'person', await tag(env, 'person', env.SUPER_ADMIN_ID)) : null;
    return screen(context, `当前管理员\n超级管理员：${root?.username ? `@${root.username}` : root?.name || '已配置'}`, paginate(rows, page, 'al', list.length > pageSize), 'ar');
  }
  if (action === 'as' || action === 'ai') {
    if (role !== 'super') return screen(context, '仅超级管理员可添加管理员。', [], 'ar');
    return prompt(context, action, null, action === 'as' ? '发送要搜索的 Telegram 用户名，例如 @username。' : '发送要添加的 Telegram 用户 ID。', 'ar');
  }
  if (['ap', 'ava', 'avr'].includes(action)) {
    const person = await personByPrefix(env, value);
    if (!person) return screen(context, '未找到此用户。', [], 'ar');
    const label = await labelPerson(env, person);
    if (role !== 'super' || await roleOf(env, person.id) === 'super') return screen(context, `${label}\n${person.admin ? '管理员' : '超级管理员'}`, [], 'ar');
    if (action !== 'ap') return changeRole(context, person, Number(action === 'ava'));
    return screen(context, person.admin ? `取消 ${label} 的管理员权限？` : `将 ${label} 设为管理员？`, [[button(person.admin ? '确认移除' : '确认添加', `${person.admin ? 'avr' : 'ava'}:${value}`)]], 'ar');
  }
  if (action === 'ag') {
    const page = pageNumber(value);
    const list = await all(env, 'SELECT * FROM chats WHERE present=1 OR blocked=1 ORDER BY id LIMIT ? OFFSET ?', pageSize + 1, page * pageSize);
    const rows = await Promise.all(list.slice(0, pageSize).map(async group => {
      const detail = await openSeal(env, 'chat', group.id, group.identity);
      return [button(`${group.blocked ? '已拉黑 · ' : ''}${clip(detail.title, 30)}`, `ac:${group.id}`)];
    }));
    return screen(context, list.length ? '群聊管理' : '暂无已接入的群聊。', paginate(rows, page, 'ag', list.length > pageSize), 'ad');
  }
  if (['ac', 'agh', 'ab0', 'ab1', 'az0', 'az1', 'agp', 'azp'].includes(action)) {
    const row = await one(env, 'SELECT * FROM chats WHERE id=?', value);
    if (!row) return screen(context, '未找到此群聊。', [], 'ag');
    if (/^a[bz][01]$/.test(action)) return changeGroup(context, value, action.startsWith('ab') ? 'blocked' : 'pool_disabled', Number(action.at(-1)));
    const group = await openSeal(env, 'chat', value, row.identity);
    if (action === 'agh') return groupSharingCard(context, row, group);
    const block = row.blocked ? '解除拉黑' : '拉黑群聊';
    const pool = row.pool_disabled ? '恢复贡献 API' : '禁用贡献 API';
    if (action === 'agp' || action === 'azp') {
      const blocking = action === 'agp';
      const caption = blocking ? block : pool;
      return screen(context, `确定对「${group.title}」执行「${caption}」？`, [[button('确认', `${blocking ? `ab${Number(!row.blocked)}` : `az${Number(!row.pool_disabled)}`}:${value}`)]], `${blocking ? 'ac' : 'agh'}:${value}`);
    }
    return screen(context, `${group.title}\n机器人　${row.blocked ? '已禁用' : row.present ? '已接入' : '不在群内'}`, [
      [button('共享解析与贡献 API', `agh:${value}`)], [button(block, `agp:${value}`)]
    ], 'ag');
  }
  if (action === 'au') return undoChange(context, value, role);
  if (action === 'an') return screen(context, '公告发布 · 选择发送范围', [[button('私聊用户', 'at:people'), button('群聊', 'at:chats')], [button('私聊和群聊', 'at:all')]], 'ad');
  const config = botPolicy(env);
  if (action === 'at' && ['people', 'chats', 'all'].includes(value)) {
    if (!config.enabled || !config.announcements) return screen(context, '全局开关已暂停公告发送。', [], 'an');
    return prompt(context, 'announce', { target: value }, `发送公告正文，最多 ${config.announcementChars} 字符。提交后以引用样式发送。`, 'an');
  }
  if (action === 'bu') {
    const cancelled = await cancelBroadcast(env, actor, value);
    return screen(context, cancelled ? '正在撤销公告，完成后会报告结果。' : '无法撤销，公告可能已过期或已撤销。', [], 'an');
  }
  if (action === 'be') {
    const item = await one(env, 'SELECT * FROM broadcasts WHERE id=? AND actor=? AND cancelled=0 AND created>=?', value, actor, Date.now() - expiry);
    if (!item) return screen(context, '公告已过期、已撤销或无权限。', [], 'an');
    const active = await one(env, "SELECT 1 FROM deliveries WHERE broadcast=? AND state IN ('pending','sending','edit_pending','editing') LIMIT 1", value);
    if (active) return screen(context, '请等待本次公告发送完成后再编辑。', [], 'an');
    return prompt(context, 'edit-announcement', { identifier: item.id, version: item.version }, '发送替换后的公告文字。已送达的公告将原地更新。', 'an');
  }
}

export const isAdminInput = flow => ['as', 'ai', 'announce', 'edit-announcement', 'limits-number', 'group-rule-number'].includes(flow);

export async function adminInput(context, session, text: string) {
  const { env, actor } = context;
  const role = await roleOf(env, actor);
  if (role === 'user') return screen(context, '需要机器人管理员权限。', [], 'home');
  if (session.view === 'group-rule-number') return groupPolicyInput(context, session, text);
  if (session.view === 'limits-number') return policyInput(context, session, text);
  if (session.view === 'as' || session.view === 'ai') {
    if (role !== 'super') return screen(context, '仅超级管理员可添加管理员。', [], 'ar');
    if (session.view === 'as') {
      const name = text.trim().replace(/^@/, '').toLowerCase();
      const row = /^[a-z0-9_]{3,64}$/.test(name) ? await one(env, 'SELECT * FROM people WHERE username_tag=? AND started=1', await tag(env, 'username', name)) : null;
      if (!row) return prompt(context, 'as', null, '未找到此用户。可重新发送用户名。', 'ar');
      return adminMenu(context, 'ap', compactPerson(row.id));
    }
    const value = telegramId(text.trim());
    if (!value || value.startsWith('-')) return prompt(context, 'ai', null, '请输入有效的 Telegram 用户 ID。', 'ar');
    const key = await tag(env, 'person', value);
    if (await roleOf(env, key) === 'super') return screen(context, '此用户已经是超级管理员。', [], 'ar');
    await run(env, 'INSERT OR IGNORE INTO people(id,identity) VALUES(?,?)', key, await seal(env, 'person', key, { id: value, username: null, name: '' }));
    return changeRole(context, await one(env, 'SELECT * FROM people WHERE id=?', key), 1);
  }
  const config = botPolicy(env);
  if (!config.enabled || !config.announcements) return screen(context, '全局开关已暂停公告发送。', [], 'an');
  if (!text.trim() || text.length > config.announcementChars) return prompt(context, session.view, session.data, `请发送 1–${config.announcementChars} 字符的公告文字。`, 'an');
  if (session.view === 'announce') {
    const notice = await createBroadcast(env, actor, session.data.target, text.trim());
    return screen(context, '公告已排队发送，完成后会报告送达情况。', [editButtons(`bu:${notice}`, `be:${notice}`)], 'an');
  }
  const revised = await reviseBroadcast(env, actor, session.data.identifier, session.data.version, text.trim());
  return screen(context, revised ? '公告已排队更新。' : '公告状态已变化，请重新打开。', revised ? [editButtons(`bu:${session.data.identifier}`, `be:${session.data.identifier}`)] : [], 'an');
}
